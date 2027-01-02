## 2027-01-02, Copying over a file in the apps' SQL (#1653, #1657)

In the apps' TypeScript kernel, `copy ... to` a file DuckDB already had
reported success and kept the old content. A failed `copy` to a new name left
part of a file, which a later query read instead of the folder's.

- In a browser, duckdb-wasm writes a `copy` over an existing file to `tmp_<name>`
  and then renames it. The rename doesn't replace the old entry, and the new
  content is gone. Node's build writes real files and behaves differently.
- So the preload now has DuckDB write each `copy` to a temporary name, and
  registers the bytes under the target's name when it succeeds. A failed copy
  never touches the target. A copy can read the file it writes. It wraps
  `send` and `query` of DuckDB's connection, and runs the statements of a text
  with a `copy` one at a time.
- DuckDB kept blocks of a parquet file it had read and used them for the new
  content, which failed. Before the next statement, the preload now turns
  `enable_external_file_cache` off and on again, after a `copy` and after a
  `load` that reads a file of the folder again.
- File registrations and copies run one at a time, so two requests for one
  folder file can no longer mark it as written by a query (#1657).

What it can't do:

- A `copy` with `partition_by`, `per_thread_output`, `file_size_bytes`,
  `row_groups_per_file`, `return_files` or `return_stats` runs as written, as
  does one whose target isn't a string or a name. Those can still keep old
  content.
- A `copy` run through a prepared statement isn't changed.
- DuckDB won't drop the temporary file of a canceled copy until later. The next
  copy drops it.
