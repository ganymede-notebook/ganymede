## 2026-12-28, Docs: math in Markdown outputs is drawn (#1458)

- Start Here's `ganymede.md` formula showed `propto`: the template is read as
  JavaScript, so `\p` lost its backslash. A TeX backslash in a template needs
  `\\`.
- The example pages drew math only for `text/latex` outputs, so `$...$` in a
  Markdown output or cell showed as source. `withMath` in
  `docs/scripts/fetch-examples.mjs` now draws it as MathML.
- The apps' scanner (`apps/web/src/lib/markdown-math.ts`) finds the math, so
  prices are told apart from it as they are in the apps. `pages.yml` runs when
  that file changes. The scanner misses some fences in lists, which the apps
  repair after rendering; here they are blanked before it runs.
- Lesson: don't call VitePress's `createMarkdownRenderer` in a script its
  config imports. It keeps one renderer per process, so the build then ran
  without the config's own Markdown rules.
- VitePress still reads the text between inline tags as Markdown, so the
  math's punctuation is written as character references.
- The docs scripts now need Node 22.18, which runs that TypeScript file as it is.
- Known gaps, none on the site today: `$...$` in a bare URL is taken for math;
  math over several lines in a quote keeps its `>` marks; math indented four
  spaces in a list stays source; a heading's math is spelled out as HTML in its
  link's label; and a very long inline formula widens the page on a phone.
