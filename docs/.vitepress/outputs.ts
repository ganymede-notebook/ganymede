import fs from "node:fs";
import path from "node:path";
import type { Plugin } from "vite";
import { notebookOf, withOutputs } from "../scripts/fetch-cell-api.mjs";

/**
 * A page in docs/ that names a notebook (<!-- notebook: ... -->), with the
 * outputs its cells saved there after them. The copied pages (cell-api/,
 * ganymede-ui/) got theirs when they were copied, and name none.
 */
export function pageWithOutputs(markdown: string, page: string): { markdown: string; notebook?: string } {
  const named = notebookOf(markdown);
  if (!named) return { markdown };
  const notebook = path.resolve(path.dirname(page), named);
  const files = new Map<string, unknown>();
  const out = withOutputs(markdown, JSON.parse(fs.readFileSync(notebook, "utf8")), path.basename(page, ".md"), files);
  // The other pages write images beside their copy; there is no copy here.
  if (files.size) throw new Error(`${page}: a page in docs/ can't show an image output yet`);
  return { markdown: out, notebook };
}

export function outputsPlugin(docsDir: string): Plugin {
  return {
    name: "ganymede:outputs",
    enforce: "pre",
    transform(code, id) {
      const page = id.split("?")[0];
      if (path.dirname(page) !== docsDir || !page.endsWith(".md")) return;
      const { markdown, notebook } = pageWithOutputs(code, page);
      if (!notebook) return;
      this.addWatchFile(notebook);
      return markdown;
    },
  };
}
