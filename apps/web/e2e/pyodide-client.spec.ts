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
// - not the host API scenario: the client has no host API.
import { readFileSync } from 'node:fs';
import { expect, type Locator, type Page, test } from '@playwright/test';
import { statusLine, useThisBrowser, waitForIdle, waitForReady } from './helpers';

test.use({ serviceWorkers: 'allow' });

const EXTERNAL_PY_HOSTS = /^https?:\/\/(cdn\.jsdelivr\.net|pypi\.org|files\.pythonhosted\.org)\//;
const APP_VERSION = (JSON.parse(readFileSync('package.json', 'utf8')) as { version: string })
  .version;
const TABLE_MIME = 'application/vnd.dataresource+json';
const RESULT_MIME = 'application/vnd.ganymede.result+json';

/** Fails every request to where Python packages come from, and records it. */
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

interface Message {
  header: { msg_id: string; msg_type: string };
  parent_header: { msg_id?: string };
  content: Record<string, unknown>;
}

type Bundle = Record<string, unknown>;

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
      .filter(m => ['display_data', 'execute_result'].includes(m.header.msg_type))
      .map(m => m.content.data as Bundle);
  };

  /** What the kernel has sent on comm `comm`, as `[msg_type, data]`. */
  const onComm = async (comm: string): Promise<[string, Record<string, unknown>][]> =>
    (await received())
      .filter(m => ['comm_msg', 'comm_close'].includes(m.header.msg_type))
      .filter(m => m.content.comm_id === comm)
      .map(m => [m.header.msg_type, m.content.data as Record<string, unknown>]);

  return { run, send, onComm };
}

test('a run’s parameters, results and tables on the apps’ kernel page', async ({ page }) => {
  test.setTimeout(240_000);
  const asked = await offline(page);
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
