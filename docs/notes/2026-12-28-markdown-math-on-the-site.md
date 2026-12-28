## 2026-12-28, Docs: math in Markdown outputs is drawn (#1458)

- Start Here's `ganymede.md` formula showed `propto`: the template is read as
  JavaScript, so `\p` lost its backslash. A TeX backslash in a template needs
  `\\`.
- The example pages drew math only for `text/latex` outputs, so `$...$` in a
  Markdown output or cell showed as source. `withMath` in
  `docs/scripts/fetch-examples.mjs` now draws it as MathML.
- The apps' scanner (`apps/web/src/lib/markdown-math.ts`) finds the math, so
  prices, code and links are told apart from it as they are in the apps.
  `pages.yml` runs when that file changes.
- VitePress still reads the text between inline tags as Markdown, so the
  math's punctuation is written as character references.
- Known gaps, none on the site today: `$...$` in a bare URL is taken for math,
  and math that runs over lines in a quote keeps its `>` marks.
