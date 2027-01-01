// Math in Markdown (docs/.vitepress/math.ts), through VitePress's own
// renderer. outputs.test.mjs shows that the site's config adds it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import katex from "katex";
import postcss from "postcss";
import { createMarkdownRenderer } from "vitepress";
import { math } from "../.vitepress/math.ts";
import { render } from "./fetch-examples.mjs";

const docs = fileURLToPath(new URL("..", import.meta.url));
const md = await createMarkdownRenderer(docs, { config: math });
const html = (source, page = "p.md") => md.render(source, { path: `${docs}/${page}`, relativePath: page, cleanUrls: true });

/** The TeX each formula was drawn from. */
const drawn = (page) =>
  [...page.matchAll(/<annotation encoding="application\/x-tex">([\s\S]*?)<\/annotation>/g)].map(([, tex]) =>
    tex.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&#x27;/g, "'").replace(/&amp;/g, "&"));

test("$...$ is inline math and $$...$$ display math", () => {
  const page = html("Inline $x^2$ and $$y$$.\n\n$$\nz_1\n$$");
  assert.deepEqual(drawn(page), ["x^2", "y", "\nz_1\n"]);
  assert.equal(page.match(/<math [^>]*display="block"/g).length, 2);
  assert.match(page, /<p>Inline <span class="nb-math" v-pre><span class="katex"><math /);
  assert.match(page, /<\/p>\n<div class="nb-math" v-pre>/);
  assert.doesNotMatch(page, /\$|<script/);
});

test("Markdown leaves the TeX alone", () => {
  const formulas = ["a_1 * b_2 *", "c_1 * d_2 *", "x_{i}", "y_{j}", "a`b'", "\\text{:tada: [a](b) http://x.io {.c}}", "\\$1", "{{a}}"];
  const page = html(`${formulas.map((f) => `$${f}$`).join(" and ")}\n\n| one |\n|---|\n| $t$ |`);
  assert.deepEqual(drawn(page), [...formulas, "t"]);
  assert.doesNotMatch(page, /<em>|<code|<a |class="c"/);
});

test("a formula that ends its block keeps its last braces", () => {
  for (const source of ["Let $x_{i}$", "- item $x_{i}$", "# H $x_{i}$", "| a |\n|---|\n| $x_{i}$ |", "text $$x_{i}$$", "$$x_{i}$$"]) {
    assert.deepEqual(drawn(html(source)), ["x_{i}"], source);
  }
});

test("a dollar sign in braces or escaped is part of the TeX", () => {
  assert.deepEqual(drawn(html("$\\text{a$x$}$ and $\\text{for $n$, all}$")), ["\\text{a$x$}", "\\text{for $n$, all}"]);
  assert.deepEqual(drawn(html("$$a\\$$$ x")), ["a\\$"]);
});

test("an image's description keeps its dollar signs", () => {
  assert.match(html("![in $JUPYTER_PATH, then ($a) and $$b$$](https://x.io/i.png)"), /alt="in \$JUPYTER_PATH, then \(\$a\) and \$\$b\$\$"/);
});

test("display math on its own lines is one formula, whatever its lines look like", () => {
  assert.deepEqual(drawn(html("Text\n$$\na\n- b\n$$\nafter $c$")), ["\na\n- b\n", "c"]);
  assert.deepEqual(drawn(html("> $$\n> a\n> $$\n\n- $$\n  b\n  $$\n\n1. x\n\n   $$ c $$")), ["\na\n", "\nb\n", " c "]);
  assert.deepEqual(drawn(html("We have $$\na\n$$\nand $$\nb\n$$")), ["\na\n", "\nb\n"]);
  assert.deepEqual(drawn(html("We have $$a$$\n$$\n- b\n$$")), ["a", "\n- b\n"]);
  assert.deepEqual(drawn(html("See $$a$$ and $$\nb\n$$\nor $$\nc\n$$")), ["a", "\nb\n", "\nc\n"]);
  assert.match(html("> a\n$$x$$"), /<\/blockquote>\n<div class="nb-math"/);
  // Two on a line, or text after one: ordinary paragraphs.
  assert.deepEqual(drawn(html("$$a$$ and $$b$$")), ["a", "b"]);
  assert.match(html("$$a$$, then"), /<p><span class="nb-math"/);
  assert.deepEqual(drawn(html("> $a\n> b$")), ["a\nb"]);
});

test("code, links, HTML, escapes and prices are not math", () => {
  for (const source of [
    "`$a$` `` ` $a$ ``",
    "```\n$a$\n\n$$\nb\n$$\n```",
    "```md\n    ```\n$a$\n```",
    "10. Run:\n\n    ```sh\n    echo \"$A$B\" $C&$D\n    ```",
    "- ```sh\n  ls\n  ```\n\n  ~~~\n  $a$\n  ~~~",
    "> - ```sh\n>   $a$\n>   ```",
    "Text.\n\n    $$a$$\n\n    $b$",
    "- Run:\n\n      echo $A$ x",
    "[l](http://x.io/$a$) <http://x.io/$a$> http://x.io/?a=$b&c=$d ok",
    "<b title=\"$a$\">t</b> <!-- $a$ -->",
    "\\$5 and \\$6",
    "$5 and $10, $5-$10, or $ a $",
    "$$a$ b",
    "$ a$ x",
    "$a$$ b$",
    "Text\n    $$a",
    "Rated $$$ or $$ here, $$$x$$$",
    "It costs $5, set `$PRICE` to change it, or ``$ `X``.",
    "Pay $5 <b title=\"$a\">t</b>",
    "Pay $5 <b title='$a >'>t</b>",
    "Pay $5 at [shop](http://x.io/$a)",
    "Pay $5 at <http://x.io/$a>",
    "- $$a\n- b$$",
    "Pay $5 <B title=\"$a\">t</B>",
    "set `$a` to $5, `$PRICE`, or 6 US$",
    "$$ (Cafe, $15) and $$ (Bar)",
    "Fill $$ $$ here",
    "$a}b$ and $}$",
    "$a\n\nb$",
    "$$a\n\nb$$",
    "- $$a\n\nb$$",
  ]) {
    assert.doesNotMatch(html(source), /<math/, source);
  }
  assert.match(html("Pay $5 at [shop](http://x.io/$a)."), /<a href="http:\/\/x\.io\/\$a"/);
  assert.equal(html("[a $$b](x.md) c").match(/\$\$/g).length, 1);
  assert.match(html("$$a$ b"), /<p>\$\$a\$ b<\/p>/);
  assert.deepEqual(drawn(html("It costs $5, and $c$ [is $d$](x.md).")), ["c", "d"]);
});

test("the development log stays as written", () => {
  assert.doesNotMatch(html("$a$\n\n$$\nb\n$$\n\n::: tip $a$\nb\n:::", "notes.md"), /<math/);
});

test("TeX that KaTeX can't read fails", () => {
  for (const page of ["p.md", "x/cell-api/p.md", "cell-api.md"]) {
    assert.throws(() => html("$\\nope$", page), /KaTeX parse error/, page);
    assert.throws(() => html("$$\n\\nope\n$$", page), /KaTeX parse error/, page);
    assert.throws(() => html("::: tip $\\nope$\na\n:::", page), /KaTeX parse error/, page);
  }
  assert.throws(() => md.render("$\\nope$", {}), /KaTeX parse error/);
});

test("on a cell API page, TeX that KaTeX can't read stays as source, with one warning", (t) => {
  const warn = t.mock.method(console, "warn", () => {});
  const source = "Names such as $_ and x_$ are reserved.\n\nBut $y^2$ is drawn.\n\n$$\n\\nope\n$$";
  const render = () => html(source, "cell-api/widgets.md");
  const page = render();
  assert.equal(render(), page);
  assert.match(page, /<p>Names such as <span v-pre>\$_ and x_\$<\/span> are reserved\.<\/p>/);
  assert.match(page, /<p v-pre>\$\$\n\\nope\n\$\$<\/p>/);
  assert.deepEqual(drawn(page), ["y^2"]);
  const warnings = warn.mock.calls.map((call) => call.arguments.join(" "));
  assert.equal(warnings.length, 2);
  for (const warning of warnings) assert.match(warning, /^cell-api\/widgets\.md: .*KaTeX parse error/);
});

test("a container's title on a cell API page keeps bad TeX as source too, and names its page", (t) => {
  const warn = t.mock.method(console, "warn", () => {});
  for (const page of ["cell-api/widgets.md", "cell-api/charts.md"]) {
    assert.match(html("::: details Names $_ and y_$\na\n:::", page), /<summary>Names <span v-pre>\$_ and y_\$<\/span><\/summary>/);
    assert.match(warn.mock.calls.at(-1).arguments[0], new RegExp(`^${page}: `));
  }
  assert.equal(warn.mock.callCount(), 2);
  // The page isn't remembered after its render, also when that fails.
  assert.throws(() => md.render("$\\nope$", {}), /KaTeX parse error/);
  t.mock.method(katex, "renderToString", () => { throw new TypeError("not TeX"); });
  assert.throws(() => html("$x$", "cell-api/widgets.md"), /not TeX/);
  t.mock.restoreAll();
  assert.throws(() => md.render("$\\nope$", {}), /KaTeX parse error/);
});

test("math left as source is text to the browser and to Vue", (t) => {
  t.mock.method(console, "warn", () => {});
  const page = html('$\\nope <img src="x"> {{ a }} &$', "cell-api/charts.md");
  assert.match(page, /<p><span v-pre>\$\\nope &lt;img src=&quot;x&quot;&gt; \{\{ a \}\} &amp;\$<\/span><\/p>/);
  assert.doesNotMatch(page, /<img/);
});

test("Start Here's formula keeps its backslash, in its page and its Markdown copy", () => {
  const file = "01 Start Here.ipynb";
  const { markdown } = render(JSON.parse(readFileSync(new URL(`../../apps/web/examples/${file}`, import.meta.url), "utf8")), file);
  assert.match(markdown, /^Kepler's third law: .*\$T\^2 \\propto a\^3\$\.$/m);
  const page = html(markdown);
  // The Markdown's formula, then the next cell's `ganymede.tex`.
  assert.deepEqual(drawn(page), ["T^2 \\propto a^3", "T = 2\\pi \\sqrt{\\frac{a^3}{G M}}"]);
  assert.match(page, /<mo>∝<\/mo>/);
});

test("display math is a block that scrolls", () => {
  const css = postcss.parse(readFileSync(new URL("../.vitepress/theme/custom.css", import.meta.url), "utf8"));
  const [rule] = css.nodes.filter((n) => n.selectors?.includes('.vp-doc span.nb-math:has(math[display="block"])'));
  assert.ok(rule.selectors.includes(".vp-doc div.nb-math"));
  const declared = Object.fromEntries(rule.nodes.filter((n) => n.type === "decl").map((d) => [d.prop, d.value]));
  assert.deepEqual(declared, { display: "block", "overflow-x": "auto", "padding-block": "4px" });
});
