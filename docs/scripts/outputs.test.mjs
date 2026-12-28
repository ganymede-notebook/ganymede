// Pages in docs/ that show what their examples gave (.vitepress/outputs.ts, #1448).
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createMarkdownRenderer } from "vitepress";
import config from "../.vitepress/config.mts";
import { outputsPlugin, pageWithOutputs } from "../.vitepress/outputs.ts";

const docs = fileURLToPath(new URL("../", import.meta.url)).replace(/\/$/, "");
const page = `${docs}/python-client.md`;
const run = (source, id) => {
  const watched = [];
  const out = outputsPlugin(docs).transform.call({ addWatchFile: (f) => watched.push(f) }, source, id);
  return { out, watched };
};

test("the Python client page shows what its cells gave", () => {
  const { out, watched } = run(readFileSync(page, "utf8"), `${page}?vue`);
  assert.deepEqual(watched, [`${docs}/notebooks/python-client.ipynb`]);
  assert.ok(!/^```python cell|^<!-- notebook:/m.test(out));
  assert.match(out, /^```text\nweekday_drop = -0\.19\n/m);
  assert.match(out, /<caption>Crossings<\/caption>/);
});

// Without the plugin the site still builds, and shows no outputs.
test("the site's config runs the plugin, before VitePress reads the page", () => {
  const plugin = config.vite.plugins.find((p) => p.name === "ganymede:outputs");
  assert.equal(plugin?.enforce, "pre");
  assert.match(plugin.transform.call({ addWatchFile() {} }, readFileSync(page, "utf8"), page), /<caption>Crossings<\/caption>/);
});

// Tested in math.test.mjs. Here, as only one test file may load the config: it
// writes images as it loads, and the files run at the same time.
test("the site's config draws math in Markdown", async () => {
  const md = await createMarkdownRenderer(docs, config.markdown);
  assert.match(md.render("$x$", { path: page, relativePath: "python-client.md", cleanUrls: true }), /<math /);
});

test("an image output is refused, as nothing would write its file", () => {
  const dir = mkdtempSync(join(tmpdir(), "outputs-"));
  const outputs = [{ output_type: "display_data", metadata: {}, data: { "image/png": "iVBORw0KGgo=" } }];
  writeFileSync(join(dir, "x.ipynb"), JSON.stringify({ metadata: {}, cells: [{ cell_type: "code", metadata: {}, source: "plot()", outputs }] }));
  const markdown = "<!-- notebook: x.ipynb -->\n\n# X\n\n```python cell\nplot()\n```\n";
  assert.throws(() => pageWithOutputs(markdown, join(dir, "x.md")), /can't show an image output yet/);
  rmSync(dir, { recursive: true });
});

test("a changed example fails until it is run again", () => {
  const changed = readFileSync(page, "utf8").replace("range(400, 500)", "range(1, 101)");
  assert.throws(() => run(changed, page), /isn't in its notebook as written/);
});

test("other pages are left alone", () => {
  assert.equal(run("# A\n", `${docs}/install.md`).out, undefined);
  assert.equal(run(readFileSync(page, "utf8"), `${docs}/ganymede-ui/x.md`).out, undefined);
});
