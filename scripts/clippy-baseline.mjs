// Clippy lints that today's code already breaks, held to a baseline that can
// only shrink (#1378): a count above scripts/clippy-baseline.json fails, and
// one below it is a notice to update the baseline. That is no failure, so two
// pull requests that lower one count, or a newer clippy that finds fewer sites,
// don't turn main red. One that finds more does: --update --allow-new.
//
// Linux only: what is compiled, and so what is counted, differs by platform.
//
// Usage: node scripts/clippy-baseline.mjs [--update [--allow-new]]
//
// What is counted, per file and lint:
//   disallowed_methods (scripts/clippy-conf/clippy.toml): sleeps in test
//     code, everything else outside it. A sleep that paces a polling loop
//     doesn't count, nor one whose line ends in `// allow-sleep: <reason>`,
//     nor does `.truncate(false)`, which truncates nothing
//   indexing_slicing, string_slice, unwrap_used, expect_used, panic,
//     unreachable: non-test code of the crates that parse outside input,
//     except `.lock().unwrap()` and `.lock().expect("...")`
//   let_underscore_must_use: non-test code of every crate
//
// Test code is what only `cargo clippy --all-targets` compiles, so clippy
// runs twice: without it and with it. The lints are forced, so an
// `#[allow]` in the source doesn't hide a site from the count.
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

const PANIC_LINTS = [
  'indexing_slicing',
  'string_slice',
  'unwrap_used',
  'expect_used',
  'panic',
  'unreachable',
];
export const LINTS = ['disallowed_methods', 'let_underscore_must_use', ...PANIC_LINTS];

const SLEEPS = ['std::thread::sleep', 'tokio::time::sleep'];

// What to do instead. disallowed_methods says it in clippy.toml.
const HINTS = {
  indexing_slicing:
    'use .get() and handle None: outside input must not panic (#48). On a JSON value only ' +
    'a write panics, but clippy reports a read too, and .get() reads as well',
  string_slice: 'use str::get() and handle None: a byte offset inside a character panics',
  unwrap_used: 'return the error: outside input must not panic (#48)',
  expect_used: 'return the error: outside input must not panic (#48)',
  panic: 'return an error: outside input must not panic (#48)',
  unreachable: 'return an error: outside input must not panic (#48)',
  let_underscore_must_use: 'handle or log the error instead of dropping it',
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
      // A method's span is its name alone; its arguments follow.
      call: span.text?.[0]?.text.slice(span.text[0].highlight_start - 1) ?? '',
    });
  }
  return sites;
}

// Only a literal message, so a later `.expect()` on the guard still counts.
const LOCK_EXPECT = /\.lock\(\)\.expect\("(?:[^"\\]|\\.)*",?\)$/;

/** Whether a site counts against the baseline. */
export function counts(site, isTest) {
  if (site.lint === 'disallowed_methods') {
    if (site.call.startsWith('truncate(false)')) return false;
    return SLEEPS.includes(site.method) === isTest;
  }
  if (isTest) return false;
  if (!PANIC_LINTS.includes(site.lint)) return true;
  // A poisoned std Mutex means another thread already panicked.
  if (site.lint === 'unwrap_used' && site.snippet.endsWith('.lock().unwrap()')) return false;
  if (site.lint === 'expect_used' && LOCK_EXPECT.test(site.snippet)) return false;
  return PARSING_CRATES.some(dir => site.file.startsWith(dir));
}

const indent = line => line.length - line.trimStart().length;

/**
 * Whether the sleep at `lines[at]` paces a polling loop or gives its reason.
 * rustfmt (which CI checks) indents a block past the line that opens it, so
 * the enclosing blocks are the lines above with ever less indentation.
 */
export function paced(lines, at) {
  // The same reason the Swift check asks for (apps/apple/scripts/check-sources.mjs).
  if (/\/\/\s*allow-sleep:\s*\S.{8,}\S/.test(lines[at])) return true;
  let depth = indent(lines[at]);
  for (let i = at - 1; i >= 0 && depth > 0; i--) {
    let line = lines[i].trim();
    if (!line || line.startsWith('//') || indent(lines[i]) >= depth) continue;
    depth = indent(lines[i]);
    // A header over several lines ends in a `{` of its own: find its start.
    if (line === '{') {
      while (i > 0 && (indent(lines[i]) > depth || /^[{})\]]/.test(lines[i].trim()))) i--;
      line = lines[i].trim();
    }
    // `for _ in`: a loop over cases waits once for each, which is a fixed wait.
    if (/^(?:'\w+: )?(?:loop\b|while\b|for _\w* in\b)/.test(line)) return true;
    // A poll that gives its value: `let saved = loop {`.
    if (/(?:=|\breturn|\bbreak|\bmatch|\() ?(?:'\w+: )?loop \{$/.test(line)) return true;
    // Another task or function runs on its own time, whatever loop starts it.
    if (/\bfn \w|\basync\b|\|[^|]*\| *(?:move )?\{?$/.test(line)) return false;
  }
  return false;
}

/**
 * The counted sites, given both runs' output. `read` gives a file's lines, to
 * tell a sleep that paces a poll from a fixed wait.
 */
export function countedSites(allTargets, sourceOnly, read) {
  const source = collect(sourceOnly);
  return [...collect(allTargets)]
    .filter(([id, site]) => counts(site, !source.has(id)))
    .filter(
      ([, site]) => !(read && SLEEPS.includes(site.method) && paced(read(site.file), site.line - 1))
    )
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
  if (under.length) {
    lines.push(
      '::notice file=scripts/clippy-baseline.json::Counts are below the baseline. ' +
        'Lower it: node scripts/clippy-baseline.mjs --update'
    );
  }
  return { status: over.length ? 1 : 0, lines };
}

/** The stdout of a `cargo clippy` run. Throws if the run failed. */
export function readRun(run) {
  if (run.error) throw run.error;
  // A build that fails reports too few sites, which must not read as progress.
  if (run.status !== 0) {
    for (const line of run.stdout.split('\n').filter(l => l.startsWith('{'))) {
      const { message } = JSON.parse(line);
      if (message?.level === 'error') process.stderr.write(message.rendered);
    }
    throw new Error(`cargo clippy failed (${run.status ?? run.signal})`);
  }
  return run.stdout;
}

function clippy(root, extra, spawn) {
  const conf = path.join(root, 'scripts/clippy-conf');
  // Without it clippy uses its defaults, which refuse no method, and passes.
  if (!fs.existsSync(path.join(conf, 'clippy.toml'))) {
    throw new Error('scripts/clippy-conf/clippy.toml is missing: it lists the methods to refuse');
  }
  const args = ['clippy', '--workspace', ...extra, '--message-format=json', '--'];
  // Not -W: an `#[allow]` in the source would override that.
  args.push(...LINTS.flatMap(lint => ['--force-warn', `clippy::${lint}`]));
  return readRun(
    spawn('cargo', args, {
      cwd: root,
      env: { ...process.env, CLIPPY_CONF_DIR: conf },
      encoding: 'utf8',
      maxBuffer: 1 << 30,
      stdio: ['ignore', 'pipe', 'inherit'],
    })
  );
}

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

export function main(argv, { platform = process.platform, spawn = spawnSync, root = ROOT } = {}) {
  const unknown = argv.filter(a => a !== '--update' && a !== '--allow-new');
  if (unknown.length || (argv.includes('--allow-new') && !argv.includes('--update'))) {
    console.error('usage: clippy-baseline.mjs [--update [--allow-new]]');
    return 2;
  }
  if (platform !== 'linux') {
    console.error(
      `clippy-baseline.mjs runs only on Linux, not ${platform}: the baseline holds ` +
        "Linux's counts, and other platforms compile other code. Run it on Linux or leave it to CI."
    );
    return 2;
  }
  const file = path.join(root, 'scripts/clippy-baseline.json');
  const baseline = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
  const files = new Map();
  const read = name => {
    if (!files.has(name)) {
      files.set(name, fs.readFileSync(path.join(root, name), 'utf8').split('\n'));
    }
    return files.get(name);
  };
  const sites = countedSites(clippy(root, ['--all-targets'], spawn), clippy(root, [], spawn), read);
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
