// The shell's wiring of language servers in text files (#1513): a definition
// in another file opens as a sidebar click does, and the palette lists what
// the servers can do. The pane, the editor and the client are real; the
// server's files and sockets are stand-ins.
import './test/notebook-env';
import { EditorView } from '@codemirror/view';
import type { Contents } from '@jupyterlab/services';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Backend, BackendConfig } from './lib/backends';
import { FakeSocket, statusSettings } from './test/fake-language-server';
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
vi.mock('./components/NotebookPane', () => ({
  NotebookPane: ({ path }: { path: string }) => <div data-testid="pane">{path}</div>,
}));

Range.prototype.getClientRects ??= () => [] as unknown as DOMRectList;
Range.prototype.getBoundingClientRect ??= () => new DOMRect();

const { App } = await import('./App');

beforeEach(() => {
  FakeSocket.all = [];
  mocks.signedInHere.mockReset().mockResolvedValue(false);
  localStorage.clear();
  sessionStorage.clear();
  localStorage.setItem('ganymede-ui:backend', JSON.stringify({ kind: 'ganymede', url: '' }));
  history.replaceState(null, '', '/');
  vi.stubGlobal(
    'matchMedia',
    vi.fn(() => ({ matches: false, addEventListener() {}, removeEventListener() {} })),
  );
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const FILES = {
  'main.ts': 'use(area)\n',
  'lib.ts': 'const x = 1\nconst area = 2\n',
  'data.csv': 'a,b\nc,area\n',
};

async function open() {
  const disk = textFiles(FILES);
  const fake = fakeServices({ '': [] });
  const contents = fake.contents as unknown as Record<string, unknown>;
  contents.get = vi.fn(async (path: string, options?: Contents.IFetchOptions) =>
    path === ''
      ? entry({
          name: '',
          path: '',
          type: 'directory',
          content: Object.keys(FILES).map(name => entry({ name, type: 'file' })),
        })
      : disk.contents.get(path, options),
  );
  contents.save = disk.contents.save;
  const serverSettings = statusSettings([{ name: 'ts', languages: ['typescript'] }]);
  contents.serverSettings = serverSettings;
  Object.assign(fake.services, { dispose: vi.fn(), serverSettings });
  mocks.connect.mockResolvedValue(fakeBackend(fake.services));
  render(<App />);
  await userEvent.click(await screen.findByRole('button', { name: 'main.ts' }));
  await shows(FILES['main.ts']);
  return { disk, contents };
}

const editorView = () => {
  const el = document.querySelector<HTMLElement>('.text-pane .cm-editor');
  return el ? EditorView.findFromDOM(el)! : undefined;
};
// The first test to show a file waits for the pane's chunk to load, which
// takes seconds on a busy machine.
vi.setConfig({ testTimeout: 20_000 });
const shows = (text: string) =>
  waitFor(() => expect(editorView()?.state.doc.toString()).toBe(text), { timeout: 10_000 });

/** The newest socket, its server answering `initialize`. */
async function server(sockets = 1, capabilities: object = CAPABILITIES) {
  await waitFor(() => expect(FakeSocket.all).toHaveLength(sockets));
  const socket = FakeSocket.of('ts');
  act(() => socket.start({ result: { capabilities } }));
  await waitFor(() => expect(socket.methods()).toContain('textDocument/didOpen'));
  return socket;
}

const CAPABILITIES = {
  textDocumentSync: 1,
  definitionProvider: true,
  renameProvider: true,
  documentFormattingProvider: true,
  referencesProvider: true,
};

const f12 = () =>
  act(() => void fireEvent.keyDown(editorView()!.contentDOM, { key: 'F12', keyCode: 123 }));

const AREA = {
  uri: 'file:///root/lib.ts',
  range: { start: { line: 1, character: 6 }, end: { line: 1, character: 10 } },
};

/** F12 in main.ts, answered with lib.ts. */
async function goToLib(socket: FakeSocket) {
  f12();
  await waitFor(() => expect(socket.asked('textDocument/definition')).toHaveLength(1));
  await act(async () => socket.answer('textDocument/definition', AREA));
}

const cursorAt = () => editorView()!.state.selection.main.head;
const AT = FILES['lib.ts'].indexOf('area');

describe('a definition in another file', () => {
  it('opens that file at the place', async () => {
    await open();
    await goToLib(await server());
    await shows(FILES['lib.ts']);
    expect(cursorAt()).toBe(AT);
    expect(document.title).toBe('lib.ts');
  });

  it('opens a data file as text, where the place is', async () => {
    await open();
    const socket = await server();
    f12();
    await waitFor(() => expect(socket.asked('textDocument/definition')).toHaveLength(1));
    const uri = 'file:///root/data.csv';
    const range = { start: { line: 1, character: 2 }, end: { line: 1, character: 6 } };
    await act(async () => socket.answer('textDocument/definition', { uri, range }));
    await shows(FILES['data.csv']);
    expect(cursorAt()).toBe(FILES['data.csv'].indexOf('area'));
  });

  it('asks about unsaved edits first, and goes after Save', async () => {
    const { disk } = await open();
    const socket = await server();
    act(() => editorView()!.dispatch({ changes: { from: 0, insert: ' ' } }));
    await goToLib(socket);
    const ask = await screen.findByRole('dialog');
    await userEvent.click(within(ask).getByRole('button', { name: 'Save' }));
    await shows(FILES['lib.ts']);
    expect(cursorAt()).toBe(AT);
    expect(disk.read('main.ts')).toBe(' use(area)\n');
  });

  it('doesn’t move a file opened later when the person said no', async () => {
    await open();
    const socket = await server();
    act(() => editorView()!.dispatch({ changes: { from: 0, insert: ' ' } }));
    await goToLib(socket);
    const ask = await screen.findByRole('dialog');
    await userEvent.click(within(ask).getByRole('button', { name: 'Cancel' }));
    await shows(' use(area)\n');
    await userEvent.click(screen.getByRole('button', { name: 'lib.ts' }));
    await userEvent.click(
      within(await screen.findByRole('dialog')).getByRole('button', { name: 'Don’t Save' }),
    );
    await shows(FILES['lib.ts']);
    expect(cursorAt()).toBe(0);
  });
});

const palette = async () => {
  await act(() => window.ganymede!.command('command-palette'));
  return within(await screen.findByRole('dialog'));
};

describe('Emmet’s commands in a text file (#1526)', () => {
  const put = (text: string) => {
    const from = text.indexOf('|');
    const to = text.lastIndexOf('|') - (text.indexOf('|') === text.lastIndexOf('|') ? 0 : 1);
    const view = editorView()!;
    act(() =>
      view.dispatch({
        changes: { from: 0, to: view.state.doc.length, insert: text.replaceAll('|', '') },
        selection: { anchor: from, head: to },
      }),
    );
  };
  const run = async (name: string, arg?: string) => {
    let done: unknown;
    await act(async () => {
      done = await window.ganymede!.command(name, arg);
    });
    return done;
  };

  it('expands at the cursor and wraps with the abbreviation given', async () => {
    await open();
    put('const a = html`ul|`');
    expect(await run('expand-abbreviation')).toBe(true);
    await shows('const a = html`<ul></ul>`');
    put('const a = html`|<p>x</p>|`');
    expect(await run('wrap-with-abbreviation', 'div.a')).toBe(true);
    await shows('const a = html`<div class="a"><p>x</p></div>`');
  });
});

describe('the palette in a text file', () => {
  it('runs Format File, Go to Definition and Rename Symbol', async () => {
    await open();
    const socket = await server();
    let dialog = await palette();
    await userEvent.click(dialog.getByRole('option', { name: /Format File/ }));
    await waitFor(() => expect(socket.asked('textDocument/formatting')).toHaveLength(1));
    await act(async () => socket.answer('textDocument/formatting', []));
    dialog = await palette();
    await userEvent.click(dialog.getByRole('option', { name: /Go to Definition/ }));
    await waitFor(() => expect(socket.asked('textDocument/definition')).toHaveLength(1));
    dialog = await palette();
    await userEvent.click(dialog.getByRole('option', { name: /Rename Symbol/ }));
    await userEvent.keyboard('bee{Enter}');
    await waitFor(() => expect(socket.asked('textDocument/rename')).toHaveLength(1));
    expect(socket.of('textDocument/rename')[0]).toMatchObject({ newName: 'bee' });
  });

  it('lists none of them where no server can', async () => {
    await open();
    await server(1, { textDocumentSync: 1 });
    const dialog = await palette();
    expect(dialog.queryByRole('option', { name: /Format File/ })).toBeNull();
    for (const name of [/Go to Definition/, /Find References/, /Rename Symbol/]) {
      expect(dialog.getByRole('option', { name })).toHaveAttribute('aria-disabled', 'true');
    }
  });
});

describe('references in a text file (#1541)', () => {
  const at = (name: string, line: number, character: number) => ({
    uri: `file:///root/${name}`,
    range: { start: { line, character }, end: { line, character: character + 4 } },
  });
  const panel = () => screen.queryByRole('region', { name: /to area/ });
  const place = (line: RegExp) =>
    within(panel()!)
      .getAllByRole('button')
      .find(b => line.test(b.textContent))!;

  async function find(socket: FakeSocket) {
    const view = editorView()!;
    act(() => view.dispatch({ selection: { anchor: view.state.doc.toString().indexOf('area') } }));
    const dialog = await palette();
    await userEvent.click(dialog.getByRole('option', { name: /Find References/ }));
    await waitFor(() => expect(socket.asked('textDocument/references')).toHaveLength(1));
    await act(async () =>
      socket.answer('textDocument/references', [at('main.ts', 0, 4), at('lib.ts', 1, 6)]),
    );
    await screen.findByRole('region', { name: '2 references to area in 2 files' });
  }

  it('lists them with their lines, and keeps the list in the files it opens', async () => {
    await open();
    await find(await server());
    expect(place(/Line 1 use\(area\)/)).toHaveFocus();
    await waitFor(() => expect(place(/Line 2 const area = 2/)).toBeDefined());

    await userEvent.click(place(/Line 2/));
    await shows(FILES['lib.ts']);
    expect(cursorAt()).toBe(AT);
    await waitFor(() => expect(place(/Line 2/)).toHaveAttribute('aria-current', 'true'));

    // And back again.
    await userEvent.click(place(/Line 1/));
    await shows(FILES['main.ts']);
    expect(cursorAt()).toBe(4);
    await waitFor(() => expect(place(/Line 1/)).toHaveAttribute('aria-current', 'true'));
  });

  it('moves the cursor in the same file, and Escape gives the editor the focus', async () => {
    await open();
    await find(await server());
    act(() => editorView()!.dispatch({ selection: { anchor: 0 } }));
    await userEvent.keyboard('{Enter}');
    expect(cursorAt()).toBe(4);
    expect(editorView()!.hasFocus).toBe(true);
    act(() => place(/Line 1/).focus());
    await userEvent.keyboard('{Escape}');
    expect(panel()).toBeNull();
    expect(editorView()!.hasFocus).toBe(true);
  });

  it('stays as it was when the person won’t leave their edits', async () => {
    await open();
    await find(await server());
    await userEvent.keyboard('{Enter}');
    act(() => editorView()!.dispatch({ changes: { from: 0, insert: ' ' } }));
    await userEvent.click(place(/Line 2/));
    const ask = await screen.findByRole('dialog');
    await userEvent.click(within(ask).getByRole('button', { name: 'Cancel' }));
    await shows(' use(area)\n');
    expect(place(/Line 1/)).toHaveAttribute('aria-current', 'true');
    expect(place(/Line 2/)).not.toHaveAttribute('aria-current');
    // Opened by other means later, it isn't marked as chosen.
    await userEvent.click(screen.getByRole('button', { name: 'lib.ts' }));
    await userEvent.click(
      within(await screen.findByRole('dialog')).getByRole('button', { name: 'Don’t Save' }),
    );
    await shows(FILES['lib.ts']);
    expect(place(/Line 2/)).not.toHaveAttribute('aria-current');
  });

  const shiftF12 = () =>
    act(
      () =>
        void fireEvent.keyDown(editorView()!.contentDOM, {
          key: 'F12',
          keyCode: 123,
          shiftKey: true,
        }),
    );

  it('takes the list and the last notice away as a new search starts', async () => {
    await open();
    const socket = await server();
    await find(socket);
    shiftF12();
    await waitFor(() => expect(socket.asked('textDocument/references')).toHaveLength(2));
    expect(panel()).toBeNull();
    await act(async () => socket.answer('textDocument/references', []));
    await screen.findByText('No references found.');
    expect(panel()).toBeNull();
    shiftF12();
    await waitFor(() => expect(socket.asked('textDocument/references')).toHaveLength(3));
    expect(screen.queryByText('No references found.')).toBeNull();
  });

  it('keeps a place chosen while its file is still loading', async () => {
    const { contents } = await open();
    await find(await server());
    const get = contents.get as (path: string, o?: Contents.IFetchOptions) => Promise<unknown>;
    let load!: () => void;
    const loading = new Promise<void>(resolve => (load = resolve));
    const asked: string[] = [];
    await waitFor(() => expect(place(/const area/)).toBeDefined());
    contents.get = vi.fn(async (path: string, o?: Contents.IFetchOptions) => {
      asked.push(path);
      if (path === 'lib.ts') await loading;
      return get(path, o);
    });
    await userEvent.click(place(/Line 2/));
    await waitFor(() => expect(asked).toContain('lib.ts'));
    await userEvent.click(place(/Line 2/));
    expect(place(/Line 2/)).not.toHaveAttribute('aria-current');
    await act(async () => load());
    await shows(FILES['lib.ts']);
    expect(cursorAt()).toBe(AT);
    await waitFor(() => expect(place(/Line 2/)).toHaveAttribute('aria-current', 'true'));
  });

  /** Holds what is read of lib.ts until `release`. */
  function holdLib(contents: Record<string, unknown>) {
    const get = contents.get as (path: string, o?: Contents.IFetchOptions) => Promise<unknown>;
    let release!: () => void;
    const held = new Promise<void>(resolve => (release = resolve));
    const asked = vi.fn();
    contents.get = async (path: string, o?: Contents.IFetchOptions) => {
      // Read as it is asked for: only the answer waits.
      const model = await get(path, o);
      if (path === 'lib.ts' && o?.content) {
        asked();
        await held;
      }
      return model;
    };
    return { asked, release };
  }

  it('keeps what is read for one list out of the next', async () => {
    const { contents } = await open();
    const socket = await server();
    const { asked, release } = holdLib(contents);
    await find(socket);
    await waitFor(() => expect(asked).toHaveBeenCalled());
    act(() => editorView()!.focus());
    const dialog = await palette();
    await userEvent.click(dialog.getByRole('option', { name: /Find References/ }));
    await waitFor(() => expect(socket.asked('textDocument/references')).toHaveLength(2));
    await act(async () => socket.answer('textDocument/references', [at('lib.ts', 0, 6)]));
    await screen.findByRole('region', { name: '1 reference to area in 1 file' });
    await act(async () => release());
    const first = FILES['lib.ts'].split('\n')[0]!;
    await waitFor(() => expect(place(/Line 1/)).toHaveTextContent(first));
    expect(panel()).not.toHaveTextContent('const area');
  });

  it('marks a place whose file is renamed while it opens', async () => {
    const { contents, disk } = await open();
    await find(await server());
    await waitFor(() => expect(place(/const area/)).toBeDefined());
    const { asked, release } = holdLib(contents);
    await userEvent.click(place(/Line 2/));
    await waitFor(() => expect(asked).toHaveBeenCalled());
    disk.move('lib.ts', 'moved.ts');
    await act(() =>
      window.ganymede!.command('file-moved', JSON.stringify({ from: 'lib.ts', to: 'moved.ts' })),
    );
    await act(async () => release());
    await waitFor(() => expect(place(/Line 2/)).toHaveAttribute('aria-current', 'true'));
  });

  it('follows a file renamed or moved in the app', async () => {
    const { disk } = await open();
    await find(await server());
    await waitFor(() => expect(place(/const area/)).toBeDefined());
    await userEvent.click(place(/Line 2/));
    await shows(FILES['lib.ts']);
    await waitFor(() => expect(place(/Line 2/)).toHaveAttribute('aria-current', 'true'));
    disk.move('lib.ts', 'moved.ts');
    disk.move('main.ts', 'start.ts');
    const move = async (from: string, to: string) =>
      act(() => window.ganymede!.command('file-moved', JSON.stringify({ from, to })));
    await move('lib.ts', 'moved.ts');
    await move('main.ts', 'start.ts');
    const list = (name: string) => within(panel()!).queryByRole('list', { name });
    expect(list('moved.ts')).not.toBeNull();
    expect(list('start.ts')).not.toBeNull();
    expect(list('lib.ts')).toBeNull();
    // The lines read, and the place chosen, come along.
    expect(place(/const area/)).toHaveAttribute('aria-current', 'true');
    await userEvent.click(place(/Line 1/));
    await shows(FILES['main.ts']);
    expect(document.title).toBe('start.ts');
    expect(cursorAt()).toBe(4);
  });

  it('hides it on another backend', async () => {
    await open();
    await find(await server());
    const next = fakeServices({ '': [entry({ name: 'other.txt', type: 'file' })] });
    Object.assign(next.contents, textFiles({ 'other.txt': 'there\n' }).contents, {
      get: async (path: string, o?: Contents.IFetchOptions) =>
        path === ''
          ? entry({ name: '', path: '', type: 'directory', content: [] })
          : textFiles({ 'main.ts': 'there\n' }).contents.get(path, o),
    });
    Object.assign(next.services, { dispose: vi.fn() });
    mocks.connect.mockResolvedValue(fakeBackend(next.services, { kind: 'browser' }));
    await act(() => window.ganymede!.command('connect'));
    await userEvent.click(await screen.findByRole('radio', { name: /This browser/ }));
    await userEvent.click(screen.getByRole('button', { name: 'Connect' }));
    await waitFor(() => expect(mocks.connect).toHaveBeenLastCalledWith({ kind: 'browser' }));
    await act(() => window.ganymede!.command('open', 'main.ts'));
    await shows('there\n');
    expect(panel()).toBeNull();
  });

  it('hides it with a notebook, and shows it again without taking the focus', async () => {
    const { contents, disk } = await open();
    await find(await server());
    await act(() => window.ganymede!.command('open', 'note.ipynb'));
    await screen.findByTestId('pane');
    expect(panel()).toBeNull();
    disk.write('lib.ts', 'changed since\n');
    const read = vi.mocked(contents.get as () => Promise<unknown>);
    read.mockClear();
    // Opened with the focus on nothing, so the editor takes it and keeps it.
    act(() => (document.activeElement as HTMLElement).blur());
    const focused: Element[] = [];
    const saw = (e: FocusEvent) => focused.push(e.target as Element);
    document.addEventListener('focusin', saw);
    await act(() => window.ganymede!.command('open', 'main.ts'));
    await shows(FILES['main.ts']);
    // The lines are the ones read for the list, not read again.
    await waitFor(() => expect(place(/Line 2 const area = 2/)).toBeDefined());
    expect((read.mock.calls as unknown[][]).filter(c => c[0] === 'lib.ts')).toEqual([]);
    expect(editorView()!.hasFocus).toBe(true);
    // Not even for a moment, on the way there.
    expect(focused.filter(el => el.classList.contains('reference'))).toEqual([]);
    document.removeEventListener('focusin', saw);
  });

  it('is cleared by a rename of those files, which saves them (#1542)', async () => {
    const { disk } = await open();
    const socket = await server();
    await find(socket);
    act(() => editorView()!.dispatch({ selection: { anchor: 4 } }));
    const dialog = await palette();
    await userEvent.click(dialog.getByRole('option', { name: /Rename Symbol/ }));
    await userEvent.keyboard('bee{Enter}');
    await waitFor(() => expect(socket.asked('textDocument/rename')).toHaveLength(1));
    const edit = (name: string, line: number, from: number) => [
      { range: at(name, line, from).range, newText: 'bee' },
    ];
    // Asked again once the server has read the other file.
    for (const times of [1, 2]) {
      await waitFor(() => expect(socket.asked('textDocument/rename')).toHaveLength(times));
      await act(async () =>
        socket.answer('textDocument/rename', {
          changes: {
            'file:///root/main.ts': edit('main.ts', 0, 4),
            'file:///root/lib.ts': edit('lib.ts', 1, 6),
          },
        }),
      );
    }
    const ask = await screen.findByRole('dialog', { name: 'Rename area to bee in 2 files?' });
    await userEvent.click(within(ask).getByRole('button', { name: 'Rename' }));
    await screen.findByText('Renamed in 2 files.');
    expect(panel()).toBeNull();
    expect(disk.read('main.ts')).toBe('use(bee)\n');
    expect(disk.read('lib.ts')).toBe('const x = 1\nconst bee = 2\n');
  });
});

describe('a rename of several files whose pane closes (#1542)', () => {
  it('still says what was written', async () => {
    const { disk } = await open();
    const socket = await server();
    act(() => editorView()!.dispatch({ selection: { anchor: 4 } }));
    const picker = await palette();
    await userEvent.click(picker.getByRole('option', { name: /Rename Symbol/ }));
    await userEvent.keyboard('bee{Enter}');
    const edit = (line: number, from: number) => [
      {
        range: { start: { line, character: from }, end: { line, character: from + 4 } },
        newText: 'bee',
      },
    ];
    const changes = {
      'file:///root/main.ts': edit(0, 4),
      'file:///root/lib.ts': edit(1, 6),
    };
    for (const times of [1, 2]) {
      await waitFor(() => expect(socket.asked('textDocument/rename')).toHaveLength(times));
      await act(async () => socket.answer('textDocument/rename', { changes }));
    }
    const save = disk.contents.save.getMockImplementation()!;
    let finish!: () => void;
    disk.contents.save.mockImplementation(async (path, body) => {
      if (path === 'lib.ts') await new Promise<void>(resolve => (finish = resolve));
      return save(path, body);
    });
    const ask = await screen.findByRole('dialog');
    await userEvent.click(within(ask).getByRole('button', { name: 'Rename' }));
    await waitFor(() => expect(finish).toBeDefined());
    // As from a menu or a key: the sheet covers the sidebar.
    fireEvent.click(screen.getByRole('button', { name: 'data.csv', hidden: true }));
    await waitFor(() => expect(document.querySelector('.text-pane')).toBeNull());
    await act(async () => finish());
    expect(await screen.findByText('Renamed in 2 files.')).toBeInTheDocument();
  });
});
