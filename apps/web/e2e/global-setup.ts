// Starts `ganymede serve` in a fresh folder seeded with e2e/fixtures, waits
// until it answers, and returns the teardown that stops it and removes the
// folder. The app (`vite preview`) is the config's webServer; the server
// also serves the build in dist/ itself, for served.spec.ts.
import { type ChildProcess, spawn } from 'node:child_process';
import { cpSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  CONFIG_FILE,
  GANYMEDE_BIN,
  GANYMEDE_PORT,
  GANYMEDE_URL,
  KERNEL,
  LSP_LOG,
  ROOT_DIR,
  TOKEN,
} from './env';

const HERE = dirname(fileURLToPath(import.meta.url));
const FIXTURES = join(HERE, 'fixtures');
const DIST = join(HERE, '..', 'dist');

async function waitForServer(child: ChildProcess, timeoutMs = 30_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`${GANYMEDE_BIN} serve exited with code ${child.exitCode}`);
    }
    try {
      const res = await fetch(`${GANYMEDE_URL}/api/status?token=${TOKEN}`);
      if (res.ok) return;
    } catch {
      // Not listening yet.
    }
    await new Promise(r => setTimeout(r, 200));
  }
  throw new Error(`${GANYMEDE_BIN} serve did not answer at ${GANYMEDE_URL} in ${timeoutMs} ms`);
}

export default async function globalSetup() {
  rmSync(ROOT_DIR, { recursive: true, force: true });
  mkdirSync(ROOT_DIR, { recursive: true });
  cpSync(FIXTURES, ROOT_DIR, { recursive: true });

  // A stand-in language server for Python (language-servers.spec.ts) and for
  // text files, with a second one beside it for .tsx
  // (text-language-servers.spec.ts). No notebook here is TSX or HTML, so the
  // cells of other specs get the Python one alone. With --config, the
  // developer's own ganymede.toml isn't read.
  const server = (name: string, languages: string[], ...args: string[]) => {
    const argv = [process.execPath, join(HERE, 'fake-lsp.mjs'), ...args];
    return `[language_servers.${name}]\nargv = ${JSON.stringify(argv)}\nlanguages = ${JSON.stringify(languages)}\n`;
  };
  rmSync(LSP_LOG, { force: true });
  writeFileSync(
    CONFIG_FILE,
    server('fake', ['python', 'typescriptreact', 'html'], 'first', LSP_LOG) +
      server('fake-second', ['typescriptreact'], 'second'),
  );

  const child = spawn(
    GANYMEDE_BIN,
    [
      'serve',
      '--config',
      CONFIG_FILE,
      '--port',
      String(GANYMEDE_PORT),
      '--token',
      TOKEN,
      '--root-dir',
      ROOT_DIR,
      '--mcp',
      '--default-kernel',
      KERNEL,
      '--static-dir',
      DIST,
    ],
    { stdio: ['ignore', 'inherit', 'inherit'] },
  );
  const spawned = new Promise<void>((resolve, reject) => {
    child.once('spawn', resolve);
    child.once('error', e =>
      reject(new Error(`could not start ${GANYMEDE_BIN} (set GANYMEDE_BIN): ${e.message}`)),
    );
  });
  await spawned;
  await waitForServer(child);

  // The fixture names this kernelspec; say so up front if it is missing.
  const specs = await (await fetch(`${GANYMEDE_URL}/api/kernelspecs?token=${TOKEN}`)).json();
  if (!specs.kernelspecs?.[KERNEL]) {
    child.kill('SIGTERM');
    throw new Error(
      `kernelspec ${KERNEL} not found (have: ${Object.keys(specs.kernelspecs ?? {}).join(', ')}). ` +
        'Install cdp-kernel: npm install -g @ganymede-notebook/cdp-kernel && cdp-kernel install --runtime node',
    );
  }

  return async () => {
    if (child.exitCode === null) {
      const exited = new Promise(r => child.once('exit', r));
      child.kill('SIGTERM');
      await Promise.race([exited, new Promise(r => setTimeout(r, 5_000))]);
      if (child.exitCode === null) child.kill('SIGKILL');
    }
    rmSync(ROOT_DIR, { recursive: true, force: true });
    rmSync(CONFIG_FILE, { force: true });
    rmSync(LSP_LOG, { force: true });
  };
}
