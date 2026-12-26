// The Python client (`import ganymede`, clients/python) in the in-app Python
// kernel (#1096): bundled with the app, so it imports offline with no install.
// Needs no server, only the production build, like pyodide-kernel.spec.ts.
//
// The second test drives `kernel.html`, the Apple apps' kernel web view, as
// the server's runs do: a start with the run's parameters, then Jupyter
// messages. It checks what crates/ganymede-cli/tests/conformance.rs checks of
// a kernel, as far as it applies to one the app starts:
//
// - parameters arrive and results come back (`run_contract_through_execute`),
//   but not through `ganymede execute` itself, its `--results` line or the
//   `metadata.ganymede.params` it records: those are the server's, and no
//   server launches this kernel;
// - a table's shape, and paging it over `ganymede.table.v1`, in full;
// - not `run_contract_through_the_run_endpoint`: the run endpoint starts
//   server kernels, and the app sends a run's parameters with the start;
// - not the host API scenario: it needs a server, so kernel-host-subshells.spec.ts
//   makes those calls;
// - not the device scenario: the page answers it, not the kernel's caller, so
//   the third test here makes those calls through the app's page.
import { readFileSync } from 'node:fs';
import { expect, type Locator, type Page, test } from '@playwright/test';
import { statusLine, useThisBrowser, waitForIdle, waitForReady } from './helpers';

test.use({ serviceWorkers: 'allow' });

const EXTERNAL_PY_HOSTS = /^https?:\/\/(cdn\.jsdelivr\.net|pypi\.org|files\.pythonhosted\.org)\//;
const APP_VERSION = (JSON.parse(readFileSync('package.json', 'utf8')) as { version: string })
  .version;
const TABLE_MIME = 'application/vnd.dataresource+json';
const RESULT_MIME = 'application/vnd.ganymede.result+json';

/**
 * Fails every request to where Python packages come from, and records it.
 * Playwright's WebKit bypasses `context.route()` once a service worker claims
 * the page (playwright.config.ts), so for the test that opens the app, "nothing
 * was fetched" is proven in Chromium only. `kernel.html` has no service worker.
 */
async function offline(page: Page): Promise<string[]> {
  const asked: string[] = [];
  await page.context().route(EXTERNAL_PY_HOSTS, route => {
    asked.push(route.request().url());
    return route.abort();
  });
  return asked;
}

async function runCell(page: Page, code: string, index: number): Promise<Locator> {
  const cell = page.locator('.jp-CodeCell').nth(index);
  await expect(cell).toBeVisible({ timeout: 30_000 });
  await cell.locator('.cm-content').click();
  await page.keyboard.insertText(code);
  await page.keyboard.press('Shift+Enter');
  return cell;
}

const output = (cell: Locator, text: string) =>
  cell.locator('.jp-OutputArea-output').filter({ hasText: text });

test('import ganymede works offline, and the app pages and sorts its pandas table', async ({
  page,
}) => {
  test.setTimeout(240_000);
  const asked = await offline(page);

  await page.goto('/');
  await useThisBrowser(page);
  await expect(page.getByRole('button', { name: /This browser/ })).toBeVisible({ timeout: 60_000 });
  await page.getByRole('button', { name: 'New Notebook' }).first().click();
  await expect(page.locator('.jp-Cell').first()).toBeVisible({ timeout: 60_000 });
  await waitForReady(page);
  await statusLine(page).click();
  await page.getByRole('menuitemradio', { name: 'Python (Pyodide)' }).click();
  await expect(statusLine(page)).toHaveAccessibleName(/Python \(Pyodide\)/, { timeout: 30_000 });

  // No run, so no parameters. The version is the app's.
  const first = await runCell(
    page,
    [
      'import ganymede',
      'from importlib.metadata import version',
      'print("params", ganymede.params(), "version", version("ganymede-client"))',
    ].join('\n'),
    0,
  );
  await expect(output(first, `params {} version ${APP_VERSION}`)).toBeVisible({
    timeout: 120_000,
  });
  await waitForIdle(page, 60_000);

  const second = await runCell(page, 'ganymede.result("weekday_drop", -0.19)', 1);
  await expect(output(second, 'weekday_drop = -0.19')).toBeVisible({ timeout: 30_000 });
  await waitForIdle(page, 30_000);

  const third = await runCell(
    page,
    [
      'import pandas as pd',
      'df = pd.DataFrame({"n": range(2500), "name": [f"row {i}" for i in range(2500)]})',
      'ganymede.table(df, title="Crossings")',
    ].join('\n'),
    2,
  );
  const table = third.locator('.gm-table');
  const footer = table.locator('.gm-table-footer span');
  const firstCell = table.locator('tbody tr').first().locator('td').first();
  await expect(footer).toHaveText('Rows 1–50 of 2,500', { timeout: 60_000 });
  await expect(table.locator('thead .gm-table-name')).toHaveText(['n', 'name']);
  await waitForIdle(page, 30_000);

  // Past the 1,000 rows the output holds: the kernel sends them.
  for (let i = 0; i < 20; i++) await table.getByRole('button', { name: 'Next rows' }).click();
  await expect(footer).toHaveText('Rows 1,001–1,050 of 2,500');
  await expect(firstCell).toHaveText('1000');

  // Sorting covers the whole table.
  await table.getByTitle('Sort by n', { exact: true }).click();
  await table.getByTitle('Sort by n', { exact: true }).click();
  await expect(firstCell).toHaveText('2499');
  await expect(footer).toHaveText('Rows 1–50 of 2,500');
  expect(asked).toEqual([]);
});

test('a Python cell reaches the device through the page, and waits for a dialog', async ({
  page,
}) => {
  test.setTimeout(240_000);
  // The app's remote handler, as DeviceBridge answers, recording each call.
  await page.addInitScript(() => {
    const sent: string[] = [];
    Object.assign(window, {
      deviceSent: sent,
      webkit: {
        messageHandlers: {
          deviceRemote: {
            async postMessage(m: { method?: string }) {
              sent.push(m.method ?? '');
              if (m.method === 'hello') {
                return {
                  result: {
                    platform: 'ipados',
                    appVersion: 'e2e',
                    capabilities: ['clipboard.readText', 'ui.confirm', 'location.current'],
                  },
                };
              }
              if (m.method === 'clipboard.readText') return { result: 'from the app' };
              // A dialog stays up a while, as a person reads it.
              await new Promise(done => setTimeout(done, 500));
              return { result: true };
            },
          },
        },
      },
    });
  });
  const asked = await offline(page);
  await page.goto('/');
  await useThisBrowser(page);
  await expect(page.getByRole('button', { name: /This browser/ })).toBeVisible({ timeout: 60_000 });
  await page.getByRole('button', { name: 'New Notebook' }).first().click();
  await expect(page.locator('.jp-Cell').first()).toBeVisible({ timeout: 60_000 });
  await waitForReady(page);
  await statusLine(page).click();
  await page.getByRole('menuitemradio', { name: 'Python (Pyodide)' }).click();
  await expect(statusLine(page)).toHaveAccessibleName(/Python \(Pyodide\)/, { timeout: 30_000 });

  const cell = await runCell(
    page,
    [
      'import ganymede',
      'd = await ganymede.device(timeout=60)',
      'text = await d.clipboard.read_text(timeout=60)',
      'ok = await d.ui.confirm("Go ahead?", timeout=60)',
      'outside = (await __import__("asyncio").gather(d.call("location.current"), return_exceptions=True))[0]',
      'print("device", d.platform, text, ok, outside.code)',
    ].join('\n'),
    0,
  );
  await expect(output(cell, 'device ipados from the app True unavailable')).toBeVisible({
    timeout: 120_000,
  });
  // The method outside the remote subset never left the kernel.
  expect(
    await page.evaluate(() => (window as unknown as { deviceSent: string[] }).deviceSent),
  ).toEqual(['hello', 'clipboard.readText', 'ui.confirm']);
  expect(asked).toEqual([]);
});

interface Message {
  header: { msg_id: string; msg_type: string };
  parent_header: { msg_id?: string };
  content: Record<string, unknown>;
}

type Bundle = Record<string, unknown>;

/** The paging id of a cut table's output. */
const pageOf = (bundle: Bundle): string =>
  (bundle[TABLE_MIME] as { ganymede: { page: string } }).ganymede.page;

/** A Python kernel on `kernel.html`, started as the app starts one. */
async function hostKernel(page: Page, id: string, params?: string) {
  await page.evaluate(
    start => {
      (
        window as unknown as { ganymedeKernelHost: { deliver(m: unknown): void } }
      ).ganymedeKernelHost.deliver(start);
    },
    { kernel: id, op: 'start', run: 1, name: 'python', allowPackageInstalls: false, params },
  );

  const received = (): Promise<Message[]> =>
    page.evaluate(
      kernel =>
        (window as unknown as { posted: { kernel?: string; op: string; json?: string }[] }).posted
          .filter(m => m.kernel === kernel && m.op === 'message')
          .map(m => JSON.parse(m.json!) as Message),
      id,
    );

  let sent = 0;
  const send = async (type: string, content: Record<string, unknown>): Promise<string> => {
    const msgId = `${id}-${++sent}`;
    const json = JSON.stringify({
      header: {
        msg_id: msgId,
        msg_type: type,
        session: id,
        username: '',
        date: new Date().toISOString(),
        version: '5.3',
      },
      parent_header: {},
      metadata: {},
      content,
      buffers: [],
    });
    await page.evaluate(
      m => {
        (
          window as unknown as { ganymedeKernelHost: { deliver(m: unknown): void } }
        ).ganymedeKernelHost.deliver(m);
      },
      { kernel: id, op: 'send', channel: 'shell', json },
    );
    return msgId;
  };

  /** A `debug_request`, as the Variables view sends; returns the reply's body. */
  const debug = async (command: string, args: Record<string, unknown>) => {
    const msgId = await send('debug_request', {
      type: 'request',
      seq: sent + 1,
      command,
      arguments: args,
    });
    const reply = async () =>
      (await received()).find(
        m => m.parent_header.msg_id === msgId && m.header.msg_type === 'debug_reply',
      );
    await expect.poll(async () => Boolean(await reply()), { timeout: 60_000 }).toBe(true);
    const { content } = (await reply())!;
    expect(content.success, command).toBe(true);
    return content.body as { data: Bundle };
  };

  /** Runs `code`; returns what it published once the kernel is done with it. */
  const run = async (code: string): Promise<Bundle[]> => {
    const msgId = await send('execute_request', {
      code,
      silent: false,
      store_history: true,
      user_expressions: {},
      allow_stdin: false,
      stop_on_error: true,
    });
    const mine = async () => (await received()).filter(m => m.parent_header.msg_id === msgId);
    await expect
      .poll(
        async () => {
          const messages = await mine();
          return (
            messages.some(m => m.header.msg_type === 'execute_reply') &&
            messages.some(
              m => m.header.msg_type === 'status' && m.content.execution_state === 'idle',
            )
          );
        },
        { timeout: 120_000 },
      )
      .toBe(true);
    const messages = await mine();
    const reply = messages.find(m => m.header.msg_type === 'execute_reply')!;
    expect(reply.content, code).toMatchObject({ status: 'ok' });
    return messages
      .filter(m =>
        ['display_data', 'execute_result', 'update_display_data'].includes(m.header.msg_type),
      )
      .map(m => m.content.data as Bundle);
  };

  /** What the kernel has sent on comm `comm`, as `[msg_type, data]`. */
  const onComm = async (comm: string): Promise<[string, Record<string, unknown>][]> =>
    (await received())
      .filter(m => ['comm_msg', 'comm_close'].includes(m.header.msg_type))
      .filter(m => m.content.comm_id === comm)
      .map(m => [m.header.msg_type, m.content.data as Record<string, unknown>]);

  return { run, send, onComm, received, debug };
}

/**
 * Opens `kernel.html` as the app's kernel web view does, collecting what it
 * posts. Not `isolated` runs Python in the Comlink Worker, not the coincident one.
 */
async function kernelPage(page: Page, isolated = true) {
  if (!isolated) {
    await page.addInitScript(
      "Object.defineProperty(window, 'crossOriginIsolated', { value: false });",
    );
  }
  await page.addInitScript(`
    window.posted = [];
    window.webkit = {
      messageHandlers: {
        kernelHost: { postMessage: m => window.posted.push(JSON.parse(JSON.stringify(m))) },
      },
    };
  `);
  await page.goto('/kernel.html');
  await expect
    .poll(() => page.evaluate(() => 'ganymedeKernelHost' in window), { timeout: 30_000 })
    .toBe(true);
}

test('a run’s parameters, results and tables on the apps’ kernel page', async ({ page }) => {
  test.setTimeout(240_000);
  const asked = await offline(page);
  await kernelPage(page);

  const params = { counter: '2nd Ave', days: 7 };
  const kernel = await hostKernel(page, 'run', JSON.stringify(params));
  const publishParams = 'import ganymede\nganymede.result("echoed", ganymede.params())';
  const echoed = await kernel.run(publishParams);
  expect(echoed.map(b => b[RESULT_MIME])).toEqual([{ name: 'echoed', value: params }]);
  const dropped = await kernel.run('ganymede.result("weekday_drop", -0.19)');
  expect(dropped.map(b => b[RESULT_MIME])).toEqual([{ name: 'weekday_drop', value: -0.19 }]);
  expect(dropped[0]!['text/plain']).toBe('weekday_drop = -0.19');

  const [small] = await kernel.run(
    'ganymede.table([{"name": "a", "n": 1, "ok": True}, {"name": "b", "n": 2, "ok": False}, {"name": "c", "n": 3, "ok": True}])',
  );
  expect(small![TABLE_MIME]).toMatchObject({
    schema: { fields: [{ name: 'name' }, { name: 'n' }, { name: 'ok' }] },
    data: [
      { name: 'a', n: 1, ok: true },
      { name: 'b', n: 2, ok: false },
      { name: 'c', n: 3, ok: true },
    ],
    ganymede: { rows: 3, shown: 3 },
  });
  expect(typeof small!['text/plain']).toBe('string');
  expect(typeof small!['text/html']).toBe('string');

  const [cut] = await kernel.run(
    'ganymede.table([{"id": i, "label": f"row{i}"} for i in range(25)], limit=10)',
  );
  const resource = cut![TABLE_MIME] as {
    data: unknown[];
    ganymede: { rows: number; shown: number; page: string };
  };
  expect(resource.ganymede).toMatchObject({ rows: 25, shown: 10 });
  expect(resource.data).toHaveLength(10);

  await kernel.send('comm_open', {
    comm_id: 'pages',
    target_name: 'ganymede.table.v1',
    data: { id: resource.ganymede.page },
  });
  let answers = 0;
  const ask = async (data: Record<string, unknown>) => {
    await kernel.send('comm_msg', { comm_id: 'pages', data });
    answers++;
    await expect.poll(async () => (await kernel.onComm('pages')).length).toBe(answers);
    const [type, reply] = (await kernel.onComm('pages'))[answers - 1]!;
    expect(type).toBe('comm_msg');
    return reply;
  };

  expect(await ask({ request: 1, offset: 10, limit: 3 })).toEqual({
    request: 1,
    offset: 10,
    total: 25,
    rows: [
      [10, 'row10'],
      [11, 'row11'],
      [12, 'row12'],
    ],
  });
  // The last page is short, not an error.
  expect(await ask({ request: 2, offset: 23, limit: 10 })).toMatchObject({
    total: 25,
    rows: [
      [23, 'row23'],
      [24, 'row24'],
    ],
  });
  const sort = { column: 'id', descending: true };
  expect((await ask({ request: 3, offset: 0, limit: 2, sort })).rows).toEqual([
    [24, 'row24'],
    [23, 'row23'],
  ]);
  // Bad requests are answered with an error, and the comm stays usable.
  for (const bad of [
    { request: 4, offset: -1, limit: 3 },
    { request: 5, offset: 0, limit: 0 },
    { request: 6, offset: '0', limit: 3 },
    { request: 7, offset: 0, limit: 3, sort: { column: 'nope' } },
  ]) {
    const reply = await ask(bad);
    expect(reply.request).toBe(bad.request);
    expect(reply.error).toEqual(expect.stringMatching(/./));
  }
  expect((await ask({ request: 8, offset: 0, limit: 1 })).rows).toEqual([[0, 'row0']]);

  // A table the kernel doesn't have: an error, then the comm closes.
  await kernel.send('comm_open', {
    comm_id: 'unknown',
    target_name: 'ganymede.table.v1',
    data: { id: 'no-such-table' },
  });
  await expect.poll(async () => (await kernel.onComm('unknown')).length).toBe(2);
  const [refused, closed] = await kernel.onComm('unknown');
  expect(refused![0]).toBe('comm_msg');
  expect(refused![1].error).toEqual(expect.stringMatching(/./));
  expect(closed![0]).toBe('comm_close');

  // A kernel started without parameters has none.
  const plain = await hostKernel(page, 'plain');
  const none = await plain.run(publishParams);
  expect(none.map(b => b[RESULT_MIME])).toEqual([{ name: 'echoed', value: {} }]);
  expect(asked).toEqual([]);
});

for (const isolated of [true, false]) {
  const worker = isolated ? 'coincident' : 'Comlink';

  test(`Python's big integers and None reach the page as JSON has them (${worker})`, async ({
    page,
  }) => {
    test.setTimeout(240_000);
    await kernelPage(page, isolated);
    const kernel = await hostKernel(page, 'json');
    const big = 2 ** 60;

    const results = await kernel.run(
      'import ganymede\n' +
        'ganymede.result("id", 2**60)\n' +
        'ganymede.result("stats", {"median": None, "rows": [{"a": None, "n": -(2**60)}, [None]]})',
    );
    expect(results.map(b => b[RESULT_MIME])).toStrictEqual([
      { name: 'id', value: big },
      { name: 'stats', value: { median: null, rows: [{ a: null, n: -big }, [null]] } },
    ]);

    // A display, and a cell's value.
    const bundles = await kernel.run(
      [
        'from IPython.display import display',
        'data = {"application/json": {"n": 2**60, "none": None}}',
        'display(data, raw=True)',
        'class Value:',
        '    def _repr_mimebundle_(self, **kwargs):',
        '        return data',
        'Value()',
      ].join('\n'),
    );
    expect(bundles.map(b => b['application/json'])).toStrictEqual([
      { n: big, none: null },
      { n: big, none: null },
    ]);

    // A table's missing values are fields of its rows.
    const [table] = await kernel.run('ganymede.table([{"a": None, "b": 1}])');
    expect((table![TABLE_MIME] as { data: unknown[] }).data).toStrictEqual([{ a: null, b: 1 }]);

    // Comm messages: their data, and binary buffers as they were.
    await kernel.run(
      'from comm import create_comm\n' +
        'c = create_comm(target_name="t", comm_id="out", data={"n": 2**60, "x": None})\n' +
        'c.send({"y": [None, 2**60]}, buffers=[b"\\x00\\x01\\xff"])',
    );
    const comm = (await kernel.received()).filter(m => m.content.comm_id === 'out');
    expect(comm.map(m => m.content.data)).toStrictEqual([{ n: big, x: null }, { y: [null, big] }]);
    expect((comm[1] as Message & { buffers: string[] }).buffers).toEqual(['AAH/']);
  });

  test(`a comm message's JSON null is None in Python (${worker})`, async ({ page }) => {
    test.setTimeout(240_000);
    await kernelPage(page, isolated);
    const kernel = await hostKernel(page, 'null');

    // Any comm target.
    await kernel.run(
      [
        'import comm',
        'def opened(c, msg):',
        '    def say(msg):',
        '        c.send({"got": repr(msg["content"]["data"])})',
        '    c.on_msg(say)',
        '    say(msg)',
        'comm.get_comm_manager().register_target("echo", opened)',
      ].join('\n'),
    );
    await kernel.send('comm_open', { comm_id: 'echo', target_name: 'echo', data: { a: null } });
    await kernel.send('comm_msg', { comm_id: 'echo', data: { b: [null, { c: null }] } });
    await expect.poll(async () => (await kernel.onComm('echo')).length).toBe(2);
    expect((await kernel.onComm('echo')).map(([, data]) => data.got)).toEqual([
      "{'a': None}",
      "{'b': [None, {'c': None}]}",
    ]);

    // A paging request with no sort and no limit.
    const [cut] = await kernel.run(
      'import ganymede\nganymede.table([{"id": i} for i in range(5)], limit=2)',
    );
    await kernel.send('comm_open', {
      comm_id: 'pages',
      target_name: 'ganymede.table.v1',
      data: { id: pageOf(cut!) },
    });
    await kernel.send('comm_msg', {
      comm_id: 'pages',
      data: { request: 1, offset: 3, limit: null, sort: null },
    });
    await expect.poll(async () => (await kernel.onComm('pages')).length).toBe(1);
    expect((await kernel.onComm('pages'))[0]![1]).toStrictEqual({
      request: 1,
      offset: 3,
      total: 5,
      rows: [[3], [4]],
    });
  });
}

/** A cell that shows table `a`, and `t(label)`, which makes another cut one. */
const TABLES = [
  'import ganymede',
  'from IPython.display import display',
  'def t(label):',
  '    return ganymede.table([{"id": i, "label": label} for i in range(5)], limit=2)',
  'display(t("a"))',
].join('\n');

/** Expects the kernel to still hold table `id`: a page of it, not a refusal. */
async function expectHeld(kernel: Awaited<ReturnType<typeof hostKernel>>, id: string) {
  await kernel.send('comm_open', {
    comm_id: 'held',
    target_name: 'ganymede.table.v1',
    data: { id },
  });
  await kernel.send('comm_msg', { comm_id: 'held', data: { request: 1, offset: 4 } });
  await expect.poll(async () => (await kernel.onComm('held')).length).toBeGreaterThan(0);
  expect((await kernel.onComm('held'))[0]![1]).toMatchObject({ rows: [[4, 'a']] });
}

test('updating a displayed table keeps its id, and takes no other slot', async ({ page }) => {
  test.setTimeout(240_000);
  await kernelPage(page);
  const kernel = await hostKernel(page, 'update');
  const [a] = await kernel.run(TABLES);
  const shown = await kernel.run(
    'h = display(t("b0"), display_id=True)\nfor i in range(1, 20):\n    h.update(t(f"b{i}"))',
  );
  expect(shown).toHaveLength(20);
  expect(new Set(shown.map(pageOf)).size).toBe(1);
  await expectHeld(kernel, pageOf(a!));
});

test('looking at tables in the Variables view takes no paging slot', async ({ page }) => {
  test.setTimeout(240_000);
  await kernelPage(page);
  const kernel = await hostKernel(page, 'inspect');
  const [a] = await kernel.run(TABLES);
  await kernel.run('for i in range(16):\n    globals()[f"v{i}"] = t(str(i))');
  for (let i = 0; i < 16; i++) {
    const { data } = await kernel.debug('richInspectVariables', { variableName: `v${i}` });
    expect(data[TABLE_MIME]).toBeDefined();
  }
  await expectHeld(kernel, pageOf(a!));
});
