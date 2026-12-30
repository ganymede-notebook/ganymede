// A text file's editor on its language servers (#1513): the real file editor
// in jsdom, with stand-in sockets for the servers.
import '../../test/notebook-env';
import {
  acceptCompletion,
  completionStatus,
  currentCompletions,
  startCompletion,
} from '@codemirror/autocomplete';
import { redo, undo } from '@codemirror/commands';
import { forEachDiagnostic } from '@codemirror/lint';
import { EditorSelection } from '@codemirror/state';
import { activateHover, runScopeHandlers, type EditorView } from '@codemirror/view';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FakeSocket, diagnostic, fakeSettings } from '../../test/fake-language-server';
import { createFileEditor, type FileEditor } from '../file-editor';
import {
  TYPE_ERRORS_DELAY_MS,
  resetTypeErrorsForTests,
  setTypeErrorsEnabled,
} from '../type-errors';
import {
  attachFileLanguage,
  fileServers,
  languageId,
  type FileHost,
  type FileLanguage,
} from './file-load';
import { pathUnder, fileUri } from './file-uri';
import { LANGUAGE_TIMEOUT_MS } from '../language-service';
import { PROJECT_WAIT_MS, type ListFolder } from './project';
import { pageSockets } from './page-servers';
import type { LanguageServerStatus } from './status';

Range.prototype.getClientRects ??= () => [] as unknown as DOMRectList;
Range.prototype.getBoundingClientRect ??= () => new DOMRect();

const STATUS: LanguageServerStatus = {
  rootUri: 'file:///root',
  workspaceFolders: true,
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
  referencesProvider: true,
};

const opened: { file: FileEditor; language: FileLanguage }[] = [];

function start(
  text: string,
  path = 'src/a.ts',
  {
    readOnly = false,
    status = STATUS as LanguageServerStatus | null,
    list = (() => Promise.resolve([])) as ListFolder,
  } = {},
) {
  const parent = document.createElement('div');
  document.body.append(parent);
  const file = createFileEditor(parent, { text, name: path.split('/').pop()!, readOnly });
  const host = {
    notify: vi.fn(),
    open: vi.fn(),
    references: vi.fn(),
    renameFiles: vi.fn(async () => true),
    list,
    rendermime: {} as never,
  };
  const language = attachFileLanguage(
    file.view,
    path,
    { status: () => Promise.resolve(status), open: pageSockets(fakeSettings()) },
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
    ['Dockerfile', 'dockerfile'],
    ['CMakeLists.txt', 'cmake'],
    ['Jenkinsfile', 'groovy'],
    ['a.GO', 'go'],
  ])('%s is %s', (name, id) => expect(languageId(`dir/${name}`)).toBe(id));

  it('matches by language id or MIME type, in name order', () => {
    expect(fileServers(STATUS, 'a.ts')).toEqual(['alpha', 'beta']);
    expect(fileServers(STATUS, 'a.tsx')).toEqual(['alpha']);
    expect(fileServers(STATUS, 'a.html')).toEqual(['html']);
    expect(fileServers(STATUS, 'a.txt')).toEqual([]);
  });

  it.each([
    ['Dockerfile', 'dockerfile'],
    ['CMakeLists.txt', 'cmake'],
    ['Jenkinsfile', 'groovy'],
  ])('gives %s the server for its language', (name, id) => {
    const servers = [{ name: id, languages: [id], mimeTypes: [] }];
    expect(fileServers({ ...STATUS, servers }, `a/${name}`)).toEqual([id]);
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
    expect(view.state.doc.toString()).toBe('\nsqrt;');
    alpha.answer('completionItem/resolve', {
      label: 'sqrt',
      additionalTextEdits: top('import sqrt;\n'),
    });
    await vi.waitFor(() => expect(view.state.doc.toString()).toBe('import sqrt;\n\nsqrt;'));
    // Typed between the two: the import undoes on its own.
    undo(view);
    expect(view.state.doc.toString()).toBe('\nsqrt;');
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
    ['file:///root/.venv/lib/six.py', 'Defined in .venv/lib/six.py, which isn’t opened from here.'],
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

/**
 * Rename the `a` at the start of `let a = a` to `bee`, and answer each time
 * it is asked, the last answer as often as needed.
 */
async function renamed(...answers: unknown[]) {
  const made = start('let a = a;');
  const [alpha, beta] = await ready(['alpha', 'beta']);
  cursor(made.view, 4);
  let over = false;
  const done = made.language.rename('bee').finally(() => (over = true));
  for (let times = 1; !over; times++) {
    await vi.waitFor(() =>
      expect(over || alpha!.asked('textDocument/rename').length >= times).toBe(true),
    );
    if (over) break;
    alpha!.answer('textDocument/rename', answers[Math.min(times, answers.length) - 1]);
    beta!.answer('textDocument/rename', null);
  }
  return { ...made, alpha: alpha!, did: await done };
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

  describe('a Python file’s', () => {
    const HERE = 'file:///root/pkg/moons.py';
    const OTHER = 'file:///root/pkg/other.py';
    const NOTEBOOK = 'file:///root/pkg/nb.ipynb';
    const at = (uri: string) => ({ uri, range: range(1, 0, 1, 1) });
    const unanswered = 'Nothing was renamed: the language service didn’t answer.';
    const changed = 'The file changed while renaming, so nothing was renamed.';

    /** Rename the `a` of `a = 1` to `bee`, up to where its definition is asked. */
    async function renaming(files: string[] = []) {
      const made = start('a = 1', 'pkg/moons.py');
      const [py] = await ready(['py']);
      cursor(made.view, 0);
      const done = made.language.rename('bee');
      await asked(py!, 'textDocument/rename');
      const edits = [{ range: range(0, 0, 0, 1), newText: 'bee' }];
      py!.answer('textDocument/rename', {
        changes: Object.fromEntries([HERE, ...files].map(uri => [uri, edits])),
      });
      await asked(py!, 'textDocument/definition');
      return { ...made, py: py!, done };
    }

    /** The same, on to where the references are asked. */
    async function checking() {
      const t = await renaming();
      t.py.answer('textDocument/definition', at(HERE));
      await asked(t.py, 'textDocument/references');
      return t;
    }

    // pyright finds the uses in an open notebook, and renames around them.
    it.each([
      ['refuses', NOTEBOOK, false, 'a = 1'],
      ['makes', OTHER, true, 'bee = 1'],
    ])('%s by where its name is used', async (_, uri, renames, text) => {
      const t = await checking();
      t.py.answer('textDocument/references', [at(uri)]);
      expect(await t.done).toBe(renames);
      expect(t.view.state.doc.toString()).toBe(text);
      expect(t.host.notify.mock.calls).toEqual(
        renames
          ? []
          : [['Can’t rename: pkg/nb.ipynb uses it too, and would be left with the old name.']],
      );
    });

    it('is refused where the file that defines the name is left alone', async () => {
      const t = await renaming();
      t.py.answer('textDocument/definition', at(OTHER));
      expect(await t.done).toBe(false);
      expect(t.view.state.doc.toString()).toBe('a = 1');
      expect(t.host.notify).toHaveBeenCalledWith(
        'Can’t rename: it is defined in pkg/other.py, which the rename would leave as it is.',
      );
    });

    it('is made where the file that defines the name is renamed too', async () => {
      const t = await renaming([OTHER]);
      t.py.answer('textDocument/definition', at(OTHER));
      // A server is told of the other file, and asked once more.
      await asked(t.py, 'textDocument/rename', 2);
      const edits = [{ range: range(0, 0, 0, 1), newText: 'bee' }];
      t.py.answer('textDocument/rename', { changes: { [HERE]: edits, [OTHER]: edits } });
      await asked(t.py, 'textDocument/definition', 2);
      t.py.answer('textDocument/definition', at(OTHER));
      await asked(t.py, 'textDocument/references');
      t.py.answer('textDocument/references', []);
      expect(await t.done).toBe(true);
      expect(t.host.renameFiles).toHaveBeenCalled();
    });

    it('is refused when the references question fails', async () => {
      const t = await checking();
      t.py.fail('textDocument/references', 'Busy.');
      expect(await t.done).toBe(false);
      expect(t.view.state.doc.toString()).toBe('a = 1');
      expect(t.host.notify).toHaveBeenCalledWith(unanswered);
    });

    it('is refused when Find References takes its question’s place', async () => {
      const t = await checking();
      const listing = t.language.references();
      await asked(t.py, 'textDocument/references', 2);
      expect(await t.done).toBe(false);
      expect(t.view.state.doc.toString()).toBe('a = 1');
      expect(t.host.notify).toHaveBeenCalledWith(unanswered);
      t.py.answer('textDocument/references', []);
      await listing;
    });

    it('is dropped when the text changes while the references are asked', async () => {
      const t = await checking();
      t.view.dispatch({ changes: { from: t.view.state.doc.length, insert: ' ' } });
      t.py.answer('textDocument/references', [at(HERE)]);
      expect(await t.done).toBe(false);
      expect(t.view.state.doc.toString()).toBe('a = 1 ');
      expect(t.host.notify).toHaveBeenCalledWith(changed);
    });

    it('is dropped when the file turns read-only while the references are asked', async () => {
      const t = await checking();
      t.file.setReadOnly(true);
      t.py.answer('textDocument/references', []);
      expect(await t.done).toBe(false);
      expect(t.view.state.doc.toString()).toBe('a = 1');
      expect(t.host.notify).toHaveBeenCalledWith('Nothing was renamed: the file is read-only now.');
    });

    it('says nothing once the editor has gone', async () => {
      const t = await checking();
      t.language.dispose();
      expect(await t.done).toBe(false);
      expect(t.view.state.doc.toString()).toBe('a = 1');
      expect(t.host.notify).not.toHaveBeenCalled();
    });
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

/** Accept an item whose import is asked with its resolve, not yet answered. */
async function accepted(text = '\nsq') {
  const made = await complete(text, [{ label: 'sqrt' }]);
  await asked(made.alpha, 'completionItem/resolve');
  acceptCompletion(made.view);
  const answer = (edits: object[] = top('import sqrt;\n')) =>
    made.alpha.answer('completionItem/resolve', { label: 'sqrt', additionalTextEdits: edits });
  return { ...made, answer };
}

const later = (ms = 30) => new Promise(r => setTimeout(r, ms));

describe('an import that comes with the resolve', () => {
  it('is made when it comes, however late, in one step of undo with the name', async () => {
    const { view, answer } = await accepted();
    expect(view.state.doc.toString()).toBe('\nsqrt');
    await later(700);
    answer();
    await vi.waitFor(() => expect(view.state.doc.toString()).toBe('import sqrt;\n\nsqrt'));
    undo(view);
    expect(view.state.doc.toString()).toBe('\nsq');
    redo(view);
    expect(view.state.doc.toString()).toBe('import sqrt;\n\nsqrt');
  });

  it('is made once though the item is accepted twice', async () => {
    const { view, alpha, answer } = await accepted();
    expect(acceptCompletion(view)).toBe(false);
    expect(alpha.asked('completionItem/resolve')).toHaveLength(1);
    answer();
    await vi.waitFor(() => expect(view.state.doc.toString()).toBe('import sqrt;\n\nsqrt'));
    await later();
    expect(view.state.doc.toString()).toBe('import sqrt;\n\nsqrt');
  });

  it('is missed out loud when it can’t be made', async () => {
    const { view, answer, host } = await accepted();
    answer([{ range: range(9, 0, 9, 0), newText: 'import sqrt;\n' }]);
    await vi.waitFor(() =>
      expect(host.notify).toHaveBeenCalledWith(
        'Inserted sqrt without its import: the edit it needs can’t be made.',
      ),
    );
    expect(view.state.doc.toString()).toBe('\nsqrt');
  });

  it('is missed out loud when the server doesn’t answer', async () => {
    const { view, alpha, host } = await accepted();
    alpha.answer('completionItem/resolve', null);
    await vi.waitFor(() =>
      expect(host.notify).toHaveBeenCalledWith(
        'Inserted sqrt. The language server didn’t answer, so any import it needs wasn’t added.',
      ),
    );
    expect(view.state.doc.toString()).toBe('\nsqrt');
  });

  it.each([
    [
      'went',
      (alpha: FakeSocket) => alpha.close(),
      'Inserted sqrt. The language server didn’t answer, so any import it needs wasn’t added.',
    ],
    [
      'answered with an error',
      (alpha: FakeSocket) => alpha.fail('completionItem/resolve', 'broke'),
      'Inserted sqrt. The language server answered with an error, so any import it needs wasn’t added.',
    ],
    [
      'doesn’t know the method',
      (alpha: FakeSocket) => alpha.fail('completionItem/resolve', 'no such method', -32601),
      null,
    ],
  ])('tells what happened when the server %s', async (_, end, message) => {
    const { view, alpha, host } = await accepted();
    end(alpha);
    await later();
    expect(view.state.doc.toString()).toBe('\nsqrt');
    if (message) expect(host.notify.mock.calls).toEqual([[message]]);
    else expect(host.notify).not.toHaveBeenCalled();
  });

  it.each([
    ['the completion was undone', (view: EditorView) => void undo(view)],
    [
      'the text around its place was replaced',
      (view: EditorView) => view.dispatch({ changes: { from: 0, to: 3, insert: 'x\nz' } }),
    ],
    ['the file turned read-only', undefined],
  ])('is not made when %s', async (_, change) => {
    const { file, view, answer, host } = await accepted('a\n\nsq');
    if (change) change(view);
    else file.setReadOnly(true);
    const before = view.state.doc.toString();
    answer([{ range: range(1, 0, 1, 0), newText: 'import sqrt;\n' }]);
    await vi.waitFor(() =>
      expect(host.notify).toHaveBeenCalledWith(
        'Inserted sqrt without its import: the file changed meanwhile.',
      ),
    );
    expect(view.state.doc.toString()).toBe(before);
  });

  it('is not made over text it would replace that has changed', async () => {
    const { view, answer, host } = await accepted('from m\nsq');
    view.dispatch({ changes: { from: 5, insert: 'y' } });
    answer([{ range: range(0, 0, 0, 6), newText: 'from m, sqrt' }]);
    await vi.waitFor(() => expect(host.notify).toHaveBeenCalled());
    expect(view.state.doc.toString()).toBe('from ym\nsqrt');
  });
});

describe('what a server’s completion shows', () => {
  it('keeps the server’s order among equal matches, marks the match and badges the type', async () => {
    await complete('co', [
      { label: 'xco', sortText: '0' },
      { label: 'const', sortText: '2', kind: 14 },
      { label: 'concat', sortText: '1', kind: 3, deprecated: true },
    ]);
    const rows = () => [...document.querySelectorAll('.cm-tooltip-autocomplete li')];
    await vi.waitFor(() => expect(rows()).toHaveLength(3));
    expect(rows().map(r => r.querySelector('.cm-completionLabel')!.textContent)).toEqual([
      'concat',
      'const',
      'xco',
    ]);
    const matched = rows()[0]!.querySelectorAll('.cm-completionMatchedText');
    expect([...matched].map(m => m.textContent).join('')).toBe('co');
    const badge = rows()[0]!.querySelector<HTMLElement>('.cm-completion-type')!;
    expect([badge.textContent, badge.title, badge.dataset.colorIndex]).toEqual([
      'F',
      'function',
      '1',
    ]);
    expect(rows()[0]!.classList).toContain('cm-completion-deprecated');
    expect(rows()[1]!.classList).not.toContain('cm-completion-deprecated');
  });

  it('offers each of two imports of one name, told apart', async () => {
    const path = (from: string) => ({
      label: 'Path',
      detail: from,
      additionalTextEdits: top(`from ${from} import Path\n`),
    });
    const { view } = await complete('Pa', [path('fastapi'), path('pathlib'), path('pathlib')]);
    expect(currentCompletions(view.state).map(c => c.detail)).toEqual(['fastapi', 'pathlib']);
  });

  it('waits past a cell’s limit for a slow server', async () => {
    const { view } = start('co');
    const [alpha, beta] = await ready(['alpha', 'beta']);
    cursor(view, 2);
    startCompletion(view);
    await asked(alpha!, 'textDocument/completion');
    await asked(beta!, 'textDocument/completion');
    beta!.answer('textDocument/completion', []);
    await later(1200);
    alpha!.answer('textDocument/completion', [{ label: 'const' }]);
    await vi.waitFor(() => expect(currentCompletions(view.state)).toHaveLength(1));
  });

  it('puts the cursor after a snippet with no field', async () => {
    const { view } = await complete('a: tr', [
      { label: 'true', insertText: 'true', insertTextFormat: 2 },
    ]);
    acceptCompletion(view);
    expect(view.state.doc.toString()).toBe('a: true');
    expect(view.state.selection.main.head).toBe(7);
  });

  it('keeps a snippet’s backslash before a brace', async () => {
    const { view } = await complete('se', [
      { label: 'set', insertText: 'set\\\\{$1\\}', insertTextFormat: 2 },
    ]);
    acceptCompletion(view);
    expect(view.state.doc.toString()).toBe('set\\{}');
  });

  it('counts a server’s line breaks as the editor’s own', async () => {
    const { view } = await complete('\nab', [
      { label: 'ab', insertText: 'ab\r\ncd', additionalTextEdits: top('x\r\ny\r\n') },
    ]);
    acceptCompletion(view);
    expect(view.state.doc.toString()).toBe('x\ny\n\nab\ncd');
    expect(view.state.selection.main.head).toBe(view.state.doc.length);
  });

  it('breaks a snippet’s lines the same way', async () => {
    const { view } = await complete('if', [
      { label: 'if', insertText: 'if {\r\n\t$0\r\n}', insertTextFormat: 2 },
    ]);
    acceptCompletion(view);
    expect(view.state.doc.toString()).toBe('if {\n  \n}');
  });

  it('takes in what was typed since the list was asked', async () => {
    const { view } = start('co\nend');
    const [alpha, beta] = await ready(['alpha', 'beta']);
    cursor(view, 2);
    startCompletion(view);
    await asked(alpha!, 'textDocument/completion');
    await asked(beta!, 'textDocument/completion');
    alpha!.answer('textDocument/completion', [
      { label: 'const', additionalTextEdits: [{ range: range(1, 3, 1, 3), newText: ';' }] },
    ]);
    beta!.answer('textDocument/completion', []);
    await vi.waitFor(() => expect(completionStatus(view.state)).toBe('active'));
    const [option] = currentCompletions(view.state);
    type(view, 'n');
    (option!.apply as (v: EditorView, c: unknown, from: number, to: number) => void)(
      view,
      option,
      0,
      3,
    );
    expect(view.state.doc.toString()).toBe('const\nend;');
  });

  it('inserts nothing into a file that turned read-only', async () => {
    const { file, view, host } = await complete('co', [{ label: 'const' }]);
    file.setReadOnly(true);
    const [option] = currentCompletions(view.state);
    (option!.apply as (v: EditorView, c: unknown, from: number, to: number) => void)(
      view,
      option!,
      0,
      2,
    );
    expect(view.state.doc.toString()).toBe('co');
    expect(host.notify).toHaveBeenCalledWith('Nothing was inserted: the file is read-only now.');
  });
});

it('asks a server to format when it starts it', async () => {
  start('a');
  const [alpha] = await ready(['alpha', 'beta']);
  expect(alpha!.of('initialize')[0].initializationOptions).toEqual({ provideFormatter: true });
});

describe('answers about older text', () => {
  it('shows no signature help from one', async () => {
    const { view } = start('f');
    const [alpha] = await ready(['alpha', 'beta']);
    cursor(view, 1);
    type(view, '(');
    await asked(alpha!, 'textDocument/signatureHelp');
    const first = alpha!.asked('textDocument/signatureHelp')[0]!;
    type(view, 'a');
    await asked(alpha!, 'textDocument/signatureHelp', 2);
    alpha!.receive({ id: first.id, result: { signatures: [{ label: 'old' }] } });
    await later();
    expect(document.querySelector('.cm-signature-help')).toBeNull();
  });

  it('shows no hover from one', async () => {
    const { view } = start('abc');
    const [alpha, beta] = await ready(['alpha', 'beta']);
    activateHover(view, 1, 1);
    await asked(alpha!, 'textDocument/hover');
    const first = alpha!.asked('textDocument/hover')[0]!;
    view.dispatch({ changes: { from: 0, insert: 'x' } });
    beta!.answer('textDocument/hover', null);
    alpha!.receive({ id: first.id, result: { contents: 'old' } });
    await later();
    expect(document.querySelector('.cm-hover-help')).toBeNull();
  });
});

/** Ask to rename the `a` of `let a = 1;`, on servers that are asked to prepare. */
async function preparing(newName?: string) {
  const made = start('let a = 1;');
  const [alpha, beta] = await ready(['alpha', 'beta'], {
    ...CAPABILITIES,
    renameProvider: { prepareProvider: true },
  });
  cursor(made.view, 4);
  const done = made.language.rename(newName);
  await asked(alpha!, 'textDocument/prepareRename');
  await asked(beta!, 'textDocument/prepareRename');
  const prepare = (result: unknown) => {
    alpha!.answer('textDocument/prepareRename', result);
    beta!.answer('textDocument/prepareRename', null);
  };
  return { ...made, alpha: alpha!, beta: beta!, done, prepare };
}

const CHANGED = 'The file changed while renaming, so nothing was renamed.';
const UNANSWERED = 'Nothing was renamed: the language service didn’t answer.';
const prompted = () => document.querySelector<HTMLInputElement>('.rename-prompt input');

describe('a rename that isn’t made', () => {
  it('says so when preparing isn’t answered', async () => {
    const { alpha, beta, done, host } = await preparing('b');
    alpha.close();
    beta.close();
    expect(await done).toBe(false);
    expect(host.notify).toHaveBeenCalledWith(UNANSWERED);
  });

  it('passes on why the server can’t', async () => {
    const { alpha, beta, done, host } = await preparing('b');
    alpha.fail('textDocument/prepareRename', 'a keyword');
    beta.answer('textDocument/prepareRename', null);
    expect(await done).toBe(false);
    expect(host.notify).toHaveBeenCalledWith('Can’t rename: a keyword');
  });

  it('notices a change made while preparing, and asks no name', async () => {
    const { view, done, prepare, host } = await preparing();
    view.dispatch({ changes: { from: 0, insert: ' ' } });
    prepare({ range: range(0, 4, 0, 5), placeholder: 'a' });
    expect(await done).toBe(false);
    expect(prompted()).toBeNull();
    expect(host.notify).toHaveBeenCalledWith(CHANGED);
  });

  it('asks with the server’s name, and notices a change made while asking', async () => {
    const { view, alpha, done, prepare, host } = await preparing();
    prepare({ range: range(0, 4, 0, 5), placeholder: 'r#a' });
    await vi.waitFor(() => expect(prompted()?.value).toBe('r#a'));
    view.dispatch({ changes: { from: 0, insert: ' ' } });
    prompted()!.value = 'b';
    prompted()!.form!.requestSubmit();
    expect(await done).toBe(false);
    expect(alpha.asked('textDocument/rename')).toEqual([]);
    expect(host.notify).toHaveBeenCalledWith(CHANGED);
  });

  it.each([
    ['isn’t answered', (a: FakeSocket, b: FakeSocket) => (a.close(), b.close()), UNANSWERED],
    [
      'is refused',
      (a: FakeSocket, b: FakeSocket) => {
        a.fail('textDocument/rename', 'taken');
        b.answer('textDocument/rename', null);
      },
      'Can’t rename: taken',
    ],
  ])('says so when the rename %s', async (_, answer, message) => {
    const { alpha, beta, done, prepare, host } = await preparing('b');
    prepare({ range: range(0, 4, 0, 5) });
    await asked(alpha, 'textDocument/rename');
    await asked(beta, 'textDocument/rename');
    answer(alpha, beta);
    expect(await done).toBe(false);
    expect(host.notify).toHaveBeenCalledWith(message);
  });

  it('leaves a file that turned read-only', async () => {
    const { file, view, language, host } = start('let a = a;');
    const [alpha, beta] = await ready(['alpha', 'beta']);
    cursor(view, 4);
    const done = language.rename('bee');
    await asked(alpha!, 'textDocument/rename');
    file.setReadOnly(true);
    alpha!.answer('textDocument/rename', { changes: { 'file:///root/src/a.ts': uses } });
    beta!.answer('textDocument/rename', null);
    expect(await done).toBe(false);
    expect(view.state.doc.toString()).toBe('let a = a;');
    expect(host.notify).toHaveBeenCalledWith('Nothing was renamed: the file is read-only now.');
  });

  it('puts a server’s line breaks in as the editor’s', async () => {
    const { view, did } = await renamed({
      changes: {
        'file:///root/src/a.ts': [{ range: range(0, 4, 0, 5), newText: 'b\r\nc' }],
      },
    });
    expect(did).toBe(true);
    expect(view.state.doc.toString()).toBe('let b\nc = a;');
  });
});

/** Format `a `, both servers able, and hand over how alpha ends. */
async function formatting() {
  const made = start('a ');
  const [alpha, beta] = await ready(['alpha', 'beta']);
  const done = made.language.format();
  await asked(alpha!, 'textDocument/formatting');
  const next = async (result: unknown) => {
    await asked(beta!, 'textDocument/formatting');
    beta!.answer('textDocument/formatting', result);
  };
  return { ...made, alpha: alpha!, done, next };
}

const TRIM = [{ range: range(0, 1, 0, 2), newText: '' }];

describe('a format the first server can’t do', () => {
  it.each([
    ['fails', (a: FakeSocket) => a.fail('textDocument/formatting', 'broke')],
    ['goes unanswered', (a: FakeSocket) => a.close()],
  ])('goes to the next when it %s', async (_, end) => {
    const { alpha, done, next, view, host } = await formatting();
    end(alpha);
    await next(TRIM);
    expect(await done).toBe(true);
    expect(view.state.doc.toString()).toBe('a');
    expect(host.notify).not.toHaveBeenCalled();
  });

  it.each([
    [
      'the first error of two',
      (a: FakeSocket) => a.fail('textDocument/formatting', 'broke'),
      'Couldn’t format: broke',
      'fail',
    ],
    [
      'the first error, the next having nothing',
      (a: FakeSocket) => a.fail('textDocument/formatting', 'broke'),
      'Couldn’t format: broke',
    ],
    [
      'nothing, neither having anything to change',
      (a: FakeSocket) => a.answer('textDocument/formatting', null),
      null,
    ],
  ])('says %s', async (_, end, message, second?: string) => {
    const { alpha, done, next, host } = await formatting();
    end(alpha);
    if (second) {
      const beta = FakeSocket.of('beta');
      await asked(beta, 'textDocument/formatting');
      beta.fail('textDocument/formatting', 'other');
    } else await next(null);
    expect(await done).toBe(false);
    if (message) expect(host.notify).toHaveBeenCalledWith(message);
    else expect(host.notify).not.toHaveBeenCalled();
  });

  it('leaves a file that turned read-only while it waited', async () => {
    const { file, alpha, done, view, host } = await formatting();
    file.setReadOnly(true);
    alpha.answer('textDocument/formatting', TRIM);
    expect(await done).toBe(false);
    expect(view.state.doc.toString()).toBe('a ');
    expect(host.notify).toHaveBeenCalledWith('Nothing was formatted: the file is read-only now.');
  });
});

describe('what formatting keeps', () => {
  const lines = (count: number, line: (i: number) => string) =>
    Array.from({ length: count }, (_, i) => line(i)).join('');
  const all = (newText: string) => [{ range: range(0, 0, 9999, 0), newText }];

  it('the cursor with its text in 1200 lines indented anew', async () => {
    const before = lines(1200, i => `  a${i};\n`);
    const after = lines(1200, i => `    a${i};\n`);
    const { view, did } = await format(before, all(after), before.indexOf('a1100'));
    expect(did).toBe(true);
    expect(view.state.doc.toString()).toBe(after);
    expect(view.state.selection.main.head).toBe(after.indexOf('a1100'));
  });

  it('the cursor’s line and column in 3000 lines all rewritten', async () => {
    const before = lines(3000, i => `a${i};\n`);
    const after = lines(3000, i => `b${i};\n`);
    const { view, did } = await format(before, all(after), before.indexOf('a2100') + 2);
    expect(did).toBe(true);
    expect(view.state.doc.toString()).toBe(after);
    expect(view.state.selection.main.head).toBe(after.indexOf('b2100') + 2);
  });

  it('a lone \\r where the file is replaced whole', async () => {
    const before = `x\r\ny\rz\n${lines(3000, i => `a${i};\n`)}`;
    const after = `x\r\ny z\n${lines(3000, i => `b${i};\n`)}`;
    const { file, did } = await format(before, all(after));
    expect(did).toBe(true);
    expect(file.text()).toBe(after.replace('y z', 'y\rz'));
  });

  it('a lone \\r, sent to the server as a space', async () => {
    const before = 'a =1\r\nb\rc\nd';
    const { file, did } = await format(before, all('a = 1\r\nb c\nd'));
    expect(did).toBe(true);
    expect(file.text()).toBe('a = 1\r\nb\rc\nd');
  });

  it('the line at the top, at the top', async () => {
    const { view, language } = start('a  b');
    const [alpha] = await ready(['alpha', 'beta']);
    const dispatched = vi.spyOn(view, 'dispatch');
    const done = language.format();
    await asked(alpha!, 'textDocument/formatting');
    alpha!.answer('textDocument/formatting', [{ range: range(0, 1, 0, 3), newText: ' ' }]);
    expect(await done).toBe(true);
    const effects = dispatched.mock.calls.flatMap(([spec]) =>
      [(spec as { effects?: unknown }).effects ?? []].flat(),
    );
    expect(effects.some(e => (e as { value?: { isSnapshot?: boolean } }).value?.isSnapshot)).toBe(
      true,
    );
  });
});

describe('a definition the contents API won’t serve', () => {
  it.each(['.venv/lib/api.py', 'src/.hidden/a.ts', '.eslintrc.js'])('names %s', async path => {
    const { host, went } = await define('x', {
      uri: `file:///root/${path}`,
      range: range(0, 0, 0, 1),
    });
    expect(went).toBe(false);
    expect(host.open).not.toHaveBeenCalled();
    expect(host.notify).toHaveBeenCalledWith(
      `Defined in ${path}, which isn’t opened from here.`,
      true,
    );
  });
});

describe('servers for a file', () => {
  const by = (name: string, more: Partial<LanguageServerStatus['servers'][number]>) => ({
    ...STATUS,
    servers: [{ name, languages: [], mimeTypes: [], ...more }],
  });

  it.each([
    ['a.js', 'text/javascript'],
    ['a.js', 'application/javascript'],
    ['a.json', 'application/json'],
    ['a.sql', 'application/sql'],
  ])('matches %s by %s, one of its MIME types', (path, mime) => {
    expect(fileServers(by('s', { mimeTypes: [mime] }), path)).toEqual(['s']);
  });

  it.each([
    ['a.cpp', 'cpp'],
    ['a.cc', 'cpp'],
    ['a.hpp', 'cpp'],
    ['a.c', 'c'],
    ['a.cs', 'csharp'],
    ['a.fs', 'fsharp'],
    ['a.mm', 'objective-cpp'],
  ])('%s is %s to the protocol', (path, id) => {
    expect(fileServers(by('s', { languages: [id] }), path)).toEqual(['s']);
  });
});

it('takes a formatter’s edits in any order', async () => {
  const at = (from: number, newText: string) => ({ range: range(0, from, 0, from), newText });
  const { view, did } = await format('ab', [at(2, '2'), at(0, '0'), at(1, '1')]);
  expect(did).toBe(true);
  expect(view.state.doc.toString()).toBe('0a1b2');
});

/** Accept the one item alpha offers, asked at the end of `text`. */
async function take(text: string, item: object) {
  const made = await complete(text, [{ label: 'sqrt', ...item }]);
  acceptCompletion(made.view);
  return made;
}

const before = (line: number, newText: string) => [{ range: range(line, 0, line, 0), newText }];
const MATH = 'from math import sqrt\n';
/** The text with a `|` at the cursor. */
const spot = (view: EditorView) => {
  const { head } = view.state.selection.main;
  return `${view.state.sliceDoc(0, head)}|${view.state.sliceDoc(head)}`;
};

describe('an import where the name goes', () => {
  it.each([
    ['on an empty line', 'import os\n', 1, `import os\n${MATH}`],
    ['at the start of an empty file', '', 0, MATH],
  ])('goes before it %s', async (_, text, line, above) => {
    const { view } = await take(text, { additionalTextEdits: before(line, MATH) });
    expect(spot(view)).toBe(`${above}sqrt|`);
    undo(view);
    expect(view.state.doc.toString()).toBe(text);
  });

  it.each([
    ['on an empty line', 'import os\n', 1, `import os\n${MATH}`],
    ['at the start of an empty file', '', 0, MATH],
  ])('goes before a snippet %s, its fields after it', async (_, text, line, above) => {
    const { view } = await take(text, {
      insertText: '$1.sqrt($2)',
      insertTextFormat: 2,
      additionalTextEdits: before(line, MATH),
    });
    expect(spot(view)).toBe(`${above}|.sqrt()`);
    type(view, 'm');
    press(view, 'Tab');
    expect(spot(view)).toBe(`${above}m.sqrt(|)`);
  });

  it('goes before what was typed at an empty word since the list was asked', async () => {
    const { view } = start('');
    const [alpha, beta] = await ready(['alpha', 'beta']);
    startCompletion(view);
    await asked(alpha!, 'textDocument/completion');
    await asked(beta!, 'textDocument/completion');
    alpha!.answer('textDocument/completion', [
      { label: 'sqrt', additionalTextEdits: before(0, MATH) },
    ]);
    beta!.answer('textDocument/completion', []);
    await vi.waitFor(() => expect(completionStatus(view.state)).toBe('active'));
    const [option] = currentCompletions(view.state);
    type(view, 'sq');
    (option!.apply as (v: EditorView, c: unknown, from: number, to: number) => void)(
      view,
      option!,
      0,
      2,
    );
    expect(spot(view)).toBe(`${MATH}sqrt|`);
  });

  it('goes before it when it comes with the resolve', async () => {
    const { view, alpha } = await take('import os\n', {});
    await asked(alpha, 'completionItem/resolve');
    alpha.answer('completionItem/resolve', {
      label: 'sqrt',
      additionalTextEdits: before(1, MATH),
    });
    await vi.waitFor(() => expect(spot(view)).toBe(`import os\n${MATH}sqrt|`));
  });

  it('leaves an edit after the name after it', async () => {
    const { view } = await take('sq', {
      additionalTextEdits: [{ range: range(0, 2, 0, 2), newText: ';' }],
    });
    expect(spot(view)).toBe('sqrt|;');
  });
});

describe('a list kept to what still holds', () => {
  it('uses no answer once the text after the cursor changed', async () => {
    const { view } = start('co\n');
    const [alpha, beta] = await ready(['alpha', 'beta']);
    cursor(view, 2);
    startCompletion(view);
    await asked(alpha!, 'textDocument/completion');
    await asked(beta!, 'textDocument/completion');
    view.dispatch({ changes: { from: 3, insert: 'x' } });
    alpha!.answer('textDocument/completion', [{ label: 'const' }]);
    beta!.answer('textDocument/completion', []);
    await later(100);
    expect(currentCompletions(view.state)).toEqual([]);
  });

  it.each([
    ['what followed the cursor was replaced, as something was typed', '\nend', 'con\nEND'],
    ['text was added after a cursor at the end', '', 'co x'],
  ])('inserts nothing when %s', async (_, rest, changed) => {
    const { view, host } = start(`co${rest}`);
    const [alpha, beta] = await ready(['alpha', 'beta']);
    cursor(view, 2);
    startCompletion(view);
    await asked(alpha!, 'textDocument/completion');
    await asked(beta!, 'textDocument/completion');
    alpha!.answer('textDocument/completion', [{ label: 'const' }]);
    beta!.answer('textDocument/completion', []);
    await vi.waitFor(() => expect(completionStatus(view.state)).toBe('active'));
    const [option] = currentCompletions(view.state);
    if (rest) {
      type(view, 'n');
      view.dispatch({ changes: { from: 4, to: 7, insert: 'END' } });
    } else view.dispatch({ changes: { from: 2, insert: ' x' } });
    (option!.apply as (v: EditorView, c: unknown, from: number, to: number) => void)(
      view,
      option!,
      0,
      2,
    );
    expect(view.state.doc.toString()).toBe(changed);
    expect(host.notify).toHaveBeenCalledWith(
      'Nothing was inserted: the file changed while the list was open.',
    );
  });

  it('keeps the servers’ order and matching, not the editor’s', async () => {
    const { view } = await complete('co', [
      { label: 'cob', sortText: '1' },
      { label: 'coa', sortText: '2' },
      { label: '• dot', filterText: 'codot', sortText: '3' },
    ]);
    expect(currentCompletions(view.state).map(c => c.label)).toEqual(['cob', 'coa', '• dot']);
  });
});

describe('Tab with a selection', () => {
  it('indents', async () => {
    const { view } = start('abc');
    const [alpha] = await ready(['alpha', 'beta']);
    cursor(view, 1, 3);
    press(view, 'Tab');
    expect(view.state.doc.toString()).toBe('  abc');
    await later();
    expect(alpha!.asked('textDocument/completion')).toEqual([]);
  });
});

describe('typing after a change the server made', () => {
  it('is undone apart from a format', async () => {
    const { view } = await format('a ', [{ range: range(0, 1, 0, 2), newText: '' }], 1);
    type(view, 'b');
    undo(view);
    expect(view.state.doc.toString()).toBe('a');
  });

  it('is undone apart from a rename', async () => {
    const made = start('let a = 1;');
    const [alpha, beta] = await ready(['alpha', 'beta']);
    cursor(made.view, 5);
    const done = made.language.rename('bee');
    await asked(alpha!, 'textDocument/rename');
    alpha!.answer('textDocument/rename', {
      changes: { 'file:///root/src/a.ts': [{ range: range(0, 4, 0, 5), newText: 'bee' }] },
    });
    beta!.answer('textDocument/rename', null);
    await done;
    type(made.view, '!');
    undo(made.view);
    expect(made.view.state.doc.toString()).toBe('let bee = 1;');
  });
});

describe('a rename and other files', () => {
  const URI = 'file:///root/src/a.ts';
  const other = (name: string) => `file:///root/src/${name}`;
  const of = (uri: string, edits: object[] = uses) => ({ textDocument: { uri }, edits });
  const raw = [4, 8].map(at => ({ ...range(0, at, 0, at + 1), text: 'bee' }));
  const planned = (host: { renameFiles: unknown }) =>
    vi.mocked(host.renameFiles as FileHost['renameFiles']);

  it('gives the page the plan, and changes nothing by itself', async () => {
    const { view, did, host } = await renamed({
      changes: { [URI]: uses, [other('o%20o.ts')]: uses },
    });
    expect(did).toBe(true);
    expect(view.state.doc.toString()).toBe('let a = a;');
    const [plan] = planned(host).mock.calls[0]!;
    expect(plan).toMatchObject({ oldName: 'a', newName: 'bee', path: 'src/a.ts', here: 2 });
    expect(plan.files).toEqual([{ path: 'src/o o.ts', edits: raw }]);
  });

  it('has the servers read the other files again, and takes the second answer', async () => {
    const stale = { changes: { [URI]: uses, [other('o.ts')]: [uses[0]] } };
    const fresh = { changes: { [URI]: uses, [other('o.ts')]: uses } };
    const { host, alpha } = await renamed(stale, fresh);
    expect(planned(host).mock.calls[0]![0].files[0]!.edits).toEqual(raw);
    const said = alpha
      .methods()
      .filter(m => m === 'textDocument/rename' || m === 'workspace/didChangeWatchedFiles');
    expect(said).toEqual([
      'textDocument/rename',
      'workspace/didChangeWatchedFiles',
      'textDocument/rename',
    ]);
    expect(alpha.of('workspace/didChangeWatchedFiles')).toEqual([
      { changes: [{ uri: other('o.ts'), type: 2 }] },
    ]);
  });

  const naming = (...names: string[]) => ({
    changes: Object.fromEntries([[URI, uses], ...names.map(n => [other(n), uses])]),
  });

  it('asks a third time when the second answer names another file', async () => {
    const { host, alpha } = await renamed(naming('o.ts'), naming('o.ts', 'p.ts'));
    expect(alpha.asked('textDocument/rename')).toHaveLength(3);
    expect(alpha.of('workspace/didChangeWatchedFiles').at(-1)).toEqual({
      changes: [{ uri: other('p.ts'), type: 2 }],
    });
    expect(planned(host).mock.calls[0]![0].files.map(f => f.path)).toEqual([
      'src/o.ts',
      'src/p.ts',
    ]);
  });

  it('refuses when the third answer names yet another', async () => {
    const { host, did, view, alpha } = await renamed(
      naming('o.ts'),
      naming('o.ts', 'p.ts'),
      naming('o.ts', 'p.ts', 'q.ts'),
    );
    expect(did).toBe(false);
    expect(alpha.asked('textDocument/rename')).toHaveLength(3);
    expect(planned(host)).not.toHaveBeenCalled();
    expect(view.state.doc.toString()).toBe('let a = a;');
    expect(host.notify).toHaveBeenCalledWith('Nothing was renamed: the files keep changing.');
  });

  it('changes nothing when this file changed before the second answer', async () => {
    const { view, language, host } = start('let a = a;');
    const [alpha, beta] = await ready(['alpha', 'beta']);
    cursor(view, 4);
    const done = language.rename('bee');
    for (const times of [1, 2]) {
      await asked(alpha!, 'textDocument/rename', times);
      if (times === 2) type(view, '!');
      alpha!.answer('textDocument/rename', naming('o.ts'));
      beta!.answer('textDocument/rename', null);
    }
    expect(await done).toBe(false);
    expect(planned(host)).not.toHaveBeenCalled();
    expect(host.notify).toHaveBeenCalledWith(
      'The file changed while renaming, so nothing was renamed.',
    );
  });

  it('refuses two other files that are one path', async () => {
    const { host, did } = await renamed({
      changes: { [URI]: uses, [other('o.ts')]: uses, 'file:///root/src//o.ts': uses },
    });
    expect(did).toBe(false);
    expect(planned(host)).not.toHaveBeenCalled();
    expect(host.notify).toHaveBeenCalledWith(
      'Can’t rename: it would also change src/o.ts under two names.',
    );
  });

  it('tells every server which files were written', async () => {
    const { host } = await renamed({ changes: { [URI]: uses, [other('o.ts')]: uses } });
    const [plan] = planned(host).mock.calls[0]!;
    plan.wrote(['src/a.ts', 'src/o o.ts']);
    for (const name of ['alpha', 'beta']) {
      // After the one that had it read them again.
      await vi.waitFor(() =>
        expect(FakeSocket.of(name).of('workspace/didChangeWatchedFiles').slice(1)).toEqual([
          {
            changes: [
              { uri: URI, type: 2 },
              { uri: other('o%20o.ts'), type: 2 },
            ],
          },
        ]),
      );
    }
  });

  it('changes this file as one step of undo when the page says, and takes it back', async () => {
    const { view, host } = await renamed({
      changes: { [URI]: uses, [other('o.ts')]: uses },
    });
    const [plan] = planned(host).mock.calls[0]!;
    expect(plan.current()).toBe(true);
    const revert = plan.apply();
    expect(view.state.doc.toString()).toBe('let bee = bee;');
    expect(plan.current()).toBe(false);
    expect(revert()).toBe(true);
    expect(view.state.doc.toString()).toBe('let a = a;');
    // Undone, not edited back: there is nothing more to undo.
    expect(undo(view)).toBe(false);
  });

  it('takes it back in a read-only editor, but not over later typing', async () => {
    const edit = { changes: { [URI]: uses, [other('o.ts')]: uses } };
    const first = await renamed(edit);
    const [plan] = planned(first.host).mock.calls[0]!;
    const revert = plan.apply();
    first.file.setReadOnly(true);
    expect(revert()).toBe(true);
    expect(first.view.state.doc.toString()).toBe('let a = a;');
    first.file.setReadOnly(false);
    const again = plan.apply();
    first.view.dispatch({ changes: { from: 0, insert: ' ' } });
    expect(again()).toBe(false);
    expect(first.view.state.doc.toString()).toBe(' let bee = bee;');
  });

  it('is no longer current once the file has moved or closed', async () => {
    const { language, host } = await renamed({ changes: { [other('o.ts')]: uses } });
    const [plan] = planned(host).mock.calls[0]!;
    expect(plan.here).toBe(0);
    expect(plan.current()).toBe(true);
    language.setPath('src/b.ts');
    expect(plan.current()).toBe(false);
    language.setPath('src/a.ts');
    expect(plan.current()).toBe(true);
    language.dispose();
    expect(plan.current()).toBe(false);
  });

  it.each([
    [
      'outside the server’s folder',
      'file:///usr/lib/py/os.py',
      'py/os.py, which is outside the server’s folder.',
    ],
    ['hidden', other('.venv/o.ts'), 'src/.venv/o.ts, which isn’t opened from here.'],
    ['a notebook', other('n.ipynb'), 'src/n.ipynb, which isn’t opened from here.'],
    ['this file spelled another way', 'file:///root//src/a.ts', 'src/a.ts under two names.'],
  ])('refuses the whole rename for a file that is %s', async (_, uri, what) => {
    const { view, did, host } = await renamed({ changes: { [URI]: uses, [uri]: uses } });
    expect(did).toBe(false);
    expect(view.state.doc.toString()).toBe('let a = a;');
    expect(planned(host)).not.toHaveBeenCalled();
    expect(host.notify).toHaveBeenCalledWith(`Can’t rename: it would also change ${what}`);
  });

  it.each([
    ['a file made', [of(URI), { kind: 'create', uri: other('n.ts') }], 'create the file n.ts'],
    [
      'another file moved',
      [of(other('o.ts')), { kind: 'rename', oldUri: other('o.ts'), newUri: other('n.ts') }],
      'move the file o.ts',
    ],
  ])('refuses %s', async (_, documentChanges, what) => {
    const { did, host } = await renamed({ documentChanges });
    expect(did).toBe(false);
    expect(planned(host)).not.toHaveBeenCalled();
    expect(host.notify).toHaveBeenCalledWith(`Can’t rename: it would ${what}.`);
  });

  it.each([
    ['changes', { changes: { [URI]: uses, [other('o.ts')]: [] } }],
    ['documentChanges', { documentChanges: [of(URI), of(other('o.ts'), [])] }],
  ])('takes no file with no edits in %s for one', async (_, edit) => {
    const { did, view, host } = await renamed(edit);
    expect(did).toBe(true);
    expect(view.state.doc.toString()).toBe('let bee = bee;');
    expect(planned(host)).not.toHaveBeenCalled();
  });
});

describe('the rename prompt', () => {
  const prompts = () => [...document.querySelectorAll('.rename-prompt input')];

  it('goes with the editor', async () => {
    const { view, language } = start('let a = 1;');
    await ready(['alpha', 'beta']);
    cursor(view, 4);
    const done = language.rename();
    await vi.waitFor(() => expect(prompts()).toHaveLength(1));
    language.dispose();
    expect(prompts()).toEqual([]);
    expect(await done).toBe(false);
  });

  it('is replaced by a second rename’s, which stays', async () => {
    const { view, language } = start('let a = 1;');
    await ready(['alpha', 'beta']);
    cursor(view, 4);
    const first = language.rename();
    await vi.waitFor(() => expect(prompts()).toHaveLength(1));
    const [old] = prompts();
    language.rename().catch(console.error);
    await vi.waitFor(() => expect(prompts()[0]).not.toBe(old));
    await later(50);
    expect(prompts()).toHaveLength(1);
    expect(document.activeElement).toBe(prompts()[0]);
    expect(await first).toBe(false);
  });
});

describe('a file left for another', () => {
  it('keeps none of the old name’s marks', async () => {
    const { view, language } = start('abc');
    const [alpha] = await ready(['alpha', 'beta']);
    alpha!.publish('file:///root/src/a.ts', 0, [diagnostic(0, 0, 3)]);
    expect(marks(view)).toHaveLength(1);
    language.setPath('src/a.tsx');
    setTypeErrorsEnabled(false);
    setTypeErrorsEnabled(true);
    expect(marks(view)).toEqual([]);
  });

  it('leaves the format key to the page once no server is left', async () => {
    const { view, language } = start('a');
    await ready(['alpha', 'beta']);
    language.setPath('a.txt');
    const event = new KeyboardEvent('keydown', {
      key: 'F',
      code: 'KeyF',
      keyCode: 70,
      altKey: true,
      shiftKey: true,
      bubbles: true,
      cancelable: true,
    });
    view.contentDOM.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(false);
  });
});

it('says what it takes of a server’s answers', async () => {
  start('a');
  const [alpha] = await ready(['alpha', 'beta']);
  const { capabilities } = alpha!.of('initialize')[0];
  expect(capabilities.textDocument.rangeFormatting).toEqual({});
  expect(capabilities.textDocument.synchronization.didSave).toBe(true);
});

it('opens no connection when closed while its client loads', async () => {
  let close = () => {};
  const status = {
    ...STATUS,
    // Read just before the client is imported: close during the import.
    get servers() {
      queueMicrotask(close);
      return STATUS.servers;
    },
  };
  const { language } = start('x', 'a.py', { status });
  close = () => language.dispose();
  await later(50);
  expect(FakeSocket.all.filter(s => s.readyState !== s.CLOSED)).toEqual([]);
});

/** Type `text` as a person does, a character at a time. */
const keys = (view: EditorView, text: string) => {
  for (const c of text) type(view, c);
};

/** An editor whose two servers ask on their own trigger characters. */
async function typing(text: string, resolveProvider = false) {
  const { view, host } = start(text);
  await vi.waitFor(() => expect(FakeSocket.all.length).toBeGreaterThanOrEqual(2));
  const sockets = (['alpha', 'beta'] as const).map((name, i) => {
    const socket = FakeSocket.of(name);
    const triggerCharacters = i ? ['.'] : ['.', '"', "'", '/'];
    socket.start({
      result: {
        capabilities: {
          ...CAPABILITIES,
          completionProvider: { triggerCharacters, resolveProvider },
        },
      },
    });
    return socket;
  });
  await vi.waitFor(() => {
    for (const socket of sockets) expect(socket.methods()).toContain('textDocument/didOpen');
  });
  cursor(view, text.length);
  return { view, host, alpha: sockets[0]!, beta: sockets[1]! };
}

/** Answer each server asked, and give CodeMirror time to show and to take a key. */
async function answered(view: EditorView, sockets: FakeSocket[], items: object[]) {
  for (const socket of sockets) {
    await asked(socket, 'textDocument/completion');
    socket.answer('textDocument/completion', items);
  }
  // Past CodeMirror's delay before an open list takes Enter.
  await later(150);
  expect(completionStatus(view.state)).not.toBe('pending');
}

const NAMES = [{ label: 'Int16Array' }, { label: 'x1e5' }, { label: 'a10000px' }];

describe('typing a number', () => {
  it.each(['1', '0x1f', '1_000', '1e5', '3px', '1.5', '1.', '  42'])(
    'asks nothing for %s, and Enter starts a line',
    async number => {
      const { view, alpha, beta } = await typing('x = ');
      keys(view, number);
      await later(250);
      // Names holding the digits, for a server that was asked after all.
      const asks = [alpha, beta].filter(s => s.asked('textDocument/completion').length);
      for (const socket of asks) socket.answer('textDocument/completion', NAMES);
      await later(150);
      press(view, 'Enter');
      expect(view.state.doc.toString()).toBe(`x = ${number}\n`);
      expect(asks).toEqual([]);
    },
  );

  it.each(['a1', 'x.y1', 'a1.'])('asks after %s', async name => {
    const { view, alpha } = await typing('x = ');
    keys(view, name);
    await asked(alpha, 'textDocument/completion');
  });

  it('still asks on Tab', async () => {
    const { view, alpha } = await typing('x = 1');
    press(view, 'Tab');
    await asked(alpha, 'textDocument/completion');
  });
});

const contexts = (socket: FakeSocket) =>
  socket.of('textDocument/completion').map(p => p.context as object);

describe('what a server is told a completion was asked by', () => {
  it.each(['.', '"', "'", '/'])(
    'the trigger character %s, and only servers that list it are asked',
    async character => {
      const { view, alpha, beta } = await typing('x = a');
      type(view, character);
      await asked(alpha, 'textDocument/completion');
      expect(contexts(alpha)).toEqual([{ triggerKind: 2, triggerCharacter: character }]);
      await later(50);
      expect(contexts(beta)).toEqual(
        character === '.' ? [{ triggerKind: 2, triggerCharacter: '.' }] : [],
      );
    },
  );

  it('that it was invoked, while a word is typed', async () => {
    const { view, alpha, beta } = await typing('x = "');
    type(view, 'a');
    await asked(alpha, 'textDocument/completion');
    await asked(beta, 'textDocument/completion');
    expect([...contexts(alpha), ...contexts(beta)]).toEqual([
      { triggerKind: 1 },
      { triggerKind: 1 },
    ]);
  });

  it('that it was invoked, on Tab after a trigger character', async () => {
    const { view, alpha, beta } = await typing('x = "');
    press(view, 'Tab');
    await asked(alpha, 'textDocument/completion');
    await asked(beta, 'textDocument/completion');
    expect([...contexts(alpha), ...contexts(beta)]).toEqual([
      { triggerKind: 1 },
      { triggerKind: 1 },
    ]);
  });

  it('so Enter after a closing quote starts a line', async () => {
    const { view, alpha } = await typing('const a = "abc');
    type(view, '"');
    await asked(alpha, 'textDocument/completion');
    // As typescript-language-server answers: globals when invoked, nothing
    // for a quote that closes a string.
    const { triggerKind } = alpha.of('textDocument/completion').at(-1).context;
    await answered(view, [alpha], triggerKind === 2 ? [] : [{ label: 'AbortController' }]);
    press(view, 'Enter');
    expect(view.state.doc.toString()).toBe('const a = "abc"\n');
  });
});

describe('Enter while typing', () => {
  it.each([
    ['nt1', 'Int16Array'],
    ['true', 'structuredClone'],
  ])('starts a line where nothing listed goes on from %s', async (word, name) => {
    const { view, alpha, beta } = await typing('v = ');
    keys(view, word);
    await answered(view, [alpha, beta], [{ label: name }]);
    expect(currentCompletions(view.state)).toEqual([]);
    press(view, 'Enter');
    expect(view.state.doc.toString()).toBe(`v = ${word}\n`);
  });

  it('lists by letters in order when asked for', async () => {
    const { view, alpha, beta } = await typing('v = sC');
    press(view, 'Tab');
    await answered(view, [alpha, beta], [{ label: 'structuredClone' }]);
    expect(currentCompletions(view.state).map(c => c.label)).toEqual(['structuredClone']);
  });

  it('takes the name that goes on from the word, listed before the others', async () => {
    const { view, alpha, beta } = await typing('v = ');
    keys(view, 'con');
    await answered(view, [alpha, beta], [{ label: 'xcon', sortText: '0' }, { label: 'const' }]);
    press(view, 'Enter');
    expect(view.state.doc.toString()).toBe('v = const');
  });

  it('puts it first though letters found elsewhere would score better', async () => {
    const { view, alpha, beta } = await typing('');
    keys(view, 'data.fr');
    const frame = { range: range(0, 0, 0, 7), newText: 'data.frame' };
    await answered(
      view,
      [alpha, beta],
      [{ label: 'afr' }, { label: 'data.frame', textEdit: frame }],
    );
    press(view, 'Enter');
    expect(view.state.doc.toString()).toBe('data.frame');
  });

  it.each([
    ['with more listed', [{ label: 'else' }, { label: 'elsewhere' }]],
    ['alone', [{ label: 'else' }]],
  ])('starts a line after a whole name, %s', async (_, items) => {
    const { view, alpha, beta } = await typing('');
    keys(view, 'else');
    await answered(view, [alpha, beta], items);
    expect(completionStatus(view.state)).toBe('active');
    press(view, 'Enter');
    expect(view.state.doc.toString()).toBe('else\n');
  });

  it('takes a whole name that brings an import', async () => {
    const { view, alpha, beta } = await typing('');
    keys(view, 'sqrt');
    await answered(view, [alpha, beta], [{ label: 'sqrt', additionalTextEdits: top('i\n') }]);
    press(view, 'Enter');
    expect(view.state.doc.toString()).toBe('i\nsqrt');
  });

  it('takes a whole name whose snippet has fields to fill in', async () => {
    const { view, alpha, beta } = await typing('');
    keys(view, 'else');
    const item = { label: 'else', insertText: 'el${1:se}', insertTextFormat: 2 };
    await answered(view, [alpha, beta], [item]);
    press(view, 'Enter');
    expect(view.state.doc.toString()).toBe('else');
    expect(view.state.selection.main).toMatchObject({ from: 2, to: 4 });
  });

  it('starts a line where what is listed goes after the word, not on from it', async () => {
    const { view, alpha, beta } = await typing('');
    keys(view, 'foo');
    const after = { range: range(0, 3, 0, 3), newText: 'bar' };
    await answered(view, [alpha, beta], [{ label: 'bar', textEdit: after }]);
    expect(currentCompletions(view.state)).toEqual([]);
    press(view, 'Enter');
    expect(view.state.doc.toString()).toBe('foo\n');
  });

  // The import comes with `completionItem/resolve`.
  it.each([
    ['Enter starts a line before', 'Enter', false, 'sqrt\n'],
    ['Enter brings', 'Enter', true, 'i\nsqrt'],
    ['Tab waits for', 'Tab', false, 'i\nsqrt'],
  ])('%s an import the server sends later', async (_, key, first, text) => {
    const { view, alpha, beta } = await typing('', true);
    keys(view, 'sqrt');
    await answered(view, [alpha, beta], [{ label: 'sqrt', data: 1 }]);
    await asked(alpha, 'completionItem/resolve');
    const resolve = async () => {
      alpha.answer('completionItem/resolve', { label: 'sqrt', additionalTextEdits: top('i\n') });
      await later(20);
    };
    if (first) await resolve();
    press(view, key);
    if (!first) await resolve();
    expect(view.state.doc.toString()).toBe(text);
  });

  it('takes the first member after a trigger character', async () => {
    const { view, alpha, beta } = await typing('foo');
    type(view, '.');
    await answered(view, [alpha, beta], [{ label: 'bar' }]);
    press(view, 'Enter');
    expect(view.state.doc.toString()).toBe('foo.bar');
  });
});

describe('the file’s project', () => {
  const TAKES = {
    ...CAPABILITIES,
    workspace: { workspaceFolders: { supported: true, changeNotifications: true } },
  };
  const FOLDERS = 'workspace/didChangeWorkspaceFolders';
  const added = (socket: FakeSocket) =>
    socket.of(FOLDERS).map(p => (p as { event: { added: { uri: string }[] } }).event.added[0]?.uri);

  /** A listing each call of which waits to be answered. */
  function listing() {
    const asked: { path: string; answer(...names: string[]): void }[] = [];
    const list = (path: string) =>
      new Promise<{ name: string; type: string }[]>(resolve =>
        asked.push({
          path,
          answer: (...names) => resolve(names.map(name => ({ name, type: 'file' }))),
        }),
      );
    return { asked, list };
  }

  /** A Python file's editor whose server is ready and whose listing isn't. */
  async function waiting(path = 'a/x.py', capabilities: object = TAKES) {
    const { asked, list } = listing();
    const started = start('x = 1', path, { list });
    await vi.waitFor(() => expect(FakeSocket.all).toHaveLength(1));
    const py = FakeSocket.of('py');
    py.start({ result: { capabilities } });
    // The server's `initialized` shows its answer was taken.
    await vi.waitFor(() => expect(py.methods()).toContain('initialized'));
    return { ...started, asked, py };
  }
  const opens = (py: FakeSocket, times = 1) =>
    vi.waitFor(() => expect(py.of('textDocument/didOpen')).toHaveLength(times));
  const settled = () => new Promise(r => setTimeout(r, 20));

  afterEach(() => vi.useRealTimers());

  it('is found before the document is shown', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const { asked, py, view } = await waiting();
    type(view, '!');
    // Past the wait after typing: that alone shows nothing.
    await vi.advanceTimersByTimeAsync(TYPE_ERRORS_DELAY_MS + 100);
    expect(py.methods()).toEqual(['initialize', 'initialized']);
    asked[0]!.answer('pyproject.toml');
    await opens(py);
    expect(py.methods()).toEqual(['initialize', 'initialized', FOLDERS, 'textDocument/didOpen']);
    expect(added(py)).toEqual(['file:///root/a']);
  });

  it('is waited for two seconds, and named when it comes after', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const { asked, py } = await waiting();
    await vi.advanceTimersByTimeAsync(PROJECT_WAIT_MS - 500);
    expect(py.of('textDocument/didOpen')).toEqual([]);
    await vi.advanceTimersByTimeAsync(500);
    await opens(py);
    expect(py.of(FOLDERS)).toEqual([]);
    asked[0]!.answer('setup.py');
    await vi.waitFor(() => expect(py.methods().at(-1)).toBe(FOLDERS));
    // The relay reopens it, not the page.
    expect(py.of('textDocument/didOpen')).toHaveLength(1);
  });

  it('is looked for again on a rename, and an answer about the old name ignored', async () => {
    const { asked, py, language } = await waiting();
    language.setPath('b/x.py');
    asked[0]!.answer('pyproject.toml');
    await settled();
    expect(py.methods()).toEqual(['initialize', 'initialized']);
    asked[1]!.answer('pyproject.toml');
    await opens(py);
    expect(added(py)).toEqual(['file:///root/b']);
    expect(py.of('textDocument/didOpen')[0].textDocument.uri).toBe('file:///root/b/x.py');
  });

  it('closes the old name at once, and keeps a folder the new one shares', async () => {
    const { asked, py, language } = await waiting();
    asked[0]!.answer('pyproject.toml');
    await opens(py);
    language.setPath('a/y.py');
    await vi.waitFor(() => expect(py.methods().at(-1)).toBe('textDocument/didClose'));
    asked[1]!.answer('pyproject.toml');
    await opens(py, 2);
    expect(py.methods().slice(-2)).toEqual(['textDocument/didClose', 'textDocument/didOpen']);
    expect(py.of(FOLDERS)).toHaveLength(1);
  });

  it('is no longer looked for once the editor is gone', async () => {
    const { asked, language } = await waiting();
    language.dispose();
    asked[0]!.answer();
    await settled();
    expect(asked.map(a => a.path)).toEqual(['a']);
  });

  it.each([
    ['Format File', 'textDocument/formatting', (l: FileLanguage) => l.format()],
    ['Go to Definition', 'textDocument/definition', (l: FileLanguage) => l.goToDefinition()],
    [
      'completion',
      'textDocument/completion',
      (_: FileLanguage, v: EditorView) => startCompletion(v),
    ],
    ['hover', 'textDocument/hover', (_: FileLanguage, v: EditorView) => activateHover(v, 0, 1)],
    [
      'signature help',
      'textDocument/signatureHelp',
      (_: FileLanguage, v: EditorView) => type(v, '('),
    ],
  ])('isn’t waited for once %s is asked', async (_, method, ask) => {
    const takes = { ...TAKES, signatureHelpProvider: { triggerCharacters: ['('] } };
    const found = await waiting('a/x.py', takes);
    const { py, language, host, view } = found;
    const done = ask(language, view);
    await vi.waitFor(() => expect(py.asked(method)).toHaveLength(1));
    expect(py.methods()).toEqual(['initialize', 'initialized', 'textDocument/didOpen', method]);
    py.answer(method, null);
    // Completion, hover and signature help give nothing to wait on.
    await Promise.resolve(done);
    expect(host.notify.mock.calls.flat().join()).not.toMatch(/No language server/);
    // The search goes on.
    found.asked[0]!.answer('pyproject.toml');
    await vi.waitFor(() => expect(added(py)).toEqual(['file:///root/a']));
  });

  it.each([
    ['Find References', 'textDocument/references', (l: FileLanguage) => l.references()],
    ['Rename', 'textDocument/rename', (l: FileLanguage) => l.rename('y')],
  ])('is waited for by %s', async (_, method, ask) => {
    const { asked, py, language } = await waiting();
    const done = ask(language);
    await settled();
    expect(py.methods()).toEqual(['initialize', 'initialized']);
    asked[0]!.answer('pyproject.toml');
    await vi.waitFor(() => expect(py.asked(method)).toHaveLength(1));
    expect(py.methods().slice(2, 4)).toEqual([FOLDERS, 'textDocument/didOpen']);
    py.answer(method, null);
    await done;
  });

  it.each([
    ['Find References', 'textDocument/references', (l: FileLanguage) => l.references()],
    ['Rename', 'textDocument/rename', (l: FileLanguage) => l.rename('y')],
  ])('holds %s two seconds at most, though another question came first', async (_, method, ask) => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const { py, language } = await waiting();
    const done = ask(language);
    language.goToDefinition().catch(() => {});
    await vi.advanceTimersByTimeAsync(PROJECT_WAIT_MS - 500);
    expect(py.asked(method)).toEqual([]);
    await vi.advanceTimersByTimeAsync(500);
    await vi.waitFor(() => expect(py.asked(method)).toHaveLength(1));
    py.answer(method, null);
    await done;
  });

  it.each([
    ['Find References', 'textDocument/references', (l: FileLanguage) => l.references()],
    ['Rename', 'textDocument/rename', (l: FileLanguage) => l.rename('y')],
  ])('shows no server the older text of a %s the file moved past', async (_, method, ask) => {
    const { asked, py, language, view, host } = await waiting();
    const done = ask(language);
    type(view, '!');
    asked[0]!.answer('pyproject.toml');
    expect(await done).toBe(false);
    expect(host.notify.mock.calls.flat().join()).toMatch(/The file changed/);
    expect(py.asked(method)).toEqual([]);
  });

  it('is waited for when no server can format, and the file is read then', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const takes = { ...TAKES, documentFormattingProvider: false };
    const { asked, py, language, host, view } = await waiting('a/x.py', takes);
    await language.format();
    expect(host.notify.mock.calls.flat().join()).toMatch(/No language server/);
    type(view, '!');
    await vi.advanceTimersByTimeAsync(TYPE_ERRORS_DELAY_MS + 100);
    expect(py.of('textDocument/didOpen')).toEqual([]);
    asked[0]!.answer('pyproject.toml');
    await vi.waitFor(() => expect(py.of('textDocument/didOpen')).toHaveLength(1));
    expect(py.methods()).toEqual(['initialize', 'initialized', FOLDERS, 'textDocument/didOpen']);
  });

  it('isn’t waited for after a rename to a language without project files', async () => {
    const { language } = await waiting();
    language.setPath('a/x.html');
    const [html] = await ready(['html']);
    expect(html!.of('textDocument/didOpen')).toHaveLength(1);
  });

  it('isn’t looked for where the relay doesn’t share folders', async () => {
    const list = vi.fn(() => Promise.resolve([{ name: 'setup.py', type: 'file' }]));
    const status = { ...STATUS, workspaceFolders: false };
    start('x = 1', 'a/x.py', { status, list });
    const [py] = await ready(['py'], TAKES);
    expect(list).not.toHaveBeenCalled();
    expect(py!.of(FOLDERS)).toEqual([]);
  });

  it('isn’t looked for where no server, or no project file, matches', async () => {
    const list = vi.fn(() => Promise.resolve([]));
    start('x', 'a/x.html', { list });
    const [html] = await ready(['html']);
    expect(html!.of('textDocument/didOpen')).toHaveLength(1);
    // Renamed to a language with project files and no server here.
    const { language } = start('x', 'b/x.py', { list });
    await vi.waitFor(() => expect(list).toHaveBeenCalled());
    await settled();
    list.mockClear();
    language.setPath('b/x.rs');
    await settled();
    expect(list).not.toHaveBeenCalled();
  });
});

describe('references (#1541)', () => {
  const at = (uri: string, line: number, character: number) => ({
    uri,
    range: range(line, character, line, character + 4),
  });
  const place = (line: number, character: number) => ({
    line,
    character,
    end: { line, character: character + 4 },
  });
  const SOURCE = 'area = 1\narea\n';

  async function ask(text = SOURCE, path = 'src/a.ts') {
    const made = start(text, path);
    const [alpha, beta] = await ready(['alpha', 'beta']);
    cursor(made.view, text.indexOf('area') + 1);
    const done = made.language.references();
    await asked(alpha!, 'textDocument/references');
    await asked(beta!, 'textDocument/references');
    const answer = (result: unknown, second: unknown = null) => {
      alpha!.answer('textDocument/references', result);
      beta!.answer('textDocument/references', second);
      return done;
    };
    return { ...made, alpha: alpha!, beta: beta!, done, answer };
  }

  it('declares the capability, and can where a server offers it, read-only too', async () => {
    const { language } = start('x', 'src/a.ts', { readOnly: true });
    expect(language.can('references')).toBe(false);
    const [alpha] = await ready(['alpha', 'beta']);
    expect(alpha!.of('initialize')[0].capabilities.textDocument.references).toEqual({});
    expect(language.can('references')).toBe(true);
  });

  it('can’t where no server offers it, and says so', async () => {
    const { language, host } = start('x');
    await ready(['alpha', 'beta'], { textDocumentSync: 1 });
    expect(language.can('references')).toBe(false);
    expect(await language.references()).toBe(false);
    expect(host.notify).toHaveBeenCalledWith('No language server here can find references.');
  });

  it('says so before there is any server', async () => {
    const { language, host } = start('x', 'a.txt');
    expect(await language.references()).toBe(false);
    expect(host.notify).toHaveBeenCalledWith('No language server here can find references.');
  });

  it('gives the places by path, counting those that aren’t opened from here', async () => {
    const { answer, host } = await ask();
    const done = await answer([
      at('file:///root/src/a.ts', 1, 0),
      at('file:///root/src/a.ts', 0, 0),
      at('file:///root/b%20c.ts', 2, 3),
      at('file:///usr/lib/x.ts', 0, 0),
      at('file:///root/.venv/x.py', 0, 0),
      at('file:///root/n.ipynb', 0, 0),
    ]);
    expect(done).toBe(true);
    expect(host.references.mock.calls).toEqual([
      [undefined],
      [
        {
          name: 'area',
          path: 'src/a.ts',
          source: SOURCE,
          files: [
            { path: 'src/a.ts', places: [place(0, 0), place(1, 0)] },
            { path: 'b c.ts', places: [place(2, 3)] },
          ],
          elsewhere: 3,
        },
      ],
    ]);
    expect(host.notify).not.toHaveBeenCalled();
  });

  it('lists the open file even where its folder is hidden', async () => {
    const { answer, host } = await ask(SOURCE, '.hidden/a.ts');
    await answer([at('file:///root/.hidden/a.ts', 0, 0)]);
    expect(host.references.mock.lastCall![0].files).toHaveLength(1);
    expect(host.references.mock.lastCall![0].elsewhere).toBe(0);
  });

  it('says where all of them are places that aren’t opened from here', async () => {
    const { answer, host } = await ask();
    expect(await answer([at('file:///usr/lib/x.ts', 0, 0)])).toBe(false);
    expect(host.notify).toHaveBeenCalledWith(
      '1 reference to area, in a file that isn’t opened from here.',
      true,
    );
    expect(host.references.mock.calls).toEqual([[undefined]]);
  });

  it('says nothing was found', async () => {
    const { answer, host } = await ask();
    expect(await answer([], [])).toBe(false);
    expect(host.notify).toHaveBeenCalledWith('No references found.', true);
    expect(host.references.mock.calls).toEqual([[undefined]]);
  });

  it('says the server failed or didn’t answer', async () => {
    const failing = await ask();
    failing.alpha.fail('textDocument/references', 'broke');
    failing.beta.answer('textDocument/references', null);
    await failing.done;
    expect(failing.host.notify).toHaveBeenCalledWith('Couldn’t find references: broke');

    FakeSocket.all = [];
    const silent = await ask();
    silent.alpha.close();
    silent.beta.close();
    await silent.done;
    expect(silent.host.notify).toHaveBeenCalledWith(
      'Couldn’t find references: the language server didn’t answer.',
    );
  });

  it('drops an answer about a text since changed', async () => {
    const { view, answer, host } = await ask();
    view.dispatch({ changes: { from: 0, insert: ' ' } });
    expect(await answer([at('file:///root/src/a.ts', 0, 0)])).toBe(false);
    expect(host.notify).toHaveBeenCalledWith(
      'The file changed while looking for references, so none are listed.',
    );
    expect(host.references.mock.calls).toEqual([[undefined]]);
  });

  it('answers only the last of two searches', async () => {
    const { language, alpha, beta, done, host } = await ask();
    const next = language.references();
    await asked(alpha, 'textDocument/references', 2);
    await asked(beta, 'textDocument/references', 2);
    expect(await done).toBe(false);
    alpha.answer('textDocument/references', [at('file:///root/src/a.ts', 0, 0)]);
    beta.answer('textDocument/references', null);
    expect(await next).toBe(true);
    expect(host.notify).not.toHaveBeenCalled();
  });

  it('drops an answer about a file since renamed', async () => {
    const { language, answer, host } = await ask();
    language.setPath('src/b.ts');
    expect(await answer([at('file:///root/src/a.ts', 0, 0)])).toBe(false);
    expect(host.notify).toHaveBeenCalledWith(
      'The file changed while looking for references, so none are listed.',
    );
    expect(host.references.mock.calls).toEqual([[undefined]]);
  });

  it('takes the name from the file’s first place where the cursor is on none', async () => {
    const { view, language, host } = start(' = area\n', 'src/a.ts');
    const [alpha, beta] = await ready(['alpha', 'beta']);
    cursor(view, 0);
    const done = language.references();
    await asked(alpha!, 'textDocument/references');
    await asked(beta!, 'textDocument/references');
    alpha!.answer('textDocument/references', [at('file:///root/src/a.ts', 0, 3)]);
    beta!.answer('textDocument/references', null);
    expect(await done).toBe(true);
    expect(host.references.mock.lastCall![0].name).toBe('area');
  });

  /** A search asked before either server has answered `initialize`. */
  async function early() {
    const made = start(SOURCE);
    await vi.waitFor(() => expect(FakeSocket.all).toHaveLength(2));
    const [alpha, beta] = [FakeSocket.of('alpha'), FakeSocket.of('beta')];
    cursor(made.view, 1);
    return { ...made, alpha, beta, done: made.language.references() };
  }

  it('waits for a server still starting', async () => {
    const { alpha, beta, done, host } = await early();
    alpha.start({ result: { capabilities: CAPABILITIES } });
    await asked(alpha, 'textDocument/references');
    alpha.answer('textDocument/references', [at('file:///root/src/a.ts', 0, 0)]);
    expect(await done).toBe(true);
    expect(host.notify).not.toHaveBeenCalled();
    expect(beta.asked('textDocument/references')).toEqual([]);
  });

  it('says no server can once those starting turn out not to', async () => {
    const { alpha, beta, done, host } = await early();
    for (const socket of [alpha, beta]) {
      socket.start({ result: { capabilities: { textDocumentSync: 1 } } });
    }
    expect(await done).toBe(false);
    expect(host.notify).toHaveBeenCalledWith('No language server here can find references.');
  });

  it('gives a server the usual time to start, then says it didn’t answer', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const { done, host } = await early();
    await vi.advanceTimersByTimeAsync(LANGUAGE_TIMEOUT_MS - 500);
    expect(host.notify).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(500);
    expect(await done).toBe(false);
    expect(host.notify).toHaveBeenCalledWith(
      'Couldn’t find references: the language server didn’t answer.',
    );
    vi.useRealTimers();
  });

  it('is on Shift-F12', async () => {
    const { view } = start(SOURCE);
    const [alpha] = await ready(['alpha', 'beta']);
    const event = new KeyboardEvent('keydown', {
      key: 'F12',
      keyCode: 123,
      shiftKey: true,
      bubbles: true,
      cancelable: true,
    });
    view.contentDOM.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(true);
    await asked(alpha!, 'textDocument/references');
    expect(alpha!.asked('textDocument/definition')).toHaveLength(0);
  });
});
