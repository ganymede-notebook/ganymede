// The shell's wiring of text files (#1488): what opens in the editor, and what
// happens to its unsaved edits on each way out. The editor and pane are real;
// the backend, its files and the other panes are stand-ins.
import './test/notebook-env';
import { EditorView } from '@codemirror/view';
import { searchPanelOpen } from '@codemirror/search';
import type { Contents } from '@jupyterlab/services';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Backend, BackendConfig } from './lib/backends';
import { loadRecents, recentsKey } from './lib/recents';
import { entry, fakeBackend, fakeServices } from './test/fakes';
import { textFiles } from './test/text-files';

const mocks = vi.hoisted(() => ({
  connect: vi.fn<(c: BackendConfig) => Promise<Backend>>(),
  signedInHere: vi.fn<() => Promise<boolean>>(),
}));
vi.mock('./lib/backends', async importOriginal => ({
  ...(await importOriginal<object>()),
  connect: mocks.connect,
  signedInHere: mocks.signedInHere,
}));
vi.mock('./components/DataPane', () => ({
  DataPane: ({ path, onOpenAsText }: { path: string; onOpenAsText?(): void }) => (
    <div data-testid="data-pane" data-path={path}>
      <button onClick={onOpenAsText}>Open as Text</button>
    </div>
  ),
}));
vi.mock('./components/NotebookPane', () => ({
  NotebookPane: ({ path }: { path: string }) => <div data-testid="pane">{path}</div>,
}));

Range.prototype.getClientRects ??= () => [] as unknown as DOMRectList;
Range.prototype.getBoundingClientRect ??= () => new DOMRect();

const { App } = await import('./App');

let narrow = false;
beforeEach(() => {
  narrow = false;
  mocks.signedInHere.mockReset().mockResolvedValue(false);
  localStorage.clear();
  sessionStorage.clear();
  localStorage.setItem('ganymede-ui:backend', JSON.stringify({ kind: 'ganymede', url: '' }));
  history.replaceState(null, '', '/');
  vi.stubGlobal(
    'matchMedia',
    vi.fn((query: string) => ({
      matches: narrow && query.includes('max-width'),
      addEventListener() {},
      removeEventListener() {},
    })),
  );
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

/** A server whose root holds these files, listed and readable. */
function server(files: Record<string, string>, config?: BackendConfig) {
  const disk = textFiles(files);
  const fake = fakeServices({ '': [] });
  const listed = () =>
    Object.keys(files)
      .concat(['made.txt', 'renamed.txt'])
      .filter((p, i, all) => all.indexOf(p) === i && disk.exists(p));
  const contents = fake.contents as unknown as Record<string, ReturnType<typeof vi.fn>>;
  contents.get = vi.fn(async (path: string, options?: Contents.IFetchOptions) =>
    path === ''
      ? entry({
          name: '',
          path: '',
          type: 'directory',
          content: listed().map(name => entry({ name, type: 'file' })),
        })
      : disk.contents.get(path, options),
  );
  contents.save = disk.contents.save;
  contents.rename = vi.fn(async (from: string, to: string) => {
    disk.move(from, to);
    return disk.contents.get(to, { content: false });
  });
  contents.delete = vi.fn(async (path: string) => disk.remove(path));
  Object.assign(fake.services, { dispose: vi.fn() });
  const backend = fakeBackend(fake.services, config);
  mocks.connect.mockResolvedValue(backend);
  return { disk, backend, contents };
}

const editorView = () => {
  const el = document.querySelector<HTMLElement>('.text-pane .cm-editor');
  return el ? EditorView.findFromDOM(el)! : undefined;
};
const editorText = () => editorView()?.state.doc.toString();
const type = (insert: string) =>
  act(() => editorView()!.dispatch({ changes: { from: 0, insert }, userEvent: 'input.type' }));
const sidebar = () => screen.getByRole('complementary');
const row = (name: string) => within(sidebar()).getByRole('button', { name });
const shows = (text: string) => waitFor(() => expect(editorText()).toBe(text));

async function openText(files: Record<string, string> = { 'notes.txt': 'one\n' }) {
  const made = server(files);
  render(<App />);
  await userEvent.click(await screen.findByRole('button', { name: 'notes.txt' }));
  await shows(files['notes.txt']!);
  return made;
}

describe('text files in the page (#1488)', () => {
  it('opens a text file from the sidebar, names it, and keeps it out of Recents', async () => {
    const { backend } = await openText();
    expect(document.title).toBe('notes.txt');
    expect(location.search).toContain('open=notes.txt');
    expect(location.search).not.toContain('view=');
    expect(screen.queryByTestId('pane')).toBeNull();
    expect(loadRecents(recentsKey(backend.config))).toEqual([]);
  });

  it('opens it in the in-browser backend too', async () => {
    server({ 'notes.txt': 'one\n' }, { kind: 'browser' });
    render(<App />);
    await userEvent.click(await screen.findByRole('button', { name: 'notes.txt' }));
    await shows('one\n');
  });

  it('opens a data file as text and goes back to its data', async () => {
    server({ 'moons.csv': 'a,b\n' });
    render(<App />);
    await userEvent.click(await screen.findByRole('button', { name: 'moons.csv' }));
    await userEvent.click(screen.getByRole('button', { name: 'Open as Text' }));
    await shows('a,b\n');
    expect(location.search).toContain('view=text');
    await userEvent.click(screen.getByRole('button', { name: 'Show Data' }));
    expect(await screen.findByTestId('data-pane')).toBeInTheDocument();
    expect(location.search).not.toContain('view=');
    // The sidebar's row shows the data too, saving the text's edits first.
    await userEvent.click(screen.getByRole('button', { name: 'Open as Text' }));
    await shows('a,b\n');
    type('x');
    await userEvent.click(row('moons.csv'));
    expect(await screen.findByTestId('data-pane')).toBeInTheDocument();
  });

  it('comes back to a data file’s text on reload', async () => {
    server({ 'moons.csv': 'a,b\n' });
    history.replaceState(null, '', '/?open=moons.csv&view=text');
    render(<App />);
    await shows('a,b\n');
    expect(location.search).toContain('view=text');
  });

  it('saves unsaved edits before opening another file', async () => {
    const { disk } = await openText({ 'notes.txt': 'one\n', 'other.txt': 'two\n' });
    type('x');
    await userEvent.click(row('other.txt'));
    await shows('two\n');
    expect(disk.read('notes.txt')).toBe('xone\n');
  });

  it('asks when they can’t be saved: Keep Editing, or Switch Without Saving', async () => {
    const { disk } = await openText({ 'notes.txt': 'one\n', 'other.txt': 'two\n' });
    type('mine ');
    disk.write('notes.txt', 'theirs\n');
    await userEvent.click(row('other.txt'));
    const sheet = await screen.findByRole('dialog', { name: 'Unsaved edits' });
    expect(sheet).toHaveTextContent('Couldn’t save “notes.txt”');
    await userEvent.click(within(sheet).getByRole('button', { name: 'Keep Editing' }));
    expect(editorText()).toBe('mine one\n');
    await userEvent.click(row('other.txt'));
    await userEvent.click(await screen.findByRole('button', { name: 'Switch Without Saving' }));
    await shows('two\n');
    expect(disk.read('notes.txt')).toBe('theirs\n');
  });

  it('saves before switching backend, and asks when it can’t', async () => {
    const { disk } = await openText();
    const connectTo = async () => {
      expect(await act(() => window.ganymede!.command('connect'))).toBe(true);
      await userEvent.click(await screen.findByRole('radio', { name: /This browser/ }));
      await userEvent.click(screen.getByRole('button', { name: 'Connect' }));
    };
    type('x');
    disk.contents.save.mockRejectedValueOnce(new Error('disk full'));
    await connectTo();
    expect(await screen.findByRole('button', { name: 'Keep Editing' })).toBeInTheDocument();
    expect(mocks.connect).toHaveBeenCalledTimes(1);
    await userEvent.click(screen.getByRole('button', { name: 'Keep Editing' }));
    await connectTo();
    await waitFor(() => expect(mocks.connect).toHaveBeenLastCalledWith({ kind: 'browser' }));
    expect(disk.read('notes.txt')).toBe('xone\n');
  });

  it('keeps unsaved edits through a rename in the sidebar', async () => {
    const { disk } = await openText();
    type('x');
    const before = editorView();
    await userEvent.click(screen.getByRole('button', { name: 'Actions for notes.txt' }));
    await userEvent.click(screen.getByRole('menuitem', { name: 'Rename' }));
    await userEvent.clear(screen.getByRole('textbox', { name: /name/i }));
    await userEvent.type(screen.getByRole('textbox', { name: /name/i }), 'renamed.txt{Enter}');
    await waitFor(() => expect(location.search).toContain('open=renamed.txt'));
    expect(editorView()).toBe(before);
    expect(editorText()).toBe('xone\n');
    expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled();
    expect(disk.read('renamed.txt')).toBe('one\n');
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(disk.read('renamed.txt')).toBe('xone\n'));
    expect(disk.exists('notes.txt')).toBe(false);
  });

  it('keeps them, and the text view, through a move the app tells of', async () => {
    const { disk } = await openText();
    type('x');
    disk.move('notes.txt', 'renamed.txt');
    const move = JSON.stringify({ from: 'notes.txt', to: 'renamed.txt' });
    expect(await act(() => window.ganymede!.command('file-moved', move))).toBe(true);
    await waitFor(() => expect(document.title).toBe('renamed.txt'));
    expect(editorText()).toBe('xone\n');
    await act(() => window.ganymede!.command('save'));
    expect(disk.read('renamed.txt')).toBe('xone\n');
  });

  it('closes a deleted file without writing it back', async () => {
    const { disk } = await openText();
    type('x');
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    await userEvent.click(screen.getByRole('button', { name: 'Actions for notes.txt' }));
    await userEvent.click(screen.getByRole('menuitem', { name: 'Delete…' }));
    await waitFor(() => expect(editorView()).toBeUndefined());
    expect(disk.exists('notes.txt')).toBe(false);
    expect(disk.contents.save).not.toHaveBeenCalled();
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('tells the app of unsaved edits; its close discards and Close Notebook saves', async () => {
    const posted: { path: string | null; dirty: boolean }[] = [];
    vi.stubGlobal('webkit', {
      messageHandlers: {
        document: { postMessage: (m: { path: string | null; dirty: boolean }) => posted.push(m) },
      },
    });
    const { disk } = await openText({ 'notes.txt': 'one\n' });
    type('x');
    await waitFor(() => expect(posted.at(-1)).toEqual({ path: 'notes.txt', dirty: true }));
    await act(() => window.ganymede!.command('close'));
    expect(editorView()).toBeUndefined();
    expect(disk.contents.save).not.toHaveBeenCalled();

    await userEvent.click(row('notes.txt'));
    await shows('one\n');
    type('y');
    await act(() => window.ganymede!.command('close-notebook'));
    await waitFor(() => expect(editorView()).toBeUndefined());
    expect(disk.read('notes.txt')).toBe('yone\n');
  });

  it('writes nothing when the app closes it as a save is looking at the file', async () => {
    const { backend, disk } = await openText();
    type('x');
    const get = vi.mocked(backend.services.contents.get);
    const real = get.getMockImplementation()!;
    let release!: () => void;
    const gate = new Promise<void>(resolve => (release = resolve));
    get.mockImplementationOnce(async (...args) => {
      await gate;
      return real(...args);
    });
    fireEvent.keyDown(document.body, { key: 's', code: 'KeyS', keyCode: 83, ctrlKey: true });
    await act(() => window.ganymede!.command('close'));
    await act(async () => release());
    expect(disk.contents.save).not.toHaveBeenCalled();
  });

  it('saves on Cmd-S in the editor and beside it, once', async () => {
    const { disk } = await openText();
    type('x');
    fireEvent.keyDown(editorView()!.contentDOM, {
      key: 's',
      code: 'KeyS',
      keyCode: 83,
      ctrlKey: true,
    });
    await waitFor(() => expect(disk.read('notes.txt')).toBe('xone\n'));
    expect(disk.contents.save).toHaveBeenCalledTimes(1);
    type('y');
    fireEvent.keyDown(document.body, { key: 's', code: 'KeyS', keyCode: 83, ctrlKey: true });
    await waitFor(() => expect(disk.read('notes.txt')).toBe('yxone\n'));
  });

  it('opens the editor’s find on Cmd-F', async () => {
    await openText();
    fireEvent.keyDown(document.body, { key: 'f', code: 'KeyF', keyCode: 70, ctrlKey: true });
    expect(searchPanelOpen(editorView()!.state)).toBe(true);
  });

  it('offers Save and Download in the command palette, and no cell commands', async () => {
    const { disk } = await openText();
    type('x');
    await act(() => window.ganymede!.command('command-palette'));
    const palette = await screen.findByRole('dialog');
    const option = (name: RegExp) => within(palette).getByRole('option', { name });
    expect(option(/^Download/)).not.toHaveAttribute('aria-disabled', 'true');
    expect(option(/^Run All/)).toHaveAttribute('aria-disabled', 'true');
    await userEvent.click(option(/^Save/));
    await waitFor(() => expect(disk.read('notes.txt')).toBe('xone\n'));
  });

  it('closes the narrow window’s floating sidebar once a file is picked', async () => {
    narrow = true;
    server({ 'notes.txt': 'one\n' });
    render(<App />);
    await userEvent.click(await screen.findByRole('button', { name: /sidebar/i }));
    await userEvent.click(await screen.findByRole('button', { name: 'notes.txt' }));
    await shows('one\n');
    expect(screen.queryByTestId('sidebar-scrim')).toBeNull();
  });
});
