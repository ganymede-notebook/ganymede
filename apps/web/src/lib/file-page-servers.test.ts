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
  const app: { answer?: (question: AppQuestion) => unknown; read?: () => Promise<string> } = {};
  const servers = createAppServers(question => {
    asked.push(question);
    const { ask } = question;
    if (ask === 'status') {
      return Promise.resolve({ rootUri: 'file:///root', specs: { one: { languages } } });
    }
    if (ask === 'read') return app.read?.() ?? Promise.resolve('\n\n\na moon\n');
    if (ask === 'connect') queueMicrotask(() => servers.event({ id: question.id, type: 'open' }));
    if (ask === 'send') {
      const message = JSON.parse(question.data) as Message;
      sent.push(message);
      if (message.id !== undefined && message.method! in answers) {
        receive({ id: message.id, result: answers[message.method!] });
      }
    }
    return Promise.resolve(app.answer?.(question) ?? null);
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
    app,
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

  it('shows no list whose file moved while it loaded, and reads nothing for it', async () => {
    const t = start();
    t.answers['textDocument/references'] = uses;
    t.set('src/a.ts');
    await t.opened();
    // At once as its place is made, before its code can have loaded.
    const moved = new Promise<void>(resolve => {
      new MutationObserver((_, seen) => {
        if (!document.querySelector('.file-references')) return;
        seen.disconnect();
        t.page.setName('b.ts', 'src/b.ts');
        resolve();
      }).observe(document.body, { childList: true });
    });
    t.press('F12', { shiftKey: true });
    await moved;
    await import('./file-references');
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(document.querySelector('.file-references')).toBeNull();
    expect(t.asked.filter(q => q.ask === 'read')).toEqual([]);
  });

  it('reads no further file once the list is closed', async () => {
    const t = start();
    const others = Array.from({ length: 12 }, (_, i) => ({
      uri: `file:///root/lib/${i}.ts`,
      range: range(0, 0, 4),
    }));
    t.answers['textDocument/references'] = [uses[0], ...others];
    const held: ((text: string) => void)[] = [];
    t.app.read = () => new Promise(resolve => held.push(resolve));
    t.set('src/a.ts');
    await t.opened();
    const list = await listed(t, '13 references to moon in 13 files');
    await vi.waitFor(() => expect(held.length).toBeGreaterThan(0));
    const asked = held.length;
    expect(asked).toBeLessThan(others.length);
    fireEvent.click(within(list).getByRole('button', { name: 'Close references' }));
    // React takes a root away on its next turn.
    await new Promise(resolve => setTimeout(resolve, 20));
    for (const answer of held) answer('moon');
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(held).toHaveLength(asked);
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

  /** Renames `moon` to `io` with F2, in this file and `lib/m.ts`. */
  const rename = async (t: ReturnType<typeof start>, edits = uses) => {
    t.answers['textDocument/prepareRename'] = range(0, 0, 4);
    t.answers['textDocument/rename'] = {
      changes: Object.fromEntries(edits.map(u => [u.uri, [{ range: u.range, newText: 'io' }]])),
    };
    t.press('F2');
    const input = await vi.waitFor(() => {
      const found = document.querySelector<HTMLInputElement>('input');
      expect(found).not.toBeNull();
      return found!;
    });
    input.value = 'io';
    input.form!.requestSubmit();
  };

  /** An app with `lib/m.ts` on its disk, which asks nobody and says yes. */
  const app = (t: ReturnType<typeof start>) => {
    const disk = { text: '\r\n\n\na moon é\n', time: '1' };
    const model = () => ({
      status: 200,
      body: { type: 'file', last_modified: disk.time, writable: true, size: disk.text.length },
    });
    const told = {
      disk,
      files: [] as unknown[],
      model: vi.fn((content: boolean) => {
        const bytes = String.fromCharCode(...new TextEncoder().encode(disk.text));
        const { status, body } = model();
        return content
          ? { status, body: { ...body, format: 'base64', content: btoa(bytes) } }
          : { status, body };
      }),
      write: vi.fn((text: string, _lastModified: string): object => {
        disk.text = text;
        disk.time = '2';
        return model();
      }),
      save: vi.fn((): object => ({ saved: true, unsure: false })),
      yes: () => Promise.resolve(true),
      over: 0,
    };
    t.app.answer = q => {
      if (q.ask === 'model') return told.model(q.content);
      if (q.ask === 'write') return told.write(q.text, q.lastModified);
      if (q.ask === 'save') return told.save();
      if (q.ask === 'renamed') told.over++;
      if (q.ask !== 'rename') return null;
      told.files = [q.from, q.to, ...q.files];
      return told.yes();
    };
    return told;
  };
  const noticed = (t: ReturnType<typeof start>, message: string) =>
    vi.waitFor(() => expect(t.posted.at(-1)).toEqual({ type: 'notice', message }));

  it('renames in other files once the app says yes, this file saved first (#1575)', async () => {
    const t = start();
    const told = app(t);
    let yes!: (answer: boolean) => void;
    told.yes = () => new Promise(resolve => (yes = resolve));
    // Typing between the rename and its saves would leave the file unsaved.
    const locked: boolean[] = [];
    const { write } = told;
    const writes = write.getMockImplementation()!;
    write.mockImplementation((text, lastModified) => {
      locked.push(t.view().state.readOnly);
      return writes(text, lastModified);
    });
    told.save.mockImplementation(() => {
      expect(t.view().state.doc.toString()).toBe('io()\n');
      expect(told.write).not.toHaveBeenCalled();
      locked.push(t.view().state.readOnly);
      return { saved: true, unsure: false };
    });
    t.set('src/a.ts');
    await t.opened();
    await rename(t);
    await vi.waitFor(() =>
      expect(told.files).toEqual([
        'moon',
        'io',
        { path: 'src/a.ts', places: 1 },
        { path: 'lib/m.ts', places: 1 },
      ]),
    );
    expect(t.view().state.doc.toString()).toBe('moon()\n');
    expect(told.write).not.toHaveBeenCalled();
    yes(true);
    await noticed(t, 'Renamed in 2 files.');
    expect(told.write.mock.calls).toEqual([['\r\n\n\na io é\n', '1']]);
    expect(told.save).toHaveBeenCalledOnce();
    expect(locked).toEqual([true, true]);
    await vi.waitFor(() => expect(told.over).toBe(1));
    expect(t.view().state.readOnly).toBe(false);
  });

  it('writes nothing on a no, or when a file isn’t as the server read it', async () => {
    const t = start();
    const told = app(t);
    told.yes = () => Promise.resolve(false);
    t.set('src/a.ts');
    await t.opened();
    await rename(t);
    await vi.waitFor(() => expect(told.over).toBe(1));

    told.files = [];
    told.disk.text = 'other\n';
    await rename(t);
    await noticed(
      t,
      'Can’t rename: lib/m.ts isn’t as the language server read it: it changed, or has unsaved edits elsewhere.',
    );
    expect(told.files).toEqual([]);
    expect(told.save).not.toHaveBeenCalled();
    expect(told.write).not.toHaveBeenCalled();
    expect(t.view().state.doc.toString()).toBe('moon()\n');
  });

  it.each([
    [
      'takes its change back when this file can’t be saved',
      { saved: false, unsure: false, problem: 'Disk full.' },
      'No other file was written, and the change here was undone. Disk full.',
      'moon()\n',
    ],
    [
      'takes its change back when this file changed on disk',
      { saved: false, unsure: false, conflict: 'changed' },
      'No other file was written, and the change here was undone. src/a.ts changed on disk.',
      'moon()\n',
    ],
    [
      'keeps its change when nothing says whether this file was saved',
      { saved: false, unsure: true, problem: 'Lost.' },
      'No other file was written. src/a.ts may have changed on disk: the server didn’t answer the save. The change is still here, unsaved.',
      'io()\n',
    ],
  ])('%s', async (_, saved, message, text) => {
    const t = start();
    const told = app(t);
    told.save.mockReturnValue(saved);
    t.set('src/a.ts');
    await t.opened();
    await rename(t);
    await noticed(t, message);
    expect(t.view().state.doc.toString()).toBe(text);
    expect(t.view().state.readOnly).toBe(false);
    expect(told.write).not.toHaveBeenCalled();
  });

  it.each([
    [
      { status: 403, message: 'Permission denied' },
      'Renamed in src/a.ts, but not in lib/m.ts: Permission denied',
    ],
    [
      { status: 409, message: 'Newer.' },
      'Renamed in src/a.ts, but not in lib/m.ts: it changed on disk.',
    ],
    [
      { status: 0, message: 'The connection was lost.' },
      'Renamed in src/a.ts; lib/m.ts may have changed. lib/m.ts: The connection was lost.',
    ],
  ])('says which files changed when one can’t be written: %o', async (answer, message) => {
    const t = start();
    app(t).write.mockReturnValue(answer);
    t.set('src/a.ts');
    await t.opened();
    await rename(t);
    await noticed(t, message);
    expect(t.view().state.doc.toString()).toBe('io()\n');
  });

  it('takes the list of references away once other files are renamed', async () => {
    const t = start();
    app(t);
    t.answers['textDocument/references'] = uses;
    t.set('src/a.ts');
    await t.opened();
    await listed(t, '2 references to moon in 2 files');
    await rename(t);
    await noticed(t, 'Renamed in 2 files.');
    expect(document.querySelector('.file-references')).toBeNull();
  });

  it('makes one rename at a time', async () => {
    const t = start();
    const told = app(t);
    let yes!: (answer: boolean) => void;
    told.yes = () => new Promise(resolve => (yes = resolve));
    t.set('src/a.ts');
    await t.opened();
    await rename(t);
    await vi.waitFor(() => expect(told.files).not.toEqual([]));
    await rename(t);
    await noticed(t, 'Nothing was renamed: another rename is under way.');
    yes(true);
    await noticed(t, 'Renamed in 2 files.');
  });

  it('puts the cursor at a place the app names', () => {
    const t = start();
    t.page.reveal({ line: 1, character: 2 });
    t.set('src/a.ts', 'one\ntwo\n');
    t.page.reveal({ line: 1, character: 2 });
    expect(t.view().state.selection.main.head).toBe(6);
  });
});
