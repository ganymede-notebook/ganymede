## 2027-01-02, Copying over a file in the apps' SQL (#1653, #1657)

In the apps' TypeScript kernel, `copy ... to` a file DuckDB already had
reported success and kept the old content. A failed `copy` to a new name left
part of a file, which a later query read instead of the folder's.

Cause: in a browser, duckdb-wasm writes a `copy` over an existing file to
`tmp_<name>` and then renames it. The rename doesn't replace the old entry, so
the new content is gone. Node's build writes real files and doesn't show it.

Fix, all in the preload's own wrappers (the tag, `query`, `load`, `close` and
the `%%sql` cell). The connection object isn't touched.

- A `copy` writes to a temporary name. On success its bytes are registered
  under the target's name, and the temporary file is dropped. A failed copy
  never touches the target, and neither does one that writes no file
  (`write_empty_file false` with no rows). Errors name the target.
- Only a text that is one statement beginning with `copy` is rewritten. A
  `%%sql` cell with such a copy runs its statements one at a time, so a later
  one reads the new file.
- A statement or `load` sent while a copy is queued or running waits for it.
  An interrupt ends the wait.
- DuckDB kept blocks of a parquet file it had read and used them for the new
  content, which failed. After a copy, and after a `load` reads a changed file
  of the folder again, the preload turns `enable_external_file_cache` off and
  on. With `lock_configuration` on it leaves it: a refused `set` would abort
  the open transaction and lose its rows.
- File registrations and copies take turns, so two requests for one folder
  file can no longer mark it as written by a query (#1657).
- `close` starts a new queue, as duckdb-wasm never settles what was pending
  when its worker ends. A copy that was running registers nothing. One that
  was still waiting runs on the new database.

What it can't do. These run as written and can still keep old content (#1670):

- a copy run on `ganymede.sql.connection()` itself, prepared statements
  included;
- a text of several statements, as `ganymede.sql.query` can send;
- a copy with `partition_by` (or `partition by`), `per_thread_output`,
  `file_size_bytes`, `row_groups_per_file`, `return_files`, `return_stats` or
  any `use_tmp_file` (turned off, it already replaces a file, and may write to
  a handle you registered);
- a target that isn't a single-quoted string, `name`, `name.ext` or a bound
  string of its own: for example a `sql.raw` fragment, or a `?` of
  `query(text, params)`;
- a URL, a backslash or a leading `~` in the target, or anything after it but
  options in parentheses or after `with`.

With `parquet_metadata_cache` turned on, reading a parquet file that a copy or
a `load` replaced can still fail, give wrong values or hang. Turning the setting
off and on doesn't clear it. Restarting the kernel does.

Also: with `enable_external_access` off and the target listed in
`allowed_paths`, a rewritten copy now fails, as the temporary name isn't
listed.
