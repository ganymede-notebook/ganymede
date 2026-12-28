// The page's own rules stay off outputs that bring their styles (postcss.config.mjs).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import postcss from "postcss";
import config from "../postcss.config.mjs";

test("VitePress's element rules skip vp-raw, and other stylesheets are left alone", async () => {
  const run = async (from) => (await postcss(config.plugins).process(".vp-doc table{display:block}", { from })).css;
  assert.match(await run("/x/node_modules/vitepress/dist/client/theme-default/styles/components/vp-doc.css"), /:not\(:where\(\.vp-raw/);
  assert.equal(await run("/x/custom.css"), ".vp-doc table{display:block}");
});

// An output that mentions white-space is in a <pre> (fetch-examples.mjs).
test("an output's <pre> looks like its <div>", () => {
  const read = (path) => postcss.parse(readFileSync(new URL(path, import.meta.url), "utf8"));
  const custom = read("../.vitepress/theme/custom.css");
  const declared = (root, selector) => {
    const found = root.nodes.filter((n) => n.type === "rule" && n.selector === selector);
    assert.equal(found.length, 1, `one rule for ${selector}`);
    return Object.fromEntries(found[0].nodes.map((d) => [d.prop, d.value.replace(/\s+/g, " ")]));
  };
  assert.deepEqual(declared(custom, "pre:where(.nb-output)"), { font: "inherit", "white-space": "inherit" });
  // VitePress gives inline code its look except in a <pre>.
  const vitepress = read("../node_modules/vitepress/dist/client/theme-default/styles/components/vp-doc.css");
  assert.deepEqual(declared(custom, ".vp-doc pre:where(.nb-output:not(.nb-html)) > code"), {
    ...declared(vitepress, ".vp-doc :not(pre, h1, h2, h3, h4, h5, h6) > code"),
    ...declared(vitepress, ".vp-doc :not(pre) > code"),
  });
});
