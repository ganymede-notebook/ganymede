// Widgets survive closing, reopening and reloading (ganymede#1383), with no
// explicit save anywhere.
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, type Page, test, type WebSocketRoute } from '@playwright/test';
import { GANYMEDE_URL, ROOT_DIR, TOKEN } from './env';
import {
  openNotebook,
  openWithToken,
  removeFromServer,
  statusLine,
  toolbarMenu,
  waitForIdle,
} from './helpers';
import { McpClient } from './mcp-client';

const FILE = 'Widget Reopen.ipynb';
const OTHER = 'Widget Reopen Other.ipynb';
/** Files a test and the kernel signal each other with. */
const GO = join(ROOT_DIR, 'widget-reopen-go');
const ACK = join(ROOT_DIR, 'widget-reopen-ack');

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
  rmSync(GO, { force: true });
  rmSync(ACK, { force: true });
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

test('a widget that never rests is written before a kernel restart', async ({ page }) => {
  const source = CODE.replace(
    /counter;$/,
    'setInterval(() => counter.set({ tick: Date.now() }), 200);\ncounter;',
  );
  writeFileSync(join(ROOT_DIR, FILE), notebook([{ ...cell(), source }]));
  await makeWidget(page);
  // The changes never pause long enough for a write.
  expect(savedCount()).toBeUndefined();
  await toolbarMenu(page, 'More run actions', 'Restart Kernel');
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
  page.on('dialog', dialog => dialog.accept());
  await page.getByTitle('Trust Notebook').click();
  await expect(
    page.getByText('This widget needs its kernel. Run the cell to show it again.'),
  ).toBeVisible();
  // From the keyboard: the notebook's shortcuts leave Enter to the button.
  await page.locator('.gn-widget-run').press('Enter');
  await expect(button(page, 0)).toBeVisible({ timeout: 60_000 });
});

test('a second window’s newer value isn’t replaced by the first’s older one', async ({
  page,
  context,
}) => {
  const other = CODE.replace(/counter/g, 'second').replace('count: 0', 'other: 0');
  writeFileSync(join(ROOT_DIR, FILE), notebook([cell(), { ...cell(), id: 'w2', source: other }]));
  await makeWidget(page);
  await expect.poll(savedCount).toBe(1);
  // Its widget now comes from the restore, and equals the file's.
  await page.reload();
  await openNotebook(page, FILE);
  await expect(button(page, 1)).toBeVisible({ timeout: 60_000 });

  const window2 = await context.newPage();
  await openWithToken(window2);
  await openNotebook(window2, FILE);
  await button(window2, 1).click({ timeout: 60_000 });
  await expect.poll(savedCount).toBe(2);

  // The first window makes another widget, so it writes the state.
  await page.locator('.jp-CodeCell .cm-content').last().click();
  await page.keyboard.press('Shift+Enter');
  await expect.poll(file, { timeout: 30_000 }).toContain('"other": 0');
  expect(savedCount()).toBe(2);
});

test('a change the kernel makes while its socket is down is written once it rejoins', async ({
  page,
}) => {
  // Once GO is there, the kernel changes the widget and says so with ACK.
  const source = CODE.replace(
    /counter;$/,
    `const fs = await import("node:fs");
const watch = setInterval(() => {
  if (!fs.existsSync(${JSON.stringify(GO)})) return;
  clearInterval(watch);
  counter.set({ count: 5 });
  fs.writeFileSync(${JSON.stringify(ACK)}, "");
}, 100);
counter;`,
  );
  writeFileSync(join(ROOT_DIR, FILE), notebook([{ ...cell(), source }]));
  // The kernel's socket only: the room's stays up.
  let down = false;
  const sockets: WebSocketRoute[] = [];
  await page.routeWebSocket(/\/api\/kernels\/[^/]+\/channels/, async socket => {
    if (down) return socket.close();
    socket.connectToServer();
    sockets.push(socket);
  });
  await makeWidget(page);
  await expect.poll(savedCount).toBe(1);

  down = true;
  await Promise.all(sockets.map(socket => socket.close()));
  writeFileSync(GO, '');
  await expect.poll(() => existsSync(ACK)).toBe(true);
  expect(savedCount()).toBe(1);
  down = false;
  await expect(button(page, 5)).toBeVisible({ timeout: 60_000 });
  await expect.poll(savedCount).toBe(5);
});

/**
 * Wait for the server to have saved what the page has sent it: an edit made
 * now in the other notebook reaches its file only after the server's autosave
 * delay, by when an earlier edit's save has run too.
 */
async function serverSaved(page: Page, mark: string) {
  await page.locator('.jp-CodeCell .cm-content').first().click();
  await page.keyboard.type(mark);
  await expect.poll(() => readFileSync(join(ROOT_DIR, OTHER), 'utf8')).toContain(mark);
}

test('a click while an agent runs another cell stays in the saved file', async ({ page }) => {
  await openWithToken(page);
  await openNotebook(page, FILE);
  await page.locator('.jp-CodeCell .cm-content').first().click();
  await page.keyboard.press('Shift+Enter');
  const first = page
    .locator('.gn-AnyWidget iframe')
    .first()
    .contentFrame()
    .getByRole('button', { name: /^count is/ });
  await expect(first).toHaveText('count is 0', { timeout: 60_000 });
  await waitForIdle(page);
  await expect.poll(savedCount).toBe(0);

  // Changes the page's widget, the key a click changes too, shows a second one, then holds the cell.
  const source = `const fs = await import("node:fs");
counter.set({ count: 5, tick: 1 });
const second = jupyter.widget({ esm: "export default { render() {} };", state: { other: 2 } });
await jupyter.display(second);
fs.writeFileSync(${JSON.stringify(ACK)}, "");
while (!fs.existsSync(${JSON.stringify(GO)})) await new Promise(done => setTimeout(done, 100));`;
  const agent = await new McpClient('claude-code').connect();
  try {
    await agent.call('notebook_open', { path: FILE });
    const run = agent.call('cell_run', { path: FILE, source });
    // Fails with what the run says, should it end before it waits.
    let ended: string | undefined;
    void run.then(
      r => (ended = r.text),
      e => (ended = String(e)),
    );
    await expect.poll(() => ended ?? existsSync(ACK), { timeout: 60_000 }).toBe(true);

    await expect(first).toHaveText('count is 5');
    await first.click();
    await expect(first).toHaveText('count is 6');
    await expect.poll(savedCount).toBe(6);
    writeFileSync(GO, '');
    const ran = await run;
    expect(ran.isError, ran.text).toBe(false);
  } finally {
    writeFileSync(GO, '');
    await agent.close();
  }
  // The run has been saved once its cell has its count.
  const agentCell = () =>
    (JSON.parse(file()).cells as { source: string[]; execution_count: number | null }[]).find(c =>
      c.source.join('').includes('tick: 1'),
    );
  await expect.poll(() => agentCell()?.execution_count).toEqual(expect.any(Number));
  const state = Object.values(
    JSON.parse(file()).metadata.widgets['application/vnd.jupyter.widget-state+json']
      .state as Record<string, { state: Record<string, unknown> }>,
  ).map(m => m.state);
  expect(state).toContainEqual(expect.objectContaining({ count: 6, tick: 1 }));
  expect(state).toContainEqual(expect.objectContaining({ other: 2 }));
});

test('opening and closing without touching a widget leaves the file as it was', async ({
  page,
}) => {
  await makeWidget(page);
  await expect.poll(savedCount).toBe(1);
  // Closing writes whatever was still to be written.
  await openNotebook(page, OTHER);
  await serverSaved(page, 'first');
  const before = file();
  await page.reload();
  await openNotebook(page, FILE);
  await expect(button(page, 1)).toBeVisible();
  await openNotebook(page, OTHER);
  await openNotebook(page, FILE);
  await expect(button(page, 1)).toBeVisible();
  await openNotebook(page, OTHER);
  await serverSaved(page, 'second');
  expect(file()).toBe(before);
});
