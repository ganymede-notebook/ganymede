// `copy ... to` over a file in the apps' SQL (#1653): the browser kernel's own
// DuckDB wasm, which in a page doesn't replace a file it holds. Runs in
// Chromium and in WebKit (the webkit-desktop project).
import { expect, test, type Page } from '@playwright/test';
import { serveDuckdb } from './duckdb-route';
import { toolbarMenu, useThisBrowser, waitForReady } from './helpers';

// Playwright's WebKit doesn't route what a service worker fetches.
test.use({ serviceWorkers: 'block' });

/** The Your Own Data example in the browser's own kernel: runs.csv is beside it. */
async function openExample(page: Page) {
  await serveDuckdb(page);
  await page.goto('/');
  await useThisBrowser(page);
  await page.getByRole('button', { name: 'Open Example Notebooks' }).click();
  await expect(page.locator('.jp-Cell').first()).toBeVisible({ timeout: 60_000 });
  await page.goto(`/?open=${encodeURIComponent('Examples/13 Your Own Data.ipynb')}`);
  const cell = page.locator('.jp-CodeCell:visible').first();
  await expect(cell).toBeVisible({ timeout: 60_000 });
  await waitForReady(page);
  await toolbarMenu(page, 'More run actions', 'Clear All Outputs');
  await expect(cell.locator('.jp-OutputArea-output')).toHaveCount(0);

  /** Replaces the cell's code, runs it, and waits for its first output to show `shows`. */
  const run = async (code: string, shows: string) => {
    await cell.locator('.cm-content').click();
    await page.keyboard.press('ControlOrMeta+a');
    await page.keyboard.insertText(code);
    await page.keyboard.press('Shift+Enter');
    await expect(cell.locator('.jp-OutputArea-output').first()).toContainText(shows, {
      timeout: 60_000,
    });
    await waitForReady(page);
  };
  const restart = async () => {
    await toolbarMenu(page, 'More run actions', 'Restart Kernel');
    await waitForReady(page);
  };
  return { run, restart };
}

test('a copy replaces a CSV file, and a failed one leaves it', async ({ page }) => {
  test.setTimeout(180_000);
  const { run, restart } = await openExample(page);

  // Twice over the same name, in one cell and then reading its own target.
  await run(
    "%%sql\ncopy (select 'one' as v) to 'twice.csv';\ncopy (select 'two' as v) to 'twice.csv';\n" +
      "select v || '-csv' as v from 'twice.csv'",
    'two-csv',
  );
  await run(
    "%%sql\ncopy (select v || '-again' as v from 'twice.csv') to 'twice.csv';\n" +
      "select * from 'twice.csv'",
    'two-again',
  );
  // Through `ganymede.sql`, with the name bound.
  await run(
    'const name = "twice.csv";\nawait ganymede.sql`copy (select \'bound\' as v) to ${name}`;\n' +
      "(await ganymede.sql.query(\"select v || '-name' as v from 'twice.csv'\")).rows[0].v",
    'bound-name',
  );

  // Over the folder's runs.csv, read first.
  await restart();
  await run("%%sql\nselect count(*) || ' counted' as n from 'runs.csv'", 'counted');
  await run(
    "%%sql\ncopy (select 'over' as made) to 'runs.csv';\nselect made || ' the folder' as m from 'runs.csv'",
    'over the folder',
  );

  // A copy that fails leaves no file to be read in place of the folder's.
  await restart();
  await run("%%sql\ncopy (select error('no good')) to 'runs.csv'", 'no good');
  await run("%%sql\nselect * from 'runs.csv' limit 20", '2026-');
});

// DuckDB fetches its parquet extension from extensions.duckdb.org, as in
// duckdb-console.spec.ts.
test('a copy replaces a parquet file DuckDB has read', async ({ page }) => {
  test.setTimeout(180_000);
  const { run } = await openExample(page);
  await run(
    "%%sql\ncopy (select 'one' as v) to 'twice.parquet';\nselect v || '-read' as v from 'twice.parquet'",
    'one-read',
  );
  // Read above, so DuckDB has blocks of the file cached: they mustn't answer for
  // the new content.
  await run(
    "%%sql\ncopy (select 'second' as v) to 'twice.parquet';\nselect v || '-read' as v from 'twice.parquet'",
    'second-read',
  );
});
