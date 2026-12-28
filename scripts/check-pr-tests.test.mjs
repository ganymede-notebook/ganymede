// Tests scripts/check-pr-tests.mjs on scratch repositories:
// node --test scripts/check-pr-tests.test.mjs
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'

const script = join(import.meta.dirname, 'check-pr-tests.mjs')

// Commits `before`, then `after` (null deletes), and runs the script.
function run(after, { before = {}, ...env } = {}) {
  const repo = mkdtempSync(join(tmpdir(), 'pr-tests-'))
  const git = (...args) =>
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...args], { cwd: repo })
  const commit = (files) => {
    for (const [path, text] of Object.entries(files)) {
      if (text === null) rmSync(join(repo, path))
      else {
        mkdirSync(dirname(join(repo, path)), { recursive: true })
        writeFileSync(join(repo, path), text)
      }
    }
    git('add', '-A')
    git('commit', '-q', '--allow-empty', '-m', 'c')
  }
  try {
    git('init', '-q')
    commit(before)
    commit(after)
    return spawnSync(process.execPath, [script], {
      cwd: repo,
      encoding: 'utf8',
      env: { PATH: process.env.PATH, ...env },
    })
  } finally {
    rmSync(repo, { recursive: true, force: true })
  }
}
const passes = (...args) => {
  const r = run(...args)
  assert.equal(r.status, 0, r.stdout + r.stderr)
}
const fails = (...args) => {
  const r = run(...args)
  assert.equal(r.status, 1, r.stdout + r.stderr)
  // A crash exits 1 too.
  assert.match(r.stdout, /^::error::/m, r.stderr)
  return r.stdout
}

const code = { 'apps/web/src/a.ts': 'const a = 1\n' }

test('code without a test fails, and names the file and the way out', () => {
  const out = fails(code)
  assert.match(out, /apps\/web\/src\/a\.ts/)
  assert.match(out, /No test: <reason>/)
  for (const path of ['crates/x/src/a.rs', 'clients/python/src/a.py', 'scripts/a.sh', 'plugins/p/hooks/a.mjs']) {
    fails({ [path]: 'x = 1\n' })
  }
})

test('any test file changing is enough', () => {
  for (const path of [
    'crates/x/tests/a.rs',
    'apps/web/test/a.test.ts',
    'apps/web/e2e/a.spec.ts',
    'apps/apple/Tests/GanymedeTests/A.swift',
    'apps/web/src/lib/a.test.ts',
    'apps/web/src/lib/a.spec.tsx',
    'scripts/a.test.mjs',
    'scripts/test-a.sh',
    'clients/python/test_a.py',
    'e2e/collab/x.py',
  ]) {
    passes({ ...code, [path]: 'x\n' })
  }
})

test('deleting a test file alone does not count', () => {
  const before = { 'scripts/test-a.sh': 'x\n' }
  fails({ ...code, 'scripts/test-a.sh': null }, { before })
  // Nor does it need one.
  passes({ 'scripts/test-a.sh': null }, { before })
})

test('Rust tests added beside the code count', () => {
  for (const line of ['#[test]', '#[tokio::test(flavor = "current_thread")]', '    assert_eq!(a, 1);', 'assert!(a);']) {
    passes({ 'crates/x/src/a.rs': `fn a() {}\n${line}\n` })
  }
  fails({ 'crates/x/src/a.rs': 'debug_assert!(true);\n' })
  // Only an added one.
  fails({ 'crates/x/src/a.rs': 'fn a() {}\n' }, { before: { 'crates/x/src/a.rs': 'assert!(a);\n' } })
})

test('comments, blank lines, docs, examples and generated files need none', () => {
  passes({ 'apps/web/src/a.ts': '// a\n\n/**\n * b\n */\n', 'scripts/a.sh': '# c\n', 'crates/x/src/a.rs': '/// d\n' })
  fails({ 'crates/x/src/a.rs': '#[derive(Debug)]\n' })
  passes({
    'apps/web/README.md': 'x\n',
    'apps/web/docs/a.json': '{}\n',
    'apps/web/examples/a.ipynb': '{}\n',
    'apps/web/package-lock.json': '{}\n',
    'crates/ganymede-ffi/include/ganymede.h': 'int x;\n',
    'docs/a.md': 'x\n',
    'site/a.js': 'x\n',
    'evals/a.mjs': 'x\n',
    'spikes/a.rs': 'x\n',
    'Cargo.toml': 'x\n',
  })
})

test('removed code counts, and a rename is both paths', () => {
  fails({ 'scripts/a.sh': null }, { before: { 'scripts/a.sh': 'echo\n' } })
  fails({ 'scripts/a.sh': null, 'docs/a.sh': 'echo\n' }, { before: { 'scripts/a.sh': 'echo\n' } })
})

test('No test: with a reason, outside HTML comments', () => {
  passes(code, { BODY: 'What\n\nNo test: only renames a variable\n' })
  passes(code, { BODY: 'No test: only renames a variable\r\nmore' })
  fails(code, { BODY: 'No test: typo' })
  fails(code, { BODY: 'No test:\nonly renames a variable' })
  fails(code, { BODY: '<!--\nNo test: from the template text\n-->' })
  fails(code, { BODY: '<!--\nNo test: from an unclosed comment' })
})

test('releases and Dependabot are exempt', () => {
  passes(code, { TITLE: 'Release v1.2.3' })
  passes(code, { AUTHOR: 'dependabot[bot]' })
  passes(code, { TITLE: 'Release 1.2.3' })
  fails(code, { TITLE: 'Released too early' })
  fails(code, { TITLE: "Release a room's lock" })
})

test('docs, lockfiles and manifests under a test folder are no test', () => {
  for (const path of [
    'apps/web/e2e/README.md',
    'e2e/wasm-smoke/Cargo.lock',
    'e2e/wasm-smoke/Cargo.toml',
    'apps/web/test/package.json',
    'apps/apple/Tests/Package.swift',
    'clients/python/tests/pyproject.toml',
    'apps/web/packages/x/test/package-lock.json',
  ]) {
    fails({ ...code, [path]: 'x\n' })
  }
})

test('test folders and Rust test files count', () => {
  for (const path of [
    'apps/web/src/test/fakes.ts',
    'apps/web/packages/device/test/fixtures/a.ts',
    'crates/x/src/tests.rs',
    'crates/x/src/testing.rs',
  ]) {
    passes({ ...code, [path]: 'x\n' })
  }
})

test('lines in a #[cfg(test)] module are test, not code', () => {
  const rs = (top, inner, attrs = '#[cfg(test)]\n') =>
    `fn a() {\n    ${top}\n}\n\n${attrs}mod tests {\n    fn helper() {\n        ${inner}\n    }\n}\n\nfn b() {}\n`
  const file = 'crates/x/src/a.rs'
  const before = { [file]: rs('one();', 'one();') }
  passes({ [file]: rs('one();', 'two();') }, { before })
  passes({ [file]: rs('two();', 'two();') }, { before })
  fails({ [file]: rs('two();', 'one();') }, { before })
  // After the module is code again.
  fails({ [file]: rs('one();', 'one();').replace('fn b() {}', 'fn c() {}') }, { before })
  for (const attrs of ['#[cfg(all(test, unix))]\n', '#[cfg(test)]\n#[allow(unused)]\n// why\n']) {
    passes({ [file]: rs('one();', 'two();', attrs) }, { before: { [file]: rs('one();', 'one();', attrs) } })
  }
  // A comment after the closing brace still ends the module.
  const closed = (inner) => ({ [file]: rs('one();', 'one();').replace('}\n\nfn b() {}', `} // tests\n\nfn ${inner}() {}`) })
  fails(closed('c'), { before: closed('b') })
  // Removing from the module is neither; nor is a comment in it a test.
  passes({ [file]: rs('one();', '') }, { before })
  fails({ [file]: rs('two();', '// c') }, { before })
  // An ordinary module is code.
  for (const attrs of ['', '#[cfg(unix)]\n']) {
    fails({ [file]: rs('one();', 'two();', attrs) }, { before: { [file]: rs('one();', 'one();', attrs) } })
  }
  // `mod tests;` and a one-line module don't swallow what follows.
  for (const head of ['#[cfg(test)]\nmod tests;\n', '#[cfg(test)]\nmod tests {}\n']) {
    fails({ [file]: `${head}fn a() {\n    two();\n}\n` }, { before: { [file]: `${head}fn a() {\n    one();\n}\n` } })
  }
})

test('lockfiles, licences and screenshots need none', () => {
  passes({
    'apps/web/LICENSE': 'x\n',
    'crates/x/Cargo.lock': 'x\n',
    'apps/apple/Package.resolved': '{}\n',
    'apps/web/screenshots/a.svg': '<svg/>\n',
    'apps/web/a.png': '\0\0',
  })
})

test('comments in CSS, TOML, YAML, Python, HTML and plists need none', () => {
  passes({
    'apps/web/a.css': '/* c */\n',
    'crates/x/Cargo.toml': '# c\n',
    'apps/apple/project.yml': '# c\n',
    'plugins/p/a.yaml': '# c\n',
    'clients/python/a.py': '# c\n',
    'apps/web/index.html': '<!-- c -->\n',
    'apps/apple/a.plist': '<!-- c -->\n',
    'apps/apple/a.xml': '<!-- c -->\n',
  })
})

test('an added assert counts only in Rust', () => {
  fails({ 'apps/web/src/a.ts': 'assert!(a)\n' })
})

test('a file moved into the code is code', () => {
  fails({ 'docs/a.sh': null, 'scripts/a.sh': 'echo\n' }, { before: { 'docs/a.sh': 'echo\n' } })
})

test("an external diff tool doesn't hide the lines, and a path is not a glob", () => {
  fails(code, { GIT_EXTERNAL_DIFF: 'true' })
  const out = fails({ 'apps/web/src/[a].ts': '// c\n', 'apps/web/src/a.ts': 'const a = 1\n' })
  assert.doesNotMatch(out, /\[a\]/)
})

test('the reason is at least 10 characters', () => {
  passes(code, { BODY: 'No test: 0123456789' })
  fails(code, { BODY: 'No test: 012345678' })
})
