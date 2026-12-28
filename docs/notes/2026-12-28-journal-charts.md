## 2026-12-28, Charts on the agent journal pages (#1483)

All 11 charts on the two agent journal pages showed as broken images. The
SVG saved in those notebooks comes from an HTML DOM, so it has no `xmlns`,
and a browser doesn't draw such a file in an `<img>`. The file itself loads
with a 200, so neither the build nor the smoke test noticed.
`fetch-examples.mjs` now adds the namespace when it writes the file, as the
published-page export already did.
