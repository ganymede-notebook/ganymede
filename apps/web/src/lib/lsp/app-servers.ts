/**
 * The way to a file's language servers from the Apple apps' editor page
 * (ganymede#1570). That page has no server: it asks the app, which knows the
 * address and token and answers only these questions, about the server the
 * page's own document is on. What a socket brings comes back through
 * `event`, in order.
 */
import type { ServerSource } from './file-load';
import type { Entry, ListFolder } from './project';
import type { RenamedFile } from './project-rename';
import type { LanguageSocket } from './socket';
import { parseStatus } from './status';

export type AppQuestion =
  /** The body of `GET lsp/status`. */
  | { ask: 'status' }
  /** The names and types in a folder, by contents path. */
  | { ask: 'list'; path: string }
  /** The text of a file, by contents path. */
  | { ask: 'read'; path: string }
  /** A file's contents model: with its content in base64, or without. */
  | { ask: 'model'; path: string; content: boolean }
  /** Ask the person about a rename; `true` lets each file but the page's own be written once. */
  | { ask: 'rename'; from: string; to: string; files: RenamedFile[] }
  /** Write a file the person agreed to, unless it is newer than `lastModified`. */
  | { ask: 'write'; path: string; text: string; lastModified: string }
  /** The rename is over, and with it what it may write. */
  | { ask: 'renamed' }
  /** Save the page's own file. */
  | { ask: 'save' }
  /** Open a socket to `lsp/ws/{server}`, to be called `id`. */
  | { ask: 'connect'; id: number; server: string }
  | { ask: 'send'; id: number; data: string }
  | { ask: 'close'; id: number };

/** Asks the app; rejected when it couldn't. */
export type AskApp = (question: AppQuestion) => Promise<unknown>;

export type SocketEvent =
  | { id: number; type: 'open' }
  | { id: number; type: 'message'; data: string }
  | { id: number; type: 'close' };

export interface AppServers {
  source: ServerSource;
  list: ListFolder;
  /** A file's text; rejected for one that can't be read as text. */
  read(path: string): Promise<string>;
  /** For a rename of several files (`app-rename.ts`). */
  ask: AskApp;
  /** The app says what happened to a socket. */
  event(event: SocketEvent): void;
}

const isEntry = (v: unknown): v is Entry =>
  typeof (v as Entry | null)?.name === 'string' && typeof (v as Entry).type === 'string';

export function createAppServers(ask: AskApp): AppServers {
  const sockets = new Map<number, AppSocket>();
  let last = 0;

  /** As much of a `WebSocket` as a connection uses. */
  class AppSocket implements LanguageSocket {
    readonly CONNECTING = 0;
    readonly OPEN = 1;
    readyState = 0;
    onopen: LanguageSocket['onopen'] = null;
    onmessage: LanguageSocket['onmessage'] = null;
    onclose: LanguageSocket['onclose'] = null;
    private readonly id = ++last;

    constructor(server: string) {
      sockets.set(this.id, this);
      ask({ ask: 'connect', id: this.id, server }).catch(() => this.closed());
    }

    send(data: string): void {
      // One that fails closes the socket, which the app tells.
      ask({ ask: 'send', id: this.id, data }).catch(() => this.closed());
    }

    close(): void {
      if (!sockets.has(this.id)) return;
      ask({ ask: 'close', id: this.id }).catch(() => {
        // Gone already, which is what was wanted.
      });
      this.closed();
    }

    opened(): void {
      this.readyState = this.OPEN;
      this.onopen?.();
    }

    closed(): void {
      if (!sockets.delete(this.id)) return;
      this.readyState = 3;
      this.onclose?.();
    }
  }

  return {
    source: {
      status: () => ask({ ask: 'status' }).then(parseStatus, () => null),
      open: name => new AppSocket(name),
    },
    list: async path => {
      const entries = await ask({ ask: 'list', path });
      return Array.isArray(entries) ? (entries as unknown[]).filter(isEntry) : [];
    },
    read: async path => {
      const text = await ask({ ask: 'read', path });
      if (typeof text !== 'string') throw new Error('The app gave no text.');
      return text;
    },
    ask,
    event(event) {
      const socket = sockets.get(event.id);
      if (event.type === 'open') socket?.opened();
      else if (event.type === 'close') socket?.closed();
      else socket?.onmessage?.({ data: event.data });
    },
  };
}
