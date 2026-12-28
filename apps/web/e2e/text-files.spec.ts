// Text files open in an editor in the page (#1488): highlighted by name,
// saved to disk, watched for changes there, and asked about before unsaved
// edits are lost.
import { chmodSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { ROOT_DIR } from './env';
import { openWithToken, removeFromServer, sidebarItem } from './helpers';

const NAMES = ['io.html', 'europa.py', 'crlf.txt', 'locked.txt', 'long.py', 'moons.csv'];
const HTML = '<!doctype html>\n<title>Io</title>\n<p class="moon">Io</p>\n';

const at = (name: string) => join(ROOT_DIR, name);
const read = (name: string) => readFileSync(at(name), 'utf8');
const editor = (page: Page, name: string) => page.getByRole('textbox', { name, exact: true });
const save = (page: Page) => page.getByRole('button', { name: 'Save', exact: true });
const unsaved = (page: Page) => page.locator('.text-pane [role=status]');
/** The page asks about the disk as it gets the focus back. */
const lookAtDisk = (page: Page) =>
  page.evaluate(() => void window.dispatchEvent(new Event('focus')));

async function open(page: Page, name: string, text: string) {
  writeFileSync(at(name), text);
  await openWithToken(page);
  await sidebarItem(page, name).click();
  await expect(editor(page, name)).toBeVisible();
}

/** Types `added` at the end of the first line. */
async function addToFirstLine(page: Page, name: string, added: string) {
  await editor(page, name).locator('.cm-line').first().click();
  await page.keyboard.press('End');
  await page.keyboard.type(added);
  await expect(unsaved(page)).toHaveText('Unsaved changes');
}

test.afterEach(async () => {
  await removeFromServer(...NAMES);
});

test('opens an HTML file highlighted, and saves an edit to disk', async ({ page }) => {
  await open(page, 'io.html', HTML);
  await expect(page.locator('.text-pane .cm-lineNumbers .cm-gutterElement').nth(1)).toHaveText('1');
  // Highlighted: the tag name is another color than the text between tags.
  const content = editor(page, 'io.html');
  const tag = content.locator('span', { hasText: /^title$/ }).first();
  await expect(tag).toBeVisible();
  const color = await content.evaluate(el => getComputedStyle(el).color);
  await expect(tag).not.toHaveCSS('color', color);
  await expect(save(page)).toBeDisabled();

  await addToFirstLine(page, 'io.html', '<!-- moon -->');
  await page.keyboard.press('ControlOrMeta+s');
  await expect(unsaved(page)).toHaveText('');
  expect(read('io.html')).toBe(HTML.replace('<!doctype html>', '<!doctype html><!-- moon -->'));

  // And it is still there for a page that opens it anew.
  await page.reload();
  await expect(editor(page, 'io.html')).toContainText('<!-- moon -->');
});

test('a change on disk shows at once without edits, and asks with them', async ({ page }) => {
  await open(page, 'europa.py', 'radius = 1\n');
  writeFileSync(at('europa.py'), 'radius = 2\n');
  await lookAtDisk(page);
  await expect(editor(page, 'europa.py')).toContainText('radius = 2');
  await expect(unsaved(page)).toHaveText('');

  await addToFirstLine(page, 'europa.py', '000');
  writeFileSync(at('europa.py'), 'radius = 3\n');
  await lookAtDisk(page);
  const notice = page.locator('.text-notice');
  await expect(notice).toContainText('changed on disk');
  await expect(editor(page, 'europa.py')).toContainText('radius = 2000');
  expect(read('europa.py')).toBe('radius = 3\n');

  await notice.getByRole('button', { name: 'Use the File on Disk' }).click();
  await expect(editor(page, 'europa.py')).toContainText('radius = 3');
  await expect(notice).toBeHidden();

  // Again, and this time keep mine. Saving without looking first asks too.
  await addToFirstLine(page, 'europa.py', '111');
  writeFileSync(at('europa.py'), 'radius = 4\n');
  await save(page).click();
  await expect(notice).toContainText('changed on disk');
  expect(read('europa.py')).toBe('radius = 4\n');
  await notice.getByRole('button', { name: 'Save Mine' }).click();
  await expect(unsaved(page)).toHaveText('');
  expect(read('europa.py')).toBe('radius = 3111\n');
});

test('unsaved edits are saved or asked about on the way out', async ({ page }) => {
  writeFileSync(at('europa.py'), 'radius = 1\n');
  await open(page, 'io.html', HTML);
  await addToFirstLine(page, 'io.html', '<!-- a -->');

  // Closing the page asks.
  const asked = page.waitForEvent('dialog');
  await page.close({ runBeforeUnload: true });
  const dialog = await asked;
  expect(dialog.type()).toBe('beforeunload');
  await dialog.dismiss();
  expect(read('io.html')).toBe(HTML);

  // Opening another file saves first.
  await sidebarItem(page, 'europa.py').click();
  await expect(editor(page, 'europa.py')).toBeVisible();
  expect(read('io.html')).toContain('<!-- a -->');

  // And when it can't be saved, asks.
  await page.route('**/api/contents/europa.py*', route =>
    route.request().method() === 'PUT'
      ? route.fulfill({ status: 500, body: '{"message":"Disk full"}' })
      : route.fallback(),
  );
  await addToFirstLine(page, 'europa.py', '0');
  await sidebarItem(page, 'io.html').click();
  const sheet = page.getByRole('dialog', { name: 'Unsaved edits' });
  await sheet.getByRole('button', { name: 'Keep Editing' }).click();
  await expect(sheet).toHaveCount(0);
  await expect(editor(page, 'europa.py')).toContainText('radius = 10');
  expect(read('europa.py')).toBe('radius = 1\n');

  await sidebarItem(page, 'io.html').click();
  await sheet.getByRole('button', { name: 'Switch Without Saving' }).click();
  await expect(editor(page, 'io.html')).toBeVisible();
  expect(read('europa.py')).toBe('radius = 1\n');
});

test('a CRLF file saved after one edit keeps CRLF', async ({ page }) => {
  const text = '﻿one\r\ntwo\r\nthree';
  await open(page, 'crlf.txt', text);
  await addToFirstLine(page, 'crlf.txt', '!');
  await page.keyboard.press('Enter');
  await page.keyboard.type('and a half');
  await save(page).click();
  await expect(unsaved(page)).toHaveText('');
  expect(read('crlf.txt')).toBe('﻿one!\r\nand a half\r\ntwo\r\nthree');
});

test('a new version on disk keeps the place in a long file', async ({ page }) => {
  const lines = Array.from({ length: 400 }, (_, i) => `x${i} = ${i}`);
  await open(page, 'long.py', `${lines.join('\n')}\n`);
  const scroller = page.locator('.text-pane .cm-scroller');
  await scroller.evaluate(el => (el.scrollTop = el.scrollHeight / 2));
  const line = page.locator('.text-pane .cm-line', { hasText: /^x200 = 200$/ });
  await expect(line).toBeVisible();
  const before = (await line.boundingBox())!.y;
  writeFileSync(at('long.py'), `# a new first line\n${lines.join('\n')}\n`);
  await lookAtDisk(page);
  await scroller.evaluate(() => new Promise(requestAnimationFrame));
  await expect.poll(async () => (await line.boundingBox())!.y).toBeCloseTo(before, -1);
});

test('Tab indents, and Escape then Tab leaves the editor', async ({ page }) => {
  await open(page, 'europa.py', 'def f():\nreturn 1\n');
  const content = editor(page, 'europa.py');
  await content.locator('.cm-line').nth(1).click();
  await page.keyboard.press('Home');
  await page.keyboard.press('Tab');
  await expect(content).toBeFocused();
  await expect(content.locator('.cm-line').nth(1)).toHaveText('    return 1');
  await page.keyboard.press('Escape');
  await page.keyboard.press('Tab');
  await expect(content).not.toBeFocused();
  await expect(content.locator('.cm-line').nth(1)).toHaveText('    return 1');
});

test('a read-only file says so and cannot be typed in', async ({ page }) => {
  writeFileSync(at('locked.txt'), 'keep\n');
  chmodSync(at('locked.txt'), 0o444);
  await openWithToken(page);
  await sidebarItem(page, 'locked.txt').click();
  await expect(page.locator('.text-pane')).toContainText('Read-only');
  await expect(page.locator('.text-pane .cm-content')).toHaveAttribute('contenteditable', 'false');
  await expect(save(page)).toBeDisabled();
});

test('a data file opens as text too, and goes back to its data view', async ({ page }) => {
  writeFileSync(at('moons.csv'), 'name\nIo\n');
  await openWithToken(page);
  await sidebarItem(page, 'moons.csv').click();
  await page.getByRole('button', { name: 'Open as Text' }).click();
  await expect(editor(page, 'moons.csv')).toContainText('Io');
  await page.reload();
  await expect(editor(page, 'moons.csv')).toContainText('Io');
  await page.getByRole('button', { name: 'Show Data' }).click();
  await expect(page.locator('.data-pane .gm-table tbody tr')).toHaveCount(1);
});
