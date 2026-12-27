// The probe package (ganymede#1329): in the browser kernel both specifiers
// import with every other host blocked, as the app serves it itself
// (scripts/kernel-modules.ts), and its cards show. On the server's cdp-node
// kernel, a copy of src/mod.ts saved beside the notebook imports.
import { copyFileSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { expect, type Page, test } from '@playwright/test';
import { KERNEL, ROOT_DIR } from './env';
import {
  openNotebook,
  openWithToken,
  outputs,
  removeFromServer,
  runAll,
  useThisBrowser,
  waitForReady,
} from './helpers';

const TOKEN = 'probe-e2e-secret';
let server: Server;
let api: string;

test.beforeAll(async () => {
  server = createServer((req, res) => {
    const path = req.url!.split('?')[0];
    // `/closed` sends no CORS headers, so a browser refuses it.
    if (path !== '/closed') {
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Access-Control-Allow-Headers', 'authorization, content-type');
      res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    }
    if (req.method === 'OPTIONS') return void res.writeHead(204).end();
    res.setHeader('content-type', 'application/json');
    if (path === '/openapi.json') {
      res.end(
        JSON.stringify({
          openapi: '3.0.3',
          info: { title: 'Zoo', version: '1' },
          paths: {
            '/animals': {
              get: {
                summary: 'List the animals',
                parameters: [{ name: 'kind', in: 'query', schema: { type: 'string' } }],
                responses: { '200': { description: 'They came' } },
              },
            },
          },
        }),
      );
    } else {
      res.end(
        JSON.stringify({
          items: [{ name: 'Okapi', legs: 4 }],
          heard: req.headers.authorization ?? null,
        }),
      );
    }
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  api = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

test.afterAll(() => {
  server.closeAllConnections();
  server.close();
});

/** The `n`th HTML output's card: the app draws each in a sandboxed frame. */
const card = (page: Page, n: number) =>
  page.locator('.jp-OutputArea-output iframe').nth(n).contentFrame().locator('.gm-probe');
const frames = (page: Page) => page.locator('.jp-OutputArea-output iframe');

/** The `n`th code cell's editor (-1: the last), with the focus. */
async function focusCell(page: Page, n: number) {
  const editor = page.locator('.jp-CodeCell').nth(n).locator('.cm-content');
  // A frame above can resize and move the cell as it is clicked.
  await expect(async () => {
    await editor.click();
    await expect(editor).toBeFocused({ timeout: 1_000 });
  }).toPass();
  return editor;
}

async function run(page: Page, source: string) {
  const editor = await focusCell(page, -1);
  await page.keyboard.insertText(source);
  await expect(editor).toContainText(source.split('\n')[0]!);
  await page.keyboard.press('Shift+Enter');
}

test('the browser kernel imports it offline and shows its cards', async ({ page }) => {
  const away: string[] = [];
  await page.context().route(
    url => !['127.0.0.1', 'localhost'].includes(url.hostname),
    route => {
      away.push(route.request().url());
      return route.abort();
    },
  );
  await page.goto('/');
  await useThisBrowser(page);
  await expect(page.getByRole('button', { name: /This browser/ })).toBeVisible({
    timeout: 60_000,
  });
  await page.getByRole('button', { name: 'New Notebook' }).first().click();
  await expect(page.locator('.jp-Cell').first()).toBeVisible({ timeout: 60_000 });
  await waitForReady(page);

  await run(
    page,
    'import * as probe from "npm:@ganymede-notebook/probe";\n' +
      `const res = await probe.fetch("${api}/animals", { headers: { Authorization: "Bearer " + "${TOKEN}" } });\n` +
      'res',
  );
  await expect(frames(page)).toHaveCount(1, { timeout: 60_000 });
  await expect(card(page, 0)).toContainText('200 OK');
  await expect(card(page, 0)).toContainText('name: "Okapi"');
  // The server said the whole header back; the card hides it.
  await expect(card(page, 0)).toContainText('heard: "••••"');
  await expect(card(page, 0).locator('summary', { hasText: 'curl' })).toBeVisible();
  expect(await card(page, 0).innerHTML()).not.toContain(TOKEN);

  await run(page, 'probe.shape(res.data.items)');
  await expect(frames(page)).toHaveCount(2);
  await expect(card(page, 1).getByRole('cell', { name: 'legs', exact: true })).toBeVisible();

  await run(
    page,
    'import * as bare from "@ganymede-notebook/probe";\n' +
      `const zoo = await bare.openApi("${api}/openapi.json");\n` +
      'zoo.describe("GET /animals")',
  );
  await expect(frames(page)).toHaveCount(3);
  await expect(card(page, 2)).toContainText('List the animals');
  await expect(card(page, 2).getByRole('cell', { name: 'kind', exact: true })).toBeVisible();

  await run(page, `await probe.fetch("${api}/closed").catch((e: Error) => e.message)`);
  await expect(outputs(page).last()).toContainText('refuse requests from a browser (CORS)');

  // Once the language service has marked a real mistake, it has read every
  // cell: nothing else is marked, under the imports or elsewhere.
  const last = await focusCell(page, -1);
  await page.keyboard.insertText('const wrong: string = 1;\nprobe.fetch; bare.shape;');
  await expect(page.locator('.cm-lintRange-error', { hasText: /^wrong$/ })).toBeVisible({
    timeout: 60_000,
  });
  for (const index of [0, 2]) {
    await focusCell(page, index);
    // eslint-disable-next-line no-restricted-properties -- the linter's delay and its answer: nothing should appear, so there is nothing to poll for
    await page.waitForTimeout(2_000);
  }
  await expect(page.locator('.cm-lintRange-error')).toHaveCount(1);
  // No types for the module here, but its names still complete.
  await focusCell(page, -1);
  await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.type('probe.');
  await expect(last).toHaveText('probe.');
  await page.keyboard.press('Tab');
  await expect(page.locator('.jp-Completer').getByText('openApi')).toBeVisible();
  // The language service may ask esm.sh for types once the package is there;
  // the module itself comes from the app.
  expect(away.filter(u => !u.startsWith('https://esm.sh/@ganymede-notebook/probe/'))).toEqual([]);
});

test.describe('on the server', () => {
  const FILE = 'Probe.ipynb';
  const COPY = 'probe.ts';

  test.afterEach(() => removeFromServer(FILE, COPY));

  test('cdp-node imports a copy of mod.ts saved beside the notebook', async ({ page }) => {
    const cell = (id: string, source: string) => ({
      cell_type: 'code',
      id,
      metadata: {},
      outputs: [],
      execution_count: null,
      source,
    });
    copyFileSync(join(process.cwd(), 'packages/probe/src/mod.ts'), join(ROOT_DIR, COPY));
    writeFileSync(
      join(ROOT_DIR, FILE),
      JSON.stringify({
        nbformat: 4,
        nbformat_minor: 5,
        metadata: { kernelspec: { name: KERNEL, display_name: 'Node' } },
        cells: [
          cell(
            'a',
            `import * as probe from "./probe.ts";\nawait probe.fetch("${api}/animals", { headers: { "x-api-key": "${TOKEN}" } })`,
          ),
          cell('b', 'probe.shape([{ legs: 4 }])'),
        ],
      }),
    );
    await openWithToken(page);
    await openNotebook(page, FILE);
    await runAll(page);
    await expect(frames(page)).toHaveCount(2, { timeout: 60_000 });
    await expect(card(page, 0)).toContainText('200 OK');
    await expect(card(page, 0)).toContainText('name: "Okapi"');
    expect(await card(page, 0).innerHTML()).not.toContain(TOKEN);
    await expect(card(page, 1).getByRole('cell', { name: 'legs', exact: true })).toBeVisible();
  });
});
