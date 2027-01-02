// Renders example notebooks, saved with their outputs, as pages under
// docs/examples/, which VitePress publishes under /docs/examples/ (#689).
// The pages are not committed:
//
//   apps/web/examples/01 Start Here.ipynb  -> examples/01-start-here.md
//   examples/journals/fremont/             -> examples/journal-fremont.md
//   (each output image)                    -> examples/images/<page>-<n>.<ext>
//
// Both kinds of notebook are in this tree; each agent journal shows its
// prompts.md after the title.
// pages.json lists the pages and their titles, for the sidebar.
//
// A page shows each cell and what it showed when the notebook last ran.
// Markdown, text, JSON, errors, SVG and bitmaps render as they are, and TeX
// as math. HTML renders in place, its own styles kept to it, or, when it has
// a script, in a sandboxed iframe. HTML that can't be shown in place as it is
// stops the build. A Plotly figure is drawn in the browser from its saved
// JSON (theme/plotly.ts), with its text summary until then. A widget whose
// state as of its own cell is saved with it (apps/web/scripts/examples.mjs
// does that) runs on the page with no kernel behind it. Another shows the
// HTML saved with it, or says that it needs a kernel. A ready-made control
// (ganymede.controls) doesn't run: it is drawn locked, showing its value, in
// a panel with the output that follows it.
//
//   npm run fetch-examples
import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import katex from "katex";
import postcss from "postcss";
import { compileTemplate } from "vue/compiler-sfc";

const docs = new URL("../", import.meta.url).pathname;
const out = join(docs, "examples");
const repo = "ganymede-notebook/ganymede";

/**
 * A `text/latex` output as MathML, which browsers draw with no script or
 * stylesheet, as cdp-kernel's docs do (its docs/.vitepress/notebook.ts):
 * each $$...$$ is display math, each $...$ inline math, and the text around
 * them stays text, where \$ is a dollar sign. TeX that KaTeX can't read
 * fails the build.
 */
function mathHTML(latex) {
  // split() with two groups gives text, display, inline, text, and so on. A
  // backslash takes the next character with it, so \$ ends no math; outside
  // math it matches alone, with both groups undefined.
  const parts = latex.trim().split(/\\\$|\$\$((?:\\[\s\S]|[^\\])+?)\$\$|\$((?:\\[\s\S]|[^$\\])+?)\$/);
  let out = "";
  for (let i = 0; i < parts.length; i += 3) {
    out += escapeHtml(parts[i]);
    const tex = parts[i + 1] ?? parts[i + 2];
    if (tex !== undefined) out += katex.renderToString(tex, { displayMode: parts[i + 1] !== undefined, output: "mathml" });
    else if (i + 1 < parts.length) out += "$";
  }
  // On one line: a blank line would end the HTML block.
  return `<div class="nb-output nb-math" v-pre>${out.replace(/\n/g, "&#10;")}</div>`;
}

/**
 * Whether `html` could run a script, load a document or leave the page. A
 * link's scheme is compared as a browser reads it: character references
 * decoded, and tabs and newlines dropped.
 */
export function canRun(html) {
  const char = (n) => (n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : "");
  const links = html
    .replace(/&#x([0-9a-f]+);?/gi, (_, n) => char(parseInt(n, 16)))
    .replace(/&#(\d+);?/g, (_, n) => char(Number(n)))
    .replace(/&colon;/g, ":")
    .replace(/&(?:Tab|NewLine);|[\0-\x20]/g, "");
  return /<(script|link|iframe|object|embed|meta|base)\b|[\s"'/]on\w+\s*=/i.test(html) || /javascript:/i.test(links);
}

/**
 * HTML on one line, so that no blank line ends the Markdown block. A newline
 * in text becomes a character reference, which <pre> keeps.
 */
const oneLine = (html) => html.replace(/(<[^>]*>)|\n/g, (_, tag) => (tag ? tag.replace(/\n/g, " ") : "&#10;"));

/**
 * `html` as it goes in the page, once it compiles as VitePress will compile
 * it. Vue's parser doesn't close optional end tags (`<td>a<td>b`), and its
 * own error says neither which output nor where.
 */
function inPage(html) {
  const [error] = compileTemplate({ source: html, filename: "output.vue", id: "output" }).errors;
  if (!error) return html;
  const at = error.loc?.start.offset ?? 0;
  throw new Error(`an HTML output can't go in the page: ${error.message ?? error} Near ${JSON.stringify(html.slice(Math.max(0, at - 40), at + 40))}`);
}

// Vue keeps the whitespace only inside <pre>, so an output that may keep its
// line breaks (white-space: pre-wrap) is wrapped in one; custom.css makes it
// look like the <div>.
const spaced = (html) => /white-space/i.test(html);

/**
 * Whether `selector` names the page's root or body, or a shadow host. Nested
 * in the output's class, such a rule would match nothing.
 */
function pageSelector(selector) {
  // Without what only looks like a name: escapes, strings, attribute
  // selectors and the names of parts and states.
  const names = selector
    .replace(/\\(?:[0-9a-f]{1,6}\s?|[\s\S])|"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'/gi, "_")
    .replace(/\[[^\]]*\]/g, "[]")
    .replace(/::?(?:part|state|highlight)\([^)]*\)/gi, "");
  return /:(?:root|host|scope)(?!\w)|(?<![-_.#\p{L}\p{N}])(?:html|body)(?![-_\p{L}\p{N}])/iu.test(names);
}

/**
 * Whether every bracket, string and comment in `css` ends. A browser reads on
 * past one that doesn't, into the rules after it, and postcss lets some
 * through.
 */
function closed(css) {
  const open = [];
  for (const [token] of css.matchAll(/\\[\s\S]|\/\*[\s\S]*?\*\/|"(?:\\[\s\S]|[^"\\\n])*"|'(?:\\[\s\S]|[^'\\\n])*'|\/\*|["'()[\]{}]/g)) {
    if (token === "/*" || token === '"' || token === "'") return false;
    if ("([{".includes(token)) open.push(token);
    else if (")]}".includes(token) && open.pop() !== "([{"[")]}".indexOf(token)]) return false;
  }
  return open.length === 0;
}

// The at-rules that work nested in a class.
const nestable = ["media", "supports", "container", "layer"];

/** Throws on a stylesheet that can't be nested in a class as it is. */
function checkStyles(css) {
  // A syntax error throws: an unclosed block or a stray `}` would escape the
  // nesting. No source map, which postcss could read from a file.
  const root = postcss.parse(css, { map: false });
  if (!closed(css)) throw new Error("an HTML output's styles have a bracket, string or comment that isn't closed");
  // These would be dropped, or do nothing, without a word.
  const refuse = (what) => {
    throw new Error(`an HTML output's styles ${what}, which can't be kept to the output`);
  };
  root.walkAtRules((at) => {
    if (!nestable.includes(at.name.toLowerCase())) refuse(`use @${at.name}`);
    // `@layer a, b;`
    if (!at.nodes) refuse(`use @${at.name} with no block`);
  });
  root.walkRules((rule) => {
    if (pageSelector(rule.selector)) refuse(`select ${rule.selector}`);
  });
}

const entities = { quot: '"', "#39": "'", amp: "&", lt: "<", gt: ">" };

/** The `media` condition in a <style> tag's attributes, or "". */
function mediaOf(attributes) {
  // Read in order, so that neither `data-media` nor a value holding `media=`
  // is taken for it.
  for (const [, name, double, single, bare] of attributes.matchAll(/([^\s"'=<>/]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g)) {
    if (name.toLowerCase() !== "media") continue;
    const media = (double ?? single ?? bare ?? "").replace(/&(quot|#39|amp|lt|gt);/g, (_, entity) => entities[entity]).trim();
    if (/[{};]/.test(media) || !closed(media)) throw new Error(`an HTML output's <style> has media="${media}", which isn't a media query`);
    return media;
  }
  return "";
}

/**
 * HTML that has its own styles, such as the probe package's cards, in place
 * and with no script. Its rules are nested in a class of their own, which
 * keeps them off the page; vp-raw keeps the page's rules off it
 * (postcss.config.mjs). VitePress moves the <style> to the page's
 * stylesheet, and onceEach drops the repeats.
 */
function styledHTML(html) {
  // split() with two groups gives body, attributes, rules, body, and so on. A
  // quoted attribute may hold a `>`.
  const parts = html.split(/<style\b((?:[^>"']|"[^"]*"|'[^']*')*)>([\s\S]*?)<\/style>/i);
  const body = parts.filter((_, i) => i % 3 === 0).join("").trim();
  const styles = [];
  for (let i = 1; i < parts.length; i += 3) {
    const css = parts[i + 1].trim();
    checkStyles(css);
    const media = mediaOf(parts[i]);
    styles.push(media ? `@media ${media} {\n${css}\n}` : css);
  }
  const rules = styles.join("\n");
  // One that isn't closed would style the whole page.
  if (/<style/i.test(body)) throw new Error("an HTML output has a <style> that isn't closed");
  const name = `nb-css-${createHash("sha256").update(rules).digest("hex").slice(0, 8)}`;
  const tag = spaced(html) ? "pre" : "div";
  return `<style>\n.${name} {\n${rules}\n}\n</style>\n\n${inPage(`<${tag} class="nb-output nb-html vp-raw ${name}" v-pre>${oneLine(body)}</${tag}>`)}`;
}

/** `markdown` with each output stylesheet (styledHTML) kept once. */
export function onceEach(markdown) {
  const seen = new Set();
  return markdown.replace(/^<style>\n\.(nb-css-\w+) \{\n[\s\S]*?\n<\/style>\n\n/gm, (style, name) => (seen.has(name) ? "" : (seen.add(name), style)));
}

/** Notebooks that were renamed and keep the address their page had. */
const KEPT_SLUGS = { "04 SQL with DuckDB.ipynb": "04-duckdb" };

/** "01 Start Here.ipynb" -> "01-start-here". */
export function slugOf(file) {
  if (Object.hasOwn(KEPT_SLUGS, file)) return KEPT_SLUGS[file];
  return file
    .replace(/\.ipynb$/, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
}

export const text = (v) => (Array.isArray(v) ? v.join("") : (v ?? ""));
// Terminal colours in tracebacks.
const plain = (s) => s.replace(/\x1b\[[0-9;]*m/g, "");

/** A fence long enough that `body` can't close it. */
function fence(body, lang) {
  const longest = Math.max(2, ...(body.match(/`{3,}/g) ?? []).map((f) => f.length));
  const f = "`".repeat(longest + 1);
  return `${f}${lang}\n${body.replace(/\n$/, "")}\n${f}`;
}

// Markdown that Vue mustn't read as a template (`{{ }}`): VitePress
// renders Markdown inside a block with blank lines around it.
const raw = (md) => `<div v-pre>\n\n${md.trim()}\n\n</div>`;

// Newlines too: a blank line would end the HTML block mid-attribute.
const attr = (s) =>
  s.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/\n/g, "&#10;");

const escapeHtml = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/**
 * SVG as a file needs it. An SVG saved from an HTML DOM, as Observable
 * Plot's is, has no namespace, and an <img> doesn't draw it without one. A
 * quoted attribute may hold a `>`. Like standalone_svg in crates/ganymede-nbformat/src/html.rs.
 */
function standaloneSvg(svg) {
  return svg.replace(/<svg(?:"[^"]*"|'[^']*'|[^>"'])*/, (tag) => {
    let add = "";
    if (!/\sxmlns\s*=/.test(tag)) add += ' xmlns="http://www.w3.org/2000/svg"';
    if (!/\sxmlns:xlink\s*=/.test(tag) && svg.includes("xlink:")) add += ' xmlns:xlink="http://www.w3.org/1999/xlink"';
    return `<svg${add}${tag.slice("<svg".length)}`;
  });
}

const viewMime = "application/vnd.jupyter.widget-view+json";

/** The widget models a notebook saved with its state, by model id. */
export const widgetsOf = (nb) => nb.metadata?.widgets?.["application/vnd.jupyter.widget-state+json"]?.state ?? {};

// State keys a model never changes. cdp-kernel's docs runner leaves them
// out of the per-output snapshot, so they come from the saved model.
const fixedKeys = new Set(["_esm", "_css", "_anywidget_id", "_model_name", "_model_module",
  "_model_module_version", "_view_name", "_view_module", "_view_module_version"]);

/**
 * The model behind widget output `o`, as its view should start: the state
 * the model had once the output's own cell ran, from the snapshot
 * cdp-kernel's docs runner saves with the output (`metadata.docs`).
 * Without one there's nothing to start from (the notebook's saved state is
 * as of its last cell), so undefined.
 */
export function widgetModel(o, widgets) {
  const saved = widgets[o.data[viewMime].model_id];
  const snapshot = o.metadata?.docs;
  if (!saved || !snapshot) return undefined;
  const fixed = Object.fromEntries(Object.entries(saved.state ?? {}).filter(([k]) => fixedKeys.has(k)));
  // A snapshot leaves its buffers out only when they equal the saved ones,
  // so the spread keeps those.
  return { ...saved, ...snapshot, state: { ...fixed, ...snapshot.state } };
}

/** What a page says under a widget that runs with no kernel. */
const widgetNote = '\n\n<p class="nb-note">This widget runs on this page alone: what you change doesn\'t reach the notebook\'s code.</p>';

// The note's start, for a model whose view the docs build clicked.
const sentNote = (what) => `As the kernel left it after the docs build sent ${attr(what)} from the view. `;

/** Deep equality of JSON values, as a dropdown's view compares them. */
function jsonEqual(a, b) {
  if (a === b) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every((k) => Object.hasOwn(b, k) && jsonEqual(a[k], b[k]));
}

const isOption = (o) => typeof o === "string" || (o !== null && typeof o === "object" && typeof o.label === "string" && "value" in o);

// A control's text: a CR would end a line of the Markdown too.
const escaped = (s) => attr(s.replace(/\r\n?/g, "\n"));

/**
 * The locked form of a control with state `s`, as `{ input, before, after }`:
 * the disabled element (given its other attributes), whether the label text
 * follows it, and what is shown after it. Undefined for a state that isn't
 * one of cdp-kernel's controls (its runtime/controls.mjs).
 */
function lockedControl(s) {
  const readout = (value) => `<span class="nb-readout">${escaped(String(value))}</span>`;
  if (Array.isArray(s.options) && s.options.every(isOption)) {
    const options = s.options.map((o) => (typeof o === "string" ? { label: o, value: o } : o));
    const chosen = options.find((o) => jsonEqual(o.value, s.value))?.label ?? JSON.stringify(s.value) ?? "";
    return { input: (a) => `<select disabled${a}><option>${escaped(chosen)}</option></select>` };
  }
  const { min, max, value } = s;
  if ([min, max, value].every(Number.isFinite) && min < max && !(s.scale === "log" && min <= 0)) {
    let [low, high, at] = [min, max, value];
    if (s.scale === "log") {
      // The position controls.mjs gives it, on a range of 0 to 1000.
      const position = ((Math.log10(value) - Math.log10(min)) / (Math.log10(max) - Math.log10(min))) * 1000;
      [low, high, at] = [0, 1000, value > 0 ? Math.round(Math.min(1000, Math.max(0, position))) : 0];
    }
    // step="any", or the browser would move the value to a step.
    return {
      input: (a) => `<input type="range" disabled${a} min="${low}" max="${high}" step="any" value="${at}">`,
      after: readout(Number(value.toPrecision(12))),
    };
  }
  if (typeof value === "boolean") {
    return { input: (a) => `<input type="checkbox" disabled${a}${value ? " checked" : ""}>`, before: true };
  }
  if (typeof value === "string" && typeof s.placeholder === "string") {
    return { input: (a) => `<input type="text" disabled${a} value="${escaped(value)}" placeholder="${escaped(s.placeholder)}">` };
  }
  if (typeof value === "string" && /^#[0-9a-f]{6}$/i.test(value) && s.placeholder === undefined) {
    return { input: (a) => `<input type="color" disabled${a} value="${value}">`, after: readout(value) };
  }
}

/**
 * Widget output `o` as a locked control, `{ html, sent }`, when it is one of
 * ganymede.controls (a `.cdpk-control` stylesheet and a known state). Drawn
 * from its state as of its own cell, or else as the notebook saved it.
 */
function controlOf(o, widgets) {
  if (!o.data?.[viewMime]) return undefined;
  const model = widgetModel(o, widgets) ?? widgets[o.data[viewMime].model_id];
  const state = model?.state;
  if (!state || !String(state._css ?? "").includes(".cdpk-control")) return undefined;
  const control = lockedControl(state);
  if (!control) return undefined;
  const label = typeof state.label === "string" ? state.label : "";
  const name = label ? `<span class="nb-label">${escaped(label)}</span>` : "";
  const input = control.input(label ? "" : ' aria-label="Control"');
  const parts = control.before ? [input, name] : [name, input, control.after];
  return { html: `<label class="nb-control">${parts.filter(Boolean).join(" ")}</label>`, sent: model.view_sent };
}

/** A row of locked controls, why they are locked, and `result`, what they gave. */
function panel(controls, result, link) {
  const sent = [...new Set(controls.map((c) => c.sent).filter(Boolean))].map(sentNote).join("");
  const how = link ? `open <a href="${attr(link)}" target="_blank" rel="noreferrer">the notebook</a> in Ganymede` : "run this code in a notebook";
  const head = [
    '<div class="nb-panel">',
    '<div class="nb-controls" v-pre>',
    ...controls.map((c) => c.html),
    "</div>",
    `<p class="nb-note" v-pre>${sent}This page shows saved output, so its controls are locked. To move them, ${how}.</p>`,
  ].join("\n");
  // The blank lines let `result` be the Markdown it is.
  return result ? `${head}\n\n${result}\n\n</div>` : `${head}\n</div>`;
}

/**
 * A cell's outputs as blocks of Markdown, with output()'s `slug`, `files`
 * and `widgets`. Consecutive controls share a panel with the output after
 * them, unless that is a stream, an error or a widget. `link` is the
 * notebook to open to move them, if there is one.
 */
export function cellOutputs(outputs, slug, files, widgets, link) {
  const shown = [];
  for (let i = 0; i < outputs.length; i++) {
    const controls = [];
    for (let c; i < outputs.length && (c = controlOf(outputs[i], widgets)); i++) controls.push(c);
    if (controls.length) {
      const next = outputs[i];
      const joins = next && next.output_type !== "stream" && next.output_type !== "error" && !next.data?.[viewMime];
      shown.push(panel(controls, joins ? output(next, slug, files, widgets) : "", link));
      if (!joins) i--;
      continue;
    }
    const md = output(outputs[i], slug, files, widgets);
    // A row of widgets has one note, under the last.
    if (md.startsWith('<div class="nb-widget"') && shown.at(-1)?.startsWith('<div class="nb-widget"') && shown.at(-1).endsWith(widgetNote))
      shown.push(shown.pop().slice(0, -widgetNote.length));
    if (md) shown.push(md);
  }
  return shown;
}

/**
 * One output as Markdown. Images go in `files`, keyed by their path under
 * examples/, and the Markdown links them. `widgets` is the notebook's
 * saved widget state (widgetsOf).
 */
export function output(o, slug, files, widgets = {}) {
  if (o.output_type === "stream") return fence(plain(text(o.text)), "text");
  if (o.output_type === "error") {
    const trace = (o.traceback ?? []).map(plain).join("\n");
    return fence(trace || `${o.ename}: ${o.evalue}`, "text");
  }
  const data = o.data ?? {};
  if (data[viewMime]) {
    const model = widgetModel(o, widgets);
    // An anywidget with a snapshot runs on the page (theme/widgets.ts),
    // against that state, with no kernel behind it. cdp-kernel's docs
    // runner and apps/web/scripts/examples.mjs write snapshots.
    if (model?.model_module === "anywidget" && typeof model.state?._esm === "string") {
      const sent = model.view_sent ? sentNote(model.view_sent) : "";
      const note = widgetNote.replace("This widget", () => `${sent}This widget`);
      return `<div class="nb-widget" v-pre data-model="${attr(JSON.stringify(model))}"></div>${note}`;
    }
    // A widget may say in HTML what it shows with no kernel, such as a form's
    // table of fields: that renders like any other HTML output.
    if (!data["text/html"]) {
      return '::: info Widget\nAn interactive widget, which needs a running kernel. Open the notebook in the app to use it.\n:::';
    }
  }
  // Before the images and HTML a Plotly bundle also carries: its HTML is a
  // script that loads plotly.js from a CDN, which the page doesn't run.
  const figure = data["application/vnd.plotly.v1+json"];
  if (figure !== undefined) {
    // Drawn in the browser (theme/plotly.ts); the summary shows until then,
    // and stays if plotly.js can't load. v-pre keeps Vue from reading `{{`
    // in a title; attr leaves no blank line or quote to end the element.
    const summary = text(data["text/plain"]);
    const pre = summary.trim() ? `\n\n<pre class="nb-plotly-summary" v-pre>${escapeHtml(plain(summary).replace(/\n$/, ""))}</pre>` : "";
    return `<div class="nb-plotly" v-pre data-figure="${attr(JSON.stringify(figure))}"></div>${pre}`;
  }
  for (const [mime, ext] of [["image/svg+xml", "svg"], ["image/png", "png"], ["image/jpeg", "jpg"]]) {
    if (!data[mime]) continue;
    const name = `images/${slug}-${files.size + 1}.${ext}`;
    files.set(name, ext === "svg" ? standaloneSvg(text(data[mime])) : Buffer.from(text(data[mime]).replace(/\s/g, ""), "base64"));
    return `<p class="nb-output"><img src="./${name}" alt="Output of the cell above (${mime})"></p>`;
  }
  if (data["text/html"]) {
    // One kind of line break: Markdown reads a \r as one too, so oneLine's
    // line would be several.
    const html = text(data["text/html"]).replace(/\r\n?/g, "\n");
    // Anything that runs or loads something goes in a sandboxed frame with
    // an opaque origin.
    if (canRun(html)) {
      return `<iframe class="nb-output" title="Output of the cell above" sandbox="allow-scripts" loading="lazy" srcdoc="${attr(html)}"></iframe>`;
    }
    if (/<style\b/i.test(html)) return styledHTML(html);
    // The rest is plain markup, in the page's own styles.
    if (spaced(html) || /<(pre|textarea)\b/i.test(html)) {
      const tag = spaced(html) ? "pre" : "div";
      return inPage(`<${tag} class="nb-output" v-pre>${oneLine(html.trim())}</${tag}>`);
    }
    // A blank line would end the HTML block and turn the rest into Markdown.
    return inPage(`<div class="nb-output" v-pre>\n${html.trim().replace(/\n\s*\n/g, "\n")}\n</div>`);
  }
  if (data["text/latex"]) return mathHTML(text(data["text/latex"]));
  if (data["text/markdown"]) return raw(text(data["text/markdown"]));
  if (data["application/json"]) return fence(JSON.stringify(data["application/json"], null, 2), "json");
  if (data["text/plain"]) return fence(plain(text(data["text/plain"])), "text");
  return "";
}

/** What `make` returns. An error it throws names `notebook`. */
export function inNotebook(notebook, make) {
  try {
    return make();
  } catch (e) {
    throw new Error(`${notebook}: ${e.message}`, { cause: e });
  }
}

/**
 * The page for notebook `nb` (parsed .ipynb), named `file` in
 * apps/web/examples/. `source` is where its locked controls' note links.
 * Returns the Markdown and the images it links.
 */
export function render(nb, file, intro = appIntro(file), source = appSource(file)) {
  const slug = slugOf(file);
  const files = new Map();
  const lang = nb.metadata?.language_info?.name === "typescript" ? "ts" : (nb.metadata?.language_info?.name ?? "");
  const parts = [];
  const widgets = widgetsOf(nb);
  for (const [i, cell] of nb.cells.entries()) {
    const src = text(cell.source);
    if (cell.cell_type === "markdown") {
      // Right after the notebook's title, where it came from.
      const title = i === 0 ? src.match(/^# .*\n?/m) : null;
      if (title) {
        const at = title.index + title[0].length;
        parts.push(raw(src.slice(0, at)));
        parts.push(intro);
        if (src.slice(at).trim()) parts.push(raw(src.slice(at)));
      } else {
        parts.push(raw(src));
      }
    } else if (cell.cell_type === "code") {
      // A SQL cell in a TypeScript notebook.
      if (src.trim()) parts.push(fence(src, /^%%sql(\s|$)/.test(src) ? "sql" : lang));
      parts.push(...inNotebook(file, () => cellOutputs(cell.outputs ?? [], slug, files, widgets, source)));
    }
  }
  return { markdown: onceEach(`${parts.join("\n\n")}\n`), files };
}

/** A notebook's title: its first heading, else its file name. */
export function titleOf(nb, file) {
  for (const cell of nb.cells) {
    const m = cell.cell_type === "markdown" && text(cell.source).match(/^# (.+)$/m);
    if (m) return m[1].trim();
  }
  return file.replace(/\.ipynb$/, "").replace(/^\d+\s+/, "");
}

const appSource = (file) => `https://github.com/${repo}/blob/main/apps/web/examples/${encodeURIComponent(file)}`;
const journalSource = (name) => `https://github.com/ganymede-notebook/ganymede/tree/main/examples/journals/${name}`;

/** What follows the title of one of the apps' notebooks. */
function appIntro(file) {
  const source = appSource(file);
  return `> [!NOTE]\n> One of the notebooks the apps' **Open Example Notebooks** copies, shown with the outputs saved in it. [The notebook](${source}) is in apps/web/examples/.`;
}

/**
 * What follows the title of the journal in examples/journals/`name`/: where
 * it came from, and its prompts.md without the heading.
 */
export function journalIntro(name, prompts) {
  const source = journalSource(name);
  const body = prompts.replace(/^# .*\n+/, "").trim();
  return [
    `> [!NOTE]\n> A journal Claude Code kept with the [ganymede-journal plugin](../agent-journals.md), shown with the outputs of its last run. [The notebook, its data script and its prompts](${source}) are in examples/journals/.`,
    raw(`::: info What the person asked\n${body}\n:::`),
  ].join("\n\n");
}

/**
 * The page of journal `name`, from its notebook and its prompts.md: its
 * title, and what render() returns, with the locked controls' note linking
 * the journal.
 */
export function journalPage(name, nb, prompts) {
  const title = `Journal: ${prompts.match(/^# Prompts: (.+)$/m)?.[1] ?? name}`;
  return { title, page: render(nb, `journal-${name}.ipynb`, journalIntro(name, prompts), journalSource(name)) };
}

// Run as a script, not imported by the test.
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const dir = join(docs, "..", "apps", "web", "examples");
  rmSync(out, { recursive: true, force: true });
  mkdirSync(join(out, "images"), { recursive: true });
  const notebooks = readdirSync(dir).filter((f) => f.endsWith(".ipynb")).sort();
  if (notebooks.length === 0) throw new Error(`${repo} has no apps/web/examples/*.ipynb`);
  // The pages, in sidebar order, for config.mts.
  const pages = [];
  const write = (page, text, { markdown, files }) => {
    writeFileSync(join(out, `${page}.md`), markdown);
    for (const [name, body] of files) writeFileSync(join(out, name), body);
    pages.push({ text, link: `/examples/${page}` });
    console.log(`  ${page}.md${files.size ? ` (${files.size} images)` : ""}`);
  };
  for (const file of notebooks) {
    const nb = JSON.parse(readFileSync(join(dir, file), "utf8"));
    write(slugOf(file), titleOf(nb, file), render(nb, file));
  }
  // The agent journals, one notebook each, titled by their prompts.md
  // ("# Prompts: Fremont Bridge" -> "Journal: Fremont Bridge").
  const journals = join(docs, "..", "examples", "journals");
  for (const name of readdirSync(journals, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name).sort()) {
    const [file] = readdirSync(join(journals, name, "journal")).filter((f) => f.endsWith(".ipynb"));
    const nb = JSON.parse(readFileSync(join(journals, name, "journal", file), "utf8"));
    const { title, page } = journalPage(name, nb, readFileSync(join(journals, name, "prompts.md"), "utf8"));
    write(`journal-${name}`, title, page);
  }
  writeFileSync(join(out, "pages.json"), `${JSON.stringify(pages, null, 2)}\n`);
}
