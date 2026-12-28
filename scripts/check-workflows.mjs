#!/usr/bin/env node
// Rules for the workflows and composite actions under .github/ that
// actionlint doesn't have. A line-based reader, so no dependencies: it
// expects block-style YAML, as these files are written.
//
// Usage: node scripts/check-workflows.mjs [repository root]
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

// The repository itself, which needs no ref to check out: its name, and the
// one it had before, which GitHub redirects.
const SELF = new Set(['ganymede-notebook/ganymede', 'tlockney/ganymede'])
// On the line that names another repository, to test its branch on purpose.
const ALLOW = /#\s*workflow-check: allow-branch \S/
// A release tag or a full commit.
const FIXED_REF = /^(?:[0-9a-f]{40}|(?:refs\/tags\/)?v?\d+(?:\.\d+)+(?:-[\w.]+)?)$/

const indentOf = (line) => line.length - line.trimStart().length
const isBlank = (line) => /^\s*(#.*)?$/.test(line)
// A value without its quotes or trailing comment.
const value = (text) => text.replace(/\s+#.*$/, '').trim().replace(/^(['"])(.*)\1$/, '$2')

// The lines with `\` continuations and folded `run: >` blocks joined, each
// with its first line number.
function commands(lines) {
  const out = []
  for (let i = 0; i < lines.length; i++) {
    let line = i + 1
    let text = lines[i]
    if (isBlank(text)) continue
    if (/^\s*(-\s+)?run:\s*>[-+\d]*\s*(#.*)?$/.test(text) && i + 1 < lines.length) {
      line = i + 2
      text = lines[++i]
      // YAML folds lines at the block's own indentation into one.
      while (i + 1 < lines.length && !isBlank(lines[i + 1]) && indentOf(lines[i + 1]) === indentOf(lines[i])) {
        text += ` ${lines[++i].trim()}`
      }
    }
    while (text.endsWith('\\') && i + 1 < lines.length) text = text.slice(0, -1) + lines[++i]
    out.push({ line, text })
  }
  return out
}

function permissions(lines, report) {
  const at = lines.findIndex((l) => /^permissions:/.test(l))
  if (at < 0) {
    report(1, 'add a workflow-level `permissions:` (`contents: read` or `{}`): without it the token may write (#538)')
    return
  }
  const block = [[at, value(lines[at].slice('permissions:'.length))]]
  for (let i = at + 1; i < lines.length && (isBlank(lines[i]) || indentOf(lines[i]) > 0); i++) {
    if (!isBlank(lines[i])) block.push([i, value(lines[i])])
  }
  for (const [i, text] of block) {
    if (/\bwrite(-all)?\b/.test(text)) {
      report(i + 1, 'move `write` to the job that needs it, so the others do not get it (#538)')
    }
  }
}

function pinned(lines, report) {
  lines.forEach((text, i) => {
    const uses = /^\s*(?:-\s+)?uses:\s*(.+)$/.exec(text)
    if (!uses) return
    const action = value(uses[1])
    if (action.startsWith('./')) return
    const ok = action.startsWith('docker://') ? /@sha256:[0-9a-f]{64}$/.test(action) : /@[0-9a-f]{40}$/.test(action)
    if (!ok) report(i + 1, `pin ${action} to a full commit SHA, with the version in a comment: a tag can be moved`)
  })
}

function playwright(lines, report) {
  for (const { line, text } of commands(lines)) {
    for (const command of text.split(/&&|\|\||;/)) {
      const at = command.search(/playwright\s+(install-deps\b|install\b.*--with-deps)/)
      if (at >= 0 && !/\btimeout\s/.test(command.slice(0, at))) {
        report(line, 'run it under `timeout` (as `timeout 5m npx playwright install-deps …`): apt can hang the job (#686, ganymede-ui#499)')
      }
    }
  }
}

const branchMessage = (repo) =>
  `check out ${repo} at a tag or commit, so its branch can't break this run (ganymede-ui#40); ` +
  'to test a branch on purpose, add `# workflow-check: allow-branch <reason>` to that line'

function checkouts(lines, report) {
  lines.forEach((text, i) => {
    if (!/uses:\s*['"]?actions\/checkout@/.test(text)) return
    // The step: from its `- ` to the next line indented no further.
    let start = i
    while (start > 0 && !/^\s*-\s/.test(lines[start])) start--
    let end = i + 1
    while (end < lines.length && (isBlank(lines[end]) || indentOf(lines[end]) > indentOf(lines[start]))) end++
    const step = lines.slice(start, end)
    if (step.some((l) => /^\s*(-\s+)?with:\s*\{/.test(l))) {
      report(i + 1, 'write `with:` in block style, so its `repository` and `ref` can be checked (ganymede-ui#40)')
      return
    }
    const repoAt = step.findIndex((l) => /^\s*repository:/.test(l))
    if (repoAt < 0) return
    const repo = value(step[repoAt].replace(/^\s*repository:/, ''))
    if (SELF.has(repo) || /^\$\{\{\s*github\.repository\s*\}\}$/.test(repo)) return
    const refLine = step.find((l) => /^\s*ref:/.test(l)) ?? ''
    if (ALLOW.test(step[repoAt]) || ALLOW.test(refLine)) return
    if (!FIXED_REF.test(value(refLine.replace(/^\s*ref:/, '')))) report(start + repoAt + 1, branchMessage(repo))
  })
  for (const { line, text } of commands(lines)) {
    // `git [-c a=b] clone <url>`, or `gh repo clone <url or owner/repo>`.
    const clone =
      /\bgit(?:\s+-[cC]\s+(?:"[^"]*"|'[^']*'|[^\s"'])+)*\s+clone\b.*github\.com[/:]([\w.-]+\/[\w.-]+?)(?:\.git)?(?=["'\s]|$)/.exec(text) ??
      /\bgh repo clone\s+["']?(?:\S*github\.com[/:])?([\w.-]+\/[\w.-]+?)(?:\.git)?(?=["'\s]|$)/.exec(text)
    if (!clone || SELF.has(clone[1]) || ALLOW.test(text)) continue
    const ref = /\s(?:--branch|-b)[\s=]+(\S+)/.exec(text)
    if (!ref || !FIXED_REF.test(value(ref[1]))) report(line, branchMessage(clone[1]))
  }
}

export function check(root) {
  const errors = []
  const list = (dir) => (existsSync(join(root, dir)) ? readdirSync(join(root, dir)).sort() : [])
  const files = [
    ...list('.github/workflows')
      .filter((f) => /\.ya?ml$/.test(f))
      .map((f) => ({ path: `.github/workflows/${f}`, workflow: true })),
    ...list('.github/actions')
      .flatMap((dir) => ['action.yml', 'action.yaml'].map((f) => `.github/actions/${dir}/${f}`))
      .filter((path) => existsSync(join(root, path)))
      .map((path) => ({ path, workflow: false })),
  ]
  if (files.length === 0) errors.push(`${root}: no workflows to check`)
  for (const { path, workflow } of files) {
    const lines = readFileSync(join(root, path), 'utf8').split(/\r?\n/)
    const report = (line, message) => errors.push(`${path}:${line}: ${message}`)
    if (workflow) permissions(lines, report)
    pinned(lines, report)
    playwright(lines, report)
    checkouts(lines, report)
  }
  return errors
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const errors = check(process.argv[2] ?? join(import.meta.dirname, '..'))
  for (const error of errors) console.error(error)
  if (errors.length > 0) process.exit(1)
  console.log('workflows: ok')
}
