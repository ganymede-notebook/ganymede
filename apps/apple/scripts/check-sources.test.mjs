// Tests check-sources.mjs: node --test apps/apple/scripts/check-sources.test.mjs
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';

import { check, RULES, strip } from './check-sources.mjs';

const hits = (rule, source, path = 'apps/apple/Tests/A.swift') =>
  RULES[rule].find(strip(source), path, source).length;

test('strip blanks comments and strings, keeps length and interpolations', () => {
  const source = [
    'a // b',
    '/* c /* d */ e */ f',
    'let s = "g \\" h \\(i("j")) k"',
    'let r = #"l " \\n m \\#(n)"#',
    'let t = """',
    '  o "p" \\(q)',
    '  """ + r',
    '"o \\(f(n) + q) p"',
  ].join('\n');
  const code = strip(source);
  assert.equal(code.length, source.length);
  assert.equal(code.split('\n').length, 8);
  assert.doesNotMatch(code, /\b[bcdeghjklmop]\b/);
  for (const kept of ['a', 'f', 'i(', 'n', 'q', '+ r', 'f(n) + q'])
    assert.ok(code.includes(kept), kept);
});

test('a string left open ends at its line', () => {
  assert.match(strip('let s = "open\nusleep(5)\nlet t = "x"'), /\nusleep\(5\)\n/);
});

test('each rule reports the line and what to do', () => {
  const root = mkdtempSync(join(tmpdir(), 'sources-'));
  try {
    mkdirSync(join(root, 'apps/apple/Tests'), { recursive: true });
    const lines = [
      'try? Keychain.set(a)',
      'usleep(5)',
      'XCTAssertTrue(await a())',
      'do {} catch {}',
    ];
    writeFileSync(join(root, 'apps/apple/Tests/A.swift'), `\n${lines.join('\n')}\n`);
    const errors = check(root).join('\n');
    assert.match(errors, /A\.swift:2: keychain-try: use do\/catch/);
    assert.match(errors, /A\.swift:3: test-sleep: poll for/);
    assert.match(errors, /A\.swift:4: assert-await: `await` into a `let`/);
    assert.match(errors, /A\.swift:5: empty-catch: handle the error/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('try? on a Keychain or secret store write or delete', () => {
  for (const source of [
    'try? Keychain.set(key, "")',
    'try? secrets.set(a, b)',
    'try? await self.secretStore.delete(account)',
    'try? kc?.secrets.write(v, to: a)',
    'try? keychain.remove(x)',
    'try? tokenStore.delete(a)',
    'try? store.setToken(t, for: id)',
    'try? store.keychain().set(a)',
    'try? vault.savePassword(p)',
    'try? secrets.save(a)',
    'try? secrets.add(a)',
    'try? secrets.update(a)',
    'try? secrets.replace(a)',
    'try? secrets.store(a)',
    'try? SecItemAdd(q, nil)',
    'try? SecItemUpdate(q, a)',
    'try? await SecItemDelete(q)',
  ]) {
    assert.equal(hits('keychain-try', source), 1, source);
  }
  for (const source of [
    'try secrets.set(a, b)',
    'try? secrets.read(a)',
    'try? defaults.set(a)',
    'try? store.save(remotes)',
    'try? store.move(from: a, to: b)',
    'guard (try? secrets.set(a, b)) == nil else { return }',
    'guard (try? secrets.set(a, b)) != nil else { return }',
    '// try? Keychain.set(a, b)',
    'let s = "try? secrets.delete(a)"',
  ]) {
    assert.equal(hits('keychain-try', source), 0, source);
  }
});

test('a fixed sleep in a test', () => {
  for (const source of [
    'func testA() async { try? await Task.sleep(for: .seconds(1)) }',
    'func testA() {\n  Thread.sleep(forTimeInterval: 1)\n}',
    'func testA() {\n  usleep(5)\n}',
    'func testA() {\n  while x { y() }\n  usleep(5)\n}',
    'func testA() {\n  while f(x) { y() }\n  if a {\n    usleep(5)\n  }\n}',
    'func testA() {\n  wait(for: [e])\n  if a {\n    usleep(5)\n  }\n}',
    'func testA() {\n  sleep(2)\n}',
    'func testA() async {\n  try await ContinuousClock().sleep(for: .seconds(1))\n}',
    'func testStopWaitsUntilDone() {\n  usleep(5)\n}',
    'func testA() {\n  run(while: { x })\n  usleep(5)\n}',
    'func testA() {\n  usleep(5) // allow-sleep: too short\n}',
    'func testA() {\n  // allow-sleep: on the wrong line\n  usleep(5)\n}',
  ]) {
    assert.equal(hits('test-sleep', source), 1, source);
  }
  for (const source of [
    'func testA() async {\n  while !done, Date() < end { try await Task.sleep(for: .milliseconds(5)) }\n}',
    'func testA() {\n  for _ in 0..<100 {\n    if done { break }\n    Thread.sleep(forTimeInterval: 0.05)\n  }\n}',
    'func testA() {\n  repeat {\n    usleep(5)\n  } while !done\n}',
    'func waitUntil(_ c: () -> Bool) {\n  usleep(5)\n}',
    'func pollForIt() {\n  usleep(5)\n}',
    'func eventually() {\n  usleep(5)\n}',
    'func untilDone() {\n  usleep(5)\n}',
    'func testA() {\n  outer: while x {\n    usleep(5)\n  }\n}',
    'func testA() {\n  while !items.contains(where: { $0.ready }), Date() < end {\n    usleep(5)\n  }\n}',
    'func testA() {\n  usleep(5) // allow-sleep: the debounce must elapse\n}',
    'func sleep(for d: Duration) async throws {}',
    'func testA() async {\n  await clock.sleep(for: d)\n}',
    'let js = "Thread.sleep(1)"',
  ]) {
    assert.equal(hits('test-sleep', source), 0, source);
  }
  assert.equal(hits('test-sleep', 'usleep(5)', 'apps/apple/Sources/A.swift'), 0);
});

test('await inside an XCTest assertion', () => {
  for (const name of [
    '',
    'Equal',
    'NotEqual',
    'True',
    'False',
    'Nil',
    'NotNil',
    'GreaterThan',
    'GreaterThanOrEqual',
    'LessThan',
    'LessThanOrEqual',
    'Identical',
    'NotIdentical',
    'ThrowsError',
    'NoThrow',
  ]) {
    assert.equal(hits('assert-await', `XCTAssert${name}(await a())`), 1, name);
  }
  assert.equal(hits('assert-await', 'XCTAssertEqual(await a.b(), 1)'), 1);
  assert.equal(hits('assert-await', 'XCTAssertTrue(\n  f(await c))'), 1);
  assert.equal(hits('assert-await', 'XCTAssertEqual(a, 1, "await")\nawait b()'), 0);
  assert.equal(hits('assert-await', 'await XCTAssertThrowsErrorAsync(try await a())'), 0);
});

test('an empty catch needs a comment', () => {
  for (const source of ['do {} catch {}', '} catch is E {\n}', '} catch let e as E { }']) {
    assert.equal(hits('empty-catch', source), 1, source);
  }
  for (const source of [
    '} catch { /* gone */ }',
    '} catch {\n  // gone\n}',
    '} catch { log() }',
    '"try {} catch (e) {}"',
  ]) {
    assert.equal(hits('empty-catch', source), 0, source);
  }
});

test('the baseline only shrinks', () => {
  const root = mkdtempSync(join(tmpdir(), 'sources-'));
  const write = (path, text) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  };
  const baseline = n =>
    write(
      'apps/apple/scripts/check-sources-baseline.json',
      JSON.stringify({ 'empty-catch': { 'apps/apple/A.swift': n } }),
    );
  try {
    write('apps/apple/A.swift', 'do {} catch {}\n');
    assert.match(check(root)[0], /apps\/apple\/A\.swift:1: empty-catch: handle the error/);
    baseline(1);
    assert.deepEqual(check(root), []);
    write('apps/apple/A.swift', 'do {} catch {}\ndo {} catch {}\n');
    assert.match(check(root)[0], /2 hits, the baseline allows 1/);
    write('apps/apple/A.swift', '');
    assert.match(check(root)[0], /down to 0; lower it from 1/);
    rmSync(join(root, 'apps/apple/A.swift'));
    assert.match(check(root)[0], /lower it/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('the device package is scanned, and build output is not', () => {
  const root = mkdtempSync(join(tmpdir(), 'sources-'));
  try {
    for (const dir of [
      'apps/web/packages/device/swift',
      'apps/apple/build',
      'apps/apple/.build',
      'apps/apple/DerivedData',
      'apps/apple/node_modules',
    ]) {
      mkdirSync(join(root, dir), { recursive: true });
      writeFileSync(join(root, dir, 'A.swift'), 'do {} catch {}\n');
    }
    const errors = check(root);
    assert.equal(errors.length, 1, errors.join('\n'));
    assert.match(errors[0], /^apps\/web\/packages\/device\/swift\/A\.swift:1: empty-catch/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('run as a script, it fails CI on an error and passes a clean root', () => {
  const root = mkdtempSync(join(tmpdir(), 'sources-'));
  const script = join(import.meta.dirname, 'check-sources.mjs');
  const run = text => {
    mkdirSync(join(root, 'apps/apple'), { recursive: true });
    writeFileSync(join(root, 'apps/apple/A.swift'), text);
    return spawnSync(process.execPath, [script, root], { encoding: 'utf8' });
  };
  try {
    const bad = run('do {} catch {}\n');
    assert.equal(bad.status, 1, bad.stderr);
    assert.match(bad.stderr, /^apps\/apple\/A\.swift:1: empty-catch/m);
    const good = run('a()\n');
    assert.equal(good.status, 0, good.stderr);
    assert.match(good.stdout, /: ok$/m);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
