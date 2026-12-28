<!-- notebook: notebooks/probe.ipynb -->

# Explore and document an API

> [!NOTE]
> **Unreleased.** Available only from a build of `main` (HEAD), not in
> the latest release.

`probe` is a small TypeScript package for working out how an HTTP API
behaves, and for keeping what you found in a notebook. It shows:

- a card for each call: what went out and what came back
- a card for each operation in an OpenAPI description, and a form to send it
- a table of the fields that really arrived
- where a value is in a large answer
- several inputs to one operation side by side
- named checks that pass or fail
- where an answer and the description disagree, and which operations you
  called

Each one is also plain text, so an agent can read it. The next cell gets
plain data.

On [the site](https://ganymede-notebook.com/docs/ganymede-ui/probe), what
each example showed when it last ran is below its code.

## Import it

In the app's own TypeScript kernel (Mac, iPad and iPhone), and in the browser
kernel:

```ts cell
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

```ts cell
const headers = { 'User-Agent': 'notebook-example' };
const res = await probe.fetch('https://api.weather.gov/alerts/active?area=OR', { headers });
res;
```

The next line has the data, whole and parsed:

```ts cell
res.data.features.length;
```

- `res.status`, `res.ok`, `res.url`, `res.ms` and `res.bytes` are facts about
  the call. An HTTP error status is a card too, not an error.
- `res.as("curl")`, `res.as("fetch")` and `res.as("python")` give the same
  request as code (below).
- A plain object or array as `body` is sent as JSON. So is an object with a
  `toJSON` method, or a class instance with plain fields. A `Map`, a `Set` or
  a function is an error.
- Interrupting the kernel stops the call.

A large answer is cut on screen, and says where: 50 items at each level, 8
levels, 1,000 entries and 300 characters a string. The tree fills level by
level, so a large first field doesn't push out the ones after it. Plain text
has about 4,000 characters, and shortens its lines to fit more of them.
`res.data` is always whole.

```ts cell
console.log(res.as('python'));
```

## The endpoint card

Give `openApi` the address of an OpenAPI 3 description in JSON:

```ts cell
const weather = await probe.openApi('https://api.weather.gov/openapi.json', { headers });
weather;
```

List its operations, or those that mention a word:

```ts cell
ganymede.table(weather.operations('alert'));
```

Show one operation's parameters, request body, answers and the fields of its
answer. The fields of the body and of the answer are folded:

```ts cell
weather.describe('GET /gridpoints/{wfo}/{x},{y}/forecast');
```

Call it by its parameters:

```ts cell
const forecast = await weather.call('GET /gridpoints/{wfo}/{x},{y}/forecast', {
  path: { wfo: 'PQR', x: 112, y: 103 },
});
forecast;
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

```ts cell
probe.shape(forecast.data.properties.periods);
```

The rows are in `.fields`, for `ganymede.table` or `ganymede.sql`.
`probe.shape(value, { depth: 5 })` goes deeper than the usual 3 levels.

## Find a value

`inspect` shows a tree that folds. Give it a word or a regular expression to
get the matching keys and values, each with its path:

```ts cell
probe.inspect(forecast.data, 'windSpeed');
```

## Try several inputs

A reference seldom says what a bad input gets. `cases` calls one operation
once for each input, one after the other, and lists what each got:

```ts cell
const tries = await weather.cases('GET /alerts/active', {
  'one state': { query: { area: 'OR' } },
  'no such state': { query: { area: 'ZZ' } },
});
tries;
```

Each takes what `call` takes. A required query parameter, header or body that
a case leaves out is left out of the request too, so you see what the API says.
A path parameter can't be left out: nothing is sent then. Cases run in the
order you write them, but names that are whole numbers, such as `'404'`, run
first, smallest first: JavaScript orders the keys of an object that way.

The table has the case, what it sent, the status and what the API says: its
error message with the first input it names, or what kind of value came back.
The rows are in `tries.rows`,
and each answer in `tries.replies`, by name. A call that gets no answer is a
row with `failed`, and the others still run. So is a case that its own `signal`
ends, such as `AbortSignal.timeout(5000)`. Interrupting the cell stops them
all.

## Check what you wrote

`check` runs named tests and shows which passed:

```ts cell
await probe.check('alerts', {
  answers: res.ok,
  'has features': () => Array.isArray(res.data.features),
  'refuses a bad state': () => tries.replies['no such state'].status === 400,
});
```

A test is a value, or a function that may be `async`. Only `true` passes, so
write `list.length > 0`, not `list.find(...)`. A function that throws fails,
with its message. A failed test is not an error: the notebook runs to its end.

`check` also publishes the outcome as a
[named result](https://ganymede-notebook.com/docs/reference#expected-results),
here `alerts`. Save what you expect in a file, such as `expected.json`:

```json
{ "results": { "alerts": { "passed": true, "failed": [] } } }
```

Then this command exits with 1 when the guide is out of date:

```sh no-run
ganymede execute weather.ipynb --expect expected.json
```

## Compare with the description

`differences` compares an answer with what the description says:

```ts cell
weather.differences(tries.replies['one state']);
```

It lists a status or a content type that the description doesn't have. In a
JSON body it lists a wrong type, a value that is not one of the choices, a
required field that is missing and a field that is not described. The same
problem in many items is one row, with a count. For an answer from
`probe.fetch`, name the operation too:
`weather.differences(res, 'GET /alerts/active')`.

A field is described when the schema or any branch of a `oneOf` or `anyOf`
describes it. It also says when an answer that claims to be JSON isn't.

It doesn't check formats, patterns, ranges or lengths, and it compares at most
64 levels and 100,000 values. It doesn't check `patternProperties`,
`if`/`then`/`else`, `dependentSchemas` or `not`: where a schema has one of
them, it doesn't list fields that aren't described.

## See what you called

```ts cell
weather.coverage('alert');
```

`coverage` lists the operations, those you called first, with the statuses
they answered. It counts the calls of `call`, `cases` and `form` on that
client that got an answer.

## Send it from a form

`form` makes a form for one operation. Type the values, press **Send** (or
Enter), and the reply's card shows below:

```ts cell
const place = weather.form('GET /points/{latitude},{longitude}', {
  path: { latitude: 45.5152, longitude: -122.6784 },
});
place;
```

<!-- view sends for a press of Send: {"type":"send","seen":0,"values":["45.5152","-122.6784",""],"body":""} -->

The next cell gets the last reply as `place.reply`, as `call` would give it.
It is `undefined` until a Send gets an answer. The second argument is what
`call` takes, and fills in the form. `signal` is not used.

There is a field for each path, query and header parameter, and for each key
that the description's security asks for: a token, a user and password
(type `user:password`) or an API key. Cookies are left out. A request body is
typed in a text box: JSON, a JSON object for a form or multipart body, or
plain text. A binary body can't be typed: use `call`. A `content-type` header
you give decides which, else the types the operation lists. A `URLSearchParams`
or form text you start with shows as a JSON object, a repeated name as a list,
and is sent as a form. Plain text for a `*/*` body goes as
`application/json` when it is a JSON object or list.

A blank field is not sent. Separate the items of a list with commas, and type
an object as JSON. A list of objects is typed as JSON too, and so is a list that
starts with an object, a list or an item with a comma in it. A parameter that the
description gives as JSON is JSON, so a text there is in quotes. A field with
more than one type, `null` aside, takes plain text. A starting text body goes
with the content type that the form names. Where a list's items have set values,
the field's description names them. Clearing a field that started with a value leaves it
out. In a form or multipart body, or an object parameter, a number with too many
digits to keep is an error: write it as a text, in quotes.

The form does not put a secret in the notebook:

- What you type goes to the kernel in a message. It is not saved with the
  widget: opened again, the fields hold only their starting values.
- A starting value that is a credential, or that has something to hide, is not
  shown. Its field says **set in the notebook**, and that value is sent while
  the field is blank. You can type another one over it, but you can't clear it.
  So is a body with a file or bytes in it.
- The answer is the card that `call` shows, with the same things hidden.

The form needs a running kernel with `ganymede.widget`, such as the app's own.
The kernel answers one Send at a time, and not while a cell runs: after 10
seconds the form says that the kernel may be busy or stopped. Without a
kernel, and on a published page, you see a table of the fields instead.

## Hidden credentials

Outputs are saved in the notebook, and people share notebooks. So `probe`
shows `••••` in place of:

- a header or query parameter that a description names as an API key. Once
  `openApi` has read the description, the name counts everywhere `probe` shows
  a header, a URL or what you send, for as long as the kernel runs. `User-Agent`
  is left out. A field of an answer with that name is not hidden for it.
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
- A credential under any other name is not hidden, such as a header `X-Key`
  that no description you opened names as a key, or a key that is part of a
  URL's path.
- A server that repeats a value in another encoding may show it.
- As with `fetch`, a redirect to another address may carry your own headers
  along, such as `X-API-Key`.
- `probe` can't read a `Blob`, bytes or a stream that you send, so it can't
  hide what is in one.
- In a URL, a form or a request body, a field named `key` or `code` is
  hidden even when it is not a credential. So is a field of an answer named
  `token`, such as one for the next page.

Ganymede will give notebooks their own secrets later
([#1319](https://github.com/ganymede-notebook/ganymede/issues/1319)). Until then, type a
key into a [form](#send-it-from-a-form), or ask for it when the cell runs:

```ts no-run
const key = prompt('API key', '', { password: true });
```

or read an environment variable of the kernel: `process.env.API_KEY` on Node
and Bun, `Deno.env.get("API_KEY")` on Deno. The browser kernel has none.

Some names under [Hidden credentials](#hidden-credentials) are built in, such
as `Authorization` or one with `token` in it. `openApi` doesn't send headers
under those to the description's own address. A header that only a description
names does go there, the first time and every time. If the description names a
server on another address, `call` refuses to send a credential there: one under
a built-in name, or under a name that this description gives its keys. A name
from another description is hidden, but not refused. If you trust that server,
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
