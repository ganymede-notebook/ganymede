import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FakeSocket, diagnostic, fakeSettings } from '../../test/fake-language-server';
import {
  INITIALIZE_TIMEOUT_MS,
  LanguageServerConnection,
  RECONNECT_MAX_MS,
  RECONNECT_MS,
  STABLE_MS,
} from './connection';
import { pageSockets, socketUrl } from './page-servers';

const URI = 'file:///v/a.ipynb';
const flush = () => vi.advanceTimersByTimeAsync(0);
const wait = (ms: number) => vi.advanceTimersByTimeAsync(ms);

const onDiagnostics = vi.fn();
const onClosed = vi.fn();
let connections: LanguageServerConnection<string>[] = [];

function connect(name = 'pyright', settings = fakeSettings()) {
  const connection = new LanguageServerConnection<string>({
    name,
    open: () => pageSockets(settings)(name),
    rootUri: 'file:///v',
    onDiagnostics,
    onClosed,
  });
  connections.push(connection);
  return connection;
}
const show = (c: LanguageServerConnection<string>, text: string, uri = URI) =>
  c.show({ uri, languageId: 'python', text, snapshot: text });
const socket = () => FakeSocket.all.at(-1)!;

beforeEach(() => {
  vi.useFakeTimers();
  FakeSocket.all = [];
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  // The longest wait the jitter gives.
  vi.spyOn(Math, 'random').mockReturnValue(1);
});

afterEach(() => {
  for (const c of connections) c.dispose();
  connections = [];
  vi.clearAllMocks();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('LanguageServerConnection', () => {
  it('connects where the settings say, with the token in the query', () => {
    expect(socketUrl(fakeSettings(), 'a server/1')).toBe(
      'ws://test.invalid/lsp/ws/a%20server%2F1?token=t%20k%26n',
    );
    expect(socketUrl(fakeSettings({ appendToken: false }), 'x')).toBe('ws://test.invalid/lsp/ws/x');
    expect(socketUrl(fakeSettings({ wsUrl: 'ws://h/machines/m/' }), 'x')).toContain(
      'ws://h/machines/m/lsp/ws/x?',
    );
  });

  it('opens the document once the server is ready, then sends changes', async () => {
    const c = connect();
    show(c, 'a\n');
    socket().open();
    await flush();
    expect(socket().methods()).toEqual(['initialize']);
    expect(socket().of('initialize')[0]).toMatchObject({
      rootUri: 'file:///v',
      capabilities: { textDocument: { publishDiagnostics: { versionSupport: true } } },
    });
    socket().receive({
      id: socket().sent[0]!.id,
      result: { capabilities: { textDocumentSync: 1 } },
    });
    await flush();
    expect(socket().of('textDocument/didOpen')).toEqual([
      { textDocument: { uri: URI, languageId: 'python', version: 0, text: 'a\n' } },
    ]);
    show(c, 'ab\n');
    show(c, 'ab\n');
    await flush();
    expect(socket().of('textDocument/didChange')).toEqual([
      { textDocument: { uri: URI, version: 1 }, contentChanges: [{ text: 'ab\n' }] },
    ]);
  });

  it('sends a large document’s change as a range', async () => {
    const c = connect();
    show(c, 'x\n'.repeat(1000));
    socket().start();
    await flush();
    show(c, 'x\n'.repeat(1000) + 'y');
    await flush();
    expect(socket().of('textDocument/didChange')[0].contentChanges).toEqual([
      {
        range: { start: { line: 1000, character: 0 }, end: { line: 1000, character: 0 } },
        text: 'y',
      },
    ]);
  });

  it('closes the old URI and opens the new one when the notebook moves', async () => {
    const c = connect();
    show(c, 'a\n');
    socket().start();
    await flush();
    show(c, 'a\n', 'file:///v/b.ipynb');
    await flush();
    expect(socket().methods().slice(-2)).toEqual(['textDocument/didClose', 'textDocument/didOpen']);
    expect(socket().of('textDocument/didClose')).toEqual([{ textDocument: { uri: URI } }]);
  });

  it('passes on diagnostics for the current text of its document only', async () => {
    const c = connect();
    show(c, 'a\n');
    socket().start();
    await flush();
    const marks = [diagnostic(0, 0, 1)];
    socket().publish('file:///v/other.ipynb', 0, marks);
    expect(onDiagnostics).not.toHaveBeenCalled();
    socket().publish(URI, 0, marks);
    socket().publish(URI, undefined, marks);
    expect(onDiagnostics.mock.calls).toEqual([
      ['a\n', marks],
      ['a\n', marks],
    ]);
    show(c, 'ab\n');
    await flush();
    onDiagnostics.mockClear();
    socket().publish(URI, 0, marks);
    expect(onDiagnostics).not.toHaveBeenCalled();
    // An older Ganymede numbers a document several editors hold, from the first's.
    socket().publish(URI, 7, marks);
    expect(onDiagnostics).toHaveBeenCalledWith('ab\n', marks);
  });

  it('hands the same answer to a new snapshot of the same text', async () => {
    const c = connect();
    show(c, 'a\n');
    socket().start();
    await flush();
    socket().publish(URI, 0, []);
    onDiagnostics.mockClear();
    c.show({ uri: URI, languageId: 'python', text: 'a\n', snapshot: 'split' });
    expect(onDiagnostics).toHaveBeenCalledWith('split', []);
  });

  it.each([-32600, -32601])(
    'takes a refused second initialize (%i) as a server already running',
    async code => {
      const c = connect('ruff');
      show(c, 'a\n');
      socket().start({ error: { code, message: 'Unknown request: initialize' } });
      await flush();
      expect(socket().methods()).toEqual(['initialize', 'initialized', 'textDocument/didOpen']);
      show(c, 'ab\n');
      await flush();
      expect(socket().of('textDocument/didChange')).toHaveLength(1);
    },
  );

  it('reconnects with a new client, waiting longer each time up to 30 s', async () => {
    const c = connect();
    show(c, 'a\n');
    socket().start();
    await flush();
    const waits = [];
    for (let i = 0; i < 7; i++) {
      const before = FakeSocket.all.length;
      socket().close();
      let waited = 0;
      while (FakeSocket.all.length === before) {
        await wait(500);
        waited += 500;
      }
      waits.push(waited);
    }
    expect(waits).toEqual([1000, 2000, 4000, 8000, 16000, RECONNECT_MAX_MS, RECONNECT_MAX_MS]);
    expect(onClosed).toHaveBeenCalledTimes(7);
    socket().start();
    await flush();
    expect(socket().of('textDocument/didOpen')[0].textDocument).toMatchObject({
      version: 0,
      text: 'a\n',
    });
    // A connection that lasted was a good one.
    await wait(STABLE_MS);
    socket().close();
    await wait(1000);
    expect(FakeSocket.all).toHaveLength(9);
  });

  it('waits from half to all of the delay before connecting again', async () => {
    for (const [random, delay] of [
      [0, 500],
      [0.5, 750],
    ] as const) {
      vi.mocked(Math.random).mockReturnValue(random);
      connect();
      const count = FakeSocket.all.length;
      socket().close();
      await wait(delay - 1);
      expect(FakeSocket.all).toHaveLength(count);
      await wait(1);
      expect(FakeSocket.all).toHaveLength(count + 1);
      connections.at(-1)!.dispose();
    }
  });

  it('doesn’t hand on an answer from a connection that went', async () => {
    const c = connect();
    show(c, 'a\n');
    socket().start();
    await flush();
    socket().publish(URI, 0, []);
    socket().close();
    onDiagnostics.mockClear();
    show(c, 'a\n');
    expect(onDiagnostics).not.toHaveBeenCalled();
  });

  it('doesn’t hand on an answer about text since replaced', async () => {
    const c = connect();
    show(c, 'a\n');
    socket().start();
    await flush();
    socket().publish(URI, 0, []);
    onDiagnostics.mockClear();
    show(c, 'ab\n');
    show(c, 'ab\n');
    expect(onDiagnostics).not.toHaveBeenCalled();
  });

  it('drops during initialize, and connects again', async () => {
    const c = connect();
    show(c, 'a\n');
    socket().open();
    socket().close();
    await flush();
    expect(onClosed).toHaveBeenCalledTimes(1);
    await wait(1000);
    socket().start();
    await flush();
    expect(socket().of('textDocument/didOpen')).toHaveLength(1);
    // The first client's `initialize` leaves no timer behind.
    await wait(INITIALIZE_TIMEOUT_MS * 2);
    expect(FakeSocket.all).toHaveLength(2);
  });

  it('gives a server 20 s to start, then tries again', async () => {
    connect();
    socket().open();
    await wait(INITIALIZE_TIMEOUT_MS - 1);
    expect(socket().readyState).toBe(socket().OPEN);
    await wait(1);
    expect(socket().readyState).toBe(socket().CLOSED);
    await wait(1000);
    expect(FakeSocket.all).toHaveLength(2);
  });

  it('closes a socket disposed while connecting once it opens, and stays gone', async () => {
    const c = connect();
    show(c, 'a\n');
    const first = socket();
    c.dispose();
    expect(first.readyState).toBe(first.CONNECTING);
    first.open();
    expect(first.readyState).toBe(first.CLOSED);
    expect(first.sent).toEqual([]);
    await wait(RECONNECT_MAX_MS);
    expect(FakeSocket.all).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('never sends shutdown or exit, and leaves no timer when disposed', async () => {
    const c = connect();
    socket().open();
    c.dispose();
    expect(socket().methods()).toEqual(['initialize']);
    await flush();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('tries again when the settings refuse the URL', async () => {
    let refused = 0;
    const settings = fakeSettings({
      WebSocket: class {
        constructor() {
          refused++;
          throw new Error('outside the mount');
        }
      } as unknown as typeof WebSocket,
    });
    const c = connect('x', settings);
    await wait(1000);
    expect(refused).toBe(2);
    c.dispose();
  });

  it('ignores what isn’t a message', async () => {
    const c = connect();
    show(c, 'a\n');
    socket().start();
    for (const data of ['nonsense', '3', 'null', new ArrayBuffer(1)]) {
      socket().onmessage!({ data });
    }
  });

  it('keeps a server’s messages out of the console', async () => {
    connect();
    socket().start();
    await flush();
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    for (const method of ['window/logMessage', 'window/showMessage']) {
      for (const type of [1, 2, 3]) {
        socket().receive({ method, params: { type, message: 'boom' } });
      }
    }
    await flush();
    expect(log).not.toHaveBeenCalled();
    expect(error).not.toHaveBeenCalled();
    expect(console.warn).not.toHaveBeenCalled();
  });

  it('warns about a message the client can’t read, without throwing', async () => {
    connect();
    socket().start();
    await flush();
    // The client looks the method up in a plain object.
    expect(() => socket().receive({ method: '__proto__' })).not.toThrow();
    expect(console.warn).toHaveBeenCalledWith(
      'Couldn’t read a message from pyright:',
      expect.any(TypeError),
    );
  });
});

describe('the workspace folder', () => {
  const TAKES = {
    result: {
      capabilities: {
        textDocumentSync: 1,
        workspace: { workspaceFolders: { supported: true, changeNotifications: 'id' } },
      },
    },
  };
  const FOLDERS = 'workspace/didChangeWorkspaceFolders';
  const pkg = { uri: 'file:///v/a%20pkg', name: 'a pkg' };
  const other = { uri: 'file:///v/other', name: 'other' };
  const event = (added: object[], removed: object[]) => ({ event: { added, removed } });

  async function ready(answer: object = TAKES) {
    socket().start(answer);
    await flush();
  }

  it('is said to be taken by the client', () => {
    connect();
    socket().open();
    return flush().then(() =>
      expect(socket().of('initialize')[0]).toMatchObject({
        capabilities: { workspace: { workspaceFolders: true } },
      }),
    );
  });

  it('is named before the document opens, and again after a reconnect', async () => {
    const c = connect();
    c.setFolder(pkg.uri);
    show(c, 'a\n');
    await ready();
    const expected = ['initialize', 'initialized', FOLDERS, 'textDocument/didOpen'];
    expect(socket().methods()).toEqual(expected);
    expect(socket().of(FOLDERS)).toEqual([event([pkg], [])]);
    socket().close();
    await wait(RECONNECT_MS);
    await ready();
    expect(socket().methods()).toEqual(expected);
    expect(socket().of(FOLDERS)).toEqual([event([pkg], [])]);
  });

  it('names a change to an open document’s server, which the relay reopens', async () => {
    const c = connect();
    show(c, 'a\n');
    await ready();
    socket().sent = [];
    // With a change still waiting its turn.
    show(c, 'ab\n');
    c.setFolder(pkg.uri);
    await flush();
    expect(socket().methods()).toEqual(['textDocument/didChange', FOLDERS]);

    socket().sent = [];
    c.setFolder(other.uri);
    c.setFolder(other.uri);
    await flush();
    expect(socket().methods()).toEqual([FOLDERS]);
    expect(socket().of(FOLDERS)).toEqual([event([other], [pkg])]);

    socket().sent = [];
    c.setFolder(null);
    await flush();
    expect(socket().of(FOLDERS)).toEqual([event([], [other])]);
  });

  it('is named to a server with no document yet', async () => {
    const c = connect();
    await ready();
    c.setFolder(pkg.uri);
    await flush();
    expect(socket().methods()).toEqual(['initialize', 'initialized', FOLDERS]);
  });

  it.each([
    ['says nothing of folders', { result: { capabilities: { textDocumentSync: 1 } } }],
    [
      'takes no changes to them',
      { result: { capabilities: { workspace: { workspaceFolders: { supported: true } } } } },
    ],
    [
      'doesn’t support them',
      {
        result: {
          capabilities: { workspace: { workspaceFolders: { changeNotifications: true } } },
        },
      },
    ],
    ['has capabilities nobody knows', { error: { code: -32600, message: 'initialized' } }],
  ])('isn’t sent to a server that %s', async (_, answer) => {
    const c = connect();
    c.setFolder(pkg.uri);
    show(c, 'a\n');
    await ready(answer);
    expect(socket().of(FOLDERS)).toEqual([]);
    expect(socket().of('textDocument/didOpen')).toHaveLength(1);
  });

  it('is left to the relay to remove on dispose', async () => {
    const c = connect();
    c.setFolder(pkg.uri);
    show(c, 'a\n');
    await ready();
    const used = socket();
    c.closeDocument();
    c.dispose();
    await flush();
    expect(used.of(FOLDERS)).toEqual([event([pkg], [])]);
  });

  it('hides a document in turn with what was said before', async () => {
    const c = connect();
    show(c, 'a\n');
    await ready();
    socket().sent = [];
    show(c, 'ab\n');
    c.hide();
    await flush();
    expect(socket().methods()).toEqual(['textDocument/didChange', 'textDocument/didClose']);
    c.setFolder(pkg.uri);
    await flush();
    expect(socket().of('textDocument/didOpen')).toEqual([]);
  });
});

describe('files written outside the editor', () => {
  const WATCHED = 'workspace/didChangeWatchedFiles';

  it('are told to a ready server, as changed', async () => {
    const c = connect();
    socket().start();
    await flush();
    c.changedOnDisk(['file:///v/b.py']);
    await flush();
    expect(socket().of(WATCHED)).toEqual([{ changes: [{ uri: 'file:///v/b.py', type: 2 }] }]);
  });

  it('are not told when there are none', async () => {
    const c = connect();
    socket().start();
    await flush();
    c.changedOnDisk([]);
    await flush();
    expect(socket().of(WATCHED)).toEqual([]);
  });

  it('are not told to a server that isn’t ready', async () => {
    const c = connect();
    // No socket is open yet, so there is no client to tell.
    c.changedOnDisk(['file:///v/b.py']);
    socket().start();
    await flush();
    expect(socket().of(WATCHED)).toEqual([]);
  });
});
