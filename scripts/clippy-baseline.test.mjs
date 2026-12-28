// node --test scripts/clippy-baseline.test.mjs
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  collect,
  compare,
  countedSites,
  judge,
  main,
  paced,
  readRun,
  tally,
} from './clippy-baseline.mjs';

let offset = 0;
/** A cargo JSON line for `lint` at `file`, highlighting all of `source`. */
function diagnostic(lint, file, source, { method, at = ++offset, expansion } = {}) {
  const lines = source.split('\n');
  return JSON.stringify({
    reason: 'compiler-message',
    message: {
      code: { code: `clippy::${lint}` },
      message: method ? `use of a disallowed method \`${method}\`` : `about ${lint}`,
      level: 'warning',
      children: method ? [{ level: 'note', message: 'use the helper (#74)' }] : [],
      spans: [
        {
          file_name: file,
          byte_start: at,
          byte_end: at + source.length,
          line_start: 3,
          column_start: 5,
          is_primary: true,
          expansion: expansion && { span: expansion },
          text: lines.map((text, i) => ({
            text,
            highlight_start: 1,
            highlight_end: [...text].length + 1,
          })),
        },
      ],
    },
  });
}

const output = (...lines) => [...lines, '{"reason":"build-finished","success":true}'].join('\n');
const server = 'crates/ganymede-server/src/a.rs';
const unwrap = (file, source = 'x.unwrap()') => diagnostic('unwrap_used', file, source);

/** What is counted when `source` is in both runs and `tests` in the second only. */
const counted = (source, tests = []) =>
  tally(countedSites(output(...source, ...tests), output(...source)));

test('one span reported by several targets counts once', () => {
  const line = unwrap(server);
  assert.equal(collect(output(line, line)).size, 1);
});

test('test code does not count, except for sleeps, which count only there', () => {
  const sleep = () =>
    diagnostic('disallowed_methods', server, 'sleep(d)', { method: 'tokio::time::sleep' });
  const write = () =>
    diagnostic('disallowed_methods', server, 'write(p)', { method: 'std::fs::write' });
  // The first two are source sites (not counted as sleeps), the rest test-only.
  assert.deepEqual(counted([sleep(), write()], [sleep(), write(), unwrap(server)]), {
    [server]: {
      'disallowed_methods(std::fs::write)': 1,
      'disallowed_methods(tokio::time::sleep)': 1,
    },
  });
});

test('a sleep that paces a poll does not count, a fixed wait does', () => {
  const at = source => {
    const lines = source.split('\n');
    return paced(lines, lines.findIndex(l => l.includes('sleep(')));
  };
  for (const source of [
    'for _ in 0..500 {\n    if ready() {\n        return;\n    }\n    sleep(d).await;\n}',
    'loop {\n    match state() {\n        Busy => {\n            sleep(d).await;\n        }\n    }\n}',
    "'wait: while busy() {\n    sleep(d);\n}",
    '    while a()\n        && b()\n    {\n        sleep(d);\n    }',
    'timeout(d, async {\n    while busy() {\n        sleep(d).await;\n    }\n})',
    ...['let a = ', 'let a: B = ', 'return ', 'break ', 'match ', 'Some(', "let a = 'wait: "].map(
      before => `fn a() {\n    ${before}loop {\n        sleep(d);\n    }\n}`
    ),
    'while busy() {\n// A comment at the margin.\n    sleep(d);\n}',
    'sleep(d); // allow-sleep: shows that nothing happens',
  ]) {
    assert.equal(at(source), true, source);
  }
  for (const source of [
    'fn a() {\n    sleep(d);\n}',
    'fn a() {\n    while busy() {\n        step();\n    }\n    sleep(d);\n}',
    'fn a() {\n    while busy() {\n        step();\n    }\n    if b() {\n        sleep(d);\n    }\n}',
    'for case in cases {\n    sleep(d);\n}',
    'for _ in 0..3 {\n    spawn(async move {\n        sleep(d).await;\n    });\n}',
    'for _ in 0..3 {\n    spawn(move || {\n        sleep(d);\n    });\n}',
    'while busy() {\n    fn a() {\n        sleep(d);\n    }\n}',
    'if a()\n    && b()\n{\n    sleep(d);\n}',
    'sleep(d); // allow-sleep:',
    'sleep(d); // allow-sleep: too short',
  ]) {
    assert.equal(at(source), false, source);
  }
});

test('the source decides whether a sleep in a test counts', () => {
  const sleep = diagnostic('disallowed_methods', server, 'sleep(d)', {
    method: 'std::thread::sleep',
  });
  const found = first =>
    countedSites(output(sleep), output(), () => [first, '    x();', '    sleep(d);', '}']).length;
  assert.equal(found('while busy() {'), 0);
  assert.equal(found('fn a() {'), 1);
});

test('panic lints count only in the crates that parse outside input', () => {
  const other = 'crates/ganymede-cli/src/a.rs';
  const found = counted([
    unwrap(server),
    unwrap(other),
    diagnostic('let_underscore_must_use', other, 'let _ = f();'),
  ]);
  assert.deepEqual(found, {
    [other]: { let_underscore_must_use: 1 },
    [server]: { unwrap_used: 1 },
  });
});

test('.lock().unwrap() does not count, however it is wrapped', () => {
  assert.deepEqual(counted([unwrap(server, 'self.a\n    .lock()\n    .unwrap()')]), {});
  assert.deepEqual(counted([unwrap(server, 'a.lock().ok().unwrap()')]), {
    [server]: { unwrap_used: 1 },
  });
});

test('.lock().expect("...") does not count, a later expect does', () => {
  const expect = source => diagnostic('expect_used', server, source);
  assert.deepEqual(counted([expect('a\n.lock()\n.expect("say \\"why\\"")')]), {});
  assert.deepEqual(counted([expect('a.lock().expect(\n    "a long message",\n)')]), {});
  assert.deepEqual(counted([expect('a.lock().expect("a").take().expect("b")')]), {
    [server]: { expect_used: 1 },
  });
  assert.deepEqual(counted([expect('a.read().expect("a")')]), { [server]: { expect_used: 1 } });
});

test('an open that truncates counts, .truncate(false) does not', () => {
  const open = source =>
    diagnostic('disallowed_methods', server, source, { method: 'std::fs::OpenOptions::truncate' });
  assert.deepEqual(counted([open('truncate(false)')]), {});
  assert.deepEqual(counted([open('truncate(true)')]), {
    [server]: { 'disallowed_methods(std::fs::OpenOptions::truncate)': 1 },
  });
});

test('the site is the primary span, and the hint the note that names an issue', () => {
  const line = JSON.parse(
    diagnostic('disallowed_methods', server, 'write(p)', { method: 'std::fs::write' })
  );
  const { spans, children } = line.message;
  spans.unshift({ ...spans[0], file_name: 'crates/ganymede-server/src/b.rs', is_primary: false });
  children.unshift({ level: 'note', message: 'requested on the command line' });
  const [site] = collect(JSON.stringify(line)).values();
  assert.equal(site.file, server);
  assert.equal(site.hint, 'use the helper (#74)');
});

test('unreachable counts in the parsing crates', () => {
  assert.deepEqual(counted([diagnostic('unreachable', server, 'unreachable!()')]), {
    [server]: { unreachable: 1 },
  });
});

test('every panic lint counts in every parsing crate, and says what to do', () => {
  const crates = 'protocol nbformat lsp documents gateway contents kernel-host server'.split(' ');
  const lints = 'indexing_slicing string_slice unwrap_used expect_used panic unreachable'.split(' ');
  const lines = crates.flatMap(name =>
    lints.map(lint => diagnostic(lint, `crates/ganymede-${name}/src/a.rs`, 'x'))
  );
  lines.push(diagnostic('let_underscore_must_use', 'crates/ganymede-cli/src/a.rs', 'let _ = f();'));
  const sites = countedSites(output(...lines), output(...lines));
  assert.equal(sites.length, crates.length * lints.length + 1);
  // Without a hint of its own, a site would repeat clippy's message.
  for (const { lint, hint } of sites) assert.doesNotMatch(hint, /^about /, lint);
});

test('a lint that is not in LINTS is ignored', () => {
  assert.equal(collect(output(diagnostic('needless_return', server, 'return'))).size, 0);
});

test('paths are normalised', () => {
  for (const file of [
    'crates\\ganymede-server\\src\\a.rs',
    './crates/ganymede-server/src/a.rs',
    'crates/ganymede-cli/../ganymede-server/src/a.rs',
  ]) {
    assert.deepEqual(counted([unwrap(file)]), { [server]: { unwrap_used: 1 } }, file);
  }
});

test('a lint inside a macro is counted where the macro is used', () => {
  const use = { file_name: server, byte_start: 1, byte_end: 2, line_start: 1, column_start: 1 };
  const line = diagnostic('panic', '/rustc/x/macros.rs', 'panic!()', { expansion: use });
  assert.deepEqual(counted([line]), { [server]: { panic: 1 } });
});

test('a clippy.toml entry that refuses nothing fails', () => {
  const line = diagnostic('disallowed_methods', '/r/scripts/clippy-conf/clippy.toml', 'x');
  assert.throws(() => collect(output(line)), /fix scripts\/clippy-conf\/clippy.toml/);
});

test('compare reports both directions', () => {
  assert.deepEqual(compare({ a: { panic: 2 } }, { b: { panic: 1 } }), {
    over: [{ file: 'b', key: 'panic', allowed: 0, count: 1 }],
    under: [{ file: 'a', key: 'panic', allowed: 2, count: 0 }],
  });
});

const one = () => {
  const line = unwrap(server);
  return countedSites(output(line), output(line));
};

test('a count above the baseline fails and names the site and the fix', () => {
  const { status, lines, write } = judge(one(), {});
  assert.equal(status, 1);
  assert.equal(write, undefined);
  assert.match(lines.join('\n'), /src\/a\.rs:3:5: return the error.*#48/);
});

test('a count equal to the baseline passes', () => {
  assert.equal(judge(one(), { [server]: { unwrap_used: 1 } }).status, 0);
});

test('a count below the baseline passes with a notice, and --update lowers it', () => {
  const baseline = { [server]: { unwrap_used: 2 } };
  const check = judge(one(), baseline);
  assert.equal(check.status, 0);
  assert.equal(check.write, undefined);
  assert.match(check.lines.join('\n'), /^::notice .*--update/m);
  assert.deepEqual(judge(one(), baseline, { update: true }).write, {
    [server]: { unwrap_used: 1 },
  });
});

test('only the sites of the failing file and lint are listed', () => {
  const other = 'crates/ganymede-server/src/b.rs';
  const lines = [unwrap(server), diagnostic('panic', server, 'panic!()'), unwrap(other)];
  const sites = countedSites(output(...lines), output(...lines));
  const { lines: said } = judge(sites, {
    [server]: { panic: 1 },
    [other]: { unwrap_used: 1 },
  });
  assert.equal(said.length, 2);
  assert.match(said[0], /src\/a\.rs: unwrap_used: 1 found/);
  assert.match(said[1], /src\/a\.rs:3:5: /);
});

test('--update raises a count only with --allow-new', () => {
  const refused = judge(one(), {}, { update: true });
  assert.equal(refused.status, 1);
  assert.equal(refused.write, undefined);
  assert.deepEqual(judge(one(), {}, { update: true, allowNew: true }).write, {
    [server]: { unwrap_used: 1 },
  });
});

/** A directory with `baseline` as its baseline file, and that file's path. */
function root(t, baseline) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'clippy-baseline-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, 'scripts/clippy-conf'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'scripts/clippy-conf/clippy.toml'), '');
  const file = path.join(dir, 'scripts/clippy-baseline.json');
  fs.writeFileSync(file, JSON.stringify(baseline));
  return { dir, file };
}

test('a failed build never writes or passes', t => {
  const baseline = { [server]: { unwrap_used: 2 } };
  const { dir, file } = root(t, baseline);
  const failed = { status: 101, stdout: output() };
  for (const argv of [[], ['--update'], ['--update', '--allow-new']]) {
    assert.throws(
      () => main(argv, { platform: 'linux', root: dir, spawn: () => failed }),
      /cargo clippy failed \(101\)/
    );
  }
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), baseline);
  assert.throws(() => readRun({ status: null, signal: 'SIGKILL', stdout: '' }), /SIGKILL/);
  assert.throws(() => readRun({ error: new Error('no cargo') }), /no cargo/);
});

test('fails without the list of methods to refuse', t => {
  const { dir } = root(t, {});
  fs.rmSync(path.join(dir, 'scripts/clippy-conf/clippy.toml'));
  const spawn = () => ({ status: 0, stdout: output() });
  assert.throws(
    () => main([], { platform: 'linux', root: dir, spawn }),
    /clippy-conf\/clippy\.toml is missing/
  );
});

test('refuses to run off Linux, before running cargo', t => {
  const { dir } = root(t, {});
  const error = t.mock.method(console, 'error', () => {});
  const spawn = () => assert.fail('cargo ran');
  for (const platform of ['darwin', 'win32']) {
    assert.equal(main(['--update'], { platform, root: dir, spawn }), 2);
  }
  assert.match(error.mock.calls[0].arguments[0], /only on Linux, not darwin/);
});

test('the lints are forced, so an #[allow] cannot hide a site', t => {
  const { dir } = root(t, {});
  t.mock.method(console, 'log', () => {});
  const runs = [];
  const spawn = (_, args) => {
    runs.push(args);
    return { status: 0, stdout: output() };
  };
  assert.equal(main([], { platform: 'linux', root: dir, spawn }), 0);
  assert.equal(runs.length, 2);
  for (const args of runs) {
    assert.equal(args[args.indexOf('clippy::expect_used') - 1], '--force-warn');
    assert.ok(!args.includes('-W'));
  }
});

test('run as a script, its exit status fails CI', { skip: process.platform !== 'linux' }, t => {
  const { dir, file } = root(t, {});
  const script = path.join(dir, 'scripts/clippy-baseline.mjs');
  fs.copyFileSync(path.join(import.meta.dirname, 'clippy-baseline.mjs'), script);
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin);
  const run = cargo => {
    fs.writeFileSync(path.join(bin, 'cargo'), `#!/bin/sh\n${cargo}\n`, { mode: 0o755 });
    const env = { ...process.env, PATH: `${bin}:${process.env.PATH}` };
    return spawnSync(process.execPath, [script], { encoding: 'utf8', env });
  };
  fs.writeFileSync(path.join(dir, 'out'), output(unwrap(server)));
  const cat = `cat '${path.join(dir, 'out')}'`;
  const over = run(cat);
  assert.equal(over.status, 1, over.stderr);
  assert.match(over.stdout, /src\/a\.rs: unwrap_used: 1 found, the baseline allows 0/);
  fs.writeFileSync(file, JSON.stringify({ [server]: { unwrap_used: 1 } }));
  assert.equal(run(cat).status, 0);
  // It runs clippy in the root, with the methods to refuse, and reads the source there.
  const real = fs.realpathSync(dir);
  assert.equal(run(`[ "$PWD" = '${real}' ] || exit 9; ${cat}`).status, 0);
  const conf = `${real}/scripts/clippy-conf`;
  assert.equal(run(`[ "$CLIPPY_CONF_DIR" = '${conf}' ] || exit 9; ${cat}`).status, 0);
  const failed = run('exit 101');
  assert.equal(failed.status, 2);
  assert.match(failed.stderr, /cargo clippy failed/);
});

test('main reads the source, and writes the baseline only with --update', t => {
  const { dir, file } = root(t, {});
  t.mock.method(console, 'log', () => {});
  t.mock.method(console, 'error', () => {});
  const src = path.join(dir, path.dirname(server));
  fs.mkdirSync(src, { recursive: true });
  const sleep = diagnostic('disallowed_methods', server, 'sleep(d)', {
    method: 'std::thread::sleep',
  });
  // Only `--all-targets` compiles it: test code.
  const spawn = (_, args) => ({
    status: 0,
    stdout: args.includes('--all-targets') ? output(sleep) : output(),
  });
  const run = (...argv) => main(argv, { platform: 'linux', root: dir, spawn });
  fs.writeFileSync(path.join(dir, server), 'fn a() {\n    while busy() {\n        sleep(d);\n');
  assert.equal(run(), 0);
  fs.writeFileSync(path.join(dir, server), 'fn a() {\n    x();\n    sleep(d);\n');
  assert.equal(run(), 1);
  assert.equal(run('--update'), 1);
  assert.equal(fs.readFileSync(file, 'utf8'), '{}');
  assert.equal(run('--update', '--allow-new'), 0);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), {
    [server]: { 'disallowed_methods(std::thread::sleep)': 1 },
  });
  assert.equal(run(), 0);
  assert.equal(run('--oops'), 2);
  assert.equal(run('--allow-new'), 2);
});
