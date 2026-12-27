/**
 * Explore and document an HTTP API from a TypeScript notebook
 * (ganymede#1329). One file with no imports, so a notebook can import it by
 * URL (Deno) or as a file saved beside it (Node, Bun).
 *
 * Outputs are saved in notebook files that people share, so this module
 * hides credentials, in two steps that are never mixed:
 *
 * - LEARN (`learn`, `learnText`, `learnHeader`) reads a value or a text as it
 *   arrived, before anything in it is replaced, and remembers its secrets.
 * - HIDE (`hide`, and `hiddenIf` and `clean` for fields) makes what is shown:
 *   it hides by name, then by what was remembered. Hide first, then cut,
 *   escape or quote.
 *
 * Both find the credentials in a text with one function, `credentials`.
 */

/* ---------------------------------------------------------------- secrets */

const MASK = '••••';
const DISPLAY = Symbol.for('Jupyter.display');
/** Shorter values are too likely to be ordinary text to replace everywhere. */
const MIN_SECRET = 6;

/** Every secret seen, in each form it may come back in. */
const remembered = new Set<string>();

/** A name compared with `-`, `_` and case ignored. */
const plainName = (name: string) => name.toLowerCase().replace(/[-_]/g, '');

/** Query parameters, form fields and request body fields that hold a credential. */
const SECRET_PARAMS = new Set(
  [
    'key',
    'api_key',
    'apikey',
    'access_token',
    'refresh_token',
    'id_token',
    'token',
    'sig',
    'signature',
    'secret',
    'password',
    'client_secret',
    'private_key',
    'code',
    'auth',
    'X-Amz-Signature',
    'X-Amz-Credential',
    'X-Amz-Security-Token',
  ].map(plainName),
);

/** Fields of an answer that hold a credential, as a login call's answer does. */
const SECRET_FIELD_NAMES = [
  'access_token',
  'refresh_token',
  'id_token',
  'token',
  'client_secret',
  'password',
  'api_key',
  'secret',
  'private_key',
];
const SECRET_FIELDS = new Set(SECRET_FIELD_NAMES.map(plainName));

/** In an answer, a text directly in one of these is a secret whatever it looks like. */
const SURE_FIELDS = new Set(
  ['password', 'client_secret', 'access_token', 'refresh_token', 'id_token', 'private_key'].map(
    plainName,
  ),
);
/** What such a field holds when the answer describes it, and so no secret. */
const TYPE_WORDS = new Set(
  'string number integer boolean object array null password required'.split(' '),
);
/** Names that often hold no credential. */
const WEAK_NAMES = new Set(['key', 'code']);

/** The part that names the field: `password` in `user[password]`. */
const lastName = (name: string) =>
  name
    .split(/[[\].]/)
    .filter(Boolean)
    .at(-1) ?? name;

const weakName = (name: string) => WEAK_NAMES.has(plainName(lastName(name)));

function secretName(name: string, names: Set<string>): boolean {
  // `user[password]` is a password too.
  return (
    names.has(plainName(name)) || (/[[\].]/.test(name) && names.has(plainName(lastName(name))))
  );
}

function sensitiveHeader(name: string): boolean {
  const n = name.toLowerCase().replaceAll('_', '-');
  return (
    /^(authorization|proxy-authorization|cookie|set-cookie|x-api-key|api-key|apikey)$/.test(n) ||
    /token|secret|password|passwd|api-?key|credential/.test(n) ||
    n.split('-').includes('auth')
  );
}

const ENTITIES: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};
const esc = (text: string) => text.replace(/[&<>"']/g, c => ENTITIES[c]!);

function attempt<T>(run: () => T): T | undefined {
  try {
    return run();
  } catch {
    return undefined;
  }
}

/** `String(value)` for a value from anywhere: `{"toString": 1}` would throw. */
const str = (value: unknown) => attempt(() => String(value)) ?? '[object]';

/** The first `max` units of a text, without cutting a character in two. */
function start(text: string, max: number): string {
  const last = text.charCodeAt(max - 1);
  return text.slice(0, last >= 0xd800 && last < 0xdc00 ? max - 1 : max);
}

const decodePart = (text: string) => attempt(() => decodeURIComponent(text)) ?? text;
const decodeForm = (text: string) =>
  /[%+]/.test(text) ? decodePart(text.replaceAll('+', ' ')) : text;

/* ------------------------------------------- finding credentials in a text */

/** One credential in a text: where it is, and what to remember of it. */
interface Credential {
  from: number;
  to: number;
  /** What is shown in its place. */
  mask: string;
  /** The name it is under. A URL's user info has none. */
  name?: string;
  values: string[];
  /** Held by a field or a form pair itself: not nested, not a URL's parameter. */
  direct: boolean;
}

// Where a `name=value` pair or a URL's user info may start. `&amp;` needs no
// case of its own, since `;` starts a pair.
const MARK = /[?&;#]|\\u0026|(?::|^|[<"'(=])(?:\\?\/){2}/g;
const NAME_END = /[=\s&#?;'"\\<>]/g;
// `'` and `;` are part of a value: better to hide a little too much.
const VALUE_END = /[\s&#"<>`\\]/g;
const USER_END = /[\s/?#"<>`\\]/g;

/** Where what starts at `from` ends. An escaped character, such as `\/`, is part of it. */
function endOf(text: string, from: number, stops: RegExp): number {
  stops.lastIndex = from;
  for (let match; (match = stops.exec(text));) {
    if (match[0] !== '\\') return match.index;
    const next = text[match.index + 1] ?? ' ';
    if (text.startsWith('u0026', match.index + 1) || (stops === USER_END && next === '/')) {
      return match.index;
    }
    if (!/\s/.test(next)) stops.lastIndex = match.index + 2;
  }
  return text.length;
}

const JSON_END = ',:{}[] \t\r\n"';

/**
 * `"name": value` with a secret name, in JSON or text like it. A value is
 * scanned by hand: a regex for one overflows on a large string. All that is
 * in an object or array value counts.
 */
function jsonFields(text: string, names: Set<string>): Credential[] {
  const found: Credential[] = [];
  let done = 0;
  for (const match of text.matchAll(/"([^"\\\n]{1,100})"\s*:\s*/g)) {
    const name = match[1]!;
    const from = match.index + match[0].length;
    if (match.index < done || !secretName(name, names)) continue;
    const values: string[] = [];
    let end = from;
    let depth = 0;
    const direct = text[from] !== '{' && text[from] !== '[';
    do {
      const c = text[end] ?? '';
      if (c === '"') {
        const inside = ++end;
        for (; end < text.length && text[end] !== '"'; end++) if (text[end] === '\\') end++;
        const value = text.slice(inside, end);
        end++;
        // Spaces between tokens; by hand, as for the values.
        while (depth && ' \t\r\n'.includes(text[end] ?? '-')) end++;
        // A key of an object inside is not a value.
        if (!depth || text[end] !== ':') values.push(value);
      } else if (c === '{' || c === '[') {
        depth++;
        end++;
      } else if (depth && (c === '}' || c === ']')) {
        depth--;
        end++;
      } else if (depth && JSON_END.includes(c)) end++;
      else {
        const bare = end;
        while (end < text.length && !JSON_END.includes(text[end]!)) end++;
        if (end > bare) values.push(text.slice(bare, end));
      }
    } while (depth && end < text.length);
    if (end === from) continue;
    done = Math.min(end, text.length);
    found.push({ from, to: done, mask: `"${MASK}"`, name, values, direct });
  }
  return found;
}

/** A pair's value, when its name is a secret one or it is JSON with a secret field. */
function pairFound(
  text: string,
  name: string,
  from: number,
  to: number,
  names: Set<string>,
  direct: boolean,
): Credential | undefined {
  if (to <= from) return undefined;
  const value = text.slice(from, to);
  if (!secretName(name, names)) {
    const decoded = decodeForm(value);
    if (!/^\s*[[{]/.test(decoded) || !jsonFields(decoded, names).length) return undefined;
  }
  return { from, to, mask: MASK, name, values: [value], direct };
}

/**
 * The credentials in a text: the user info of its URLs and their secret
 * parameters and, with `names`, its `"name": value` fields and, with `form`,
 * its pairs as a form. One pass of each, however the text is made.
 */
function findCredentials(text: string, names: Set<string> | null, form: boolean): Credential[] {
  const found = names ? jsonFields(text, names) : [];
  const pairs: Credential[] = [];
  if (names && form) {
    let at = 0;
    // A form's value goes to the next `&`, whatever is in it.
    for (const part of text.split('&')) {
      const eq = part.indexOf('=');
      const name = decodeForm(part.slice(0, Math.max(eq, 0)));
      const end = at + part.trimEnd().length;
      const pair = eq < 0 ? undefined : pairFound(text, name, at + eq + 1, end, names, true);
      if (pair) pairs.push(pair);
      at += part.length + 1;
    }
  }
  let next = 0;
  let checked = 0;
  MARK.lastIndex = 0;
  for (let match; (match = MARK.exec(text));) {
    while (pairs[next] && pairs[next]!.to <= match.index) next++;
    // All of a form's secret value is hidden already.
    if (pairs[next] && match.index >= pairs[next]!.from) continue;
    const after = match.index + match[0].length;
    if (match[0].endsWith('/')) {
      const at = text.slice(after, endOf(text, after, USER_END)).lastIndexOf('@');
      if (at > 0) {
        const to = after + at;
        const values = [text.slice(after, to)];
        found.push({ from: after, to, mask: MASK, values, direct: false });
      }
      continue;
    }
    NAME_END.lastIndex = after;
    const stop = NAME_END.exec(text);
    if (stop?.[0] !== '=') continue;
    const from = stop.index + 1;
    const name = decodeForm(text.slice(after, stop.index));
    // Only a value that may matter is read to its end, to stay linear.
    const json = from >= checked && /^([[{]|%5b|%7b)/i.test(text.slice(from, from + 3));
    if (!json && !secretName(name, SECRET_PARAMS)) continue;
    checked = endOf(text, from, VALUE_END);
    const pair = pairFound(text, name, from, checked, SECRET_PARAMS, false);
    if (pair) {
      found.push(pair);
      MARK.lastIndex = checked;
    }
  }
  return [...found, ...pairs];
}

// One text is learnt from and then hidden, often more than once.
let last: { text: string; names: Set<string> | null; form: boolean; found: Credential[] };

/** `findCredentials`, keeping what it last found. */
function credentials(text: string, names: Set<string> | null, form: boolean): Credential[] {
  if (last?.text !== text || last.names !== names || last.form !== form) {
    last = { text, names, form, found: findCredentials(text, names, form) };
  }
  return last.found;
}

/** Whether a whole text looks like a form: `a=1&b=2`. */
const formLike = (text: string) => /^[^\s=&<>{}]+=\S*\s*$/.test(text);

/* ------------------------------------------------------------------- learn */

/**
 * Whether a value that nothing says is a secret looks like one: not a word, a
 * date, a count or an address.
 */
function looksSecret(value: string): boolean {
  if (value.length < MIN_SECRET || /\s/.test(value)) return false;
  if (/^(\d{4}-\d\d-\d\d|\d\d:\d\d)/.test(value)) return false;
  if (/^([a-z][a-z0-9+.-]*:)?\/\//i.test(value)) return false;
  if (/^-?[\d.]+$/.test(value)) return value.replace(/\D/g, '').length >= 16;
  if (/\d/.test(value) && /\p{L}/u.test(value)) return true;
  const mixed = value !== value.toLowerCase() && value !== value.toUpperCase();
  return value.length >= 16 && (mixed || /[^\p{L}]/u.test(value));
}

/**
 * Keeps a secret, and its encoded forms, to replace wherever it comes back.
 * `strong`: it is one whatever it looks like (but under `key` or `code`).
 */
function remember(value: unknown, strong: boolean, name = ''): void {
  if (!['string', 'number', 'bigint'].includes(typeof value)) return;
  const s = String(value);
  if (s.length < MIN_SECRET || s === MASK || remembered.has(s)) return;
  if ((!strong || weakName(name)) && !looksSecret(s)) return;
  const encoded = attempt(() => encodeURIComponent(s));
  const forms = [
    s,
    encoded,
    encoded?.replace(/%[0-9A-F]{2}/g, hex => hex.toLowerCase()),
    attempt(() => encodeURI(s)),
    new URLSearchParams([['', s]]).toString().slice(1),
    JSON.stringify(s).slice(1, -1),
    JSON.stringify(s).slice(1, -1).replaceAll('/', '\\/'),
    esc(s),
  ];
  for (const form of forms) if (form && form.length >= MIN_SECRET) remembered.add(form);
}

/** The value of a secret field or parameter. `request`: the call carried it. */
function rememberField(name: string, value: unknown, request: boolean, direct: boolean): void {
  const sure =
    direct &&
    typeof value === 'string' &&
    SURE_FIELDS.has(plainName(lastName(name))) &&
    !TYPE_WORDS.has(value);
  remember(value, request || sure, name);
}

/** `user:password`: both together, and the one that is the secret. */
function rememberUser(userinfo: string, strong: boolean): void {
  const colon = userinfo.indexOf(':');
  // A name alone is mostly just a name.
  if (colon < 0) return remember(userinfo, false);
  const password = userinfo.slice(colon + 1);
  remember(userinfo, strong);
  remember(password, strong);
  // A token goes in the user name: `token:@host`, `token:x-oauth-basic@host`.
  if (password === '' || password === 'x-oauth-basic') remember(userinfo.slice(0, colon), strong);
}

/** A value without what a sentence or a quoted text may have put after it. */
function trimmed(value: string): string {
  let end = value.length;
  while (end && '.,;:!?)]}\'"\\'.includes(value[end - 1]!)) end--;
  return value.slice(0, end);
}

/** LEARN from a text as it arrived. `request`: the call carried it. */
function learnText(
  text: string,
  names: Set<string> | null,
  request: boolean,
  form = formLike(text),
): void {
  for (const { name, values, direct } of credentials(text, names, form)) {
    for (const value of values) {
      if (name === undefined) {
        for (const user of [value, decodePart(value)]) rememberUser(user, request);
        continue;
      }
      for (const part of [value, trimmed(value), value.split(/\\[nrt"]/)[0]!]) {
        const unescaped = attempt(() => JSON.parse(`"${part}"`) as unknown);
        for (const made of [part, decodePart(part), decodeForm(part), unescaped]) {
          rememberField(name, made, request, direct);
        }
      }
      // JSON written into a URL or a form has its own secret fields.
      const inside = decodeForm(value);
      if (inside === text || !/^\s*[[{]/.test(inside)) continue;
      for (const field of jsonFields(inside, names ?? SECRET_PARAMS)) {
        for (const v of field.values) rememberField(field.name!, v, request, field.direct);
      }
    }
  }
}

const unquoted = (text: string) => text.replace(/^"(.*)"$/s, '$1');

/** LEARN from a header of the call, or with `request` false of its answer. */
function learnHeader(name: string, value: string, request: boolean): void {
  const all = str(value).trim();
  if (!sensitiveHeader(name)) return learnText(all, null, request);
  const lower = name.toLowerCase();
  const strong = request || lower === 'set-cookie';
  remember(all, strong);
  if (/^(proxy-)?authorization$/.test(lower)) {
    const [, scheme = '', rest = all] = /^(\S+)\s+(.+)$/s.exec(all) ?? [];
    remember(rest, strong);
    const decoded =
      scheme.toLowerCase() === 'basic'
        ? attempt(() => new TextDecoder().decode(Uint8Array.from(atob(rest), c => c.charCodeAt(0))))
        : undefined;
    // Other schemes may send `id:secret` as it is, or `token="secret"`.
    if ((decoded ?? rest).includes(':')) rememberUser(decoded ?? rest, strong);
    for (const part of rest.split(',')) {
      const eq = part.indexOf('=');
      const name = part.slice(0, Math.max(eq, 0)).trim();
      if (secretName(name, SECRET_PARAMS)) remember(unquoted(part.slice(eq + 1).trim()), strong);
    }
  } else if (/^(set-)?cookie$/.test(lower)) {
    const pairs = lower === 'cookie' ? all.split(';') : all.split(';').slice(0, 1);
    for (const pair of pairs) {
      const cookie = pair.slice(pair.indexOf('=') + 1).trim();
      // A server decodes a cookie before it repeats it.
      for (const sent of [cookie, unquoted(cookie)]) {
        remember(sent, strong);
        remember(decodePart(sent), strong);
        remember(unquoted(decodePart(sent)), strong);
      }
    }
  }
}

/**
 * LEARN from a value: what is in its secret fields, and what is written into
 * its texts. `request`: the call carried it.
 */
function learn(value: unknown, names: Set<string>, request: boolean): void {
  interface Item {
    value: unknown;
    /** The secret name it is under. */
    under?: string;
    direct: boolean;
  }
  const todo: Item[] = [{ value, direct: false }];
  // An object may be both in a secret field and outside one.
  const seen = [new Set<unknown>(), new Set<unknown>()];
  while (todo.length) {
    const { value: at, under, direct } = todo.pop()!;
    const json = asJson(at);
    if (typeof json === 'string') learnText(json, names, request);
    if (under !== undefined) rememberField(under, json, request, direct);
    if (json === null || typeof json !== 'object' || ArrayBuffer.isView(json)) continue;
    const done = seen[under === undefined ? 0 : 1]!;
    if (done.has(at)) continue;
    done.add(at);
    const { segment, count, pairs } = partsOf(json);
    for (const [key, child] of pairs(count)) {
      const named =
        (segment === 'key' || segment === 'map') &&
        typeof key === 'string' &&
        secretName(key, names);
      // The outer name counts, unless it is a weak one, or this one is sure.
      const mine =
        named &&
        (under === undefined || weakName(under) || SURE_FIELDS.has(plainName(lastName(key))));
      todo.push({ value: child, under: mine ? key : under, direct: mine });
    }
  }
}

/* -------------------------------------------------------------------- hide */

/**
 * Where a long `secret` is in `text`, overlaps too, by Knuth, Morris and
 * Pratt's search: `indexOf` can take the secret's length at every place in a
 * text that repeats itself.
 */
function* placesOf(text: string, secret: string): Generator<number> {
  const size = secret.length;
  if (size > text.length) return;
  const back = new Int32Array(size);
  const step = (matched: number, c: string) => {
    while (matched && c !== secret[matched]) matched = back[matched - 1]!;
    return c === secret[matched] ? matched + 1 : matched;
  };
  for (let i = 1; i < size; i++) back[i] = step(back[i - 1]!, secret[i]!);
  for (let i = 0, matched = 0; i < text.length; i++) {
    matched = step(matched, text[i]!);
    if (matched < size) continue;
    yield i - size + 1;
    matched = back[size - 1]!;
  }
}

/** A secret of up to this length is found by its start, a longer one by its first `HEAD`. */
const HEAD = 256;
interface Short {
  secret: string;
  /** The longest other one that this one starts with. */
  within: Short | undefined;
}
interface Index {
  size: number;
  /** In order, for a binary search. */
  short: Short[];
  /** By the hash of their first `HEAD` characters. */
  long: Map<number, string[]>;
  /** Which hashes the first `MIN_SECRET` characters of the short ones have. */
  starts: Uint8Array;
}

/** A hash of the last `size` characters, that takes one more at a time. */
class Rolling {
  value = 0;
  readonly #size: number;
  #leaving = 1;
  constructor(size: number) {
    this.#size = size;
    for (let i = 0; i < size; i++) this.#leaving = Math.imul(this.#leaving, 0x01000193);
  }
  /** Takes the character at `at`, after all those before it. */
  take(text: string, at: number): number {
    let next = Math.imul(this.value, 0x01000193) + text.charCodeAt(at);
    const out = at - this.#size;
    if (out >= 0) next -= Math.imul(text.charCodeAt(out), this.#leaving);
    return (this.value = next | 0);
  }
}

function hashOf(text: string, size: number): number {
  const hash = new Rolling(size);
  for (let i = 0; i < size; i++) hash.take(text, i);
  return hash.value;
}

const slot = (hash: number) => Math.imul(hash, 0x9e3779b1) >>> 12;

let index: Index | undefined;

/** The remembered secrets, so that a text is read once for all of them. */
function indexed(): Index {
  if (index?.size === remembered.size) return index;
  const short: Short[] = [];
  const long: Index['long'] = new Map();
  const starts = new Uint8Array(1 << 20);
  let before: Short | undefined;
  for (const secret of [...remembered].sort()) {
    if (secret.length > HEAD) {
      const hash = hashOf(secret, HEAD);
      const alike = long.get(hash);
      if (alike) alike.push(secret);
      else long.set(hash, [secret]);
      continue;
    }
    while (before && !secret.startsWith(before.secret)) before = before.within;
    const entry: Short = { secret, within: before };
    short.push(entry);
    before = entry;
    starts[slot(hashOf(secret, MIN_SECRET))] = 1;
  }
  return (index = { size: remembered.size, short, long, starts });
}

/** The longest short secret that `text` has at `at`. */
function shortAt(short: Short[], text: string, at: number): string | undefined {
  const here = text.slice(at, at + HEAD);
  let low = 0;
  let high = short.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (short[middle]!.secret <= here) low = middle + 1;
    else high = middle;
  }
  // What `here` starts with sorts before it, and starts all that is between.
  let found: Short | undefined = short[low - 1];
  while (found && !here.startsWith(found.secret)) found = found.within;
  return found?.secret;
}

/** Up to these, a long secret is compared at each place where one may start. */
const MANY_PLACES = 4096;
const MANY_CHARACTERS = 1 << 22;

type Span = [from: number, to: number, mask: string];

/** Where the remembered secrets are in a text. */
function rememberedIn(text: string): Span[] {
  const spans: Span[] = [];
  let run: Span | undefined;
  // One span for places that run into each other: a text may hold millions.
  const add = (from: number, size: number) => {
    if (run && from <= run[1]) run[1] = Math.max(run[1], from + size);
    else spans.push((run = [from, from + size, MASK]));
  };
  const { short, long, starts } = indexed();
  if (short.length) {
    const hash = new Rolling(MIN_SECRET);
    for (let at = 0; at < text.length; at++) {
      const from = at + 1 - MIN_SECRET;
      if (!starts[slot(hash.take(text, at))] || from < 0) continue;
      const found = shortAt(short, text, from);
      if (found) add(from, found.length);
    }
  }
  if (long.size && text.length > HEAD) {
    const hash = new Rolling(HEAD);
    const places = new Map<number, number[]>();
    for (let at = 0; at < text.length; at++) {
      const value = hash.take(text, at);
      if (at + 1 < HEAD || !long.has(value)) continue;
      const known = places.get(value);
      if (!known) places.set(value, [at + 1 - HEAD]);
      else if (known.length < MANY_PLACES) known.push(at + 1 - HEAD);
    }
    for (const [value, starting] of places) {
      for (const secret of long.get(value)!) {
        run = undefined;
        // Mostly a few places. A text that repeats itself may have millions.
        const few =
          starting.length < MANY_PLACES && starting.length * secret.length <= MANY_CHARACTERS;
        const found = few
          ? starting.filter(from => text.startsWith(secret, from))
          : placesOf(text, secret);
        for (const from of found) add(from, secret.length);
      }
    }
  }
  return spans;
}

/**
 * HIDE: `text` with its credentials, and every remembered secret, replaced.
 * Both are found in the text as it is, and what overlaps goes as one.
 */
function hide(text: string, names: Set<string> | null, form: boolean): string {
  const spans = credentials(text, names, form).map(({ from, to, mask }): Span => [from, to, mask]);
  for (const span of rememberedIn(text)) spans.push(span);
  if (!spans.length) return text;
  spans.sort((a, b) => a[0] - b[0]);
  let out = '';
  let done = 0;
  let [from, to, mask] = spans[0]!;
  for (const span of spans) {
    if (span[0] <= to) {
      to = Math.max(to, span[1]);
      continue;
    }
    out += text.slice(done, from) + mask;
    done = to;
    [from, to, mask] = span;
  }
  return out + text.slice(done, from) + mask + text.slice(to);
}

/** A text to show: no credentials in its URLs, no secret seen before. */
const scrub = (text: string) => hide(text, null, false);

/** A text to show that may name its secrets: an answer, a body, an error's reason. */
const hideText = (text: string, names = SECRET_FIELDS, form = formLike(text)) =>
  hide(text, names, form);

/** Whether a text body is read as a form: a login answer may be one. */
const isForm = (text: string, mime: string) => mime === FORM || formLike(text);

/** Own enumerable data, on an object that any key (`__proto__` too) is safe on. */
function put(into: object, key: string | number, value: unknown): void {
  Object.defineProperty(into, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

/** A copy of JSON data with secret fields hidden and every text scrubbed. No recursion. */
function clean(value: unknown, names: Set<string>): unknown {
  const top: unknown[] = [];
  const todo: [unknown, object, string | number][] = [[value, top, 0]];
  const copies = new Map<object, unknown>();
  while (todo.length) {
    const [from, into, key] = todo.pop()!;
    if (typeof from === 'string') put(into, key, hideText(from, names));
    else if (typeof from === 'number') {
      put(into, key, scrub(String(from)) === String(from) ? from : MASK);
    } else if (from === null || typeof from !== 'object') put(into, key, from);
    else if (ArrayBuffer.isView(from)) put(into, key, `${from.byteLength} bytes`);
    else if (copies.has(from)) put(into, key, copies.get(from));
    else {
      const copy = Array.isArray(from) ? [] : {};
      copies.set(from, copy);
      put(into, key, copy);
      const entries = Object.entries(from);
      for (const [k] of entries) put(copy, scrub(k), null);
      for (const [k, v] of entries.reverse()) {
        if (!Array.isArray(from) && secretName(k, names) && v !== null && v !== '') {
          put(copy, scrub(k), MASK);
        } else todo.push([v, copy, Array.isArray(from) ? Number(k) : scrub(k)]);
      }
    }
  }
  return top[0];
}

/* ----------------------------------------------------------------- output */

const MAX_CHILDREN = 50;
const MAX_LEVELS = 8;
const MAX_NODES = 1000;
const MAX_STRING = 300;
const MAX_TEXT = 4000;
const MAX_RAW = 20_000;
const MAX_ROWS = 200;
const MAX_IMAGE = 1024 * 1024;

const CSS = `<style>
.gm-probe{font:13px/1.5 system-ui,sans-serif;border:1px solid #8886;border-radius:8px;padding:10px 14px;max-width:860px;overflow-x:auto}
.gm-probe code,.gm-probe pre{font:12px/1.5 ui-monospace,Menlo,monospace;overflow-wrap:anywhere}
.gm-probe pre{margin:6px 0;max-height:320px;overflow:auto;white-space:pre-wrap}
.gm-probe table{border-collapse:collapse;margin:6px 0;font-size:12px}
.gm-probe td,.gm-probe th{text-align:left;padding:3px 12px 3px 0;border-top:1px solid #8883;vertical-align:top}
.gm-probe summary{cursor:pointer}.gm-probe details details,.gm-probe details div{margin-left:16px}
.gm-probe .nw{white-space:nowrap}.gm-probe img{max-width:100%}.gm-probe .m{font-weight:700}
.gm-probe .ok{color:#1d7f4f;font-weight:700}.gm-probe .bad{color:#c0392b;font-weight:700}.gm-probe .dim{opacity:.7}
</style>`;

interface Output {
  html: string;
  text: string;
}

/** A long text, cut with a line that says so. */
const cutOff = (text: string, max: number) =>
  text.length > max ? `${start(text, max)}\n… (cut)` : text;

function bundle({ html, text }: Output) {
  return {
    'text/html': `${CSS}<div class="gm-probe">${html}</div>`,
    'text/plain': cutOff(text, MAX_TEXT),
  };
}

/** Something to show under a cell. It holds nothing a `console.log` could print. */
export class Card {
  readonly #render: () => Output;
  constructor(render: () => Output) {
    this.#render = render;
  }
  [DISPLAY]() {
    return bundle(this.#render());
  }
}

/** `text`, already scrubbed, cut to `max` characters. */
const cut = (text: string, max = MAX_STRING) =>
  text.length > max ? `${start(text, max)}… (${text.length} characters)` : text;

/** Any text to be shown: scrubbed, then cut. */
const show = (value: unknown, max = MAX_STRING) => cut(scrub(str(value)), max);

const plural = (n: number, word: string) =>
  `${n} ${n === 1 ? word : word === 'entry' ? 'entries' : `${word}s`}`;

function size(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

/** A text on one line. Split, since `\s*\n` as a regex is slow on a long run of spaces. */
const oneLine = (text: string) =>
  text
    .split('\n')
    .map(line => line.trim())
    .filter(Boolean)
    .join(' ');

/** A table of already scrubbed cells, at most `MAX_ROWS` of them. */
function table(head: string[], rows: string[][]): Output {
  const shown = rows.slice(0, MAX_ROWS);
  const left = rows.length - shown.length;
  const more = left ? `and ${left} more` : '';
  // "14 of 14" on two lines is hard to read.
  const whole = head.indexOf('Has a value');
  const row = (cells: string[], tag: string) =>
    `<tr>${cells.map((c, i) => `<${tag}${i === whole ? ' class="nw"' : ''}>${esc(c)}</${tag}>`).join('')}</tr>`;
  return {
    html:
      `<table>${row(head, 'th')}${shown.map(r => row(r, 'td')).join('')}</table>` +
      (more ? `<div class="dim">${more}</div>` : ''),
    // A cell is one line of the plain text.
    text:
      [head, ...shown].map(r => r.map(c => oneLine(c)).join(' | ')).join('\n') +
      (more ? `\n${more}` : ''),
  };
}

const fold = (title: string, html: string) =>
  `<details><summary>${esc(title)}</summary>${html}</details>`;

/* ----------------------------------------------------------------- values */

type Segment = 'index' | 'key' | 'map' | 'set';

interface Child {
  segment: Segment;
  key: unknown;
  value: unknown;
}

type Look =
  | { leaf: string; match: string }
  | { type: string; count: number; summary: string; children: (max: number) => Child[] };

/** The value of a field hidden by its name. */
const HIDDEN = Symbol('hidden');

const tag = (value: unknown) => Object.prototype.toString.call(value).slice(8, -1);

function leaf(shown: string, match = shown): Look {
  return { leaf: shown, match };
}

function branch(type: string, count: number, word: string, children: (max: number) => Child[]) {
  return { type, count, summary: `${type}, ${plural(count, word)}`, children };
}

const hiddenIf = (key: unknown, value: unknown) =>
  typeof key === 'string' && secretName(key, SECRET_FIELDS) && value != null && value !== ''
    ? HIDDEN
    : value;

/**
 * What a value is walked as, by `learn` and `look` alike: a Reply's data, or
 * what `toJSON` gives.
 */
function asJson(value: unknown): unknown {
  if (value instanceof Reply) return value.data;
  if (typeof value !== 'object' || value === null) return value;
  const json = attempt(() => {
    const { toJSON } = value as { toJSON?: unknown };
    return typeof toJSON === 'function' ? (toJSON.call(value) as unknown) : undefined;
  });
  return json === undefined ? value : json;
}

/** The parts of an object, for `learn` and `look` alike. */
function partsOf(value: object): {
  type: string;
  word: string;
  segment: Segment;
  count: number;
  pairs: (max: number) => [unknown, unknown][];
} {
  if (Array.isArray(value)) {
    const pairs = (max: number) =>
      value.slice(0, max).map((v, i): [unknown, unknown] => [i, v as unknown]);
    return { type: 'array', word: 'item', segment: 'index', count: value.length, pairs };
  }
  const kind = tag(value);
  if (kind === 'Map') {
    const map = value as Map<unknown, unknown>;
    const pairs = (max: number) => [...map].slice(0, max);
    return { type: 'Map', word: 'entry', segment: 'map', count: map.size, pairs };
  }
  if (kind === 'Set') {
    const set = value as Set<unknown>;
    const pairs = (max: number) => [...set].slice(0, max).map((v, i): [unknown, unknown] => [i, v]);
    return { type: 'Set', word: 'item', segment: 'set', count: set.size, pairs };
  }
  const object = value as Record<string, unknown>;
  const keys = Object.keys(object);
  if (kind === 'Error') keys.unshift('name', 'message');
  const pairs = (max: number) =>
    keys.slice(0, max).map((key): [unknown, unknown] => {
      try {
        return [key, object[key]];
      } catch {
        // A getter's error is not worth showing, and may hold anything.
        return [key, '[throws]'];
      }
    });
  return { type: 'object', word: 'key', segment: 'key', count: keys.length, pairs };
}

/** How one value shows: as text, or as something with children. */
function look(value: unknown): Look {
  // As `JSON.stringify` shows it: a text answer by its content type.
  if (value instanceof Reply) {
    const data = value.data as unknown;
    return look(typeof data === 'string' ? value.toJSON().data : data);
  }
  if (value === HIDDEN) return leaf(MASK);
  if (typeof value === 'string') {
    const text = hideText(value);
    return leaf(JSON.stringify(cut(text)), text);
  }
  if (typeof value === 'function') return leaf(`[function ${show(value.name || 'anonymous')}]`);
  if (value === null || typeof value !== 'object') {
    const suffix = typeof value === 'bigint' ? 'n' : '';
    const text = String(value);
    return leaf(scrub(text) === text ? text + suffix : MASK);
  }
  const kind = tag(value);
  if (kind === 'Date') {
    const date = value as Date;
    return leaf(Number.isNaN(date.getTime()) ? 'Invalid Date' : date.toISOString());
  }
  if (kind === 'RegExp') return leaf(show(value));
  if (ArrayBuffer.isView(value) || kind === 'ArrayBuffer') {
    return leaf(`${(value as ArrayBuffer).byteLength} bytes`);
  }
  const json = asJson(value);
  if (json !== value) return look(json);
  const { type, word, segment, count, pairs } = partsOf(value);
  const named = segment === 'key' || segment === 'map';
  return branch(type, count, word, max =>
    pairs(max).map(([key, v]) => ({ segment, key, value: named ? hiddenIf(key, v) : v })),
  );
}

/** A key as it shows. */
const keyText = (key: unknown) =>
  typeof key === 'string' ? show(key) : typeof key === 'object' ? '[object]' : show(key);

/** The JavaScript path of a child of `path`. */
function join(path: string, { segment, key }: Child): string {
  if (segment === 'index') return `${path}[${key as number}]`;
  if (segment === 'set') return `[...${path || 'value'}][${key as number}]`;
  const name = keyText(key);
  if (segment === 'map') return `${path ? `${path}.` : ''}get(${JSON.stringify(name)})`;
  if (!/^[A-Za-z_$][\w$]*$/.test(name)) return `${path}[${JSON.stringify(name)}]`;
  return path ? `${path}.${name}` : name;
}

/** One entry of a tree, and those below it that there is room for. */
interface Shown {
  value: unknown;
  label: string;
  depth: number;
  look: Look;
  above: Shown | undefined;
  /** Shown in place of the value, when it is not opened. */
  note: string;
  /** The most characters its line of plain text may have. */
  width: number;
  below: Shown[];
  /** How many of its children are not shown. */
  more: number;
}

function entry(value: unknown, label: string, above?: Shown): Shown {
  const depth = above ? above.depth + 1 : 0;
  return {
    value,
    label,
    depth,
    look: look(value),
    above,
    note: '',
    width: Infinity,
    below: [],
    more: 0,
  };
}

function lineOf({ depth, label, look: node, note, width }: Shown): string {
  const text = `${'  '.repeat(depth)}${label}: ${note || ('leaf' in node ? node.leaf : node.summary)}`;
  return text.length > width ? `${start(text, width - 1)}…` : text;
}

/**
 * The entries to show, chosen level by level, so that a large value doesn't
 * push out what comes after it. `budget` counts entries, or with `byText`
 * characters of plain text, where lines are shortened to fit more of them.
 */
function grow(value: unknown, name: string, budget: number, byText: boolean): Shown {
  const root = entry(value, name);
  const cost = (at: Shown) => (byText ? lineOf(at).length + 1 + moreRoom(at) : 1);
  let left = budget - cost(root);
  const queue = [root];
  for (const at of queue) {
    const node = at.look;
    if ('leaf' in node) continue;
    for (let up = at.above; up; up = up.above) if (up.value === at.value) at.note = '[circular]';
    if (at.note) continue;
    if (at.depth >= MAX_LEVELS && node.count) {
      at.note = `${node.summary} (cut at this level)`;
      continue;
    }
    const children = node
      .children(Math.max(0, Math.min(MAX_CHILDREN, left)))
      .map(child => entry(child.value, keyText(child.key), at));
    const costs = children.map(cost);
    // An equal share each, when they don't all fit as they are.
    const share =
      byText && children.length && costs.reduce((a, b) => a + b, 0) > left
        ? Math.max(30, Math.floor(left / children.length) - 1 - moreRoom(children[0]!))
        : Infinity;
    for (const [i, child] of children.entries()) {
      const spent = Math.min(costs[i]!, share + 1 + (byText ? moreRoom(child) : 0));
      if (spent > left) break;
      left -= spent;
      child.width = share;
      at.below.push(child);
      queue.push(child);
    }
    at.more = node.count - at.below.length;
    // Its "… more" line is not needed.
    if (byText && !at.more) left += moreRoom(at);
  }
  return root;
}

const moreText = (at: Shown) => `… ${at.more} more`;

/** Room kept in the plain text for an entry's "… more" line. */
const moreRoom = ({ depth, look: node }: Shown) =>
  'count' in node && node.count ? 2 * (depth + 1) + 14 : 0;

function textOf(at: Shown, lines: string[]): string[] {
  lines.push(lineOf(at));
  for (const child of at.below) textOf(child, lines);
  if (at.more) lines.push(`${'  '.repeat(at.depth + 1)}${moreText(at)}`);
  return lines;
}

// No deeper than `MAX_LEVELS`.
function htmlOf(at: Shown): string {
  const node = at.look;
  if ('leaf' in node || at.note) {
    return `<div><code>${esc(`${at.label}: ${at.note || (node as { leaf: string }).leaf}`)}</code></div>`;
  }
  const inside =
    at.below.map(htmlOf).join('') + (at.more ? `<div class="dim">${moreText(at)}</div>` : '');
  const open = at.depth === 0 ? ' open' : '';
  return `<details${open}><summary><code>${esc(at.label)}</code> <span class="dim">${esc(node.summary)}</span></summary>${inside}</details>`;
}

/** A folding tree of `value`, within the limits on children, levels and size. */
function tree(value: unknown, name: string, room = MAX_TEXT): Output {
  return {
    html: htmlOf(grow(value, name, MAX_NODES, false)),
    text: textOf(grow(value, name, room, true), []).join('\n'),
  };
}

/** Matching keys and leaf values as rows of path and value. */
function search(value: unknown, find: string | RegExp): Output {
  let matches: (text: string) => boolean;
  if (typeof find === 'string') {
    const wanted = find.toLowerCase();
    matches = text => text.toLowerCase().includes(wanted);
  } else {
    // `g` and `y` make `test` start where the last one ended.
    const pattern = new RegExp(find.source, find.flags.replace(/[gy]/g, ''));
    matches = text => pattern.test(text);
  }
  const rows: string[][] = [];
  let found = 0;
  const seen = new Set<unknown>();
  const todo: { value: unknown; path: string; named: boolean }[] = [
    { value, path: '', named: false },
  ];
  while (todo.length) {
    const at = todo.pop()!;
    const node = look(at.value);
    if (at.named || ('leaf' in node && matches(node.match))) {
      found++;
      if (rows.length < MAX_ROWS) {
        rows.push([cut(at.path || '(value)'), 'leaf' in node ? node.leaf : node.summary]);
      }
    }
    if ('leaf' in node || seen.has(at.value)) continue;
    seen.add(at.value);
    const children = node.children(Infinity);
    for (let i = children.length - 1; i >= 0; i--) {
      const child = children[i]!;
      const named =
        (child.segment === 'key' || child.segment === 'map') && matches(keyText(child.key));
      todo.push({ value: child.value, path: join(at.path, child), named });
    }
  }
  const title = found === 1 ? '1 match' : `${found} matches`;
  const out = table(['Path', 'Value'], rows);
  const more = found > rows.length ? `and ${found - rows.length} more` : '';
  // Plain text for an agent: one path per line.
  const lines = rows.map(([path, shown]) => `${path}: ${shown}`);
  return {
    html: `<div class="dim">${title}</div>${out.html}${more ? `<div class="dim">${more}</div>` : ''}`,
    text: [title, ...lines, ...(more ? [more] : [])].join('\n'),
  };
}

/**
 * A folding tree of any value, or with `find` (part of a text, any case, or a
 * RegExp) the matching keys and values with their paths.
 */
export function inspect(value: unknown, find?: string | RegExp): Card {
  return new Card(() => {
    learn(value, SECRET_FIELDS, false);
    if (find !== undefined) return search(value, find);
    const node = look(value);
    const summary = 'leaf' in node ? node.leaf : node.summary;
    const out = tree(value, 'value');
    return { html: `<div class="dim">${esc(summary)}</div>${out.html}`, text: out.text };
  });
}

/* ------------------------------------------------------------------ shape */

export interface Field {
  field: string;
  types: string;
  present: number;
  of: number;
  example: string;
}

const isRecord = (value: unknown): value is Record<string, unknown> => tag(value) === 'Object';

function typeOf(value: unknown): string {
  if (value === null || value === undefined) return 'null';
  if (Array.isArray(value)) return 'array';
  if (typeof value === 'number') return Number.isInteger(value) ? 'integer' : 'number';
  if (typeof value === 'object') return tag(value) === 'Object' ? 'object' : tag(value);
  return typeof value;
}

function fieldsOf(value: unknown, depth: number): Field[] {
  const fields: Field[] = [];
  // Where each object was first seen, so a cycle is walked once.
  const levels = new Map<object, number>();
  const walk = (items: unknown[], prefix: string, level: number) => {
    const objects = items.filter(
      (v): v is Record<string, unknown> => isRecord(v) && (levels.get(v) ?? level) === level,
    );
    for (const object of objects) levels.set(object, level);
    for (const key of new Set(objects.flatMap(o => Object.keys(o)))) {
      const values = objects.filter(o => Object.hasOwn(o, key)).map(o => o[key]);
      const full = values.filter(v => v !== null && v !== undefined);
      const hidden = secretName(key, SECRET_FIELDS);
      const types = new Set(values.map(typeOf));
      if (types.has('number')) types.delete('integer');
      const first = full.find(v => typeof v !== 'object' && typeof v !== 'function');
      let example = '';
      if (hidden && full.length) example = MASK;
      else if (typeof first === 'string') example = JSON.stringify(hideText(first));
      else if (first !== undefined) example = scrub(str(first));
      const field = join(prefix, { segment: 'key', key, value: undefined });
      fields.push({
        field,
        types: [...types].join(' or '),
        present: full.length,
        of: objects.length,
        example: start(example, 60),
      });
      if (hidden || level >= depth) continue;
      walk(full, field, level + 1);
      walk(full.filter(Array.isArray).flat(), `${field}[]`, level + 1);
    }
  };
  walk(Array.isArray(value) ? value.flat() : [value], '', 1);
  return fields;
}

/** The fields that are really in a value: see `shape`. */
export class Shape {
  readonly fields: Field[];
  constructor(fields: Field[]) {
    this.fields = fields;
  }
  [DISPLAY]() {
    const rows = this.fields.map(f => [
      show(f.field),
      f.types,
      `${f.present} of ${f.of}`,
      scrub(f.example),
    ]);
    return bundle(table(['Field', 'Types', 'Has a value', 'Example'], rows));
  }
}

/** The fields of a value (an array is taken as rows), `depth` levels down. */
export function shape(value: unknown, { depth = 3 }: { depth?: number } = {}): Shape {
  const data = value instanceof Reply ? value.data : value;
  learn(data, SECRET_FIELDS, false);
  return new Shape(fieldsOf(data, Math.min(Math.max(depth, 1), 32)));
}

/* ------------------------------------------------------------------ fetch */

export type Init = Omit<RequestInit, 'body'> & { body?: unknown };

type BodyKind = 'json' | 'text' | 'multipart' | 'binary';

export interface Sent {
  method: string;
  url: string;
  headers: Record<string, string>;
  body?: unknown;
}

interface Answer {
  sent: Sent;
  kind: BodyKind | undefined;
  data: unknown;
  status: number;
  statusText: string;
  url: string;
  redirected: boolean;
  headers: Headers;
  ms: number;
  bytes: number;
}

const hideHeader = (name: string, value: string) => (sensitiveHeader(name) ? MASK : scrub(value));

function headerObject(headers: Headers): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, value] of headers) put(out, scrub(name), hideHeader(name, value));
  return out;
}

const shellQuote = (text: string) => `'${text.replaceAll("'", `'\\''`)}'`;

function python(value: unknown): string {
  if (value === null || value === undefined) return 'None';
  if (value === true) return 'True';
  if (value === false) return 'False';
  if (Array.isArray(value)) return `[${value.map(python).join(', ')}]`;
  if (typeof value === 'object') {
    const entries = Object.entries(value).map(([k, v]) => `${JSON.stringify(k)}: ${python(v)}`);
    return `{${entries.join(', ')}}`;
  }
  return JSON.stringify(value);
}

function asCode(kind: 'curl' | 'fetch' | 'python', sent: Sent, bodyKind?: BodyKind): string {
  const method = scrub(sent.method);
  const url = scrub(sent.url);
  let headers = Object.entries(sent.headers).map(([k, v]) => [scrub(k), scrub(v)] as const);
  // Each tool writes its own boundary.
  if (bodyKind === 'multipart') headers = headers.filter(([k]) => k !== 'content-type');
  const body = bodyKind === undefined ? undefined : clean(sent.body, SECRET_PARAMS);
  const form = bodyKind === 'multipart' ? Object.entries(body as object) : [];
  const formValues = form.flatMap(([k, v]) => [v].flat().map(x => [k, String(x)] as const));
  const file = (value: string) => /^file, \d+ bytes$/.test(value);
  if (kind === 'curl') {
    const flag =
      method === 'HEAD' ? ' --head' : method === 'GET' && !bodyKind ? '' : ` -X ${method}`;
    // Without it curl reads brackets and braces as a pattern.
    const globoff = /[[\]{}]/.test(url) ? ' --globoff' : '';
    const lines = [`curl${globoff}${flag} ${shellQuote(url)}`];
    for (const [k, v] of headers) lines.push(`-H ${shellQuote(`${k}: ${v}`)}`);
    if (bodyKind === 'json') lines.push(`--data-raw ${shellQuote(JSON.stringify(body))}`);
    if (bodyKind === 'text') lines.push(`--data-raw ${shellQuote(String(body))}`);
    if (bodyKind === 'binary') lines.push('--data-binary @FILE');
    for (const [k, v] of formValues) {
      lines.push(
        file(v) ? `-F ${shellQuote(`${k}=@FILE`)}` : `--form-string ${shellQuote(`${k}=${v}`)}`,
      );
    }
    return lines.join(' \\\n  ');
  }
  const object = Object.fromEntries(headers);
  if (kind === 'python') {
    const args = [JSON.stringify(method), JSON.stringify(url), `headers=${python(object)}`];
    if (bodyKind === 'json') args.push(`json=${python(body)}`);
    if (bodyKind === 'text') args.push(`data=${python(body)}.encode()`);
    if (bodyKind === 'binary') args.push('data=open("FILE", "rb")');
    if (bodyKind === 'multipart') {
      const fields = formValues.map(([k, v]) =>
        file(v)
          ? `(${JSON.stringify(k)}, open("FILE", "rb"))`
          : `(${JSON.stringify(k)}, (None, ${JSON.stringify(v)}))`,
      );
      args.push(`files=[${fields.join(', ')}]`);
    }
    return `import requests\n\nr = requests.request(\n    ${args.join(',\n    ')},\n)\nr.text`;
  }
  const options = [`method: ${JSON.stringify(method)}`, `headers: ${JSON.stringify(object)}`];
  if (bodyKind === 'json') options.push(`body: JSON.stringify(${JSON.stringify(body)})`);
  if (bodyKind === 'text') options.push(`body: ${JSON.stringify(body)}`);
  if (bodyKind === 'binary') options.push('body: file');
  let before = '';
  if (bodyKind === 'multipart') {
    before = 'const form = new FormData();\n';
    for (const [k, v] of formValues) {
      before += `form.append(${JSON.stringify(k)}, ${file(v) ? 'file' : JSON.stringify(v)});\n`;
    }
    options.push('body: form');
  }
  return `${before}const r = await fetch(${JSON.stringify(url)}, {\n  ${options.join(',\n  ')},\n});\nawait r.text();`;
}

/**
 * What one call sent and got back. It shows as a card; `data` is the answer,
 * whole and untouched, so printing `data` prints real values. `data` is not
 * enumerable: `console.log(reply)` and `JSON.stringify(reply)` hide secrets.
 */
export class Reply {
  readonly status: number;
  readonly statusText: string;
  readonly ok: boolean;
  readonly url: string;
  readonly ms: number;
  readonly bytes: number;
  readonly request: Sent;
  readonly headers: Record<string, string>;
  readonly #data: unknown;
  readonly #raw: Headers;
  readonly #kind: BodyKind | undefined;
  readonly #redirected: boolean;

  constructor(answer: Answer) {
    this.status = answer.status;
    this.statusText = scrub(answer.statusText);
    this.ok = answer.status >= 200 && answer.status < 300;
    this.url = scrub(answer.url);
    this.ms = answer.ms;
    this.bytes = answer.bytes;
    this.request = answer.sent;
    this.headers = headerObject(answer.headers);
    this.#data = answer.data;
    this.#raw = answer.headers;
    this.#kind = answer.kind;
    this.#redirected = answer.redirected;
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- `res.data.items` needs no cast in the next cell
  get data(): any {
    return this.#data;
  }

  /** A response header as it arrived, secrets too. */
  header(name: string): string | null {
    return this.#raw.get(name);
  }

  /** The same request as code, credentials hidden. */
  as(kind: 'curl' | 'fetch' | 'python'): string {
    return asCode(kind, this.request, this.#kind);
  }

  toJSON() {
    const { status, statusText, ok, url, ms, bytes, request, headers } = this;
    const copy = (value: unknown) => clean(value, SECRET_FIELDS);
    const data = this.#data;
    // Field by field: these names are never scrubbed.
    return {
      status,
      statusText: scrub(statusText),
      ok,
      url: scrub(url),
      ms,
      bytes,
      request: {
        method: scrub(request.method),
        url: scrub(request.url),
        headers: copy(request.headers),
        ...('body' in request ? { body: copy(request.body) } : {}),
      },
      headers: copy(headers),
      data:
        typeof data === 'string'
          ? hideText(data, SECRET_FIELDS, isForm(data, mimeOf(this.#raw)))
          : copy(data),
    };
  }

  [Symbol.for('nodejs.util.inspect.custom')]() {
    return this.toJSON();
  }

  [Symbol.for('Deno.customInspect')](
    inspect: (value: unknown, options?: unknown) => string,
    options?: unknown,
  ) {
    return inspect(this.toJSON(), options);
  }

  #body(room: number): Output {
    const data = this.#data;
    const mime = mimeOf(this.#raw);
    if (data === null && !this.bytes) return { html: '<div class="dim">No body</div>', text: '' };
    if (typeof data === 'string') {
      const shown = cutOff(hideText(data, SECRET_FIELDS, isForm(data, mime)), MAX_RAW);
      return { html: `<pre>${esc(shown)}</pre>`, text: shown };
    }
    if (tag(data) === 'Uint8Array') {
      const bytes = data as Uint8Array;
      const words = `${bytes.length} bytes of ${show(mime || 'an unknown type')}`;
      if (/^image\/(?!svg)[\w.+-]+$/.test(mime) && bytes.length < MAX_IMAGE) {
        const inside = new TextDecoder().decode(bytes);
        if (scrub(inside) === inside) {
          return {
            html: `<img src="data:${mime};base64,${base64(bytes)}" alt="${esc(words)}">`,
            text: words,
          };
        }
      }
      return { html: `<div>${esc(words)}</div>`, text: words };
    }
    return tree(data, 'body', room);
  }

  [DISPLAY]() {
    const sent = this.request;
    const url = scrub(sent.url);
    const status = `${this.status} ${scrub(this.statusText)}`.trim();
    const facts = `${this.ms} ms · ${size(this.bytes)}`;
    const redirect = this.#redirected ? `Redirected to ${show(this.url, MAX_TEXT)}` : '';
    const head = [`${show(sent.method)} ${url}`, `${status} · ${facts}`, redirect].filter(Boolean);
    const body = this.#body(MAX_TEXT - head.join('\n').length - 1);
    // Lines, not a table: the app labels an output with a table as a table.
    const headers = (title: string, object: Record<string, string>) =>
      fold(
        title,
        Object.entries(object)
          .slice(0, MAX_ROWS)
          .map(([k, v]) => `<div><code>${esc(`${show(k)}: ${show(v)}`)}</code></div>`)
          .join(''),
      );
    const curl = this.as('curl');
    return bundle({
      html: [
        `<div><span class="m">${esc(show(sent.method))}</span> <code>${esc(url)}</code></div>`,
        `<div><span class="${this.ok ? 'ok' : 'bad'}">${esc(status)}</span> <span class="dim">· ${facts}</span></div>`,
        redirect ? `<div>${esc(redirect)}</div>` : '',
        body.html,
        headers('Response headers', this.headers),
        headers('Request headers', sent.headers),
        fold('curl', `<pre>${esc(cutOff(curl, MAX_RAW))}</pre>`),
      ].join(''),
      text: [...head, body.text].filter(Boolean).join('\n'),
    });
  }
}

function base64(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

const mimeOf = (headers: Headers) =>
  (headers.get('content-type') ?? '').split(';')[0]!.trim().toLowerCase();

const TEXT_TYPES =
  /^text\/|[/+](json|xml|yaml)$|^application\/(javascript|ecmascript|x-javascript|x-www-form-urlencoded|x?-?yaml|vnd\.oai\.openapi|toml|sql|graphql|csv|x?-?ndjson|jsonl|x-jsonlines)$/;

function readData(bytes: Uint8Array, headers: Headers): unknown {
  if (!bytes.length) return null;
  const mime = mimeOf(headers);
  if (mime && !TEXT_TYPES.test(mime)) return bytes;
  const charset = /charset="?([\w-]+)/i.exec(headers.get('content-type') ?? '')?.[1];
  let text: string;
  if (mime) {
    text = (attempt(() => new TextDecoder(charset)) ?? new TextDecoder()).decode(bytes);
  } else {
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } catch {
      return bytes;
    }
  }
  if (/[/+]json$/.test(mime) || /^\s*[[{]/.test(text)) {
    try {
      return JSON.parse(text) as unknown;
    } catch {
      return text;
    }
  }
  return text;
}

interface Encoded {
  send?: BodyInit;
  shown?: unknown;
  kind?: BodyKind;
}

const isPlain = (value: unknown) => {
  if (Array.isArray(value)) return true;
  if (tag(value) !== 'Object') return false;
  const proto = Object.getPrototypeOf(value) as object | null;
  return proto === null || Object.getPrototypeOf(proto) === null;
};

/** A body `fetch` takes as it is. */
const isRaw = (value: unknown) =>
  typeof value === 'string' ||
  ['String', 'URLSearchParams', 'FormData', 'ArrayBuffer', 'ReadableStream'].includes(tag(value)) ||
  ArrayBuffer.isView(value) ||
  value instanceof Blob ||
  isStream(value);

const isStream = (value: unknown) =>
  typeof value === 'object' && value !== null && Symbol.asyncIterator in value;

const cantSend = (what: string) =>
  new Error(`a ${what} can't be sent as a body: use a plain object or array`);

/** `JSON.stringify`, refusing what it would lose without saying so. */
const toJson = (value: unknown): string =>
  JSON.stringify(value, (_, v: unknown) => {
    const kind = typeof v === 'function' || typeof v === 'symbol' ? typeof v : tag(v);
    if (/^(function|symbol|(Weak)?(Map|Set))$/.test(kind)) throw cantSend(kind);
    return v;
  });

/** The JSON of a body: plain data, or an object that says how it goes (`toJSON`). */
function jsonBody(body: unknown): string {
  if (typeof body === 'object' && body !== null && !isPlain(body)) {
    const { toJSON } = body as { toJSON?: unknown };
    // Private fields and getters would be lost: `{}` is not what was meant.
    if (typeof toJSON !== 'function' && !Object.keys(body).length) {
      throw cantSend(tag(body) === 'Object' ? (body.constructor?.name ?? 'Object') : tag(body));
    }
  }
  return toJson(body);
}

/** The body to send, and the one to show. Sets the content type it goes as. */
function encodeBody(body: unknown, headers: Headers): Encoded {
  if (body === undefined || body === null) return {};
  const kind = tag(body);
  const contentType = (otherwise: string) => {
    if (!headers.has('content-type')) headers.set('content-type', otherwise);
    return headers.get('content-type')!;
  };
  const json = (text: string): Encoded => {
    const value = JSON.parse(text) as unknown;
    learn(value, SECRET_PARAMS, true);
    return { send: text, shown: clean(value, SECRET_PARAMS), kind: 'json' };
  };
  if (!isRaw(body)) {
    contentType('application/json');
    return json(jsonBody(body));
  }
  if (kind === 'String' || kind === 'URLSearchParams') {
    const text = String(body);
    const type = contentType(
      kind === 'String'
        ? 'text/plain;charset=UTF-8'
        : 'application/x-www-form-urlencoded;charset=UTF-8',
    );
    const form = /x-www-form-urlencoded/i.test(type) || formLike(text);
    learnText(text, SECRET_PARAMS, true, form);
    if (/json/i.test(type) || /^\s*[[{]/.test(text)) {
      const parsed = attempt(() => json(text));
      if (parsed) {
        // As it was written, when nothing in it is hidden: a parsed number
        // may have lost digits.
        const same =
          hideText(text, SECRET_PARAMS) === text &&
          JSON.stringify(parsed.shown) === JSON.stringify(JSON.parse(text));
        return same ? { send: text, shown: text, kind: 'text' } : parsed;
      }
    }
    return { send: text, shown: hideText(text, SECRET_PARAMS, form), kind: 'text' };
  }
  if (kind === 'FormData') {
    const fields: Record<string, unknown> = {};
    for (const [name, value] of body as FormData) {
      const shown = typeof value === 'string' ? value : `file, ${value.size} bytes`;
      put(fields, name, Object.hasOwn(fields, name) ? [fields[name], shown].flat() : shown);
    }
    learn(fields, SECRET_PARAMS, true);
    return { send: body as FormData, shown: clean(fields, SECRET_PARAMS), kind: 'multipart' };
  }
  if (body instanceof Blob && body.type) contentType(body.type);
  const length = (body as { byteLength?: number }).byteLength ?? (body as { size?: number }).size;
  return {
    send: body as BodyInit,
    shown: length === undefined ? 'a stream' : `${length} bytes`,
    kind: 'binary',
  };
}

function headerEntries(headers: HeadersInit | undefined): [string, string][] {
  if (!headers) return [];
  // `Headers`, pairs, or anything else that gives pairs, such as a `Map`.
  if (Symbol.iterator in headers) return [...(headers as Iterable<[string, string]>)];
  return Object.entries(headers).filter(([, v]) => v !== undefined) as [string, string][];
}

function reasonOf(error: unknown): string {
  const parts: string[] = [];
  let at = error as { message?: unknown; code?: unknown; cause?: unknown; errors?: unknown[] };
  for (let i = 0; at && i < 5; i++) {
    const text = String(at.message || at.code || (typeof at === 'string' ? at : ''));
    if (text && !parts.includes(text)) parts.push(text);
    at = (at.cause ?? at.errors?.[0]) as typeof at;
  }
  const reason = parts.join(': ') || 'the request failed';
  learnText(reason, SECRET_PARAMS, false);
  return cut(hideText(reason, SECRET_PARAMS), 1000);
}

/** A kernel in a web page: the browser's rules (CORS) apply to its calls. */
function inBrowser(): boolean {
  const g = globalThis as {
    process?: { versions?: { node?: string } };
    Deno?: unknown;
    Bun?: unknown;
  };
  return !g.process?.versions?.node && !g.Deno && !g.Bun;
}

function kernelSignal(): AbortSignal | undefined {
  return (globalThis as { jupyter?: { signal?: AbortSignal } }).jupyter?.signal;
}

async function send(url: string | URL, init: Init, rememberAnswer: boolean) {
  let method = String(init.method ?? 'GET');
  if (/^(get|head|post|put|patch|delete|options)$/i.test(method)) method = method.toUpperCase();
  let target: URL;
  try {
    target = new URL(String(url), (globalThis as { location?: { href: string } }).location?.href);
  } catch {
    // Without the text: it may hold a password, and there's nothing to parse it by.
    throw new Error(`probe.fetch: ${scrub(method)}: the URL is not valid`);
  }
  let basic: string | undefined;
  if (target.username || target.password) {
    const userinfo = `${decodePart(target.username)}:${decodePart(target.password)}`;
    rememberUser(userinfo, true);
    remember(target.password, true);
    if (!target.password) remember(target.username, true);
    basic = base64(new TextEncoder().encode(userinfo));
    remember(basic, true);
    target.username = '';
    target.password = '';
  }
  learnText(target.href, null, true);
  // As a form too: a real parameter's value goes to the next `&`.
  for (const part of [target.search, target.hash]) {
    learnText(part.slice(1), SECRET_PARAMS, true, true);
  }
  const shownUrl = scrub(target.href);
  const headers = new Headers();
  const failure = (reason: string) =>
    new Error(`probe.fetch: ${scrub(method)} ${scrub(shownUrl)} failed: ${reason}`);
  const given = headerEntries(init.headers);
  for (const [name, value] of given) learnHeader(name, value, true);
  for (const [name, value] of given) {
    try {
      headers.append(name, value);
    } catch {
      // The runtime's message quotes the value.
      throw failure(`the ${cut(scrub(String(name)), 60)} header can't be sent as it is`);
    }
  }
  if (basic && !headers.has('authorization')) headers.set('authorization', `Basic ${basic}`);
  let encoded: Encoded;
  try {
    encoded = encodeBody(init.body, headers);
  } catch (error) {
    throw failure(reasonOf(error));
  }
  const signals = [init.signal, kernelSignal()].filter(s => !!s);
  const signal = signals.length > 1 ? AbortSignal.any(signals) : signals[0];
  const sent: Sent = {
    method: scrub(method),
    url: shownUrl,
    headers: headerObject(headers),
    ...(encoded.kind ? { body: encoded.shown } : {}),
  };
  const start = performance.now();
  let response: Response;
  let bytes: Uint8Array;
  try {
    response = await globalThis.fetch(target.href, {
      ...(init as RequestInit),
      method,
      headers,
      body: encoded.send,
      signal,
      ...(tag(encoded.send) === 'ReadableStream' || isStream(encoded.send)
        ? { duplex: 'half' }
        : {}),
    });
    bytes = new Uint8Array(await response.arrayBuffer());
  } catch (error) {
    if (signal?.aborted) throw signal.reason;
    const cors =
      tag(error) === 'Error' && (error as Error).name === 'TypeError' && inBrowser()
        ? '. The API may refuse requests from a browser (CORS): run the notebook on a connected machine'
        : '';
    throw failure(reasonOf(error) + cors);
  }
  const ms = Math.round(performance.now() - start);
  const data = readData(bytes, response.headers);
  for (const [name, value] of response.headers) learnHeader(name, value, false);
  const finalUrl = response.url || target.href;
  learnText(finalUrl, null, false);
  if (rememberAnswer) {
    if (typeof data === 'string') {
      learnText(data, SECRET_FIELDS, false, isForm(data, mimeOf(response.headers)));
    } else learn(data, SECRET_FIELDS, false);
  }
  const reply = new Reply({
    sent,
    kind: encoded.kind,
    data,
    status: response.status,
    statusText: response.statusText,
    url: finalUrl,
    redirected: response.redirected,
    headers: response.headers,
    ms,
    bytes: bytes.length,
  });
  return { reply, finalUrl };
}

/**
 * `fetch`, with a card under the cell. A plain object or array `body` goes as
 * JSON. `user:password@` in the URL goes as a Basic `Authorization` header.
 * The signal is the cell's (`jupyter.signal`), as well as `init.signal`.
 */
export async function fetch(url: string | URL, init: Init = {}): Promise<Reply> {
  return (await send(url, init, true)).reply;
}

/* ---------------------------------------------------------------- OpenAPI */

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- an OpenAPI description is JSON of any shape
type Json = any;

const METHODS = ['get', 'put', 'post', 'delete', 'options', 'head', 'patch', 'trace'];
const FIELD_DEPTH = 3;
const FORM = 'application/x-www-form-urlencoded';
const MULTIPART = 'multipart/form-data';

export interface Operation {
  operation: string;
  about: string;
  deprecated: boolean;
}

export interface CallOptions {
  path?: Record<string, unknown>;
  query?: Record<string, unknown>;
  headers?: Record<string, string>;
  body?: unknown;
  signal?: AbortSignal;
}

const isObject = (value: unknown): value is Record<string, Json> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** A description may be wrong: what should be a list, as one. */
const listOf = (value: unknown): Json[] => (Array.isArray(value) ? value : []);

/** A value as it goes in a path, query or form. */
function asText(value: unknown): string {
  const json = asJson(value);
  if (typeof json === 'string') return json;
  return ['object', 'function', 'symbol'].includes(typeof json) && json !== null
    ? toJson(value)
    : String(json);
}

const mediaType = (type: string) => type.split(';')[0]!.trim().toLowerCase();
const isJsonType = (type: string) => /^application\/json$|\+json$/.test(mediaType(type));

/** What a `$ref` points to; `{ $unresolved: name }` when it can't be followed. */
function resolve(spec: Json, value: Json, seen = new Set<string>()): Json {
  while (isObject(value) && typeof value.$ref === 'string') {
    const ref = value.$ref;
    const parts = ref
      .slice(2)
      .split('/')
      .map(p => decodePart(p).replaceAll('~1', '/').replaceAll('~0', '~'));
    const unresolved = { $unresolved: parts.at(-1) || ref };
    if (!ref.startsWith('#/') || seen.has(ref)) return unresolved;
    seen.add(ref);
    let target: Json = spec;
    for (const part of parts) {
      target =
        isObject(target) || Array.isArray(target)
          ? Object.hasOwn(target, part)
            ? (target as Json)[part]
            : undefined
          : undefined;
    }
    if (target === undefined) return unresolved;
    value = target;
  }
  return value;
}

/** A schema with its `$ref` followed and its `allOf` parts merged in. */
function flatten(spec: Json, schema: Json, seen = new Set<string>()): Json {
  const found = resolve(spec, schema, seen);
  if (!isObject(found)) return {};
  const merged: Json = { ...found, required: [...listOf(found.required)] };
  if (isObject(found.properties)) merged.properties = { ...found.properties };
  else delete merged.properties;
  delete merged.allOf;
  const parts = [...listOf(found.allOf)];
  // In 3.1 a `$ref` may have keywords beside it.
  if (isObject(schema) && schema.$ref && Object.keys(schema).length > 1) {
    const rest = { ...schema };
    delete rest.$ref;
    parts.push(rest);
  }
  for (const part of parts) {
    const flat = flatten(spec, part, new Set(seen));
    if (flat.properties) merged.properties = { ...merged.properties, ...flat.properties };
    merged.required.push(...listOf(flat.required));
    for (const [key, v] of Object.entries(flat)) {
      if (!['properties', 'required'].includes(key)) merged[key] ??= v;
    }
  }
  return merged;
}

const refName = (schema: Json): string | undefined =>
  isObject(schema) && typeof schema.$ref === 'string'
    ? decodePart(schema.$ref.split(/[/#]/).filter(Boolean).at(-1) ?? schema.$ref)
    : undefined;

function typeName(spec: Json, schema: Json, level = 0): string {
  const flat = flatten(spec, schema);
  if (flat.$unresolved !== undefined) return String(flat.$unresolved);
  const choices = [flat.oneOf, flat.anyOf].find(Array.isArray) as Json[] | undefined;
  const nullable = flat.nullable === true ? ['null'] : [];
  let types = [flat.type].flat().filter(t => typeof t === 'string') as string[];
  if (choices && level < 4) {
    const isNull = (c: Json) => c?.type === 'null';
    const names = choices
      .filter(c => !isNull(c))
      .map(c => refName(c) ?? typeName(spec, c, level + 1));
    const one = names.length > 1 ? `one of: ${names.join(', ')}` : (names[0] ?? 'any');
    return [one, ...(choices.some(isNull) ? ['null'] : nullable)].join(' or ');
  }
  if (!types.length)
    types = [flat.properties ? 'object' : flat.items ? 'array' : flat.enum ? 'string' : 'any'];
  types = types.map(t =>
    t === 'array' && flat.items && level < 4
      ? `array of ${refName(flat.items) && flatten(spec, flat.items).type !== 'string' ? refName(flat.items) : typeName(spec, flat.items, level + 1)}`
      : t,
  );
  return [...new Set([...types, ...nullable])].join(' or ');
}

function choicesOf(spec: Json, schema: Json): string {
  const flat = flatten(spec, schema);
  const values = listOf(flat.enum ?? (flat.items ? flatten(spec, flat.items).enum : undefined));
  return values.map(asText).join(', ');
}

/** The fields of a schema as rows of field, type, required, choices, description. */
function schemaRows(spec: Json, schema: Json): string[][] {
  const rows: string[][] = [];
  const walk = (s: Json, prefix: string, level: number, arrays: number) => {
    const flat = flatten(spec, s);
    if (flat.items && arrays < 4) walk(flat.items, `${prefix}[]`, level, arrays + 1);
    for (const [name, child] of Object.entries(flat.properties ?? {})) {
      const inside = flatten(spec, child);
      const field = prefix ? `${prefix}.${name}` : name;
      rows.push([
        show(field),
        show(typeName(spec, child)),
        flat.required.includes(name) ? 'yes' : '',
        show(choicesOf(spec, child)),
        show(inside.description ?? ''),
      ]);
      if (level < FIELD_DEPTH && rows.length < 1000) walk(child, field, level + 1, 0);
    }
  };
  walk(schema, '', 1, 0);
  return rows;
}

const FIELD_HEAD = ['Field', 'Type', 'Required', 'Choices', 'Description'];

function distance(a: string, b: string): number {
  let row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const next = [i];
    for (let j = 1; j <= b.length; j++) {
      next[j] = Math.min(
        row[j]! + 1,
        next[j - 1]! + 1,
        row[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1),
      );
    }
    row = next;
  }
  return row[b.length]!;
}

interface Found {
  method: string;
  path: string;
  item: Json;
  def: Json;
  params: Json[];
}

interface ApiOptions {
  spec: Json;
  headers: [string, string][];
  base: string | undefined;
  /** Where the description came from: asked for, and after redirects. */
  origin: string | undefined;
  documentUrl: string | undefined;
}

/** Whether a request body, as it is sent, holds a credential. */
function holdsSecret(body: unknown): boolean {
  if (tag(body) === 'String' || tag(body) === 'URLSearchParams') {
    return credentials(String(body), SECRET_PARAMS, true).length > 0;
  }
  const todo: unknown[] = [body];
  const seen = new Set<object>();
  while (todo.length) {
    // As it will be sent: what `toJSON` gives.
    const value = asJson(todo.pop());
    if (value === null || typeof value !== 'object' || seen.has(value)) continue;
    seen.add(value);
    const pairs: [unknown, unknown][] =
      tag(value) === 'FormData'
        ? [...(value as FormData)]
        : partsOf(value).pairs(partsOf(value).count);
    for (const [name, child] of pairs) {
      if (typeof name === 'string' && child != null && secretName(name, SECRET_PARAMS)) return true;
      todo.push(child);
    }
  }
  return false;
}

/** A client made from an OpenAPI description: see `openApi`. */
export class Api {
  readonly title: string;
  readonly version: string;
  /** Where calls go, as it may be shown. */
  readonly base: string;
  readonly #options: ApiOptions;

  constructor(options: ApiOptions) {
    this.#options = options;
    this.title = show(options.spec.info?.title ?? 'API');
    this.version = show(options.spec.info?.version ?? '');
    this.base = attempt(() => scrub(this.#baseFor()!)) ?? 'not known: pass base';
  }

  /** The server for an operation, not yet checked for credentials. */
  #baseFor(item?: Json, def?: Json): string {
    const { spec, base, documentUrl } = this.#options;
    if (base !== undefined) return base;
    const server = [def, item, spec].map(at => listOf(at?.servers)[0]).find(s => s);
    const url = str(server?.url || '/').replace(/\{([^{}]*)\}/g, (all, name: string) =>
      str(server?.variables?.[name]?.default ?? all),
    );
    const from = documentUrl === undefined ? undefined : new URL(documentUrl);
    if (from) from.username = from.password = '';
    const found = attempt(() => new URL(url, from));
    if (
      !found ||
      !/^https?:$/.test(found.protocol) ||
      /\{|%7B/i.test(found.host + found.pathname)
    ) {
      throw new Error(
        `probe.openApi: the description names no server to call (${scrub(url)}). Pass base to openApi.`,
      );
    }
    return found.href;
  }

  *#all(): Generator<[string, string, Json, Json]> {
    const { spec } = this.#options;
    for (const [path, value] of Object.entries(spec.paths ?? {})) {
      const item = resolve(spec, value);
      for (const method of METHODS) {
        if (isObject(item?.[method])) yield [method, path, item, item[method]];
      }
    }
  }

  #find(op: string): Found {
    const { spec } = this.#options;
    const [, verb, route] = /^\s*(\S+)\s+(\S+)\s*$/.exec(op) ?? [];
    const names: [number, string][] = [];
    for (const [method, path, item, def] of this.#all()) {
      const name = `${method.toUpperCase()} ${path}`;
      if ((verb?.toLowerCase() === method && route === path) || def.operationId === op) {
        const params = new Map<string, Json>();
        for (const list of [item.parameters, def.parameters]) {
          for (const value of listOf(list)) {
            const p = resolve(spec, value);
            if (typeof p?.name === 'string') params.set(`${str(p.in)} ${p.name}`, p);
          }
        }
        return { method: method.toUpperCase(), path, item, def, params: [...params.values()] };
      }
      for (const candidate of [name, def.operationId]) {
        if (typeof candidate !== 'string') continue;
        const a = op.toLowerCase().slice(0, 100);
        const b = candidate.toLowerCase().slice(0, 100);
        names.push([b.includes(a) ? 0 : distance(a, b) / Math.max(a.length, b.length), candidate]);
      }
    }
    const near = names
      .sort((a, b) => a[0] - b[0])
      .filter(([score]) => score < 0.7)
      .slice(0, 5)
      .map(([, name]) => name);
    const hint = near.length ? `. Near: ${near.join('; ')}` : '. See operations().';
    throw new Error(scrub(`probe.openApi: the description has no ${cut(scrub(op), 100)}${hint}`));
  }

  /** Rows for `jupyter.table`, filtered by part of a text or a RegExp. */
  operations(find?: string | RegExp): Operation[] {
    const rows: Operation[] = [];
    for (const [method, path, , def] of this.#all()) {
      const operation = scrub(`${method.toUpperCase()} ${path}`);
      const first = typeof def.description === 'string' ? def.description.split('\n')[0] : '';
      const about = scrub(str(def.summary ?? first));
      const text = `${operation} ${about} ${scrub(str(def.operationId ?? ''))}`;
      if (typeof find === 'string' && !text.toLowerCase().includes(find.toLowerCase())) continue;
      if (find !== undefined && typeof find !== 'string' && text.search(find) < 0) continue;
      rows.push({ operation, about, deprecated: def.deprecated === true });
    }
    return rows;
  }

  /** The reference card of one operation, `"GET /x/{id}"` or its operationId. */
  describe(op: string): Card {
    const found = this.#find(op);
    return new Card(() => {
      const { spec } = this.#options;
      const { method, path, def, params } = found;
      const html: string[] = [];
      const text: string[] = [];
      const add = (line: string, markup = `<div>${esc(line)}</div>`) => {
        html.push(markup);
        text.push(line);
      };
      // A long table of fields is folded, under a title with their number.
      const addTable = (title: string, head: string[], rows: string[][], folded = false) => {
        if (!rows.length) return;
        const out = table(head, rows);
        add(
          `${title}\n${out.text}`,
          folded
            ? fold(`${title} · ${plural(rows.length, 'field')}`, out.html)
            : `<div class="m">${esc(title)}</div>${out.html}`,
        );
      };
      add(
        `${method} ${show(path)}`,
        `<div><span class="m">${method}</span> <code>${esc(show(path))}</code></div>`,
      );
      if (def.deprecated) add('Deprecated', '<div class="bad">Deprecated</div>');
      if (def.summary) add(show(def.summary, 1000));
      if (def.description)
        add(show(def.description, 2000), `<pre>${esc(show(def.description, 2000))}</pre>`);
      addTable(
        'Parameters',
        ['Name', 'In', 'Type', 'Required', 'Choices', 'Description'],
        params.map(p => {
          const schema = p.schema ?? (Object.values(p.content ?? {})[0] as Json)?.schema;
          return [
            show(p.name),
            show(p.in),
            show(typeName(spec, schema)),
            p.required ? 'yes' : '',
            show(choicesOf(spec, schema)),
            show(p.description ?? ''),
          ];
        }),
      );
      const request = resolve(spec, def.requestBody);
      for (const [type, media] of Object.entries<Json>(request?.content ?? {})) {
        const title = `Request body (${show(type)}${request.required ? ', required' : ''})`;
        const rows = schemaRows(spec, media?.schema);
        if (rows.length) addTable(title, FIELD_HEAD, rows, true);
        else add(`${title}: ${show(typeName(spec, media?.schema))}`);
      }
      const answers = Object.entries<Json>(def.responses ?? {}).map(
        ([status, value]) => [status, resolve(spec, value)] as const,
      );
      addTable(
        'Answers',
        ['Status', 'Meaning', 'Content type'],
        answers.map(([status, r]) => [
          show(status),
          show(r?.description ?? r?.$unresolved ?? ''),
          show(Object.keys(r?.content ?? {}).join(', ')),
        ]),
      );
      for (const [status, r] of answers
        .filter(([s]) => s.startsWith('2'))
        .sort(([a], [b]) => a.localeCompare(b))) {
        const json = Object.entries<Json>(r?.content ?? {}).find(([type]) => /json/i.test(type));
        if (!json) continue;
        const title = `Fields of the ${show(status)} answer`;
        const rows = schemaRows(spec, json[1]?.schema);
        if (rows.length) addTable(title, FIELD_HEAD, rows, true);
        else add(`${title}: ${show(typeName(spec, json[1]?.schema))}`);
        break;
      }
      return { html: html.join(''), text: text.join('\n') };
    });
  }

  /** Calls one operation by its parameters. */
  async call(op: string, options: CallOptions = {}): Promise<Reply> {
    const { method, path, item, def, params } = this.#find(op);
    const { spec, headers: own, base: chosen, origin } = this.#options;
    const given = { path: options.path ?? {}, query: options.query ?? {} };
    const headers = new Map<string, [string, string]>();
    for (const [name, value] of [...own, ...headerEntries(options.headers)]) {
      learnHeader(name, value, true);
      headers.set(name.toLowerCase(), [name, value]);
    }

    const sensitive = [...headers.values()].map(([name]) => name).filter(sensitiveHeader);
    for (const [name, value] of [...Object.entries(given.path), ...Object.entries(given.query)]) {
      if (value === undefined || value === null) continue;
      const json = asJson(value);
      if (secretName(name, SECRET_PARAMS)) {
        sensitive.push(name);
        for (const v of [json].flat()) rememberField(name, asText(v), true, true);
      } else if (typeof json === 'object' && holdsSecret(json)) sensitive.push(name);
      learn(value, SECRET_PARAMS, true);
    }

    const template = [...path.matchAll(/\{([^}]+)\}/g)].map(m => m[1]!);
    const absent = (value: unknown) => value === undefined || value === null;
    const request = resolve(spec, def.requestBody);
    const required = (where: string) =>
      params.filter(p => p.in === where && p.required).map(p => p.name as string);
    const missing = [
      ...template.filter(name => absent(given.path[name])).map(name => `path.${name}`),
      ...required('query')
        .filter(name => absent(given.query[name]))
        .map(name => `query.${name}`),
      // OpenAPI ignores parameters for these three: they are set other ways.
      ...required('header')
        .filter(name => !/^(accept|content-type|authorization)$/i.test(name))
        .filter(name => !headers.has(name.toLowerCase()))
        .map(name => `headers.${name}`),
      ...(headers.has('cookie') ? [] : required('cookie').map(name => `cookie.${name}`)),
      ...(request?.required && absent(options.body) ? ['body'] : []),
    ];
    if (missing.length) {
      throw new Error(scrub(`probe.openApi: ${method} ${path} needs ${missing.join(', ')}`));
    }

    let filled = path.replace(/\{([^}]+)\}/g, (_, name: string) => {
      const value = asJson(given.path[name]);
      const parts = Array.isArray(value) ? value : [value];
      if (parts.some(v => ['', '.', '..'].includes(asText(v))) || !parts.length) {
        throw new Error(
          scrub(`probe.openApi: ${method} ${path}: path.${name} can't be "", "." or ".."`),
        );
      }
      return parts.map(v => encodeURIComponent(asText(v))).join(',');
    });
    if (filled.split('/').some(s => /^(\.|%2e){1,2}$/i.test(s))) {
      throw new Error(
        scrub(`probe.openApi: ${method} ${path}: the path would have "." or ".." in it`),
      );
    }
    if (!filled.startsWith('/')) filled = `/${filled}`;

    let { body } = options;
    if (!absent(body) && !isRaw(body)) {
      // A given content type wins; else one the operation lists, JSON first.
      const set = headers.get('content-type')?.[1];
      const types = Object.keys(request?.content ?? {});
      const listed =
        types.find(t => mediaType(t) === 'application/json') ??
        types.find(isJsonType) ??
        types.find(t => mediaType(t) === FORM) ??
        types.find(t => mediaType(t) === MULTIPART);
      const type = set ?? listed ?? 'application/json';
      const form = mediaType(type) === FORM;
      // A `toJSON` says how the body goes; a class instance is its fields.
      const fields = asJson(body);
      if (
        (form || mediaType(type) === MULTIPART) &&
        tag(fields) === 'Object' &&
        (isPlain(fields) || Object.keys(fields as object).length)
      ) {
        learn(fields, SECRET_PARAMS, true);
        const made = form ? new URLSearchParams() : new FormData();
        for (const [name, value] of Object.entries(fields as object)) {
          for (const v of [value].flat()) {
            if (absent(v)) continue;
            if (!form && v instanceof Blob) (made as FormData).append(name, v);
            else made.append(name, asText(v));
          }
        }
        // `fetch` writes the content type of each, with a boundary for parts.
        if (!form) headers.delete('content-type');
        body = made;
        if (holdsSecret(fields)) sensitive.push('a secret body field');
      } else {
        // The JSON that will be sent.
        const json = JSON.parse(jsonBody(body)) as unknown;
        learn(json, SECRET_PARAMS, true);
        if (holdsSecret(json)) sensitive.push('a secret body field');
        if (!set && isJsonType(type) && !type.includes('*')) {
          headers.set('content-type', ['content-type', type]);
        }
      }
    } else if (holdsSecret(body)) sensitive.push('a secret body field');

    const url = new URL(this.#baseFor(item, def));
    if (chosen === undefined && url.origin !== origin && sensitive.length) {
      throw new Error(
        scrub(
          `probe.openApi: ${method} ${path} would send ${sensitive.join(', ')} to ${url.origin}, ` +
            `a server the description names on another origin than itself. ` +
            `To allow it, pass base: ${JSON.stringify(scrub(url.href))} to openApi.`,
        ),
      );
    }
    // Set on the parsed URL, so nothing in a path can change the host.
    url.pathname = url.pathname.replace(/\/$/, '') + filled;

    const query = url.search ? [url.search.slice(1)] : [];
    const encode = encodeURIComponent;
    const pair = (name: string, value: unknown) => query.push(`${name}=${encode(asText(value))}`);
    for (const [name, raw] of Object.entries(given.query)) {
      const value = asJson(raw);
      if (absent(value)) continue;
      const def = params.find(p => p.in === 'query' && p.name === name);
      // `content` in place of `style`: the whole value as JSON.
      if (Object.keys(def?.content ?? {}).some(isJsonType)) {
        query.push(`${encode(name)}=${encode(toJson(raw))}`);
        continue;
      }
      const style: string = def?.style ?? 'form';
      const explode: boolean = def?.explode ?? style === 'form';
      const delimiter = style === 'spaceDelimited' ? '%20' : style === 'pipeDelimited' ? '|' : ',';
      if (Array.isArray(value)) {
        const items = value.filter(v => !absent(v));
        if (explode) for (const v of items) pair(encode(name), v);
        else if (items.length) {
          query.push(`${encode(name)}=${items.map(v => encode(asText(v))).join(delimiter)}`);
        }
      } else if (tag(value) === 'Object') {
        const entries = Object.entries(value as object).filter(([, v]) => !absent(v));
        if (style === 'deepObject')
          for (const [k, v] of entries) pair(`${encode(name)}[${encode(k)}]`, v);
        else if (explode) for (const [k, v] of entries) pair(encode(k), v);
        else {
          query.push(
            `${encode(name)}=${entries
              .flat()
              .map(v => encode(asText(v)))
              .join(delimiter)}`,
          );
        }
      } else pair(encode(name), value);
    }
    url.search = query.join('&');

    return fetch(url, {
      method,
      headers: [...headers.values()],
      body,
      signal: options.signal,
    });
  }

  [DISPLAY]() {
    const count = [...this.#all()].length;
    const title = `${this.title} ${this.version}`.trim();
    const facts = `${plural(count, 'operation')} · ${scrub(this.base)}`;
    return bundle({
      html: `<div class="m">${esc(scrub(title))}</div><div class="dim">${esc(facts)}</div>`,
      text: `${scrub(title)}\n${facts}`,
    });
  }
}

/**
 * A client for an API from its OpenAPI 3.x description, as JSON: a URL or the
 * object. `headers` go with the calls; the description's own request gets
 * only those that hold no credential.
 */
export async function openApi(
  source: string | URL | object,
  { headers, base }: { headers?: Record<string, string>; base?: string } = {},
): Promise<Api> {
  const own = headerEntries(headers);
  for (const [name, value] of own) learnHeader(name, value, true);
  if (base !== undefined) {
    base = String(base);
    if (!attempt(() => new URL(base!))) throw new Error('probe.openApi: base is not a full URL');
    learnText(base, null, true);
  }
  let spec: Json = source;
  let origin: string | undefined;
  let documentUrl: string | undefined;
  if (typeof source === 'string' || tag(source) === 'URL') {
    const shown = own.filter(([name]) => !sensitiveHeader(name));
    const { reply, finalUrl } = await send(source as string | URL, { headers: shown }, false);
    if (!reply.ok) {
      throw new Error(
        `probe.openApi: GET ${reply.url} answered ${reply.status} ${reply.statusText}`,
      );
    }
    spec = reply.data;
    documentUrl = finalUrl;
    // Some servers call a JSON description something else.
    if (tag(spec) === 'Uint8Array') {
      const text = new TextDecoder().decode(spec as Uint8Array);
      spec = attempt(() => JSON.parse(text) as unknown) ?? text;
    }
    origin = new URL(String(source), (globalThis as { location?: { href: string } }).location?.href)
      .origin;
    if (typeof spec === 'string') {
      const yaml =
        /yaml|yml/i.test(reply.header('content-type') ?? '') ||
        /^(openapi|swagger)\s*:/m.test(spec);
      throw new Error(
        `probe.openApi: ${reply.url} is ${yaml ? 'YAML' : 'not JSON'}. Only OpenAPI 3.x descriptions as JSON are supported.`,
      );
    }
  }
  if (!isObject(spec) || !/^3\./.test(str(spec.openapi))) {
    const what =
      isObject(spec) && spec.swagger
        ? 'This is Swagger 2.0. '
        : 'This is not an OpenAPI description. ';
    throw new Error(`probe.openApi: ${what}Only OpenAPI 3.x descriptions as JSON are supported.`);
  }
  return new Api({ spec, headers: own, base, origin, documentUrl });
}
