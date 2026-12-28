## 2026-12-28, Docs: math in Markdown is drawn (#1458)

- Start Here's `ganymede.md` formula showed `propto`: the template is read as
  JavaScript, so `\p` lost its backslash. A TeX backslash in a template needs
  `\\`.
- The site drew math only for `text/latex` outputs, so `$...$` in a Markdown
  output showed as source. A plugin in the site's Markdown parser
  (`docs/.vitepress/math.ts`) now draws `$...$` and `$$...$$` on every page but
  this log, by the apps' rules for prices.
- Lesson: the first version replaced math in the Markdown before VitePress
  parsed it, and two reviews kept finding code blocks it changed. The parser
  already knows what is code.
- Not drawn: `\(...\)`, `\[...\]` and a bare `\begin{...}`, which the apps draw.
  A `|` in a table cell's math splits the cell; write `\vert`.
