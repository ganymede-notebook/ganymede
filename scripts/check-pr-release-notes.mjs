#!/usr/bin/env node
// A pull request that releases a new version has its written notes,
// release-notes/vX.Y.Z.md, or says why not on a line of its description:
// `No written notes: <reason>` (#1626). It releases when the workspace
// version differs between HEAD^1 and HEAD (the pull request's merge commit),
// as release-plan.sh decides it; a prerelease has no written notes. Reads
// BODY from the environment.
//
// Usage: node scripts/check-pr-release-notes.mjs
import { execFileSync } from 'node:child_process'
import { MIN_REASON, reason } from './pr-description.mjs'

const git = (...args) => execFileSync('git', args, { encoding: 'utf8', maxBuffer: 1 << 28, stdio: 'pipe' })

// The [workspace.package] version in a Cargo.toml, or ''.
function version(toml) {
  let inside = false
  for (const line of toml.split('\n')) {
    if (inside) {
      const found = /^version = "(.*)"/.exec(line)
      if (found) return found[1]
      if (line.startsWith('[')) inside = false
    } else inside = line.startsWith('[workspace.package]')
  }
  return ''
}

// A file's text at a commit, or '' without it.
function read(rev, path) {
  try {
    return git('cat-file', 'blob', `${rev}:${path}`)
  } catch {
    return ''
  }
}

function main({ BODY = '' }) {
  // Without the base, its version would read as '', a change.
  try {
    git('rev-parse', '--verify', 'HEAD^1')
  } catch {
    console.log("::error::The base commit, HEAD^1, isn't in this checkout: it needs fetch-depth 2.")
    return 1
  }
  const now = version(read('HEAD', 'Cargo.toml'))
  if (!now) {
    console.log("::error::Can't read the [workspace.package] version in Cargo.toml.")
    return 1
  }
  if (now === version(read('HEAD^1', 'Cargo.toml'))) return passed('The version is unchanged: not a release.')
  if (now.includes('-')) return passed(`${now} is a prerelease: no written notes.`)
  const file = `release-notes/v${now}.md`
  if (read('HEAD', file).trim()) return passed(`Written notes: ${file}`)
  const why = reason(BODY, 'No written notes')
  if (why.length >= MIN_REASON) return passed(`No written notes: ${why}`)
  console.log(
    `::error::This releases ${now}, and ${file} is missing or empty. Save the preview's notes there on ` +
      'this branch (docs/releasing.md, "Written release notes"), or put a line ' +
      `"No written notes: <reason>" (at least ${MIN_REASON} characters of reason) in the pull request ` +
      "description. The Mac app's update window can't be changed after the release.",
  )
  return 1
}

function passed(why) {
  console.log(why)
  return 0
}

process.exitCode = main(process.env)
