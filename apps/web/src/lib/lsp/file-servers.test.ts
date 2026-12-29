// A text file's editor on its language servers (#1513): the real file editor
// in jsdom, with stand-in sockets for the servers.
import '../../test/notebook-env';
import {
  acceptCompletion,
  completionStatus,
  currentCompletions,
  startCompletion,
} from '@codemirror/autocomplete';
import { undo } from '@codemirror/commands';
import { forEachDiagnostic } from '@codemirror/lint';
import { EditorSelection } from '@codemirror/state';
import { runScopeHandlers, type EditorView } from '@codemirror/view';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FakeSocket, diagnostic, fakeSettings } from '../../test/fake-language-server';
import { createFileEditor, type FileEditor } from '../file-editor';
import { resetTypeErrorsForTests, setTypeErrorsEnabled } from '../type-errors';
import { attachFileLanguage, fileServers, languageId, type FileLanguage } from './file-load';
import { pathUnder, fileUri } from './file-uri';
import type { LanguageServerStatus } from './status';

Range.prototype.getClientRects ??= () => [] as unknown as DOMRectList;
Range.prototype.getBoundingClientRect ??= () => new DOMRect();

const STATUS: LanguageServerStatus = {
  rootUri: 'file:///root',
  virtualDocumentsUri: 'file:///root/.virtual_documents',
  servers: [
    { name: 'alpha', languages: ['typescript', 'typescriptreact'], mimeTypes: [] },
    { name: 'beta', languages: ['typescript'], mimeTypes: [] },
    { name: 'html', languages: [], mimeTypes: ['text/html'] },
    { name: 'py', languages: ['python'], mimeTypes: [] },
  ],
};

const CAPABILITIES = {
  textDocumentSync: 1,
  completionProvider: { resolveProvider: true, triggerCharacters: ['.'] },
  hoverProvider: true,
  signatureHelpProvider: {},
  definitionProvider: true,
  renameProvider: true,
  documentFormattingProvider: true,
  documentRangeFormattingProvider: true,
};

const opened: { file: FileEditor; language: FileLanguage }[] = [];

function start(
  text: string,
  path = 'src/a.ts',
  { readOnly = false, status = STATUS as LanguageServerStatus | null } = {},
) {
  const parent = document.createElement('div');
  document.body.append(parent);
  const file = createFileEditor(parent, { text, name: path.split('/').pop()!, readOnly });
  const host = { notify: vi.fn(), open: vi.fn() };
  const language = attachFileLanguage(
    file.view,
    path,
    { status: () => Promise.resolve(status), connect: fakeSettings() },
    host,
  );
  opened.push({ file, language });
  return { file, view: file.view, language, host };
}

/** Wait for the sockets, and have each server answer `initialize`. */
async function ready(names: string[], capabilities: object = CAPABILITIES) {
  await vi.waitFor(() => expect(FakeSocket.all.length).toBeGreaterThanOrEqual(names.length));
  const sockets = names.map(name => FakeSocket.of(name));
  for (const socket of sockets) socket.start({ result: { capabilities } });
  await vi.waitFor(() => {
    for (const socket of sockets) expect(socket.methods()).toContain('textDocument/didOpen');
  });
  return sockets;
}

const asked = (socket: FakeSocket, method: string, times = 1) =>
  vi.waitFor(() => expect(socket.asked(method).length).toBeGreaterThanOrEqual(times));

const marks = (view: EditorView) => {
  const out: [number, number, string][] = [];
  forEachDiagnostic(view.state, (d, from, to) => out.push([from, to, d.message]));
  return out;
};

const cursor = (view: EditorView, at: number, head = at) =>
  view.dispatch({ selection: { anchor: at, head } });

const type = (view: EditorView, text: string) => {
  const at = view.state.selection.main.head;
  view.dispatch({
    changes: { from: at, insert: text },
    selection: { anchor: at + text.length },
    userEvent: 'input.type',
  });
};

const press = (view: EditorView, key: string, more: KeyboardEventInit = {}) =>
  runScopeHandlers(view, new KeyboardEvent('keydown', { key, ...more }), 'editor');

const range = (line: number, from: number, endLine: number, to: number) => ({
  start: { line, character: from },
  end: { line: endLine, character: to },
});

beforeEach(() => {
  FakeSocket.all = [];
  resetTypeErrorsForTests();
});

afterEach(() => {
  for (const { file, language } of opened.splice(0)) {
    language.dispose();
    file.dispose();
  }
  document.body.innerHTML = '';
});

describe('which servers a file has', () => {
  it.each([
    ['a.ts', 'typescript'],
    ['a.TSX', 'typescriptreact'],
    ['a.js', 'javascript'],
    ['a.jsx', 'javascriptreact'],
    ['a.pyi', 'python'],
    ['a.html', 'html'],
    ['a.scss', 'scss'],
    ['a.jsonc', 'jsonc'],
    ['a.yml', 'yaml'],
    ['a.rs', 'rust'],
    ['a.zsh', 'shellscript'],
    ['.bashrc', 'shellscript'],
    ['a.md', 'markdown'],
    ['a.go', 'go'],
    ['notes.unknown', ''],
  ])('%s is %s', (name, id) => expect(languageId(`dir/${name}`)).toBe(id));

  it('matches by language id or MIME type, in name order', () => {
    expect(fileServers(STATUS, 'a.ts')).toEqual(['alpha', 'beta']);
    expect(fileServers(STATUS, 'a.tsx')).toEqual(['alpha']);
    expect(fileServers(STATUS, 'a.html')).toEqual(['html']);
    expect(fileServers(STATUS, 'a.txt')).toEqual([]);
  });

  it('connects to nothing when no server matches, or there are none', async () => {
    start('x', 'a.txt');
    start('x', 'a.ts', { status: null });
    await new Promise(r => setTimeout(r, 50));
    expect(FakeSocket.all).toEqual([]);
  });

  it('connects to nothing when closed while the client loads', async () => {
    const { language } = start('x', 'a.py');
    // The status has arrived, the client hasn't.
    await Promise.resolve();
    await Promise.resolve();
    language.dispose();
    await new Promise(r => setTimeout(r, 50));
    expect(FakeSocket.all).toEqual([]);
  });

  it('connects when a rename gives the file a server, and leaves it when it takes it', async () => {
    const { language, view } = start('x = 1', 'a.txt');
    language.setPath('a.py');
    const [py] = await ready(['py']);
    expect(py!.of('textDocument/didOpen')[0].textDocument).toMatchObject({
      uri: 'file:///root/a.py',
      languageId: 'python',
    });
    py!.publish('file:///root/a.py', 0, [diagnostic(0, 0, 1)]);
    expect(marks(view)).toHaveLength(1);
    language.setPath('a.txt');
    expect(py!.of('textDocument/didClose')).toEqual([
      { textDocument: { uri: 'file:///root/a.py' } },
    ]);
    expect(py!.readyState).toBe(py!.CLOSED);
    expect(marks(view)).toEqual([]);
  });
});

describe('the file’s URI', () => {
  it.each([
    ['file:///home/me/nb', 'a b/c#.ts', 'file:///home/me/nb/a%20b/c%23.ts'],
    ['file:///', 'Users/me/a.ts', 'file:///Users/me/a.ts'],
    ['file:///C:/', 'src/a.ts', 'file:///C:/src/a.ts'],
    ['file://server/share', 'a.ts', 'file://server/share/a.ts'],
  ])('under %s', (root, path, uri) => {
    expect(fileUri(root, path)).toBe(uri);
    expect(pathUnder(root, uri)).toBe(path);
  });

  it('reads a server’s own way of writing a drive, and nothing outside the root', () => {
    expect(pathUnder('file:///C:/nb', 'file:///c%3A/nb/a.ts')).toBe('a.ts');
    expect(pathUnder('file:///root', 'file:///rootless/a.ts')).toBeNull();
    expect(pathUnder('file:///root', 'file:///usr/lib/a.ts')).toBeNull();
    expect(pathUnder('file:///root', 'file:///root/..%2Fetc/a')).toBeNull();
    expect(pathUnder('file:///root', 'file:///root')).toBeNull();
  });
});

describe('what the server reads', () => {
  it('is the editor’s text: no byte order mark, \\n lines, and marks on the right characters', async () => {
    const { view } = start('\uFEFF// 🌍\r\nconst a = 🌍;\r\n');
    const [alpha] = await ready(['alpha']);
    const { textDocument } = alpha!.of('textDocument/didOpen')[0];
    expect(textDocument.uri).toBe('file:///root/src/a.ts');
    expect(textDocument.text).toBe('// 🌍\nconst a = 🌍;\n');
    alpha!.publish(textDocument.uri, 0, [diagnostic(1, 10, 12, 'astral')]);
    const [from, to] = marks(view)[0]!;
    expect(view.state.sliceDoc(from, to)).toBe('🌍');
  });

  it('keeps places in a file of mixed line endings', async () => {
    const { view } = start('a\r\nb\rc\nd\r');
    const [alpha] = await ready(['alpha']);
    const { textDocument } = alpha!.of('textDocument/didOpen')[0];
    // A lone \r would end a line for the server and not for the editor.
    expect(textDocument.text).toBe('a\r\nb c\nd ');
    alpha!.publish(textDocument.uri, 0, [diagnostic(2, 0, 1)]);
    const [from, to] = marks(view)[0]!;
    expect(view.state.sliceDoc(from, to)).toBe('d');
  });

  it('follows edits and a new version from disk, and is told of saves', async () => {
    const { file, view, language } = start('one\n');
    const [alpha] = await ready(['alpha'], { ...CAPABILITIES, textDocumentSync: 1 });
    cursor(view, 3);
    type(view, ' two');
    language.saved();
    await vi.waitFor(() => expect(alpha!.methods()).toContain('textDocument/didSave'));
    const methods = alpha!.methods();
    expect(methods.indexOf('textDocument/didChange')).toBeLessThan(
      methods.indexOf('textDocument/didSave'),
    );
    expect(alpha!.of('textDocument/didChange').at(-1).contentChanges).toEqual([
      { text: 'one two\n' },
    ]);
    file.setText('three\r\n');
    await vi.waitFor(() =>
      expect(alpha!.of('textDocument/didChange').at(-1).contentChanges).toEqual([
        { text: 'three\n' },
      ]),
    );
  });

  it('sends the text with a save when the server asks, and no save to one that wants none', async () => {
    const { language } = start('one\n');
    await vi.waitFor(() => expect(FakeSocket.all).toHaveLength(2));
    const alpha = FakeSocket.of('alpha');
    const beta = FakeSocket.of('beta');
    alpha.start({
      result: { capabilities: { textDocumentSync: { save: { includeText: true } } } },
    });
    beta.start({ result: { capabilities: { textDocumentSync: { change: 1 } } } });
    await vi.waitFor(() => expect(beta.methods()).toContain('textDocument/didOpen'));
    language.saved();
    await vi.waitFor(() => expect(alpha.of('textDocument/didSave')[0]?.text).toBe('one\n'));
    expect(beta.methods()).not.toContain('textDocument/didSave');
  });

  it('is closed under the old name and opened under the new one on a rename', async () => {
    const { language } = start('x');
    const [alpha] = await ready(['alpha']);
    language.setPath('lib/b.ts');
    await vi.waitFor(() => expect(alpha!.of('textDocument/didOpen')).toHaveLength(2));
    expect(alpha!.of('textDocument/didClose')).toEqual([
      { textDocument: { uri: 'file:///root/src/a.ts' } },
    ]);
    expect(alpha!.of('textDocument/didOpen')[1].textDocument.uri).toBe('file:///root/lib/b.ts');
    expect(alpha!.readyState).toBe(alpha!.OPEN);
  });

  it('is closed with the editor', async () => {
    const { language } = start('x');
    const [alpha] = await ready(['alpha']);
    language.dispose();
    expect(alpha!.of('textDocument/didClose')).toEqual([
      { textDocument: { uri: 'file:///root/src/a.ts' } },
    ]);
    expect(alpha!.readyState).toBe(alpha!.CLOSED);
  });
});

describe('marks', () => {
  it('shows every server’s, and the switch hides them', async () => {
    const { view } = start('abc def');
    const [alpha, beta] = await ready(['alpha', 'beta']);
    alpha!.publish('file:///root/src/a.ts', 0, [diagnostic(0, 0, 3, 'first')]);
    beta!.publish('file:///root/src/a.ts', 0, [diagnostic(0, 4, 7, 'second')]);
    expect(marks(view)).toEqual([
      [0, 3, 'first'],
      [4, 7, 'second'],
    ]);
    setTypeErrorsEnabled(false);
    expect(marks(view)).toEqual([]);
    setTypeErrorsEnabled(true);
    expect(marks(view)).toHaveLength(2);
    beta!.close();
    expect(marks(view)).toEqual([[0, 3, 'first']]);
  });
});

/** Type `typed` at the end of `text`, ask, and answer alpha with `items`. */
async function complete(text: string, items: object[], more = {}) {
  const made = start(text, 'src/a.ts', more);
  const [alpha, beta] = await ready(['alpha', 'beta']);
  cursor(made.view, made.view.state.doc.length);
  startCompletion(made.view);
  await asked(alpha!, 'textDocument/completion');
  await asked(beta!, 'textDocument/completion');
  alpha!.answer('textDocument/completion', items);
  beta!.answer('textDocument/completion', []);
  await vi.waitFor(() => expect(completionStatus(made.view.state)).toBe('active'));
  // CodeMirror takes no accept in the list's first moments.
  await new Promise(r => setTimeout(r, 100));
  return { ...made, alpha: alpha!, beta: beta! };
}

const top = (newText: string) => [{ range: range(0, 0, 0, 0), newText }];

describe('completion', () => {
  it.each(['Enter', 'Tab'])('lists what matches what was typed, and %s takes it', async key => {
    const { view } = await complete('co', [
      { label: 'zeta' },
      { label: 'concat', kind: 3 },
      { label: 'const' },
    ]);
    expect(currentCompletions(view.state).map(c => c.label)).toEqual(['concat', 'const']);
    expect(press(view, key)).toBe(true);
    await vi.waitFor(() => expect(view.state.doc.toString()).toBe('concat'));
    expect(view.state.selection.main.head).toBe(6);
  });

  it('makes an import with the item, in one step of undo', async () => {
    const { view } = await complete('\nsq', [
      { label: 'sqrt', additionalTextEdits: top('import { sqrt } from "math";\n') },
    ]);
    acceptCompletion(view);
    await vi.waitFor(() =>
      expect(view.state.doc.toString()).toBe('import { sqrt } from "math";\n\nsqrt'),
    );
    expect(view.state.selection.main.head).toBe(view.state.doc.length);
    undo(view);
    expect(view.state.doc.toString()).toBe('\nsq');
  });

  it('waits for an import that comes with the resolve, keeping what is typed meanwhile', async () => {
    const { view, alpha } = await complete('\nsq', [{ label: 'sqrt' }]);
    await asked(alpha, 'completionItem/resolve');
    acceptCompletion(view);
    type(view, ';');
    alpha.answer('completionItem/resolve', {
      label: 'sqrt',
      additionalTextEdits: top('import sqrt;\n'),
    });
    await vi.waitFor(() => expect(view.state.doc.toString()).toBe('import sqrt;\n\nsqrt;'));
  });

  it('fills in a snippet, and Tab goes to its next field', async () => {
    const { view } = await complete('<di', [
      {
        label: 'div',
        filterText: '<div',
        insertTextFormat: 2,
        textEdit: { range: range(0, 0, 0, 3), newText: '<div class="$1">$0</div>' },
      },
    ]);
    acceptCompletion(view);
    await vi.waitFor(() => expect(view.state.doc.toString()).toBe('<div class=""></div>'));
    expect(view.state.selection.main.head).toBe(12);
    press(view, 'Tab');
    expect(view.state.selection.main.head).toBe(14);
  });

  it('asks again as the text grows, and uses no answer about older text', async () => {
    const { view, alpha } = await complete('co', [{ label: 'const' }]);
    type(view, 'n');
    await asked(alpha, 'textDocument/completion', 2);
    expect(alpha.of('textDocument/didChange').at(-1).contentChanges).toEqual([{ text: 'con' }]);
  });

  it('is started by Tab after text, and Tab indents in the leading space', async () => {
    const { view } = start('  ', 'src/a.ts');
    const [alpha] = await ready(['alpha', 'beta']);
    cursor(view, 2);
    press(view, 'Tab');
    expect(view.state.doc.toString().length).toBeGreaterThan(2);
    expect(alpha!.asked('textDocument/completion')).toEqual([]);
    type(view, 'x');
    const before = view.state.doc.toString();
    press(view, 'Tab');
    await asked(alpha!, 'textDocument/completion');
    expect(view.state.doc.toString()).toBe(before);
  });

  it('uses no answer about older text', async () => {
    const { view } = start('co');
    const [alpha, beta] = await ready(['alpha', 'beta']);
    cursor(view, 2);
    startCompletion(view);
    await asked(alpha!, 'textDocument/completion');
    await asked(beta!, 'textDocument/completion');
    // Not typed, so CodeMirror itself keeps waiting for the first answer.
    view.dispatch({ changes: { from: 0, insert: ' ' } });
    alpha!.answer('textDocument/completion', [{ label: 'const' }]);
    beta!.answer('textDocument/completion', []);
    await new Promise(r => setTimeout(r, 100));
    expect(currentCompletions(view.state)).toEqual([]);
  });

  it('isn’t started by typing what no server asks for', async () => {
    const { view } = start('a');
    const [alpha] = await ready(['alpha', 'beta']);
    cursor(view, 1);
    type(view, ' ');
    await new Promise(r => setTimeout(r, 250));
    expect(alpha!.asked('textDocument/completion')).toEqual([]);
    type(view, '.');
    await asked(alpha!, 'textDocument/completion');
  });

  it('inserts nothing when the file changed under the list', async () => {
    const { view, host } = await complete('co', [{ label: 'const' }]);
    const [option] = currentCompletions(view.state);
    view.dispatch({ changes: { from: 0, insert: 'x ' } });
    (option!.apply as (v: EditorView, c: unknown, from: number, to: number) => void)(
      view,
      option,
      0,
      2,
    );
    expect(view.state.doc.toString()).toBe('x co');
    expect(host.notify).toHaveBeenCalledWith(
      'Nothing was inserted: the file changed while the list was open.',
    );
  });

  it('leaves the cursor where it went while an import was awaited', async () => {
    const { view, alpha } = await complete('\nsq', [{ label: 'sqrt' }]);
    await asked(alpha, 'completionItem/resolve');
    acceptCompletion(view);
    view.dispatch({ changes: { from: 0, insert: '//' }, selection: { anchor: 1 } });
    alpha.answer('completionItem/resolve', {
      label: 'sqrt',
      additionalTextEdits: top('import sqrt;\n'),
    });
    await vi.waitFor(() => expect(view.state.doc.toString()).toBe('import sqrt;\n//\nsqrt'));
    expect(view.state.selection.main.head).toBe('import sqrt;\n/'.length);
  });

  it('says so when the import can’t be made', async () => {
    const past = [{ range: range(9, 0, 9, 0), newText: 'import sqrt;\n' }];
    const { view, host, alpha } = await complete('sq', [{ label: 'sqrt' }]);
    await asked(alpha, 'completionItem/resolve');
    alpha.answer('completionItem/resolve', { label: 'sqrt', additionalTextEdits: past });
    await new Promise(r => setTimeout(r, 0));
    acceptCompletion(view);
    await vi.waitFor(() => expect(view.state.doc.toString()).toBe('sqrt'));
    expect(host.notify).toHaveBeenCalledWith(
      'Inserted sqrt without its import: the edit it needs can’t be made.',
    );
  });

  it('asks nothing in a read-only file', async () => {
    const { view } = start('co', 'src/a.ts', { readOnly: true });
    const [alpha] = await ready(['alpha', 'beta']);
    cursor(view, 2);
    startCompletion(view);
    await new Promise(r => setTimeout(r, 100));
    expect(alpha!.asked('textDocument/completion')).toEqual([]);
  });
});

describe('signature help', () => {
  it('shows as an argument list opens', async () => {
    const { view } = start('f');
    const [alpha, beta] = await ready(['alpha', 'beta']);
    cursor(view, 1);
    type(view, '(');
    await asked(alpha!, 'textDocument/signatureHelp');
    alpha!.answer('textDocument/signatureHelp', { signatures: [{ label: 'f(a, b)' }] });
    beta!.answer('textDocument/signatureHelp', null);
    await vi.waitFor(() =>
      expect(document.querySelector('.cm-signature-help')?.textContent).toBe('f(a, b)'),
    );
  });
});

/** Ask for the definition at the start of `text`, and answer it. */
async function define(text: string, result: unknown) {
  const made = start(text);
  const [alpha, beta] = await ready(['alpha', 'beta']);
  const done = made.language.goToDefinition();
  await asked(alpha!, 'textDocument/definition');
  alpha!.answer('textDocument/definition', result);
  beta!.answer('textDocument/definition', null);
  return { ...made, went: await done };
}

describe('definition', () => {
  const at = range(2, 4, 2, 7);

  it('selects a place in this file', async () => {
    const { view, went } = await define('a\nb\nlet abc', {
      uri: 'file:///root/src/a.ts',
      range: at,
    });
    expect(went).toBe(true);
    const { from, to } = view.state.selection.main;
    expect(view.state.sliceDoc(from, to)).toBe('abc');
  });

  it('has the page open another file under the root', async () => {
    const { host, went } = await define('x', [{ uri: 'file:///root/lib/b%20c.ts', range: at }]);
    expect(went).toBe(true);
    expect(host.open).toHaveBeenCalledWith('lib/b c.ts', { line: 2, character: 4 });
  });

  it.each([
    ['file:///usr/lib/math.d.ts', 'Defined in lib/math.d.ts, outside the server’s folder.'],
    ['file:///root/nb.ipynb', 'Defined in nb.ipynb, which isn’t opened from here.'],
    [
      'file:///root/.virtual_documents/nb.ipynb',
      'Defined in .virtual_documents/nb.ipynb, which isn’t opened from here.',
    ],
  ])('names %s and opens nothing', async (uri, message) => {
    const { host, went } = await define('x', { uri, range: at });
    expect(went).toBe(false);
    expect(host.open).not.toHaveBeenCalled();
    expect(host.notify).toHaveBeenCalledWith(message, true);
  });

  it('doesn’t use an answer about text that has changed since', async () => {
    const { view, language } = start('abc');
    const [alpha, beta] = await ready(['alpha', 'beta']);
    const done = language.goToDefinition();
    await asked(alpha!, 'textDocument/definition');
    type(view, 'z');
    alpha!.answer('textDocument/definition', {
      uri: 'file:///root/src/a.ts',
      range: range(0, 1, 0, 2),
    });
    beta!.answer('textDocument/definition', null);
    expect(await done).toBe(false);
    expect(view.state.selection.main.from).toBe(1);
  });
});

/** Rename the `a` at the start of `let a = a` to `bee`, and answer it. */
async function renamed(edit: unknown) {
  const made = start('let a = a;');
  const [alpha, beta] = await ready(['alpha', 'beta']);
  cursor(made.view, 4);
  const done = made.language.rename('bee');
  await asked(alpha!, 'textDocument/rename');
  alpha!.answer('textDocument/rename', edit);
  beta!.answer('textDocument/rename', null);
  return { ...made, did: await done };
}

const uses = [4, 8].map(from => ({ range: range(0, from, 0, from + 1), newText: 'bee' }));

describe('rename', () => {
  it('changes every use in one step of undo', async () => {
    const { view, did } = await renamed({ changes: { 'file:///root/src/a.ts': uses } });
    expect(did).toBe(true);
    expect(view.state.doc.toString()).toBe('let bee = bee;');
    undo(view);
    expect(view.state.doc.toString()).toBe('let a = a;');
  });

  it.each([
    [1, 'Can’t rename: it would also change another file.'],
    [2, 'Can’t rename: it would also change 2 other files.'],
  ])('changes nothing when %d other files would change', async (count, message) => {
    const other = Object.fromEntries(
      Array.from({ length: count }, (_, i) => [`file:///root/src/${i}.ts`, uses]),
    );
    const { view, did, host } = await renamed({
      changes: { 'file:///root/src/a.ts': uses, ...other },
    });
    expect(did).toBe(false);
    expect(view.state.doc.toString()).toBe('let a = a;');
    expect(host.notify).toHaveBeenCalledWith(message);
  });

  it('changes nothing when the file changed before the answer', async () => {
    const { view, language, host } = start('let a = a;');
    const [alpha, beta] = await ready(['alpha', 'beta']);
    cursor(view, 4);
    const done = language.rename('bee');
    await asked(alpha!, 'textDocument/rename');
    view.dispatch({ changes: { from: view.state.doc.length, insert: ' ' } });
    alpha!.answer('textDocument/rename', { changes: { 'file:///root/src/a.ts': uses } });
    beta!.answer('textDocument/rename', null);
    expect(await done).toBe(false);
    expect(view.state.doc.toString()).toBe('let a = a; ');
    expect(host.notify).toHaveBeenCalledWith(
      'The file changed while renaming, so nothing was renamed.',
    );
  });

  it('asks for the name at F2’s place when none is given', async () => {
    const { view, language } = start('let a = 1;');
    await ready(['alpha', 'beta']);
    cursor(view, 4);
    language.rename().catch(console.error);
    await vi.waitFor(() =>
      expect(document.querySelector<HTMLInputElement>('.rename-prompt input')?.value).toBe('a'),
    );
  });
});

/** Format `text`, alpha answering `edits`. */
async function format(text: string, edits: unknown, at = 0, head = at, path = 'src/a.ts') {
  const made = start(text, path);
  const [alpha, beta] = await ready(['alpha', 'beta']);
  cursor(made.view, at, head);
  const done = made.language.format();
  const method = at === head ? 'textDocument/formatting' : 'textDocument/rangeFormatting';
  await asked(alpha!, method);
  alpha!.answer(method, edits);
  return { ...made, alpha: alpha!, beta: beta!, method, did: await done };
}

describe('format', () => {
  const before = 'if(a){\nreturn  b\n}\n';
  const after = 'if (a) {\n    return b\n}\n';
  const whole = (newText: string) => [{ range: range(0, 0, 3, 0), newText }];

  it('asks the first server by name, and keeps the cursor with its text in one step of undo', async () => {
    const at = before.indexOf('b\n');
    const { view, beta, alpha, method, did } = await format(before, whole(after), at);
    expect(did).toBe(true);
    expect(view.state.doc.toString()).toBe(after);
    expect(view.state.selection.main.head).toBe(after.indexOf('b\n'));
    expect(alpha.of(method)[0].options).toEqual({ tabSize: 2, insertSpaces: true });
    expect(beta.asked(method)).toEqual([]);
    undo(view);
    expect(view.state.doc.toString()).toBe(before);
  });

  it('formats the selection, with the file’s tabs', async () => {
    const { alpha, method } = await format('a{\n\tb\n}', [], 3, 5);
    expect(alpha.of(method)[0]).toMatchObject({
      range: range(1, 0, 1, 2),
      options: { insertSpaces: false },
    });
  });

  it('keeps Windows lines when the server sends them', async () => {
    const { file, did } = await format('a =1\r\nb\r\n', [
      { range: range(0, 0, 2, 0), newText: 'a = 1\r\nb\r\n' },
    ]);
    expect(did).toBe(true);
    expect(file.text()).toBe('a = 1\r\nb\r\n');
  });

  it('formats nothing when the file changed meanwhile', async () => {
    const { view, language, host } = start('a  b');
    const [alpha] = await ready(['alpha', 'beta']);
    const done = language.format();
    await asked(alpha!, 'textDocument/formatting');
    type(view, 'z');
    alpha!.answer('textDocument/formatting', [{ range: range(0, 1, 0, 3), newText: ' ' }]);
    expect(await done).toBe(false);
    expect(view.state.doc.toString()).toBe('za  b');
    expect(host.notify).toHaveBeenCalledWith(
      'The file changed while formatting, so nothing was formatted.',
    );
  });

  it.each([
    ['overlap', [range(0, 0, 0, 3), range(0, 2, 0, 4)]],
    ['end before they start', [range(0, 3, 0, 1)]],
  ])('formats nothing from edits that %s', async (_, ranges) => {
    const edits = ranges.map(r => ({ range: r, newText: '' }));
    const { view, host, did } = await format('abcdef', edits);
    expect(did).toBe(false);
    expect(view.state.doc.toString()).toBe('abcdef');
    expect(host.notify).toHaveBeenCalledWith(
      'Couldn’t format: the language server’s edits don’t fit the file.',
    );
  });

  it('asks the next server when the first has nothing to say', async () => {
    const { language, view } = start('a ');
    const [alpha, beta] = await ready(['alpha', 'beta']);
    const done = language.format();
    await asked(alpha!, 'textDocument/formatting');
    alpha!.answer('textDocument/formatting', null);
    await asked(beta!, 'textDocument/formatting');
    beta!.answer('textDocument/formatting', [{ range: range(0, 1, 0, 2), newText: '' }]);
    expect(await done).toBe(true);
    expect(view.state.doc.toString()).toBe('a');
  });

  it('runs on its key', async () => {
    const { view } = start('a');
    const [alpha] = await ready(['alpha', 'beta']);
    view.contentDOM.dispatchEvent(
      new KeyboardEvent('keydown', {
        key: 'F',
        code: 'KeyF',
        keyCode: 70,
        altKey: true,
        shiftKey: true,
        bubbles: true,
        cancelable: true,
      }),
    );
    await asked(alpha!, 'textDocument/formatting');
  });

  it('says so when no server can, and does nothing to a read-only file', async () => {
    const none = start('a');
    await ready(['alpha', 'beta'], { textDocumentSync: 1 });
    expect(none.language.can('format')).toBe(false);
    expect(await none.language.format()).toBe(false);
    expect(none.host.notify).toHaveBeenCalledWith('No language server here can format this file.');
    FakeSocket.all = [];
    const locked = start('a', 'src/a.ts', { readOnly: true });
    const [alpha] = await ready(['alpha', 'beta']);
    cursor(locked.view, 0);
    expect(await locked.language.format()).toBe(false);
    expect(await locked.language.rename('b')).toBe(false);
    expect(locked.language.can('rename')).toBe(false);
    expect(locked.language.can('definition')).toBe(true);
    expect(alpha!.asked('textDocument/formatting')).toEqual([]);
    expect(alpha!.asked('textDocument/rename')).toEqual([]);
  });
});

describe('text selections', () => {
  it('leaves several cursors to indent on Tab', async () => {
    const { view } = start('ab\ncd');
    const [alpha] = await ready(['alpha', 'beta']);
    view.dispatch({
      selection: EditorSelection.create([EditorSelection.cursor(2), EditorSelection.cursor(5)]),
    });
    press(view, 'Tab');
    expect(view.state.doc.toString()).not.toBe('ab\ncd');
    expect(alpha!.asked('textDocument/completion')).toEqual([]);
  });
});
