// The apps' docs on the site (fetch-app-docs.mjs, #1446).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { pageOf } from "./fetch-app-docs.mjs";

const read = (page) => readFileSync(new URL(`../../apps/web/docs/${page}`, import.meta.url), "utf8");

test("the API guide shows what its cells gave", () => {
  const source = read("probe.md");
  const cells = source.match(/^```ts cell$/gm).length;
  const { markdown } = pageOf(source, "probe.md");
  assert.ok(cells > 10);
  assert.ok(!/^```ts cell|^<!-- notebook:/m.test(markdown));
  assert.ok(markdown.match(/^<div class="nb-output nb-html"/gm).length >= 8, "the cards");
  assert.equal(markdown.match(/^<div class="nb-widget"/gm).length, 1, "the form");
  assert.match(markdown, /sent a press of Send from the view/);
});

test("a page that names no notebook is as written", () => {
  const source = read("device.md");
  assert.deepEqual(pageOf(source, "device.md"), { markdown: source, files: new Map() });
});
