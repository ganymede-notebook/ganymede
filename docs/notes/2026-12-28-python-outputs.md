## 2026-12-28, Docs: the Python client's examples show what they give (#1448)

The Python client page and the in-app Python page show the output of their
`params`, `result` and `table` examples, from real runs, as the API guide does
(#1446).

- `docs/scripts/run-python.py` runs blocks marked `python cell` on ipykernel
  with this tree's client and saves a notebook. Pages in `docs/` are not copied
  first, so a Vite plugin (`.vitepress/outputs.ts`) adds the outputs as the
  page is built. A block that differs from its notebook fails the build and a
  test.
- The host API examples need a server, so theirs stay text blocks. The one for
  past runs now has the output of a real run.
- The ipywidgets button on the in-app page has no output: the site runs only
  anywidgets.
- The device docs show calls that open a dialog or return a value. None leaves
  a widget or a formatted output in the cell.
- The build passes without the plugin and shows no outputs, so a test reads the
  site's config. The Markdown copies for agents get the outputs too.
- TeX outputs are now drawn as math on the site, as MathML that KaTeX writes
  when the docs are built. cdp-kernel's docs do the same (cdp-kernel#638).
