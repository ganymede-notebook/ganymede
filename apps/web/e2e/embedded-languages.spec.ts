// HTML and CSS written inside code are highlighted as HTML and CSS (#1517),
// and typing in them behaves as in HTML: the app and a real `ganymede serve`.
// No kernel is needed, so the Python cells need no Python.
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test, type Locator } from '@playwright/test';
import { ROOT_DIR } from './env';
import { openNotebook, openWithToken, removeFromServer } from './helpers';

const TYPESCRIPT = 'embedded ts.ipynb';
const PYTHON = 'embedded py.ipynb';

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

/** The color of the first highlighted token in `cell` whose text is `text`. */
const colorOf = (cell: Locator, text: string) =>
  cell
    .locator('.cm-content span')
    .filter({ hasText: new RegExp(`^${text}$`) })
    .first()
    .evaluate(el => getComputedStyle(el).color);

test.afterEach(async () => {
  await removeFromServer(TYPESCRIPT, PYTHON);
});

test('highlights HTML and CSS in TypeScript templates, and edits them as HTML', async ({
  page,
}) => {
  writeFileSync(
    join(ROOT_DIR, TYPESCRIPT),
    notebook('typescript', [
      'const s = css`p { margin: 0 }`;\njupyter.html`<section class="a">${s}</section>`;',
      'const t = md`<section>`;\nconst u = `plain`;',
      'html`\n  <p>x</p>\n`;',
    ]),
  );
  await openWithToken(page);
  await openNotebook(page, TYPESCRIPT);
  const cells = page.locator('.jp-CodeCell');

  // A tag name in an `html` template has a color of its own; in another
  // template it is part of the string.
  const string = await colorOf(cells.nth(1), '`plain`');
  const tag = await colorOf(cells.nth(0), 'section');
  expect(tag).not.toBe(string);
  expect(await colorOf(cells.nth(0), 'margin')).not.toBe(string);
  expect(await colorOf(cells.nth(1), '`<section>`')).toBe(string);

  // A tag typed inside closes itself.
  const editor = cells.nth(2).locator('.cm-content');
  await editor.locator('.cm-line').nth(1).click();
  await page.keyboard.press('End');
  await page.keyboard.type('<em>y');
  await expect(editor).toContainText('<em>y</em>');
});

test('highlights HTML in Python strings and %%html cells', async ({ page }) => {
  writeFileSync(
    join(ROOT_DIR, PYTHON),
    notebook('python', [
      'display.HTML(f"""<section class="a">{name}</section>""")\nx = "quoted"',
      '%%html\n<section id="b">\n<style>p { margin: 0 }</style>\n</section>',
      '<section>',
    ]),
  );
  await openWithToken(page);
  await openNotebook(page, PYTHON);
  const cells = page.locator('.jp-CodeCell');

  const string = await colorOf(cells.nth(0), '"quoted"');
  const tag = await colorOf(cells.nth(0), 'section');
  expect(tag).not.toBe(string);
  expect(await colorOf(cells.nth(1), 'section')).toBe(tag);
  expect(await colorOf(cells.nth(1), 'margin')).not.toBe(string);

  // The cell's language follows its first line as it is typed.
  const third = cells.nth(2).locator('.cm-content');
  await third.click();
  await page.keyboard.press('ControlOrMeta+Home');
  await page.keyboard.type('%%html\n');
  await expect.poll(() => colorOf(cells.nth(2), 'section')).toBe(tag);
  await page.keyboard.press('ControlOrMeta+End');
  await page.keyboard.type('<b>y');
  await expect(third).toContainText('<b>y</b>');
});
