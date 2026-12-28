import '../../test/notebook-env';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ISessionContext } from '@jupyterlab/apputils';
import type { CodeMirrorEditor } from '@jupyterlab/codemirror';
import type * as nbformat from '@jupyterlab/nbformat';
import type { Notebook } from '@jupyterlab/notebook';
import type { Contents } from '@jupyterlab/services';
import { Signal } from '@lumino/signaling';
import { FakeSocket, fakeSettings } from '../../test/fake-language-server';
import { fakeLanguageKernel } from '../../test/language-kernel';
import type { LanguageServerStatus } from './status';

Range.prototype.getClientRects ??= () => [] as unknown as DOMRectList;
Range.prototype.getBoundingClientRect ??= () => new DOMRect();

const { createNotebook, createRendermime } = await import('../jupyterlab');
const { NotebookModel, NotebookActions } = await import('@jupyterlab/notebook');
const { Widget } = await import('@lumino/widgets');
const { LANGUAGE_TARGET, LANGUAGE_TIMEOUT_MS, createLanguageService, signatureParts } =
  await import('../language-service');
const { hoverDom, languageExtension } = await import('../language-editor');
const { EditorView } = await import('@codemirror/view');
const { createAgentLanguageService } = await import('../agent-language');
const { resetTypeErrorsForTests, setTypeErrorsEnabled } = await import('../type-errors');
const { attachCellProblems } = await import('./cell-problems');
const { hoverContents, toSignatureHelp } = await import('./features');

const STATUS: LanguageServerStatus = {
  rootUri: 'file:///root',
  virtualDocumentsUri: 'file:///root/.virtual_documents',
  servers: [
    { name: 'pyright', languages: ['python'], mimeTypes: [] },
    { name: 'ruff', languages: ['python'], mimeTypes: [] },
  ],
};
const URI = 'file:///root/.virtual_documents/a%20b.ipynb';
const ALL = {
  textDocumentSync: 2,
  hoverProvider: true,
  signatureHelpProvider: { triggerCharacters: ['(', ','] },
  definitionProvider: true,
  renameProvider: true,
};

const code = (id: string, source: string): nbformat.ICell => ({
  cell_type: 'code',
  id,
  source,
  metadata: {},
  outputs: [],
  execution_count: null,
});

// The document: "import math\n\n0;    total = math.sqrt(4)\ntotal\n", with
// Markdown between the two code cells, so indexes differ.
const CELLS = [
  code('a', 'import math'),
  { cell_type: 'markdown', id: 'm', source: 'total', metadata: {} } as nbformat.ICell,
  code('b', '%time total = math.sqrt(4)\ntotal'),
];

let notebook: Notebook;
let dispose: (() => void)[] = [];

function open(cells: nbformat.ICell[] = CELLS) {
  notebook = createNotebook(createRendermime('', {} as Contents.IManager));
  const model = new NotebookModel();
  model.fromJSON({
    nbformat: 4,
    nbformat_minor: 5,
    metadata: { language_info: { name: 'python' } },
    cells,
  });
  notebook.model = model;
  const holder = document.createElement('div');
  document.body.append(holder);
  Widget.attach(notebook, holder);
  notebook.activeCellIndex = 0;
}

/** A session with no kernel, until `kernel` is given one. */
function fakeSession() {
  const session = { session: null as { kernel: unknown } | null, isReady: true };
  const kernelChanged = new Signal<object, unknown>(session);
  Object.assign(session, { kernelChanged, sessionChanged: new Signal(session) });
  return {
    context: session as unknown as ISessionContext,
    set(kernel: unknown) {
      session.session = kernel ? { kernel } : null;
      kernelChanged.emit({});
    },
  };
}

const flush = () => vi.advanceTimersByTimeAsync(0);

async function setup(
  answers: Record<string, object> = {
    pyright: { result: { capabilities: ALL } },
    ruff: { result: { capabilities: ALL } },
  },
  cells = CELLS,
) {
  open(cells);
  const problems = attachCellProblems(notebook, fakeSettings(), STATUS, () => 'a b.ipynb');
  const session = fakeSession();
  const notify = vi.fn();
  const askName = vi.fn(async () => null as string | null);
  const service = createLanguageService(
    notebook,
    session.context,
    { askName, notify },
    LANGUAGE_TIMEOUT_MS,
    () => problems.backend,
  );
  dispose.push(
    () => service.dispose(),
    () => problems.dispose(),
  );
  for (const [name, answer] of Object.entries(answers)) FakeSocket.of(name).start(answer);
  await flush();
  return {
    service,
    problems,
    session,
    notify,
    askName,
    pyright: FakeSocket.of('pyright'),
    ruff: FakeSocket.of('ruff'),
  };
}

const cell = (i: number) => notebook.widgets[i]!;
const view = (i: number) => (cell(i).editor as CodeMirrorEditor).editor;
const text = (i: number) => cell(i).model.sharedModel.getSource();
const select = (i: number, at: number) => {
  notebook.activeCellIndex = i;
  view(i).dispatch({ selection: { anchor: at } });
};
/** Leave a request running: it ends with its connection, or the test. */
const ignore = (asked: Promise<unknown>) => {
  asked.catch(() => {});
};
/** A protocol range on one line of the document. */
const range = (line: number, from: number, to: number) => ({
  start: { line, character: from },
  end: { line, character: to },
});
// Line 2 is `0;    total = math.sqrt(4)`, line 3 `total`.
const TOTAL = [range(2, 6, 11), range(3, 0, 5)];
const hover = (value: string) => ({ contents: { kind: 'plaintext', value } });

beforeEach(() => {
  vi.useFakeTimers();
  FakeSocket.all = [];
  resetTypeErrorsForTests();
});

afterEach(() => {
  for (const d of dispose) d();
  dispose = [];
  notebook?.dispose();
  document.body.replaceChildren();
  vi.useRealTimers();
});

describe('initialize', () => {
  it('asks for what the features read', async () => {
    const { pyright } = await setup();
    const { capabilities } = pyright.of('initialize')[0];
    expect(capabilities.textDocument.hover.contentFormat).toEqual(['markdown', 'plaintext']);
    expect(
      capabilities.textDocument.signatureHelp.signatureInformation.documentationFormat,
    ).toEqual(['plaintext']);
    expect(capabilities.textDocument.definition.linkSupport).toBe(true);
    expect(capabilities.textDocument.rename.prepareSupport).toBe(true);
    expect(capabilities.workspace.workspaceEdit.documentChanges).toBe(true);
  });
});

describe('hover', () => {
  it.each([
    ['MarkupContent', { kind: 'markdown', value: '**a**' }, { markdown: true, text: '**a**' }],
    ['plain text', { kind: 'plaintext', value: '<b>' }, { markdown: false, text: '<b>' }],
    ['a string', 'a', { markdown: true, text: 'a' }],
    ['code', { language: 'python', value: 'x' }, { markdown: true, text: '```python\nx\n```' }],
    [
      'code with a fence in it',
      { language: 'md', value: '```' },
      { markdown: true, text: '````md\n```\n````' },
    ],
    [
      'an array',
      ['a', '', { language: 'py', value: 'x' }],
      { markdown: true, text: 'a\n\n```py\nx\n```' },
    ],
    ['nothing', [], null],
    ['an empty value', { kind: 'markdown', value: ' ' }, null],
    ['nonsense', 7, null],
  ])('reads %s', (_, contents, expected) => {
    expect(hoverContents(contents)).toEqual(expected);
  });

  it('asks where the cursor is in the document, and places the range in the cell', async () => {
    const { service, pyright } = await setup();
    const asked = service.hover(cell(2), 21);
    await flush();
    expect(pyright.asked('textDocument/hover')[0]!.params).toEqual({
      textDocument: { uri: URI },
      position: { line: 2, character: 21 },
    });
    pyright.answer('textDocument/hover', { ...hover('sqrt'), range: range(2, 19, 23) });
    expect(await asked).toEqual({ markdown: false, text: 'sqrt', from: 19, to: 23 });
  });

  it('says nothing on masked text', async () => {
    const { service, pyright } = await setup();
    expect(await service.hover(cell(2), 2)).toBeNull();
    expect(pyright.asked('textDocument/hover')).toEqual([]);
  });

  it('sends the text as it reads now, before the pause after an edit', async () => {
    const { service, pyright } = await setup();
    cell(0).model.sharedModel.setSource('import math, os');
    ignore(service.hover(cell(0), 14));
    await flush();
    expect(pyright.methods().slice(-2)).toEqual(['textDocument/didChange', 'textDocument/hover']);
    expect(pyright.of('textDocument/didChange').at(-1).contentChanges).toEqual([
      { text: 'import math, os\n\n0;    total = math.sqrt(4)\ntotal\n' },
    ]);
  });
});

describe('the choice between servers', () => {
  const ask = async () => {
    const t = await setup();
    const done = vi.fn();
    ignore(t.service.hover(cell(0), 8).then(done));
    await flush();
    return { ...t, done };
  };

  it('takes the first by name, though a later one answered first', async () => {
    const { pyright, ruff, done } = await ask();
    ruff.answer('textDocument/hover', hover('ruff'));
    await flush();
    expect(done).not.toHaveBeenCalled();
    pyright.answer('textDocument/hover', hover('pyright'));
    await flush();
    expect(done.mock.calls[0]![0]).toMatchObject({ text: 'pyright' });
  });

  it('doesn’t wait for a later one once an earlier one has answered', async () => {
    const { pyright, ruff, done } = await ask();
    pyright.answer('textDocument/hover', hover('pyright'));
    await flush();
    expect(done.mock.calls[0]![0]).toMatchObject({ text: 'pyright' });
    // The other is told to stop.
    expect(ruff.of('$/cancelRequest')).toEqual([{ id: ruff.asked('textDocument/hover')[0]!.id }]);
  });

  it.each([
    ['nothing', (s: FakeSocket) => s.answer('textDocument/hover', null)],
    ['an error', (s: FakeSocket) => s.fail('textDocument/hover', 'no')],
  ])('takes a later one after %s from the first', async (_, first) => {
    const { pyright, ruff, done } = await ask();
    first(pyright);
    ruff.answer('textDocument/hover', hover('ruff'));
    await flush();
    expect(done.mock.calls[0]![0]).toMatchObject({ text: 'ruff' });
  });

  it('asks only the servers that say they can, and those that couldn’t say', async () => {
    const { service, pyright, ruff } = await setup({
      pyright: { result: { capabilities: { textDocumentSync: 2 } } },
      // As a second initialize refused: its capabilities aren't known.
      ruff: { error: { code: -32600, message: 'already initialized' } },
    });
    expect(service.can('hover')).toBe(true);
    const asked = service.hover(cell(0), 8);
    await flush();
    expect(pyright.asked('textDocument/hover')).toEqual([]);
    ruff.fail('textDocument/hover', 'Method not found', -32601);
    expect(await asked).toBeNull();
  });

  it('has no feature no server offers', async () => {
    const none = { result: { capabilities: { textDocumentSync: 2 } } };
    const { service, notify, askName } = await setup({ pyright: none, ruff: none });
    expect(service.available).toBe(true);
    for (const feature of ['hover', 'signature', 'definition', 'rename'] as const) {
      expect(service.can(feature)).toBe(false);
    }
    select(2, 16);
    expect(await service.rename()).toBe(false);
    expect(askName).not.toHaveBeenCalled();
    expect(notify).toHaveBeenCalledWith('Can’t rename: no language server here can rename.');
  });
});

describe('keys and clicks', () => {
  it.each([true, false])('take what a server offers: %s', async offered => {
    const goToDefinition = vi.fn(async () => true);
    const rename = vi.fn(async () => true);
    const service = { can: () => offered, goToDefinition, rename };
    const v = new EditorView({
      parent: document.body,
      doc: 'add(1)',
      extensions: [languageExtension(service as never, {} as never)],
    });
    v.posAtCoords = () => 1;
    const click = new MouseEvent('mousedown', {
      button: 0,
      ctrlKey: true,
      bubbles: true,
      cancelable: true,
    });
    v.contentDOM.dispatchEvent(click);
    for (const [key, keyCode] of [
      ['F12', 123],
      ['F2', 113],
    ] as const) {
      v.contentDOM.dispatchEvent(
        new KeyboardEvent('keydown', { key, keyCode, bubbles: true, cancelable: true }),
      );
    }
    await vi.advanceTimersByTimeAsync(0);
    // The click and F12, or neither: the click then stays CodeMirror's own.
    expect(goToDefinition).toHaveBeenCalledTimes(offered ? 2 : 0);
    expect(rename).toHaveBeenCalledTimes(offered ? 1 : 0);
    v.destroy();
  });
});

describe('an answer that can’t be used', () => {
  it('drops a signature when another cell changed since', async () => {
    const { service, pyright, ruff } = await setup();
    const asked = service.signature(cell(2), 24);
    await flush();
    cell(0).model.sharedModel.setSource('import cmath as math');
    pyright.answer('textDocument/signatureHelp', { signatures: [{ label: 'old(x)' }] });
    ruff.answer('textDocument/signatureHelp', null);
    expect(await asked).toBeNull();
  });

  it('is dropped when the text changed since', async () => {
    const { service, pyright, ruff } = await setup();
    const asked = service.hover(cell(2), 21);
    await flush();
    cell(0).model.sharedModel.setSource('import cmath as math');
    pyright.answer('textDocument/hover', hover('old'));
    ruff.answer('textDocument/hover', null);
    expect(await asked).toBeNull();
  });

  it('is null at once when the connection goes', async () => {
    const { service, pyright, ruff } = await setup();
    const done = vi.fn();
    ignore(service.hover(cell(0), 8).then(done));
    await flush();
    pyright.close();
    ruff.close();
    await flush();
    expect(done).toHaveBeenCalledWith(null);
    expect(service.available).toBe(false);
  });

  it('is null after the timeout, and the server is told to stop', async () => {
    const { service, pyright } = await setup();
    const done = vi.fn();
    ignore(service.hover(cell(0), 8).then(done));
    await vi.advanceTimersByTimeAsync(LANGUAGE_TIMEOUT_MS - 1);
    expect(done).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(done).toHaveBeenCalledWith(null);
    expect(pyright.of('$/cancelRequest')).toEqual([
      { id: pyright.asked('textDocument/hover')[0]!.id },
    ]);
  });

  it.each(['hover', 'signature'] as const)('cancels a %s the next one overtakes', async kind => {
    const { service, pyright } = await setup();
    const method = kind === 'hover' ? 'textDocument/hover' : 'textDocument/signatureHelp';
    const done = vi.fn();
    ignore(service[kind](cell(2), 24).then(done));
    await flush();
    ignore(service[kind](cell(2), 25));
    await flush();
    expect(done).toHaveBeenCalledWith(null);
    expect(pyright.of('$/cancelRequest')).toEqual([{ id: pyright.asked(method)[0]!.id }]);
  });
});

describe('signature help', () => {
  const sig = (label: string, parameters: unknown[], extra: object = {}) => ({
    signatures: [{ label, parameters, ...extra }],
  });

  it('reads string and offset labels, and Markdown documentation', () => {
    const found = toSignatureHelp({
      signatures: [
        {
          label: 'f(x, xx)',
          documentation: { kind: 'plaintext', value: 'Does f.' },
          parameters: [{ label: 'x' }, { label: [5, 7], documentation: 'The second.' }],
        },
      ],
      activeParameter: 1,
    })!;
    expect(found.documentation).toBe('Does f.');
    expect(found.parameters[1]!.documentation).toBe('The second.');
    expect(signatureParts(found)).toEqual({ before: 'f(x, ', active: 'xx', after: ')' });
  });

  it.each([
    ['the signature’s own over the answer’s', { activeParameter: 1 }, 0, 1],
    ['the answer’s', {}, 1, 1],
    ['the first, when left out', {}, undefined, 0],
    ['none, when null', {}, null, -1],
    ['none, when null on the signature', { activeParameter: null }, 0, -1],
    ['past the end as it is, which marks none', {}, 9, 9],
    ['none, when negative', {}, -1, -1],
  ])('takes %s as the active parameter', (_, own, answer, expected) => {
    const raw = {
      ...sig('f(a, b)', [{ label: 'a' }, { label: 'b' }], own),
      activeParameter: answer,
    };
    const found = toSignatureHelp(raw)!;
    expect(found.activeParameter).toBe(expected);
    if (expected > 1 || expected < 0) expect(signatureParts(found).active).toBe('');
  });

  it('takes the first signature when the active one is out of range, and null for none', () => {
    const two = { signatures: [{ label: 'a()' }, { label: 'b()' }] };
    expect(toSignatureHelp({ ...two, activeSignature: 1 })!.label).toBe('b()');
    expect(toSignatureHelp({ ...two, activeSignature: 5 })!.label).toBe('a()');
    expect(toSignatureHelp({ signatures: [] })).toBeNull();
    expect(toSignatureHelp(null)).toBeNull();
  });

  it('answers in a `%time` line', async () => {
    const { service, pyright, ruff } = await setup();
    const asked = service.signature(cell(2), 24);
    await flush();
    expect(pyright.asked('textDocument/signatureHelp')[0]!.params).toMatchObject({
      position: { line: 2, character: 24 },
    });
    pyright.answer('textDocument/signatureHelp', sig('sqrt(x)', [{ label: 'x' }]));
    ruff.answer('textDocument/signatureHelp', null);
    expect(await asked).toMatchObject({ label: 'sqrt(x)', activeParameter: 0 });
  });
});

describe('go to definition', () => {
  const go = async (result: unknown) => {
    const t = await setup();
    select(2, 28);
    const done = t.service.goToDefinition();
    await flush();
    t.pyright.answer('textDocument/definition', result);
    t.ruff.answer('textDocument/definition', null);
    return { ...t, went: await done };
  };
  const at = { uri: URI, range: range(2, 6, 11) };

  it.each([
    ['a Location', at],
    ['a list', [at]],
    [
      'a LocationLink, by its selection',
      [{ targetUri: URI, targetRange: range(2, 0, 26), targetSelectionRange: range(2, 6, 11) }],
    ],
    // The server escapes the space its own way.
    ['a URI written otherwise', { ...at, uri: decodeURIComponent(URI) }],
  ])('selects the name from %s', async (_, result) => {
    const { went, notify } = await go(result);
    expect(went).toBe(true);
    expect(notebook.activeCellIndex).toBe(2);
    expect(view(2).state.selection.main).toMatchObject({ from: 6, to: 11 });
    expect(notify).not.toHaveBeenCalled();
  });

  it('goes to another cell', async () => {
    const { went } = await go({ uri: URI, range: range(0, 7, 11) });
    expect(went).toBe(true);
    expect(notebook.activeCellIndex).toBe(0);
    expect(view(0).state.sliceDoc(7, 11)).toBe('math');
  });

  it('names a file outside the notebook', async () => {
    const { went, notify } = await go([
      { uri: 'file:///lib/typeshed/stdlib/pathlib.pyi', range: range(1, 0, 4) },
    ]);
    expect(went).toBe(false);
    expect(notify).toHaveBeenCalledWith('Defined in pathlib.pyi, outside this notebook.');
  });

  it('answers the agent with notebook cells, and nothing for a place outside', async () => {
    const { service, pyright, ruff } = await setup();
    const agent = createAgentLanguageService(
      notebook,
      { check: async () => 'unavailable' },
      service,
    );
    const found = agent.definition(2, 28);
    await flush();
    pyright.answer('textDocument/definition', { uri: URI, range: range(2, 6, 11) });
    ruff.answer('textDocument/definition', null);
    expect(await found).toEqual([{ cell: 2, start: 6, end: 11 }]);
    const outside = agent.definition(2, 28);
    await flush();
    pyright.answer('textDocument/definition', { uri: 'file:///x.py', range: range(0, 0, 1) });
    expect(await outside).toEqual([]);
    pyright.close();
    ruff.close();
    expect(await agent.definition(2, 28)).toBe('unavailable');
  });
});

describe('rename', () => {
  const edit = (r: object, newText = 'sum_') => ({ range: r, newText });
  const changes = (uri: string, edits: unknown[]) => ({ changes: { [uri]: edits } });
  const go = async (result: unknown, cells = CELLS) => {
    const t = await setup(undefined, cells);
    select(2, 16);
    const done = t.service.rename('sum_');
    await flush();
    t.pyright.answer('textDocument/rename', result);
    t.ruff.answer('textDocument/rename', null);
    return { ...t, done: await done };
  };

  it.each([
    [
      'changes',
      changes(
        URI,
        TOTAL.map(r => edit(r)),
      ),
    ],
    [
      'documentChanges',
      {
        documentChanges: [
          { textDocument: { uri: URI, version: 9 }, edits: TOTAL.map(r => edit(r)) },
        ],
        changes: { 'file:///ignored.py': [edit(range(0, 0, 1))] },
      },
    ],
  ])('applies %s in every cell', async (_, result) => {
    const { done, notify, pyright } = await go(result);
    expect(notify).not.toHaveBeenCalled();
    expect(done).toBe(true);
    expect(text(2)).toBe('%time sum_ = math.sqrt(4)\nsum_');
    expect(pyright.asked('textDocument/rename')[0]!.params).toMatchObject({ newName: 'sum_' });
  });

  it.each([
    [
      'another file',
      { changes: { [URI]: [edit(TOTAL[0]!)], 'file:///r/util.py': [edit(range(0, 0, 1))] } },
      'it would also change util.py, which is outside this notebook.',
    ],
    [
      'a file operation',
      {
        documentChanges: [
          { textDocument: { uri: URI }, edits: [edit(TOTAL[0]!)] },
          { kind: 'rename', oldUri: 'file:///r/util.py', newUri: 'file:///r/u.py' },
        ],
      },
      'it would move the file util.py.',
    ],
    [
      'an edit past a cell’s end',
      changes(URI, [edit(TOTAL[0]!), edit(range(0, 7, 99)), edit(range(1, 0, 0))]),
      'one of its changes crosses the end of a cell.',
    ],
    [
      'masked text',
      changes(URI, [edit(TOTAL[1]!), edit(range(2, 0, 5))]),
      'it would change IPython syntax, which the language server doesn’t read.',
    ],
  ])('changes nothing for %s, and says why', async (_, result, reason) => {
    const { done, notify } = await go(result);
    expect(done).toBe(false);
    expect(notify).toHaveBeenCalledWith(`Can’t rename: ${reason}`);
    expect(text(0)).toBe('import math');
    expect(text(2)).toBe('%time total = math.sqrt(4)\ntotal');
  });

  it('shows the server’s refusal', async () => {
    const t = await setup();
    select(2, 16);
    const done = t.service.rename('sum_');
    await flush();
    t.pyright.fail('textDocument/rename', 'That name is in a library.');
    t.ruff.answer('textDocument/rename', null);
    expect(await done).toBe(false);
    expect(t.notify).toHaveBeenCalledWith('Can’t rename: That name is in a library.');
  });

  it('doesn’t show “no such method” from a server that couldn’t say what it does', async () => {
    const t = await setup({
      pyright: { result: { capabilities: ALL } },
      ruff: { error: { code: -32600, message: 'already initialized' } },
    });
    select(2, 16);
    const done = t.service.rename('sum_');
    await flush();
    t.ruff.fail('textDocument/prepareRename', 'Method not found', -32601);
    await flush();
    t.pyright.answer('textDocument/rename', null);
    t.ruff.fail('textDocument/rename', 'Method not found', -32601);
    expect(await done).toBe(false);
    expect(t.notify).toHaveBeenCalledWith(
      'Can’t rename: there is nothing here that can be renamed.',
    );
  });

  const prepares = {
    result: { capabilities: { ...ALL, renameProvider: { prepareProvider: true } } },
  };
  const plain = { result: { capabilities: { textDocumentSync: 2 } } };

  it('asks for the name the server would change', async () => {
    const t = await setup({ pyright: prepares, ruff: plain });
    t.askName.mockResolvedValue('sum_');
    select(2, 16);
    const done = t.service.rename();
    await flush();
    t.pyright.answer('textDocument/prepareRename', TOTAL[1]!);
    await flush();
    expect(t.askName).toHaveBeenCalledWith(cell(2), 'total');
    t.pyright.answer(
      'textDocument/rename',
      changes(
        URI,
        TOTAL.map(r => edit(r)),
      ),
    );
    expect(await done).toBe(true);
  });

  it.each([
    [
      'nothing to rename',
      (s: FakeSocket) => s.answer('textDocument/prepareRename', null),
      'there is nothing here that can be renamed.',
    ],
    [
      'the server’s reason',
      (s: FakeSocket) => s.fail('textDocument/prepareRename', 'A keyword.'),
      'A keyword.',
    ],
    [
      'a range on IPython syntax',
      (s: FakeSocket) => s.answer('textDocument/prepareRename', range(2, 0, 5)),
      'it is IPython syntax, which the language server doesn’t read.',
    ],
  ])('refuses before asking for a name: %s', async (_, answer, reason) => {
    const t = await setup({ pyright: prepares, ruff: plain });
    select(2, 16);
    const done = t.service.rename();
    await flush();
    answer(t.pyright);
    expect(await done).toBe(false);
    expect(t.notify).toHaveBeenCalledWith(`Can’t rename: ${reason}`);
    expect(t.askName).not.toHaveBeenCalled();
  });

  it('says so when nothing answers', async () => {
    const t = await setup();
    select(2, 16);
    const done = t.service.rename('sum_');
    await vi.advanceTimersByTimeAsync(LANGUAGE_TIMEOUT_MS);
    expect(await done).toBe(false);
    expect(t.notify).toHaveBeenCalledWith(
      'Nothing was renamed: the language service didn’t answer.',
    );
  });

  it('changes a cell that has no editor yet', async () => {
    const t = await setup();
    select(2, 16);
    const done = t.service.rename('sum_');
    await flush();
    Object.defineProperty(cell(0), 'editor', { get: () => null });
    t.pyright.answer('textDocument/rename', changes(URI, [edit(range(0, 7, 11), 'm')]));
    expect(await done).toBe(true);
    expect(text(0)).toBe('import m');
  });
});

describe('what is asked', () => {
  it('doesn’t set the marks again for a question about unchanged text', async () => {
    const { service, pyright } = await setup();
    pyright.publish(URI, 0, [
      { range: range(2, 6, 11), message: 'here', severity: 1, source: 'p' },
    ]);
    const dispatch = vi.spyOn(view(2), 'dispatch');
    ignore(service.hover(cell(0), 8));
    await flush();
    expect(dispatch).not.toHaveBeenCalled();
  });

  it('leaves out a cell that is no longer code', async () => {
    const { service, pyright } = await setup();
    notebook.activeCellIndex = 0;
    NotebookActions.changeCellType(notebook, 'markdown');
    ignore(service.hover(cell(2), 21));
    await flush();
    expect(pyright.asked('textDocument/hover')[0]!.params).toMatchObject({
      position: { line: 0, character: 21 },
    });
    expect(await service.hover(cell(0), 1)).toBeNull();
  });

  it('works with the type errors switch off', async () => {
    setTypeErrorsEnabled(false);
    const { service, pyright, ruff } = await setup();
    const asked = service.hover(cell(0), 8);
    await flush();
    pyright.answer('textDocument/hover', hover('math'));
    ruff.answer('textDocument/hover', null);
    expect(await asked).toMatchObject({ text: 'math' });
  });

  it('is the kernel while its comm is open, and the servers again after', async () => {
    const t = await setup();
    const k = fakeLanguageKernel(LANGUAGE_TARGET, {
      language: 'typescript',
      answer: () => ({ locations: [] }),
    });
    t.session.set(k.kernel);
    await flush();
    select(2, 28);
    expect(await t.service.hover(cell(2), 21)).toBeNull();
    await t.service.goToDefinition();
    expect(t.pyright.asked('textDocument/definition')).toEqual([]);
    expect(k.comms[0]!.sent.map(m => m.op)).toEqual(['definition']);
    t.session.set(null);
    await flush();
    ignore(t.service.goToDefinition());
    await flush();
    expect(t.pyright.asked('textDocument/definition')).toHaveLength(1);
  });

  it('is nothing once the notebook’s language is the kernel’s', async () => {
    const { service } = await setup();
    const done = vi.fn();
    ignore(service.hover(cell(0), 8).then(done));
    await flush();
    notebook.model!.setMetadata('language_info', { name: 'typescript' });
    await flush();
    expect(done).toHaveBeenCalledWith(null);
    expect(service.available).toBe(false);
    expect(await service.definitionAt(cell(0), 1)).toBe('unavailable');
  });
});

describe('hoverDom', () => {
  const rendermime = () => createRendermime('', {} as Contents.IManager);
  const hostile = '**bold** <img src="x" onerror="alert(1)"><script>alert(2)</script>';

  it('renders Markdown sanitized, as a Markdown cell is', async () => {
    const { dom, destroy } = hoverDom(
      { markdown: true, text: hostile, from: 0, to: 0 },
      rendermime(),
    );
    await vi.waitFor(() => expect(dom.querySelector('strong')?.textContent).toBe('bold'));
    expect(dom.querySelector('script')).toBeNull();
    expect(dom.querySelector('img')!.getAttribute('onerror')).toBeNull();
    destroy();
  });

  it('sets plain text as text', () => {
    const { dom } = hoverDom({ markdown: false, text: hostile, from: 0, to: 0 }, rendermime());
    expect(dom.textContent).toBe(hostile);
    expect(dom.querySelector('img, strong, script')).toBeNull();
  });
});
