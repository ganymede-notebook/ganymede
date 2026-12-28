// The Markdown font size (#1449): text cells, Markdown outputs and the
// journal scale with it in an open notebook, and code cells don't.
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { ROOT_DIR } from './env';
import { openWithToken, removeFromServer, sidebarItem, toolbarMenu } from './helpers';

const FILE = 'Markdown size e2e.ipynb';

const MARKDOWN = [
  '# Heading one',
  '',
  'A paragraph with `inline code`.',
  '',
  '##### Heading five',
  '',
  '| moon | radius |',
  '| ---- | ------ |',
  '| Io   | 1821   |',
  '',
  '```',
  'fenced block',
  '```',
].join('\n');

const notebook = () => ({
  nbformat: 4,
  nbformat_minor: 5,
  metadata: { kernelspec: { name: 'cdp-node', display_name: 'Node', language: 'typescript' } },
  cells: [
    { cell_type: 'markdown', id: 'm1', source: MARKDOWN, metadata: {} },
    {
      cell_type: 'code',
      id: 'c1',
      source: '1 + 1',
      execution_count: 1,
      metadata: {},
      outputs: [{ output_type: 'display_data', data: { 'text/markdown': MARKDOWN }, metadata: {} }],
    },
  ],
});

test.beforeEach(() => writeFileSync(join(ROOT_DIR, FILE), JSON.stringify(notebook())));
test.afterEach(() => removeFromServer(FILE));

const PARTS = ['p', 'h1', 'h5', 'td', 'p code', 'pre code'];

/** The font size, in CSS pixels, of each part of one rendering of `MARKDOWN`. */
async function sizes(rendering: Locator) {
  const all: Record<string, number> = {};
  for (const part of PARTS) {
    all[part] = await rendering
      .locator(part)
      .first()
      .evaluate(el => parseFloat(getComputedStyle(el).fontSize));
  }
  return all;
}

const scaled = (all: Record<string, number>, scale: number) =>
  Object.fromEntries(Object.entries(all).map(([k, v]) => [k, expect.closeTo(v * scale, 1)]));

/** Sets the size in the Settings sheet; empty goes back to the default. */
async function setSize(page: Page, size: string) {
  await toolbarMenu(page, 'More', 'Command Palette…');
  const palette = page.getByRole('dialog', { name: 'Command palette' });
  await palette.getByRole('combobox', { name: 'Command' }).fill('Settings');
  await page.keyboard.press('Enter');
  const sheet = page.getByRole('dialog', { name: 'Settings' });
  await sheet.getByRole('spinbutton', { name: 'Markdown font size' }).fill(size);
  await sheet.getByRole('button', { name: 'Save' }).click();
  await expect(sheet).toBeHidden();
}

test('scales an open notebook’s text cells and Markdown outputs, not its code', async ({
  page,
}) => {
  await openWithToken(page);
  await sidebarItem(page, 'Markdown size e2e').click();
  const text = page.locator('.jp-MarkdownOutput');
  const output = page.locator('.jp-OutputArea-output.jp-RenderedMarkdown');
  const code = page.locator('.jp-CodeCell .cm-content');
  await expect(text.locator('h1')).toBeVisible();
  await expect(output.locator('h1')).toBeVisible();
  const before = { text: await sizes(text), output: await sizes(output), code: await size(code) };
  expect(before.text).toMatchObject({ p: 16, h1: 34 });
  expect(before.output).toMatchObject({ p: 14 });
  const measure = () => text.evaluate(el => getComputedStyle(el).maxWidth);
  expect(await measure()).toBe('700px');

  await setSize(page, '24');
  await expect.poll(() => size(text.locator('p').first())).toBe(24);
  expect(await sizes(text)).toEqual(scaled(before.text, 1.5));
  expect(await sizes(output)).toEqual(scaled(before.output, 1.5));
  expect(await size(code)).toBe(before.code);
  expect(await measure()).toBe('1050px');

  // The journal shows the same text and output.
  await toolbarMenu(page, 'More', 'Command Palette…');
  const palette = page.getByRole('dialog', { name: 'Command palette' });
  await palette.getByRole('combobox', { name: 'Command' }).fill('View as Journal');
  await page.keyboard.press('Enter');
  const journal = page.getByRole('region', { name: `Journal of ${FILE}` });
  const paragraphs = journal.locator('.jp-RenderedMarkdown p');
  await expect(paragraphs).toHaveCount(2);
  for (const p of await paragraphs.all()) expect(await size(p)).toBe(21);
  await journal.getByRole('button', { name: 'Open as Notebook' }).click();

  await setSize(page, '');
  await expect.poll(() => size(text.locator('p').first())).toBe(16);
  expect(await sizes(text)).toEqual(before.text);
  expect(await sizes(output)).toEqual(before.output);
});

function size(target: Locator) {
  return target.evaluate(el => parseFloat(getComputedStyle(el).fontSize));
}
