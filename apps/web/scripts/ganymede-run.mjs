/**
 * Runs cells on a kernel with `ganymede run`, for examples-kernels.mjs and
 * probe-kernels.mjs. It needs `ganymede` on PATH (or GANYMEDE set to it) and
 * the kernelspecs installed (`cdp-kernel install --runtime node`, ...).
 */
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const KERNELS = ['cdp-node', 'cdp-deno', 'cdp-bun'];

/** `-k KERNEL` flags (every kernel by default), and at most one other word. */
export function parseArgs(args, usage) {
  const kernels = [];
  let filter;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '-k' || args[i] === '--kernel') {
      if (!args[i + 1]) throw new Error(usage);
      kernels.push(args[++i]);
    } else if (args[i].startsWith('-') || filter !== undefined) {
      throw new Error(usage);
    } else {
      filter = args[i];
    }
  }
  return { kernels: kernels.length ? kernels : KERNELS, filter };
}

/** `ganymede`'s output. It doesn't block, so this process can serve meanwhile. */
function ganymede(args) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.env.GANYMEDE || 'ganymede', args, {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', text => (stdout += text));
    child.stderr.setEncoding('utf8').on('data', text => (stderr += text));
    child.on('error', reject);
    child.on('close', () => resolve({ stdout, stderr }));
  });
}

/**
 * Per cell `{ status, ename, evalue, outputs }`, from `ganymede run --json`'s
 * lines. `files` (name -> text) are written beside the cells first.
 */
export async function run(kernel, codes, files = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'run-'));
  try {
    for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
    const cells = codes.map((code, i) => {
      const path = join(dir, `cell-${i + 1}.ts`);
      writeFileSync(path, code);
      return path;
    });
    const res = await ganymede([
      '-q',
      'run',
      '-k',
      kernel,
      '--cwd',
      dir,
      '--json',
      '--keep-going',
      '--timeout',
      '180',
      ...cells.flatMap(f => ['-f', f]),
    ]);
    const results = [];
    for (const line of res.stdout.split('\n')) {
      if (!line.startsWith('{')) continue;
      const r = JSON.parse(line);
      results[r.cell] = r;
    }
    if (!results.length)
      console.log(`    ${res.stderr.trim().split('\n').slice(-3).join('\n    ')}`);
    return results;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
