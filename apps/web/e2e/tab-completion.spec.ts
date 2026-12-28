// Tab and Shift+Tab before a notebook's first run (#1454): they start the
// kernel, on a server and in the browser, and Tab at a line's start indents.
import { expect, test, type Page } from '@playwright/test';
import { openWithToken, statusLine, useThisBrowser, waitForIdle } from './helpers';

const open = {
  'the server’s kernel': (page: Page) => openWithToken(page),
  'the in-browser kernel': async (page: Page) => {
    await page.goto('/');
    await useThisBrowser(page);
    await expect(page.getByRole('button', { name: /This browser/ })).toBeVisible({
      timeout: 60_000,
    });
  },
};

/** A new notebook with no kernel, its first cell's editor focused. */
async function newNotebook(page: Page, connect: (page: Page) => Promise<void>) {
  await connect(page);
  await page.getByRole('button', { name: 'New Notebook' }).first().click();
  const editor = page.locator('.jp-Cell .cm-content').first();
  await editor.click();
  await expect(statusLine(page).locator('.status-dot')).toHaveClass(/\bs-none\b/);
  return editor;
}

for (const [where, connect] of Object.entries(open)) {
  test.describe(where, () => {
    test('Tab starts the kernel and completes', async ({ page }) => {
      await newNotebook(page, connect);
      await page.keyboard.type('console.');
      await page.keyboard.press('Tab');
      const completer = page.locator('.jp-Completer');
      await expect(completer.getByText('log', { exact: true })).toBeVisible({ timeout: 60_000 });
      await expect(completer.getByText('assert', { exact: true })).toBeVisible();
      await waitForIdle(page);
    });

    test('Shift+Tab starts the kernel and shows the documentation', async ({ page }) => {
      await newNotebook(page, connect);
      await page.keyboard.type('console');
      await page.keyboard.press('Shift+Tab');
      await expect(page.locator('.jp-Tooltip')).toBeVisible({ timeout: 60_000 });
      await waitForIdle(page);
    });

    test('Tab at the start of a line indents, and starts nothing', async ({ page }) => {
      const editor = await newNotebook(page, connect);
      const line = editor.locator('.cm-line').first();
      await page.keyboard.press('Tab');
      await expect.poll(() => line.textContent()).toMatch(/^ +$/);
      // And again after the indentation.
      const indent = (await line.textContent())!.length;
      await page.keyboard.press('Tab');
      await expect.poll(async () => (await line.textContent())!.length).toBeGreaterThan(indent);
      await expect(page.locator('.jp-Completer:not(.lm-mod-hidden)')).toHaveCount(0);
      await expect(statusLine(page).locator('.status-dot')).toHaveClass(/\bs-none\b/);
    });
  });
}
