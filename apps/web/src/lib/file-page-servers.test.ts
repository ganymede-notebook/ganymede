// The apps' text editor page with language servers (#1570), whose messages a
// stand-in app carries; `lsp/file-servers.test.ts` has the features themselves.
import '../test/notebook-env';
import { forEachDiagnostic } from '@codemirror/lint';
import { EditorView } from '@codemirror/view';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Message } from '../test/fake-language-server';
import { createFilePage, type FileMessage, type FilePage } from './file-page';
import { createAppServers, type AppQuestion } from './lsp/app-servers';

Range.prototype.getClientRects ??= () => [] as unknown as DOMRectList;
Range.prototype.getBoundingClientRect ??= () => new DOMRect();

let page: FilePage | undefined;

afterEach(() => {
  page?.dispose();
  page = undefined;
  document.body.innerHTML = '';
});

const CAPABILITIES = {
  textDocumentSync: { change: 1, save: true },
  definitionProvider: true,
  referencesProvider: true,
  renameProvider: true,
};

function start(languages = ['typescript']) {
  const parent = document.createElement('div');
  document.body.append(parent);
  const posted: FileMessage[] = [];
  const asked: AppQuestion[] = [];
  const sent: Message[] = [];
  const answers: Record<string, unknown> = { initialize: { capabilities: CAPABILITIES } };
  const servers = createAppServers(question => {
    asked.push(question);
    const { ask } = question;
    if (ask === 'status') {
      return Promise.resolve({ rootUri: 'file:///root', specs: { one: { languages } } });
    }
    if (ask === 'connect') queueMicrotask(() => servers.event({ id: question.id, type: 'open' }));
    if (ask === 'send') {
      const message = JSON.parse(question.data) as Message;
      sent.push(message);
      if (message.id !== undefined && message.method! in answers) {
        receive({ id: message.id, result: answers[message.method!] });
      }
    }
    return Promise.resolve(null);
  });
  const receive = (message: object) =>
    servers.event({
      id: 1,
      type: 'message',
      data: JSON.stringify({ jsonrpc: '2.0', ...message }),
    });
  page = createFilePage(parent, m => posted.push(m), servers);
  const of = (method: string) => sent.filter(m => m.method === method).map(m => m.params);
  return {
    page,
    posted,
    asked,
    of,
    answers,
    receive,
    view: () => EditorView.findFromDOM(parent)!,
    set: (path: string | undefined, text = 'moon()\n') =>
      page!.set({
        text,
        name: path?.split('/').pop() ?? 'a.ts',
        path,
        readOnly: false,
        generation: 1,
      }),
    opened: () => vi.waitFor(() => expect(of('textDocument/didOpen')).toHaveLength(1)),
    press: (key: string, more: KeyboardEventInit = {}) =>
      EditorView.findFromDOM(parent)!.contentDOM.dispatchEvent(
        new KeyboardEvent('keydown', {
          key,
          code: key,
          keyCode: KEYS[key],
          bubbles: true,
          cancelable: true,
          ...more,
        }),
      ),
  };
}

/** Which the shortcuts table's keys are read by. */
const KEYS: Record<string, number> = { F2: 113, F12: 123 };

const range = (line: number, from: number, to: number) => ({
  start: { line, character: from },
  end: { line, character: to },
});

describe('the file page with language servers', () => {
  it('asks no server without a path, and opens no socket for a file none has', async () => {
    const plain = start();
    plain.set(undefined);
    expect(plain.asked).toEqual([]);
    page!.dispose();

    const other = start(['python']);
    other.set('src/a.ts');
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(other.asked).toEqual([{ ask: 'status' }]);
  });

  it('gives the server the text and shows its marks', async () => {
    const t = start();
    t.set('src/a.ts');
    await t.opened();
    expect(t.of('textDocument/didOpen')[0]).toMatchObject({
      textDocument: { uri: 'file:///root/src/a.ts', languageId: 'typescript', text: 'moon()\n' },
    });
    t.receive({
      method: 'textDocument/publishDiagnostics',
      params: {
        uri: 'file:///root/src/a.ts',
        diagnostics: [{ range: range(0, 0, 4), severity: 1, message: 'No moon' }],
      },
    });
    const marks: string[] = [];
    forEachDiagnostic(t.view().state, d => marks.push(d.message));
    expect(marks).toEqual(['No moon']);
  });

  it('tells it of a save and a move, and closes with the page', async () => {
    const t = start();
    t.set('src/a.ts');
    await t.opened();
    t.page.saved();
    await vi.waitFor(() => expect(t.of('textDocument/didSave')).toHaveLength(1));
    t.page.setName('b.ts', 'src/b.ts');
    await vi.waitFor(() =>
      expect(t.of('textDocument/didOpen').at(-1)).toMatchObject({
        textDocument: { uri: 'file:///root/src/b.ts' },
      }),
    );
    t.page.dispose();
    expect(t.asked.at(-1)).toEqual({ ask: 'close', id: 1 });
  });

  it('asks the app to open the file a definition is in', async () => {
    const t = start();
    t.answers['textDocument/definition'] = { uri: 'file:///root/lib/m.ts', range: range(3, 2, 6) };
    t.set('src/a.ts');
    await t.opened();
    t.press('F12');
    await vi.waitFor(() =>
      expect(t.posted).toContainEqual({ type: 'open', path: 'lib/m.ts', line: 3, character: 2 }),
    );
  });

  it('says how often a name is used, and refuses a rename that reaches other files', async () => {
    const t = start();
    const uses = [
      { uri: 'file:///root/src/a.ts', range: range(0, 0, 4) },
      { uri: 'file:///root/lib/m.ts', range: range(3, 2, 6) },
    ];
    t.answers['textDocument/references'] = uses;
    t.set('src/a.ts');
    await t.opened();
    t.press('F12', { shiftKey: true });
    await vi.waitFor(() =>
      expect(t.posted).toContainEqual({
        type: 'notice',
        message: '“moon” is used 2 times in 2 files.',
      }),
    );

    // One outside the server's folder counts, though its file can't be opened.
    t.answers['textDocument/references'] = [
      ...uses,
      { uri: 'file:///elsewhere/m.ts', range: range(0, 0, 4) },
    ];
    t.press('F12', { shiftKey: true });
    await vi.waitFor(() =>
      expect(t.posted).toContainEqual({
        type: 'notice',
        message: '“moon” is used 3 times in 2 files.',
      }),
    );

    t.answers['textDocument/prepareRename'] = range(0, 0, 4);
    t.answers['textDocument/rename'] = {
      changes: Object.fromEntries(uses.map(u => [u.uri, [{ range: u.range, newText: 'io' }]])),
    };
    t.press('F2');
    const input = await vi.waitFor(() => {
      const found = document.querySelector<HTMLInputElement>('input');
      expect(found).not.toBeNull();
      return found!;
    });
    input.value = 'io';
    input.form!.requestSubmit();
    await vi.waitFor(() =>
      expect(t.posted.at(-1)).toEqual({
        type: 'notice',
        message:
          'Nothing was renamed: “moon” is used in another file too, which this editor can’t change.',
      }),
    );
    expect(t.view().state.doc.toString()).toBe('moon()\n');
  });

  it('puts the cursor at a place the app names', () => {
    const t = start();
    t.page.reveal({ line: 1, character: 2 });
    t.set('src/a.ts', 'one\ntwo\n');
    t.page.reveal({ line: 1, character: 2 });
    expect(t.view().state.selection.main.head).toBe(6);
  });
});
