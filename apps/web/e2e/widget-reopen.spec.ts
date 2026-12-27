// Widgets survive closing, reopening and reloading (ganymede#1383), with no
// explicit save anywhere.
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, type Page, test } from '@playwright/test';
import { GANYMEDE_URL, ROOT_DIR, TOKEN } from './env';
import { openNotebook, openWithToken, removeFromServer, statusLine, waitForIdle } from './helpers';

const FILE = 'Widget Reopen.ipynb';
const OTHER = 'Widget Reopen Other.ipynb';

const CODE = `const counter = jupyter.widget({
  esm: \`export default {
    render({ model, el }) {
      const b = document.createElement("button");
      const update = () => { b.textContent = "count is " + model.get("count"); };
      b.onclick = () => { model.set("count", model.get("count") + 1); model.save_changes(); };
      model.on("change:count", update);
      update();
      el.append(b);
    },
  };\`,
  state: { count: 0 },
});
counter;`;

function notebook(cells: object[] = []) {
  return JSON.stringify(
    {
      cells,
      metadata: {
        kernelspec: { name: 'cdp-node', display_name: 'TypeScript (Node)', language: 'typescript' },
      },
      nbformat: 4,
      nbformat_minor: 5,
    },
    null,
    1,
  );
}

const cell = (outputs: object[] = []) => ({
  cell_type: 'code',
  id: 'w1',
  metadata: {},
  execution_count: null,
  source: CODE,
  outputs,
});

test.beforeEach(() => {
  writeFileSync(join(ROOT_DIR, FILE), notebook([cell()]));
  writeFileSync(join(ROOT_DIR, OTHER), notebook([{ ...cell(), source: '' }]));
});

async function shutDownKernels() {
  const res = await fetch(`${GANYMEDE_URL}/api/sessions?token=${TOKEN}`);
  for (const s of (await res.json()) as { id: string; path: string }[]) {
    if (s.path.startsWith('Widget Reopen')) {
      await fetch(`${GANYMEDE_URL}/api/sessions/${s.id}?token=${TOKEN}`, { method: 'DELETE' });
    }
  }
}

test.afterEach(async () => {
  await shutDownKernels();
  await removeFromServer(FILE, OTHER);
});

const button = (page: Page, count: number) =>
  page
    .locator('.gn-AnyWidget iframe')
    .contentFrame()
    .getByRole('button', { name: `count is ${count}` });

const file = () => readFileSync(join(ROOT_DIR, FILE), 'utf8');

/** The count the file's widget state holds. */
function savedCount(): number | undefined {
  const state = JSON.parse(file()).metadata.widgets?.['application/vnd.jupyter.widget-state+json']
    ?.state as Record<string, { state: { count?: number } }> | undefined;
  return Object.values(state ?? {}).find(m => m.state.count !== undefined)?.state.count;
}

async function makeWidget(page: Page) {
  await openWithToken(page);
  await openNotebook(page, FILE);
  await page.locator('.jp-CodeCell .cm-content').first().click();
  await page.keyboard.press('Shift+Enter');
  await button(page, 0).click({ timeout: 60_000 });
  await expect(button(page, 1)).toBeVisible();
  await waitForIdle(page);
  // The room has saved the run: with nothing unsaved, leaving saves nothing
  // from the page.
  await expect.poll(file).toContain('application/vnd.jupyter.widget-view+json');
  await expect(statusLine(page)).toContainText(/^Saved/);
}

test('close and reopen with the kernel running: the widget is still live', async ({ page }) => {
  await makeWidget(page);
  await openNotebook(page, OTHER);
  await expect(page.locator('.gn-AnyWidget')).toHaveCount(0);
  await openNotebook(page, FILE);
  await button(page, 1).click();
  await expect(button(page, 2)).toBeVisible();
});

test('reload with the kernel running', async ({ page }) => {
  await makeWidget(page);
  await page.reload();
  await openNotebook(page, FILE);
  await button(page, 1).click();
  await expect(button(page, 2)).toBeVisible();
});

test('reload after the kernel is gone', async ({ page }) => {
  await makeWidget(page);
  await expect.poll(savedCount).toBe(1);
  await shutDownKernels();
  await page.reload();
  await openNotebook(page, FILE);
  await expect(button(page, 1)).toBeVisible();
});

test('a widget with no state and no kernel says so, and Run cell brings it back', async ({
  page,
}) => {
  // New each run: a file trusted once stays trusted by its signature.
  const id = `gone-${Date.now()}`;
  writeFileSync(
    join(ROOT_DIR, FILE),
    notebook([
      cell([
        {
          output_type: 'display_data',
          metadata: {},
          data: {
            'application/vnd.jupyter.widget-view+json': {
              model_id: id,
              version_major: 2,
              version_minor: 0,
            },
            'text/plain': `Widget(${id})`,
          },
        },
      ]),
    ]),
  );
  await openWithToken(page);
  await openNotebook(page, FILE);
  // Unsigned, so untrusted: its text, as before.
  await expect(page.getByText(`Widget(${id})`)).toBeVisible();
  page.on('dialog', dialog => void dialog.accept());
  await page.getByTitle('Trust Notebook').click();
  await expect(
    page.getByText('This widget needs its kernel. Run the cell to show it again.'),
  ).toBeVisible();
  // From the keyboard: the notebook's shortcuts leave Enter to the button.
  await page.locator('.gn-widget-run').press('Enter');
  await expect(button(page, 0)).toBeVisible({ timeout: 60_000 });
});

test('opening and closing without touching a widget leaves the file as it was', async ({
  page,
}) => {
  await makeWidget(page);
  await expect.poll(savedCount).toBe(1);
  // Past any write still to come.
  await page.waitForTimeout(3_000);
  const before = file();
  await page.reload();
  await openNotebook(page, FILE);
  await expect(button(page, 1)).toBeVisible();
  await openNotebook(page, OTHER);
  await openNotebook(page, FILE);
  await expect(button(page, 1)).toBeVisible();
  await page.waitForTimeout(3_000);
  await openNotebook(page, OTHER);
  expect(file()).toBe(before);
});
