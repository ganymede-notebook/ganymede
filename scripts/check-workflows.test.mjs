// Tests scripts/check-workflows.mjs: node --test scripts/check-workflows.test.mjs
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'

import { check } from './check-workflows.mjs'

const SHA = 'a'.repeat(40)
const workflow = (steps, permissions = 'permissions:\n  contents: read\n') =>
  `on: push\n${permissions}jobs:\n  a:\n    runs-on: ubuntu-latest\n    steps:\n${steps}`
const run = (command) => workflow(`      - run: |\n          ${command}\n`)
const checkout = (more) => workflow(`      - uses: actions/checkout@${SHA} # v7\n        with:\n${more}`)

// The errors for one file, written at `path` under a scratch root.
function errors(content, path = '.github/workflows/a.yml') {
  const root = mkdtempSync(join(tmpdir(), 'workflows-'))
  try {
    mkdirSync(dirname(join(root, path)), { recursive: true })
    writeFileSync(join(root, path), content)
    return check(root)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}
const fails = (content, pattern, path) => {
  const found = errors(content, path)
  assert.equal(found.length, 1, `${content}\n${found.join('\n')}`)
  assert.match(found[0], pattern)
}
const passes = (content, path) => assert.deepEqual(errors(content, path), [], content)

test('workflow-level permissions', () => {
  passes(workflow(''))
  passes(workflow('', 'permissions: {}\n'))
  passes(workflow('', 'permissions: read-all\n'))
  fails(workflow('', ''), /add a workflow-level/)
  fails(workflow('', 'permissions: write-all\n'), /move `write`/)
  fails(workflow('', 'permissions: {contents: write}\n'), /move `write`/)
  fails(workflow('', 'permissions:\n  contents: read\n\n  issues: write # why\n'), /a\.yml:5: move `write`/)
  passes(workflow('', 'permissions:\n  contents: read # not write\n'))
  // A job's own write is fine.
  passes(workflow('').replace('  a:\n', '  a:\n    permissions:\n      contents: write\n'))
})

test('actions are pinned by commit', () => {
  passes(workflow(`      - uses: a/b@${SHA} # v1\n      - uses: ./.github/actions/x\n`))
  fails(workflow('      - uses: a/b@v1\n'), /pin a\/b@v1/)
  fails(workflow('      - name: x\n        uses: "a/b@main"\n'), /pin a\/b@main/)
  fails(workflow('      - uses: docker://alpine:3\n'), /pin docker/)
  passes(workflow(`      - uses: docker://alpine@sha256:${'b'.repeat(64)}\n`))
  fails('runs:\n  steps:\n    - uses: a/b@v1\n', /pin/, '.github/actions/x/action.yml')
  fails('runs:\n  steps:\n    - uses: a/b@v1\n', /pin/, '.github/actions/x/action.yaml')
  fails(workflow('      - uses: a/b@v1\n'), /pin/, '.github/workflows/a.yaml')
})

test('playwright system dependencies run under timeout', () => {
  passes(run('npx playwright install chromium'))
  passes(run('timeout 5m npx playwright install-deps chromium || true'))
  passes(run('timeout 5m npx playwright install --with-deps webkit'))
  passes(run('# npx playwright install --with-deps'))
  fails(run('npx playwright install --with-deps webkit'), /under `timeout`/)
  fails(run('npx playwright install-deps chromium'), /under `timeout`/)
  fails(run('timeout 1m true; npx playwright install --with-deps'), /under `timeout`/)
  fails(run('npx playwright install \\\n            --with-deps'), /under `timeout`/)
  const folded = (...more) => workflow(`      - run: >-\n${more.map((l) => `          ${l}\n`).join('')}`)
  fails(folded('npx playwright install', '--with-deps'), /a\.yml:9: .*under `timeout`/)
  passes(folded('timeout 5m npx playwright install', '--with-deps'))
  // A more indented line keeps its newline, so the timeout doesn't reach it.
  fails(folded('timeout 1m true', '  npx playwright install --with-deps'), /under `timeout`/)
})

test('another repository is checked out at a tag or commit', () => {
  passes(checkout('          fetch-depth: 2\n'))
  passes(checkout('          repository: o/r\n          ref: v0.9.0\n'))
  passes(checkout(`          ref: ${SHA}\n          repository: o/r\n`))
  passes(checkout('          repository: ${{ github.repository }}\n'))
  passes(checkout('          repository: o/r # workflow-check: allow-branch tests main\n'))
  fails(checkout('          repository: o/r\n'), /check out o\/r/)
  fails(checkout('          repository: o/r\n          ref: main\n'), /check out o\/r/)
  fails(checkout('          repository: o/r # workflow-check: allow-branch\n'), /check out o\/r/)
  passes(checkout('          repository: tlockney/ganymede\n'))
  passes(checkout('          repository: o/r\n          ref: refs/tags/v1.2.3\n'))
  passes(checkout('          repository: o/r\n          ref: v1.2.3-rc.1\n'))
  passes(checkout('          repository: o/r\n          ref: main # workflow-check: allow-branch tests main\n'))
  const named = (more) =>
    workflow(`      - name: x\n        uses: actions/checkout@${SHA} # v7\n        with:\n${more}`)
  fails(named('          repository: o/r\n'), /check out o\/r/)
  passes(named('          repository: o/r\n          ref: v1.0.0\n'))
  for (const flow of ['{ repository: o/r, ref: main }', '{fetch-depth: 2}']) {
    fails(workflow(`      - uses: actions/checkout@${SHA} # v7\n        with: ${flow}\n`), /block style/)
  }
  passes(workflow(`      - uses: a/b@${SHA}\n        with: { a: 1 }\n`))
  // A ref in the next step doesn't count.
  fails(checkout(`          repository: o/r\n      - uses: a/b@${SHA}\n        with:\n          ref: v1.0.0\n`), /o\/r/)
})

test('git clone of another repository', () => {
  passes(run('git clone --depth 1 --branch v1.2.3 https://github.com/o/r dir'))
  passes(run('git clone https://github.com/tlockney/ganymede dir'))
  passes(run('git clone https://github.com/o/r dir # workflow-check: allow-branch tests main'))
  fails(run('git clone --depth 1 https://github.com/o/r "$D"'), /check out o\/r/)
  fails(run('git clone -b main https://github.com/o/r.git'), /check out o\/r/)
  passes(run('git clone -b v1.2.3 https://github.com/o/r.git'))
  passes(run('git clone --branch=v1.2.3 git@github.com:o/r.git'))
  passes(run('git clone https://github.com/tlockney/ganymede.git'))
  fails(run('git clone git@github.com:o/r.git'), /check out o\/r/)
  fails(run('git -c a=b clone https://github.com/o/r'), /check out o\/r/)
  fails(run('git -C "$D" -c http.extraheader="A: b c" clone https://github.com/o/r'), /check out o\/r/)
  fails(run('gh repo clone o/r'), /check out o\/r/)
  fails(run('gh repo clone https://github.com/o/r.git "$D"'), /check out o\/r/)
  passes(run('gh repo clone o/r -- --branch v1.2.3'))
  passes(run('gh repo clone tlockney/ganymede'))
  passes(run('gh repo clone ganymede-notebook/ganymede'))
  passes(run('git clone https://github.com/ganymede-notebook/ganymede dir'))
  passes(checkout('          repository: ganymede-notebook/ganymede\n'))
  fails(run('gh repo clone ganymede-notebook/cdp-kernel'), /check out ganymede-notebook\/cdp-kernel/)
})

test('a root with nothing to check fails', () => {
  assert.match(errors('- uses: a/b@v1\n', '.github/workflows/README.md')[0], /no workflows/)
  assert.match(errors('', 'other/file')[0], /no workflows/)
})

test('run as a script, it fails CI on an error and passes a clean root', () => {
  const root = mkdtempSync(join(tmpdir(), 'workflows-'))
  const script = join(import.meta.dirname, 'check-workflows.mjs')
  const run = (text) => {
    mkdirSync(join(root, '.github/workflows'), { recursive: true })
    writeFileSync(join(root, '.github/workflows/a.yml'), text)
    return spawnSync(process.execPath, [script, root], { encoding: 'utf8' })
  }
  try {
    const bad = run(workflow('      - uses: a/b@v1\n'))
    assert.equal(bad.status, 1, bad.stderr)
    assert.match(bad.stderr, /^\.github\/workflows\/a\.yml:\d+: pin a\/b@v1/m)
    const good = run(workflow(`      - uses: a/b@${SHA}\n`))
    assert.equal(good.status, 0, good.stderr)
    assert.match(good.stdout, /: ok$/m)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
