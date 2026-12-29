/**
 * One document's connection to one language server, through `lsp/ws/{name}`.
 * It reconnects when the socket closes, with a new client each time. A
 * server's process is shared by every editor on it and ends when the last
 * socket closes, so neither `shutdown` nor `exit` is ever sent.
 */
import { LSPClient, type Transport } from '@codemirror/lsp-client';
import { URLExt } from '@jupyterlab/coreutils';
import type { ServerConnection } from '@jupyterlab/services';
import { parseJson } from '../parse-json';
import { NotebookWorkspace, decodedUri, sameUri } from './workspace';

/** How long a server gets to start: a cold pyright takes seconds. */
export const INITIALIZE_TIMEOUT_MS = 20_000;
export const RECONNECT_MS = 1000;
export const RECONNECT_MAX_MS = 30_000;
/** A connection that lasted this long was a good one: the backoff starts over. */
export const STABLE_MS = 10_000;

export interface ShownDocument<T> {
  uri: string;
  languageId: string;
  text: string;
  /** Handed back with the diagnostics about this text. */
  snapshot: T;
}

export interface ConnectionOptions<T> {
  name: string;
  settings: ServerConnection.ISettings;
  rootUri: string;
  /** The server's diagnostics about the text of `snapshot`, unchecked. */
  onDiagnostics(snapshot: T, diagnostics: unknown[]): void;
  /** The connection went: what it said no longer holds. */
  onClosed(): void;
}

export function socketUrl(settings: ServerConnection.ISettings, name: string): string {
  let url = URLExt.join(settings.wsUrl, 'lsp/ws', encodeURIComponent(name));
  // As JupyterLab's kernel sockets do.
  if (settings.appendToken && settings.token !== '') {
    url += `?token=${encodeURIComponent(settings.token)}`;
  }
  return url;
}

/** The part of the client's capabilities the connection rewrites. */
interface ClientCapabilities {
  textDocument?: {
    completion?: object;
    signatureHelp?: { signatureInformation?: { documentationFormat?: string[] } };
  };
}

/**
 * What the completers do with completion items (`features.ts`). They show
 * documentation as text and narrow their lists themselves. Edits elsewhere
 * are not asked for later: a server sends them with the item. Snippets are
 * taken: a file's editor fills them in, a cell inserts them cut at their
 * first field, and the HTML and CSS servers offer no completion without them.
 */
const COMPLETION = {
  contextSupport: true,
  completionItem: {
    snippetSupport: true,
    documentationFormat: ['plaintext'],
    insertReplaceSupport: true,
    deprecatedSupport: true,
    tagSupport: { valueSet: [1] },
    labelDetailsSupport: true,
    resolveSupport: { properties: ['documentation', 'detail'] },
  },
  completionList: { itemDefaults: ['editRange', 'insertTextFormat', 'data'] },
};

/** JSON-RPC's codes for a second `initialize`, which some servers refuse. */
const ALREADY_INITIALIZED = new Set([-32600, -32601]);

/** How a request ended: `none` when nothing came back. */
export type Reply =
  { kind: 'result'; result: unknown } | { kind: 'error'; code?: number; message: string } | null;

interface Session {
  socket: WebSocket;
  client?: LSPClient;
  workspace?: NotebookWorkspace;
  ready: boolean;
  since: number;
  /** The capabilities aren't known: a refusal was taken as initialized. */
  unknown?: boolean;
  /** Requests out, each to be told the connection went. */
  pending: Set<() => void>;
  /** The workspace folder this server was last told of. */
  folder: string | null;
  /** The `initialize` request's id, until it is answered. */
  initialize?: unknown;
  receive?: (message: string) => void;
}

/** Whether the server says it takes workspace folders, and changes to them. */
function takesFolders(session: Session): boolean {
  const capabilities = session.client!.serverCapabilities as {
    workspace?: { workspaceFolders?: { supported?: unknown; changeNotifications?: unknown } };
  } | null;
  const folders = capabilities?.workspace?.workspaceFolders;
  return folders?.supported === true && !!folders.changeNotifications;
}

export class LanguageServerConnection<T> {
  private session: Session | undefined;
  private shown: ShownDocument<T> | undefined;
  /** The workspace folder the server should have. */
  private folder: string | null = null;
  /** The server's last answer about the text shown. */
  private diagnostics: unknown[] | undefined;
  private delay = RECONNECT_MS;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private disposed = false;
  private settle: (() => void) | undefined;
  /** Until the first connection is ready, or is known not to be. */
  private first: Promise<void> | undefined = new Promise(resolve => (this.settle = resolve));

  constructor(private readonly options: ConnectionOptions<T>) {
    this.connect();
  }

  /** The text the server should have, sent now or once it is ready. */
  show(document: ShownDocument<T>): void {
    const before = this.shown;
    this.shown = document;
    if (before?.uri !== document.uri || before.text !== document.text) {
      this.diagnostics = undefined;
    } else if (this.diagnostics) {
      // The same text over other cells (one split in two): the server
      // won't say again.
      this.options.onDiagnostics(document.snapshot, this.diagnostics);
    }
    this.send();
  }

  /**
   * The project the document is in, as a workspace folder's URI, told to a
   * server that takes them before it reads the document. Only for a relay
   * that shares folders between clients (`lsp/status`'s `workspaceFolders`):
   * it reopens the documents around a change, and removes a client's folders
   * as its socket closes, so no removal is sent on `dispose`.
   */
  setFolder(uri: string | null): void {
    this.folder = uri;
    this.send();
  }

  /**
   * Files were written outside the editor. A server told of no watching
   * (pyright, for one) reads them again only when told.
   */
  changedOnDisk(uris: string[]): void {
    if (!this.session?.ready || !uris.length) return;
    this.session.client!.notification('workspace/didChangeWatchedFiles', {
      // 2: changed.
      changes: uris.map(uri => ({ uri, type: 2 })),
    });
  }

  /**
   * Close the document until `show` is next called. In turn with the other
   * notifications, for a connection that stays.
   */
  hide(): void {
    this.shown = undefined;
    this.diagnostics = undefined;
    const uri = this.session?.workspace?.drop();
    if (this.session?.ready && uri !== undefined) this.session.client!.didClose(uri);
  }

  /**
   * The document shown was saved: the server has its text first, then hears
   * of the save, unless it says it has no use for one.
   */
  saved(): void {
    const { session, shown } = this;
    if (!session?.ready || !shown) return;
    this.send();
    const sync = (session.client!.serverCapabilities as { textDocumentSync?: unknown } | null)
      ?.textDocumentSync;
    // A number says nothing of saves, and clients send them then.
    const save =
      typeof sync === 'object' && sync !== null ? (sync as { save?: unknown }).save : true;
    if (!save) return;
    const text = (save as { includeText?: unknown }).includeText ? shown.text : undefined;
    session.client!.notification('textDocument/didSave', {
      textDocument: { uri: shown.uri },
      ...(text === undefined ? {} : { text }),
    });
  }

  /**
   * Close the document, ahead of `dispose`. Sent at once: the client's own
   * notifications wait a turn, and the socket is gone by then.
   */
  closeDocument(): void {
    const session = this.session;
    this.shown = undefined;
    const uri = session?.workspace?.drop();
    if (!session?.ready || uri === undefined) return;
    if (session.socket.readyState !== session.socket.OPEN) return;
    session.socket.send(
      JSON.stringify({
        jsonrpc: '2.0',
        method: 'textDocument/didClose',
        params: { textDocument: { uri } },
      }),
    );
  }

  /** Settles once the first connection does; undefined after that. */
  get starting(): Promise<void> | undefined {
    return this.first;
  }

  /** The server has answered `initialize` and the socket is up. */
  get ready(): boolean {
    return !!this.session?.ready;
  }

  /**
   * Whether the server says it has `provider` (`hoverProvider` and such);
   * null when it couldn't say.
   */
  provides(provider: string): boolean | null {
    const session = this.session;
    if (!session?.ready) return false;
    if (session.unknown) return null;
    const capabilities = session.client!.serverCapabilities as Record<string, unknown> | null;
    return !!capabilities?.[provider];
  }

  /** The `provider` capability's own options, when the server sent any. */
  capability(provider: string): Record<string, unknown> {
    const capabilities = this.session?.client?.serverCapabilities as
      Record<string, unknown> | null | undefined;
    const value = capabilities?.[provider];
    return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {};
  }

  /**
   * Ask the server, after whatever it was last told to read. Null when the
   * connection isn't ready or goes, `signal` aborts or `timeout` passes;
   * the last two also tell the server to stop (`$/cancelRequest`).
   */
  request(method: string, params: object, timeout: number, signal?: AbortSignal): Promise<Reply> {
    const session = this.session;
    if (!session?.ready || signal?.aborted) return Promise.resolve(null);
    const client = session.client!;
    return new Promise(resolve => {
      let over = false;
      const done = (reply: Reply) => {
        if (over) return;
        over = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', cancel);
        session.pending.delete(lost);
        resolve(reply);
      };
      const lost = () => done(null);
      const cancel = () => {
        // After the request itself has gone, which waits its turn.
        client.initializing.then(
          () => client.cancelRequest(params),
          () => {
            // Safe to drop: the request never started, so there is nothing to stop.
          },
        );
        done(null);
      };
      const timer = setTimeout(cancel, timeout);
      signal?.addEventListener('abort', cancel, { once: true });
      session.pending.add(lost);
      client.request(method, params).then(
        result => done({ kind: 'result', result }),
        (e: unknown) => {
          const { code, message } = (e ?? {}) as { code?: unknown; message?: unknown };
          done({
            kind: 'error',
            ...(typeof code === 'number' ? { code } : {}),
            message: typeof message === 'string' ? message : String(e),
          });
        },
      );
    });
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    clearTimeout(this.timer);
    this.close();
    this.started();
  }

  private started(): void {
    this.first = undefined;
    this.settle?.();
  }

  private send(): void {
    const { session, shown } = this;
    if (!session?.ready) return;
    this.sendFolder(session);
    if (shown) session.workspace!.show(shown.uri, shown.languageId, shown.text);
  }

  /**
   * Change the server's folder. Ahead of the document `send` then opens,
   * since both go through the client's notifications, which keep their order.
   */
  private sendFolder(session: Session): void {
    const { folder } = this;
    if (session.folder === folder || !takesFolders(session)) return;
    const named = (uri: string | null) =>
      uri === null ? [] : [{ uri, name: decodedUri(uri).split('/').filter(Boolean).at(-1) ?? '/' }];
    const event = { added: named(folder), removed: named(session.folder) };
    session.folder = folder;
    session.client!.notification('workspace/didChangeWorkspaceFolders', { event });
  }

  private connect(): void {
    const { settings, name } = this.options;
    let socket: WebSocket;
    try {
      socket = new settings.WebSocket(socketUrl(settings, name));
    } catch (e) {
      // A URL outside a machine's mount, or one the browser won't open.
      console.warn(`Couldn’t connect to the language server ${name}:`, e);
      this.retry();
      return;
    }
    const session: Session = {
      socket,
      ready: false,
      since: 0,
      folder: null,
      pending: new Set(),
    };
    this.session = session;
    socket.onopen = () => this.start(session);
    socket.onmessage = event => this.receive(session, event.data);
    socket.onclose = () => this.lost(session);
  }

  private start(session: Session): void {
    const { socket } = session;
    const transport: Transport = {
      send: message => {
        const sent = parseJson(message) as
          | { id?: unknown; method?: unknown; params?: { capabilities?: ClientCapabilities } }
          | undefined;
        if (sent?.method === 'initialize') {
          session.initialize = sent.id;
          // The client's own extensions can't narrow a list: they merge
          // arrays into objects.
          const text = sent.params?.capabilities?.textDocument;
          if (text) {
            const signature = text.signatureHelp?.signatureInformation;
            if (signature) signature.documentationFormat = ['plaintext'];
            text.completion = COMPLETION;
            message = JSON.stringify(sent);
          }
        }
        if (socket.readyState === socket.OPEN) socket.send(message);
      },
      subscribe: handler => (session.receive = handler),
      unsubscribe: () => (session.receive = undefined),
    };
    const client = new LSPClient({
      rootUri: this.options.rootUri,
      // VS Code's HTML, CSS and JSON servers format only when asked this way.
      initializationOptions: { provideFormatter: true },
      timeout: INITIALIZE_TIMEOUT_MS,
      workspace: c => (session.workspace = new NotebookWorkspace(c)),
      // The client's own handler logs these to the console; a server's
      // messages are its own business. (Its dialog for `window/showMessage`
      // needs an editor's view, and the workspace has none.)
      notificationHandlers: {
        'window/logMessage': () => true,
        'textDocument/publishDiagnostics': (_, params) => {
          this.published(session, params);
          return true;
        },
      },
      extensions: [
        {
          clientCapabilities: {
            textDocument: {
              publishDiagnostics: { versionSupport: true },
              definition: { linkSupport: true },
              references: {},
              rename: { prepareSupport: true },
              rangeFormatting: {},
              synchronization: { didSave: true },
            },
            workspace: { workspaceEdit: { documentChanges: true }, workspaceFolders: true },
          },
        },
      ],
    });
    session.client = client;
    client.connect(transport);
    client.initializing.then(
      () => {
        if (this.session !== session) return;
        session.ready = true;
        session.since = Date.now();
        this.send();
        this.started();
      },
      (e: unknown) => {
        if (this.session !== session) return;
        // Answered, or given up on: nothing left to settle.
        session.initialize = undefined;
        console.warn(`The language server ${this.options.name} didn’t start:`, e);
        this.lost(session);
      },
    );
  }

  private receive(session: Session, data: unknown): void {
    if (this.session !== session || typeof data !== 'string') return;
    const message = parseJson(data) as
      { id?: unknown; method?: unknown; error?: { code?: unknown } } | null | undefined;
    if (typeof message !== 'object' || message === null) return;
    if (message.method === undefined && message.id === session.initialize) {
      session.initialize = undefined;
      // Ganymede initializes a shared server once and answers the rest
      // itself, but a connected machine can run the release before that,
      // which passes each one on: once another editor has initialized it,
      // ruff answers with an error, and is ready all the same.
      if (ALREADY_INITIALIZED.has(message.error?.code as number)) {
        session.unknown = true;
        session.receive?.(
          JSON.stringify({
            jsonrpc: '2.0',
            id: message.id,
            // Full text on each change, which every server takes.
            result: { capabilities: { textDocumentSync: 1 } },
          }),
        );
        return;
      }
    }
    try {
      session.receive?.(data);
    } catch (e) {
      console.warn(`Couldn’t read a message from ${this.options.name}:`, e);
    }
  }

  private published(session: Session, params: unknown): void {
    const { shown } = this;
    const { uri, version, diagnostics } = (params ?? {}) as Record<string, unknown>;
    if (this.session !== session || !shown || typeof uri !== 'string') return;
    if (!sameUri(uri, shown.uri) || !Array.isArray(diagnostics)) return;
    // About a text since replaced. Ganymede answers in this client's own
    // versions; an older one, as on a connected machine, numbers a document
    // several editors hold from the first's, which may run ahead of ours.
    const current = session.workspace?.version;
    if (typeof version === 'number' && current !== undefined && version < current) return;
    this.diagnostics = diagnostics as unknown[];
    this.options.onDiagnostics(shown.snapshot, this.diagnostics);
  }

  /** Close the socket, hearing no more from it. */
  private close(): void {
    const session = this.session;
    if (!session) return;
    this.session = undefined;
    const { socket } = session;
    socket.onmessage = socket.onclose = null;
    for (const lost of [...session.pending]) lost();
    // Answer a waiting `initialize`, so its timer goes.
    if (session.initialize !== undefined) {
      session.receive?.(
        JSON.stringify({
          jsonrpc: '2.0',
          id: session.initialize,
          error: { code: -32000, message: 'The connection closed.' },
        }),
      );
    }
    // Closing a socket still connecting is reported in the console.
    if (socket.readyState === socket.CONNECTING) socket.onopen = () => socket.close();
    else {
      socket.onopen = null;
      socket.close();
    }
  }

  private lost(session: Session): void {
    if (this.session !== session) return;
    if (session.ready && Date.now() - session.since >= STABLE_MS) this.delay = RECONNECT_MS;
    this.close();
    this.diagnostics = undefined;
    this.options.onClosed();
    this.retry();
  }

  private retry(): void {
    this.started();
    if (this.disposed) return;
    // Jitter, so editors whose sockets closed together don't all come back
    // at once.
    this.timer = setTimeout(() => this.connect(), this.delay * (0.5 + Math.random() / 2));
    this.delay = Math.min(this.delay * 2, RECONNECT_MAX_MS);
  }
}
