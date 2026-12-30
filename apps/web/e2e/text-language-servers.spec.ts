// Language servers in text files (#1513), against the run's stand-in servers
// (fake-lsp.mjs): `ganymede serve` starts them, and the editor of a .tsx,
// .py or .html file shows what they say.
import { type ChildProcess, spawn } from 'node:child_process';
import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { CONFIG_FILE, GANYMEDE_BIN, GANYMEDE_URL, KERNEL, LSP_LOG, ROOT_DIR, TOKEN } from './env';
import { openWithToken, removeFromServer, sidebarItem } from './helpers';
import { startMountProxy } from './mount-proxy';

const NAMES = ['lsp.tsx', 'lsp-other.tsx', 'lsp.py', 'lsp.html', 'lsp.txt', 'lsp-locked.tsx'];
const OTHER = 'one\nconst lspother = 1\n';

const at = (name: string) => join(ROOT_DIR, name);
const read = (name: string) => readFileSync(at(name), 'utf8');
const editor = (page: Page, name = 'lsp.tsx') => page.getByRole('textbox', { name, exact: true });
const lines = (page: Page) => page.locator('.file-editor .cm-line');
const marks = (page: Page) => page.locator('.file-editor .cm-lintRange-error');
const list = (page: Page) => page.locator('.file-editor .cm-tooltip-autocomplete');
const items = (page: Page) => list(page).locator('.cm-completionLabel');
const hover = (page: Page) => page.locator('.cm-hover-doc, .cm-tooltip-hover').first();
const notice = (page: Page) => page.locator('.text-notice');

/** What the first server was told about `name`, oldest first. */
function told(name: string): { method: string; text?: string }[] {
  let log = '';
  try {
    log = readFileSync(LSP_LOG, 'utf8');
  } catch {
    // Nothing yet.
  }
  return log
    .split('\n')
    .filter(Boolean)
    .map(line => JSON.parse(line) as { method: string; uri: string; text?: string })
    .filter(entry => entry.uri.endsWith(`/${name}`));
}
const methods = (name: string) => told(name).map(e => e.method);

async function open(page: Page, text: string, name = 'lsp.tsx') {
  writeFileSync(at(name), text);
  await openWithToken(page);
  await sidebarItem(page, name).click();
  await expect(editor(page, name)).toBeVisible();
  // The server has the document, so what is asked next reaches it.
  await expect.poll(() => methods(name)).toContain('didOpen');
}

/** Clicks into `word`, the first time it is on line `line`. */
async function click(page: Page, line: number, word: string, options?: { modifiers: ['Control'] }) {
  const spot = await lines(page)
    .nth(line)
    .evaluate((el, w) => {
      const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        const i = node.textContent!.indexOf(w);
        if (i < 0) continue;
        const range = document.createRange();
        range.setStart(node, i);
        range.setEnd(node, i + w.length);
        const box = range.getBoundingClientRect();
        return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
      }
      throw new Error(`no ${w} in ${el.textContent}`);
    }, word);
  if (options) await page.keyboard.down('Control');
  await page.mouse.click(spot.x, spot.y);
  if (options) await page.keyboard.up('Control');
  return spot;
}

async function endOf(page: Page, line: number) {
  await lines(page).nth(line).click();
  await page.keyboard.press('End');
}

/**
 * Past CodeMirror's `interactionDelay`: a list that has just opened takes no
 * key, so none is accepted by accident, and nothing in the page says when.
 */
const settle = (page: Page) =>
  // eslint-disable-next-line no-restricted-properties -- the delay is a time, with nothing to poll
  page.waitForTimeout(100);

async function command(page: Page, name: RegExp) {
  await page.keyboard.press('ControlOrMeta+Shift+p');
  await page.getByRole('dialog').getByRole('option', { name }).click();
}

const PROJECT = 'lsp-project';

test.beforeEach(() => {
  rmSync(LSP_LOG, { force: true });
  writeFileSync(at('lsp-other.tsx'), OTHER);
});

test.afterEach(async () => {
  await removeFromServer(...NAMES, PROJECT);
});

test('marks from every server as you type, hidden with the type errors switch', async ({
  page,
}) => {
  await open(page, 'x = 1\n');
  await expect(marks(page)).toHaveCount(0);
  await endOf(page, 0);
  await page.keyboard.type(' + lspbad');
  await expect(marks(page).first()).toHaveText('lspbad');
  const spot = await click(page, 0, 'lspbad');
  await page.mouse.move(spot.x + 1, spot.y);
  const tip = page.locator('.cm-tooltip-lint');
  await expect(tip).toContainText('lspbad is not allowed here');
  await expect(tip).toContainText('the second server objects too');

  await command(page, /Show or Hide Type Errors/);
  await expect(marks(page)).toHaveCount(0);
  await command(page, /Show or Hide Type Errors/);
  await expect(marks(page).first()).toHaveText('lspbad');
});

test('completes while typing and on Tab from every server, with the import', async ({ page }) => {
  await open(page, 'x = 1\ny = \n');
  await endOf(page, 1);
  await page.keyboard.type('lsp');
  await expect(items(page)).toHaveText(['lspmax', 'lspsum', 'lspsecond']);
  await page.keyboard.press('Escape');
  await expect(list(page)).toHaveCount(0);
  await page.keyboard.press('Tab');
  await expect(items(page).first()).toHaveText('lspmax');
  await expect(page.locator('.cm-completionInfo')).toContainText('lspmax of the fake server.');
  await settle(page);
  await page.keyboard.press('Enter');
  await expect(lines(page)).toHaveText(['from lsplib import lspmax', 'x = 1', 'y = lspmax', '']);

  // Tab with the list open takes it; with none and nothing before, it indents.
  await page.keyboard.type(' + lspsu');
  await expect(items(page)).toHaveText(['lspsum']);
  await settle(page);
  await page.keyboard.press('Tab');
  await expect(lines(page).nth(2)).toHaveText('y = lspmax + lspsum');
  await endOf(page, 2);
  await page.keyboard.press('Enter');
  await page.keyboard.press('Tab');
  await expect
    .poll(() =>
      lines(page)
        .nth(3)
        .evaluate(el => el.textContent),
    )
    .toBe('  ');
});

test('hover, signature help, F12, Ctrl-click and F2 answer as in cells', async ({ page }) => {
  await open(page, 'def area(width, height):\n    pass\ntotal = area\n');
  const spot = await click(page, 2, 'total');
  await page.mouse.move(spot.x + 1, spot.y);
  await expect(hover(page)).toContainText('total from fake');

  await endOf(page, 2);
  await page.keyboard.type('(1, ');
  const help = page.locator('.cm-signature-help');
  await expect(help.locator('.cm-signature-active')).toHaveText('height');
  await page.keyboard.press('Escape');
  await page.keyboard.type('2)');

  const selected = () => page.evaluate(() => window.getSelection()?.toString() ?? '');
  await click(page, 2, 'area');
  await page.keyboard.press('F12');
  await expect.poll(selected).toBe('area');
  await click(page, 2, 'total');
  await click(page, 2, 'area', { modifiers: ['Control'] });
  await expect.poll(selected).toBe('area');

  await page.keyboard.press('F2');
  const input = page.locator('.rename-prompt input');
  await expect(input).toHaveValue('area');
  await input.fill('surface');
  await page.keyboard.press('Enter');
  await expect(lines(page).nth(0)).toHaveText('def surface(width, height):');
  await expect(lines(page).nth(2)).toHaveText('total = surface(1, 2)');
});

test('a definition in another file opens there, asking about edits; outside the root is named', async ({
  page,
}) => {
  await open(page, 'x = lspother + lsplib\n');
  await click(page, 0, 'lsplib');
  await page.keyboard.press('F12');
  await expect(notice(page)).toContainText('math/__init__.pyi, outside the server’s folder');

  await endOf(page, 0);
  await page.keyboard.type(' ');
  await click(page, 0, 'lspother');
  await page.keyboard.press('F12');
  const ask = page.getByRole('dialog');
  await ask.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(editor(page, 'lsp-other.tsx')).toBeVisible();
  expect(read('lsp.tsx')).toBe('x = lspother + lsplib \n');
  // At the place: what is typed next lands there.
  await page.keyboard.type('at_');
  await expect(lines(page).nth(1)).toHaveText('const at_lspother = 1');
});

test('a definition far down another file is scrolled to', async ({ page }) => {
  writeFileSync(
    at('lsp-other.tsx'),
    Array.from({ length: 600 }, (_, i) => `line ${i + 1}\n`).join(''),
  );
  await open(page, 'lspfar\n');
  await click(page, 0, 'lspfar');
  await page.keyboard.press('F12');
  await expect(editor(page, 'lsp-other.tsx')).toBeVisible();
  await expect(page.locator('.file-editor .cm-line', { hasText: /^line 500$/ })).toBeInViewport();
});

test('references in two files are listed, gone to one by one, and left with Escape', async ({
  page,
}) => {
  await open(page, 'x = lspother\n');
  await click(page, 0, 'lspother');
  await page.keyboard.press('Shift+F12');
  const panel = page.getByRole('region', { name: '2 references to lspother in 2 files' });
  const places = panel.getByRole('list').getByRole('button');
  await expect(places).toHaveText(['Line 1 x = lspother', 'Line 2 const lspother = 1']);
  await expect(places.first()).toBeFocused();
  // Under the editor, not over it.
  const box = (await panel.boundingBox())!;
  const above = (await page.locator('.file-editor').boundingBox())!;
  expect(above.y + above.height).toBeLessThanOrEqual(box.y + 1);

  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Enter');
  await expect(editor(page, 'lsp-other.tsx')).toBeVisible();
  await expect(places.nth(1)).toHaveAttribute('aria-current', 'true');
  await page.keyboard.type('at_');
  await expect(lines(page).nth(1)).toHaveText('const at_lspother = 1');

  // The list stays, and goes back, asking about that edit first.
  await places.first().click();
  await page.getByRole('dialog').getByRole('button', { name: 'Save', exact: true }).click();
  await expect(editor(page)).toBeVisible();
  await page.keyboard.type('back_');
  await expect(lines(page).nth(0)).toHaveText('x = back_lspother');

  await places.first().focus();
  await page.keyboard.press('Escape');
  await expect(panel).toHaveCount(0);
  await expect(editor(page)).toBeFocused();
});

test('a read-only file lists references by its key, and Escape comes back to it', async ({
  page,
}) => {
  writeFileSync(at('lsp-locked.tsx'), 'x = lspother\n');
  chmodSync(at('lsp-locked.tsx'), 0o444);
  await openWithToken(page);
  await sidebarItem(page, 'lsp-locked.tsx').click();
  await expect(page.locator('.text-pane')).toContainText('Read-only');
  await expect.poll(() => methods('lsp-locked.tsx')).toContain('didOpen');
  const content = page.locator('.file-editor .cm-content');
  await click(page, 0, 'lspother');
  await expect(content).toBeFocused();
  await page.keyboard.type('typed');
  await page.keyboard.press('Backspace');
  await page.keyboard.press('Enter');
  await expect(lines(page).nth(0)).toHaveText('x = lspother');

  await click(page, 0, 'lspother');
  await page.keyboard.press('Shift+F12');
  const panel = page.getByRole('region', { name: '2 references to lspother in 2 files' });
  await expect(panel.getByRole('list').getByRole('button').first()).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(panel).toHaveCount(0);
  await expect(content).toBeFocused();
  // Tab leaves it, as it can't indent.
  await page.keyboard.press('Tab');
  await expect(content).not.toBeFocused();
});

test('a rename across two files asks, saves both, and reads a changed file again', async ({
  page,
}) => {
  const other = '\uFEFFuse(lspshared)\r\nlast(lspshared)';
  writeFileSync(at('lsp-other.tsx'), other);
  await open(page, 'lspshared = 1\n');
  const rename = async (to: string) => {
    await page.keyboard.press('F2');
    await page.locator('.rename-prompt input').fill(to);
    await page.keyboard.press('Enter');
  };
  const sheet = page.getByRole('dialog', { name: 'Rename lspshared to both in 2 files?' });

  await click(page, 0, 'lspshared');
  await rename('both');
  await expect(sheet.getByRole('listitem')).toHaveText([
    'lsp.tsx1 change',
    'lsp-other.tsx2 changes',
  ]);
  await expect(sheet.getByRole('button', { name: 'Rename' })).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(sheet).toHaveCount(0);
  await expect(editor(page)).toBeFocused();
  await expect(lines(page).nth(0)).toHaveText('lspshared = 1');
  expect(read('lsp.tsx')).toBe('lspshared = 1\n');
  expect(read('lsp-other.tsx')).toBe(other);

  // A use added on disk after the server read the file is renamed too.
  writeFileSync(at('lsp-other.tsx'), `${other}\r\nmore(lspshared)`);
  await click(page, 0, 'lspshared');
  await page.keyboard.press('Shift+F12');
  await expect(page.getByRole('region', { name: /references to lspshared/ })).toBeVisible();
  // Not a click: the mouse rests on the name, whose hover may cover it by now.
  await editor(page).focus();
  await rename('both');
  await expect(sheet.getByRole('listitem')).toHaveText([
    'lsp.tsx1 change',
    'lsp-other.tsx3 changes',
  ]);
  await sheet.getByRole('button', { name: 'Rename' }).click();
  await expect(notice(page)).toHaveText(/^Renamed in 2 files\./);
  await expect(page.getByRole('region', { name: /references to lspshared/ })).toHaveCount(0);
  await expect(lines(page).nth(0)).toHaveText('both = 1');
  expect(read('lsp.tsx')).toBe('both = 1\n');
  expect(read('lsp-other.tsx')).toBe('\uFEFFuse(both)\r\nlast(both)\r\nmore(both)');
  // Undo covers this file.
  await editor(page).focus();
  await page.keyboard.press('ControlOrMeta+z');
  await expect(lines(page).nth(0)).toHaveText('lspshared = 1');
  expect(read('lsp-other.tsx')).toContain('use(both)');
});

test('another tab with a renamed file open and unedited shows the change', async ({
  page,
  context,
}) => {
  writeFileSync(at('lsp-other.tsx'), 'use(lspshared)\n');
  const second = await context.newPage();
  await open(second, 'use(lspshared)\n', 'lsp-other.tsx');
  await open(page, 'lspshared = 1\n');
  await click(page, 0, 'lspshared');
  await page.keyboard.press('F2');
  await page.locator('.rename-prompt input').fill('both');
  await page.keyboard.press('Enter');
  await page.getByRole('dialog').getByRole('button', { name: 'Rename' }).click();
  await expect(notice(page)).toContainText('Renamed in 2 files.');
  await second.bringToFront();
  await second.evaluate(() => void window.dispatchEvent(new Event('focus')));
  await expect(lines(second).nth(0)).toHaveText('use(both)');
});

test('a rename is refused when unsaved edits in another tab move a renamed place', async ({
  page,
  context,
}) => {
  writeFileSync(at('lsp-other.tsx'), 'use(lspshared)\n');
  const second = await context.newPage();
  await open(second, 'use(lspshared)\n', 'lsp-other.tsx');
  await click(second, 0, 'use');
  await second.keyboard.press('Home');
  await second.keyboard.type('new ');
  await expect.poll(() => told('lsp-other.tsx').at(-1)!.text).toBe('new use(lspshared)\n');
  await open(page, 'lspshared = 1\n');
  await click(page, 0, 'lspshared');
  await page.keyboard.press('F2');
  await page.locator('.rename-prompt input').fill('both');
  await page.keyboard.press('Enter');
  await expect(notice(page)).toContainText(
    'Can’t rename: lsp-other.tsx isn’t as the language server read it',
  );
  await expect(page.getByRole('dialog')).toHaveCount(0);
  expect(read('lsp.tsx')).toBe('lspshared = 1\n');
  expect(read('lsp-other.tsx')).toBe('use(lspshared)\n');
  // Nothing unsaved is left behind for the next test.
  await second.keyboard.press('ControlOrMeta+z');
});

test('formats the file or the selection as one change, the cursor staying', async ({ page }) => {
  await open(page, 'first   \nsecond   \n');
  // Selection: the second line alone.
  await endOf(page, 1);
  await page.keyboard.press('Shift+Home');
  await page.keyboard.press('Alt+Shift+f');
  await expect
    .poll(() =>
      lines(page)
        .nth(1)
        .evaluate(el => el.textContent),
    )
    .toBe('second');
  expect(
    await lines(page)
      .nth(0)
      .evaluate(el => el.textContent),
  ).toBe('first   ');
  await page.keyboard.press('ControlOrMeta+z');
  await expect
    .poll(() =>
      lines(page)
        .nth(1)
        .evaluate(el => el.textContent),
    )
    .toBe('second   ');

  // The whole file, from the palette.
  await lines(page).nth(0).click();
  await page.keyboard.press('Home');
  await command(page, /Format File/);
  await expect.poll(() => lines(page).allTextContents()).toEqual(['first', 'second', '']);
  await editor(page).focus();
  await page.keyboard.type('>');
  await expect(lines(page).nth(0)).toHaveText('>first');
});

test('the server has the editor’s text, and hears of saves and closing', async ({ page }) => {
  // The server stops with its last page, maybe before it reads the closing,
  // so that one is watched as it leaves the page.
  const sent: string[] = [];
  page.on('websocket', ws => ws.on('framesent', f => sent.push(String(f.payload))));
  await open(page, '\uFEFF😀 = lspbad\r\ntwo = lspbad\r\n', 'lsp.py');
  expect(told('lsp.py')[0]!.text).toBe('😀 = lspbad\ntwo = lspbad\n');
  await expect(marks(page)).toHaveText(['lspbad', 'lspbad']);
  await endOf(page, 1);
  await page.keyboard.type('!');
  await expect.poll(() => told('lsp.py').at(-1)!.text).toBe('😀 = lspbad\ntwo = lspbad!\n');
  await page.keyboard.press('ControlOrMeta+s');
  await expect.poll(() => methods('lsp.py')).toContain('didSave');
  expect(read('lsp.py')).toBe('\uFEFF😀 = lspbad\r\ntwo = lspbad!\r\n');

  // A change on disk, without edits here, is a change of the document.
  writeFileSync(at('lsp.py'), 'three = 3\n');
  await page.evaluate(() => void window.dispatchEvent(new Event('focus')));
  await expect.poll(() => told('lsp.py').at(-1)!.text).toBe('three = 3\n');
  await expect(marks(page)).toHaveCount(0);

  await sidebarItem(page, 'lsp-other.tsx').click();
  await expect(editor(page, 'lsp-other.tsx')).toBeVisible();
  await expect
    .poll(() => sent.filter(m => m.includes('textDocument/didClose') && m.includes('/lsp.py')))
    .toHaveLength(1);
});

test('a file in a project is read with the project’s settings', async ({ page }) => {
  mkdirSync(at(`${PROJECT}/pkg`), { recursive: true });
  writeFileSync(at(`${PROJECT}/pyproject.toml`), 'forbid = "lspproject"\n');
  writeFileSync(at(`${PROJECT}/pkg/mod.py`), 'x = lspproject\n');
  // The same text outside the project.
  await open(page, 'x = lspproject + lspbad\n', 'lsp.py');
  await expect(marks(page)).toHaveText(['lspbad']);

  await sidebarItem(page, PROJECT).click();
  await sidebarItem(page, 'pkg').click();
  await sidebarItem(page, 'mod.py').click();
  await expect(editor(page, 'mod.py')).toBeVisible();
  await expect(marks(page)).toHaveText(['lspproject']);
});

test('a read-only file has marks and hover only', async ({ page }) => {
  writeFileSync(at('lsp.py'), 'x = lspbad   \n');
  chmodSync(at('lsp.py'), 0o444);
  try {
    await openWithToken(page);
    await sidebarItem(page, 'lsp.py').click();
    await expect(marks(page)).toHaveText('lspbad');
    const spot = await click(page, 0, 'x');
    await page.mouse.move(spot.x + 1, spot.y);
    await expect(hover(page)).toContainText('x from fake');
    await page.keyboard.press('Alt+Shift+f');
    await page.keyboard.press('ControlOrMeta+Shift+p');
    const dialog = page.getByRole('dialog');
    await expect(dialog.getByRole('option', { name: /Go to Definition/ })).toBeVisible();
    await expect(dialog.getByRole('option', { name: /Format File|Rename Symbol/ })).toHaveCount(1);
    await expect(dialog.getByRole('option', { name: /Rename Symbol/ })).toHaveAttribute(
      'aria-disabled',
      'true',
    );
    await expect(list(page)).toHaveCount(0);
    expect(read('lsp.py')).toBe('x = lspbad   \n');
  } finally {
    chmodSync(at('lsp.py'), 0o644);
  }
});

test('an HTML file has them too, and a file no server matches has nothing', async ({ page }) => {
  const sockets: string[] = [];
  const chunks: string[] = [];
  page.on('websocket', ws => sockets.push(ws.url()));
  page.on('request', r => chunks.push(r.url()));
  writeFileSync(at('lsp.txt'), 'lspbad\n');
  await openWithToken(page);
  await sidebarItem(page, 'lsp.txt').click();
  await expect(editor(page, 'lsp.txt')).toBeVisible();
  await page.waitForLoadState('networkidle');
  expect(sockets.filter(url => url.includes('/lsp/'))).toEqual([]);
  expect(chunks.filter(url => url.includes('file-servers'))).toEqual([]);

  writeFileSync(at('lsp.html'), '<p>lspbad</p>\n');
  // The sidebar lists it once the folder is read again.
  await page.reload();
  await sidebarItem(page, 'lsp.html').click();
  await expect(marks(page)).toHaveText('lspbad');
  expect(sockets.some(url => url.includes('/lsp/ws/fake'))).toBe(true);
  expect(chunks.some(url => url.includes('file-servers'))).toBe(true);
});

test('a connected machine’s file asks that machine’s servers', async ({ page }) => {
  const port = Number(process.env.E2E_MACHINE_PORT ?? 18889);
  const root = join(tmpdir(), `ganymede-ui-e2e-lsp-machine-${process.pid}`);
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, 'far.py'), 'x = lspbad\n');
  let machine: ChildProcess | undefined;
  let proxy: Awaited<ReturnType<typeof startMountProxy>> | undefined;
  try {
    machine = spawn(
      GANYMEDE_BIN,
      ['serve', '--config', CONFIG_FILE, '--port', String(port), '--token', 'machine-token'].concat(
        ['--root-dir', root, '--default-kernel', KERNEL],
      ),
      { stdio: 'ignore' },
    );
    await expect
      .poll(async () =>
        fetch(`http://127.0.0.1:${port}/api/status?token=machine-token`).then(
          r => r.ok,
          () => false,
        ),
      )
      .toBe(true);
    proxy = await startMountProxy({
      port: Number(process.env.E2E_PROXY_PORT ?? 14274),
      app: new URL(GANYMEDE_URL),
      machineId: 'far',
      machine: new URL(`http://127.0.0.1:${port}`),
      machineToken: 'machine-token',
    });
    const sockets: string[] = [];
    page.on('websocket', ws => sockets.push(ws.url()));
    await page.goto(`${proxy.url}/?token=${TOKEN}`);
    await page.goto(`${proxy.url}/?kernels=server&machine=far&machine_name=Far`);
    await sidebarItem(page, 'far.py').click();
    await expect(marks(page)).toHaveText('lspbad');
    expect(sockets.filter(url => url.includes('/lsp/ws/'))).toEqual([
      expect.stringContaining('/machines/far/lsp/ws/fake'),
    ]);
  } finally {
    await proxy?.stop();
    if (machine && machine.exitCode === null) {
      const exited = new Promise(r => machine!.once('exit', r));
      machine.kill('SIGTERM');
      await exited;
    }
    rmSync(root, { recursive: true, force: true });
  }
});
