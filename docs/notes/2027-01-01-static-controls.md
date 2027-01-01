## 2027-01-01, controls on static pages (#1628)

A page with no kernel drew `ganymede.controls` as live widgets: moving one
changed nothing below it. Now the docs site and published HTML show each
control locked at its saved value, in one panel with the output it gave and
a note on why, with no script; the Markdown export gives the values as text.

The docs site draws them in `docs/scripts/fetch-examples.mjs`
(`cellOutputs`, which the cell API pages share), and the exporters in
`crates/ganymede-nbformat`. Other widgets still run on the site, and their
note says that nothing they change reaches the notebook's code.
