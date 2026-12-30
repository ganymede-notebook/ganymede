// Problems from language servers in cells (#1461), and completion (#1486),
// hover, signature help, go to definition and rename (#1476) from them: the app, a real
// `ganymede serve`, and the stand-in server global-setup configures for
// Python (fake-lsp.mjs), which objects to `lspbad`.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { ROOT_DIR } from './env';
import {
  openNotebook,
  openWithToken,
  pythonNotebook,
  removeFromServer,
  sidebarItem,
  statusLine,
} from './helpers';

const NOTEBOOK = 'language servers.ipynb';
const PROJECT = 'lsp notebook project';

test.beforeEach(() => {
  writeFileSync(join(ROOT_DIR, NOTEBOOK), pythonNotebook(['x = 1', 'y = x']));
});

test.afterEach(async () => {
  await removeFromServer(NOTEBOOK, PROJECT);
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

/** Rest the pointer on the first `word` in `cell`. */
async function rest(page: Page, cell: Locator, word: string) {
  const at = await cell.locator('.cm-content').evaluate((content, name) => {
    const walker = document.createTreeWalker(content, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const from = node.textContent!.indexOf(name);
      if (from < 0) continue;
      const range = document.createRange();
      range.setStart(node, from);
      range.setEnd(node, from + name.length);
      const box = range.getBoundingClientRect();
      return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
    }
    return null;
  }, word);
  await page.mouse.move(at!.x, at!.y);
}

type Agent = {
  __ganymedeE2E: Record<
    string,
    () => { definition(cell: number, cursor: number): Promise<unknown> } | undefined
  >;
};

test('hover, signature help, definition and rename across cells, with no kernel', async ({
  page,
}) => {
  const declared = 'def area(width, height):\n    return width * height';
  writeFileSync(
    join(ROOT_DIR, NOTEBOOK),
    pythonNotebook([declared, '%time total = area(2, 3)\nlspbad = total']),
  );
  await openWithToken(page);
  await openNotebook(page, NOTEBOOK);
  const cells = page.locator('.jp-CodeCell');
  const lines = (i: number) => cells.nth(i).locator('.cm-line');
  const marks = cells.nth(1).locator('.cm-lintRange-error');
  await expect(marks).toHaveText('lspbad');

  const hover = page.locator('.cm-hover-help');
  await rest(page, cells.nth(1), 'area');
  await expect(hover.locator('strong')).toHaveText('area');
  await expect(hover.locator('img')).toHaveCount(1);
  await expect(hover.locator('img')).not.toHaveAttribute('onerror');
  // With a mark in the same place, both show.
  await page.mouse.move(0, 0);
  await expect(hover).toHaveCount(0);
  await rest(page, cells.nth(1), 'lspbad');
  await expect(page.locator('.cm-tooltip-lint')).toContainText('lspbad is not allowed here');
  await expect(hover.locator('strong')).toHaveText('lspbad');
  await page.mouse.move(0, 0);

  await cells.nth(1).locator('.cm-content').click();
  await page.keyboard.press('ControlOrMeta+End');
  await page.keyboard.type('\narea(1, ');
  const signature = page.locator('.cm-signature-help');
  await expect(signature.locator('.cm-signature-label')).toHaveText('area(width, height)');
  await expect(signature.locator('.cm-signature-active')).toHaveText('height');
  await page.keyboard.press('Escape');
  await page.keyboard.type('2)');

  // The built-in agent's lookup: `area` on the last line of the second cell.
  const found = await page.evaluate(
    hook => (window as unknown as Agent).__ganymedeE2E[hook]!()?.definition(1, 40),
    `agentLanguage:${NOTEBOOK}`,
  );
  expect(found).toEqual([{ cell: 0, start: 4, end: 8 }]);

  await page.keyboard.press('Home');
  await page.keyboard.press('F12');
  await expect(cells.nth(0)).toHaveClass(/jp-mod-active/);
  await expect
    .poll(() => page.evaluate(() => window.getSelection()?.toString() ?? ''))
    .toBe('area');

  await page.keyboard.press('F2');
  const input = page.locator('.rename-prompt input');
  await expect(input).toHaveValue('area');
  await input.fill('surface');
  await input.press('Enter');
  await expect(lines(0).first()).toHaveText('def surface(width, height):');
  await expect(lines(1)).toHaveText([
    '%time total = surface(2, 3)',
    'lspbad = total',
    'surface(1, 2)',
  ]);

  // One change in each cell.
  await cells.nth(0).locator('.cm-content').click();
  await page.keyboard.press('ControlOrMeta+z');
  await expect(lines(0).first()).toHaveText('def area(width, height):');
  await cells.nth(1).locator('.cm-content').click();
  await page.keyboard.press('ControlOrMeta+z');
  await expect(lines(1)).toHaveText(['%time total = area(2, 3)', 'lspbad = total', 'area(1, 2)']);
});

test('a long hover scrolls in its box; a definition elsewhere is a plain notice', async ({
  page,
}) => {
  writeFileSync(join(ROOT_DIR, NOTEBOOK), pythonNotebook(['lsplong = lsplib']));
  await openWithToken(page);
  await openNotebook(page, NOTEBOOK);
  const cell = page.locator('.jp-CodeCell');
  const hover = page.locator('.cm-hover-help');
  await expect(async () => {
    await page.mouse.move(0, 0);
    await rest(page, cell, 'lsplong');
    await expect(hover).toContainText('Paragraph 60.', { timeout: 2000 });
  }).toPass();
  const box = (await hover.boundingBox())!;
  expect(box.height).toBeLessThanOrEqual(320);
  expect(await hover.evaluate(el => el.scrollHeight - el.clientHeight)).toBeGreaterThan(320);
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.wheel(0, 5000);
  await expect
    .poll(() => hover.evaluate(el => el.scrollHeight - el.clientHeight - el.scrollTop))
    .toBeLessThan(2);
  await expect(hover.getByText('Paragraph 60.')).toBeInViewport();

  await cell.locator('.cm-content').click();
  await page.keyboard.press('End');
  await page.keyboard.press('F12');
  const notice = page.locator('.pane-notice');
  await expect(notice).toContainText('Defined in math/__init__.pyi, outside this notebook.');
  await expect(notice).toHaveRole('status');
  await expect(notice).toHaveClass(/problem-info/);
  // Not the colour of a failure.
  const [border, red] = await notice.evaluate(el => {
    const probe = document.createElement('div');
    probe.style.color = 'var(--red)';
    el.append(probe);
    const found = [getComputedStyle(el).borderTopColor, getComputedStyle(probe).color];
    probe.remove();
    return found;
  });
  expect(border).not.toBe(red);
});

test('Tab completes from the server, with no kernel', async ({ page }) => {
  writeFileSync(join(ROOT_DIR, NOTEBOOK), pythonNotebook(['x = 1', 'y = lsp']));
  await openWithToken(page);
  await openNotebook(page, NOTEBOOK);
  const cells = page.locator('.jp-CodeCell');
  const lines = (i: number) => cells.nth(i).locator('.cm-line');
  const noKernel = () => expect(statusLine(page).locator('.status-dot')).toHaveClass(/\bs-none\b/);
  await noKernel();
  await cells.nth(1).locator('.cm-content').click();
  await page.keyboard.press('End');
  const completer = page.locator('.jp-Completer:not(.lm-mod-hidden)');
  const items = completer.locator('.jp-Completer-item');
  // The server connects as the notebook opens.
  await page.keyboard.press('Tab');
  await expect(items.locator('.jp-Completer-match')).toHaveText(['lspmax', 'lspsum']);
  await expect(completer.locator('.jp-Completer-docpanel')).toHaveText(
    'lspmax of the fake server.',
  );
  await page.keyboard.press('ArrowDown');
  await expect(completer.locator('.jp-Completer-docpanel')).toHaveText(
    'lspsum of the fake server.',
  );
  await page.keyboard.press('Enter');
  await expect(lines(1)).toHaveText(['y = lspsum']);
  await noKernel();

  // An item with an import: in the first cell, one change in each.
  await page.keyboard.type(' + lspm');
  await page.keyboard.press('Tab');
  await expect(items).toHaveCount(1);
  await items.click();
  await expect(lines(1)).toHaveText(['y = lspsum + lspmax']);
  await expect(lines(0)).toHaveText(['from lsplib import lspmax', 'x = 1']);
  await noKernel();
  await cells.nth(0).locator('.cm-content').click();
  await page.keyboard.press('ControlOrMeta+z');
  await expect(lines(0)).toHaveText(['x = 1']);

  // One whose import can't be made: the name alone, and the pane says so.
  await cells.nth(1).locator('.cm-content').click();
  await page.keyboard.press('End');
  await page.keyboard.type(' + lsq');
  await page.keyboard.press('Tab');
  await expect(completer.locator('.jp-Completer-docpanel')).toHaveText(
    'lsqlate of the fake server.',
  );
  await page.keyboard.press('Enter');
  await expect(lines(1)).toHaveText(['y = lspsum + lspmax + lsqlate']);
  await expect(page.getByText('Inserted lsqlate without its import')).toBeVisible();
});

// The document is at the notebook's own path, in its project (#1552).
test('a notebook in a project: a module beside it, and the settings', async ({ page }) => {
  const at = (name: string) => join(ROOT_DIR, PROJECT, name);
  mkdirSync(at('pkg'), { recursive: true });
  writeFileSync(at('pyproject.toml'), 'forbid = "lspproject"\n');
  writeFileSync(at('pkg/lspmod_moons.py'), '# Moons.\ndef plume(x):\n    return x\n');
  const source = pythonNotebook(['from lspmod_moons import plume', 'plume(lspproject)']);
  writeFileSync(at('pkg/nb.ipynb'), source);
  await openWithToken(page);
  await sidebarItem(page, PROJECT).click();
  await sidebarItem(page, 'pkg').click();
  await openNotebook(page, 'nb.ipynb');
  const cells = page.locator('.jp-CodeCell');
  // The setting's word, and no unresolved module.
  await expect(cells.nth(1).locator('.cm-lintRange-error')).toHaveText('lspproject');
  await expect(page.locator('.jp-CodeCell .cm-lintRange-error')).toHaveCount(1);
  expect(readFileSync(at('pkg/nb.ipynb'), 'utf8')).toBe(source);

  await cells.nth(1).locator('.cm-content').click();
  await page.keyboard.press('Home');
  await page.keyboard.press('F12');
  const module = page.getByRole('textbox', { name: 'lspmod_moons.py' });
  await expect(module).toBeVisible();
  // At the name: what is typed next lands there.
  await page.keyboard.type('at_');
  await expect(page.locator('.file-editor .cm-line').nth(1)).toHaveText('def at_plume(x):');
});

test('the switch hides the marks only', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('ganymede-ui:type-errors', 'off'));
  writeFileSync(join(ROOT_DIR, NOTEBOOK), pythonNotebook(['x = lspbad']));
  await openWithToken(page);
  await openNotebook(page, NOTEBOOK);
  const cell = page.locator('.jp-CodeCell');
  const hover = page.locator('.cm-hover-help strong');
  await expect(async () => {
    await page.mouse.move(0, 0);
    await rest(page, cell, 'lspbad');
    await expect(hover).toHaveText('lspbad', { timeout: 2000 });
  }).toPass();
  await expect(cell.locator('.cm-lintRange-error')).toHaveCount(0);
});
