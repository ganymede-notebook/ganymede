#!/usr/bin/env node
// A pull request that changes code changes a test, or says why not on a
// line of its description: `No test: <reason>` (#1378). Reads the diff
// HEAD^1 HEAD (the pull request's merge commit) and BODY, TITLE and AUTHOR
// from the environment.
//
// Usage: node scripts/check-pr-tests.mjs
import { execFileSync } from 'node:child_process'

const CODE = /^(crates|apps|clients|scripts|plugins)\//
// Docs, examples and generated files under those folders.
const NOT_CODE = [
  /\.md$/,
  /(^|\/)(docs|examples|screenshots)\//,
  /(^|\/)(LICENSE|Cargo\.lock|package-lock\.json|Package\.resolved)$/,
  /^crates\/ganymede-ffi\/include\/ganymede\.h$/,
]
const TEST = [/(^|\/)(tests|Tests|e2e)\//, /\.(test|spec)\.[^/]+$/, /(^|\/)test-[^/]+\.sh$/, /(^|\/)test_[^/]+\.py$/]
// A Rust test added in the file it tests.
const RUST_TEST = /#\[(tokio::)?test\b|\bassert(_eq|_ne|_matches)?!/
const MIN_REASON = 10

const COMMENTS = [
  [/\.(rs|[cm]?[jt]sx?|swift|css|c|h)$/, /^(\/\/|\/\*|\*\/|\*(\s|$))/],
  [/\.(sh|py|toml|ya?ml)$/, /^#/],
  [/\.(html|xml|plist)$/, /^<!--/],
]

const git = (...args) => execFileSync('git', args, { encoding: 'utf8', maxBuffer: 1 << 28 })

// The added and removed lines of one file, marked + or -.
function changedLines(path) {
  const lines = git('diff', '--no-renames', '--no-ext-diff', '-U0', 'HEAD^1', 'HEAD', '--', `:(literal)${path}`).split('\n')
  const first = lines.findIndex((l) => l.startsWith('@@'))
  return first < 0 ? [] : lines.slice(first).filter((l) => /^[+-]/.test(l))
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
  if (AUTHOR === 'dependabot[bot]' || TITLE.startsWith('Release ')) {
    console.log('A release or a Dependabot bump: no test needed.')
    return 0
  }
  // --no-renames: a rename counts as both of its paths.
  const fields = git('diff', '--no-renames', '--name-status', '-z', 'HEAD^1', 'HEAD').split('\0')
  const needing = []
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const [status, path] = [fields[i], fields[i + 1]]
    if (TEST.some((t) => t.test(path))) {
      // Deleting a test is not testing anything.
      if (status !== 'D') return passed(`Test changed: ${path}`)
      continue
    }
    if (!CODE.test(path) || NOT_CODE.some((n) => n.test(path))) continue
    const lines = changedLines(path)
    if (path.endsWith('.rs') && lines.some((l) => l.startsWith('+') && RUST_TEST.test(l))) {
      return passed(`Test added in ${path}`)
    }
    if (lines.some((l) => isCodeLine(path, l))) needing.push(path)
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
