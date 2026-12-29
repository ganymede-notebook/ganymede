/**
 * Stand-in sockets for `lsp/ws/{name}`: what the client sends is kept, and
 * the test answers as the server would.
 */
import { ServerConnection } from '@jupyterlab/services';

export interface Message {
  id?: number;
  method?: string;
  params?: Record<string, never>;
  error?: unknown;
}

export class FakeSocket {
  static all: FakeSocket[] = [];
  readonly CONNECTING = 0;
  readonly OPEN = 1;
  readonly CLOSED = 3;
  readyState = 0;
  sent: Message[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onclose: (() => void) | null = null;

  constructor(readonly url: string) {
    FakeSocket.all.push(this);
  }

  /** The newest socket to the server `name`. */
  static of(name: string): FakeSocket {
    return FakeSocket.all.filter(s => s.url.includes(`/lsp/ws/${name}`)).at(-1)!;
  }

  send(data: string): void {
    if (this.readyState !== this.OPEN) throw new Error('not open');
    this.sent.push(JSON.parse(data) as Message);
  }

  close(): void {
    if (this.readyState === this.CLOSED) return;
    this.readyState = this.CLOSED;
    this.onclose?.();
  }

  open(): void {
    this.readyState = this.OPEN;
    this.onopen?.();
  }

  receive(message: object): void {
    this.onmessage?.({ data: JSON.stringify({ jsonrpc: '2.0', ...message }) });
  }

  /** Open the socket and answer `initialize`. */
  start(answer: object = { result: { capabilities: { textDocumentSync: 2 } } }): void {
    this.open();
    this.receive({ id: this.sent[0]!.id, ...answer });
  }

  methods(): (string | undefined)[] {
    return this.sent.map(m => m.method);
  }

  /** The params of each message of `method`. */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- each test reads its own method's params
  of(method: string): any[] {
    return this.sent.filter(m => m.method === method).map(m => m.params);
  }

  /** The requests of `method`, with their ids. */
  asked(method: string): Message[] {
    return this.sent.filter(m => m.method === method && m.id !== undefined);
  }

  /** Answer the latest request of `method`. */
  answer(method: string, result: unknown): void {
    this.receive({ id: this.asked(method).at(-1)!.id, result });
  }

  fail(method: string, message: string, code = -32000): void {
    this.receive({ id: this.asked(method).at(-1)!.id, error: { code, message } });
  }

  publish(uri: string, version: number | undefined, diagnostics: unknown[]): void {
    this.receive({
      method: 'textDocument/publishDiagnostics',
      params: { uri, version, diagnostics },
    });
  }
}

export const fakeSettings = (options: Partial<ServerConnection.ISettings> = {}) =>
  ServerConnection.makeSettings({
    baseUrl: 'http://test.invalid/',
    wsUrl: 'ws://test.invalid/',
    token: 't k&n',
    appendToken: true,
    WebSocket: FakeSocket as unknown as typeof WebSocket,
    ...options,
  });

/** A server with these language servers, as `lsp/status` says, on stand-in sockets. */
export const statusSettings = (servers: { name: string; languages: string[] }[]) =>
  fakeSettings({
    fetch: () =>
      Promise.resolve(
        new Response(
          JSON.stringify({
            rootUri: 'file:///root',
            virtualDocumentsUri: 'file:///root/.virtual_documents',
            specs: Object.fromEntries(servers.map(s => [s.name, { languages: s.languages }])),
          }),
        ),
      ),
  });

/** A diagnostic as a server sends it. */
export const diagnostic = (
  line: number,
  from: number,
  to: number,
  message = 'wrong',
  extra: object = {},
) => ({
  range: { start: { line, character: from }, end: { line, character: to } },
  message,
  ...extra,
});
