## 2026-12-28, Docs: the API guide shows what its examples give (#1446)

The guide to `probe` showed code only, and its cards and form are the point.
Each `ts cell` example on the site now has its real output below it, from
`apps/web/docs/notebooks/probe.ipynb`, as the cell API pages do. Not
screenshots: text can be searched and copied, trees unfold, and one command
makes them again.

- `examples.mjs` runs the guide in the browser kernel with the example
  notebooks. A `view sends` comment sends the form's model what its view would,
  so the page has a form with an answer. cdp-kernel's docs runner has the same
  comment for its widgets.
- The output's own styles used to put it in a sandboxed frame 280 pixels high,
  because the page can't measure a frame of another origin. HTML that can't run
  anything now goes in a shadow root, which keeps its styles in and is as tall
  as it needs. HTML with a script, a handler or a `javascript:` link stays in
  the frame, also when the link is written with character references. This changed the Document an API example page too.
- A widget on the page is not in a shadow root, so the page's styles for `code`
  and `details` reached into the form. Two rules in `custom.css` undo them.
