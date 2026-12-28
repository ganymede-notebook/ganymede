// Draws $...$ and $$...$$ in Markdown as math, as GitHub, JupyterLab and the
// apps do. The math is MathML from KaTeX, which browsers draw with no script,
// as for a text/latex output (../scripts/fetch-examples.mjs, mathHTML). It is
// part of the Markdown parser, so math never starts in code, a link's address
// or HTML, and a page's published Markdown copy keeps the TeX.
import katex from "katex";
import type { MarkdownRenderer } from "vitepress";

// What the search for a closing $ reads whole: an escaped character, a code
// span, a link's plain address, an autolink and an HTML tag.
const opaque =
  /\\[\s\S]|(`+)(?!`)[\s\S]*?(?<!`)\1(?!`)|\]\([^()\s]*\)|<[a-z][a-z+.-]*:[^\s<>]*>|<\/?[a-z][\w-]*(?:\s+[\w:@.-]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'=<>`]+))?)*\s*\/?>/iy;

const dollars = (text: string, at: number) => /^\$*/.exec(text.slice(at))![0].length;

/**
 * Where the math that `size` dollar signs open at `from` closes in `text`, or
 * -1. A $ in braces closes nothing (\text{for $n$}), and any other $ on the
 * way, such as one in a code span, means this isn't math. As in the apps
 * (apps/web/src/lib/markdown-math.ts), a single $ has no space inside it and
 * no digit after the closing one, so prices stay prices.
 */
function closing(text: string, from: number, size: number): number {
  const start = from + size;
  if (size === 1 && /\s/.test(text[start] ?? " ")) return -1;
  let depth = 0;
  for (let i = start; i < text.length; i++) {
    opaque.lastIndex = i;
    const skipped = opaque.exec(text);
    if (skipped) {
      if (text[i] !== "\\" && skipped[0].includes("$")) return -1;
      i += skipped[0].length - 1;
    } else if (text[i] === "{") depth++;
    else if (text[i] === "}") depth--;
    else if (text[i] === "$" && depth === 0) {
      if (dollars(text, i) !== size || !text.slice(start, i).trim()) return -1;
      return size === 2 || (!/\s/.test(text[i - 1]) && !/\d/.test(text[i + 1] ?? "")) ? i : -1;
    }
  }
  return -1;
}

/** Whether display math that opens in `text` is still open at its end. */
function open(text: string): boolean {
  for (let i = text.indexOf("$$"); i !== -1; ) {
    const close = closing(text, i, 2);
    if (close === -1) return true;
    i = text.indexOf("$$", close + 2);
  }
  return false;
}

/**
 * Adds math to `md`. TeX that KaTeX can't read fails the build, except on the
 * cell-api/ pages, which are copied at each build, some from another
 * repository: there it stays as source, with a warning.
 */
export function math(md: MarkdownRenderer): void {
  // The page being rendered. VitePress renders a ::: container's title on its
  // own, with an env that doesn't name the page.
  let rendering: string | undefined;
  const pageOf = (env: { relativePath?: string }) => env.relativePath ?? rendering;
  const render = md.renderer.render;
  md.renderer.render = function (tokens, options, env) {
    const outer = rendering;
    rendering = pageOf(env);
    try {
      return render.call(this, tokens, options, env);
    } finally {
      rendering = outer;
    }
  };
  // The development log quotes dollar signs from bug reports, so it stays as
  // written.
  const skip = (env: { relativePath?: string }) => pageOf(env) === "notes.md";

  md.inline.ruler.before("escape", "math_inline", (state, silent) => {
    const { src, pos } = state;
    if (src[pos] !== "$" || skip(state.env)) return false;
    const size = dollars(src, pos);
    const end = size > 2 ? -1 : closing(src.slice(0, state.posMax), pos, size);
    if (end === -1) {
      // The rest of an unclosed $$ opens nothing.
      if (!silent) state.pending += "$".repeat(size);
      state.pos += size;
      return true;
    }
    if (!silent) {
      const token = state.push("math_inline", "span", 0);
      token.content = src.slice(pos + size, end);
      token.markup = "$".repeat(size);
    }
    state.pos = end + size;
    return true;
  });

  // Display math on lines of its own, so that a line of TeX that looks like a
  // list item or a heading stays TeX. A blank line ends it.
  md.block.ruler.before(
    "fence",
    "math_block",
    (state, start, end, silent) => {
      if (skip(state.env)) return false;
      if (dollars(state.src, state.bMarks[start] + state.tShift[start]) !== 2) return false;
      // In a paragraph, this may be the end of math that began mid-line.
      if (silent && open(state.getLines(state.line, start, state.blkIndent, false))) return false;
      for (let line = start; line < end && !state.isEmpty(line) && state.sCount[line] >= state.blkIndent; line++) {
        const text = state.getLines(start, line + 1, state.blkIndent, false).trim();
        const close = closing(text, 0, 2);
        if (close === -1) continue;
        if (close + 2 !== text.length) return false;
        if (!silent) {
          const token = state.push("math_block", "div", 0);
          token.block = true;
          token.content = text.slice(2, close);
          token.markup = "$$";
          token.map = [start, line + 1];
          state.line = line + 1;
        }
        return true;
      }
      return false;
    },
    { alt: ["paragraph", "blockquote"] },
  );

  // VitePress renders a page more than once a build: each warning shows once.
  const warned = new Set<string>();
  md.renderer.rules.math_inline = md.renderer.rules.math_block = (tokens, i, _options, env) => {
    const { type, tag, content, markup } = tokens[i];
    try {
      return `<${tag} class="nb-math" v-pre>${katex.renderToString(content, { displayMode: markup === "$$", output: "mathml" })}</${tag}>`;
    } catch (error) {
      const page = pageOf(env);
      if (!(error instanceof katex.ParseError) || !page?.startsWith("cell-api/")) throw error;
      const source = markup + content + markup;
      const key = `${page}\n${source}`;
      if (!warned.has(key)) console.warn(`${page}: math left as source. ${error.message}`);
      warned.add(key);
      const element = type === "math_block" ? "p" : "span";
      return `<${element} v-pre>${md.utils.escapeHtml(source)}</${element}>`;
    }
  };

  // An image's description is text only: there, math is its source.
  const asText = md.renderer.renderInlineAsText;
  md.renderer.renderInlineAsText = function (tokens, options, env) {
    const source = tokens.map((t) => (t.type === "math_inline" ? { ...t, type: "text", content: t.markup + t.content + t.markup } : t));
    return asText.call(this, source as typeof tokens, options, env);
  };
}
