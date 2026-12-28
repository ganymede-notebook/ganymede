import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import postcss from "postcss";
import { output, render, slugOf, titleOf } from "./fetch-examples.mjs";

const nb = (cells) => ({ metadata: { language_info: { name: "typescript" } }, cells });

test("slugOf", () => {
  assert.equal(slugOf("03 Charts and Diagrams.ipynb"), "03-charts-and-diagrams");
});

test("Markdown cells are kept from Vue, and the source note follows the title", () => {
  const { markdown } = render(nb([{ cell_type: "markdown", source: ["# Title\n", "{{ x }}"] }]), "01 A.ipynb");
  assert.match(markdown, /^<div v-pre>\n\n# Title\n\n<\/div>\n\n> \[!NOTE\]/);
  assert.match(markdown, /<div v-pre>\n\n\{\{ x \}\}\n\n<\/div>\n$/);
  assert.match(markdown, /\[The notebook\]\(https:\/\/github\.com\/ganymede-notebook\/ganymede\/blob\/main\/apps\/web\/examples\/01%20A\.ipynb\)/);
});

test("outputs", () => {
  const { markdown, files } = render(
    nb([
      { cell_type: "markdown", source: "# T" },
      {
        cell_type: "code",
        source: "x",
        outputs: [
          { output_type: "stream", text: ["a\n"] },
          { output_type: "error", ename: "E", evalue: "v", traceback: ["\x1b[31mE: v\x1b[0m"] },
          { output_type: "execute_result", data: { "image/svg+xml": "<svg/>", "text/plain": "x" } },
          { output_type: "display_data", data: { "image/png": "aGk=\n" } },
          { output_type: "display_data", data: { "text/html": "<b>1</b>\n\n<i>2</i>" } },
          { output_type: "display_data", data: { "text/html": "<div></div><script>alert(1)</script>" } },
          { output_type: "display_data", data: { "text/html": "<style>p{}</style>" } },
          { output_type: "display_data", data: { "text/html": "<b onclick=\"x()\">b</b>" } },
          { output_type: "display_data", data: { "text/html": "<pre>a\n\nb</pre>" } },
          { output_type: "display_data", data: { "application/vnd.jupyter.widget-view+json": { model_id: "m" } } },
          { output_type: "execute_result", data: { "text/plain": "```" } },
        ],
      },
    ]),
    "02 B.ipynb",
  );
  assert.match(markdown, /```ts\nx\n```/);
  assert.match(markdown, /```text\na\n```/);
  assert.match(markdown, /```text\nE: v\n```/);
  assert.deepEqual([...files.keys()], ["images/02-b-1.svg", "images/02-b-2.png"]);
  assert.equal(files.get("images/02-b-2.png").toString(), "hi");
  assert.match(markdown, /<img src="\.\/images\/02-b-1\.svg"/);
  assert.match(markdown, /<div class="nb-output" v-pre>\n<b>1<\/b>\n<i>2<\/i>\n<\/div>/);
  assert.match(markdown, /sandbox="allow-scripts"[^>]*srcdoc="&lt;div&gt;&lt;\/div&gt;&lt;script&gt;alert\(1\)&lt;\/script&gt;"/);
  assert.equal(markdown.match(/<iframe /g).length, 2);
  assert.match(markdown, /<div class="nb-output" v-pre><pre>a&#10;&#10;b<\/pre><\/div>/);
  assert.match(markdown, /::: info Widget/);
  assert.match(markdown, /````text\n```\n````/);
});

test("only HTML that can't run anything leaves the frame", () => {
  const show = (html) => output({ output_type: "display_data", data: { "text/html": `<style></style>${html}`, "text/plain": "a <b>\n\nc" } }, "p", new Map());
  for (const html of ["<script>x</script>", '<img src="x"onerror=x()>', "<svg/onload=x()>", '<a href="javascript:x()">a</a>', "<iframe></iframe>",
    '<link rel="stylesheet" href="x">', "<object data=x></object>", "<embed src=x>", '<meta http-equiv="refresh" content="0">', '<base href="x">',
    '<a href="java&#115;cript:x()">a</a>', '<a href="java&#x73;cript:x()">a</a>', '<a href="java&Tab;script:x()">a</a>', '<a href="java\nscript&colon;x()">a</a>']) {
    assert.match(show(html), /^<iframe [^>]*sandbox="allow-scripts"/, html);
  }
  assert.match(show("<b>x</b>"), /v-pre><b>x<\/b><\/div>$/);
});

test("HTML with its own styles is in the page, with no script, and its styles stay with it", () => {
  const show = (html) => output({ output_type: "display_data", data: { "text/html": html } }, "p", new Map());
  const card = show('<style>\nb{color:red}\n\ni{}</style><div\n title="t"><pre>1\n\n2</pre></div>');
  // The class is the same on both, or the rules would reach nothing.
  assert.match(card, /^<style>\n\.(nb-css-[0-9a-f]{8}) \{\nb\{color:red\}\n\ni\{\}\n\}\n<\/style>\n\n<div class="nb-output nb-html vp-raw \1" v-pre>/);
  assert.ok(card.endsWith('<div  title="t"><pre>1&#10;&#10;2</pre></div></div>'));
  // These can't be nested in the class.
  for (const at of ["import", "keyframes", "font-face", "charset", "namespace", "property"]) {
    assert.throws(() => show(`<style>@${at} x{}</style><b>x</b>`), new RegExp(`styles use @${at},`));
  }
  assert.throws(() => show("<style>b{}</style><style>i{}<b>x</b>"), /isn't closed/);
});

test("a page has each output stylesheet once", () => {
  const card = (css, body) => ({ output_type: "display_data", data: { "text/html": `<style>${css}</style>${body}` } });
  const { markdown } = render(nb([{ cell_type: "code", source: "x", outputs: [card("b{}", "<b>1</b>"), card("i{}", "<i>2</i>"), card("b{}", "<b>3</b>")] }]), "x.ipynb");
  assert.equal(markdown.match(/^<style>$/gm).length, 2);
  assert.equal(markdown.match(/ nb-html /g).length, 3);
});

test("a TeX output renders as MathML, on one line", () => {
  const show = (tex) => output({ output_type: "display_data", data: { "text/latex": tex, "text/plain": "source" } }, "p", new Map());
  assert.match(show("$$\\frac{a}\n{b}$$"), /^<div class="nb-output nb-math" v-pre><span class="katex"><math [^>]*display="block"[^\n]*<mfrac>[^\n]*<\/div>$/);
  const inline = show(["area $x^2$ <b>,\n", "\n", "$y$"]);
  assert.equal(inline.match(/<math /g).length, 2);
  assert.ok(!/display="block"|<b>|\n/.test(inline));
  assert.throws(() => show("$$\\frac{a$$"), /KaTeX/);
  assert.match(show("price \\$5 and \\$10"), />price \$5 and \$10<\/div>$/);
  assert.match(show("$\\$5$ or $$\\$6$$"), /<mi[^>]*>\$<\/mi><mn>5<\/mn>.* or .*display="block".*<mi[^>]*>\$<\/mi><mn>6<\/mn>/);
});

test("titleOf", () => {
  assert.equal(titleOf(nb([{ cell_type: "markdown", source: "text\n# Start Here\n" }]), "01 Start Here.ipynb"), "Start Here");
  assert.equal(titleOf(nb([]), "02 Web APIs.ipynb"), "Web APIs");
});

test("a journal's intro carries its prompts", async () => {
  const { journalIntro } = await import("./fetch-examples.mjs");
  const intro = journalIntro("fremont", "# Prompts: x\n\nIn order.\n\n1. Ask {{ }}\n");
  assert.match(intro, /examples\/journals\/fremont\)/);
  assert.match(intro, /<div v-pre>\n\n::: info What the person asked\nIn order\.\n\n1\. Ask \{\{ \}\}\n:::\n\n<\/div>/);
  const { markdown } = render(nb([{ cell_type: "markdown", source: "# T\nrest" }]), "journal-fremont.ipynb", intro);
  assert.ok(markdown.indexOf("What the person asked") > markdown.indexOf("# T"));
  assert.ok(markdown.indexOf("What the person asked") < markdown.indexOf("rest"));
});

// Plotly bundles (#1186): the figure is drawn in the browser (theme/plotly.ts).
const plotlyBundle = (title) => ({
  output_type: "display_data",
  data: {
    "application/vnd.plotly.v1+json": { data: [{ type: "scatter", x: [1], y: [2] }], layout: { title: { text: title } } },
    "text/html": '<div id="p"></div><script src="https://cdn.plot.ly/plotly-4.3.1.min.js"></script><script>Plotly.newPlot("p", [])</script>',
    "image/png": "AAAA",
    "text/plain": "Plotly figure: scatter\n\nwith a blank line and <b>markup</b> & {{ x }}",
  },
});
const unescape = (s) => s.replace(/&#10;/g, "\n").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&amp;/g, "&");

test("a Plotly output is a figure element and its summary, not an iframe, script or image", async () => {
  const { output } = await import("./fetch-examples.mjs");
  const title = 'a "quoted" <b>&amp;</b> {{ title }}\nline';
  const files = new Map();
  const md = output(plotlyBundle(title), "p", files);
  assert.match(md, /^<div class="nb-plotly" v-pre data-figure="[^"\n]*"><\/div>\n\n<pre class="nb-plotly-summary" v-pre>/);
  const figure = JSON.parse(unescape(md.match(/data-figure="([^"]*)"/)[1]));
  assert.equal(figure.layout.title.text, title);
  assert.ok(!/<iframe|<script|<img/i.test(md), md);
  assert.equal(files.size, 0);
  // The summary is escaped text, blank line included, inside a <pre> (which ends only at </pre>).
  assert.ok(md.includes("Plotly figure: scatter\n\nwith a blank line and &lt;b&gt;markup&lt;/b&gt; &amp; {{ x }}</pre>"), md);
});

test("a Plotly output without a text summary has just the figure", async () => {
  const { output } = await import("./fetch-examples.mjs");
  const o = plotlyBundle("t");
  delete o.data["text/plain"];
  const html = output(o, "p", new Map());
  assert.match(html, /<div class="nb-plotly"/);
  assert.doesNotMatch(html, /nb-plotly-summary/);
});

test("a page's Plotly cell keeps prose after it apart from the figure", async () => {
  const { withOutputs } = await import("./fetch-cell-api.mjs");
  const nb = { metadata: {}, cells: [{ cell_type: "code", source: "x", outputs: [plotlyBundle("t")] }] };
  const md = withOutputs("```ts cell\nx\n```\nAfter.\n", nb, "p", new Map());
  assert.match(md, /<\/pre>\n\nAfter\./);
  assert.match(md, /```\n\n<div class="nb-plotly"/);
});

test("a widget with no snapshot shows its bundle's HTML, when it has one", async () => {
  const { output } = await import("./fetch-examples.mjs");
  const widget = (data) => ({
    output_type: "display_data",
    data: { "application/vnd.jupyter.widget-view+json": { model_id: "m" }, "text/plain": "a form", ...data },
  });
  const files = new Map();
  assert.match(output(widget({ "text/html": "<table><tr><td>kind</td></tr></table>" }), "p", files), /^<div class="nb-output" v-pre>\n<table>/);
  assert.match(output(widget({ "text/html": "<style>b{}</style><b>x</b>" }), "p", files), /<div class="nb-output nb-html vp-raw /);
  assert.match(output(widget({}), "p", files), /^::: info Widget\n/);
});

const inMarkdown = (md) => output({ output_type: "display_data", data: { "text/markdown": md } }, "p", new Map());
const inCell = (md) => render(nb([{ cell_type: "markdown", source: md }]), "01 A.ipynb").markdown;

/** A page as VitePress renders it. */
async function html(markdown) {
  const { createMarkdownRenderer } = await import("vitepress");
  const md = await createMarkdownRenderer(fileURLToPath(new URL("..", import.meta.url)));
  return md.render(markdown, { path: "p.md", relativePath: "p.md", cleanUrls: true });
}

/** The TeX each <math> was drawn from. */
const annotations = (page) =>
  [...page.matchAll(/<annotation encoding="application\/x-tex">([\s\S]*?)<\/annotation>/g)].map(([, tex]) =>
    tex.replace(/&#(x?)([0-9a-f]+);/g, (_, x, n) => String.fromCharCode(parseInt(n, x ? 16 : 10))).replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&"));

test("$...$ and $$...$$ in Markdown are math, in an output and in a cell", () => {
  for (const show of [inMarkdown, inCell]) {
    const page = show("Inline $x^2$, then\n\n$$\ny_1\n$$");
    assert.equal(page.match(/<span class="nb-math">/g)?.length, 2);
    assert.equal(page.match(/<math [^>]*display="block"/g)?.length, 1);
    assert.deepEqual(annotations(page), ["x^2", "\ny_1\n"]);
    assert.doesNotMatch(page, /\$|<script/);
  }
});

test("math after a title is drawn, and the Markdown around it is as written", () => {
  const page = inCell("# The $n$ th\n\n**b** $n$ _i_");
  assert.match(page, /# The <span class="nb-math">/);
  assert.match(page, /\*\*b\*\* <span class="nb-math">.*<\/span> _i_/);
});

test("VitePress's Markdown leaves the math alone", async () => {
  const formulas = ["a_1 * b_2 *", "c_1 * d_2 *", "x_{i}", "y_{j}", "`q'", "\\text{:x: [a](b) www.example.com http://x.io {.c}}", "|x|", "\\|y\\|"];
  const [a, b, c, d, e, f, g, h] = formulas;
  const page = await html(inCell(`$${a}$ and $${b}$, $${c}$ $${d}$ $${e}$ $${f}$\n\n| one | two |\n|---|---|\n| $${g}$ | $${h}$ |`));
  assert.equal(page.match(/<math /g)?.length, formulas.length);
  assert.deepEqual(annotations(page), formulas);
  assert.doesNotMatch(page, /<em>|<code/);
  assert.equal(page.match(/<td[ >]/g)?.length, 2);
});

test("$ that is code, escaped, markup or a price stays as written", () => {
  for (const md of [
    "`$a$`",
    "`` ` $a$ ``",
    "```\n$a$\n\n$$b$$\n```",
    "````md\n```\n$a$\n```\n````",
    "  ~~~\n$a$\n\n  ~~~",
    "> ~~~\n> $a$\n> ~~~",
    "- ```sh\n  $ a $b$\n  ```",
    "1. ```sh\n   $ a $b$\n   ```",
    "- ~~~\n  $a$\n  ~~~",
    "> - ```sh\n>   $a$\n>   ```",
    "10. Run:\n\n    ```sh\n    echo \"$A$B\" $C&$D\n    ```",
    "- a\n  - b\n\n    ```sh\n    export PATH=$HOME/bin:$PATH\n    ```",
    "<CODE>$a$</CODE>",
    "```\n$a$ unclosed",
    "- ```\n  $a$ unclosed",
    "Text.\n\n    $a$\n\n    $b$",
    "<code>$a$</code> <pre>\n$a$\n</pre> <!-- $a$ --> <b title=\"$a$\">t</b>",
    "![$a$](i.png) [l](http://x.io/$a$) <http://x.io/$a$>",
    "\\$5 and \\$6",
    "$5 and $10, or $ a $",
    "$$",
  ]) {
    assert.equal(inMarkdown(md), `<div v-pre>\n\n${md.trim()}\n\n</div>`);
  }
});

test("math after code, a price or a list item is drawn, and so are the other TeX delimiters", () => {
  assert.deepEqual(annotations(inMarkdown("`a` $b$ costs $5, $c$")), ["b", "c"]);
  assert.deepEqual(annotations(inMarkdown("```\nx\n```\n\n$d$\n\n- item\n\n  $e$")), ["d", "e"]);
  assert.deepEqual(annotations(inMarkdown("$\\$1$")), ["\\$1"]);
  assert.deepEqual(annotations(inMarkdown("\\\\(a\\\\) \\\\[b\\\\]\n\n\\begin{matrix}c\\end{matrix}")), ["a", "b", "\\begin{matrix}c\\end{matrix}"]);
});

test("a code block in a list ends where it does on the page", () => {
  const page = inMarkdown("- ```sh\n  ls\n  ```\n\nafter $y$\n\n```\n$z$\n```\n\nend $w$");
  assert.deepEqual(annotations(page), ["y", "w"]);
  assert.match(page, /```\n\$z\$\n```/);
  assert.deepEqual(annotations(inMarkdown("> - ```\n>   $x$\n>   ```\n\n$y$")), ["y"]);
  assert.deepEqual(annotations(inMarkdown("- ```$x$``` is code\n\n$y$")), ["y"]);
});

test("a line of TeX that looks like a list item stays in the math", async () => {
  const page = await html(inMarkdown("$$\na\n- b\n$$"));
  assert.deepEqual(annotations(page), ["\na\n- b\n"]);
  assert.doesNotMatch(page, /<li>/);
});

test("display math in Markdown is a block that scrolls", () => {
  const css = postcss.parse(readFileSync(new URL("../.vitepress/theme/custom.css", import.meta.url), "utf8"));
  const [rule] = css.nodes.filter((n) => n.selectors?.includes('.vp-doc span.nb-math:has(math[display="block"])'));
  const declared = Object.fromEntries((rule?.nodes ?? []).filter((n) => n.type === "decl").map((d) => [d.prop, d.value]));
  assert.deepEqual(declared, { display: "block", "overflow-x": "auto", "padding-block": "4px" });
});

test("math doesn't cross a blank line", () => {
  for (const md of ["$a\n\nb$", "$$a\n\nb$$"]) assert.equal(inMarkdown(md), `<div v-pre>\n\n${md}\n\n</div>`);
});

test("TeX in Markdown that KaTeX can't read fails", () => {
  assert.throws(() => inMarkdown("$\\frac{1$"), /KaTeX parse error/);
  assert.throws(() => inCell("$$\\nope$$"), /KaTeX parse error/);
});

test("Start Here's formula keeps its backslash and draws as math", async () => {
  const file = "01 Start Here.ipynb";
  const saved = JSON.parse(readFileSync(new URL(`../../apps/web/examples/${file}`, import.meta.url), "utf8"));
  const found = saved.cells.flatMap((c) => c.outputs ?? []).map((o) => [o.data?.["text/markdown"] ?? []].flat().join("")).filter((md) => md.includes("Kepler"));
  assert.equal(found.length, 1);
  assert.match(found[0], /\$T\^2 \\propto a\^3\$/);
  const page = await html(render(saved, file).markdown);
  assert.match(page, /<mo>∝<\/mo>/);
});
