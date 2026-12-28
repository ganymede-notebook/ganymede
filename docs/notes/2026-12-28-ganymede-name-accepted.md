## 2026-12-28, the `ganymede` name is accepted beside `jupyter` (#1370)

cdp-kernel 0.21.0 has `ganymede` as a second name of the `jupyter` object,
and will rename `docs/jupyter-reference.md` and its headings to match. This
repository now works with either, before and after. Published pages color
`ganymede.sql` templates, the site and the app take the reference under either
file name (`ganymede-reference.md` first), and `reference_read` finds an entry
asked for under either name. `reference.html` also follows a `#jupyter-…`
anchor to `#ganymede-…`, and back, so a saved tab or link survives the rename.
The page's address and id stay `jupyter`. The editor and the DuckDB loading
already match any `.sql` tag.
