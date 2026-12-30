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
const { KERNEL_LATE_MS, LATE_MS, RESOLVE_WAIT_MS, ServerCompleterModel } =
  await import('../server-completion');
const { attachCellProblems } = await import('./cell-problems');

const URI = 'file:///root/a.ipynb';
const STATUS: LanguageServerStatus = {
  rootUri: 'file:///root',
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
    const cells = sources.map((source, i) => ({ id: `${i}`, source: source.replaceAll('|', '') }));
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

  it.each([
    ['the label', 'data.fr', { label: 'data.frame' }, [0, 7, 'data.frame', 'frame']],
    ['insertText', 'x = a.b.c', { label: 'c', insertText: 'a.b.cd' }, [4, 9, 'a.b.cd', 'cd']],
    ['text on its own line only', 'a\nfr', { label: 'a\nfrom' }, [2, 4, 'a\nfrom', 'a\nfrom']],
    [
      'text no further than what the server read',
      '%time data.fr',
      { label: '%time data.frame' },
      [11, 13, '%time data.frame', '%time data.frame'],
    ],
  ])('starts before the word where %s repeats it', (_, source, item, expected) => {
    expect(replaces(one(item, ask(`${source}|`)))).toEqual(expected);
  });

  it('starts at a word longer than the text first read near the cursor', () => {
    const name = 'moon_'.repeat(20);
    const at = ask(`x = ${name.slice(0, 90)}|`);
    expect(replaces(one({ label: name }, at))).toEqual([4, 94, name, name]);
  });

  it('reads a null editRange as none', () => {
    expect(replaces(one({ label: 'sqrt' }, about(), { editRange: null }))).toEqual([
      5,
      7,
      'sqrt',
      'sqrt',
    ]);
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

  it('cuts a snippet for a cell, whether the item or the list says it is one', () => {
    const text = 'sqrt(${1:x})$0';
    for (const found of [
      one({ label: 'sqrt', insertText: text, insertTextFormat: 2 }),
      one({ label: 'sqrt', insertText: text }, about(), { insertTextFormat: 2 }),
    ]) {
      expect(found!.insertText).toBe('sqrt()');
      expect(found!.server).toMatchObject({ text: 'sqrt()', caret: 5 });
      expect(found!.server.snippet).toBeUndefined();
    }
    const item = { label: 'sqrt', insertText: text, insertTextFormat: 2 };
    const filled = toCompletions(about(), [item], undefined, true)![0]!;
    expect(filled.server).toMatchObject({ text: 'sqrt(x)', snippet: text });
    expect(filled.server.caret).toBeUndefined();
    const plain = one({ label: 'a', insertText: 'a$1', insertTextFormat: 1 }, about(), {
      insertTextFormat: 2,
    });
    expect(plain!.server.text).toBe('a$1');
    expect(plain!.server.snippet).toBeUndefined();
  });

  it.each([
    ['a call', { label: 'sqrt', insertText: 'sqrt($1)' }, 'sqrt'],
    ['a call with nothing to stop at inside', { label: 'now', insertText: 'now()$0' }, 'now'],
    ['a label with its parameters', { label: 'f(x)', insertText: 'f(${1:x})' }, 'f'],
    ['a filterText', { label: '•sqrt', filterText: 'sqrt', insertText: 'sqrt($1)' }, 'sqrt'],
    ['a macro', { label: 'vec!', insertText: 'vec![$1]' }, 'vec!'],
    ['another name’s call', { label: 'main', insertText: 'def($1)' }, undefined],
    ['a longer name’s call', { label: 'printf', insertText: 'print($1)' }, undefined],
    ['a subscript', { label: 'key', insertText: '["${1:key}"]' }, undefined],
    ['no brackets', { label: 'sqrt', insertText: 'sqrt$0' }, undefined],
  ])('names %s by what is before the brackets', (_, item, name) => {
    expect(one({ ...item, insertTextFormat: 2 })!.name).toBe(name);
  });

  it('reads only the text near the cursor, however long the line', () => {
    const work = (length: number) => {
      const at = ask(`x = [${'ab,'.repeat(length)}sq|`);
      const list = Array.from({ length: 20 }, (_, i) => ({ label: `sqrt${i}` }));
      let read = 0;
      const { slice } = String.prototype;
      const spy = vi.spyOn(String.prototype, 'slice').mockImplementation(function (
        this: string,
        ...range
      ) {
        const out = slice.apply(this, range);
        read += out.length;
        return out;
      });
      const tried = vi.spyOn(String.prototype, 'startsWith');
      const found = toCompletions(at, list);
      const calls = tried.mock.calls.length;
      spy.mockRestore();
      tried.mockRestore();
      expect(found).toHaveLength(20);
      return { read, calls };
    };
    expect(work(100_000)).toEqual(work(100));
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
  /** Starts no kernel by default. */
  ensureKernel?: () => Promise<boolean>;
}

async function setup({
  cells = ['import math', 'math.sq'],
  kernel,
  pyright = COMPLETES,
  ruff = { textDocumentSync: 1 },
  language = 'python',
  none,
  ensureKernel: start = async () => false,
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
    : attachCellProblems(notebook, fakeSettings(), STATUS, () => 'a.ipynb', {
        list: () => Promise.resolve([]),
        open: () => {},
      });
  const owner = {};
  const session = {
    session: kernel ? { kernel } : null,
    sessionChanged: new Signal(owner),
    kernelChanged: new Signal(owner),
  } as unknown as ISessionContext;
  // No kernel could be started: the press completes without one.
  const ensureKernel = vi.fn(start);
  const notify = vi.fn<(message: string) => void>();
  const commands = createCommands(notebook, session);
  const editing = attachEditing(notebook, session, rendermime, commands, {
    ensureKernel,
    notify,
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
  const cursorAt = (anchor: number, i = last) => view(i).dispatch({ selection: { anchor } });
  return {
    commands,
    ensureKernel,
    notify,
    session,
    model,
    problems: problems!,
    cursorAt,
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
function pick(name: string) {
  const row = rows().find(r => r.getAttribute('data-value') === name)!;
  row.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
}
/** Choose it, and give up on a resolve the fake server leaves unanswered. */
async function choose(name: string) {
  pick(name);
  await vi.advanceTimersByTimeAsync(RESOLVE_WAIT_MS);
}
function press(key: string) {
  const event = new KeyboardEvent('keydown', { key, bubbles: true });
  notebook.activeCell!.editor!.host.dispatchEvent(event);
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
    expect(completion.completionItem.snippetSupport).toBe(true);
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

  it.each([
    ['', {}],
    [' with the text to replace', { range: range(2, 5, 7) }],
  ])('lists a function once though a server sends it as a snippet%s', async (_, ranged) => {
    const { tab, pyright, ruff, text, view } = await both({
      ruff: COMPLETES,
    });
    await tab();
    const snippet = 'sqrt(${1:x})$0';
    pyright.answer(METHOD, [
      {
        label: 'sqrt',
        documentation: 'the root',
        insertTextFormat: 2,
        ...('range' in ranged
          ? { textEdit: { range: ranged.range, newText: snippet } }
          : { insertText: snippet }),
      },
    ]);
    ruff.answer(METHOD, [{ label: 'sqrt' }]);
    await flush();
    expect(names()).toEqual(['sq_live', 'sqrt']);
    // The kernel's row, which shows the server's documentation.
    await vi.advanceTimersByTimeAsync(0);
    press('ArrowDown');
    await flush();
    pyright.answer('completionItem/resolve', { label: 'sqrt', documentation: 'the root' });
    await flush();
    expect(panel()).toBe('the root');
    await choose('sqrt');
    expect(text()).toBe('math.sqrt');
    expect(view().state.selection.main.head).toBe(9);
  });

  it('lists one row for a snippet and a plain item of two servers', async () => {
    const { tab, pyright, ruff, text } = await setup({ cells: ['sq'], ruff: COMPLETES });
    await tab();
    pyright.answer(METHOD, [{ label: 'sqrt', insertText: 'sqrt($1)', insertTextFormat: 2 }]);
    ruff.answer(METHOD, [{ label: 'sqrt' }, { label: 'sqz' }]);
    await flush();
    expect(names()).toEqual(['sqrt', 'sqz']);
    await choose('sqrt');
    expect(text()).toBe('sqrt()');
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

  const PUSH = { label: 'push', insertText: 'push(${1:value})$0', insertTextFormat: 2 };

  it('cuts a snippet at its first stop, the cursor there, as one that opens a call', async () => {
    const { tab, pyright, text, view } = await setup({ cells: ['xs.pu'] });
    await tab();
    pyright.answer(METHOD, [PUSH]);
    await flush();
    const dispatched = vi.spyOn(view(), 'dispatch');
    await choose('push');
    expect(text()).toBe('xs.push()');
    expect(view().state.selection.main.head).toBe(8);
    expect(dispatched).toHaveBeenCalledWith(
      expect.objectContaining({ userEvent: 'input.complete.call' }),
    );
  });

  it('cuts one the same where its server resolves nothing', async () => {
    const pyright = { textDocumentSync: 1, completionProvider: {} };
    const made = await setup({ cells: ['xs.pu'], pyright });
    await made.tab();
    made.pyright.answer(METHOD, [PUSH]);
    await flush();
    pick('push');
    await flush();
    expect(made.text()).toBe('xs.push()');
    expect(made.view().state.selection.main.head).toBe(8);
  });

  it('keeps the cursor in the call where an import goes with it', async () => {
    const { tab, pyright, text, view } = await setup({ cells: ['import os', 'pu'] });
    await tab();
    pyright.answer(METHOD, [
      { ...PUSH, additionalTextEdits: [{ range: range(0, 9), newText: '\nimport heapq' }] },
    ]);
    await flush();
    await choose('push');
    expect([text(0), text(1)]).toEqual(['import os\nimport heapq', 'push()']);
    expect(view().state.selection.main.head).toBe(5);
  });

  it('keeps the cursor in the call where the import can’t be made', async () => {
    const { tab, pyright, text, view, notify } = await setup({ cells: ['import os', 'pu'] });
    await tab();
    pyright.answer(METHOD, [
      { ...PUSH, additionalTextEdits: [{ range: range(0, 9), newText: '\nimport heapq' }] },
    ]);
    await flush();
    notebook.widgets[0]!.model.sharedModel.setSource('import io');
    await choose('push');
    expect(text(1)).toBe('push()');
    expect(view().state.selection.main.head).toBe(5);
    expect(notify).toHaveBeenCalled();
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

  const WITHOUT = 'Inserted deque without its import: ';

  it.each([
    ['another cell changed', () => notebook.widgets[1]!.model.sharedModel.setSource('x = 2')],
    ['a cell was removed', () => notebook.model!.sharedModel.deleteCell(3)],
    [
      'a cell was replaced by one with the same text',
      () => {
        notebook.model!.sharedModel.deleteCell(3);
        notebook.model!.sharedModel.insertCell(3, code('other', 'y = 2'));
      },
    ],
  ])('inserts the name alone, and says so, when %s', async (_, change) => {
    const cells = ['import os', 'x = 1', 'deq', 'y = 2'];
    const { tab, pyright, text, notify, cursorAt } = await setup({ cells });
    notebook.activeCellIndex = 2;
    await flush();
    cursorAt(3, 2);
    await tab();
    pyright.answer(METHOD, [{ ...DEQUE, textEdit: { range: range(4, 0, 3), newText: 'deque' } }]);
    await flush();
    change();
    await flush();
    await choose('deque');
    expect([text(0), text(2)]).toEqual(['import os', 'deque']);
    expect(notify.mock.calls).toEqual([
      [`${WITHOUT}the notebook changed while the list was open.`],
    ]);
  });

  it('inserts nothing, and says so, when its own cell changed', async () => {
    const { tab, pyright, text, notify } = await setup({ cells: ['import os', 'a = 1\ndeq'] });
    await tab();
    pyright.answer(METHOD, [
      {
        label: 'deque',
        additionalTextEdits: [{ range: range(0, 9), newText: '\nfrom collections import deque' }],
      },
    ]);
    await flush();
    notebook.widgets[1]!.model.sharedModel.updateSource(4, 5, '2');
    await flush();
    await choose('deque');
    expect([text(0), text(1)]).toEqual(['import os', 'a = 2\ndeq']);
    expect(notify.mock.calls).toEqual([
      ['Nothing was inserted: the cell changed while the list was open.'],
    ]);
  });

  it.each([
    ['shorter', '', 'a = \ndeq'],
    ['as long', '2', 'a = 2\ndeq'],
  ])('and so for an item without edits, the cell now %s', async (_, digit, expected) => {
    const { tab, pyright, text, notify } = await setup({
      cells: ['import os', 'a = 1\ndeq'],
      pyright: { textDocumentSync: 1, completionProvider: { resolveProvider: false } },
    });
    await tab();
    pyright.answer(METHOD, [{ label: 'deque' }]);
    await flush();
    notebook.widgets[1]!.model.sharedModel.updateSource(4, 5, digit);
    await flush();
    await choose('deque');
    expect(text(1)).toBe(expected);
    expect(notify.mock.calls).toEqual([
      ['Nothing was inserted: the cell changed while the list was open.'],
    ]);
  });

  it.each([
    ['longer', 'x = 12'],
    ['as long', 'x = 2'],
  ])('and so when it changed after the cursor, the cell now %s', async (_, line) => {
    const { tab, pyright, text, notify, cursorAt } = await setup({
      cells: ['deq\nx = 1'],
      pyright: { textDocumentSync: 1, completionProvider: { resolveProvider: false } },
    });
    cursorAt(3);
    await tab();
    pyright.answer(METHOD, [{ label: 'deque' }]);
    await flush();
    notebook.widgets[0]!.model.sharedModel.updateSource(4, 9, line);
    await flush();
    await choose('deque');
    expect(text(0)).toBe(`deq\n${line}`);
    expect(notify.mock.calls).toEqual([
      ['Nothing was inserted: the cell changed while the list was open.'],
    ]);
  });

  it('leaves a locked cell alone: the name goes in without its import', async () => {
    const { tab, pyright, text, notify } = await setup({ cells: ['import os', 'deq'] });
    notebook.widgets[0]!.model.setMetadata('editable', false);
    await tab();
    pyright.answer(METHOD, [
      {
        label: 'deque',
        additionalTextEdits: [{ range: range(0, 9), newText: '\nfrom collections import deque' }],
      },
    ]);
    await flush();
    await choose('deque');
    expect([text(0), text(1)]).toEqual(['import os', 'deque']);
    expect(notify.mock.calls).toEqual([
      ['Inserted deque without its import: it goes in a locked cell.'],
    ]);
  });

  it('moves an edit after the cursor along with what was typed', async () => {
    const { tab, type, pyright, text, cursorAt } = await setup({ cells: ['deq\nx = 1'] });
    cursorAt(3);
    await tab();
    pyright.answer(METHOD, [
      { label: 'deque', additionalTextEdits: [{ range: range(1, 4, 5), newText: '2' }] },
    ]);
    await flush();
    await type('u');
    await choose('deque');
    expect(text()).toBe('deque\nx = 2');
  });

  /** An item whose import comes only on resolve, chosen at once. */
  async function late(cells = ['import os', 'deq'], cursor?: number) {
    const the = await setup({ cells });
    if (cursor !== undefined) the.cursorAt(cursor);
    await the.tab();
    the.pyright.answer(METHOD, [{ label: 'deque' }]);
    await flush();
    expect(the.pyright.of('completionItem/resolve')).toHaveLength(1);
    pick('deque');
    await flush();
    const resolve = async (line: number, character: number) => {
      the.pyright.answer('completionItem/resolve', {
        label: 'deque',
        additionalTextEdits: [{ range: range(line, character), newText: '\nimport b' }],
      });
      await flush();
    };
    return { ...the, resolve };
  }

  it('waits for the resolve under way, and takes its import', async () => {
    const { text, resolve, view, notify } = await late();
    expect(text()).toBe('deq');
    await resolve(0, 9);
    expect([text(0), text(1)]).toEqual(['import os\nimport b', 'deque']);
    expect(view().state.selection.main.head).toBe(5);
    expect(notify).not.toHaveBeenCalled();
  });

  it('waits no longer than that, then inserts what there is', async () => {
    const { text, notify } = await late();
    await vi.advanceTimersByTimeAsync(RESOLVE_WAIT_MS - 40);
    expect(text()).toBe('deq');
    await vi.advanceTimersByTimeAsync(40);
    expect([text(0), text(1)]).toEqual(['import os', 'deque']);
    expect(notify).not.toHaveBeenCalled();
  });

  it('says nothing when the notebook closed during the wait', async () => {
    const { notify } = await late();
    notebook.widgets[1]!.model.sharedModel.setSource('x');
    notebook.dispose();
    await vi.advanceTimersByTimeAsync(RESOLVE_WAIT_MS);
    expect(notify).not.toHaveBeenCalled();
  });

  it('leaves the cursor where it went during the wait', async () => {
    const { text, resolve, view, cursorAt } = await late();
    cursorAt(0);
    await resolve(0, 9);
    expect(text()).toBe('deque');
    expect(view().state.selection.main.head).toBe(0);
  });

  it('inserts nothing, and says so, when the cell changed during the wait', async () => {
    const { text, resolve, type, notify } = await late();
    await type('x');
    notebook.widgets[1]!.model.sharedModel.updateSource(0, 1, 'D');
    await resolve(0, 9);
    expect([text(0), text(1)]).toEqual(['import os', 'Deqx']);
    expect(notify.mock.calls[0]![0]).toContain('Nothing was inserted');
  });

  it('inserts the name alone, and says so, when the import can’t be made', async () => {
    const { text, resolve, notify } = await late(['deq\nx = 1'], 3);
    // Below the cursor's word.
    await resolve(1, 5);
    expect(text()).toBe('deque\nx = 1');
    expect(notify.mock.calls).toEqual([[`${WITHOUT}the edit it needs can’t be made.`]]);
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

describe('the list', () => {
  const PATHS = ['PurePath', 'PurePosixPath', 'PureWindowsPath'];
  async function pathlib() {
    const the = await setup({ cells: ['import pathlib', 'PureP'] });
    await the.tab();
    the.pyright.answer(
      METHOD,
      PATHS.map(label => ({ label, insertText: `pathlib.${label}` })),
    );
    await flush();
    return the;
  }

  it('opens when the texts share a prefix that no name has', async () => {
    const { type, text } = await pathlib();
    expect(names()).toEqual(PATHS.map(name => `pathlib.${name}`));
    // What is typed still narrows it.
    await type('o');
    expect(names()).toEqual(['pathlib.PurePosixPath']);
    await choose('pathlib.PurePosixPath');
    expect(text()).toBe('pathlib.PurePosixPath');
  });

  it('doesn’t fill in such a prefix on a second Tab', async () => {
    const { text } = await pathlib();
    press('Tab');
    await flush();
    expect(text()).toBe('PureP');
    expect(names()).toHaveLength(3);
  });

  it('escapes the labels it narrows', async () => {
    const { tab, type, pyright } = await setup({ cells: ['import math', 'math.'] });
    await tab();
    pyright.answer(METHOD, [{ label: 's<img src=x>' }, { label: '<img src=y>', filterText: 'sb' }]);
    await flush();
    await type('s');
    expect(completer()!.querySelector('img')).toBeNull();
    const shown = rows().map(row => row.querySelector('.jp-Completer-match')!.textContent);
    expect(shown.sort()).toEqual(['<img src=y>', 's<img src=x>']);
  });

  it('counts characters as the completer does, past an emoji', async () => {
    const { tab, type, pyright, text } = await setup({ cells: ['import math', '"😀"; math.sq'] });
    await tab();
    expect(pyright.of(METHOD)[0].position.character).toBe('"😀"; math.sq'.length);
    pyright.answer(METHOD, [{ label: 'sqrt' }]);
    await flush();
    await type('r');
    expect(rows()[0]!.querySelector('mark')!.textContent).toBe('sqr');
    await choose('sqrt');
    expect(text()).toBe('"😀"; math.sqrt');
  });

  it('replaces what a text without a range repeats', async () => {
    const { tab, pyright, text } = await setup({ cells: ['data.fr'] });
    await tab();
    pyright.answer(METHOD, [{ label: 'data.frame' }]);
    await flush();
    await choose('frame');
    expect(text()).toBe('data.frame');
  });
});

describe('a slow side', () => {
  /** A kernel and a server that answer when told to; renders are counted. */
  async function held(matches = ['sq_live']) {
    const kernel = kernelFor(matches, 5, 7);
    const reply = await kernel.requestComplete();
    let answerKernel!: () => void;
    kernel.requestComplete.mockImplementation(
      () => new Promise(resolve => (answerKernel = () => resolve(reply))),
    );
    const renders = vi.spyOn(ServerCompleterModel.prototype, 'setCompletionItems');
    const the = await setup({ kernel, cells: ['import math', 'sq_word = 1\nmath.sq'] });
    await the.tab();
    const server = async (items: object[] = [{ label: 'isqrt' }]) => {
      the.pyright.answer(METHOD, items);
      await flush();
    };
    const live = async () => {
      answerKernel();
      await flush();
    };
    const after = (ms: number) => vi.advanceTimersByTimeAsync(ms);
    return { ...the, server, live, after, renders };
  }
  afterEach(() => vi.restoreAllMocks());

  it('is waited for while both are quick: one list, rendered once', async () => {
    const { server, live, after, renders } = await held();
    await live();
    await after(LATE_MS - 60);
    expect(names()).toEqual([]);
    await server();
    await after(1000);
    expect(names()).toEqual(['sq_live', 'isqrt', 'sq_word']);
    expect(renders).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['server', 'live', LATE_MS, ['sq_live', 'sq_word']],
    ['kernel', 'server', KERNEL_LATE_MS, ['isqrt', 'sq_word']],
  ] as const)(
    'leaves the list without the %s, slow or silent',
    async (_, first, late, expected) => {
      const the = await held();
      await the[first]();
      // `first` answered 20ms ago.
      await the.after(late - 40);
      expect(names()).toEqual([]);
      await the.after(40);
      expect(names()).toEqual(expected);
      // The other's answer, later, changes nothing.
      await (first === 'live' ? the.server() : the.live());
      await the.after(1000);
      expect(names()).toEqual(expected);
      expect(the.renders).toHaveBeenCalledTimes(1);
    },
  );

  it('keeps a dropped answer out of the documentation too', async () => {
    const { live, server, after } = await held(['sqrt']);
    await live();
    await after(LATE_MS);
    await server([{ label: 'sqrt', documentation: 'late' }]);
    await after(1000);
    expect(panel()).toBeNull();
  });

  it('gets its full time when the other has nothing', async () => {
    const { live, server, after } = await held([]);
    await live();
    await after(500);
    await server();
    expect(names()).toEqual(['isqrt', 'sq_word']);
  });

  it('gets its full time though the cell’s words are there at once', async () => {
    const { live, server, after } = await held();
    await after(500);
    expect(names()).toEqual([]);
    await server([]);
    await live();
    expect(names()).toEqual(['sq_live', 'sq_word']);
  });
});

describe('documentation', () => {
  const press2 = async () => {
    press('ArrowDown');
    await flush();
  };

  it('stays as listed when resolve has none', async () => {
    const { tab, pyright } = await setup();
    await tab();
    pyright.answer(METHOD, [{ label: 'sqrt', documentation: 'as listed' }]);
    await flush();
    pyright.answer('completionItem/resolve', { label: 'sqrt' });
    await flush();
    expect(panel()).toBe('as listed');
  });

  it('is the server’s listed one for a kernel’s item when resolve has none', async () => {
    const kernel = kernelFor(['sqrt'], 5, 7);
    const { tab, pyright } = await setup({ kernel });
    await tab();
    pyright.answer(METHOD, [{ label: 'sqrt', documentation: 'as listed' }]);
    await flush();
    pyright.answer('completionItem/resolve', { label: 'sqrt' });
    await flush();
    expect(panel()).toBe('as listed');
  });

  it('that comes for an item no longer highlighted isn’t shown', async () => {
    const kernel = kernelFor(['sqa', 'sqb'], 5, 7);
    const { tab, pyright } = await setup({ kernel });
    await tab();
    pyright.answer(METHOD, [{ label: 'sqa' }, { label: 'sqb' }]);
    await flush();
    await press2();
    const [first, second] = pyright.asked('completionItem/resolve');
    pyright.receive({ id: second!.id, result: { label: 'sqb', documentation: 'of b' } });
    await flush();
    pyright.receive({ id: first!.id, result: { label: 'sqa', documentation: 'of a' } });
    await flush();
    expect(panel()).toBe('of b');
  });

  it('of an earlier list is forgotten when no server completes', async () => {
    const kernel = kernelFor(['sqrt'], 5, 7);
    const { tab, pyright } = await setup({ kernel });
    await tab();
    pyright.answer(METHOD, [{ label: 'sqrt', documentation: 'earlier' }]);
    await flush();
    press('Escape');
    await flush();
    pyright.close();
    await flush();
    // The panel is off with no server, so ask the model what it found.
    const resolve = vi.spyOn(ServerCompleterModel.prototype, 'resolveItem');
    await tab();
    expect(names()).toEqual(['sqrt']);
    const found = await resolve.mock.results[0]!.value;
    expect(found).toBeTruthy();
    expect(found.documentation).toBeFalsy();
    resolve.mockRestore();
  });
});

describe('the presses and the connection', () => {
  const held = () => {
    let release!: () => void;
    const started = new Promise<boolean>(resolve => (release = () => resolve(false)));
    return { ensureKernel: () => started, release: () => release() };
  };

  it('opens no second list for a press that waited for the kernel', async () => {
    const { ensureKernel, release } = held();
    const { tab, pyright } = await setup({ pyright: null, ruff: null, ensureKernel });
    await tab();
    await vi.advanceTimersByTimeAsync(SERVER_WAIT_MS);
    pyright.start({ result: { capabilities: COMPLETES } });
    await flush();
    await tab();
    pyright.answer(METHOD, [{ label: 'sqrt' }]);
    await flush();
    press('Escape');
    await flush();
    release();
    await flush();
    expect(pyright.of(METHOD)).toHaveLength(1);
    expect(names()).toEqual([]);
  });

  it('waits for a kernel that is starting before asking the server', async () => {
    const { ensureKernel } = held();
    const the = await setup({ ensureKernel });
    the.commands.execute('tooltip:launch').catch(() => {});
    await flush();
    Object.assign(the.session, { session: { kernel: kernelFor([], 5, 7) } });
    await the.tab();
    expect(the.pyright.of(METHOD)).toEqual([]);
    expect(the.ensureKernel).toHaveBeenCalledTimes(2);
  });

  it('stops waiting when the connections close', async () => {
    const { tab, pyright, ruff, ensureKernel } = await setup({ pyright: null, ruff: null });
    await tab();
    pyright.close();
    ruff.close();
    await flush();
    expect(ensureKernel).toHaveBeenCalledTimes(1);
  });

  it('settles what waits for a connection when it is disposed of', async () => {
    const { problems } = await setup({ pyright: null, ruff: null });
    let settled = false;
    const done = () => (settled = true);
    problems.backend.connecting!()!.then(done, done);
    problems.dispose();
    await flush();
    expect(settled).toBe(true);
  });

  it('resolves with a server that couldn’t say what it can do', async () => {
    const { tab, pyright } = await setup({ pyright: null });
    pyright.start({ error: { code: -32600, message: 'initialized already' } });
    await flush();
    await tab();
    pyright.answer(METHOD, [{ label: 'sqrt' }]);
    await flush();
    expect(pyright.of('completionItem/resolve')).toHaveLength(1);
  });

  it('asks no server at the first character of IPython syntax', async () => {
    const { tab, pyright, ensureKernel, cursorAt } = await setup({ cells: ['x = !ls'] });
    cursorAt(4);
    await tab();
    expect(pyright.of(METHOD)).toEqual([]);
    expect(ensureKernel).toHaveBeenCalledTimes(1);
  });

  it('cancels a request the next press overtakes', async () => {
    const { tab, pyright } = await setup();
    await tab();
    await tab();
    expect(pyright.of(METHOD)).toHaveLength(2);
    expect(pyright.of('$/cancelRequest')).toHaveLength(1);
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
