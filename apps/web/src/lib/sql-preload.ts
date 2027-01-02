/**
 * Worker-side preload for browser and in-app kernels (#678): wraps
 * `jupyter.sql` so files referenced in `jupyter.sql.load(name, path)` or
 * `jupyter.sql` / `jupyter.sql.query` queries, or in a `%%sql` cell, are
 * fetched from the page over a subshell comm and registered in DuckDB wasm
 * before running.
 *
 * It also runs `copy ... to` through a name DuckDB doesn't have yet, as
 * duckdb-wasm doesn't replace a file it holds (#1653).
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

/** DuckDB's `send` and `query`. */
type Run = (text: string, ...rest: unknown[]) => Promise<unknown>;

interface ConnectionLike {
  bindings?: BindingsLike;
  send?: Run;
  query?: Run;
  prepare?: Run;
  cancelSent?(): Promise<unknown>;
}

/** What `prepare` gives. */
interface PreparedLike {
  query?: Run;
  send?: Run;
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

/** Comments, strings, quoted names, words and single characters, as DuckDB reads them. */
const SQL_TOKEN =
  /(\s+|--[^\n]*|\/\*[\s\S]*?(?:\*\/|$))|([eE]'(?:\\[\s\S]|''|[^'\\])*'?|'(?:''|[^'])*'?|"(?:""|[^"])*"?|(\$(?:[\p{L}_][\p{L}\p{N}_]*)?\$)[\s\S]*?(?:\3|$))|([\p{L}\p{N}_$]+)|([\s\S])/gu;
/** With one of these, a `copy` writes several files or reports their names: it runs as written. */
const COPY_AS_WRITTEN =
  /^"?(partition(_by)?|per_thread_output|file_size_bytes|row_groups_per_file|return_files|return_stats)"?$/i;
/** What may follow a `copy`'s target: its options, in either of DuckDB's syntaxes. */
const COPY_OPTIONS = /^(\(|with|binary|oids|freeze|delimiter|null|csv|header|quote|escape|force)$/i;
/** A bare or double-quoted name, as a part of `name.ext`. */
const SQL_NAME = /^([\p{L}_][\p{L}\p{N}_$]*|"(?:""|[^"])+")$/u;

/** One database's files and turns. `close` starts another. */
interface Database {
  /** Files from the folder that DuckDB has. A `load` reads them again. */
  registered: Set<string>;
  /** Files a query wrote (`copy ... to 'a.csv'`). They are only in DuckDB: the folder's never replaces one. */
  written: Set<string>;
  /** Temporary files of `copy` that DuckDB wouldn't drop yet (a canceled one's). */
  leftovers: Set<string>;
  /** The last of the registrations and copies. */
  queue: Promise<unknown>;
}

const newDatabase = (): Database => ({
  registered: new Set(),
  written: new Set(),
  leftovers: new Set(),
  queue: Promise.resolve(),
});

interface SqlToken {
  text: string;
  start: number;
}

/** One statement of a text, and the file it copies to, if it is a `copy ... to` a file. */
interface Statement {
  text: string;
  copy?: { target: string; start: number; end: number };
}

/** The file a `copy` statement writes, and where its name is in the statement. */
function copyTarget(tokens: readonly SqlToken[]): Statement['copy'] {
  const words = tokens.map(t => t.text.toLowerCase());
  // `copy from database a to b` names no file.
  if (words[0] !== 'copy' || words[1] === 'from') return undefined;
  let depth = 0;
  for (let i = 1; i < tokens.length - 1; i++) {
    if (words[i] === '(') depth++;
    else if (words[i] === ')') depth--;
    else if (depth === 0 && words[i] === 'to') {
      const { text, start } = tokens[i + 1]!;
      let target: string;
      let last = i + 1;
      if (text.length > 1 && text[0] === "'" && text.endsWith("'")) {
        target = text.slice(1, -1).replaceAll("''", "'");
      } else if (SQL_NAME.test(text) && !/^std(in|out)$/i.test(text)) {
        if (words[i + 2] === '.' && SQL_NAME.test(tokens[i + 3]?.text ?? '')) last = i + 3;
        target = [text, ...(last > i + 1 ? [tokens[last]!.text] : [])]
          .map(part => (part.startsWith('"') ? part.slice(1, -1).replaceAll('""', '"') : part))
          .join('.');
      } else {
        return undefined;
      }
      const next = tokens[last + 1]?.text;
      if (next !== undefined && !COPY_OPTIONS.test(next)) return undefined;
      // Not a URL, nor a name that DuckDB or `globFiles` reads as another.
      if (!target || /^[a-z][a-z0-9+.-]+:|^~|\\/i.test(target)) return undefined;
      if (words.slice(last + 1).some(w => COPY_AS_WRITTEN.test(w))) return undefined;
      return { target, start, end: tokens[last]!.start + tokens[last]!.text.length };
    }
  }
  return undefined;
}

/** The statements of `sql`, or null when none of them copies to a file. */
function copyStatements(sql: string): Statement[] | null {
  if (!SQL_COPY.test(sql)) return null;
  const statements: Statement[] = [];
  let tokens: SqlToken[] = [];
  let from = 0;
  const end = (to: number) => {
    if (tokens.length) {
      const inner = tokens.map(t => ({ text: t.text, start: t.start - from }));
      statements.push({ text: sql.slice(from, to), copy: copyTarget(inner) });
    }
    tokens = [];
    from = to + 1;
  };
  for (const match of sql.matchAll(SQL_TOKEN)) {
    if (match[1] !== undefined) continue;
    if (match[0] === ';') end(match.index);
    else tokens.push({ text: match[0], start: match.index });
  }
  end(sql.length);
  return statements.some(s => s.copy) ? statements : null;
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
  const rawFragments = new WeakMap<object, string>();
  const wrappedConnections = new WeakSet<ConnectionLike>();
  /**
   * Connections to empty DuckDB's file cache on: 'stale' after a file's content
   * was replaced, 'off' while we still have to turn the cache back on.
   */
  const cache = new WeakMap<ConnectionLike, 'stale' | 'off'>();
  const replaced = (conn: ConnectionLike) => {
    if (!cache.has(conn)) cache.set(conn, 'stale');
  };
  let copies = 0;
  let cancels = 0;

  /**
   * Registrations and copies, one at a time: a name is checked and then written,
   * and another in between would take the file for a query's own (#1657). One
   * that `close` leaves unsettled holds up only its own database's.
   */
  const inTurn = <T>(run: () => Promise<T>): Promise<T> => {
    const turns = db;
    const result = turns.queue.then(run);
    turns.queue = result.catch(() => {
      // The caller of this turn has the error; the next one still runs.
    });
    return result;
  };

  const holds = async (bindings: BindingsLike, name: string): Promise<boolean> =>
    ((await bindings.globFiles?.(name)) ?? []).some(f => f.fileName === name);

  /** Drops a temporary file if DuckDB has it. Never throws: the copy's own result stands. */
  const discard = async (
    bindings: BindingsLike,
    name: string,
    { leftovers }: Database,
  ): Promise<void> => {
    try {
      if (await holds(bindings, name)) await bindings.dropFile!(name);
      leftovers.delete(name);
    } catch {
      // DuckDB still has it open. The next statement tries again.
      leftovers.add(name);
    }
  };

  /**
   * A `copy` that writes to a temporary name, then gives its bytes the target's.
   * duckdb-wasm writes a `copy` over a file it holds under another name and then
   * loses it, and leaves what a failed `copy` wrote (#1653).
   */
  const runCopy = async (
    conn: ConnectionLike,
    bindings: BindingsLike,
    run: Run,
    { text, copy }: Statement,
    rest: unknown[],
    files: Database,
  ): Promise<unknown> => {
    const { target, start, end } = copy!;
    const slash = target.lastIndexOf('/') + 1;
    // The target's ending says the format, so the temporary name keeps it.
    const temp = `${target.slice(0, slash)}__ganymede_copy_${++copies}_${target.slice(slash)}`;
    const quoted = `'${temp.replaceAll("'", "''")}'`;
    try {
      let result: unknown;
      try {
        result = await run(text.slice(0, start) + quoted + text.slice(end), ...rest);
      } catch (err) {
        if (!(err instanceof Error) || !err.message.includes(temp)) throw err;
        // The person never named the temporary file.
        throw new Error(err.message.replaceAll(temp, target), { cause: err });
      }
      // No file: `write_empty_file false` and no rows, so the target stays.
      if (await holds(bindings, temp)) {
        await bindings.registerFileBuffer!(target, await bindings.copyFileToBuffer!(temp));
        replaced(conn);
        files.written.add(target);
      }
      return result;
    } finally {
      await discard(bindings, temp, files);
    }
  };

  /**
   * DuckDB keeps blocks of a file it has read, and reads them for new content of
   * that name too: a parquet file then fails or hangs. Off and on empties them.
   * Before the next statement, not after the one that replaced the file: a query
   * here would end that one's streamed result. Never throws: where DuckDB
   * refuses (`lock_configuration`), the person's statement still runs.
   */
  const forgetCached = async (conn: ConnectionLike, query: Run): Promise<void> => {
    const state = cache.get(conn);
    if (!state) return;
    try {
      if (state === 'stale') {
        const rows = (await query("select current_setting('enable_external_file_cache') as v")) as {
          toArray?(): { v?: unknown }[];
        };
        if (rows.toArray?.()[0]?.v === false) {
          cache.delete(conn);
          return;
        }
        await query('set enable_external_file_cache = false');
        cache.set(conn, 'off');
      }
      await query('set enable_external_file_cache = true');
      cache.delete(conn);
    } catch {
      // A cache we turned off stays 'off', to be tried again. A DuckDB that
      // won't turn it off, or has no such setting, is left alone.
      if (cache.get(conn) === 'stale') cache.delete(conn);
    }
  };

  /**
   * What is due before a statement: dropping what a canceled copy left, and
   * emptying the file cache. A cancel since `before` stops the statement.
   */
  const ready = async (
    conn: ConnectionLike,
    query: Run,
    before: number,
    files: Database,
  ): Promise<void> => {
    if (files.leftovers.size) {
      // DuckDB holds a canceled copy's file until the connection's next query.
      await query('select 1').catch(() => {
        // Only there to let go of the file; the drop below may still work.
      });
      for (const name of files.leftovers) await discard(conn.bindings!, name, files);
    }
    await forgetCached(conn, query);
    if (cancels !== before) throw new DOMException('The query was interrupted', 'AbortError');
  };

  /** `run`, after what is due. With nothing due, no extra call. */
  const behind =
    (conn: ConnectionLike, run: Run, query: Run): Run =>
    async (...args) => {
      if (db.leftovers.size || cache.has(conn)) await ready(conn, query, cancels, db);
      return run(...args);
    };

  /** `run` (DuckDB's `send` or `query`), with each `copy ... to` made to replace its file. */
  const copying = (conn: ConnectionLike, run: Run, query: Run, drain: boolean): Run => {
    const plain = behind(conn, run, query);
    return async (text, ...rest) => {
      const bindings = conn.bindings;
      const statements =
        typeof text === 'string' &&
        bindings?.globFiles &&
        bindings.registerFileBuffer &&
        bindings.copyFileToBuffer &&
        bindings.dropFile
          ? copyStatements(text)
          : null;
      if (!statements) return plain(text, ...rest);
      // A cancel while this waits its turn has no query to stop yet.
      const before = cancels;
      // Read now: after a `close`, these statements have no say in the next database.
      const files = db;
      return inTurn(async () => {
        let result: unknown;
        for (const [i, statement] of statements.entries()) {
          await ready(conn, query, before, files);
          result = statement.copy
            ? await runCopy(conn, bindings!, run, statement, rest, files)
            : await run(statement.text, ...rest);
          // A streamed result fails only when read, and the next statement ends it.
          if (drain && i < statements.length - 1) {
            const reader = (result as AsyncIterable<unknown>)[Symbol.asyncIterator]();
            while (!(await reader.next()).done);
          }
        }
        return result;
      });
    };
  };

  /** DuckDB's connection, with its `copy` fixed. The same object, changed once. */
  const connection = async (): Promise<unknown> => {
    const conn = (await origSql.connection()) as ConnectionLike | null | undefined;
    if (conn && !wrappedConnections.has(conn)) {
      wrappedConnections.add(conn);
      const { send, query, prepare, cancelSent } = conn;
      if (query) {
        const plain = query.bind(conn);
        if (send) conn.send = copying(conn, send.bind(conn), plain, true);
        conn.query = copying(conn, plain, plain, false);
        if (prepare) {
          // A prepared statement reads the cache too, when made and when run.
          const make = behind(conn, prepare.bind(conn), plain);
          conn.prepare = async (...args) => {
            const statement = (await make(...args)) as PreparedLike;
            for (const key of ['query', 'send'] as const) {
              const run = statement[key]?.bind(statement);
              if (run) statement[key] = behind(conn, run, plain);
            }
            return statement;
          };
        }
      }
      if (cancelSent) {
        conn.cancelSent = () => {
          cancels++;
          return cancelSent.call(conn);
        };
      }
    }
    return conn;
  };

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

  const registerBuffers = async (
    names: readonly string[],
    buffers: readonly Uint8Array[],
  ): Promise<void> => {
    if (names.length === 0) return;
    const conn = (await connection()) as ConnectionLike | null | undefined;
    const bindings = conn?.bindings;
    const register = bindings?.registerFileBuffer;
    if (!bindings || typeof register !== 'function') return;
    // The database's that `conn` is on, whatever `close` does from here.
    const { registered, written } = db;
    for (let i = 0; i < names.length; i++) {
      const name = names[i];
      const bytes = buffers[i];
      if (!name || !bytes || written.has(name)) continue;
      if (!registered.has(name) && (await holds(bindings, name))) {
        written.add(name);
        continue;
      }
      // registerFileBuffer transfers the underlying ArrayBuffer to DuckDB's worker.
      const owned =
        bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength
          ? bytes
          : bytes.slice();
      await register.call(bindings, name, owned);
      // Read before, maybe, and changed in the folder since.
      if (registered.has(name)) replaced(conn);
      registered.add(name);
    }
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

  /** What a query's text needs before it runs: its files, and `copy` fixed. */
  const prepare = (sql: string): Promise<unknown> | null => {
    const files = SQL_DATA_EXT.test(sql)
      ? ensureFiles({ op: 'sql', sql, loaded: [...db.registered, ...db.written] })
      : null;
    if (!SQL_COPY.test(sql)) return files;
    return files ? files.then(connection) : connection();
  };

  /**
   * `run`, once `files` are there. The running cell's signal is read before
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

  const wrapped = ((strings: TemplateStringsArray, ...values: unknown[]): Promise<unknown> => {
    if (!Array.isArray(strings) || !Array.isArray(strings.raw)) {
      return origSql(strings, ...values);
    }
    const files = prepare(sqlTextFor(strings, values));
    if (!files) return origSql(strings, ...values);
    return withFiles(files, () => origSql(strings, ...values));
  }) as PreloadSql;

  wrapped.query = (text: string, params?: unknown[]): Promise<unknown> => {
    const files = typeof text === 'string' ? prepare(text) : null;
    if (!files) return origSql.query(text, params);
    return withFiles(files, () => origSql.query(text, params));
  };

  wrapped.raw = (text: string): unknown => {
    const frag = origSql.raw(text);
    if (frag && typeof frag === 'object') rawFragments.set(frag, String(text));
    return frag;
  };

  wrapped.load = async (name: string, source: unknown): Promise<void> => {
    if (
      typeof name === 'string' &&
      name !== '' &&
      typeof source === 'string' &&
      isLocalCandidate(source)
    ) {
      return withFiles(ensureFiles({ op: 'read', path: source }), () => origSql.load(name, source));
    }
    await origSql.load(name, source);
  };

  wrapped.close = async (): Promise<void> => {
    try {
      await origSql.close();
    } finally {
      db = newDatabase();
    }
  };

  wrapped.connection = connection;

  jupyter.sql = wrapped;

  const cells = options.cells;
  const runCell = cells?.sqlCell;
  if (cells && runCell) {
    cells.sqlCell = async statements => {
      const text = statements.map(s => sqlTextFor(s.strings, s.values)).join(';\n');
      const files = prepare(text);
      if (!files) return runCell(statements);
      return withFiles(files, () => runCell(statements));
    };
  }
}

export default function preload({ jupyter }: SqlPreloadContext): void {
  const { __cdpk: cells } = globalThis as { __cdpk?: SqlCellHost };
  if (jupyter) installSqlFiles(jupyter, { cells });
}
