// @vitest-environment node
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { inspect as nodeInspect } from 'node:util';
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';
import * as probe from './mod.ts';

const DISPLAY = Symbol.for('Jupyter.display');
type Displayed = { [DISPLAY](): { 'text/html': string; 'text/plain': string } };
const shown = (value: unknown) => (value as Displayed)[DISPLAY]();
const both = (value: unknown) => `${shown(value)['text/html']}\n${shown(value)['text/plain']}`;
const text = (value: unknown) => shown(value)['text/plain'];
const html = (value: unknown) => shown(value)['text/html'];

interface Seen {
  method: string;
  url: string;
  headers: IncomingMessage['headers'];
  body: string;
}

let server: Server;
let other: Server;
let base: string;
let otherBase: string;
const seen: Seen[] = [];
const otherSeen: Seen[] = [];

type Route = (seen: Seen, res: ServerResponse) => void;
const routes = new Map<string, Route>();

function reply(res: ServerResponse, type: string | undefined, body: string | Buffer, status = 200) {
  res.writeHead(status, type ? { 'content-type': type } : {});
  res.end(body);
}
const json = (res: ServerResponse, value: unknown, status = 200) =>
  reply(res, 'application/json', JSON.stringify(value), status);

/** Says back everything it was sent, in values and in keys. */
function echo(request: Seen, res: ServerResponse) {
  const authorization = request.headers.authorization ?? '';
  const [scheme, rest] = authorization.split(' ');
  const decoded = scheme === 'Basic' ? Buffer.from(rest ?? '', 'base64').toString() : '';
  const query = [...new URL(request.url, 'http://x').searchParams.values()];
  const said = [
    ...Object.values(request.headers).flat(),
    request.url,
    decodeURIComponent(request.url),
    request.body,
    decodeURIComponent(request.body.replaceAll('+', ' ')),
    rest,
    decoded,
    decoded.slice(decoded.indexOf(':') + 1),
    ...query,
    ...String(request.headers.cookie ?? '')
      .split(';')
      .map(pair => pair.slice(pair.indexOf('=') + 1)),
  ].filter(Boolean) as string[];
  json(res, { said, keys: Object.fromEntries(said.map(s => [s, 1])) });
}

function listen(log: Seen[]): Promise<[Server, string]> {
  const made = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      const request = {
        method: req.method!,
        url: req.url!,
        headers: req.headers,
        body: Buffer.concat(chunks).toString(),
      };
      log.push(request);
      (routes.get(req.url!.split('?')[0]!) ?? echo)(request, res);
    });
  });
  return new Promise(resolve => {
    made.listen(0, '127.0.0.1', () => {
      resolve([made, `http://127.0.0.1:${(made.address() as AddressInfo).port}`]);
    });
  });
}

beforeAll(async () => {
  [server, base] = await listen(seen);
  [other, otherBase] = await listen(otherSeen);
});
afterAll(() => {
  for (const s of [server, other]) {
    s.closeAllConnections();
    s.close();
  }
});

/* --------------------------------------------------------------- the card */

describe('fetch', () => {
  test('gives the data, and facts about the call', async () => {
    routes.set('/items', (_, res) => json(res, { items: [{ id: 1 }] }));
    const res = await probe.fetch(`${base}/items`);
    expect(res.data.items).toEqual([{ id: 1 }]);
    expect(res).toMatchObject({ status: 200, statusText: 'OK', ok: true, url: `${base}/items` });
    expect(res.bytes).toBe(JSON.stringify({ items: [{ id: 1 }] }).length);
    expect(res.ms).toBeGreaterThanOrEqual(0);
    expect(res.request).toEqual({ method: 'GET', url: `${base}/items`, headers: {} });
    expect(res.header('content-type')).toBe('application/json');
  });

  test('takes a URL object, and upper-cases the usual methods', async () => {
    const res = await probe.fetch(new URL(`${base}/m`), { method: 'patch' });
    expect(res.request.method).toBe('PATCH');
    expect(seen.at(-1)!.method).toBe('PATCH');
  });

  test('sends a plain object or array as JSON, adding the content type unless given', async () => {
    await probe.fetch(`${base}/b`, { method: 'POST', body: { a: [1] } });
    expect(seen.at(-1)).toMatchObject({ body: '{"a":[1]}' });
    expect(seen.at(-1)!.headers['content-type']).toBe('application/json');
    await probe.fetch(`${base}/b`, {
      method: 'POST',
      body: [1, 2],
      headers: { 'Content-Type': 'application/merge-patch+json' },
    });
    expect(seen.at(-1)).toMatchObject({ body: '[1,2]' });
    expect(seen.at(-1)!.headers['content-type']).toBe('application/merge-patch+json');
  });

  test.each([
    ['an object', { 'x-api-key': 'headers-value-1' }],
    ['Headers', new Headers({ 'x-api-key': 'headers-value-1' })],
    ['pairs', [['x-api-key', 'headers-value-1']]],
    ['a Map', new Map([['x-api-key', 'headers-value-1']])],
  ])('takes headers as %s', async (_, headers) => {
    const res = await probe.fetch(`${base}/h`, { headers: headers as HeadersInit });
    expect(seen.at(-1)!.headers['x-api-key']).toBe('headers-value-1');
    expect(res.request.headers).toEqual({ 'x-api-key': '••••' });
  });

  test('sends a user and password in the URL as Basic, in UTF-8', async () => {
    const at = base.replace('//', '//us%C3%A9r:p%C3%A4ssword@');
    const res = await probe.fetch(`${at}/u`);
    expect(seen.at(-1)!.headers.authorization).toBe(
      `Basic ${Buffer.from('usér:pässword').toString('base64')}`,
    );
    expect(res.url).toBe(`${base}/u`);
    expect(res.request.url).toBe(`${base}/u`);
  });

  test('lets an explicit Authorization header win over the URL', async () => {
    const at = base.replace('//', '//user:urlpassword@');
    await probe.fetch(`${at}/u`, { headers: { Authorization: 'Bearer explicit-one' } });
    expect(seen.at(-1)!.headers.authorization).toBe('Bearer explicit-one');
  });

  test.each([
    ['application/json', '{"a":1}', { a: 1 }],
    ['application/problem+json; charset=utf-8', '[1]', [1]],
    ['text/plain', '  [1,2]', [1, 2]],
    ['text/plain', '{"a":1}', { a: 1 }],
    ['text/plain', '42', '42'],
    ['application/json', '42', 42],
    ['application/json', '{oops', '{oops'],
    ['text/plain', '[INFO] started', '[INFO] started'],
    [undefined, 'héllo', 'héllo'],
    [undefined, '{"a":1}', { a: 1 }],
    ['text/csv', 'a,b', 'a,b'],
  ])('reads %s %j', async (type, body, data) => {
    routes.set('/r', (_, res) => reply(res, type, body));
    expect((await probe.fetch(`${base}/r`)).data).toEqual(data);
  });

  test.each([
    ['application/octet-stream', Buffer.from('{"a":1}')],
    ['image/png', Buffer.from([137, 80, 78, 71])],
    [undefined, Buffer.from([0xff, 0xfe, 0x00])],
  ])('gives bytes for %s', async (type, body) => {
    routes.set('/r', (_, res) => reply(res, type, body));
    const { data } = await probe.fetch(`${base}/r`);
    expect(data).toBeInstanceOf(Uint8Array);
    expect([...data]).toEqual([...body]);
  });

  test('gives null for an empty body', async () => {
    routes.set('/r', (_, res) => reply(res, 'application/json', ''));
    const res = await probe.fetch(`${base}/r`);
    expect(res.data).toBeNull();
    expect(text(res)).toContain('200 OK');
  });

  test('shows the method, URL, status, time, size, tree, headers and curl', async () => {
    routes.set('/c', (_, res) => json(res, { name: 'Fremont <b>' }));
    const res = await probe.fetch(`${base}/c`);
    const card = html(res);
    for (const part of [
      'GET',
      `${base}/c`,
      '200 OK',
      ' ms · ',
      ' B',
      '<details open><summary><code>body</code>',
      'name: &quot;Fremont &lt;b&gt;&quot;',
      '<summary>Response headers</summary>',
      '<summary>curl</summary>',
      '<div><code>content-type: application/json</code></div>',
    ]) {
      expect(card).toContain(part);
    }
    expect(card.match(/<style>/g)).toHaveLength(1);
    expect(card).not.toContain('<table');
    expect(card).not.toMatch(/<script|<link|src="http|url\(/);
    expect(text(res)).toContain(`GET ${base}/c\n200 OK`);
    expect(text(res)).toContain('name: "Fremont <b>"');
  });

  test('shows a text body in pre', async () => {
    routes.set('/t', (_, res) => reply(res, 'text/html', '<script>alert(1)</script>'));
    const card = html(await probe.fetch(`${base}/t`));
    expect(card).toContain('<pre>&lt;script&gt;alert(1)&lt;/script&gt;</pre>');
    expect(card).not.toContain('<script');
  });

  test('shows a small image as a data: URI, but not an SVG, a big one or other bytes', async () => {
    const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
    routes.set('/i', (_, res) => reply(res, 'image/png', png));
    expect(html(await probe.fetch(`${base}/i`))).toContain(
      `src="data:image/png;base64,${png.toString('base64')}"`,
    );
    routes.set('/i', (_, res) => reply(res, 'image/svg+xml', '<svg onload="x()"/>'));
    expect(html(await probe.fetch(`${base}/i`))).not.toContain('<img');
    routes.set('/i', (_, res) => reply(res, 'image/png', Buffer.alloc(1024 * 1024)));
    const big = await probe.fetch(`${base}/i`);
    expect(html(big)).not.toContain('<img');
    expect(text(big)).toContain('1048576 bytes of image/png');
    routes.set('/i', (_, res) => reply(res, 'application/pdf', 'abc'));
    expect(text(await probe.fetch(`${base}/i`))).toContain('3 bytes of application/pdf');
  });

  test('shows an HTTP error status as a card, not a throw', async () => {
    routes.set('/e', (_, res) => json(res, { title: 'Nope' }, 404));
    const res = await probe.fetch(`${base}/e`);
    expect(res.ok).toBe(false);
    expect(html(res)).toContain('<span class="bad">404 Not Found</span>');
    expect(text(res)).toContain('title: "Nope"');
  });

  test('says that a call was redirected, and gives the final URL', async () => {
    routes.set('/from', (_, res) => res.writeHead(302, { location: '/to' }).end());
    routes.set('/to', (_, res) => json(res, {}));
    const res = await probe.fetch(`${base}/from`);
    expect(res.url).toBe(`${base}/to`);
    expect(text(res)).toContain(`Redirected to ${base}/to`);
    expect(text(await probe.fetch(`${base}/to`))).not.toContain('Redirected');
  });

  test('gives the request as curl, fetch and Python', async () => {
    const res = await probe.fetch(`${base}/as?q=it's`, {
      method: 'POST',
      body: { note: "it's", on: true, off: false, none: null },
    });
    expect(res.as('curl')).toBe(
      [
        `curl -X POST '${base}/as?q=it%27s'`,
        `-H 'content-type: application/json'`,
        `--data-raw '{"note":"it'\\''s","on":true,"off":false,"none":null}'`,
      ].join(' \\\n  '),
    );
    expect(res.as('python')).toContain(
      'json={"note": "it\'s", "on": True, "off": False, "none": None}',
    );
    expect(res.as('fetch')).toContain(`body: JSON.stringify({"note":"it's",`);
    expect((await probe.fetch(`${base}/as`, { method: 'HEAD' })).as('curl')).toBe(
      `curl --head '${base}/as'`,
    );
    const form = new FormData();
    form.set('name', '@/etc/passwd');
    form.set('file', new Blob(['abc']), 'a.txt');
    const sent = await probe.fetch(`${base}/as`, { method: 'POST', body: form });
    expect(sent.as('curl')).toContain(`--form-string 'name=@/etc/passwd'`);
    expect(sent.as('curl')).toContain(`-F 'file=@FILE'`);
    expect(sent.as('python')).toContain('open("FILE", "rb")');
    expect(sent.as('fetch')).toContain('new FormData()');
    const raw = await probe.fetch(`${base}/as`, { method: 'POST', body: '@note' });
    expect(raw.as('curl')).toContain(`--data-raw '@note'`);
  });

  test('throws an Error with the method, the URL and the reason, and no cause', async () => {
    const [closed, at] = await listen([]);
    closed.close();
    const error = await probe
      .fetch(`${at.replace('//', '//u:closedpassword@')}/x?token=closedtoken1`)
      .catch((e: Error) => e);
    expect(error).toBeInstanceOf(Error);
    const { message, cause, stack } = error as Error;
    expect(message).toContain(`probe.fetch: GET ${at}/x?token=•••• failed: fetch failed`);
    expect(message).toContain('ECONNREFUSED');
    expect(cause).toBeUndefined();
    expect(`${message}${stack}`).not.toMatch(/closedpassword|closedtoken1/);
  });

  test('adds the CORS hint in a browser kernel only, and only for a TypeError', async () => {
    const fail = (name: string) =>
      vi
        .spyOn(globalThis, 'fetch')
        .mockRejectedValue(
          name === 'TypeError' ? new TypeError('Failed to fetch') : new Error('other'),
        );
    const call = () => probe.fetch(`${base}/x`).catch((e: Error) => e.message);
    fail('TypeError');
    expect(await call()).not.toContain('CORS');
    vi.stubGlobal('process', { versions: {} });
    const message = await call();
    expect(message).toContain('refuse requests from a browser (CORS)');
    expect(message).toContain('connected machine');
    for (const runtime of ['Deno', 'Bun']) {
      vi.stubGlobal(runtime, {});
      expect(await call()).not.toContain('CORS');
      vi.stubGlobal(runtime, undefined);
    }
    fail('Error');
    expect(await call()).not.toContain('CORS');
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  test.each(['init.signal', 'jupyter.signal'])('%s aborts the call and the body', async which => {
    // Headers and part of the body, then nothing.
    routes.set('/slow', (_, res) => {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.write('part');
    });
    const cell = new AbortController();
    const own = new AbortController();
    vi.stubGlobal('jupyter', { signal: cell.signal });
    const pending = probe.fetch(`${base}/slow`, { signal: own.signal });
    const chosen = which === 'init.signal' ? own : cell;
    setTimeout(() => chosen.abort(), 100);
    const error = await pending.catch((e: unknown) => e);
    expect(error).toBe(chosen.signal.reason);
    expect((error as Error).name).toBe('AbortError');
    vi.unstubAllGlobals();
  });

  test('uses jupyter.signal by default', async () => {
    const cell = new AbortController();
    cell.abort();
    vi.stubGlobal('jupyter', { signal: cell.signal });
    await expect(probe.fetch(`${base}/x`)).rejects.toBe(cell.signal.reason);
    vi.unstubAllGlobals();
  });
});

/* ------------------------------------------------------------------ hiding */

const b64 = (s: string) => Buffer.from(s).toString('base64');

interface Way {
  url?: (base: string) => string;
  init?: probe.Init;
  /** Every text that must not show. */
  secrets: string[];
}

const SECRET_QUERY = [
  'key',
  'api_key',
  'api-key',
  'apikey',
  'access_token',
  'Access-Token',
  'token',
  'sig',
  'signature',
  'secret',
  'password',
  'client_secret',
  'code',
  'auth',
  'X-Amz-Signature',
  'x-amz-credential',
  'X_Amz_Security_Token',
];
const SECRET_HEADERS = [
  'Proxy-Authorization',
  'Set-Cookie',
  'X-API-Key',
  'Api-Key',
  'ApiKey',
  'X-Auth-Token',
  'X-Client-Secret',
  'X-Password',
  'X-Passwd',
  'My-Api-Key-2',
  'X-Credential',
  'X-Auth',
  'Auth-User',
];
const unique = (name: string) => `s3cr3t-${name.replaceAll('_', 'u')}-value`;

const WAYS: Record<string, Way> = {
  'a bearer token': {
    init: { headers: { Authorization: 'Bearer bearer.token+value/1' } },
    secrets: ['bearer.token+value/1'],
  },
  'a token with no scheme': {
    init: { headers: { authorization: 'rawauthorizationvalue' } },
    secrets: ['rawauthorizationvalue'],
  },
  'a Basic header': {
    init: { headers: { Authorization: `Basic ${b64('ada:basic pass&word')}` } },
    secrets: [b64('ada:basic pass&word'), 'ada:basic pass&word', 'basic pass&word'],
  },
  'a user and password in the URL': {
    url: at => at.replace('//', '//lovelace:url%20pass%22word@'),
    secrets: ['url pass"word', 'url%20pass%22word', b64('lovelace:url pass"word')],
  },
  'a key as the user in the URL': {
    url: at => at.replace('//', '//sk_live_userkey@'),
    secrets: ['sk_live_userkey', b64('sk_live_userkey:')],
  },
  'a cookie': {
    init: { headers: { Cookie: 'a=1; session=cookievalue123; b="quotedcookie9"' } },
    secrets: ['cookievalue123', 'quotedcookie9'],
  },
  ...Object.fromEntries(
    SECRET_HEADERS.map(name => [
      `the ${name} header`,
      { init: { headers: { [name]: unique(name) } }, secrets: [unique(name)] },
    ]),
  ),
  ...Object.fromEntries(
    SECRET_QUERY.map(name => [
      `the ${name} query parameter`,
      { url: (at: string) => `${at}?${name}=${unique(name)}&page=2`, secrets: [unique(name)] },
    ]),
  ),
  'an encoded query value': {
    url: at => `${at}?token=a%2Fb%3Dc%20d%3Cef`,
    secrets: ['a%2Fb%3Dc%20d%3Cef', 'a%2fb%3dc%20d%3cef', 'a/b=c d<ef'],
  },
  'a JSON body field, deep': {
    init: {
      method: 'POST',
      body: { a: [{ password: 'deep"pass<word>', client_secret: { x: 'nested-secret-1' } }] },
    },
    secrets: ['deep"pass<word>', 'deep\\"pass<word>', 'deep&quot;pass', 'nested-secret-1'],
  },
  'a numeric body field': {
    init: { method: 'POST', body: { code: 987654321 } },
    secrets: ['987654321'],
  },
  'a JSON body as a string': {
    init: { method: 'POST', body: '{"refresh_token":"stringrefresh1"}' },
    secrets: ['stringrefresh1'],
  },
  'lines of JSON': {
    init: { method: 'POST', body: '{"a":1}\n{"password":"linepassword1"}\n' },
    secrets: ['linepassword1'],
  },
  'a form string': {
    init: {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: 'grant=x&client_secret=form%20secret%21',
    },
    secrets: ['form%20secret%21', 'form secret!'],
  },
  URLSearchParams: {
    init: { method: 'POST', body: new URLSearchParams({ password: 'params secret 1' }) },
    secrets: ['params secret 1', 'params+secret+1'],
  },
  FormData: {
    init: {
      method: 'POST',
      body: (() => {
        const form = new FormData();
        form.set('token', 'formdata-token-1');
        return form;
      })(),
    },
    secrets: ['formdata-token-1'],
  },
};

/** Every string an object shows to code that walks its enumerable fields. */
function enumerable(value: unknown, out: string[] = []): string[] {
  if (value && typeof value === 'object') {
    for (const [key, child] of Object.entries(value)) {
      out.push(key);
      enumerable(child, out);
    }
  } else out.push(String(value));
  return out;
}

/** Each way out, as text. */
const OUTS: Record<string, (res: probe.Reply) => string> = {
  'the card HTML': res => html(res),
  'the card text': res => text(res),
  'as curl': res => res.as('curl'),
  'as fetch': res => res.as('fetch'),
  'as python': res => res.as('python'),
  'console.log': res => nodeInspect(res, { depth: 20, maxStringLength: Infinity }),
  'JSON.stringify': res => JSON.stringify(res),
  'enumerable fields': res => enumerable({ ...res }).join('\n'),
  inspect: res => both(probe.inspect(res)),
  'inspect with find': res => both(probe.inspect(res, /./)),
  'inspect of a value holding it': res => both(probe.inspect({ reply: res, all: [res] })),
  shape: res => `${both(probe.shape(res))}${JSON.stringify(probe.shape(res).fields)}`,
  'shape of its data': res => both(probe.shape(res.data)),
  'inspect of its data': res => both(probe.inspect(res.data, '')),
};

const escaped = (s: string) =>
  s.replace(
    /[&<>"']/g,
    c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!,
  );

describe('a credential never shows', () => {
  test.each(Object.entries(WAYS))('%s', async (_, way) => {
    const url = (way.url ?? (at => at))(`${base}/echo`);
    const res = await probe.fetch(url, way.init);
    // The call was real: the server said the secret back.
    const said = JSON.stringify(res.data);
    expect(way.secrets.some(s => said.includes(JSON.stringify(s).slice(1, -1)))).toBe(true);
    for (const [name, out] of Object.entries(OUTS)) {
      const output = out(res);
      for (const secret of way.secrets) {
        for (const form of [secret, escaped(secret), JSON.stringify(secret).slice(1, -1)]) {
          expect(output.includes(form), `${name} shows ${form}`).toBe(false);
        }
      }
    }
  });

  test.each(Object.entries(WAYS))('%s, in a failed request', async (_, way) => {
    const [closed, at] = await listen([]);
    closed.close();
    const url = (way.url ?? (a => a))(`${at}/echo`);
    const error = (await probe.fetch(url, way.init).catch((e: unknown) => e)) as Error;
    expect(error.message).toContain('probe.fetch:');
    const output = nodeInspect(error, { depth: 20 });
    for (const secret of way.secrets) expect(output).not.toContain(secret);
  });

  test('not in the error for a header that can’t be sent', async () => {
    const error = (await probe
      .fetch(`${base}/x`, { headers: { Authorization: 'Bearer broken\nsecretvalue' } })
      .catch((e: unknown) => e)) as Error;
    expect(error.message).toContain("the Authorization header can't be sent");
    expect(nodeInspect(error)).not.toMatch(/broken|secretvalue/);
  });

  test('not in the error for a URL that can’t be parsed', async () => {
    const error = (await probe
      .fetch('http://user:unparsable-pass@[bad')
      .catch((e: unknown) => e)) as Error & { input?: string };
    expect(error.message).toContain('not valid');
    expect(nodeInspect(error)).not.toContain('unparsable');
  });

  test('nor when the runtime’s reason quotes it', async () => {
    const spy = vi.spyOn(globalThis, 'fetch').mockRejectedValue(
      new TypeError('cannot load https://a:quoted-pass@h/?sig=quoted-sig-1', {
        cause: new Error('Bearer quoted-bearer-1'),
      }),
    );
    const error = (await probe
      .fetch(`${base}/x`, { headers: { authorization: 'Bearer quoted-bearer-1' } })
      .catch((e: unknown) => e)) as Error;
    spy.mockRestore();
    expect(nodeInspect(error)).not.toMatch(/quoted-pass|quoted-sig-1|quoted-bearer-1/);
    expect(error.cause).toBeUndefined();
  });

  test('keeps data whole, and header() raw', async () => {
    routes.set('/login', (_, res) => {
      res.writeHead(200, {
        'content-type': 'application/json',
        'set-cookie': ['sid=setcookie-value-1; Path=/', 'b=setcookie-value-2'],
        'x-session-token': 'response-header-token',
      });
      res.end(JSON.stringify({ access_token: 'login-access-token-1' }));
    });
    const res = await probe.fetch(`${base}/login`);
    expect(res.data.access_token).toBe('login-access-token-1');
    expect(res.header('x-session-token')).toBe('response-header-token');
    expect(res.headers['set-cookie']).toBe('••••');
    expect(res.headers['x-session-token']).toBe('••••');
    for (const out of Object.values(OUTS)) {
      expect(out(res)).not.toMatch(/setcookie-value|response-header-token|login-access-token/);
    }
  });

  test('hides the answer’s secret fields by name', async () => {
    const names = [
      'access_token',
      'refresh_token',
      'id_token',
      'client_secret',
      'password',
      'api_key',
      'secret',
      'private_key',
    ];
    // Short ones, which aren't remembered: the name alone hides them.
    const answer = { list: [Object.fromEntries(names.map((n, i) => [n, `v${i}x`]))] };
    routes.set('/fields', (_, res) => json(res, answer));
    const res = await probe.fetch(`${base}/fields`);
    expect(res.data).toEqual(answer);
    for (const out of Object.values(OUTS)) expect(out(res)).not.toMatch(/v\dx/);
    expect(text(res)).toContain('access_token: ••••');
  });

  test('hides them in a form or broken JSON answer too', async () => {
    routes.set('/form', (_, res) =>
      reply(res, 'application/x-www-form-urlencoded', 'access_token=form-answer-token&t=b'),
    );
    routes.set('/broken', (_, res) =>
      reply(res, 'application/json', '{"access_token": "broken-answer-token", '),
    );
    for (const path of ['form', 'broken']) {
      const res = await probe.fetch(`${base}/${path}`);
      expect(res.data).toContain(`${path}-answer-token`);
      for (const out of Object.values(OUTS)) expect(out(res)).not.toContain('answer-token');
    }
  });

  test('reads a text body of many megabytes, and hides what it holds', async () => {
    const big = `{"a":"${'x\\n'.repeat(3e6)}","password":"big\\"body-password", "secret": 1234567`;
    routes.set('/huge', (_, res) => reply(res, 'text/plain', big));
    const res = await probe.fetch(`${base}/huge`);
    expect(res.data).toBe(big);
    const out = both(res);
    expect(out).not.toMatch(/body-password|1234567/);
  }, 30_000);

  test('hides secrets in a location or link header and the final URL', async () => {
    routes.set('/loc', (_, res) =>
      res
        .writeHead(201, {
          location:
            'https://u:locpassword@h.example/cb?code=loc-code-value#access_token=frag-token-1',
          link: '<https://h.example/p?sig=link-sig-value&page=2>; rel="next"',
        })
        .end(),
    );
    const res = await probe.fetch(`${base}/loc`);
    expect(res.headers.location).toBe('https://••••@h.example/cb?code=••••#access_token=••••');
    expect(res.headers.link).toBe('<https://h.example/p?sig=••••&page=2>; rel="next"');
    for (const out of Object.values(OUTS)) {
      expect(out(res)).not.toMatch(/locpassword|loc-code-value|frag-token-1|link-sig-value/);
    }
    routes.set('/hop', (_, r) =>
      r.writeHead(302, { location: '/end?token=hop-token-value' }).end(),
    );
    routes.set('/end', (_, r) => json(r, {}));
    const hopped = await probe.fetch(`${base}/hop`);
    expect(hopped.url).toBe(`${base}/end?token=••••`);
    for (const out of Object.values(OUTS)) expect(out(hopped)).not.toContain('hop-token-value');
  });

  test('replaces only values of 6 or more characters', async () => {
    const res = await probe.fetch(`${base}/echo`, {
      headers: { 'x-api-key': 'abc12', 'api-key': 'abc123' },
    });
    expect(res.headers).not.toHaveProperty('x-api-key');
    expect(res.request.headers).toEqual({ 'x-api-key': '••••', 'api-key': '••••' });
    expect(text(probe.inspect(res.data.said.filter((s: string) => s.startsWith('abc'))))).toBe(
      'value: array, 2 items\n  0: "abc12"\n  1: "••••"',
    );
  });

  test('covers both of two secrets that overlap', async () => {
    await probe.fetch(`${base}/x`, { headers: { token: 'overlapAAAA' } });
    await probe.fetch(`${base}/x`, { headers: { secret: 'AAAAoverlap2' } });
    expect(text(probe.inspect('[overlapAAAAoverlap2]'))).toBe('value: "[••••]"');
  });

  test('scrubs before cutting, so no part of a secret is left', async () => {
    await probe.fetch(`${base}/x`, { headers: { token: 'cut-me-in-half-secret' } });
    const long = `${'x'.repeat(290)}cut-me-in-half-secret`;
    expect(both(probe.inspect(long))).not.toContain('cut-me');
    expect(
      probe.shape([{ a: `${'x'.repeat(50)}cut-me-in-half-secret` }]).fields[0]!.example,
    ).not.toContain('cut-me');
  });
});

/* ----------------------------------------------------------------- inspect */

describe('inspect', () => {
  test('sums up a value and folds its tree', () => {
    const view = probe.inspect({ a: [1, 2], b: null });
    expect(html(view)).toContain('<div class="dim">object, 2 keys</div>');
    expect(text(view)).toBe(
      'value: object, 2 keys\n  a: array, 2 items\n    0: 1\n    1: 2\n  b: null',
    );
  });

  test('takes any value', () => {
    const cycle: Record<string, unknown> = {
      n: 1n,
      u: undefined,
      d: new Date(0),
      bad: new Date('x'),
    };
    cycle.self = cycle;
    cycle.map = new Map<unknown, unknown>([['k', new Set([1])]]);
    cycle.f = function named() {};
    expect(text(probe.inspect(cycle))).toBe(
      [
        'value: object, 7 keys',
        '  n: 1n',
        '  u: undefined',
        '  d: 1970-01-01T00:00:00.000Z',
        '  bad: Invalid Date',
        '  self: [circular]',
        '  map: Map, 1 entry',
        '    k: Set, 1 item',
        '      0: 1',
        '  f: [function named]',
      ].join('\n'),
    );
    for (const value of [null, undefined, 3, 'x', true, Symbol('s')]) {
      expect(text(probe.inspect(value))).toBe(
        `value: ${typeof value === 'string' ? '"x"' : String(value)}`,
      );
    }
    expect(text(probe.inspect(cycle, 'nothing here'))).toBe('0 matches');
  });

  test('uses a Reply’s data', async () => {
    routes.set('/d', (_, res) => json(res, { items: [{ name: 'Ada' }] }));
    const res = await probe.fetch(`${base}/d`);
    expect(text(probe.inspect(res, 'ada'))).toBe('1 match\nitems[0].name: "Ada"');
  });

  test('finds keys and leaf values, in any case, with JavaScript paths', () => {
    const value = {
      Name: 'x',
      items: [{ name: 'a' }, { 'odd key': 'NAME' }],
      'na me': { deep: 1 },
    };
    expect(text(probe.inspect(value, 'name'))).toBe(
      '3 matches\nName: "x"\nitems[0].name: "a"\nitems[1]["odd key"]: "NAME"',
    );
    expect(text(probe.inspect([value], 'na me'))).toBe('1 match\n[0]["na me"]: object, 1 key');
  });

  test.each([/a/g, /a/y])('doesn’t skip matches with %s', find => {
    expect(text(probe.inspect(['a', 'a', 'a'], find))).toBe(
      '3 matches\n[0]: "a"\n[1]: "a"\n[2]: "a"',
    );
  });

  test('can’t be used to learn a hidden value', () => {
    expect(text(probe.inspect({ password: 'oracle' }, 'oracle'))).toBe('0 matches');
  });
});

/* ------------------------------------------------------------------- shape */

describe('shape', () => {
  const rows = [
    { id: 1, n: 1, name: 'a', tags: [{ t: 'x' }], a: { b: { c: { d: 1 } } } },
    { id: 2, n: 1.5, name: null, tags: [] },
    { id: 3, n: 2 },
  ];

  test('gives each field its types, how often it has a value, and an example', () => {
    expect(probe.shape(rows).fields).toEqual([
      { field: 'id', types: 'integer', present: 3, of: 3, example: '1' },
      { field: 'n', types: 'number', present: 3, of: 3, example: '1' },
      { field: 'name', types: 'string or null', present: 1, of: 3, example: '"a"' },
      { field: 'tags', types: 'array', present: 2, of: 3, example: '' },
      { field: 'tags[].t', types: 'string', present: 1, of: 1, example: '"x"' },
      { field: 'a', types: 'object', present: 1, of: 3, example: '' },
      { field: 'a.b', types: 'object', present: 1, of: 1, example: '' },
      { field: 'a.b.c', types: 'object', present: 1, of: 1, example: '' },
    ]);
  });

  test('goes `depth` levels, and cuts an example to 60 characters', () => {
    expect(probe.shape(rows, { depth: 1 }).fields.map(f => f.field)).toEqual([
      'id',
      'n',
      'name',
      'tags',
      'a',
    ]);
    expect(probe.shape(rows, { depth: 4 }).fields.at(-1)!.field).toBe('a.b.c.d');
    expect(probe.shape({ s: 'y'.repeat(100) }).fields[0]!.example).toHaveLength(60);
  });

  test('displays as a table, at most 200 fields, and keeps them all', () => {
    const wide = Object.fromEntries(Array.from({ length: 205 }, (_, i) => [`f${i}`, i]));
    const table = probe.shape(wide);
    expect(table.fields).toHaveLength(205);
    expect(html(table)).toContain('<th>Has a value</th>');
    expect(html(table)).toContain('<td>f199</td>');
    expect(html(table)).not.toContain('<td>f200</td>');
    expect(html(table)).toContain('and 5 more');
  });

  test('takes a Reply', async () => {
    routes.set('/s', (_, res) => json(res, [{ a: 1 }]));
    expect(probe.shape(await probe.fetch(`${base}/s`)).fields.map(f => f.field)).toEqual(['a']);
  });

  test('walks a cycle once', () => {
    const node: Record<string, unknown> = { a: 1 };
    node.next = node;
    expect(probe.shape(node, { depth: 32 }).fields.map(f => f.field)).toEqual(['a', 'next']);
  });
});

/* ------------------------------------------------------------------ limits */

describe('a large answer is cut in the output and whole in the value', () => {
  test('50 children, 300 characters', async () => {
    const value = { list: Array.from({ length: 60 }, (_, i) => i), long: 'z'.repeat(400) };
    routes.set('/big', (_, res) => json(res, value));
    const res = await probe.fetch(`${base}/big`);
    expect(res.data).toEqual(value);
    expect(text(res)).toContain('49: 49');
    expect(text(res)).not.toContain('50: 50');
    expect(text(res)).toContain('… 10 more');
    expect(text(res)).toContain(`${'z'.repeat(300)}… (400 characters)`);
    expect(text(res)).not.toContain('z'.repeat(301));
  });

  test('8 levels, on data of any depth', () => {
    let deep: unknown = 'bottom';
    for (let i = 0; i < 100_000; i++) deep = [deep];
    expect(text(probe.inspect(deep))).toContain('(cut at this level)');
    expect(text(probe.inspect(deep)).split('\n')).toHaveLength(9);
    expect(text(probe.inspect(deep, 'bottom'))).toContain('1 match');
    expect(probe.shape(deep).fields).toEqual([]);
  });

  test('1000 nodes a card', () => {
    const value = Array.from({ length: 50 }, () => Array.from({ length: 50 }, () => 0));
    const card = html(probe.inspect(value));
    expect(card.match(/<code>/g)!.length).toBe(1000);
    expect(card).toContain('more</div>');
  });

  test('about 4000 characters of plain text', () => {
    const view = probe.inspect(Array.from({ length: 50 }, () => 'q'.repeat(200)));
    expect(text(view).length).toBeLessThan(4020);
    expect(text(view).endsWith('… (cut)')).toBe(true);
  });

  test('20,000 characters of a text body', async () => {
    routes.set('/long', (_, res) => reply(res, 'text/plain', 'w'.repeat(30_000)));
    const res = await probe.fetch(`${base}/long`);
    expect(res.data).toHaveLength(30_000);
    expect(html(res)).toContain(`${'w'.repeat(20_000)}\n… (cut)</pre>`);
    expect(html(res)).not.toContain('w'.repeat(20_001));
  });
});

/* ----------------------------------------------------------------- openApi */

const spec = (servers?: unknown[]) => ({
  openapi: '3.1.0',
  info: { title: 'Zoo', version: '2.0' },
  ...(servers ? { servers } : {}),
  paths: {
    '/animals': {
      parameters: [
        { name: 'limit', in: 'query', schema: { type: 'integer' }, description: 'path level' },
        { name: 'x-trace', in: 'header', schema: { type: 'string' } },
      ],
      get: {
        operationId: 'listAnimals',
        summary: 'List the animals',
        description: 'All of them.\n<b>plain</b>',
        parameters: [
          {
            name: 'limit',
            in: 'query',
            required: true,
            schema: { type: 'integer' },
            description: 'operation level',
          },
          { $ref: '#/components/parameters/Kind~1one%20x' },
          { name: 'ids', in: 'query', schema: { type: 'array', items: { type: 'string' } } },
          { name: 'csv', in: 'query', explode: false, schema: { type: 'array' } },
          { name: 'spaced', in: 'query', style: 'spaceDelimited', schema: { type: 'array' } },
          { name: 'piped', in: 'query', style: 'pipeDelimited', schema: { type: 'array' } },
          { name: 'filter', in: 'query', style: 'deepObject', schema: { type: 'object' } },
        ],
        responses: {
          '200': {
            description: 'The animals',
            content: {
              'application/json': {
                schema: { type: 'array', items: { $ref: '#/components/schemas/Animal' } },
              },
            },
          },
          '404': { $ref: '#/components/responses/Missing' },
        },
      },
      post: {
        deprecated: true,
        requestBody: {
          required: true,
          content: { 'application/json': { schema: { $ref: '#/components/schemas/Animal' } } },
        },
        responses: { '201': { description: 'Made' } },
      },
      put: { responses: {} },
      delete: { responses: {} },
      options: { responses: {} },
      head: { responses: {} },
      patch: { responses: {} },
      trace: { responses: {} },
    },
    '/animals/{id}': {
      get: { operationId: 'getAnimal', summary: 'One animal', responses: {} },
    },
    '/files/.{ext}': { get: { responses: {} } },
    '/login': {
      post: {
        requestBody: {
          content: { 'application/x-www-form-urlencoded': { schema: { type: 'object' } } },
        },
        responses: {},
      },
    },
    '@evil.example/x': { get: { responses: {} } },
  },
  components: {
    parameters: {
      'Kind/one x': {
        name: 'kind',
        in: 'query',
        schema: { type: 'string', enum: ['cat', 'dog'] },
      },
    },
    responses: { Missing: { description: 'No such animal' } },
    schemas: {
      Named: {
        type: 'object',
        required: ['name'],
        properties: { name: { type: 'string', description: 'What it’s called' } },
      },
      Animal: {
        allOf: [
          { $ref: '#/components/schemas/Named' },
          {
            type: 'object',
            properties: {
              nick: { type: 'string', nullable: true },
              age: { type: ['integer', 'null'] },
              pet: {
                oneOf: [{ $ref: '#/components/schemas/Cat' }, { $ref: '#/components/schemas/Dog' }],
              },
              any: { anyOf: [{ type: 'string' }, { type: 'integer' }] },
              parent: { $ref: '#/components/schemas/Animal' },
              gone: { $ref: '#/components/schemas/Gone' },
              far: { $ref: 'https://example.com/other.json#/Far' },
              loop: { $ref: '#/components/schemas/Loop' },
            },
          },
        ],
      },
      Cat: { type: 'object' },
      Dog: { type: 'object' },
      Loop: { $ref: '#/components/schemas/Loop' },
    },
  },
});

describe('openApi', () => {
  test('reads a description from a URL, without sensitive headers, and calls its origin', async () => {
    routes.set('/spec.json', (_, res) => json(res, spec()));
    const api = await probe.openApi(`${base}/spec.json`, {
      headers: { Authorization: 'Bearer api-client-token', 'User-Agent': 'test' },
    });
    expect(seen.at(-1)!.headers.authorization).toBeUndefined();
    expect(seen.at(-1)!.headers['user-agent']).toBe('test');
    const res = await api.call('GET /animals/{id}', { path: { id: 'a/b c?' } });
    expect(seen.at(-1)).toMatchObject({ url: '/animals/a%2Fb%20c%3F' });
    expect(seen.at(-1)!.headers.authorization).toBe('Bearer api-client-token');
    expect(res.as('curl')).not.toContain('api-client-token');
    expect(text(api)).toBe(`Zoo 2.0\n12 operations · ${base}/`);
    expect(nodeInspect(api)).not.toContain('api-client-token');
  });

  test.each([
    [
      'YAML',
      'application/yaml',
      'openapi: 3.0.0\n',
      'is YAML. Only OpenAPI 3.x descriptions as JSON',
    ],
    ['YAML as text', 'text/plain', 'openapi: 3.0.0\n', 'is YAML'],
    ['Swagger 2.0', 'application/json', '{"swagger":"2.0"}', 'Swagger 2.0. Only OpenAPI 3.x'],
    ['other JSON', 'application/json', '{}', 'not an OpenAPI description'],
  ])('refuses %s', async (_, type, body, message) => {
    routes.set('/bad', (_, res) => reply(res, type, body));
    await expect(probe.openApi(`${base}/bad`)).rejects.toThrow(message);
  });

  test('says what the description’s address answered', async () => {
    routes.set('/gone', (_, res) => json(res, {}, 404));
    await expect(probe.openApi(`${base}/gone?key=spec-key-value`)).rejects.toThrow(
      `GET ${base}/gone?key=•••• answered 404`,
    );
  });

  test('takes servers from the operation, then the path, then the root, with variables', async () => {
    const doc = spec([{ url: `{where}/root`, variables: { where: { default: base } } }]) as Record<
      string,
      any // eslint-disable-line @typescript-eslint/no-explicit-any
    >;
    doc.paths['/animals/{id}'].servers = [{ url: '/path' }];
    doc.paths['/animals'].get.servers = [{ url: 'op' }];
    doc.paths['/animals'].servers = [{ url: '/path' }];
    routes.set('/dir/spec.json', (_, res) => json(res, doc));
    const api = await probe.openApi(`${base}/dir/spec.json`);
    await api.call('GET /animals', { query: { limit: 1 } });
    expect(seen.at(-1)!.url).toBe('/dir/op/animals?limit=1');
    await api.call('getAnimal', { path: { id: 1 } });
    expect(seen.at(-1)!.url).toBe('/path/animals/1');
    await api.call('POST /login');
    expect(seen.at(-1)!.url).toBe('/root/login');
  });

  test('keeps a base’s path, and lets base win', async () => {
    const api = await probe.openApi(spec([{ url: 'https://unused.example' }]), {
      base: `${base}/v2/`,
    });
    await api.call('get /animals/{id}', { path: { id: 7 } });
    expect(seen.at(-1)!.url).toBe('/v2/animals/7');
    expect(api.base).toBe(`${base}/v2/`);
  });

  test('asks for base when the object names no full server', async () => {
    const api = await probe.openApi(spec());
    await expect(api.call('getAnimal', { path: { id: 1 } })).rejects.toThrow('Pass base');
  });

  test.each([
    ['a header', { headers: { authorization: 'Bearer cross-origin-tok' } }, {}],
    ['a call’s header', {}, { headers: { 'x-api-key': 'cross-origin-key' } }],
    ['a query value', {}, { query: { api_key: 'cross-origin-qry' } }],
    ['a body field', {}, { body: { nested: { password: 'cross-origin-pwd' } } }],
    ['a text body', {}, { body: 'client_secret=cross-origin-txt' }],
  ])('refuses to send %s to another origin the description names', async (_, client, call) => {
    routes.set('/x.json', (_, res) => json(res, spec([{ url: otherBase }])));
    const before = otherSeen.length;
    for (const api of [
      await probe.openApi(`${base}/x.json`, client),
      await probe.openApi(spec([{ url: otherBase }]), client),
    ]) {
      const op = 'body' in call ? 'POST /animals' : 'GET /animals/{id}';
      const error = (await api
        .call(op, { path: { id: 1 }, ...call })
        .catch((e: unknown) => e)) as Error;
      expect(error.message).toContain(`to ${otherBase}`);
      expect(error.message).toContain('pass base:');
      expect(error.message).not.toContain('cross-origin-');
    }
    expect(otherSeen).toHaveLength(before);
  });

  test('sends to another origin with no credential, or once base allows it', async () => {
    routes.set('/x.json', (_, res) => json(res, spec([{ url: otherBase }])));
    const open = await probe.openApi(`${base}/x.json`);
    await open.call('getAnimal', { path: { id: 1 } });
    expect(otherSeen.at(-1)!.url).toBe('/animals/1');
    const allowed = await probe.openApi(`${base}/x.json`, {
      headers: { authorization: 'Bearer allowed-token' },
      base: otherBase,
    });
    await allowed.call('getAnimal', { path: { id: 2 } });
    expect(otherSeen.at(-1)!.headers.authorization).toBe('Bearer allowed-token');
  });

  test('refuses when the description moved to another origin with no server', async () => {
    routes.set('/moved', (_, res) =>
      res.writeHead(302, { location: `${otherBase}/x2.json` }).end(),
    );
    routes.set('/x2.json', (_, res) => json(res, spec()));
    const api = await probe.openApi(`${base}/moved`, {
      headers: { authorization: 'Bearer moved-tok' },
    });
    await expect(api.call('getAnimal', { path: { id: 1 } })).rejects.toThrow('pass base');
  });

  test('can’t be led to another host by a path', async () => {
    const api = await probe.openApi(spec(), { base: 'http://127.0.0.1:1' });
    await expect(api.call('GET @evil.example/x')).rejects.toThrow(
      'http://127.0.0.1:1/@evil.example/x',
    );
  });

  test('lists operations of every method, and filters them', async () => {
    const api = await probe.openApi(spec(), { base });
    const all = api.operations();
    expect(all.map(o => o.operation.split(' ')[0]).slice(0, 8)).toEqual([
      'GET',
      'PUT',
      'POST',
      'DELETE',
      'OPTIONS',
      'HEAD',
      'PATCH',
      'TRACE',
    ]);
    expect(api.operations('one animal')).toEqual([
      { operation: 'GET /animals/{id}', about: 'One animal', deprecated: false },
    ]);
    expect(api.operations(/^post \/animals/i)).toEqual([
      { operation: 'POST /animals', about: '', deprecated: true },
    ]);
  });

  test('describes parameters, body and answers', async () => {
    const api = await probe.openApi(spec(), { base });
    const get = text(api.describe('listAnimals'));
    for (const line of [
      'GET /animals',
      'List the animals',
      'All of them.\n<b>plain</b>',
      'limit | query | integer | yes |  | operation level',
      'x-trace | header | string |',
      'kind | query | string |  | cat, dog |',
      'ids | query | array of string',
      '200 | The animals | application/json',
      '404 | No such animal |',
      'Fields of the 200 answer\nField | Type | Required',
      '[].name | string | yes |  | What it’s called',
      '[].nick | string or null',
      '[].age | integer or null',
      '[].pet | one of: Cat, Dog',
      '[].any | one of: string, integer',
      '[].parent | object',
      '[].parent.parent.name | string',
      '[].gone | Gone',
      '[].far | Far',
      '[].loop | Loop',
    ]) {
      expect(get).toContain(line);
    }
    expect(get).not.toContain('path level');
    expect(get).not.toContain('parent.parent.parent.');
    expect(html(api.describe('listAnimals'))).toContain('&lt;b&gt;plain&lt;/b&gt;');
    const post = text(api.describe('post /animals'));
    expect(post).toContain('Deprecated');
    expect(post).toContain('Request body (application/json, required)\nField | Type');
    expect(post).toContain('name | string | yes');
  });

  test('names what is missing before sending anything', async () => {
    const api = await probe.openApi(spec(), { base });
    const before = seen.length;
    await expect(api.call('getAnimal')).rejects.toThrow('GET /animals/{id} needs path.id');
    await expect(api.call('listAnimals', { query: { kind: 'cat' } })).rejects.toThrow(
      'needs query.limit',
    );
    for (const id of ['', '.', '..']) {
      await expect(api.call('getAnimal', { path: { id } })).rejects.toThrow("path.id can't be");
    }
    await expect(api.call('GET /files/.{ext}', { path: { ext: '.x' } })).resolves.toBeDefined();
    expect(seen).toHaveLength(before + 1);
  });

  test('writes arrays by style and explode, deep objects, and leaves out undefined', async () => {
    const api = await probe.openApi(spec(), { base });
    await api.call('listAnimals', {
      query: {
        limit: 0,
        kind: undefined,
        ids: ['a', 'b c'],
        csv: ['a,1', 'b'],
        spaced: ['a', 'b'],
        piped: ['a', 'b'],
        filter: { 'a b': 'c&d', skip: undefined },
        other: [1, 2],
      },
    });
    expect(seen.at(-1)!.url).toBe(
      '/animals?limit=0&ids=a&ids=b%20c&csv=a%2C1,b&spaced=a%20b&piped=a|b&filter[a%20b]=c%26d&other=1&other=2',
    );
  });

  test('sends a plain object as JSON, or as a form when that is all it takes', async () => {
    const api = await probe.openApi(spec(), { base });
    await api.call('POST /animals', { body: { name: 'Ada' } });
    expect(seen.at(-1)!.body).toBe('{"name":"Ada"}');
    await api.call('POST /login', {
      body: { user: 'ada', password: 'form-login-pass', n: undefined },
    });
    expect(seen.at(-1)!.body).toBe('user=ada&password=form-login-pass');
    expect(seen.at(-1)!.headers['content-type']).toContain('application/x-www-form-urlencoded');
  });

  test('hides a secret path parameter, and takes a signal', async () => {
    const doc = { openapi: '3.0.3', paths: { '/reset/{token}': { get: {} } } };
    const api = await probe.openApi(doc, { base });
    const res = await api.call('GET /reset/{token}', { path: { token: 'path-reset-token' } });
    for (const out of Object.values(OUTS)) expect(out(res)).not.toContain('path-reset-token');
    const stop = new AbortController();
    stop.abort();
    await expect(
      api.call('GET /reset/{token}', { path: { token: 1 }, signal: stop.signal }),
    ).rejects.toBe(stop.signal.reason);
  });

  test('suggests near matches for an unknown operation', async () => {
    const api = await probe.openApi(spec(), { base });
    const error = (await api.call('GET /animal').catch((e: unknown) => e)) as Error;
    expect(error.message).toContain('has no GET /animal. Near: ');
    expect(error.message.split('Near: ')[1]!.split('; ').length).toBeLessThanOrEqual(5);
    expect(error.message).toContain('GET /animals');
    expect(() => api.describe('getAnimals')).toThrow('getAnimal');
  });
});

test('the module has no imports', async () => {
  const { readFile } = await import('node:fs/promises');
  const source = await readFile(new URL('./mod.ts', import.meta.url), 'utf8');
  expect(source).not.toMatch(/^\s*(import|export .* from)\b|\bimport\(|\brequire\(/m);
});
