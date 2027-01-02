// jupyter.sql in the browser kernel runs with no network once the page
// has DuckDB's wasm and worker cached (ganymede#747): the app serves
// DuckDB's module itself (scripts/kernel-modules.ts), and the page
// fetches the wasm and worker from jsDelivr into Cache Storage
// (src/lib/duckdb-files.ts) when DuckDB is first used, or on Download in
// Settings (#794). Here jsDelivr is the package's own files.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { toolbarMenu, useThisBrowser, waitForReady } from './helpers';

const DIST = join(process.cwd(), 'node_modules/@duckdb/duckdb-wasm/dist');
const JSDELIVR =
  /^https:\/\/cdn\.jsdelivr\.net\/npm\/@duckdb\/duckdb-wasm@[\d.]+\/dist\/([\w.-]+)$/;
const CDN = /^https:\/\/(esm\.sh|cdn\.jsdelivr\.net)\//;

/** jsDelivr answers with the package's files; returns the URLs asked for. */
async function online(page: Page): Promise<string[]> {
  const asked: string[] = [];
  await page.context().unrouteAll();
  await page.context().route(JSDELIVR, route => {
    asked.push(route.request().url());
    const file = JSDELIVR.exec(route.request().url())![1];
    return route.fulfill({
      body: readFileSync(join(DIST, file)),
      contentType: file.endsWith('.wasm') ? 'application/wasm' : 'text/javascript',
      headers: {
        'access-control-allow-origin': '*',
        'cross-origin-resource-policy': 'cross-origin',
      },
    });
  });
  return asked;
}

/** No esm.sh, no jsDelivr; returns the URLs asked for. */
async function offline(page: Page): Promise<string[]> {
  const asked: string[] = [];
  await page.context().unrouteAll();
  await page.context().route(CDN, route => {
    asked.push(route.request().url());
    return route.abort();
  });
  return asked;
}

/** Opens the app, picking the browser's own kernels on the first visit. */
async function openApp(page: Page, first: boolean) {
  await page.goto('/');
  if (first) {
    await useThisBrowser(page);
  }
  await expect(page.getByRole('button', { name: /This browser/ })).toBeVisible({
    timeout: 60_000,
  });
}

/** A new notebook, with a new kernel, without loading the page again. */
async function newNotebook(page: Page) {
  await page.getByRole('button', { name: 'New Notebook' }).first().click();
  await expect(page.locator('.jp-Cell').first()).toBeVisible({ timeout: 60_000 });
  // Only the new notebook's one cell: the last one's have gone.
  await expect(page.locator('.jp-CodeCell:visible')).toHaveCount(1);
  await waitForReady(page);
}

/** Runs SQL in the shown notebook's last cell; returns that cell. */
async function runSql(page: Page) {
  const cells = page.locator('.jp-CodeCell:visible');
  const cell = cells.nth((await cells.count()) - 1);
  await cell.locator('.cm-content').click();
  await page.keyboard.insertText('await jupyter.sql`select 42 as answer`');
  await page.keyboard.press('Shift+Enter');
  return cell;
}

const answer = (cell: Locator) =>
  expect(cell.locator('.jp-OutputArea-output').getByText('42')).toBeVisible({ timeout: 60_000 });

const cached = (page: Page) =>
  page.evaluate(async () => {
    const names = await caches.keys();
    const cache = names.find(n => n.startsWith('duckdb-wasm-'));
    if (!cache) return 0;
    return (await (await caches.open(cache)).keys()).length;
  });

test('Download in Settings prepares SQL for offline use', async ({ page }) => {
  test.setTimeout(180_000);
  const asked = await online(page);
  await openApp(page, true);
  // Nothing is fetched until asked for.
  expect(asked).toEqual([]);

  await page.getByRole('button', { name: 'Settings' }).click();
  await page.getByRole('button', { name: 'Download DuckDB' }).click();
  await expect(page.getByText('Downloaded. SQL works offline in this browser.')).toBeVisible({
    timeout: 60_000,
  });
  expect(asked).toHaveLength(2);
  expect(await cached(page)).toBe(2);
  await page.getByRole('button', { name: 'Cancel' }).click();

  // Offline, and the page loaded again: SQL runs from the cache.
  const cdn = await offline(page);
  await openApp(page, false);
  await newNotebook(page);
  await answer(await runSql(page));
  expect(cdn).toEqual([]);
});

test('SQL tried offline fetches DuckDB once the network is back, without a reload', async ({
  page,
}) => {
  test.setTimeout(240_000);
  await offline(page);
  await openApp(page, true);
  await newNotebook(page);
  // The kernel can't reach jsDelivr, nor can the page. DuckDB's worker
  // fails to load, and since cdp-kernel 0.16.0 (cdp-kernel#539) the cell
  // fails with that error instead of waiting for good. The kernel may also
  // write a warning naming the load failure, so either output will do.
  const cell = await runSql(page);
  await expect(
    cell.locator('.jp-OutputArea-output').filter({ hasText: 'failed to load' }).first(),
  ).toBeVisible({ timeout: 60_000 });
  expect(await cached(page)).toBe(0);

  // Back online: SQL in a new kernel fetches DuckDB, for the page as well
  // as for the kernel.
  await online(page);
  await newNotebook(page);
  await answer(await runSql(page));
  await expect.poll(() => cached(page), { timeout: 60_000 }).toBe(2);

  // Offline again: a new kernel runs SQL from the cache.
  const cdn = await offline(page);
  await newNotebook(page);
  await answer(await runSql(page));
  expect(cdn).toEqual([]);
});

test('a failed download says why, and Try Again stays one line beside it', async ({ page }) => {
  await offline(page);
  await openApp(page, true);
  await page.getByRole('button', { name: 'Settings' }).click();
  await page.getByRole('button', { name: 'Download DuckDB' }).click();
  const section = page.locator('section', { hasText: 'Offline SQL' });
  await expect(section.getByRole('status')).toHaveText(
    'DuckDB didn’t download: Couldn’t reach cdn.jsdelivr.net.',
  );
  // The message wraps; the button's label doesn't (the button's height
  // is fixed, so count the label's lines).
  const lines = await page.getByRole('button', { name: 'Try Again' }).evaluate(button => {
    const range = document.createRange();
    range.selectNodeContents(button);
    return new Set([...range.getClientRects()].map(r => Math.round(r.top))).size;
  });
  expect(lines).toBe(1);
  expect(await cached(page)).toBe(0);
});

test('a fresh page opened offline runs a TypeScript cell and asks for no DuckDB', async ({
  page,
}) => {
  test.setTimeout(120_000);
  const cdn = await offline(page);
  await openApp(page, true);
  await newNotebook(page);
  const cell = page.locator('.jp-CodeCell:visible').first();
  await cell.locator('.cm-content').click();
  await page.keyboard.insertText('const moons: number = 6 * 7; moons');
  await page.keyboard.press('Shift+Enter');
  await expect(cell.locator('.jp-OutputArea-output').getByText('42')).toBeVisible({
    timeout: 60_000,
  });
  expect(cdn).toEqual([]);
  expect(await cached(page)).toBe(0);
});

/** Replaces the cell's code, runs it, and waits for its first output to show `shows`. */
const rerunner = (page: Page, cell: Locator) => async (code: string, shows: string) => {
  await cell.locator('.cm-content').click();
  await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.insertText(code);
  await page.keyboard.press('Shift+Enter');
  await expect(cell.locator('.jp-OutputArea-output').first()).toContainText(shows, {
    timeout: 60_000,
  });
  await waitForReady(page);
};

test('a SQL cell reads a file beside the notebook: the Your Own Data example', async ({ page }) => {
  test.setTimeout(180_000);
  await online(page);
  await openApp(page, true);
  await page.getByRole('button', { name: 'Open Example Notebooks' }).click();
  await expect(page.locator('.jp-Cell').first()).toBeVisible({ timeout: 60_000 });
  await page.goto(`/?open=${encodeURIComponent('Examples/13 Your Own Data.ipynb')}`);
  const cell = page.locator('.jp-CodeCell:visible').first();
  await expect(cell).toBeVisible({ timeout: 60_000 });
  await waitForReady(page);
  // Without the saved output, so that what shows is this run's.
  await toolbarMenu(page, 'More run actions', 'Clear All Outputs');
  await expect(cell.locator('.jp-OutputArea-output')).toHaveCount(0);
  await cell.click();
  await page.keyboard.press('Shift+Enter');
  await expect(cell.locator('.jp-OutputArea-output')).toContainText('1:10:06', {
    timeout: 60_000,
  });

  // A new kernel: a file a query wrote is read however often it is loaded, not
  // the folder's.
  const rerun = rerunner(page, cell);
  await toolbarMenu(page, 'More run actions', 'Restart Kernel');
  await waitForReady(page);
  const load = (n: number) =>
    `await ganymede.sql.load("t", "runs.csv");\n"load ${n}: " + Object.values((await ganymede.sql\`select * from t limit 1\`).rows[0]).slice(1)`;
  await rerun("%%sql\ncopy (select 1 as n, 'fresh' as made) to 'runs.csv'", 'Count');
  await rerun(load(1), 'load 1: fresh');
  await rerun(load(2), 'load 2: fresh');
  await rerun("%%sql\nselect made || '!' as made from 'runs.csv'", 'fresh!');

  // A copy replaces a file DuckDB has, in the same cell and in a later one
  // (#1653): the one written above, and the folder's, read first.
  await rerun(
    "%%sql\ncopy (select 'one' as v) to 'twice.csv';\ncopy (select 'two' as v) to 'twice.csv';\n" +
      "select v || '-csv' as v from 'twice.csv'",
    'two-csv',
  );
  await rerun(
    "%%sql\ncopy (select 'three' as v) to 'twice.csv';\n" +
      "copy (select v || '-again' as v from 'twice.csv') to 'twice.csv';\nselect * from 'twice.csv'",
    'three-again',
  );
  await toolbarMenu(page, 'More run actions', 'Restart Kernel');
  await waitForReady(page);
  await rerun("%%sql\nselect count(*) || ' counted' as n from 'runs.csv'", 'counted');
  await rerun(
    "%%sql\ncopy (select 'over' as made) to 'runs.csv';\nselect made || ' the folder' as m from 'runs.csv'",
    'over the folder',
  );

  // A copy that fails leaves no file to be read in place of the folder's.
  await toolbarMenu(page, 'More run actions', 'Restart Kernel');
  await waitForReady(page);
  await rerun("%%sql\ncopy (select error('no good')) to 'runs.csv'", 'no good');
  await rerun("%%sql\nselect * from 'runs.csv' limit 20", '2026-');
});

test('copying over a parquet file in SQL', async ({ page }) => {
  test.skip(
    process.env.E2E_NETWORK !== '1',
    'needs the network (extensions.duckdb.org); set E2E_NETWORK=1',
  );
  test.setTimeout(180_000);
  await online(page);
  await openApp(page, true);
  await newNotebook(page);
  const rerun = rerunner(page, page.locator('.jp-CodeCell:visible').first());
  await rerun(
    "%%sql\ncopy (select 'one' as v) to 'twice.parquet';\nselect v || '-read' as v from 'twice.parquet'",
    'one-read',
  );
  // Read above, so DuckDB has blocks of the file cached: they mustn't answer for
  // the new content.
  await rerun(
    "%%sql\ncopy (select 'second' as v) to 'twice.parquet';\nselect v || '-read' as v from 'twice.parquet'",
    'second-read',
  );
  await rerun(
    "%%sql\ncopy (select v || '-again' as v from 'twice.parquet') to 'twice.parquet';\n" +
      "select * from 'twice.parquet'",
    'second-again',
  );
});
