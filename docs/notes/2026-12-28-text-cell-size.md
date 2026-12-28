## 2026-12-28, Text cell size (#1449)

Settings has a size for rendered Markdown, beside the Markdown font, on the
web and in the Mac and iPad apps. It is `markdownSize` in the code font
setting, clamped to 8 to 32. When unset, nothing changes.

- The page sets `--markdown-scale`, the size over 16 (a text cell's own
  size). The 16px base, h1 to h3 and the touch overrides are multiplied by it,
  so are h5 and tables, which JupyterLab fixes with a variable. Sizes in `em`
  follow on their own, math included.
- The 700px measure of a text cell is scaled too, so a line holds as many
  characters. The notebook column still caps it.
- Markdown outputs of code cells scale from their own 14px, including their
  code blocks. So do text cells and Markdown outputs in the journal view.
- Code cells, a text cell's editor (live preview too), the Quick Look preview,
  the reference pages, the agent panel and published pages don't follow it.
- The notebook isn't windowed and caches no cell heights, so an open notebook
  just lays out again.
- In the apps, the Markdown size and the agent text size share one stepper and
  Use Default Size button.
