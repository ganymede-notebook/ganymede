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
  fails(code, { TITLE: 'Released too early' })
})
