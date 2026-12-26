/**
 * Explore and document an HTTP API from a TypeScript notebook
 * (ganymede#1329). One file with no imports, so a notebook can import it by
 * URL (Deno) or as a file saved beside it (Node, Bun).
 *
 * Outputs are saved in notebook files that people share. So everything this
 * module shows goes through one of two checks: a value is hidden by its name
 * (a header, a query parameter, a field), and every text is scrubbed of the
 * secret values the module has seen. Scrub first, then escape or quote.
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
  'client_secret',
  'password',
  'api_key',
  'secret',
  'private_key',
];
const SECRET_FIELDS = new Set(SECRET_FIELD_NAMES.map(plainName));

function secretName(name: string, names: Set<string>): boolean {
  // `user[password]` is a password too.
  const last =
    name
      .split(/[[\].]/)
      .filter(Boolean)
      .at(-1) ?? name;
  return names.has(plainName(name)) || names.has(plainName(last));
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

const decodePart = (text: string) => attempt(() => decodeURIComponent(text)) ?? text;
const decodeForm = (text: string) => decodePart(text.replaceAll('+', ' '));

/** Keeps a secret, and its encoded forms, to replace wherever it comes back. */
function remember(value: unknown): void {
  if (typeof value !== 'string' && typeof value !== 'number') return;
  const s = String(value);
  if (s.length < MIN_SECRET || s === MASK || remembered.has(s)) return;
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

/** `text` with every remembered secret replaced, overlapping ones as one. */
function scrub(text: string): string {
  const spans: [number, number][] = [];
  // Every place each one is, then merged: a secret inside or across another
  // leaves no part of either.
  for (const secret of remembered) {
    for (let i = text.indexOf(secret); i !== -1; i = text.indexOf(secret, i + 1)) {
      spans.push([i, i + secret.length]);
    }
  }
  if (!spans.length) return text;
  spans.sort((a, b) => a[0] - b[0]);
  let out = '';
  let done = 0;
  let [start, end] = spans[0]!;
  for (const [from, to] of [...spans.slice(1), [Infinity, Infinity] as const]) {
    if (from <= end) {
      end = Math.max(end, to);
      continue;
    }
    out += text.slice(done, start) + MASK;
    done = end;
    [start, end] = [from, to];
  }
  return out + text.slice(done);
}

/** `a=1&key=…` with the values of the secret names hidden. */
function hidePairs(pairs: string, names: Set<string>): string {
  return pairs
    .split('&')
    .map(pair => {
      const eq = pair.indexOf('=');
      if (eq < 0 || eq === pair.length - 1) return pair;
      if (!secretName(decodeForm(pair.slice(0, eq)), names)) return pair;
      const value = pair.slice(eq + 1);
      for (const form of [value, decodePart(value), decodeForm(value)]) remember(form);
      return pair.slice(0, eq + 1) + MASK;
    })
    .join('&');
}

/** A URL as it may be shown: no user info, secret parameters hidden. */
function hideUrl(url: string): string {
  const noUser = url.replace(/^([a-z][a-z0-9+.-]*:\/\/|\/\/)[^/?#]*@/i, `$1${MASK}@`);
  const [, head, query, fragment] = /^([^?#]*)(\?[^#]*)?(#.*)?$/s.exec(noUser)!;
  const part = (text: string | undefined) =>
    text ? text[0] + hidePairs(text.slice(1), SECRET_PARAMS) : '';
  return scrub(head! + part(query) + part(fragment));
}

/** Free text, such as an error's reason, which may quote a URL. */
function hideText(text: string): string {
  return scrub(
    text
      .replace(/([a-z][a-z0-9+.-]*:\/\/)[^\s/?#'"]*@/gi, `$1${MASK}@`)
      .replace(/([?&#])([^=&#?\s'"]+)=([^&#\s'"]+)/g, (all, mark, name, value) => {
        if (!secretName(decodeForm(name), SECRET_PARAMS)) return all;
        remember(value);
        return `${mark}${name}=${MASK}`;
      }),
  );
}

/**
 * `"name": value` in text that wasn't read as JSON, such as lines of it. A
 * value is scanned by hand: a regex for one overflows on a large string.
 */
function hideJsonText(text: string, names: Set<string>): string {
  let out = '';
  let done = 0;
  for (const match of text.matchAll(/"([^"\\\n]{1,100})"\s*:\s*/g)) {
    const start = match.index + match[0].length;
    if (match.index < done || !secretName(match[1]!, names)) continue;
    let end = start;
    if (text[start] === '"') {
      for (end++; end < text.length && text[end] !== '"'; end++) if (text[end] === '\\') end++;
      const value = text.slice(start + 1, end);
      remember(value);
      remember(attempt(() => JSON.parse(`"${value}"`) as unknown));
      end++;
    } else {
      while (end < text.length && !',{}[] \t\r\n"'.includes(text[end]!)) end++;
      if (end === start) continue;
      remember(text.slice(start, end));
    }
    out += `${text.slice(done, start)}"${MASK}"`;
    done = end;
  }
  return out + text.slice(done);
}

/** A text body: a login answer may be a form, or JSON that didn't parse. */
function hideBodyText(text: string, mime: string): string {
  return scrub(
    mime === 'application/x-www-form-urlencoded'
      ? hidePairs(text, SECRET_FIELDS)
      : hideJsonText(text, SECRET_FIELDS),
  );
}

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
    if (typeof from === 'string') put(into, key, scrub(from));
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

/** Remembers the values of the secret fields in JSON data. */
function rememberFields(value: unknown, names: Set<string>, deep: boolean): void {
  const todo: [unknown, boolean][] = [[value, false]];
  const seen = new Set<object>();
  while (todo.length) {
    const [v, secret] = todo.pop()!;
    if (secret && (typeof v === 'string' || typeof v === 'number')) remember(v);
    if (v === null || typeof v !== 'object' || seen.has(v) || ArrayBuffer.isView(v)) continue;
    seen.add(v);
    for (const [k, child] of Object.entries(v)) {
      const named = !Array.isArray(v) && secretName(k, names);
      if (named && typeof child === 'string') remember(child);
      todo.push([child, deep && (secret || named)]);
    }
  }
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
.gm-probe img{max-width:100%}.gm-probe .m{font-weight:700}
.gm-probe .ok{color:#1d7f4f;font-weight:700}.gm-probe .bad{color:#c0392b;font-weight:700}.gm-probe .dim{opacity:.7}
</style>`;

interface Output {
  html: string;
  text: string;
}

function bundle({ html, text }: Output) {
  return {
    'text/html': `${CSS}<div class="gm-probe">${html}</div>`,
    'text/plain': text.length > MAX_TEXT ? `${text.slice(0, MAX_TEXT)}\n… (cut)` : text,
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
  text.length > max ? `${text.slice(0, max)}… (${text.length} characters)` : text;

/** Any text to be shown: scrubbed, then cut. */
const show = (value: unknown, max = MAX_STRING) => cut(scrub(String(value)), max);

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

function size(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

/** A table of already scrubbed cells, at most `MAX_ROWS` of them. */
function table(head: string[], rows: string[][]): Output {
  const shown = rows.slice(0, MAX_ROWS);
  const left = rows.length - shown.length;
  const more = left ? `and ${left} more` : '';
  const row = (cells: string[], tag: string) =>
    `<tr>${cells.map(c => `<${tag}>${esc(c)}</${tag}>`).join('')}</tr>`;
  return {
    html:
      `<table>${row(head, 'th')}${shown.map(r => row(r, 'td')).join('')}</table>` +
      (more ? `<div class="dim">${more}</div>` : ''),
    // A cell is one line of the plain text.
    text:
      [head, ...shown].map(r => r.map(c => c.replace(/\s*\n\s*/g, ' ')).join(' | ')).join('\n') +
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

/** How one value shows: as text, or as something with children. */
function look(value: unknown): Look {
  if (value instanceof Reply) return look(value.data);
  if (value === HIDDEN) return leaf(MASK);
  if (typeof value === 'string') {
    const text = scrub(value);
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
  if (Array.isArray(value)) {
    return branch('array', value.length, 'item', max =>
      value.slice(0, max).map((v, i) => ({ segment: 'index', key: i, value: v })),
    );
  }
  if (kind === 'Map') {
    const map = value as Map<unknown, unknown>;
    return branch('Map', map.size, 'entry', max =>
      [...map].slice(0, max).map(([k, v]) => ({ segment: 'map', key: k, value: hiddenIf(k, v) })),
    );
  }
  if (kind === 'Set') {
    const set = value as Set<unknown>;
    return branch('Set', set.size, 'item', max =>
      [...set].slice(0, max).map((v, i) => ({ segment: 'set', key: i, value: v })),
    );
  }
  const object = value as Record<string, unknown>;
  const toJSON = attempt(() => object.toJSON);
  if (typeof toJSON === 'function') {
    const json = attempt(() => toJSON.call(object) as unknown);
    if (json !== undefined && json !== object) return look(json);
  }
  const keys = Object.keys(object);
  if (kind === 'Error') keys.unshift('name', 'message');
  return branch('object', keys.length, 'key', max =>
    keys.slice(0, max).map(key => {
      let child: unknown = '[throws]';
      try {
        child = object[key];
      } catch {
        // A getter's error is not worth showing, and may hold anything.
      }
      return { segment: 'key', key, value: hiddenIf(key, child) };
    }),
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

/** A folding tree of `value`, within the limits on children, levels and nodes. */
function tree(value: unknown, name: string): Output {
  let nodes = MAX_NODES;
  const lines: string[] = [];
  const above = new Set<unknown>();
  const walk = (v: unknown, label: string, depth: number): string => {
    nodes--;
    const pad = '  '.repeat(depth);
    const node = look(v);
    const line = (text: string) => {
      lines.push(`${pad}${label}: ${text}`);
      return `<div><code>${esc(label)}: ${esc(text)}</code></div>`;
    };
    if ('leaf' in node) return line(node.leaf);
    if (above.has(v)) return line('[circular]');
    if (depth >= MAX_LEVELS && node.count) return line(`${node.summary} (cut at this level)`);
    lines.push(`${pad}${label}: ${node.summary}`);
    above.add(v);
    let html = '';
    let shown = 0;
    for (const child of node.children(MAX_CHILDREN)) {
      if (nodes <= 0) break;
      html += walk(child.value, keyText(child.key), depth + 1);
      shown++;
    }
    above.delete(v);
    if (shown < node.count) {
      const more = `… ${node.count - shown} more`;
      lines.push(`${pad}  ${more}`);
      html += `<div class="dim">${more}</div>`;
    }
    const open = depth === 0 ? ' open' : '';
    return `<details${open}><summary><code>${esc(label)}</code> <span class="dim">${esc(node.summary)}</span></summary>${html}</details>`;
  };
  const html = walk(value, name, 0);
  return { html, text: lines.join('\n') };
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
      else if (typeof first === 'string') example = JSON.stringify(scrub(first));
      else if (first !== undefined) example = scrub(String(first));
      const field = join(prefix, { segment: 'key', key, value: undefined });
      fields.push({
        field,
        types: [...types].join(' or '),
        present: full.length,
        of: objects.length,
        example: example.slice(0, 60),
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

function hideHeader(name: string, value: string): string {
  if (sensitiveHeader(name)) return MASK;
  if (/^(location|content-location|refresh)$/i.test(name)) return hideUrl(value);
  if (/^link$/i.test(name)) {
    return scrub(value.replace(/<([^>]*)>/g, (_, url: string) => `<${hideUrl(url)}>`));
  }
  return scrub(value);
}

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
  const url = hideUrl(sent.url);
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
    const lines = [`curl${flag} ${shellQuote(url)}`];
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
    this.url = hideUrl(answer.url);
    this.ms = answer.ms;
    this.bytes = answer.bytes;
    this.request = answer.sent;
    this.headers = headerObject(answer.headers);
    this.#data = answer.data;
    this.#raw = answer.headers;
    this.#kind = answer.kind;
    this.#redirected = answer.redirected;
  }

  // Any, so that `res.data.items` needs no cast in the next cell.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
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
    return clean(
      { status, statusText, ok, url, ms, bytes, request, headers, data: this.#data },
      // `data`'s secret fields; the rest is hidden already.
      SECRET_FIELDS,
    ) as Record<string, unknown>;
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

  #body(): Output {
    const data = this.#data;
    const mime = mimeOf(this.#raw);
    if (data === null && !this.bytes) return { html: '<div class="dim">No body</div>', text: '' };
    if (typeof data === 'string') {
      const text = hideBodyText(data, mime);
      const shown = text.length > MAX_RAW ? `${text.slice(0, MAX_RAW)}\n… (cut)` : text;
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
    return tree(data, 'body');
  }

  [DISPLAY]() {
    const sent = this.request;
    const url = hideUrl(sent.url);
    const status = `${this.status} ${scrub(this.statusText)}`.trim();
    const facts = `${this.ms} ms · ${size(this.bytes)}`;
    const redirect = this.#redirected ? `Redirected to ${show(this.url, MAX_TEXT)}` : '';
    const body = this.#body();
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
        fold(
          'curl',
          `<pre>${esc(curl.length > MAX_RAW ? `${curl.slice(0, MAX_RAW)}\n… (cut)` : curl)}</pre>`,
        ),
      ].join(''),
      text: [`${show(sent.method)} ${url}`, `${status} · ${facts}`, redirect, body.text]
        .filter(Boolean)
        .join('\n'),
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
    rememberFields(value, SECRET_PARAMS, true);
    return { send: text, shown: clean(value, SECRET_PARAMS), kind: 'json' };
  };
  const proto = typeof body === 'object' ? (Object.getPrototypeOf(body) as object | null) : null;
  const plain =
    Array.isArray(body) ||
    (kind === 'Object' && (proto === null || Object.getPrototypeOf(proto) === null));
  if (plain) {
    contentType('application/json');
    return json(JSON.stringify(body));
  }
  if (kind === 'String' || kind === 'URLSearchParams') {
    const text = String(body);
    const type = contentType(
      kind === 'String'
        ? 'text/plain;charset=UTF-8'
        : 'application/x-www-form-urlencoded;charset=UTF-8',
    );
    if (/json/i.test(type) || /^\s*[[{]/.test(text)) {
      const parsed = attempt(() => json(text));
      if (parsed) return parsed;
    }
    const form = /x-www-form-urlencoded/i.test(type) || /^[^\s=&<>{}]+=\S*$/.test(text);
    const shown = form ? hidePairs(text, SECRET_PARAMS) : hideJsonText(text, SECRET_PARAMS);
    return { send: text, shown: scrub(shown), kind: 'text' };
  }
  if (kind === 'FormData') {
    const fields: Record<string, unknown> = {};
    for (const [name, value] of body as FormData) {
      const shown = typeof value === 'string' ? value : `file, ${value.size} bytes`;
      if (secretName(name, SECRET_PARAMS) && typeof value === 'string') remember(value);
      put(fields, name, Object.hasOwn(fields, name) ? [fields[name], shown].flat() : shown);
    }
    return { send: body as FormData, shown: clean(fields, SECRET_PARAMS), kind: 'multipart' };
  }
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

function rememberCredential(name: string, value: string): void {
  if (!sensitiveHeader(name)) return;
  const all = String(value).trim();
  remember(all);
  if (/^(proxy-)?authorization$/i.test(name)) {
    const match = /^(\S+)\s+(.+)$/s.exec(all);
    if (!match) return;
    remember(match[2]);
    if (match[1]!.toLowerCase() === 'basic') {
      const decoded = attempt(() =>
        new TextDecoder().decode(Uint8Array.from(atob(match[2]!), c => c.charCodeAt(0))),
      );
      if (decoded !== undefined) rememberUser(decoded);
    }
  }
  if (/^(set-)?cookie$/i.test(name)) {
    const pairs = name.toLowerCase() === 'cookie' ? all.split(';') : all.split(';').slice(0, 1);
    for (const pair of pairs) {
      const value = pair.slice(pair.indexOf('=') + 1).trim();
      remember(value);
      remember(value.replace(/^"(.*)"$/, '$1'));
    }
  }
}

/** `user:password`: both together, and the one that is the secret. */
function rememberUser(userinfo: string): void {
  const colon = userinfo.indexOf(':');
  const user = colon < 0 ? userinfo : userinfo.slice(0, colon);
  const password = colon < 0 ? '' : userinfo.slice(colon + 1);
  remember(userinfo);
  remember(password);
  // A token goes in the user name: `token:@host`, `token:x-oauth-basic@host`.
  if (password === '' || password === 'x-oauth-basic') remember(user);
}

function reasonOf(error: unknown): string {
  const parts: string[] = [];
  let at = error as { message?: unknown; code?: unknown; cause?: unknown; errors?: unknown[] };
  for (let i = 0; at && i < 5; i++) {
    const text = String(at.message || at.code || (typeof at === 'string' ? at : ''));
    if (text && !parts.includes(text)) parts.push(text);
    at = (at.cause ?? at.errors?.[0]) as typeof at;
  }
  return cut(hideText(parts.join(': ') || 'the request failed'), 1000);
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
    rememberUser(userinfo);
    remember(target.password);
    if (!target.password) remember(target.username);
    basic = base64(new TextEncoder().encode(userinfo));
    remember(basic);
    target.username = '';
    target.password = '';
  }
  // Remembers the secret parameters.
  const shownUrl = hideUrl(target.href);
  const headers = new Headers();
  const failure = (reason: string) =>
    new Error(`probe.fetch: ${scrub(method)} ${scrub(shownUrl)} failed: ${reason}`);
  const given = headerEntries(init.headers);
  for (const [name, value] of given) rememberCredential(name, value);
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
      ...(tag(encoded.send) === 'ReadableStream' ? { duplex: 'half' } : {}),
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
  for (const [name, value] of response.headers) {
    if (name === 'set-cookie') rememberCredential(name, value);
  }
  if (rememberAnswer) {
    rememberFields(data, SECRET_FIELDS, false);
    if (typeof data === 'string') hideBodyText(data, mimeOf(response.headers));
  }
  const finalUrl = response.url || target.href;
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

// An OpenAPI description is JSON of any shape.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;

const METHODS = ['get', 'put', 'post', 'delete', 'options', 'head', 'patch', 'trace'];
const FIELD_DEPTH = 3;
const FORM = 'application/x-www-form-urlencoded';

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
  const parts: Json[] = [...(Array.isArray(found.allOf) ? found.allOf : [])];
  // In 3.1 a `$ref` may have keywords beside it.
  if (isObject(schema) && schema.$ref && Object.keys(schema).length > 1) {
    const rest = { ...schema };
    delete rest.$ref;
    parts.push(rest);
  }
  if (!parts.length) return found;
  const merged: Json = {
    ...found,
    properties: { ...found.properties },
    required: [...(found.required ?? [])],
  };
  delete merged.allOf;
  for (const part of parts) {
    const flat = flatten(spec, part, new Set(seen));
    Object.assign(merged.properties, flat.properties);
    merged.required.push(...(flat.required ?? []));
    for (const [key, v] of Object.entries(flat)) {
      if (!['properties', 'required'].includes(key)) merged[key] ??= v;
    }
  }
  if (!Object.keys(merged.properties).length) delete merged.properties;
  return merged;
}

const refName = (schema: Json): string | undefined =>
  isObject(schema) && typeof schema.$ref === 'string'
    ? decodePart(schema.$ref.split(/[/#]/).filter(Boolean).at(-1) ?? schema.$ref)
    : undefined;

function typeName(spec: Json, schema: Json, level = 0): string {
  const flat = flatten(spec, schema);
  if (flat.$unresolved !== undefined) return String(flat.$unresolved);
  const choices: Json[] | undefined = flat.oneOf ?? flat.anyOf;
  const nullable = flat.nullable === true ? ['null'] : [];
  let types: string[] = [flat.type ?? []].flat().map(String);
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
  const values: unknown[] | undefined =
    flat.enum ?? (flat.items ? flatten(spec, flat.items).enum : undefined);
  return values ? values.map(v => String(v)).join(', ') : '';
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
        flat.required?.includes(name) ? 'yes' : '',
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

/** Whether a request body has a field that holds a credential. */
function holdsSecret(body: unknown): boolean {
  if (tag(body) === 'String' || tag(body) === 'URLSearchParams') {
    const text = String(body);
    if (hidePairs(text, SECRET_PARAMS) !== text) return true;
    return hideJsonText(text, SECRET_PARAMS) !== text;
  }
  const todo: unknown[] = [body];
  const seen = new Set<object>();
  while (todo.length) {
    const value = todo.pop();
    if (value === null || typeof value !== 'object' || seen.has(value)) continue;
    seen.add(value);
    const entries: [string, unknown][] =
      tag(value) === 'FormData' ? [...(value as FormData)] : Object.entries(value);
    for (const [name, child] of entries) {
      if (!Array.isArray(value) && child != null && secretName(name, SECRET_PARAMS)) return true;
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
    this.base = attempt(() => hideUrl(this.#baseFor()!)) ?? 'not known: pass base';
  }

  /** The server for an operation, not yet checked for credentials. */
  #baseFor(item?: Json, def?: Json): string {
    const { spec, base, documentUrl } = this.#options;
    if (base !== undefined) return base;
    const server = def?.servers?.[0] ?? item?.servers?.[0] ?? spec.servers?.[0];
    const url = String(server?.url ?? '/').replace(/\{([^}]*)\}/g, (all, name: string) =>
      String(server?.variables?.[name]?.default ?? all),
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
        `probe.openApi: the description names no server to call (${hideUrl(url)}). Pass base to openApi.`,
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
          for (const value of list ?? []) {
            const p = resolve(spec, value);
            if (typeof p?.name === 'string') params.set(`${p.in} ${p.name}`, p);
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
      const about = scrub(String(def.summary ?? def.description?.split('\n')[0] ?? ''));
      const text = `${operation} ${about} ${scrub(String(def.operationId ?? ''))}`;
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
      const addTable = (title: string, head: string[], rows: string[][]) => {
        if (!rows.length) return;
        const out = table(head, rows);
        add(`${title}\n${out.text}`, `<div class="m">${esc(title)}</div>${out.html}`);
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
        if (rows.length) addTable(title, FIELD_HEAD, rows);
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
      for (const [status, r] of answers.filter(([s]) => s.startsWith('2')).sort()) {
        const json = Object.entries<Json>(r?.content ?? {}).find(([type]) => /json/i.test(type));
        if (!json) continue;
        const title = `Fields of the ${show(status)} answer`;
        const rows = schemaRows(spec, json[1]?.schema);
        if (rows.length) addTable(title, FIELD_HEAD, rows);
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
      rememberCredential(name, value);
      headers.set(name.toLowerCase(), [name, value]);
    }

    const sensitive = [...headers.values()].map(([name]) => name).filter(sensitiveHeader);
    for (const [name, value] of [...Object.entries(given.path), ...Object.entries(given.query)]) {
      if (value === undefined || value === null || !secretName(name, SECRET_PARAMS)) continue;
      sensitive.push(name);
      for (const v of [value].flat()) remember(v);
    }

    const template = [...path.matchAll(/\{([^}]+)\}/g)].map(m => m[1]!);
    const absent = (value: unknown) => value === undefined || value === null;
    const missing = [
      ...template.filter(name => absent(given.path[name])).map(name => `path.${name}`),
      ...params
        .filter(p => p.in === 'query' && p.required && absent(given.query[p.name]))
        .map(p => `query.${p.name as string}`),
    ];
    if (missing.length) {
      throw new Error(scrub(`probe.openApi: ${method} ${path} needs ${missing.join(', ')}`));
    }

    let filled = path.replace(/\{([^}]+)\}/g, (_, name: string) => {
      const value = given.path[name];
      const parts = Array.isArray(value) ? value : [value];
      if (parts.some(v => ['', '.', '..'].includes(String(v))) || !parts.length) {
        throw new Error(
          scrub(`probe.openApi: ${method} ${path}: path.${name} can't be "", "." or ".."`),
        );
      }
      return parts.map(v => encodeURIComponent(String(v))).join(',');
    });
    if (filled.split('/').some(s => /^(\.|%2e){1,2}$/i.test(s))) {
      throw new Error(
        scrub(`probe.openApi: ${method} ${path}: the path would have "." or ".." in it`),
      );
    }
    if (!filled.startsWith('/')) filled = `/${filled}`;

    let { body } = options;
    const types = Object.keys(resolve(spec, def.requestBody)?.content ?? {});
    const formOnly = types.length === 1 && types[0]!.split(';')[0] === FORM;
    if (tag(body) === 'Object') {
      if (holdsSecret(body)) sensitive.push('a secret body field');
      rememberFields(body, SECRET_PARAMS, true);
      if (formOnly) {
        const form = new URLSearchParams();
        for (const [name, value] of Object.entries(body as object)) {
          for (const v of [value].flat()) {
            if (!absent(v)) form.append(name, isObject(v) ? JSON.stringify(v) : String(v));
          }
        }
        body = form;
      }
    } else if (holdsSecret(body)) sensitive.push('a secret body field');

    const url = new URL(this.#baseFor(item, def));
    if (chosen === undefined && url.origin !== origin && sensitive.length) {
      throw new Error(
        scrub(
          `probe.openApi: ${method} ${path} would send ${sensitive.join(', ')} to ${url.origin}, ` +
            `a server the description names on another origin than itself. ` +
            `To allow it, pass base: ${JSON.stringify(hideUrl(url.href))} to openApi.`,
        ),
      );
    }
    // Set on the parsed URL, so nothing in a path can change the host.
    url.pathname = url.pathname.replace(/\/$/, '') + filled;

    const query = url.search ? [url.search.slice(1)] : [];
    const encode = encodeURIComponent;
    const text = (v: unknown) =>
      tag(v) === 'Date' ? (v as Date).toISOString() : isObject(v) ? JSON.stringify(v) : String(v);
    const pair = (name: string, value: unknown) => query.push(`${name}=${encode(text(value))}`);
    for (const [name, value] of Object.entries(given.query)) {
      if (absent(value)) continue;
      const def = params.find(p => p.in === 'query' && p.name === name);
      const style: string = def?.style ?? 'form';
      const explode: boolean = def?.explode ?? style === 'form';
      const delimiter = style === 'spaceDelimited' ? '%20' : style === 'pipeDelimited' ? '|' : ',';
      if (Array.isArray(value)) {
        const items = value.filter(v => !absent(v));
        if (explode) for (const v of items) pair(encode(name), v);
        else if (items.length) {
          query.push(`${encode(name)}=${items.map(v => encode(text(v))).join(delimiter)}`);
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
              .map(v => encode(text(v)))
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
  for (const [name, value] of own) rememberCredential(name, value);
  if (base !== undefined) {
    base = String(base);
    if (!attempt(() => new URL(base!))) throw new Error('probe.openApi: base is not a full URL');
    hideUrl(base);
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
  if (!isObject(spec) || !/^3\./.test(String(spec.openapi))) {
    const what =
      isObject(spec) && spec.swagger
        ? 'This is Swagger 2.0. '
        : 'This is not an OpenAPI description. ';
    throw new Error(`probe.openApi: ${what}Only OpenAPI 3.x descriptions as JSON are supported.`);
  }
  return new Api({ spec, headers: own, base, origin, documentUrl });
}
