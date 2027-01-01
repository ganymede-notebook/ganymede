// The pane around the text editor (#1488): its header, the conflict bar,
// problems, reload guards and the find key.
import '../test/notebook-env';
import { undo } from '@codemirror/commands';
import { searchPanelOpen } from '@codemirror/search';
import { EditorView } from '@codemirror/view';
import type { ServiceManager } from '@jupyterlab/services';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { StrictMode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetHeights } from '../lib/keyboard-bar';
import { resetAppKeyboardForTests } from '../lib/on-screen-keyboard';
import { reloadPage } from '../lib/reload';
import { DISK_CHECK_INTERVAL_MS } from '../lib/saver';
import type { TextDocument } from '../lib/text-document';
import { TOUCH_QUERY } from '../lib/useNarrow';
import { fakeBackend } from '../test/fakes';
import { textFiles } from '../test/text-files';
import { FakeSocket, statusSettings } from '../test/fake-language-server';
import { TextPane, type TextEmmet } from './TextPane';

Range.prototype.getClientRects ??= () => [] as unknown as DOMRectList;
Range.prototype.getBoundingClientRect ??= () => new DOMRect();

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

async function open(
  text = 'one\n',
  props: {
    onShowData?(): void;
    onEmmet?(emmet: TextEmmet | undefined): void;
    onEditingChange?(editing: boolean): void;
  } = {},
  writable = true,
) {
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

  it('gives the page Emmet’s commands for the file, and says what they can’t do (#1526)', async () => {
    let emmet: TextEmmet | undefined;
    const onEmmet = vi.fn((given: TextEmmet | undefined) => (emmet = given));
    const { view } = await open('plain words\n', { onEmmet });
    expect(await act(() => emmet!.expand())).toBe(false);
    expect(screen.getByRole('alert')).toHaveTextContent('no Emmet abbreviation');
    expect(await act(() => emmet!.wrap('div'))).toBe(false);
    expect(screen.getByRole('alert')).toHaveTextContent('Only HTML and JSX');
    view.unmount();
    expect(onEmmet).toHaveBeenLastCalledWith(undefined);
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

/** A pane on a server with a language server for TypeScript. */
async function withServer(
  kind: 'ganymede' | 'browser' = 'ganymede',
  {
    position = { line: 0, character: 4 },
    inPageKernels = false,
    onReferences = undefined as (() => void) | undefined,
    onRenameNotice = undefined as ((message: string) => void) | undefined,
  } = {},
) {
  FakeSocket.all = [];
  const disk = textFiles();
  disk.write('a.ts', 'let a\n', true);
  const serverSettings = statusSettings([{ name: 'ts', languages: ['typescript'] }]);
  const fetched = vi.spyOn(serverSettings, 'fetch');
  const contents = Object.assign(disk.contents, { serverSettings });
  const backend = fakeBackend(
    {
      contents,
      // With kernels in the page, the services' own server is the page's.
      serverSettings: inPageKernels ? statusSettings([]) : serverSettings,
    } as unknown as ServiceManager.IManager,
    kind === 'browser' ? { kind } : undefined,
  );
  let taken = false;
  const takePosition = () => (taken ? undefined : ((taken = true), position));
  const pane = (path: string) => (
    <TextPane
      backend={backend}
      path={path}
      onDocument={() => {}}
      takePosition={takePosition}
      onReferences={onReferences}
      onRenameNotice={onRenameNotice}
    />
  );
  const view = render(pane('a.ts'));
  await screen.findByRole('textbox', { name: 'a.ts' });
  const editor = () =>
    EditorView.findFromDOM(view.container.querySelector<HTMLElement>('.cm-editor')!)!;
  return { disk, view, editor, pane, fetched };
}

async function started() {
  await waitFor(() => expect(FakeSocket.all).toHaveLength(1));
  const socket = FakeSocket.all[0]!;
  act(() =>
    socket.start({ result: { capabilities: { textDocumentSync: 1, renameProvider: true } } }),
  );
  await waitFor(() => expect(socket.methods()).toContain('textDocument/didOpen'));
  return socket;
}

describe('TextPane and language servers (#1513)', () => {
  it('tells the servers of a save, a rename and the closing', async () => {
    const { view, editor, pane } = await withServer();
    const socket = await started();
    act(() => editor().dispatch({ changes: { from: 0, insert: ' ' }, userEvent: 'input.type' }));
    await userEvent.click(save());
    await waitFor(() => expect(socket.methods()).toContain('textDocument/didSave'));
    view.rerender(pane('b.ts'));
    await waitFor(() => expect(socket.of('textDocument/didOpen')).toHaveLength(2));
    expect(socket.of('textDocument/didOpen')[1].textDocument.uri).toBe('file:///root/b.ts');
    view.unmount();
    expect(socket.of('textDocument/didClose').at(-1).textDocument.uri).toBe('file:///root/b.ts');
    expect(socket.readyState).toBe(socket.CLOSED);
  });

  it('shows the position it opens at, and a server’s refusal until dismissed', async () => {
    const { editor } = await withServer();
    expect(editor().state.selection.main.head).toBe(4);
    const socket = await started();
    act(() => void fireEvent.keyDown(editor().contentDOM, { key: 'F2', keyCode: 113 }));
    const input = await screen.findByRole('textbox', { name: 'New name' });
    await userEvent.type(input, 'b{Enter}', { initialSelectionStart: 0, initialSelectionEnd: 1 });
    await waitFor(() => expect(socket.asked('textDocument/rename')).toHaveLength(1));
    const edit = { documentChanges: [{ kind: 'delete', uri: 'file:///root/other.ts' }] };
    await act(async () => socket.answer('textDocument/rename', edit));
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Can’t rename: it would delete the file other.ts.',
    );
    await userEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('asks the in-browser backend for no servers', async () => {
    const { fetched } = await withServer('browser');
    await new Promise(r => setTimeout(r, 30));
    expect(fetched).not.toHaveBeenCalled();
    expect(FakeSocket.all).toEqual([]);
  });

  it('asks the server the files are on, with kernels in the page', async () => {
    await withServer('ganymede', { inPageKernels: true });
    await started();
  });

  it.each([
    [{ line: 9, character: 0 }, 6],
    [{ line: 0, character: 99 }, 5],
  ])('opens at the nearest place to %j', async (position, head) => {
    const { editor } = await withServer('ganymede', { position });
    expect(editor().state.selection.main.head).toBe(head);
  });

  it('takes the focus for a definition’s place on a touch screen', async () => {
    vi.spyOn(window, 'matchMedia').mockReturnValue({
      matches: true,
      addEventListener() {},
      removeEventListener() {},
    } as unknown as MediaQueryList);
    await withServer();
    expect(screen.getByRole('textbox', { name: 'a.ts' })).toHaveFocus();
    vi.restoreAllMocks();
  });

  it.each([
    ['never starts', false],
    ['never answers', true],
  ])('lets a file be typed in and saved while its server %s', async (_, starts) => {
    const { disk, editor } = await withServer();
    await waitFor(() => expect(FakeSocket.all).toHaveLength(1));
    if (starts) await started();
    const type = (insert: string) =>
      act(() => editor().dispatch({ changes: { from: 0, insert }, userEvent: 'input.type' }));
    type('x.');
    type('(');
    await userEvent.click(save());
    await waitFor(() => expect(disk.read('a.ts')).toBe('(x.let a\n'));
    type('y');
    expect(editor().state.doc.toString()).toBe('y(x.let a\n');
  });
});

describe('TextPane and a rename of several files (#1542)', () => {
  const uses = (line: number, character: number) => [
    {
      range: { start: { line, character }, end: { line, character: character + 1 } },
      newText: 'b',
    },
  ];
  const EDIT = {
    changes: { 'file:///root/a.ts': uses(0, 4), 'file:///root/other.ts': uses(0, 0) },
  };

  async function asked(onReferences?: () => void, onRenameNotice?: (message: string) => void) {
    const made = await withServer('ganymede', {
      position: { line: 0, character: 4 },
      onReferences,
      onRenameNotice,
    });
    made.disk.write('other.ts', 'a()\r\n');
    const socket = await started();
    act(() => void fireEvent.keyDown(made.editor().contentDOM, { key: 'F2', keyCode: 113 }));
    const input = await screen.findByRole('textbox', { name: 'New name' });
    await userEvent.type(input, 'b{Enter}', { initialSelectionStart: 0, initialSelectionEnd: 1 });
    await waitFor(() => expect(socket.asked('textDocument/rename')).toHaveLength(1));
    // As from a menu, with the focus away from the editor.
    (document.activeElement as HTMLElement).blur();
    await act(async () => socket.answer('textDocument/rename', EDIT));
    // Asked again once the server has read the other file.
    await waitFor(() => expect(socket.asked('textDocument/rename')).toHaveLength(2));
    await act(async () => socket.answer('textDocument/rename', EDIT));
    const dialog = await screen.findByRole('dialog', { name: 'Rename a to b in 2 files?' });
    const button = (name: string) => within(dialog).getByRole('button', { name });
    const content = () => screen.getByRole('textbox', { name: 'a.ts' });
    return { ...made, socket, dialog, button, content };
  }
  const gone = () => waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());

  it('changes both on Rename, with the editor locked until then and focused after', async () => {
    const onReferences = vi.fn();
    const { disk, editor, button, content } = await asked(onReferences);
    expect(editor().state.readOnly).toBe(true);
    expect(content()).toHaveAttribute('contenteditable', 'false');
    await userEvent.click(button('Rename'));
    await gone();
    expect(disk.read('a.ts')).toBe('let b\n');
    expect(disk.read('other.ts')).toBe('b()\r\n');
    expect(screen.getByText('Renamed in 2 files.').closest('[role="status"]')).not.toBeNull();
    expect(onReferences).toHaveBeenLastCalledWith(undefined);
    expect(editor().state.readOnly).toBe(false);
    expect(content()).toHaveFocus();
  });

  it('changes nothing on Escape, and gives the editor back', async () => {
    const { disk, editor, content } = await asked();
    await userEvent.keyboard('{Escape}');
    await gone();
    expect(editor().state.doc.toString()).toBe('let a\n');
    expect(disk.read('other.ts')).toBe('a()\r\n');
    expect(disk.contents.save).not.toHaveBeenCalled();
    expect(editor().state.readOnly).toBe(false);
    expect(content()).toHaveFocus();
  });

  it('stays up, saying what it writes, until the writing is done', async () => {
    const { disk, button, dialog } = await asked();
    const save = disk.contents.save.getMockImplementation()!;
    let finish!: () => void;
    disk.contents.save.mockImplementation(async (path, body) => {
      if (path === 'other.ts' && !finish) await new Promise<void>(resolve => (finish = resolve));
      return save(path, body);
    });
    await userEvent.click(button('Rename'));
    await waitFor(() => expect(dialog).toHaveTextContent('Saving other.ts…'));
    expect(button('Cancel')).toBeDisabled();
    await act(async () => finish());
    await gone();
  });

  it('undoes this file when it changed on disk, and writes no other', async () => {
    const { disk, editor, button } = await asked();
    disk.write('a.ts', 'theirs\n');
    await userEvent.click(button('Rename'));
    await gone();
    expect(editor().state.doc.toString()).toBe('let a\n');
    expect(disk.read('a.ts')).toBe('theirs\n');
    expect(disk.read('other.ts')).toBe('a()\r\n');
    expect(screen.getByText(/No other file was written/)).toHaveTextContent(
      'the change here was undone. a.ts changed on disk.',
    );
    // Undone, not edited back.
    expect(undo(editor())).toBe(false);
  });

  /** Whether a reload or closing of the page is asked about. */
  const held = () => !window.dispatchEvent(new Event('beforeunload', { cancelable: true }));

  it('holds a reload or closing of the page while it writes', async () => {
    const { disk, button } = await asked();
    const save = disk.contents.save.getMockImplementation()!;
    let finish!: () => void;
    disk.contents.save.mockImplementation(async (path, body) => {
      if (path === 'other.ts') await new Promise<void>(resolve => (finish = resolve));
      return save(path, body);
    });
    expect(held()).toBe(false);
    await userEvent.click(button('Rename'));
    await waitFor(() => expect(finish).toBeDefined());
    expect(held()).toBe(true);
    const reload = vi.fn();
    const reloading = reloadPage(reload, () => true);
    await new Promise(r => setTimeout(r, 30));
    expect(reload).not.toHaveBeenCalled();
    await act(async () => finish());
    await reloading;
    expect(reload).toHaveBeenCalled();
    expect(held()).toBe(false);
  });

  it('writes no further file once the pane is closed while writing', async () => {
    const notice = vi.fn();
    const { disk, view, button } = await asked(undefined, notice);
    const save = disk.contents.save.getMockImplementation()!;
    let finish!: () => void;
    disk.contents.save.mockImplementation(async (path, body) => {
      await new Promise<void>(resolve => (finish = resolve));
      return save(path, body);
    });
    await userEvent.click(button('Rename'));
    await waitFor(() => expect(disk.contents.save).toHaveBeenCalledTimes(1));
    view.unmount();
    await act(async () => finish());
    await new Promise(r => setTimeout(r, 30));
    expect(disk.contents.save).toHaveBeenCalledTimes(1);
    expect(disk.read('other.ts')).toBe('a()\r\n');
    expect(notice).toHaveBeenCalledWith(
      'Renamed in a.ts, but not in other.ts: the file was closed.',
    );
  });

  it('makes one rename of several files at a time', async () => {
    const made = await withServer();
    made.disk.write('other.ts', 'a()\r\n');
    const socket = await started();
    const get = made.disk.contents.get.getMockImplementation()!;
    let finish!: () => void;
    made.disk.contents.get.mockImplementation(async (path, options) => {
      if (path === 'other.ts' && !finish) await new Promise<void>(resolve => (finish = resolve));
      return get(path, options);
    });
    for (const times of [1, 2]) {
      act(() => void fireEvent.keyDown(made.editor().contentDOM, { key: 'F2', keyCode: 113 }));
      const input = await screen.findByRole('textbox', { name: 'New name' });
      await userEvent.type(input, 'b{Enter}', { initialSelectionStart: 0, initialSelectionEnd: 1 });
      await waitFor(() => expect(socket.asked('textDocument/rename')).toHaveLength(times * 2 - 1));
      await act(async () => socket.answer('textDocument/rename', EDIT));
      // Each asks again once the server has read the other file.
      await waitFor(() => expect(socket.asked('textDocument/rename')).toHaveLength(times * 2));
      await act(async () => socket.answer('textDocument/rename', EDIT));
      if (times === 1) await waitFor(() => expect(finish).toBeDefined());
    }
    expect(screen.getByRole('alert')).toHaveTextContent('another rename is under way');
    await act(async () => finish());
    expect(await screen.findByRole('dialog')).toBeInTheDocument();
    // Once that one is over, the next is taken.
    await userEvent.keyboard('{Escape}');
    await userEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    act(() => void fireEvent.keyDown(made.editor().contentDOM, { key: 'F2', keyCode: 113 }));
    const input = await screen.findByRole('textbox', { name: 'New name' });
    await userEvent.type(input, 'b{Enter}', { initialSelectionStart: 0, initialSelectionEnd: 1 });
    for (const times of [5, 6]) {
      await waitFor(() => expect(socket.asked('textDocument/rename')).toHaveLength(times));
      await act(async () => socket.answer('textDocument/rename', EDIT));
    }
    expect(await screen.findByRole('dialog')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('writes nothing once the pane is closed', async () => {
    const { disk, view } = await asked();
    const errors = vi.spyOn(console, 'error');
    view.unmount();
    await new Promise(r => setTimeout(r, 30));
    expect(disk.contents.save).not.toHaveBeenCalled();
    expect(errors).not.toHaveBeenCalled();
  });
});

describe('the key row over the on-screen keyboard (ganymede#1624)', () => {
  afterEach(() => {
    resetHeights();
    resetAppKeyboardForTests();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  /** Where the pane ends, in client coordinates. */
  let paneBottom = 790;
  let viewport: EventTarget & { height: number; offsetTop: number; scale: number };
  /** The observers there are, and what each watches. */
  let observers: Map<() => void, Set<Element>>;

  beforeEach(() => {
    paneBottom = 790;
    viewport = Object.assign(new EventTarget(), { height: 800, offsetTop: 0, scale: 1 });
    observers = new Map();
    vi.stubGlobal(
      'ResizeObserver',
      class {
        watched = new Set<Element>();
        constructor(callback: () => void) {
          observers.set(callback, this.watched);
        }
        observe(element: Element) {
          this.watched.add(element);
        }
        unobserve(element: Element) {
          this.watched.delete(element);
        }
        disconnect() {
          this.watched.clear();
        }
      },
    );
    vi.stubGlobal('visualViewport', viewport);
    vi.stubGlobal('innerHeight', 800);
    vi.stubGlobal('requestAnimationFrame', (f: FrameRequestCallback) => setTimeout(f, 0));
    vi.stubGlobal('cancelAnimationFrame', (id: number) => clearTimeout(id));
    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: query === TOUCH_QUERY,
      addListener: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
    }));
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
      this: HTMLElement,
    ) {
      return new DOMRect(0, 0, 400, this.className === 'text-pane' ? paneBottom : 0);
    });
  });

  const move = async (to: { height?: number; offsetTop?: number }) => {
    await act(async () => {
      Object.assign(viewport, to);
      viewport.dispatchEvent(new Event('resize'));
      await new Promise(r => setTimeout(r, 50));
    });
  };

  /** A focused pane with the keyboard up, and the box its margin goes on. */
  async function typing(props: Parameters<typeof open>[1] = {}) {
    const opened = await open('one\n', props);
    const box = opened.view.container.querySelector<HTMLElement>('.file-editor')!;
    act(() => opened.editor().focus());
    await move({ height: 450 });
    // The pane ends at 790, the row starts at 450 - 48.
    await waitFor(() => expect(box.style.marginBottom).toBe('388px'));
    return { ...opened, box };
  }

  it('makes the editor shorter by what the row covers of the pane', async () => {
    const { editor, box } = await typing();
    expect(screen.getByRole('toolbar', { name: 'Keys' })).toBeInTheDocument();
    await move({ height: 500 });
    expect(box.style.marginBottom).toBe('338px');
    act(() => editor().contentDOM.blur());
    await move({ height: 800 });
    expect(box.style.marginBottom).toBe('');
    expect(screen.queryByRole('toolbar')).toBeNull();
  });

  it('shows the cursor as the row appears and as less can be seen, not on a pan', async () => {
    const reveal = vi.spyOn(EditorView, 'scrollIntoView');
    const { box } = await typing();
    expect(reveal).toHaveBeenCalled();
    reveal.mockClear();
    await move({ offsetTop: 100 });
    expect(box.style.marginBottom).toBe('288px');
    await move({ offsetTop: 0 });
    expect(box.style.marginBottom).toBe('388px');
    expect(reveal).not.toHaveBeenCalled();
    await move({ height: 420 });
    expect(reveal).toHaveBeenCalledTimes(1);
  });

  it('follows the pane as it is resized', async () => {
    const { view, box } = await typing();
    const pane = view.container.querySelector('.text-pane')!;
    paneBottom = 690;
    act(() => {
      for (const [callback, watched] of observers) if (watched.has(pane)) callback();
    });
    expect(box.style.marginBottom).toBe('288px');
  });

  it('says when the editor takes the row, and no longer as the pane goes', async () => {
    const onEditingChange = vi.fn();
    const { view } = await typing({ onEditingChange });
    expect(onEditingChange).toHaveBeenLastCalledWith(true);
    view.unmount();
    expect(onEditingChange).toHaveBeenLastCalledWith(false);
  });
});
