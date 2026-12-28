// The web agent panel (#123, #1121, #1149) against the real server and a
// scripted OpenAI-compatible model (mock-llm.ts): what the model chooses is
// the script's, so these test the plumbing around it: which tools run, which
// need an approval, what reaches the model, what the page keeps.
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { serveDuckdb } from './duckdb-route';
import { GANYMEDE_URL, ROOT_DIR, TOKEN } from './env';
import { openWithToken, removeFromServer, sidebarItem, toolbarMenu, waitForIdle } from './helpers';
import { contentText, startMockLlm, type MockLlm, type Turn, type ChatRequest } from './mock-llm';

const FILE = 'Agent panel e2e.ipynb';
const CSV = 'agent-moons.csv';

const notebook = () => ({
  nbformat: 4,
  nbformat_minor: 5,
  metadata: { kernelspec: { name: 'cdp-node', display_name: 'Node', language: 'typescript' } },
  cells: [
    {
      cell_type: 'code',
      id: 'c1',
      source: '1 + 1',
      execution_count: null,
      metadata: {},
      outputs: [],
    },
  ],
});

let llm: MockLlm | undefined;

test.beforeEach(() => {
  writeFileSync(join(ROOT_DIR, FILE), JSON.stringify(notebook()));
  writeFileSync(join(ROOT_DIR, CSV), 'name,radius_km\nIo,1821.6\nEuropa,1560.8\nGanymede,2634.1\n');
});

test.afterEach(async () => {
  await llm?.close();
  llm = undefined;
  await removeFromServer(FILE, CSV, 'published');
});

/** Starts the mock model and makes the agent use it, on from the first load. */
async function useMockModel(
  page: Page,
  script: (request: ChatRequest, n: number) => Turn,
  extra: Record<string, unknown> = {},
) {
  llm = await startMockLlm(script);
  const settings = {
    enabled: true,
    provider: 'local',
    model: 'mock-model',
    baseUrl: llm.url,
    approvalMode: 'ask',
    maxAutoRuns: 8,
    ...extra,
  };
  // Only the first load: later saves from the page keep what they wrote.
  await page.addInitScript(
    ([key, value]) => {
      if (!localStorage.getItem(key!)) localStorage.setItem(key!, value!);
    },
    ['ganymede-ui:agent', JSON.stringify(settings)],
  );
  return llm;
}

const panel = (page: Page) => page.locator('.agent-panel');
const transcript = (page: Page) => page.getByRole('log', { name: 'Agent transcript' });

/** Opens the Agent panel unless it is already open; a missing menu item fails the test. */
async function showAgent(page: Page) {
  await page.getByRole('button', { name: 'More', exact: true }).click();
  const show = page.getByRole('menuitem', { name: 'Show Agent', exact: true });
  const hide = page.getByRole('menuitem', { name: 'Hide Agent', exact: true });
  await expect(show.or(hide)).toBeVisible();
  if (await show.isVisible()) await show.click();
  else await page.keyboard.press('Escape');
  await expect(panel(page)).toBeVisible({ timeout: 60_000 });
}

async function openAgent(page: Page, file = FILE) {
  await openWithToken(page);
  await sidebarItem(page, file.replace(/\.ipynb$/, '')).click();
  await expect(page.locator('.jp-Cell').first()).toBeVisible();
  await showAgent(page);
}

async function ask(page: Page, text: string) {
  await panel(page).getByRole('textbox', { name: 'Message the agent' }).fill(text);
  await panel(page).getByRole('button', { name: 'Send' }).click();
}

test('reads the journal skill with skill_read, and its body reaches the model (#1149)', async ({
  page,
}) => {
  const model = await useMockModel(page, (req, n) =>
    n === 0
      ? { tools: [{ name: 'skill_read', args: { name: 'journal' } }] }
      : { text: 'Journaling it now.' },
  );
  await openAgent(page);
  await ask(page, 'journal an analysis of agent-moons.csv');
  await expect(transcript(page)).toContainText('Journaling it now.', { timeout: 60_000 });
  await expect(
    transcript(page).locator('.agent-tool-name', { hasText: 'Read skill' }),
  ).toBeVisible();
  // The index of skills was in the first request, and the skill's body in the second.
  expect(model.requests[0]!.messages.map(contentText).join('\n')).toContain('skill_read');
  const tool = model.requests[1]!.messages.find(m => m.role === 'tool');
  expect(contentText(tool)).toContain('Journal an analysis into a notebook');
  // A skill is read-only: no approval card.
  await expect(panel(page).getByRole('region', { name: 'Approval required' })).toHaveCount(0);
});

const approval = (page: Page) => panel(page).getByRole('region', { name: 'Approval required' });
const lastTool = (model: MockLlm) => toolReplies(model).at(-1) ?? '';
const toolReplies = (model: MockLlm) =>
  model.requests[model.requests.length - 1]!.messages.filter(m => m.role === 'tool').map(
    contentText,
  );

test('loads no agent code while the agent is off, and fetches it once it is on', async ({
  page,
  context,
}) => {
  const chunks: string[] = [];
  context.on('request', r => {
    if (/\/assets\/agent-[\w-]+\.js/.test(r.url())) chunks.push(r.url());
  });
  await openWithToken(page);
  await sidebarItem(page, 'Agent panel e2e').click();
  await expect(page.locator('.jp-Cell').first()).toBeVisible();
  await toolbarMenu(page, 'More', 'Show Agent');
  await expect(page.getByText('Built-in Agent is off')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Turn On in Settings…' })).toBeVisible();
  await page.waitForTimeout(1_500);
  expect(chunks).toEqual([]);

  // The same page, agent on: now the chunk loads (so the check above can fail).
  const other = await context.newPage();
  await other.addInitScript(
    ([key, value]) => localStorage.setItem(key!, value!),
    [
      'ganymede-ui:agent',
      JSON.stringify({
        enabled: true,
        provider: 'local',
        model: 'm',
        baseUrl: 'http://127.0.0.1:9/v1',
      }),
    ],
  );
  await openAgent(other);
  expect(chunks.length).toBeGreaterThan(0);
});

test('keeps the agent’s settings in step across tabs without a reload', async ({
  page,
  context,
}) => {
  llm = await startMockLlm(() => ({ text: 'ok' }));
  const second = await context.newPage();
  for (const p of [page, second]) {
    await openWithToken(p);
    await sidebarItem(p, 'Agent panel e2e').click();
    await expect(p.locator('.jp-Cell').first()).toBeVisible();
  }
  // The second tab watches the Agent tab, off.
  await toolbarMenu(second, 'More', 'Show Agent');
  await expect(second.getByText('Built-in Agent is off')).toBeVisible();

  const settingsSheet = async (p: Page) => {
    await toolbarMenu(p, 'More', 'Command Palette…');
    const palette = p.getByRole('dialog', { name: 'Command palette' });
    await palette.getByRole('combobox', { name: 'Command' }).fill('Settings');
    await p.keyboard.press('Enter');
    const sheet = p.getByRole('dialog', { name: 'Settings' });
    await expect(sheet).toBeVisible();
    return sheet;
  };

  // Tab one: on, with the mock server as a local model.
  let sheet = await settingsSheet(page);
  await sheet.getByRole('checkbox', { name: 'Turn on the agent' }).check();
  await sheet.getByLabel('Provider').selectOption('local');
  await sheet.getByLabel('Model').fill('first-model');
  await sheet.getByRole('textbox', { name: 'Server' }).fill(llm.url);
  await sheet.getByRole('button', { name: 'Save' }).click();
  await expect(sheet).toBeHidden();
  await expect(second.getByText('Built-in Agent is off')).toBeHidden();
  await expect(second.locator('.agent-model-label')).toHaveText('Local server · first-model');

  // A different model.
  sheet = await settingsSheet(page);
  await sheet.getByLabel('Model').fill('second-model');
  await sheet.getByRole('button', { name: 'Save' }).click();
  await expect(second.locator('.agent-model-label')).toHaveText('Local server · second-model');

  // Off again.
  sheet = await settingsSheet(page);
  await sheet.getByRole('checkbox', { name: 'Turn on the agent' }).uncheck();
  await sheet.getByRole('button', { name: 'Save' }).click();
  await expect(second.getByText('Built-in Agent is off')).toBeVisible();
  await expect(second.locator('.agent-panel')).toHaveCount(0);
});

test('asks before a restart and run-all and a publish, and writes published/<name>.html (#1149)', async ({
  page,
  request,
}) => {
  const model = await useMockModel(page, (_req, n) => {
    switch (n) {
      case 0:
        return { tools: [{ name: 'notebook_run_all' }] };
      case 1:
        return {
          tools: [
            {
              name: 'notebook_edit',
              args: { op: 'replace', index: 0, source: '1 + 1', collapse: true },
            },
          ],
        };
      case 2:
        return { tools: [{ name: 'notebook_publish', args: { code: 'folded' } }] };
      default:
        return { text: 'Published.' };
    }
  });
  await openAgent(page);
  // Run the cell twice by hand first: the kernel is up, and its count is [2].
  await page.locator('.jp-CodeCell .cm-content').first().click();
  await page.keyboard.press('Shift+Enter');
  await waitForIdle(page);
  await page.locator('.jp-CodeCell .cm-content').first().click();
  await page.keyboard.press('Shift+Enter');
  const prompt = page.locator('.jp-CodeCell .jp-InputPrompt').first();
  await expect(prompt).toHaveText(/\[2\]/, { timeout: 60_000 });
  await ask(page, 'run it all and publish');

  // The run-all asks first: nothing has run until Allow.
  await expect(approval(page)).toBeVisible({ timeout: 60_000 });
  await expect(approval(page)).toContainText('All cells, after a kernel restart');
  await expect(prompt).toHaveText(/\[2\]/);
  await approval(page).getByRole('button', { name: 'Allow once' }).click();
  // The kernel restarted and every cell ran again: the count starts over at [1].
  await expect(prompt).toHaveText(/\[1\]/, { timeout: 60_000 });
  await expect(page.locator('.jp-OutputArea-output').first()).toHaveText('2');

  // Folding the cell is a proposal, applied on Accept.
  const edit = panel(page).getByRole('region', { name: 'Proposed cell edit' });
  await expect(edit).toBeVisible({ timeout: 60_000 });
  await expect(edit).toContainText('Fold code cell 0');
  await edit.getByRole('button', { name: 'Accept' }).click();
  // Accepted: the cell's input is collapsed to its first line in the page.
  const folded = page.locator('.jp-CodeCell').first();
  await expect(folded.locator('.jp-InputPlaceholder')).toContainText('1 + 1');
  await expect(folded.locator('.cm-editor')).toHaveCount(0);

  // The publish asks too, and names where the page goes.
  await expect(approval(page)).toBeVisible({ timeout: 60_000 });
  await expect(approval(page)).toContainText('Publish notebook');
  await expect(approval(page)).toContainText('published/Agent panel e2e.html');
  await approval(page).getByRole('button', { name: 'Allow once' }).click();
  await expect(transcript(page)).toContainText('Published.', { timeout: 60_000 });

  const html = await request.get(
    `${GANYMEDE_URL}/api/contents/${encodeURIComponent('published/Agent panel e2e.html')}?token=${TOKEN}&content=1`,
  );
  expect(html.status()).toBe(200);
  // The published file opens: it is a page that carries the notebook's title.
  const page_ = (await html.json()) as { content: string };
  expect(page_.content).toMatch(/<html[\s>]/i);
  expect(page_.content).toContain('Agent panel e2e');
  expect(existsSync(join(ROOT_DIR, 'published', 'Agent panel e2e.html'))).toBe(true);
  expect(lastTool(model)).toContain('published/Agent panel e2e.html');
});

test('queries a CSV with data_query and asks for no approval', async ({ page }) => {
  await serveDuckdb(page);
  const model = await useMockModel(page, (_req, n) =>
    n === 0
      ? { tools: [{ name: 'data_query', args: { sql: "DESCRIBE 'agent-moons.csv'" } }] }
      : { text: 'Two columns.' },
  );
  await openAgent(page);
  await ask(page, 'what columns does agent-moons.csv have?');
  await expect(transcript(page)).toContainText('Two columns.', { timeout: 90_000 });
  await expect(approval(page)).toHaveCount(0);
  const reply = lastTool(model);
  expect(reply).toContain('name');
  expect(reply).toContain('radius_km');
});

test('queries a Parquet file and a JSON file with data_query', async ({ page }) => {
  await serveDuckdb(page);
  copyFileSync(
    join(process.cwd(), 'e2e/data/moons.parquet'),
    join(ROOT_DIR, 'agent-moons.parquet'),
  );
  writeFileSync(
    join(ROOT_DIR, 'agent-moons.json'),
    JSON.stringify([
      { name: 'Io', radius_km: 1821.6 },
      { name: 'Europa', radius_km: 1560.8 },
    ]),
  );
  try {
    const model = await useMockModel(page, (_req, n) => {
      if (n === 0)
        return {
          tools: [{ name: 'data_query', args: { sql: "SELECT * FROM 'agent-moons.parquet'" } }],
        };
      if (n === 1)
        return {
          tools: [{ name: 'data_query', args: { sql: "SELECT * FROM 'agent-moons.json'" } }],
        };
      return { text: 'Both read.' };
    });
    await openAgent(page);
    await ask(page, 'look at the parquet and the json');
    await expect(transcript(page)).toContainText('Both read.', { timeout: 90_000 });
    await expect(approval(page)).toHaveCount(0);
    const [parquet, json] = toolReplies(model);
    expect(parquet).toContain('Io');
    expect(parquet).toContain('Ganymede');
    expect(json).toContain('Europa');
    expect(json).toContain('1560.8');
  } finally {
    await removeFromServer('agent-moons.parquet', 'agent-moons.json');
  }
});

test('keeps file tools inside the notebook’s folder and runs shell_run over a terminal that is then deleted', async ({
  page,
  request,
}) => {
  const DIR = 'agent-proj';
  const NB = `${DIR}/Agent proj.ipynb`;
  mkdirSync(join(ROOT_DIR, DIR), { recursive: true });
  writeFileSync(join(ROOT_DIR, NB), JSON.stringify(notebook()));
  writeFileSync(join(ROOT_DIR, DIR, 'data.txt'), 'inside the folder');
  const calls = [
    { name: 'file_list', args: {} },
    { name: 'file_read', args: { path: 'data.txt' } },
    { name: 'file_read', args: { path: '../Galilean moons.ipynb' } },
    { name: 'file_read', args: { path: '/Users/someone/secret.txt' } },
    { name: 'file_write', args: { path: '../escape.txt', content: 'out' } },
    { name: 'file_write', args: { path: 'Agent proj.ipynb', content: '{}' } },
    { name: 'file_write', args: { path: 'notes.txt', content: 'written by the agent' } },
    { name: 'shell_run', args: { command: 'echo shell-ok-$((6*7))' } },
  ];
  try {
    const model = await useMockModel(
      page,
      (_req, n) => (calls[n] ? { tools: [calls[n]!] } : { text: 'All tried.' }),
      { approvalMode: 'full' },
    );
    await page.goto(`/?token=${TOKEN}&dir=${DIR}&open=${encodeURIComponent(NB)}`);
    await expect(page.locator('.jp-Cell').first()).toBeVisible();
    await showAgent(page);
    await ask(page, 'try the files');
    await expect(transcript(page)).toContainText('All tried.', { timeout: 90_000 });
    const r = toolReplies(model);
    expect(r).toHaveLength(calls.length);
    // The window's folder, and nothing above it.
    expect(r[0]).toContain('data.txt');
    expect(r[0]).not.toContain('Galilean moons');
    expect(r[1]).toBe('inside the folder');
    expect(r[2]).toContain('outside the workspace');
    expect(r[3]).toContain('Absolute paths are not allowed');
    expect(r[4]).toContain('blocked');
    expect(existsSync(join(ROOT_DIR, 'escape.txt'))).toBe(false);
    // The notebook that is open is the notebook tools' to change, not file_write's.
    expect(r[5]).toContain('Cannot overwrite the currently open notebook');
    expect(JSON.parse(readFileSync(join(ROOT_DIR, NB), 'utf8')).cells).toHaveLength(1);
    expect(readFileSync(join(ROOT_DIR, DIR, 'notes.txt'), 'utf8')).toBe('written by the agent');
    expect(r[7]).toBe('shell-ok-42\n');
    // shell_run's terminal is gone once the command is done.
    const terminals = await request.get(`${GANYMEDE_URL}/api/terminals?token=${TOKEN}`);
    expect(await terminals.json()).toEqual([]);
  } finally {
    await removeFromServer(DIR, 'escape.txt');
  }
});

test('resumes the conversation after a reload, clears it on New, and keeps it through a rename (#1121)', async ({
  page,
}) => {
  const model = await useMockModel(page, () => ({ text: 'Noted: the answer is 42.' }));
  const RENAMED = 'Agent panel renamed.ipynb';
  try {
    await openAgent(page);
    await ask(page, 'what is the answer?');
    await expect(transcript(page)).toContainText('Noted: the answer is 42.', { timeout: 60_000 });
    expect(model.requests).toHaveLength(1);

    // A reload brings the conversation back from the page's storage.
    await page.reload();
    await showAgent(page);
    await expect(transcript(page)).toContainText('what is the answer?', { timeout: 60_000 });
    await expect(transcript(page)).toContainText('Noted: the answer is 42.');

    // Renaming the notebook keeps its conversation attached.
    const title = page
      .locator('.toolbar')
      .getByRole('button', { name: 'Agent panel e2e', exact: true });
    await title.click();
    await page.keyboard.press('ControlOrMeta+A');
    await page.keyboard.type('Agent panel renamed');
    await page.keyboard.press('Enter');
    await expect(page).toHaveURL(/Agent(\+|%20)panel(\+|%20)renamed\.ipynb/);
    await expect(transcript(page)).toContainText('what is the answer?');
    await page.reload();
    await showAgent(page);
    await expect(transcript(page)).toContainText('what is the answer?', { timeout: 60_000 });

    // New clears it, and a reload does not bring it back.
    await panel(page).getByRole('button', { name: 'New', exact: true }).click();
    await expect(transcript(page)).not.toContainText('what is the answer?');
    await expect(transcript(page)).toContainText('Ask the agent to read, edit, or run cells');
    await page.reload();
    await showAgent(page);
    await expect(transcript(page)).toContainText('Ask the agent to read, edit, or run cells');
    await expect(transcript(page)).not.toContainText('what is the answer?');
  } finally {
    await removeFromServer(RENAMED);
  }
});

test('starts a new notebook at a renamed one’s old name with an empty conversation (#1226)', async ({
  page,
}) => {
  const model = await useMockModel(page, () => ({ text: 'Noted.' }));
  const RENAMED = 'Agent panel moved.ipynb';
  try {
    await openAgent(page);
    await ask(page, 'the first question');
    await expect(transcript(page)).toContainText('Noted.', { timeout: 60_000 });
    const title = page
      .locator('.toolbar')
      .getByRole('button', { name: 'Agent panel e2e', exact: true });
    await title.click();
    await page.keyboard.press('ControlOrMeta+A');
    await page.keyboard.type('Agent panel moved');
    await page.keyboard.press('Enter');
    await expect(page).toHaveURL(/Agent(\+|%20)panel(\+|%20)moved\.ipynb/);
    await expect(transcript(page)).toContainText('the first question');

    writeFileSync(join(ROOT_DIR, FILE), JSON.stringify(notebook()));
    // A fresh load lists the new file at once.
    await openAgent(page);
    await expect(transcript(page)).toContainText('Ask the agent to read, edit, or run cells');
    // What reaches the model shows the history loaded, which the empty panel may not yet.
    await ask(page, 'the second question');
    await expect.poll(() => model.requests.length, { timeout: 60_000 }).toBe(2);
    const sent = model.requests.at(-1)!.messages.map(contentText).join('\n');
    expect(sent).toContain('the second question');
    expect(sent).not.toContain('the first question');
    await panel(page).getByRole('button', { name: 'New', exact: true }).click();
    await expect(transcript(page)).not.toContainText('the second question');

    await sidebarItem(page, 'Agent panel moved').click();
    await expect(page).toHaveURL(/Agent(\+|%20)panel(\+|%20)moved\.ipynb/);
    await page.reload();
    await showAgent(page);
    await expect(transcript(page)).toContainText('the first question', { timeout: 60_000 });
  } finally {
    await removeFromServer(RENAMED);
  }
});

/** Buttons whose text overflows them, or that stick out of the panel's sides. */
const misfitButtons = (scope: Locator) =>
  scope.evaluate(root => {
    const side = root.getBoundingClientRect();
    return [...root.querySelectorAll('button')]
      .filter(b => {
        const box = b.getBoundingClientRect();
        return (
          b.scrollWidth > b.clientWidth + 1 ||
          b.scrollHeight > b.clientHeight + 1 ||
          box.left < side.left - 0.5 ||
          box.right > side.right + 0.5
        );
      })
      .map(b => b.textContent);
  });

const fontSize = (element: Locator) => element.evaluate(e => getComputedStyle(e).fontSize);

/** The meta bar's rows: its controls, grouped by where they overlap vertically. */
const metaRows = (page: Page) =>
  panel(page)
    .locator('.agent-meta-bar')
    .evaluate(bar => {
      const boxes = [...bar.querySelectorAll('.agent-model-label, select, button')]
        .map(e => e.getBoundingClientRect())
        .sort((a, b) => a.top - b.top);
      let bottom = -Infinity;
      let rows = 0;
      for (const box of boxes) {
        if (box.top >= bottom) rows++;
        bottom = Math.max(bottom, box.bottom);
      }
      return rows;
    });

/** A turn that leaves a session badge, a ten-item list and an edit card. */
async function fillPanel(page: Page) {
  const list = Array.from({ length: 10 }, (_, i) => `${i + 1}. item`).join('\n');
  const turns: Turn[] = [
    { tools: [{ name: 'shell_run', args: { command: 'echo sized' } }] },
    { text: list },
    {
      tools: [{ name: 'notebook_edit', args: { op: 'insert', index: 1, source: 'const a = 1;' } }],
    },
    { text: 'Proposed.' },
  ];
  await useMockModel(page, (_req, n) => turns[n] ?? { text: 'Done.' });
  await openAgent(page);
  await ask(page, 'run it');
  await expect(approval(page)).toBeVisible({ timeout: 60_000 });
}

/** Approves for the session, then asks for the edit. */
async function finishFilling(page: Page) {
  await approval(page).locator('.push-button').nth(1).click();
  await expect(transcript(page).locator('.agent-md ol > li')).toHaveCount(10, { timeout: 60_000 });
  await expect(panel(page).locator('.agent-session-badge')).toBeVisible();
  await ask(page, 'now add a cell');
  await expect(panel(page).getByRole('region', { name: 'Proposed cell edit' })).toBeVisible({
    timeout: 60_000,
  });
}

test('fits a large agent text in the inspector (#1445)', async ({ page }) => {
  await page.addInitScript(() =>
    localStorage.setItem('ganymede-ui:code-font', JSON.stringify({ agentSize: 32 })),
  );
  await fillPanel(page);
  expect((await panel(page).boundingBox())!.width).toBeLessThanOrEqual(300);
  // The approval card's buttons, then the edit card's and the badge.
  expect(await misfitButtons(panel(page))).toEqual([]);
  await finishFilling(page);
  expect(await misfitButtons(panel(page))).toEqual([]);
  await expect(panel(page).getByRole('button', { name: 'Settings', exact: true })).toBeVisible();

  // Room for "10.", at the size the items are.
  const list = await transcript(page)
    .locator('.agent-md ol')
    .evaluate(ol => {
      const style = getComputedStyle(ol.querySelector('li')!);
      const context = document.createElement('canvas').getContext('2d')!;
      context.font = `${style.fontSize} ${style.fontFamily}`;
      // The marker hangs left of the list, into the bubble's padding.
      const bubble = getComputedStyle(ol.closest('.agent-msg')!);
      return {
        room: parseFloat(getComputedStyle(ol).paddingLeft),
        padding: parseFloat(bubble.paddingLeft),
        marker: context.measureText('10. ').width,
      };
    });
  expect(list.room + list.padding).toBeCloseTo((28 * 32) / 12.5, 1);
  expect(list.room + list.padding).toBeGreaterThanOrEqual(list.marker);
});

test("shortens a long model name, so the meta bar's buttons stay in (#1445)", async ({ page }) => {
  await fillPanel(page);
  await panel(page)
    .locator('.agent-model-label')
    .evaluate(label => (label.textContent = 'Local server · ' + 'a-long-model-name-'.repeat(6)));
  expect(await metaRows(page)).toBe(1);
  expect(await misfitButtons(panel(page))).toEqual([]);
});

test('keeps the meta bar to two rows with a session badge (#1445)', async ({ page }) => {
  await fillPanel(page);
  await finishFilling(page);
  expect(await metaRows(page)).toBeLessThanOrEqual(2);
  expect(await misfitButtons(panel(page))).toEqual([]);
});

test('shows code in replies and tool cards in the code font (#1450)', async ({ page }) => {
  // Not its size, which is for cells and the editor.
  await page.addInitScript(() =>
    localStorage.setItem(
      'ganymede-ui:code-font',
      JSON.stringify({ font: 'fira-code', ligatures: false, size: 30, agentSize: 20 }),
    ),
  );
  const turns: Turn[] = [
    { tools: [{ name: 'shell_run', args: { command: 'echo faced' } }] },
    { text: 'Use `echo`:\n\n```bash\necho faced\n```' },
  ];
  await useMockModel(page, (_req, n) => turns[n] ?? { text: 'Done.' });
  await openAgent(page);
  await ask(page, 'run it');
  const look = (code: Locator) =>
    code.evaluate(e => {
      const style = getComputedStyle(e);
      return {
        family: style.fontFamily.split(',')[0]!.replaceAll('"', ''),
        features: style.fontFeatureSettings,
        size: style.fontSize,
      };
    });
  const fira = (size: number) => ({
    family: 'Fira Code',
    features: expect.stringContaining('"calt" 0'),
    size: `${(size * 20) / 12.5}px`,
  });
  // 11px in a card, scaled; its highlighted `code` inherits.
  await expect(approval(page)).toBeVisible({ timeout: 60_000 });
  expect(await look(approval(page).locator('.agent-code-block code').first())).toEqual(fira(11));
  await approval(page).locator('.push-button').first().click();

  const reply = transcript(page).locator('.agent-md');
  await expect(reply.locator('.agent-md-pre')).toBeVisible({ timeout: 60_000 });
  expect(await look(reply.locator('.agent-md-code-lang'))).toEqual(fira(10.5));
  expect(await look(reply.locator('.agent-md-pre'))).toEqual(fira(11.5));
  expect(await look(reply.locator('.agent-md-pre code'))).toEqual(fira(11.5));
  // Inline code is 0.9 of the reply's text.
  expect(await look(reply.locator('p code'))).toEqual(fira(12.5 * 0.9));

  const tool = transcript(page).locator('.agent-tool');
  await tool.locator('summary').click();
  expect(await look(tool.locator('.agent-code-block code').first())).toEqual(fira(11));
  expect(await look(tool.locator('.agent-code-block').last())).toEqual(fira(11));
});

test.describe('the agent views outside the panel (#1445)', () => {
  // So the route below can hold the panel's chunk back.
  test.use({ serviceWorkers: 'block' });

  test('scale with the agent text size', async ({ page }) => {
    await page.addInitScript(() =>
      localStorage.setItem('ganymede-ui:code-font', JSON.stringify({ agentSize: 32 })),
    );
    await openWithToken(page);
    await sidebarItem(page, 'Agent panel e2e').click();
    await expect(page.locator('.jp-Cell').first()).toBeVisible();
    await toolbarMenu(page, 'More', 'Show Agent');
    const off = page.locator('.agent-disabled');
    const button = off.getByRole('button', { name: 'Turn On in Settings…' });
    await expect(button).toBeVisible();
    expect(await fontSize(button)).toBe('33.28px');
    expect(await misfitButtons(off)).toEqual([]);
    // Taller than its place, it scrolls from the title down.
    await page.setViewportSize({ width: 1280, height: 420 });
    const reach = await off.evaluate(view => {
      view.scrollTop = 0;
      const title = view.querySelector('.agent-disabled-title')!.getBoundingClientRect();
      return {
        over: view.scrollHeight - view.clientHeight,
        top: title.top - view.getBoundingClientRect().top,
      };
    });
    expect(reach.over).toBeGreaterThan(0);
    expect(reach.top).toBeGreaterThanOrEqual(0);
    await page.setViewportSize({ width: 1280, height: 720 });

    let release = () => {};
    const held = new Promise<void>(resolve => (release = resolve));
    await page.route(/\/assets\/AgentPanel-[\w-]+\.js/, async route => {
      await held;
      await route.continue();
    });
    await page.evaluate(() => {
      const value = JSON.stringify({ enabled: true, provider: 'local', model: 'm' });
      localStorage.setItem('ganymede-ui:agent', value);
    });
    await page.reload();
    await expect(page.locator('.jp-Cell').first()).toBeVisible();
    await toolbarMenu(page, 'More', 'Show Agent');
    const loading = page.getByText('Loading Agent…');
    await expect(loading).toBeVisible();
    // Polled: the note is replaced while the page settles.
    await expect(loading).toHaveCSS('font-size', '33.28px');
    release();
    await expect(panel(page)).toBeVisible();
  });
});
