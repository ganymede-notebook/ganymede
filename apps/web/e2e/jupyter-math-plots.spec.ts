// cdp-kernel's `jupyter.tex` and a Plotly 3D plot (cdp-kernel#586, #587) in
// the built app (ganymede#1335). The plot's HTML form loads plotly.js from its
// CDN, pinned by its hash, so that test needs the network.
import { expect, type Page, test } from '@playwright/test';
import { outputs, useThisBrowser, waitForReady } from './helpers';

// The examples in cdp-kernel's jupyter-api.md: "Math (TeX)" and "3D plots".
const TEX = `const root = String.raw\`\\sqrt{b^2 - 4ac}\`;
await jupyter.display(jupyter.tex\`x = \\frac{-b \\pm \${root}}{2a}\`);
await jupyter.display(jupyter.tex.inline(String.raw\`e^{i\\pi} + 1 = 0\`));`;

const SURFACE = `const linspace = (a: number, b: number, n: number) =>
  Array.from({ length: n }, (_, i) => a + ((b - a) * i) / (n - 1));

const xs = linspace(-2, 2, 25);
const ys = linspace(-2, 2, 25);
const z = ys.map((y) => xs.map((x) => 2 * x ** 3 + 3 * y ** 3));
jupyter.chart({
  data: [{ type: "surface", x: xs, y: ys, z }],
  layout: { title: { text: "f(x, y) = 2x³ + 3y³" } },
});`;

async function runInNewNotebook(page: Page, code: string) {
  await page.goto('/');
  await useThisBrowser(page);
  await expect(page.getByRole('button', { name: /This browser/ })).toBeVisible({
    timeout: 60_000,
  });
  await page.getByRole('button', { name: 'New Notebook' }).first().click();
  await expect(page.locator('.jp-Cell').first()).toBeVisible({ timeout: 60_000 });
  await waitForReady(page);
  await page.locator('.jp-CodeCell').last().locator('.cm-content').click();
  await page.keyboard.insertText(code);
  await page.keyboard.press('Shift+Enter');
}

test('jupyter.tex output is typeset', async ({ page }, testInfo) => {
  await runInNewNotebook(page, TEX);
  const math = outputs(page).locator('mjx-container');
  await expect(math).toHaveCount(2, { timeout: 60_000 });
  const display = math.first();
  await expect(display).toBeVisible();
  await expect(display.locator('mjx-mfrac')).toBeVisible();
  await expect(display.locator('mjx-msqrt')).toBeVisible();
  await expect(math.last().locator('mjx-msup').first()).toBeVisible();
  // No TeX left as text.
  await expect(outputs(page).filter({ hasText: /\\frac|\\pi|\$/ })).toHaveCount(0);
  await page.screenshot({ path: testInfo.outputPath('tex.png') });
});

// Its HTML loads plotly.js from the CDN, so the test runs only where
// E2E_NETWORK=1: web-e2e-webkit.yml sets it on a step of its own that picks this
// test by title (#1335). The required CI job stays offline.
test('the 3D plot example draws in its sandboxed frame', async ({ page }, testInfo) => {
  test.skip(process.env.E2E_NETWORK !== '1', 'needs the network (cdn.plot.ly); set E2E_NETWORK=1');
  test.setTimeout(180_000);
  await runInNewNotebook(page, SURFACE);
  const frame = page.locator('.jp-OutputArea-output iframe.gn-OutputFrame');
  await expect(frame).toBeVisible({ timeout: 60_000 });
  await expect(frame).toHaveAttribute('sandbox', /allow-scripts/);
  await expect(frame).not.toHaveAttribute('sandbox', /allow-same-origin/);
  const plot = frame.contentFrame().locator('.js-plotly-plot');
  await expect(plot.locator('.gtitle')).toHaveText('f(x, y) = 2x³ + 3y³', { timeout: 60_000 });
  await expect(plot.locator('.gl-container canvas').first()).toBeVisible();
  // Without WebGL, Plotly puts a message where the scene would be.
  await expect(plot).not.toContainText(/WebGL/i);
  // The surface itself is in the 3D scene.
  await expect
    .poll(() =>
      plot.evaluate(node => {
        const { _fullLayout } = node as unknown as {
          _fullLayout?: { scene?: { _scene?: { traces?: Record<string, unknown> } } };
        };
        return Object.keys(_fullLayout?.scene?._scene?.traces ?? {}).length;
      }),
    )
    .toBe(1);
  await frame.screenshot({ path: testInfo.outputPath('surface.png') });
});
