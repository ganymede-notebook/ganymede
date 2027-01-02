#!/usr/bin/env node
/* global window */
/**
 * Builds the example notebooks (#414) from their sources in `examples/src`.
 *
 * Each source is Markdown: a ```ts fence is a code cell, everything between
 * fences a Markdown cell. A line `<!-- cell -->` splits Markdown into two
 * cells; `<!-- cell {...} -->` also gives the next cell that JSON as its
 * `metadata.ganymede`, for a journal (an agent's `agent`, a `request` whose
 * `answer` is how many cells further on the answer is). A fence written
 * ```ts no-run is kept without outputs (a cell that needs the app, such as one
 * that calls `device`); one written ```ts error is meant to fail, to show an
 * error. A ```sql fence is a SQL cell: its first line is `%%sql`, with any
 * options. A ```py fence is a Python cell, and makes the notebook a Python
 * one: it has no ```ts or ```sql cells.
 *
 *   node scripts/examples.mjs           # sources to notebooks, keeping outputs
 *                                       # of cells whose source is unchanged
 *   node scripts/examples.mjs --run     # also run every notebook for outputs
 *   node scripts/examples.mjs --run 03  # only notebooks whose name has "03"
 *   node scripts/examples.mjs --check   # fail if a notebook is out of date
 *
 * It also builds the notebook behind each guide that shows its outputs
 * (GUIDES): the page's ```ts cell fences are the cells. The docs site puts
 * what each one showed after it (docs/scripts/fetch-app-docs.mjs). After a
 * cell that shows a widget, `<!-- view sends for a click: {...} -->` gives a
 * message to send it as its view would, so the page shows what the kernel
 * answered. Its note names the words between `for` and the colon.
 *
 * Set CHROMIUM to a Chromium binary when Playwright's own isn't installed.
 *
 * `--run` runs each notebook top to bottom on cdp-kernel's browser kernel, the
 * one the apps run, in headless Chromium, with network access, and saves what
 * each cell showed. A Python notebook runs on ipykernel instead, through `uv`,
 * with the package versions of the apps' own Python (Pyodide).
 */
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import { createRequire, stripTypeScriptTypes } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const srcDir = join(root, 'examples/src');
const outDir = join(root, 'examples');

/** Guides that show their outputs, by the name `--run` finds them under. */
const GUIDES = { 'probe-guide': ['docs/probe.md', 'docs/notebooks/probe.ipynb'] };

/** The data files copied beside the notebooks (`examples/*.csv`), by name. */
export const dataFiles = () =>
  Object.fromEntries(
    readdirSync(outDir)
      .filter(f => f.endsWith('.csv'))
      .map(f => [f, readFileSync(join(outDir, f), 'utf8')]),
  );

/** The data files that `cells` name. */
export const filesOf = cells =>
  Object.fromEntries(
    Object.entries(dataFiles()).filter(([name]) =>
      cells.some(c => c.cell_type === 'code' && c.source.includes(name)),
    ),
  );

/** What the notebooks ask for, by language: the app's in-page kernels. */
const METADATA = {
  typescript: {
    kernelspec: {
      name: 'cdp-browser',
      display_name: 'TypeScript (cdp-kernel)',
      language: 'typescript',
    },
    language_info: { name: 'typescript', file_extension: '.ts', mimetype: 'text/typescript' },
  },
  python: {
    kernelspec: { name: 'python', display_name: 'Python (Pyodide)', language: 'python' },
    language_info: { name: 'python', file_extension: '.py', mimetype: 'text/x-python' },
  },
};

/** The language of a notebook with `cells`, as `parseSource` gives them. */
export const languageOf = cells => (cells.some(c => c.python) ? 'python' : 'typescript');

/** A source's cells, as `{ cell_type, source, run }`. */
export function parseSource(text) {
  const cells = [];
  let markdown = [];
  let ganymede;
  const push = cell => {
    cells.push(ganymede ? { ...cell, ganymede } : cell);
    ganymede = undefined;
  };
  const flush = () => {
    const source = markdown.join('\n').trim();
    if (source) push({ cell_type: 'markdown', source });
    markdown = [];
  };
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  for (let i = 0; i < lines.length; i++) {
    const open = /^```(ts|sql|py)(?: (no-run|error))?\s*$/.exec(lines[i]);
    if (open) {
      const [, lang, mode] = open;
      flush();
      const code = [];
      for (i++; i < lines.length && lines[i] !== '```'; i++) code.push(lines[i]);
      if (i >= lines.length) throw new Error(`A \`\`\`${lang} fence is not closed.`);
      if (lang === 'sql' && !/^%%sql(\s|$)/.test(code[0] ?? ''))
        throw new Error('A ```sql fence starts with a %%sql line.');
      push({
        cell_type: 'code',
        source: code.join('\n'),
        run: mode !== 'no-run',
        error: mode === 'error',
        ...(lang === 'py' && { python: true }),
      });
    } else if (/^<!-- cell( \{.*\})? -->$/.test(lines[i].trim())) {
      flush();
      const json = lines[i].trim().slice('<!-- cell'.length, -'-->'.length);
      ganymede = json.trim() ? JSON.parse(json) : undefined;
    } else {
      markdown.push(lines[i]);
    }
  }
  flush();
  const code = cells.filter(c => c.cell_type === 'code');
  if (languageOf(cells) === 'python' && !code.every(c => c.python))
    throw new Error('A notebook has one kernel: ```py cells and others are in one source.');
  return cells;
}

/** A guide's cells: its ```ts cell fences, each with what its view `sends`, and for what. */
export function parseGuide(text) {
  const cells = [];
  const parts = text
    .replace(/\r\n/g, '\n')
    .matchAll(/^```ts cell\n([\s\S]*?)\n```$|^<!-- view sends for ([^:]+): (.*) -->$/gm);
  for (const [, source, sent, sends] of parts) {
    if (source !== undefined) cells.push({ cell_type: 'code', source, run: true, error: false });
    else if (cells.length) Object.assign(cells.at(-1), { sent, sends: JSON.parse(sends) });
    else throw new Error('A `view sends` comment has no cell before it.');
  }
  return cells;
}

/** nbformat's multiline string: lines, each but the last ending in \n. */
const multiline = s => s.split(/(?<=\n)/);

const cellId = (stem, i) => `${stem.replace(/[^a-z0-9]+/gi, '-').toLowerCase()}-${i + 1}`;

/** Cell `i`'s `metadata.ganymede`, with a request's ids as the server writes them. */
function cellMetadata(stem, { ganymede }, i) {
  if (!ganymede) return {};
  const { request, ...rest } = ganymede;
  if (!request) return { ganymede };
  const ids = { answer: cellId(stem, i + request.answer), id: cellId(stem, i) };
  return { ganymede: { ...rest, request: { ...request, ...ids } } };
}

/** The notebook for `stem`'s cells, with `outputs[i]` for each code cell. */
export function buildNotebook(stem, cells, outputs = [], widgets) {
  let count = 0;
  return {
    nbformat: 4,
    nbformat_minor: 5,
    metadata: {
      ...METADATA[languageOf(cells)],
      ...(widgets ? { widgets } : {}),
    },
    cells: cells.map((c, i) => {
      const base = {
        id: cellId(stem, i),
        cell_type: c.cell_type,
        metadata: cellMetadata(stem, c, i),
        source: multiline(c.source),
      };
      if (c.cell_type !== 'code') return base;
      const out = outputs[i];
      return {
        ...base,
        execution_count: out ? ++count : null,
        outputs: out ?? [],
      };
    }),
  };
}

const sourceText = s => (Array.isArray(s) ? s.join('') : s);

/**
 * `stem`'s notebook from its source, keeping the outputs (and counts) of
 * code cells whose source (and message to the view) is unchanged since the last run, and the saved
 * widget state.
 */
export function rebuild(stem, cells, path) {
  const old = existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : undefined;
  const nb = buildNotebook(stem, cells, [], old?.metadata?.widgets);
  // By source, not position, so adding or removing a cell keeps the rest.
  const saved = new Map();
  for (const was of old?.cells ?? []) {
    if (was.cell_type !== 'code') continue;
    const key = sourceText(was.source);
    saved.set(key, [...(saved.get(key) ?? []), was]);
  }
  nb.cells.forEach((cell, i) => {
    if (cell.cell_type !== 'code') return;
    const was = saved.get(sourceText(cell.source))?.shift();
    if (!was) return;
    // A guide's widget that got another message has another answer.
    const docs = was.outputs.map(o => o.metadata?.docs).find(Boolean);
    if (docs?.view_sent !== cells[i].sent) return;
    if (JSON.stringify(docs?.view_sends) !== JSON.stringify(cells[i].sends)) return;
    cell.execution_count = was.execution_count;
    cell.outputs = was.outputs;
  });
  return nb;
}

export const serialize = nb => JSON.stringify(nb, null, 1) + '\n';

/** Sources, as `{ stem, cells }`, in name order. */
export function sources() {
  return readdirSync(srcDir)
    .filter(f => f.endsWith('.md'))
    .sort()
    .map(f => ({
      stem: f.replace(/\.md$/, ''),
      cells: parseSource(readFileSync(join(srcDir, f), 'utf8')),
    }));
}

/** The guides, as `{ stem, cells, path }`. */
export function guides() {
  return Object.entries(GUIDES).map(([stem, [page, notebook]]) => ({
    stem,
    cells: parseGuide(readFileSync(join(root, page), 'utf8')),
    path: join(root, notebook),
  }));
}

/** Where a source's or a guide's notebook is. */
const pathOf = ({ stem, cells, path }) => path ?? join(outDir, notebookName(stem, cells));

/**
 * The notebook's file name: the source's number and its first heading, as
 * `01 Start Here.ipynb`, so the folder lists them in order.
 */
export function notebookName(stem, cells) {
  const heading = /^# (.+)$/m.exec(cells[0]?.source ?? '');
  if (!heading) throw new Error(`${stem}: the first cell needs a "# Title" heading.`);
  return `${stem.slice(0, 2)} ${heading[1].replace(/[/:\\]/g, '-').trim()}.ipynb`;
}

// ---- Running ---------------------------------------------------------------

const PAGE = `<!doctype html><meta charset="utf-8"><script type="module">
import { startBrowserKernel } from "/kernel.js";
let kernel;
const base64 = (b) => {
  const bytes = b instanceof ArrayBuffer ? new Uint8Array(b) : new Uint8Array(b.buffer, b.byteOffset, b.byteLength);
  let text = "";
  for (const byte of bytes) text += String.fromCharCode(byte);
  return btoa(text);
};
const header = (msg_type) => ({ msg_id: crypto.randomUUID(), msg_type, session: "examples", username: "", date: new Date().toISOString(), version: "5.3" });
window.start = () => {
  kernel = startBrowserKernel({
    createWorker: () => new Worker("/worker.js", { type: "module" }),
    // The probe package is not published: serve it, as the app does (kernel-modules.ts).
    modules: { "npm:@ganymede-notebook/probe": new URL("/probe.js", location.href).href },
  });
};
window.stop = () => kernel?.send("control", { header: header("shutdown_request"), parent_header: {}, metadata: {}, content: { restart: false } });
/** Runs code; resolves to its iopub messages, in order, once the kernel is idle again. */
window.run = (code, timeoutMs) => ask("execute_request", { code, silent: false, store_history: true, allow_stdin: false, stop_on_error: true }, timeoutMs);
/** Sends a widget's model a message, as its view does. */
window.tell = (comm_id, content, timeoutMs) => ask("comm_msg", { comm_id, data: { method: "custom", content } }, timeoutMs);
const ask = (type, content, timeoutMs) => new Promise((done) => {
  const msg = { header: header(type), parent_header: {}, metadata: {}, content };
  const id = msg.header.msg_id;
  const seen = [];
  // Only a request is replied to.
  let replied = type === "comm_msg", idle = false;
  const finish = () => { stop(); clearTimeout(timer); done(seen); };
  const timer = setTimeout(() => { seen.push({ msg_type: "timeout", content: {} }); finish(); }, timeoutMs);
  const stop = kernel.onMessage((channel, m) => {
    if (m.parent_header?.msg_id !== id) {
      // Widget views send nothing here; updates to an earlier display still count.
      if (channel === "iopub" && m.header.msg_type === "update_display_data") seen.push({ msg_type: m.header.msg_type, content: m.content });
      return;
    }
    if (channel === "shell") replied = true;
    if (channel === "iopub") {
      if (m.header.msg_type === "status") { idle = m.content.execution_state === "idle"; }
      else seen.push({ msg_type: m.header.msg_type, content: m.content, buffers: (m.buffers ?? []).map(base64) });
    }
    if (replied && idle) finish();
  });
  kernel.send("shell", msg);
});
</script>`;

function serve() {
  const require = createRequire(import.meta.url);
  const dist = dirname(require.resolve('@ganymede-notebook/cdp-kernel/browser'));
  const files = {
    '/': ['text/html', () => PAGE],
    '/kernel.js': ['text/javascript', () => readFileSync(join(dist, 'kernel.js'))],
    '/worker.js': ['text/javascript', () => readFileSync(join(dist, 'worker.js'))],
    '/probe.js': [
      'text/javascript',
      () => stripTypeScriptTypes(readFileSync(join(root, 'packages/probe/src/mod.ts'), 'utf8')),
    ],
  };
  const server = createServer((req, res) => {
    const file = files[new URL(req.url, 'http://x').pathname];
    if (!file) return res.writeHead(404).end();
    res.writeHead(200, { 'content-type': file[0] }).end(file[1]());
  });
  return new Promise(ok => server.listen(0, '127.0.0.1', () => ok(server)));
}

const WIDGET_STATE = 'application/vnd.jupyter.widget-state+json';
const WIDGET_VIEW = 'application/vnd.jupyter.widget-view+json';

/**
 * Widget models the cells opened (ipywidgets' comm protocol), kept as
 * `metadata.widgets` keeps them, so the saved notebook shows its widgets
 * before a kernel runs.
 */
export function widgetCollector() {
  /** By comm id: the state, and its binary values as base64 by path. */
  const models = new Map();
  const binary = (data, buffers = []) =>
    (data?.buffer_paths ?? []).map((path, i) => ({ path, data: buffers[i], encoding: 'base64' }));
  const merge = (list, more) => [
    ...list.filter(b => !more.some(m => m.path.join('/') === b.path.join('/'))),
    ...more,
  ];
  return {
    message(msgType, content, buffers) {
      if (msgType === 'comm_open' && content.target_name === 'jupyter.widget') {
        models.set(content.comm_id, {
          state: content.data?.state ?? {},
          buffers: binary(content.data, buffers),
        });
      } else if (msgType === 'comm_msg' && content.data?.method === 'update') {
        const model = models.get(content.comm_id);
        if (!model) return;
        Object.assign(model.state, content.data.state);
        model.buffers = merge(model.buffers, binary(content.data, buffers));
      }
    },
    metadata() {
      if (!models.size) return undefined;
      const state = {};
      for (const [id, { state: s, buffers }] of models) {
        state[id] = {
          model_name: s._model_name,
          model_module: s._model_module,
          model_module_version: s._model_module_version,
          state: s,
          ...(buffers.length ? { buffers } : {}),
        };
      }
      return { [WIDGET_STATE]: { version_major: 2, version_minor: 0, state } };
    },
    /** A model's state now, without what never changes: the docs site starts its view there. */
    snapshot(id) {
      const { state, buffers } = structuredClone(models.get(id));
      for (const key of Object.keys(state)) if (key.startsWith('_')) delete state[key];
      return { state, ...(buffers.length ? { buffers } : {}) };
    },
  };
}

/**
 * Saves each widget output's state with it, and with the first what the page
 * sent from its view.
 */
export function snapshotViews(views, widgets, { sent, sends } = {}) {
  for (const [i, o] of views.entries())
    o.metadata.docs = {
      ...widgets.snapshot(o.data[WIDGET_VIEW].model_id),
      ...(sends && i === 0 && { view_sent: sent, view_sends: sends }),
    };
}

/** iopub messages to nbformat outputs, as a frontend would keep them. */
export function toOutputs(messages, displays, widgetMessage = () => {}) {
  const outputs = [];
  let clearPending = false;
  const add = o => {
    if (clearPending) {
      outputs.length = 0;
      clearPending = false;
    }
    const last = outputs[outputs.length - 1];
    if (o.output_type === 'stream' && last?.output_type === 'stream' && last.name === o.name) {
      last.text += o.text;
    } else {
      outputs.push(o);
    }
  };
  for (const { msg_type, content, buffers } of messages) {
    switch (msg_type) {
      case 'stream':
        add({ output_type: 'stream', name: content.name, text: content.text });
        break;
      case 'display_data':
      case 'execute_result': {
        const o =
          msg_type === 'display_data'
            ? { output_type: 'display_data', data: content.data, metadata: content.metadata ?? {} }
            : {
                output_type: 'execute_result',
                execution_count: null,
                data: content.data,
                metadata: content.metadata ?? {},
              };
        add(o);
        const id = content.transient?.display_id;
        if (id) (displays.get(id) ?? displays.set(id, []).get(id)).push(o);
        break;
      }
      case 'update_display_data':
        for (const o of displays.get(content.transient?.display_id) ?? []) {
          o.data = content.data;
          o.metadata = content.metadata ?? {};
        }
        break;
      case 'clear_output':
        if (content.wait) clearPending = true;
        else outputs.length = 0;
        break;
      case 'error':
        add({
          output_type: 'error',
          ename: content.ename,
          evalue: content.evalue,
          // Not the build's own server: http://127.0.0.1:PORT/worker.js -> worker.js.
          traceback: content.traceback.map(line =>
            line.replace(/https?:\/\/(127\.0\.0\.1|localhost):\d+\//g, ''),
          ),
        });
        break;
      case 'comm_open':
      case 'comm_msg':
        widgetMessage(msg_type, content, buffers);
        break;
      case 'timeout':
        throw new Error('The cell did not finish in time.');
    }
  }
  for (const o of outputs) {
    if (o.output_type === 'stream') o.text = multiline(o.text);
    if (o.data) {
      for (const [mime, v] of Object.entries(o.data)) {
        if (typeof v === 'string' && (mime.startsWith('text/') || mime === 'image/svg+xml'))
          o.data[mime] = multiline(v);
      }
    }
  }
  return outputs;
}

/** Package versions of the apps' Python, for a Python notebook's outputs to match. */
function pythonPackages() {
  const lock = createRequire(import.meta.url).resolve('pyodide/pyodide-lock.json');
  const { info, packages } = JSON.parse(readFileSync(lock, 'utf8'));
  return {
    python: info.python,
    packages: ['numpy', 'pandas', 'matplotlib'].map(name => `${name}==${packages[name].version}`),
  };
}

/** Runs a Python notebook's cells on ipykernel; the outputs of each, by its index in `cells`. */
function runPython(cells) {
  const { python, packages } = pythonPackages();
  const dir = mkdtempSync(join(tmpdir(), 'example-'));
  try {
    for (const [name, text] of Object.entries(filesOf(cells))) writeFileSync(join(dir, name), text);
    const ran = cells.flatMap((c, i) => (c.cell_type === 'code' && c.run ? [i] : []));
    const client = resolve(root, '../../clients/python');
    const withAll = [client, 'ipykernel==7.4.0', 'nbclient==0.11.0', ...packages].flatMap(p => [
      '--with',
      p,
    ]);
    const script = join(root, 'scripts/run-example-python.py');
    const res = spawnSync('uv', ['run', '--python', python, ...withAll, 'python', script], {
      cwd: dir,
      encoding: 'utf8',
      input: JSON.stringify(ran.map(i => cells[i].source)),
      maxBuffer: 2 ** 28,
      stdio: ['pipe', 'pipe', 'inherit'],
    });
    if (res.error) throw new Error(`A Python example needs uv: ${res.error.message}`);
    if (res.status !== 0) throw new Error(`run-example-python.py exited with ${res.status}.`);
    const outputs = [];
    JSON.parse(res.stdout).forEach((o, n) => (outputs[ran[n]] = o));
    return outputs;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Says how the cell went, and fails the run if that isn't what its fence asks for. */
function report(c, outputs) {
  const err = outputs.find(o => o.output_type === 'error');
  const first = c.source.split('\n')[0];
  console.log(
    `  ${!err === !c.error ? '✓' : '✗'} ${first}${err ? `\n    ${err.ename}: ${err.evalue}` : ''}`,
  );
  if (!err !== !c.error) process.exitCode = 1;
}

/** Saves a notebook that ran. */
function save(one, outputs, widgets) {
  const nb = buildNotebook(one.stem, one.cells, outputs, widgets);
  // execute_result counts follow the cells that ran.
  for (const cell of nb.cells) {
    for (const o of cell.outputs ?? [])
      if (o.output_type === 'execute_result') o.execution_count = cell.execution_count;
  }
  mkdirSync(dirname(pathOf(one)), { recursive: true });
  writeFileSync(pathOf(one), serialize(nb));
}

async function runAll(all) {
  for (const one of all.filter(s => languageOf(s.cells) === 'python')) {
    console.log(one.stem);
    const outputs = runPython(one.cells);
    one.cells.forEach((c, i) => outputs[i] && report(c, outputs[i]));
    save(one, outputs);
  }
  const selected = all.filter(s => languageOf(s.cells) !== 'python');
  if (selected.length) await runInBrowser(selected);
}

async function runInBrowser(selected) {
  const { chromium } = await import('@playwright/test');
  const server = await serve();
  const url = `http://127.0.0.1:${server.address().port}/`;
  const proxy = process.env.HTTPS_PROXY
    ? { server: process.env.HTTPS_PROXY, bypass: '127.0.0.1' }
    : undefined;
  // CHROMIUM: a Chromium other than the one this Playwright downloads.
  const browser = await chromium.launch({
    proxy,
    executablePath: process.env.CHROMIUM || undefined,
  });
  try {
    for (const one of selected) {
      const { stem, cells } = one;
      const page = await browser.newPage();
      page.on('console', m => process.env.EXAMPLES_DEBUG && console.log(`  [page] ${m.text()}`));
      await page.goto(url);
      await page.waitForFunction(() => typeof window.start === 'function');
      await page.evaluate(() => window.start());
      console.log(`${stem}`);
      // The apps hand a file beside the notebook to DuckDB (src/lib/sql-files.ts); so does this.
      for (const [name, text] of Object.entries(filesOf(cells))) {
        const register = `(await ganymede.sql.connection()).bindings.registerFileBuffer(${JSON.stringify(name)}, new TextEncoder().encode(${JSON.stringify(text)}))`;
        const failed = (
          await page.evaluate(([code, t]) => window.run(code, t), [`await ${register}`, 120_000])
        ).find(m => m.msg_type === 'error' || m.msg_type === 'timeout');
        if (failed) throw new Error(`${stem}: ${name} didn't load. ${failed.content.evalue ?? ''}`);
      }
      const displays = new Map();
      const widgets = widgetCollector();
      const outputs = [];
      for (let i = 0; i < cells.length; i++) {
        const c = cells[i];
        if (c.cell_type !== 'code' || !c.run) continue;
        const messages = await page.evaluate(
          ([code, t]) => window.run(code, t),
          [c.source, 120_000],
        );
        outputs[i] = toOutputs(messages, displays, widgets.message);
        const views = outputs[i].filter(o => o.data?.[WIDGET_VIEW]);
        const [view] = views;
        if (c.sends) {
          if (!view) throw new Error(`${stem}: a cell has \`view sends\` but shows no widget.`);
          const answer = await page.evaluate(
            ([id, content, t]) => window.tell(id, content, t),
            [view.data[WIDGET_VIEW].model_id, c.sends, 120_000],
          );
          toOutputs(answer, displays, widgets.message);
        }
        // The docs site runs each widget from its state as of this cell.
        snapshotViews(views, widgets, c);
        report(c, outputs[i]);
      }
      save(one, outputs, widgets.metadata());
      await page.close();
    }
  } finally {
    await browser.close();
    server.close();
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const all = [...sources(), ...guides()];
  if (args[0] === '--run') {
    const filter = args[1];
    await runAll(all.filter(s => !filter || s.stem.includes(filter)));
  } else {
    let stale = 0;
    for (const one of all) {
      const { stem, cells } = one;
      const path = pathOf(one);
      const name = basename(path);
      const text = serialize(rebuild(stem, cells, path));
      const current = existsSync(path) ? readFileSync(path, 'utf8') : '';
      if (text === current) continue;
      if (args[0] === '--check') {
        console.error(
          `${name} is out of date: run node scripts/examples.mjs --run ${one.path ? stem : stem.slice(0, 2)}`,
        );
        stale++;
      } else {
        writeFileSync(path, text);
        console.log(`wrote ${name}`);
      }
    }
    if (stale) process.exitCode = 1;
  }
}
