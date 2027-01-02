import { describe, expect, it, vi } from 'vitest';
import { filePaths } from './duckdb-console';
import { SQL_FILES_ANNOUNCE, SQL_FILES_CALLS } from './sql-files-protocol';
import {
  installSqlFiles,
  type SqlCellHost,
  type PreloadComm,
  type PreloadCommApi,
  type PreloadCommMessage,
  type PreloadCommSendOptions,
  type PreloadSql,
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

/**
 * A stand-in for duckdb-wasm in a browser, as far as `copy` goes: one over a
 * file it holds succeeds and leaves the old content, and one that fails leaves
 * what it wrote of a new file.
 */
function duckFiles(held: Map<string, string>) {
  const ran: string[] = [];
  /** What `send` and `query` were called with. */
  const calls: unknown[][] = [];
  /** Names `dropFile` refuses, as DuckDB does while it has one open. */
  const busy = new Set<string>();
  /** Names `dropFile` refuses until the next `select 1`, as a canceled copy's. */
  const pinned = new Set<string>();
  /** Statements `query` refuses, as with `lock_configuration` set. */
  const refused = new Set<string>();
  /** Runs as the file cache's setting is read. */
  const hooks: { reading?: () => unknown } = {};
  /** DuckDB's `enable_external_file_cache`. */
  const cached = { on: true };
  const execute = (sql: string): string[] => {
    ran.push(sql);
    let code = sql.replace(/--[^\r\n]*/g, ' ');
    // Innermost first: block comments nest.
    for (let last = ''; last !== code;) {
      last = code;
      code = code.replace(/\/\*(?:(?!\/\*|\*\/).)*\*\//gs, ' ');
    }
    const copy =
      /^\s*copy\s*(?:\((.*?)\)|\w+)\s*to\s*('(?:[^']|'')*'|(?:"[^"]*"|\w+)(?:\.(?:"[^"]*"|\w+))?)/is.exec(
        code,
      );
    if (!copy) {
      const name = /from '([^']*)'/i.exec(sql)?.[1];
      if (name === undefined) return [];
      const content = held.get(name);
      if (content === undefined) throw new Error(`No files found: ${name}`);
      return [content];
    }
    const [, query = 't', quoted] = copy as unknown as [string, string | undefined, string];
    const target = quoted.startsWith("'")
      ? quoted.slice(1, -1).replaceAll("''", "'")
      : quoted.replaceAll('"', '');
    // No rows and `write_empty_file false`: DuckDB writes no file.
    if (code.includes('write_empty_file false')) return ['Count'];
    const fails = query.includes('error(');
    const source = /from '([^']*)'/i.exec(query)?.[1];
    const content = source === undefined ? query : `copy of ${held.get(source)}`;
    if (!held.has(target)) held.set(target, fails ? 'partial' : content);
    if (fails) throw new Error(`Invalid Input Error writing ${target}`);
    return ['Count'];
  };
  const bindings = {
    registerFileBuffer: async (name: string, bytes: Uint8Array) => {
      // DuckDB's worker has the file before its answer is back.
      held.set(name, new TextDecoder().decode(bytes));
      await new Promise(resolve => setTimeout(resolve, 0));
    },
    globFiles: async (path: string) => (held.has(path) ? [{ fileName: path }] : []),
    copyFileToBuffer: async (name: string) => new TextEncoder().encode(held.get(name)),
    dropFile: vi.fn(async (name: string) => {
      if (busy.has(name) || pinned.has(name)) throw new Error('file is in use');
      held.delete(name);
    }),
  };
  const conn = {
    bindings,
    send: async (text: string, ...rest: unknown[]) => {
      calls.push([text, ...rest]);
      // As DuckDB's, a streamed result can fail only when read.
      const lazy = text.includes('fails_when_read');
      const rows = lazy ? [] : execute(text);
      return (async function* () {
        if (lazy) throw new Error('failed while read');
        yield* rows;
      })();
    },
    query: async (text: string, ...rest: unknown[]): Promise<unknown> => {
      calls.push([text, ...rest]);
      if (refused.has(text)) {
        ran.push(text);
        throw new Error('the configuration has been locked');
      }
      if (text === 'select 1') pinned.clear();
      if (!/enable_external_file_cache/.test(text)) return execute(text);
      ran.push(text);
      if (text.startsWith('select')) await hooks.reading?.();
      else cached.on = text.endsWith('true');
      return { toArray: () => [{ v: cached.on }] };
    },
    prepare: async (text: string) => ({
      query: async (...params: unknown[]) => (calls.push(params), execute(text)),
      send: async (...params: unknown[]) => (calls.push(params), execute(text)),
    }),
    cancelSent: async () => true,
  };
  return { conn, bindings, ran, calls, busy, pinned, refused, hooks, cached };
}

/**
 * The preload over `duckFiles`, with a folder that holds `folder`. As in
 * cdp-kernel's browser engine, every statement goes through the connection's
 * `send`.
 */
function kernel(folder: Record<string, string> = {}, files: Record<string, string> = {}) {
  const held = new Map(Object.entries(files));
  let duck = duckFiles(held);
  const state = { failOpen: false };
  let opened = false;
  const open = async () => {
    if (state.failOpen) {
      state.failOpen = false;
      throw new Error('no DuckDB');
    }
    opened = true;
    return duck.conn;
  };
  const run = async (text: string) => {
    await open();
    const rows: unknown[] = [];
    for await (const row of await duck.conn.send(text, true)) rows.push(row);
    return rows;
  };
  const fake = fakeSql();
  const sql = (async (strings: TemplateStringsArray, ...values: unknown[]) =>
    run(strings.reduce((out, part, i) => `${out}'${String(values[i - 1])}'${part}`))) as PreloadSql;
  sql.raw = fake.sql.raw;
  sql.query = (text: string) => run(text);
  sql.load = async (_name: string, source: unknown) => {
    await run(`create table t as select * from '${String(source)}'`);
  };
  sql.close = async () => {
    if (opened) {
      held.clear();
      duck = duckFiles(held);
    }
    // The old database is gone at once; the promise settles later.
    await new Promise(resolve => setTimeout(resolve, 5));
  };
  sql.connection = open;

  const requests: Record<string, unknown>[] = [];
  const comms = fakeComms((_announce, fe) => {
    const push = comms.sentToFrontend.push.bind(comms.sentToFrontend);
    // Answers each request as the app does: the folder's files that the SQL reads.
    comms.sentToFrontend.push = (...sent) => {
      const n = push(...sent);
      for (const { data } of sent) {
        requests.push(data);
        const loaded = (data.loaded ?? []) as string[];
        const asked = data.op === 'read' ? [String(data.path)] : filePaths(String(data.sql));
        const names = asked.filter(f => f in folder && !loaded.includes(f));
        const buffers = names.map(f => new TextEncoder().encode(folder[f]));
        queueMicrotask(() => fe.sendFromFrontend({ id: data.id, names }, buffers));
      }
      return n;
    };
  });
  const jupyter: SqlPreloadJupyter = { sql, comm: comms.api };
  const cells = {
    sqlCell: async (statements: readonly { strings: readonly string[] }[]) => {
      for (const { strings } of statements) await run(strings.join(''));
    },
  };
  installSqlFiles(jupyter, { cells });
  return {
    sql: jupyter.sql!,
    cells: cells as SqlCellHost,
    state,
    folder,
    held,
    requests,
    get duck() {
      return duck;
    },
    /** What `select * from` the file gives. */
    read: async (name: string) => (await jupyter.sql!.query(`select * from '${name}'`)) as string[],
  };
}

describe('installSqlFiles preload: copy ... to (#1653)', () => {
  it('replaces the file an earlier copy wrote', async () => {
    const { sql, held, read } = kernel();
    await sql.query("copy (first) to 'z.csv'");
    await sql.query("copy (second) to 'z.csv'");
    expect(await read('z.csv')).toEqual(['second']);
    expect([...held.keys()]).toEqual(['z.csv']);
  });

  it('replaces a file of the folder, and a later load keeps the written one', async () => {
    const { sql, held } = kernel({ 'runs.csv': 'folder' });
    await sql.query("copy (new) to 'runs.csv'");
    await sql.load('t', 'runs.csv');
    expect(held.get('runs.csv')).toBe('new');
  });

  it('lets a copy read the file it writes', async () => {
    const { sql, read } = kernel({ 'runs.csv': 'folder' });
    await sql.query("copy (from 'runs.csv') to 'runs.csv'");
    expect(await read('runs.csv')).toEqual(['copy of folder']);
  });

  it('leaves nothing of a failed copy to a new name, so the folder file is read next', async () => {
    const { sql, held, read } = kernel({ 'runs.csv': 'folder' });
    await expect(sql.query("copy (error()) to 'runs.csv'")).rejects.toThrow(
      'Invalid Input Error writing runs.csv',
    );
    expect([...held.keys()]).toEqual([]);
    expect(await read('runs.csv')).toEqual(['folder']);
  });

  it('keeps the old content when a copy over a file fails, and drops the temporary one', async () => {
    const { sql, held, read } = kernel({}, { 'z.csv': 'old' });
    await expect(sql.query("copy (error()) to 'z.csv'")).rejects.toThrow('writing z.csv');
    expect([...held.keys()]).toEqual(['z.csv']);
    expect(await read('z.csv')).toEqual(['old']);
  });

  it('drops a temporary file DuckDB still had open before the next copy', async () => {
    const { sql, held, duck } = kernel();
    duck.busy.add('__ganymede_copy_1_z.csv');
    await expect(sql.query("copy (error()) to 'z.csv'")).rejects.toThrow('writing z.csv');
    expect([...held.keys()]).toEqual(['__ganymede_copy_1_z.csv']);
    duck.busy.clear();
    await sql.query("copy (ok) to 'z.csv'");
    expect([...held.keys()]).toEqual(['z.csv']);
  });

  it("doesn't touch a person's own tmp_ file", async () => {
    const { sql, held } = kernel({}, { 'z.csv': 'old', 'tmp_z.csv': 'mine' });
    await sql.query("copy (new) to 'z.csv' (use_tmp_file false)");
    expect(Object.fromEntries(held)).toEqual({ 'z.csv': 'new', 'tmp_z.csv': 'mine' });
  });

  it.each([
    ["COPY (v) TO 'z.csv'", 'z.csv'],
    ["Copy (v)\n-- why\nTo /* here */ 'd/z.csv' (format csv);", 'd/z.csv'],
    ['copy (v) to "z.csv"', 'z.csv'],
    ['copy (v) to outfile', 'outfile'],
    ['copy t to res.csv', 'res.csv'],
    ['copy t to "Res" . "CSV" (header)', 'Res.CSV'],
    ['copy t to é.csv', 'é.csv'],
    ['copy (v) to res.csv with (header)', 'res.csv'],
    ["copy t to 'z.csv' WITH csv header", 'z.csv'],
    ["copy (v) to 'it''s.csv'", "it's.csv"],
    // Names `globFiles` takes as patterns still match themselves.
    ["copy (v) to 'd*/z[1].csv'", 'd*/z[1].csv'],
  ])('replaces the target of %j', async (statement, target) => {
    const { sql, held, duck } = kernel({}, { [target]: 'old' });
    await sql.query(statement);
    expect([...held.keys()]).toEqual([target]);
    expect(held.get(target)).not.toBe('old');
    expect(duck.ran).toHaveLength(1);
  });

  /** `statement` as DuckDB gets it: its last `'z.csv'` swapped for the temporary name. */
  const rewritten = (statement: string) => {
    const at = statement.lastIndexOf("'z.csv'");
    return `${statement.slice(0, at)}'__ganymede_copy_1_z.csv'${statement.slice(at + 7)}`;
  };

  it.each([
    "-- a; 'comment'\ncopy (v) to 'z.csv'",
    " /* a /* ; */ copy (x) to 'no.csv' */ copy (v) to 'z.csv'",
    "copy (v /* /* ) to 'no.csv' */ */) to 'z.csv'",
    "copy (v) to 'z.csv' /* a /* b */ ; select 1 */",
    "copy (v) to 'z.csv';",
    "copy (v) to 'z.csv' ; ; -- done; select 1",
    "copy (v) -- ; to 'no.csv'\rto 'z.csv'",
    // A `to`, `)` or `;` that isn't the statement's.
    "copy (select 1 as to) to 'z.csv'",
    "copy (select ') to ''no.csv'';') to 'z.csv'",
    "copy (select E'a\\'; to x') to 'z.csv'",
    "copy (select e'a'';\\\\') to 'z.csv'",
    'copy (select 1 as "a"") to x;") to \'z.csv\'',
    "copy (select $$it's; to x$$) to 'z.csv'",
    "copy (select $q$ $$) to 'no.csv'; $q$) to 'z.csv'",
    "copy (select 1 as a$$) to 'z.csv'",
    "copy (select $1) to 'z.csv'",
  ])('reads %j as DuckDB does', async statement => {
    const { sql, duck } = kernel();
    await sql.query(statement).catch(() => {
      // The stand-in can't run all of these; what reaches it is the point.
    });
    expect(duck.ran).toEqual([rewritten(statement)]);
  });

  it('writes the temporary file in the folder of the target', async () => {
    const { sql, duck } = kernel();
    await sql.query("copy (v) to 'd/z.csv'");
    expect(duck.ran).toEqual(["copy (v) to 'd/__ganymede_copy_1_z.csv'"]);
  });

  // The first statement of the database, so that only it can have the copy fixed.
  it.each([
    ['the tag', (k: ReturnType<typeof kernel>) => k.sql`copy (v) to 'out.txt'`],
    [
      'a %%sql cell',
      (k: ReturnType<typeof kernel>) =>
        k.cells.sqlCell!([{ strings: ["copy (v) to 'out.txt'"], values: [] }]),
    ],
  ])('replaces the file of a copy run through %s', async (_, copy) => {
    const k = kernel();
    await copy(k);
    expect(k.duck.ran).toEqual(["copy (v) to '__ganymede_copy_1_out.txt'"]);
  });

  it("leaves a prepared statement's values alone", async () => {
    const { sql, duck } = kernel();
    const conn = (await sql.connection()) as Conn;
    const statement = await conn.prepare('select ?');
    await statement.query("copy (v) to 'z.csv'");
    expect(duck.calls.at(-1)).toEqual(["copy (v) to 'z.csv'"]);
  });

  type Conn = ReturnType<typeof duckFiles>['conn'];

  it('rewrites a copy with a 12 MB string in it', async () => {
    const { sql, duck } = kernel();
    const statement = `copy (select '${'x '.repeat(6_000_000)}' as a) to 'z.csv'`;
    await sql.query(statement);
    expect(duck.ran[0] === rewritten(statement)).toBe(true);
  });

  it.each([
    "select 'copy (x) to y' as t",
    'alter table copy rename to u',
    'create table copy_of as select 1',
    "copy t from 'in.csv'",
    'copy from database memory to other',
    // Only one statement is rewritten.
    "select 1; copy (v) to 'z.csv'",
    "copy (v) to 'z.csv'; select 1",
    "copy (v) to 'z.csv' (header); select 1",
    'copy t to a.',
    "copy (v) to 'z.csv'; copy (w) to 'y.csv'",
    // Something doesn't end.
    "copy (v) to 'z.csv",
    'copy (v) to "z.csv',
    "copy (v) to 'z.csv' /* open",
    "copy (v) to 'z.csv' /* a /* b */",
    "copy (v) to 'z.csv' (delimiter E'\\')",
    "copy (v) to 'z.csv' (null $q$)",
    "copy (v) to 'https://example.com/z.csv'",
    "copy (v) to 'out' (format csv, partition_by (x))",
    'copy (v) to \'out\' (format csv, "partition_by" x)',
    'copy t to out.csv with partition by (x)',
    "copy (v) to 'out' (per_thread_output)",
    "copy (v) to 'out.csv' (file_size_bytes 10)",
    "copy (v) to 'out.parquet' (row_groups_per_file 1)",
    "copy (v) to 'out.csv' (return_files)",
    "copy (v) to 'out.csv' (return_stats)",
    'copy t to a.b.csv',
    "copy t to 'z.csv' csv header",
    'copy (v) to stdout',
    'copy (v) to STDIN',
    "copy (v) to ''",
    // `globFiles` doesn't find these under the name they were written with.
    "copy (v) to 'a\\b.csv'",
    "copy (v) to '~z.csv'",
  ])('runs %j as written', async text => {
    const { sql, duck } = kernel();
    await sql.query(text).catch(() => {
      // The stand-in can't run all of these; what reaches it is the point.
    });
    expect(duck.ran).toEqual([text]);
    expect(duck.bindings.dropFile).not.toHaveBeenCalled();
  });

  it('wraps the connection a person asks for, once, and a new one after close', async () => {
    const { sql, held } = kernel();
    const first = (await sql.connection()) as Conn;
    const { send } = first;
    expect((await sql.connection()) as Conn).toBe(first);
    expect(first.send).toBe(send);
    await first.query("copy (one) to 'z.csv'");
    await first.query("copy (two) to 'z.csv'");
    expect(held.get('z.csv')).toBe('two');

    await sql.close();
    const second = (await sql.connection()) as Conn;
    expect(second).not.toBe(first);
    await second.query("copy (three) to 'z.csv'");
    await second.query("copy (four) to 'z.csv'");
    expect(held.get('z.csv')).toBe('four');
  });

  const OFF = 'set enable_external_file_cache = false';
  const ON = 'set enable_external_file_cache = true';

  it('empties the file cache before the statement that follows a replaced file', async () => {
    const { sql, duck } = kernel({ 'runs.parquet': 'folder' });
    await sql.query("copy (new) to 'z.parquet'");
    // Not straight after the copy: a query then would end its streamed result.
    expect(duck.ran).toHaveLength(1);
    await sql.query("select * from 'z.parquet'");
    expect(duck.ran.slice(-3)).toEqual([OFF, ON, "select * from 'z.parquet'"]);
    await sql.query("select * from 'z.parquet'");
    expect(duck.ran.filter(s => s === OFF)).toHaveLength(1);

    // A file of the folder read again may have changed there.
    await sql.load('t', 'runs.parquet');
    expect(duck.ran.filter(s => s === OFF)).toHaveLength(1);
    await sql.load('t', 'runs.parquet');
    expect(duck.ran.filter(s => s === OFF)).toHaveLength(2);
  });

  it('leaves the file cache off when a person turned it off', async () => {
    const { sql, duck } = kernel();
    duck.cached.on = false;
    await sql.query("copy (new) to 'z.parquet'");
    await sql.query("select * from 'z.parquet'");
    expect(duck.ran).not.toContain(ON);
  });

  it("reports a copy whose new content can't be put in place", async () => {
    const { sql, held, duck } = kernel({}, { 'z.csv': 'old' });
    duck.bindings.registerFileBuffer = async () => {
      throw new Error('out of memory');
    };
    await expect(sql.query("copy (new) to 'z.csv'")).rejects.toThrow('out of memory');
    expect([...held]).toEqual([['z.csv', 'old']]);
  });

  it("doesn't start a copy canceled while it waits its turn", async () => {
    const { sql, duck } = kernel();
    const conn = (await sql.connection()) as ReturnType<typeof duckFiles>['conn'];
    const sent = conn.send("copy (v) to 'z.csv'", true);
    await conn.cancelSent();
    await expect(sent).rejects.toThrow('interrupted');
    expect(duck.ran).toEqual([]);
  });

  it('leaves the target when a copy rightly writes no file', async () => {
    const k = kernel({}, { 'z.csv': 'old' });
    const { sql, held } = k;
    for (const target of ['z.csv', 'new.csv']) {
      await expect(
        sql.query(`copy (select 1 where false) to '${target}' (write_empty_file false)`),
      ).resolves.toEqual(['Count']);
    }
    expect([...held]).toEqual([['z.csv', 'old']]);
    // There was no temporary file to drop.
    expect(k.duck.bindings.dropFile).not.toHaveBeenCalled();
  });

  it('empties the file cache before a prepared statement is made or run', async () => {
    const { sql, duck } = kernel();
    const conn = (await sql.connection()) as Conn;
    const select = "select * from 'z.parquet'";
    await sql.query("copy (one) to 'z.parquet'");
    const statement = await conn.prepare(select);
    expect(duck.ran.slice(-2)).toEqual([OFF, ON]);
    for (const run of [statement.query, statement.send]) {
      await sql.query("copy (two) to 'z.parquet'");
      await expect(run()).resolves.toEqual(['two']);
      expect(duck.ran.slice(-3)).toEqual([OFF, ON, select]);
    }
  });

  const SETTING = "select current_setting('enable_external_file_cache') as v";

  it.each([SETTING, OFF])('runs the statement when DuckDB refuses %j', async refused => {
    const { sql, duck } = kernel();
    duck.refused.add(refused);
    await sql.query("copy (new) to 'z.parquet'");
    await expect(sql.query("select * from 'z.parquet'")).resolves.toEqual(['new']);
    await expect(sql.query("select * from 'z.parquet'")).resolves.toEqual(['new']);
    // Given up for that file, not tried before every statement.
    expect(duck.ran.filter(s => s === refused)).toHaveLength(1);
  });

  it('turns the file cache back on later when that fails', async () => {
    const { sql, duck } = kernel();
    duck.refused.add(ON);
    await sql.query("copy (one) to 'z.parquet'");
    await sql.query("copy (two) to 'z.parquet'");
    await expect(sql.query("select * from 'z.parquet'")).resolves.toEqual(['two']);
    expect(duck.cached.on).toBe(false);
    duck.refused.clear();
    await sql.query("select * from 'z.parquet'");
    expect(duck.cached.on).toBe(true);
  });

  it.each(["select * from 'z.parquet'", "copy (v) to 'y.csv'"])(
    "doesn't run %j canceled while the cache is emptied",
    async text => {
      const { sql, duck } = kernel();
      const conn = (await sql.connection()) as Conn;
      await sql.query("copy (new) to 'z.parquet'");
      duck.hooks.reading = () => conn.cancelSent();
      const ran = duck.ran.length;
      await expect(conn.send(text, true)).rejects.toThrow('interrupted');
      expect(duck.ran.slice(ran)).toEqual([SETTING, OFF, ON]);
    },
  );

  it("drops a canceled copy's file before any next statement", async () => {
    const { sql, held, duck } = kernel();
    duck.pinned.add('__ganymede_copy_1_z.csv');
    await expect(sql.query("copy (error()) to 'z.csv'")).rejects.toThrow('writing z.csv');
    expect([...held.keys()]).toEqual(['__ganymede_copy_1_z.csv']);
    await sql.query('select 2');
    expect([...held.keys()]).toEqual([]);
    // Dropped: nothing more is due before the statements after.
    await sql.query('select 3');
    expect(duck.ran.filter(s => s === 'select 1')).toHaveLength(1);
  });

  it("runs the statement when the query that lets go of a copy's file fails", async () => {
    const { sql, duck } = kernel();
    duck.pinned.add('__ganymede_copy_1_z.csv');
    await expect(sql.query("copy (error()) to 'z.csv'")).rejects.toThrow('writing z.csv');
    duck.refused.add('select 1');
    await expect(sql.query('select 2')).resolves.toEqual([]);
  });

  /** A promise and what settles it. */
  const gate = () => {
    let open!: () => void;
    return { opened: new Promise<void>(resolve => (open = resolve)), open: () => open() };
  };

  it('takes a load and a copy at once after a close that is not awaited', async () => {
    const { sql, held, duck, read } = kernel({ 'runs.csv': 'folder' });
    const hung = vi.fn(() => new Promise<never>(() => {}));
    duck.bindings.copyFileToBuffer = hung;
    sql.query("copy (v) to 'z.csv'").catch(() => {
      // Never settles.
    });
    await vi.waitFor(() => expect(hung).toHaveBeenCalled());
    const closing = sql.close();
    await Promise.all([sql.load('t', 'runs.csv'), sql.query("copy (new) to 'y.csv'")]);
    await closing;
    expect(held.get('runs.csv')).toBe('folder');
    expect(await read('y.csv')).toEqual(['new']);
  });

  it.each(['copyFileToBuffer', 'registerFileBuffer'] as const)(
    'takes new copies and files after close, when %s never settles',
    async method => {
      const { sql, held, duck, read } = kernel({ 'runs.csv': 'folder' });
      const hung = vi.fn(() => new Promise<never>(() => {}));
      duck.bindings[method] = hung;
      const hanging =
        method === 'copyFileToBuffer'
          ? sql.query("copy (v) to 'z.csv'")
          : sql.load('t', 'runs.csv');
      hanging.catch(() => {
        // Never settles.
      });
      await vi.waitFor(() => expect(hung).toHaveBeenCalled());
      await sql.close();
      await sql.load('t', 'runs.csv');
      await sql.query("copy (new) to 'y.csv'");
      expect(held.get('runs.csv')).toBe('folder');
      expect(await read('y.csv')).toEqual(['new']);
    },
  );

  it("keeps a closed database's copies out of the next one's files", async () => {
    const k = kernel({ 'y.csv': 'folder', 'z.csv': 'folder' });
    const { sql, held } = k;
    await sql.connection();
    const old = k.duck;
    const { opened, open } = gate();
    // The closed database takes the bytes, late, and keeps them to itself.
    const register = vi.fn(() => opened);
    old.bindings.registerFileBuffer = register;
    old.busy.add('__ganymede_copy_1_y.csv');
    // The second still waits its turn at the close.
    const copies = Promise.all([
      sql.query("copy (v) to 'y.csv'"),
      sql.query("copy (v) to 'z.csv'"),
    ]);
    await vi.waitFor(() => expect(register).toHaveBeenCalled());
    await sql.close();
    // The next one has a temporary file to drop, which isn't the old one's to try.
    const next = '__ganymede_copy_2_w.csv';
    await sql.connection();
    k.duck.pinned.add(next);
    await expect(sql.query("copy (error()) to 'w.csv'")).rejects.toThrow('writing w.csv');
    open();
    await copies;
    expect(old.bindings.dropFile).not.toHaveBeenCalledWith(next);
    await sql.load('t', 'y.csv');
    await sql.load('t', 'z.csv');
    expect(Object.fromEntries(held)).toEqual({ 'y.csv': 'folder', 'z.csv': 'folder' });
  });

  it('keeps a written file over the folder one read before it', async () => {
    const { sql, held, requests } = kernel({ 'runs.csv': 'folder' });
    await sql.load('t', 'runs.csv');
    await sql.query("copy (new) to 'runs.csv'");
    await sql.load('t', 'runs.csv');
    expect(held.get('runs.csv')).toBe('new');
    // The app isn't asked for it either.
    await sql.query("select * from 'runs.csv'");
    expect(requests.at(-1)!.loaded).toContain('runs.csv');
  });

  it.each(['globFiles', 'registerFileBuffer', 'copyFileToBuffer', 'dropFile'] as const)(
    'leaves a DuckDB that lacks %s as it was',
    async method => {
      const { sql, duck } = kernel();
      Reflect.deleteProperty(duck.bindings, method);
      await sql.query("copy (v) to 'z.csv'");
      expect(duck.ran).toEqual(["copy (v) to 'z.csv'"]);
    },
  );

  it('passes the stream flag on, whether a statement waits or not', async () => {
    const { sql, duck } = kernel();
    const conn = (await sql.connection()) as Conn;
    await conn.send('select 0', true);
    await Promise.all([conn.send("copy (v) to 'z.csv'", true), conn.send('select 2', true)]);
    expect(duck.calls.filter(c => !String(c[0]).includes('file_cache'))).toEqual([
      ['select 0', true],
      ["copy (v) to '__ganymede_copy_1_z.csv'", true],
      ['select 2', true],
    ]);
  });

  it('sends a statement straight on when no copy is ahead', async () => {
    const { sql, duck } = kernel();
    const conn = (await sql.connection()) as Conn;
    await conn.query("copy (v) to 'z.csv'");
    await conn.query('select 1');
    const globFiles = vi.spyOn(duck.bindings, 'globFiles');
    const sent = conn.send('select 2', true);
    // Not a turn later: DuckDB has it already.
    expect(duck.calls.at(-1)).toEqual(['select 2', true]);
    await sent;
    expect(globFiles).not.toHaveBeenCalled();
  });

  it.each([
    ['a new file', {}],
    ['a file DuckDB has', { 'z.csv': 'old' }],
  ])('keeps statements behind a copy sent before them: %s', async (_, files) => {
    const read = "select * from 'z.csv'";
    const both = kernel({}, files);
    await expect(
      Promise.all([both.sql.query("copy (new) to 'z.csv'"), both.sql.query(read)]),
    ).resolves.toEqual([['Count'], ['new']]);

    const { sql } = kernel({}, files);
    const conn = (await sql.connection()) as Conn;
    const copy = conn.query("copy (new) to 'z.csv'");
    const first = conn.query(read);
    // Nor does a later copy get ahead of the read that waits.
    const later = conn.query("copy (newer) to 'z.csv'");
    await copy;
    const last = conn.query(read);
    await expect(Promise.all([first, later, last])).resolves.toEqual([
      ['new'],
      ['Count'],
      ['newer'],
    ]);
  });

  it('keeps a prepared statement behind a copy sent before it', async () => {
    const { sql } = kernel({}, { 'z.csv': 'old' });
    const conn = (await sql.connection()) as Conn;
    const statement = await conn.prepare("select * from 'z.csv'");
    await expect(
      Promise.all([
        conn.query("copy (new) to 'z.csv'"),
        statement.query(),
        conn.query("copy (newer) to 'z.csv'"),
        conn.prepare('select 1').then(() => statement.send()),
      ]),
    ).resolves.toEqual([['Count'], ['new'], ['Count'], ['newer']]);
  });

  it.each([
    ['a query', (sql: PreloadSql) => sql.query('select 2'), 'select 2'],
    [
      'a load',
      (sql: PreloadSql) => sql.load('t', 'https://example.com/a'),
      "create table t as select * from 'https://example.com/a'",
    ],
  ])('keeps %s behind a copy that waits for the connection', async (_, next, ran) => {
    const { sql, duck } = kernel();
    // The stand-in has no file of that URL.
    await Promise.allSettled([sql.query("copy (v) to 'out.txt'"), next(sql)]);
    expect(duck.ran.filter(s => !s.includes('file_cache'))).toEqual([
      "copy (v) to '__ganymede_copy_1_out.txt'",
      ran,
    ]);
  });

  it('asks for the connection again after it failed', async () => {
    const k = kernel();
    k.state.failOpen = true;
    await expect(k.sql.query("copy (v) to 'z.csv'")).rejects.toThrow('no DuckDB');
    await k.sql.query('select 2');
    expect(k.duck.ran).toEqual(['select 2']);
  });

  it('stops a statement canceled while it waits for a copy', async () => {
    const { sql, duck } = kernel();
    const conn = (await sql.connection()) as Conn;
    const { opened, open } = gate();
    const read = duck.bindings.copyFileToBuffer;
    duck.bindings.copyFileToBuffer = async name => {
      await opened;
      return read(name);
    };
    const copy = conn.query("copy (v) to 'z.csv'");
    const next = conn.query('select 2');
    next.catch(() => {
      // Asserted below.
    });
    await vi.waitFor(() => expect(duck.ran).toHaveLength(1));
    await conn.cancelSent();
    open();
    await copy;
    await expect(next).rejects.toThrow('interrupted');
    expect(duck.ran).not.toContain('select 2');
  });

  it('names a file only a query wrote as one DuckDB has', async () => {
    const { sql, requests } = kernel();
    await sql.query("copy (new) to 'x.csv'");
    await sql.query("select * from 'x.csv'");
    expect(requests.at(-1)!.loaded).toContain('x.csv');
  });
});

describe('installSqlFiles preload: what counts as written (#1657)', () => {
  it('reads the folder again after close, whatever was written before', async () => {
    const { sql, held } = kernel({ 'runs.csv': 'folder' }, { 'runs.csv': 'written' });
    // Seen in DuckDB and not registered by the preload: a query's own.
    await sql.load('t', 'runs.csv');
    expect(held.get('runs.csv')).toBe('written');
    await sql.close();
    await sql.load('t', 'runs.csv');
    expect(held.get('runs.csv')).toBe('folder');
  });

  /** Long enough for all that isn't held back to run. */
  const settle = () => new Promise(resolve => setTimeout(resolve, 10));

  it('never takes a folder file for a written one when two requests overlap', async () => {
    const { sql, folder, held, duck } = kernel({ 'runs.csv': 'before' });
    const register = duck.bindings.registerFileBuffer;
    let answer!: () => void;
    const answered = new Promise<void>(resolve => (answer = resolve));
    // DuckDB has the first request's file, and hasn't said so yet.
    duck.bindings.registerFileBuffer = async (name, bytes) => {
      await register(name, bytes);
      await answered;
    };
    const first = sql.load('a', 'runs.csv');
    await vi.waitFor(() => expect(held.get('runs.csv')).toBe('before'));
    const second = sql.load('b', 'runs.csv');
    await settle();
    answer();
    await Promise.all([first, second]);
    folder['runs.csv'] = 'after';
    await sql.load('t', 'runs.csv');
    expect(held.get('runs.csv')).toBe('after');
  });

  it("doesn't let a registration that overlaps a copy replace what it writes", async () => {
    const { sql, held, duck } = kernel({ 'runs.csv': 'folder' });
    const globFiles = duck.bindings.globFiles;
    let answer!: () => void;
    const answered = new Promise<void>(resolve => (answer = resolve));
    let asked = false;
    // The registration is told DuckDB lacks the file, and the answer is slow.
    duck.bindings.globFiles = async path => {
      const found = await globFiles(path);
      if (path === 'runs.csv' && !asked) {
        asked = true;
        await answered;
      }
      return found;
    };
    const load = sql.load('t', 'runs.csv');
    await vi.waitFor(() => expect(asked).toBe(true));
    const copy = sql.query("copy (new) to 'runs.csv'");
    await settle();
    answer();
    await Promise.all([load, copy]);
    await sql.load('t', 'runs.csv');
    expect(held.get('runs.csv')).toBe('new');
  });
});
