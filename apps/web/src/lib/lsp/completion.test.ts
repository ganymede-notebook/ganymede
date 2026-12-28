import '../../test/notebook-env';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ISessionContext } from '@jupyterlab/apputils';
import type { CodeMirrorEditor } from '@jupyterlab/codemirror';
import type * as nbformat from '@jupyterlab/nbformat';
import type { Notebook } from '@jupyterlab/notebook';
import type { Contents } from '@jupyterlab/services';
import { Signal } from '@lumino/signaling';
import { FakeSocket, fakeSettings } from '../../test/fake-language-server';
import type { LanguageServerStatus } from './status';

// The completer, JupyterLab's real one, with the kernel's provider, the
// language servers' and the notebook's own words, on a real Notebook (#1486).

Range.prototype.getClientRects ??= () => [] as unknown as DOMRectList;
Range.prototype.getBoundingClientRect ??= () => new DOMRect();
Element.prototype.scrollTo ??= () => {};
Element.prototype.scrollIntoView ??= () => {};

const { attachEditing, createCommands, createNotebook, createRendermime, SERVER_WAIT_MS } =
  await import('../jupyterlab');
const { NotebookModel } = await import('@jupyterlab/notebook');
const { Widget } = await import('@lumino/widgets');
const { NotebookDocument } = await import('./notebook-document');
const { maskPython, python } = await import('./python');
const { COMPLETION_TIMEOUT_MS, toCompletions, toRenameEdits } = await import('./features');
const { attachCellProblems } = await import('./cell-problems');

const URI = 'file:///root/.virtual_documents/a.ipynb';
const STATUS: LanguageServerStatus = {
  rootUri: 'file:///root',
  virtualDocumentsUri: 'file:///root/.virtual_documents',
  servers: [
    { name: 'pyright', languages: ['python'], mimeTypes: [] },
    { name: 'ruff', languages: ['python'], mimeTypes: [] },
  ],
};
const COMPLETES = { textDocumentSync: 1, completionProvider: { resolveProvider: true } };

const range = (line: number, from: number, to = from) => ({
  start: { line, character: from },
  end: { line, character: to },
});

describe('toCompletions', () => {
  /** A question at `|` in the last cell. */
  function ask(...sources: string[]) {
    const last = sources.length - 1;
    const cursor = sources[last]!.indexOf('|');
    const cells = sources.map((source, i) => ({ id: `${i}`, source: source.replace('|', '') }));
    const document = new NotebookDocument(cells, python);
    return { shown: { uri: URI, document }, cell: document.cells[last]!, cursor };
  }
  const about = () => ask('import math', 'math.sq|');
  const one = (item: object, at = about(), defaults?: object) =>
    toCompletions(at, defaults ? { items: [item], itemDefaults: defaults } : [item])?.[0];
  /** What the item replaces and puts there, and how its name reads from the word. */
  const replaces = (item: ReturnType<typeof one>) =>
    item && [item.server.from, item.server.to, item.server.text, item.insertText];

  it.each([
    ['a label alone', { label: 'sqrt' }, [5, 7, 'sqrt', 'sqrt']],
    ['insertText', { label: 'root', insertText: 'sqrt' }, [5, 7, 'sqrt', 'sqrt']],
    [
      'a TextEdit',
      { label: 's', textEdit: { range: range(2, 5, 7), newText: 'sqrt' } },
      [5, 7, 'sqrt', 'sqrt'],
    ],
    [
      'the insert range of an InsertReplaceEdit',
      { label: 's', textEdit: { insert: range(2, 5, 7), replace: range(2, 0, 7), newText: 'x' } },
      [5, 7, 'x', 'x'],
    ],
    [
      'a TextEdit from before the word',
      { label: 's', textEdit: { range: range(2, 4, 7), newText: '.sqrt' } },
      [4, 7, '.sqrt', 'sqrt'],
    ],
    [
      'a TextEdit from inside the word',
      { label: 'sqrt', textEdit: { range: range(2, 6, 7), newText: 'qrt' } },
      [6, 7, 'qrt', 'sqrt'],
    ],
  ])('takes %s', (_, item, expected) => {
    expect(replaces(one(item))).toEqual(expected);
  });

  it.each([
    ['a range', { editRange: range(2, 0, 7) }],
    ['an insert and replace pair', { editRange: { insert: range(2, 0, 7), replace: range(2, 0) } }],
  ])('takes itemDefaults.editRange as %s', (_, defaults) => {
    const item = { label: 'sqrt', textEditText: 'math.sqrt' };
    expect(replaces(one(item, about(), defaults))).toEqual([0, 7, 'math.sqrt', 'sqrt']);
    expect(replaces(one({ label: 'sqrt' }, about(), defaults))).toEqual([0, 7, 'sqrt', 'sqrt']);
  });

  it('keeps the server’s order, by sortText and then as sent', () => {
    const items = [
      { label: 'c', sortText: '2' },
      { label: 'b', sortText: '1' },
      { label: 'z', sortText: '1' },
      { label: 'a' },
    ];
    const names = toCompletions(about(), { isIncomplete: true, items })!.map(i => i.insertText);
    expect(names).toEqual(['b', 'z', 'c', 'a']);
  });

  it.each([
    [2, 'function'],
    [3, 'function'],
    [4, 'function'],
    [6, 'instance'],
    [7, 'class'],
    [9, 'module'],
    [14, 'keyword'],
    [25, 'type parameter'],
    [99, undefined],
  ])('reads kind %s as %s', (kind, type) => {
    expect(one({ label: 'sqrt', kind })!.type).toBe(type);
  });

  it('takes deprecated from the field or the tag', () => {
    expect(one({ label: 'a', deprecated: true })!.deprecated).toBe(true);
    expect(one({ label: 'a', tags: [1] })!.deprecated).toBe(true);
    expect(one({ label: 'a', tags: [] })!.deprecated).toBeUndefined();
  });

  it('puts detail and documentation in the panel, and labelDetails in the label', () => {
    const item = one({
      label: 'sqrt',
      detail: 'Auto-import',
      documentation: { kind: 'plaintext', value: 'the root' },
      labelDetails: { detail: '(x)', description: 'math' },
    })!;
    expect(item.documentation).toBe('Auto-import\n\nthe root');
    expect(item.label).toBe('sqrt(x)  math');
    expect(item.insertText).toBe('sqrt');
    expect(item.server.filterText).toBe('sqrt');
    expect(one({ label: 'a=', filterText: 'a', documentation: 'd' })!.server.filterText).toBe('a');
  });

  it('leaves out a snippet, whether the item or the list says it is one', () => {
    expect(one({ label: 'a', insertTextFormat: 2 })).toBeUndefined();
    expect(one({ label: 'a' }, about(), { insertTextFormat: 2 })).toBeUndefined();
    expect(
      one({ label: 'a', insertTextFormat: 1 }, about(), { insertTextFormat: 2 }),
    ).toBeDefined();
  });

  it.each([
    ['on another line', range(0, 5, 7)],
    ['ending before the cursor', range(2, 0, 4)],
    [
      'running onto the next line',
      { start: { line: 2, character: 5 }, end: { line: 3, character: 0 } },
    ],
    ['with no position', {}],
  ])('leaves out an edit %s', (_, at) => {
    expect(one({ label: 'a', textEdit: { range: at, newText: 'a' } })).toBeUndefined();
  });

  it('leaves out an edit starting after the cursor', () => {
    const at = ask('import math', 'math.sq|rt');
    const textEdit = { range: range(2, 8, 9), newText: 'a' };
    expect(one({ label: 'a', textEdit }, at)).toBeUndefined();
  });

  it('leaves out an edit that touches IPython syntax', () => {
    const at = ask('%time sq|');
    const over = (from: number) => ({
      label: 'a',
      textEdit: { range: range(0, from, 8), newText: 'a' },
    });
    expect(one(over(6), at)).toBeDefined();
    expect(one(over(0), at)).toBeUndefined();
  });

  /** The edits that go with an item at `deque|`, or null when it isn't offered. */
  function importing(edit: object, ...above: string[]) {
    const at = ask(...above, 'deque|');
    const item = one({ label: 'deque', additionalTextEdits: [edit] }, at);
    return item ? item.server.edits() : null;
  }
  const insert = (line: number, character: number, newText: string) => ({
    range: range(line, character),
    newText,
  });

  it('still refuses a rename that would put lines above a command', () => {
    const { shown } = ask('%ls\n|');
    const changes = { [URI]: [{ range: range(0, 0), newText: 'b\n' }] };
    expect(toRenameEdits(shown, { changes })).toMatchObject({ kind: 'error' });
  });

  it('takes edits that go with an item, in the cells they are in', () => {
    expect(importing(insert(0, 9, '\nimport b'), 'import os', 'x = 1')).toEqual([
      { cell: 0, from: 9, to: 9, text: '\nimport b' },
    ]);
  });

  it.each([
    ['above a line magic', '%matplotlib inline\nx = 1', 0],
    ['above a command below the top', 'x = 1\n!ls', 1],
    ['above a timed statement', '%time x = 1', 0],
  ])('puts whole lines %s', (_, source, line) => {
    expect(importing(insert(line, 0, 'import b\n'), source)).toHaveLength(1);
  });

  it.each([
    ['not whole lines before a magic', '%matplotlib inline', insert(0, 0, 'b; ')],
    ['inside a magic', '%matplotlib inline', insert(0, 3, 'import b\n')],
    ['in place of a magic', '%matplotlib inline', { range: range(0, 0, 3), newText: 'b\n' }],
    ['above a cell magic', '%%time\nx = 1', insert(0, 0, 'import b\n')],
    ['on a continued command', '!ls \\\n-l', insert(1, 0, 'import b\n')],
    ['past a cell’s end', 'x = 1', insert(1, 0, 'import b\n')],
  ])('doesn’t offer an item whose edit is %s', (_, source, edit) => {
    expect(importing(edit, source)).toBeNull();
  });

  it('doesn’t offer an item whose edit overlaps what it replaces', () => {
    const at = about();
    const edit = { range: range(2, 3, 6), newText: 'x' };
    expect(one({ label: 'sqrt', additionalTextEdits: [edit] }, at)).toBeUndefined();
  });

  it('resolves an item as the server sent it, with the list’s data', async () => {
    const resolve = vi.fn(async () => ({ detail: 'int', documentation: 'more' }));
    const [item] = toCompletions(
      about(),
      { items: [{ label: 'sqrt', sortText: 's' }], itemDefaults: { data: { mark: 1 } } },
      resolve,
    )!;
    await expect(item!.server.resolve!()).resolves.toEqual({ documentation: 'int\n\nmore' });
    expect(resolve).toHaveBeenCalledWith({ label: 'sqrt', sortText: 's', data: { mark: 1 } });
  });

  it('takes an import sent on resolve, above the cursor only', async () => {
    for (const [line, expected] of [
      [0, [{ cell: 0, from: 11, to: 11, text: '\nimport b' }]],
      [2, null],
    ] as const) {
      const additionalTextEdits = [insert(line, line === 0 ? 11 : 7, '\nimport b')];
      const [item] = toCompletions(about(), [{ label: 'sqrt' }], async () => ({
        additionalTextEdits,
      }))!;
      expect(item!.server.edits()).toEqual([]);
      await item!.server.resolve!();
      expect(item!.server.edits()).toEqual(expected);
    }
  });
});

const code = (id: string, source: string): nbformat.ICell => ({
  cell_type: 'code',
  id,
  source,
  metadata: {},
  outputs: [],
  execution_count: null,
});

let notebook: Notebook;
let dispose: (() => void)[] = [];

const flush = () => vi.advanceTimersByTimeAsync(20);

function kernelFor(matches: string[], from: number, to: number) {
  return {
    requestComplete: vi.fn(async () => ({
      content: {
        status: 'ok',
        matches,
        cursor_start: from,
        cursor_end: to,
        metadata: {
          _jupyter_types_experimental: matches.map(text => ({ text, type: 'function' })),
        },
      },
    })),
    requestInspect: vi.fn(async (_: { code: string }) => ({
      content: { status: 'ok', found: false, data: {}, metadata: {} },
    })),
  };
}

interface Setup {
  /** The cells' sources; the cursor goes to the end of the last. */
  cells?: string[];
  kernel?: ReturnType<typeof kernelFor>;
  /** The `initialize` answers; null leaves a server connecting. */
  pyright?: object | null;
  ruff?: object | null;
  language?: string;
  /** The notebook has no server: the backend is the browser's. */
  none?: boolean;
}

async function setup({
  cells = ['import math', 'math.sq'],
  kernel,
  pyright = COMPLETES,
  ruff = { textDocumentSync: 1 },
  language = 'python',
  none,
}: Setup = {}) {
  const rendermime = createRendermime('', {} as Contents.IManager);
  notebook = createNotebook(rendermime);
  const model = new NotebookModel();
  model.fromJSON({
    nbformat: 4,
    nbformat_minor: 5,
    metadata: { language_info: { name: language } },
    cells: cells.map((source, i) => code(`c${i}`, source)),
  });
  notebook.model = model;
  const holder = document.createElement('div');
  document.body.append(holder);
  Widget.attach(notebook, holder);
  const problems = none
    ? undefined
    : attachCellProblems(notebook, fakeSettings(), STATUS, () => 'a.ipynb');
  const owner = {};
  const session = {
    session: kernel ? { kernel } : null,
    sessionChanged: new Signal(owner),
    kernelChanged: new Signal(owner),
  } as unknown as ISessionContext;
  // No kernel could be started: the press completes without one.
  const ensureKernel = vi.fn(async () => false);
  const commands = createCommands(notebook, session);
  const editing = attachEditing(notebook, session, rendermime, commands, {
    ensureKernel,
    servers: () => problems && { backend: () => problems.backend, settling },
  });
  const settling = () => problems!.backend.connecting!();
  dispose.push(
    () => editing.dispose(),
    () => problems?.dispose(),
  );
  // The words come from the editor's syntax tree, whose grammar loads.
  await vi.dynamicImportSettled();
  const last = cells.length - 1;
  notebook.activeCellIndex = last;
  notebook.mode = 'edit';
  await flush();
  const view = (i = last) => (notebook.widgets[i]!.editor as CodeMirrorEditor).editor;
  view().dispatch({ selection: { anchor: cells[last]!.length } });
  if (!none) {
    for (const [name, capabilities] of [
      ['pyright', pyright],
      ['ruff', ruff],
    ] as const) {
      if (capabilities) FakeSocket.of(name)?.start({ result: { capabilities } });
    }
  }
  await flush();
  const tab = async () => {
    // It resolves once the press is over, which the test drives.
    commands.execute('completer:invoke').catch((e: unknown) => {
      throw e;
    });
    await flush();
  };
  const type = async (text: string) => {
    const at = view().state.selection.main.head;
    view().dispatch({
      changes: { from: at, insert: text },
      selection: { anchor: at + text.length },
    });
    await flush();
  };
  return {
    commands,
    ensureKernel,
    view,
    tab,
    type,
    text: (i = last) => notebook.widgets[i]!.model.sharedModel.getSource(),
    pyright: none ? undefined! : FakeSocket.of('pyright'),
    ruff: none ? undefined! : FakeSocket.of('ruff'),
  };
}

const METHOD = 'textDocument/completion';

const completer = () => document.querySelector('.jp-Completer:not(.lm-mod-hidden)');
const rows = () => [...(completer()?.querySelectorAll('.jp-Completer-item') ?? [])];
const names = () => rows().map(row => row.getAttribute('data-value'));
const panel = () =>
  completer()?.querySelector<HTMLElement>('.jp-Completer-docpanel:not([style*="none"])')
    ?.textContent ?? null;
async function choose(name: string) {
  const row = rows().find(r => r.getAttribute('data-value') === name)!;
  row.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
  await flush();
}

// The completer renders one "page" of items, which has no size without a
// height to divide.
const style = document.createElement('style');
style.textContent = '.jp-Completer-list { max-height: 300px; min-height: 20px; }';
document.head.append(style);

beforeEach(() => {
  vi.useFakeTimers();
  FakeSocket.all = [];
});

afterEach(() => {
  for (const d of dispose) d();
  dispose = [];
  notebook?.dispose();
  document.body.replaceChildren();
  vi.useRealTimers();
});

describe('Tab with no kernel', () => {
  it('lists a ready server’s items and inserts one, starting nothing', async () => {
    const { tab, pyright, ensureKernel, text } = await setup();
    await tab();
    pyright.answer(METHOD, [{ label: 'sqrt', kind: 3 }]);
    await flush();
    expect(names()).toEqual(['sqrt']);
    expect(rows()[0]!.querySelector('.jp-Completer-type')!.getAttribute('data-color-index')).toBe(
      '1',
    );
    await choose('sqrt');
    expect(text()).toBe('math.sqrt');
    expect(ensureKernel).not.toHaveBeenCalled();
  });

  it('declares what it does with items', async () => {
    const { pyright } = await setup();
    const { completion } = pyright.of('initialize')[0].capabilities.textDocument;
    expect(completion.completionItem.snippetSupport).toBe(false);
    expect(completion.completionItem.documentationFormat).toEqual(['plaintext']);
    expect(completion.completionItem.insertReplaceSupport).toBe(true);
    expect(completion.completionItem.resolveSupport.properties).toEqual([
      'documentation',
      'detail',
    ]);
    expect(completion.completionList.itemDefaults).toEqual([
      'editRange',
      'insertTextFormat',
      'data',
    ]);
  });

  it('asks at the cursor, as invoked', async () => {
    const { tab, pyright } = await setup();
    await tab();
    expect(pyright.of(METHOD)[0]).toEqual({
      textDocument: { uri: URI },
      position: { line: 2, character: 7 },
      context: { triggerKind: 1 },
    });
  });

  it('asks only on Tab, not on a trigger character', async () => {
    const { type, pyright } = await setup({ cells: ['import math', 'math'] });
    await type('.');
    await vi.advanceTimersByTimeAsync(2000);
    expect(pyright.of(METHOD)).toEqual([]);
  });

  it('waits for a server still connecting', async () => {
    const { tab, pyright, ensureKernel } = await setup({ pyright: null, ruff: null });
    await tab();
    pyright.start({ result: { capabilities: COMPLETES } });
    await flush();
    pyright.answer(METHOD, [{ label: 'sqrt' }]);
    await flush();
    expect(names()).toEqual(['sqrt']);
    expect(ensureKernel).not.toHaveBeenCalled();
  });

  it('starts the kernel when a server takes longer than a second to connect', async () => {
    const { tab, ensureKernel } = await setup({ pyright: null, ruff: null });
    await tab();
    await vi.advanceTimersByTimeAsync(SERVER_WAIT_MS - 100);
    expect(ensureKernel).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(200);
    expect(ensureKernel).toHaveBeenCalledTimes(1);
  });

  it('asks once for two presses while the server connects', async () => {
    const { tab, pyright } = await setup({ pyright: null, ruff: null });
    await tab();
    await tab();
    pyright.start({ result: { capabilities: COMPLETES } });
    await flush();
    expect(pyright.of(METHOD)).toHaveLength(1);
  });

  it('does nothing if the text changed while the server connected', async () => {
    const { tab, type, pyright, ensureKernel } = await setup({ pyright: null, ruff: null });
    await tab();
    await type('r');
    pyright.start({ result: { capabilities: COMPLETES } });
    await vi.advanceTimersByTimeAsync(2000);
    expect(pyright.of(METHOD)).toEqual([]);
    expect(ensureKernel).not.toHaveBeenCalled();
  });

  it.each([
    ['no server completes', { pyright: { textDocumentSync: 1 } }],
    ['the cursor is in a magic', { cells: ['%ti'] }],
    ['the cursor is in a command', { cells: ['!ls ./da'] }],
    ['the language is TypeScript', { language: 'typescript' }],
    ['there is no server', { none: true }],
  ])('starts the kernel when %s', async (_, options) => {
    const { tab, ensureKernel } = await setup(options);
    await tab();
    expect(ensureKernel).toHaveBeenCalledTimes(1);
    for (const socket of FakeSocket.all) expect(socket.of(METHOD)).toEqual([]);
  });

  it('completes the statement %time times', async () => {
    const { tab, pyright, ensureKernel } = await setup({ cells: ['import math', '%time math.sq'] });
    await tab();
    expect(pyright.of(METHOD)[0].position).toEqual({ line: 2, character: 13 });
    expect(ensureKernel).not.toHaveBeenCalled();
  });
});

describe('with a kernel', () => {
  const both = async (options: Setup = {}) => {
    // As IPython answers `math.sq`: the name alone, from after the dot.
    const kernel = kernelFor(['sq_live', 'sqrt'], 5, 7);
    return { kernel, ...(await setup({ kernel, ...options })) };
  };

  it('lists each name once: the kernel’s, then the server’s, then the cell’s words', async () => {
    const { tab, pyright, ensureKernel } = await both({
      cells: ['import math', 'sq_word = 1\nmath.sq'],
    });
    await tab();
    pyright.answer(METHOD, [{ label: 'isqrt' }, { label: 'sqrt', kind: 2 }]);
    await flush();
    // The words of the cell are listed beside the kernel's today, and
    // stay so beside both.
    expect(names()).toEqual(['sq_live', 'sqrt', 'isqrt', 'sq_word']);
    expect(ensureKernel).not.toHaveBeenCalled();
  });

  it('asks no server inside IPython syntax, where the kernel completes', async () => {
    const kernel = kernelFor(['%time', '%timeit'], 0, 3);
    const { tab, pyright } = await setup({ cells: ['%ti'], kernel });
    await tab();
    expect(pyright.of(METHOD)).toEqual([]);
    expect(names()).toEqual(['%time', '%timeit']);
  });

  it('doesn’t ask again while the list is open, though the server says more', async () => {
    const { tab, type, pyright } = await setup();
    await tab();
    pyright.answer(METHOD, { isIncomplete: true, items: [{ label: 'sqrt' }] });
    await flush();
    await type('r');
    expect(pyright.of(METHOD)).toHaveLength(1);
    expect(names()).toEqual(['sqrt']);
  });

  it('keeps the server’s order among items that match alike', async () => {
    const { tab, pyright } = await setup();
    await tab();
    pyright.answer(METHOD, [
      { label: 'sqz', sortText: '1' },
      { label: 'sqa', sortText: '2' },
    ]);
    await flush();
    expect(names()).toEqual(['sqz', 'sqa']);
  });

  it('inserts an item from a list whose sources start in different places', async () => {
    // A kernel that answers from before the dot.
    const kernel = kernelFor(['math.sqrt'], 0, 7);
    const { tab, type, pyright, text } = await setup({ kernel });
    await tab();
    pyright.answer(METHOD, [{ label: 'isqrt' }]);
    await flush();
    expect(names()).toEqual(['sqrt', 'isqrt']);
    // The first is resolved as it is highlighted, which keeps its name:
    // narrowing the list reads it again.
    await type('r');
    await choose('sqrt');
    expect(text()).toBe('math.sqrt');
  });

  it('gives a kernel’s item without documentation the server’s', async () => {
    const kernel = kernelFor(['sq_live', 'sqrt'], 5, 7);
    const { tab, pyright } = await setup({ kernel });
    await tab();
    pyright.answer(METHOD, [{ label: 'sqrt', documentation: 'as listed' }]);
    await flush();
    expect(names()).toEqual(['sq_live', 'sqrt']);
    expect(kernel.requestInspect).toHaveBeenCalled();
    // `sq_live`, highlighted, is the kernel's alone.
    expect(panel()).toBeNull();
    const key = new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true });
    notebook.activeCell!.editor!.host.dispatchEvent(key);
    await flush();
    pyright.answer('completionItem/resolve', { label: 'sqrt', documentation: 'resolved' });
    await flush();
    expect(panel()).toBe('resolved');
  });

  it('keeps the kernel’s documentation where it has some', async () => {
    const { tab, pyright, kernel } = await both();
    kernel.requestInspect.mockResolvedValue({
      content: { status: 'ok', found: true, data: { 'text/plain': 'live' }, metadata: {} },
    } as never);
    await tab();
    pyright.answer(METHOD, [{ label: 'sqrt', documentation: 'from the server' }]);
    await flush();
    expect(panel()).toBe('live');
  });

  it.each([
    ['errors', (s: FakeSocket) => s.fail(METHOD, 'no')],
    ['answers null', (s: FakeSocket) => s.answer(METHOD, null)],
    ['says nothing', () => {}],
  ])('keeps the kernel’s list when the server %s', async (_, answer) => {
    const { tab, pyright } = await both();
    await tab();
    answer(pyright);
    await vi.advanceTimersByTimeAsync(1100);
    expect(names()).toEqual(['sq_live', 'sqrt']);
  });

  it.each([
    ['fails', () => Promise.reject(new Error('no'))],
    ['is busy', () => new Promise<never>(() => {})],
  ])('keeps the server’s list when the kernel %s', async (_, answer) => {
    const { tab, pyright, kernel } = await both();
    kernel.requestComplete.mockImplementation(answer);
    await tab();
    pyright.answer(METHOD, [{ label: 'isqrt' }]);
    await vi.advanceTimersByTimeAsync(1100);
    expect(names()).toEqual(['isqrt']);
  });

  it('keeps a quick server’s items when another is too slow', async () => {
    const two = { textDocumentSync: 1, completionProvider: {} };
    const { tab, ruff, pyright } = await setup({ ruff: two });
    await tab();
    ruff.answer(METHOD, [{ label: 'sq_ruff' }]);
    await vi.advanceTimersByTimeAsync(COMPLETION_TIMEOUT_MS);
    expect(names()).toEqual(['sq_ruff']);
    expect(pyright.of('$/cancelRequest')).toHaveLength(1);
  });

  it('joins every server’s items, each name once, the first by server name', async () => {
    const two = { textDocumentSync: 1, completionProvider: {} };
    const { tab, ruff, pyright } = await setup({ ruff: two });
    await tab();
    ruff.answer(METHOD, [{ label: 'sqrt' }, { label: 'sq_ruff' }]);
    pyright.answer(METHOD, [{ label: 'sqrt', kind: 3 }]);
    await flush();
    expect(names()).toEqual(['sqrt', 'sq_ruff']);
    expect(rows()[0]!.querySelector('.jp-Completer-type')!.textContent).not.toBe('');
    // Only pyright resolves.
    expect(pyright.of('completionItem/resolve')).toHaveLength(1);
    expect(ruff.of('completionItem/resolve')).toEqual([]);
  });

  it('shows no panel where no server completes', async () => {
    const kernel = kernelFor(['sqrt'], 5, 7);
    kernel.requestInspect.mockResolvedValue({
      content: { status: 'ok', found: true, data: { 'text/plain': 'live' }, metadata: {} },
    } as never);
    const { tab } = await setup({ kernel, language: 'typescript' });
    await tab();
    expect(names()).toEqual(['sqrt']);
    expect(panel()).toBeNull();
  });

  it('shows no stale answer when the cursor’s cell changed', async () => {
    const { tab, pyright } = await setup();
    await tab();
    notebook.activeCellIndex = 0;
    await flush();
    pyright.answer(METHOD, [{ label: 'sqrt' }]);
    await flush();
    expect(names()).toEqual([]);
  });
});

describe('choosing a server’s item', () => {
  it('narrows by filterText, and replaces what was typed since too', async () => {
    const { tab, type, pyright, text } = await setup({ cells: ['def f(alpha): pass\nf('] });
    await tab();
    pyright.answer(METHOD, [
      { label: 'alpha=', filterText: 'alpha' },
      { label: '.beta', filterText: 'al_beta' },
      { label: 'gamma' },
    ]);
    await flush();
    await type('al');
    expect(names()).toEqual(['.beta', 'alpha=']);
    expect(rows()[1]!.querySelector('mark')!.textContent).toBe('al');
    await choose('alpha=');
    expect(text()).toBe('def f(alpha): pass\nf(alpha=');
  });

  it('replaces the range the server gave', async () => {
    const { tab, pyright, text, view } = await setup({ cells: ['d["ke'] });
    await tab();
    pyright.answer(METHOD, [
      { label: '"key"]', textEdit: { range: range(0, 2, 5), newText: '"key"]' } },
    ]);
    await flush();
    await choose('key"]');
    expect(text()).toBe('d["key"]');
    expect(view().state.selection.main.head).toBe(8);
  });

  /** `deque` with an import for the first cell, after `import os`. */
  const DEQUE = {
    label: 'deque',
    textEdit: { range: range(4, 0, 3), newText: 'deque' },
    additionalTextEdits: [{ range: range(0, 9), newText: '\nfrom collections import deque' }],
  };

  it('makes its edits in other cells, one change per cell', async () => {
    const { tab, pyright, text, view } = await setup({ cells: ['import os', 'x = 1', 'deq'] });
    await vi.advanceTimersByTimeAsync(1000);
    await tab();
    pyright.answer(METHOD, [DEQUE]);
    await flush();
    // Highlighting it, which resolves it, changes nothing.
    expect([text(0), text(2)]).toEqual(['import os', 'deq']);
    await choose('deque');
    expect([text(0), text(1), text(2)]).toEqual([
      'import os\nfrom collections import deque',
      'x = 1',
      'deque',
    ]);
    expect(view().state.selection.main.head).toBe(5);
    notebook.widgets[2]!.model.sharedModel.undo();
    expect(text(2)).toBe('deq');
    notebook.widgets[0]!.model.sharedModel.undo();
    expect(text(0)).toBe('import os');
  });

  it('makes both edits of one cell as one change, the cursor after the item', async () => {
    const { tab, type, pyright, text, view } = await setup({ cells: ['deq'] });
    await vi.advanceTimersByTimeAsync(1000);
    await tab();
    pyright.answer(METHOD, [
      {
        label: 'deque',
        additionalTextEdits: [{ range: range(0, 0), newText: 'from collections import deque\n' }],
      },
    ]);
    await flush();
    await vi.advanceTimersByTimeAsync(1000);
    await type('u');
    // So the undo below is of the completion alone, not of the typing too.
    notebook.widgets[0]!.model.sharedModel.clearUndoHistory();
    await choose('deque');
    expect(text()).toBe('from collections import deque\ndeque');
    expect(view().state.selection.main.head).toBe(text().length);
    notebook.widgets[0]!.model.sharedModel.undo();
    expect(text()).toBe('dequ');
  });

  it('inserts nothing if another cell changed since it was asked', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { tab, pyright, text } = await setup({ cells: ['import os', 'x = 1', 'deq'] });
    await tab();
    pyright.answer(METHOD, [DEQUE]);
    await flush();
    notebook.widgets[1]!.model.sharedModel.setSource('x = 2');
    await flush();
    await choose('deque');
    expect([text(0), text(2)]).toEqual(['import os', 'deq']);
    expect(warn.mock.calls.filter(c => String(c[0]).includes('nothing was inserted'))).toHaveLength(
      1,
    );
    warn.mockRestore();
  });

  it('completes a common prefix without choosing an item', async () => {
    const { tab, pyright, text } = await setup({ cells: ['deq'] });
    await tab();
    pyright.answer(METHOD, [
      {
        label: 'deque',
        additionalTextEdits: [{ range: range(0, 0), newText: 'import a\n' }],
      },
      { label: 'deques' },
    ]);
    await flush();
    // Tab in the open list fills in what the names share.
    const key = new KeyboardEvent('keydown', { key: 'Tab', bubbles: true });
    notebook.activeCell!.editor!.host.dispatchEvent(key);
    await flush();
    expect(text()).toBe('deque');
  });

  it('asks the server the item came from to resolve it, with its data', async () => {
    const two = { textDocumentSync: 1, completionProvider: { resolveProvider: true } };
    const { tab, pyright, ruff } = await setup({ ruff: two });
    await tab();
    pyright.answer(METHOD, []);
    ruff.answer(METHOD, [{ label: 'sqr', data: { relay: 'mark' } }]);
    await flush();
    expect(ruff.of('completionItem/resolve')).toEqual([{ label: 'sqr', data: { relay: 'mark' } }]);
    expect(pyright.of('completionItem/resolve')).toEqual([]);
    ruff.answer('completionItem/resolve', { label: 'sqr', documentation: '<img src=x>' });
    await flush();
    // Text, whatever it holds.
    expect(panel()).toBe('<img src=x>');
    expect(completer()!.querySelector('img')).toBeNull();
  });
});

describe('the mask', () => {
  it.each([
    ['%ti', 3],
    ['!ls ', 4],
    ['x = !ls da', 10],
    ['%%bash\nec', 9],
  ])('covers the cursor at %j', (source, at) => {
    const { masks } = maskPython(source);
    expect(masks(at, at) || masks(at - 1, at)).toBe(true);
  });
});
