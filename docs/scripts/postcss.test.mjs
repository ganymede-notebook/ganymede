// The page's own rules stay off outputs that bring their styles (postcss.config.mjs).
import { test } from "node:test";
import assert from "node:assert/strict";
import postcss from "postcss";
import config from "../postcss.config.mjs";

test("VitePress's element rules skip vp-raw, and other stylesheets are left alone", async () => {
  const run = async (from) => (await postcss(config.plugins).process(".vp-doc table{display:block}", { from })).css;
  assert.match(await run("/x/node_modules/vitepress/dist/client/theme-default/styles/components/vp-doc.css"), /:not\(:where\(\.vp-raw/);
  assert.equal(await run("/x/custom.css"), ".vp-doc table{display:block}");
});
