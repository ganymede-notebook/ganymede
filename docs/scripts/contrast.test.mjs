// Text colours in the docs theme (docs/.vitepress/theme/custom.css) against
// the backgrounds VitePress draws them on, at WCAG AA's 4.5:1.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import postcss from "postcss";

const css = readFileSync(new URL("../.vitepress/theme/custom.css", import.meta.url), "utf8");

// The `--vp-c-*: #rrggbb` values of one theme's block.
function palette(selector) {
  const start = css.indexOf(`\n${selector} {`);
  assert.notEqual(start, -1, `${selector} is in custom.css`);
  const block = css.slice(start, css.indexOf("\n}", start));
  return Object.fromEntries([...block.matchAll(/--vp-c-([\w-]+): (#[0-9a-f]{6});/g)].map((m) => [m[1], m[2]]));
}

function luminance(hex) {
  const [r, g, b] = [1, 3, 5].map((i) => {
    const c = parseInt(hex.slice(i, i + 2), 16) / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrast(a, b) {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

test("contrast matches WCAG's own endpoints", () => {
  assert.equal(contrast("#000000", "#ffffff"), 21);
  assert.equal(contrast("#fbf9f5", "#fbf9f5"), 1);
});

// The probe package's green and red (its src/mod.ts), and what custom.css
// uses for them in the dark theme.
test("a card's green and red are at least 4.5:1 in both themes", () => {
  const probe = readFileSync(new URL("../../apps/web/packages/probe/src/mod.ts", import.meta.url), "utf8");
  for (const kind of ["ok", "bad"]) {
    const light = probe.match(new RegExp(`\\.gm-probe \\.${kind}\\{color:(#[0-9a-f]{6})`))[1];
    const dark = css.match(new RegExp(`html\\.dark :is\\(\\.gm-probe, \\.gm-probe-form\\) \\.${kind} \\{\\s*color: (#[0-9a-f]{6})`))[1];
    assert.ok(contrast(light, palette(":root").bg) >= 4.5, `${kind}, light`);
    assert.ok(contrast(dark, palette(".dark").bg) >= 4.5, `${kind}, dark`);
  }
});

test("the Pages workflow runs these tests when the probe's colours change", () => {
  const workflow = readFileSync(new URL("../../.github/workflows/pages.yml", import.meta.url), "utf8");
  // push's and pull_request's.
  const lists = [...workflow.matchAll(/^ +paths: \[(.*)\]$/gm)].map((m) => m[1].split(", "));
  assert.equal(lists.length, 2);
  for (const paths of lists) assert.ok(paths.includes("apps/web/packages/probe/src/mod.ts"), paths.join(", "));
});

// A light panel behind an output that takes the page's colours, or VitePress's
// dark rows in it, makes its text unreadable in one of the themes (#1457).
test("outputs drawn in the page's colours have no panel of their own", () => {
  const root = postcss.parse(css);
  // The declarations of the rule with exactly this selector.
  const rule = (selector, within = root) => {
    const found = within.nodes.filter((n) => n.type === "rule" && n.selector === selector);
    assert.equal(found.length, 1, `one rule for ${selector}`);
    return Object.fromEntries(found[0].nodes.filter((n) => n.type === "decl").map((d) => [d.prop, d.value]));
  };
  const light = [];
  root.walkDecls("background", (d) => {
    if (d.value === "#fff" && d.parent.selector.includes(".nb-")) light.push(d.parent.selector);
  });
  assert.deepEqual(light, [".vp-doc :is(p, iframe).nb-output", ".vp-doc .nb-widget", ".vp-doc .nb-panel", ".vp-doc .nb-plotly"]);
  assert.equal(rule(".vp-doc .nb-output:not(.nb-html) tr").background, "none");
  assert.equal(rule(".vp-doc .nb-output:not(.nb-html) th").background, "none");
  const form = rule(".vp-doc .nb-widget:has(.gm-probe-form)");
  assert.deepEqual(form, { background: "none", color: "inherit", "color-scheme": "inherit" });
  const phone = root.nodes.find((n) => n.type === "atrule" && n.params === "(max-width: 640px)" && n.toString().includes(".nb-output"));
  assert.ok(phone, "a rule for phones");
  assert.equal(rule(".vp-doc .nb-output:not(.nb-html) table", phone).width, "max-content");
});

// The controls' panel is white in both themes, so its text can't take the
// dark theme's colours, and nor can what VitePress draws an output with:
// table rows, code blocks, blockquotes, links and custom blocks.
test("a controls panel's text is at least 4.5:1 on its light backgrounds", () => {
  const root = postcss.parse(css);
  const value = (selector, prop) => {
    const found = root.nodes.find((n) => n.selector === selector)?.nodes.findLast((d) => d.prop === prop);
    assert.ok(found, `${selector} sets ${prop}`);
    return found.value;
  };
  const panel = (name) => value(".vp-doc .nb-panel", name);
  const colors = [panel("color"), value(".vp-doc .nb-panel .nb-note", "color")];
  for (const name of ["--vp-c-text-1", "--vp-c-text-2", "--vp-c-text-3", "--vp-c-brand-1", "--vp-c-brand-2",
    "--vp-code-color", "--vp-code-block-color", "--vp-code-lang-color", "--vp-code-link-color", "--vp-code-link-hover-color",
    "--vp-c-warning-1", "--vp-c-danger-1", "--vp-c-important-1",
    ...["info", "note", "tip", "important", "warning", "danger", "caution", "details"].map((k) => `--vp-custom-block-${k}-text`)])
    colors.push(panel(name));
  const backgrounds = ["#ffffff", panel("--vp-c-bg"), panel("--vp-c-bg-soft"), panel("--vp-code-bg"), panel("--vp-code-block-bg")];
  for (const c of colors)
    for (const bg of backgrounds) assert.ok(contrast(c, bg) >= 4.5, `${c} on ${bg} is ${contrast(c, bg).toFixed(2)}:1`);
  // The browser draws the controls for a light page, and a fenced block's
  // tokens take Shiki's light colours.
  assert.equal(panel("color-scheme"), "light");
  assert.equal(value("html.dark .vp-doc .nb-panel .vp-code span", "color"), "var(--shiki-light, inherit)");
  // A disabled control's text is what the page shows, so not faint.
  const disabled = '.vp-doc .nb-control :is(select, input[type="text"])';
  assert.equal(value(disabled, "opacity"), "1");
  assert.ok(contrast(value(disabled, "color"), "#ffffff") >= 4.5);
});

// VitePress's reset takes the edges off a control. The rule that puts them back
// weighs as much as the reset (one element), so a widget's own CSS still wins.
test("a widget's form controls look like controls", () => {
  const rules = postcss.parse(css).nodes.filter((n) => n.selector?.includes(".nb-widget") && /\bselect\b/.test(n.selector));
  assert.deepEqual(rules.map((r) => r.selector), [":where(.vp-doc .nb-widget) :is(select, input)"]);
  assert.deepEqual(Object.fromEntries(rules[0].nodes.map((d) => [d.prop, d.value])), {
    appearance: "revert",
    border: "revert",
    padding: "revert",
    background: "revert",
  });
});

// text-3 is the code blocks' language label and line numbers, which sit on
// bg-alt (#1210).
for (const [theme, selector] of [["light", ":root"], ["dark", ".dark"]]) {
  const colors = palette(selector);
  for (const text of ["text-1", "text-2", "text-3", "brand-1"]) {
    for (const bg of ["bg", "bg-alt", "bg-elv", "bg-soft"]) {
      test(`${theme}: ${text} on ${bg} is at least 4.5:1`, () => {
        assert.ok(colors[text] && colors[bg], `${text} and ${bg} are hex colours in ${selector}`);
        const ratio = contrast(colors[text], colors[bg]);
        assert.ok(ratio >= 4.5, `${colors[text]} on ${colors[bg]} is ${ratio.toFixed(2)}:1`);
      });
    }
  }
}
