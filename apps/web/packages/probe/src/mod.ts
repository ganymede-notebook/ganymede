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

/**
 * Headers and query parameters that a description names as API keys, as plain
 * names: hidden by name from then on (`learnNames`).
 */
const namedHeaders = new Set<string>();
const namedQuery = new Set<string>();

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

const weakName = (name: string) => {
  const plain = plainName(lastName(name));
  // A description's API key is one, whatever it is called.
  return WEAK_NAMES.has(plain) && !namedQuery.has(plain);
};

function secretName(name: string, names: Set<string>): boolean {
  const listed = (part: string) =>
    names.has(plainName(part)) || (names === SECRET_PARAMS && namedQuery.has(plainName(part)));
  // `user[password]` is a password too.
  return listed(name) || (/[[\].]/.test(name) && listed(lastName(name)));
}

/** A header that holds a credential whatever any description says. */
function builtinHeader(name: string): boolean {
  const n = name.toLowerCase().replaceAll('_', '-');
  return (
    /^(authorization|proxy-authorization|cookie|set-cookie|x-api-key|api-key|apikey)$/.test(n) ||
    /token|secret|password|passwd|api-?key|credential/.test(n) ||
    n.split('-').includes('auth')
  );
}

const sensitiveHeader = (name: string) => builtinHeader(name) || namedHeaders.has(plainName(name));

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
 * in an object or array value counts. A name may be written with `\u` escapes.
 */
function jsonFields(text: string, names: Set<string>): Credential[] {
  const found: Credential[] = [];
  let done = 0;
  for (const match of text.matchAll(/"((?:[^"\\\n]|\\u[\da-f]{4}){1,100})"\s*:\s*/gi)) {
    const name = match[1]!.replace(/\\u(.{4})/g, (_, hex: string) =>
      String.fromCharCode(parseInt(hex, 16)),
    );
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
  // A URL's parameters are under the parameter names, also in an answer.
  const inUrls = names && names !== SECRET_FIELDS ? names : SECRET_PARAMS;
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
    if (!json && !secretName(name, inUrls)) continue;
    checked = endOf(text, from, VALUE_END);
    const pair = pairFound(text, name, from, checked, inUrls, false);
    if (pair) {
      found.push(pair);
      MARK.lastIndex = checked;
    }
  }
  return [...found, ...pairs];
}

// One text is learnt from and then hidden, often more than once.
let last:
  { text: string; names: Set<string> | null; form: boolean; found: Credential[] } | undefined;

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
/** Long secrets that start alike. */
interface Long {
  /** In order, for a binary search. */
  list: Short[];
  longest: number;
}
interface Index {
  size: number;
  /** In order, for a binary search. */
  short: Short[];
  /** By the hash of their first `HEAD` characters. */
  long: Map<number, Long>;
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
  /** Adds a secret to a list in order, linked to the longest one it starts with. */
  const add = (list: Short[], secret: string) => {
    let before = list.at(-1);
    while (before && !secret.startsWith(before.secret)) before = before.within;
    list.push({ secret, within: before });
  };
  for (const secret of [...remembered].sort()) {
    if (secret.length > HEAD) {
      const hash = hashOf(secret, HEAD);
      let alike = long.get(hash);
      if (!alike) long.set(hash, (alike = { list: [], longest: 0 }));
      add(alike.list, secret);
      alike.longest = Math.max(alike.longest, secret.length);
      continue;
    }
    add(short, secret);
    starts[slot(hashOf(secret, MIN_SECRET))] = 1;
  }
  return (index = { size: remembered.size, short, long, starts });
}

/** The longest secret in `list`, none over `size` long, that `text` has at `at`. */
function secretAt(list: Short[], text: string, at: number, size: number): string | undefined {
  const here = text.slice(at, at + size);
  let low = 0;
  let high = list.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (list[middle]!.secret <= here) low = middle + 1;
    else high = middle;
  }
  // What `here` starts with sorts before it, and starts all that is between.
  let found: Short | undefined = list[low - 1];
  while (found && !here.startsWith(found.secret)) found = found.within;
  return found?.secret;
}

/**
 * Long secrets are looked up at each place where one may start, while that
 * compares no more than this many characters, or four times the text's.
 */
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
      const found = secretAt(short, text, from, HEAD);
      if (found) add(from, found.length);
    }
  }
  if (long.size && text.length > HEAD) {
    const hash = new Rolling(HEAD);
    const places = new Map<number, number[]>();
    const budget = Math.max(MANY_CHARACTERS, 4 * text.length);
    // With more places than this, a group is over the budget whatever it holds.
    const most = Math.ceil(budget / HEAD);
    for (let at = 0; at < text.length; at++) {
      const value = hash.take(text, at);
      if (at + 1 < HEAD || !long.has(value)) continue;
      const known = places.get(value);
      if (!known) places.set(value, [at + 1 - HEAD]);
      else if (known.length < most) known.push(at + 1 - HEAD);
    }
    for (const [value, starting] of places) {
      const { list, longest } = long.get(value)!;
      run = undefined;
      // Those up to this length are looked up. Mostly there is one place for each
      // secret, but a text that repeats itself may have millions.
      let within = 0;
      if (starting.length < most) {
        within = Math.min(longest, Math.floor(budget / starting.length));
        for (const from of starting) {
          const found = secretAt(list, text, from, within);
          if (found) add(from, found.length);
        }
      }
      if (longest <= within) continue;
      for (const { secret } of list) {
        if (secret.length <= within) continue;
        run = undefined;
        for (const from of placesOf(text, secret)) add(from, secret.length);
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
function table(
  head: string[],
  rows: string[][],
  classOf?: (row: number, column: number) => string | undefined,
): Output {
  const shown = rows.slice(0, MAX_ROWS);
  const left = rows.length - shown.length;
  const more = left ? `and ${left} more` : '';
  // "14 of 14" on two lines is hard to read.
  const whole = head.indexOf('Has a value');
  const row = (cells: string[], tag: string, at?: number) => {
    const cell = (c: string, i: number) => {
      const name = i === whole ? 'nw' : at === undefined ? undefined : classOf?.(at, i);
      return `<${tag}${name ? ` class="${name}"` : ''}>${esc(c)}</${tag}>`;
    };
    return `<tr>${cells.map(cell).join('')}</tr>`;
  };
  return {
    html:
      `<table>${row(head, 'th')}${shown.map((r, i) => row(r, 'td', i)).join('')}</table>` +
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

/** The headers to send. The runtime's own message for a bad one quotes its value. */
function sendable(given: [string, string][]): Headers {
  const headers = new Headers();
  for (const [name, value] of given) {
    try {
      headers.append(name, value);
    } catch {
      throw new Error(`the ${cut(scrub(String(name)), 60)} header can't be sent as it is`);
    }
  }
  return headers;
}

/** An error's message and its causes, learnt from and not yet hidden. */
function learnReason(error: unknown, otherwise: string): string {
  const parts: string[] = [];
  let at = error as { message?: unknown; code?: unknown; cause?: unknown; errors?: unknown[] };
  for (let i = 0; at && i < 5; i++) {
    const text = String(at.message || at.code || (typeof at === 'string' ? at : ''));
    if (text && !parts.includes(text)) parts.push(text);
    at = (at.cause ?? at.errors?.[0]) as typeof at;
  }
  const reason = parts.join(': ') || otherwise;
  learnText(reason, SECRET_PARAMS, false);
  return reason;
}

const hideReason = (reason: string) => cut(hideText(reason, SECRET_PARAMS), 1000);

/** An error's reason, to show. */
const reasonOf = (error: unknown, otherwise = 'the request failed') =>
  hideReason(learnReason(error, otherwise));

/** The replies whose body is not the JSON their content type says it is. */
const unparsed = new WeakSet<Reply>();

/** The errors of calls that got no answer, each with its reason. */
const unanswered = new WeakMap<Error, string>();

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
  const failure = (reason: string) =>
    new Error(`probe.fetch: ${scrub(method)} ${scrub(shownUrl)} failed: ${reason}`);
  const given = headerEntries(init.headers);
  for (const [name, value] of given) learnHeader(name, value, true);
  let headers: Headers;
  try {
    headers = sendable(given);
  } catch (error) {
    throw failure((error as Error).message);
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
    const reason = reasonOf(error) + cors;
    const failed = failure(reason);
    unanswered.set(failed, reason);
    throw failed;
  }
  const ms = Math.round(performance.now() - start);
  const data = readData(bytes, response.headers);
  // A text where JSON was promised: it is either a JSON text, or no JSON at all.
  const notJson =
    typeof data === 'string' &&
    isJsonType(mimeOf(response.headers)) &&
    attempt(() => JSON.parse(new TextDecoder().decode(bytes)) as unknown) === undefined;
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
  if (notJson) unparsed.add(reply);
  return { reply, finalUrl };
}

/**
 * `fetch`, with a card under the cell. A plain object or array `body` goes as
 * JSON. `user:password@` in the URL goes as a Basic `Authorization` header.
 * The signal is the cell's (`ganymede.signal`), as well as `init.signal`.
 */
export async function fetch(url: string | URL, init: Init = {}): Promise<Reply> {
  return (await send(url, init, true)).reply;
}

/* ------------------------------------------------------------------ checks */

interface Tested {
  name: string;
  passed: boolean;
  reason: string;
}

/** Named tests and how each went: see `check`. */
export class Check {
  readonly passed: boolean;
  readonly failed: string[];
  readonly #name: string;
  readonly #tests: Tested[];
  constructor(name: string, tests: Tested[]) {
    this.#name = name;
    this.#tests = tests;
    this.failed = tests.filter(t => !t.passed).map(t => t.name);
    this.passed = !this.failed.length;
  }
  [DISPLAY]() {
    const title = show(this.#name);
    const count = `${this.#tests.length - this.failed.length} of ${this.#tests.length} passed`;
    const shown = this.#tests.slice(0, MAX_ROWS);
    const left = this.#tests.length - shown.length;
    const lines = shown.map(({ name, passed, reason }) => {
      const mark = passed ? '✓ pass' : '✗ FAIL';
      const rest = `${show(name)}${reason ? `: ${show(reason, 1000)}` : ''}`;
      return { passed, mark, rest };
    });
    const more = left ? [`and ${left} more`] : [];
    return bundle({
      html: [
        `<div class="m">${esc(title)}</div>`,
        `<div class="${this.passed ? 'ok' : 'bad'}">${count}</div>`,
        ...lines.map(
          l =>
            `<div><span class="${l.passed ? 'ok' : 'bad'}">${l.mark}</span> ${esc(l.rest)}</div>`,
        ),
        ...more.map(m => `<div class="dim">${m}</div>`),
      ].join(''),
      text: [title, count, ...lines.map(l => `${l.mark} ${oneLine(l.rest)}`), ...more].join('\n'),
    });
  }
}

/** What a test gave, when that is neither true nor false. */
function kindOf(value: unknown): string {
  if (value === null || value === undefined) return String(value);
  if (Array.isArray(value)) return 'an array';
  const type = typeof value;
  return type === 'object' ? 'an object' : `a ${type}`;
}

/**
 * Runs named tests, in order, and shows which passed: only `true` does. The
 * outcome is published as the named result `name`, which `ganymede execute
 * --expect` can test. A failed test is not an error.
 */
export async function check(
  name: string,
  tests: Record<string, unknown | (() => unknown | Promise<unknown>)>,
): Promise<Check> {
  if (typeof name !== 'string' || !name) throw new Error('probe.check: give the check a name');
  const all = Object.entries(tests);
  if (!all.length) throw new Error(scrub(`probe.check: ${show(name)} has no tests`));
  // A promise given as a test is awaited in its turn: until then, no one else.
  for (const [, test] of all) {
    if (!(test instanceof Promise)) continue;
    test.catch(() => {
      // Not lost: the loop below awaits it and shows why it failed.
    });
  }
  const signal = kernelSignal();
  const ran: { test: string; passed: boolean; gave?: string; thrown?: { error: unknown } }[] = [];
  for (const [test, run] of all) {
    let passed = false;
    let gave: string | undefined;
    let thrown: { error: unknown } | undefined;
    try {
      const got: unknown = await (typeof run === 'function' ? (run as () => unknown)() : run);
      passed = got === true;
      if (typeof got !== 'boolean') gave = `gave ${kindOf(got)}, not true or false`;
    } catch (error) {
      thrown = { error };
    }
    // An interrupt stops the check: it is no test's failure.
    if (signal?.aborted) throw signal.reason;
    ran.push({ test, passed, gave, thrown });
  }
  // Learnt from every message before any name or reason is hidden.
  const read = ran.map(({ gave, thrown, ...rest }) => ({
    ...rest,
    reason: thrown ? learnReason(thrown.error, 'it threw') : (gave ?? ''),
  }));
  const tested = read.map(({ test, passed, reason }) => ({
    name: scrub(test),
    passed,
    reason: hideReason(reason),
  }));
  const made = new Check(scrub(name), tested);
  const { jupyter } = globalThis as {
    jupyter?: { result?: (name: string, value: unknown) => void };
  };
  jupyter?.result?.(scrub(name), { passed: made.passed, failed: [...made.failed] });
  return made;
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

/** An object's own value: a parameter may be named `constructor` or `__proto__`. */
const ownValue = (object: object | undefined, name: string): unknown =>
  object && Object.hasOwn(object, name) ? (object as Record<string, unknown>)[name] : undefined;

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
/** The parameters of a media type, each to be compared as it is. */
const mediaParams = (type: string) =>
  type
    .toLowerCase()
    .split(';')
    .slice(1)
    .map(part => part.replace(/[\s"]/g, ''))
    .filter(Boolean);

/** What one `$ref` names, which may have a `$ref` of its own. */
function pointed(spec: Json, ref: string): Json {
  if (!ref.startsWith('#/')) return undefined;
  let target: Json = spec;
  for (const part of ref.slice(2).split('/')) {
    const key = decodePart(part).replaceAll('~1', '/').replaceAll('~0', '~');
    target =
      (isObject(target) || Array.isArray(target)) && Object.hasOwn(target, key)
        ? (target as Json)[key]
        : undefined;
  }
  return target;
}

/** What a `$ref` points to; `{ $unresolved: name }` when it can't be followed. */
function resolve(spec: Json, value: Json, seen = new Set<string>()): Json {
  while (isObject(value) && typeof value.$ref === 'string') {
    const ref = value.$ref;
    const target = seen.has(ref) ? undefined : pointed(spec, ref);
    if (target === undefined) {
      const name = ref.slice(2).split('/').at(-1)!;
      return { $unresolved: decodePart(name).replaceAll('~1', '/').replaceAll('~0', '~') || ref };
    }
    seen.add(ref);
    value = target;
  }
  return value;
}

/** A schema with its `$ref` followed and its `allOf` parts merged in. */
function flatten(spec: Json, schema: Json, seen = new Set<string>()): Json {
  const ref = isObject(schema) && typeof schema.$ref === 'string' ? schema.$ref : undefined;
  const next = ref === undefined || seen.has(ref) ? undefined : pointed(spec, ref);
  // One `$ref` at a time: each in a chain may have keywords beside it.
  const found =
    next === undefined ? resolve(spec, schema, seen) : flatten(spec, next, seen.add(ref!));
  if (!isObject(found)) return {};
  const merged: Json = { ...found, required: [...listOf(found.required)] };
  if (isObject(found.properties)) merged.properties = { ...found.properties };
  else delete merged.properties;
  delete merged.allOf;
  const parts = [...listOf(found.allOf)];
  // In 3.1 a `$ref` may have keywords beside it: they win over what it names.
  let beside: Json;
  if (isObject(schema) && schema.$ref && Object.keys(schema).length > 1) {
    beside = { ...schema };
    delete beside.$ref;
    parts.push(beside);
  }
  for (const part of parts) {
    const flat = flatten(spec, part, new Set(seen));
    if (flat.properties) merged.properties = { ...merged.properties, ...flat.properties };
    merged.required.push(...listOf(flat.required));
    for (const [key, v] of Object.entries(flat)) {
      if (['properties', 'required'].includes(key)) continue;
      if (part === beside) merged[key] = v;
      else merged[key] ??= v;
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
  const flat = notNull(spec, schema);
  const values = listOf(flat.enum ?? (flat.items ? notNull(spec, flat.items).enum : undefined));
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
  keys: Keys;
}

/** What a case sent, short, its credentials hidden by their names. */
function sentOf(options: CallOptions, body: unknown, type: string | undefined): string {
  const parts: string[] = [];
  const said = (value: unknown): string => {
    const json = asJson(value);
    if (typeof json === 'string') return hideText(json, SECRET_PARAMS);
    if (typeof json !== 'object') return scrub(str(json));
    if (Array.isArray(json) && json.length && json.every(v => typeof v !== 'object')) {
      return json.map(said).join(',');
    }
    const copy = attempt(() => JSON.parse(toJson(json)) as unknown);
    return copy === undefined ? MASK : JSON.stringify(clean(copy, SECRET_PARAMS));
  };
  for (const [given, secret] of [
    [Object.entries(options.path ?? {}), (name: string) => secretName(name, SECRET_PARAMS)],
    [Object.entries(options.query ?? {}), (name: string) => secretName(name, SECRET_PARAMS)],
    [headerEntries(options.headers), sensitiveHeader],
  ] as const) {
    for (const [name, value] of given) {
      if (value === undefined || value === null) continue;
      parts.push(`${scrub(name)}=${secret(name) ? MASK : said(value)}`);
    }
  }
  if (body !== undefined && body !== null) {
    const headers = new Headers(type === undefined ? [] : [['content-type', type]]);
    const { shown } = encodeBody(body, headers);
    parts.push(`body ${typeof shown === 'string' ? shown : JSON.stringify(shown)}`);
  }
  return cut(oneLine(parts.join(' ')), 200);
}

const firstText = (values: unknown[]) =>
  values.find((v): v is string => typeof v === 'string' && v.trim() !== '');

/**
 * What an error answer says is wrong with each input: a list under a name such
 * as `errors` or `parameterErrors`, or an object of them by field.
 */
function problemsOf(answer: Record<string, Json>): string[] {
  for (const [key, value] of Object.entries(answer)) {
    if (!/(errors?|details?|issues|violations)$/i.test(key)) continue;
    const items: [unknown, Json][] = Array.isArray(value)
      ? value.map(item => [undefined, item])
      : /s$/i.test(key) && isObject(value)
        ? Object.entries(value).map(([name, item]) => [name, [item].flat()[0]])
        : [];
    const found = items.flatMap(([name, item]) => {
      const message = firstText([item, item?.message, item?.msg, item?.detail, item?.title]);
      if (message === undefined) return [];
      const loc = Array.isArray(item?.loc) ? item.loc.map(str).join('.') : undefined;
      const about = firstText([
        name,
        item?.parameter,
        item?.param,
        item?.field,
        item?.path,
        loc,
        item?.source?.parameter,
        item?.source?.pointer,
      ]);
      // By itself first: with a name before it, a form is not seen as one.
      const said = hideText(message);
      return [about === undefined ? said : `${about}: ${said}`];
    });
    if (found.length) return found;
  }
  return [];
}

/** What an answer says, in one line: of an error its message, else what it holds. */
function saysOf(reply: Reply): string {
  const data = reply.data as Json;
  if (!reply.ok) {
    const at: Json = isObject(data) ? data : {};
    const message = firstText([
      at.detail,
      at.message,
      at.error_description,
      at.error,
      at.error?.message,
      at.title,
    ]);
    const problems = problemsOf(at);
    // "Bad Request" says no more than the status does.
    const general = [reply.statusText, at.title].some(
      v => typeof v === 'string' && v.toLowerCase() === message?.toLowerCase(),
    );
    const found = [
      ...(message !== undefined && !(general && problems.length) ? [message] : []),
      ...problems.slice(0, 1),
    ].map(part => cut(oneLine(hideText(part)), MAX_STRING / 2));
    const more = problems.length > 1 ? `, and ${problems.length - 1} more` : '';
    if (found.length) return found.join(': ') + more;
  }
  // A text is read as its content type says, as in the card: it may be a form.
  const mime = mediaType(reply.header('content-type') ?? '');
  const hidden =
    typeof data === 'string' ? hideText(data, SECRET_FIELDS, isForm(data, mime)) : undefined;
  if (!reply.ok && hidden?.trim()) {
    return cut(
      hidden
        .split('\n')
        .map(line => line.trim())
        .find(Boolean)!,
    );
  }
  if (data === null && !reply.bytes) return 'No body';
  const node = look(hidden ?? data);
  if ('leaf' in node) return node.leaf;
  return node.summary.charAt(0).toUpperCase() + node.summary.slice(1);
}

export interface Case {
  case: string;
  sent: string;
  status: number | 'failed';
  says: string;
  /** `null` when no answer came. */
  ms: number | null;
}

/** Several inputs to one operation: see `Api.cases`. */
export class Cases {
  readonly rows: Case[];
  readonly #operation: string;
  readonly #replies: Record<string, Reply>;
  constructor(operation: string, rows: Case[], replies: Record<string, Reply>) {
    this.#operation = operation;
    this.rows = rows;
    this.#replies = replies;
  }

  /** The reply of each case that got one, by its name. */
  get replies(): Record<string, Reply> {
    return this.#replies;
  }

  [DISPLAY]() {
    const statusText = new Map(
      Object.values(this.#replies).map(r => [r.status, scrub(r.statusText)]),
    );
    const rows = this.rows.map(r => [
      show(r.case),
      scrub(r.sent),
      r.status === 'failed' ? r.status : `${r.status} ${statusText.get(r.status) ?? ''}`.trim(),
      scrub(r.says),
    ]);
    const out = table(['Case', 'Sent', 'Status', 'What it says'], rows, (row, column) => {
      const { status } = this.rows[row]!;
      if (column !== 2) return undefined;
      return status !== 'failed' && status >= 200 && status < 300 ? 'ok' : 'bad';
    });
    const title = `${scrub(this.#operation)} · ${plural(this.rows.length, 'case')}`;
    return bundle({
      html: `<div class="m">${esc(title)}</div>${out.html}`,
      text: `${title}\n${out.text}`,
    });
  }
}

export interface Covered {
  operation: string;
  called: number;
  statuses: string;
}

/** Which operations were called: see `Api.coverage`. */
export class Coverage {
  readonly rows: Covered[];
  constructor(rows: Covered[]) {
    this.rows = rows;
  }
  [DISPLAY]() {
    const called = this.rows.filter(r => r.called).length;
    const title = `${called} of ${plural(this.rows.length, 'operation')} called`;
    const out = table(
      ['Operation', 'Called', 'Statuses'],
      this.rows.map(r => [show(r.operation), String(r.called), r.statuses]),
    );
    return bundle({
      html: `<div class="m">${title}</div>${out.html}`,
      text: `${title}\n${out.text}`,
    });
  }
}

/* ------------------------------------------------------------- differences */

/** The most levels of a value, and values, that are compared with a schema. */
const MAX_COMPARED_LEVELS = 64;
const MAX_COMPARED = 100_000;
/** The most schemas inside schemas, at those levels, and different problems. */
const MAX_NESTED = 128;
const MAX_PROBLEMS = 1000;

export interface Difference {
  at: string;
  problem: string;
  count: number;
}

/** Where an answer and the description disagree: see `Api.differences`. */
export class Differences {
  readonly rows: Difference[];
  /** What was compared, and where the comparison stopped. */
  readonly #title: string;
  readonly #notes: string[];
  constructor(rows: Difference[], title: string, notes: string[] = []) {
    this.rows = rows;
    this.#title = title;
    this.#notes = notes;
  }
  [DISPLAY]() {
    const title = scrub(this.#title);
    const out = this.rows.length
      ? table(
          ['At', 'Problem', 'Count'],
          this.rows.map(r => [scrub(r.at), scrub(r.problem), String(r.count)]),
        )
      : { html: '', text: '' };
    return bundle({
      html: [
        `<div class="m">${esc(title)}</div>`,
        // Before the table: the plain text of a long one is cut.
        ...this.#notes.map(n => `<div class="dim">${esc(n)}</div>`),
        out.html,
      ].join(''),
      text: [title, ...this.#notes, out.text].filter(Boolean).join('\n'),
    });
  }
}

/** The schemas that all apply to one value: `$ref`s followed, `allOf` parts too. */
interface Expanded {
  nodes: Json[];
  properties: Map<string, Json[]>;
  required: Set<string>;
  /** A field that no property names may be there. */
  open: boolean;
  /** No field but those that properties name may be there. */
  closed: boolean;
  /** Its schema is `false`: nothing fits. */
  never: boolean;
  /** Schemas of the fields no property names. */
  additional: Json[];
  /** How many first items have a schema of their own. */
  prefix: number;
  choices: Json[][];
  nullable: boolean;
  /** Every branch of its choices is in it too: all that describes the value. */
  union: boolean;
  /** Those of its fields and items, made when first needed. */
  fields: Map<string, Expanded>;
  items: Map<number, Expanded>;
  extra: Expanded | undefined;
}

/** Whether a branch lets an object have any field: it says nothing of them. */
function anyFields(of: Expanded): boolean {
  if (of.never || of.properties.size || of.required.size || of.choices.length) return false;
  return of.nodes.every(
    node =>
      node.additionalProperties !== false &&
      node.const === undefined &&
      node.enum === undefined &&
      (node.type === undefined || [node.type].flat().includes('object')),
  );
}

function expand(spec: Json, schemas: Json[], union = false): Expanded {
  const made: Expanded = {
    nodes: [],
    properties: new Map(),
    required: new Set(),
    open: false,
    closed: false,
    never: false,
    additional: [],
    prefix: 0,
    choices: [],
    nullable: false,
    union,
    fields: new Map(),
    items: new Map(),
    extra: undefined,
  };
  const seen = new Set<unknown>();
  const todo = [...schemas].reverse();
  while (todo.length) {
    const schema = todo.pop();
    if (schema === false) made.never = true;
    if (!isObject(schema) || seen.has(schema)) continue;
    seen.add(schema);
    if (typeof schema.$ref === 'string') {
      // In 3.1 a `$ref` may have keywords beside it.
      const rest = { ...schema };
      delete rest.$ref;
      if (Object.keys(rest).length) todo.push(rest);
      // What can't be followed, to its end, may name any field.
      if (resolve(spec, schema)?.$unresolved !== undefined) made.open = true;
      // One step: what it names may have keywords beside a `$ref` too.
      todo.push(pointed(spec, schema.$ref));
      continue;
    }
    made.nodes.push(schema);
    todo.push(...[...listOf(schema.allOf)].reverse());
    for (const [name, child] of Object.entries(schema.properties ?? {})) {
      const known = made.properties.get(name);
      if (known) known.push(child);
      else made.properties.set(name, [child]);
    }
    for (const name of listOf(schema.required)) made.required.add(String(name));
    const more = schema.additionalProperties;
    // Which fields a pattern takes isn't checked, nor what these keywords say.
    const unchecked = ['patternProperties', 'if', 'dependentSchemas', 'not'];
    if (more === true || isObject(more) || unchecked.some(k => schema[k] !== undefined)) {
      made.open = true;
    }
    if (more === false && !schema.patternProperties) made.closed = true;
    if (isObject(more) && !schema.patternProperties) made.additional.push(more);
    made.prefix = Math.max(made.prefix, listOf(schema.prefixItems).length);
    for (const list of [schema.oneOf, schema.anyOf]) {
      if (!Array.isArray(list) || !list.length) continue;
      made.choices.push(list);
      if (!union) continue;
      todo.push(...list);
      if (list.some(branch => anyFields(expand(spec, [branch])))) made.open = true;
    }
    if (schema.nullable === true) made.nullable = true;
  }
  return made;
}

/** A field or, with no name, an item: a path from its end. */
interface Step {
  name: string | undefined;
  up: Step | undefined;
}

/** A JSON value against a schema. Values are not kept, only types and names. */
function compare(spec: Json, value: unknown, schema: Json) {
  const problems = new Map<string, Difference>();
  const names = new Map<string, string>();
  let left = MAX_COMPARED;
  let deep = false;
  let unlisted = false;

  const pathOf = (step: Step | undefined): string => {
    const steps: Step[] = [];
    for (let at = step; at; at = at.up) steps.push(at);
    let path = '';
    for (const { name } of steps.reverse()) {
      if (name === undefined) path += '[]';
      else {
        let shown = names.get(name);
        if (shown === undefined) names.set(name, (shown = show(name, 100)));
        path += path ? `.${shown}` : shown;
      }
    }
    return path || 'body';
  };
  const add = (step: Step | undefined, problem: string) => {
    const at = pathOf(step);
    const key = JSON.stringify([at, problem]);
    const known = problems.get(key);
    if (known) known.count++;
    else if (problems.size < MAX_PROBLEMS) problems.set(key, { at, problem, count: 1 });
    else unlisted = true;
  };

  const single = new WeakMap<object, Expanded>();
  const one = (branch: Json): Expanded => {
    let made = isObject(branch) ? single.get(branch) : undefined;
    if (!made) {
      made = expand(spec, [branch]);
      if (isObject(branch)) single.set(branch, made);
    }
    return made;
  };
  const field = (of: Expanded, name: string): Expanded => {
    let made = of.fields.get(name);
    if (!made) {
      of.fields.set(name, (made = expand(spec, of.properties.get(name) ?? [], of.union)));
    }
    return made;
  };
  /** A field, by its own schemas or else those of the fields no property names. */
  const child = (of: Expanded, name: string): Expanded =>
    of.properties.has(name) || !of.additional.length
      ? field(of, name)
      : (of.extra ??= expand(spec, of.additional, of.union));
  const item = (of: Expanded, i: number): Expanded => {
    const at = Math.min(i, of.prefix);
    let made = of.items.get(at);
    if (!made) {
      const schemas = of.nodes.map(n => listOf(n.prefixItems)[at] ?? n.items);
      of.items.set(at, (made = expand(spec, schemas, of.union)));
    }
    return made;
  };
  const same = (a: unknown, b: unknown, level: number): boolean => {
    if (a === b) return true;
    if (level > MAX_COMPARED_LEVELS || --left < 0) return true;
    if (typeof a !== 'object' || typeof b !== 'object' || !a || !b) return false;
    const keys = Object.keys(a);
    if (Array.isArray(a) !== Array.isArray(b) || keys.length !== Object.keys(b).length) {
      return false;
    }
    return keys.every(k => Object.hasOwn(b, k) && same((a as Json)[k], (b as Json)[k], level + 1));
  };
  const sets = new WeakMap<unknown[], Set<unknown>>();
  const allows = (allowed: unknown[], at: unknown) => {
    if (typeof at === 'object' && at !== null) return allowed.some(v => same(at, v, 0));
    let set = sets.get(allowed);
    if (!set) sets.set(allowed, (set = new Set(allowed)));
    return set.has(at);
  };

  /**
   * Whether `at` fits. With `report` every problem is told; without it, as
   * for a `oneOf` branch, the first one ends the walk.
   */
  const walk = (
    at: unknown,
    of: Expanded,
    /** All that describes this value, wherever it is said. */
    all: Expanded,
    step: Step | undefined,
    level: number,
    nested: number,
    known: { has(name: string): boolean } | undefined,
    secret: boolean,
    report: boolean,
  ): boolean => {
    if (left <= 0) return true;
    left--;
    if (level > MAX_COMPARED_LEVELS || nested > MAX_NESTED) {
      deep = true;
      return true;
    }
    if (at === null && of.nullable) return true;
    let fits = true;
    const problem = (where: Step | undefined, what: () => string) => {
      fits = false;
      if (report) add(where, what());
    };
    const done = () => (!report && !fits) || left <= 0;
    if (of.never) {
      problem(step, () => "isn't allowed");
      return false;
    }
    const got = typeOf(at);
    for (const node of of.nodes) {
      const types = [node.type].flat().filter(t => typeof t === 'string') as string[];
      if (
        types.length &&
        !types.includes(got) &&
        !(got === 'integer' && types.includes('number'))
      ) {
        problem(step, () => `is ${got}, described as ${show(types.join(' or '))}`);
        return false;
      }
    }
    const refused = of.nodes.some(
      node =>
        (node.const !== undefined && !allows([node.const], at)) ||
        (Array.isArray(node.enum) && !allows(node.enum, at)),
    );
    if (refused) {
      problem(step, () => {
        const what =
          at !== null && typeof at === 'object'
            ? `an ${got}`
            : secret
              ? MASK
              : typeof at === 'string'
                ? JSON.stringify(cut(hideText(at), 60))
                : scrub(String(at));
        return `is ${what}, not one of the described values`;
      });
    }
    if (got === 'object') {
      const object = at as Record<string, unknown>;
      for (const name of of.required) {
        if (done()) break;
        left--;
        if (Object.hasOwn(object, name)) continue;
        if (child(all, name).nodes.some(n => n.writeOnly === true)) continue;
        problem({ name, up: step }, () => 'is required, but missing');
      }
      // A field no property names isn't told here (see `describe`), but a
      // branch that allows no other doesn't fit with one.
      for (const [name, value] of Object.entries(object)) {
        if (done()) break;
        let below: Expanded | undefined;
        if (of.properties.has(name)) below = field(of, name);
        else if (of.closed) fits = false;
        else if (!known?.has(name) && of.additional.length) below = child(of, name);
        if (!below) {
          left--;
          continue;
        }
        const next = { name, up: step };
        const hidden = secret || secretName(name, SECRET_FIELDS);
        const inner = child(all, name);
        if (!walk(value, below, inner, next, level + 1, nested + 1, undefined, hidden, report)) {
          fits = false;
        }
      }
    } else if (got === 'array') {
      for (const [i, value] of (at as unknown[]).entries()) {
        if (done()) break;
        const below = item(of, i);
        if (!below.nodes.length && !below.never) continue;
        const next = { name: undefined, up: step };
        const inner = item(all, i);
        if (!walk(value, below, inner, next, level + 1, nested + 1, undefined, secret, report)) {
          fits = false;
        }
      }
    }
    for (const list of of.choices) {
      if (done()) break;
      // What is described around a branch isn't one of its additional fields.
      const around = known ?? (of.properties.size ? of.properties : undefined);
      const fitsOne = list.some(branch =>
        walk(at, one(branch), all, step, level, nested + 1, around, secret, false),
      );
      // With nothing left, a branch wasn't really tried.
      if (!fitsOne && left > 0) {
        problem(step, () => {
          const tried = list.slice(0, 10).map(b => refName(b) ?? typeName(spec, b));
          const more = list.length > tried.length ? ', …' : '';
          return `fits none of: ${show(tried.join(', '))}${more}`;
        });
      }
    }
    return fits;
  };

  const all = expand(spec, [schema], true);
  let toSee = MAX_COMPARED;
  /**
   * The fields that nothing describes: each is judged once, against every
   * schema and branch that could. It has its own bounds, as large.
   */
  const describe = () => {
    const visit = (at: unknown, all: Expanded, step: Step | undefined, level: number) => {
      if (level > MAX_COMPARED_LEVELS) deep = true;
      if (level > MAX_COMPARED_LEVELS || toSee-- <= 0) return;
      if (Array.isArray(at)) {
        for (const [i, value] of at.entries()) {
          visit(value, item(all, i), { name: undefined, up: step }, level + 1);
        }
      } else if (typeOf(at) === 'object') {
        for (const [name, value] of Object.entries(at as object)) {
          const next = { name, up: step };
          const known = all.properties.has(name) || all.additional.length;
          if (!known && (all.properties.size || all.closed) && !all.open)
            add(next, "isn't described");
          visit(value, child(all, name), next, level + 1);
        }
      }
    };
    visit(value, all, undefined, 0);
  };

  walk(value, one(schema), all, undefined, 0, 0, undefined, false, true);
  describe();
  const notes = [
    ...(left <= 0 || toSee < 0
      ? [`Stopped after ${MAX_COMPARED.toLocaleString('en-US')} values: there may be more.`]
      : []),
    ...(deep ? [`Not compared below ${MAX_COMPARED_LEVELS} levels.`] : []),
    ...(unlisted ? [`Only the first ${MAX_PROBLEMS} differences are listed.`] : []),
  ];
  return { rows: [...problems.values()], notes };
}

/** The operation of each reply that `call` and `cases` made. */
const operationOf = new WeakMap<Reply, string>();

/** Whether a request body, as it is sent, holds a credential. */
function holdsSecret(body: unknown, names = SECRET_PARAMS): boolean {
  if (tag(body) === 'String' || tag(body) === 'URLSearchParams') {
    return credentials(String(body), names, true).length > 0;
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
      if (typeof name === 'string' && child != null && secretName(name, names)) return true;
      todo.push(child);
    }
  }
  return false;
}

/* -------------------------------------------------------------------- form */

/**
 * The view of the form's widget, as source: anywidget runs it in the browser.
 * Text goes in as text. Only the reply's card, which this module escaped, is
 * set as HTML. What is typed goes to the kernel in a message, never into the
 * model's state, which the notebook saves.
 */
const FORM_VIEW = `export default {
  render({ model, el }) {
    const doc = el.ownerDocument;
    const make = (tag, text, name) => {
      const node = doc.createElement(tag);
      if (text !== undefined) node.textContent = text;
      if (name) node.className = name;
      return node;
    };
    const id = 'gm-probe-' + Math.random().toString(36).slice(2, 8);
    const root = make('div', undefined, 'gm-probe-form');
    // JupyterLab's shortcuts leave the keys in here alone.
    root.setAttribute('data-lm-suppress-shortcuts', 'true');
    const title = make('div');
    title.append(make('span', model.get('method'), 'm'), ' ', make('code', model.get('path')));
    const form = make('form');
    const inputs = [];
    const add = (input, label, about) => {
      const row = make('div', undefined, 'field');
      input.id = id + '-' + form.childElementCount;
      const name = make('label', label);
      name.htmlFor = input.id;
      row.append(name, input);
      if (about) {
        const small = make('small', about, 'dim');
        small.id = input.id + '-about';
        input.setAttribute('aria-describedby', small.id);
        row.append(small);
      }
      form.append(row);
      return input;
    };
    (model.get('fields') || []).forEach((field) => {
      const input = make(field.choices ? 'select' : 'input');
      if (field.choices) {
        ['', ...field.choices].forEach((choice) => {
          const option = make('option', choice || (field.set ? 'set in the notebook' : ''));
          option.value = choice;
          input.append(option);
        });
      } else {
        input.type = field.secret ? 'password' : 'text';
        input.placeholder = field.set ? 'set in the notebook' : field.type;
        input.spellcheck = false;
      }
      input.setAttribute('autocomplete', 'off');
      input.value = field.value;
      input.required = field.required && !field.set;
      inputs.push(add(input, field.name + (field.required ? ' *' : ''), field.about));
    });
    const body = model.get('body');
    let area;
    if (body && body.mode !== 'binary') {
      area = make('textarea');
      area.rows = 6;
      area.spellcheck = false;
      area.placeholder = body.set ? body.hint || 'set in the notebook' : '';
      area.value = body.value;
      area.required = body.required && !body.set;
      add(area, 'Body (' + body.type + ')' + (body.required ? ' *' : ''),
        body.set ? 'Leave it blank to send the body set in the notebook.' : '');
    } else if (body) {
      form.append(make('div', 'The body is ' + body.type + ': use call to send one.', 'dim'));
    }
    const button = make('button', 'Send');
    button.type = 'submit';
    form.append(button);
    const status = make('div');
    status.setAttribute('aria-live', 'polite');
    const card = make('div');
    root.append(title, form, status, card);
    el.append(root);

    let timer;
    const ready = () => {
      clearTimeout(timer);
      button.disabled = false;
      button.textContent = 'Send';
    };
    const show = () => {
      const answer = model.get('answer') || {};
      card.innerHTML = answer.html || '';
      const said = card.querySelector('.ok, .bad');
      status.textContent = answer.error || (answer.html ? 'Answer: ' + (said ? said.textContent : 'received') : '');
      status.className = answer.error ? 'bad' : 'dim';
      ready();
    };
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      if (button.disabled) return;
      button.disabled = true;
      button.textContent = 'Sending…';
      status.textContent = '';
      model.send({
        type: 'send',
        seen: (model.get('answer') || {}).count,
        values: inputs.map((input) => input.value),
        body: area ? area.value : '',
      });
      timer = setTimeout(() => {
        ready();
        status.className = 'dim';
        status.textContent = 'No answer yet: the kernel may be busy or stopped.';
      }, 10000);
    });
    // JupyterLab stops the browser's own submit on Enter.
    form.addEventListener('keydown', (event) => {
      if (event.key !== 'Enter' || event.isComposing || event.target.tagName !== 'INPUT') return;
      event.preventDefault();
      form.requestSubmit();
    });
    model.on('change:answer', show);
    show();
    return () => {
      clearTimeout(timer);
      model.off('change:answer', show);
    };
  },
};
`;

/** The card's look. The answer's card brings its own styles. */
const FORM_CSS = `.gm-probe-form{font:13px/1.5 system-ui,sans-serif;max-width:860px;min-width:0}
.gm-probe-form .m{font-weight:700}.gm-probe-form .dim{opacity:.7}.gm-probe-form .bad{color:#c0392b;font-weight:700}
.gm-probe-form .field{margin:8px 0}.gm-probe-form label{display:block;font-weight:600}
.gm-probe-form small{display:block;overflow-wrap:anywhere}.gm-probe-form code{overflow-wrap:anywhere}
.gm-probe-form input,.gm-probe-form select,.gm-probe-form textarea{box-sizing:border-box;width:100%;max-width:520px;font:inherit;color:inherit;background:transparent;border:1px solid #8888;border-radius:6px;padding:4px 8px}
.gm-probe-form textarea{font:12px/1.5 ui-monospace,Menlo,monospace;max-width:100%}
.gm-probe-form option{color:CanvasText;background:Canvas}
.gm-probe-form button{font:inherit;color:inherit;background:#8882;border:1px solid #8888;border-radius:6px;padding:4px 16px;margin:4px 0;cursor:pointer}
.gm-probe-form button:disabled{opacity:.6;cursor:default}`;

/** A field as the form shows it. All of it is saved in the notebook. */
interface FormField {
  name: string;
  in: string;
  type: string;
  required: boolean;
  about: string;
  choices?: string[];
  /** The choices for each item of a list. */
  itemChoices?: string[];
  /** A credential: typed unseen. */
  secret: boolean;
  /** The kernel holds a starting value that is not shown. */
  set: boolean;
  /** The starting value, when it is shown. */
  value: string;
}

interface FormBody {
  type: string;
  mode: 'json' | 'form' | 'text' | 'binary';
  required: boolean;
  value: string;
  set: boolean;
  /** A body that is not shown, with its secrets masked. */
  hint: string;
}

/** How a typed value becomes the call's. */
interface Typed {
  name: string;
  in: string;
  kind: 'text' | 'array' | 'object' | 'json' | 'bearer' | 'basic';
}

interface FormParts {
  method: string;
  path: string;
  fields: FormField[];
  typed: Typed[];
  body: FormBody | undefined;
  /** A starting body that is form data as text: see `formPairs`. */
  pairs: URLSearchParams | undefined;
}

/** Names of the client's headers that a call leaves out. */
const OMIT = Symbol('omit');
type FormOptions = CallOptions & { [OMIT]?: string[] };

/** A text area gives `\n` for every line end. */
const lines = (text: string) => text.replace(/\r\n?/g, '\n');

/** Whether a text is a JSON object or list. */
const isDocument = (text: string) => {
  const value = attempt(() => JSON.parse(text) as unknown);
  return isObject(value) || Array.isArray(value);
};

/** A JSON number as its sign, digits and power of ten, to compare two spellings. */
function decimal(text: string): string {
  const [, sign = '', whole = '', part = '', power = '0'] =
    /^(-?)(\d+)(?:\.(\d+))?(?:e([+-]?\d+))?$/i.exec(text) ?? [];
  const digits = (whole + part).replace(/^0+/, '');
  let end = digits.length;
  while (end && digits[end - 1] === '0') end--;
  if (!end) return '0';
  return `${sign}${digits.slice(0, end)}e${Number(power) - part.length + digits.length - end}`;
}

/** Whether a JSON text has a number that parsing it would change. */
function losesNumber(json: string): boolean {
  const tokens = /"[^"\\]*(?:\\.[^"\\]*)*"|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g;
  for (const [token] of json.matchAll(tokens)) {
    if (token[0] !== '"' && decimal(token) !== decimal(String(Number(token)))) return true;
  }
  return false;
}

const inexact = (what: string) =>
  new Error(`${what} has a number that can't be kept exactly: write it as a text, in quotes`);

/** Form data as an object, a repeated name as a list. */
function pairsObject(pairs: URLSearchParams): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = {};
  for (const [name, value] of pairs) {
    put(out, name, Object.hasOwn(out, name) ? [out[name]!, value].flat() : value);
  }
  return out;
}

/** The object in a form's text area, as form data. */
function objectPairs(fields: Record<string, unknown>): URLSearchParams {
  const pairs = new URLSearchParams();
  for (const [name, value] of Object.entries(fields)) {
    for (const v of [value].flat()) {
      if (v !== undefined && v !== null) pairs.append(name, asText(v));
    }
  }
  return pairs;
}

/** The call that the typed values make, over the starting options. */
function typedCall(
  parts: FormParts,
  start: CallOptions,
  values: unknown[],
  body: string,
  contentType: boolean,
): FormOptions {
  const path: Record<string, unknown> = { ...start.path };
  const query: Record<string, unknown> = { ...start.query };
  const headers = new Map<string, [string, string]>(
    headerEntries(start.headers).map(([k, v]) => [k.toLowerCase(), [k, v]]),
  );
  const omit: string[] = [];
  parts.typed.forEach(({ name, in: at, kind }, i) => {
    const field = parts.fields[i]!;
    const text = typeof values[i] === 'string' ? (values[i] as string) : '';
    // Unchanged, or blank over a hidden one: the value given in the notebook.
    if (!field.set && field.value !== '' && text === field.value) return;
    const blank = !text.trim();
    if (blank && field.set) return;
    let value: unknown = blank ? undefined : text;
    const bad = () => new Error(`${at}.${show(name)} is not valid JSON`);
    if (!blank && kind === 'array') {
      const items = text
        .split(',')
        .map(item => item.trim())
        .filter(Boolean);
      value = items.length ? items : undefined;
    } else if (!blank && (kind === 'object' || kind === 'json')) {
      const parsed = attempt(() => ({ json: JSON.parse(text) as unknown }));
      if (!parsed) throw bad();
      // A header goes as it is typed, so nothing of it is lost.
      if (at !== 'header' && losesNumber(text)) throw inexact(`${at}.${show(name)}`);
      value = at === 'header' ? text : parsed.json;
    } else if (!blank && kind === 'bearer') {
      // A scheme has a token after it: a token with a space behind it is not one.
      const token = text.trim();
      value = /^[A-Za-z][\w-]*\s+\S/.test(token) ? token : `Bearer ${token}`;
    } else if (!blank && kind === 'basic') {
      // A password may end in a space: only a whole header is trimmed.
      value = /^\s*basic\s+\S/i.test(text)
        ? text.trim()
        : `Basic ${base64(new TextEncoder().encode(text))}`;
    }
    if (at === 'header') {
      headers.delete(name.toLowerCase());
      if (value === undefined) omit.push(name.toLowerCase());
      else headers.set(name.toLowerCase(), [name, value as string]);
    } else {
      const into = at === 'path' ? path : query;
      if (value === undefined) delete into[name];
      else put(into, name, value);
    }
  });

  let sent = start.body;
  const area = parts.body;
  const unchanged = area && !area.set && area.value !== '' && lines(body) === lines(area.value);
  const kept = unchanged || (area?.set && !body.trim());
  // Form data given as text goes as a form, not as `text/plain`.
  if (parts.pairs && kept) sent = new URLSearchParams(parts.pairs);
  if (area && area.mode !== 'binary' && !kept) {
    if (!body.trim()) sent = undefined;
    else if (area.mode === 'text') sent = body;
    else {
      const parsed = attempt(() => ({ json: JSON.parse(body) as unknown }));
      if (!parsed) throw new Error('the body is not valid JSON');
      if (area.mode === 'form' && !isObject(parsed.json)) {
        throw new Error('the body must be a JSON object');
      }
      if (area.mode === 'form' && losesNumber(body)) throw inexact('the body');
      // As typed, so that a large number keeps its digits.
      sent = area.mode === 'json' ? body : parsed.json;
      if (parts.pairs) sent = objectPairs(parsed.json as Record<string, unknown>);
    }
  }
  // A text, typed or kept, has no type of its own: give it the one the form names.
  const typeless = !contentType && !headers.has('content-type');
  if (area && area.mode !== 'binary' && typeof sent === 'string' && typeless) {
    const anything = mediaType(area.type) === '*/*' && isDocument(sent);
    const fallback = area.mode === 'json' || anything ? 'application/json' : '';
    // A text can't be named multipart: only its writer knows the boundary.
    const named = mediaType(area.type) === MULTIPART ? '' : area.type;
    const type = area.type.includes('*') ? fallback : named;
    if (type) headers.set('content-type', ['content-type', type]);
  }
  return {
    path,
    query,
    headers: Object.fromEntries(headers.values()),
    body: sent,
    [OMIT]: omit,
  };
}

interface Widget {
  get(key: string): unknown;
  set(key: string, value: unknown): void;
  on(event: 'msg:custom', listener: (content: unknown) => Promise<void>): void;
}

type MakeWidget = (options: { esm: string; css: string; state: object }) => Widget;

const WIDGET_VIEW = 'application/vnd.jupyter.widget-view+json';

/** A form that sends one operation: see `Api.form`. */
export class Form {
  readonly #describe: () => FormParts;
  readonly #send: (parts: FormParts, values: unknown[], body: string) => Promise<Reply>;
  readonly #name: string;
  #parts: FormParts | undefined;
  #widget: Widget | undefined;
  #reply: Reply | undefined;
  #sending = false;

  constructor(
    name: string,
    describe: () => FormParts,
    send: (parts: FormParts, values: unknown[], body: string) => Promise<Reply>,
  ) {
    this.#name = name;
    this.#describe = describe;
    this.#send = send;
  }

  /** The reply to the last Send that got one. */
  get reply(): Reply | undefined {
    return this.#reply;
  }

  toJSON() {
    return { operation: scrub(this.#name), reply: this.#reply?.toJSON() };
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

  [DISPLAY]() {
    const parts = (this.#parts ??= this.#describe());
    // Another kernel may have no widgets, or none that works.
    const view = attempt(() => {
      const widget = (this.#widget ??= this.#make(parts)) as unknown as
        { [DISPLAY](): Record<string, unknown> } | undefined;
      return widget?.[DISPLAY]()[WIDGET_VIEW];
    });
    const still = bundle(
      this.#still(
        parts,
        view === undefined
          ? "This kernel can't show the form: use call."
          : 'A form to send this request: open the notebook to use it.',
      ),
    );
    return view === undefined ? still : { [WIDGET_VIEW]: view, ...still };
  }

  #make(parts: FormParts): Widget | undefined {
    const { jupyter } = globalThis as { jupyter?: { widget?: MakeWidget } };
    const widget = jupyter?.widget?.({
      esm: FORM_VIEW,
      css: FORM_CSS,
      state: {
        method: parts.method,
        path: show(parts.path),
        fields: parts.fields,
        body: parts.body ?? null,
        answer: { count: 0 },
      },
    });
    widget?.on('msg:custom', content => this.#receive(widget, content));
    return widget;
  }

  /** A Send from a view. It never throws: an error is the form's answer. */
  async #receive(widget: Widget, content: unknown): Promise<void> {
    try {
      const { type, seen, values, body } = content as Record<string, unknown>;
      const { count } = widget.get('answer') as { count: number };
      // One at a time. A Send made before the last answer arrived is one that
      // waited in the kernel's queue behind it.
      if (type !== 'send' || this.#sending || seen !== count) return;
      this.#sending = true;
      let answer: { html: string } | { error: string };
      try {
        const reply = await this.#send(
          this.#parts!,
          listOf(values),
          typeof body === 'string' ? body : '',
        );
        this.#reply = reply;
        answer = { html: reply[DISPLAY]()['text/html'] };
      } catch (error) {
        answer = { error: reasonOf(error, 'the call failed') };
      } finally {
        this.#sending = false;
      }
      widget.set('answer', { ...answer, count: count + 1 });
    } catch {
      // A message that is not the view's, or a closed widget: nothing to show.
    }
  }

  /** What shows with no kernel, as on a published page. */
  #still(parts: FormParts, note: string): Output {
    const { method, fields, body } = parts;
    const path = show(parts.path);
    const out = table(
      ['Name', 'In', 'Type', 'Required', 'Choices', 'Value'],
      fields.map(f => [
        f.name,
        f.in,
        f.type,
        f.required ? 'yes' : '',
        cut((f.choices ?? f.itemChoices ?? []).join(', ')),
        f.set ? MASK : show(f.value),
      ]),
    );
    const html = [
      `<div><span class="m">${method}</span> <code>${esc(path)}</code></div>`,
      out.html,
    ];
    const text = [`${method} ${path}`, out.text];
    if (body) {
      const title = `Body (${body.type}${body.required ? ', required' : ''})`;
      const value = cut(scrub(body.set ? body.hint || MASK : body.value), MAX_RAW);
      html.push(value ? fold(title, `<pre>${esc(value)}</pre>`) : `<div>${esc(title)}</div>`);
      text.push(value ? `${title}\n${value}` : title);
    }
    html.push(`<div class="dim">${esc(note)}</div>`);
    text.push(note);
    return { html: html.join(''), text: text.join('\n') };
  }
}

/** A credential that the description's security asks for. */
interface Scheme {
  name: string;
  in: 'header' | 'query';
  kind: 'text' | 'bearer' | 'basic';
  about: string;
}

/** The header or query parameter of an `apiKey` scheme. */
function apiKey(scheme: Json): { name: string; in: 'header' | 'query' } | undefined {
  if (scheme?.type !== 'apiKey' || (scheme.in !== 'header' && scheme.in !== 'query')) return;
  // Some descriptions list the caller's name for itself. It is no secret.
  if (typeof scheme.name !== 'string' || /^user-agent$/i.test(scheme.name)) return;
  return { name: scheme.name, in: scheme.in };
}

/**
 * The names that one client refuses to send to another origin: the built-in
 * ones and its own description's. Another description's names only hide.
 */
interface Keys {
  headers: Set<string>;
  params: Set<string>;
}

/**
 * LEARN the names a description gives its API keys. A cookie is a credential by
 * its header already.
 */
function learnNames(spec: Json): Keys {
  const keys: Keys = { headers: new Set(), params: new Set(SECRET_PARAMS) };
  for (const value of Object.values<Json>(spec.components?.securitySchemes ?? {})) {
    const key = apiKey(resolve(spec, value));
    if (!key) continue;
    const name = plainName(key.name);
    (key.in === 'header' ? namedHeaders : namedQuery).add(name);
    (key.in === 'header' ? keys.headers : keys.params).add(name);
  }
  // What was found in a text depends on the names.
  last = undefined;
  return keys;
}

/** One for each header or query parameter that the security schemes use. */
function schemesOf(spec: Json, def: Json): Scheme[] {
  const found = new Map<string, Scheme>();
  for (const requirement of listOf(def.security ?? spec.security)) {
    for (const key of Object.keys(isObject(requirement) ? requirement : {})) {
      const scheme = resolve(spec, spec.components?.securitySchemes?.[key]);
      const type = str(scheme?.type);
      const http = type === 'http' ? str(scheme.scheme).toLowerCase() : '';
      let made: Omit<Scheme, 'about'> | undefined;
      if (http === 'bearer' || type === 'oauth2' || type === 'openIdConnect') {
        made = { name: 'Authorization', in: 'header', kind: 'bearer' };
      } else if (http === 'basic') {
        made = { name: 'Authorization', in: 'header', kind: 'basic' };
      } else {
        const key = apiKey(scheme);
        if (key) made = { ...key, kind: 'text' };
      }
      if (!made) continue;
      const at = `${made.in} ${made.in === 'header' ? made.name.toLowerCase() : made.name}`;
      const known = found.get(at);
      // A token wins over a password for the one header.
      if (!known || made.kind === 'bearer') {
        found.set(at, { ...made, about: str(scheme.description ?? '') });
      }
    }
  }
  return [...found.values()];
}

/** Whether a scheme's credential goes in this parameter or header. */
const isScheme = (s: Scheme, at: string, name: string) =>
  s.in === at && (at === 'header' ? s.name.toLowerCase() === name.toLowerCase() : s.name === name);

/**
 * A schema, or what the other branch of its `anyOf` or `oneOf` says when one of
 * two is `null`: a list or a choice that may be left empty.
 */
function notNull(spec: Json, schema: Json): Json {
  let flat = flatten(spec, schema);
  for (let i = 0; i < 4; i++) {
    const { anyOf, oneOf, ...rest } = flat;
    const branches = [oneOf, anyOf].find(Array.isArray) as Json[] | undefined;
    if (branches?.length !== 2) break;
    const others = branches.map(b => flatten(spec, b)).filter(b => b.type !== 'null');
    if (others.length !== 1) break;
    flat = { ...others[0], ...rest };
  }
  return flat;
}

/** A schema's one type that is not `null`, listed or told by its keywords; else `''`. */
function onlyType(schema: Json): string {
  const types = [schema.type].flat().filter(t => typeof t === 'string' && t !== 'null');
  if (types.length) return types.length === 1 ? (types[0] as string) : '';
  return schema.items ? 'array' : schema.properties ? 'object' : '';
}

/** Whether a list's item would not survive being split at commas. */
function needsJson(item: unknown): boolean {
  const json = asJson(item);
  return typeof json === 'string' ? json.includes(',') : typeof json === 'object' && json !== null;
}

/** The values of an `enum` or `const` as choices: none empty, hidden or `null`. */
const choiceTexts = (listed: unknown[]) =>
  listed
    .filter(v => v !== null)
    .map(v => asText(v))
    .filter(v => v !== '' && scrub(v) === v);

/** Whether a body has a file or bytes, or anything else that a text would lose. */
function holdsBytes(body: unknown): boolean {
  const todo: unknown[] = [body];
  const seen = new Set<object>();
  while (todo.length) {
    const at = todo.pop();
    if (typeof at !== 'object' || at === null || seen.has(at)) continue;
    seen.add(at);
    // Before `toJSON`, which a Node `Buffer` has.
    if (tag(at) !== 'String' && isRaw(at)) return true;
    const value = asJson(at);
    if (typeof value !== 'object' || value === null) continue;
    const { count, pairs } = partsOf(value);
    for (const [, child] of pairs(count)) todo.push(child);
  }
  return false;
}

/**
 * A starting body that is form data already: `URLSearchParams`, or a text for a
 * form, by the content type given or else the types listed.
 */
function formPairs(
  request: Json,
  start: unknown,
  given: string | undefined,
): URLSearchParams | undefined {
  if (tag(start) === 'URLSearchParams') return start as URLSearchParams;
  if (typeof start !== 'string') return;
  const listed = Object.keys(request?.content ?? {}).some(t => mediaType(t) === FORM);
  const form =
    given === undefined
      ? listed && formLike(start) && !/^\s*[[{]/.test(start)
      : mediaType(given) === FORM;
  return form ? new URLSearchParams(start) : undefined;
}

/** The text area of a request body, with what may be shown of its start. */
function formBody(request: Json, start: unknown, given: string | undefined): FormBody | undefined {
  const types = Object.keys(request?.content ?? {});
  if (!types.length) return undefined;
  const pairs = formPairs(request, start, given);
  const json = types.find(t => mediaType(t) === 'application/json') ?? types.find(isJsonType);
  const form =
    types.find(t => mediaType(t) === FORM) ?? types.find(t => mediaType(t) === MULTIPART);
  const plain = types.find(t => mediaType(t).includes('*') || TEXT_TYPES.test(mediaType(t)));
  let mode: FormBody['mode'] = json ? 'json' : form ? 'form' : plain ? 'text' : 'binary';
  let type = json ?? form ?? plain ?? types[0]!;
  // A content type given goes with the call, whatever is listed.
  if (given !== undefined) {
    const media = mediaType(given);
    type = given;
    mode = isJsonType(given)
      ? 'json'
      : media === FORM || media === MULTIPART
        ? 'form'
        : TEXT_TYPES.test(media)
          ? 'text'
          : 'binary';
  } else if (pairs) {
    mode = 'form';
    type = types.find(t => mediaType(t) === FORM) ?? FORM;
  }
  const body: FormBody = {
    type: show(type),
    mode,
    required: request.required === true,
    value: '',
    set: false,
    hint: '',
  };
  if (start === undefined || start === null || mode === 'binary') return body;
  body.set = true;
  const unshown = "set in the notebook: it can't be shown as text";
  if (pairs) {
    const fields = pairsObject(pairs);
    const masked: Record<string, unknown> = {};
    for (const [name, value] of Object.entries(fields)) {
      const hidden = secretName(name, SECRET_PARAMS)
        ? MASK
        : [value].flat().map(v => hideText(v, SECRET_PARAMS));
      put(masked, name, Array.isArray(hidden) && !Array.isArray(value) ? hidden[0] : hidden);
    }
    const value = JSON.stringify(fields, null, 2);
    const shown = JSON.stringify(masked, null, 2);
    const text = String(start);
    if (shown !== value) body.hint = cut(shown, MAX_RAW);
    else if (!holdsSecret(pairs) && hideText(text, SECRET_PARAMS, true) === text) {
      body.set = false;
      body.value = value;
    }
    return body;
  }
  // What has no text of its own is sent as it is.
  if (tag(start) !== 'String' && holdsBytes(start)) {
    body.hint = unshown;
    return body;
  }
  const value = attempt(() =>
    isRaw(start) ? String(start) : JSON.stringify(JSON.parse(jsonBody(start)) as unknown, null, 2),
  );
  if (value === undefined) {
    body.hint = unshown;
    return body;
  }
  const masked = isRaw(start)
    ? hideText(value, SECRET_PARAMS, mode === 'form' || formLike(value))
    : JSON.stringify(clean(JSON.parse(value), SECRET_PARAMS), null, 2);
  if (masked !== value) body.hint = cut(masked, MAX_RAW);
  else if (!holdsSecret(start)) {
    body.set = false;
    body.value = value;
  }
  return body;
}

/** A `{name}` in a path. No `{` in the name, or a row of them is slow to search. */
const PATH_NAME = /\{([^{}]+)\}/g;

/** A client made from an OpenAPI description: see `openApi`. */
export class Api {
  readonly title: string;
  readonly version: string;
  /** Where calls go, as it may be shown. */
  readonly base: string;
  readonly #options: ApiOptions;
  /** By `METHOD /path`. */
  readonly #calls = new Map<string, { called: number; statuses: Set<number> }>();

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

  /** Rows for `ganymede.table`, filtered by part of a text or a RegExp. */
  operations(find?: string | RegExp): Operation[] {
    return this.#listed(find).map(([, row]) => row);
  }

  /** The operations `find` matches, each with its `METHOD /path` as written. */
  #listed(find?: string | RegExp): [string, Operation][] {
    const rows: [string, Operation][] = [];
    for (const [method, path, , def] of this.#all()) {
      const operation = scrub(`${method.toUpperCase()} ${path}`);
      const first = typeof def.description === 'string' ? def.description.split('\n')[0] : '';
      const about = scrub(str(def.summary ?? first));
      const text = `${operation} ${about} ${scrub(str(def.operationId ?? ''))}`;
      if (typeof find === 'string' && !text.toLowerCase().includes(find.toLowerCase())) continue;
      if (find !== undefined && typeof find !== 'string' && text.search(find) < 0) continue;
      const row = { operation, about, deprecated: def.deprecated === true };
      rows.push([`${method.toUpperCase()} ${path}`, row]);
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
    const found = this.#find(op);
    const { url, init } = this.#request(found, options, false);
    return this.#record(found, await fetch(url, init));
  }

  /**
   * Calls one operation once for each case, in order. What an API says to a
   * missing query parameter, header or body is worth reading, so a case sends
   * what it has.
   */
  async cases(op: string, cases: Record<string, CallOptions>): Promise<Cases> {
    const found = this.#find(op);
    const operation = `${found.method} ${found.path}`;
    const signal = kernelSignal();
    // All are made before any is sent, so that a missing path parameter, a
    // credential for another origin, or a header or body that can't be sent
    // sends nothing.
    const made = Object.entries(cases).map(([name, options]) => {
      try {
        const request = this.#request(found, options, true);
        sendable(headerEntries(request.init.headers));
        return { name, options, ...request };
      } catch (error) {
        const failed = error as Error;
        failed.message = scrub(`${failed.message} (case ${show(name)})`);
        throw failed;
      }
    });
    const answers: { reply?: Reply; reason?: string }[] = [];
    for (const { url, init } of made) {
      const signals = [init.signal, signal].filter(s => !!s);
      try {
        const both = signals.length > 1 ? AbortSignal.any(signals) : signals[0];
        const reply = await fetch(url, { ...init, signal: both });
        answers.push({ reply: this.#record(found, reply) });
      } catch (error) {
        // An interrupt stops all the cases. A case's own signal fails that one.
        const cell = kernelSignal();
        if (cell?.aborted) throw cell.reason;
        const own = init.signal?.aborted && error === init.signal.reason;
        const reason = own
          ? reasonOf(error, 'aborted')
          : error instanceof Error
            ? unanswered.get(error)
            : undefined;
        if (reason === undefined) throw error;
        answers.push({ reason });
      }
    }
    const replies: Record<string, Reply> = {};
    // Made last: an answer may tell what to hide in an earlier case.
    const rows = made.map(({ name, options, init }, i): Case => {
      const { reply, reason } = answers[i]!;
      if (reply) put(replies, name, reply);
      const type = new Map(
        (init.headers as [string, string][]).map(([k, v]) => [k.toLowerCase(), v]),
      ).get('content-type');
      return {
        case: show(name),
        sent: sentOf(options, init.body, type),
        status: reply?.status ?? 'failed',
        says: reply ? saysOf(reply) : cut(oneLine(scrub(reason!))),
        ms: reply?.ms ?? null,
      };
    });
    return new Cases(operation, rows, replies);
  }

  /**
   * Where an answer and the description disagree. `op` is needed for a reply
   * that `call` or `cases` didn't make.
   */
  differences(reply: Reply, op?: string): Differences {
    const route = op ?? operationOf.get(reply);
    if (route === undefined) {
      throw new Error(
        'probe.openApi: differences needs the operation of this reply: differences(reply, "GET /path")',
      );
    }
    const { def } = this.#find(route);
    const { spec } = this.#options;
    const { status } = reply;
    const answers: Json = def.responses ?? {};
    const key = [String(status), `${String(status)[0]}XX`, 'default'].find(k =>
      Object.hasOwn(answers, k),
    );
    const one = (at: string, problem: string, title: string) =>
      new Differences([{ at, problem, count: 1 }], `1 difference (${title})`);
    if (key === undefined) {
      return one('status', `${status} isn't in the description`, String(status));
    }
    const answer = resolve(spec, answers[key]);
    const mime = mediaType(reply.header('content-type') ?? '');
    const compared = `${status}, ${show(mime || 'no content type')}`;
    const none = (why: string) => new Differences([], `${why} (${compared})`);
    if (reply.data === null && !reply.bytes) return none('No body to compare');
    const content = Object.entries<Json>(isObject(answer?.content) ? answer.content : {});
    if (!content.length) return none('No schema to compare with');
    // Of those with its type, the one with the most parameters that the answer
    // has all of: the bare type has none.
    const params = mediaParams(reply.header('content-type') ?? '');
    const same = content.filter(([name]) => mediaType(name) === mime);
    const fitting = same
      .filter(([name]) => mediaParams(name).every(p => params.includes(p)))
      .sort((a, b) => mediaParams(b[0]).length - mediaParams(a[0]).length);
    const listed =
      fitting[0] ??
      same[0] ??
      [`${mime.split('/')[0]}/*`, '*/*']
        .map(type => content.find(([name]) => mediaType(name) === type))
        .find(Boolean);
    if (!listed) {
      const types = show(content.map(([name]) => name).join(', '));
      return one(
        'content-type',
        `${show(mime || 'no content type')} isn't listed (${types})`,
        compared,
      );
    }
    const schema = listed[1]?.schema;
    // An empty schema says nothing.
    const says = isObject(schema) && Object.keys(schema).length > 0;
    const unresolved = says && resolve(spec, schema)?.$unresolved !== undefined;
    if (!says || unresolved || !isJsonType(mime)) return none('No schema to compare with');
    if (unparsed.has(reply)) {
      return one('body', "isn't JSON, though its content type says it is", compared);
    }
    const { rows, notes } = compare(spec, reply.data, schema);
    const title = rows.length
      ? plural(rows.length, 'difference')
      : notes.length
        ? 'No differences found'
        : 'No differences';
    return new Differences(rows, `${title} (${compared})`, notes);
  }

  /** Which operations were called through this client, those first. */
  coverage(find?: string | RegExp): Coverage {
    const rows = this.#listed(find).map(([route, { operation }]): Covered => {
      const made = this.#calls.get(route);
      const statuses = [...(made?.statuses ?? [])].sort((a, b) => a - b).join(', ');
      return { operation, called: made?.called ?? 0, statuses };
    });
    return new Coverage(rows.sort((a, b) => Number(b.called > 0) - Number(a.called > 0)));
  }

  /** Counts an answered call, and remembers what it was a call of. */
  #record({ method, path }: Found, reply: Reply): Reply {
    const route = `${method} ${path}`;
    const made = this.#calls.get(route) ?? { called: 0, statuses: new Set<number>() };
    made.called++;
    made.statuses.add(reply.status);
    this.#calls.set(route, made);
    operationOf.set(reply, route);
    return reply;
  }

  /**
   * LEARN from what a call carries, but for its body: the headers to send,
   * the parameters, and the names of those that are credentials.
   */
  #learnCall(options: FormOptions) {
    const { headers: own, keys } = this.#options;
    const given = { path: options.path ?? {}, query: options.query ?? {} };
    const headers = new Map<string, [string, string]>();
    for (const [name, value] of [...own, ...headerEntries(options.headers)]) {
      learnHeader(name, value, true);
      headers.set(name.toLowerCase(), [name, value]);
    }
    for (const name of options[OMIT] ?? []) headers.delete(name);

    const sensitive = [...headers.values()]
      .map(([name]) => name)
      .filter(name => builtinHeader(name) || keys.headers.has(plainName(name)));
    for (const values of [given.path, given.query]) {
      for (const [name, value] of Object.entries(values)) {
        if (value === undefined || value === null) continue;
        const json = asJson(value);
        if (secretName(name, SECRET_PARAMS)) {
          for (const v of [json].flat()) rememberField(name, asText(v), true, true);
        }
        if (
          secretName(name, keys.params) ||
          (typeof json === 'object' && holdsSecret(json, keys.params))
        ) {
          sensitive.push(name);
        }
        learn(value, SECRET_PARAMS, true);
      }
    }
    return { given, headers, sensitive };
  }

  /**
   * A form that sends one operation from its view. `options` are what the form
   * starts with; its `signal` is not used.
   */
  form(op: string, options: CallOptions = {}): Form {
    const found = this.#find(op);
    const { signal: _, ...start } = options;
    // Learnt before anything is shown, the body as a call reads it.
    const { headers } = this.#learnCall(start);
    const given = headers.get('content-type')?.[1];
    if (start.body !== undefined && start.body !== null) {
      attempt(() => encodeBody(start.body, new Headers(given ? [['content-type', given]] : [])));
    }
    return new Form(
      `${found.method} ${found.path}`,
      () => this.#formParts(found, start, headers),
      (parts, values, body) =>
        this.call(op, typedCall(parts, start, values, body, given !== undefined)),
    );
  }

  /** The fields and the body of a form, with what may be shown of their start. */
  #formParts(
    { method, path, def, params }: Found,
    start: CallOptions,
    headers: Map<string, [string, string]>,
  ): FormParts {
    const { spec } = this.#options;
    const schemes = schemesOf(spec, def);
    const fields: FormField[] = [];
    const typed: Typed[] = [];

    const add = (name: string, at: string, schema: Json, about: unknown, param?: Json) => {
      const flat = notNull(spec, schema);
      const only = onlyType(flat);
      const items = only === 'array' && flat.items ? notNull(spec, flat.items) : {};
      const scheme = schemes.find(s => isScheme(s, at, name));
      const secret = at === 'header' ? sensitiveHeader(name) : secretName(name, SECRET_PARAMS);
      const value =
        at === 'header'
          ? headers.get(name.toLowerCase())?.[1]
          : ownValue(at === 'path' ? start.path : start.query, name);
      const has = value !== undefined && value !== null;
      const json = has ? asJson(value) : undefined;
      // A header's list is one text, its commas and all.
      const listAsJson =
        only === 'array' &&
        (onlyType(items) === 'object' ||
          (at !== 'header' && has && (Array.isArray(json) ? json : [json]).some(needsJson)));
      const kind: Typed['kind'] =
        scheme && scheme.kind !== 'text'
          ? scheme.kind
          : listAsJson || Object.keys(param?.content ?? {}).some(isJsonType)
            ? 'json'
            : only === 'array' || only === 'object'
              ? only
              : 'text';
      let shown = '';
      let hidden = has;
      if (has && !secret) {
        const text = attempt(() => {
          // A header goes as its own text.
          if (kind === 'json' && at !== 'header') return toJson(value);
          return Array.isArray(json) ? json.map(asText).join(',') : asText(value);
        });
        // A one-line input drops line ends.
        hidden =
          text === undefined || /[\r\n]/.test(text) || hideText(text, SECRET_PARAMS) !== text;
        if (!hidden) shown = text!;
      }
      let choices: string[] | undefined;
      const listed: unknown =
        flat.const !== undefined
          ? [flat.const]
          : (flat.enum ?? (only === 'boolean' ? [true, false] : undefined));
      if (kind === 'text' && Array.isArray(listed)) {
        choices = choiceTexts(listed);
        if (shown && !choices.includes(shown)) choices.push(shown);
      }
      const of: unknown = items.const !== undefined ? [items.const] : items.enum;
      const itemChoices = Array.isArray(of) ? choiceTexts(of) : [];
      fields.push({
        name: show(name),
        in: at,
        type:
          scheme?.kind === 'bearer'
            ? 'token'
            : scheme?.kind === 'basic'
              ? 'user:password'
              : show(typeName(spec, flat)),
        // A credential from the security schemes may come from anywhere.
        required: !scheme && !!param?.required,
        about: [
          show(about ?? ''),
          itemChoices.length ? `Items: ${cut(itemChoices.join(', '), 200)}` : '',
        ]
          .filter(Boolean)
          .join(' · '),
        ...(choices ? { choices } : {}),
        ...(itemChoices.length ? { itemChoices } : {}),
        secret,
        set: hidden,
        value: shown,
      });
      typed.push({ name, in: at, kind });
    };

    const template = [...path.matchAll(PATH_NAME)].map(m => m[1]!);
    const places = ['path', 'query', 'header'];
    const listed = [
      ...template
        .filter(name => !params.some(p => p.in === 'path' && p.name === name))
        .map(name => ({ name, in: 'path', required: true })),
      ...params,
    ]
      .filter(p => places.includes(p.in))
      .filter(p => p.in !== 'header' || !/^(accept|content-type|authorization)$/i.test(p.name))
      .sort((a, b) => Number(b.in === 'path') - Number(a.in === 'path'));
    for (const p of listed) {
      const schema = p.schema ?? (Object.values(p.content ?? {})[0] as Json)?.schema;
      add(p.name, p.in, schema, p.description, p);
    }
    for (const s of schemes) {
      const same = typed.some(t => isScheme(s, t.in, t.name));
      if (!same) add(s.name, s.in, { type: 'string' }, s.about);
    }
    const request = resolve(spec, def.requestBody);
    const given = headers.get('content-type')?.[1];
    return {
      method,
      path,
      fields,
      typed,
      body: formBody(request, start.body, given),
      pairs: formPairs(request, start.body, given),
    };
  }

  /**
   * The request of one call. `partial`: only a missing path parameter stops it,
   * as the rest can be sent without.
   */
  #request(
    { method, path, item, def, params }: Found,
    options: FormOptions,
    partial: boolean,
  ): { url: URL; init: Init } {
    const { spec, base: chosen, origin, keys } = this.#options;
    const { given, headers, sensitive } = this.#learnCall(options);

    const template = [...path.matchAll(PATH_NAME)].map(m => m[1]!);
    const absent = (value: unknown) => value === undefined || value === null;
    const request = resolve(spec, def.requestBody);
    const required = (where: string) =>
      params.filter(p => p.in === where && p.required).map(p => p.name as string);
    const missing = [
      ...template.filter(name => absent(ownValue(given.path, name))).map(name => `path.${name}`),
      ...required('query')
        .filter(name => absent(ownValue(given.query, name)))
        .map(name => `query.${name}`),
      // OpenAPI ignores parameters for these three: they are set other ways.
      ...required('header')
        .filter(name => !/^(accept|content-type|authorization)$/i.test(name))
        .filter(name => !headers.has(name.toLowerCase()))
        .map(name => `headers.${name}`),
      ...(headers.has('cookie') ? [] : required('cookie').map(name => `cookie.${name}`)),
      ...(request?.required && absent(options.body) ? ['body'] : []),
    ];
    const needed = partial ? missing.filter(name => name.startsWith('path.')) : missing;
    if (needed.length) {
      throw new Error(scrub(`probe.openApi: ${method} ${path} needs ${needed.join(', ')}`));
    }

    let filled = path.replace(PATH_NAME, (_, name: string) => {
      const value = asJson(ownValue(given.path, name));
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
        if (holdsSecret(fields, keys.params)) sensitive.push('a secret body field');
      } else {
        // The JSON that will be sent.
        const json = JSON.parse(jsonBody(body)) as unknown;
        learn(json, SECRET_PARAMS, true);
        if (holdsSecret(json, keys.params)) sensitive.push('a secret body field');
        if (!set && isJsonType(type) && !type.includes('*')) {
          headers.set('content-type', ['content-type', type]);
        }
      }
    } else if (holdsSecret(body, keys.params)) sensitive.push('a secret body field');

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

    const init: Init = { method, headers: [...headers.values()], body, signal: options.signal };
    return { url, init };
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
    // By the built-in names, so that it is the same request every time.
    const shown = own.filter(([name]) => !builtinHeader(name));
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
  const keys = learnNames(spec);
  // Again, now that the names say which of these are credentials.
  for (const [name, value] of own) learnHeader(name, value, true);
  if (base !== undefined) learnText(base, null, true);
  return new Api({ spec, headers: own, base, origin, documentUrl, keys });
}
