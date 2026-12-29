// The pane around the text editor (#1488): its header, the conflict bar,
// problems, reload guards and the find key.
import '../test/notebook-env';
import { searchPanelOpen } from '@codemirror/search';
import { EditorView } from '@codemirror/view';
import type { ServiceManager } from '@jupyterlab/services';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { StrictMode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { reloadPage } from '../lib/reload';
import { DISK_CHECK_INTERVAL_MS } from '../lib/saver';
import type { TextDocument } from '../lib/text-document';
import { fakeBackend } from '../test/fakes';
import { textFiles } from '../test/text-files';
import { TextPane } from './TextPane';

Range.prototype.getClientRects ??= () => [] as unknown as DOMRectList;
Range.prototype.getBoundingClientRect ??= () => new DOMRect();

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

async function open(text = 'one\n', props: { onShowData?(): void } = {}, writable = true) {
  const disk = textFiles();
  disk.write('notes.txt', text, writable);
  const backend = fakeBackend({ contents: disk.contents } as unknown as ServiceManager.IManager);
  let doc: TextDocument | undefined;
  const onDocument = vi.fn((d: TextDocument | undefined) => (doc = d));
  const pane = (path: string) => (
    <StrictMode>
      <TextPane backend={backend} path={path} onDocument={onDocument} {...props} />
    </StrictMode>
  );
  const view = render(pane('notes.txt'));
  await screen.findByRole('textbox', { name: 'notes.txt' });
  const editor = () =>
    EditorView.findFromDOM(view.container.querySelector<HTMLElement>('.cm-editor')!)!;
  const type = (insert: string) =>
    act(() => editor().dispatch({ changes: { from: 0, insert }, userEvent: 'input.type' }));
  return { disk, view, editor, type, pane, onDocument, doc: () => doc! };
}

const save = () => screen.getByRole('button', { name: 'Save' });
/** Runs the pane's next check of the file. */
const check = () => act(async () => void window.dispatchEvent(new Event('focus')));

describe('TextPane', () => {
  it('shows the file with one editor, focused, and reports its document', async () => {
    const { view, doc, onDocument } = await open();
    expect(view.container.querySelectorAll('.cm-editor')).toHaveLength(1);
    expect(screen.getByRole('textbox', { name: 'notes.txt' })).toHaveFocus();
    expect(screen.getByTitle('notes.txt')).toHaveTextContent('notes.txt');
    expect(screen.getByRole('status')).toHaveTextContent('');
    expect(save()).toBeDisabled();
    expect(screen.queryByRole('button', { name: 'Show Data' })).toBeNull();
    expect(doc().path).toBe('notes.txt');
    view.unmount();
    expect(onDocument).toHaveBeenLastCalledWith(undefined);
  });

  it('marks unsaved edits and saves them with Save', async () => {
    const { disk, type } = await open();
    type('two ');
    expect(screen.getByRole('status')).toHaveTextContent('Unsaved changes');
    await userEvent.click(save());
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent(''));
    expect(disk.read('notes.txt')).toBe('two one\n');
    expect(save()).toBeDisabled();
  });

  it('offers the two versions of a file that changed on disk', async () => {
    const { disk, type, editor } = await open();
    type('mine ');
    disk.write('notes.txt', 'theirs\n');
    await check();
    expect(await screen.findByRole('alert')).toHaveTextContent('changed on disk');
    await userEvent.click(screen.getByRole('button', { name: 'Use the File on Disk' }));
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
    expect(editor().state.doc.toString()).toBe('theirs\n');

    type('mine ');
    disk.write('notes.txt', 'again\n');
    await check();
    await userEvent.click(await screen.findByRole('button', { name: 'Save Mine' }));
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
    expect(disk.read('notes.txt')).toBe('mine theirs\n');
  });

  it('reloads a change on disk with no edits, on its timer too', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const { disk, editor } = await open();
    disk.write('notes.txt', 'two\n');
    await act(() => vi.advanceTimersByTimeAsync(DISK_CHECK_INTERVAL_MS));
    await waitFor(() => expect(editor().state.doc.toString()).toBe('two\n'));
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('says only Save Mine for a deleted file', async () => {
    const { disk, type } = await open();
    type('x');
    disk.remove('notes.txt');
    await userEvent.click(save());
    expect(await screen.findByRole('alert')).toHaveTextContent('was deleted');
    expect(screen.queryByRole('button', { name: 'Use the File on Disk' })).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Save Mine' }));
    await waitFor(() => expect(disk.exists('notes.txt')).toBe(true));
  });

  it('says a problem, with Try Again', async () => {
    const { disk, type } = await open();
    type('x');
    disk.contents.save.mockRejectedValueOnce(new Error('disk full'));
    await userEvent.click(save());
    expect(await screen.findByRole('alert')).toHaveTextContent('disk full');
    await userEvent.click(screen.getByRole('button', { name: 'Try Again' }));
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
    expect(disk.read('notes.txt')).toBe('xone\n');
  });

  it('is read-only where the file is', async () => {
    const { editor } = await open('one\n', {}, false);
    expect(screen.getByText('Read-only')).toBeVisible();
    expect(editor().state.readOnly).toBe(true);
    expect(save()).toBeDisabled();
  });

  it('keeps the editor and its edits through a rename', async () => {
    const { view, type, pane, editor, doc } = await open();
    type('mine ');
    const before = editor();
    view.rerender(pane('other.py'));
    expect(await screen.findByRole('textbox', { name: 'other.py' })).toBeInTheDocument();
    expect(editor()).toBe(before);
    expect(doc().path).toBe('other.py');
    expect(doc().dirty).toBe(true);
    expect(doc().text()).toBe('mine one\n');
  });

  it('asks before the page closes with unsaved edits, and only then', async () => {
    const { type } = await open();
    const unload = () => {
      const event = new Event('beforeunload', { cancelable: true });
      window.dispatchEvent(event);
      return event.defaultPrevented;
    };
    expect(unload()).toBe(false);
    type('x');
    expect(unload()).toBe(true);
  });

  it('saves before a reload the page starts, and asks when it can’t', async () => {
    const { disk, type } = await open();
    type('x');
    const reload = vi.fn();
    const ask = vi.fn(() => false);
    expect(await act(() => reloadPage(reload, ask))).toBe(true);
    expect(disk.read('notes.txt')).toBe('xone\n');
    expect(ask).not.toHaveBeenCalled();
    type('y');
    disk.contents.save.mockRejectedValueOnce(new Error('disk full'));
    expect(await act(() => reloadPage(reload, ask))).toBe(false);
    expect(ask).toHaveBeenCalled();
  });

  it('opens the editor’s find from beside it, not from another field', async () => {
    const { editor } = await open();
    const field = document.createElement('input');
    document.body.append(field);
    fireEvent.keyDown(field, { key: 'f', code: 'KeyF', keyCode: 70, ctrlKey: true });
    expect(searchPanelOpen(editor().state)).toBe(false);
    field.remove();
    fireEvent.keyDown(save(), { key: 'f', code: 'KeyF', keyCode: 70, ctrlKey: true });
    expect(searchPanelOpen(editor().state)).toBe(true);
  });

  it('turns read-only when the file does', async () => {
    const { disk, editor } = await open();
    disk.chmod('notes.txt', false);
    await check();
    await waitFor(() => expect(editor().state.readOnly).toBe(true));
  });

  it('asks about the disk as the page shows again, and not while hidden', async () => {
    const { disk, editor } = await open();
    disk.write('notes.txt', 'two\n');
    const state = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    await check();
    expect(editor().state.doc.toString()).toBe('one\n');
    state.mockReturnValue('visible');
    await act(async () => void document.dispatchEvent(new Event('visibilitychange')));
    await waitFor(() => expect(editor().state.doc.toString()).toBe('two\n'));
    state.mockRestore();
  });

  it('doesn’t take the focus on a touch screen', async () => {
    vi.spyOn(window, 'matchMedia').mockReturnValue({
      matches: true,
      addListener() {},
      removeListener() {},
      addEventListener() {},
      removeEventListener() {},
    } as unknown as MediaQueryList);
    await open();
    expect(screen.getByRole('textbox', { name: 'notes.txt' })).not.toHaveFocus();
    vi.restoreAllMocks();
  });

  it('doesn’t take the focus from a field in use', async () => {
    const field = document.createElement('input');
    document.body.append(field);
    field.focus();
    await open();
    expect(field).toHaveFocus();
    field.remove();
  });

  it('goes back to the data of a data file', async () => {
    const onShowData = vi.fn();
    await open('a,b\n', { onShowData });
    await userEvent.click(screen.getByRole('button', { name: 'Show Data' }));
    expect(onShowData).toHaveBeenCalled();
  });
});
