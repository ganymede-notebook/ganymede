// Tab expands Emmet abbreviations (#1526) in markup and styles, in a text
// file and in a cell, and elsewhere does what it did: the app and a real
// `ganymede serve`. Only the last test, which completes, needs a kernel.
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { ROOT_DIR } from './env';
import { openNotebook, openWithToken, removeFromServer, sidebarItem, waitForIdle } from './helpers';

const HTML = 'emmet.html';
const TSX = 'emmet.tsx';
const TYPESCRIPT = 'emmet ts.ipynb';
const PYTHON = 'emmet py.ipynb';

const at = (name: string) => join(ROOT_DIR, name);
const read = (name: string) => readFileSync(at(name), 'utf8');

const notebook = (language: 'typescript' | 'python', sources: string[]) =>
  JSON.stringify({
    nbformat: 4,
    nbformat_minor: 5,
    metadata: {
      kernelspec:
        language === 'python'
          ? { name: 'python3', display_name: 'Python 3', language }
          : { name: 'cdp-node', display_name: 'TypeScript', language },
      language_info: { name: language },
    },
    cells: sources.map((source, i) => ({
      cell_type: 'code',
      id: `cell-${i}`,
      metadata: {},
      source,
      outputs: [],
      execution_count: null,
    })),
  });

/** An editor's text, a line per element. */
const text = (content: Locator) => async () =>
  (await content.locator('.cm-line').allTextContents()).join('\n');

/** Opens the text file `name` holding `source`, the cursor at the end of line `line`. */
async function openFile(page: Page, name: string, source: string, line: number) {
  writeFileSync(at(name), source);
  await openWithToken(page);
  await sidebarItem(page, name).click();
  const content = page.getByRole('textbox', { name, exact: true });
  await content.locator('.cm-line').nth(line).click();
  await page.keyboard.press('End');
  return content;
}

/** The cursor at the end of line `line` of cell `cell`. */
async function inCell(page: Page, cell: number, line: number) {
  const content = page.locator('.jp-CodeCell').nth(cell).locator('.cm-content');
  await content.locator('.cm-line').nth(line).click();
  await page.keyboard.press('End');
  return content;
}

test.afterEach(async () => {
  await removeFromServer(HTML, TSX, TYPESCRIPT, PYTHON);
});

test('expands in an HTML file, steps through the fields, and indents elsewhere', async ({
  page,
}) => {
  const content = await openFile(page, HTML, '<body>\n  \n</body>\n', 1);
  await page.keyboard.type('ul.moons>li*2');
  await page.keyboard.press('Tab');
  await expect
    .poll(text(content))
    .toBe('<body>\n  <ul class="moons">\n    <li></li>\n    <li></li>\n  </ul>\n</body>\n');
  await page.keyboard.type('Io');
  await page.keyboard.press('Tab');
  await page.keyboard.type('Europa');
  await page.keyboard.press('ControlOrMeta+s');
  await expect
    .poll(() => read(HTML))
    .toBe('<body>\n  <ul class="moons">\n    <li>Io</li>\n    <li>Europa</li>\n  </ul>\n</body>\n');
  // In a line's leading space there is no abbreviation: Tab indents.
  await content.locator('.cm-line').first().click();
  await page.keyboard.press('Home');
  await page.keyboard.press('Tab');
  await expect
    .poll(async () => (await content.locator('.cm-line').first().textContent())!)
    .toMatch(/^ +<body>$/);
});

test('expands in the JSX of a .tsx file, and leaves its code alone', async ({ page }) => {
  const source = 'const moon = io.name;\nexport const A = () => (\n  <div>\n    \n  </div>\n);\n';
  const content = await openFile(page, TSX, source, 3);
  await page.keyboard.type('p.note');
  await page.keyboard.press('Tab');
  // What is typed before the library is there would drop the expansion.
  await expect(content).toContainText('<p className="note">');
  await page.keyboard.type('Io');
  await expect.poll(text(content)).toContain('  <div>\n    <p className="note">Io</p>\n  </div>');
  // In code, `io.name` is no abbreviation: Tab leaves it as it is.
  await content.locator('.cm-line').first().click();
  await page.keyboard.press('End');
  await page.keyboard.press('ArrowLeft');
  await page.keyboard.press('Tab');
  await page.keyboard.type('s');
  await expect(content.locator('.cm-line').first()).toHaveText('const moon = io.names;');
});

test('expands in a TypeScript template cell, and one undo gives it back', async ({ page }) => {
  writeFileSync(at(TYPESCRIPT), notebook('typescript', ['jupyter.html`\n  \n`;']));
  await openWithToken(page);
  await openNotebook(page, TYPESCRIPT);
  const content = await inCell(page, 0, 1);
  await page.keyboard.type('em.a');
  await page.keyboard.press('Tab');
  await expect.poll(text(content)).toBe('jupyter.html`\n  <em class="a"></em>\n`;');
  await page.keyboard.press('ControlOrMeta+z');
  await expect.poll(text(content)).toBe('jupyter.html`\n  em.a\n`;');
});

test('expands in a Python HTML() cell, and Escape leaves the fields', async ({ page }) => {
  writeFileSync(at(PYTHON), notebook('python', ['HTML("""\n\n""")', 'HTML("")']));
  await openWithToken(page);
  await openNotebook(page, PYTHON);
  const content = await inCell(page, 0, 1);
  await page.keyboard.type('ul>li.x*2');
  await page.keyboard.press('Tab');
  await expect(content).toContainText('<li class="x">');
  await page.keyboard.type('Io');
  await page.keyboard.press('Tab');
  await page.keyboard.type('Europa');
  await expect
    .poll(text(content))
    .toBe('HTML("""\n<ul>\n    <li class="x">Io</li>\n    <li class="x">Europa</li>\n</ul>\n""")');

  // In a one-line string the attribute takes the other quote.
  const second = await inCell(page, 1, 0);
  await page.keyboard.press('ArrowLeft');
  await page.keyboard.press('ArrowLeft');
  await page.keyboard.type('a');
  await page.keyboard.press('Tab');
  await expect.poll(text(second)).toBe(`HTML("<a href=''></a>")`);
  // Escape ends the fields and stays in the editor; the next one leaves it.
  await page.keyboard.press('Escape');
  await expect(second).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(second).not.toBeFocused();
});

test('leaves Tab to indenting and completing in a cell', async ({ page }) => {
  writeFileSync(at(TYPESCRIPT), notebook('typescript', ['']));
  await openWithToken(page);
  await openNotebook(page, TYPESCRIPT);
  const content = await inCell(page, 0, 0);
  await page.keyboard.press('Tab');
  await expect.poll(text(content)).toMatch(/^ +$/);
  await page.keyboard.type('console.');
  await page.keyboard.press('Tab');
  const completer = page.locator('.jp-Completer');
  await expect(completer.getByText('log', { exact: true })).toBeVisible({ timeout: 60_000 });
  await waitForIdle(page);
});
