// The apps' text editor page with language servers (#1570), whose messages a
// stand-in app carries; `lsp/file-servers.test.ts` has the features themselves.
import '../test/notebook-env';
import { forEachDiagnostic } from '@codemirror/lint';
import { EditorView } from '@codemirror/view';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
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
    if (ask === 'read') return Promise.resolve('\n\n\na moon\n');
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

  const uses = [
    { uri: 'file:///root/src/a.ts', range: range(0, 0, 4) },
    { uri: 'file:///root/lib/m.ts', range: range(3, 2, 6) },
  ];
  /** Asks for the uses of the name at the cursor, and gives their list. */
  const listed = async (t: ReturnType<typeof start>, name: string) => {
    t.press('F12', { shiftKey: true });
    return screen.findByRole('region', { name });
  };

  it('lists where a name is used under the editor, with lines the app reads', async () => {
    const t = start();
    t.answers['textDocument/references'] = [
      ...uses,
      // Outside the server's folder: counted, as its file can't be opened.
      { uri: 'file:///elsewhere/m.ts', range: range(0, 0, 4) },
    ];
    t.set('src/a.ts');
    await t.opened();
    const list = await listed(t, '2 references to moon in 2 files');
    expect(list).toHaveTextContent('1 more in files that aren’t opened from here');
    const [here, there] = within(list).getAllByRole('button', { name: /^Line/ });
    await waitFor(() => expect(there).toHaveTextContent('a moon'));
    expect(t.asked).toContainEqual({ ask: 'read', path: 'lib/m.ts' });
    expect(t.asked).not.toContainEqual({ ask: 'read', path: 'src/a.ts' });

    fireEvent.click(there!);
    expect(t.posted.at(-1)).toEqual({ type: 'open', path: 'lib/m.ts', line: 3, character: 2 });
    expect(there).toHaveAttribute('aria-current', 'true');
    t.view().dispatch({ selection: { anchor: 5 } });
    fireEvent.click(here!);
    expect(t.view().state.selection.main.head).toBe(0);
    expect(t.view().hasFocus).toBe(true);

    fireEvent.click(within(list).getByRole('button', { name: 'Close references' }));
    expect(screen.queryByRole('region')).toBeNull();
    expect(document.querySelector('.file-references')).toBeNull();
  });

  it('has one list, gone once the file moves or the page goes', async () => {
    const t = start();
    t.answers['textDocument/references'] = uses;
    t.set('src/a.ts');
    await t.opened();
    await listed(t, '2 references to moon in 2 files');
    t.answers['textDocument/references'] = uses.slice(0, 1);
    await listed(t, '1 reference to moon in 1 file');
    expect(screen.getAllByRole('region')).toHaveLength(1);
    // The same path again, as a save gives it, leaves the list.
    t.page.setName('a.ts', 'src/a.ts');
    expect(screen.getAllByRole('region')).toHaveLength(1);
    t.page.setName('b.ts', 'src/b.ts');
    expect(screen.queryByRole('region')).toBeNull();

    t.answers['textDocument/references'] = [
      { uri: 'file:///root/src/b.ts', range: range(0, 0, 4) },
    ];
    await listed(t, '1 reference to moon in 1 file');
    t.page.dispose();
    expect(document.querySelector('.file-references')).toBeNull();
  });

  it('refuses a rename that reaches other files', async () => {
    const t = start();
    t.set('src/a.ts');
    await t.opened();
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
