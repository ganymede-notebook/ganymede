// Tests scripts/release-notes.mjs, with a stand-in gh and a local server for
// the model: node --test scripts/release-notes.test.mjs
import assert from 'node:assert/strict'
import { execFile, spawnSync } from 'node:child_process'
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { after, test } from 'node:test'
import { promisify } from 'node:util'
import {
  MARKER,
  changelogSection,
  check,
  checkRun,
  checkSaved,
  compareVersions,
  composeBody,
  page,
  publish,
  pullNumbers,
  save,
  source,
  sourceNumbers,
  splitBody,
  update,
  whatChanges,
  withoutReferences,
  write,
} from './release-notes.mjs'

const script = join(import.meta.dirname, 'release-notes.mjs')
const link = (n, repo = 'ganymede-notebook/ganymede') => `([#${n}](https://github.com/${repo}/pull/${n}))`
const LIST = `- One (#10) ${link(11)}\n- Two ${link(12, 'tlockney/ganymede')}\n- A bump ${link(13)}`
const SOURCE = '# Ganymede v1.2.0\n\n## Pull requests\n\n### Pull request #11: One\n\nAdds `h.runs` and `runs.list` to  the\nhost.\n'
const NOTES = 'This release adds run history.\n\n## Runs\n\n- `h.runs` lists past runs. (#11)'

// --- source ---

const pull = (number, body, type = 'User') => ({ number, title: `Title ${number}`, body, user: { type } })
const manifest = (name, version) => ({
  content: Buffer.from(JSON.stringify({ devDependencies: { [name]: `^${version}` } })).toString('base64'),
})
const lines = (items) => items.map((i) => JSON.stringify(i)).join('\n')

// What `gh api` prints for each path; an Error fails, as gh does.
function repository(changed = {}) {
  return {
    'repos/ganymede-notebook/ganymede/releases/tags/v1.2.0': { id: 7, body: `${LIST}\n` },
    'repos/ganymede-notebook/ganymede/pulls/11': pull(
      11,
      'Closes #5\r\n\r\n## What changes\r\n\r\n<!-- say\r\nwhat -->\r\nAdds runs.\r\n\r\n### Pull request #99: not one\r\n\r\n## Verification\r\n\r\nchecked\r\n',
    ),
    'repos/ganymede-notebook/ganymede/pulls/12': pull(12, null),
    'repos/ganymede-notebook/ganymede/pulls/13': pull(13, '## What changes\n\nbump', 'Bot'),
    'repos/ganymede-notebook/ganymede/releases?per_page=100': lines(
      ['v1.2.0', 'main-build', 'v1.1.0', 'v1.0.9', 'v1.3.0'].map((tag_name) => ({ tag_name, draft: false })),
    ),
    'repos/ganymede-notebook/ganymede/contents/apps/web/package.json?ref=v1.1.0': manifest('@tlockney/cdp-kernel', '0.9.0'),
    'repos/ganymede-notebook/ganymede/contents/apps/web/package.json?ref=v1.2.0': manifest('@ganymede-notebook/cdp-kernel', '0.11.0'),
    'repos/ganymede-notebook/cdp-kernel/releases?per_page=100': lines(
      ['v0.12.0', 'v0.11.0', 'v0.10.0', 'v0.9.0', 'v0.8.0'].map((tag_name) => ({
        tag_name,
        draft: false,
        body: `Kernel ${tag_name}\n### Pull request #98: not one`,
      })),
    ),
    ...changed,
  }
}

function fakeGh(routes) {
  const calls = []
  const gh = async (args, input) => {
    calls.push({ args, input })
    if (args[0] === '-X') return '{}'
    const path = args[0] === '--paginate' ? args[1] : args[0]
    // Without --paginate, gh gives only a list's first page.
    if (path.includes('per_page=') && args[0] !== '--paginate') throw new Error(`not paginated: ${path}`)
    const answer = routes[path]
    if (answer === undefined) throw new Error(`gh: Not Found (HTTP 404) ${path}`)
    if (answer instanceof Error) throw answer
    return typeof answer === 'string' ? answer : JSON.stringify(answer)
  }
  return { gh, calls }
}

const input = (routes, log = () => {}) => source('v1.2.0', { gh: fakeGh(routes).gh, log })

test('a tag that is not vX.Y.Z is refused before any call', async () => {
  const { gh, calls } = fakeGh(repository())
  for (const tag of ['main-build', '1.2.0', 'v1.2', 'v1.2.0-rc.1', 'v1.2.0/../x', 'v1.2.0\n', '', undefined]) {
    await assert.rejects(source(tag, { gh }), /not a release tag/)
    await assert.rejects(publish(tag, NOTES, SOURCE, { gh }), /not a release tag/)
  }
  assert.equal(calls.length, 0)
})

test("pull request numbers come from the body's links, once each, in order", () => {
  const body = `${LIST}\n${link(11)} ${link(3, 'tlockney/ganymede-ui')} ${link(4, 'ganymede-notebook/ganymede-ui')} #14`
  assert.deepEqual(pullNumbers(body), [11, 12, 13])
  assert.deepEqual(pullNumbers(null), [])
})

test('written notes are not read for pull requests, only the folded list', () => {
  const body = composeBody(LIST, `${NOTES} ${link(55)}`)
  assert.deepEqual(pullNumbers(body), [11, 12, 13])
})

test('a release with no pull requests is an error', async () => {
  const routes = repository({ 'repos/ganymede-notebook/ganymede/releases/tags/v1.2.0': { body: 'Nothing.' } })
  await assert.rejects(input(routes), /no pull request links/)
})

test('"What changes" ends at the next section and loses HTML comments', () => {
  assert.equal(whatChanges('## Why\nx\n## What changes\n\na <!-- b\n## c --> d\n### e\nf\n## Verification\ng'), 'a  d\n### e\nf')
  assert.equal(whatChanges('## What changes\r\nlast'), 'last')
  assert.equal(whatChanges('no heading'), '')
  assert.equal(whatChanges(null), '')
})

test('the source has each pull request but the bots, and the new kernel releases', async () => {
  const text = await input(repository())
  assert.match(text, /^# Ganymede v1\.2\.0\n\n## Pull requests\n\n### Pull request #11: Title 11\n\nAdds runs\./)
  assert.match(text, /### Pull request #12: Title 12\n\n\(no description\)\n/)
  assert.doesNotMatch(text, /Title 13|bump/)
  // Numbers, not strings: 0.9.0 < 0.10.0 <= 0.11.0.
  assert.deepEqual([...text.matchAll(/^## Release notes of cdp-kernel (\S+)$/gm)].map((m) => m[1]), ['v0.10.0', 'v0.11.0'])
})

test("a description's own pull request heading is not one of the source's", async () => {
  const text = await input(repository())
  assert.ok(text.includes('\n\\### Pull request #99: not one'))
  assert.ok(text.includes('\n\\### Pull request #98: not one'))
  assert.deepEqual([...sourceNumbers(text)], [11, 12])
})

test('a previous release without the web app leaves the kernel notes out, and says so', async () => {
  const routes = repository()
  delete routes['repos/ganymede-notebook/ganymede/contents/apps/web/package.json?ref=v1.1.0']
  const said = []
  const text = await input(routes, (line) => said.push(line))
  assert.doesNotMatch(text, /cdp-kernel/)
  assert.match(said.join('\n'), /v1\.1\.0 has no apps\/web\/package\.json/)
})

test('any other API error fails', async () => {
  for (const path of [
    'repos/ganymede-notebook/ganymede/pulls/12',
    'repos/ganymede-notebook/ganymede/contents/apps/web/package.json?ref=v1.1.0',
    'repos/ganymede-notebook/cdp-kernel/releases?per_page=100',
  ]) {
    await assert.rejects(input(repository({ [path]: new Error('gh: Server Error (HTTP 500)') })), /HTTP 500/)
  }
  const routes = repository()
  delete routes['repos/ganymede-notebook/ganymede/contents/apps/web/package.json?ref=v1.2.0']
  await assert.rejects(input(routes), /v1\.2\.0 has no apps\/web/)
})

test('versions compare as numbers', () => {
  assert.ok(compareVersions('v0.10.0', '0.9.9') > 0)
  assert.ok(compareVersions('v1.0.0', 'v0.99.99') > 0)
  assert.equal(compareVersions('v1.2.3', '1.2.3'), 0)
})

test('code in a description hides neither a comment nor a heading', () => {
  const section = (text) => whatChanges(`## What changes\n\n${text}\n\n## Verification\n\nchecked`)
  for (const text of [
    'Writes `<!--` first. <!-- x --> Then more.',
    'A span `<!--\nwrapped` here -->.',
    '```md\n## Title\n<!-- kept -->\n```\nafter',
    '- a:\n\n    ~~~~\n    ~~~\n    ## Title <!--\n    ~~~~\nafter -->',
    '``a ` <!--`` b -->',
  ]) {
    assert.equal(section(text), text.replace('<!-- x -->', ''), text)
  }
  // A stray or escaped backtick is not code, and a comment can hold a fence.
  assert.equal(section('a ` b <!-- c --> d'), 'a ` b  d')
  assert.equal(section('a \\` b <!-- c --> ` d'), 'a \\` b  ` d')
  assert.equal(section('a\n<!--\n```\n## b\n-->\nc'), 'a\n\nc')
  assert.equal(whatChanges('```\n## What changes\nno\n```\n## What changes\nyes'), 'yes')
  assert.equal(whatChanges('## What changes <!-- say\nwhat -->\nyes'), 'yes')
})

test('a code block on a list or quote line is code', () => {
  for (const block of [
    '- ```sh\n  npm i\n  ```',
    '1. ~~~\n   ## Title <!-- kept -->\n   ~~~',
    '> ~~~\n> <!-- kept -->\n> ~~~',
    '- > ```\n  > x\n  > ```',
    '> - ```\n>   x\n>   ```',
    // Left open, it ends with its list item or quote.
    '- ```\n  x',
    '> ```\n> x',
  ]) {
    const body = `## What changes\n\n${block}\n\n## Verification\n\n<!-- c -->\nchecked`
    assert.equal(whatChanges(body), block, block)
  }
  // A quote goes on after its block closes.
  assert.equal(whatChanges('## What changes\n\n> ~~~\n> x\n> ~~~\n> a <!-- c -->'), '> ~~~\n> x\n> ~~~\n> a')
  assert.equal(whatChanges('1. ```sh\n   x\n   ```\n\n## What changes\n\nadds runs'), 'adds runs')
})

test('a code span ends with its paragraph, and an open fence with the text', () => {
  assert.equal(whatChanges('## What changes\n\na ` b\n\n## Verification\n\nx ` y'), 'a ` b')
  const open = '```\n## Verification\n<!-- kept -->'
  assert.equal(whatChanges(`## What changes\n\n${open}`), open)
})

test('pull requests without a "What changes" section are listed', async () => {
  const said = []
  await input(repository(), (line) => said.push(line))
  assert.deepEqual(said, ['Warning: no "What changes" section in #12; the notes may miss what they did.'])
})

test('a release of only bot pull requests is an error', async () => {
  const routes = repository({
    'repos/ganymede-notebook/ganymede/releases/tags/v1.2.0': { body: link(13) },
  })
  await assert.rejects(input(routes), /every pull request in v1\.2\.0 is a bot's/)
})

test('the first release leaves the kernel notes out, and says so', async () => {
  const routes = repository({
    'repos/ganymede-notebook/ganymede/releases?per_page=100': lines([{ tag_name: 'v1.2.0', draft: false }]),
  })
  const said = []
  assert.doesNotMatch(await input(routes, (line) => said.push(line)), /cdp-kernel/)
  assert.match(said.join('\n'), /No release before v1\.2\.0/)
})

test('a kernel pin that is not a version is an error', async () => {
  const routes = repository({
    'repos/ganymede-notebook/ganymede/contents/apps/web/package.json?ref=v1.2.0': manifest('@ganymede-notebook/cdp-kernel', '*'),
  })
  await assert.rejects(input(routes), /no cdp-kernel version in apps\/web\/package\.json at v1\.2\.0/)
})

test('draft releases are neither the previous release nor kernel notes', async () => {
  const published = (tag_name) => ({ tag_name, draft: false, body: tag_name })
  const draft = (tag_name) => ({ tag_name, draft: true, body: tag_name })
  const routes = repository({
    'repos/ganymede-notebook/ganymede/releases?per_page=100': lines([draft('v1.1.5'), published('v1.1.0')]),
    'repos/ganymede-notebook/cdp-kernel/releases?per_page=100': lines([draft('v0.10.5'), published('v0.10.0')]),
  })
  const text = await input(routes)
  assert.deepEqual([...text.matchAll(/cdp-kernel (v\S+)$/gm)].map((m) => m[1]), ['v0.10.0'])
})

test('line endings are plain in the source', async () => {
  const routes = repository({
    'repos/ganymede-notebook/cdp-kernel/releases?per_page=100': lines([
      { tag_name: 'v0.10.0', draft: false, body: 'one\r\ntwo\rthree\r\n' },
    ]),
  })
  const text = await input(routes)
  assert.ok(text.includes('one\ntwo\nthree\n'))
  assert.doesNotMatch(text, /\r/)
})

// --- checks ---

const problems = (text) => check(`## Runs\n\n${text}`, SOURCE).blocking

test('the sample notes pass the blocking checks', () => {
  const sample = readFileSync(join(import.meta.dirname, 'testdata/release-notes-sample.md'), 'utf8')
  const listed = [...sample.matchAll(/#(\d+)/g)].map((m) => `### Pull request #${m[1]}: x\n`).join('')
  assert.deepEqual(check(sample, listed).blocking, [])
})

test('what is never published', () => {
  for (const [text, problem] of [
    ['a (#12)', /#12 is not a pull request/],
    ['see https://example.com', /URL/],
    ['see www.example.com', /URL/],
    ['write mailto:someone', /URL/],
    ['[here](x)', /link/],
    ['[here][1]', /link/],
    ['[1]: /x', /link/],
    ['![a](b)', /link/],
    ['other/repo#11', /link/],
    ['- [docs]: //evil.example', /link/],
    ['> [docs]: //evil.example', /link/],
    ['1. [docs]: /x', /link/],
    ['see GH-1', /link/],
    ['_GH-1_', /link/],
    [`see ${'0a1b2c3d'.repeat(5)}.`, /commit SHA/],
    ['0A1B2C3D'.repeat(5), /commit SHA/],
    ['&commat;octocat', /HTML entity/],
    ['&#64;octocat', /HTML entity/],
    ['&#x40;octocat', /HTML entity/],
    ['| a | b |\n|---|---|\n| `x | <img> |` |', /table/],
    ['a | b\n:-- | --:', /table/],
    ['> a\n> |-', /table/],
    ['| a |\n:-:', /table/],
    ['_@octocat_', /@mention/],
    ['me@example.com', /@mention or email/],
    ['<b>bold</b>', /HTML/],
    ['</p>', /HTML/],
    ['<!-- hidden -->', /HTML/],
    ['<?\nhidden', /HTML/],
    ['x <? y ?> z', /HTML/],
    ['<https://x.invalid>', /HTML|URL/],
    ['thanks @someone', /@mention/],
    ['(@org/team)', /@mention/],
    ['```\ncode', /code block is not closed/],
    ['- a\n  ```\n<img>\n  ```', /code block is not closed/],
    ['- a\n  ```sh\n  cmd\n```\n- b (#11)', /code block is not closed/],
    ['- a\n\n  ```\n  x\n     ```\n<img>\n  ```', /code block is not closed/],
    // In a list item, the five-space fence closes the block.
    ['- a\n\n  ```\n  x\n     ```\n  <img>\n  ```', /code block is not closed/],
    ['- a ` b\r- <img> ` c', /HTML/],
    ['- ~~~\n  x\n  ~~~\n\n  <img>\n  ~~~', /list or quote line/],
    ['> ~~~\n> x', /list or quote line/],
    ['1. ```\n   x', /list or quote line/],
    // Not a fence: a backtick fence has no backtick after it.
    ['```a`b\n<img>\n```', /HTML/],
    ['a `span', /code span is not closed/],
    // A stray backtick on one line can't hide the next one's HTML.
    ['- a ` b\n- <img src=x> ` c', /HTML/],
    ['\\`<img>\\`', /HTML/],
    ['``a` <img>', /not closed/],
    [MARKER, /marker/],
    [`\`${MARKER}\``, /marker/],
    ['`<summary>All pull requests</summary>`', /folded list/],
    ['<details>', /HTML/],
  ]) {
    assert.match(problems(text).join('; '), problem, text)
  }
  assert.match(check('No heading.', SOURCE).blocking.join(), /"## " heading/)
  assert.match(check('```\n## In code\n```', SOURCE).blocking.join(), /"## " heading/)
})

test('a number that does not end a line in parentheses is never published', () => {
  const inline = (n) => `#${n} is not in parentheses at the end of a line`
  for (const [text, numbers] of [
    ['a (#11 and #12)', [11, 12]],
    ['a (PR #11)', [11]],
    ['**a (#11)**', [11]],
    ['See #11.', [11]],
    ['a (#11) and b', [11]],
  ]) {
    const found = check(`## Runs\n\n- ${text}`, '', new Set([11, 12])).blocking
    assert.deepEqual(found, numbers.map(inline), text)
  }
  // A number not in the release has that message only.
  assert.deepEqual(check('## Runs\n\nSee #99.', '', new Set([11])).blocking, ['#99 is not a pull request in this release'])
  for (const text of [
    'a (#11)',
    'a (#11).',
    'a (#11, #12)',
    'a (#11, cdp-kernel)  ',
    'a (#11) (cdp-kernel).',
    '- a\r\n  (#11)\r\n- b (#12)\r\n',
    '## Runs (#11)',
    '`#11` and `(#12) b`',
    '```\nSee #11.\n```',
  ]) {
    assert.deepEqual(check(`## Runs\n\n${text}`, '', new Set([11, 12])).blocking, [], JSON.stringify(text))
  }
})

test('publish, save and a saved file refuse an inline number, and the model is asked again', async () => {
  const bad = `${NOTES}\n\nSee #11.`
  const problem = /#11 is not in parentheses at the end of a line/
  const { gh, calls } = fakeGh({})
  await assert.rejects(publish('v1.2.0', bad, SOURCE, { gh }), problem)
  assert.equal(calls.length, 0)
  await inCheckout({}, (root) => {
    assert.throws(() => save('v1.2.0', bad, SOURCE, { root }), problem)
    assert.ok(!existsSync(join(root, 'release-notes')))
  })
  assert.match(checkSaved('v1.2.0.md', bad, CHANGELOG).join('; '), problem)
  const { run, requests } = await model([200, completion(bad)], ok)
  assert.equal(await run(), `${NOTES}\n`)
  assert.match(requests[1].body.messages[3].content, problem)
})

test('code is not read as links, HTML or mentions', () => {
  for (const text of [
    'Settings > Appearance, and a < b (#11)',
    '`npm:@ganymede-notebook/probe` and `<name>` and `https://x.invalid` and `#99`',
    '``a ` <b>``',
    '```sh\ncurl https://x.invalid <a> @b #99 `\n```',
    '- a:\n\n  ~~~\n  <p>\n\n  ~~~',
    // Only the same character, at least as many, with nothing after, closes.
    '```\n~~~\n<a>\n```',
    '````\n```\n<a>\n````',
    '```\n```sh\n<a>\n```',
    '```\n    ```\n<a>\n```',
    '``` <a> ```',
    'a\n\n---\n\n* * *\n\n- a-b: c | d',
    `\`${'0a1b2c3d'.repeat(5)}\` and 0a1b2c3d`,
    'AT&T, R & D; and `&amp; a@b.c GH-1 [x]: y`',
  ]) {
    assert.deepEqual(problems(text), [], text)
  }
})

test('a name in code that the source lacks is a warning', () => {
  const found = check('## A\n\n`h.runs` `runs.list()` `runs.list(path)` `to the host.` `h.gone` `h.gone`', SOURCE)
  assert.deepEqual(found, { blocking: [], unknown: ['h.gone'], long: 0 })
})

test('more than 700 words is a warning', () => {
  assert.equal(check(`## A\n\n${'word '.repeat(699)}`, SOURCE).long, 0)
  assert.equal(check(`## A\n\n${'word '.repeat(700)}`, SOURCE).long, 701)
})

// --- write ---

const KEY = 'sk-secret-123'
const completion = (content, finish_reason = 'stop') => ({
  model: 'served/model',
  choices: [{ finish_reason, message: { role: 'assistant', content } }],
  usage: { prompt_tokens: 100, completion_tokens: 20 },
})
const servers = []
after(() => servers.forEach((s) => s.close()))

// A server that gives `answers` in order, each [status, body], 'drop',
// 'hang', or 'cut' and 'stall', which stop partway through the answer.
async function model(...answers) {
  const requests = []
  const server = http.createServer((request, response) => {
    let body = ''
    request.on('data', (chunk) => (body += chunk))
    request.on('end', () => {
      requests.push({ url: request.url, headers: request.headers, body: JSON.parse(body) })
      const next = answers.shift() ?? [500, {}]
      if (next === 'drop') return request.socket.destroy()
      if (next === 'hang') return
      if (next === 'cut' || next === 'stall') {
        response.writeHead(200)
        return response.write('{', () => next === 'cut' && request.socket.destroy())
      }
      response.writeHead(next[0]).end(typeof next[1] === 'string' ? next[1] : JSON.stringify(next[1]))
    })
  })
  servers.push(server)
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const env = { RELEASE_NOTES_API_KEY: KEY, RELEASE_NOTES_API_URL: `http://127.0.0.1:${server.address().port}/api/v1/` }
  const said = []
  const waits = []
  const options = { env, log: (line) => said.push(line), sleep: async (ms) => waits.push(ms) }
  return { requests, env, said, waits, options, run: (more) => write(SOURCE, { ...options, ...more }) }
}

const ok = [200, completion(`\n${NOTES}\n`)]

test('one request, with the prompt, the source and the settings', async () => {
  const { run, requests, said, waits } = await model(ok)
  assert.equal(await run(), `${NOTES}\n`)
  assert.equal(requests.length, 1)
  const [{ url, headers, body }] = requests
  assert.equal(url, '/api/v1/chat/completions')
  assert.equal(headers.authorization, `Bearer ${KEY}`)
  assert.deepEqual(body, {
    model: 'deepseek/deepseek-v4.1-flash-1214',
    messages: [
      { role: 'system', content: readFileSync(join(import.meta.dirname, 'release-notes-prompt.md'), 'utf8') },
      { role: 'user', content: SOURCE },
    ],
    temperature: 0.3,
    max_tokens: 60000,
  })
  assert.deepEqual(said, ['Model served/model: 100 input tokens, 20 output tokens.'])
  assert.deepEqual(waits, [])
})

test('the model is a variable, and an empty one is unset', async () => {
  for (const [value, sent] of [['some/model', 'some/model'], ['', 'deepseek/deepseek-v4.1-flash-1214']]) {
    const { run, env, requests } = await model(ok)
    env.RELEASE_NOTES_MODEL = value
    await run()
    assert.equal(requests[0].body.model, sent)
  }
})

test('the API is OpenRouter unless a variable says otherwise', async () => {
  for (const env of [{}, { RELEASE_NOTES_API_URL: '' }]) {
    const sent = []
    const send = async (url) => {
      sent.push(url.href)
      return { status: 200, text: JSON.stringify(completion(NOTES)) }
    }
    await write(SOURCE, { env: { ...env, RELEASE_NOTES_API_KEY: KEY }, send, log: () => {} })
    assert.deepEqual(sent, ['https://openrouter.ai/api/v1/chat/completions'])
  }
})

test('a missing or empty key names the secret', async () => {
  for (const env of [{}, { RELEASE_NOTES_API_KEY: '' }]) {
    await assert.rejects(write(SOURCE, { env }), /RELEASE_NOTES_API_KEY is not set: add the repository secret/)
  }
})

test('a network error, 429 and 5xx are tried again, with a growing wait', async () => {
  for (const failure of [[500, {}], [429, {}], 'drop', [200, { error: { code: 502, message: 'gone' } }], [200, { error: { code: 'server_error' } }], [200, 'cut off']]) {
    const { run, requests, waits } = await model(failure, failure, ok)
    assert.equal(await run(), `${NOTES}\n`)
    assert.equal(requests.length, 3)
    assert.deepEqual(waits, [5_000, 30_000])
  }
  const { run, requests } = await model([503, { error: { message: 'busy' } }], [503, {}], [503, { error: { message: 'busy' } }], ok)
  await assert.rejects(run(), /HTTP 503: busy/)
  assert.equal(requests.length, 3)
})

test('an answer with choices is used, whatever error is beside them', async () => {
  const { run, requests } = await model([200, { ...completion(NOTES), error: { code: 401, message: 'no' } }])
  assert.equal(await run(), `${NOTES}\n`)
  assert.equal(requests.length, 1)
})

test('a request that takes too long is given up and tried again', async () => {
  const { run, requests } = await model('hang', ok)
  assert.equal(await run({ timeout: 200 }), `${NOTES}\n`)
  assert.equal(requests.length, 2)
})

// The test's own limit fails these if the request is left waiting.
test('an answer that stops partway is tried again', { timeout: 20_000 }, async () => {
  for (const [answer, timeout] of [['cut', undefined], ['stall', 200]]) {
    const { run, requests } = await model(answer, ok)
    assert.equal(await run({ timeout }), `${NOTES}\n`)
    assert.equal(requests.length, 2)
  }
})

test('the last failure says how long it waited', { timeout: 20_000 }, async () => {
  for (const answer of ['hang', 'stall']) {
    const { run } = await model(answer, answer, answer)
    await assert.rejects(run({ timeout: 200 }), /no answer in 0\.2 seconds/)
  }
})

test('another status fails at once, without the key', async () => {
  const { run, requests } = await model([401, { error: { code: 401, message: `bad key ${KEY}` } }], ok)
  await assert.rejects(run(), (error) => {
    assert.match(error.message, /HTTP 401: bad key \[key\]/)
    assert.ok(!error.stack.includes(KEY))
    return true
  })
  assert.equal(requests.length, 1)
})

test('an unfinished or empty answer is an error', async () => {
  for (const [data, problem] of [
    [completion(NOTES, 'length'), /finish_reason length/],
    [completion(''), /no text/],
    [completion(null), /no text/],
    [{ choices: [] }, /finish_reason missing/],
    [{ choices: [{ finish_reason: 'error', error: { message: `lost ${KEY}` } }] }, /finish_reason error\): lost \[key\]/],
  ]) {
    const { run, requests } = await model([200, data], ok)
    await assert.rejects(run(), problem)
    assert.equal(requests.length, 1)
  }
})

test('problems go back to the model once, with the first answer', async () => {
  const first = `${NOTES} (#99)\n\`h.gone\``
  const { run, requests, said } = await model([200, completion(first)], ok)
  assert.equal(await run(), `${NOTES}\n`)
  assert.equal(requests.length, 2)
  const [, , assistant, user] = requests[1].body.messages
  assert.deepEqual(assistant, { role: 'assistant', content: first })
  assert.match(user.content, /- #99 is not a pull request in this release\n- `h\.gone` is not in the source/)
  assert.match(user.content, /whole corrected notes/)
  assert.equal(said.filter((line) => line.startsWith('Model ')).length, 2)
  // The corrected answer's findings are reported, not the first's.
  assert.ok(!said.some((line) => line.startsWith('Warning:')), said.join('\n'))
})

test('a blocking problem in the second answer fails', async () => {
  const bad = [200, completion(`${NOTES} (#99)`)]
  const { run, requests } = await model(bad, bad, ok)
  await assert.rejects(run(), /can't be published: #99/)
  assert.equal(requests.length, 2)
})

test('an unknown name that stays, and a long answer, are warnings', async () => {
  const notes = `${NOTES}\n\`h.gone\` ${'word '.repeat(700)}end`
  const bad = [200, completion(notes)]
  const { run, said } = await model(bad, bad)
  assert.equal(await run(), `${notes}\n`)
  assert.ok(said.includes('Warning: `h.gone` is not in the source; check it.'))
  assert.match(said.at(-1), /words, over 700/)
})

test('a first answer with only warnings is kept when the correction fails', async () => {
  const first = `${NOTES}\n\`h.gone\``
  for (const [second, why] of [
    [[401, { error: { message: `bad ${KEY}` } }], /HTTP 401: bad \[key\]/],
    [[200, completion(NOTES, 'length')], /finish_reason length/],
    [[200, completion(`${NOTES} (#99)`)], /#99 is not a pull request/],
  ]) {
    const { run, said } = await model([200, completion(first)], second)
    assert.equal(await run(), `${first}\n`)
    const kept = said.find((line) => line.startsWith('Warning: keeping the first answer'))
    assert.match(kept, why)
    assert.ok(said.includes('Warning: `h.gone` is not in the source; check it.'))
    assert.ok(!said.join().includes(KEY))
  }
})

test('a first answer with a blocking problem is not kept', async () => {
  const { run } = await model([200, completion(`${NOTES} (#99)`)], [401, {}])
  await assert.rejects(run(), /HTTP 401/)
})

test('write prints only the notes, and puts the rest in the summary too', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'release-notes-'))
  try {
    const unknown = [200, completion(`${NOTES}\n\`h.gone\``)]
    const { env } = await model(unknown, unknown)
    const [from, summary] = [join(dir, 'source.md'), join(dir, 'summary.md')]
    writeFileSync(from, SOURCE)
    const { stdout, stderr } = await promisify(execFile)(process.execPath, [script, 'write', from], {
      env: { ...env, GITHUB_STEP_SUMMARY: summary },
    })
    assert.equal(stdout, `${NOTES}\n\`h.gone\`\n`)
    for (const text of [stderr, readFileSync(summary, 'utf8')]) {
      assert.match(text, /100 input tokens, 20 output tokens/)
      assert.match(text, /Warning: `h\.gone`/)
      assert.ok(!text.includes(KEY))
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// --- check-run ---

const RUN = 'repos/o/r/actions/runs/42'
const PREVIEW = { path: '.github/workflows/release-notes.yml', event: 'workflow_dispatch', conclusion: 'success' }
const checked = (changed, id = '42') => {
  const { gh, calls } = fakeGh({ [RUN]: { ...PREVIEW, ...changed } })
  return { calls, done: checkRun(id, { gh, repository: 'o/r' }) }
}

test('a successful preview run is accepted, with or without a ref on its path', async () => {
  for (const changed of [{}, { path: `${PREVIEW.path}@refs/heads/main` }]) {
    const { calls, done } = checked(changed)
    await done
    assert.deepEqual(calls.map((c) => c.args), [[RUN]])
  }
})

test('any other run is refused', async () => {
  for (const changed of [
    { path: '.github/workflows/ci.yml' },
    { path: '.github/workflows/ci.yml@.github/workflows/release-notes.yml' },
    { event: 'pull_request' },
    { conclusion: 'failure' },
    { conclusion: null },
  ]) {
    await assert.rejects(checked(changed).done, /run 42 is not a successful preview/, JSON.stringify(changed))
  }
})

test('a run ID that is not digits is refused before any request', async () => {
  for (const id of ['', 'abc', '42a', '-1', '42/../43', '42\n', undefined]) {
    const { gh, calls } = fakeGh({})
    await assert.rejects(checkRun(id, { gh, repository: 'o/r' }), /digits only/)
    assert.equal(calls.length, 0)
  }
})

// --- publish ---

const published = async (body, notes = NOTES) => {
  const { gh, calls } = fakeGh({ 'repos/ganymede-notebook/ganymede/releases/tags/v1.2.0': { id: 7, body } })
  await publish('v1.2.0', notes, SOURCE, { gh })
  return calls
}

test('publish changes only the body', async () => {
  const [, patch] = await published(`${LIST}\n`)
  assert.deepEqual(patch.args, ['-X', 'PATCH', 'repos/ganymede-notebook/ganymede/releases/7', '--input', '-'])
  assert.deepEqual(JSON.parse(patch.input), {
    body: `${MARKER}\n\n${NOTES}\n\n<details><summary>All pull requests</summary>\n\n${LIST}\n\n</details>`,
  })
})

test('a second run replaces the notes and keeps the list, unnested', () => {
  const first = composeBody(LIST, NOTES)
  const second = composeBody(first, '## New\n\nnotes')
  assert.equal(splitBody(second).list, LIST)
  assert.equal(second.split('<details>').length, 2)
  assert.doesNotMatch(second, /run history/)
  assert.equal(composeBody(second, NOTES), first)
  // As the web editor saves it, with text added around it.
  const edited = `Read me.\r\n\r\n${first.replaceAll('\n', '\r\n')}\r\n\r\nAnd me.`
  const again = composeBody(edited, NOTES)
  assert.ok(again.startsWith('Read me.\r\n\r\n') && again.endsWith('</details>\r\n\r\nAnd me.'))
  assert.equal(splitBody(again).list, LIST.replaceAll('\n', '\r\n'))
})

test('a title that names the marker is part of the list', () => {
  const list = `- Add the ${MARKER} marker ${link(11)}`
  assert.equal(splitBody(list).written, false)
  assert.equal(splitBody(composeBody(list, NOTES)).list, list)
})

test('a marker without its folded list is left alone', () => {
  assert.throws(() => composeBody(`${MARKER}\n\n${LIST}`, NOTES), /by hand/)
})

test('a closing tag before the folded list is not its end', () => {
  const body = `${MARKER}\n\nnotes\n</details>\n<details><summary>All pull requests</summary>\n\n${LIST}`
  assert.throws(() => splitBody(body), /by hand/)
})

test('a body over 125,000 characters, or notes with a blocking problem, are not written', async () => {
  await assert.rejects(published('x'.repeat(125_000)), /limit is 125000/)
  const { gh, calls } = fakeGh({})
  await assert.rejects(publish('v1.2.0', `${NOTES} @someone`, SOURCE, { gh }), /@mention/)
  // Notes of a preview for another tag, or with no source.
  await assert.rejects(publish('v1.2.1', NOTES, SOURCE, { gh }), /written for v1\.2\.0, not v1\.2\.1/)
  await assert.rejects(publish('v1.2.0', NOTES, '', { gh }), /no known release/)
  assert.equal(calls.length, 0)
})

// The command line, with `gh` on PATH.
test('source, check-run and publish run gh', { skip: process.platform === 'win32' }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'release-notes-gh-'))
  try {
    const [routes, sent] = [join(dir, 'routes.json'), join(dir, 'sent.json')]
    writeFileSync(routes, JSON.stringify(repository({ [RUN]: PREVIEW })))
    writeFileSync(
      join(dir, 'gh'),
      `#!/usr/bin/env node
const fs = require('node:fs')
const [, ...args] = process.argv.slice(2)
if (args[0] === '-X') fs.writeFileSync(${JSON.stringify(sent)}, fs.readFileSync(0))
else {
  const path = args[0] === '--paginate' ? args[1] : args[0]
  if (path.includes('per_page=') && args[0] !== '--paginate') { console.error('not paginated: ' + path); process.exit(1) }
  const answer = JSON.parse(fs.readFileSync(${JSON.stringify(routes)}))[path]
  if (answer === undefined) { console.error('gh: Not Found (HTTP 404)'); process.exit(1) }
  process.stdout.write(typeof answer === 'string' ? answer : JSON.stringify(answer))
}
`,
    )
    chmodSync(join(dir, 'gh'), 0o755)
    const summary = join(dir, 'summary.md')
    const run = (...args) =>
      spawnSync(process.execPath, [script, ...args], {
        encoding: 'utf8',
        env: { PATH: `${dir}${delimiter}${process.env.PATH}`, GITHUB_STEP_SUMMARY: summary, GITHUB_REPOSITORY: 'o/r' },
      })
    const made = run('source', 'v1.2.0')
    assert.equal(made.status, 0, made.stderr)
    assert.deepEqual([...sourceNumbers(made.stdout)], [11, 12])
    assert.match(readFileSync(summary, 'utf8'), /no "What changes" section in #12/)
    writeFileSync(join(dir, 'source.md'), made.stdout)
    writeFileSync(join(dir, 'notes.md'), NOTES)
    const done = run('publish', 'v1.2.0', join(dir, 'notes.md'), join(dir, 'source.md'))
    assert.equal(done.status, 0, done.stderr)
    assert.deepEqual(splitBody(JSON.parse(readFileSync(sent, 'utf8')).body).list, LIST)
    const good = run('check-run', '42')
    assert.equal(good.status, 0, good.stderr)
    assert.equal(run('check-run', '43').status, 1)
    const missing = run('source', 'v9.9.9')
    assert.equal(missing.status, 1)
    assert.match(missing.stderr, /release-notes: v9\.9\.9 isn't out, and this checkout's CHANGELOG\.md has no section/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// --- the checkout ---

const CHANGELOG = `# Changelog\n\n## [1.2.0](https://example.invalid/v1.2.0) - 2026-01-02\n\n${LIST}\n\n## [1.1.0](https://example.invalid/v1.1.0) - 2026-01-01\n\n- Old ${link(9)}\n`
const APPS = `# Changelog\n\n## [1.2.0](https://example.invalid/v1.2.0) - 2026-01-02\n\n- Apps only ${link(11)}\n\n## [1.1.0](https://example.invalid/v1.1.0) - 2026-01-01\n\n- Old\n`
const URL_120 = 'https://github.com/ganymede-notebook/ganymede/releases/tag/v1.2.0'
const WITH_REFS = 'This release adds run history. (#11)\n\n## Runs\n\n- `h.runs` lists past runs (#11, #12).\n- Plots are faster. (cdp-kernel)'

// Runs `f` with a temporary checkout holding `files` (path: text).
async function inCheckout(files, f) {
  const root = mkdtempSync(join(tmpdir(), 'release-notes-root-'))
  try {
    const all = {
      'CHANGELOG.md': CHANGELOG,
      'apps/web/CHANGELOG.md': APPS,
      'apps/web/package.json': JSON.stringify({ version: '1.2.0', dependencies: { '@ganymede-notebook/cdp-kernel': '0.11.0' } }),
      ...files,
    }
    for (const [path, text] of Object.entries(all)) {
      if (text === null) continue
      mkdirSync(join(root, path, '..'), { recursive: true })
      writeFileSync(join(root, path), text)
    }
    return await f(root)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

// A repository where v1.2.0 isn't out: no release, nothing at its tag.
function unreleased() {
  const routes = repository()
  delete routes['repos/ganymede-notebook/ganymede/releases/tags/v1.2.0']
  delete routes['repos/ganymede-notebook/ganymede/contents/apps/web/package.json?ref=v1.2.0']
  return routes
}

test("a release that isn't out is read from the checkout", async () => {
  await inCheckout({}, async (root) => {
    const { gh, calls } = fakeGh(unreleased())
    const text = await source('v1.2.0', { gh, root, log: () => {} })
    assert.deepEqual([...sourceNumbers(text)], [11, 12])
    assert.deepEqual([...text.matchAll(/^## Release notes of cdp-kernel (\S+)$/gm)].map((m) => m[1]), ['v0.10.0', 'v0.11.0'])
    assert.ok(!calls.some((c) => c.args.join(' ').includes('ref=v1.2.0')))
  })
})

test("a release that isn't out needs the release branch's checkout", async () => {
  const none = /v1\.2\.0 isn't out, and this checkout's CHANGELOG\.md has no section for it: run this on the release branch/
  await inCheckout({ 'CHANGELOG.md': '# Changelog\n\n## [1.1.0] - x\n\n- Old\n' }, async (root) => {
    await assert.rejects(source('v1.2.0', { gh: fakeGh(unreleased()).gh, root }), none)
  })
  await inCheckout({ 'apps/web/package.json': '{"version":"1.1.0"}' }, async (root) => {
    await assert.rejects(source('v1.2.0', { gh: fakeGh(unreleased()).gh, root }), /package\.json is 1\.1\.0: run this on the release branch/)
  })
  await inCheckout({ 'apps/web/package.json': '{"version":"1.2.0"}' }, async (root) => {
    await assert.rejects(source('v1.2.0', { gh: fakeGh(unreleased()).gh, root }), /no cdp-kernel version .* in this checkout/)
  })
})

test('only a 404 means the release is not out', async () => {
  const routes = repository({
    'repos/ganymede-notebook/ganymede/releases/tags/v1.2.0': new Error('gh: Server Error (HTTP 500)'),
  })
  await inCheckout({}, async (root) => {
    await assert.rejects(source('v1.2.0', { gh: fakeGh(routes).gh, root }), /HTTP 500/)
  })
})

test('a published release is read from GitHub alone, with the same calls', async () => {
  // A checkout that would be refused, were it read.
  await inCheckout({ 'CHANGELOG.md': null, 'apps/web/package.json': null }, async (root) => {
    const { gh, calls } = fakeGh(repository())
    await source('v1.2.0', { gh, root, log: () => {} })
    const base = 'repos/ganymede-notebook/ganymede'
    assert.deepEqual(
      calls.map((c) => (c.args[0] === '--paginate' ? c.args[1] : c.args[0])),
      [
        `${base}/releases/tags/v1.2.0`,
        `${base}/pulls/11`,
        `${base}/pulls/12`,
        `${base}/pulls/13`,
        `${base}/releases?per_page=100`,
        `${base}/contents/apps/web/package.json?ref=v1.1.0`,
        `${base}/contents/apps/web/package.json?ref=v1.2.0`,
        'repos/ganymede-notebook/cdp-kernel/releases?per_page=100',
      ],
    )
  })
})

test('save writes the notes, trimmed, with one final newline', async () => {
  await inCheckout({}, (root) => {
    const path = save('v1.2.0', `\n\n${NOTES}\n\n\n`, SOURCE, { root })
    assert.equal(path, join(root, 'release-notes', 'v1.2.0.md'))
    assert.equal(readFileSync(path, 'utf8'), `${NOTES}\n`)
  })
})

test('save writes nothing when it refuses', async () => {
  await inCheckout({}, (root) => {
    assert.throws(() => save('v1.2.1', NOTES, SOURCE, { root }), /written for v1\.2\.0, not v1\.2\.1/)
    assert.throws(() => save('v1.2.0-rc.1', NOTES, SOURCE, { root }), /not a release tag/)
    assert.throws(() => save('v1.2.0', NOTES, '', { root }), /no known release/)
    assert.throws(() => save('v1.2.0', `${NOTES} @someone`, SOURCE, { root }), /@mention/)
    assert.ok(!existsSync(join(root, 'release-notes')))
  })
})

test("a changelog section is the lines under the version's heading", () => {
  assert.equal(changelogSection(CHANGELOG, '1.2.0'), `\n${LIST}\n\n`)
  assert.equal(changelogSection(CHANGELOG, '1.1.0'), `\n- Old ${link(9)}\n`)
  assert.equal(changelogSection(CHANGELOG, '1.2'), '')
})

test('the page is the changelog section, under the notes when there are some', async () => {
  await inCheckout({}, (root) => assert.equal(page('v1.2.0', { root }), `\n${LIST}\n\n`))
  await inCheckout({ 'release-notes/v1.2.0.md': `${NOTES}\n` }, (root) => {
    assert.equal(page('v1.2.0', { root }), `${composeBody(LIST, NOTES)}\n`)
    assert.equal(splitBody(page('v1.2.0', { root })).list, LIST)
  })
})

test('the page needs a changelog section', async () => {
  const changelog = '## [1.2.0] - x\n\n\n## [1.1.0] - y\n\n- Old\n'
  await inCheckout({ 'CHANGELOG.md': changelog, 'release-notes/v1.3.0.md': NOTES }, (root) => {
    for (const tag of ['v1.2.0', 'v1.3.0']) {
      assert.throws(() => page(tag, { root }), /CHANGELOG\.md has no section for 1\.\d\.0; cut releases with scripts\/release\.sh/)
    }
  })
})

test('saved notes that cannot be read are an error, not absent', async () => {
  // A directory where the file would be.
  await inCheckout({ 'release-notes/v1.2.0.md/x': '' }, (root) => {
    assert.throws(() => page('v1.2.0', { root }), { code: 'EISDIR' })
    assert.throws(() => update('v1.2.0', { root }), { code: 'EISDIR' })
  })
})

test('the update window shows the notes without their references, and links the release', async () => {
  await inCheckout({ 'release-notes/v1.2.0.md': `${WITH_REFS}\n` }, (root) => {
    assert.equal(
      update('v1.2.0', { root }),
      `This release adds run history.\n\n## Runs\n\n- \`h.runs\` lists past runs.\n- Plots are faster.\n\n[All changes in this release](${URL_120})\n`,
    )
  })
})

test('without notes the update window shows the apps section, else the whole one, else a link', async () => {
  const blank = '## [1.2.0] - x\n\n   \n\n## [1.1.0] - y\n\n- Old\n'
  const empty = '## [1.2.0] - x\n\n## [1.1.0] - y\n\n- Old\n'
  const whole = `\n${LIST}\n`
  for (const [files, text] of [
    [{}, `\n- Apps only ${link(11)}\n`],
    [{ 'apps/web/CHANGELOG.md': blank }, whole],
    [{ 'apps/web/CHANGELOG.md': empty }, whole],
    [{ 'apps/web/CHANGELOG.md': empty, 'CHANGELOG.md': empty }, `See the [release notes](${URL_120}).\n`],
  ]) {
    await inCheckout(files, (root) => assert.equal(update('v1.2.0', { root }), text, JSON.stringify(files)))
  }
})

test('page and update take prereleases, and no other names', async () => {
  const changelog = '## [1.2.0-rc.1] - x\n\n- One\n'
  await inCheckout({ 'CHANGELOG.md': changelog, 'apps/web/CHANGELOG.md': changelog }, (root) => {
    assert.equal(page('v1.2.0-rc.1', { root }), '\n- One\n')
    assert.equal(update('v1.2.0-rc.1', { root }), '\n- One\n')
    for (const tag of ['main-build', '1.2.0', 'v1.2.0/../x', 'v1.2.0-a/b', 'v1.2.0\n', undefined]) {
      assert.throws(() => page(tag, { root }), /not a release tag/)
      assert.throws(() => update(tag, { root }), /not a release tag/)
    }
  })
})

test('only references that end a line are removed', () => {
  for (const [from, to] of [
    ['a (#12)', 'a'],
    ['a (#12, #34)', 'a'],
    ['a (cdp-kernel)', 'a'],
    ['a (#12, cdp-kernel)', 'a'],
    ['a (cdp-kernel, #12)', 'a'],
    ['a (#12) (cdp-kernel)', 'a'],
    ['a (#12).', 'a.'],
    ['a. (#12)', 'a.'],
    ['a (#12)  ', 'a  '],
    ['(#1) stays (#2) here', '(#1) stays (#2) here'],
    ['a (#12), and b.', 'a (#12), and b.'],
    ['a (see below)', 'a (see below)'],
    ['a (issue #12)', 'a (issue #12)'],
    ['run `f(x) (#1)`', 'run `f(x) (#1)`'],
    ['run `f (#1)` (#2)', 'run `f (#1)`'],
    ['```\na (#1)\n```\nb (#2)', '```\na (#1)\n```\nb'],
    ['- c:\n\n  ~~~sh\n  a # (#1)\n\n  b (#1)\n  ~~~\n', '- c:\n\n  ~~~sh\n  a # (#1)\n\n  b (#1)\n  ~~~\n'],
    ['a (#1)\r\nb (#1).\r\n', 'a\r\nb.\r\n'],
  ]) {
    assert.equal(withoutReferences(from), to, JSON.stringify(from))
  }
})

test('a saved file is checked against its changelog section', () => {
  const problems = (name, notes, changelog = CHANGELOG) => checkSaved(name, notes, changelog).join('; ')
  assert.equal(problems('v1.2.0.md', `${WITH_REFS}\n`), '')
  for (const name of ['1.2.0.md', 'v1.2.0.txt', 'v1.2.0-rc.1.md', 'notes.md']) {
    assert.match(problems(name, NOTES), /not named vX\.Y\.Z\.md/)
  }
  assert.match(problems('v1.3.0.md', NOTES), /no section for 1\.3\.0/)
  // #9 is in another version's section, and #10 is no link.
  for (const n of [9, 10, 99]) assert.match(problems('v1.2.0.md', `${NOTES} (#${n})`), new RegExp(`#${n} is not`))
  assert.match(problems('v1.2.0.md', `${NOTES} @someone`), /@mention/)
  assert.match(problems('v1.2.0.md', 'No heading.'), /"## " heading/)
  assert.match(problems('v1.2.0.md', `${NOTES}\n${'word '.repeat(25_000)}`), /limit is 125000/)
})

test('the saved notes in this repository are fit to publish', () => {
  const root = join(import.meta.dirname, '..')
  const dir = join(root, 'release-notes')
  if (!existsSync(dir)) return
  const changelog = readFileSync(join(root, 'CHANGELOG.md'), 'utf8')
  for (const name of readdirSync(dir).filter((n) => !n.startsWith('.'))) {
    assert.deepEqual(checkSaved(name, readFileSync(join(dir, name), 'utf8'), changelog), [], name)
  }
})

// The script runs on the checkout it is in, so a copy of it gets its own.
test('save, page and update on the command line', async () => {
  await inCheckout({ 'source.md': SOURCE, 'notes.md': `${NOTES}\n` }, (root) => {
    mkdirSync(join(root, 'scripts'))
    cpSync(script, join(root, 'scripts', 'release-notes.mjs'))
    const run = (...args) => spawnSync(process.execPath, [join(root, 'scripts', 'release-notes.mjs'), ...args], { encoding: 'utf8' })
    assert.equal(run('page', 'v1.2.0').stdout, `\n${LIST}\n\n`)
    const saved = run('save', 'v1.2.0', join(root, 'notes.md'), join(root, 'source.md'))
    assert.equal(saved.status, 0, saved.stderr)
    assert.match(saved.stdout, /release-notes[/\\]v1\.2\.0\.md\n$/)
    assert.equal(readFileSync(saved.stdout.trim(), 'utf8'), `${NOTES}\n`)
    assert.ok(run('page', 'v1.2.0').stdout.startsWith(MARKER))
    assert.match(run('update', 'v1.2.0').stdout, /- `h\.runs` lists past runs\.\n\n\[All changes/)
    const refused = run('page', 'v9.9.9')
    assert.equal(refused.status, 1)
    assert.equal(refused.stdout, '')
    assert.match(refused.stderr, /release-notes: CHANGELOG\.md has no section for 9\.9\.9/)
    assert.equal(run('update').status, 1)
  })
})

test('the command line runs through a symlinked checkout folder', async () => {
  await inCheckout({}, (root) => {
    mkdirSync(join(root, 'scripts'))
    cpSync(script, join(root, 'scripts', 'release-notes.mjs'))
    // A junction needs no privilege on Windows; elsewhere the type is ignored.
    symlinkSync(root, join(root, 'link'), 'junction')
    const run = spawnSync(process.execPath, [join(root, 'link', 'scripts', 'release-notes.mjs'), 'page', 'v1.2.0'], { encoding: 'utf8' })
    assert.equal(run.status, 0, run.stderr)
    assert.equal(run.stdout, `\n${LIST}\n\n`)
  })
})

// The release's own two calls, taken from the files that make them, so that
// each gets the text meant for it.
function callIn(path) {
  const calls = readFileSync(join(import.meta.dirname, '..', path), 'utf8')
    .split('\n')
    .filter((line) => !line.trim().startsWith('#') && /\bnode\b.*release-notes\.mjs/.test(line))
  assert.equal(calls.length, 1, `calls of release-notes.mjs in ${path}`)
  return calls[0]
}

test('release.yml gets the page and release-app.sh the update text', { skip: process.platform === 'win32' }, async () => {
  const workflow = callIn('.github/workflows/release.yml')
  const app = callIn('apps/apple/scripts/release-app.sh')
  await inCheckout({ 'release-notes/v1.2.0.md': `${WITH_REFS}\n` }, (root) => {
    mkdirSync(join(root, 'scripts'))
    cpSync(script, join(root, 'scripts', 'release-notes.mjs'))
    mkdirSync(join(root, 'apps', 'apple'), { recursive: true })
    const bash = (commands) => {
      const done = spawnSync('bash', ['-euo', 'pipefail', '-c', commands], {
        cwd: root,
        encoding: 'utf8',
        env: {
          PATH: `${dirname(process.execPath)}${delimiter}${process.env.PATH}`,
          VERSION: '1.2.0',
          RUNNER_TEMP: root,
          apple: join(root, 'apps', 'apple'),
        },
      })
      assert.equal(done.status, 0, done.stderr)
      return done.stdout
    }
    const body = bash(`${workflow}\ncat "$RUNNER_TEMP/notes.md"`)
    assert.ok(body.includes(`<details><summary>All pull requests</summary>\n\n${LIST}\n\n</details>`), body)
    const window = bash(`${app}\nprintf '%s' "$notes"`)
    assert.match(window, /lists past runs\./)
    assert.doesNotMatch(window, /<details>|#\d/)
  })
})
