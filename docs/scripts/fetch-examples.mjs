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
// Markdown, text, JSON, errors, SVG and bitmaps render as they
// are, and TeX, alone or as $...$ in Markdown, as math. HTML renders in
// place, its own styles kept to it, or, when it has a script, in a sandboxed
// iframe. A Plotly figure is drawn in the browser from its saved JSON
// (theme/plotly.ts), with its text summary until then. A widget needs a
// kernel, so the page shows the HTML saved with it, or says so. Only pages
// whose notebook has a widget's state as of its own cell run theirs: the
// cell API's (fetch-cell-api.mjs) and the app guides' (fetch-app-docs.mjs).
//
//   npm run fetch-examples
import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import katex from "katex";

const docs = new URL("../", import.meta.url).pathname;
const out = join(docs, "examples");
const repo = "ganymede-notebook/ganymede";

// $$...$$ is display math and $...$ inline math; each pattern captures the
// TeX. A backslash takes the next character with it, so \$ ends no math.
// `stop` is what the TeX can't run across.
const displayMath = (stop = "") => String.raw`\$\$((?:\\[\s\S]|${stop}[^\\])+?)\$\$`;
const inlineMath = (stop = "") => String.raw`\$((?:\\[\s\S]|${stop}[^$\\])+?)\$`;

const mathml = (tex, displayMode) => katex.renderToString(tex, { displayMode, output: "mathml" });

/**
 * A `text/latex` output as MathML, which browsers draw with no script or
 * stylesheet, as cdp-kernel's docs do (its docs/.vitepress/notebook.ts):
 * each $$...$$ is display math, each $...$ inline math, and the text around
 * them stays text, where \$ is a dollar sign. TeX that KaTeX can't read
 * fails the build.
 */
function mathHTML(latex) {
  // split() with two groups gives text, display, inline, text, and so on.
  // Outside math, \$ matches alone, with both groups undefined.
  const parts = latex.trim().split(new RegExp(String.raw`\\\$|${displayMath()}|${inlineMath()}`));
  let out = "";
  for (let i = 0; i < parts.length; i += 3) {
    out += escapeHtml(parts[i]);
    const tex = parts[i + 1] ?? parts[i + 2];
    if (tex !== undefined) out += mathml(tex, parts[i + 1] !== undefined);
    else if (i + 1 < parts.length) out += "$";
  }
  // On one line: a blank line would end the HTML block.
  return `<div class="nb-output nb-math" v-pre>${out.replace(/\n/g, "&#10;")}</div>`;
}

const blankAhead = String.raw`(?!\n[ \t]*\n)`;
// What may come before a fence on its line: indentation, > and list markers.
const fencePrefix = String.raw`[ \t]*(?:(?:>|[-+*]|\d{1,9}[.)])[ \t]*)*`;

// What Markdown is made of, as far as math goes. The first that matches wins,
// and only the two math groups are replaced.
const markdownParts = new RegExp(
  [
    // A fenced block, to its closing fence or else the end.
    String.raw`(?<![^\n])${fencePrefix}(?<fence>\x60{3,}(?![^\n]*\x60)|~{3,})[\s\S]*?(?:\n[ \t>]*\k<fence>[\x60~]*[ \t]*(?![^\n])|$)`,
    // An indented block. In a list this may be a paragraph, whose math then
    // stays as written.
    String.raw`(?<=(?:^|\n)(?:[ \t]*|#{1,6} [^\n]*)\n|^)(?: {4}|\t)[^\n]*(?:\n(?:(?: {4}|\t)[^\n]*|[ \t]*(?=\n)))*`,
    // A code span, else backticks that open none.
    String.raw`(?<ticks>\x60+)(?:${blankAhead}[\s\S])*?(?<!\x60)\k<ticks>(?!\x60)|\x60+`,
    // HTML, image descriptions, link destinations and URLs: a $ in them is
    // not math.
    String.raw`<!--[\s\S]*?-->|<(?<raw>pre|code|script|style)\b[\s\S]*?</\k<raw>>`,
    String.raw`<[A-Za-z/](?:"[^"]*"|'[^']*'|[^"'<>])*>`,
    String.raw`!\[[^\[\]\n]*\]|\]\((?:[^()\s]|\([^()\s]*\))*(?:\s+"[^"\n]*")?\)|https?://[^\s<>]*`,
    String.raw`\\[\s\S]`,
    // As in the apps (markdown-math.ts), so that prices stay prices: no
    // space inside a single $, and no digit after the closing one.
    String.raw`(?<display>${displayMath(blankAhead)})|\$\$`,
    String.raw`(?<inline>(?!\$\s)${inlineMath(blankAhead)}(?<!\s\$)(?!\d))`,
  ].join("|"),
  "g",
);

/**
 * KaTeX's HTML as inline HTML that Markdown leaves alone. The text between
 * inline tags is still Markdown, so its punctuation (_ * | and the rest) and
 * newlines are written as character references.
 */
const inert = (html) =>
  html.replace(/(<[^>]*>|&#?\w+;)|[!-\/:-@[-\x60{-~\n]/g, (c, kept) => kept ?? `&#${c.charCodeAt(0)};`);

/**
 * `md` with each $$...$$ and $...$ drawn as math (MathML from KaTeX, as for
 * text/latex), as JupyterLab and the apps do. Everything else is left byte
 * for byte. TeX that KaTeX can't read fails the build.
 */
export function withMath(md) {
  return md.replace(markdownParts, (...args) => {
    const [match] = args;
    const { display, inline } = args.at(-1);
    const found = display ?? inline;
    if (found === undefined) return match;
    const [offset, source] = args.slice(-3);
    const edge = display ? 2 : 1;
    let tex = found.slice(edge, -edge);
    // In a quote, each further line starts with its > marks.
    const quote = source.slice(source.lastIndexOf("\n", offset) + 1, offset).match(/^ {0,3}(?:> ?)+/)?.[0];
    if (quote) tex = tex.replace(new RegExp(`\\n(?: {0,3}> ?){0,${quote.split(">").length - 1}}`, "g"), "\n");
    return `<span class="nb-math">${inert(mathml(tex, display !== undefined))}</span>`;
  });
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
 * HTML that has its own styles, such as the probe package's cards, in place
 * and with no script. Its rules are nested in a class of their own, which
 * keeps them off the page; vp-raw keeps the page's rules off it
 * (postcss.config.mjs). VitePress moves the <style> to the page's
 * stylesheet, and onceEach drops the repeats.
 */
function styledHTML(html) {
  // split() with a group gives body, rules, body, and so on.
  const parts = html.split(/<style\b[^>]*>([\s\S]*?)<\/style>/i);
  const body = parts.filter((_, i) => i % 2 === 0).join("").trim();
  const rules = parts.filter((_, i) => i % 2 === 1).map((css) => css.trim()).join("\n");
  // One that isn't closed would style the whole page.
  if (/<style/i.test(body)) throw new Error("an HTML output has a <style> that isn't closed");
  // These can't be nested, so they would be dropped without a word.
  const at = rules.match(/@(import|keyframes|font-face|charset|namespace|property)\b/i);
  if (at) throw new Error(`an HTML output's styles use ${at[0]}, which can't be kept to the output`);
  const name = `nb-css-${createHash("sha256").update(rules).digest("hex").slice(0, 8)}`;
  return `<style>\n.${name} {\n${rules}\n}\n</style>\n\n<div class="nb-output nb-html vp-raw ${name}" v-pre>${oneLine(body)}</div>`;
}

/** `markdown` with each output stylesheet (styledHTML) kept once. */
export function onceEach(markdown) {
  const seen = new Set();
  return markdown.replace(/^<style>\n\.(nb-css-\w+) \{\n[\s\S]*?\n<\/style>\n\n/gm, (style, name) => (seen.has(name) ? "" : (seen.add(name), style)));
}

/** "01 Start Here.ipynb" -> "01-start-here". */
export function slugOf(file) {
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
    // runner and apps/web/scripts/examples.mjs, for a guide, write snapshots.
    if (model?.model_module === "anywidget" && typeof model.state?._esm === "string") {
      const sent = model.view_sent ? `As the kernel left it after the docs build sent ${attr(model.view_sent)} from the view. ` : "";
      return `<div class="nb-widget" v-pre data-model="${attr(JSON.stringify(model))}"></div>\n\n<p class="nb-note">${sent}Running from the saved notebook, with no kernel behind this page.</p>`;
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
    files.set(name, ext === "svg" ? text(data[mime]) : Buffer.from(text(data[mime]).replace(/\s/g, ""), "base64"));
    return `<p class="nb-output"><img src="./${name}" alt="Output of the cell above (${mime})"></p>`;
  }
  if (data["text/html"]) {
    const html = text(data["text/html"]);
    // Anything that runs or loads something goes in a sandboxed frame with
    // an opaque origin.
    if (canRun(html)) {
      return `<iframe class="nb-output" title="Output of the cell above" sandbox="allow-scripts" loading="lazy" srcdoc="${attr(html)}"></iframe>`;
    }
    if (/<style\b/i.test(html)) return styledHTML(html);
    // The rest is plain markup, in the page's own styles.
    if (/<(pre|textarea)\b/i.test(html)) return `<div class="nb-output" v-pre>${oneLine(html.trim())}</div>`;
    // A blank line would end the HTML block and turn the rest into Markdown.
    return `<div class="nb-output" v-pre>\n${html.trim().replace(/\n\s*\n/g, "\n")}\n</div>`;
  }
  if (data["text/latex"]) return mathHTML(text(data["text/latex"]));
  if (data["text/markdown"]) return raw(withMath(text(data["text/markdown"])));
  if (data["application/json"]) return fence(JSON.stringify(data["application/json"], null, 2), "json");
  if (data["text/plain"]) return fence(plain(text(data["text/plain"])), "text");
  return "";
}

/**
 * The page for notebook `nb` (parsed .ipynb), named `file` in
 * apps/web/examples/. Returns the Markdown and the images it links.
 */
export function render(nb, file, intro = appIntro(file)) {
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
        parts.push(raw(withMath(src.slice(0, at))));
        parts.push(intro);
        if (src.slice(at).trim()) parts.push(raw(withMath(src.slice(at))));
      } else {
        parts.push(raw(withMath(src)));
      }
    } else if (cell.cell_type === "code") {
      if (src.trim()) parts.push(fence(src, lang));
      for (const o of cell.outputs ?? []) {
        const md = output(o, slug, files, widgets);
        if (md) parts.push(md);
      }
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

/** What follows the title of one of the apps' notebooks. */
function appIntro(file) {
  const source = `https://github.com/${repo}/blob/main/apps/web/examples/${encodeURIComponent(file)}`;
  return `> [!NOTE]\n> One of the notebooks the apps' **Open Example Notebooks** copies, shown with the outputs saved in it. [The notebook](${source}) is in apps/web/examples/.`;
}

/**
 * What follows the title of the journal in examples/journals/`name`/: where
 * it came from, and its prompts.md without the heading.
 */
export function journalIntro(name, prompts) {
  const source = `https://github.com/ganymede-notebook/ganymede/tree/main/examples/journals/${name}`;
  const body = prompts.replace(/^# .*\n+/, "").trim();
  return [
    `> [!NOTE]\n> A journal Claude Code kept with the [ganymede-journal plugin](../agent-journals.md), shown with the outputs of its last run. [The notebook, its data script and its prompts](${source}) are in examples/journals/.`,
    raw(`::: info What the person asked\n${body}\n:::`),
  ].join("\n\n");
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
    const prompts = readFileSync(join(journals, name, "prompts.md"), "utf8");
    const title = `Journal: ${prompts.match(/^# Prompts: (.+)$/m)?.[1] ?? name}`;
    write(`journal-${name}`, title, render(nb, `journal-${name}.ipynb`, journalIntro(name, prompts)));
  }
  writeFileSync(join(out, "pages.json"), `${JSON.stringify(pages, null, 2)}\n`);
}
