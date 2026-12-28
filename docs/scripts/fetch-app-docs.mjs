// Copies the apps' docs (apps/web/docs/*.md, all but the dev log, and the
// images in apps/web/docs/images/) into docs/ganymede-ui/, which VitePress
// renders under /docs/ganymede-ui/: the path they had while the apps lived
// in that repository, so published links keep working. The copy is not
// committed; edit the pages in apps/web/docs/.
//
// A page that names a notebook (<!-- notebook: ... -->) shows, after each of
// its ```ts cell blocks, what that cell showed there, as the cell API pages
// do (fetch-cell-api.mjs). apps/web/scripts/examples.mjs runs the notebook.
//
//   npm run fetch-ui
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { notebookOf, withOutputs } from "./fetch-cell-api.mjs";

const docs = fileURLToPath(new URL("../", import.meta.url));
const src = join(docs, "../apps/web/docs");
const out = join(docs, "ganymede-ui");

rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });
if (existsSync(join(src, "images"))) {
  cpSync(join(src, "images"), join(out, "images"), { recursive: true });
  console.log("  images/");
}
for (const page of readdirSync(src).filter((f) => f.endsWith(".md") && f !== "notes.md").sort()) {
  let markdown = readFileSync(join(src, page), "utf8");
  const notebook = notebookOf(markdown);
  const files = new Map();
  if (notebook) {
    const nb = JSON.parse(readFileSync(join(src, notebook), "utf8"));
    markdown = withOutputs(markdown, nb, page.replace(/\.md$/, ""), files);
  }
  writeFileSync(join(out, page), markdown);
  for (const [name, body] of files) {
    mkdirSync(dirname(join(out, name)), { recursive: true });
    writeFileSync(join(out, name), body);
  }
  console.log(`  ${page}${files.size ? ` (${files.size} images)` : ""}`);
}
