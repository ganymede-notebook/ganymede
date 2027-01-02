import { describe, expect, it, vi } from 'vitest';
import { SQL_FILES_ANNOUNCE, SQL_FILES_CALLS } from './sql-files-protocol';
import {
  installSqlFiles,
  type PreloadComm,
  type PreloadCommApi,
  type PreloadCommMessage,
  type PreloadCommSendOptions,
  type PreloadSql,
  type SqlCellHost,
  type SqlPreloadJupyter,
} from './sql-preload';

function fakeSql() {
  const registered: { name: string; bytes: Uint8Array }[] = [];
  const ranQueries: { text: string; params: unknown[] }[] = [];
  const loads: { name: string; source: unknown }[] = [];
  let closes = 0;

  const rawMarker = Symbol('raw');
  const rawValues = new WeakMap<object, string>();

  const sqlFn = (async (strings: TemplateStringsArray, ...values: unknown[]) => {
    let text = strings[0] ?? '';
    const params: unknown[] = [];
    for (let i = 0; i < values.length; i++) {
      const v = values[i];
      if (v && typeof v === 'object' && rawValues.has(v)) {
        text += rawValues.get(v)!;
      } else {
        text += '?';
        params.push(v);
      }
      text += strings[i + 1] ?? '';
    }
    ranQueries.push({ text, params });
    return {};
  }) as unknown as PreloadSql;

  sqlFn.query = vi.fn(async (text: string, params: unknown[] = []) => {
    ranQueries.push({ text, params });
    return {};
  });
  sqlFn.raw = (text: string) => {
    const frag = { [rawMarker]: text };
    rawValues.set(frag, text);
    return frag;
  };
  sqlFn.load = vi.fn(async (name: string, source: unknown) => {
    loads.push({ name, source });
  });
  sqlFn.close = vi.fn(async () => {
    closes++;
  });
  sqlFn.connection = vi.fn(async () => ({
    bindings: {
      registerFileBuffer: vi.fn(async (name: string, bytes: Uint8Array) => {
        // Store a copy before simulating buffer detachment like DuckDB wasm postMessage.
        registered.push({ name, bytes: bytes.slice() });
      }),
    },
  }));

  return {
    sql: sqlFn,
    registered,
    ranQueries,
    loads,
    get closes() {
      return closes;
    },
  };
}

interface PairedFrontend {
  sendFromFrontend: (data: Record<string, unknown>, buffers?: Uint8Array[]) => void;
  closeFromFrontend: () => void;
}

function fakeComms(onAnnounce?: (comm: PreloadComm, frontend: PairedFrontend) => void) {
  const targets = new Map<
    string,
    (comm: PreloadComm, msg: PreloadCommMessage) => void | Promise<void>
  >();
  const announcements: { target: string; data: Record<string, unknown> }[] = [];
  const sentToFrontend: { data: Record<string, unknown>; options?: PreloadCommSendOptions }[] = [];

  const acceptFromFrontend = (targetName: string): PairedFrontend => {
    let msgHandler: ((m: PreloadCommMessage) => void | Promise<void>) | undefined;
    let closeHandler: ((m: PreloadCommMessage) => void | Promise<void>) | undefined;
    let closed = false;
    const kernelEnd: PreloadComm = {
      id: `comm-${Math.random()}`,
      targetName,
      get closed() {
        return closed;
      },
      send(data = {}, options) {
        if (!closed) sentToFrontend.push({ data, options });
      },
      close() {
        closed = true;
      },
      onMsg(handler) {
        msgHandler = handler;
      },
      onClose(handler) {
        closeHandler = handler;
      },
    };
    void targets.get(targetName)?.(kernelEnd, { data: {}, metadata: {}, buffers: [] });
    return {
      sendFromFrontend(data, buffers = []) {
        void msgHandler?.({ data, metadata: {}, buffers });
      },
      closeFromFrontend() {
        closed = true;
        void closeHandler?.({ data: {}, metadata: {}, buffers: [] });
      },
    };
  };

  const api: PreloadCommApi = {
    open(targetName, data = {}) {
      announcements.push({ target: targetName, data });
      let closed = false;
      const announceComm: PreloadComm = {
        id: 'announce',
        targetName,
        get closed() {
          return closed;
        },
        send() {},
        close() {
          closed = true;
        },
        onMsg() {},
        onClose() {},
      };
      if (targetName === SQL_FILES_ANNOUNCE && onAnnounce) {
        queueMicrotask(() => onAnnounce(announceComm, acceptFromFrontend(SQL_FILES_CALLS)));
      }
      return announceComm;
    },
    registerTarget(targetName, handler) {
      targets.set(targetName, handler);
    },
  };

  return { api, announcements, sentToFrontend };
}

describe('installSqlFiles preload', () => {
  it('announces on sql.load for a local file, registers owned bytes, and forwards load', async () => {
    const fake = fakeSql();
    const csv = new TextEncoder().encode('moon,km\nIo,1821\n');
    // Slice out of a larger buffer to verify exact offset copying.
    const backing = new Uint8Array(csv.length + 10);
    backing.set(csv, 4);
    const sliced = backing.subarray(4, 4 + csv.length);

    let channel: PairedFrontend | undefined;
    const comms = fakeComms((_announce, fe) => {
      channel = fe;
    });
    const jupyter: SqlPreloadJupyter = { sql: fake.sql, comm: comms.api };
    installSqlFiles(jupyter);

    const pending = jupyter.sql!.load('moons', 'Moons & "More".csv');
    await vi.waitFor(() => expect(comms.sentToFrontend).toHaveLength(1));
    const req = comms.sentToFrontend[0].data;
    expect(req).toMatchObject({ op: 'read', path: 'Moons & "More".csv' });
    channel!.sendFromFrontend({ id: req.id, names: ['Moons & "More".csv'] }, [sliced]);
    await pending;

    expect(fake.registered).toHaveLength(1);
    expect(fake.registered[0].name).toBe('Moons & "More".csv');
    expect(new TextDecoder().decode(fake.registered[0].bytes)).toBe('moon,km\nIo,1821\n');
    expect(fake.loads).toEqual([{ name: 'moons', source: 'Moons & "More".csv' }]);

    // Re-running sql.load re-reads fresh bytes using the existing calls comm (no second announce).
    const second = jupyter.sql!.load('moons', 'Moons & "More".csv');
    await vi.waitFor(() => expect(comms.sentToFrontend).toHaveLength(2));
    expect(comms.announcements).toHaveLength(1);
    const req2 = comms.sentToFrontend[1].data;
    channel!.sendFromFrontend({ id: req2.id, names: ['Moons & "More".csv'] }, [
      new TextEncoder().encode('moon,km\nEuropa,1560\n'),
    ]);
    await second;
    expect(new TextDecoder().decode(fake.registered[1].bytes)).toBe('moon,km\nEuropa,1560\n');
  });

  it('skips comm for row arrays, URLs, absolute/glob paths, and queries without files', async () => {
    const fake = fakeSql();
    const comms = fakeComms();
    const jupyter: SqlPreloadJupyter = { sql: fake.sql, comm: comms.api };
    installSqlFiles(jupyter);

    await jupyter.sql!.load('moons', [{ moon: 'Io' }]);
    await jupyter.sql!.load('remote', 'https://example.com/moons.csv');
    await jupyter.sql!.load('abs', '/tmp/moons.csv');
    await jupyter.sql!.load('glob', 'data/*.csv');
    await jupyter.sql!`select ${1} as one`;
    await jupyter.sql!.query('select 2 as two');

    expect(comms.announcements).toHaveLength(0);
    expect(fake.loads).toHaveLength(4);
    expect(fake.ranQueries).toHaveLength(2);
  });

  it('fetches files referenced in jupyter.sql, sql.raw, and sql.query, caching until sql.close', async () => {
    const fake = fakeSql();
    let channel: PairedFrontend | undefined;
    const comms = fakeComms((_announce, fe) => {
      channel = fe;
    });
    const jupyter: SqlPreloadJupyter = { sql: fake.sql, comm: comms.api };
    installSqlFiles(jupyter);

    const q1 = jupyter.sql!`select * from 'a.csv'`;
    await vi.waitFor(() => expect(comms.sentToFrontend).toHaveLength(1));
    expect(comms.sentToFrontend[0].data).toMatchObject({
      op: 'sql',
      sql: "select * from 'a.csv'",
      loaded: [],
    });
    channel!.sendFromFrontend({ id: comms.sentToFrontend[0].data.id, names: ['a.csv'] }, [
      new TextEncoder().encode('x\n1\n'),
    ]);
    await q1;

    // A second query passes loaded: ['a.csv'].
    const pathLit = "'b.parquet'";
    const q2 = jupyter.sql!`select * from ${jupyter.sql!.raw(pathLit)} join 'a.csv' using (x)`;
    await vi.waitFor(() => expect(comms.sentToFrontend).toHaveLength(2));
    expect(comms.sentToFrontend[1].data).toMatchObject({
      op: 'sql',
      sql: "select * from 'b.parquet' join 'a.csv' using (x)",
      loaded: ['a.csv'],
    });
    channel!.sendFromFrontend({ id: comms.sentToFrontend[1].data.id, names: ['b.parquet'] }, [
      new TextEncoder().encode('PAR1'),
    ]);
    await q2;

    // Closing DuckDB resets the cache so 'a.csv' must be re-registered on next query.
    await jupyter.sql!.close();
    const q3 = jupyter.sql!.query("select * from 'a.csv'");
    await vi.waitFor(() => expect(comms.sentToFrontend).toHaveLength(3));
    expect(comms.sentToFrontend[2].data).toMatchObject({ op: 'sql', loaded: [] });
    channel!.sendFromFrontend({ id: comms.sentToFrontend[2].data.id, skip: true });
    await q3;
  });

  it('fetches the files a %%sql cell reads, in any of its statements, before it runs', async () => {
    const fake = fakeSql();
    let channel: PairedFrontend | undefined;
    const comms = fakeComms((_announce, fe) => {
      channel = fe;
    });
    const jupyter: SqlPreloadJupyter = { sql: fake.sql, comm: comms.api };
    const ran = vi.fn(async (_statements: unknown) => 'rows');
    const cells = { sqlCell: ran as (statements: readonly unknown[]) => Promise<unknown> };
    installSqlFiles(jupyter, { cells });

    // A cell that names no file goes straight on.
    await cells.sqlCell([{ strings: ['select ', ''], values: [1] }]);
    expect(comms.announcements).toHaveLength(0);
    expect(ran).toHaveBeenCalledTimes(1);

    const statements = [
      { strings: ['create table t as select 1'], values: [] },
      { strings: ["select * from 'a.csv' where x > ", ''], values: ["'b.csv'"] },
    ];
    const cell = cells.sqlCell(statements);
    await vi.waitFor(() => expect(comms.sentToFrontend).toHaveLength(1));
    // A value is a parameter: it names no file.
    expect(comms.sentToFrontend[0].data).toMatchObject({
      op: 'sql',
      sql: "create table t as select 1;\nselect * from 'a.csv' where x > ?",
    });
    expect(ran).toHaveBeenCalledTimes(1);
    channel!.sendFromFrontend({ id: comms.sentToFrontend[0].data.id, names: ['a.csv'] }, [
      new TextEncoder().encode('x\n1\n'),
    ]);
    expect(await cell).toBe('rows');
    expect(fake.registered.map(r => r.name)).toEqual(['a.csv']);
    expect(ran).toHaveBeenLastCalledWith(statements);

    // Run again, it asks for what DuckDB doesn't have yet.
    const again = cells.sqlCell(statements);
    await vi.waitFor(() => expect(comms.sentToFrontend).toHaveLength(2));
    expect(comms.sentToFrontend[1].data).toMatchObject({ loaded: ['a.csv'] });
    channel!.sendFromFrontend({ id: comms.sentToFrontend[1].data.id, skip: true });
    await again;
  });

  it('never runs a query stopped while DuckDB loads', async () => {
    const fake = fakeSql();
    const comms = fakeComms((_announce, fe) => {
      channel = fe;
    });
    let channel: PairedFrontend | undefined;
    let loaded!: () => void;
    fake.sql.connection = vi.fn(async () => {
      await new Promise<void>(resolve => (loaded = resolve));
      return { bindings: { registerFileBuffer: vi.fn() } };
    });
    const ran = vi.fn(async (_statements: unknown) => undefined);
    const cells = { sqlCell: ran as (statements: readonly unknown[]) => Promise<unknown> };
    const jupyter: { -readonly [K in keyof SqlPreloadJupyter]: SqlPreloadJupyter[K] } = {
      sql: fake.sql,
      comm: comms.api,
    };
    installSqlFiles(jupyter, { cells });

    const starts = [
      () => cells.sqlCell([{ strings: ["select * from 'a.csv'"], values: [] }]),
      () => jupyter.sql!`select * from 'a.csv'`,
      () => jupyter.sql!.query("select * from 'a.csv'"),
      () => jupyter.sql!.load('a', 'a.csv'),
    ];
    for (const [i, start] of starts.entries()) {
      const stop = new AbortController();
      jupyter.signal = stop.signal;
      const query = start();
      await vi.waitFor(() => expect(comms.sentToFrontend).toHaveLength(i + 1));
      channel!.sendFromFrontend({ id: comms.sentToFrontend[i].data.id, names: ['a.csv'] }, [
        new TextEncoder().encode('x\n1\n'),
      ]);
      await vi.waitFor(() => expect(fake.sql.connection).toHaveBeenCalledTimes(i + 1));
      stop.abort(new Error('stopped'));
      // Another cell runs by now, with a signal of its own.
      jupyter.signal = new AbortController().signal;
      await expect(query).rejects.toThrow('stopped');
      loaded();
      await new Promise(resolve => setTimeout(resolve, 0));
      await jupyter.sql!.close();
    }
    expect(ran).not.toHaveBeenCalled();
    expect(fake.ranQueries).toEqual([]);
    expect(fake.loads).toEqual([]);
  });

  it('keeps a file a query wrote over the one in the folder', async () => {
    const fake = fakeSql();
    let channel: PairedFrontend | undefined;
    const comms = fakeComms((_announce, fe) => {
      channel = fe;
    });
    const registerFileBuffer = vi.fn();
    fake.sql.connection = vi.fn(async () => ({
      bindings: {
        registerFileBuffer,
        globFiles: async (path: string) => (path === 'out.csv' ? [{ fileName: 'out.csv' }] : []),
      },
    }));
    const jupyter: SqlPreloadJupyter = { sql: fake.sql, comm: comms.api };
    installSqlFiles(jupyter);

    const query = jupyter.sql!`select * from 'out.csv', 'in.csv'`;
    await vi.waitFor(() => expect(comms.sentToFrontend).toHaveLength(1));
    channel!.sendFromFrontend(
      { id: comms.sentToFrontend[0].data.id, names: ['out.csv', 'in.csv'] },
      [new TextEncoder().encode('old'), new TextEncoder().encode('x\n1\n')],
    );
    await query;
    expect(registerFileBuffer.mock.calls.map(([name]) => name as string)).toEqual(['in.csv']);
  });

  /** The kernel side over a folder that holds `folder`, and a DuckDB that holds `held`. */
  function withFolder(folder: Record<string, string>, held: Record<string, string> = {}) {
    const fake = fakeSql();
    const comms = fakeComms((_announce, fe) => {
      const seen = comms.sentToFrontend;
      // Answers each request as the app does.
      const answered = seen.push.bind(seen);
      seen.push = (...sent) => {
        const n = answered(...sent);
        for (const { data } of sent) {
          const loaded = (data.loaded ?? []) as string[];
          const asked = data.op === 'read' ? [data.path as string] : Object.keys(folder);
          const names = asked.filter(
            f =>
              f in folder &&
              !loaded.includes(f) &&
              (data.op === 'read' || `${data.sql}`.includes(f)),
          );
          const buffers = names.map(f => new TextEncoder().encode(folder[f]));
          queueMicrotask(() => fe.sendFromFrontend({ id: data.id, names }, buffers));
        }
        return n;
      };
    });
    const bindings = {
      registerFileBuffer: async (name: string, bytes: Uint8Array) => {
        held[name] = new TextDecoder().decode(bytes);
      },
      globFiles: async (path: string) => (path in held ? [{ fileName: path }] : []),
    };
    fake.sql.connection = vi.fn(async () => ({ bindings }));
    const jupyter: SqlPreloadJupyter = { sql: fake.sql, comm: comms.api };
    installSqlFiles(jupyter);
    return { sql: jupyter.sql!, folder, held };
  }

  it('keeps a file a query wrote however often it is loaded', async () => {
    const { sql, held } = withFolder({ 'runs.csv': 'folder' }, { 'runs.csv': 'written' });
    await sql.load('t', 'runs.csv');
    await sql.load('t', 'runs.csv');
    await sql.query("select * from 'runs.csv'");
    expect(held['runs.csv']).toBe('written');
  });

  it('reads a file of the folder again on the next load', async () => {
    const { sql, folder, held } = withFolder({ 'runs.csv': 'before' });
    await sql.load('t', 'runs.csv');
    folder['runs.csv'] = 'after';
    await sql.load('t', 'runs.csv');
    expect(held['runs.csv']).toBe('after');
  });

  it('rejects on server error without running DuckDB, and lets skip or timeout fall through', async () => {
    const fake = fakeSql();
    let channel: PairedFrontend | undefined;
    const comms = fakeComms((_announce, fe) => {
      channel = fe;
    });
    const jupyter: SqlPreloadJupyter = { sql: fake.sql, comm: comms.api };
    installSqlFiles(jupyter);

    const errLoad = jupyter.sql!.load('big', 'big.csv');
    await vi.waitFor(() => expect(comms.sentToFrontend).toHaveLength(1));
    channel!.sendFromFrontend({ id: comms.sentToFrontend[0].data.id, error: 'big.csv is 12 MB' });
    await expect(errLoad).rejects.toThrow('big.csv is 12 MB');
    expect(fake.loads).toHaveLength(0);

    const skipLoad = jupyter.sql!.load('manual', 'manual.csv');
    await vi.waitFor(() => expect(comms.sentToFrontend).toHaveLength(2));
    channel!.sendFromFrontend({ id: comms.sentToFrontend[1].data.id, skip: true });
    await skipLoad;
    expect(fake.registered).toHaveLength(0);
    expect(fake.loads).toEqual([{ name: 'manual', source: 'manual.csv' }]);

    // Standalone kernel without frontend times out quickly and falls through.
    const fakeNoFe = fakeSql();
    const silentComms = fakeComms();
    const standalone: SqlPreloadJupyter = { sql: fakeNoFe.sql, comm: silentComms.api };
    installSqlFiles(standalone, { timeoutMs: 10 });
    await standalone.sql!.load('moons', 'moons.csv');
    expect(fakeNoFe.loads).toEqual([{ name: 'moons', source: 'moons.csv' }]);
  });

  it('aborts an in-flight read when jupyter.signal aborts', async () => {
    const fake = fakeSql();
    const controller = new AbortController();
    const comms = fakeComms(() => {});
    const jupyter: SqlPreloadJupyter = {
      sql: fake.sql,
      comm: comms.api,
      get signal() {
        return controller.signal;
      },
    };
    installSqlFiles(jupyter);

    const p = jupyter.sql!.load('moons', 'moons.csv');
    await vi.waitFor(() => expect(comms.sentToFrontend).toHaveLength(1));
    controller.abort(new DOMException('Interrupted', 'AbortError'));
    await expect(p).rejects.toThrow(/Interrupted/);
    expect(fake.loads).toHaveLength(0);
  });
});

/** A promise and what settles it. */
const gate = () => {
  let open!: () => void;
  return { opened: new Promise<void>(resolve => (open = resolve)), open: () => open() };
};

const tick = () => new Promise(resolve => setTimeout(resolve, 0));

/** Whether `pattern` names `name` for DuckDB: as it is, or as a glob. */
function globs(pattern: string, name: string): boolean {
  if (pattern === name) return true;
  const source = pattern
    .replace(/[.+^${}()|\\]/g, '\\$&')
    .replaceAll('*', '.*')
    .replaceAll('?', '.');
  try {
    return new RegExp(`^${source}$`).test(name);
  } catch {
    return false;
  }
}

/**
 * A stand-in for one duckdb-wasm database in a browser, as far as `copy` goes:
 * one over a file it holds succeeds and leaves the old content, one that fails
 * leaves what it wrote of a new file, and a parquet file it has read is read
 * from its cache.
 */
function duckDatabase(files: Record<string, string> = {}) {
  const held = new Map(Object.entries(files));
  const cache = new Map<string, string>();
  const ran: string[] = [];
  /** Names `dropFile` refuses until the next `select 1`, as a canceled copy's. */
  const pinned = new Set<string>();
  /** Names `dropFile` always refuses. */
  const busy = new Set<string>();
  /** `lock_configuration`: DuckDB then refuses every `set`. */
  const locked = { on: false };
  /** What `query` refuses. */
  const refused = new Set<string>();
  /** A statement that holds this text waits for the promise. */
  const holdUps = new Map<string, Promise<void>>();
  const cached = { on: true };
  const read = (name: string): string => {
    const content = held.get(name);
    if (content === undefined) throw new Error(`IO Error: No files found: ${name}`);
    if (!cached.on || !name.endsWith('.parquet')) return content;
    const known = cache.get(name) ?? content;
    cache.set(name, known);
    if (known !== content) throw new Error('Invalid Input Error: No magic bytes found');
    return content;
  };
  const execute = async (sql: string, signal?: AbortSignal): Promise<string[]> => {
    ran.push(sql);
    for (const [part, held] of holdUps) if (sql.includes(part)) await held;
    const code = sql.replace(/--[^\n]*|\/\*.*?\*\//gs, ' ');
    const copy =
      /^\s*copy\s*(?:\((.*)\)|\w+)\s*to\s*('(?:[^']|'')*'|(?:"[^"]*"|\w+)(?:\.(?:"[^"]*"|\w+))?)/is.exec(
        code,
      );
    if (!copy) {
      if (signal?.aborted) throw new Error('INTERRUPT Error');
      if (sql.includes('error(')) throw new Error('Invalid Input Error: no good');
      const name = /from '([^']*)'/i.exec(sql)?.[1];
      return name === undefined ? [] : [read(name)];
    }
    const [, query = 't', quoted] = copy as unknown as [string, string | undefined, string];
    const target = quoted.startsWith("'")
      ? quoted.slice(1, -1).replaceAll("''", "'")
      : quoted.replaceAll('"', '');
    // No rows and `write_empty_file false`: DuckDB writes no file.
    if (code.includes('write_empty_file false')) return ['Count'];
    if (signal?.aborted) {
      held.set(target, 'partial');
      pinned.add(target);
      throw new Error('INTERRUPT Error');
    }
    const fails = query.includes('error(');
    const source = /from '([^']*)'/i.exec(query)?.[1];
    const content = source === undefined ? query : `copy of ${read(source)}`;
    if (!held.has(target)) held.set(target, fails ? 'partial' : content);
    if (fails) throw new Error(`Invalid Input Error writing "${target}"`);
    return ['Count'];
  };
  const bindings = {
    registerFileBuffer: vi.fn(async (name: string, bytes: Uint8Array) => {
      // DuckDB's worker has the file before its answer is back.
      held.set(name, new TextDecoder().decode(bytes));
      await tick();
    }),
    globFiles: vi.fn(async (path: string) =>
      [...held.keys()].filter(f => globs(path, f)).map(fileName => ({ fileName })),
    ),
    copyFileToBuffer: vi.fn(async (name: string) => new TextEncoder().encode(held.get(name))),
    dropFile: vi.fn(async (name: string) => {
      if (busy.has(name) || pinned.has(name)) throw new Error('file is in use');
      held.delete(name);
    }),
  };
  const conn = {
    bindings,
    query: vi.fn(async (text: string, signal?: AbortSignal): Promise<unknown> => {
      if (refused.has(text) || (locked.on && text.startsWith('set '))) {
        ran.push(text);
        throw new Error('the configuration has been locked');
      }
      if (text === 'select 1') pinned.clear();
      if (!text.includes('enable_external_file_cache')) return execute(text, signal);
      ran.push(text);
      if (!text.startsWith('select')) {
        cached.on = text.endsWith('true');
        if (!cached.on) cache.clear();
      }
      return { toArray: () => [{ v: cached.on, locked: locked.on }] };
    }),
  };
  return { conn, bindings, held, ran, pinned, busy, refused, holdUps, cached, locked };
}

class SqlCellError extends Error {}

/** The data files a text names, as the app would find them here. */
const quoted = (sql: string) => [
  ...new Set([...sql.matchAll(/(?<!\bto )'([^']*\.(?:csv|parquet))'/g)].map(m => m[1]!)),
];

/**
 * The preload over `ganymede.sql` as cdp-kernel has it in a browser: every
 * statement reads its result to the end, takes the cell's signal, and binds to
 * the database that is open when it is sent. `folder` is what the app has.
 */
function kernel(folder: Record<string, string> = {}, files: Record<string, string> = {}) {
  let duck = duckDatabase(files);
  let engine: Promise<ReturnType<typeof duckDatabase>> | null = null;
  const open = () => (engine ??= Promise.resolve(duck));
  let controller: AbortController | undefined;
  const run = async (text: string) => {
    const signal = jupyter.signal;
    const database = await open();
    if (signal?.aborted) throw signal.reason;
    try {
      const rows = await database.conn.query(text, signal);
      if (signal?.aborted) throw signal.reason;
      return rows as string[];
    } catch (err) {
      // cdp-kernel's own error, as its interrupted reader gives.
      if (signal?.aborted) throw signal.reason;
      throw err;
    }
  };
  const compose = (strings: readonly string[], values: readonly unknown[]) =>
    strings.reduce((out, part, i) => {
      const value = values[i - 1];
      const raw = (value as { raw?: string } | null)?.raw;
      return `${out}${raw ?? `'${String(value).replaceAll("'", "''")}'`}${part}`;
    });
  /** What reached `origSql`: the tag's arguments, and `query`'s. */
  const tagged: TemplateStringsArray[] = [];
  const queried: unknown[][] = [];
  const sql = (async (strings: TemplateStringsArray, ...values: unknown[]) => {
    tagged.push(strings);
    return run(compose(strings, values));
  }) as PreloadSql;
  sql.raw = text => ({ raw: text });
  sql.query = (text: string, params?: unknown[]) => {
    queried.push([text, params]);
    return run(text);
  };
  sql.load = async (name: string, source: unknown) => {
    await run(`create table ${name} as select * from '${String(source)}'`);
  };
  sql.close = async () => {
    if (engine) duck = duckDatabase();
    engine = null;
    // The old database is gone at once; the promise settles later.
    await tick();
  };
  sql.connection = async () => (await open()).conn;

  const requests: Record<string, unknown>[] = [];
  /** Folder files whose reply waits. */
  const slow = new Map<string, Promise<void>>();
  const comms = fakeComms((_announce, fe) => {
    const push = comms.sentToFrontend.push.bind(comms.sentToFrontend);
    // Answers each request as the app does: the folder's files that the SQL reads.
    comms.sentToFrontend.push = (...sent) => {
      const n = push(...sent);
      for (const { data } of sent) {
        requests.push(data);
        const loaded = (data.loaded ?? []) as string[];
        const asked = data.op === 'read' ? [String(data.path)] : quoted(String(data.sql));
        const names = asked.filter(f => f in folder && !loaded.includes(f));
        const buffers = names.map(f => new TextEncoder().encode(folder[f]));
        const reply = () => fe.sendFromFrontend({ id: data.id, names }, buffers);
        Promise.all(asked.map(f => slow.get(f) ?? Promise.resolve())).then(reply, reply);
      }
      return n;
    };
  });
  const jupyter: SqlPreloadJupyter = {
    sql,
    comm: comms.api,
    get signal() {
      return controller?.signal;
    },
  };
  /** As cdp-kernel's `%%sql` cell: its statements in order, saying which failed. */
  const runCell = vi.fn(
    async (statements: readonly { strings: readonly string[]; values: readonly unknown[] }[]) => {
      const signal = jupyter.signal;
      let running = '';
      try {
        let rows: string[] = [];
        for (const [i, { strings, values }] of statements.entries()) {
          if (statements.length > 1) running = `statement ${i + 1} of ${statements.length}: `;
          rows = await run(compose(strings, values));
        }
        return rows;
      } catch (err) {
        if (signal?.aborted) throw signal.reason;
        throw new SqlCellError(running + (err as Error).message);
      }
    },
  );
  const cells: SqlCellHost = { sqlCell: runCell };
  installSqlFiles(jupyter, { cells });
  const wrapped = jupyter.sql!;
  return {
    sql: wrapped,
    cell: (...texts: string[]) =>
      cells.sqlCell!(texts.map(text => ({ strings: [text], values: [] }))),
    cells,
    runCell,
    tagged,
    queried,
    requests,
    slow,
    folder,
    /** Starts a cell of its own: what is sent from now on has this signal. */
    interruptible: () => (controller = new AbortController()),
    get duck() {
      return duck;
    },
    get held() {
      return Object.fromEntries(duck.held);
    },
    read: async (name: string) => (await wrapped.query(`select * from '${name}'`)) as string[],
  };
}

const OFF = 'set enable_external_file_cache = false';
const ON = 'set enable_external_file_cache = true';
const temporary = (n: number, name: string) => `__ganymede_copy_${n}_${name}`;
/** The statements, without those that reset the file cache. */
const statements = (ran: string[]) => ran.filter(s => !s.includes('enable_external_file_cache'));

describe('installSqlFiles preload: copy ... to, which file (#1653)', () => {
  it.each([
    ["COPY (v) TO 'z.csv'", 'z.csv'],
    ["Copy (v)\n-- why\nTo /* here */ 'd/z.csv' (format csv);", 'd/z.csv'],
    ['copy (v) to "z.csv"', 'z.csv'],
    ['copy (v) to "a""b.csv"', 'a"b.csv'],
    ['copy (v) to outfile', 'outfile'],
    ['copy t to res.csv', 'res.csv'],
    ['copy t to "Res" . "CSV" (header)', 'Res.CSV'],
    ['copy t to é.csv', 'é.csv'],
    ['copy (v) to res.csv with (header)', 'res.csv'],
    ["copy t to 'z.csv' WITH csv header", 'z.csv'],
    ["copy (v) to 'it''s.csv'", "it's.csv"],
    ["copy (v) to 'd/z[1].csv'", 'd/z[1].csv'],
  ])('replaces the target of %j', async (statement, target) => {
    const k = kernel({}, { [target]: 'old' });
    await k.sql.query(statement);
    expect(Object.keys(k.held)).toEqual([target]);
    expect(k.held[target]).not.toBe('old');
  });

  /** `statement` as DuckDB gets it: its last `'z.csv'` swapped for the temporary name. */
  const rewritten = (statement: string) => {
    const at = statement.lastIndexOf("'z.csv'");
    return `${statement.slice(0, at)}'${temporary(1, 'z.csv')}'${statement.slice(at + 7)}`;
  };

  it.each([
    "-- a; 'comment'\ncopy (v) to 'z.csv'",
    " /* a /* ; */ copy (x) to 'no.csv' */ copy (v) to 'z.csv'",
    "copy (v /* /* ) to 'no.csv' */ */) to 'z.csv'",
    "copy (v) to 'z.csv' /* a /* b */ ; select 1 */",
    "copy (v) to 'z.csv' ; ; -- done; select 1",
    "copy (v) -- ; to 'no.csv'\rto 'z.csv'",
    "copy (select 1 as to) to 'z.csv'",
    "copy (select ') to ''no.csv'';') to 'z.csv'",
    "copy (select E'a\\'; to x') to 'z.csv'",
    'copy (select 1 as "a"") to x;") to \'z.csv\'',
    "copy (select $q$ $$) to 'no.csv'; $q$) to 'z.csv'",
    "copy (select 1 as a$$) to 'z.csv'",
    "copy (select $1) to 'z.csv'",
  ])('reads %j as DuckDB does', async statement => {
    const k = kernel();
    await k.sql.query(statement).catch(() => {
      // The stand-in can't run all of these; what reaches it is the point.
    });
    expect(statements(k.duck.ran)).toEqual([rewritten(statement)]);
  });

  it('rewrites a copy with a 12 MB string in it', async () => {
    const k = kernel();
    const statement = `copy (select '${'x '.repeat(6_000_000)}' as a) to 'z.csv'`;
    await k.sql.query(statement);
    expect(k.duck.ran[0] === rewritten(statement)).toBe(true);
  });

  it.each([
    "select 'copy (x) to y' as t",
    'alter table copy rename to u',
    "copy t from 'in.csv'",
    'copy from database memory to other',
    // Only a text of one statement is rewritten.
    "select 1; copy (v) to 'z.csv'",
    "copy (v) to 'z.csv'; select 1",
    "copy (v) to 'z.csv' (header); select 1",
    "copy (v) to 'z.csv'; copy (w) to 'y.csv'",
    // Something doesn't end.
    "copy (v) to 'z.csv",
    "copy (v) to 'z.csv' /* open",
    "copy (v) to 'z.csv' (null $q$)",
    // Excluded options and targets.
    "copy (v) to 'z.csv' (use_tmp_file false)",
    "copy (v) to 'z.csv' (use_tmp_file true)",
    "copy (v) to 'out' (format csv, partition_by (x))",
    'copy (v) to \'out\' (format csv, "partition_by" x)',
    'copy t to out.csv with partition by (x)',
    "copy (v) to 'out' (per_thread_output)",
    "copy (v) to 'out.csv' (file_size_bytes 10)",
    "copy (v) to 'out.parquet' (row_groups_per_file 1)",
    "copy (v) to 'out.csv' (return_files)",
    "copy (v) to 'out.csv' (return_stats)",
    "copy (v) to 'https://example.com/z.csv'",
    "copy (v) to 'a\\b.csv'",
    "copy (v) to '~z.csv'",
    "copy (v) to ''",
    'copy (v) to stdout',
    'copy t to a.b.csv',
    "copy t to 'z.csv' csv header",
  ])('runs %j as written', async text => {
    const k = kernel();
    await k.sql.query(text).catch(() => {
      // The stand-in can't run all of these; what reaches it is the point.
    });
    expect(k.duck.ran).toEqual([text]);
  });

  const template = (...parts: string[]) =>
    Object.assign([...parts], { raw: [...parts] }) as unknown as TemplateStringsArray;

  it('rewrites a name in the tag, and one bound to it', async () => {
    const k = kernel({}, { 'z.csv': 'old', 'y.csv': 'old' });
    await k.sql`copy (select ${'a'}) to 'z.csv'`;
    await k.sql`copy (v) to ${'y.csv'} (format ${'csv'})`;
    expect(k.duck.ran.filter(s => s.startsWith('copy'))).toEqual([
      `copy (select 'a') to '${temporary(1, 'z.csv')}'`,
      `copy (v) to '${temporary(2, 'y.csv')}' (format 'csv')`,
    ]);
    expect(Object.keys(k.held)).toEqual(['z.csv', 'y.csv']);
    expect(k.held['y.csv']).not.toBe('old');
    // The tag's strings are still a template's.
    expect([...k.tagged[0]!.raw]).toEqual([...k.tagged[0]!]);
    expect(k.tagged[0]![1]).toBe(`) to '${temporary(1, 'z.csv')}'`);
  });

  it.each([
    [
      'a raw fragment',
      (k: ReturnType<typeof kernel>) => k.sql`copy (v) to ${k.sql.raw("'z.csv'")}`,
    ],
    [
      'a name in part a raw fragment',
      (k: ReturnType<typeof kernel>) => k.sql`copy (v) to '${k.sql.raw('z')}.csv'`,
    ],
    [
      'a value in quotes',
      (k: ReturnType<typeof kernel>) => k.sql(template("copy (v) to '", ".csv'"), 'z'),
    ],
    ['a value that is no string', (k: ReturnType<typeof kernel>) => k.sql`copy (v) to ${1}`],
    ['a URL in a value', (k: ReturnType<typeof kernel>) => k.sql`copy (v) to ${'s3://b/z.csv'}`],
    [
      "a `?` of query's own",
      (k: ReturnType<typeof kernel>) => k.sql.query('copy (v) to ?', ['z.csv']),
    ],
  ])('runs %s as written', async (_, send) => {
    const k = kernel();
    await send(k).catch(() => {
      // The stand-in can't run all of these.
    });
    expect(k.duck.ran).toHaveLength(1);
    expect(k.duck.ran[0]).not.toContain('__ganymede');
  });

  it("passes query's params on as they are", async () => {
    const k = kernel();
    await k.sql.query("copy (select ?) to 'z.csv'", [1]);
    expect(k.queried).toEqual([[`copy (select ?) to '${temporary(1, 'z.csv')}'`, [1]]]);
  });
});

describe('installSqlFiles preload: copy ... to, what it does (#1653)', () => {
  it('replaces the file an earlier copy wrote, each under a new temporary name', async () => {
    const k = kernel();
    await k.sql.query("copy (first) to 'd/z.csv'");
    await k.sql.query("copy (second) to 'd/z.csv'");
    expect(k.held).toEqual({ 'd/z.csv': 'second' });
    expect(statements(k.duck.ran)).toEqual([
      `copy (first) to 'd/${temporary(1, 'z.csv')}'`,
      `copy (second) to 'd/${temporary(2, 'z.csv')}'`,
    ]);
  });

  it('replaces a file of the folder, and a later load keeps the written one', async () => {
    const k = kernel({ 'runs.csv': 'folder' });
    await k.sql.load('t', 'runs.csv');
    await k.sql.query("copy (new) to 'runs.csv'");
    await k.sql.load('t', 'runs.csv');
    expect(k.held).toEqual({ 'runs.csv': 'new' });
    await k.sql.query("select * from 'runs.csv'");
    expect(k.requests.at(-1)!.loaded).toContain('runs.csv');
  });

  it('lets a copy read the file it writes', async () => {
    const k = kernel({ 'runs.csv': 'folder' });
    await k.sql.query("copy (from 'runs.csv') to 'runs.csv'");
    expect(k.held).toEqual({ 'runs.csv': 'copy of folder' });
  });

  it('leaves nothing of a failed copy to a new name, so the folder file is read next', async () => {
    const k = kernel({ 'runs.csv': 'folder' });
    await expect(k.sql.query("copy (error()) to 'runs.csv'")).rejects.toThrow('"runs.csv"');
    expect(k.held).toEqual({});
    expect(await k.read('runs.csv')).toEqual(['folder']);
  });

  it('keeps the old content when a copy over a file fails', async () => {
    const k = kernel({}, { 'z.csv': 'old' });
    await expect(k.sql.query("copy (error()) to 'z.csv'")).rejects.toThrow('"z.csv"');
    expect(k.held).toEqual({ 'z.csv': 'old' });
  });

  it("keeps the error's class and object, and names the target in it", async () => {
    const k = kernel();
    const thrown = new SqlCellError(`no "${temporary(1, 'z.csv')}"`);
    k.duck.conn.query.mockRejectedValueOnce(thrown);
    const error = await k.sql.query("copy (v) to 'z.csv'").catch((err: unknown) => err);
    expect(error).toBe(thrown);
    expect(thrown.message).toBe('no "z.csv"');
    expect(thrown.stack).toContain('no "z.csv"');
    expect(thrown.stack).not.toContain('__ganymede');
  });

  it("leaves the target alone when a copy writes no file, and doesn't try to drop one", async () => {
    const k = kernel({}, { 'z.csv': 'old' });
    for (const name of ['z.csv', 'new.csv']) {
      await k.sql.query(`copy (v) to '${name}' (write_empty_file false)`);
    }
    expect(k.held).toEqual({ 'z.csv': 'old' });
    expect(k.duck.bindings.dropFile).not.toHaveBeenCalled();
  });

  it('finds its own file among those a pattern in the name matches', async () => {
    const k = kernel({}, { 'a*.csv': 'old', 'axx.csv': 'other' });
    await k.sql.query("copy (new) to 'a*.csv'");
    expect(k.held).toEqual({ 'a*.csv': 'new', 'axx.csv': 'other' });
  });

  it('does not take a folder file for a held one that its name matches', async () => {
    const k = kernel({ 'a?.csv': 'folder' }, { 'ab.csv': 'other' });
    await k.sql.query("select * from 'a?.csv'");
    expect(k.held).toEqual({ 'ab.csv': 'other', 'a?.csv': 'folder' });
  });

  it('names a written file to the app once, so that it isn’t sent again', async () => {
    const k = kernel({ 'runs.csv': 'folder' });
    await k.sql.load('t', 'runs.csv');
    await k.sql.query("copy (new) to 'runs.csv'");
    await k.sql.query("copy (more) to 'new.csv'");
    await k.sql.query("select * from 'runs.csv'");
    expect(k.requests.at(-1)!.loaded).toEqual(['runs.csv', 'new.csv']);
  });

  it("reports a copy whose new content can't be put in place", async () => {
    const k = kernel({}, { 'z.csv': 'old' });
    k.duck.bindings.registerFileBuffer.mockRejectedValueOnce(new Error('out of memory'));
    await expect(k.sql.query("copy (new) to 'z.csv'")).rejects.toThrow('out of memory');
    expect(k.held).toEqual({ 'z.csv': 'old' });
  });

  it("drops a canceled copy's temporary file after another query", async () => {
    const k = kernel();
    const { opened, open } = gate();
    k.duck.holdUps.set('copy', opened);
    const stop = k.interruptible();
    const copy = k.sql.query("copy (v) to 'z.csv'");
    await vi.waitFor(() => expect(k.duck.ran).toHaveLength(1));
    stop.abort(new DOMException('stopped', 'AbortError'));
    open();
    await expect(copy).rejects.toThrow('stopped');
    expect(k.held).toEqual({});
    expect(k.duck.ran).toContain('select 1');
  });

  it("gives up quietly on a temporary file DuckDB won't drop", async () => {
    const k = kernel();
    k.duck.busy.add(temporary(1, 'z.csv'));
    await expect(k.sql.query("copy (new) to 'z.csv'")).resolves.toEqual(['Count']);
    expect(k.held).toEqual({ 'z.csv': 'new', [temporary(1, 'z.csv')]: 'new' });
  });

  it('empties the file cache after a copy, so a parquet file reads anew', async () => {
    const k = kernel();
    await k.sql.query("copy (one) to 'z.parquet'");
    expect(await k.read('z.parquet')).toEqual(['one']);
    await k.sql.query("copy (two) to 'z.parquet'");
    expect(k.duck.ran.slice(-2)).toEqual([OFF, ON]);
    expect(await k.read('z.parquet')).toEqual(['two']);
  });

  it('empties the file cache when a load reads a changed file again', async () => {
    const k = kernel({ 'runs.parquet': 'before' });
    await k.sql.load('t', 'runs.parquet');
    expect(k.duck.ran).not.toContain(OFF);
    k.folder['runs.parquet'] = 'after';
    await k.sql.load('t', 'runs.parquet');
    expect(await k.read('runs.parquet')).toEqual(['after']);
  });

  it('leaves the file cache off when a person turned it off', async () => {
    const k = kernel();
    k.duck.cached.on = false;
    await k.sql.query("copy (new) to 'z.parquet'");
    expect(k.duck.ran).not.toContain(ON);
  });

  it('lets a copy stand when DuckDB refuses to change the file cache', async () => {
    const k = kernel();
    k.duck.refused.add(OFF);
    await expect(k.sql.query("copy (new) to 'z.parquet'")).resolves.toEqual(['Count']);
    expect(k.held).toEqual({ 'z.parquet': 'new' });
  });

  it('sends no `set` with the configuration locked, as a refused one ends a transaction', async () => {
    const k = kernel();
    k.duck.locked.on = true;
    await k.sql.query("copy (new) to 'z.parquet'");
    expect(k.held).toEqual({ 'z.parquet': 'new' });
    expect(k.duck.ran.filter(s => s.startsWith('set '))).toEqual([]);
  });

  it('leaves the connection as it is', async () => {
    const k = kernel({}, { 'z.csv': 'old' });
    const conn = await k.sql.connection();
    const before = Object.entries(conn as object);
    const { query } = k.duck.conn;
    await k.sql.query("copy (new) to 'z.csv'");
    expect(await k.sql.connection()).toBe(conn);
    expect(Object.entries(conn as object)).toEqual(before);
    // Run on it, a copy is DuckDB's own.
    await query("copy (mine) to 'z.csv'");
    expect(k.duck.ran.at(-1)).toBe("copy (mine) to 'z.csv'");
    expect(k.held).toEqual({ 'z.csv': 'new' });
  });
});

describe('installSqlFiles preload: copy ... to in a %%sql cell (#1653)', () => {
  it('runs the statements one at a time, so a later one reads the new file', async () => {
    const k = kernel({}, { 'z.csv': 'old' });
    await expect(
      k.cell("copy (one) to 'z.csv'", "copy (two) to 'z.csv'", "select * from 'z.csv'"),
    ).resolves.toEqual(['two']);
    expect(k.runCell.mock.calls.map(([list]) => list.length)).toEqual([1, 1, 1]);
  });

  it('says which statement failed, as cdp-kernel does', async () => {
    const k = kernel();
    const error = await k
      .cell('select 0', "copy (error()) to 'z.csv'", 'select 2')
      .catch((err: unknown) => err);
    expect(error).toBeInstanceOf(SqlCellError);
    expect((error as Error).message).toBe('statement 2 of 3: Invalid Input Error writing "z.csv"');
    expect(statements(k.duck.ran)).toHaveLength(2);
    await expect(k.cell("copy (error()) to 'z.csv'")).rejects.toThrow(/^Invalid Input/);
  });

  it('stops between statements when the cell is interrupted', async () => {
    const k = kernel();
    const stop = k.interruptible();
    // As the interrupt lands after a statement has finished.
    k.runCell.mockImplementationOnce(async () => {
      stop.abort(new DOMException('stopped', 'AbortError'));
      return [];
    });
    await expect(k.cell('select 0', 'select 1', "copy (v) to 'z.csv'")).rejects.toThrow(
      /^stopped$/,
    );
    expect(k.runCell).toHaveBeenCalledTimes(1);
  });

  it("gives an interrupted statement's reason as it is", async () => {
    const k = kernel();
    const { opened, open } = gate();
    k.duck.holdUps.set('select 1', opened);
    const stop = k.interruptible();
    const cell = k.cell("copy (v) to 'z.csv'", 'select 1');
    await vi.waitFor(() => expect(k.duck.ran).toContain('select 1'));
    // As a browser's DOMException, which jsdom's is not: an Error whose message
    // can't be set.
    const reason = Object.defineProperty(new Error(), 'message', { get: () => 'stopped' });
    stop.abort(reason);
    open();
    await expect(cell).rejects.toBe(reason);
  });

  it('fails a cell interrupted as its last statement ends', async () => {
    const k = kernel();
    const stop = k.interruptible();
    k.runCell.mockImplementationOnce(async () => {
      stop.abort(new Error('stopped'));
      return [];
    });
    await expect(k.cell("copy (v) to 'z.csv'")).rejects.toThrow('stopped');
  });

  it('runs a cell with no copy to rewrite whole', async () => {
    const k = kernel();
    await k.cell('select 0', "copy (v) to 'z.csv'; select 1");
    expect(k.runCell.mock.calls.map(([list]) => list.length)).toEqual([2]);
  });

  it('asks for the files of the whole cell first, and rewrites a bound name', async () => {
    const k = kernel({ 'runs.csv': 'folder' });
    await k.cells.sqlCell!([{ strings: ["copy (from 'runs.csv') to ", ''], values: ['runs.csv'] }]);
    expect(k.held).toEqual({ 'runs.csv': 'copy of folder' });
  });
});

describe('installSqlFiles preload: the order of copies and files (#1653, #1657)', () => {
  it('has a read wait for the copy sent before it', async () => {
    const k = kernel({}, { 'z.csv': 'old' });
    await expect(
      Promise.all([k.sql.query("copy (new) to 'z.csv'"), k.read('z.csv')]),
    ).resolves.toEqual([['Count'], ['new']]);
  });

  it.each([
    ['the tag', (k: ReturnType<typeof kernel>) => k.sql`select * from 'z.csv'`],
    ['a %%sql cell', (k: ReturnType<typeof kernel>) => k.cell("select * from 'z.csv'")],
    ['a load', (k: ReturnType<typeof kernel>) => k.sql.load('t', 'https://example.com/a')],
  ])('has %s wait for a copy that still fetches its files', async (_, next) => {
    const k = kernel({ 'in.csv': 'folder' }, { 'z.csv': 'old' });
    const { opened, open } = gate();
    k.slow.set('in.csv', opened);
    const copy = k.sql.query("copy (from 'in.csv') to 'z.csv'");
    const sent = next(k);
    await tick();
    await tick();
    expect(k.duck.ran).toEqual([]);
    open();
    await Promise.allSettled([copy, sent]);
    expect(k.duck.ran[0]).toContain('__ganymede_copy_1_z.csv');
    expect(k.held['z.csv']).toBe('copy of folder');
  });

  it('runs copies in the order they were sent', async () => {
    const k = kernel({ 'in.csv': 'folder' });
    const { opened, open } = gate();
    k.slow.set('in.csv', opened);
    const first = k.sql.query("copy (from 'in.csv') to 'z.csv'");
    const second = k.sql.query("copy (second) to 'z.csv'");
    await tick();
    open();
    await Promise.all([first, second]);
    expect(k.held['z.csv']).toBe('second');
  });

  it('keeps what is sent later behind every copy, also after one fails', async () => {
    const k = kernel({}, { 'z.csv': 'old' });
    const first = k.sql.query("copy (error()) to 'z.csv'");
    const second = k.sql.query("copy (new) to 'z.csv'");
    await first.catch(() => {});
    await expect(k.read('z.csv')).resolves.toEqual(['new']);
    await second;
  });

  it('ends the wait for a copy on an interrupt, and still holds the next ones', async () => {
    const k = kernel({}, { 'z.csv': 'old' });
    const { opened, open } = gate();
    k.duck.holdUps.set('(new)', opened);
    const first = k.sql.query("copy (new) to 'z.csv'");
    await vi.waitFor(() => expect(k.duck.ran).toHaveLength(1));
    const stop = k.interruptible();
    const stopped = [k.sql.query('select 2'), k.sql.query("copy (never) to 'z.csv'")];
    stop.abort(new Error('stopped'));
    for (const query of stopped) await expect(query).rejects.toThrow('stopped');
    k.interruptible();
    const read = k.read('z.csv');
    await tick();
    open();
    await expect(read).resolves.toEqual(['new']);
    await first;
    expect(k.duck.ran.join()).not.toMatch(/never|select 2/);
  });

  it("doesn't start a copy interrupted while it waits behind a registration", async () => {
    const k = kernel({ 'runs.csv': 'folder' });
    await k.sql.connection();
    const { opened, open } = gate();
    k.duck.bindings.registerFileBuffer.mockImplementationOnce(() => opened);
    const load = k.sql.load('t', 'runs.csv').catch(() => {
      // The stand-in never got the file.
    });
    await vi.waitFor(() => expect(k.duck.bindings.registerFileBuffer).toHaveBeenCalled());
    const stop = k.interruptible();
    const copy = k.sql.query("copy (v) to 'out.txt'");
    const stopped = expect(copy).rejects.toThrow('stopped');
    stop.abort(new Error('stopped'));
    // Another cell runs by now.
    k.interruptible();
    open();
    await stopped;
    await load;
    expect(k.duck.ran.join()).not.toContain('copy (v)');
  });

  it('sends a statement straight on when no copy is pending', async () => {
    const k = kernel();
    await k.sql.query("copy (v) to 'z.csv'");
    await tick();
    const sent = k.sql.query('select 2');
    // Not a turn later: `ganymede.sql` has it already.
    expect(k.queried.at(-1)).toEqual(['select 2', undefined]);
    await sent;
  });

  it('never takes a file another request registers for one a query wrote (#1657)', async () => {
    const k = kernel({ 'runs.csv': 'before' });
    await k.sql.connection();
    const { opened, open } = gate();
    const register = k.duck.bindings.registerFileBuffer;
    const real = register.getMockImplementation()!;
    // DuckDB has the file, and the first request waits for its answer.
    register.mockImplementationOnce(async (name, bytes) => {
      await real(name, bytes);
      await opened;
    });
    const first = k.sql.load('a', 'runs.csv');
    await vi.waitFor(() => expect(register).toHaveBeenCalled());
    const second = k.sql.load('b', 'runs.csv');
    await tick();
    await tick();
    open();
    await Promise.all([first, second]);
    k.folder['runs.csv'] = 'after';
    await k.sql.load('t', 'runs.csv');
    expect(k.held).toEqual({ 'runs.csv': 'after' });
  });

  it('forgets what queries wrote at close (#1657)', async () => {
    const k = kernel({ 'runs.csv': 'folder' });
    await k.sql.query("copy (new) to 'runs.csv'");
    await k.sql.close();
    await k.sql.load('t', 'runs.csv');
    expect(k.held).toEqual({ 'runs.csv': 'folder' });
  });

  it('takes a copy and a load at once after a close that is not awaited', async () => {
    const k = kernel({ 'runs.csv': 'folder' });
    await k.sql.connection();
    const old = k.duck;
    const { opened, open } = gate();
    old.holdUps.set('copy', opened);
    const copy = k.sql.query("copy (v) to 'runs.csv'");
    await vi.waitFor(() => expect(old.ran).toHaveLength(1));
    const closing = k.sql.close();
    await Promise.all([k.sql.query("copy (new) to 'y.csv'"), k.sql.load('t', 'runs.csv')]);
    await closing;
    open();
    await copy;
    // The closed database's copy registers nothing, here or there.
    expect(old.bindings.registerFileBuffer).not.toHaveBeenCalled();
    expect(k.held).toEqual({ 'runs.csv': 'folder', 'y.csv': 'new' });
  });

  it.each(['copyFileToBuffer', 'registerFileBuffer'] as const)(
    'takes new copies and files after close, when %s never settles',
    async method => {
      const k = kernel({ 'runs.csv': 'folder' });
      await k.sql.connection();
      const hung = k.duck.bindings[method];
      hung.mockImplementation(() => new Promise<never>(() => {}));
      const hanging =
        method === 'copyFileToBuffer'
          ? k.sql.query("copy (v) to 'z.csv'")
          : k.sql.load('t', 'runs.csv');
      hanging.catch(() => {
        // Never settles.
      });
      await vi.waitFor(() => expect(hung).toHaveBeenCalled());
      await k.sql.close();
      await k.sql.load('t', 'runs.csv');
      await k.sql.query("copy (new) to 'y.csv'");
      expect(k.held).toEqual({ 'runs.csv': 'folder', 'y.csv': 'new' });
    },
  );

  it.each(['load', 'copy'] as const)(
    'runs nothing more on a database closed while a %s registers',
    async kind => {
      const k = kernel({ 'runs.csv': 'before' });
      await k.sql.load('t', 'runs.csv');
      // Read again by the load below: what would empty the file cache.
      k.folder['runs.csv'] = 'after';
      const old = k.duck;
      let closing: Promise<void> | undefined;
      const real = old.bindings.registerFileBuffer.getMockImplementation()!;
      old.bindings.registerFileBuffer.mockImplementationOnce(async (name, bytes) => {
        closing = k.sql.close();
        await real(name, bytes);
      });
      const sent =
        kind === 'load' ? k.sql.load('t', 'runs.csv') : k.sql.query("copy (v) to 'z.csv'");
      await sent.catch(() => {
        // The next database has no file for the load.
      });
      await closing;
      expect(closing).toBeDefined();
      expect(old.ran).not.toContain(OFF);
      expect(old.bindings.dropFile).not.toHaveBeenCalled();
    },
  );

  it.each([
    ['a file of the folder is looked for', 'globFiles', 'load'],
    ["a copy's file is looked for", 'globFiles', 'copy'],
    ["a copy's bytes are read", 'copyFileToBuffer', 'copy'],
  ] as const)('registers nothing after a close while %s', async (_, method, kind) => {
    const k = kernel({ 'runs.csv': 'folder' });
    await k.sql.connection();
    const old = k.duck;
    let closing: Promise<void> | undefined;
    const real = old.bindings[method];
    old.bindings[method] = vi.fn(async (name: string) => {
      closing = k.sql.close();
      return real(name) as Promise<never>;
    });
    const sent = kind === 'load' ? k.sql.load('t', 'runs.csv') : k.sql.query("copy (v) to 'z.csv'");
    await sent.catch(() => {
      // The next database has no file for the load.
    });
    await closing;
    expect(old.bindings.registerFileBuffer).not.toHaveBeenCalled();
  });
});
