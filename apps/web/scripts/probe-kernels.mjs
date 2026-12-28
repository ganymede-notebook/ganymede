#!/usr/bin/env node
/**
 * Runs the probe package (ganymede#1329) on cdp-kernel's local kernels,
 * against a server here: an import from a copy of src/mod.ts beside the
 * cell, a call, a field table, a described operation, cases, a check and a
 * form's bundle. It also checks that no output holds a credential the calls carried.
 *
 *   node scripts/probe-kernels.mjs               # every kernel
 *   node scripts/probe-kernels.mjs -k cdp-deno
 *
 * The needs of ganymede-run.mjs apply. Exits 1 on any failure.
 */
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { parseArgs, run } from './ganymede-run.mjs';

const { kernels, filter } = parseArgs(
  process.argv.slice(2),
  'usage: node scripts/probe-kernels.mjs [-k KERNEL]...',
);
if (filter) throw new Error('usage: node scripts/probe-kernels.mjs [-k KERNEL]...');

const module = readFileSync(new URL('../packages/probe/src/mod.ts', import.meta.url), 'utf8');

const spec = {
  openapi: '3.1.0',
  info: { title: 'Zoo', version: '1' },
  components: { securitySchemes: { token: { type: 'http', scheme: 'bearer' } } },
  security: [{ token: [] }],
  paths: {
    '/animals/{id}': {
      get: {
        summary: 'One animal',
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'integer' } }],
        responses: { 200: { description: 'It came' } },
      },
    },
  },
};

// Says back what it heard, as an echo service would.
const server = createServer((req, res) => {
  let body = '';
  req.on('data', chunk => (body += chunk));
  req.on('end', () => {
    res.setHeader('content-type', 'application/json');
    res.end(
      JSON.stringify(
        req.url === '/openapi.json'
          ? spec
          : { items: [{ name: 'Okapi', legs: 4 }], headers: req.headers, url: req.url, body },
      ),
    );
  });
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const at = `127.0.0.1:${server.address().port}`;

// Joined in the cell, so that no source holds the secret as it is.
const SECRETS = ['bearer', 'userpass', 'querykey', 'bodypass', 'cookie'].map(n => `s3cret-${n}`);
const secret = n => `"s3cret-" + "${n}"`;

/** Each cell, and what its output must say. */
const CELLS = [
  {
    code: `import * as probe from "./probe.ts";
const res = await probe.fetch("http://ada:" + ${secret('userpass')} + "@${at}/x?api_key=" + ${secret('querykey')}, {
  method: "POST",
  headers: { cookie: "session=" + ${secret('cookie')} },
  body: { password: ${secret('bodypass')} },
});
res`,
    says: ['200 OK', 'Okapi', '••••'],
  },
  { code: 'probe.shape(res.data.items)', says: ['legs | integer | 1 of 1 | 4'] },
  {
    code: `const api = await probe.openApi("http://${at}/openapi.json", {
  headers: { authorization: "Bearer " + ${secret('bearer')} },
});
api.describe("GET /animals/{id}")`,
    says: ['One animal', 'id | path | integer | yes'],
  },
  {
    code: `const one = await api.call("GET /animals/{id}", { path: { id: 7 } });
console.log(one);
console.log(JSON.stringify(one));
console.log(one.as("curl"), one.as("fetch"), one.as("python"));
console.log(res);
probe.inspect(one, /./)`,
    says: ['/animals/7', 'authorization', '••••'],
  },
  {
    code: `const made = await api.cases("GET /animals/{id}", {
  first: { path: { id: 1 }, query: { token: ${secret('querykey')} } },
  second: { path: { id: 2 } },
});
console.log(made, JSON.stringify(made));
jupyter.display(made);
await probe.check("zoo", {
  "all answer": () => made.rows.every(row => row.status === 200),
  "none does": false,
})`,
    says: ['first | id=1 token=•••• | 200 OK', '1 of 2 passed', '✗ FAIL none does', 'zoo = '],
  },
  {
    // Displayed by the cell, with a widget: the field table is in its text.
    code: `const form = api.form("GET /animals/{id}", { path: { id: 7 } });
const shown = form[Symbol.for("Jupyter.display")]();
console.log(Object.keys(shown).sort().join(" "));
form`,
    says: [
      'application/vnd.jupyter.widget-view+json text/html text/plain',
      'id | path | integer | yes |  | 7',
      'Authorization | header |',
    ],
    bundle: true,
  },
  {
    code: `await probe.fetch("http://127.0.0.1:1/?token=" + ${secret('querykey')}, {
  headers: { authorization: "Bearer " + ${secret('bearer')} },
})`,
    says: ['probe.fetch: GET http://127.0.0.1:1/?token=••••'],
    fails: true,
  },
];

let failed = 0;
for (const kernel of kernels) {
  const results = await run(
    kernel,
    CELLS.map(c => c.code),
    { 'probe.ts': module },
  );
  const bad = [];
  CELLS.forEach((cell, i) => {
    const r = results[i];
    const printed = JSON.stringify(r?.outputs ?? []);
    // Text as a reader sees it, without JSON's escapes.
    const read = (r?.outputs ?? [])
      .map(o => o.text ?? o.data?.['text/plain'] ?? o.evalue ?? '')
      .join('\n');
    if (r?.status !== (cell.fails ? 'error' : 'ok')) {
      bad.push(
        `cell ${i + 1}: ${r ? `${r.status} ${r.ename ?? ''} ${r.evalue ?? ''}` : 'did not run'}`,
      );
    }
    const widget = 'application/vnd.jupyter.widget-view+json';
    if (cell.bundle && !r?.outputs?.some(o => o.data?.[widget] && o.data?.['text/html'])) {
      bad.push(`cell ${i + 1}: no widget view with HTML`);
    }
    for (const words of cell.says) {
      if (!read.includes(words)) bad.push(`cell ${i + 1}: no "${words}" in its output`);
    }
    for (const s of [...SECRETS, Buffer.from(`ada:${SECRETS[1]}`).toString('base64')]) {
      if (printed.includes(s)) bad.push(`cell ${i + 1}: its output shows ${s}`);
    }
  });
  console.log(`${bad.length ? '✗' : '✓'} ${kernel}${bad.map(b => `\n    ${b}`).join('')}`);
  failed += bad.length ? 1 : 0;
}
server.closeAllConnections();
server.close();
if (failed) {
  console.error(`${failed} kernel(s) failed.`);
  process.exitCode = 1;
}
