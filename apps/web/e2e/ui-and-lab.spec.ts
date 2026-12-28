// `ganymede ui`, then `ganymede lab`, then `ui` again on one port, so one
// origin (#1452). The app's service worker must leave `/lab` to the server,
// and the lab server's `/sw.js` removes a worker already installed there,
// also a released one that answers every page load with the app. The
// JupyterLab here is a stand-in page the server takes for its bundle.
import { type ChildProcess, spawn } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, type Page, test } from '@playwright/test';
import { GANYMEDE_BIN } from './env';
import { waitForServiceWorker, watchServiceWorker } from './helpers';

test.use({ serviceWorkers: 'allow' });

const DIST = join(dirname(fileURLToPath(import.meta.url)), '..', 'dist');

let dir: string;
let port: number;
let server: ChildProcess | undefined;

test.beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'ganymede-ui-lab-'));
  mkdirSync(join(dir, 'root'));
  const lab = join(dir, 'lab', 'static');
  mkdirSync(lab, { recursive: true });
  writeFileSync(
    join(lab, 'index.html'),
    '<!doctype html><title>JupyterLab</title><script id="jupyter-config-data" type="application/json">{}</script>',
  );
  writeFileSync(join(lab, 'package.json'), '{"jupyterlab": {"version": "4.0.0"}}');
  port = await new Promise<number>(resolve => {
    const probe = createServer().listen(0, '127.0.0.1', () => {
      const address = probe.address() as { port: number };
      probe.close(() => resolve(address.port));
    });
  });
});

test.afterEach(async () => {
  await stop();
  rmSync(dir, { recursive: true, force: true });
});

/** Starts `ganymede <args>` on the test's port and returns the URL it prints. */
async function start(...args: string[]): Promise<string> {
  const child = spawn(
    GANYMEDE_BIN,
    [...args, '--no-browser', '--port', String(port), '--root-dir', join(dir, 'root')],
    {
      stdio: ['ignore', 'pipe', 'inherit'],
      env: {
        ...process.env,
        GANYMEDE_DATA_DIR: join(dir, 'data'),
        GANYMEDE_CONFIG_DIR: join(dir, 'config'),
        JUPYTER_CONFIG_DIR: join(dir, 'config'),
        JUPYTER_DATA_DIR: join(dir, 'jupyter'),
        JUPYTER_RUNTIME_DIR: join(dir, 'runtime'),
      },
    },
  );
  server = child;
  const url = await new Promise<string>((resolve, reject) => {
    let out = '';
    child.once('error', reject);
    child.once('exit', code => reject(new Error(`ganymede ${args[0]} exited with ${code}`)));
    child.stdout.on('data', chunk => {
      out += String(chunk);
      if (out.includes('\n')) resolve(out.split('\n')[0].trim());
    });
  });
  // A taken port would move the server, and the test to another origin.
  expect(new URL(url).port).toBe(String(port));
  return url;
}

async function stop() {
  const child = server;
  server = undefined;
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise(resolve => child.once('exit', resolve));
  child.kill('SIGTERM');
  await exited;
}

const startUi = (app: string) => start('ui', '--own-server', '--static-dir', app);
const startLab = (...args: string[]) =>
  start('lab', '--static-dir', join(dir, 'lab', 'static'), ...args);

/** A copy of the build whose worker answers every page load with the app, as releases did. */
function releasedApp(): string {
  const app = join(dir, 'released');
  cpSync(DIST, app, { recursive: true });
  const sw = readFileSync(join(app, 'sw.js'), 'utf8');
  const released = sw.replace(/allowlist:\[[^\]]*\]/, 'denylist:[/^\\/api\\//]');
  expect(released).not.toBe(sw);
  writeFileSync(join(app, 'sw.js'), released);
  return app;
}

/** The page's registrations, or -1 while it is navigating. */
const registrations = (page: Page) =>
  page
    .evaluate(() => navigator.serviceWorker.getRegistrations().then(all => all.length))
    .catch(() => -1);

async function expectJupyterLab(page: Page, path = '/lab') {
  await expect.poll(() => registrations(page)).toBe(0);
  await expect(page).toHaveTitle('JupyterLab');
  expect(new URL(page.url()).pathname).toBe(path);
}

async function installApp(page: Page, app: string) {
  await page.goto(await startUi(app));
  await waitForServiceWorker(page);
  await expect(page).toHaveTitle('Ganymede');
}

for (const [worker, app] of [
  ["this build's worker", () => DIST],
  ["a released version's worker", releasedApp],
] as const) {
  test(`ui, lab, then ui on one port, with ${worker}`, async ({ page }) => {
    const dist = app();
    await watchServiceWorker(page);
    await installApp(page, dist);
    await stop();

    const lab = await startLab();
    await page.goto(lab);
    await expectJupyterLab(page);
    // The app's offline downloads stay for its next worker.
    expect(await page.evaluate(() => caches.keys())).toContainEqual(
      expect.stringMatching(/^workbox-precache/),
    );
    const again = await page.context().newPage();
    await again.goto(lab);
    await expectJupyterLab(again);
    await again.close();
    await stop();

    await installApp(page, dist);
  });
}

// A JupyterLab tab may hold unsaved edits, and a reload would ask to leave.
test('the lab server’s worker leaves a JupyterLab tab as it is', async ({ page }) => {
  await page.goto(await startLab());
  await expect(page).toHaveTitle('JupyterLab');
  // What a navigation or a reload of this document would lose.
  await page.evaluate(() => ((window as { kept?: boolean }).kept = true));
  await stop();

  // The app's worker takes over the open tab too.
  const app = await page.context().newPage();
  await watchServiceWorker(app);
  await installApp(app, releasedApp());
  await expect
    .poll(() => page.evaluate(() => navigator.serviceWorker.controller !== null))
    .toBe(true);
  await app.close();
  await stop();

  const lab = await startLab();
  const tab = await page.context().newPage();
  await tab.goto(lab);
  await expectJupyterLab(tab);
  await expect.poll(() => registrations(page)).toBe(0);
  // eslint-disable-next-line no-restricted-properties -- a navigation the worker asked for would land just after it unregisters: nothing should happen, so there is nothing to poll for
  await page.waitForTimeout(1000);
  expect(await page.evaluate(() => (window as { kept?: boolean }).kept)).toBe(true);
});

// The app's worker was registered at the root, outside the base URL.
test('a lab server under a base URL removes the root’s worker', async ({ page }) => {
  await watchServiceWorker(page);
  await installApp(page, releasedApp());
  await stop();

  const lab = await startLab('--base-url', '/x/');
  expect(new URL(lab).pathname).toBe('/x/lab');
  await page.goto(lab);
  await expectJupyterLab(page, '/x/lab');
});

test('this build’s worker leaves every page but the app’s to the server', async ({ page }) => {
  await installApp(page, DIST);
  const origin = new URL(page.url()).origin;
  const fromWorker = async (path: string) => {
    const response = page.waitForResponse(origin + path);
    await page.goto(origin + path).catch(() => {
      // The server's empty 404 is an error page to the browser; the
      // response is what's checked.
    });
    return (await response).fromServiceWorker();
  };
  for (const path of ['/', '/index.html', '/?dir=moons']) {
    expect(await fromWorker(path), path).toBe(true);
  }
  for (const path of ['/lab', '/lab/tree/a.ipynb', '/login', '/files/a.html']) {
    expect(await fromWorker(path), path).toBe(false);
  }
});
