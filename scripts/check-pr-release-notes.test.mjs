// Tests scripts/check-pr-release-notes.mjs on scratch repositories:
// node --test scripts/check-pr-release-notes.test.mjs
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'

const script = join(import.meta.dirname, 'check-pr-release-notes.mjs')

const cargo = (version, dependency = '1.0.0') =>
  `[workspace]\nmembers = []\n\n[workspace.package]\nversion = "${version}"\nedition = "2021"\n\n` +
  `[workspace.dependencies.a]\nversion = "${dependency}"\n`
const NOTES = 'release-notes/v1.1.0.md'

// Commits `before`, then `after`, and runs the script.
function run(after, { before = { 'Cargo.toml': cargo('1.0.0') }, BODY } = {}) {
  const repo = mkdtempSync(join(tmpdir(), 'pr-release-notes-'))
  const git = (...args) =>
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...args], { cwd: repo })
  const commit = (files) => {
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(repo, path)), { recursive: true })
      writeFileSync(join(repo, path), text)
    }
    git('add', '-A')
    git('commit', '-q', '--allow-empty', '-m', 'c')
  }
  try {
    git('init', '-q')
    if (before) commit(before)
    commit(after)
    return spawnSync(process.execPath, [script], {
      cwd: repo,
      encoding: 'utf8',
      env: { PATH: process.env.PATH, ...(BODY === undefined ? {} : { BODY }) },
    })
  } finally {
    rmSync(repo, { recursive: true, force: true })
  }
}
const passes = (...args) => {
  const r = run(...args)
  assert.equal(r.status, 0, r.stdout + r.stderr)
  return r.stdout
}
const fails = (...args) => {
  const r = run(...args)
  assert.equal(r.status, 1, r.stdout + r.stderr)
  // A crash exits 1 too.
  assert.match(r.stdout, /^::error::/m, r.stderr)
  return r.stdout
}

const release = { 'Cargo.toml': cargo('1.1.0') }

test('an unchanged version passes', () => {
  passes({ 'a.txt': 'x\n' })
  passes({ 'Cargo.toml': `${cargo('1.0.0')}# c\n` })
})

test("a dependency's version is not the workspace's", () => {
  passes({ 'Cargo.toml': cargo('1.0.0', '2.0.0') })
})

test('a release without its notes fails, and says what to do', () => {
  const out = fails(release)
  assert.match(out, /release-notes\/v1\.1\.0\.md/)
  assert.match(out, /docs\/releasing\.md, "Written release notes"/)
  assert.match(out, /No written notes: <reason>/)
  assert.match(out, /update window can't be changed/)
  // Another version's notes don't count.
  fails({ ...release, 'release-notes/v1.0.0.md': 'Notes.\n' })
})

test('a release with its notes passes', () => {
  passes({ ...release, [NOTES]: 'Notes.\n' })
  // Saved by an earlier pull request.
  passes(release, { before: { 'Cargo.toml': cargo('1.0.0'), [NOTES]: 'Notes.\n' } })
})

test('an empty notes file fails', () => {
  fails({ ...release, [NOTES]: '' })
  fails({ ...release, [NOTES]: ' \n\t\r\n' })
})

test('a prerelease passes', () => {
  passes({ 'Cargo.toml': cargo('1.1.0-rc.1') })
})

test('No written notes: with a reason, outside HTML comments', () => {
  const out = passes(release, { BODY: 'What\r\n\r\nNo written notes: the model is down\r\nmore' })
  assert.match(out, /No written notes: the model is down/)
  passes(release, { BODY: 'No written notes: 0123456789' })
  fails(release, { BODY: 'No written notes: 012345678' })
  fails(release, { BODY: 'No written notes: <reason>' })
  fails(release, { BODY: 'No written notes:\nthe model is down' })
  fails(release, { BODY: '<!--\nNo written notes: the model is down\n-->' })
  fails(release, { BODY: '<!--\nNo written notes: from an unclosed comment' })
  fails(release, { BODY: 'No test: the model is down' })
})

test('No written notes: beside code blocks', () => {
  const skip = 'No written notes: the model is down'
  // release.sh lists single lines, so a comment there can lack its end.
  const open = '<!-- **Unreleased.** The next release publishes'
  passes(release, { BODY: `\`\`\`\nsite/index.html:266: ${open}\n\`\`\`\n\n${skip}` })
  passes(release, { BODY: `~~~~\r\n${open}\r\n~~~\r\n~~~~\r\n\r\n  ${skip}\r\n` })
  passes(release, { BODY: `<!--\n\`\`\`\n-->\n${skip}` })
  fails(release, { BODY: `\`\`\`\n${skip}\n\`\`\`` })
  fails(release, { BODY: `\`\`\`\n${skip}` })
})

test('a checkout without the base commit fails', () => {
  assert.match(fails({ 'Cargo.toml': cargo('1.0.0') }, { before: null }), /HEAD\^1, isn't in this checkout/)
})

test("release.sh's pull request text is not itself the skip", () => {
  const source = readFileSync(join(import.meta.dirname, 'release.sh'), 'utf8')
  const quoted = /\n {2}notes_body="((?:\\.|[^"\\])*)"/.exec(source)?.[1]
  assert.ok(quoted, 'notes_body not found in release.sh')
  // As the shell reads the double-quoted string.
  const body = quoted.replace(/\\([$`"\\])/g, '$1').replaceAll('$version', '1.1.0')
  assert.match(body, /check fails until the file is saved/)
  assert.match(body, /`No written notes:`/)
  fails(release, { BODY: body })
})

test('the first release of a workspace version is one', () => {
  fails(release, { before: { 'a.txt': 'x\n' } })
})

test('a version that cannot be read fails', () => {
  for (const toml of ['[workspace]\n', '[workspace.package]\nedition = "2021"\n\n[a]\nversion = "1.0.0"\n']) {
    assert.match(fails({ 'Cargo.toml': toml }), /Can't read/)
  }
})
