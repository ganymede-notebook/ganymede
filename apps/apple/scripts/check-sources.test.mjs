// Tests check-sources.mjs: node --test apps/apple/scripts/check-sources.test.mjs
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'

import { check, RULES, strip } from './check-sources.mjs'

const hits = (rule, source, path = 'apps/apple/Tests/A.swift') =>
  RULES[rule].find(strip(source), path, source).length

test('strip blanks comments and strings, keeps length and interpolations', () => {
  const source = [
    'a // b',
    '/* c /* d */ e */ f',
    'let s = "g \\" h \\(i("j")) k"',
    'let r = #"l " \\n m \\#(n)"#',
    'let t = """',
    '  o "p" \\(q)',
    '  """ + r',
  ].join('\n')
  const code = strip(source)
  assert.equal(code.length, source.length)
  assert.equal(code.split('\n').length, 7)
  assert.doesNotMatch(code, /\b[bcdeghjklmop]\b/)
  for (const kept of ['a', 'f', 'i(', 'n', 'q', '+ r']) assert.ok(code.includes(kept), kept)
})

test('try? on a Keychain or secret store write or delete', () => {
  for (const source of [
    'try? Keychain.set(key, "")',
    'try? secrets.set(a, b)',
    'try? await self.secretStore.delete(account)',
    'try? kc?.secrets.write(v, to: a)',
    'try? keychain.remove(x)',
  ]) {
    assert.equal(hits('keychain-try', source), 1, source)
  }
  for (const source of [
    'try secrets.set(a, b)',
    'try? secrets.read(a)',
    'try? defaults.set(a)',
    'guard (try? secrets.set(a, b)) != nil else { return }',
    '// try? Keychain.set(a, b)',
    'let s = "try? secrets.delete(a)"',
  ]) {
    assert.equal(hits('keychain-try', source), 0, source)
  }
})

test('a fixed sleep in a test', () => {
  for (const source of [
    'func testA() async { try? await Task.sleep(for: .seconds(1)) }',
    'func testA() {\n  Thread.sleep(forTimeInterval: 1)\n}',
    'func testA() {\n  usleep(5)\n}',
    'func testA() {\n  while x { y() }\n  usleep(5)\n}',
    'func testA() {\n  wait(for: [e])\n  if a {\n    usleep(5)\n  }\n}',
  ]) {
    assert.equal(hits('test-sleep', source), 1, source)
  }
  for (const source of [
    'func testA() async {\n  while !done, Date() < end { try await Task.sleep(for: .milliseconds(5)) }\n}',
    'func testA() {\n  for _ in 0..<100 {\n    if done { break }\n    Thread.sleep(forTimeInterval: 0.05)\n  }\n}',
    'func testA() {\n  repeat {\n    usleep(5)\n  } while !done\n}',
    'func waitUntil(_ c: () -> Bool) {\n  usleep(5)\n}',
    'let js = "Thread.sleep(1)"',
  ]) {
    assert.equal(hits('test-sleep', source), 0, source)
  }
  assert.equal(hits('test-sleep', 'usleep(5)', 'apps/apple/Sources/A.swift'), 0)
})

test('await inside an XCTest assertion', () => {
  assert.equal(hits('assert-await', 'XCTAssertEqual(await a.b(), 1)'), 1)
  assert.equal(hits('assert-await', 'XCTAssertTrue(\n  f(await c))'), 1)
  assert.equal(hits('assert-await', 'XCTAssertEqual(a, 1, "await")\nawait b()'), 0)
  assert.equal(hits('assert-await', 'await XCTAssertThrowsErrorAsync(try await a())'), 0)
})

test('an empty catch needs a comment', () => {
  for (const source of ['do {} catch {}', '} catch is E {\n}', '} catch let e as E { }']) {
    assert.equal(hits('empty-catch', source), 1, source)
  }
  for (const source of ['} catch { /* gone */ }', '} catch {\n  // gone\n}', '} catch { log() }', '"try {} catch (e) {}"']) {
    assert.equal(hits('empty-catch', source), 0, source)
  }
})

test('the baseline only shrinks', () => {
  const root = mkdtempSync(join(tmpdir(), 'sources-'))
  const write = (path, text) => {
    mkdirSync(dirname(join(root, path)), { recursive: true })
    writeFileSync(join(root, path), text)
  }
  const baseline = (n) =>
    write('apps/apple/scripts/check-sources-baseline.json', JSON.stringify({ 'empty-catch': { 'apps/apple/A.swift': n } }))
  try {
    write('apps/apple/A.swift', 'do {} catch {}\n')
    assert.match(check(root)[0], /apps\/apple\/A\.swift:1: empty-catch: handle the error/)
    baseline(1)
    assert.deepEqual(check(root), [])
    write('apps/apple/A.swift', 'do {} catch {}\ndo {} catch {}\n')
    assert.match(check(root)[0], /2 hits, the baseline allows 1/)
    write('apps/apple/A.swift', '')
    assert.match(check(root)[0], /down to 0; lower it from 1/)
    rmSync(join(root, 'apps/apple/A.swift'))
    assert.match(check(root)[0], /lower it/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
