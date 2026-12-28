// Draws $...$ and $$...$$ in Markdown as math, as GitHub, JupyterLab and the
// apps do. The math is MathML from KaTeX, which browsers draw with no script,
// as for a text/latex output (../scripts/fetch-examples.mjs, mathHTML). It is
// part of the Markdown parser, so code, links and HTML are never taken for
// math, and a page's published Markdown copy keeps the TeX.
import katex from "katex";
import type { MarkdownRenderer } from "vitepress";

// A backslash takes the next character with it, so \$ ends no math. As in
// the apps (apps/web/src/lib/markdown-math.ts), a single $ has no space
// inside it and no digit after the closing one, so prices stay prices.
const inlineMath = /\$\$((?:\\[\s\S]|[^\\])+?)\$\$|\$(?!\s)((?:\\[\s\S]|[^\\$])+?)(?<!\s)\$(?!\d)/y;
const blockMath = /^\$\$((?:\\[\s\S]|(?!\$\$)[^\\])+)\$\$$/;

// The development log quotes dollar signs from bug reports, so it stays as
// written.
const skip = (env: { relativePath?: string }) => env.relativePath === "notes.md";

/** Adds math to `md`. TeX that KaTeX can't read fails the build. */
export function math(md: MarkdownRenderer): void {
  md.inline.ruler.before("escape", "math", (state, silent) => {
    if (state.src[state.pos] !== "$" || skip(state.env)) return false;
    inlineMath.lastIndex = state.pos;
    const found = inlineMath.exec(state.src.slice(0, state.posMax));
    if (!found) {
      // The second $ of an unclosed $$ opens nothing.
      if (state.src[state.pos + 1] !== "$") return false;
      if (!silent) state.pending += "$$";
      state.pos += 2;
      return true;
    }
    if (!silent) {
      const token = state.push("math", "span", 0);
      token.content = found[1] ?? found[2];
      token.meta = { display: found[1] !== undefined };
    }
    state.pos += found[0].length;
    return true;
  });

  // Display math on lines of its own, so that a line of TeX that looks like a
  // list item or a heading stays TeX. A blank line ends it.
  md.block.ruler.before(
    "fence",
    "math_block",
    (state, start, end, silent) => {
      if (state.sCount[start] - state.blkIndent >= 4 || skip(state.env)) return false;
      if (!state.src.startsWith("$$", state.bMarks[start] + state.tShift[start])) return false;
      for (let line = start; line < end && !state.isEmpty(line) && state.sCount[line] >= state.blkIndent; line++) {
        const found = blockMath.exec(state.getLines(start, line + 1, state.blkIndent, false).trim());
        if (!found) continue;
        if (!silent) {
          const token = state.push("math", "div", 0);
          token.block = true;
          token.content = found[1];
          token.meta = { display: true };
          token.map = [start, line + 1];
          state.line = line + 1;
        }
        return true;
      }
      return false;
    },
    { alt: ["paragraph", "reference", "blockquote"] },
  );

  md.renderer.rules.math = (tokens, i) => {
    const { tag, content, meta } = tokens[i];
    return `<${tag} class="nb-math" v-pre>${katex.renderToString(content, { displayMode: meta.display, output: "mathml" })}</${tag}>`;
  };
}
