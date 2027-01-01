/**
 * One text file being edited (ganymede#1488): what was last read or saved,
 * whether it has unsaved edits, and whether the file changed on disk since.
 * The web counterpart of the apps' `EditorDocument.swift`, over the contents
 * API of whichever backend the page has: its own server, a remote one, a
 * connected machine's mount or the in-browser one. No React and no editor:
 * the view holds the text between loads and reports edits with `edited`.
 */
import type { Contents } from '@jupyterlab/services';
import type { Backend } from './backends';
import { megabytes, modelBytes } from './data-read';
import { downloadFile } from './download';
import { messageOf } from './problems';
import { notFound } from './rename';
import { isSaveUnconfirmed, SAVE_TIMEOUT_MS, status } from './saver';

/** Files over this are refused: the whole text is held, and saved whole. */
export const MAX_TEXT_FILE_BYTES = 10 * 1024 * 1024;

export type TextState = {
  path: string;
  loaded: boolean;
  dirty: boolean;
  /** Why the file could not be read or saved. */
  problem?: string;
  /** The file changed, or was deleted, on disk and the person has to choose. */
  conflict?: 'changed' | 'deleted';
  readOnly: boolean;
  saving: boolean;
};

type Read = { text: string; lastModified: string; writable: boolean };

/** As much of a backend as a file is read and written through. */
export type FileBackend = {
  config: Pick<Backend['config'], 'kind'>;
  services: { contents: Pick<Contents.IManager, 'get' | 'save'> };
};

const TOO_LARGE = (size: number) =>
  new Error(
    `This file is ${megabytes(size)}, over the ${megabytes(MAX_TEXT_FILE_BYTES)} the editor opens.`,
  );
const NOT_TEXT = 'This isn’t a UTF-8 text file, so it can’t be edited here.';

/** The file's text exactly as stored, or why it can't be edited. */
export async function readTextFile(backend: FileBackend, path: string): Promise<Read> {
  const { contents } = backend.services;
  const meta = await contents.get(path, { content: false });
  if (meta.type === 'directory') throw new Error('This is a folder, not a file.');
  // Refused before the content is asked for, where the server says the size.
  if (typeof meta.size === 'number' && meta.size > MAX_TEXT_FILE_BYTES) throw TOO_LARGE(meta.size);
  // A server is asked for the bytes: it refuses `text` for another encoding
  // with its own words. The in-browser backend gives what it stored, as asking
  // it for base64 garbles accents (data-read.ts).
  const model = await contents.get(path, {
    type: 'file',
    content: true,
    ...(backend.config.kind === 'ganymede' ? { format: 'base64' as const } : {}),
  });
  return {
    text: textOf(model),
    lastModified: model.last_modified,
    writable: model.writable !== false,
  };
}

function textOf(model: Contents.IModel): string {
  const content: unknown = model.content;
  if (model.format !== 'base64') {
    // The in-browser backend parses some JSON files as it stores them.
    const text = typeof content === 'string' ? content : JSON.stringify(content, null, 2);
    if (text.length > MAX_TEXT_FILE_BYTES) throw TOO_LARGE(text.length);
    return text;
  }
  const bytes = modelBytes(model);
  if (bytes.length > MAX_TEXT_FILE_BYTES) throw TOO_LARGE(bytes.length);
  try {
    // The byte order mark stays in the text: the editor puts it aside and back.
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch (e) {
    throw new Error(NOT_TEXT, { cause: e });
  }
}

export class Timeout extends Error {}

/**
 * Whether a save that failed with `e`, once sent, may still have reached the
 * disk: nothing answered, or a connected machine's server (502, 504) got no
 * answer to pass on. A refusal by the server itself is definite.
 */
export function saveUnsure(e: unknown): boolean {
  return e instanceof Timeout || isSaveUnconfirmed(e) || status(e) === 502;
}

/** `promise`, or a `Timeout` that says what the server didn't answer. */
export function within<T>(promise: Promise<T>, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Timeout(`The server didn’t answer ${what}.`)),
      SAVE_TIMEOUT_MS,
    );
  });
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
}

/** The file without its content; undefined when it is gone, not merely unmounted. */
export async function statFile(
  { contents }: FileBackend['services'],
  path: string,
): Promise<Contents.IModel | undefined> {
  try {
    return await within(contents.get(path, { content: false }), 'the save');
  } catch (e) {
    if (!notFound(e)) throw e;
    return undefined;
  }
}

/**
 * Writes a text file as the editor saves one. With `lastModified`, Ganymede
 * refuses (409) to save over a newer file; jupyter_server and the in-browser
 * backend ignore it, so look first (`statFile`).
 */
export function saveTextFile(
  { contents }: FileBackend['services'],
  path: string,
  content: string,
  lastModified?: string,
): Promise<Contents.IModel> {
  return contents.save(path, {
    type: 'file',
    format: 'text',
    content,
    ...(lastModified ? { last_modified: lastModified } : {}),
  });
}

export class TextDocument {
  /** Told a new version from disk, at once, so no keystroke lands on the old one. */
  onReplace?: (text: string) => void;
  /** Told of each save that reached the disk. */
  onSaved?: () => void;
  private state: TextState;
  private readonly listeners = new Set<() => void>();
  private source: () => string = () => '';
  private lastModified?: string;
  /** Bumped by each edit, to spot edits made while a save is in flight. */
  private edits = 0;
  /** What that was for the text last written, or that may have been. */
  private saved?: number;
  /** Bumped by each load, save and move, so a poll answered before one is ignored. */
  private changes = 0;
  private writes = 0;
  /** Reads, writes and moves run one at a time. */
  private queue: Promise<unknown> = Promise.resolve();
  private pending = 0;
  /** What `problem` came from, so Try Again repeats it. */
  private failedSave = false;
  /** A version on disk that couldn't be read: not fetched again. */
  private unreadable?: string;
  private discarded = false;

  constructor(
    private readonly backend: Backend,
    path: string,
  ) {
    this.state = {
      path,
      loaded: false,
      dirty: false,
      readOnly: false,
      saving: false,
    };
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  };

  snapshot = (): TextState => this.state;

  get path(): string {
    return this.state.path;
  }

  get name(): string {
    return this.path.split('/').pop() ?? this.path;
  }

  get dirty(): boolean {
    return this.state.dirty;
  }

  /**
   * What the last save came to. `unsure` when nothing says whether it reached
   * the disk: it wasn't answered in time, or the connection was lost.
   */
  lastSave: 'written' | 'unsure' | 'nothing' = 'nothing';

  /** As the notebook's controller has it; a timed-out save here stays `dirty`. */
  readonly saveUnconfirmed = false;

  text(): string {
    return this.source();
  }

  /** The view's text changed; `read` gives it when it is wanted. */
  edited(read: () => string): void {
    this.source = read;
    this.edits++;
    if (!this.discarded) this.set({ dirty: true });
  }

  /** Reads the file, replacing any edits. */
  load(): Promise<void> {
    return this.enqueue(() => this.read(false));
  }

  /** Repeats what failed: the save, or the read. */
  async retry(): Promise<void> {
    if (this.failedSave) await this.save();
    else await this.enqueue(() => this.read(true));
  }

  /**
   * Saves the edits after whatever is under way; false when they are still
   * unsaved (`problem` or `conflict` says why). Refuses when the file changed
   * on disk.
   */
  save(): Promise<boolean> {
    return this.enqueue(() => this.write(true));
  }

  /** Saves the edits over a file that changed on disk, or writes a deleted one again. */
  overwrite(): Promise<boolean> {
    return this.enqueue(() => this.write(false));
  }

  /**
   * Picks up a change on disk: reloads when there are no edits, else marks the
   * conflict for the person to settle.
   */
  async checkForChanges(): Promise<void> {
    const { loaded, conflict } = this.state;
    // A deleted file is still asked about: it may come back.
    if (!loaded || this.pending || conflict === 'changed' || this.discarded) return;
    const before = this.changes;
    let meta: Contents.IModel;
    try {
      meta = await this.backend.services.contents.get(this.path, { content: false });
    } catch {
      // Offline or gone: a save says why.
      return;
    }
    if (this.pending || this.changes !== before) return;
    if (conflict === 'deleted') {
      this.set({ conflict: 'changed' });
      return;
    }
    const readOnly = meta.writable === false;
    if (readOnly !== this.state.readOnly) this.set({ readOnly });
    const at = meta.last_modified;
    if (at === this.lastModified || at === this.unreadable) return;
    if (this.state.dirty) this.set({ conflict: 'changed' });
    else {
      // Typing may start while the file is read.
      await this.enqueue(() => this.read(true, at));
    }
  }

  /** The path after a rename or move made elsewhere; the edits stay. */
  relocate(path: string): void {
    if (path === this.path) return;
    this.changes++;
    this.set({ path });
  }

  /**
   * Moves the file with `move`: saves wait for it and then go to `path`, so
   * none recreates the old file mid-move.
   */
  move(path: string, move: () => Promise<unknown>): Promise<void> {
    return this.enqueue(async () => {
      // A server keeps the file's time, so a change nobody has seen still
      // shows. The in-browser backend stamps each file anew: its new time is
      // taken only when the file had not changed before the move.
      const restamps = this.backend.config.kind === 'browser';
      const seen = restamps && (await this.modifiedAt(this.path)) === this.lastModified;
      await move();
      if (seen) this.lastModified = (await this.modifiedAt(path)) ?? this.lastModified;
      this.relocate(path);
    });
  }

  private async modifiedAt(path: string): Promise<string | undefined> {
    try {
      return (await this.backend.services.contents.get(path, { content: false })).last_modified;
    } catch {
      // Not known: the next save looks, and asks if it has to.
      return undefined;
    }
  }

  /**
   * Closed without saving, or deleted: no save writes it again. The function it
   * returns undoes that, for when the delete failed.
   */
  discard(): () => void {
    const dirty = this.state.dirty;
    const edits = this.edits;
    this.discarded = true;
    this.set({ dirty: false });
    return () => {
      this.discarded = false;
      // What was typed while the delete was under way is unsaved too.
      this.set({ dirty: dirty || this.edits !== edits });
    };
  }

  download(): void {
    downloadFile(this.name, this.text(), 'text/plain;charset=utf-8');
  }

  private set(next: Partial<TextState>): void {
    const keys = Object.keys(next) as (keyof TextState)[];
    if (keys.every(k => this.state[k] === next[k])) return;
    this.state = { ...this.state, ...next };
    this.listeners.forEach(l => l());
  }

  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    this.pending++;
    const run = this.queue.then(task).finally(() => this.pending--);
    // The next task runs whether or not this one failed.
    this.queue = run.catch(() => {
      // The caller has `run` and its failure.
    });
    return run;
  }

  /**
   * With `keepingEdits`, edits made before the answer arrives win: the file is
   * marked as changed on disk instead. `seen` is the version a poll saw.
   */
  private async read(keepingEdits: boolean, seen?: string): Promise<void> {
    let file: Read;
    try {
      file = await within(readTextFile(this.backend, this.path), 'the read');
    } catch (e) {
      this.unreadable = seen;
      this.failedSave = false;
      this.set({ problem: notFound(e) ? 'The file no longer exists.' : messageOf(e) });
      return;
    }
    if (keepingEdits && this.state.dirty) {
      this.set({
        problem: undefined,
        ...(file.lastModified === this.lastModified ? {} : { conflict: 'changed' as const }),
      });
      return;
    }
    // First: if the editor fails to show the text, its next save must still
    // find the file changed, not write over it.
    this.onReplace?.(file.text);
    this.lastModified = file.lastModified;
    this.changes++;
    this.unreadable = undefined;
    this.source = () => file.text;
    this.set({
      loaded: true,
      dirty: false,
      conflict: undefined,
      problem: undefined,
      readOnly: !file.writable,
    });
  }

  private async write(checking: boolean): Promise<boolean> {
    if (!this.state.dirty) {
      // Discarded before this save's turn, not written by the one before it.
      if (this.saved !== this.edits) this.lastSave = 'nothing';
      return true;
    }
    if (this.state.readOnly) {
      this.failedSave = true;
      this.set({ problem: 'The file could not be saved: it is read-only.' });
      return false;
    }
    const { services } = this.backend;
    const path = this.path;
    const edits = this.edits;
    const content = this.text();
    const write = ++this.writes;
    this.lastSave = 'nothing';
    this.set({ saving: true });
    try {
      // A deleted file is written again only while it is still gone.
      const gone = !checking && this.state.conflict === 'deleted';
      if (checking || gone) {
        const current = await statFile(services, path);
        if (!current && checking) {
          this.set({ conflict: 'deleted', problem: undefined });
          return false;
        }
        if (current && (gone || current.last_modified !== this.lastModified)) {
          this.set({ conflict: 'changed', problem: undefined });
          return false;
        }
        // Deleted or closed while it looked: writing would bring it back.
        if (this.discarded) return true;
      }
      const request = saveTextFile(
        services,
        path,
        content,
        checking ? this.lastModified : undefined,
      );
      const done = (saved: Contents.IModel) => {
        this.lastModified = saved.last_modified;
        this.lastSave = 'written';
        this.saved = edits;
        this.changes++;
        this.set({
          conflict: undefined,
          problem: undefined,
          // Edits made while saving stay unsaved.
          ...(this.edits === edits ? { dirty: false } : {}),
        });
        this.onSaved?.();
      };
      try {
        done(await within(request, 'the save'));
      } catch (e) {
        if (saveUnsure(e)) {
          this.lastSave = 'unsure';
          this.saved = edits;
        }
        // A write that lands after all is our own, not a change on disk.
        if (e instanceof Timeout) {
          request.then(
            saved => {
              // Also once discarded: the delete may fail, and this is on disk.
              if (this.writes === write) done(saved);
            },
            () => {
              // The timeout is what was said.
            },
          );
        }
        throw e;
      }
      return !this.state.dirty;
    } catch (e) {
      if (status(e) === 409) this.set({ conflict: 'changed', problem: undefined });
      else {
        this.failedSave = true;
        this.set({ problem: `The file could not be saved: ${messageOf(e)}` });
      }
      return false;
    } finally {
      this.set({ saving: false });
    }
  }
}
