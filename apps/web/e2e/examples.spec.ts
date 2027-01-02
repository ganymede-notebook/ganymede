// Open Example Notebooks (#414): the examples are copied into a new folder,
// the first opens, and their saved outputs show as trusted, with no Trust
// Notebook, in the browser's storage and on a server, which signs them.
import { expect, type Page, test } from '@playwright/test';
import {
  openWithToken,
  outputs,
  removeFromServer,
  runAll,
  sidebarItem,
  statusLine,
  toolbarMenu,
  useThisBrowser,
  waitForIdle,
  waitForReady,
} from './helpers';

async function openExamples(page: Page) {
  await page.getByRole('button', { name: 'Open Example Notebooks' }).click();
  await expect(page.locator('.jp-Cell').first()).toBeVisible({ timeout: 60_000 });
  await expect(page.getByRole('heading', { name: 'Start Here' }).first()).toBeVisible();
  await waitForReady(page);
}

/** The saved outputs render as a trusted notebook's do. */
async function expectTrustedOutputs(page: Page) {
  await expect(page.getByTitle('Trust Notebook')).toHaveCount(0);
  // SVG drawn by a cell, shown as an image.
  await expect(page.locator('[data-mime-type="image/svg+xml"]').first()).toBeVisible();
  // HTML, in a sandboxed frame: only trusted outputs get one.
  const frame = page.locator('[data-mime-type="text/html"] iframe').first();
  await expect(frame.contentFrame().getByText('Galilean moons')).toBeVisible();
}

test('the examples open, trusted, and run in this browser', async ({ page }) => {
  await page.goto('/');
  await useThisBrowser(page);
  await expect(page.getByRole('button', { name: /This browser/ })).toBeVisible({
    timeout: 60_000,
  });

  await openExamples(page);
  await expectTrustedOutputs(page);
  // Every notebook is in the new folder.
  await expect(sidebarItem(page, 'Examples')).toBeVisible();

  // The first code cell runs on the in-page kernel it asks for.
  await page.locator('.jp-CodeCell').first().click();
  await page.keyboard.press('Shift+Enter');
  await waitForIdle(page);
  await expect(statusLine(page)).toHaveAccessibleName(/ · TypeScript \(cdp-kernel\)$/);
  await expect(
    outputs(page).filter({ hasText: "[ 'Io', 'Europa', 'Ganymede', 'Callisto' ]" }),
  ).toBeVisible();

  // The browser's storage keeps the file's lines split: every SVG still
  // draws, including Graphviz's, which starts with an XML prolog.
  await page.goto(`/?open=${encodeURIComponent('Examples/03 Charts and Diagrams.ipynb')}`);
  const svgs = page.locator('[data-mime-type="image/svg+xml"] img');
  await expect(svgs).toHaveCount(14, { timeout: 60_000 });
  await expect
    .poll(() => svgs.evaluateAll(imgs => imgs.map(i => (i as HTMLImageElement).naturalWidth > 0)))
    .toEqual(Array(14).fill(true));
});

// The server's folder is shared with the other specs: leave it as it was.
test.afterAll(() => removeFromServer('Examples'));

test('the examples are signed on a server, so they stay trusted', async ({ page }) => {
  await openWithToken(page);
  await openExamples(page);
  await expectTrustedOutputs(page);
  // Read back from the server: its signature, not the page's flags.
  await page.reload();
  await expect(page.locator('.jp-Cell').first()).toBeVisible({ timeout: 60_000 });
  await expectTrustedOutputs(page);
});

/** Opens one example in this browser's storage, after Open Example Notebooks made them. */
async function openExample(page: Page, name: string, cell = '.jp-Cell') {
  await page.goto('/');
  await useThisBrowser(page);
  await expect(page.getByRole('button', { name: /This browser/ })).toBeVisible({
    timeout: 60_000,
  });
  await openExamples(page);
  await page.goto(`/?open=${encodeURIComponent(`Examples/${name}.ipynb`)}`);
  await expect(page.locator(cell).first()).toBeVisible({ timeout: 60_000 });
  await waitForReady(page);
}

// The saved React, Preact and Lit output load their framework from esm.sh. Only
// react is in node_modules (no preact or lit), so the CDN cannot be vendored
// and the test runs only where E2E_NETWORK=1: the nightly WebKit run
// (web-e2e-webkit.yml) sets it on a step of its own for this test (#1432); the
// rest of that run and the required CI job stay offline.
test('07 UI Frameworks: the React table sorts, the Preact counter counts, the Lit moon moves', async ({
  page,
}) => {
  test.skip(process.env.E2E_NETWORK !== '1', 'needs the network (esm.sh); set E2E_NETWORK=1');
  test.setTimeout(180_000);
  await openExample(page, '07 UI Frameworks');
  // Saved outputs, trusted: no Trust Notebook, and a frame for each.
  await expect(page.getByTitle('Trust Notebook')).toHaveCount(0);
  const frames = page.locator('[data-mime-type="text/html"] iframe');
  await expect(frames).toHaveCount(5, { timeout: 60_000 });

  // After the two that the kernel rendered: the small component and the cards.
  const react = frames.nth(2).contentFrame();
  const firstRow = react.locator('tbody tr').first();
  await expect(firstRow).toContainText('Io', { timeout: 90_000 });
  await react.getByRole('button', { name: 'Radius', exact: true }).click();
  await expect(firstRow).toContainText('Europa');
  await react.getByRole('button', { name: 'Name', exact: true }).click();
  await expect(firstRow).toContainText('Callisto');

  const preact = frames.nth(3).contentFrame();
  const count = preact.locator('strong');
  await expect(count).toHaveText('4', { timeout: 90_000 });
  await preact.getByRole('button', { name: '+' }).click();
  await preact.getByRole('button', { name: '+' }).click();
  await expect(count).toHaveText('6');
  await preact.getByRole('button', { name: '−' }).click();
  await expect(count).toHaveText('5');

  // The Lit moon goes around: its small circle changes place over time.
  const lit = frames.nth(4).contentFrame();
  const moon = lit.locator('moon-phase').locator('circle').nth(2);
  await expect(moon).toBeAttached({ timeout: 90_000 });
  const at = () => moon.evaluate(el => `${el.getAttribute('cx')},${el.getAttribute('cy')}`);
  const start = await at();
  await expect.poll(at, { timeout: 15_000 }).not.toBe(start);
});

// The library comes from a CDN and the model (23 MB) from Hugging Face, so this
// runs where the 07 test does.
test('the model example loads its model in this browser and searches by meaning', async ({
  page,
}) => {
  test.skip(process.env.E2E_NETWORK !== '1', 'needs the network (Hugging Face); set E2E_NETWORK=1');
  test.setTimeout(180_000);
  await openExample(page, '18 Run a Model');
  await toolbarMenu(page, 'More run actions', 'Clear All Outputs');
  await expect(outputs(page)).toHaveCount(0);

  const cells = page.locator('.jp-CodeCell');
  const finder = cells.filter({ hasText: 'interact(' });
  const count = (await cells.allInnerTexts()).findIndex(t => t.includes('interact(')) + 1;
  // Hugging Face answers 429 at times to an address many people share, such as
  // a CI runner's: load again after a pause.
  await expect(async () => {
    await cells.first().click();
    await page.keyboard.press('Shift+Enter');
    await expect(cells.first().getByText(/^.?384 numbers, starting/)).toBeVisible({
      timeout: 40_000,
    });
  }).toPass({ timeout: 110_000, intervals: [5_000] });
  for (let i = 1; i < count; i++) {
    await cells.nth(i).click();
    await page.keyboard.press('Shift+Enter');
  }
  const question = finder
    .locator('.gn-AnyWidget iframe')
    .contentFrame()
    .getByRole('textbox', { name: 'Find' });
  await expect(question).toBeVisible({ timeout: 30_000 });
  await question.fill('What can I make for dinner?');
  await question.press('Enter');
  const best = finder.locator('tbody tr').first();
  await expect(best).toContainText('Soup for a cold evening', { timeout: 30_000 });
});

test('08 Device runs top to bottom in the browser with no cell failing', async ({ page }) => {
  test.setTimeout(240_000);
  await openExample(page, '08 Device');
  await runAll(page);
  await waitForIdle(page, 180_000);
  const cells = page.locator('.jp-CodeCell');
  const total = await cells.count();
  expect(total).toBeGreaterThan(10);
  // Every cell ran, and none threw.
  await expect(
    page.locator('.jp-CodeCell .jp-InputPrompt').filter({ hasText: /\[\s*\]/ }),
  ).toHaveCount(0);
  await expect(
    page.locator('.jp-OutputArea-output[data-mime-type="application/vnd.jupyter.stderr"]'),
  ).toHaveCount(0);
  await expect(
    page.locator('.jp-OutputArea-output').filter({ hasText: /Error|Exception/ }),
  ).toHaveCount(0);
  // The calls that can't work here say so.
  await expect(
    outputs(page)
      .filter({ hasText: /No device here\.|doesn't offer|isn't available/ })
      .first(),
  ).toBeVisible();
});

test('the journal example opens in the journal view', async ({ page }) => {
  await openExample(page, '16 A Journal with an Agent', '.journal-content');
  await expect(page.getByText('Agent ran it').first()).toBeVisible();
  await expect(page.getByRole('button', { name: /Go to reply/ })).toBeVisible();
  await page.getByRole('button', { name: /Revision 3/ }).click();
  await expect(page.getByText('Answer so far.')).toBeVisible();
});

test('the editor example: a type error and a completion from another cell', async ({ page }) => {
  await openExample(page, '17 Writing Code in a Cell');
  const cells = page.locator('.jp-CodeCell');
  await cells.first().locator('.cm-content').click();
  await page.keyboard.press('Shift+Enter');
  await waitForIdle(page);

  // Marks come after an edit, as the example says.
  const mistake = cells.filter({ hasText: '"fast"' });
  await mistake.getByText('86', { exact: true }).dblclick();
  await page.keyboard.type('87');
  await expect(mistake.locator('.cm-lintRange-error')).toHaveText('hours', { timeout: 60_000 });

  await cells.nth(2).locator('.cm-content').click();
  await page.keyboard.press('End');
  await page.keyboard.type('.');
  await page.keyboard.press('Tab');
  await expect(page.locator('.jp-Completer')).toContainText('hours');
});

test.describe('on the in-page Python', () => {
  // WebKit's project blocks them, and Python may need one to read a file.
  test.use({ serviceWorkers: 'allow' });

  test('the Python example runs on the in-page Python, and reads the file beside it', async ({
    page,
  }) => {
    test.setTimeout(240_000);
    await openExample(page, '15 Python');
    await expect(statusLine(page)).toHaveAccessibleName(/ · Python \(Pyodide\)$/);
    await toolbarMenu(page, 'More run actions', 'Clear All Outputs');
    await expect(outputs(page)).toHaveCount(0);

    // Up to the table: the cells after it need the network or a click.
    const cells = page.locator('.jp-CodeCell');
    const last = cells.filter({ hasText: 'ganymede.table(' });
    const count = (await cells.allInnerTexts()).findIndex(t => t.includes('ganymede.table(')) + 1;
    await cells.first().click();
    for (let i = 0; i < count; i++) {
      await cells.nth(i).click();
      await page.keyboard.press('Shift+Enter');
    }
    await expect(last.getByText('65 rows')).toBeVisible({ timeout: 180_000 });
    await expect(page.locator('[data-mime-type="image/png"] img')).toHaveCount(1);
    await expect(page.locator('[data-mime-type="application/vnd.jupyter.stderr"]')).toHaveCount(0);

    // The slider calls the function again in the kernel.
    const slider = cells.filter({ hasText: '@interact(' });
    await slider.click();
    await page.keyboard.press('Shift+Enter');
    const rows = slider.locator('iframe').contentFrame().locator('tbody tr');
    await expect(rows).toHaveCount(17, { timeout: 60_000 });
    await slider.getByRole('slider').focus();
    await page.keyboard.press('ArrowRight');
    await expect(rows).toHaveCount(16, { timeout: 60_000 });
  });
});
