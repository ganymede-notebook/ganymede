/**
 * The way to a language server's messages: a `WebSocket` to the page's own
 * server (`page-servers.ts`), or one the Apple apps hold for their editor page (`app-servers.ts`).
 */
/** What a connection uses of a `WebSocket`. */
export interface LanguageSocket {
  readonly CONNECTING: number;
  readonly OPEN: number;
  readonly readyState: number;
  onopen: (() => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onclose: (() => void) | null;
  send(data: string): void;
  close(): void;
}

/** Opens a socket to the language server `name`; it may throw. */
export type OpenSocket = (name: string) => LanguageSocket;
