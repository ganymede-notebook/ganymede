// Pages in docs/ that show what their examples gave (.vitepress/outputs.ts, #1448).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { outputsPlugin } from "../.vitepress/outputs.ts";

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

test("a changed example fails until it is run again", () => {
  const changed = readFileSync(page, "utf8").replace("range(400, 500)", "range(1, 101)");
  assert.throws(() => run(changed, page), /isn't in its notebook as written/);
});

test("other pages are left alone", () => {
  assert.equal(run("# A\n", `${docs}/install.md`).out, undefined);
  assert.equal(run(readFileSync(page, "utf8"), `${docs}/ganymede-ui/x.md`).out, undefined);
});
