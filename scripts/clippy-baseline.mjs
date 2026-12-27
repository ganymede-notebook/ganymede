// Clippy lints that today's code already breaks, held to a baseline that can
// only shrink (#1378): a count above scripts/clippy-baseline.json fails, and
// so does one below it until the baseline is updated.
//
// Usage: node scripts/clippy-baseline.mjs [--update [--allow-new]]
//
// What is counted, per file and lint:
//   disallowed_methods (scripts/clippy-conf/clippy.toml): sleeps in test
//     code, everything else outside it
//   indexing_slicing, string_slice, unwrap_used, panic: non-test code of the
//     crates that parse outside input, except `.lock().unwrap()`
//   let_underscore_must_use: non-test code of every crate
//
// Test code is what only `cargo clippy --all-targets` compiles, so clippy
// runs twice: without it and with it.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const PARSING_CRATES = [
  'protocol',
  'nbformat',
  'lsp',
  'documents',
  'gateway',
  'contents',
  'kernel-host',
  'server',
].map(name => `crates/ganymede-${name}/`);

const PANIC_LINTS = ['indexing_slicing', 'string_slice', 'unwrap_used', 'panic'];
export const LINTS = ['disallowed_methods', 'let_underscore_must_use', ...PANIC_LINTS];

const SLEEPS = ['std::thread::sleep', 'tokio::time::sleep'];

// What to do instead. disallowed_methods says it in clippy.toml.
const HINTS = {
  indexing_slicing: 'use .get() and handle None: outside input must not panic (#48, #476)',
  string_slice: 'use str::get() and handle None: a byte offset inside a character panics (#478)',
  unwrap_used: 'return the error: outside input must not panic (#48, #476)',
  panic: 'return an error: outside input must not panic (#48, #476)',
  let_underscore_must_use: 'handle or log the error instead of dropping it (#58)',
};

/** The highlighted source of a span, all whitespace removed. */
function snippet(span) {
  return (span.text ?? [])
    .map(t => Array.from(t.text).slice(t.highlight_start - 1, t.highlight_end - 1).join(''))
    .join('')
    .replace(/\s+/g, '');
}

/** The primary span in this repository; one inside a macro leads back to its use. */
function localSpan(message) {
  let span = message.spans.find(s => s.is_primary);
  while (span && path.isAbsolute(span.file_name)) span = span.expansion?.span;
  return span;
}

/**
 * The sites of our lints in `cargo clippy --message-format=json` output,
 * one per span however many targets reported it.
 */
export function collect(output) {
  const sites = new Map();
  for (const line of output.split('\n')) {
    if (!line.startsWith('{')) continue;
    const { reason, message } = JSON.parse(line);
    if (reason !== 'compiler-message') continue;
    // A method in clippy.toml that no longer resolves refuses nothing.
    if (message.spans.some(s => s.file_name.endsWith('clippy.toml'))) {
      throw new Error(`fix scripts/clippy-conf/clippy.toml: ${message.message}`);
    }
    const lint = message.code?.code.replace(/^clippy::/, '');
    if (!LINTS.includes(lint)) continue;
    const span = localSpan(message);
    if (!span) continue;
    const file = path.posix.normalize(span.file_name.replaceAll('\\', '/'));
    const method =
      lint === 'disallowed_methods' ? /`([^`]+)`/.exec(message.message)?.[1] : undefined;
    const help = (message.children ?? []).find(c => c.level === 'note' && /#\d/.test(c.message));
    sites.set(`${file}:${span.byte_start}:${span.byte_end}:${lint}`, {
      file,
      line: span.line_start,
      column: span.column_start,
      lint,
      // Keyed by method, so a new write can't hide behind a removed sleep.
      key: method ? `${lint}(${method})` : lint,
      method,
      hint: HINTS[lint] ?? help?.message ?? message.message,
      snippet: snippet(span),
    });
  }
  return sites;
}

/** Whether a site counts against the baseline. */
export function counts(site, isTest) {
  if (site.lint === 'disallowed_methods') return SLEEPS.includes(site.method) === isTest;
  if (isTest) return false;
  if (!PANIC_LINTS.includes(site.lint)) return true;
  // A poisoned std Mutex means another thread already panicked.
  if (site.lint === 'unwrap_used' && site.snippet.endsWith('.lock().unwrap()')) return false;
  return PARSING_CRATES.some(dir => site.file.startsWith(dir));
}

/** The counted sites, given both runs' output. */
export function countedSites(allTargets, sourceOnly) {
  const source = collect(sourceOnly);
  return [...collect(allTargets)]
    .filter(([id, site]) => counts(site, !source.has(id)))
    .map(([, site]) => site)
    .sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.column - b.column);
}

/** `{ file: { lint: count } }`, sorted. */
export function tally(sites) {
  const found = {};
  for (const { file, key } of sites) {
    found[file] ??= {};
    found[file][key] = (found[file][key] ?? 0) + 1;
  }
  const sorted = object =>
    Object.fromEntries(Object.entries(object).sort(([a], [b]) => (a < b ? -1 : 1)));
  return sorted(Object.fromEntries(Object.entries(found).map(([f, l]) => [f, sorted(l)])));
}

/** Where `found` differs from `baseline`: `over` it and `under` it. */
export function compare(baseline, found) {
  const over = [];
  const under = [];
  for (const file of new Set([...Object.keys(baseline), ...Object.keys(found)])) {
    for (const key of new Set([
      ...Object.keys(baseline[file] ?? {}),
      ...Object.keys(found[file] ?? {}),
    ])) {
      const allowed = baseline[file]?.[key] ?? 0;
      const count = found[file]?.[key] ?? 0;
      if (count > allowed) over.push({ file, key, allowed, count });
      if (count < allowed) under.push({ file, key, allowed, count });
    }
  }
  return { over, under };
}

/**
 * What to print, the exit status, and the baseline to write, if any.
 */
export function judge(sites, baseline, { update = false, allowNew = false } = {}) {
  const found = tally(sites);
  const { over, under } = compare(baseline, found);
  const lines = [];
  for (const { file, key, allowed, count } of over) {
    lines.push(`${file}: ${key}: ${count} found, the baseline allows ${allowed}`);
    for (const s of sites.filter(s => s.file === file && s.key === key)) {
      lines.push(`  ${s.file}:${s.line}:${s.column}: ${s.hint}`);
    }
  }
  if (update) {
    if (over.length && !allowNew) {
      lines.push('Not updated: --update only lowers counts. Fix the new sites, or, for a moved');
      lines.push('file or a use that has to stay, add --allow-new and say why in the pull request.');
      return { status: 1, lines };
    }
    return { status: 0, lines, write: found };
  }
  for (const { file, key, allowed, count } of under) {
    lines.push(`${file}: ${key}: ${count} found, the baseline still allows ${allowed}`);
  }
  if (under.length) lines.push('Lower the baseline: node scripts/clippy-baseline.mjs --update');
  return { status: over.length || under.length ? 1 : 0, lines };
}

function clippy(root, extra) {
  const args = ['clippy', '--workspace', ...extra, '--message-format=json', '--'];
  args.push(...LINTS.flatMap(lint => ['-W', `clippy::${lint}`]));
  const run = spawnSync('cargo', args, {
    cwd: root,
    env: { ...process.env, CLIPPY_CONF_DIR: path.join(root, 'scripts/clippy-conf') },
    encoding: 'utf8',
    maxBuffer: 1 << 30,
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  if (run.error) throw run.error;
  // A build that fails reports too few sites, which must not read as progress.
  if (run.status !== 0) {
    for (const line of run.stdout.split('\n').filter(l => l.startsWith('{'))) {
      const { message } = JSON.parse(line);
      if (message?.level === 'error') process.stderr.write(message.rendered);
    }
    throw new Error(`cargo clippy failed (${run.status})`);
  }
  return run.stdout;
}

function main(argv) {
  const unknown = argv.filter(a => a !== '--update' && a !== '--allow-new');
  if (unknown.length) {
    console.error('usage: clippy-baseline.mjs [--update [--allow-new]]');
    return 2;
  }
  const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
  const file = path.join(root, 'scripts/clippy-baseline.json');
  const baseline = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
  const sites = countedSites(clippy(root, ['--all-targets']), clippy(root, []));
  const { status, lines, write } = judge(sites, baseline, {
    update: argv.includes('--update'),
    allowNew: argv.includes('--allow-new'),
  });
  for (const line of lines) console.log(line);
  if (write) fs.writeFileSync(file, JSON.stringify(write, null, 2) + '\n');
  const totals = {};
  for (const { key } of sites) totals[key] = (totals[key] ?? 0) + 1;
  console.log(`${sites.length} sites:`, totals);
  return status;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 2;
  }
}
