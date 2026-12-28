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
- It draws the two forms `text/latex` outputs use. LaTeX's other delimiters
  stay source. In a table cell, write `\vert` for `|`. Math with a line that
  looks like a list item needs its opening `$$` at the start of a line.
- Math in a heading is missing from the page's title, so keep it out of there.
