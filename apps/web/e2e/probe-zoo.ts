// What the probe package's e2e tests share: a small API and how to run a cell.
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { expect, type Page } from '@playwright/test';

export const TOKEN = 'probe-e2e-secret';
/** The API, on a port of its own, that any origin may call but for `/closed`. */
export async function zoo() {
  const server = createServer((req, res) => {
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
          components: { securitySchemes: { token: { type: 'http', scheme: 'bearer' } } },
          security: [{ token: [] }],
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
  const api = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const close = () => {
    server.closeAllConnections();
    server.close();
  };
  return { api, close };
}

/** The `n`th code cell's editor (-1: the last), with the focus. */
export async function focusCell(page: Page, n: number) {
  const editor = page.locator('.jp-CodeCell').nth(n).locator('.cm-content');
  // A frame above can resize and move the cell as it is clicked.
  await expect(async () => {
    await editor.click();
    await expect(editor).toBeFocused({ timeout: 1_000 });
  }).toPass();
  return editor;
}

export async function run(page: Page, source: string) {
  const editor = await focusCell(page, -1);
  await page.keyboard.insertText(source);
  await expect(editor).toContainText(source.split('\n')[0]!);
  await page.keyboard.press('Shift+Enter');
}
