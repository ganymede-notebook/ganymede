## 2026-12-28, notebook outputs with their own styles (#1462)

- A `<style>` that can't work nested in a class stops the docs build: `html`,
  `body`, `:root`, `:host` and `:scope` selectors, every at-rule but `@media`,
  `@supports`, `@container` and `@layer` with a block, and CSS that doesn't
  parse.
- `<style media>` keeps its condition as an `@media` around the rules.
- An output that mentions `white-space` is wrapped in a `<pre>`, because Vue
  keeps whitespace only there; custom.css makes it look like the `<div>`.
- HTML that Vue can't compile, such as `<td>a<td>b`, stops the build with the
  notebook's name and where in the output.
- The Pages workflow runs when the probe's colours change, which
  contrast.test.mjs reads.
