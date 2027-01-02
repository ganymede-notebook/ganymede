/**
 * Worker-side preload for browser and in-app kernels (#678): wraps
 * `jupyter.sql` so files referenced in `jupyter.sql.load(name, path)` or
 * `jupyter.sql` / `jupyter.sql.query` queries, or in a `%%sql` cell, are
 * fetched from the page over a subshell comm and registered in DuckDB wasm
 * before running.
 *
 * It also runs `copy ... to` through a name DuckDB doesn't have yet, as
 * duckdb-wasm doesn't replace a file it holds (#1653). The connection object is
 * never changed: what is run on it directly is DuckDB's own.
 *
 * Self-contained with zero runtime dependencies outside the worker's own
 * `jupyter` namespace so Rollup bundles it as one standalone chunk.
 */
import { SQL_FILES_ANNOUNCE, SQL_FILES_CALLS, type SqlFilesReply } from './sql-files-protocol';

export interface PreloadCommMessage {
  data: { [key: string]: unknown };
  metadata: { [key: string]: unknown };
  buffers: Uint8Array[];
}

export interface PreloadCommSendOptions {
  metadata?: { [key: string]: unknown };
  buffers?: Uint8Array[];
}

export interface PreloadComm {
  readonly id: string;
  readonly targetName: string;
  readonly closed: boolean;
  send(data?: { [key: string]: unknown }, options?: PreloadCommSendOptions): void;
  close(data?: { [key: string]: unknown }, options?: PreloadCommSendOptions): void;
  onMsg(handler: (msg: PreloadCommMessage) => void | Promise<void>): void;
  onClose(handler: (msg: PreloadCommMessage) => void | Promise<void>): void;
}

export interface PreloadCommApi {
  open(
    targetName: string,
    data?: { [key: string]: unknown },
    options?: PreloadCommSendOptions,
  ): PreloadComm;
  registerTarget(
    targetName: string,
    handler: (comm: PreloadComm, msg: PreloadCommMessage) => void | Promise<void>,
  ): void;
}

export interface PreloadSql {
  (strings: TemplateStringsArray, ...values: unknown[]): Promise<unknown>;
  query(text: string, params?: unknown[]): Promise<unknown>;
  raw(text: string): unknown;
  load(name: string, source: unknown): Promise<void>;
  close(): Promise<void>;
  connection(): Promise<unknown>;
}

interface BindingsLike {
  registerFileBuffer?(name: string, buffer: Uint8Array): Promise<void> | void;
  globFiles?(path: string): Promise<{ fileName: string }[]>;
  copyFileToBuffer?(name: string): Promise<Uint8Array>;
  dropFile?(name: string): Promise<unknown>;
}

interface ConnectionLike {
  bindings?: BindingsLike;
  query?(text: string): Promise<unknown>;
}

export interface SqlPreloadJupyter {
  sql?: PreloadSql;
  comm?: PreloadCommApi;
  readonly signal?: AbortSignal;
}

export interface SqlPreloadContext {
  jupyter?: SqlPreloadJupyter;
}

/** One statement of a `%%sql` cell, as cdp-kernel passes it on. */
interface SqlStatement {
  strings: readonly string[];
  values: readonly unknown[];
}

/**
 * What cdp-kernel's cells call (`globalThis.__cdpk`). A `%%sql` cell runs
 * through `sqlCell`, not through `jupyter.sql`.
 */
export interface SqlCellHost {
  sqlCell?: (statements: readonly SqlStatement[]) => Promise<unknown>;
}

export interface InstallOptions {
  /** How long to wait for the frontend to open the calls comm, in ms. */
  timeoutMs?: number;
  /** Where `%%sql` cells run. */
  cells?: SqlCellHost;
}

const DEFAULT_TIMEOUT_MS = 3000;
const LOCAL_EXT = /\.(csv|tsv|json|parquet)$/i;
const SQL_DATA_EXT = /\.(csv|tsv|json|parquet)\b/i;
const SQL_COPY = /\bcopy\b/i;

/** One character of whitespace, and of a word. */
const SQL_SPACE = /\s/;
const SQL_WORD = /[\w$\u0080-\uffff]/;
/** The tag that opens and closes a `$tag$ ... $tag$` string. */
const SQL_DOLLAR = /\$(?:[A-Za-z_\u0080-\uffff][\w\u0080-\uffff]*)?\$/y;
/**
 * With one of these a `copy` runs as written: it writes several files or reports
 * their names, or (`use_tmp_file`) may write into a file the person registered.
 */
const COPY_AS_WRITTEN =
  /^"?(partition(_by)?|per_thread_output|file_size_bytes|row_groups_per_file|return_files|return_stats|use_tmp_file)"?$/i;
/** A bare or double-quoted name, as a part of `name.ext`. */
const SQL_NAME = /^([A-Za-z_\u0080-\uffff][\w$\u0080-\uffff]*|"(?:""|[^"])+")$/;

/** One database's files and turns. `close` starts another. */
interface Database {
  /** Files from the folder that DuckDB has. A `load` reads them again. */
  registered: Set<string>;
  /** Files a query wrote (`copy ... to 'a.csv'`). They are only in DuckDB: the folder's never replaces one. */
  written: Set<string>;
  /** The last of the registrations and copies, which take turns. */
  queue: Promise<unknown>;
  /** Settles when the copies sent so far have, while there are any. */
  copying: Promise<unknown> | null;
}

const newDatabase = (): Database => ({
  registered: new Set(),
  written: new Set(),
  queue: Promise.resolve(),
  copying: null,
});

const noop = () => {};

interface SqlToken {
  text: string;
  start: number;
}

/** The file a `copy` writes, and where its name is in the text. */
interface Copy {
  target: string;
  start: number;
  end: number;
}

/** Where a comment that starts at `i` ends: `i` if none starts there, -1 if it doesn't end. */
function commentEnd(sql: string, i: number): number {
  if (sql.startsWith('--', i)) {
    while (i < sql.length && sql[i] !== '\n' && sql[i] !== '\r') i++;
    return i;
  }
  if (!sql.startsWith('/*', i)) return i;
  // They nest.
  for (let depth = 0; i < sql.length; i++) {
    if (sql.startsWith('/*', i)) {
      depth++;
      i++;
    } else if (sql.startsWith('*/', i)) {
      i++;
      if (--depth === 0) return i + 1;
    }
  }
  return -1;
}

/** Where the token that starts at `i` ends, or -1 if it is a string or name that doesn't. */
function tokenEnd(sql: string, i: number): number {
  const escapes = (sql[i] === 'e' || sql[i] === 'E') && sql[i + 1] === "'";
  const open = escapes ? i + 1 : i;
  const quote = sql[open];
  if (quote === "'" || quote === '"') {
    for (let j = open + 1; j < sql.length; j++) {
      if (escapes && sql[j] === '\\') j++;
      else if (sql[j] === quote) {
        if (sql[j + 1] !== quote) return j + 1;
        j++;
      }
    }
    return -1;
  }
  SQL_DOLLAR.lastIndex = i;
  const tag = SQL_DOLLAR.exec(sql)?.[0];
  if (tag) {
    const close = sql.indexOf(tag, i + tag.length);
    return close < 0 ? -1 : close + tag.length;
  }
  let end = i + 1;
  if (SQL_WORD.test(sql[i]!)) while (end < sql.length && SQL_WORD.test(sql[end]!)) end++;
  return end;
}

/**
 * The tokens of `sql` when it is one statement that begins with `copy`, as
 * DuckDB reads it. Anything else gives null, at its first word where it can.
 */
function copyTokens(sql: string): SqlToken[] | null {
  const tokens: SqlToken[] = [];
  let ended = false;
  for (let i = 0; i < sql.length;) {
    if (SQL_SPACE.test(sql[i]!)) {
      i++;
      continue;
    }
    let end = commentEnd(sql, i);
    if (end === i) {
      end = tokenEnd(sql, i);
      const text = sql.slice(i, end);
      if (!tokens.length && text.toLowerCase() !== 'copy') return null;
      if (text === ';') ended = true;
      else if (ended) return null;
      else tokens.push({ text, start: i });
    }
    if (end < 0) return null;
    i = end;
  }
  return tokens;
}

/**
 * The file that `sql` copies to, when it is one `copy ... to` a file that we can
 * rewrite. `bound` gives the string bound to the `?` at a position, if one is.
 */
function copyTarget(sql: string, bound: (at: number) => string | undefined): Copy | undefined {
  const tokens = copyTokens(sql);
  const words = tokens?.map(t => t.text.toLowerCase()) ?? [];
  // `copy from database a to b` names no file.
  if (!tokens || words[1] === 'from') return undefined;
  let depth = 0;
  for (let i = 1; i < tokens.length - 1; i++) {
    if (words[i] === '(') depth++;
    else if (words[i] === ')') depth--;
    else if (depth === 0 && words[i] === 'to') {
      const { text, start } = tokens[i + 1]!;
      let target: string | undefined;
      let last = i + 1;
      if (text === '?') {
        target = bound(start);
      } else if (text[0] === "'") {
        target = text.slice(1, -1).replaceAll("''", "'");
      } else if (SQL_NAME.test(text) && !/^std(in|out)$/i.test(text)) {
        if (words[i + 2] === '.' && SQL_NAME.test(tokens[i + 3]?.text ?? '')) last = i + 3;
        target = [text, ...(last > i + 1 ? [tokens[last]!.text] : [])]
          .map(part => (part.startsWith('"') ? part.slice(1, -1).replaceAll('""', '"') : part))
          .join('.');
      } else {
        return undefined;
      }
      // Options in parentheses or after `with`. Anything else may be part of the target.
      const next = words[last + 1];
      if (next !== undefined && next !== '(' && next !== 'with') return undefined;
      // Not a URL, nor a name that DuckDB or `globFiles` reads as another.
      if (!target || /^[a-z][a-z0-9+.-]+:|^~|\\/i.test(target)) return undefined;
      if (words.slice(last + 1).some(w => COPY_AS_WRITTEN.test(w))) return undefined;
      return { target, start, end: tokens[last]!.start + tokens[last]!.text.length };
    }
  }
  return undefined;
}

/** Changes an error's message where it is, so that it stays what it was thrown as. */
function reword(err: unknown, change: (message: string) => string): void {
  if (!(err instanceof Error)) return;
  const { message, stack } = err;
  const next = change(message);
  // A DOMException's can't be set, and never names a file.
  if (next === message) return;
  err.message = next;
  if (stack) err.stack = stack.replace(message, () => next);
}

async function holds(bindings: BindingsLike, name: string): Promise<boolean> {
  // The name is taken as a pattern too, so others may come with it.
  return ((await bindings.globFiles?.(name)) ?? []).some(f => f.fileName === name);
}

/**
 * DuckDB keeps blocks of a file it has read, and reads them for new content of
 * that name too: a parquet file then fails or hangs. Off and on empties them.
 * With `lock_configuration` on it is left as it is: a refused `set` would abort
 * the person's open transaction, and lose its rows.
 */
async function resetCache(conn: ConnectionLike): Promise<void> {
  try {
    const rows = (await conn.query!(
      "select current_setting('enable_external_file_cache') as v, current_setting('lock_configuration') as locked",
    )) as {
      toArray?(): { v?: unknown; locked?: unknown }[];
    };
    const now = rows.toArray?.()[0];
    if (now?.v === false || now?.locked === true) return;
    await conn.query!('set enable_external_file_cache = false');
    await conn.query!('set enable_external_file_cache = true');
  } catch {
    // The person's statement still stands.
  }
}

/** Drops a copy's temporary file, if DuckDB has it. Never throws. */
async function discard(conn: ConnectionLike, name: string): Promise<void> {
  const bindings = conn.bindings!;
  try {
    if (!(await holds(bindings, name))) return;
    try {
      await bindings.dropFile!(name);
    } catch {
      // A canceled copy's file is in use until the connection's next query.
      await conn.query!('select 1');
      await bindings.dropFile!(name);
    }
  } catch {
    // It stays in DuckDB; the copy's own result is what the person gets.
  }
}

/** A statement with its `copy` writing to `temp`, to be given `target`'s name. */
interface Rewrite extends SqlStatement {
  target: string;
  temp: string;
}

function isLocalCandidate(path: string): boolean {
  if (!path) return false;
  if (/^[a-z][a-z0-9+.-]*:/i.test(path) || path.startsWith('/') || path.startsWith('~')) {
    return false;
  }
  if (/[*?[]/.test(path)) return false;
  return LOCAL_EXT.test(path);
}

function parseReply(msg: PreloadCommMessage): SqlFilesReply | null {
  const { data } = msg;
  if (typeof data.id !== 'number') return null;
  const names = Array.isArray(data.names)
    ? data.names.filter((n: unknown): n is string => typeof n === 'string')
    : undefined;
  return {
    id: data.id,
    names,
    skip: data.skip === true ? true : undefined,
    error: typeof data.error === 'string' ? data.error : undefined,
  };
}

function abortReason(signal: AbortSignal): unknown {
  return signal.reason !== undefined ? signal.reason : new DOMException('Aborted', 'AbortError');
}

export function installSqlFiles(jupyter: SqlPreloadJupyter, options: InstallOptions = {}): void {
  const origSql = jupyter.sql;
  const commApi = jupyter.comm;
  if (!origSql || !commApi) return;

  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  let db = newDatabase();
  let copies = 0;
  const rawFragments = new WeakMap<object, string>();

  let comm: PreloadComm | null = null;
  let nextId = 0;
  let waiting: { resolve: (c: PreloadComm | null) => void; reject: (err: unknown) => void } | null =
    null;
  let connecting: Promise<PreloadComm | null> | null = null;
  const pending = new Map<
    number,
    {
      resolve: (res: { reply: SqlFilesReply; buffers: Uint8Array[] }) => void;
      reject: (err: unknown) => void;
    }
  >();

  const failPending = (reason: string) => {
    for (const [id, entry] of pending) {
      pending.delete(id);
      entry.reject(new Error(reason));
    }
  };

  const accept = (incoming: PreloadComm) => {
    if (comm && !comm.closed && comm !== incoming) comm.close();
    comm = incoming;
    incoming.onMsg(msg => {
      const reply = parseReply(msg);
      if (!reply) return;
      const entry = pending.get(reply.id);
      if (!entry) return;
      pending.delete(reply.id);
      entry.resolve({ reply, buffers: msg.buffers });
    });
    incoming.onClose(() => {
      if (comm === incoming) {
        comm = null;
        failPending('File channel closed');
      }
    });
    if (waiting) {
      const w = waiting;
      waiting = null;
      w.resolve(incoming);
    }
  };

  commApi.registerTarget(SQL_FILES_CALLS, incoming => accept(incoming));

  const announce = async (): Promise<PreloadComm | null> => {
    if (comm && !comm.closed) return comm;
    const announced = commApi.open(SQL_FILES_ANNOUNCE, { protocol: 1 });
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const opened = await new Promise<PreloadComm | null>((resolve, reject) => {
        waiting = { resolve, reject };
        timer = setTimeout(() => {
          if (waiting) {
            waiting = null;
            resolve(null);
          }
        }, timeoutMs);
      });
      return opened;
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      waiting = null;
      if (!announced.closed) announced.close();
    }
  };

  const ensureChannel = async (signal?: AbortSignal): Promise<PreloadComm | null> => {
    if (signal?.aborted) throw abortReason(signal);
    if (comm && !comm.closed) return comm;
    connecting ??= announce().finally(() => {
      connecting = null;
    });
    if (!signal) return connecting;
    return await new Promise<PreloadComm | null>((resolve, reject) => {
      const onAbort = () => {
        signal.removeEventListener('abort', onAbort);
        reject(abortReason(signal));
      };
      signal.addEventListener('abort', onAbort, { once: true });
      connecting!.then(
        c => {
          signal.removeEventListener('abort', onAbort);
          resolve(c);
        },
        err => {
          signal.removeEventListener('abort', onAbort);
          reject(err instanceof Error ? err : new Error(String(err)));
        },
      );
    });
  };

  const request = async (
    payload: { op: 'read'; path: string } | { op: 'sql'; sql: string; loaded: string[] },
  ): Promise<{ reply: SqlFilesReply; buffers: Uint8Array[] } | null> => {
    const signal = jupyter.signal;
    const channel = await ensureChannel(signal);
    if (!channel) return null;
    if (signal?.aborted) throw abortReason(signal);

    const id = ++nextId;
    return await new Promise<{ reply: SqlFilesReply; buffers: Uint8Array[] }>((resolve, reject) => {
      const cleanup = () => signal?.removeEventListener('abort', onAbort);
      const onAbort = () => {
        pending.delete(id);
        cleanup();
        reject(abortReason(signal!));
      };
      pending.set(id, {
        resolve: res => {
          cleanup();
          resolve(res);
        },
        reject: err => {
          cleanup();
          reject(err);
        },
      });
      if (signal) signal.addEventListener('abort', onAbort, { once: true });
      try {
        channel.send({ ...payload, id });
      } catch (err) {
        pending.delete(id);
        cleanup();
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  };

  /**
   * Registrations and copies, one at a time: a name is checked and then written,
   * and another in between would take the file for a query's own (#1657). One
   * that `close` leaves unsettled holds up only its own database's.
   */
  const inTurn = <T>(run: () => Promise<T>): Promise<T> => {
    const turns = db;
    const result = turns.queue.then(run);
    turns.queue = result.catch(noop);
    return result;
  };

  const registerBuffers = async (
    names: readonly string[],
    buffers: readonly Uint8Array[],
  ): Promise<void> => {
    if (names.length === 0) return;
    // The database's that `conn` is on: after a `close`, nothing more is registered.
    const files = db;
    const conn = (await origSql.connection()) as ConnectionLike | null | undefined;
    const bindings = conn?.bindings;
    const register = bindings?.registerFileBuffer;
    if (!bindings || typeof register !== 'function') return;
    const { registered, written } = files;
    let again = false;
    for (let i = 0; i < names.length; i++) {
      const name = names[i];
      const bytes = buffers[i];
      if (!name || !bytes || written.has(name)) continue;
      if (!registered.has(name) && (await holds(bindings, name))) {
        written.add(name);
        continue;
      }
      if (db !== files) return;
      // registerFileBuffer transfers the underlying ArrayBuffer to DuckDB's worker.
      const owned =
        bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength
          ? bytes
          : bytes.slice();
      await register.call(bindings, name, owned);
      // Read before, maybe, and changed in the folder since.
      again ||= registered.has(name);
      registered.add(name);
    }
    if (again && db === files) await resetCache(conn);
  };

  const ensureFiles = async (
    payload: { op: 'read'; path: string } | { op: 'sql'; sql: string; loaded: string[] },
  ): Promise<void> => {
    const res = await request(payload);
    if (!res) return;
    const { reply, buffers } = res;
    if (reply.error) throw new Error(reply.error);
    if (reply.skip || !reply.names?.length) return;
    const names = reply.names;
    await inTurn(() => registerBuffers(names, buffers));
  };

  const filesFor = (sql: string): Promise<void> | null =>
    SQL_DATA_EXT.test(sql)
      ? ensureFiles({ op: 'sql', sql, loaded: [...db.registered, ...db.written] })
      : null;

  /** `files`, and any copy sent before: a statement doesn't get ahead of one. */
  const after = (files: Promise<unknown> | null): Promise<unknown> | null => {
    const { copying } = db;
    if (!copying) return files;
    return files ? Promise.all([files, copying]) : copying;
  };

  /**
   * `run`, once the files are there. The running cell's signal is read before
   * the wait, which can be long (DuckDB's first load): a cell stopped while it
   * waits must not run its query later, in another cell's time.
   */
  const withFiles = async <T>(files: Promise<unknown>, run: () => Promise<T>): Promise<T> => {
    const signal = jupyter.signal;
    if (signal && !signal.aborted) {
      let stopped!: () => void;
      const stop = new Promise<void>(resolve => (stopped = resolve));
      signal.addEventListener('abort', stopped, { once: true });
      try {
        await Promise.race([files, stop]);
      } finally {
        signal.removeEventListener('abort', stopped);
      }
    } else if (!signal) {
      await files;
    }
    if (signal?.aborted) {
      files.catch(() => {
        // The cell was stopped, which is what it says: its files no longer matter.
      });
      throw abortReason(signal);
    }
    return run();
  };

  const sqlTextFor = (strings: readonly string[], values: readonly unknown[]): string => {
    let out = strings[0] ?? '';
    for (let i = 0; i < values.length; i++) {
      const v = values[i];
      const raw = v && typeof v === 'object' ? rawFragments.get(v) : undefined;
      out += raw ?? '?';
      out += strings[i + 1] ?? '';
    }
    return out;
  };

  /**
   * The statement with its `copy` writing to a temporary name, if it is one we
   * rewrite: the name is in one of `strings`, or is a value of its own.
   */
  const rewrite = (strings: readonly string[], values: readonly unknown[]): Rewrite | undefined => {
    const text = sqlTextFor(strings, values);
    if (!SQL_COPY.test(text)) return undefined;
    // Where each bound value's `?` is in the text, and each string.
    const bound = new Map<number, number>();
    const starts: number[] = [];
    let at = 0;
    strings.forEach((part, i) => {
      starts.push(at);
      at += (part ?? '').length;
      if (i < values.length) {
        const value = values[i];
        const raw = value && typeof value === 'object' ? rawFragments.get(value) : undefined;
        if (raw === undefined) bound.set(at, i);
        at += (raw ?? '?').length;
      }
    });
    const valueAt = (position: number): string | undefined => {
      const value = values[bound.get(position) ?? -1];
      return typeof value === 'string' ? value : undefined;
    };
    const copy = copyTarget(text, valueAt);
    if (!copy) return undefined;
    const { target, start, end } = copy;
    const slash = target.lastIndexOf('/') + 1;
    // The target's ending says the format, so the temporary name keeps it.
    const temp = `${target.slice(0, slash)}__ganymede_copy_${++copies}_${target.slice(slash)}`;
    const index = starts.findIndex(
      (from, i) => start >= from && end <= from + (strings[i] ?? '').length,
    );
    if (index < 0) {
      // A value of its own, bound in place of the name.
      const value = bound.get(start);
      if (value === undefined || end !== start + 1) return undefined;
      return { target, temp, strings, values: values.map((v, i) => (i === value ? temp : v)) };
    }
    const from = starts[index]!;
    const part = strings[index]!;
    const replaced = [...strings];
    replaced[index] =
      `${part.slice(0, start - from)}'${temp.replaceAll("'", "''")}'${part.slice(end - from)}`;
    return { target, temp, strings: Object.assign(replaced, { raw: replaced }), values };
  };

  /**
   * One rewritten `copy`, in its turn: `run` it, then give the temporary file's
   * bytes the target's name. duckdb-wasm writes a `copy` over a file it holds
   * under another name and then loses it, and leaves what a failed `copy` wrote
   * (#1653).
   */
  const runCopy = (
    { target, temp }: Rewrite,
    signal: AbortSignal | undefined,
    run: () => Promise<unknown>,
  ): Promise<unknown> =>
    inTurn(async () => {
      if (signal?.aborted) throw abortReason(signal);
      const files = db;
      // Asked for just before `run`, so both are on one database.
      const opening = origSql.connection() as Promise<ConnectionLike>;
      opening.catch(noop);
      try {
        const result = await run();
        const conn = await opening;
        const bindings = conn.bindings!;
        // No file: `write_empty_file false` and no rows, so the target stays.
        if (await holds(bindings, temp)) {
          const bytes = await bindings.copyFileToBuffer!(temp);
          if (db === files) {
            await bindings.registerFileBuffer!(target, bytes);
            files.written.add(target);
            files.registered.delete(target);
            if (db === files) await resetCache(conn);
          }
        }
        return result;
      } catch (err) {
        // The person never named the temporary file.
        reword(err, message => message.replaceAll(temp, target));
        throw err;
      } finally {
        const conn = await opening.catch(noop);
        if (conn && db === files) await discard(conn, temp);
      }
    });

  /**
   * `run`, which copies, once its `files` are there and the copies sent before it
   * are done. What is sent from now on waits for it.
   */
  const asCopy = (
    files: Promise<unknown> | null,
    run: () => Promise<unknown>,
  ): Promise<unknown> => {
    const at = db;
    const earlier = at.copying;
    const wait = after(files);
    const result = wait ? withFiles(wait, run) : run();
    const done: Promise<unknown> = Promise.allSettled([earlier, result]).then(() => {
      if (at.copying === done) at.copying = null;
    });
    at.copying = done;
    return result;
  };

  /** A tagged or a `query` statement, through `run`. */
  const statement = (
    strings: readonly string[],
    values: readonly unknown[],
    run: (to: SqlStatement) => Promise<unknown>,
  ): Promise<unknown> => {
    const files = filesFor(sqlTextFor(strings, values));
    const copy = rewrite(strings, values);
    if (copy) {
      const signal = jupyter.signal;
      return asCopy(files, () => runCopy(copy, signal, () => run(copy)));
    }
    const wait = after(files);
    const plain = () => run({ strings, values });
    return wait ? withFiles(wait, plain) : plain();
  };

  const wrapped = ((strings: TemplateStringsArray, ...values: unknown[]): Promise<unknown> => {
    if (!Array.isArray(strings) || !Array.isArray(strings.raw)) {
      return origSql(strings, ...values);
    }
    return statement(strings, values, to =>
      origSql(to.strings as TemplateStringsArray, ...to.values),
    );
  }) as PreloadSql;

  wrapped.query = (text: string, params?: unknown[]): Promise<unknown> => {
    if (typeof text !== 'string') return origSql.query(text, params);
    // Its `?` are the text's own: `params` stay as they are.
    return statement([text], [], to => origSql.query(to.strings[0]!, params));
  };

  wrapped.raw = (text: string): unknown => {
    const frag = origSql.raw(text);
    if (frag && typeof frag === 'object') rawFragments.set(frag, String(text));
    return frag;
  };

  wrapped.load = async (name: string, source: unknown): Promise<void> => {
    const local =
      typeof name === 'string' &&
      name !== '' &&
      typeof source === 'string' &&
      isLocalCandidate(source);
    const wait = after(local ? ensureFiles({ op: 'read', path: source }) : null);
    if (wait) return withFiles(wait, () => origSql.load(name, source));
    await origSql.load(name, source);
  };

  wrapped.close = async (): Promise<void> => {
    // At once: what is sent before this settles is already for the next database.
    const closing = origSql.close();
    db = newDatabase();
    await closing;
  };

  wrapped.connection = () => origSql.connection();

  jupyter.sql = wrapped;

  const cells = options.cells;
  const runCell = cells?.sqlCell;
  if (cells && runCell) {
    cells.sqlCell = statements => {
      const files = filesFor(statements.map(s => sqlTextFor(s.strings, s.values)).join(';\n'));
      const rewrites = statements.map(s => rewrite(s.strings, s.values));
      if (!rewrites.some(Boolean)) {
        const wait = after(files);
        return wait ? withFiles(wait, () => runCell(statements)) : runCell(statements);
      }
      // One at a time, so that each copy can be finished before what follows it.
      const signal = jupyter.signal;
      return asCopy(files, async () => {
        let result: unknown;
        for (const [i, statement] of statements.entries()) {
          if (signal?.aborted) throw abortReason(signal);
          const copy = rewrites[i];
          const run = () =>
            runCell([copy ? { strings: copy.strings, values: copy.values } : statement]);
          try {
            result = await (copy ? runCopy(copy, signal, run) : run());
          } catch (err) {
            // As cdp-kernel says which statement of a cell failed.
            if (statements.length > 1 && !signal?.aborted) {
              reword(err, message => `statement ${i + 1} of ${statements.length}: ${message}`);
            }
            throw err;
          }
        }
        if (signal?.aborted) throw abortReason(signal);
        return result;
      });
    };
  }
}

export default function preload({ jupyter }: SqlPreloadContext): void {
  const { __cdpk: cells } = globalThis as { __cdpk?: SqlCellHost };
  if (jupyter) installSqlFiles(jupyter, { cells });
}
