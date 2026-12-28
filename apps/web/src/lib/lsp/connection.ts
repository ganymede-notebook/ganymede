/**
 * A notebook's connection to one language server, through `lsp/ws/{name}`.
 * It reconnects when the socket closes, with a new client each time. A
 * server's process is shared by every editor on it and ends when the last
 * socket closes, so neither `shutdown` nor `exit` is ever sent.
 */
import { LSPClient, type Transport } from '@codemirror/lsp-client';
import { URLExt } from '@jupyterlab/coreutils';
import type { ServerConnection } from '@jupyterlab/services';
import { parseJson } from '../parse-json';
import { NotebookWorkspace, sameUri } from './workspace';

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

/** JSON-RPC's codes for a second `initialize`, which some servers refuse. */
const ALREADY_INITIALIZED = new Set([-32600, -32601]);

interface Session {
  socket: WebSocket;
  client?: LSPClient;
  workspace?: NotebookWorkspace;
  ready: boolean;
  since: number;
  /** The `initialize` request's id, until it is answered. */
  initialize?: unknown;
  receive?: (message: string) => void;
}

export class LanguageServerConnection<T> {
  private session: Session | undefined;
  private shown: ShownDocument<T> | undefined;
  /** The server's last answer about the text shown. */
  private diagnostics: unknown[] | undefined;
  private delay = RECONNECT_MS;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private disposed = false;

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

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    clearTimeout(this.timer);
    this.close();
  }

  private send(): void {
    const { session, shown } = this;
    if (session?.ready && shown) {
      session.workspace!.show(shown.uri, shown.languageId, shown.text);
    }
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
    const session: Session = { socket, ready: false, since: 0 };
    this.session = session;
    socket.onopen = () => this.start(session);
    socket.onmessage = event => this.receive(session, event.data);
    socket.onclose = () => this.lost(session);
  }

  private start(session: Session): void {
    const { socket } = session;
    const transport: Transport = {
      send: message => {
        const sent = parseJson(message) as { id?: unknown; method?: unknown } | undefined;
        if (sent?.method === 'initialize') session.initialize = sent.id;
        if (socket.readyState === socket.OPEN) socket.send(message);
      },
      subscribe: handler => (session.receive = handler),
      unsubscribe: () => (session.receive = undefined),
    };
    const client = new LSPClient({
      rootUri: this.options.rootUri,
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
        { clientCapabilities: { textDocument: { publishDiagnostics: { versionSupport: true } } } },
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
    if (this.disposed) return;
    // Jitter, so editors whose sockets closed together don't all come back
    // at once.
    this.timer = setTimeout(() => this.connect(), this.delay * (0.5 + Math.random() / 2));
    this.delay = Math.min(this.delay * 2, RECONNECT_MAX_MS);
  }
}
