import { test } from "node:test";
import assert from "node:assert/strict";
import { compileTemplate } from "vue/compiler-sfc";
import { readdirSync, readFileSync } from "node:fs";
import { cellOutputs, journalPage, output, render, slugOf, titleOf, widgetsOf } from "./fetch-examples.mjs";

const nb = (cells) => ({ metadata: { language_info: { name: "typescript" } }, cells });

test("slugOf", () => {
  assert.equal(slugOf("03 Charts and Diagrams.ipynb"), "03-charts-and-diagrams");
  // Renamed, at the address it had.
  assert.equal(slugOf("04 SQL with DuckDB.ipynb"), "04-duckdb");
});

test("Markdown cells are kept from Vue, and the source note follows the title", () => {
  const { markdown } = render(nb([{ cell_type: "markdown", source: ["# Title\n", "{{ x }}"] }]), "01 A.ipynb");
  assert.match(markdown, /^<div v-pre>\n\n# Title\n\n<\/div>\n\n> \[!NOTE\]/);
  assert.match(markdown, /<div v-pre>\n\n\{\{ x \}\}\n\n<\/div>\n$/);
  assert.match(markdown, /\[The notebook\]\(https:\/\/github\.com\/ganymede-notebook\/ganymede\/blob\/main\/apps\/web\/examples\/01%20A\.ipynb\)/);
});

test("a SQL cell is highlighted as SQL", () => {
  const code = (source) => ({ cell_type: "code", source, outputs: [] });
  const { markdown } = render(nb([code("%%sql --out a\nselect 1"), code("a.rows; // not %%sql")]), "01 A.ipynb");
  assert.match(markdown, /```sql\n%%sql --out a\nselect 1\n```/);
  assert.match(markdown, /```ts\na\.rows/);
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
  assert.equal(files.get("images/02-b-1.svg"), '<svg xmlns="http://www.w3.org/2000/svg"/>');
  assert.equal(files.get("images/02-b-2.png").toString(), "hi");
  assert.match(markdown, /<img src="\.\/images\/02-b-1\.svg"/);
  assert.match(markdown, /<div class="nb-output" v-pre>\n<b>1<\/b>\n<i>2<\/i>\n<\/div>/);
  assert.match(markdown, /sandbox="allow-scripts"[^>]*srcdoc="&lt;div&gt;&lt;\/div&gt;&lt;script&gt;alert\(1\)&lt;\/script&gt;"/);
  assert.equal(markdown.match(/<iframe /g).length, 2);
  assert.match(markdown, /<div class="nb-output" v-pre><pre>a&#10;&#10;b<\/pre><\/div>/);
  assert.match(markdown, /::: info Widget/);
  assert.match(markdown, /````text\n```\n````/);
});

test("an SVG file has the namespaces an <img> needs", () => {
  const file = (svg) => {
    const files = new Map();
    output({ output_type: "display_data", data: { "image/svg+xml": svg } }, "p", files);
    return files.get("images/p-1.svg");
  };
  const ns = 'xmlns="http://www.w3.org/2000/svg"';
  const xlink = 'xmlns:xlink="http://www.w3.org/1999/xlink"';
  // Only the root gets one.
  assert.equal(file('<svg width="1"><svg></svg></svg>'), `<svg ${ns} width="1"><svg></svg></svg>`);
  assert.equal(file('<?xml version="1.0"?>\n<svg\n width="1"/>'), `<?xml version="1.0"?>\n<svg ${ns}\n width="1"/>`);
  assert.equal(file('<svg><use xlink:href="#a"/></svg>'), `<svg ${ns} ${xlink}><use xlink:href="#a"/></svg>`);
  assert.equal(file(`<svg ${xlink}><use xlink:href="#a"/></svg>`), `<svg ${ns} ${xlink}><use xlink:href="#a"/></svg>`);
  // One that has them stays as it is.
  for (const svg of [`<svg ${ns}/>`, `<svg\n${ns} ${xlink}><use xlink:href="#a"/></svg>`,
    `<svg aria-label="a > b" ${ns}/>`, `<svg aria-label='a > b' ${ns}/>`]) assert.equal(file(svg), svg);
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

const html = (body) => ({ output_type: "display_data", data: { "text/html": body } });
const shown = (body) => output(html(body), "p", new Map());
const refused = /which can't be kept to the output$/;

test("only the at-rules that work nested are kept", () => {
  for (const at of ["@media screen", "@supports (display: grid)", "@container (width > 1px)", "@layer a", "@MEDIA screen"]) {
    assert.match(shown(`<style>${at} { b{} }</style><b>x</b>`), /<div class="nb-output nb-html /, at);
  }
  assert.throws(() => shown("<style>@-webkit-keyframes x { from{} }</style>"), /styles use @-webkit-keyframes,/);
  assert.throws(() => shown("<style>@media screen { @font-face {} }</style>"), /styles use @font-face,/);
  assert.throws(() => shown("<style>@layer a, b;</style>"), /styles use @layer with no block,/);
});

test("a selector for the page's root or body, or a host, stops the build", () => {
  for (const selector of ["html", "BODY", "html.dark .x", "a, body", "*|body", ":is(html, body) p", ":root", ":ROOT b", ":host", ":host(.a) b",
    ":host-context(.a)", ":scope > b"]) {
    for (const css of [`${selector}{}`, `@media screen { ${selector}{} }`, `b { ${selector}{} }`]) {
      assert.throws(() => shown(`<style>${css}</style><b>x</b>`), refused, css);
    }
  }
  for (const css of [".body{}", "#html{}", ".x-body{}", "tbody{}", "body-x{}", "x_html{}", ".ébody{}", "htmlé{}", '[data-a="html"]{}',
    "[body]{}", "[data-a=body]{}", '[data-a="]body"]{}', 'p:lang("html"){}', "p:lang('body'){}", ".a\\ body{}", "x::part(body){}",
    "x:state(html){}", "::highlight(body){}", "body_x{}", "body2{}", "a2body{}", '.a::before{content:"@import :root"}', ".a\\2c body{}", "/* html, body, :root */ b{}", "b /* html */ i{}", ".a:hosted{}"]) {
    assert.match(shown(`<style>${css}</style><b>x</b>`), /<div class="nb-output nb-html /, css);
  }
});

test("a stylesheet that doesn't parse stops the build", () => {
  assert.throws(() => shown("<style>b{</style><b>x</b>"), /Unclosed block/);
  assert.throws(() => shown("<style>b{}} i{}</style><b>x</b>"), /Unexpected }/);
  // Each <style> by itself: two halves don't make a whole.
  assert.throws(() => shown("<style>b{</style><style>}</style><b>x</b>"), /Unclosed block/);
});

test("a style's source map comment reads no file", () => {
  assert.match(shown("<style>b{}\n/*# sourceMappingURL=data:application/json;base64,bm8= */</style><b>x</b>"), /^<style>/);
});

test("a bracket, string or comment left open in a style stops the build", () => {
  // postcss takes this one, and a browser would read the rules after it as part of the condition.
  for (const css of ["@media (a {b{}}", "@media [a) {b{}}"]) assert.throws(() => shown(`<style>${css}</style>`), /isn't closed/, css);
  // Brackets in strings, escapes and comments are text.
  for (const css of ['b{content:"("}', "b{content:'\\'['}", "b{content:\"\\\"{\"}", ".a\\({}", "/* it's ( */b{}", "b{x:a(b[c],{d})}"]) {
    assert.match(shown(`<style>${css}</style>`), /^<style>/, css);
  }
});

test("a <style>'s media condition is kept", () => {
  const css = (tag) => shown(`${tag}b{}</style><b>x</b>`).match(/^<style>\n\.nb-css-\w+ \{\n([\s\S]*)\n\}\n<\/style>/)[1];
  const wrapped = (media) => `@media ${media} {\nb{}\n}`;
  assert.equal(css('<style media="print">'), wrapped("print"));
  assert.equal(css("<style MEDIA = 'print'>"), wrapped("print"));
  assert.equal(css("<style media=print>"), wrapped("print"));
  assert.equal(css('<style media="(width > 600px)">'), wrapped("(width > 600px)"));
  assert.equal(css("<style title='a>b' media=\"print\">"), wrapped("print"));
  assert.equal(css('<style media="screen and (min-width: 1px) &amp;&lt;&gt;&quot;&quot;&#39;&#39;">'), wrapped("screen and (min-width: 1px) &<>\"\"''"));
  assert.equal(css('<style media="print" media="screen">'), wrapped("print"));
  for (const tag of ["<style>", '<style media="">', '<style media=" ">', "<style media>", '<style data-media="print">', "<style title=\"media='print'\">"]) {
    assert.equal(css(tag), "b{}", tag);
  }
  for (const c of ["{", "}", ";", "{}", "(a", "a)", "(a]", "/*", "'", "&quot;"]) {
    assert.throws(() => shown(`<style media="print ${c}">b{}</style>`), /isn't a media query/, c);
  }
  assert.match(shown('<style media="print">b{}</style><style media="screen">i{}</style><style>u{}</style>'),
    /\{\n@media print \{\nb\{\}\n\}\n@media screen \{\ni\{\}\n\}\nu\{\}\n\}\n<\/style>/);
});

test("a line break in a pre-wrap element stays, through Vue", () => {
  const compiled = (markdown) => {
    const { code, errors } = compileTemplate({ source: markdown.replace(/^<style>[\s\S]*?<\/style>\n\n/, ""), filename: "p.vue", id: "p" });
    assert.deepEqual(errors, []);
    return code;
  };
  const body = '<div class="a">one\ntwo</div>';
  for (const out of [shown(`<style>.a{WHITE-SPACE:pre-wrap}</style>${body}`), shown('<div style="white-space: pre-wrap">one\ntwo</div>')]) {
    assert.match(out, /<pre class="nb-output[^"]*" v-pre>.*one&#10;two<\/div><\/pre>$/);
    assert.ok(compiled(out).includes('"one\\ntwo"'), compiled(out));
  }
  // Without it, the wrapper stays a <div>.
  assert.match(shown(`<style>.a{}</style>${body}`), /<div class="nb-output nb-html vp-raw nb-css-\w+" v-pre><div class="a">one&#10;two<\/div><\/div>$/);
  assert.equal(shown(body), `<div class="nb-output" v-pre>\n${body}\n</div>`);
  assert.equal(shown("<pre>a</pre>"), '<div class="nb-output" v-pre><pre>a</pre></div>');
});

test("any kind of line break in HTML is one line break", () => {
  for (const br of ["\r\n", "\r"]) {
    for (const source of ["<style>.a{white-space:pre}</style><b>one\ntwo</b>", '<b style="white-space:pre">one\ntwo</b>', "<pre>one\ntwo</pre>"]) {
      assert.equal(shown(source.replaceAll("\n", br)), shown(source));
      assert.match(shown(source), /one&#10;two/);
    }
    // Markdown ends the block at a line with </pre>.
    assert.doesNotMatch(shown(`<div style="white-space:pre-wrap"><pre>a</pre>${br}${br}**b**</div>`), /[\r\n]/);
  }
});

test("HTML that Vue can't compile stops the build, saying where", () => {
  const table = "<table><tr><td>a<td>b</table>";
  for (const body of [table, `<style></style>${table}`, `<pre>x</pre>${table}`]) {
    assert.throws(() => shown(body), /can't go in the page: Element is missing end tag\. Near ".*<td>a/, body);
  }
  // A script's frame is the browser's to parse.
  assert.match(shown(`<script></script>${table}`), /^<iframe /);
});

test("an output's error names the notebook, once", () => {
  const cells = [{ cell_type: "code", source: "x", outputs: [html("<p>a<p>b")] }];
  assert.throws(() => render(nb(cells), "01 A.ipynb"), (e) => {
    assert.match(e.message, /^01 A\.ipynb: an HTML output can't go in the page: /);
    assert.equal(e.message.match(/01 A/g).length, 1);
    assert.match(e.cause.message, /^an HTML output/);
    return true;
  });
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
  assert.match(show("$$a\\$$$"), /^<div class="nb-output nb-math" v-pre><span class="katex"><math [^>]*display="block"><semantics><mrow><mi>a<\/mi><mi[^>]*>\$<\/mi><\/mrow><annotation [^>]*>a\\\$<\/annotation><\/semantics><\/math><\/span><\/div>$/);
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

test("a cell's row of widgets has one note", () => {
  const view = "application/vnd.jupyter.widget-view+json";
  const state = (id) => ({ [id]: { model_module: "anywidget", state: { _esm: "export default {}" } } });
  const control = (id) => ({ output_type: "display_data", data: { [view]: { model_id: id } }, metadata: { docs: { state: {} } } });
  const result = { output_type: "display_data", data: { "text/plain": "result" }, metadata: {} };
  const nb = (...outputs) => ({
    metadata: { widgets: { "application/vnd.jupyter.widget-state+json": { state: { ...state("a"), ...state("b") } } } },
    cells: [{ cell_type: "code", source: "x", outputs }],
  });
  const notes = (...outputs) => {
    const { markdown } = render(nb(...outputs), "n.ipynb");
    assert.equal(markdown.match(/<div class="nb-widget"/g).length, 2);
    return markdown.match(/<p class="nb-note">/g).length;
  };
  assert.equal(notes(control("a"), control("b"), result), 1);
  assert.equal(notes(control("a"), result, control("b")), 2);
  const clicked = control("a");
  clicked.metadata.docs.view_sent = "a click";
  assert.equal(notes(clicked, control("b")), 2, "a note with more to say stays");
  assert.match(
    render(nb(clicked, control("b")), "n.ipynb").markdown,
    /<p class="nb-note">As the kernel left it after the docs build sent a click from the view\. This widget runs on this page alone: what you change doesn't reach the notebook's code\.<\/p>/,
  );
});

// Controls (ganymede.controls, #1628): widgets whose stylesheet styles .cdpk-control.
const viewType = "application/vnd.jupyter.widget-view+json";
const controlCss = ".cdpk-control { display: inline-flex; }";
const view = (id, snapshot) => ({ output_type: "display_data", data: { [viewType]: { model_id: id } }, metadata: snapshot ? { docs: snapshot } : {} });
const models = (states) => Object.fromEntries(Object.entries(states).map(([id, state]) =>
  [id, { model_module: "anywidget", state: { _esm: "export default {}", _css: controlCss, ...state } }]));
/** The panel for one control with `state`. */
const control = (state) => cellOutputs([view("c")], "p", new Map(), models({ c: state }), "https://x.test/n")[0];
const label = (state) => control(state).match(/<label class="nb-control">(.*)<\/label>/)[1];
const image = { output_type: "display_data", data: { "image/svg+xml": "<svg/>" } };
const stream = { output_type: "stream", text: "out" };

test("each kind of control is drawn locked, with its value", () => {
  assert.equal(label({ label: "Wheel", options: [{ label: "30 teeth", value: 30 }, { label: "52 teeth", value: 52 }], value: 52 }),
    '<span class="nb-label">Wheel</span> <select disabled><option>52 teeth</option></select>');
  assert.match(label({ options: ["a", "b"], value: "b" }), /<select disabled aria-label="Control"><option>b<\/option>/);
  // Deep equality, whatever the keys' order; a value no option has is JSON.
  const options = [{ label: "first", value: { a: 1, b: [2] } }];
  assert.match(label({ options, value: { b: [2], a: 1 } }), /<option>first<\/option>/);
  assert.match(label({ options, value: { a: 1 } }), /<option>\{&quot;a&quot;:1\}<\/option>/);
  // Fewer or more keys, another length, and an array against an object.
  for (const [theirs, value] of [[{ a: 1 }, { a: 1, b: 2 }], [{ a: 1, b: 2 }, { a: 1 }], [[1], [1, 2]], [[1, 2], [1]], [[1], { 0: 1 }], [{ 0: 1 }, [1]]]) {
    assert.doesNotMatch(label({ options: [{ label: "no", value: theirs }], value }), />no</, JSON.stringify([theirs, value]));
  }
  assert.equal(label({ label: "x", min: -1.9, max: 1.9, step: 0.1, value: 0.1 + 0.3, scale: "linear" }),
    `<span class="nb-label">x</span> <input type="range" disabled min="-1.9" max="1.9" step="any" value="${0.1 + 0.3}"> <span class="nb-readout">0.4</span>`);
  assert.equal(label({ label: "Filled", value: true }), '<input type="checkbox" disabled checked> <span class="nb-label">Filled</span>');
  assert.equal(label({ value: false }), '<input type="checkbox" disabled aria-label="Control">');
  assert.equal(label({ label: "Title", value: "A ring", placeholder: "", continuous: false }),
    '<span class="nb-label">Title</span> <input type="text" disabled value="A ring" placeholder="">');
  // A placeholder makes it text, even when the value looks like a colour.
  assert.match(label({ value: "#4f7cac", placeholder: "hex" }), /type="text"/);
  assert.equal(label({ label: "Color", value: "#4f7cac" }),
    '<span class="nb-label">Color</span> <input type="color" disabled value="#4f7cac"> <span class="nb-readout">#4f7cac</span>');
});

test("a log slider sits where the live one would", () => {
  // log10 of 0.001..1 is -3..0, so 0.1 is two thirds along.
  assert.match(label({ min: 0.001, max: 1, value: 0.1, scale: "log" }), /min="0" max="1000" step="any" value="667">.*>0\.1</);
  // Outside the scale, or with no logarithm, the thumb stops at an end.
  for (const [value, at] of [[0.0001, 0], [5, 1000], [0, 0], [-1, 0]]) {
    assert.match(label({ min: 0.001, max: 1, value, scale: "log" }), new RegExp(`value="${at}">.*>${value}<`), String(value));
  }
});

test("a control's text is escaped, on one line", () => {
  const nasty = '<b>"{{ x }}\r\n\n& y';
  for (const state of [{ label: nasty, value: true }, { options: [nasty], value: nasty }, { value: nasty, placeholder: nasty }]) {
    const md = control(state);
    assert.ok(!md.includes("<b>") && !md.includes('"{{') && !md.includes("\n\n") && !md.includes("\r"), md);
    assert.match(md, /&lt;b&gt;&quot;\{\{ x \}\}&#10;/);
    assert.match(md, /<div class="nb-controls" v-pre>/);
  }
});

test("a model of another shape runs as any widget does", () => {
  for (const state of [{}, { value: 3 }, { value: "x" }, { options: [1, 2], value: 1 }, { min: 1, max: 1, value: 1 },
    { min: 0, max: 1, value: 0.5, scale: "log" }, { value: "#4f7cac", placeholder: 1 }]) {
    const [md] = cellOutputs([view("c", { state })], "p", new Map(), models({ c: state }));
    assert.match(md, /^<div class="nb-widget"/, JSON.stringify(state));
  }
  // Without the controls' stylesheet it is someone's own widget.
  const own = models({ c: { value: true, _css: "" } });
  assert.match(cellOutputs([view("c", { state: { value: true } })], "p", new Map(), own)[0], /^<div class="nb-widget"/);
});

test("a control is drawn as of its own cell, or else as saved", () => {
  const widgets = models({ c: { value: true } });
  const md = (o) => cellOutputs([o], "p", new Map(), widgets)[0];
  assert.match(md(view("c")), /type="checkbox" disabled aria-label="Control" checked/);
  assert.match(md(view("c", { state: { value: false } })), /type="checkbox" disabled aria-label="Control">/);
});

test("controls share a panel with what they gave, and one note", () => {
  const widgets = { ...models({ a: { value: true }, b: { value: false } }), w: { model_module: "anywidget", state: { _esm: "x" } } };
  const a = view("a");
  const b = view("b");
  const show = (...outputs) => cellOutputs(outputs, "p", new Map(), widgets, "https://x.test/n");

  const withImage = show(a, b, image, stream);
  assert.equal(withImage.length, 2);
  assert.match(withImage[0], /^<div class="nb-panel">\n<div class="nb-controls" v-pre>\n<label.*\n<label.*\n<\/div>\n<p class="nb-note" v-pre>.*<\/p>\n\n<p class="nb-output"><img [^\n]*\n\n<\/div>$/);
  assert.equal(withImage[0].match(/nb-note/g).length, 1);

  // A stream, an error or a widget stays outside.
  for (const next of [stream, { output_type: "error", ename: "E", evalue: "v" }, view("w", { state: {} })]) {
    const blocks = show(a, next);
    assert.equal(blocks.length, 2);
    assert.match(blocks[0], /<\/p>\n<\/div>$/);
    assert.ok(!blocks[1].includes("nb-panel"));
  }
  assert.equal(show(a, b).length, 1);
  // Two runs of controls in a cell are two panels, each with its note.
  const two = show(a, image, stream, b, image);
  assert.deepEqual(two.map((m) => m.startsWith('<div class="nb-panel">')), [true, false, true]);
});

test("a panel's note says how to move the controls", () => {
  const widgets = models({ a: { value: true } });
  const note = (link, snapshot) => cellOutputs([view("a", snapshot)], "p", new Map(), widgets, link)[0].match(/<p class="nb-note" v-pre>(.*)<\/p>/)[1];
  assert.equal(note("https://x.test/n"),
    'This page shows saved output, so its controls are locked. To move them, open <a href="https://x.test/n" target="_blank" rel="noreferrer">the notebook</a> in Ganymede.');
  assert.equal(note(undefined), "This page shows saved output, so its controls are locked. To move them, run this code in a notebook.");
  assert.match(note(undefined, { state: { value: true }, view_sent: "a <click>" }), /^As the kernel left it after the docs build sent a &lt;click&gt; from the view\. This page shows/);
});

test("a panel says once what the docs build sent", () => {
  const widgets = models({ a: { value: true }, b: { value: false } });
  const snapshot = (value) => ({ state: { value }, view_sent: "a click" });
  const [md] = cellOutputs([view("a", snapshot(true)), view("b", snapshot(false))], "p", new Map(), widgets);
  assert.equal(md.match(/sent a click/g).length, 1, md);
});

test("the note links the notebook its page's intro does, and a cell-api page's has none", async () => {
  const saved = { widgets: { "application/vnd.jupyter.widget-state+json": { state: models({ a: { value: true } }) } } };
  const cells = [{ cell_type: "code", source: "x", outputs: [view("a")] }];
  const page = (...args) => render({ metadata: saved, cells }, ...args).markdown;
  assert.match(page("01 A.ipynb"), /<a href="https:\/\/github\.com\/ganymede-notebook\/ganymede\/blob\/main\/apps\/web\/examples\/01%20A\.ipynb"/);
  const journal = journalPage("x", { metadata: saved, cells }, "# Prompts: X\n\nDo it.");
  assert.equal(journal.title, "Journal: X");
  assert.match(journal.page.markdown, /<a href="https:\/\/github\.com\/ganymede-notebook\/ganymede\/tree\/main\/examples\/journals\/x"[^>]*>the notebook</);
  const { withOutputs } = await import("./fetch-cell-api.mjs");
  assert.match(withOutputs("```ts cell\nx\n```\nAfter.\n", { metadata: saved, cells }, "p", new Map()), /run this code in a notebook\.<\/p>\n<\/div>\n\nAfter\./);
});

test("no control in the example notebooks runs on a page, and the pages compile", () => {
  const dir = new URL("../../apps/web/examples/", import.meta.url);
  let controls = 0;
  for (const file of readdirSync(dir).filter((f) => f.endsWith(".ipynb"))) {
    const nb = JSON.parse(readFileSync(new URL(file, dir), "utf8"));
    const saved = widgetsOf(nb);
    const { markdown } = render(nb, file);
    for (const [, model] of markdown.matchAll(/<div class="nb-widget" v-pre data-model="([^"]*)"/g)) {
      assert.ok(!unescape(model).includes(".cdpk-control"), file);
    }
    const drawn = markdown.match(/<label class="nb-control">/g)?.length ?? 0;
    const views = nb.cells.flatMap((c) => c.outputs ?? []).map((o) => o.data?.[viewType]).filter(Boolean);
    assert.equal(drawn, views.filter((v) => String(saved[v.model_id]?.state._css).includes(".cdpk-control")).length, file);
    controls += drawn;
    for (const [panel] of markdown.matchAll(/<div class="nb-controls" v-pre>[\s\S]*?<\/p>/g)) {
      assert.deepEqual(compileTemplate({ source: panel, filename: "p.vue", id: "p" }).errors, [], file);
    }
  }
  assert.ok(controls > 10, `${controls} controls`);
});
