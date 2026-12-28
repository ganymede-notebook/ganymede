#!/usr/bin/env node
// A pull request that changes code changes a test, or says why not on a
// line of its description: `No test: <reason>` (#1378). Reads the diff
// HEAD^1 HEAD (the pull request's merge commit) and BODY, TITLE and AUTHOR
// from the environment.
//
// Usage: node scripts/check-pr-tests.mjs
import { execFileSync } from 'node:child_process'

const CODE = /^(crates|apps|clients|scripts|plugins)\//
// Docs, examples and generated files: neither code nor a test.
const NOT_CODE = [
  /\.md$/,
  /(^|\/)(docs|examples|screenshots)\//,
  /(^|\/)(LICENSE|Cargo\.lock|package-lock\.json|Package\.resolved)$/,
  /^crates\/ganymede-ffi\/include\/ganymede\.h$/,
]
const TEST = [
  /(^|\/)(test|tests|Tests|e2e)\//,
  /\.(test|spec)\.[^/]+$/,
  /(^|\/)test-[^/]+\.sh$/,
  /(^|\/)test_[^/]+\.py$/,
  /(^|\/)(tests|testing)\.rs$/,
]
// A manifest under a test folder is no test.
const MANIFEST = /(^|\/)(Cargo\.toml|package\.json|Package\.swift|pyproject\.toml)$/
// A Rust test added in the file it tests.
const RUST_TEST = /#\[(tokio::)?test\b|\bassert(_eq|_ne|_matches)?!/
const MIN_REASON = 10

const COMMENTS = [
  [/\.(rs|[cm]?[jt]sx?|swift|css|c|h)$/, /^(\/\/|\/\*|\*\/|\*(\s|$))/],
  [/\.(sh|py|toml|ya?ml)$/, /^#/],
  [/\.(html|xml|plist)$/, /^<!--/],
]

const git = (...args) => execFileSync('git', args, { encoding: 'utf8', maxBuffer: 1 << 28, stdio: 'pipe' })

// The line numbers inside a Rust file's `#[cfg(test)]` modules. rustfmt (which
// CI checks) closes a module at the indentation of its `mod` line.
function testModuleLines(rev, path) {
  const inside = new Set()
  let lines
  try {
    lines = git('show', `${rev}:${path}`).split('\n')
  } catch {
    return inside // Added or deleted: no such file on this side.
  }
  for (let i = 0; i < lines.length; i++) {
    if (!/^\s*#\[cfg\((all\()?test\b/.test(lines[i])) continue
    let at = i + 1
    while (/^\s*(#\[|\/\/)/.test(lines[at] ?? '')) at++
    const mod = /^(\s*)(pub(\([^)]*\))?\s+)?mod\s+\w+\s*\{/.exec(lines[at] ?? '')
    if (!mod) continue
    let end = at
    while (!lines[at].trimEnd().endsWith('}') && end + 1 < lines.length && !lines[end].startsWith(`${mod[1]}}`)) end++
    for (let n = i; n <= end; n++) inside.add(n + 1)
    i = end
  }
  return inside
}

// The added and removed lines of one file: its sign, its text, and whether
// it is in a Rust test module.
function changedLines(path) {
  const rust = path.endsWith('.rs')
  const before = rust ? testModuleLines('HEAD^1', path) : new Set()
  const after = rust ? testModuleLines('HEAD', path) : new Set()
  const out = []
  let [old, now] = [0, 0]
  let hunks = false
  for (const line of git('diff', '--no-ext-diff', '-U0', 'HEAD^1', 'HEAD', '--', `:(literal)${path}`).split('\n')) {
    const hunk = /^@@ -(\d+)\S* \+(\d+)/.exec(line)
    if (hunk) {
      ;[hunks, old, now] = [true, Number(hunk[1]), Number(hunk[2])]
    } else if (hunks && line.startsWith('+')) {
      out.push({ added: true, line, inTest: after.has(now++) })
    } else if (hunks && line.startsWith('-')) {
      out.push({ added: false, line, inTest: before.has(old++) })
    }
  }
  return out
}

function isCodeLine(path, line) {
  const text = line.slice(1).trim()
  const comment = COMMENTS.find(([files]) => files.test(path))?.[1]
  return text !== '' && !comment?.test(text)
}

function reason(body) {
  const visible = body.replace(/<!--[\s\S]*?(-->|$)/g, '')
  return /^[ \t]*No test:(.*)$/m.exec(visible)?.[1].trim() ?? ''
}

function main({ BODY = '', TITLE = '', AUTHOR = '' }) {
  if (AUTHOR === 'dependabot[bot]' || /^Release v?\d/.test(TITLE)) {
    console.log('A release or a Dependabot bump: no test needed.')
    return 0
  }
  // --no-renames: a rename counts as both of its paths.
  const fields = git('diff', '--no-renames', '--name-status', '-z', 'HEAD^1', 'HEAD').split('\0')
  const needing = []
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const [status, path] = [fields[i], fields[i + 1]]
    if (NOT_CODE.some((n) => n.test(path))) continue
    if (TEST.some((t) => t.test(path))) {
      // Deleting a test is not testing anything.
      if (status !== 'D' && !MANIFEST.test(path)) return passed(`Test changed: ${path}`)
      continue
    }
    if (!CODE.test(path)) continue
    const lines = changedLines(path)
    const tests = ({ added, line, inTest }) => added && (RUST_TEST.test(line) || (inTest && isCodeLine(path, line)))
    if (path.endsWith('.rs') && lines.some(tests)) return passed(`Test added in ${path}`)
    if (lines.some((l) => !l.inTest && isCodeLine(path, l.line))) needing.push(path)
  }
  if (needing.length === 0) return passed('No code changed.')
  if (reason(BODY).length >= MIN_REASON) return passed(`No test: ${reason(BODY)}`)
  console.log(`These files change code, and no test changed:\n${needing.map((p) => `  ${p}`).join('\n')}`)
  console.log(
    '::error::Add or change a test that fails without this change, or put a line ' +
      `"No test: <reason>" (at least ${MIN_REASON} characters of reason) in the pull request description.`,
  )
  return 1
}

function passed(why) {
  console.log(why)
  return 0
}

process.exitCode = main(process.env)
