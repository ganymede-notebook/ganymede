// @vitest-environment node
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { inspect as nodeInspect } from 'node:util';
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';
import * as probe from './mod.ts';

const DISPLAY = Symbol.for('Jupyter.display');
/** Room in the time limits for a loaded machine, such as one in CI. */
const SLOW = process.env.CI ? 4 : 1;
/**
 * Starts a clock of this thread's CPU time, in ms: the time a busy machine
 * gives to others doesn't count. An older Node has only the process's.
 */
function cpuClock(): () => number {
  const usage = (process.threadCpuUsage ?? process.cpuUsage).bind(process);
  const before = usage();
  return () => {
    const { user, system } = usage(before);
    return (user + system) / 1000;
  };
}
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
      const route = routes.get(req.url!.split('?')[0]!);
      if (typeof route === 'function') route(request, res);
      else echo(request, res);
    });
  });
  return new Promise(resolve => {
    // Some tests hold the event loop for seconds: an idle socket must last.
    made.keepAliveTimeout = 120_000;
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
    const res = await probe.fetch(`${base}/h`, {
      headers: headers as unknown as Record<string, string>,
    });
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
    init: { method: 'POST', body: { token: 987654321 } },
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
      'token',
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
    // Its cells don't wrap.
    expect(html(table)).toContain('<th class="nw">Has a value</th>');
    expect(html(table)).toContain('<td class="nw">1 of 1</td>');
    expect(html(table)).toContain('.gm-probe .nw{white-space:nowrap}');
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
    expect(text(view).length).toBeLessThan(4000);
    // Shorter lines, not fewer items.
    expect(text(view)).toContain('\n  49: "qqq');
    expect(text(view)).not.toContain('q'.repeat(100));
    expect(html(view)).toContain('q'.repeat(200));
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
      any // eslint-disable-line @typescript-eslint/no-explicit-any -- an OpenAPI description is JSON of any shape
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

/* ------------------------------------------------- credentials in an answer */

/** No way out of `res` shows any of `secrets`. */
function hidden(res: probe.Reply, ...secrets: string[]) {
  for (const [name, out] of Object.entries(OUTS)) {
    const output = out(res);
    for (const secret of secrets) {
      expect(output.includes(secret), `${name} shows ${secret}`).toBe(false);
    }
  }
}

/** The reply to a GET that answers `body`. */
async function answered(type: string, body: string, headers: Record<string, string> = {}) {
  routes.set('/answer', (_, res) => {
    res.writeHead(200, { 'content-type': type, ...headers });
    res.end(body);
  });
  return probe.fetch(`${base}/answer`);
}

describe('a credential in an answer never shows', () => {
  test.each([
    [
      'URLs in JSON',
      'application/json',
      JSON.stringify({
        again: 'urlpw-hunter2',
        url: 'https://b.s3.example/f?X-Amz-Signature=amzsig-0123456789&x=1',
        next: 'https://u:urlpw-hunter2@h.example/x',
      }),
    ],
    [
      'URLs in text',
      'text/plain',
      'See https://b.s3.example/f?x=1&X-Amz-Signature=amzsig-0123456789. ' +
        'Or https://u:urlpw-hunter2@h.example/x',
    ],
    [
      'URLs in HTML',
      'text/html',
      '<a href="https://u:urlpw-hunter2@h.example/?a=1&amp;token=amzsig-0123456789">x</a>',
    ],
    [
      'URLs in JSON that did not parse',
      'application/json',
      '{"u":"https:\\/\\/u:urlpw-hunter2@h.example\\/?a=1\\u0026sig=amzsig-0123456789",',
    ],
  ])('%s', async (_, type, body) => {
    const res = await answered(type, body);
    expect(JSON.stringify(res.data)).toContain('amzsig-0123456789');
    hidden(res, 'urlpw-hunter2', 'amzsig-0123456789');
    expect(text(probe.inspect(res.data))).toContain('••••');
  });

  test('a URL in any value shown, not only an answer', () => {
    const value = [{ link: 'https://u:valuepw-31337@h.example/?sig=valuesig-31337' }];
    for (const out of [
      both(probe.inspect(value)),
      both(probe.inspect(value, 'h.example')),
      both(probe.shape(value)),
      JSON.stringify(probe.shape(value).fields),
    ]) {
      expect(out).toContain('h.example');
      expect(out).not.toMatch(/valuepw-31337|valuesig-31337/);
    }
  });

  test('a secret query value that is JSON', async () => {
    const res = await probe.fetch(`${base}/x?f=%7B%22password%22%3A%22jq1%22%7D`);
    expect(res.url).toBe(`${base}/x?f=••••`);
    expect(text(res)).not.toContain('jq1');
  });

  test('a secret response header the body echoes', async () => {
    const res = await answered('application/json', '{"said":"hdr-echo-value-1"}', {
      'x-session-token': 'hdr-echo-value-1',
      'set-cookie': 'sid=cookie-echo-value-1; Path=/',
    });
    hidden(res, 'hdr-echo-value-1');
    const cookie = await answered('application/json', '{"said":"cookie-echo-value-2"}', {
      'set-cookie': 'sid=cookie-echo-value-2; Path=/',
    });
    hidden(cookie, 'cookie-echo-value-2');
    // A count is no credential.
    const count = await answered('application/json', '{"total":150000}', {
      'x-ratelimit-limit-tokens': '150000',
    });
    expect(text(count)).toContain('total: 150000');
  });

  test('an answer’s secret field echoed elsewhere', async () => {
    const res = await answered(
      'application/json',
      '{"again":"field-echo-1","access_token":"field-echo-1"}',
    );
    hidden(res, 'field-echo-1');
    expect(text(probe.inspect('field-echo-1'))).toBe('value: "••••"');
  });

  test('a text answer’s secret echoed later', async () => {
    await answered('text/plain', 'password=text-echo-pass-1&u=ada');
    expect(text(probe.inspect(['text-echo-pass-1']))).toContain('0: "••••"');
  });

  test('a form answer’s secret echoed later, when it does not look like one', async () => {
    await answered('application/x-www-form-urlencoded', 'password=form-mime-pass&u=ada b');
    expect(text(probe.inspect(['form-mime-pass']))).toContain('0: "••••"');
  });

  test('values nested in a secret field', async () => {
    const res = await answered(
      'application/json',
      JSON.stringify({
        again: 'nested-deep-value-1',
        also: 'nested-item-value-2',
        access_token: { value: 'nested-deep-value-1', list: ['nested-item-value-2'] },
      }),
    );
    hidden(res, 'nested-deep-value-1', 'nested-item-value-2');
  });

  test.each([
    ['an array', '{"secret":["lines-nested-1", "a]b"]}\n{"x":"lines-nested-1"}\n'],
    ['an object', '{"secret":{"v":"lines-nested-1","n":[1]}}\n{"x":"lines-nested-1"}\n'],
    ['one cut short', '{"x":"lines-nested-1"}\n{"secret":{"v":["lines-nested-1'],
  ])('lines of JSON with %s as the secret', async (_, body) => {
    const res = await answered('application/x-ndjson', body);
    expect(res.data).toBe(body);
    hidden(res, 'lines-nested-1', 'a]b');
    expect(text(res)).toContain('"secret":"••••"');
  });

  test.each([
    ['text/plain', 'password=a1b2c&u=ada'],
    ['application/x-www-form-urlencoded', 'password=a1b2c&u=ada'],
    ['application/x-www-form-urlencoded', 'u=ada b&password=a1b2c'],
    ['text/plain', 'password=a1b2c&u=ada\n'],
  ])('a short secret in a %s answer', async (type, body) => {
    const res = await answered(type, body);
    expect(res.data).toBe(body);
    hidden(res, 'a1b2c');
    expect(res.toJSON().data).toContain('password=••••');
  });

  test('a word under key or code is hidden by name, not everywhere', async () => {
    const res = await probe.fetch(`${base}/echo?code=statusText&key=headers`, {
      method: 'POST',
      body: { key: 'status', code: 'request' },
    });
    expect(res.url).toBe(`${base}/echo?code=••••&key=••••`);
    expect(res.request.body).toEqual({ key: '••••', code: '••••' });
    expect(text(probe.inspect(['status request headers']))).toContain('status request headers');
  });

  test.each(['digit4u', 'sixteen-letters-x'])('but %s is remembered', async value => {
    await probe.fetch(`${base}/x?key=${value}`);
    expect(text(probe.inspect([value]))).toContain('0: "••••"');
  });

  test('a Reply’s own field names are never scrubbed', async () => {
    // A module of its own: these words are ordinary ones for other tests.
    vi.resetModules();
    const fresh = await import('./mod.ts');
    const res = await fresh.fetch(`${base}/echo`, {
      method: 'POST',
      body: { password: 'status', secret: 'request', token: 'headers' },
    });
    expect(Object.keys(res.toJSON())).toEqual([
      'status',
      'statusText',
      'ok',
      'url',
      'ms',
      'bytes',
      'request',
      'headers',
      'data',
    ]);
    expect(Object.keys(res.toJSON().request as object)).toEqual([
      'method',
      'url',
      'headers',
      'body',
    ]);
  });

  test('an image that holds a secret is not drawn', async () => {
    await probe.fetch(`${base}/x`, { headers: { token: 'inside-image-secret' } });
    routes.set('/i', (_, res) => reply(res, 'image/png', Buffer.from('PNG inside-image-secret')));
    const res = await probe.fetch(`${base}/i`);
    expect(html(res)).not.toContain('<img');
    expect(text(res)).toContain('bytes of image/png');
  });

  test('a number that is a secret, in JSON', async () => {
    await probe.fetch(`${base}/x`, { headers: { token: '424242424' } });
    const res = await answered('application/json', '{"n":424242424}');
    expect(JSON.stringify(res)).toContain('"n":"••••"');
  });

  test('a Map’s secret entries', () => {
    const map = new Map([['password', 'mp1']]);
    expect(text(probe.inspect(map))).toBe('value: Map, 1 entry\n  password: ••••');
  });

  test('not through Deno.customInspect', async () => {
    const res = await answered('application/json', '{"access_token":"deno-view-token-1"}');
    const view = (res as unknown as Record<symbol, (i: typeof nodeInspect, o: object) => string>)[
      Symbol.for('Deno.customInspect')
    ]!(nodeInspect, { depth: 20 });
    expect(view).toContain('access_token');
    expect(view).not.toContain('deno-view-token-1');
  });

  test('a FormData secret is not sent to another origin', async () => {
    const api = await probe.openApi(spec([{ url: otherBase }]));
    const body = new FormData();
    body.set('password', 'formdata-cross-1');
    await expect(api.call('POST /animals', { body })).rejects.toThrow('a secret body field');
  });

  test('nor one whose JSON name is written with escapes', async () => {
    const api = await probe.openApi(spec([{ url: otherBase }]));
    const before = otherSeen.length;
    for (const name of [String.raw`pass\u0077ord`, String.raw`passw\u006Frd`]) {
      const body = `{"${name}":"escaped-cross-1"}`;
      await expect(api.call('POST /animals', { body })).rejects.toThrow('a secret body field');
      // Sent where it may go, it is hidden.
      const res = await probe.fetch(`${base}/animals`, { method: 'POST', body });
      expect(`${both(res)}${res.as('curl')}`).not.toContain('escaped-cross-1');
    }
    expect(otherSeen).toHaveLength(before);
  });

  test('nor one inside a query object', async () => {
    const api = await probe.openApi(spec([{ url: otherBase }]));
    await expect(
      api.call('listAnimals', { query: { limit: 1, filter: { password: 'query-obj-cross' } } }),
    ).rejects.toThrow('would send filter');
  });
});

/* ------------------------------------------------ calls and the description */

/** A description of one `POST /x` operation. */
const one = (operation: object, extra: object = {}) => ({
  openapi: '3.1.0',
  paths: { '/x': { post: operation } },
  ...extra,
});
const taking = (...types: string[]) => ({
  requestBody: { content: Object.fromEntries(types.map(t => [t, {}])) },
});
const sentType = () => seen.at(-1)!.headers['content-type'];

describe('a call matches its description', () => {
  test('needs required headers, cookies and a body', async () => {
    const api = await probe.openApi(
      one({
        parameters: [
          { name: 'X-Tenant', in: 'header', required: true },
          { name: 'Authorization', in: 'header', required: true },
          { name: 'sid', in: 'cookie', required: true },
        ],
        requestBody: { required: true, content: { 'application/json': {} } },
      }),
      { base },
    );
    const before = seen.length;
    await expect(api.call('POST /x')).rejects.toThrow(
      'POST /x needs headers.X-Tenant, cookie.sid, body',
    );
    expect(seen).toHaveLength(before);
    await api.call('POST /x', { headers: { 'x-tenant': 'a', Cookie: 'sid=1' }, body: {} });
    expect(seen).toHaveLength(before + 1);
  });

  test.each([
    ['application/merge-patch+json', ['application/merge-patch+json']],
    ['application/json', ['application/merge-patch+json', 'application/json']],
    ['application/json', ['multipart/form-data', 'application/json']],
    ['application/json', ['text/xml']],
  ])('sends JSON as %s, from %j', async (type, types) => {
    const api = await probe.openApi(one(taking(...types)), { base });
    await api.call('POST /x', { body: { a: 1 } });
    expect(sentType()).toBe(type);
    expect(seen.at(-1)!.body).toBe('{"a":1}');
  });

  test('sends a form, or parts, when that is what it takes', async () => {
    const forms = await probe.openApi(one(taking('application/x-www-form-urlencoded')), { base });
    const when = new Date(0);
    await forms.call('POST /x', { body: { at: when } });
    expect(seen.at(-1)!.body).toBe(`at=${encodeURIComponent(when.toISOString())}`);
    const parts = await probe.openApi(one(taking('multipart/form-data')), { base });
    await parts.call('POST /x', {
      body: { name: 'Ada', at: when, f: new Blob(['abc']), list: [1, 2], o: { a: 1 }, n: null },
    });
    expect(sentType()).toMatch(/^multipart\/form-data; boundary=/);
    const { body } = seen.at(-1)!;
    for (const part of ['name="name"', 'Ada', when.toISOString(), 'abc', '{"a":1}']) {
      expect(body).toContain(part);
    }
    expect(body.match(/name="list"/g)).toHaveLength(2);
    expect(body).not.toContain('name="n"');
  });

  test('lets a given content type win', async () => {
    const api = await probe.openApi(one(taking('application/json')), { base });
    await api.call('POST /x', {
      body: { a: 1 },
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    });
    expect(seen.at(-1)!.body).toBe('a=1');
    await api.call('POST /x', {
      body: { a: 1 },
      headers: { 'content-type': 'multipart/form-data' },
    });
    expect(sentType()).toMatch(/boundary=/);
    await api.call('POST /x', { body: { a: 1 }, headers: { 'content-type': 'text/x-odd' } });
    expect(sentType()).toBe('text/x-odd');
  });

  test('encodes a query parameter described by content, and dates, as they say', async () => {
    const api = await probe.openApi(
      {
        openapi: '3.1.0',
        paths: {
          '/at/{when}': {
            get: {
              parameters: [{ name: 'f', in: 'query', content: { 'application/json': {} } }],
            },
          },
        },
      },
      { base },
    );
    const when = new Date(0);
    await api.call('GET /at/{when}', {
      path: { when },
      query: { f: ['a', { b: 1 }], since: when, list: [when] },
    });
    const iso = encodeURIComponent(when.toISOString());
    expect(seen.at(-1)!.url).toBe(
      `/at/${iso}?f=${encodeURIComponent('["a",{"b":1}]')}&since=${iso}&list=${iso}`,
    );
  });

  test('takes an empty server URL as "/"', async () => {
    routes.set('/dir/s.json', (_, res) =>
      json(res, one({}, { servers: [{ url: '' }], info: { title: 'T' } })),
    );
    const api = await probe.openApi(`${base}/dir/s.json`);
    expect(api.base).toBe(`${base}/`);
    await api.call('POST /x');
    expect(seen.at(-1)!.url).toBe('/x');
  });
});

describe('a malformed description still shows', () => {
  const withSchema = (schema: unknown) =>
    one({
      parameters: [{ name: 'q', in: 'query', schema }],
      requestBody: { content: { 'application/json': { schema } } },
      responses: { 200: { content: { 'application/json': { schema } } } },
    });

  test.each([
    ['required: true on a schema', withSchema({ required: true, properties: { a: {} } })],
    ['required: true in allOf', withSchema({ allOf: [{ required: true, properties: { a: {} } }] })],
    ['enum not a list', withSchema({ type: 'string', enum: 'a' })],
    ['enum of nulls', withSchema({ type: 'string', enum: [null, { toString: 1 }] })],
    ['allOf not a list', withSchema({ allOf: {} })],
    ['oneOf not a list', withSchema({ oneOf: 5 })],
    ['anyOf not a list', withSchema({ anyOf: 'x' })],
    ['a null in oneOf', withSchema({ oneOf: [null] })],
    ['type not a string', withSchema({ type: [{ toString: 1 }] })],
    ['a null schema', withSchema(null)],
    ['null properties', withSchema({ properties: null })],
    ['properties a list', withSchema({ properties: [1] })],
    ['a null property', withSchema({ properties: { a: null } })],
    ['null items', withSchema({ type: 'array', items: null })],
    ['parameters not a list', one({ parameters: 5 })],
    ['a null parameter', one({ parameters: [null] })],
    ['servers not a list', one({}, { servers: 'x' })],
    ['a null server', one({}, { servers: [null] })],
    ['a description not text', one({ description: 5 })],
    ['null answers and body', one({ requestBody: null, responses: { 200: null } })],
    ['null info and content', one({ responses: { 200: { content: null } } }, { info: null })],
  ])('%s', async (_, doc) => {
    const api = await probe.openApi(doc, { base });
    expect(text(api)).toContain('1 operation');
    expect(api.operations()).toHaveLength(1);
    expect(text(api.describe('POST /x'))).toContain('POST /x');
    await expect(api.call('POST /x', { body: {} })).resolves.toBeDefined();
  });

  test('shows a $ref’s siblings', async () => {
    const api = await probe.openApi(
      one(
        {
          requestBody: {
            content: {
              'application/json': {
                schema: {
                  $ref: '#/components/schemas/A',
                  required: ['extra'],
                  properties: { extra: { type: 'string' } },
                },
              },
            },
          },
        },
        { components: { schemas: { A: { properties: { a: { type: 'integer' } } } } } },
      ),
      { base },
    );
    const card = text(api.describe('POST /x'));
    expect(card).toContain('a | integer |');
    expect(card).toContain('extra | string | yes');
  });

  test('folds the fields of the body and the answer, not the parameters', async () => {
    const api = await probe.openApi(withSchema({ properties: { a: {}, b: {} } }), { base });
    const card = html(api.describe('POST /x'));
    expect(card).toContain(
      '<details><summary>Request body (application/json) · 2 fields</summary><table>',
    );
    expect(card).toContain('<details><summary>Fields of the 200 answer · 2 fields</summary>');
    expect(card).toContain('<div class="m">Parameters</div><table>');
    expect(card).toContain('<div class="m">Answers</div><table>');
    expect(card.match(/<details>/g)).toHaveLength(2);
  });
});

/* ------------------------------------------------------------ bodies and code */

describe('the body sent, and its code', () => {
  test('tells curl not to read brackets and braces', async () => {
    for (const query of ['a[0]=1', 'b={x}']) {
      const res = await probe.fetch(`${base}/x?${query}`);
      // The URL is as `URL` writes it, which may encode them.
      expect(res.as('curl').startsWith('curl --globoff ')).toBe(/[[\]{}]/.test(res.url));
    }
    expect((await probe.fetch(`${base}/x?a[0]=1`)).as('curl')).toContain('--globoff');
    expect((await probe.fetch(`${base}/x`)).as('curl')).not.toContain('--globoff');
  });

  test('keeps a JSON string as written, unless something in it is hidden', async () => {
    const big = '{"id": 90071992547409931111}';
    const res = await probe.fetch(`${base}/x`, { method: 'POST', body: big });
    expect(res.request.body).toBe(big);
    for (const kind of ['curl', 'fetch', 'python'] as const) {
      expect(res.as(kind)).toContain('90071992547409931111');
    }
    const secret = '{"id": 90071992547409931111, "password": "pw-in-string"}';
    const other = await probe.fetch(`${base}/x`, { method: 'POST', body: secret });
    expect(other.as('curl')).not.toContain('pw-in-string');
    expect(other.request.body).toMatchObject({ password: '••••' });
  });

  test('gives a Blob’s own type', async () => {
    const res = await probe.fetch(`${base}/x`, {
      method: 'POST',
      body: new Blob(['abc'], { type: 'text/csv' }),
    });
    expect(res.request.headers['content-type']).toBe('text/csv');
    expect(res.as('curl')).toContain(`-H 'content-type: text/csv'`);
    expect(sentType()).toBe('text/csv');
  });

  test('leaves a multipart content type to each tool', async () => {
    const body = new FormData();
    body.set('a', '1');
    const res = await probe.fetch(`${base}/x`, {
      method: 'POST',
      headers: { 'content-type': 'multipart/form-data; boundary=zzz' },
      body,
    });
    for (const kind of ['curl', 'fetch', 'python'] as const) {
      expect(res.as(kind)).not.toContain('content-type');
    }
  });

  test('sends a stream', async () => {
    const body = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('streamed'));
        controller.close();
      },
    });
    const res = await probe.fetch(`${base}/x`, { method: 'POST', body });
    expect(seen.at(-1)!.body).toBe('streamed');
    expect(res.request.body).toBe('a stream');
  });

  class Point {
    x = 1;
  }
  class Sealed {
    #x = 1;
    get x() {
      return this.#x;
    }
  }

  test.each([
    ['a class instance', new Point(), '{"x":1}'],
    ['an object with toJSON', { toJSON: () => ({ y: 2 }) }, '{"y":2}'],
    [
      'a class with toJSON',
      new (class {
        toJSON = () => [3];
      })(),
      '[3]',
    ],
  ])('sends %s as JSON', async (_, body, sent) => {
    await probe.fetch(`${base}/x`, { method: 'POST', body });
    expect(seen.at(-1)!.body).toBe(sent);
    const api = await probe.openApi(one(taking('application/json')), { base });
    await api.call('POST /x', { body });
    expect(seen.at(-1)!.body).toBe(sent);
  });

  test.each([
    ['Map', new Map([['a', 1]])],
    ['Set', new Set([1])],
    ['function', () => 1],
    ['symbol', Symbol('s')],
    ['Map', { inside: new Map() }],
    ['function', { f() {} }],
    ['Sealed', new Sealed()],
    ['Promise', Promise.resolve(1)],
  ])('refuses a %s', async (name, body) => {
    const before = seen.length;
    await expect(probe.fetch(`${base}/x`, { method: 'POST', body })).rejects.toThrow(
      `a ${name} can't be sent as a body`,
    );
    const api = await probe.openApi(one(taking('multipart/form-data')), { base });
    await expect(api.call('POST /x', { body })).rejects.toThrow(`a ${name} can't be sent`);
    expect(seen).toHaveLength(before);
  });
});

/* ------------------------------------------------------- a fair tree budget */

describe('a tree shows every key near the top', () => {
  const value = {
    '@context': Array.from({ length: 50 }, (_, i) => ({ [`c${i}`]: 'u'.repeat(100), n: [1, 2] })),
    type: 'FeatureCollection',
    features: Array.from({ length: 50 }, () => ({
      a: Array.from({ length: 50 }, () => 'v'.repeat(50)),
    })),
    title: 't'.repeat(250),
    updated: 'now',
  };

  test('in the card and in its plain text', async () => {
    const res = await answered('application/json', JSON.stringify(value));
    for (const key of Object.keys(value)) {
      expect(text(res)).toContain(`\n  ${key}: `);
      expect(html(res)).toContain(`<code>${key}`);
    }
    expect(text(res).length).toBeLessThanOrEqual(4000);
    expect(text(res)).not.toContain('… (cut)');
    // Cuts are said where they are.
    expect(text(res)).toMatch(/\n {4}… \d+ more/);
    expect(html(res)).toMatch(/<div class="dim">… \d+ more<\/div>/);
    // All of one level comes before any of the next.
    expect(html(res)).toContain('<code>49</code>');
  });

  test('under a first line longer than all the plain text', async () => {
    const res = await probe.fetch(`${base}/echo?page=${'9'.repeat(5000)}`);
    expect(text(res).length).toBeLessThan(4020);
  });

  test('and takes a text of many letters in no time', () => {
    const long = `${'a'.repeat(2_000_000)} @`;
    const spent = cpuClock();
    text(probe.inspect([long]));
    expect(spent()).toBeLessThan(5_000);
  }, 30_000);

  test('with 50 long keys at the top', () => {
    const wide = Object.fromEntries(
      Array.from({ length: 50 }, (_, i) => [`key${i}`, 'w'.repeat(300)]),
    );
    const out = text(probe.inspect(wide));
    expect(out).toContain('\n  key49: "w');
    expect(out.length).toBeLessThanOrEqual(4000);
  });
});

/* ------------------------------------------------------------ the other rules */

test('reads a description served as bytes', async () => {
  routes.set('/bytes', (_, res) => reply(res, 'application/octet-stream', JSON.stringify(one({}))));
  expect((await probe.openApi(`${base}/bytes`, { base })).operations()).toHaveLength(1);
});

test('reads text in its charset', async () => {
  routes.set('/r', (_, res) =>
    reply(res, 'text/plain; charset=iso-8859-1', Buffer.from([0x63, 0x61, 0x66, 0xe9])),
  );
  expect((await probe.fetch(`${base}/r`)).data).toBe('café');
});

test('keeps shape’s depth between 1 and 32', () => {
  let deep: unknown = 1;
  for (let i = 0; i < 40; i++) deep = { d: deep };
  expect(probe.shape(deep, { depth: 0 }).fields).toHaveLength(1);
  expect(probe.shape(deep, { depth: 1000 }).fields).toHaveLength(32);
});

test('shows at most 200 matches, and says how many more', () => {
  const out = text(
    probe.inspect(
      Array.from({ length: 205 }, () => 'm'),
      'm',
    ),
  );
  expect(out).toContain('205 matches');
  expect(out).toContain('[199]: "m"');
  expect(out).not.toContain('[200]: "m"');
  expect(out).toContain('and 5 more');
});

test('the module has no imports', async () => {
  const { readFile } = await import('node:fs/promises');
  const source = await readFile(new URL('./mod.ts', import.meta.url), 'utf8');
  expect(source).not.toMatch(/^\s*(import|export .* from)\b|\bimport\(|\brequire\(/m);
});

/* ------------------------------------------------- learn first, then hide */

// The module's memory lasts, so each case has a secret of its own: one an
// earlier case left there would hide a later failure.
let made = 0;
/** A secret that looks like one: letters and digits. */
const fresh = () => `zq${++made}-Kv7${Math.random().toString(36).slice(2, 8)}`;
/** A secret only its name tells apart from a word. */
const word = () =>
  `zqword${[...String(++made)].map(d => 'abcdefghij'[Number(d)]).join('')}${'x'.repeat(3)}`;
/** A module that remembers nothing yet. */
async function anew(): Promise<typeof probe> {
  vi.resetModules();
  return import('./mod.ts');
}
/** What `inspect` shows of `value`: hidden, when it is remembered. */
const echoed = (value: string) => text(probe.inspect([value]));

describe('a secret in a form keeps nothing of itself', () => {
  const rows = [`'`, '"', '\\', '<', '>', '#', ' '].flatMap(c =>
    [false, true].flatMap(encoded => [false, true].map(first => [c, encoded, first] as const)),
  );
  test.each(rows)('with %j, encoded: %s, first: %s', async (c, encoded, first) => {
    const tail = fresh();
    const secret = `it${c}s-${tail}`;
    const code = `%${c.charCodeAt(0).toString(16).padStart(2, '0')}`;
    const sent = `password=${encoded ? secret.replace(c, code) : secret}`;
    // Said back inside a sentence, where the whole text is no form.
    routes.set('/told', (request, out) =>
      json(out, {
        said: `got ${request.body}`,
        read: `got ${decodeURIComponent(request.body)}`,
        value: new URLSearchParams(request.body).get('password'),
      }),
    );
    const res = await probe.fetch(`${base}/told`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: first ? `${sent}&user=ada` : `user=ada&${sent}`,
    });
    expect(JSON.stringify(res.data)).toContain(tail);
    hidden(res, tail);
  });
});

/**
 * Fails unless reading a text of `length` costs less than 6 times what one a
 * quarter as long does: one pass costs 2 to 4 times, a pass for each place up
 * to 16. Under 50 ms the ratio is noise. Another program can only add time, so the
 * least of each length counts.
 */
async function readInOnePass(textOf: (length: number) => string, length: number, what: string) {
  const cost = async (read: string) => {
    const fresh = await anew();
    const spent = cpuClock();
    text(fresh.inspect(read));
    return spent();
  };
  let short = Infinity;
  let long = Infinity;
  for (let attempt = 0; attempt < 5; attempt++) {
    short = Math.min(short, await cost(textOf(length / 4)));
    long = Math.min(long, await cost(textOf(length)));
    if (long < Math.max(50, 6 * short)) return;
  }
  expect.fail(`${what}: ${length / 4} characters in ${short} ms, ${length} in ${long} ms`);
}

describe('a text of any shape is read in one pass', () => {
  const units = [
    ...['.', '?', '&', ';', '#', '=', '"', '\\', "'", '<', '>', ':', '/', '@', '{', '['],
    ...[',', '%', '+', ' ', '\n', '`', '(', '://', '\\/\\/', '\\u0026', '?a=', '&a=', 'a=1&'],
    ...['?sig=', '"a":', '"password":', '"password":{', '?a={', '://a', '\\"'],
  ];
  test.each(units)(
    '%j, many times',
    async unit => {
      for (const [before, after] of [
        ['x?sig=', 'x'],
        ['', ''],
        ['"password":"', ''],
        ['https://', '@'],
      ]) {
        const textOf = (length: number) =>
          before + unit.repeat(Math.ceil(length / unit.length)) + after;
        await readInOnePass(textOf, 200_000, `${before}…${after}`);
      }
    },
    60_000,
  );

  test('of 5 MB', async () => {
    const line = 'see "a": 1 at https://h/p?a=1&b=2\n';
    await readInOnePass(n => line.repeat(Math.ceil(n / line.length)), 5_000_000, 'lines');
    await readInOnePass(n => `x?sig=${'.'.repeat(n)}x`, 5_000_000, 'one long value');
  }, 120_000);

  test('and a long secret is still found where it comes back', () => {
    const secret = `${fresh()}${'ab'.repeat(300)}`;
    text(probe.inspect({ password: secret }));
    expect(echoed(`ab${secret}abab`)).toBe('value: array, 1 item\n  0: "ab••••abab"');
  });
});

describe('only what is a secret is remembered', () => {
  test('not the words of a description of an answer', async () => {
    const module = await anew();
    routes.set('/schema', (_, res) =>
      json(res, {
        properties: { password: { type: 'string', description: 'required' } },
        password: 'required',
      }),
    );
    await module.fetch(`${base}/schema`);
    const value = { kind: 'a string', note: 'is required' };
    expect(text(module.inspect(value))).toBe(
      'value: object, 2 keys\n  kind: "a string"\n  note: "is required"',
    );
  });

  test('not a word or a date from a URL or a header of an answer', async () => {
    const module = await anew();
    routes.set('/words', (_, res) => {
      res.writeHead(200, {
        'content-type': 'text/plain',
        'x-auth-provider': 'github',
        'anthropic-ratelimit-tokens-reset': '2026-12-26T12:00:00Z',
      });
      res.end('/cb?auth=google or /login?token=string');
    });
    await module.fetch(`${base}/words`);
    const value = 'google maps: signed in with github, a string, 2026-12-26T12:00:00Z';
    expect(text(module.inspect(value))).toBe(`value: ${JSON.stringify(value)}`);
  });
});

describe('a body is checked as it is sent', () => {
  class Login {
    readonly #password = 'p';
    toJSON() {
      return { password: this.#password };
    }
  }
  const bodies: [string, unknown][] = [
    ['an object with toJSON', { toJSON: () => ({ password: 'p' }) }],
    ['an instance inside', { login: new Login() }],
    ['an instance', new Login()],
  ];
  const types = ['application/json', 'application/x-www-form-urlencoded', 'multipart/form-data'];

  test.each(bodies.flatMap(([name, body]) => types.map(type => [name, type, body] as const)))(
    '%s, as %s, is not sent to another origin',
    async (_, type, body) => {
      const api = await probe.openApi(
        { ...one(taking(type)), servers: [{ url: otherBase }] },
        { headers: {} },
      );
      const before = otherSeen.length;
      await expect(api.call('POST /x', { body })).rejects.toThrow('a secret body field');
      expect(otherSeen).toHaveLength(before);
    },
  );

  class Form {
    toJSON() {
      return { a: '1' };
    }
  }
  test.each([
    ['an object with toJSON', { toJSON: () => ({ a: '1' }) }],
    ['an instance with toJSON', new Form()],
  ])('%s is sent as a form and as parts', async (_, body) => {
    for (const type of types.slice(1)) {
      const api = await probe.openApi(one(taking(type)), { base });
      await api.call('POST /x', { body });
      expect(seen.at(-1)!.body).toContain(type === types[1] ? 'a=1' : 'name="a"');
    }
  });

  test('an instance keeps its Blob in parts', async () => {
    class Upload {
      file = new Blob(['blob-inside']);
    }
    const api = await probe.openApi(one(taking('multipart/form-data')), { base });
    await api.call('POST /x', { body: new Upload() });
    expect(seen.at(-1)!.body).toContain('blob-inside');
  });

  class Id {
    toJSON() {
      return 'id-7';
    }
  }
  test.each([
    ['an instance', new Id(), 'id-7'],
    ['a URL', new URL('https://h.example/p'), 'https://h.example/p'],
  ])('%s with a text for its JSON goes as that text', async (_, value, sent) => {
    const api = await probe.openApi(
      {
        openapi: '3.1.0',
        paths: {
          '/at/{id}': {
            post: taking('application/x-www-form-urlencoded'),
          },
        },
      },
      { base },
    );
    await api.call('POST /at/{id}', {
      path: { id: value },
      query: { q: value, list: [value] },
      body: { f: value },
    });
    const as = encodeURIComponent(sent);
    expect(seen.at(-1)!.url).toBe(`/at/${as}?q=${as}&list=${as}`);
    expect(seen.at(-1)!.body).toBe(new URLSearchParams({ f: sent }).toString());
  });
});

test('cuts no character in two', async () => {
  const lone = /\p{Surrogate}/u;
  const module = await anew();
  // Both parities of each cut.
  for (const pad of ['', 'x']) {
    const long = pad + '😀'.repeat(15_000);
    routes.set('/long', (_, res) => reply(res, 'text/plain; charset=utf-8', long));
    const res = await module.fetch(`${base}/long`, { method: 'POST', body: long });
    const wide = Object.fromEntries(Array.from({ length: 50 }, (_, i) => [`${pad}k${i}`, long]));
    const failed = await module
      .fetch(`${base}/x`, { headers: { [`bad ${long}`]: '1' } })
      .catch((e: Error) => e.message);
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error(long));
    const reason = await module.fetch(`${base}/x`).catch((e: Error) => e.message);
    vi.restoreAllMocks();
    const out = [
      both(res),
      both(module.inspect(long)),
      both(module.inspect(wide)),
      both(module.inspect([long], '😀')),
      module.shape([{ a: long }]).fields[0]!.example,
      both(module.shape([{ a: long }])),
      failed,
      reason,
    ];
    for (const [i, one] of out.entries()) expect(lone.test(String(one)), `output ${i}`).toBe(false);
  }
});

describe('a mark a password may have does not end it', () => {
  test.each([
    ["https://ada:pa'ssword-tail-5@h.example/ and more", 'ssword-tail-5'],
    ["https://h.example/?token=abc'def-secret-9", 'def-secret-9'],
    ['{"u":"https:\\/\\/h.example\\/?sig=abC12\\/restOfSignature9",', 'restOfSignature9'],
    ['https://h.example/?a=1;token=semi;colon-tail-3', 'colon-tail-3'],
  ])('%s', async (body, tail) => {
    const module = await anew();
    routes.set('/marks', (_, res) => reply(res, 'application/json', body));
    const res = await module.fetch(`${base}/marks`);
    expect(res.data).toBe(body);
    expect(both(res) + JSON.stringify(res)).not.toContain(tail);
    expect(both(module.inspect(body))).not.toContain(tail);
  });
});

describe('learns from the value as it arrived', () => {
  test('a secret with a line end after it', async () => {
    const secret = fresh();
    await answered('text/plain', `access_token=${secret}\n`);
    expect(echoed(secret)).not.toContain(secret);
  });

  test('what toJSON gives, for every field before any is shown', () => {
    const secret = fresh();
    const out = both(probe.inspect({ toJSON: () => ({ again: secret, password: secret }) }));
    expect(out).not.toContain(secret);
  });

  test('in inspect', () => {
    const secret = fresh();
    expect(both(probe.inspect({ again: secret, password: secret }))).not.toContain(secret);
  });

  test('in shape', () => {
    const secret = fresh();
    const { fields } = probe.shape({ again: secret, password: secret });
    expect(JSON.stringify(fields)).not.toContain(secret);
  });

  test('from a Map and a Set', () => {
    const [mapped, set] = [fresh(), fresh()];
    text(probe.inspect(new Map([['password', mapped]])));
    text(probe.inspect({ password: new Set([set]) }));
    expect(echoed(mapped)).not.toContain(mapped);
    expect(echoed(set)).not.toContain(set);
  });

  test('a value with no quotes', async () => {
    const secret = `${Date.now()}${++made}`.padEnd(17, '7');
    await answered('text/plain', `{"secret": ${secret}`);
    expect(echoed(secret)).not.toContain(secret);
  });

  test('a call’s parameters and body, though nothing is sent', async () => {
    const [query, body] = [fresh(), fresh()];
    const api = await probe.openApi(
      { ...one(taking('application/json')), servers: [{ url: otherBase }] },
      {},
    );
    await expect(api.call('POST /x', { query: { token: query } })).rejects.toThrow('would send');
    await expect(api.call('POST /x', { body: { password: body } })).rejects.toThrow('would send');
    expect(echoed(query)).not.toContain(query);
    expect(echoed(body)).not.toContain(body);
  });

  test('a field inside a call’s path or query value', async () => {
    const [path, query] = [fresh(), fresh()];
    const api = await probe.openApi(
      {
        openapi: '3.1.0',
        paths: { '/a/{id}': { get: {} } },
        servers: [{ url: otherBase }],
      },
      {},
    );
    const call = (options: probe.CallOptions) => api.call('GET /a/{id}', options);
    // Refused, so that nothing is sent and no answer can teach them.
    await expect(call({ path: { id: { password: path } } })).rejects.toThrow('would send id');
    await expect(call({ path: { id: 1 }, query: { q: { password: query } } })).rejects.toThrow(
      'would send q',
    );
    expect(echoed(path)).not.toContain(path);
    expect(echoed(query)).not.toContain(query);
  });

  test('the outer name, unless it is a weak one', async () => {
    const [weak, inner] = [word(), word()];
    // An answer that says nothing back, so only the request can teach them.
    routes.set('/quiet', (_, out) => json(out, {}));
    const res = await probe.fetch(`${base}/quiet`, {
      method: 'POST',
      body: { key: { password: weak }, password: { key: inner } },
    });
    expect(res.request.body).toEqual({ key: '••••', password: '••••' });
    expect(echoed(weak)).not.toContain(weak);
    expect(echoed(inner)).not.toContain(inner);
  });

  test('a sure field, inside another secret one', () => {
    const inner = word();
    text(probe.inspect({ secret: { password: inner } }));
    expect(echoed(inner)).not.toContain(inner);
  });

  test('a cookie without its quotes', async () => {
    const secret = fresh();
    await probe.fetch(`${base}/x`, { headers: { cookie: `session="${secret}"; a=1` } });
    expect(echoed(secret)).not.toContain(secret);
  });

  test.each(['', '"'])('a cookie, decoded, sent or set, in quotes: %j', async quote => {
    const [sent, set] = [`s:${fresh()}.a+b/c`, `s:${fresh()}.a+b/c`];
    const cookie = (value: string) => `sid=${quote}${encodeURIComponent(value)}${quote}`;
    await probe.fetch(`${base}/x`, { headers: { cookie: `a=1; ${cookie(sent)}` } });
    await answered('text/plain', 'in', { 'set-cookie': `${cookie(set)}; Path=/` });
    expect(echoed(sent)).not.toContain(sent.slice(2));
    expect(echoed(set)).not.toContain(set.slice(2));
  });

  test.each([
    ['ApiKey id9:', ''],
    ['id9:', ''],
    ['Token token="', '", nonce="x"'],
    ['Custom id=9, Signature=', ''],
  ])('the secret alone in Authorization: %s…%s', async (before, after) => {
    const secret = word();
    routes.set('/quiet', (_, out) => json(out, {}));
    await probe.fetch(`${base}/quiet`, { headers: { authorization: before + secret + after } });
    expect(echoed(secret)).not.toContain(secret);
  });

  test('a token that a login answers with', async () => {
    const secret = fresh();
    const res = await answered('application/json', JSON.stringify({ token: secret }));
    expect(both(res)).not.toContain(secret);
    expect(echoed(secret)).not.toContain(secret);
  });

  test('a cookie without its quotes, as encoded as it was', async () => {
    // Encoding the decoded value again leaves a `*` as it is, so only the
    // cookie as it was sent holds the `%2A`.
    const secret = `%2A${fresh()}`;
    routes.set('/quiet', (_, out) => json(out, {}));
    await probe.fetch(`${base}/quiet`, { headers: { cookie: `sid="${secret}"` } });
    expect(echoed(secret)).not.toContain(secret);
  });

  test('a cookie whose quotes are encoded too', async () => {
    const secret = `s:${fresh()}`;
    const cookie = `sid=${encodeURIComponent(JSON.stringify(secret))}`;
    routes.set('/quiet', (_, out) => json(out, {}));
    await probe.fetch(`${base}/quiet`, { headers: { cookie } });
    expect(echoed(secret)).not.toContain(secret.slice(2));
  });

  test('the reason of an error', async () => {
    const secret = fresh();
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error(`no https://h/?sig=${secret}`));
    await probe.fetch(`${base}/x`).catch(() => {});
    vi.restoreAllMocks();
    expect(echoed(secret)).not.toContain(secret);
  });

  test('a user name alone in a URL', async () => {
    const [shown, sent] = [fresh(), word()];
    text(probe.inspect(`https://${shown}@h.example/`));
    await probe.fetch(base.replace('//', `//${sent}:x-oauth-basic@`));
    expect(echoed(shown)).not.toContain(shown);
    expect(echoed(sent)).not.toContain(sent);
  });
});

test('a description with an object where a text belongs still shows', async () => {
  const bad = { toString: 1 };
  const api = await probe.openApi(
    one(
      {
        summary: bad,
        description: bad,
        operationId: bad,
        parameters: [{ name: 'q', in: bad, description: bad, schema: {} }],
        responses: { 200: { description: bad } },
      },
      { info: { title: bad, version: bad }, servers: [{ url: bad }] },
    ),
    { base },
  );
  expect(text(api)).toContain('[object]');
  expect(api.operations()).toEqual([
    { operation: 'POST /x', about: '[object]', deprecated: false },
  ]);
  expect(text(api.describe('POST /x'))).toContain('[object]');
  expect(() => api.describe('PUT /y')).toThrow('the description has no PUT /y');
  await expect(api.call('POST /x')).resolves.toBeDefined();
});

describe('the other rules of a call', () => {
  test('a body’s plain text has what the card’s first lines leave', async () => {
    routes.set('/budget', (_, res) =>
      json(
        res,
        Object.fromEntries(Array.from({ length: 50 }, (_, i) => [`k${i}`, 'v'.repeat(99)])),
      ),
    );
    const out = text(await probe.fetch(`${base}/budget?page=${'9'.repeat(1500)}`));
    expect(out).toContain('\n  k49: ');
    expect(out).not.toContain('… (cut)');
    expect(out.length).toBeLessThanOrEqual(4000);
  });

  test('sends an array as JSON where the operation takes a form', async () => {
    const api = await probe.openApi(one(taking('application/x-www-form-urlencoded')), { base });
    await api.call('POST /x', { body: [1, 2] });
    expect(seen.at(-1)!.body).toBe('[1,2]');
    expect(sentType()).toBe('application/json');
  });

  test('does not send a content type with a `*` in it', async () => {
    const api = await probe.openApi(one(taking('application/*+json')), { base });
    await api.call('POST /x', { body: { a: 1 } });
    expect(sentType()).toBe('application/json');
  });

  test('does not ask for an accept or content-type parameter', async () => {
    const api = await probe.openApi(
      one({
        parameters: ['Accept', 'Content-Type'].map(name => ({
          name,
          in: 'header',
          required: true,
        })),
      }),
      { base },
    );
    await expect(api.call('POST /x')).resolves.toMatchObject({ status: 200 });
  });

  test('sends what an async iterable gives', async () => {
    async function* body() {
      yield new TextEncoder().encode('iterated');
    }
    await probe.fetch(`${base}/x`, { method: 'POST', body: body() });
    expect(seen.at(-1)!.body).toBe('iterated');
  });

  test('says entries', () => {
    const map = new Map([
      ['a', 1],
      ['b', 2],
    ]);
    expect(text(probe.inspect(map))).toContain('Map, 2 entries');
  });
});

describe('many secrets', () => {
  test('of any length are found in one long text', async () => {
    const module = await anew();
    const signature = (i: number) => `${i}`.padStart(6, 'x') + 'Zq9'.repeat(230);
    const lines = Array.from({ length: 1000 }, (_, i) => `https://h.example/f?sig=${signature(i)}`);
    const spent = cpuClock();
    const out = both(module.inspect(lines.join('\n')));
    text(module.inspect([`said ${lines.map(line => line.slice(24)).join(' ')}`]));
    expect(spent()).toBeLessThan(3_000 * SLOW);
    expect(out).not.toContain('Zq9');
  }, 30_000);

  test('a long one that comes back more often than is compared', async () => {
    const module = await anew();
    const secret = 'ab'.repeat(200);
    text(module.inspect({ password: secret }));
    const out = text(module.inspect([`<${secret.repeat(100)}>`]));
    expect(out).toContain('"<••••>"');
  });

  test('are hidden in one pass', async () => {
    const module = await anew();
    // As signed URLs and JSON Web Tokens are: many with one start.
    const rows = Array.from({ length: 4000 }, (_, i) => ({
      name: `file${i}`,
      url: `https://h.example/f${i}?X-Amz-Signature=${`${i}`.padStart(8, '0')}${'0a'.repeat(28)}`,
      password: `eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.${`${i}`.padStart(8, 'x')}${'Zq9'.repeat(120)}`,
    }));
    routes.set('/rows', (_, out) => json(out, rows));
    const res = await module.fetch(`${base}/rows`);
    const spent = cpuClock();
    const out = JSON.stringify(res) + both(module.inspect(res, 'file1'));
    expect(spent()).toBeLessThan(3_000 * SLOW);
    expect(out).toContain('file3999');
    expect(out).not.toMatch(/0a0a|Zq9/);
  }, 30_000);

  test('long ones that start alike are found in one long text', async () => {
    const module = await anew();
    // As the tokens of one issuer are.
    const header = `eyJhbGciOiJSUzI1NiJ9.${'Zq9'.repeat(100)}`;
    const tokens = Array.from({ length: 2000 }, (_, i) =>
      `${header}.${`${i}`.padStart(8, 'x')}`.padEnd(700, 'Kv7'),
    );
    text(module.inspect(tokens.map(password => ({ password }))));
    const said = `said ${tokens.join(' ')}`;
    const spent = cpuClock();
    const out = text(module.inspect([said]));
    expect(spent()).toBeLessThan(3_000 * SLOW);
    expect(out).not.toMatch(/Zq9|Kv7/);
  }, 60_000);

  test('that start alike, hold each other or run into each other', async () => {
    const module = await anew();
    const long = 'Ab3'.repeat(100);
    const starts = ['abc123', 'abc123def4', 'abc123xyz9'];
    const secrets = [...starts, '23def4gh', 'c123de', long, `${long}-1`, `${long}-2x`];
    for (const password of secrets) text(module.inspect({ password }));
    for (const [said, shown] of [
      ['<abc123>', '<••••>'],
      ['<abc123def>', '<••••f>'],
      ['<abc123def4gh>', '<••••>'],
      ['<abc123zz>', '<••••zz>'],
      ['<abc12>', '<abc12>'],
      ['abc123 abc123def4', '•••• ••••'],
      [`<${long}>`, '<••••>'],
      [`<${long}-1>`, '<••••>'],
      [`<${long}-2>`, '<••••-2>'],
      [`<${long}-2x>`, '<••••>'],
      [`<${long}-2x> <${long}-1>`, '<••••> <••••>'],
      [`<${long.slice(0, 260)}>`, `<${long.slice(0, 260)}>`],
    ]) {
      expect(text(module.inspect([said])), said).toContain(`"${shown}"`);
    }
  });
});

/* ------------------------------------------------------- any secret, anywhere */

test('no secret shows, wherever it goes in and however it comes back', async () => {
  // Mulberry32: the same cases every run.
  let state = 1329;
  const random = (below: number) => {
    let t = (state += 0x6d2b79f5);
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return (((t ^ (t >>> 14)) >>> 0) % below) as number;
  };
  const pick = <T>(from: T[]) => from[random(from.length)]!;
  const letters = [...'abcdefghijKLMNOPQRSTuvwxyz0123456789'];
  const awkward = [...`'"\\<>#?&;=%+/:@.,(){}[]| \`^$!*~-_é😀`];
  let count = 0;
  // Two marks that are no part of anything else, around the awkward ones.
  const secretWith = (marks: string[]) => {
    const middle = Array.from({ length: 1 + random(6) }, () => pick(marks)).join('');
    return `Zs${++count}q7${pick(letters)}${middle}W${pick(letters)}9zTail${count}`;
  };

  type Where =
    'header' | 'cookie' | 'encoded cookie' | 'userinfo' | 'query' | 'form' | 'json' | 'nested';
  const places: Where[] = [
    'header',
    'cookie',
    'encoded cookie',
    'userinfo',
    'query',
    'form',
    'json',
    'nested',
  ];
  // A header holds bytes, and `;` ends a cookie.
  const inHeader = awkward.filter(c => c.charCodeAt(0) < 128 && c !== ' ');

  const send = (where: Where, secret: string): [string, probe.Init] => {
    const url = 'http://api.invalid/x';
    const post = { method: 'POST' };
    switch (where) {
      case 'header':
        return [url, { headers: { 'x-api-key': secret } }];
      case 'cookie':
        return [url, { headers: { cookie: `a=1; sid=${secret}` } }];
      case 'encoded cookie':
        return [url, { headers: { cookie: `sid=${encodeURIComponent(secret)}` } }];
      case 'userinfo':
        return [`http://ada:${encodeURIComponent(secret)}@api.invalid/x`, {}];
      case 'query':
        return [`${url}?page=2&token=${encodeURIComponent(secret)}`, {}];
      case 'form':
        return [url, { ...post, body: new URLSearchParams({ a: '1', password: secret }) }];
      case 'json':
        return [url, { ...post, body: { client_secret: secret } }];
      case 'nested':
        return [url, { ...post, body: { a: [{ secret: { v: secret } }] } }];
    }
  };

  const backs: ((s: string) => Response)[] = [
    s => Response.json({ said: s, [s]: [s] }),
    s => new Response(`you sent ${s} to us`, { headers: { 'content-type': 'text/plain' } }),
    // A header holds bytes: a secret with others comes back encoded.
    s => {
      const sent = /^[\x20-\x7e]*$/.test(s) ? s : encodeURIComponent(s);
      return new Response('{}', { headers: { 'x-echo': sent } });
    },
    s => Response.json({ url: `https://h.example/p?sig=${encodeURIComponent(s)}` }),
    s => new Response(JSON.stringify({ a: s }) + '\n{', { headers: { 'content-type': 'x/json' } }),
  ];

  const spent = cpuClock();
  let module = probe;
  for (let i = 0; i < 4000; i++) {
    // Forget often, so that one case cannot hide another's failure.
    if (i % 25 === 0) module = await anew();
    const where = places[i % places.length]!;
    const secret = secretWith(where === 'header' || where === 'cookie' ? inHeader : awkward)
      // What ends a cookie, or may not be at a header's ends.
      .replaceAll(where === 'cookie' ? ';' : '\u0000', '-');
    const back = pick(backs);
    const spy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => back(secret));
    const [url, init] = send(where, secret);
    const res = await module.fetch(url, init);
    spy.mockRestore();
    const out = pick([
      () => both(res),
      () => `${res.as('curl')}${res.as('fetch')}${res.as('python')}`,
      () => JSON.stringify(res),
      () => nodeInspect(res, { depth: 20, maxStringLength: Infinity }),
      () => both(module.inspect(res)),
      () => both(module.inspect(res, /./)),
      () => both(module.shape(res)),
    ]);
    // The end of it, which no encoding changes.
    expect(out(), `case ${i}: ${where}, ${JSON.stringify(secret)}`).not.toContain(`9zTail${count}`);
  }
  expect(spent()).toBeLessThan(10_000 * SLOW);

  // The same secrets through what is made of several calls.
  const published: unknown[] = [];
  vi.stubGlobal('jupyter', {
    result: (name: string, value: unknown) => published.push([name, value]),
  });
  // An answer that does not fit, with the secret as a value and as a name.
  const spec = one(
    {
      parameters: [{ name: 'token', in: 'query', schema: {} }],
      responses: {
        200: {
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['gone'],
                properties: { said: { enum: ['other'] } },
              },
            },
          },
        },
      },
    },
    {},
  );
  for (let i = 0; i < 400; i++) {
    module = await anew();
    // A header must be able to hold every other one.
    const secret = secretWith(i % 2 ? awkward : inHeader);
    const api = await module.openApi(spec, { base: 'http://api.invalid' });
    let calls = 0;
    const spy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      if (calls++) throw new Error(`no https://h.example/?sig=${encodeURIComponent(secret)}`);
      return Response.json({ said: secret, [secret]: 1, detail: secret }, { status: 200 });
    });
    const cases = await api.cases('POST /x', {
      [`sent ${secret}`]: { query: { token: secret }, body: { password: secret, note: secret } },
      failed: {
        headers: { 'x-api-key': i % 2 ? encodeURIComponent(secret) : secret },
        body: `token=${encodeURIComponent(secret)}`,
      },
    });
    spy.mockRestore();
    const made = await module.check(`is ${secret}`, {
      [`holds ${secret}`]: () => {
        throw new Error(`bad ${secret}`);
      },
      [secret]: false,
    });
    const outs = [
      both(cases),
      JSON.stringify(cases),
      nodeInspect(cases, { depth: 20, maxStringLength: Infinity }),
      both(made),
      JSON.stringify(made),
      JSON.stringify(published.splice(0)),
      both(api.differences(cases.replies[`sent ${secret}`]!)),
      JSON.stringify(api.differences(cases.replies[`sent ${secret}`]!)),
      both(api.coverage()),
      JSON.stringify(api.coverage()),
    ];
    for (const [at, out] of outs.entries()) {
      expect(out, `case ${i}, output ${at}, ${JSON.stringify(secret)}`).not.toContain(
        `9zTail${count}`,
      );
    }
  }
  vi.unstubAllGlobals();
}, 120_000);

/* ------------------------------------------------------------------ cases */

/** A client whose `GET /a/{id}` takes a query, a header and a body. */
const asked = (extra: object = {}) =>
  probe.openApi(
    {
      openapi: '3.1.0',
      info: { title: 't', version: '1' },
      paths: {
        '/a/{id}': {
          post: {
            operationId: 'ask',
            parameters: [
              { name: 'id', in: 'path', required: true },
              { name: 'area', in: 'query', required: true },
              { name: 'x-need', in: 'header', required: true },
              { name: 'token', in: 'query' },
            ],
            requestBody: { required: true, content: { 'application/json': {} } },
            responses: {},
          },
        },
      },
      ...extra,
    },
    { base },
  );

describe('cases', () => {
  test('sends each in order, what is missing too, and says what came back', async () => {
    routes.set('/a/1', (request, res) =>
      request.url.includes('ZZ')
        ? json(res, { detail: 'no such area' }, 404)
        : json(res, [1, 2, 3]),
    );
    const api = await asked();
    const before = seen.length;
    const cases = await api.cases('POST /a/{id}', {
      good: { path: { id: 1 }, query: { area: 'OR' }, headers: { 'x-need': 'y' }, body: { a: 1 } },
      'wrong area': { path: { id: 1 }, query: { area: 'ZZ' } },
      nothing: { path: { id: 1 } },
    });
    expect(seen.slice(before).map(s => s.url)).toEqual(['/a/1?area=OR', '/a/1?area=ZZ', '/a/1']);
    expect(cases.rows).toEqual([
      {
        case: 'good',
        sent: 'id=1 area=OR x-need=y body {"a":1}',
        status: 200,
        says: 'Array, 3 items',
        ms: expect.any(Number),
      },
      expect.objectContaining({ sent: 'id=1 area=ZZ', status: 404, says: 'no such area' }),
      expect.objectContaining({ sent: 'id=1', status: 200 }),
    ]);
    expect(cases.replies['wrong area']!.status).toBe(404);
    expect(text(cases)).toContain('POST /a/{id} · 3 cases\nCase | Sent | Status | What it says');
    expect(text(cases)).toContain('wrong area | id=1 area=ZZ | 404 Not Found | no such area');
    expect(html(cases)).toContain('<td class="ok">200 OK</td>');
    expect(html(cases)).toContain('<td class="bad">404 Not Found</td>');
    expect(JSON.stringify(cases)).toBe(JSON.stringify({ rows: cases.rows }));
    expect(nodeInspect(cases)).not.toContain('replies');
  });

  test('a missing path parameter sends no case', async () => {
    const api = await asked();
    const before = seen.length;
    await expect(
      api.cases('ask', { fine: { path: { id: 1 } }, broken: { query: { area: 'OR' } } }),
    ).rejects.toThrow('POST /a/{id} needs path.id (case broken)');
    expect(seen.length).toBe(before);
    // `call` still wants all of them.
    await expect(api.call('ask')).rejects.toThrow(
      'needs path.id, query.area, headers.x-need, body',
    );
  });

  test.each([
    ['header', { headers: { 'x-odd': 'a\nb' } }, "the x-odd header can't be sent"],
    ['body', { body: new WeakMap() }, "can't be sent"],
  ])('a %s that can’t be sent sends no case', async (_, options, message) => {
    const api = await asked();
    const before = seen.length;
    const made = api.cases('ask', {
      fine: { path: { id: 1 } },
      broken: { path: { id: 1 }, ...options },
    });
    await expect(made).rejects.toThrow(message);
    await expect(made).rejects.toThrow('(case broken)');
    expect(seen.length).toBe(before);
  });

  test.each([
    ['Headers', new Headers({ 'x-api-key': 'q1', 'x-need': 'y' })],
    [
      'pairs',
      [
        ['x-api-key', 'q1'],
        ['x-need', 'y'],
      ],
    ],
    [
      'a Map',
      new Map([
        ['x-api-key', 'q1'],
        ['x-need', 'y'],
      ]),
    ],
  ])('hides a header by its name, given as %s', async (_, headers) => {
    const api = await asked();
    const { rows } = await api.cases('ask', {
      one: { path: { id: 1 }, headers: headers as unknown as Record<string, string> },
    });
    expect(rows[0]!.sent).toBe('id=1 x-api-key=•••• x-need=y');
  });

  test('a credential for another origin sends no case', async () => {
    routes.set('/spec.json', (_, res) =>
      json(res, {
        openapi: '3.0.0',
        servers: [{ url: otherBase }],
        paths: { '/a': { get: { responses: {} } } },
      }),
    );
    const api = await probe.openApi(`${base}/spec.json`);
    const before = otherSeen.length;
    await expect(
      api.cases('GET /a', { plain: {}, secret: { query: { token: 'abc' } } }),
    ).rejects.toThrow('would send token');
    expect(otherSeen.length).toBe(before);
  });

  test('hides what was sent by its name, however short', async () => {
    const api = await asked();
    const { rows } = await api.cases('ask', {
      short: {
        path: { id: 1 },
        query: { area: ['a', 'b'], token: 'abc' },
        headers: { 'x-api-key': 'q1' },
        body: { password: 'pw', code: 'c' },
      },
      raw: { path: { id: 1 }, body: 'password=pw&a=1' },
    });
    expect(rows[0]!.sent).toBe(
      'id=1 area=a,b token=•••• x-api-key=•••• body {"password":"••••","code":"••••"}',
    );
    expect(rows[1]!.sent).toBe('id=1 body password=••••&a=1');
  });

  test('hides by name inside a value, a text error and a thrown reason', async () => {
    routes.set('/a/x', (_, res) => reply(res, 'text/plain', 'bad "password": "pw1"', 400));
    const api = await asked();
    const { rows } = await api.cases('ask', {
      x: { path: { id: 'x' }, query: { area: { token: 'abc', n: 1 } } },
    });
    expect(rows[0]!.sent).toBe('id=x area={"token":"••••","n":1}');
    expect(rows[0]!.says).toBe('bad "password": "••••"');
  });

  test('hides in a failed row what a later answer tells', async () => {
    const secret = fresh();
    routes.set('/a/later', (_, res) => json(res, { token: secret }));
    const api = await asked();
    const real = globalThis.fetch;
    const spy = vi.spyOn(globalThis, 'fetch').mockImplementation((url, init) => {
      if (String(url).includes('/a/gone')) throw new Error(`lost ${secret}`);
      return real(url, init);
    });
    const { rows } = await api.cases('ask', {
      gone: { path: { id: 'gone' } },
      later: { path: { id: 'later' } },
    });
    spy.mockRestore();
    expect(rows[0]!.says).toBe('lost ••••');
  });

  test('hides in an earlier case what a later answer tells', async () => {
    const secret = fresh();
    routes.set('/a/first', (_, res) => json(res, { title: `saw ${secret}` }, 400));
    routes.set('/a/later', (_, res) => json(res, { token: secret }));
    const api = await asked();
    const { rows } = await api.cases('ask', {
      first: { path: { id: 'first' }, query: { area: secret } },
      later: { path: { id: 'later' } },
    });
    expect(JSON.stringify(rows)).not.toContain(secret);
  });

  test.each([
    [{ detail: 'd', message: 'm' }, 'd'],
    [{ detail: [1], message: 'm' }, 'm'],
    [{ error_description: 'long', error: 'short' }, 'long'],
    [{ error: 'e', title: 't' }, 'e'],
    [{ error: { message: 'deep' }, title: 't' }, 'deep'],
    [{ title: 't', errors: ['first'] }, 'first'],
    [{ errors: ['first', 'second'] }, 'first, and 1 more'],
    // As the National Weather Service, FastAPI, Laravel and JSON:API answer.
    [
      {
        parameterErrors: [
          { parameter: 'query.area', message: 'not with zone' },
          { parameter: 'x', message: 'y' },
        ],
        title: 'Bad Request',
        detail: 'Bad Request',
      },
      'query.area: not with zone, and 1 more',
    ],
    [{ detail: [{ loc: ['query', 'n'], msg: 'not a number' }] }, 'query.n: not a number'],
    [{ message: 'Invalid.', errors: { email: ['is taken'] } }, 'Invalid.: email: is taken'],
    [{ errors: [{ source: { pointer: '/a' }, detail: 'bad' }] }, '/a: bad'],
    [{ error: 'Internal Server Error', details: ['disk'] }, 'disk'],
    [{ detail: 'Internal Server Error' }, 'Internal Server Error'],
    [{ message: 'm', details: 'text', errors: [{}, null, 1] }, 'm'],
    [{ error: { code: 5, message: 'deep', details: [] } }, 'deep'],
    [{ errors: [{ field: 'body', message: 'password=abc&a=b' }] }, 'body: password=••••&a=b'],
    [{ errors: { '"password": "abc"': 'bad' } }, '"password": "••••": bad'],
    [{ errors: [{ message: 'om' }] }, 'om'],
    [{ errors: [{ detail: 'od' }] }, 'od'],
    [{ detail: 'two\n  lines' }, 'two lines'],
    [{ other: 'x' }, 'Object, 1 key'],
    [null, 'null'],
  ])('says of the error %j: %s', async (body, says) => {
    routes.set('/a/e', (_, res) => json(res, body, 500));
    const api = await asked();
    const { rows } = await api.cases('ask', { e: { path: { id: 'e' } } });
    expect(rows[0]!.says).toBe(says);
  });

  test('cuts a long error, and says how many more', async () => {
    const errors = ['x'.repeat(1000), 'y'];
    routes.set('/a/e', (_, res) => json(res, { errors }, 422));
    const { rows } = await (await asked()).cases('ask', { e: { path: { id: 'e' } } });
    expect(rows[0]!.says).toMatch(/^x{100,160}….*, and 1 more$/);
  });

  test('shows a list with objects in it as JSON', async () => {
    const { rows } = await (
      await asked()
    ).cases('ask', { e: { path: { id: 'e' }, query: { area: ['a', { password: 'pw' }] } } });
    expect(rows[0]!.sent).toBe('id=e area=["a",{"password":"••••"}]');
  });

  test('says the first line of a text error, and nothing of an empty one', async () => {
    routes.set('/a/t', (_, res) => reply(res, 'text/plain', '\n  Bad gateway \nmore', 502));
    routes.set('/a/n', (_, res) => res.writeHead(404).end());
    const api = await asked();
    const { rows } = await api.cases('ask', { t: { path: { id: 't' } }, n: { path: { id: 'n' } } });
    expect(rows.map(r => r.says)).toEqual(['Bad gateway', 'No body']);
  });

  test('a call that gets no answer is a row, and the rest go on', async () => {
    const api = await asked();
    const real = globalThis.fetch;
    const spy = vi.spyOn(globalThis, 'fetch').mockImplementation((url, init) => {
      if (String(url).includes('/a/gone')) throw new Error('unplugged ?sig=Zq1-unplugged9');
      return real(url, init);
    });
    const cases = await api.cases('ask', {
      gone: { path: { id: 'gone' } },
      on: { path: { id: 2 } },
    });
    spy.mockRestore();
    expect(cases.rows[0]).toEqual({
      case: 'gone',
      sent: 'id=gone',
      status: 'failed',
      says: 'unplugged ?sig=••••',
      ms: null,
    });
    expect(cases.rows[1]!.status).toBe(200);
    expect(Object.keys(cases.replies)).toEqual(['on']);
    expect(html(cases)).toContain('<td class="bad">failed</td>');
  });

  test.each(['jupyter.signal', 'both'])('an interrupt (%s) stops and is thrown', async which => {
    const api = await asked();
    const stop = new AbortController();
    vi.stubGlobal('jupyter', { signal: stop.signal });
    routes.set('/a/stop', (_, res) => {
      stop.abort(new Error('stopped'));
      res.end();
    });
    const before = seen.length;
    // The cell's own signal, given to a case too, is still an interrupt.
    const signal = which === 'both' ? stop.signal : undefined;
    await expect(
      api.cases('ask', { a: { path: { id: 2 } }, b: { path: { id: 'stop' }, signal } }),
    ).rejects.toThrow('stopped');
    vi.unstubAllGlobals();
    expect(seen.length).toBe(before + 2);
  });

  test('a body that can’t be sent is an error, not a row', async () => {
    const api = await asked();
    await expect(
      api.cases('ask', { bad: { path: { id: 1 }, body: { at: new Map() } } }),
    ).rejects.toThrow("a Map can't be sent");
  });
});

/* ------------------------------------------------------------------ check */

describe('check', () => {
  test('only true passes; functions run in order; a throw fails', async () => {
    const order: number[] = [];
    const made = await probe.check('guide', {
      yes: true,
      no: false,
      later: async () => {
        await new Promise(r => setTimeout(r, 5));
        order.push(1);
        return true;
      },
      next: () => (order.push(2), 1 === 1),
      object: () => ({}),
      list: [],
      nothing: () => undefined,
      word: 'true',
      promised: Promise.resolve(true),
      thrown: () => {
        throw new Error('GET https://h/?sig=Zq1-thrown-one9 failed');
      },
      value: () => {
        // eslint-disable-next-line @typescript-eslint/only-throw-error -- a test may throw anything
        throw 0;
      },
    });
    expect(order).toEqual([1, 2]);
    expect(made.passed).toBe(false);
    expect(made.failed).toEqual(['no', 'object', 'list', 'nothing', 'word', 'thrown', 'value']);
    expect(text(made)).toBe(
      [
        'guide',
        '4 of 11 passed',
        '✓ pass yes',
        '✗ FAIL no',
        '✓ pass later',
        '✓ pass next',
        '✗ FAIL object: gave an object, not true or false',
        '✗ FAIL list: gave an array, not true or false',
        '✗ FAIL nothing: gave undefined, not true or false',
        '✗ FAIL word: gave a string, not true or false',
        '✓ pass promised',
        '✗ FAIL thrown: GET https://h/?sig=•••• failed',
        '✗ FAIL value: it threw',
      ].join('\n'),
    );
    expect(html(made)).toContain('<span class="bad">✗ FAIL</span> no');
    expect(html(made)).toContain('<span class="ok">✓ pass</span> yes');
  });

  test('publishes the outcome under its name, and works with no jupyter', async () => {
    const result = vi.fn();
    vi.stubGlobal('jupyter', { result });
    await probe.check('a', { x: true });
    await probe.check('b', { x: true, y: false });
    vi.unstubAllGlobals();
    expect(result.mock.calls).toEqual([
      ['a', { passed: true, failed: [] }],
      ['b', { passed: false, failed: ['y'] }],
    ]);
    await expect(probe.check('c', { x: true })).resolves.toMatchObject({ passed: true });
  });

  test('wants a name and a test', async () => {
    await expect(probe.check('empty', {})).rejects.toThrow('empty has no tests');
    await expect(probe.check('', { x: true })).rejects.toThrow('give the check a name');
  });

  test('hides what a later test tells, in an earlier one', async () => {
    const secret = fresh();
    const made = await probe.check('late', {
      first: () => {
        throw new Error(`saw ${secret}`);
      },
      [`named ${secret}`]: false,
      later: () => (text(probe.inspect({ password: secret })), true),
    });
    expect(both(made) + JSON.stringify(made)).not.toContain(secret);
  });

  test('hides by name what a thrown message holds', async () => {
    const made = await probe.check('thrown', {
      a: () => {
        throw new Error('got {"password":"pw1"}');
      },
    });
    expect(text(made)).toContain('✗ FAIL a: got {"password":"••••"}');
  });

  test('an interrupt stops it', async () => {
    const stop = new AbortController();
    vi.stubGlobal('jupyter', { signal: stop.signal });
    const after = vi.fn(() => true);
    await expect(
      probe.check('stopped', {
        first: () => {
          stop.abort(new Error('interrupted'));
          return true;
        },
        after,
      }),
    ).rejects.toThrow('interrupted');
    vi.unstubAllGlobals();
    expect(after).not.toHaveBeenCalled();
  });
});

/* ------------------------------------------------------------ differences */

/** What differs between `data` and `schema`, as `at: problem (count)`. */
async function differs(data: unknown, schema: object, components: object = {}, raw?: string) {
  routes.set('/d', (_, res) => reply(res, 'application/json', raw ?? JSON.stringify(data)));
  const api = await probe.openApi(
    {
      openapi: '3.1.0',
      paths: {
        '/d': {
          get: { responses: { 200: { content: { 'application/json': { schema } } } } },
        },
      },
      components: { schemas: components },
    },
    { base },
  );
  const made = api.differences(await api.call('GET /d'));
  return { made, rows: made.rows.map(r => `${r.at}: ${r.problem} (${r.count})`) };
}

const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });

describe('differences', () => {
  test.each([
    ['a', { type: 'integer' }, ['body: is string, described as integer (1)']],
    [1.5, { type: 'integer' }, ['body: is number, described as integer (1)']],
    [1, { type: 'number' }, []],
    [1.0, { type: 'integer' }, []],
    [null, { type: 'string' }, ['body: is null, described as string (1)']],
    [null, { type: 'string', nullable: true }, []],
    [null, { type: ['string', 'null'] }, []],
    [null, { nullable: true, allOf: [{ type: 'object' }] }, []],
    [[], { type: 'object' }, ['body: is array, described as object (1)']],
    ['c', { enum: ['a', 'b'] }, ['body: is "c", not one of the described values (1)']],
    ['a', { enum: ['a', 'b'] }, []],
    [2, { const: 1 }, ['body: is 2, not one of the described values (1)']],
    [{ b: 2, a: 1 }, { const: { a: 1, b: 2 } }, []],
    [[1], { enum: [[2]] }, ['body: is an array, not one of the described values (1)']],
    ['x', {}, []],
    [{ a: 1 }, { $ref: '#/components/schemas/Gone' }, []],
  ])('%j against %j', async (data, schema, rows) => {
    expect((await differs(data, schema)).rows).toEqual(rows);
  });

  test('gives one row, with a count, for the same problem in many items', async () => {
    const { made, rows } = await differs(
      { items: [{ id: '1', extra: 1 }, { id: '2', extra: 2 }, { id: 3 }] },
      {
        type: 'object',
        properties: {
          items: {
            type: 'array',
            items: { required: ['name'], properties: { id: { type: 'integer' }, name: {} } },
          },
        },
      },
    );
    expect(rows).toEqual([
      'items[].name: is required, but missing (3)',
      'items[].id: is string, described as integer (2)',
      "items[].extra: isn't described (2)",
    ]);
    expect(text(made)).toContain('3 differences (200, application/json)\nAt | Problem | Count');
    expect(text(made)).toContain('items[].id | is string, described as integer | 2');
  });

  test.each([
    [{ properties: { a: {} } }, ["b: isn't described (1)"]],
    [{ properties: { a: {} }, additionalProperties: false }, ["b: isn't described (1)"]],
    [{ properties: { a: {} }, additionalProperties: true }, []],
    [{ properties: { a: {} }, additionalProperties: {} }, []],
    [{ properties: { a: {} }, patternProperties: { '^b': {} } }, []],
    [
      { properties: { a: {} }, additionalProperties: { type: 'string' } },
      ['b: is integer, described as string (1)'],
    ],
    [{ type: 'object' }, []],
    [{ additionalProperties: false }, ["a: isn't described (1)", "b: isn't described (1)"]],
    [
      { properties: {}, required: ['a'], additionalProperties: false },
      ["a: isn't described (1)", "b: isn't described (1)"],
    ],
    [{ patternProperties: { '^[ab]': {} }, additionalProperties: false }, []],
    [{ allOf: [{ properties: { a: {} } }, { properties: { b: {} } }] }, []],
    [{ allOf: [{ properties: { a: {} } }, ref('Gone')] }, []],
  ])('a field not described, with %j', async (schema, rows) => {
    expect((await differs({ a: 1, b: 2 }, schema)).rows).toEqual(rows);
  });

  test.each([
    [
      { p: { z: 1 } },
      { properties: { p: { additionalProperties: false } } },
      "p.z: isn't described",
    ],
    [{ p: 1 }, { properties: { p: false } }, "p: isn't allowed"],
    [{ q: 1 }, { properties: { p: false, q: {} } }, undefined],
    [[1, 2], { prefixItems: [{}], items: false }, "[]: isn't allowed"],
    [1, { anyOf: [false, { type: 'string' }] }, 'body: fits none of: any, string'],
  ])('%j against %j, which allows no more', async (data, schema, row) => {
    expect((await differs(data, schema)).rows).toEqual(row ? [`${row} (1)`] : []);
  });

  test('applies every part of an allOf, and the keywords beside a $ref', async () => {
    const schema = {
      allOf: [ref('A'), { properties: { a: { enum: [2] } } }],
    };
    const components = { A: { required: ['z'], properties: { a: { type: 'string' } } } };
    expect((await differs({ a: 1 }, schema, components)).rows).toEqual([
      'z: is required, but missing (1)',
      'a: is integer, described as string (1)',
    ]);
    const beside = { ...ref('A'), required: ['y'] };
    expect((await differs({ a: 'x', z: 1 }, beside, components)).rows).toContain(
      'y: is required, but missing (1)',
    );
  });

  test('does not miss a writeOnly field', async () => {
    const schema = {
      required: ['password', 'other'],
      properties: { password: ref('W'), other: {} },
    };
    const { rows } = await differs({}, schema, { W: { type: 'string', writeOnly: true } });
    expect(rows).toEqual(['other: is required, but missing (1)']);
  });

  test.each(['oneOf', 'anyOf'])('%s is fine when a branch is, else one row', async key => {
    const schema = { [key]: [ref('Cat'), ref('Dog'), { type: 'null' }] };
    const components = {
      Cat: { required: ['meow'], properties: { meow: { type: 'string' } } },
      Dog: { required: ['bark'], properties: { bark: { type: 'string' } } },
    };
    expect((await differs({ bark: 'w' }, schema, components)).rows).toEqual([]);
    expect((await differs(null, schema, components)).rows).toEqual([]);
    expect((await differs({ bark: 1 }, schema, components)).rows).toEqual([
      'body: fits none of: Cat, Dog, null (1)',
    ]);
  });

  test('a branch and what is around it describe fields together', async () => {
    const schema = {
      properties: { id: {} },
      oneOf: [
        { required: ['meow'], properties: { meow: {} } },
        { required: ['bark'], properties: { bark: {} } },
      ],
    };
    expect((await differs({ id: 1, bark: 2 }, schema)).rows).toEqual([]);
    expect((await differs({ id: 1, bark: 2, moo: 3 }, schema)).rows).toEqual([
      "moo: isn't described (1)",
    ]);
  });

  test('shows no values but an enum’s, hidden under a secret name', async () => {
    const secret = fresh();
    text(probe.inspect({ password: secret }));
    const { made, rows } = await differs(
      { password: 'pw', said: secret, n: 'private words', [secret]: 1 },
      {
        properties: {
          password: { enum: ['x'] },
          said: { enum: ['x'] },
          n: { type: 'integer' },
        },
      },
    );
    expect(rows).toEqual([
      'password: is ••••, not one of the described values (1)',
      'said: is "••••", not one of the described values (1)',
      'n: is string, described as integer (1)',
      "••••: isn't described (1)",
    ]);
    expect(both(made) + JSON.stringify(made)).not.toContain(secret);
    expect(both(made)).not.toContain('private words');
  });

  test('stops at 64 levels, and says so', async () => {
    // Too deep for `JSON.stringify`, so written by hand.
    const deep = `${'['.repeat(5000)}"deep"${']'.repeat(5000)}`;
    const components = { L: { type: 'array', items: ref('L') } };
    const { made, rows } = await differs(null, ref('L'), components, deep);
    expect(rows).toEqual([]);
    expect(text(made)).toBe(
      'No differences found (200, application/json)\nNot compared below 64 levels.',
    );
  });

  test('stops after 100,000 values, and says so', async () => {
    const { made, rows } = await differs(
      Array.from({ length: 120_000 }, (_, i) => (i < 110_000 ? 1 : 'x')),
      { type: 'array', items: { type: 'integer' } },
    );
    expect(rows).toEqual([]);
    expect(text(made)).toContain('Stopped after 100,000 values: there may be more.');
  });

  test('takes no time on wide and nested choices, or a schema that is in itself', async () => {
    const wide = { oneOf: Array.from({ length: 30 }, () => ref('W')) };
    let data: unknown = 'x';
    for (let i = 0; i < 30; i++) data = [data];
    const spent = cpuClock();
    const { made } = await differs(data, ref('W'), { W: { type: 'array', items: wide } });
    expect(
      (await differs(1, ref('S'), { S: { oneOf: [ref('S')], allOf: [ref('S')] } })).rows,
    ).toEqual([]);
    expect(spent()).toBeLessThan(3_000 * SLOW);
    expect(text(made)).toContain('100,000 values');
  }, 30_000);

  test('lists at most 1000 different problems', async () => {
    const data = Object.fromEntries(Array.from({ length: 1500 }, (_, i) => [`k${i}`, 1]));
    const { made, rows } = await differs(data, { properties: { a: {} } });
    expect(rows).toHaveLength(1000);
    expect(text(made)).toContain('Only the first 1000 differences are listed.');
  });

  test('says what it compared', async () => {
    const api = await probe.openApi(
      {
        openapi: '3.0.0',
        paths: {
          '/s': {
            get: {
              responses: {
                200: {
                  content: {
                    'application/json': { schema: { type: 'integer' } },
                    'text/*': { schema: { type: 'string' } },
                  },
                },
                201: { description: 'no content' },
                '4XX': { content: { '*/*': {} } },
              },
            },
          },
        },
      },
      { base },
    );
    const got = async (status: number, type: string, body = '1') => {
      routes.set('/s', (_, res) => reply(res, type, body, status));
      return text(api.differences(await api.call('GET /s')));
    };
    expect(await got(200, 'application/json')).toBe('No differences (200, application/json)');
    expect(await got(200, 'text/csv')).toBe('No schema to compare with (200, text/csv)');
    expect(await got(201, 'application/json')).toBe(
      'No schema to compare with (201, application/json)',
    );
    expect(await got(404, 'application/json')).toBe(
      'No schema to compare with (404, application/json)',
    );
    expect(await got(200, 'application/json', '')).toBe(
      'No body to compare (200, application/json)',
    );
    expect(await got(200, 'image/png')).toContain(
      "content-type | image/png isn't listed (application/json, text/*) | 1",
    );
    expect(await got(500, 'application/json')).toContain(
      "status | 500 isn't in the description | 1",
    );
  });

  test('uses 2XX and default, and needs the operation of a probe.fetch reply', async () => {
    const api = await probe.openApi(
      {
        openapi: '3.0.0',
        paths: {
          '/o': {
            get: {
              operationId: 'o',
              responses: {
                '2XX': { content: { 'application/json': { schema: { type: 'string' } } } },
                default: { content: { 'application/json': { schema: { type: 'array' } } } },
              },
            },
          },
        },
      },
      { base },
    );
    routes.set('/o', (_, res) => json(res, 1));
    const res = await probe.fetch(`${base}/o`);
    expect(() => api.differences(res)).toThrow('differences needs the operation of this reply');
    expect(api.differences(res, 'o').rows[0]!.problem).toBe('is integer, described as string');
    expect(api.differences(res, 'GET /o').rows).toHaveLength(1);
    routes.set('/o', (_, res) => json(res, 1, 503));
    expect(api.differences(await api.call('o')).rows[0]!.problem).toBe(
      'is integer, described as array',
    );
    const { replies } = await api.cases('o', { one: {} });
    expect(api.differences(replies.one!).rows).toHaveLength(1);
  });
});

/* --------------------------------------------------------------- coverage */

describe('coverage', () => {
  test('counts the answered calls of each operation, those first', async () => {
    const api = await probe.openApi(
      {
        openapi: '3.0.0',
        paths: {
          '/a': { get: { summary: 'first', responses: {} } },
          '/b': { get: { responses: {} }, delete: { responses: {} } },
          '/c': { get: { responses: {} } },
        },
      },
      { base },
    );
    routes.set('/b', (request, res) => json(res, 1, request.url.includes('no') ? 404 : 200));
    await api.call('GET /b', { query: { q: 'no' } });
    await api.cases('GET /b', { yes: {}, again: {} });
    const spy = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('down'));
    await api.call('GET /c').catch(() => {});
    await api.cases('GET /c', { down: {} });
    spy.mockRestore();
    const made = api.coverage();
    expect(made.rows).toEqual([
      { operation: 'GET /b', called: 3, statuses: '200, 404' },
      { operation: 'GET /a', called: 0, statuses: '' },
      { operation: 'DELETE /b', called: 0, statuses: '' },
      { operation: 'GET /c', called: 0, statuses: '' },
    ]);
    expect(text(made)).toContain('1 of 4 operations called\nOperation | Called | Statuses');
    expect(api.coverage('first').rows.map(r => r.operation)).toEqual(['GET /a']);
    expect(api.coverage(/delete/i).rows).toHaveLength(1);
  });
});

/* ------------------------------------------------------- fix round 1 */

const casesOf = async (one: object) => (await asked()).cases('ask', one as never);

describe('a form answer is read by its content type', () => {
  test.each([200, 400])('in what a case says, at %i', async status => {
    routes.set('/a/f', (_, res) =>
      reply(res, 'application/x-www-form-urlencoded', 'token=abcdef&note=a b', status),
    );
    const { rows } = await casesOf({ f: { path: { id: 'f' } } });
    expect(rows[0]!.says).toContain('token=••••&note=a b');
  });
});

test('a later message hides an earlier name, in check and what it publishes', async () => {
  const secret = fresh();
  const result = vi.fn();
  vi.stubGlobal('jupyter', { result });
  const made = await probe.check('order', {
    [`named ${secret}`]: false,
    later: () => {
      throw new Error(`lost ?token=${secret}`);
    },
  });
  vi.unstubAllGlobals();
  const published = JSON.stringify(result.mock.calls);
  expect(both(made) + JSON.stringify(made) + made.failed.join() + published).not.toContain(secret);
});

test('a chain of $refs keeps the keywords beside each', async () => {
  const components = {
    Dog: { ...ref('Pet'), required: ['bark'], properties: { bark: {} } },
    Pet: { ...ref('Base'), required: ['name'], properties: { name: {} } },
    Base: { type: 'object', properties: { id: {} } },
  };
  expect((await differs({ id: 1, z: 1 }, ref('Dog'), components)).rows).toEqual([
    'name: is required, but missing (1)',
    'bark: is required, but missing (1)',
    "z: isn't described (1)",
  ]);
  const cycle = { A: { ...ref('B'), properties: { a: {} } }, B: ref('A') };
  expect((await differs({ a: 1, z: 1 }, ref('A'), cycle)).rows).toEqual([]);
});

describe('branches describe fields together', () => {
  const a = { properties: { a: {} } };
  const b = { properties: { b: {} } };
  test.each([
    [{ anyOf: [a, b] }, { a: 1, b: 2 }, []],
    [{ oneOf: [a, b] }, { a: 1, b: 2, z: 3 }, ["z: isn't described (1)"]],
    [{ allOf: [{ oneOf: [a] }, { oneOf: [b] }] }, { a: 1, b: 2 }, []],
    [{ anyOf: [{ anyOf: [a] }, b] }, { a: 1, z: 1 }, ["z: isn't described (1)"]],
    [{ anyOf: [a, { type: 'object' }] }, { z: 1 }, []],
    [{ anyOf: [a, {}] }, { z: 1 }, []],
    [{ anyOf: [a, true] }, { z: 1 }, []],
    // These branches let no object have any field.
    [{ anyOf: [a, { type: 'null' }] }, { a: 1, z: 1 }, ["z: isn't described (1)"]],
    [{ anyOf: [a, { enum: ['x'] }] }, { a: 1, z: 1 }, ["z: isn't described (1)"]],
    [{ anyOf: [a, { const: 'x' }] }, { a: 1, z: 1 }, ["z: isn't described (1)"]],
    [{ anyOf: [a, { additionalProperties: false }] }, { a: 1, z: 1 }, ["z: isn't described (1)"]],
    [{ anyOf: [a, false] }, { a: 1, z: 1 }, ["z: isn't described (1)"]],
    [{ anyOf: [a, { additionalProperties: true }] }, { z: 1 }, []],
    [{ ...a, oneOf: [{ required: ['a'] }] }, { a: 1, z: 1 }, ["z: isn't described (1)"]],
    [
      { anyOf: [{ properties: { p: { properties: { n: {} } } } }] },
      { p: { n: 1, z: 1 } },
      ["p.z: isn't described (1)"],
    ],
    [
      { anyOf: [{ properties: { p: { items: a } } }] },
      { p: [{ z: 1 }] },
      ["p[].z: isn't described (1)"],
    ],
    [
      { anyOf: [{ ...a, additionalProperties: false }] },
      { a: 1, z: 1 },
      ['body: fits none of: object (1)', "z: isn't described (1)"],
    ],
    // What is described around a branch is not held against its extra fields.
    [{ ...a, anyOf: [{ anyOf: [{ additionalProperties: { type: 'string' } }] }] }, { a: 1 }, []],
    [
      { ...a, anyOf: [{ additionalProperties: { type: 'string' } }] },
      { a: 1, z: 1 },
      ['body: fits none of: any (1)'],
    ],
  ])('%j', async (schema, data, rows) => {
    expect((await differs(data, schema)).rows).toEqual(rows);
  });
});

describe('patternProperties and the keywords that are not checked', () => {
  test.each([
    { properties: { a: {} }, patternProperties: { '^b': {} }, additionalProperties: false },
    {
      properties: { a: {} },
      patternProperties: { '^b': {} },
      additionalProperties: { type: 'string' },
    },
    { anyOf: [{ patternProperties: { '^b': {} }, additionalProperties: false }] },
    { properties: { a: {} }, if: { required: ['a'] }, then: { properties: { b: {} } } },
    { properties: { a: {} }, dependentSchemas: { a: { properties: { b: {} } } } },
    { properties: { a: {} }, not: { required: ['c'] } },
  ])('%j is open', async schema => {
    expect((await differs({ a: 1, b: 2 }, schema)).rows).toEqual([]);
  });
});

describe('a writeOnly field is not missing', () => {
  const w = { properties: { password: { writeOnly: true } } };
  test.each([
    [{ ...w, oneOf: [{ required: ['password'] }] }, {}],
    [
      { properties: { u: w }, anyOf: [{ properties: { u: { required: ['password'] } } }] },
      { u: {} },
    ],
    [
      {
        properties: { l: { items: w } },
        anyOf: [{ properties: { l: { items: { required: ['password'] } } } }],
      },
      { l: [{}] },
    ],
  ])('%j', async (schema, data) => {
    expect((await differs(data, schema)).rows).toEqual([]);
  });
});

test('one very long secret among many that start alike costs no more', async () => {
  const module = await anew();
  const header = `eyJhbGciOiJSUzI1NiJ9.${'Zq9'.repeat(100)}`;
  const tokens = Array.from({ length: 2000 }, (_, i) =>
    `${header}.${`${i}`.padStart(8, 'x')}`.padEnd(700, 'Kv7'),
  );
  tokens.push(`${header}.long`.padEnd(3000, 'Kv7'));
  text(module.inspect(tokens.map(password => ({ password }))));
  const said = `said ${tokens.join(' ')}`;
  const spent = cpuClock();
  const out = text(module.inspect([said]));
  expect(spent()).toBeLessThan(3_000 * SLOW);
  expect(out).toContain('said •••• ••••');
  expect(out).not.toMatch(/Zq9|Kv7/);
}, 200_000);

test('a longer secret is found though the last of its group is shorter', async () => {
  const module = await anew();
  const head = 'Ab3'.repeat(100);
  for (const password of [`${head}-a${'Zq9'.repeat(60)}`, `${head}-b`]) {
    text(module.inspect({ password }));
  }
  expect(text(module.inspect([`<${head}-a${'Zq9'.repeat(60)}>`]))).toContain('"<••••>"');
});

test('a media type is matched with its parameters first', async () => {
  const of = (type: string) => ({ schema: { type } });
  const api = await probe.openApi(
    {
      openapi: '3.1.0',
      paths: {
        '/v': {
          get: {
            responses: {
              200: {
                content: {
                  'application/json; v=1': of('string'),
                  'application/json; v=2': of('integer'),
                  'application/problem+json': of('array'),
                  'application/problem+json; v=2': of('integer'),
                },
              },
            },
          },
        },
      },
    },
    { base },
  );
  const rows = async (type: string) => {
    routes.set('/v', (_, res) => reply(res, type, '1'));
    return api.differences(await api.call('GET /v')).rows.map(r => r.problem);
  };
  expect(await rows('application/json; v=2')).toEqual([]);
  expect(await rows('application/json;charset=utf-8; V="2"')).toEqual([]);
  expect(await rows('application/json; v=1')).toEqual(['is integer, described as string']);
  expect(await rows('application/json')).toEqual(['is integer, described as string']);
  expect(await rows('application/problem+json; v=2')).toEqual([]);
  expect(await rows('application/problem+json; v=3')).toEqual(['is integer, described as array']);
});

test('says that a JSON answer is not JSON', async () => {
  expect((await differs(null, { type: 'object' }, {}, '{"a":')).rows).toEqual([
    "body: isn't JSON, though its content type says it is (1)",
  ]);
  // A JSON text is JSON.
  expect((await differs('words', { type: 'object' })).rows).toEqual([
    'body: is string, described as object (1)',
  ]);
});

test('a case’s own signal fails that case, and the others run', async () => {
  routes.set('/a/slow', () => {});
  const { rows, replies } = await casesOf({
    slow: { path: { id: 'slow' }, signal: AbortSignal.timeout(50) },
    on: { path: { id: 2 } },
  });
  expect(rows[0]).toMatchObject({ status: 'failed', ms: null });
  expect(rows[0]!.says).toContain('timeout');
  expect(rows[1]!.status).toBe(200);
  expect(Object.keys(replies)).toEqual(['on']);
});

/* -------------------------------------------- what no test covered */

describe('differences hides', () => {
  test('all under a secret name, in objects and arrays', async () => {
    const x = { properties: { a: { enum: ['x'] } }, items: { enum: ['x'] } };
    const schema = { properties: { token: x, secret: x } };
    expect((await differs({ token: { a: 'pw' }, secret: ['pw'] }, schema)).rows).toEqual([
      'token.a: is ••••, not one of the described values (1)',
      'secret[]: is ••••, not one of the described values (1)',
    ]);
  });

  test('a secret that comes as a number', async () => {
    text(probe.inspect({ password: '98765432109876543' }));
    text(probe.inspect({ password: '7654321098765432' }));
    const { rows } = await differs({ n: 7654321098765432 }, { properties: { n: { enum: [1] } } });
    expect(rows).toEqual(['n: is ••••, not one of the described values (1)']);
  });
});

describe('what a case sent', () => {
  test('hides a remembered secret given as a number', async () => {
    const api = await asked();
    const { rows } = await api.cases('ask', {
      n: { path: { id: 1 }, query: { token: 8765432109876543 } },
    });
    const again = await api.cases('ask', {
      n: { path: { id: 1 }, query: { area: 8765432109876543 } },
    });
    expect(rows[0]!.sent + again.rows[0]!.sent).toBe('id=1 token=••••id=1 area=••••');
  });

  test('reads a raw body by its content type', async () => {
    const { rows } = await casesOf({
      raw: {
        path: { id: 1 },
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: 'token=pw&n=a b',
      },
    });
    expect(rows[0]!.sent).toContain('body token=••••&n=a b');
  });

  test('leaves out null and undefined, and is cut at 200 characters', async () => {
    const { rows } = await casesOf({
      none: { path: { id: 1 }, query: { area: null, token: undefined } },
      long: { path: { id: 1 }, query: { area: 'x '.repeat(300) } },
    });
    expect(rows[0]!.sent).toBe('id=1');
    expect(rows[1]!.sent).toMatch(/^id=1 area=(x )+x?… \(\d+ characters\)$/);
    expect(rows[1]!.sent.indexOf('…')).toBe(200);
  });
});

test('a case error in a form, by its content type', async () => {
  routes.set('/a/g', (_, res) =>
    reply(res, 'application/x-www-form-urlencoded', 'token=pw&note=a b', 400),
  );
  const { rows } = await casesOf({ g: { path: { id: 'g' } } });
  expect(rows[0]!.says).toBe('token=••••&note=a b');
});

test('tuples: each first item by its own schema, the rest by items', async () => {
  const tuple = { prefixItems: [{ type: 'string' }, { type: 'integer' }], items: { type: 'null' } };
  expect((await differs(['a', 1, null], tuple)).rows).toEqual([]);
  expect((await differs([1, 'a', 2], tuple)).rows).toEqual([
    '[]: is integer, described as string (1)',
    '[]: is string, described as integer (1)',
    '[]: is integer, described as null (1)',
  ]);
});

test('const and enum compare arrays, objects and their keys', async () => {
  const rows = async (data: unknown, value: unknown) =>
    (await differs(data, { const: value })).rows.length;
  expect(await rows([1], { 0: 1 })).toBe(1);
  expect(await rows({ 0: 1 }, [1])).toBe(1);
  expect(await rows({ a: 1 }, { a: 1, b: 2 })).toBe(1);
});

test('a required field with the name of an object’s method is missed', async () => {
  expect((await differs({}, { required: ['toString'] })).rows).toEqual([
    'toString: is required, but missing (1)',
  ]);
});

test('a choice tried with the last of the budget is not said to fit none', async () => {
  const schema = { properties: { l: { items: { anyOf: [{ type: 'string' }] } } } };
  const { made } = await differs({ l: Array.from({ length: 60_000 }, () => 1) }, schema);
  expect(made.rows.map(r => r.count)).toEqual([49_998]);
});

test('a response that is a $ref, an unresolved schema and an empty one', async () => {
  const of = (schema: object) => ({ content: { 'application/json': { schema } } });
  const api = await probe.openApi(
    {
      openapi: '3.1.0',
      paths: {
        '/r': {
          get: {
            responses: {
              200: { $ref: '#/components/responses/R' },
              201: of(ref('Gone')),
              202: of({}),
            },
          },
        },
      },
      components: { responses: { R: of({ type: 'string' }) } },
    },
    { base },
  );
  const got = async (status: number) => {
    routes.set('/r', (_, res) => reply(res, 'application/json', '1', status));
    return text(api.differences(await api.call('GET /r')));
  };
  expect(await got(200)).toContain('is integer, described as string');
  expect(await got(201)).toBe('No schema to compare with (201, application/json)');
  expect(await got(202)).toBe('No schema to compare with (202, application/json)');
});

test('the signal of the cell that started the cases stops them', async () => {
  const api = await asked();
  const first = new AbortController();
  const jupyter = { signal: first.signal };
  vi.stubGlobal('jupyter', jupyter);
  routes.set('/a/swap', (_, res) => {
    jupyter.signal = new AbortController().signal;
    json(res, 1);
  });
  routes.set('/a/then', (_, res) => {
    first.abort(new Error('interrupted'));
    setTimeout(() => res.end(), 200);
  });
  await expect(
    api.cases('ask', {
      a: { path: { id: 'swap' } },
      b: { path: { id: 'then' }, signal: new AbortController().signal },
    }),
  ).rejects.toThrow('interrupted');
  vi.unstubAllGlobals();
});

test('a case may be named __proto__', async () => {
  const { replies } = await casesOf(Object.fromEntries([['__proto__', { path: { id: 1 } }]]));
  expect(Object.keys(replies)).toEqual(['__proto__']);
});

test('check: a promise that rejects before its turn, and more tests than are shown', async () => {
  const made = await probe.check('many', {
    slow: () => new Promise(resolve => setTimeout(() => resolve(true), 30)),
    early: Promise.reject(new Error('early')),
    ...Object.fromEntries(Array.from({ length: 203 }, (_, i) => [`t${i}`, true])),
  });
  expect(made.failed).toEqual(['early']);
  expect(text(made)).toContain('and 5 more');
  expect(text(made)).not.toContain('pass t198');
});

test('a very long secret in a text that repeats its start is not tried at each place', async () => {
  const module = await anew();
  const unit = `Ab3${'q'.repeat(97)}`;
  const secret = `${unit.repeat(20_000)}end`;
  text(module.inspect({ password: secret }));
  const said = unit.repeat(40_000);
  const spent = cpuClock();
  text(module.inspect([said]));
  expect(spent()).toBeLessThan(3_000 * SLOW);
  expect(text(module.inspect([`<${secret}>`]))).toContain('"<••••>"');
}, 200_000);

test('a long secret is found before a short one in the same text', async () => {
  const module = await anew();
  const [long, short] = [`L${fresh().repeat(30)}`, fresh()];
  text(module.inspect([{ password: long }, { password: short }]));
  expect(text(module.inspect([`<${long}> <${short}>`]))).toContain('"<••••> <••••>"');
});

test('the search for undescribed fields is bounded too, and says when it stops', async () => {
  // The first branch fits and the second describes `x`: only that search goes into it.
  const only = (x: object) => ({ anyOf: [{ required: ['x'] }, { properties: { x } }] });
  const many = Array.from({ length: 120_000 }, (_, i) => (i < 110_000 ? 1 : { z: 1 }));
  const long = await differs({ x: many }, only({ items: { properties: { a: {} } } }));
  expect(long.rows).toEqual([]);
  expect(text(long.made)).toContain('Stopped after 100,000 values');
  const deep = `{"x":${'['.repeat(5000)}1${']'.repeat(5000)}}`;
  const components = { L: { items: ref('L') } };
  const nested = await differs(null, only(ref('L')), components, deep);
  expect(text(nested.made)).toContain('Not compared below 64 levels.');
}, 30_000);

test('the endpoint card has the fields beside each $ref of a chain', async () => {
  const beside = (name: string) => ({ properties: { [name]: { type: 'string' } } });
  const api = await probe.openApi(
    one(
      {
        responses: {
          200: { content: { 'application/json': { schema: { $ref: '#/components/schemas/A' } } } },
        },
      },
      {
        components: {
          schemas: {
            A: { $ref: '#/components/schemas/B', ...beside('first') },
            B: { $ref: '#/components/schemas/C', ...beside('second') },
            C: { $ref: '#/components/schemas/A', ...beside('third') },
          },
        },
      },
    ),
    { base },
  );
  const card = text(api.describe('POST /x'));
  for (const name of ['first', 'second', 'third']) expect(card).toContain(`${name} | string`);
});

test('what is beside a $ref wins over what it names', async () => {
  const api = await probe.openApi(
    one(
      {
        responses: {
          200: {
            content: {
              'application/json': {
                schema: {
                  properties: {
                    outer: { $ref: '#/components/schemas/A', description: 'said here' },
                    inner: { $ref: '#/components/schemas/A' },
                  },
                },
              },
            },
          },
        },
      },
      {
        components: {
          schemas: {
            A: { $ref: '#/components/schemas/B', description: 'said by A' },
            B: { type: 'string', description: 'said by B' },
          },
        },
      },
    ),
    { base },
  );
  const card = text(api.describe('POST /x'));
  expect(card).toMatch(/outer \|.*said here/);
  expect(card).toMatch(/inner \|.*said by A/);
  expect(card).not.toContain('said by B');
});

/* ------------------------------------------------------------------- form */

const WIDGET_VIEW = 'application/vnd.jupyter.widget-view+json';

interface FormState {
  method: string;
  path: string;
  fields: {
    name: string;
    in: string;
    type: string;
    required: boolean;
    about: string;
    choices?: string[];
    secret: boolean;
    set: boolean;
    value: string;
  }[];
  body: null | {
    type: string;
    mode: string;
    required: boolean;
    value: string;
    set: boolean;
    hint: string;
  };
  answer: { count: number; html?: string; error?: string };
}

interface FakeWidget {
  esm: string;
  css: string;
  state: FormState;
  out: string[];
  get(key: string): unknown;
  set(key: string, value: unknown): void;
  receive(content: unknown): Promise<unknown>;
  submit(typed?: Record<string, string>, body?: string): Promise<unknown>;
}

/** `jupyter.widget`, keeping all that a view would get. */
function fakeWidgets(signal?: () => AbortSignal) {
  const made: FakeWidget[] = [];
  function widget({ esm, css, state }: { esm: string; css: string; state: object }): FakeWidget {
    const listeners: ((content: unknown) => Promise<void>)[] = [];
    const fake: FakeWidget & Record<string | symbol, unknown> = {
      esm,
      css,
      state: structuredClone(state) as FormState,
      /** Everything the kernel sends to the views. */
      out: [JSON.stringify(state)] as string[],
      get: (key: string) => fake.state[key as keyof FormState],
      set(key: string, value: unknown) {
        fake.out.push(JSON.stringify({ [key]: value }));
        Object.assign(fake.state, { [key]: structuredClone(value) });
      },
      send: (content: unknown) => void fake.out.push(JSON.stringify(content)),
      on: (_: string, listener: (content: unknown) => Promise<void>) => listeners.push(listener),
      [DISPLAY]: () => ({ [WIDGET_VIEW]: { model_id: 'm' }, 'text/plain': 'Widget(m)' }),
      /** A message from a view, as it was made. */
      receive: (content: unknown) => Promise.all(listeners.map(l => l(content))),
      /** A Send, with the fields as they start but for `typed`. */
      submit(typed: Record<string, string> = {}, body = fake.state.body?.value ?? '') {
        for (const name of Object.keys(typed)) {
          expect(fake.state.fields.map(f => f.name)).toContain(name);
        }
        const values = fake.state.fields.map(f => typed[f.name] ?? f.value);
        return fake.receive({ type: 'send', seen: fake.state.answer.count, values, body });
      },
    };
    made.push(fake);
    return fake;
  }
  const spy = vi.fn(widget);
  vi.stubGlobal('jupyter', {
    widget: spy,
    get signal() {
      return signal?.();
    },
  });
  return { made, spy };
}

const display = (form: probe.Form) =>
  (form as unknown as { [DISPLAY](): Record<string, unknown> })[DISPLAY]();

/** A form on a fake widget, displayed. */
function shownForm(
  api: probe.Api,
  op: string,
  options?: probe.CallOptions,
  signal?: () => AbortSignal,
) {
  const { made } = fakeWidgets(signal);
  const form = api.form(op, options);
  display(form);
  return { form, widget: made[0]! };
}

const formSpec = (extra: object = {}) => ({
  openapi: '3.1.0',
  info: { title: 'Forms', version: '1' },
  components: {
    securitySchemes: {
      token: { type: 'http', scheme: 'Bearer', description: 'A token' },
      again: { type: 'oauth2', flows: {} },
      pass: { type: 'http', scheme: 'basic' },
      app: { type: 'apiKey', in: 'query', name: 'appid' },
      own: { type: 'apiKey', in: 'header', name: 'X-Own' },
      agent: { type: 'apiKey', in: 'header', name: 'User-Agent' },
      same: { type: 'apiKey', in: 'query', name: 'who' },
      crumb: { type: 'apiKey', in: 'cookie', name: 'sid' },
      referred: { $ref: '#/components/securitySchemes/own' },
    },
  },
  security: [{ token: [] }],
  paths: {
    '/things/{kind}/{token}': {
      post: {
        parameters: [
          { name: 'q', in: 'query', schema: { type: 'string' }, description: 'Words' },
          { name: 'kind', in: 'path', required: true, schema: { enum: ['a', 'b'] } },
          { name: 'token', in: 'path', required: true, schema: { type: 'string' } },
          { name: 'many', in: 'query', schema: { type: 'array', items: { type: 'integer' } } },
          { name: 'filter', in: 'query', schema: { type: 'object' } },
          { name: 'deep', in: 'query', content: { 'application/json': { schema: {} } } },
          { name: 'on', in: 'query', schema: { type: 'boolean' } },
          { name: 'n', in: 'query', required: true, schema: { type: 'integer' } },
          { name: 'X-Trace', in: 'header', schema: { type: 'string' } },
          { name: 'X-Api-Token', in: 'header', schema: { type: 'string' } },
          { name: 'Authorization', in: 'header', schema: { type: 'string' } },
          { name: 'Accept', in: 'header', schema: { type: 'string' } },
          { name: 'content-type', in: 'header', schema: { type: 'string' } },
          { name: 'sid', in: 'cookie', schema: { type: 'string' } },
        ],
        requestBody: { content: { 'application/json': {} } },
        responses: { 200: { description: 'Done' } },
      },
    },
    '/basic': { get: { security: [{ pass: [] }], responses: {} } },
    '/keys': {
      get: {
        security: [{}, { app: [], agent: [], referred: [], crumb: [] }, { same: [] }],
        parameters: [{ name: 'who', in: 'query', required: true, schema: {} }],
        responses: {},
      },
    },
    '/open': { get: { security: [], responses: {} } },
    '/form': {
      post: {
        requestBody: {
          required: true,
          content: { 'application/x-www-form-urlencoded': {}, 'multipart/form-data': {} },
        },
        responses: {},
      },
    },
    '/parts': { post: { requestBody: { content: { 'multipart/form-data': {} } }, responses: {} } },
    '/text': { post: { requestBody: { content: { 'text/csv': {} } }, responses: {} } },
    '/binary': { post: { requestBody: { content: { 'image/png': {} } }, responses: {} } },
    '/star': { post: { requestBody: { content: { '*/*': {} } }, responses: {} } },
  },
  ...extra,
});

const POST = 'POST /things/{kind}/{token}';
const formApi = (headers?: Record<string, string>) =>
  probe.openApi(formSpec(), { base, ...(headers ? { headers } : {}) });
const AT = { kind: 'a', token: 'abc', n: '1' };

describe('form', () => {
  afterAll(() => vi.unstubAllGlobals());

  test('has a field for each parameter, path first, then for each credential', async () => {
    const api = await formApi();
    const { widget } = shownForm(api, POST);
    expect(widget.state.method).toBe('POST');
    expect(widget.state.path).toBe('/things/{kind}/{token}');
    expect(widget.state.fields.map(f => `${f.in} ${f.name}`)).toEqual([
      'path kind',
      'path token',
      'query q',
      'query many',
      'query filter',
      'query deep',
      'query on',
      'query n',
      'header X-Trace',
      'header X-Api-Token',
      'header Authorization',
    ]);
    const by = Object.fromEntries(widget.state.fields.map(f => [f.name, f]));
    expect(by.kind).toMatchObject({ choices: ['a', 'b'], required: true, secret: false });
    expect(by.on!.choices).toEqual(['true', 'false']);
    expect(by.q).toMatchObject({ about: 'Words', type: 'string', required: false });
    expect(by.many!.type).toBe('array of integer');
    expect(by.token!.secret).toBe(true);
    expect(by['X-Api-Token']!.secret).toBe(true);
    expect(by['X-Trace']!.secret).toBe(false);
    expect(by.Authorization).toMatchObject({
      secret: true,
      required: false,
      type: 'token',
      about: 'A token',
    });
  });

  test('a text for a multipart body is not named multipart, with no boundary', async () => {
    const { widget } = shownForm(await formApi(), 'POST /parts', { body: '--b\r\n' });
    await widget.submit({});
    expect(widget.state.answer.error).toBeUndefined();
    expect(seen.at(-1)!.headers['content-type']).toMatch(/^text\/plain/);
  });

  test('adds apiKey credentials once, follows a $ref and leaves out cookies', async () => {
    const api = await formApi();
    const { widget } = shownForm(api, 'GET /keys');
    expect(widget.state.fields.map(f => [f.in, f.name, f.secret, f.required])).toEqual([
      // The parameter is the credential too: once, and never required.
      ['query', 'who', true, false],
      ['query', 'appid', true, false],
      ['header', 'X-Own', true, false],
    ]);
    expect(shownForm(api, 'GET /open').widget.state.fields).toEqual([]);
    expect(shownForm(api, 'GET /basic').widget.state.fields[0]!.type).toBe('user:password');
  });

  test('is one widget, shown with a static version', async () => {
    const api = await formApi();
    const { made, spy } = fakeWidgets();
    const form = api.form(POST, { path: { kind: 'b' } });
    expect(spy).not.toHaveBeenCalled();
    const first = display(form);
    const second = display(form);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(made[0]!.esm).toContain('export default');
    expect(first[WIDGET_VIEW]).toEqual({ model_id: 'm' });
    expect(second).toEqual(first);
    expect(Object.keys(first).sort()).toEqual([WIDGET_VIEW, 'text/html', 'text/plain'].sort());
    for (const mime of ['text/html', 'text/plain']) {
      expect(first[mime]).toContain('/things/{kind}/{token}');
      expect(first[mime]).toContain('X-Api-Token');
      expect(first[mime]).toContain('open the notebook to use it');
      expect(first[mime]).not.toContain('Widget(');
    }
    expect(first['text/plain']).toContain('kind | path | string | yes | a, b | b');
    expect(form.reply).toBeUndefined();
    expect(form.toJSON()).toEqual({ operation: POST, reply: undefined });
    expect(nodeInspect(form)).toContain(POST);
  });

  test.each([
    ['no jupyter', undefined],
    ['no jupyter.widget', {}],
    [
      'a widget that fails',
      {
        widget: () => {
          throw new Error('no comms');
        },
      },
    ],
  ])('says it can’t be shown with %s', async (_, jupyter) => {
    const api = await formApi();
    vi.stubGlobal('jupyter', jupyter);
    const shown = display(api.form(POST));
    expect(Object.keys(shown).sort()).toEqual(['text/html', 'text/plain']);
    expect(shown['text/plain']).toContain('This kernel can’t show the form'.replace('’', "'"));
    expect(shown['text/plain']).not.toContain('open the notebook');
  });

  test('sends what is typed, each as its type', async () => {
    const api = await formApi();
    const { form, widget } = shownForm(api, POST);
    await widget.submit(
      {
        kind: 'b',
        token: 'abc',
        q: 'two words',
        many: ' 1, 2,,3 ',
        filter: '{"age": 4}',
        deep: '[1, 2]',
        on: 'false',
        n: '7',
        'X-Trace': 'yes',
        'X-Api-Token': 'tok-123456',
        Authorization: 'abc.def',
      },
      '{"big": 12345678901234567890}',
    );
    const got = seen.at(-1)!;
    const url = new URL(got.url, base);
    expect(url.pathname).toBe('/things/b/abc');
    expect([...url.searchParams]).toEqual([
      ['q', 'two words'],
      ['many', '1'],
      ['many', '2'],
      ['many', '3'],
      ['age', '4'],
      ['deep', '[1,2]'],
      ['on', 'false'],
      ['n', '7'],
    ]);
    expect(got.headers).toMatchObject({
      'x-trace': 'yes',
      'x-api-token': 'tok-123456',
      authorization: 'Bearer abc.def',
      'content-type': 'application/json',
    });
    expect(got.body).toBe('{"big": 12345678901234567890}');
    expect(widget.state.answer).toMatchObject({ count: 1 });
    expect(widget.state.answer.html).toContain('200 OK');
    expect(widget.state.answer.html).toBe(html(form.reply));
    expect(probe.shape(form.reply).fields.length).toBeGreaterThan(0);
    expect(text(api.coverage())).toContain('1 of');
    expect(api.differences(form.reply!).rows).toEqual([]);
  });

  test('keeps a token’s own scheme, and sends a password as Basic in UTF-8', async () => {
    const api = await formApi();
    await shownForm(api, POST).widget.submit({ ...AT, Authorization: 'token own-scheme-1' });
    expect(seen.at(-1)!.headers.authorization).toBe('token own-scheme-1');
    await shownForm(api, 'GET /basic').widget.submit({ Authorization: 'ada:pä ss word' });
    expect(seen.at(-1)!.headers.authorization).toBe(
      `Basic ${Buffer.from('ada:pä ss word').toString('base64')}`,
    );
  });

  test('leaves blank fields out', async () => {
    const api = await formApi();
    await shownForm(api, POST).widget.submit({ ...AT, many: ' , ', q: '  ' });
    expect(seen.at(-1)!.url).toBe('/things/a/abc?n=1');
    expect(seen.at(-1)!.headers.authorization).toBeUndefined();
    expect(seen.at(-1)!.body).toBe('');
  });

  test('starts with the values given, and leaves out one the reader clears', async () => {
    const api = await formApi({ 'X-Trace': 'from-client' });
    const { widget } = shownForm(api, POST, {
      path: { kind: 'b', token: 'given-token-1' },
      query: { q: 'start', many: [1, 2], filter: { age: 3 }, n: 5, extra: 'kept' },
      body: { name: 'Okapi' },
    });
    const by = Object.fromEntries(widget.state.fields.map(f => [f.name, f]));
    expect(by.q).toMatchObject({ value: 'start', set: false });
    expect(by.many!.value).toBe('1,2');
    expect(by.filter!.value).toBe('{"age":3}');
    expect(by['X-Trace']!.value).toBe('from-client');
    expect(by.token).toMatchObject({ value: '', set: true });
    expect(widget.state.body).toMatchObject({ value: '{\n  "name": "Okapi"\n}', set: false });
    await widget.submit();
    expect(seen.at(-1)!.url).toBe(
      '/things/b/given-token-1?q=start&many=1&many=2&age=3&n=5&extra=kept',
    );
    expect(seen.at(-1)!.headers['x-trace']).toBe('from-client');
    expect(seen.at(-1)!.body).toBe('{"name":"Okapi"}');
    await widget.submit({ q: '', many: '', 'X-Trace': '' }, '');
    expect(seen.at(-1)!.url).toBe('/things/b/given-token-1?age=3&n=5&extra=kept');
    expect(seen.at(-1)!.headers['x-trace']).toBeUndefined();
    expect(seen.at(-1)!.body).toBe('');
  });

  test('uses a hidden starting value when its field is blank, and a typed one over it', async () => {
    const api = await formApi({ Authorization: 'Bearer client-credential-7' });
    const { form, widget } = shownForm(api, POST, {
      path: { kind: 'a', token: 'given-token-2' },
      query: { n: 1 },
      body: '{"password": "given-pass-33"}',
    });
    expect(widget.state.body).toMatchObject({ value: '', set: true });
    expect(widget.state.body!.hint).toContain('••••');
    expect(text(form)).toContain('Authorization | header | token |  |  | ••••');
    await widget.submit();
    expect(seen.at(-1)!.headers.authorization).toBe('Bearer client-credential-7');
    expect(seen.at(-1)!.body).toBe('{"password": "given-pass-33"}');
    await widget.submit({ token: 'typed-token-9', Authorization: 'typed-auth-55' }, '{"a":1}');
    expect(seen.at(-1)!.url).toBe('/things/a/typed-token-9?n=1');
    expect(seen.at(-1)!.headers.authorization).toBe('Bearer typed-auth-55');
    expect(seen.at(-1)!.body).toBe('{"a":1}');
  });

  test.each([
    ['a parameter', { filter: '{"secretly' }, '', 'query.filter is not valid JSON'],
    ['a JSON body', {}, '{"pass', 'the body is not valid JSON'],
    ['a path that can’t be', { token: '..' }, '', "path.token can't be"],
    ['a missing parameter', { n: '' }, '', 'needs query.n'],
  ])('shows an error for %s, and sends nothing', async (_, typed, body, message) => {
    const api = await formApi();
    const { form, widget } = shownForm(api, POST);
    const before = seen.length;
    await widget.submit({ ...AT, ...typed }, body);
    expect(widget.state.answer.error).toContain(message);
    expect(widget.state.answer.error).not.toContain('secretly');
    expect(widget.state.answer.html).toBeUndefined();
    expect(seen).toHaveLength(before);
    expect(form.reply).toBeUndefined();
  });

  test('sends a form or parts as an object, and text as typed', async () => {
    const api = await formApi();
    const { widget } = shownForm(api, 'POST /form');
    expect(widget.state.body).toMatchObject({ mode: 'form', required: true });
    await widget.submit({}, '[1]');
    expect(widget.state.answer.error).toBe('the body must be a JSON object');
    await widget.submit({}, '{"a": "1 2", "b": [3, 4]}');
    expect(seen.at(-1)!.body).toBe('a=1+2&b=3&b=4');
    await shownForm(api, 'POST /parts').widget.submit({}, '{"a": "x"}');
    expect(seen.at(-1)!.headers['content-type']).toContain('multipart/form-data; boundary=');
    expect(seen.at(-1)!.body).toContain('name="a"');
    await shownForm(api, 'POST /text').widget.submit({}, 'a,b\n1,2');
    expect(seen.at(-1)!.headers['content-type']).toBe('text/csv');
    expect(seen.at(-1)!.body).toBe('a,b\n1,2');
    await shownForm(api, 'POST /star').widget.submit({}, 'anything');
    expect(seen.at(-1)!.headers['content-type']).toContain('text/plain');
  });

  test('keeps a given content type', async () => {
    const api = await formApi();
    const { widget } = shownForm(api, POST, { headers: { 'Content-Type': 'application/x+json' } });
    await widget.submit(AT, '{}');
    expect(seen.at(-1)!.headers['content-type']).toBe('application/x+json');
  });

  test('has no text area for a binary body, and sends the one given', async () => {
    const api = await formApi();
    const { form, widget } = shownForm(api, 'POST /binary', { body: new Uint8Array([104, 105]) });
    expect(widget.state.body).toMatchObject({ mode: 'binary', type: 'image/png' });
    await widget.submit();
    expect(seen.at(-1)!.body).toBe('hi');
    expect(display(form)['text/plain']).toContain('Body (image/png)');
  });

  test('takes one Send at a time', async () => {
    const api = await formApi();
    const { widget } = shownForm(api, 'GET /open');
    const before = seen.length;
    const message = { type: 'send', seen: 0, values: [], body: '' };
    await Promise.all([widget.receive(message), widget.receive(message)]);
    expect(seen).toHaveLength(before + 1);
    // One that waited in the kernel's queue behind the first.
    await widget.receive(message);
    expect(seen).toHaveLength(before + 1);
    await widget.receive({ ...message, seen: 1 });
    expect(seen).toHaveLength(before + 2);
    expect(widget.state.answer.count).toBe(2);
  });

  test('ignores a message that is not a Send', async () => {
    const api = await formApi();
    const { widget } = shownForm(api, 'GET /open');
    const before = seen.length;
    for (const message of [null, 'x', 1, {}, { type: 'other', seen: 0 }]) {
      await expect(widget.receive(message)).resolves.toBeDefined();
    }
    expect(seen).toHaveLength(before);
  });

  test('shows an interrupt as an error', async () => {
    routes.set('/open', () => {});
    const api = await formApi();
    const stop = new AbortController();
    const { widget } = shownForm(api, 'GET /open', {}, () => stop.signal);
    const sending = widget.submit();
    stop.abort(new DOMException('Execution interrupted', 'AbortError'));
    await sending;
    expect(widget.state.answer.error).toBe('Execution interrupted');
    routes.delete('/open');
  });

  test('refuses a credential for another origin, one the description names too', async () => {
    routes.set('/f.json', (_, res) => json(res, formSpec({ servers: [{ url: otherBase }] })));
    const api = await probe.openApi(`${base}/f.json`);
    const before = otherSeen.length;
    const { widget } = shownForm(api, 'GET /keys');
    for (const name of ['appid', 'X-Own']) {
      await widget.submit({ who: 'x', [name]: 'cross-form-secret-1' });
      expect(widget.state.answer.error).toMatch(new RegExp(`would send .*${name}`));
      expect(widget.state.answer.error).not.toContain('cross-form-secret');
    }
    expect(otherSeen).toHaveLength(before);
    await expect(api.call('GET /keys', { query: { who: 'x', appid: 'abc' } })).rejects.toThrow(
      'would send',
    );
  });

  test('form() itself throws for an unknown operation', async () => {
    const api = await formApi();
    expect(() => api.form('GET /nothing')).toThrow('the description has no');
  });
});

describe('a form keeps what is typed, and every credential, out of what is saved', () => {
  afterAll(() => vi.unstubAllGlobals());

  test('for each way in', async () => {
    const module = await anew();
    const secrets = {
      typedHeader: fresh(),
      typedKey: fresh(),
      typedToken: fresh(),
      typedPass: fresh(),
      typedPassword: fresh(),
      typedAuth: fresh(),
      typedBasic: fresh(),
      givenToken: fresh(),
      givenQuery: fresh(),
      givenHeader: fresh(),
      givenBody: fresh(),
      clientHeader: fresh(),
      clientOwn: fresh(),
    };
    const api = await module.openApi(formSpec(), {
      base,
      headers: { Authorization: `Bearer ${secrets.clientHeader}`, 'X-Own': secrets.clientOwn },
    });
    const out: string[] = [];
    const widgets = fakeWidgets();
    const take = (form: probe.Form) => {
      const shown = display(form);
      out.push(JSON.stringify(shown), nodeInspect(form), JSON.stringify(form));
      return widgets.made.at(-1)!;
    };

    const given = api.form(POST, {
      path: { kind: 'a', token: secrets.givenToken },
      query: { q: `see ?api_key=${secrets.givenQuery}`, n: 1 },
      headers: { 'X-Api-Token': secrets.givenHeader },
      body: { password: secrets.givenBody },
    });
    const first = take(given);
    await first.submit();
    out.push(
      ...first.out,
      nodeInspect(given),
      JSON.stringify(given),
      JSON.stringify(display(given)),
    );

    // The server says back all it got.
    const typed = api.form(POST);
    const second = take(typed);
    await second.submit(
      {
        kind: 'a',
        token: secrets.typedToken,
        n: '1',
        'X-Api-Token': secrets.typedHeader,
        Authorization: secrets.typedAuth,
      },
      `{"password": "${secrets.typedPassword}"}`,
    );
    expect(second.state.answer.html).toContain('200 OK');
    out.push(...second.out, nodeInspect(typed), JSON.stringify(typed));
    out.push(nodeInspect(typed.reply), JSON.stringify(typed.reply), both(typed.reply));
    out.push(both(module.inspect(typed.reply, /./)), JSON.stringify(display(typed)));

    const keys = api.form('GET /keys');
    const third = take(keys);
    await third.submit({ who: secrets.typedKey, appid: `${secrets.typedKey}b` });
    expect(third.state.answer.html).toContain('200 OK');
    const basic = api.form('GET /basic');
    const fourth = take(basic);
    await fourth.submit({ Authorization: `ada:${secrets.typedBasic}` });
    expect(fourth.state.answer.html).toContain('200 OK');
    out.push(...third.out, ...fourth.out, JSON.stringify(display(basic)));

    // An error that quotes what was typed.
    const spy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
      throw new Error(`refused ${String(url)} ${JSON.stringify(init?.headers)}`);
    });
    await third.submit({ who: secrets.typedPass, appid: `${secrets.typedPass}b` });
    expect(third.state.answer.error).toContain('refused');
    out.push(...third.out);
    spy.mockRestore();

    const all = out.join('\n');
    for (const [name, secret] of Object.entries(secrets)) {
      expect(all, name).not.toContain(secret);
    }
    const basicSent = Buffer.from(`ada:${secrets.typedBasic}`).toString('base64');
    expect(all).not.toContain(basicSent);
  });

  test('learns from all the options before any field is shown', async () => {
    const module = await anew();
    const [body, header, query, path] = [fresh(), fresh(), fresh(), fresh()];
    const api = await module.openApi(formSpec(), { base });
    const { made } = fakeWidgets();
    const form = api.form(POST, {
      path: { kind: 'a', token: path },
      // Each repeats a secret from elsewhere, under a name that says nothing.
      query: { n: body, many: [header], on: path, extra: { token: query } },
      headers: { 'X-Api-Token': header, 'X-Trace': query },
      body: { password: body },
    });
    const out = JSON.stringify([display(form), made[0]!.out]);
    for (const secret of [body, header, query, path]) expect(out).not.toContain(secret);
  });

  test('hides what only its name or its text gives away', async () => {
    const module = await anew();
    const words = [word(), word()];
    const api = await module.openApi(formSpec(), { base });
    const { made } = fakeWidgets();
    const form = api.form(POST, {
      query: {
        q: `https://h.example/?api_key=${words[0]!.slice(0, 5)}`,
        filter: { password: 'pw' },
        deep: { list: [{ client_secret: 'cs' }] },
      },
      body: `{"password": "${words[1]!.slice(0, 5)}"}`,
    });
    display(form);
    const by = Object.fromEntries(made[0]!.state.fields.map(f => [f.name, f]));
    for (const name of ['q', 'filter', 'deep']) {
      expect(by[name], name).toMatchObject({ value: '', set: true });
    }
    expect(made[0]!.state.body).toMatchObject({ value: '', set: true });
    expect(JSON.stringify(made[0]!.out)).not.toContain(words[1]!.slice(0, 5));
  });

  test('never shows a short credential, or a body only its form of text gives away', async () => {
    const module = await anew();
    const api = await module.openApi(formSpec(), { base });
    const { made } = fakeWidgets();
    display(api.form('GET /keys', { query: { appid: 'x1' } }));
    expect(made[0]!.state.fields[1]).toMatchObject({ name: 'appid', value: '', set: true });
    display(api.form('POST /text', { body: 'password=two words' }));
    expect(made[1]!.state.body).toMatchObject({ value: '', set: true, hint: '' });
  });

  test('remembers a word typed as an apiKey under a weak name', async () => {
    const module = await anew();
    const scheme = { type: 'apiKey', in: 'query', name: 'code' };
    const api = await module.openApi(
      {
        openapi: '3.1.0',
        components: { securitySchemes: { code: scheme } },
        security: [{ code: [] }],
        paths: { '/a': { get: { responses: {} } } },
      },
      { base },
    );
    const { form, widget } = shownForm(api, 'GET /a');
    const secret = word();
    await widget.submit({ code: secret });
    expect(seen.at(-1)!.url).toContain(secret);
    expect(JSON.stringify(widget.out) + both(form.reply)).not.toContain(secret);
  });

  test('not even a typed value that is no credential, in the state’s fields', async () => {
    const api = await formApi();
    const { widget } = shownForm(api, POST);
    await widget.submit({ ...AT, q: 'plain-words-typed' });
    const { answer: _, ...rest } = widget.state;
    expect(JSON.stringify(rest)).not.toContain('plain-words-typed');
  });
});

describe('the form’s view', () => {
  interface Model {
    get(key: string): unknown;
    on(event: string, fn: () => void): void;
    off(event: string, fn: () => void): void;
    send(content: unknown): void;
  }
  type View = { render(args: { model: Model; el: unknown }): () => void };

  async function rendered(op: string, options?: probe.CallOptions, last?: object) {
    // jsdom has no types here, and the test needs few of them.
    const name = 'jsdom';
    const { JSDOM } = (await import(/* @vite-ignore */ name)) as {
      JSDOM: new (html: string) => { window: Window & typeof globalThis };
    };
    const api = await formApi();
    const { widget } = shownForm(api, op, options);
    if (last) widget.set('answer', last);
    vi.unstubAllGlobals();
    const url = `data:text/javascript;charset=utf-8,${encodeURIComponent(widget.esm)}`;
    const { default: view } = (await import(/* @vite-ignore */ url)) as { default: View };
    const { window } = new JSDOM('<div id="el"></div>');
    const el = window.document.getElementById('el')!;
    const listeners = new Set<() => void>();
    const sent: { type: string; seen: number; values: string[]; body: string }[] = [];
    const model: Model = {
      get: key => widget.get(key),
      on: (_, fn) => void listeners.add(fn),
      off: (_, fn) => void listeners.delete(fn),
      send: content => void sent.push(content as (typeof sent)[number]),
    };
    const cleanup = view.render({ model, el });
    const answer = (value: object) => {
      widget.set('answer', value);
      listeners.forEach(fn => fn());
    };
    const $ = <E extends Element = HTMLInputElement>(selector: string) =>
      el.querySelector(selector) as unknown as E;
    const field = (label: string) => {
      const found = [...el.querySelectorAll('label')].find(l => l.textContent === label)!;
      expect(found, label).toBeDefined();
      return window.document.getElementById(found.htmlFor) as HTMLInputElement;
    };
    // Enter in an input, as JupyterLab stops the browser's own submit.
    const submit = () => {
      const enter = new window.KeyboardEvent('keydown', {
        key: 'Enter',
        bubbles: true,
        cancelable: true,
      });
      $('input').dispatchEvent(enter);
      expect(enter.defaultPrevented).toBe(true);
    };
    return { el, window, sent, listeners, answer, cleanup, $, field, submit };
  }

  afterAll(() => vi.useRealTimers());

  test('shows the last answer when it is first drawn', async () => {
    const view = await rendered('GET /open', undefined, {
      count: 1,
      html: '<b class="ok">200</b>',
    });
    expect(view.$('b').textContent).toBe('200');
    expect(view.el.textContent).toContain('Answer: 200');
  });

  test('has a labelled control for each field, and the body', async () => {
    const view = await rendered(POST, { path: { token: 'hidden-token-1' }, query: { q: 'hi' } });
    expect(view.field('kind *').tagName).toBe('SELECT');
    expect([...view.field('kind *').querySelectorAll('option')].map(o => o.value)).toEqual([
      '',
      'a',
      'b',
    ]);
    expect(view.field('token *').type).toBe('password');
    expect(view.field('token *').getAttribute('autocomplete')).toBe('off');
    expect(view.field('token *').placeholder).toBe('set in the notebook');
    expect(view.field('token *').required).toBe(false);
    expect(view.field('n *').required).toBe(true);
    expect(view.field('q')).toMatchObject({ type: 'text', value: 'hi', placeholder: 'string' });
    expect(view.field('Authorization').type).toBe('password');
    expect(view.field('Body (application/json)').tagName).toBe('TEXTAREA');
    expect(view.$('[aria-live="polite"]')).not.toBeNull();
    expect(view.$('[data-lm-suppress-shortcuts]')).not.toBeNull();
  });

  test('sends what is typed in a message, once until the answer', async () => {
    const view = await rendered(POST);
    view.submit();
    // The browser holds back a form with an empty required field.
    expect(view.sent).toEqual([]);
    view.field('kind *').value = 'b';
    view.field('token *').value = 'tok';
    view.field('n *').value = '2';
    view.field('Body (application/json)').value = '{}';
    view.submit();
    view.submit();
    expect(view.sent).toHaveLength(1);
    expect(view.sent[0]).toMatchObject({ type: 'send', seen: 0, body: '{}' });
    expect(view.sent[0]!.values.slice(0, 2)).toEqual(['b', 'tok']);
    const button = view.$<HTMLButtonElement>('button');
    expect([button.disabled, button.textContent]).toEqual([true, 'Sending…']);
    view.answer({ count: 1, html: '<div class="gm-probe"><span class="ok">200 OK</span></div>' });
    expect([button.disabled, button.textContent]).toEqual([false, 'Send']);
    expect(view.$('[aria-live]').textContent).toBe('Answer: 200 OK');
    expect(view.el.querySelector('.gm-probe')).not.toBeNull();
    // Typed values stay.
    expect(view.field('token *').value).toBe('tok');
    view.submit();
    expect(view.sent[1]!.seen).toBe(1);
    view.answer({ count: 2, error: '<b>not html</b>' });
    expect(view.$('[aria-live]').textContent).toBe('<b>not html</b>');
    expect(view.el.querySelector('b')).toBeNull();
    expect(view.el.querySelector('.gm-probe')).toBeNull();
  });

  test('says after 10 s that the kernel may be busy, and cleans up', async () => {
    const view = await rendered('GET /basic');
    vi.useFakeTimers();
    view.submit();
    const button = view.$<HTMLButtonElement>('button');
    vi.advanceTimersByTime(9999);
    expect(button.disabled).toBe(true);
    vi.advanceTimersByTime(1);
    expect(button.disabled).toBe(false);
    expect(view.$('[aria-live]').textContent).toContain('busy or stopped');
    view.submit();
    view.cleanup();
    expect(view.listeners.size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
    vi.useRealTimers();
  });
});

/* ------------------------------------- names a description gives its keys */

const keyed = () => ({
  openapi: '3.1.0',
  components: {
    securitySchemes: {
      header: { type: 'apiKey', in: 'header', name: 'X-Key' },
      query: { $ref: '#/components/securitySchemes/referred' },
      referred: { type: 'apiKey', in: 'query', name: 'appid' },
      agent: { type: 'apiKey', in: 'header', name: 'User-Agent' },
    },
  },
  security: [{ header: [], query: [] }],
  paths: { '/short': { get: { responses: {} } } },
});

/** Every way a reply shows. */
const ways = (module: typeof probe, res: probe.Reply) =>
  [
    both(res),
    res.as('curl'),
    res.as('python'),
    res.as('fetch'),
    JSON.stringify(res),
    nodeInspect(res),
    both(module.inspect(res, /./)),
  ].join('\n');

describe('a key that the description names', () => {
  afterAll(() => {
    vi.unstubAllGlobals();
    routes.delete('/short');
  });
  const answer = () => routes.set('/short', (_, res) => json(res, { appid: 'field-value' }));
  const noKeys = (out: string) => {
    expect(out).not.toContain('ab12');
    expect(out).not.toContain('demo');
    expect(out).toContain('••••');
  };

  test('is hidden, short as it is, in fetch after openApi', async () => {
    answer();
    const module = await anew();
    const url = `${base}/short?appid=demo`;
    const init = { headers: { x_key: 'ab12', 'User-Agent': 'agent-shown' } };
    // Not named yet: both show, and what was found of this text is not kept.
    expect(both(await module.fetch(url, init))).toContain('appid=demo');
    await module.openApi(keyed(), { base });
    const res = await module.fetch(url, init);
    expect(seen.at(-1)!.url).toBe('/short?appid=demo');
    noKeys(ways(module, res));
    expect(both(res)).toContain('agent-shown');
    // A field of an answer is not a header or a parameter.
    expect(both(res)).toContain('field-value');
  });

  test('is remembered from the client, before any call', async () => {
    const module = await anew();
    await module.openApi(keyed(), {
      base: `${base}?appid=greywolf`,
      headers: { 'x-key': 'bluewhale' },
    });
    const said = both(module.inspect({ a: 'saw bluewhale and greywolf' }, /saw/));
    expect(said).toContain('saw');
    expect(said).not.toContain('bluewhale');
    expect(said).not.toContain('greywolf');
  });

  test('is hidden in call and cases, from the client too', async () => {
    answer();
    const module = await anew();
    const api = await module.openApi(keyed(), {
      base: `${base}?appid=demo`,
      headers: { 'x-key': 'ab12' },
    });
    const called = await api.call('GET /short');
    const given = await api.call('GET /short', {
      query: { appid: 'demo' },
      headers: { 'X-Key': 'ab12' },
    });
    const cases = await api.cases('GET /short', {
      one: { query: { appid: 'demo' }, headers: { 'X-Key': 'ab12' } },
    });
    noKeys([ways(module, called), ways(module, given), text(api)].join('\n'));
    noKeys([both(cases), JSON.stringify(cases), nodeInspect(cases)].join('\n'));
  });

  test('is hidden in a form, typed and given', async () => {
    answer();
    const module = await anew();
    const api = await module.openApi(keyed(), { base });
    const typed = shownForm(api, 'GET /short');
    expect(typed.widget.state.fields.map(f => [f.name, f.secret])).toEqual([
      ['X-Key', true],
      ['appid', true],
    ]);
    await typed.widget.submit({ 'X-Key': 'ab12', appid: 'demo' });
    expect(seen.at(-1)!.url).toBe('/short?appid=demo');
    const given = shownForm(api, 'GET /short', {
      query: { appid: 'demo' },
      headers: { 'X-Key': 'ab12' },
    });
    await given.widget.submit();
    expect(seen.at(-1)!.headers['x-key']).toBe('ab12');
    for (const { form, widget } of [typed, given]) {
      noKeys(
        [
          ...widget.out,
          JSON.stringify(widget.state),
          JSON.stringify(display(form)),
          ways(module, form.reply!),
          nodeInspect(form),
        ].join('\n'),
      );
    }
  });
});

/* ------------------------------------------------- what a form sends, more */

const bodies = (extra: object = {}) => {
  const body = (...types: string[]) => ({
    post: {
      requestBody: { content: Object.fromEntries(types.map(t => [t, {}])) },
      responses: {},
    },
  });
  const form = 'application/x-www-form-urlencoded';
  return {
    openapi: '3.1.0',
    paths: {
      '/form': body(form),
      '/either': body('application/json', form),
      '/parts': body('multipart/form-data'),
      '/json': body('application/json'),
      '/star': body('*/*'),
      '/suffix': body('application/*+json'),
    },
    ...extra,
  };
};
const bodiesApi = (headers?: Record<string, string>) =>
  probe.openApi(bodies(), { base, ...(headers ? { headers } : {}) });
const sentType2 = () => seen.at(-1)!.headers['content-type'];

describe('a form’s body', () => {
  afterAll(() => vi.unstubAllGlobals());

  test.each([
    ['a Blob', () => new Blob(['file-text'])],
    ['a File', () => new File(['file-text'], 'a.txt')],
    ['bytes', () => new TextEncoder().encode('file-text')],
    ['a stream', () => new Blob(['file-text']).stream()],
  ])('with %s inside is set in the notebook', async (_, file) => {
    const api = await bodiesApi();
    const { form, widget } = shownForm(api, 'POST /parts', { body: { deep: [{ file: file() }] } });
    expect(widget.state.body).toMatchObject({ value: '', set: true });
    expect(widget.state.body!.hint).toContain("can't be shown as text");
    expect(display(form)['text/plain']).toContain("can't be shown as text");
  });

  test('sends a file given in the notebook as it is', async () => {
    const api = await bodiesApi();
    const { widget } = shownForm(api, 'POST /parts', { body: { file: new Blob(['file-text']) } });
    await widget.submit();
    expect(seen.at(-1)!.body).toContain('file-text');
  });

  test.each([
    ['URLSearchParams', () => new URLSearchParams('a=1&b=x+y&a=2')],
    ['a form text', () => 'a=1&b=x+y&a=2'],
  ])('shows %s as an object, and sends it as a form', async (_, start) => {
    for (const op of ['POST /form', 'POST /either']) {
      const api = await bodiesApi();
      const { widget } = shownForm(api, op, { body: start() });
      expect(widget.state.body).toMatchObject({ mode: 'form', set: false });
      expect(JSON.parse(widget.state.body!.value)).toEqual({ a: ['1', '2'], b: 'x y' });
      await widget.submit();
      expect(seen.at(-1)!.body).toBe('a=1&b=x+y&a=2');
      expect(sentType2()).toContain('application/x-www-form-urlencoded');
      await widget.submit({}, '{"a": ["1", "2"], "b": "z"}');
      expect(seen.at(-1)!.body).toBe('a=1&a=2&b=z');
      expect(sentType2()).toContain('application/x-www-form-urlencoded');
    }
  });

  test('masks a secret of a form text, and sends it as a form', async () => {
    const module = await anew();
    const [password, inside] = [fresh(), fresh()];
    const api = await module.openApi(bodies(), { base });
    const text = `password=${password}&f=${encodeURIComponent(`{"token":"${inside}"}`)}`;
    const { form, widget } = shownForm(api, 'POST /form', { body: text });
    expect(widget.state.body).toMatchObject({ value: '', set: true });
    expect(widget.state.body!.hint).toContain('••••');
    const out = JSON.stringify([widget.out, display(form)]);
    expect(out).not.toContain(password);
    expect(out).not.toContain(inside);
    await widget.submit();
    expect(new URLSearchParams(seen.at(-1)!.body).get('password')).toBe(password);
    expect(sentType2()).toContain('application/x-www-form-urlencoded');
  });

  test.each([
    ['options', { headers: { 'content-type': 'application/x-www-form-urlencoded' } }, undefined],
    ['the client', {}, { 'Content-Type': 'application/x-www-form-urlencoded' }],
  ])('is read by a content type given by %s', async (_, options, client) => {
    const api = await bodiesApi(client);
    const { widget } = shownForm(api, 'POST /json', options);
    expect(widget.state.body).toMatchObject({
      mode: 'form',
      type: 'application/x-www-form-urlencoded',
    });
    await widget.submit({}, '{"a": "1 2"}');
    expect(seen.at(-1)!.body).toBe('a=1+2');
  });

  test('follows a JSON or text content type over the listed ones', async () => {
    const api = await bodiesApi();
    const mode = (type: string) =>
      shownForm(api, 'POST /form', { headers: { 'content-type': type } }).widget.state.body!.mode;
    expect(mode('application/vnd.x+json')).toBe('json');
    expect(mode('text/csv')).toBe('text');
    expect(mode('multipart/form-data')).toBe('form');
    expect(mode('image/png')).toBe('binary');
  });

  test('for */* goes as JSON when it is an object or a list', async () => {
    const api = await bodiesApi();
    const { widget } = shownForm(api, 'POST /star');
    for (const body of ['{"a": 1}', '[1]']) {
      await widget.submit({}, body);
      expect(sentType2()).toBe('application/json');
      expect(seen.at(-1)!.body).toBe(body);
    }
    for (const body of ['5', 'plain', '{"a":']) {
      await widget.submit({}, body);
      expect(sentType2()).toContain('text/plain');
    }
  });

  test('for *+json goes as application/json', async () => {
    const api = await bodiesApi();
    const { widget } = shownForm(api, 'POST /suffix');
    await widget.submit({}, '{"a": 1}');
    expect(sentType2()).toBe('application/json');
  });

  test('keeps its line ends when unchanged', async () => {
    const api = await bodiesApi();
    const { widget } = shownForm(api, 'POST /star', { body: 'one\r\ntwo' });
    // As a text area gives it back.
    await widget.submit({}, 'one\ntwo');
    expect(seen.at(-1)!.body).toBe('one\r\ntwo');
  });

  test.each(['12345678901234567890', '0.1000000000000000000001', '1e400', '1e-400'])(
    'refuses %s in a form, which would change it',
    async number => {
      const api = await bodiesApi();
      for (const op of ['POST /form', 'POST /parts']) {
        const { widget } = shownForm(api, op);
        const before = seen.length;
        await widget.submit({}, `{"a": [${number}]}`);
        expect(widget.state.answer.error).toContain('write it as a text');
        expect(seen).toHaveLength(before);
      }
    },
  );

  test('takes numbers that keep their value, and any written as text', async () => {
    const api = await bodiesApi();
    const { widget } = shownForm(api, 'POST /form');
    await widget.submit(
      {},
      '{"a": [1.50, -0, 1e3, 0.1, 100, 9007199254740991], "b": "12345678901234567890 \\" 1e400"}',
    );
    expect(widget.state.answer.error).toBeUndefined();
    expect(new URLSearchParams(seen.at(-1)!.body).getAll('a')).toEqual([
      '1.5',
      '0',
      '1000',
      '0.1',
      '100',
      '9007199254740991',
    ]);
  });
});

/* ---------------------------------------------------- a form’s fields, more */

const fieldsSpec = () => ({
  openapi: '3.1.0',
  components: {
    securitySchemes: {
      pass: { type: 'http', scheme: 'basic' },
      token: { type: 'http', scheme: 'bearer' },
    },
    schemas: { Unit: { enum: ['us', 'si'] } },
  },
  paths: {
    '/n': {
      get: {
        parameters: [
          {
            name: 'count',
            in: 'query',
            schema: { anyOf: [{ type: 'integer' }, { type: 'null' }] },
          },
          {
            name: 'unit',
            in: 'query',
            schema: { oneOf: [{ type: 'null' }, { $ref: '#/components/schemas/Unit' }] },
          },
          {
            name: 'list',
            in: 'query',
            schema: { anyOf: [{ type: 'array', items: { type: 'string' } }, { type: 'null' }] },
          },
          {
            name: 'kinds',
            in: 'query',
            description: 'Which kinds',
            schema: {
              type: 'array',
              items: {
                anyOf: [{ enum: ['land', 'sea', null, 'x'.repeat(300)] }, { type: 'null' }],
              },
            },
          },
          { name: 'sort', in: 'query', schema: { enum: ['up', null, 'down'] } },
          { name: 'filter', in: 'query', schema: { type: 'object' } },
          { name: 'X-Ids', in: 'header', schema: { type: 'array' } },
          { name: 'X-Meta', in: 'header', schema: { type: 'object' } },
        ],
        responses: {},
      },
    },
    '/both': { get: { security: [{ pass: [] }, { token: [] }], responses: {} } },
    '/basic': { get: { security: [{ pass: [] }], responses: {} } },
    '/t/{id}': { get: { responses: {} } },
  },
});
const fieldsApi = () => probe.openApi(fieldsSpec(), { base });

describe('a form’s fields', () => {
  afterAll(() => vi.unstubAllGlobals());

  test('take a schema that may be null as the schema', async () => {
    const api = await fieldsApi();
    const { widget } = shownForm(api, 'GET /n');
    const by = Object.fromEntries(widget.state.fields.map(f => [f.name, f]));
    expect(by.count!.type).toBe('integer');
    expect(by.unit).toMatchObject({ type: 'string', choices: ['us', 'si'] });
    expect(by.list!.type).toBe('array of string');
    await widget.submit({ list: 'a, b' });
    expect(seen.at(-1)!.url).toBe('/n?list=a&list=b');
    expect(text(api.describe('GET /n'))).toContain('us, si');
  });

  test('name the choices for the items of a list', async () => {
    const api = await fieldsApi();
    const { form, widget } = shownForm(api, 'GET /n');
    const kinds = widget.state.fields.find(f => f.name === 'kinds')!;
    expect(kinds.choices).toBeUndefined();
    expect(kinds.about).toMatch(/^Which kinds · Items: land, sea, x+… \(\d+ characters\)$/);
    expect(kinds.about.length).toBeLessThan(250);
    expect(display(form)['text/plain']).toMatch(
      /kinds \| query \| array of [^|]*\| {2}\| land, sea/,
    );
  });

  test('leave null out of the choices', async () => {
    const api = await fieldsApi();
    const { widget } = shownForm(api, 'GET /n');
    expect(widget.state.fields.find(f => f.name === 'sort')!.choices).toEqual(['up', 'down']);
  });

  test('keep a starting value that is not among the choices', async () => {
    const api = await fieldsApi();
    const { widget } = shownForm(api, 'GET /n', { query: { sort: 'odd' } });
    expect(widget.state.fields.find(f => f.name === 'sort')!.choices).toEqual([
      'up',
      'down',
      'odd',
    ]);
  });

  test('send lists and JSON in headers as text', async () => {
    const api = await fieldsApi();
    const { widget } = shownForm(api, 'GET /n');
    await widget.submit({ 'X-Ids': ' 1, 2 ', 'X-Meta': '{"id": 12345678901234567890}' });
    expect(seen.at(-1)!.headers['x-ids']).toBe('1,2');
    expect(seen.at(-1)!.headers['x-meta']).toBe('{"id": 12345678901234567890}');
  });

  test('refuse a number an object parameter would change', async () => {
    const api = await fieldsApi();
    const { widget } = shownForm(api, 'GET /n');
    const before = seen.length;
    await widget.submit({ filter: '{"id": 12345678901234567890}' });
    expect(widget.state.answer.error).toContain('query.filter has a number');
    expect(widget.state.answer.error).not.toContain('12345');
    expect(seen).toHaveLength(before);
  });

  test('take a token over a password for the one header', async () => {
    const api = await fieldsApi();
    const { widget } = shownForm(api, 'GET /both');
    expect(widget.state.fields.map(f => f.type)).toEqual(['token']);
    await widget.submit({ Authorization: 'abcdef123456 ' });
    expect(seen.at(-1)!.headers.authorization).toBe('Bearer abcdef123456');
    await widget.submit({ Authorization: '  Token abc ' });
    expect(seen.at(-1)!.headers.authorization).toBe('Token abc');
  });

  test('keep a typed Basic header', async () => {
    const api = await fieldsApi();
    const { widget } = shownForm(api, 'GET /basic');
    await widget.submit({ Authorization: 'Basic YWRhOnB3' });
    expect(seen.at(-1)!.headers.authorization).toBe('Basic YWRhOnB3');
  });

  test('have the path’s fields when the description leaves them out', async () => {
    const api = await fieldsApi();
    const { widget } = shownForm(api, 'GET /t/{id}');
    expect(widget.state.fields).toMatchObject([{ name: 'id', in: 'path', required: true }]);
    await widget.submit({ id: '7' });
    expect(seen.at(-1)!.url).toBe('/t/7');
  });
});

/* ------------------------------------------------------- fix round 2 */

/** An API that names `header` and `query` as keys, with its server elsewhere. */
const named = (header: string, query: string, server = otherBase) => ({
  openapi: '3.1.0',
  servers: [{ url: server }],
  components: {
    securitySchemes: {
      header: { type: 'apiKey', in: 'header', name: header },
      query: { type: 'apiKey', in: 'query', name: query },
    },
  },
  paths: { '/r': { get: { responses: {} }, post: { requestBody: { content: {} } } } },
});

describe('the names a description adds, and where a call may go', () => {
  beforeAll(() => void routes.set('/r', (_, res) => json(res, {})));
  afterAll(() => routes.delete('/desc.json'));

  test('do not change what a second openApi sends for the description', async () => {
    routes.set('/desc.json', (_, res) => json(res, named('X-Key', 'appid', base)));
    const module = await anew();
    const sent = [];
    for (let i = 0; i < 2; i++) {
      await module.openApi(`${base}/desc.json`, {
        headers: { 'X-Key': 'ab12', Authorization: 'Bearer not-for-it' },
      });
      sent.push([seen.at(-1)!.headers['x-key'], seen.at(-1)!.headers.authorization]);
    }
    expect(sent).toEqual([
      ['ab12', undefined],
      ['ab12', undefined],
    ]);
  });

  test('a path with many open braces is read quickly', async () => {
    const path = `/r${'{'.repeat(100_000)}`;
    const operation = { get: { responses: {} } };
    const api = await probe.openApi({ ...named('X-Key', 'appid'), paths: { [path]: operation } });
    const spent = cpuClock();
    shownForm(api, `GET ${path}`);
    await api.call(`GET ${path}`).catch(() => {});
    expect(spent()).toBeLessThan(1000);
  });

  test('of another Api hide, but refuse nothing', async () => {
    const module = await anew();
    const first = await module.openApi(named('X-Key', 'appid'));
    const second = await module.openApi(named('X-Other', 'other'));
    const calls = [
      () => second.call('GET /r', { headers: { 'X-Key': 'ab12' } }),
      () => second.call('GET /r', { query: { appid: 'ab12' } }),
      () => second.call('GET /r', { query: { q: { appid: 'ab12' } } }),
      () => second.call('POST /r', { body: { appid: 'ab12' } }),
      () => second.call('POST /r', { body: 'appid=ab12' }),
      () => second.call('POST /r', { body: `see ${base}/x?appid=ab12` }),
    ];
    for (const call of calls) {
      const res = await call();
      expect(`${both(res)}${res.as('curl')}`).not.toContain('ab12');
    }
    const before = otherSeen.length;
    const refused = [
      () => first.call('GET /r', { headers: { 'X-Key': 'ab12' } }),
      () => first.call('GET /r', { query: { appid: 'ab12' } }),
      () => first.call('POST /r', { body: { appid: 'ab12' } }),
      () => first.call('POST /r', { body: `see ${base}/x?appid=ab12` }),
      () => second.call('GET /r', { headers: { 'X-Other': 'ab12' } }),
      () => second.call('GET /r', { headers: { Authorization: 'Bearer ab12' } }),
      () => second.call('GET /r', { query: { token: 'ab12' } }),
    ];
    for (const call of refused) await expect(call()).rejects.toThrow('another origin');
    expect(otherSeen).toHaveLength(before);
  });

  test('of another Api are not refused in a form body', async () => {
    const module = await anew();
    const form = (names: ReturnType<typeof named>) => {
      const content = { 'application/x-www-form-urlencoded': {} };
      return { ...names, paths: { '/r': { post: { requestBody: { content }, responses: {} } } } };
    };
    const first = await module.openApi(form(named('X-Key', 'appid')));
    const second = await module.openApi(form(named('X-Other', 'other')));
    const res = await second.call('POST /r', { body: { appid: 'ab12' } });
    expect(otherSeen.at(-1)!.body).toBe('appid=ab12');
    expect(`${both(res)}${res.as('curl')}`).not.toContain('ab12');
    const before = otherSeen.length;
    await expect(first.call('POST /r', { body: { appid: 'ab12' } })).rejects.toThrow(
      'a secret body field',
    );
    expect(otherSeen).toHaveLength(before);
  });

  test('are read afresh by a text already looked at', async () => {
    const module = await anew();
    const url = 'https://h.example/?appid=demo';
    const plain = { openapi: '3.1.0', servers: [{ url }], paths: {} };
    expect((await module.openApi(plain)).base).toBe(url);
    const api = await module.openApi({ ...named('X-Key', 'appid'), info: { title: url } });
    expect(api.title).not.toContain('demo');
  });
});

const r2Spec = () => {
  const object = { type: 'object', properties: { id: { type: 'integer' } } };
  const list = (items: object) => ({ type: 'array', items });
  const query = (name: string, schema: object) => ({ name, in: 'query', schema });
  const content = { 'application/json': { schema: {} } };
  return {
    openapi: '3.1.0',
    paths: {
      '/u': {
        get: {
          parameters: [
            query('both', { type: ['string', 'array'], items: { enum: ['a'] } }),
            query('either', { type: ['object', 'string'], properties: {} }),
            query('maybe', { type: ['boolean', 'string'] }),
            query('yes', { type: ['boolean', 'null'] }),
            query('ids', { type: ['array', 'null'], items: { type: 'string' } }),
            query('things', list(object)),
            query('words', list({ type: 'string' })),
            { name: 'deep', in: 'query', content },
            { name: 'X-Deep', in: 'header', content },
            { name: 'X-Ids', in: 'header', schema: list({ type: 'string' }) },
          ],
          responses: {},
        },
      },
      '/p': {
        get: {
          parameters: ['__proto__', 'constructor'].map(name => query(name, { type: 'string' })),
          responses: {},
        },
      },
      '/json': { post: { requestBody: { content: { 'application/json': {} } } } },
      '/csv': { post: { requestBody: { content: { 'text/csv': {} } } } },
      '/star': { post: { requestBody: { content: { '*/*': {} } } } },
    },
  };
};
const r2Api = () => probe.openApi(r2Spec(), { base });
const lastQuery = () => new URL(seen.at(-1)!.url, base).searchParams;

describe('a form, fix round 2', () => {
  afterAll(() => vi.unstubAllGlobals());

  test.each([
    ['POST /json', '{"a": 1}', {}, 'application/json'],
    ['POST /json', '{"password": "kept-back-1"}', { set: true }, 'application/json'],
    ['POST /csv', 'a,b', {}, 'text/csv'],
    ['POST /csv', 'password=kept-back-2', { set: true }, 'text/csv'],
    ['POST /star', '[1]', {}, 'application/json'],
  ])('gives %s with the starting text %s its type', async (op, body, state, type) => {
    const api = await r2Api();
    const { widget } = shownForm(api, op, { body });
    expect(widget.state.body).toMatchObject(state);
    await widget.submit();
    expect(seen.at(-1)!.body).toBe(body);
    expect(sentType2()).toBe(type);
  });

  test('takes a union of types as text', async () => {
    const api = await r2Api();
    const { widget } = shownForm(api, 'GET /u');
    const by = Object.fromEntries(widget.state.fields.map(f => [f.name, f]));
    expect(by.maybe!.choices).toBeUndefined();
    expect(by.yes!.choices).toEqual(['true', 'false']);
    expect(by.both!.about).toBe('');
    await widget.submit({ both: 'a,b', either: 'plain', ids: 'a,b' });
    expect(widget.state.answer.error).toBeUndefined();
    expect(lastQuery().getAll('both')).toEqual(['a,b']);
    expect(lastQuery().get('either')).toBe('plain');
    expect(lastQuery().getAll('ids')).toEqual(['a', 'b']);
  });

  test.each([
    ['words', ['a,b', 'c']],
    ['words', [['a'], 'c']],
    ['words', [{ a: 1 }]],
    ['words', 'a,b'],
    ['things', [{ id: 1 }, { id: 2 }]],
  ])('shows %s starting as %j as JSON, and reads it so', async (name, start) => {
    const api = await r2Api();
    const { widget } = shownForm(api, 'GET /u', { query: { [name]: start } });
    const field = widget.state.fields.find(f => f.name === name)!;
    expect(field.value).toBe(JSON.stringify(start));
    await widget.submit();
    const unedited = lastQuery().getAll(name);
    await api.call('GET /u', { query: { [name]: start } });
    expect(unedited).toEqual(lastQuery().getAll(name));
    await widget.submit({ [name]: '["x,y", "z"]' });
    expect(lastQuery().getAll(name)).toEqual(['x,y', 'z']);
  });

  test('takes a list of objects as JSON from the start, other lists with commas', async () => {
    const api = await r2Api();
    const { widget } = shownForm(api, 'GET /u', { query: { words: ['a', 'b'] } });
    expect(widget.state.fields.find(f => f.name === 'words')!.value).toBe('a,b');
    await widget.submit({ things: '[{"id": 3}]', words: 'c, d', 'X-Ids': 'e, f' });
    expect(lastQuery().getAll('things')).toEqual(['{"id":3}']);
    expect(lastQuery().getAll('words')).toEqual(['c', 'd']);
    expect(seen.at(-1)!.headers['x-ids']).toBe('e,f');
  });

  test.each([
    ['abc', '"abc"'],
    [['a', 'b'], '["a","b"]'],
    [{ a: 1 }, '{"a":1}'],
    [5, '5'],
  ])('shows the JSON parameter’s start %j as JSON text', async (start, shownAs) => {
    const api = await r2Api();
    const { widget } = shownForm(api, 'GET /u', {
      query: { deep: start },
      headers: { 'X-Deep': '{"b": 1}' },
    });
    const by = Object.fromEntries(widget.state.fields.map(f => [f.name, f.value]));
    expect(by.deep).toBe(shownAs);
    // A header is its own text.
    expect(by['X-Deep']).toBe('{"b": 1}');
    // Changed in its spelling only, so that it is read.
    await widget.submit({ deep: ` ${shownAs}` });
    expect(lastQuery().get('deep')).toBe(shownAs);
    expect(seen.at(-1)!.headers['x-deep']).toBe('{"b": 1}');
  });

  test('has fields for parameters named as what every object has', async () => {
    const api = await r2Api();
    const { widget } = shownForm(api, 'GET /p', { query: {} });
    expect(widget.state.fields.map(f => [f.name, f.value, f.set])).toEqual([
      ['__proto__', '', false],
      ['constructor', '', false],
    ]);
    await widget.submit();
    expect(seen.at(-1)!.url).toBe('/p');
    await widget.submit(Object.fromEntries([['__proto__', 'x']]));
    expect(seen.at(-1)!.url).toBe('/p?__proto__=x');
  });

  test('misses a required parameter named as what every object has', async () => {
    const need = (name: string, at: string) => ({ name, in: at, required: true });
    const api = await probe.openApi(
      {
        openapi: '3.1.0',
        paths: {
          '/c/{constructor}': { get: {} },
          '/q': { get: { parameters: [need('constructor', 'query')] } },
        },
      },
      { base },
    );
    await expect(api.call('GET /c/{constructor}', { path: {} })).rejects.toThrow(
      'needs path.constructor',
    );
    await expect(api.call('GET /q', { query: {} })).rejects.toThrow('needs query.constructor');
  });

  test('does not show a start with a line end in a one-line input', async () => {
    const api = await r2Api();
    const { widget } = shownForm(api, 'GET /u', { query: { either: 'one\ntwo' } });
    expect(widget.state.fields.find(f => f.name === 'either')).toMatchObject({
      value: '',
      set: true,
    });
    await widget.submit();
    expect(lastQuery().get('either')).toBe('one\ntwo');
  });

  test('leaves a remembered secret out of the choices', async () => {
    const module = await anew();
    const secret = fresh();
    text(module.inspect({ password: secret }));
    const enumerated = { enum: [secret, 'open'] };
    const api = await module.openApi({
      openapi: '3.1.0',
      paths: {
        '/c': {
          get: {
            parameters: [
              { name: 'one', in: 'query', schema: enumerated },
              { name: 'many', in: 'query', schema: { type: 'array', items: enumerated } },
            ],
            responses: {},
          },
        },
      },
    });
    const { form, widget } = shownForm(api, 'GET /c');
    expect(widget.state.fields[0]!.choices).toEqual(['open']);
    expect(JSON.stringify([widget.out, display(form)])).not.toContain(secret);
  });

  test('escapes markup of the path and the body in the static version', async () => {
    const module = await anew();
    const api = await module.openApi(
      {
        openapi: '3.1.0',
        paths: { '/<i>path</i>': { post: { requestBody: { content: { 'text/plain': {} } } } } },
      },
      { base },
    );
    const out = String(
      display(api.form('POST /<i>path</i>', { body: '</pre><b>body</b>' }))['text/html'],
    );
    expect(out).not.toContain('<i>');
    expect(out).not.toContain('<b>');
    expect(out).toContain('&lt;i&gt;path');
    expect(out).toContain('&lt;/pre&gt;&lt;b&gt;body');
  });

  test('keeps a password’s trailing space in Basic', async () => {
    const api = await fieldsApi();
    const { widget } = shownForm(api, 'GET /basic');
    await widget.submit({ Authorization: 'ada:pw ' });
    expect(seen.at(-1)!.headers.authorization).toBe(`Basic ${b64('ada:pw ')}`);
  });
});

describe('the form’s view, fix round 2', () => {
  interface Sent {
    type: string;
  }
  async function viewOf(api: probe.Api, op: string, options?: probe.CallOptions) {
    const name = 'jsdom';
    const { JSDOM } = (await import(/* @vite-ignore */ name)) as {
      JSDOM: new (html: string) => { window: Window & typeof globalThis };
    };
    const { widget } = shownForm(api, op, options);
    vi.unstubAllGlobals();
    const url = `data:text/javascript;charset=utf-8,${encodeURIComponent(widget.esm)}`;
    const { default: view } = (await import(/* @vite-ignore */ url)) as {
      default: { render(args: object): () => void };
    };
    const { window } = new JSDOM('<div id="el"></div>');
    const el = window.document.getElementById('el')!;
    const listeners = new Set<() => void>();
    const sent: Sent[] = [];
    view.render({
      el,
      model: {
        get: (key: string) => widget.get(key),
        on: (_: string, fn: () => void) => void listeners.add(fn),
        off: (_: string, fn: () => void) => void listeners.delete(fn),
        send: (content: Sent) => void sent.push(content),
      },
    });
    const answer = (value: object) => {
      widget.set('answer', value);
      listeners.forEach(fn => fn());
    };
    const enter = (selector: string, init: KeyboardEventInit = {}) => {
      const event = new window.KeyboardEvent('keydown', {
        key: 'Enter',
        bubbles: true,
        cancelable: true,
        ...init,
      });
      el.querySelector(selector)!.dispatchEvent(event);
      return event;
    };
    const $ = <E extends Element = HTMLInputElement>(selector: string) =>
      el.querySelector(selector) as unknown as E;
    return { el, sent, answer, enter, $ };
  }

  afterAll(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  test('leaves Enter in the text area to add a line', async () => {
    const view = await viewOf(await r2Api(), 'POST /json');
    expect(view.enter('textarea').defaultPrevented).toBe(false);
    expect(view.sent).toEqual([]);
  });

  test('leaves Enter alone while text is composed', async () => {
    const view = await viewOf(await r2Api(), 'GET /p');
    expect(view.enter('input', { isComposing: true }).defaultPrevented).toBe(false);
    expect(view.sent).toEqual([]);
    view.enter('input');
    expect(view.sent).toHaveLength(1);
  });

  test('does not put the 10 s message over an answer', async () => {
    const view = await viewOf(await r2Api(), 'GET /p');
    vi.useFakeTimers();
    view.enter('input');
    view.answer({ count: 1, error: 'the answer' });
    vi.advanceTimersByTime(20_000);
    expect(view.$('[aria-live]').textContent).toBe('the answer');
    vi.useRealTimers();
  });

  test('requires a required body, unless the notebook set it', async () => {
    const api = await probe.openApi(formSpec(), { base });
    expect((await viewOf(api, 'POST /form')).$<HTMLTextAreaElement>('textarea').required).toBe(
      true,
    );
    const hidden = await viewOf(api, 'POST /form', { body: { password: 'kept-back-3' } });
    expect(hidden.$<HTMLTextAreaElement>('textarea').required).toBe(false);
  });

  test('says that a binary body needs call', async () => {
    const view = await viewOf(await probe.openApi(formSpec(), { base }), 'POST /binary');
    expect(view.el.querySelector('textarea')).toBeNull();
    expect(view.el.textContent).toContain('The body is image/png: use call to send one.');
  });

  test('ties a description to its input', async () => {
    const view = await viewOf(await probe.openApi(formSpec(), { base }), 'GET /keys');
    expect(view.el.querySelector('[aria-describedby]')).toBeNull();
    const api = await probe.openApi(formSpec(), { base });
    const about = await viewOf(api, 'POST /things/{kind}/{token}');
    const input = about.$('[aria-describedby]');
    expect(about.$(`#${input.getAttribute('aria-describedby')}`).textContent).toBe('Words');
  });
});
