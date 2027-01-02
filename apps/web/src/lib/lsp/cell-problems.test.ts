import '../../test/notebook-env';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { forEachDiagnostic } from '@codemirror/lint';
import type { ISessionContext } from '@jupyterlab/apputils';
import type { CodeMirrorEditor } from '@jupyterlab/codemirror';
import type * as nbformat from '@jupyterlab/nbformat';
import type { Notebook } from '@jupyterlab/notebook';
import type { Contents } from '@jupyterlab/services';
import type { IDisposable } from '@lumino/disposable';
import { Signal } from '@lumino/signaling';
import { FakeSocket, diagnostic, fakeSettings } from '../../test/fake-language-server';
import { PROJECT_WAIT_MS } from './project';
import type { LanguageServerStatus } from './status';

/** Listeners on the type errors switch now. */
const switches = vi.hoisted(() => new Set<() => void>());
vi.mock('../type-errors', async importOriginal => {
  const actual = await importOriginal<typeof import('../type-errors')>();
  return {
    ...actual,
    onTypeErrorsSwitch: (listen: () => void) => {
      switches.add(listen);
      const stop = actual.onTypeErrorsSwitch(listen);
      return () => {
        switches.delete(listen);
        stop();
      };
    },
  };
});

// JupyterLab's real Notebook and CodeMirror editors in jsdom, with stand-in
// sockets for the language servers.
Range.prototype.getClientRects ??= () => [] as unknown as DOMRectList;
Range.prototype.getBoundingClientRect ??= () => new DOMRect();

const { createNotebook, createRendermime } = await import('../jupyterlab');
const { NotebookModel, NotebookActions } = await import('@jupyterlab/notebook');
const { Widget } = await import('@lumino/widgets');
const { TYPE_ERRORS_DELAY_MS, attachTypeErrors, resetTypeErrorsForTests, setTypeErrorsEnabled } =
  await import('../type-errors');
const { setDiagnostics } = await import('@codemirror/lint');
const { attachCellProblems } = await import('./cell-problems');
const { attachLanguageServers } = await import('./load');

const STATUS: LanguageServerStatus = {
  rootUri: 'file:///root',
  servers: [
    { name: 'pyright', languages: ['python'], mimeTypes: [] },
    { name: 'rls', languages: ['r'], mimeTypes: [] },
    { name: 'ruff', languages: ['python'], mimeTypes: [] },
    { name: 'tsls', languages: ['typescript'], mimeTypes: [] },
  ],
};
const URI = 'file:///root/my%20notes/a.ipynb';

/** No folder has a project file, and nothing is opened. */
const HOST = { list: () => Promise.resolve([]), open: () => {} };

const code = (id: string, source: string): nbformat.ICell => ({
  cell_type: 'code',
  id,
  source,
  metadata: {},
  outputs: [],
  execution_count: null,
});

let notebook: Notebook;
let attached: IDisposable | undefined;
let others: IDisposable[] = [];
let path = 'my notes/a.ipynb';

function open(cells: nbformat.ICell[], language = 'python') {
  notebook = createNotebook(createRendermime('', {} as Contents.IManager));
  const model = new NotebookModel();
  model.fromJSON({
    nbformat: 4,
    nbformat_minor: 5,
    metadata: language ? { language_info: { name: language } } : {},
    cells,
  });
  notebook.model = model;
  const holder = document.createElement('div');
  document.body.append(holder);
  Widget.attach(notebook, holder);
  notebook.activeCellIndex = 0;
}

const attach = () => {
  attached = attachCellProblems(notebook, fakeSettings(), STATUS, () => path, HOST);
};

const flush = () => vi.advanceTimersByTimeAsync(0);
const pause = () => vi.advanceTimersByTimeAsync(TYPE_ERRORS_DELAY_MS);
const start = async (...names: string[]) => {
  for (const name of names) FakeSocket.of(name).start();
  await flush();
};

/** The marks on the cell at `index`: their text, severity, message and source. */
function marks(index: number) {
  const view = (notebook.widgets[index]!.editor as CodeMirrorEditor).editor;
  const out: unknown[][] = [];
  forEachDiagnostic(view.state, (d, from, to) =>
    out.push([view.state.sliceDoc(from, to), d.severity, d.message, d.source]),
  );
  return out;
}

const source = (index: number) => notebook.widgets[index]!.model.sharedModel;
const type = (index: number, text: string) => source(index).setSource(text);
const setLanguage = (name: string) => notebook.model!.setMetadata('language_info', { name });
const live = () => FakeSocket.all.filter(s => s.readyState !== s.CLOSED);

beforeEach(() => {
  vi.useFakeTimers();
  FakeSocket.all = [];
  path = 'my notes/a.ipynb';
  resetTypeErrorsForTests();
});

afterEach(() => {
  attached?.dispose();
  attached = undefined;
  for (const d of others) d.dispose();
  others = [];
  notebook.dispose();
  document.body.replaceChildren();
  vi.useRealTimers();
});

const CELLS = () => [
  code('a', 'x = 1'),
  { cell_type: 'markdown', id: 'm', source: 'Io', metadata: {} } as nbformat.ICell,
  code('b', '%time x\ny = zz'),
];

describe('attachCellProblems', () => {
  it('sends the code cells as one masked document and marks the right cells', async () => {
    open(CELLS());
    attach();
    expect(live().map(s => s.url.split('?')[0])).toEqual([
      'ws://test.invalid/lsp/ws/pyright',
      'ws://test.invalid/lsp/ws/ruff',
    ]);
    await start('pyright', 'ruff');
    const pyright = FakeSocket.of('pyright');
    expect(pyright.of('textDocument/didOpen')[0].textDocument).toEqual({
      uri: URI,
      languageId: 'python',
      version: 0,
      text: 'x = 1\n\n0;    x\ny = zz\n',
    });
    pyright.publish(URI, 0, [
      diagnostic(3, 4, 6, '"zz" is not defined', {
        source: 'Pyright',
        code: 'reportUndefinedVariable',
      }),
      // On the masked text: not the person's.
      diagnostic(2, 0, 1, 'unused', { code: 'reportUnusedExpression' }),
    ]);
    expect(marks(2)).toEqual([
      ['zz', 'error', '"zz" is not defined', 'Pyright reportUndefinedVariable'],
    ]);
    expect(marks(0)).toEqual([]);
  });

  it('shows every server’s marks together, with their severities', async () => {
    open(CELLS());
    attach();
    await start('pyright', 'ruff');
    FakeSocket.of('ruff').publish(URI, 0, [
      diagnostic(0, 0, 1, 'two', { severity: 2, source: 'Ruff', code: 'F841' }),
    ]);
    FakeSocket.of('pyright').publish(URI, 0, [
      diagnostic(0, 4, 5, 'three', { severity: 3 }),
      diagnostic(0, 2, 3, 'four', { severity: 4, code: 7 }),
    ]);
    expect(marks(0)).toEqual(
      expect.arrayContaining([
        ['x', 'warning', 'two', 'Ruff F841'],
        ['1', 'info', 'three', undefined],
        ['=', 'hint', 'four', '7'],
      ]),
    );
    expect(marks(0)).toHaveLength(3);
    // One server's answer replaces only its own.
    FakeSocket.of('pyright').publish(URI, 0, []);
    expect(marks(0)).toEqual([['x', 'warning', 'two', 'Ruff F841']]);
  });

  it('clips a range across cells, widens an empty one and leaves out nonsense', async () => {
    open([code('a', 'abc'), code('b', 'd = "🪐"'), code('c', '')]);
    attach();
    await start('pyright', 'ruff');
    FakeSocket.of('pyright').publish(URI, 0, [
      { range: { start: { line: 0, character: 1 }, end: { line: 2, character: 3 } }, message: 'm' },
      diagnostic(2, 5, 5, 'empty'),
      // The empty cell has nothing to mark.
      diagnostic(4, 0, 0, 'nothing'),
      diagnostic(0, 0, 1, undefined as unknown as string, { message: { kind: 'markdown' } }),
      { message: 'no range' },
      null,
      diagnostic(99, 0, 1, '<img src=x onerror=alert(1)>'),
    ]);
    expect(marks(0)).toEqual([['bc', 'error', 'm', undefined]]);
    expect(marks(1)).toEqual([['🪐', 'error', 'empty', undefined]]);
  });

  it('syncs edits after a pause, and keeps marks in place meanwhile', async () => {
    open([code('a', 'zz')]);
    attach();
    await start('pyright', 'ruff');
    const pyright = FakeSocket.of('pyright');
    pyright.publish(URI, 0, [diagnostic(0, 0, 2)]);
    type(0, 'a = zz');
    // Another server answering for the old text doesn't move this mark back.
    FakeSocket.of('ruff').publish(URI, 0, [diagnostic(0, 0, 2, 'ruff')]);
    expect(marks(0).map(m => m[0])).toEqual(['zz', 'zz']);
    await vi.advanceTimersByTimeAsync(TYPE_ERRORS_DELAY_MS - 1);
    expect(pyright.of('textDocument/didChange')).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(pyright.of('textDocument/didChange')[0]).toMatchObject({
      textDocument: { version: 1 },
    });
    pyright.publish(URI, 0, []);
    expect(marks(0)).toHaveLength(2);
    pyright.publish(URI, 1, []);
    expect(marks(0).map(m => m[2])).toEqual(['ruff']);
  });

  it('follows cells added, moved, retyped and deleted', async () => {
    open(CELLS());
    attach();
    await start('pyright', 'ruff');
    const pyright = FakeSocket.of('pyright');
    const last = () => pyright.of('textDocument/didChange').at(-1).contentChanges;
    pyright.publish(URI, 0, [diagnostic(3, 4, 6)]);
    notebook.activeCellIndex = 0;
    NotebookActions.insertAbove(notebook);
    type(0, 'new = 1');
    await pause();
    expect(last()).toEqual([{ text: 'new = 1\n\nx = 1\n\n0;    x\ny = zz\n' }]);
    pyright.publish(URI, 1, [diagnostic(5, 4, 6)]);
    expect(marks(3).map(m => m[0])).toEqual(['zz']);
    expect(marks(0)).toEqual([]);
    // Move it to the top.
    notebook.moveCell(3, 0);
    await pause();
    expect(last()).toEqual([{ text: '0;    x\ny = zz\n\nnew = 1\n\nx = 1\n' }]);
    pyright.publish(URI, 2, [diagnostic(1, 4, 6)]);
    expect(marks(0).map(m => m[0])).toEqual(['zz']);
    expect(marks(3)).toEqual([]);
    // No longer code.
    notebook.activeCellIndex = 0;
    NotebookActions.changeCellType(notebook, 'raw');
    await pause();
    expect(last()).toEqual([{ text: 'new = 1\n\nx = 1\n' }]);
    expect(notebook.widgets[0]!.model.type).toBe('raw');
    notebook.activeCellIndex = 1;
    NotebookActions.deleteCells(notebook);
    await pause();
    expect(last()).toEqual([{ text: 'x = 1\n' }]);
  });

  it('moves the marks when a cell is split without changing the text', async () => {
    open([code('a', 'x = 1\n\ny = zz')]);
    attach();
    await start('pyright', 'ruff');
    FakeSocket.of('pyright').publish(URI, 0, [diagnostic(2, 4, 6)]);
    type(0, 'x = 1');
    notebook.model!.sharedModel.insertCell(1, { cell_type: 'code', source: 'y = zz' });
    await pause();
    await flush();
    expect(marks(1).map(m => m[0])).toEqual(['zz']);
    expect(marks(0)).toEqual([]);
  });

  it('clears a server’s marks when it goes, and marks again once it is back', async () => {
    open([code('a', 'zz')]);
    attach();
    await start('pyright', 'ruff');
    FakeSocket.of('pyright').publish(URI, 0, [diagnostic(0, 0, 2, 'p')]);
    FakeSocket.of('ruff').publish(URI, 0, [diagnostic(0, 0, 2, 'r')]);
    FakeSocket.of('pyright').close();
    expect(marks(0).map(m => m[2])).toEqual(['r']);
    FakeSocket.of('ruff').close();
    expect(marks(0)).toEqual([]);
    await vi.advanceTimersByTimeAsync(1000);
    await start('pyright', 'ruff');
    FakeSocket.of('pyright').publish(URI, 0, [diagnostic(0, 0, 2, 'p')]);
    expect(marks(0).map(m => m[2])).toEqual(['p']);
  });

  it('hides the marks while the switch is off, and shows them again without an edit', async () => {
    open([code('a', 'zz')]);
    attach();
    await start('pyright', 'ruff');
    const pyright = FakeSocket.of('pyright');
    pyright.publish(URI, 0, [diagnostic(0, 0, 2, 'p')]);
    setTypeErrorsEnabled(false);
    expect(marks(0)).toEqual([]);
    expect(live()).toHaveLength(2);
    // What arrives meanwhile is kept, and not shown.
    FakeSocket.of('ruff').publish(URI, 0, [diagnostic(0, 0, 1, 'r')]);
    expect(marks(0)).toEqual([]);
    setTypeErrorsEnabled(true);
    expect(marks(0).map(m => m[2])).toEqual(expect.arrayContaining(['p', 'r']));
    expect(marks(0)).toHaveLength(2);
    expect(FakeSocket.all).toHaveLength(2);
    expect(pyright.of('textDocument/didChange')).toEqual([]);
  });

  it('connects with the switch off, and marks nothing until it is on', async () => {
    setTypeErrorsEnabled(false);
    open([code('a', 'zz')]);
    attach();
    await start('pyright', 'ruff');
    FakeSocket.of('pyright').publish(URI, 0, [diagnostic(0, 0, 2)]);
    expect(marks(0)).toEqual([]);
    setTypeErrorsEnabled(true);
    expect(marks(0).map(m => m[0])).toEqual(['zz']);
  });

  it.each(['typescript', 'JavaScript', 'julia', ''])('doesn’t connect for %s', async language => {
    open(CELLS(), language);
    attach();
    await pause();
    expect(FakeSocket.all).toEqual([]);
  });

  it('follows the notebook’s language', async () => {
    open([code('a', 'zz')], undefined);
    attach();
    setLanguage('python');
    expect(live()).toHaveLength(2);
    await start('pyright', 'ruff');
    FakeSocket.of('pyright').publish(URI, 0, [diagnostic(0, 0, 2)]);
    // The kernel's fuller info for the same language changes nothing.
    notebook.model!.setMetadata('language_info', { name: 'python', version: '3.13' });
    expect(FakeSocket.all).toHaveLength(2);
    setLanguage('r');
    expect(marks(0)).toEqual([]);
    expect(live().map(s => s.url.split('?')[0])).toEqual(['ws://test.invalid/lsp/ws/rls']);
    await start('rls');
    expect(FakeSocket.of('rls').of('textDocument/didOpen')[0].textDocument.languageId).toBe('r');
  });

  it('opens the document where the notebook moved to', async () => {
    open([code('a', 'x')]);
    attach();
    await start('pyright', 'ruff');
    path = 'b.ipynb';
    type(0, 'xy');
    await pause();
    const pyright = FakeSocket.of('pyright');
    expect(pyright.of('textDocument/didClose')[0].textDocument.uri).toBe(URI);
    expect(pyright.of('textDocument/didOpen')[1].textDocument).toMatchObject({
      uri: 'file:///root/b.ipynb',
      text: 'xy\n',
    });
  });

  it('closes its sockets and clears its marks when disposed', async () => {
    open([code('a', 'zz')]);
    attach();
    await start('pyright', 'ruff');
    FakeSocket.of('pyright').publish(URI, 0, [diagnostic(0, 0, 2)]);
    attached!.dispose();
    expect(marks(0)).toEqual([]);
    type(0, 'z');
    setLanguage('r');
    await vi.advanceTimersByTimeAsync(60_000);
    expect(live()).toEqual([]);
    expect(FakeSocket.all).toHaveLength(2);
  });

  it.each([
    ['moved', () => notebook.moveCell(1, 0), 0],
    [
      'reloaded',
      () => {
        const content = notebook.model!.toJSON() as nbformat.INotebookContent;
        (notebook.model as InstanceType<typeof NotebookModel>).fromJSON(content);
      },
      1,
    ],
  ])('hears edits to a cell after it is %s', async (_, change, at) => {
    open([code('a', 'x'), code('b', 'y')]);
    const before = source(1);
    const connect = vi.spyOn(before.changed, 'connect');
    attach();
    await start('pyright', 'ruff');
    const listener = connect.mock.lastCall![0];
    const disconnect = vi.spyOn(before.changed, 'disconnect');
    change();
    await pause();
    // The same id over another shared model.
    expect(notebook.model!.cells.get(at).id).toBe('b');
    expect(source(at)).not.toBe(before);
    // The old model isn't listened to any more.
    expect(disconnect.mock.calls.map(c => c[0])).toContain(listener);
    type(at, 'yz');
    await pause();
    expect(FakeSocket.of('pyright').of('textDocument/didChange').at(-1).contentChanges).toEqual([
      { text: at ? 'x\n\nyz\n' : 'yz\n\nx\n' },
    ]);
  });

  it('marks a cell whose editor comes later', async () => {
    open([code('a', 'zz')]);
    // The notebook's own wait for the editor first.
    await flush();
    const cell = notebook.widgets[0]!;
    const editor = cell.editor;
    let made = () => {};
    const ready = new Promise<void>(resolve => (made = resolve));
    let hidden = true;
    Object.defineProperty(cell, 'editor', { get: () => (hidden ? null : editor) });
    Object.defineProperty(cell, 'ready', { get: () => ready });
    attach();
    await start('pyright', 'ruff');
    FakeSocket.of('pyright').publish(URI, 0, [diagnostic(0, 0, 2)]);
    hidden = false;
    expect(marks(0)).toEqual([]);
    made();
    await flush();
    expect(marks(0).map(m => m[0])).toEqual(['zz']);
  });

  it('waits once for a cell’s editor, however often it is answered', async () => {
    open([code('a', 'zz')]);
    await flush();
    const cell = notebook.widgets[0]!;
    const editor = cell.editor as CodeMirrorEditor;
    let made = () => {};
    const ready = new Promise<void>(resolve => (made = resolve));
    let hidden = true;
    Object.defineProperty(cell, 'editor', { get: () => (hidden ? null : editor) });
    Object.defineProperty(cell, 'ready', { get: () => ready });
    attach();
    await start('pyright', 'ruff');
    FakeSocket.of('pyright').publish(URI, 0, [diagnostic(0, 0, 2)]);
    FakeSocket.of('ruff').publish(URI, 0, [diagnostic(0, 0, 2)]);
    const dispatch = vi.spyOn(editor.editor, 'dispatch');
    hidden = false;
    made();
    await flush();
    expect(marks(0)).toHaveLength(2);
    expect(dispatch).toHaveBeenCalledTimes(1);
  });

  it('doesn’t mark a cell turned into Markdown with an answer about its code', async () => {
    open([code('a', 'x = 1'), code('b', 'zz')]);
    attach();
    await start('pyright', 'ruff');
    notebook.activeCellIndex = 1;
    NotebookActions.changeCellType(notebook, 'markdown');
    expect(notebook.widgets[1]!.model.type).toBe('markdown');
    // Before the pause: the server still has the text with it.
    FakeSocket.of('pyright').publish(URI, 0, [diagnostic(2, 0, 2)]);
    expect(marks(1)).toEqual([]);
  });

  /** Deletes the marked cell `b` and puts it back under the same id. */
  const deleteAndRestore = async () => {
    open([code('a', 'x = 1'), code('b', 'zz')]);
    attach();
    await start('pyright', 'ruff');
    FakeSocket.of('pyright').publish(URI, 0, [diagnostic(2, 0, 2, 'p')]);
    expect(marks(1).map(m => m[2])).toEqual(['p']);
    notebook.model!.sharedModel.deleteCell(1);
    // The server is sent the text without it, so its last answer is spent.
    await pause();
    notebook.model!.sharedModel.insertCell(1, { cell_type: 'code', id: 'b', source: 'zz' });
    expect(notebook.widgets[1]!.model.id).toBe('b');
    await pause();
    await flush();
  };

  it('drops a removed cell’s marks, so they don’t come back with it', async () => {
    await deleteAndRestore();
    FakeSocket.of('ruff').publish(URI, 2, [diagnostic(2, 0, 2, 'r')]);
    expect(marks(1).map(m => m[2])).toEqual(['r']);
  });

  it('forgets that it marked a removed cell', async () => {
    await deleteAndRestore();
    const view = (notebook.widgets[1]!.editor as CodeMirrorEditor).editor;
    view.dispatch(
      setDiagnostics(view.state, [{ from: 0, to: 2, severity: 'error', message: 'other' }]),
    );
    FakeSocket.of('ruff').publish(URI, 2, []);
    expect(marks(1).map(m => m[2])).toEqual(['other']);
  });

  it('leaves marks that aren’t its own on a cell it says nothing about', async () => {
    open([code('a', 'zz')]);
    attach();
    await start('pyright', 'ruff');
    const view = (notebook.widgets[0]!.editor as CodeMirrorEditor).editor;
    view.dispatch(
      setDiagnostics(view.state, [{ from: 0, to: 2, severity: 'error', message: 'other' }]),
    );
    FakeSocket.of('pyright').publish(URI, 0, []);
    expect(marks(0).map(m => m[2])).toEqual(['other']);
  });

  it('matches a server by the language’s MIME type', () => {
    open([code('a', 'x')], '');
    attached = attachCellProblems(
      notebook,
      fakeSettings(),
      { ...STATUS, servers: [{ name: 'byMime', languages: [], mimeTypes: ['text/x-foo'] }] },
      () => path,
      HOST,
    );
    notebook.model!.setMetadata('language_info', { name: 'foo', mimetype: 'text/x-foo' });
    expect(live().map(s => s.url.split('?')[0])).toEqual(['ws://test.invalid/lsp/ws/byMime']);
  });

  it('leaves nothing listening when disposed', async () => {
    open([code('a', 'x')]);
    const model = notebook.model!;
    const signals = [model.cells.changed, model.metadataChanged, source(0).changed];
    const spies = signals.map(signal => ({
      connect: vi.spyOn(signal, 'connect'),
      disconnect: vi.spyOn(signal, 'disconnect'),
    }));
    const switched = switches.size;
    attach();
    expect(switches.size).toBe(switched + 1);
    attached!.dispose();
    expect(switches.size).toBe(switched);
    for (const { connect, disconnect } of spies) {
      expect(connect).toHaveBeenCalled();
      for (const [slot] of connect.mock.calls) {
        expect(disconnect.mock.calls.map(c => c[0])).toContain(slot);
      }
    }
  });

  it('never writes on a cell the kernel’s type errors have, through a change of kernel', async () => {
    open([code('a', 'const n: string = 1')], 'typescript');
    // A TypeScript kernel with the diagnostics comm.
    let comm: { sent: { request: number }[]; onMsg(msg: unknown): void } | undefined;
    const kernel = {
      status: 'idle',
      supportsSubshells: false,
      info: Promise.resolve({ language_info: { name: 'typescript' } }),
      createComm: () =>
        (comm = {
          sent: [],
          onMsg: () => {},
          ...{
            open() {},
            close() {},
            send(data: { request: number }) {
              comm!.sent.push(data);
            },
          },
        }),
    } as Record<string, unknown>;
    kernel.statusChanged = new Signal(kernel);
    kernel.iopubMessage = new Signal(kernel);
    kernel.disposed = new Signal(kernel);
    const session = { session: { kernel } as { kernel: unknown } | null };
    const kernelChanged = new Signal<object, unknown>(session);
    Object.assign(session, { kernelChanged, sessionChanged: new Signal(session) });
    others.push(attachTypeErrors(notebook, session as unknown as ISessionContext));
    attach();
    await pause();
    const typeError = () =>
      comm!.onMsg({
        content: {
          data: {
            request: comm!.sent.at(-1)!.request,
            diagnostics: [{ start: 6, end: 7, severity: 'error', message: 'ts', code: 2322 }],
          },
        },
      });
    typeError();
    expect(marks(0)).toEqual([['n', 'error', 'ts', 'TS2322']]);
    // Nothing of ours to clear: the switch and a sync leave them.
    type(0, 'const n: string = 1 ');
    await pause();
    expect(FakeSocket.all).toEqual([]);
    typeError();
    expect(marks(0)).toHaveLength(1);
    // To Python: the kernel goes, then the language.
    session.session = null;
    kernelChanged.emit({});
    setLanguage('python');
    expect(marks(0)).toEqual([]);
    await start('pyright', 'ruff');
    FakeSocket.of('pyright').publish(URI, 0, [diagnostic(0, 0, 5, 'py')]);
    expect(marks(0).map(m => m[2])).toEqual(['py']);
    // And back.
    session.session = { kernel };
    setLanguage('typescript');
    expect(marks(0)).toEqual([]);
    kernelChanged.emit({});
    await pause();
    typeError();
    expect(marks(0).map(m => m[2])).toEqual(['ts']);
    expect(live()).toEqual([]);
  });
});

describe('the notebook’s project', () => {
  const TAKES = {
    textDocumentSync: 1,
    hoverProvider: true,
    workspace: { workspaceFolders: { supported: true, changeNotifications: true } },
  };
  const FOLDERS = 'workspace/didChangeWorkspaceFolders';
  const folders = (socket: FakeSocket) =>
    socket.of(FOLDERS).map(p => (p as { event: { added: { uri: string }[] } }).event.added[0]?.uri);

  /** A listing each call of which waits to be answered. */
  function listing() {
    const asked: { path: string; answer(...names: string[]): void }[] = [];
    const list = (at: string) =>
      new Promise<{ name: string; type: string }[]>(resolve =>
        asked.push({
          path: at,
          answer: (...names) => resolve(names.map(name => ({ name, type: 'file' }))),
        }),
      );
    return { asked, list };
  }

  /** A notebook whose pyright is ready and whose listing isn't. */
  async function waiting(workspaceFolders = true, language = 'python') {
    open([code('a', 'x = 1')], language);
    const { asked, list } = listing();
    const problems = attachCellProblems(
      notebook,
      fakeSettings(),
      { ...STATUS, workspaceFolders, servers: [STATUS.servers[0]!] },
      () => path,
      { ...HOST, list },
    );
    attached = problems;
    const pyright = FakeSocket.of('pyright');
    pyright.start({ result: { capabilities: TAKES } });
    await flush();
    return { pyright, asked, problems };
  }

  it('is found from the notebook’s folder and named before the document', async () => {
    const { pyright, asked } = await waiting();
    type(0, 'x = 2');
    // Past the pause after an edit: that alone shows nothing.
    await pause();
    expect(pyright.methods()).toEqual(['initialize', 'initialized']);
    expect(asked.map(a => a.path)).toEqual(['my notes']);
    asked[0]!.answer('pyproject.toml');
    await flush();
    expect(pyright.methods()).toEqual([
      'initialize',
      'initialized',
      FOLDERS,
      'textDocument/didOpen',
    ]);
    expect(folders(pyright)).toEqual(['file:///root/my%20notes']);
    expect(pyright.of('textDocument/didOpen')[0].textDocument.uri).toBe(URI);
  });

  it('isn’t looked for where folders can’t be named', async () => {
    const { pyright, asked } = await waiting(false);
    expect(asked).toEqual([]);
    expect(pyright.of('textDocument/didOpen')).toHaveLength(1);
  });

  it('is waited for two seconds, and named when it comes after', async () => {
    const { pyright, asked } = await waiting();
    await vi.advanceTimersByTimeAsync(PROJECT_WAIT_MS - 1);
    expect(pyright.of('textDocument/didOpen')).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(pyright.of('textDocument/didOpen')).toHaveLength(1);
    asked[0]!.answer('setup.py');
    await flush();
    expect(pyright.methods().at(-1)).toBe(FOLDERS);
  });

  it('isn’t waited for by a question', async () => {
    const { pyright, problems } = await waiting();
    const hover = problems.backend.hover!({
      cells: [{ id: 'a', source: 'x = 1' }],
      cell: 0,
      cursor: 0,
    });
    await flush();
    expect(pyright.methods().slice(2)).toEqual(['textDocument/didOpen', 'textDocument/hover']);
    pyright.answer('textDocument/hover', null);
    await hover;
    // The wait is over: an edit is sent as usual.
    type(0, 'x = 2');
    await pause();
    expect(pyright.of('textDocument/didChange')).toHaveLength(1);
  });

  it('is looked for again when the notebook moves, under its new name', async () => {
    const { pyright, asked } = await waiting();
    asked[0]!.answer('pyproject.toml');
    await flush();
    path = 'moved/b.ipynb';
    type(0, 'x = 2');
    await pause();
    expect(asked[1]!.path).toBe('moved');
    expect(pyright.of('textDocument/didClose')[0].textDocument.uri).toBe(URI);
    expect(pyright.of('textDocument/didOpen')).toHaveLength(1);
    asked[1]!.answer('pyproject.toml');
    await flush();
    expect(folders(pyright)).toEqual(['file:///root/my%20notes', 'file:///root/moved']);
    expect(pyright.of('textDocument/didOpen')[1].textDocument.uri).toBe(
      'file:///root/moved/b.ipynb',
    );
  });

  it('is dropped with the notebook’s servers', async () => {
    const { pyright, asked } = await waiting();
    attached!.dispose();
    asked[0]!.answer();
    await vi.advanceTimersByTimeAsync(PROJECT_WAIT_MS);
    // Its folder's parent isn't listed, and nothing is sent.
    expect(asked).toHaveLength(1);
    expect(pyright.methods()).toEqual(['initialize', 'initialized']);
  });
});

describe('attachLanguageServers', () => {
  const answering = (body: unknown, status = 200) =>
    fakeSettings({
      fetch: () => Promise.resolve(new Response(JSON.stringify(body), { status })),
    });
  const BODY = {
    rootUri: 'file:///root',
    virtualDocumentsUri: 'file:///root/.virtual_documents',
    specs: { pyright: { languages: ['python'] } },
  };
  const settle = async () => {
    vi.useRealTimers();
    await new Promise(r => setTimeout(r, 20));
  };

  it('connects once the server says what it has', async () => {
    open(CELLS());
    attached = attachLanguageServers(notebook, answering(BODY), () => path, HOST);
    await vi.waitFor(() => expect(FakeSocket.all).toHaveLength(1));
  });

  it('does nothing without servers, or once disposed', async () => {
    open(CELLS());
    others.push(attachLanguageServers(notebook, answering({}, 404), () => path, HOST));
    attached = attachLanguageServers(notebook, answering(BODY), () => path, HOST);
    attached.dispose();
    await settle();
    expect(FakeSocket.all).toEqual([]);
  });
});
