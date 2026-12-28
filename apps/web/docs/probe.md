# Explore and document an API

> [!NOTE]
> **Unreleased.** Available only from a build of `main` (HEAD), not in
> the latest release.

`probe` is a small TypeScript package for working out how an HTTP API
behaves, and for keeping what you found in a notebook. It shows:

- a card for each call: what went out and what came back
- a card for each operation in an OpenAPI description
- a table of the fields that really arrived
- where a value is in a large answer

Each one is also plain text, so an agent can read it. The next cell gets
plain data.

## Import it

In the app's own TypeScript kernel (Mac, iPad and iPhone), and in the browser
kernel:

```ts no-run
import * as probe from 'npm:@ganymede-notebook/probe';
```

The app serves the package itself, so this works offline.

On a Deno kernel, import the file from GitHub:

```ts no-run
import * as probe from 'https://raw.githubusercontent.com/ganymede-notebook/ganymede/main/apps/web/packages/probe/src/mod.ts';
```

On a Node or Bun kernel, save
[`mod.ts`](https://raw.githubusercontent.com/ganymede-notebook/ganymede/main/apps/web/packages/probe/src/mod.ts)
beside the notebook as `probe.ts`:

```ts no-run
import * as probe from './probe.ts';
```

The package is not on npm yet, and it may still change.

In the app's editor, names after `probe.` complete, but it doesn't know
their types. It may underline a callback's parameter. Give it a type, such
as `(row: any) => row.name`.

## The call card

`probe.fetch` takes what `fetch` takes. It shows the method, URL, status,
time, size and body. The headers and a `curl` command are folded.

```ts no-run
const headers = { 'User-Agent': 'notebook-example' };
const res = await probe.fetch('https://api.weather.gov/alerts/active?area=OR', { headers });
res;
```

The next line has the data, whole and parsed:

```ts no-run
res.data.features.length;
```

- `res.status`, `res.ok`, `res.url`, `res.ms` and `res.bytes` are facts about
  the call. An HTTP error status is a card too, not an error.
- `res.as("curl")`, `res.as("fetch")` and `res.as("python")` give the same
  request as code.
- A plain object or array as `body` is sent as JSON. So is an object with a
  `toJSON` method, or a class instance with plain fields. A `Map`, a `Set` or
  a function is an error.
- Interrupting the kernel stops the call.

A large answer is cut on screen, and says where: 50 items at each level, 8
levels, 1,000 entries and 300 characters a string. The tree fills level by
level, so a large first field doesn't push out the ones after it. Plain text
has about 4,000 characters, and shortens its lines to fit more of them.
`res.data` is always whole.

## The endpoint card

Give `openApi` the address of an OpenAPI 3 description in JSON:

```ts no-run
const weather = await probe.openApi('https://api.weather.gov/openapi.json', { headers });
weather;
```

List its operations, or those that mention a word:

```ts no-run
jupyter.table(weather.operations('alert'));
```

Show one operation's parameters, request body, answers and the fields of its
answer. The fields of the body and of the answer are folded:

```ts no-run
weather.describe('GET /alerts/active');
```

Call it by its parameters:

```ts no-run
const forecast = await weather.call('GET /gridpoints/{wfo}/{x},{y}/forecast', {
  path: { wfo: 'PQR', x: 112, y: 103 },
});
```

`call` takes `path`, `query`, `headers`, `body` and `signal`. Before it
sends anything, it names any required parameter, header or body that is
missing. An operation's `operationId` works in place of `"GET /path"`.

A plain object as `body` goes in a type the operation lists: JSON first, then
a form, then multipart. A `content-type` header you give wins.

YAML and Swagger 2.0 descriptions are not supported.

## The field table

A description says what may arrive. `shape` shows what did: each field, its
types, how often it has a value, and an example.

```ts no-run
probe.shape(res.data.features.map((f: any) => f.properties));
```

The rows are in `.fields`, for `jupyter.table` or `jupyter.sql`.
`probe.shape(value, { depth: 5 })` goes deeper than the usual 3 levels.

## Find a value

`inspect` shows a tree that folds. Give it a word or a regular expression to
get the matching keys and values, each with its path:

```ts no-run
probe.inspect(res.data, 'flood');
```

## Hidden credentials

Outputs are saved in the notebook, and people share notebooks. So `probe`
shows `••••` in place of:

- these headers: `Authorization`, `Proxy-Authorization`, `Cookie`,
  `Set-Cookie`, `X-API-Key`, `API-Key`, and any with `token`, `secret`,
  `password`, `passwd`, `api-key`, `apikey` or `credential` in its name, or
  `auth` as a word
- a user and password in a URL
- query parameters and request body fields named `key`, `api_key`,
  `access_token`, `refresh_token`, `id_token`, `token`, `sig`, `signature`,
  `secret`, `password`, `client_secret`, `private_key`, `code` or `auth`, and
  Amazon's `X-Amz-Signature`, `X-Amz-Credential` and `X-Amz-Security-Token`
- fields of an answer named `access_token`, `refresh_token`, `id_token`,
  `token`, `client_secret`, `password`, `api_key`, `secret` or `private_key`

Case, `-` and `_` make no difference to a name, and `user[password]` is a
`password`. The names apply wherever `probe` can read them:

- the parameters of a URL, also one written inside an answer or any other text
  shown: a `name=value` after `?`, `&`, `;` or `#`. In a text, the value ends
  at a space, `&`, `#`, `"`, `<`, `>` or a backtick. So a `'` or a `;` is part
  of it, and what follows a `;` may be hidden too.
- a form you send or get back. A value you send goes to the next `&`,
  whatever is in it.
- `"name": value` in JSON, and in text that looks like it
- everything inside an object or a list with one of those names

URLs, wherever they are, and what you send use the parameter names. The rest
of an answer, and what you give `inspect` and `shape`, use the field names.

### What comes back

`probe` also remembers secrets, and hides them wherever they appear again,
such as in an answer that repeats your request. It reads each value as it
arrived, before it hides anything.

It remembers every value of 6 characters or more that your request carried
under one of those names: in a header, a cookie, the URL, a form or the body.
Under `key` or `code`, which are often ordinary words, the value must also look
like a secret.

What it finds in an answer is remembered only when it looks like a secret:
fields, URLs in text and response headers. The same goes for what you give
`inspect` and `shape`. Two things are always remembered: a cookie the answer
sets, and a text directly in a field named `password`, `client_secret`,
`access_token`, `refresh_token`, `id_token` or `private_key` of a JSON or form
answer. A JSON Schema word there, such as `string` or `required`, is not
remembered.

A value looks like a secret when it has 6 characters or more and no spaces,
and either has both a letter and a digit, or has 16 characters or more that
are not one plain word: with mixed case, a digit or a symbol. A date, an
address and a number under 16 digits don't look like one.

### Limits

- **`res.data` holds the real values.** So does `res.header(name)`. If you
  print them, the notebook saves them.
- **Your code is saved too.** Don't type a key into a cell.
- A value shorter than 6 characters is hidden only where its name is.
- So is a value from an answer that doesn't look like a secret, such as a word
  or a short number. The same goes for such a value under `key` or `code` that
  you send, and for a user name alone in a URL written inside a text.
- A credential under any other name is not hidden: a header such as `X-Key`,
  or a key that is part of a URL's path.
- A server that repeats a value in another encoding may show it.
- As with `fetch`, a redirect to another address may carry your own headers
  along, such as `X-API-Key`.
- `probe` can't read a `Blob`, bytes or a stream that you send, so it can't
  hide what is in one.
- In a URL, a form or a request body, a field named `key` or `code` is
  hidden even when it is not a credential. So is a field of an answer named
  `token`, such as one for the next page.

Ganymede will give notebooks their own secrets later
([#1319](https://github.com/ganymede-notebook/ganymede/issues/1319)). Until then, ask
for a key when the cell runs:

```ts no-run
const key = prompt('API key', '', { password: true });
```

or read an environment variable of the kernel: `process.env.API_KEY` on Node
and Bun, `Deno.env.get("API_KEY")` on Deno. The browser kernel has none.

`openApi` sends your headers to the description's own address only when
they hold no credential. If the description names a server on another
address, `call` refuses to send a credential there. If you trust that server,
say so with `base`:

```ts no-run
const api = await probe.openApi(descriptionUrl, { headers, base: 'https://api.example.com' });
```

## Browsers and connected machines

In the app, TypeScript runs in a web view, and the browser's rules apply.
Some APIs refuse requests from a web page (CORS). The call then fails, and
says so. Run the notebook on a [connected machine](apps-machines.md)
instead: a kernel there has no such rule. It needs the import for its own
kernel ([Import it](#import-it)).
