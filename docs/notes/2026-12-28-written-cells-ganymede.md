## 2026-12-28, the cells the app writes use `ganymede` (#1491)

The sample notebook, New Notebook from File and the DuckDB console's Export
to Notebook wrote `jupyter.sql` and `jupyter.md`. They now write `ganymede`.
This waited for the release that bundles cdp-kernel 0.22.0, since the apps
of 0.25.0 and earlier have no such name. A server's own cdp-kernel older
than 0.21.0 doesn't have it either: update it to run these notebooks there.
