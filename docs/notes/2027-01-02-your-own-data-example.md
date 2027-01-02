## 2027-01-02, an example with a file of your own (#1646, #1645)

Every example loaded its data from the web or typed it in. **13 Your Own
Data** starts from `runs.csv`, a small made-up log with the usual mistakes:
mixed units, repeated rows, missing times, and one name spelled two ways.

- Opening the notebook in the page showed that its first cell failed: a `%%sql`
  cell couldn't read a file beside the notebook. The preload that fetches local
  files wrapped `ganymede.sql`, and cdp-kernel runs a `%%sql` cell with
  `__cdpk.sqlCell` instead. The preload now wraps both. The scripts that run
  the examples hand the file to DuckDB themselves, so they passed all along;
  only an end-to-end test shows this one.
- `__cdpk` is cdp-kernel's own object, not its public API. If it changes, the
  preload leaves `%%sql` cells as they were, and the end-to-end test in
  `offline-sql.spec.ts` fails.
- Open Example Notebooks now copies the `.csv` files in `examples/` too.
- A query that waits for its file reads the cell's signal before the wait.
  Without that, a cell stopped while DuckDB loads ran its statements later.
  And a file that a query wrote (`copy ... to`) exists only in DuckDB, so one
  of that name in the folder no longer replaces it, however often it is
  loaded. A file that came from the folder is read again by each `load`.
- In duckdb-wasm, `copy ... to` a file it already has reports success and
  leaves the old content (#1653).
- DuckDB is the only way the apps' TypeScript kernel reads a file beside the
  notebook without a picker. Arquero and ExcelJS take their data from a
  query's rows or a picked file.
