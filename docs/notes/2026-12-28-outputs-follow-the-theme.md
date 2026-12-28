## 2026-12-28, Docs: notebook outputs follow the theme (#1457)

- Tables from `ganymede.table` were unreadable in the dark theme: VitePress's
  dark rows with a light panel's dark text. HTML outputs, cards, math and the
  probe form now take the page's colours. Images, frames and other widgets were
  drawn for a light notebook and keep a light panel.
- A card with its own styles was put in a shadow root by a script, and its
  plain text showed where that was missing, such as in a saved or captured
  page. It is now plain HTML in the page. Its rules are nested in a class of
  their own, and `vp-raw` keeps VitePress's rules off it
  (`docs/postcss.config.mjs`).
- Lesson: look at a docs change in the dark theme too. The first check was in
  the light one only.
