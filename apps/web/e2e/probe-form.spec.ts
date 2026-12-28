// The probe package's form (ganymede#1356) in the browser kernel: it sends from
// its view, and the saved notebook has no credential. Its own file so the touch
// WebKit projects can run it with taps (RESPONSIVE_WEBKIT_SPECS in
// playwright.config.ts).
import { expect, type Locator, type Page, test } from '@playwright/test';
import { useThisBrowser, waitForReady } from './helpers';
import { focusCell, run, TOKEN, zoo } from './probe-zoo';

let api: string;
let close: () => void;

test.beforeAll(async () => {
  ({ api, close } = await zoo());
});

test.afterAll(() => close());

/** Every record the page keeps in IndexedDB, where its notebooks are, as JSON. */
const stored = (page: Page) =>
  page.evaluate(async () => {
    const done = <T>(request: IDBRequest<T>) =>
      new Promise<T>((resolve, reject) => {
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
    const all: unknown[] = [];
    for (const { name } of await indexedDB.databases()) {
      const db = await done(indexedDB.open(name!));
      for (const store of db.objectStoreNames) {
        all.push(await done(db.transaction(store).objectStore(store).getAll()));
      }
      db.close();
    }
    return JSON.stringify(all);
  });

test('a form sends in the browser kernel, and the saved notebook has no credential', async ({
  page,
  hasTouch,
}) => {
  const press = (target: Locator) => (hasTouch ? target.tap() : target.click());
  await page.goto('/');
  await useThisBrowser(page);
  await expect(page.getByRole('button', { name: /This browser/ })).toBeVisible({
    timeout: 60_000,
  });
  // The last one is the empty page's: where the window is narrow, the sidebar's is hidden.
  await press(page.getByRole('button', { name: 'New Notebook' }).last());
  await expect(page.locator('.jp-Cell').first()).toBeVisible({ timeout: 60_000 });
  await waitForReady(page);
  // On a phone in landscape this note covers the form.
  await press(
    page
      .getByRole('note', { name: 'Where this notebook is saved' })
      .getByRole('button', { name: 'Dismiss' }),
  );

  await run(
    page,
    'import * as probe from "npm:@ganymede-notebook/probe";\n' +
      `const zoo = await probe.openApi("${api}/openapi.json");\n` +
      'zoo.form("GET /animals")',
  );
  const form = page.locator('.gn-AnyWidget iframe').contentFrame();
  const credential = form.getByLabel('Authorization');
  await expect(credential).toHaveAttribute('type', 'password', { timeout: 60_000 });
  await press(credential);
  await credential.fill(TOKEN);
  await press(form.getByLabel('kind'));
  await form.getByLabel('kind').fill('okapi-kind');
  // Enter in an input sends.
  await form.getByLabel('kind').press('Enter');
  const answer = form.locator('.gm-probe');
  await expect(answer).toContainText('200 OK', { timeout: 60_000 });
  await expect(answer).toContainText('kind=okapi-kind');
  // The server said the header back; the card hides it.
  await expect(answer).toContainText('heard: "••••"');
  const send = form.getByRole('button', { name: 'Send' });
  await expect(send).toBeEnabled();
  // And by the button.
  await press(form.getByLabel('kind'));
  await form.getByLabel('kind').fill('zebra-kind');
  await press(send);
  await expect(answer).toContainText('kind=zebra-kind', { timeout: 60_000 });

  await focusCell(page, 0);
  await page.keyboard.press('ControlOrMeta+s');
  // The saved state, with the answer in it.
  await expect
    .poll(() => stored(page), { timeout: 30_000 })
    .toMatch(/widget-state\+json[\s\S]*kind=zebra-kind/);
  expect(await stored(page)).not.toContain(TOKEN);
});
