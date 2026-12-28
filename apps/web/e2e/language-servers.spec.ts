// Problems from language servers in cells (#1461): the app, a real
// `ganymede serve`, and the stand-in server global-setup configures for
// Python (fake-lsp.mjs), which objects to `lspbad`.
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';
import { ROOT_DIR } from './env';
import { openNotebook, openWithToken, pythonNotebook, removeFromServer } from './helpers';

const NOTEBOOK = 'language servers.ipynb';

test.beforeEach(() => {
  writeFileSync(join(ROOT_DIR, NOTEBOOK), pythonNotebook(['x = 1', 'y = x']));
});

test.afterEach(async () => {
  await removeFromServer(NOTEBOOK);
});

test('marks the cell with the mistake, follows it, and clears when fixed', async ({ page }) => {
  await openWithToken(page);
  await openNotebook(page, NOTEBOOK);
  const cells = page.locator('.jp-CodeCell');
  const marks = page.locator('.jp-CodeCell .cm-lintRange-error');
  await expect(marks).toHaveCount(0);

  await cells.nth(1).locator('.cm-content').click();
  await page.keyboard.press('End');
  await page.keyboard.type(' + lspbad');
  await expect(cells.nth(1).locator('.cm-lintRange-error')).toHaveText('lspbad');
  await expect(marks).toHaveCount(1);
  await cells.nth(1).locator('.cm-lintRange-error').hover();
  await expect(page.locator('.cm-tooltip-lint')).toContainText('lspbad is not allowed here');

  // A cell inserted above: the mark stays with its own cell.
  await cells.nth(0).locator('.cm-content').click();
  await page.keyboard.press('Escape');
  await page.keyboard.press('a');
  await expect(cells).toHaveCount(3);
  await cells.nth(0).locator('.cm-content').click();
  await page.keyboard.type('z = 0');
  await expect(cells.nth(2).locator('.cm-lintRange-error')).toHaveText('lspbad');
  await expect(marks).toHaveCount(1);

  await cells.nth(2).locator('.cm-content').click();
  await page.keyboard.press('End');
  for (let i = 0; i < ' + lspbad'.length; i++) await page.keyboard.press('Backspace');
  await expect(marks).toHaveCount(0);
});

// Two tabs share one server process: it is initialized once, each tab's marks
// are about its own text, and a tab opened second has them at once (#1461).
test('marks both of two tabs on their own text', async ({ page, context }) => {
  writeFileSync(join(ROOT_DIR, NOTEBOOK), pythonNotebook(['x = lspbad']));
  const onTheName = (of: typeof page) => of.locator('.jp-CodeCell .cm-lintRange-error');
  await openWithToken(page);
  await openNotebook(page, NOTEBOOK);
  await expect(onTheName(page)).toHaveText(['lspbad']);

  // Nothing is edited: the server has the text already and won't speak again.
  const second = await context.newPage();
  await openWithToken(second);
  await openNotebook(second, NOTEBOOK);
  await expect(onTheName(second)).toHaveText(['lspbad']);

  // Lines above the name in one tab. The second mark shows the server has
  // answered for that text.
  await page.bringToFront();
  await page.locator('.jp-CodeCell .cm-content').click();
  await page.keyboard.press('ControlOrMeta+Home');
  await page.keyboard.type('y = 1\nz = lspbad\n');
  // Both tabs, which share edits here: each mark on its name, on the line
  // that has it.
  for (const tab of [page, second]) {
    const lines = tab.locator('.jp-CodeCell .cm-line');
    await expect(lines).toHaveText(['y = 1', 'z = lspbad', 'x = lspbad']);
    await expect(onTheName(tab)).toHaveText(['lspbad', 'lspbad']);
    for (const line of [1, 2]) {
      await expect(lines.nth(line).locator('.cm-lintRange-error')).toHaveText('lspbad');
    }
  }
});
