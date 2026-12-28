// Draws $...$ and $$...$$ in Markdown as math, as GitHub, JupyterLab and the
// apps do. The math is MathML from KaTeX, which browsers draw with no script,
// as for a text/latex output (../scripts/fetch-examples.mjs, mathHTML). It is
// part of the Markdown parser, so a dollar sign in code, a link's address or
// HTML is not math, and a page's published Markdown copy keeps the TeX.
import katex from "katex";
import type { MarkdownRenderer } from "vitepress";

// What the search for a closing $ steps over: an escaped character, a code
// span, a link's address, an autolink and an HTML tag.
const opaque =
  /\\[\s\S]|(`+)(?!`)[\s\S]*?(?<!`)\1(?!`)|\]\([^()\s]*\)|<[a-z][a-z+.-]*:[^\s<>]*>|<\/?[a-z][\w-]*(?:\s+[\w:@.-]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'=<>`]+))?)*\s*\/?>/iy;

const dollars = (text: string, at: number) => /^\$*/.exec(text.slice(at))![0].length;

/**
 * Where the math that `size` dollar signs open at `from` closes in `text`, or
 * -1. A $ in braces closes nothing (\text{for $n$}). As in the apps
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
    if (skipped) i += skipped[0].length - 1;
    else if (text[i] === "{") depth++;
    else if (text[i] === "}") depth--;
    else if (text[i] === "$" && depth <= 0) {
      const run = dollars(text, i);
      if (run === size) return size === 2 || (!/\s/.test(text[i - 1]) && !/\d/.test(text[i + 1] ?? "")) ? i : -1;
      if (size === 1) return -1;
      i += run - 1;
    }
  }
  return -1;
}

// The development log quotes dollar signs from bug reports, so it stays as
// written.
const skip = (env: { relativePath?: string }) => env.relativePath === "notes.md";

/** Adds math to `md`. TeX that KaTeX can't read fails the build. */
export function math(md: MarkdownRenderer): void {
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
    { alt: ["paragraph", "reference", "blockquote"] },
  );

  md.renderer.rules.math_inline = md.renderer.rules.math_block = (tokens, i) => {
    const { tag, content, markup } = tokens[i];
    return `<${tag} class="nb-math" v-pre>${katex.renderToString(content, { displayMode: markup === "$$", output: "mathml" })}</${tag}>`;
  };

  // An image's description is text only: there, math is its source.
  const asText = md.renderer.renderInlineAsText;
  md.renderer.renderInlineAsText = function (tokens, options, env) {
    const source = tokens.map((t) => (t.type === "math_inline" ? { ...t, type: "text", content: t.markup + t.content + t.markup } : t));
    return asText.call(this, source as typeof tokens, options, env);
  };
}
