#!/usr/bin/env node
// Readable release notes from a release's pull requests, written by an
// open-weight model (#1500). .github/workflows/release-notes.yml runs it;
// docs/releasing.md, "Written release notes".
//
//   node scripts/release-notes.mjs source TAG          the model's input
//   node scripts/release-notes.mjs write SOURCE_FILE   the notes
//   node scripts/release-notes.mjs check-run RUN_ID    was it a good preview?
//   node scripts/release-notes.mjs publish TAG NOTES_FILE SOURCE_FILE
//   node scripts/release-notes.mjs save TAG NOTES_FILE SOURCE_FILE
//   node scripts/release-notes.mjs page TAG            the release's body
//   node scripts/release-notes.mjs update TAG          the update window's text
//
// A release's saved notes are release-notes/TAG.md in the checkout, written
// by save before the release; page and update use them, or the changelogs
// without them. For a release that isn't out, source reads CHANGELOG.md and
// apps/web/package.json in the checkout instead.
//
// source, check-run and publish call `gh api` (GH_TOKEN). write calls an
// OpenAI-compatible API: RELEASE_NOTES_API_KEY, RELEASE_NOTES_API_URL and
// RELEASE_NOTES_MODEL.
import { execFile } from 'node:child_process'
import { appendFileSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import https from 'node:https'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO = 'ganymede-notebook/ganymede'
const KERNEL_REPO = 'ganymede-notebook/cdp-kernel'
const KERNEL_PACKAGES = ['@ganymede-notebook/cdp-kernel', '@tlockney/cdp-kernel']
const DEFAULT_URL = 'https://openrouter.ai/api/v1'
const DEFAULT_MODEL = 'deepseek/deepseek-v4.1-flash-1214'
const PROMPT = join(import.meta.dirname, 'release-notes-prompt.md')
const ROOT = join(import.meta.dirname, '..')

export const MARKER = '<!-- written-release-notes -->'
const SUMMARY = '<summary>All pull requests</summary>'
const OPEN = `<details>${SUMMARY}`
const CLOSE = '</details>'
const BODY_LIMIT = 125_000
const WORD_LIMIT = 700

const TIMEOUT_MS = 10 * 60 * 1000
const ATTEMPTS = 3
const WAITS_MS = [5_000, 30_000]

// --- GitHub ---

// `gh api ...args`, with `input` on stdin; resolves to what it prints.
function runGh(args, input) {
  return new Promise((resolve, reject) => {
    const child = execFile('gh', ['api', ...args], { encoding: 'utf8', maxBuffer: 1 << 26 }, (error, stdout, stderr) => {
      if (error) reject(new Error(`gh api ${args.join(' ')} failed: ${stderr.trim() || error.message}`))
      else resolve(stdout)
    })
    // A gh that exits before reading its input reports why above.
    child.stdin.on('error', () => {})
    child.stdin.end(input)
  })
}

const getJson = async (gh, path) => JSON.parse(await gh([path]))

// Every item of a paginated list, one JSON object per line.
const getList = async (gh, path, filter) =>
  (await gh(['--paginate', path, '--jq', `.[] | ${filter}`]))
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line))

function checkTag(tag) {
  if (!/^v\d+\.\d+\.\d+$/.test(tag ?? '')) throw new Error(`not a release tag (vX.Y.Z): ${JSON.stringify(tag ?? '')}`)
}

// Like checkTag, but with prereleases, which are released too.
function checkReleaseTag(tag) {
  if (!/^v\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(tag ?? '')) throw new Error(`not a release tag (vX.Y.Z): ${JSON.stringify(tag ?? '')}`)
}

// --- The checkout ---

const readIn = (root, path) => readFileSync(join(root, path), 'utf8')

// The lines after a changelog's `## [X.Y.Z]` heading, up to the next `## `.
export function changelogSection(changelog, version) {
  const lines = changelog.split('\n')
  if (lines.at(-1) === '') lines.pop()
  let inside = false
  let section = ''
  for (const line of lines) {
    if (line.startsWith('## ')) inside = line.startsWith(`## [${version}]`)
    else if (inside) section += `${line}\n`
  }
  return section
}

// The release's saved notes, or null when it has none.
function savedNotes(tag, root) {
  try {
    return readIn(root, `release-notes/${tag}.md`)
  } catch (error) {
    if (error.code === 'ENOENT') return null
    throw error
  }
}

// --- The release's body ---

// A release body with written notes is `head`, the marker, the notes, the
// folded list and `tail`. Without them, all of it is the list.
export function splitBody(body) {
  const text = body ?? ''
  const trim = (s) => s.replace(/^(\r?\n)+|(\r?\n)+$/g, '')
  const marker = new RegExp(`^${MARKER}\\r?$`, 'm').exec(text)
  if (!marker) return { written: false, head: '', list: trim(text), tail: '' }
  const open = new RegExp(`^${OPEN}\\r?$`, 'm')
  const found = open.exec(text.slice(marker.index))
  const start = found ? marker.index + found.index + found[0].length : -1
  const end = text.lastIndexOf(`\n${CLOSE}`)
  if (start < 0 || end < start) {
    throw new Error(`the release has the written-notes marker but no folded list under it; put the body right by hand first`)
  }
  return {
    written: true,
    head: text.slice(0, marker.index),
    list: trim(text.slice(start, end)),
    tail: text.slice(end + 1 + CLOSE.length),
  }
}

export function composeBody(body, notes) {
  const { head, list, tail } = splitBody(body)
  const composed = `${head}${MARKER}\n\n${notes.trim()}\n\n${OPEN}\n\n${list}\n\n${CLOSE}${tail}`
  if (composed.length > BODY_LIMIT) {
    throw new Error(`the release body would be ${composed.length} characters; GitHub's limit is ${BODY_LIMIT}`)
  }
  return composed
}

// --- source ---

export function pullNumbers(body) {
  const links = splitBody(body).list.matchAll(/https:\/\/github\.com\/(?:ganymede-notebook|tlockney)\/ganymede\/pull\/(\d+)/g)
  return [...new Set([...links].map((m) => Number(m[1])))]
}

// In order: an escaped character, a fenced block (on a quote line, after a
// list marker, or neither), a code span, a stray backtick run, an HTML
// comment, the start of a section. Matching them in one pass keeps the last
// two from being found inside code.
// A list marker, and one with the space after it.
const MARK = /(?:[-+*]|\d+[.)])/.source
const ITEM = `${MARK}[ \\t]+`
const fence = (name) => `(?<${name}>\`{3,}(?=[^\`\\n]*$)|~{3,})`
const closing = (name) => `\\k<${name}>[\`~]*[ \\t]*$`
const MARKDOWN = new RegExp(
  [
    /\\./.source,
    // A quoted block also ends where the quote does.
    `^[ \\t]*(?:${ITEM})*>(?:[> \\t]|${MARK}(?=[ \\t]))*${fence('quoted')}.*$[\\s\\S]*?(?:^[ \\t]*>[> \\t]*${closing('quoted')}|(?=\\n(?![ \\t]*>))|(?![\\s\\S]))`,
    // A list item's block also ends at a line that isn't indented.
    `^[ \\t]*(?:${ITEM})+${fence('listed')}.*$[\\s\\S]*?(?:^[ \\t]*${closing('listed')}|(?=\\n(?![ \\t\\n]))|(?![\\s\\S]))`,
    `^[ \\t]*${fence('plain')}.*$[\\s\\S]*?(?:^[ \\t]*${closing('plain')}|(?![\\s\\S]))`,
    /(?<!`)(?<span>`+)(?!`)(?:(?!\n[ \t]*(?:\n|#|```|~~~))[\s\S])*?(?<!`)\k<span>(?!`)/.source,
    /`+/.source,
    /<!--[\s\S]*?-->/.source,
    /^## /.source,
  ].join('|'),
  'gm',
)

export function whatChanges(body) {
  const text = (body ?? '').replace(/\r\n?/g, '\n').replace(MARKDOWN, (token) => (token.startsWith('<!--') ? '' : token))
  const sections = [...text.matchAll(MARKDOWN)].filter((m) => m[0] === '## ').map((m) => m.index)
  const heading = /^## What changes[ \t]*$/
  const at = sections.findIndex((i) => heading.test(text.slice(i).split('\n', 1)[0]))
  if (at < 0) return ''
  return text.slice(sections[at], sections[at + 1]).replace(/^.*/, '').trim()
}

// Only this script writes `### Pull request #N` at the start of a line, so
// the headings say which pull requests are in the release.
const escapeHeadings = (text) => text.replace(/^(?=### Pull request #)/gm, '\\')

export const sourceNumbers = (source) => new Set([...source.matchAll(/^### Pull request #(\d+):/gm)].map((m) => Number(m[1])))

const versionParts = (version) => version.replace(/^v/, '').split('.').map(Number)

export function compareVersions(a, b) {
  const [x, y] = [versionParts(a), versionParts(b)]
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] - y[i]
  return 0
}

// The cdp-kernel version the web app has at a tag, or null when the tag has
// no apps/web/package.json.
async function kernelPin(gh, tag) {
  let file
  try {
    file = await getJson(gh, `repos/${REPO}/contents/apps/web/package.json?ref=${tag}`)
  } catch (error) {
    if (/HTTP 404/.test(error.message)) return null
    throw error
  }
  return pinIn(JSON.parse(Buffer.from(file.content, 'base64').toString('utf8')), `at ${tag}`)
}

// The cdp-kernel version of a parsed apps/web/package.json.
function pinIn(manifest, where) {
  const all = { ...manifest.dependencies, ...manifest.devDependencies }
  const name = KERNEL_PACKAGES.find((n) => n in all)
  const version = name && all[name].replace(/^[\^~]/, '')
  if (!/^\d+\.\d+\.\d+$/.test(version ?? '')) throw new Error(`no cdp-kernel version in apps/web/package.json ${where}`)
  return version
}

// The notes of each cdp-kernel release picked up since the previous release.
async function kernelNotes(gh, tag, currentPin, log) {
  const releases = await getList(gh, `repos/${REPO}/releases?per_page=100`, '{tag_name, draft}')
  const previous = releases
    .filter((r) => !r.draft && /^v\d+\.\d+\.\d+$/.test(r.tag_name) && compareVersions(r.tag_name, tag) < 0)
    .map((r) => r.tag_name)
    .sort(compareVersions)
    .at(-1)
  if (!previous) {
    log(`No release before ${tag}: leaving out the cdp-kernel notes.`)
    return []
  }
  const old = await kernelPin(gh, previous)
  if (old === null) {
    log(`${previous} has no apps/web/package.json: leaving out the cdp-kernel notes.`)
    return []
  }
  const now = await currentPin()
  if (now === null) throw new Error(`${tag} has no apps/web/package.json, though ${previous} has one`)
  const kernel = await getList(gh, `repos/${KERNEL_REPO}/releases?per_page=100`, '{tag_name, draft, body}')
  return kernel
    .filter((r) => !r.draft && /^v\d+\.\d+\.\d+$/.test(r.tag_name))
    .filter((r) => compareVersions(r.tag_name, old) > 0 && compareVersions(r.tag_name, now) <= 0)
    .sort((a, b) => compareVersions(a.tag_name, b.tag_name))
}

// `items.map(f)`, a few at a time, in order.
async function mapFew(items, f, few = 8) {
  const out = []
  for (let i = 0; i < items.length; i += few) out.push(...(await Promise.all(items.slice(i, i + few).map(f))))
  return out
}

// What a release that isn't out has in the checkout in place of its page on
// GitHub and its tag.
function unpublished(tag, root) {
  const body = changelogSection(readIn(root, 'CHANGELOG.md'), tag.slice(1))
  if (!body.trim()) {
    throw new Error(`${tag} isn't out, and this checkout's CHANGELOG.md has no section for it: run this on the release branch`)
  }
  const manifest = JSON.parse(readIn(root, 'apps/web/package.json'))
  if (manifest.version !== tag.slice(1)) {
    throw new Error(`${tag} isn't out, and this checkout's apps/web/package.json is ${manifest.version}: run this on the release branch`)
  }
  return { body, pin: () => pinIn(manifest, 'in this checkout') }
}

export async function source(tag, { gh = runGh, log = console.error, root = ROOT } = {}) {
  checkTag(tag)
  let release
  try {
    const { body } = await getJson(gh, `repos/${REPO}/releases/tags/${tag}`)
    release = { body, pin: () => kernelPin(gh, tag) }
  } catch (error) {
    if (!/HTTP 404/.test(error.message)) throw error
    release = unpublished(tag, root)
  }
  const numbers = pullNumbers(release.body)
  if (numbers.length === 0) throw new Error(`no pull request links in the notes of ${tag}`)
  const pulls = (await mapFew(numbers, (n) => getJson(gh, `repos/${REPO}/pulls/${n}`))).filter((p) => p.user?.type !== 'Bot')
  if (pulls.length === 0) throw new Error(`every pull request in ${tag} is a bot's: nothing to write from`)
  const parts = [`# Ganymede ${tag}\n\n## Pull requests\n`]
  const undescribed = []
  for (const pull of pulls) {
    const changes = escapeHeadings(whatChanges(pull.body))
    if (!changes) undescribed.push(`#${pull.number}`)
    parts.push(`### Pull request #${pull.number}: ${pull.title}\n\n${changes || '(no description)'}\n`)
  }
  if (undescribed.length) {
    log(`Warning: no "What changes" section in ${undescribed.join(', ')}; the notes may miss what they did.`)
  }
  for (const kernel of await kernelNotes(gh, tag, release.pin, log)) {
    const notes = escapeHeadings((kernel.body ?? '').replace(/\r\n?/g, '\n').trim())
    parts.push(`## Release notes of cdp-kernel ${kernel.tag_name}\n\n${notes}\n`)
  }
  return `${parts.join('\n')}\n`
}

// --- checks ---

// The text outside code, the code spans, and the code that can't be read for
// sure. This is not all of Markdown: what it can't tell apart is a problem. A
// code span must close on its own line, and a code block may not open on a
// list or quote line.
function splitCode(markdown) {
  const prose = []
  const spans = []
  const unclosed = []
  // The numbers of the lines in code blocks, their fences too.
  const fenced = new Set()
  let fence = null
  for (const [number, line] of markdown.split(/\r\n?|\n/).entries()) {
    const indent = line.length - line.trimStart().length
    if (fence) {
      const run = /^ *(`{3,}|~{3,})[ \t]*$/.exec(line)?.[1]
      const closes = run && run[0] === fence.mark[0] && run.length >= fence.mark.length
      if (closes && indent >= fence.indent && indent <= 3) {
        fenced.add(number)
        fence = null
        continue
      }
      // A line indented less than the fence may end a list item, and the block
      // with it. In a list item, a closing fence may be indented past 3.
      const inItem = closes && fence.indent && indent > 3 && indent <= fence.indent + 3
      if (!inItem && (!line.trim() || indent >= fence.indent)) {
        fenced.add(number)
        continue
      }
      unclosed.push('a code block is not closed')
      fence = null
    }
    const open = /^( {0,3})(`{3,}(?=[^`]*$)|~{3,})/.exec(line)
    if (open) {
      fenced.add(number)
      fence = { indent: open[1].length, mark: open[2] }
      continue
    }
    if (/^[ \t]*(?:(?:[-+*>]|\d+[.)])[ \t]*)+(?:```[^`]*$|~~~)/.test(line)) {
      unclosed.push('a code block opens on a list or quote line')
    }
    let out = ''
    for (let i = 0; i < line.length; ) {
      if (line[i] === '\\' && i + 1 < line.length) {
        out += line.slice(i, i + 2)
        i += 2
      } else if (line[i] === '`') {
        const run = /^`+/.exec(line.slice(i))[0]
        const rest = line.slice(i + run.length)
        const end = [...rest.matchAll(/`+/g)].find((m) => m[0].length === run.length)
        if (!end) {
          unclosed.push('a code span is not closed on its line')
          out += run
          i += run.length
        } else {
          spans.push(rest.slice(0, end.index).trim())
          out += ' ` '
          i += run.length + end.index + run.length
        }
      } else out += line[i++]
    }
    prose.push(out)
  }
  if (fence) unclosed.push('a code block is not closed')
  return { prose: prose.join('\n'), spans, unclosed, fenced }
}

// `blocking` problems are never published; `unknown` names and `long` are
// warnings. `listed` holds the pull requests the notes may cite.
export function check(notes, source, listed = sourceNumbers(source)) {
  const { prose, spans, unclosed } = splitCode(notes)
  const blocking = new Set(unclosed)
  for (const [, n] of prose.matchAll(/#(\d+)/g)) {
    if (!listed.has(Number(n))) blocking.add(`#${n} is not a pull request in this release`)
  }
  // The update window drops only the numbers that end a line.
  for (const [, n] of splitCode(withoutReferences(notes)).prose.matchAll(/#(\d+)/g)) {
    if (listed.has(Number(n))) blocking.add(`#${n} is not in parentheses at the end of a line`)
  }
  if (/\b[a-z][a-z0-9+.-]*:\/\/|\bwww\.|\bmailto:/i.test(prose)) blocking.add('it has a URL')
  // `]:` is a link definition wherever it is; GitHub links GH-1 as #1.
  if (/\]\(|\]\[|\]:|(?<![A-Za-z0-9])GH-\d/i.test(prose) || /[\w.-]+\/[\w.-]+#\d/.test(prose)) blocking.add('it has a link')
  if (/<[a-z/!?]/i.test(prose)) blocking.add('it has HTML (write a placeholder such as <name> in code formatting)')
  if (/&(?:#\d+|#x[\da-f]+|[a-z][a-z\d]*);/i.test(prose)) blocking.add('it has an HTML entity (write the character itself)')
  if (/\b[0-9a-f]{40}\b/i.test(prose)) blocking.add('it has a commit SHA (GitHub links it)')
  // A table's delimiter row: its cells would split code spans.
  if (/^(?=.*-)(?=.*[|:])[ \t>|:*+-]*$/m.test(prose)) blocking.add('it has a table (use a list)')
  if (/@[A-Za-z0-9]/.test(prose)) blocking.add('it has an @mention or email address (write a package name in code formatting)')
  if (!/^## \S/m.test(prose)) blocking.add('it has no "## " heading')
  // publish finds the folded list by these, so not even in code.
  if (notes.includes(MARKER) || notes.includes(SUMMARY)) blocking.add('it has the written-notes marker or the folded list\'s summary')

  const squash = (s) => s.replace(/\s+/g, ' ')
  const flat = squash(source)
  const unknown = [...new Set(spans)].filter(
    (span) => !flat.includes(squash(span)) && !flat.includes(squash(span).replace(/\s*\([^()]*\)$/, '')),
  )
  const words = notes.split(/\s+/).filter((w) => /[\p{L}\p{N}]/u.test(w)).length
  return { blocking: [...blocking], unknown, long: words > WORD_LIMIT ? words : 0 }
}

// --- write ---

function post(url, headers, body, timeout) {
  return new Promise((resolve, reject) => {
    // Not fetch: it gives up on a response after five minutes.
    const client = url.protocol === 'http:' ? http : https
    const signal = AbortSignal.timeout(timeout)
    const fail = (error) => reject(signal.aborted ? new Error(`no answer in ${timeout / 1000} seconds`) : error)
    const request = client.request(url, { method: 'POST', headers, signal }, (response) => {
      const chunks = []
      response.on('data', (chunk) => chunks.push(chunk))
      response.on('error', fail)
      response.on('end', () => resolve({ status: response.statusCode, text: Buffer.concat(chunks).toString('utf8') }))
    })
    request.on('error', fail)
    request.end(body)
  })
}

// One chat completion, retried on a network error, 429 and 5xx.
async function complete(messages, { url, key, model, timeout, send, sleep }) {
  const redact = (text) => String(text).replaceAll(key, '[key]')
  const body = JSON.stringify({ model, messages, temperature: 0.3, max_tokens: 60000 })
  const headers = { authorization: `Bearer ${key}`, 'content-type': 'application/json' }
  for (let attempt = 1; ; attempt++) {
    let failure
    let retry = true
    try {
      const { status, text } = await send(url, headers, body, timeout)
      let data
      try {
        data = JSON.parse(text)
      } catch {}
      // OpenRouter can answer 200 with only an error, when the provider
      // fails after the headers went out.
      const code = status === 200 && data?.error && !data.choices ? Number(data.error.code) || 502 : status
      if (code === 200 && data) return data
      retry = code === 429 || code >= 500 || code === 200
      failure = `HTTP ${code}: ${data?.error?.message ?? (code === 200 ? 'the answer is not JSON' : text.slice(0, 500))}`
    } catch (error) {
      failure = error.message || error.code
    }
    if (!retry || attempt === ATTEMPTS) throw new Error(redact(`the model's API failed: ${failure}`))
    await sleep(WAITS_MS[attempt - 1])
  }
}

function answer(data, key) {
  const choice = data.choices?.[0]
  if (choice?.finish_reason !== 'stop') {
    const detail = choice?.error?.message ? `: ${choice.error.message}` : ''
    throw new Error(`the model did not finish (finish_reason ${choice?.finish_reason ?? 'missing'})${detail}`.replaceAll(key, '[key]'))
  }
  const content = choice.message?.content
  if (typeof content !== 'string' || !content.trim()) throw new Error('the model answered with no text')
  return content.trim()
}

export async function write(input, options = {}) {
  const {
    env = process.env,
    log = console.error,
    timeout = TIMEOUT_MS,
    send = post,
    sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  } = options
  const key = env.RELEASE_NOTES_API_KEY
  if (!key) throw new Error('RELEASE_NOTES_API_KEY is not set: add the repository secret of that name (docs/releasing.md)')
  const base = (env.RELEASE_NOTES_API_URL || DEFAULT_URL).replace(/\/+$/, '')
  const request = { url: new URL(`${base}/chat/completions`), key, model: env.RELEASE_NOTES_MODEL || DEFAULT_MODEL, timeout, send, sleep }
  const messages = [
    { role: 'system', content: readFileSync(PROMPT, 'utf8') },
    { role: 'user', content: input },
  ]
  const ask = async () => {
    const data = await complete(messages, request)
    const usage = data.usage ?? {}
    log(`Model ${data.model ?? request.model}: ${usage.prompt_tokens ?? '?'} input tokens, ${usage.completion_tokens ?? '?'} output tokens.`)
    return answer(data, key)
  }

  let notes = await ask()
  let found = check(notes, input)
  if (found.blocking.length || found.unknown.length) {
    const problems = [...found.blocking, ...found.unknown.map((name) => `\`${name}\` is not in the source`)]
    log(`Asking again, for: ${problems.join('; ')}`)
    messages.push(
      { role: 'assistant', content: notes },
      {
        role: 'user',
        content: `These are the problems with your notes:\n\n${problems.map((p) => `- ${p}`).join('\n')}\n\nReturn the whole corrected notes, and nothing else.`,
      },
    )
    // A first answer with only warnings is kept if the correction fails.
    try {
      const second = await ask()
      const again = check(second, input)
      if (again.blocking.length) throw new Error(`the notes can't be published: ${again.blocking.join('; ')}`)
      notes = second
      found = again
    } catch (error) {
      if (found.blocking.length) throw error
      log(`Warning: keeping the first answer, as the correction failed: ${error.message}`)
    }
  }
  for (const name of found.unknown) log(`Warning: \`${name}\` is not in the source; check it.`)
  if (found.long) log(`Warning: the notes are ${found.long} words, over ${WORD_LIMIT}.`)
  return `${notes}\n`
}

// --- check-run ---

// The notes come from this run's artifact, and any run can upload one of that
// name, so it must be a successful run of this workflow, started by hand.
export async function checkRun(id, { gh = runGh, repository = process.env.GITHUB_REPOSITORY } = {}) {
  if (!/^\d+$/.test(id ?? '')) throw new Error(`preview must be a run ID, digits only: ${JSON.stringify(id ?? '')}`)
  const run = await getJson(gh, `repos/${repository}/actions/runs/${id}`)
  // .path can end in @ref.
  const found = `${run.path?.split('@')[0]} ${run.event} ${run.conclusion}`
  if (found !== '.github/workflows/release-notes.yml workflow_dispatch success') {
    throw new Error(`run ${id} is not a successful preview of this workflow: ${found}`)
  }
}

// --- publish ---

// The notes of a preview, fit to go out as TAG's.
function checkNotes(tag, notes, input) {
  checkTag(tag)
  // The notes come from an earlier run, which may have been for another tag.
  const written = /^# Ganymede (\S+)/.exec(input)?.[1]
  if (written !== tag) throw new Error(`these notes were written for ${written ?? 'no known release'}, not ${tag}`)
  const { blocking } = check(notes, input)
  if (blocking.length) throw new Error(`the notes can't be published: ${blocking.join('; ')}`)
}

export async function publish(tag, notes, input, { gh = runGh } = {}) {
  checkNotes(tag, notes, input)
  const release = await getJson(gh, `repos/${REPO}/releases/tags/${tag}`)
  // Only the body: the name, tag and draft, prerelease and latest states stay.
  const body = JSON.stringify({ body: composeBody(release.body, notes) })
  await gh(['-X', 'PATCH', `repos/${REPO}/releases/${release.id}`, '--input', '-'], body)
}

// --- saved notes ---

// Writes a preview's notes to release-notes/TAG.md, for a release not yet
// out; returns the file's path.
export function save(tag, notes, input, { root = ROOT } = {}) {
  checkNotes(tag, notes, input)
  const path = join(root, 'release-notes', `${tag}.md`)
  mkdirSync(join(root, 'release-notes'), { recursive: true })
  writeFileSync(path, `${notes.trim()}\n`)
  return path
}

// The blocking problems of a saved file, which may have been edited since
// save wrote it. It has no source, so CHANGELOG.md says what it may cite.
export function checkSaved(name, notes, changelog) {
  const version = /^v(\d+\.\d+\.\d+)\.md$/.exec(name)?.[1]
  if (!version) return [`${name} is not named vX.Y.Z.md`]
  const section = changelogSection(changelog, version)
  if (!section.trim()) return [`CHANGELOG.md has no section for ${version}`]
  const { blocking } = check(notes, '', new Set(pullNumbers(section)))
  try {
    composeBody(section, notes)
  } catch (error) {
    blocking.push(error.message)
  }
  return blocking
}

// The release's body, as release.yml creates it.
export function page(tag, { root = ROOT } = {}) {
  checkReleaseTag(tag)
  const section = changelogSection(readIn(root, 'CHANGELOG.md'), tag.slice(1))
  if (!/[^\n]/.test(section)) {
    throw new Error(`CHANGELOG.md has no section for ${tag.slice(1)}; cut releases with scripts/release.sh`)
  }
  const notes = savedNotes(tag, root)
  return notes === null ? section : `${composeBody(section, notes)}\n`
}

// `(#12)`, `(#12, #34)`, `(cdp-kernel)` or `(#12, cdp-kernel)`.
const REFERENCE = /\((?:#\d+|cdp-kernel)(?:,[ \t]*(?:#\d+|cdp-kernel))*\)/.source
const TRAILING = new RegExp(`(?:[ \\t]+${REFERENCE})+(?=\\.?[ \\t]*$)`)

// The notes without the references that end a line, outside code blocks.
export function withoutReferences(markdown) {
  const { fenced } = splitCode(markdown)
  // Lines at the even places, their endings between.
  return markdown
    .split(/(\r\n?|\n)/)
    .map((part, i) => (i % 2 || fenced.has(i / 2) ? part : part.replace(TRAILING, '')))
    .join('')
}

// What the Mac app's update window shows (apps/apple/scripts/release-app.sh):
// the saved notes, else the apps' changelog section, else the whole
// release's.
export function update(tag, { root = ROOT } = {}) {
  checkReleaseTag(tag)
  const url = `https://github.com/${REPO}/releases/tag/${tag}`
  const notes = savedNotes(tag, root)
  if (notes !== null) return `${withoutReferences(notes).trim()}\n\n[All changes in this release](${url})\n`
  const section = (path) => changelogSection(readIn(root, path), tag.slice(1)).replace(/\n+$/, '')
  let text = section('apps/web/CHANGELOG.md')
  if (!text.trim()) text = section('CHANGELOG.md')
  return `${text || `See the [release notes](${url}).`}\n`
}

// --- command line ---

// To stderr, and to the run's summary in Actions.
function report(line) {
  console.error(line)
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${line}\n\n`)
}

const USAGE =
  'usage: release-notes.mjs source TAG | write SOURCE_FILE | check-run RUN_ID | publish TAG NOTES_FILE SOURCE_FILE | save TAG NOTES_FILE SOURCE_FILE | page TAG | update TAG'

async function main([command, ...args]) {
  const read = (path) => readFileSync(path, 'utf8')
  if (command === 'source' && args.length === 1) process.stdout.write(await source(args[0], { log: report }))
  else if (command === 'write' && args.length === 1) process.stdout.write(await write(read(args[0]), { log: report }))
  else if (command === 'check-run' && args.length === 1) await checkRun(args[0])
  else if (command === 'publish' && args.length === 3) await publish(args[0], read(args[1]), read(args[2]))
  else if (command === 'save' && args.length === 3) console.log(save(args[0], read(args[1]), read(args[2])))
  else if (command === 'page' && args.length === 1) process.stdout.write(page(args[0]))
  else if (command === 'update' && args.length === 1) process.stdout.write(update(args[0]))
  else throw new Error(USAGE)
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(`release-notes: ${error.message}`)
    process.exitCode = 1
  })
}
