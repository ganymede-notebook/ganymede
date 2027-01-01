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
  download: vi.fn<(name: string, text: string) => void>(),
  mountEvent: undefined as undefined | ((event: { action: string; name: string }) => void),
  connect: vi.fn<(c: BackendConfig) => Promise<Backend>>(),
  /** The server's mounts, when it has some. */
  mounts: null as null | { name: string; writable: boolean }[],
  signedInHere: vi.fn<() => Promise<boolean>>(),
}));
vi.mock('./lib/backends', async importOriginal => ({
  ...(await importOriginal<object>()),
  connect: mocks.connect,
  signedInHere: mocks.signedInHere,
}));
vi.mock('./lib/download', () => ({ downloadFile: mocks.download }));
vi.mock('./lib/mounts', async importOriginal => ({
  ...(await importOriginal<object>()),
  useMounts: (backend: unknown, onEvent: typeof mocks.mountEvent) => {
    // The sidebar asks too, of no backend, when the page gives it the mounts.
    if (backend) mocks.mountEvent = onEvent;
    return mocks.mounts;
  },
}));
vi.mock('./components/DataPane', () => ({
  DataPane: ({
    path,
    onOpenAsText,
    onOpenNotebook,
    opensLargeText,
  }: {
    path: string;
    onOpenAsText?(): void;
    onOpenNotebook(path: string): void;
    opensLargeText?: boolean;
  }) => (
    <div data-testid="data-pane" data-path={path} data-large={String(!!opensLargeText)}>
      <button onClick={onOpenAsText}>Open as Text</button>
      <button onClick={() => onOpenNotebook('notes.ipynb')}>New Notebook from File</button>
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
  mocks.mounts = null;
  mocks.signedInHere.mockReset().mockResolvedValue(false);
  mocks.download.mockReset();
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
      .concat(['made.txt', 'renamed.txt', 'notes.ipynb'])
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
  contents.newUntitled = disk.contents.newUntitled;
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
// The first test to show a file waits for the pane's chunk to load, which
// takes seconds on a busy machine.
vi.setConfig({ testTimeout: 20_000 });
const shows = (text: string) => waitFor(() => expect(editorText()).toBe(text), { timeout: 10_000 });
/** Picks a button of the Unsaved sheet, or of the connect sheet's same question. */
const choose = async (name: string) => {
  const ask = await screen.findByRole('dialog');
  await userEvent.click(within(ask).getByRole('button', { name }));
};
const rename = async (from: string, to: string) => {
  await userEvent.click(screen.getByRole('button', { name: `Actions for ${from}` }));
  await userEvent.click(screen.getByRole('menuitem', { name: 'Rename' }));
  await userEvent.clear(screen.getByRole('textbox', { name: /name/i }));
  await userEvent.type(screen.getByRole('textbox', { name: /name/i }), `${to}{Enter}`);
};
/** Holds the next call of `fn` until released, before it does anything. */
function holdCall(fn: ReturnType<typeof vi.fn>) {
  const real = fn.getMockImplementation() as (...args: unknown[]) => unknown;
  let release!: () => void;
  const gate = new Promise<void>(resolve => (release = resolve));
  // Typed for any method: the mock itself takes what its callers give.
  fn.mockImplementationOnce(((...args: unknown[]) => gate.then(() => real(...args))) as never);
  return release;
}
const ctrlS = () =>
  fireEvent.keyDown(document.body, { key: 's', code: 'KeyS', keyCode: 83, ctrlKey: true });
const palette = async () => {
  await act(() => window.ganymede!.command('command-palette'));
  const dialog = await screen.findByRole('dialog');
  return (name: RegExp) => within(dialog).getByRole('option', { name });
};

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
    // Show Data asks about the edit, and so does the sidebar's row.
    await userEvent.click(screen.getByRole('button', { name: 'Show Data' }));
    await choose('Cancel');
    expect(editorText()).toBe('xa,b\n');
    await userEvent.click(row('moons.csv'));
    await choose('Don’t Save');
    expect(await screen.findByTestId('data-pane')).toBeInTheDocument();
  });

  it('comes back to a data file’s text on reload', async () => {
    server({ 'moons.csv': 'a,b\n' });
    history.replaceState(null, '', '/?open=moons.csv&view=text');
    render(<App />);
    await shows('a,b\n');
    expect(location.search).toContain('view=text');
  });

  it('asks before opening another file: Cancel, Save, or Don’t Save', async () => {
    const { disk } = await openText({ 'notes.txt': 'one\n', 'other.txt': 'two\n' });
    type('x');
    await userEvent.click(row('other.txt'));
    const sheet = await screen.findByRole('dialog', { name: 'Unsaved edits' });
    expect(sheet).toHaveTextContent('Save the changes to “notes.txt”?');
    expect(within(sheet).getByRole('button', { name: 'Save' })).toHaveFocus();
    expect(disk.contents.save).not.toHaveBeenCalled();
    await choose('Cancel');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(editorText()).toBe('xone\n');
    expect(disk.contents.save).not.toHaveBeenCalled();

    await userEvent.click(row('other.txt'));
    await choose('Save');
    await shows('two\n');
    expect(disk.read('notes.txt')).toBe('xone\n');

    type('y');
    await userEvent.click(row('notes.txt'));
    await choose('Don’t Save');
    await shows('xone\n');
    expect(disk.read('other.txt')).toBe('two\n');
  });

  it('keeps the file open and says why when Save fails', async () => {
    const { disk } = await openText({ 'notes.txt': 'one\n', 'other.txt': 'two\n' });
    type('mine ');
    disk.write('notes.txt', 'theirs\n');
    await userEvent.click(row('other.txt'));
    await choose('Save');
    const sheet = await screen.findByRole('dialog', { name: 'Unsaved edits' });
    expect(sheet).toHaveTextContent('Couldn’t save “notes.txt”. It changed on disk.');
    await choose('Keep Editing');
    expect(editorText()).toBe('mine one\n');
    expect(document.title).toBe('notes.txt');

    await act(() => window.ganymede!.command('close-notebook'));
    disk.contents.get.mockRejectedValueOnce(new Error('offline'));
    await choose('Save');
    expect(await screen.findByRole('dialog')).toHaveTextContent('could not be saved: offline.');
    await choose('Switch Without Saving');
    await waitFor(() => expect(editorView()).toBeUndefined());
    expect(disk.read('notes.txt')).toBe('theirs\n');
  });

  it('asks before switching backend', async () => {
    const { disk } = await openText();
    const connectTo = async () => {
      expect(await act(() => window.ganymede!.command('connect'))).toBe(true);
      await userEvent.click(await screen.findByRole('radio', { name: /This browser/ }));
      await userEvent.click(screen.getByRole('button', { name: 'Connect' }));
      expect(
        await screen.findByText('Save the changes to “notes.txt”? If you don’t, they are lost.'),
      ).toBeInTheDocument();
    };
    type('x');
    await connectTo();
    await choose('Cancel');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(editorText()).toBe('xone\n');

    await connectTo();
    disk.contents.save.mockRejectedValueOnce(new Error('disk full'));
    await choose('Save');
    expect(await screen.findByRole('dialog')).toHaveTextContent('could not be saved: disk full.');
    expect(mocks.connect).toHaveBeenCalledTimes(1);
    await choose('Keep Editing');

    await connectTo();
    await choose('Save');
    await waitFor(() => expect(mocks.connect).toHaveBeenLastCalledWith({ kind: 'browser' }));
    expect(disk.read('notes.txt')).toBe('xone\n');
  });

  it('switches backend without saving when told not to', async () => {
    const { disk } = await openText();
    type('x');
    await act(() => window.ganymede!.command('connect'));
    await userEvent.click(await screen.findByRole('radio', { name: /This browser/ }));
    await userEvent.click(screen.getByRole('button', { name: 'Connect' }));
    await choose('Don’t Save');
    await waitFor(() => expect(mocks.connect).toHaveBeenLastCalledWith({ kind: 'browser' }));
    expect(disk.contents.save).not.toHaveBeenCalled();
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

  it('tells the app of unsaved edits; its close discards and Close Notebook asks', async () => {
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
    expect(disk.contents.save).not.toHaveBeenCalled();
    await choose('Save');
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

  it('names the file in the toolbar, with nothing to run or share', async () => {
    await openText();
    const bar = screen.getByRole('banner');
    expect(within(bar).getByText('notes.txt')).toBeInTheDocument();
    expect(within(bar).queryByText('Ganymede')).toBeNull();
    for (const name of ['Run Cell', 'More run actions', 'Interrupt', 'Share']) {
      expect(within(bar).getByRole('button', { name })).toBeDisabled();
    }
    expect(bar.querySelector('.run-group')).toHaveClass('off');
  });

  it.each(['another file', 'another server'])(
    'goes nowhere when Cancel comes during the save (%s)',
    async way => {
      const { disk } = await openText({ 'notes.txt': 'one\n', 'other.txt': 'two\n' });
      type('x');
      if (way === 'another file') await userEvent.click(row('other.txt'));
      else {
        await act(() => window.ganymede!.command('connect'));
        await userEvent.click(await screen.findByRole('radio', { name: /This browser/ }));
        await userEvent.click(screen.getByRole('button', { name: 'Connect' }));
      }
      const release = holdCall(disk.contents.save);
      await choose('Save');
      const ask = await screen.findByRole('alert');
      expect(within(ask).getByRole('button', { name: 'Saving…' })).toBeDisabled();
      expect(within(ask).getByRole('button', { name: 'Don’t Save' })).toBeDisabled();
      await choose('Cancel');
      await act(async () => release());
      await act(() => new Promise(resolve => setTimeout(resolve, 0)));
      expect(disk.read('notes.txt')).toBe('xone\n');
      expect(document.title).toBe('notes.txt');
      expect(mocks.connect).toHaveBeenCalledTimes(1);
    },
  );

  it('saves for the app’s Save hook', async () => {
    const { disk } = await openText();
    type('x');
    expect(await act(() => window.ganymede!.save())).toBe(true);
    expect(disk.read('notes.txt')).toBe('xone\n');
  });

  it('saves before a rename that makes it a notebook', async () => {
    const { disk } = await openText();
    type('x');
    await rename('notes.txt', 'notes.ipynb');
    await waitFor(() => expect(disk.exists('notes.ipynb')).toBe(true));
    expect(disk.read('notes.ipynb')).toBe('xone\n');
  });

  it('holds a save until a rename is done, so the old file isn’t made again', async () => {
    const { disk, contents } = await openText();
    type('x');
    const release = holdCall(contents.rename!);
    await rename('notes.txt', 'renamed.txt');
    await waitFor(() => expect(contents.rename).toHaveBeenCalled());
    ctrlS();
    await act(() => new Promise(resolve => setTimeout(resolve, 0)));
    expect(disk.contents.save).not.toHaveBeenCalled();
    await act(async () => release());
    await waitFor(() => expect(disk.read('renamed.txt')).toBe('xone\n'));
    expect(disk.exists('notes.txt')).toBe(false);
  });

  it('writes nothing for a save still looking when the file is deleted', async () => {
    const { disk } = await openText();
    type('x');
    const release = holdCall(disk.contents.get);
    ctrlS();
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    await userEvent.click(screen.getByRole('button', { name: 'Actions for notes.txt' }));
    // The delete is held too, so the look answers while the file is still there.
    const { contents } = await mocks.connect.mock.results[0]!.value.then(
      (b: Backend) => b.services,
    );
    const releaseDelete = holdCall(contents.delete as unknown as ReturnType<typeof vi.fn>);
    await userEvent.click(screen.getByRole('menuitem', { name: 'Delete…' }));
    await act(async () => release());
    expect(disk.contents.save).not.toHaveBeenCalled();
    await act(async () => releaseDelete());
    await waitFor(() => expect(editorView()).toBeUndefined());
  });

  it('writes nothing once its mounted folder is removed', async () => {
    const { disk } = await openText();
    type('x');
    const release = holdCall(disk.contents.get);
    ctrlS();
    act(() => mocks.mountEvent!({ action: 'removed', name: 'notes.txt' }));
    await act(async () => release());
    expect(editorView()).toBeUndefined();
    expect(disk.contents.save).not.toHaveBeenCalled();
  });

  it('leaves the file of the server switched to where it is, after a late rename', async () => {
    const { disk, contents, backend } = await openText();
    const release = holdCall(contents.rename!);
    await rename('notes.txt', 'renamed.txt');
    await waitFor(() => expect(contents.rename).toHaveBeenCalled());
    // The same files, on another backend.
    const next = fakeBackend(backend.services, { kind: 'browser' });
    mocks.connect.mockResolvedValue(next);
    await act(() => window.ganymede!.command('connect'));
    await userEvent.click(await screen.findByRole('radio', { name: /This browser/ }));
    await userEvent.click(screen.getByRole('button', { name: 'Connect' }));
    await waitFor(() => expect(editorView()).toBeUndefined());
    await userEvent.click(await screen.findByRole('button', { name: 'notes.txt' }));
    await shows('one\n');
    await act(async () => release());
    await act(() => new Promise(resolve => setTimeout(resolve, 0)));
    expect(disk.exists('renamed.txt')).toBe(true);
    expect(document.title).toBe('notes.txt');
    expect(document.querySelector('.text-pane .data-name')).toHaveTextContent('notes.txt');
  });

  it('downloads it, edits and all, from the palette', async () => {
    await openText();
    type('x');
    await userEvent.click((await palette())(/^Download/));
    expect(mocks.download.mock.calls[0]!.slice(0, 2)).toEqual(['notes.txt', 'xone\n']);
  });

  it('closes it from the palette, asking about its edits', async () => {
    await openText();
    type('x');
    await userEvent.click((await palette())(/^Close File/));
    expect(await screen.findByRole('button', { name: 'Don’t Save' })).toBeInTheDocument();
  });

  it('offers no Save in the palette for a read-only file', async () => {
    const { disk } = server({ 'notes.txt': 'one\n' });
    disk.write('notes.txt', 'one\n', false);
    render(<App />);
    await userEvent.click(await screen.findByRole('button', { name: 'notes.txt' }));
    await shows('one\n');
    expect((await palette())(/^Save/)).toHaveAttribute('aria-disabled', 'true');
  });

  it('says where browser storage keeps a text file', async () => {
    server({ 'notes.txt': 'one\n' }, { kind: 'browser' });
    render(<App />);
    await userEvent.click(await screen.findByRole('button', { name: 'notes.txt' }));
    await shows('one\n');
    expect(await screen.findByRole('note')).toHaveTextContent(/browser/);
  });

  it('says a text file dropped on the editor isn’t taken', async () => {
    await openText();
    const file = new File(['x'], 'drop.txt');
    fireEvent.drop(editorView()!.contentDOM, { dataTransfer: { files: [file], types: ['Files'] } });
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Only notebooks (.ipynb) can be dropped here, not “drop.txt”.',
    );
    expect(editorText()).toBe('one\n');
  });

  it.each([false, true])('tells the data view who opens large text (app: %s)', async app => {
    if (app) {
      vi.stubGlobal('webkit', { messageHandlers: { openFile: { postMessage: () => {} } } });
    }
    server({ 'moons.csv': 'a,b\n' });
    render(<App />);
    await userEvent.click(await screen.findByRole('button', { name: 'moons.csv' }));
    expect(await screen.findByTestId('data-pane')).toHaveAttribute('data-large', String(app));
  });
});

describe('New Text File (#1599)', () => {
  /** Runs the page's command once the backend is connected, and answers with it. */
  const make = async (name?: string) => {
    let made: unknown;
    await act(async () => {
      made = await window.ganymede!.command('new-text-file', name);
    });
    return made;
  };
  const connected = async () => {
    const made = server({ 'notes.txt': 'one\n' });
    render(<App />);
    await screen.findByRole('button', { name: 'notes.txt' });
    return made;
  };
  const fromSidebar = async (name: string) => {
    await userEvent.click(within(sidebar()).getByRole('button', { name: 'New Text File…' }));
    await within(sidebar()).findByRole('textbox', { name: 'Name of the new text file' });
    // Typing replaces the stem, which is selected.
    await userEvent.keyboard(`${name}{Enter}`);
  };

  it('makes an empty file from the sidebar and opens it in the editor', async () => {
    const { disk } = await connected();
    await fromSidebar('made');
    await shows('');
    expect(document.title).toBe('made.txt');
    expect(disk.read('made.txt')).toBe('');
  });

  it('saves straight to the name in browser storage, whose untitled names replace', async () => {
    const { disk, contents } = server({}, { kind: 'browser' });
    render(<App />);
    // Connected once the listing shows.
    await screen.findByText('No files');
    expect(await make('a.txt')).toBe(true);
    expect(disk.exists('a.txt')).toBe(true);
    expect(contents.newUntitled).not.toHaveBeenCalled();
  });

  it('opens a data file as text, not in the data view', async () => {
    const { disk } = await connected();
    expect(await make('a.json')).toBe(true);
    await shows('');
    expect(location.search).toContain('view=text');
    expect(screen.queryByTestId('data-pane')).toBeNull();
    expect(disk.exists('a.json')).toBe(true);
  });

  it('opens in the app’s own editor where there is one', async () => {
    const opened: unknown[] = [];
    vi.stubGlobal('webkit', {
      messageHandlers: { openFile: { postMessage: (m: unknown) => opened.push(m) } },
    });
    await connected();
    expect(await make('a.csv')).toBe(true);
    expect(opened).toEqual([{ path: 'a.csv' }]);
    expect(editorView()).toBeUndefined();
  });

  it('says why a command couldn’t make it, and keeps the file that is there', async () => {
    const { disk } = await connected();
    expect(await make('notes.txt')).toBe(false);
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Couldn’t make a text file: “notes.txt” already exists. Choose another name.',
    );
    expect(disk.read('notes.txt')).toBe('one\n');
  });

  it('asks for the name in the palette when the command has none', async () => {
    const { disk } = await connected();
    expect(await make()).toBe(true);
    const field = within(await screen.findByRole('dialog')).getByRole<HTMLInputElement>('textbox');
    expect(field.value).toBe('untitled.txt');
    expect([field.selectionStart, field.selectionEnd]).toEqual([0, 'untitled'.length]);
    await userEvent.keyboard('made{Enter}');
    await shows('');
    expect(disk.exists('made.txt')).toBe(true);
  });

  it('asks about unsaved edits before opening it, and keeps the file if cancelled', async () => {
    const { disk } = await openText();
    type('x');
    await fromSidebar('made');
    await choose('Cancel');
    expect(editorText()).toBe('xone\n');
    expect(disk.exists('made.txt')).toBe(true);
  });

  /** Runs the command with the save held; `finish` lets it go and answers. */
  const held = async (contents: Record<string, ReturnType<typeof vi.fn>>, name = 'made.txt') => {
    const release = holdCall(contents.newUntitled!);
    const made = window.ganymede!.command('new-text-file', name);
    await waitFor(() => expect(contents.newUntitled).toHaveBeenCalled());
    return async () => {
      let answer: unknown;
      await act(async () => {
        release();
        answer = await made;
      });
      return answer;
    };
  };

  it('makes the palette’s file in the folder the sidebar shows', async () => {
    const { disk, contents } = server({});
    const get = contents.get!.getMockImplementation() as (...args: unknown[]) => unknown;
    contents.get!.mockImplementation((async (path: string, options?: unknown) => {
      if (path !== '' && path !== 'moons') return get(path, options);
      const content = path ? [] : [entry({ name: 'moons', type: 'directory' })];
      return entry({ name: path, path, type: 'directory', content });
    }) as never);
    render(<App />);
    await userEvent.click(await screen.findByRole('button', { name: 'moons' }));
    await screen.findByText('No files');
    expect(await make()).toBe(true);
    await screen.findByRole('dialog');
    await userEvent.keyboard('made{Enter}');
    await shows('');
    expect(disk.exists('moons/made.txt')).toBe(true);
    expect(disk.exists('made.txt')).toBe(false);
  });

  it('makes it in a writable mount at a multi-root server’s root', async () => {
    mocks.mounts = [
      { name: 'Archive', writable: false },
      { name: 'Ganymede', writable: true },
    ];
    const { disk } = await connected();
    expect(await make('made.txt')).toBe(true);
    expect(disk.exists('Ganymede/made.txt')).toBe(true);
    expect(disk.exists('made.txt')).toBe(false);
  });

  it.each(['a click on a file', 'New Notebook from File'])(
    'isn’t opened over what %s showed while it was made',
    async what => {
      const { disk, contents } = server({ 'notes.txt': 'one\n', 'moons.csv': 'a,b\n' });
      render(<App />);
      await userEvent.click(await screen.findByRole('button', { name: 'moons.csv' }));
      await screen.findByTestId('data-pane');
      const finish = await held(contents);
      if (what === 'a click on a file') {
        await userEvent.click(row('notes.txt'));
        await shows('one\n');
      } else {
        await userEvent.click(screen.getByRole('button', { name: what }));
        await screen.findByTestId('pane');
      }
      const shown = document.title;
      expect(await finish()).toBe(false);
      expect(document.title).toBe(shown);
      expect(disk.exists('made.txt')).toBe(true);
    },
  );

  it('leaves the Unsaved question of a file picked while it was made', async () => {
    const { contents } = await openText({ 'notes.txt': 'one\n', 'other.txt': 'two\n' });
    const finish = await held(contents);
    type('x');
    await userEvent.click(row('other.txt'));
    await screen.findByRole('dialog');
    expect(await finish()).toBe(false);
    await choose('Don’t Save');
    await shows('two\n');
  });

  it.each(['succeeds', 'fails'])(
    'does nothing on the next server when a create that %s was held',
    async how => {
      const { contents, backend } = await connected();
      if (how === 'fails') {
        // What the held create goes on to do.
        contents.newUntitled!.mockImplementation((async () => {
          throw new Error('disk full');
        }) as never);
      }
      const finish = await held(contents);
      mocks.connect.mockResolvedValue(fakeBackend(backend.services, { kind: 'browser' }));
      await act(() => window.ganymede!.command('connect'));
      await userEvent.click(await screen.findByRole('radio', { name: /This browser/ }));
      await userEvent.click(screen.getByRole('button', { name: 'Connect' }));
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
      await screen.findByRole('button', { name: 'notes.txt' });
      expect(await finish()).toBe(false);
      expect(screen.queryByRole('alert')).toBeNull();
      expect(editorView()).toBeUndefined();
    },
  );

  it('closes a floating sidebar once the file opens', async () => {
    narrow = true;
    await connected();
    await act(() => window.ganymede!.command('toggle-sidebar'));
    const open = () => !document.querySelector('.window')!.matches('.sidebar-collapsed');
    expect(open()).toBe(true);
    await fromSidebar('made');
    await shows('');
    await waitFor(() => expect(open()).toBe(false));
  });

  it('clears the last failure’s notice as it makes the next', async () => {
    // The app's own editor: the page's open path, which also clears it, stays.
    vi.stubGlobal('webkit', { messageHandlers: { openFile: { postMessage: () => {} } } });
    await connected();
    expect(await make('notes.txt')).toBe(false);
    await screen.findByRole('alert');
    expect(await make('made.txt')).toBe(true);
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it.each(['show-settings', 'command-palette'])(
    'doesn’t ask for a name over what %s shows',
    async command => {
      await connected();
      await act(() => window.ganymede!.command(command));
      await screen.findByRole('dialog');
      expect(await make()).toBe(false);
      expect(screen.getAllByRole('dialog')).toHaveLength(1);
    },
  );

  it('doesn’t ask for a name in a read-only folder', async () => {
    const { contents } = server({ 'notes.txt': 'one\n' });
    const get = contents.get!.getMockImplementation() as (...args: unknown[]) => unknown;
    contents.get!.mockImplementation((async (path: string, options?: unknown) => {
      const model = (await get(path, options)) as Contents.IModel;
      return path === '' ? { ...model, writable: false } : model;
    }) as never);
    render(<App />);
    await screen.findByRole('button', { name: 'New Text File (read-only folder)' });
    // The page hears of it in an effect after the sidebar shows it.
    await act(async () => {});
    expect(await make()).toBe(false);
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});
