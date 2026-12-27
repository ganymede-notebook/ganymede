// A Pyodide cell with a top-level `await` gets IPython's `post_execute` and
// `post_run_cell` (#1340), against real Pyodide: matplotlib draws its figure.
import { expect, test, type Locator, type Page } from '@playwright/test';
import { statusLine, useThisBrowser, waitForIdle, waitForReady } from './helpers';

test.use({ serviceWorkers: 'allow' });

async function openPyodide(page: Page) {
  await page.goto('/');
  await useThisBrowser(page);
  await expect(page.getByRole('button', { name: /This browser/ })).toBeVisible({ timeout: 60_000 });
  await page.getByRole('button', { name: 'New Notebook' }).first().click();
  await expect(page.locator('.jp-Cell').first()).toBeVisible({ timeout: 60_000 });
  await waitForReady(page);
  await statusLine(page).click();
  await page.getByRole('menuitemradio', { name: 'Python (Pyodide)' }).click();
  await expect(statusLine(page)).toHaveAccessibleName(/Python \(Pyodide\)/, { timeout: 30_000 });
}

async function runCell(page: Page, index: number, ...code: string[]): Promise<Locator> {
  const cell = page.locator('.jp-CodeCell').nth(index);
  await expect(cell).toBeVisible({ timeout: 30_000 });
  await cell.locator('.cm-content').click();
  await page.keyboard.insertText(code.join('\n'));
  await page.keyboard.press('Shift+Enter');
  return cell;
}

const output = (cell: Locator, text: string) =>
  cell.locator('.jp-OutputArea-output').filter({ hasText: text });

const figures = (cell: Locator) =>
  cell.locator('.jp-OutputArea-output img[src^="data:image/png;base64,"]');

/** The issue's cell, run first: it imports pyplot and awaits in one go. */
async function drawsAfterAwait(page: Page) {
  const cell = await runCell(
    page,
    0,
    'import asyncio',
    'import matplotlib.pyplot as plt',
    'plt.plot([1, 2, 3])',
    'await asyncio.sleep(1)',
  );
  await expect(figures(cell)).toHaveCount(1, { timeout: 120_000 });
  await waitForIdle(page, 30_000);
  await expect(figures(cell)).toHaveCount(1);
}

test('a cell with a top-level await ends like any other cell', async ({ page }) => {
  test.setTimeout(240_000);
  await openPyodide(page);
  await drawsAfterAwait(page);

  // Each event in order, `post_run_cell` with what its cell returned.
  await runCell(
    page,
    1,
    'log = []',
    'events = get_ipython().events',
    'events.register("pre_execute", lambda: log.append("pre"))',
    'events.register("pre_run_cell", lambda info: log.append("pre_cell"))',
    'events.register("post_execute", lambda: log.append("post"))',
    'events.register("post_run_cell", lambda r: log.append(f"post_cell={r.result}"))',
  );
  await runCell(page, 2, 'log.clear()');
  await runCell(page, 3, 'await asyncio.sleep(0, "async")');
  await runCell(page, 4, '"sync"');
  const counted = await runCell(page, 5, 'print(" ".join(log))');
  const each = (result: string) => `pre pre_cell post post_cell=${result}`;
  // The end of `log.clear()`, the two cells, and this one's start.
  await expect(counted.locator('.jp-OutputArea-output')).toHaveText(
    `post post_cell=None ${each('async')} ${each('sync')} pre pre_cell`,
    { timeout: 30_000 },
  );

  const raising = await runCell(
    page,
    6,
    'plt.plot([3, 2, 1])',
    'await asyncio.sleep(0)',
    'raise ValueError("after the await")',
  );
  await expect(output(raising, 'ValueError').first()).toBeVisible({ timeout: 30_000 });
  await expect(figures(raising)).toHaveCount(1);
  await waitForIdle(page, 30_000);

  const interrupted = await runCell(
    page,
    7,
    'log.clear()',
    'plt.plot([2, 1, 2])',
    'print("waiting")',
    'await asyncio.sleep(60)',
  );
  await expect(output(interrupted, 'waiting')).toBeVisible({ timeout: 30_000 });
  await page.locator('.toolbar').getByRole('button', { name: 'Interrupt', exact: true }).click();
  await expect(output(interrupted, 'KeyboardInterrupt')).toBeVisible({ timeout: 10_000 });
  await expect(figures(interrupted)).toHaveCount(1);
  await waitForIdle(page, 30_000);

  // Balanced, and no figure is left over to be drawn again.
  const after = await runCell(page, 8, 'print(" ".join(log))');
  await expect(output(after, 'pre_cell')).toHaveText('post post_cell=None pre pre_cell', {
    timeout: 30_000,
  });
  await waitForIdle(page, 30_000);
  await expect(figures(after)).toHaveCount(0);
  await expect(figures(interrupted)).toHaveCount(1);

  // A callback that fails doesn't hide why the cell itself ended.
  await runCell(
    page,
    9,
    'def broken():',
    '    raise RuntimeError("broken callback")',
    'events.register("post_execute", broken)',
    'await asyncio.sleep(0)',
  );
  const both = await runCell(page, 10, 'await asyncio.sleep(0)', 'raise ValueError("real bug")');
  await expect(output(both, 'ValueError: real bug')).toBeVisible({ timeout: 30_000 });
  await waitForIdle(page, 30_000);
  const stopped = await runCell(page, 11, 'print("waiting")', 'await asyncio.sleep(60)');
  await expect(output(stopped, 'waiting')).toBeVisible({ timeout: 30_000 });
  await page.locator('.toolbar').getByRole('button', { name: 'Interrupt', exact: true }).click();
  const error = output(stopped, 'KeyboardInterrupt');
  await expect(error).toBeVisible({ timeout: 10_000 });
  // With the cell's own traceback, not the callback's.
  await expect(error).not.toContainText('raise RuntimeError');
});

// Without `SharedArrayBuffer` the kernel runs in the Comlink Worker.
test('the Comlink worker draws the figure after an await too', async ({ page }) => {
  test.setTimeout(240_000);
  await page.addInitScript('delete globalThis.SharedArrayBuffer;');
  await openPyodide(page);
  await drawsAfterAwait(page);
});
