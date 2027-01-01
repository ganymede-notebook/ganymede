// Text files open in an editor in the page (#1488): highlighted by name,
// saved to disk, watched for changes there, and asked about before unsaved
// edits are lost.
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { ROOT_DIR } from './env';
import { openWithToken, removeFromServer, sidebarItem } from './helpers';

const NAMES = [
  'io.html',
  'europa.py',
  'crlf.txt',
  'locked.txt',
  'long.py',
  'moons.csv',
  'notes.html',
];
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

test('makes a new text file from the sidebar, and saves what is typed', async ({ page }) => {
  await openWithToken(page);
  await page.getByRole('button', { name: 'New Text File…', exact: true }).click();
  const field = page.getByRole('textbox', { name: 'Name of the new text file' });
  await expect(field).toBeFocused();
  // The stem is selected, so typing leaves the extension to replace it with.
  await page.keyboard.type('notes');
  await expect(field).toHaveValue('notes.txt');
  await field.fill('notes.html');
  await field.press('Enter');
  await expect(editor(page, 'notes.html')).toBeVisible();
  expect(read('notes.html')).toBe('');

  await editor(page, 'notes.html').click();
  // No markup: the editor would close the tags itself.
  await page.keyboard.type('Io is a moon');
  await expect(unsaved(page)).toHaveText('Unsaved changes');
  await page.keyboard.press('ControlOrMeta+s');
  await expect(unsaved(page)).toHaveText('');
  expect(read('notes.html')).toBe('Io is a moon');
});

test('a click away cancels a new text file, and lands on what was pressed', async ({ page }) => {
  writeFileSync(at('io.html'), HTML);
  await openWithToken(page);
  const row = sidebarItem(page, 'io.html');
  await expect(row).toBeVisible();
  await page.getByRole('button', { name: 'New Text File…', exact: true }).click();
  const field = page.getByRole('textbox', { name: 'Name of the new text file' });
  await expect(field).toBeFocused();
  await page.keyboard.type('notes');

  // Where the row is with the draft above it: taking the draft away on the
  // press would move another row under the pointer, and lose the click.
  const box = (await row.boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await expect(field).not.toBeFocused();
  await expect(field).toBeVisible();
  await page.mouse.up();

  await expect(editor(page, 'io.html')).toBeVisible();
  await expect(field).toHaveCount(0);
  expect(existsSync(at('notes.txt'))).toBe(false);
});

test('opens an HTML file highlighted, and saves an edit to disk', async ({ page }) => {
  await open(page, 'io.html', HTML);
  await expect(page.locator('.text-pane .cm-lineNumbers .cm-gutterElement').nth(1)).toHaveText('1');
  // The code font's size, as cells have it.
  await expect(editor(page, 'io.html')).toHaveCSS('font-size', '12.5px');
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

test('unsaved edits are asked about on the way out', async ({ page }) => {
  writeFileSync(at('europa.py'), 'radius = 1\n');
  await open(page, 'io.html', HTML);
  await addToFirstLine(page, 'io.html', '<!-- a -->');
  // The toolbar is the file's: its name, and nothing to run.
  const bar = page.locator('header.toolbar');
  await expect(bar.getByText('io.html')).toBeVisible();
  await expect(bar.getByRole('button', { name: 'Run Cell' })).toBeDisabled();
  await expect(bar.getByRole('button', { name: 'Share' })).toBeDisabled();

  // Closing the page asks.
  const asked = page.waitForEvent('dialog');
  await page.close({ runBeforeUnload: true });
  const dialog = await asked;
  expect(dialog.type()).toBe('beforeunload');
  await dialog.dismiss();
  expect(read('io.html')).toBe(HTML);

  // Opening another file asks, and saves nothing by itself.
  const sheet = page.getByRole('dialog', { name: 'Unsaved edits' });
  const choose = (name: string) => sheet.getByRole('button', { name, exact: true }).click();
  await sidebarItem(page, 'europa.py').click();
  await expect(sheet).toContainText('Save the changes to “io.html”?');
  expect(read('io.html')).toBe(HTML);
  await choose('Cancel');
  await expect(sheet).toHaveCount(0);
  await expect(editor(page, 'io.html')).toContainText('<!-- a -->');
  await sidebarItem(page, 'europa.py').click();
  await choose('Save');
  await expect(editor(page, 'europa.py')).toBeVisible();
  expect(read('io.html')).toContain('<!-- a -->');

  // A save that fails keeps the file open and says why.
  await page.route('**/api/contents/europa.py*', route =>
    route.request().method() === 'PUT'
      ? route.fulfill({ status: 500, body: '{"message":"Disk full"}' })
      : route.fallback(),
  );
  await addToFirstLine(page, 'europa.py', '0');
  await sidebarItem(page, 'io.html').click();
  await choose('Save');
  await expect(sheet).toContainText('could not be saved');
  await choose('Keep Editing');
  await expect(editor(page, 'europa.py')).toContainText('radius = 10');
  expect(read('europa.py')).toBe('radius = 1\n');

  await sidebarItem(page, 'io.html').click();
  await choose('Don’t Save');
  await expect(editor(page, 'io.html')).toBeVisible();
  expect(read('europa.py')).toBe('radius = 1\n');
});

test('the editor’s keys: brackets, indent, undo, cursors, folds and find', async ({ page }) => {
  // The editor alone: where a language server finds definitions, ⌘-click goes
  // to one instead of adding a cursor (text-language-servers.spec.ts).
  await page.route('**/lsp/status*', route => route.fulfill({ status: 404 }));
  await open(page, 'europa.py', 'def f():\n    return 1\n\nio = io\n');
  const content = editor(page, 'europa.py');
  const lines = content.locator('.cm-line');

  await lines.last().click();
  await page.keyboard.type('x = (');
  await expect(lines.last()).toHaveText('x = ()');
  await page.keyboard.press('ControlOrMeta+z');
  await expect(lines.last()).toHaveText('');

  // `else:` moves out to its `if` as it is typed.
  await page.keyboard.type('if x:\ny\nelse:');
  await expect(lines.filter({ hasText: 'else:' })).toHaveText('else:');

  // Two cursors, one edit.
  await lines.nth(0).click();
  await page.keyboard.press('Home');
  await lines.nth(3).click({ modifiers: ['ControlOrMeta'], position: { x: 1, y: 5 } });
  await page.keyboard.type('#');
  await expect(lines.nth(0)).toHaveText('#def f():');
  await expect(lines.nth(3)).toHaveText('#io = io');
  await page.keyboard.press('ControlOrMeta+z');

  await page.locator('.text-pane .cm-foldGutter span[title="Fold line"]').first().click();
  await expect(content.locator('.cm-foldPlaceholder')).toBeVisible();

  // Find Next and Previous, with the focus in the find field.
  await lines.nth(0).click();
  await page.keyboard.press('ControlOrMeta+f');
  const field = page.locator('.text-pane input[name=search]');
  await field.pressSequentially('io');
  const place = () =>
    page.locator('.text-pane .cm-searchMatch-selected').evaluate(el => {
      const box = el.getBoundingClientRect();
      return box.x;
    });
  await field.press('Enter');
  const first = await place();
  await field.press('ControlOrMeta+g');
  await expect.poll(place).toBeGreaterThan(first);
  await field.press('ControlOrMeta+Shift+g');
  await expect.poll(place).toBe(first);
  await field.press('F3');
  await expect.poll(place).toBeGreaterThan(first);
  await field.press('Shift+F3');
  await expect.poll(place).toBe(first);
  await expect(field).toBeFocused();
});

test.describe('on a touch screen', () => {
  test.use({ hasTouch: true, isMobile: true, viewport: { width: 390, height: 780 } });

  test('the text and the find field are 16px, so iOS doesn’t zoom', async ({ page }) => {
    writeFileSync(at('europa.py'), 'radius = 1\n');
    await openWithToken(page);
    await page.getByRole('button', { name: 'Show Sidebar' }).click();
    await sidebarItem(page, 'europa.py').click();
    const content = editor(page, 'europa.py');
    await expect(content).toBeVisible();
    await expect(content).toHaveCSS('font-size', '16px');
    await expect(content).not.toBeFocused();
    await content.locator('.cm-line').first().click();
    await page.keyboard.press('ControlOrMeta+f');
    await expect(page.locator('.text-pane input[name=search]')).toHaveCSS('font-size', '16px');
  });

  test('a row of keys over the keyboard, with the last line above it', async ({ page }) => {
    writeFileSync(at('europa.py'), Array.from({ length: 80 }, (_, i) => `x${i} = 1`).join('\n'));
    await openWithToken(page);
    await page.getByRole('button', { name: 'Show Sidebar' }).click();
    await sidebarItem(page, 'europa.py').click();
    const content = editor(page, 'europa.py');
    await content.locator('.cm-line').first().tap();
    await page.keyboard.press('ControlOrMeta+End');
    // At the line's start Tab indents; after text it asks for completions.
    await page.keyboard.press('Home');
    const row = page.getByRole('toolbar', { name: 'Keys' });
    await expect(row).toHaveCount(0);
    // Chromium has no keyboard to show: a smaller viewport stands in for it.
    await page.setViewportSize({ width: 390, height: 400 });
    await expect(row).toBeVisible();
    /** How far the last line ends above the row's top. */
    const clear = async () => {
      const line = await content.locator('.cm-line', { hasText: /x79 = 1/ }).boundingBox();
      return (await row.boundingBox())!.y - (line!.y + line!.height);
    };
    await expect.poll(clear).toBeGreaterThanOrEqual(0);
    await row.getByRole('button', { name: 'Tab' }).tap();
    await row.getByRole('button', { name: '#' }).tap();
    await expect(content.locator('.cm-line', { hasText: /^ {4}#x79 = 1$/ })).toBeVisible();
    await expect.poll(clear).toBeGreaterThanOrEqual(0);
    await row.getByRole('button', { name: 'Hide keyboard' }).tap();
    await expect(row).toHaveCount(0);
    await expect(content).not.toBeFocused();
  });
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
