## 2026-12-28, Docs: math in Markdown outputs is drawn (#1458)

- Start Here's `ganymede.md` formula showed `propto`: the template is read as
  JavaScript, so `\p` lost its backslash. A TeX backslash in a template needs
  `\\`.
- The example pages drew math only for `text/latex` outputs, so `$...$` in a
  Markdown output or cell showed as source. `withMath` in
  `docs/scripts/fetch-examples.mjs` now draws it as MathML.
- VitePress still reads the text between inline tags as Markdown, so the
  math's punctuation is written as character references.
- A single `$` follows the apps' rules (no space inside, no digit after the
  closing one), so prices stay text. Math in an indented block stays as
  written, even where the block is part of a list item.
