## 2027-01-02, Copying over a file in the apps' SQL (#1653, #1657)

In the apps' TypeScript kernel, `copy ... to` a file DuckDB already had
reported success and kept the old content. A failed `copy` to a new name left
part of a file, which a later query read instead of the folder's.

- In a browser, duckdb-wasm writes a `copy` over an existing file to `tmp_<name>`
  and then renames it. The rename doesn't replace the old entry, and the new
  content is gone. Node's build writes real files and behaves differently.
- So the preload now has DuckDB write a `copy` to a temporary name, and
  registers the bytes under the target's name when it succeeds. A failed copy
  never touches the target, and neither does one that rightly writes no file
  (`write_empty_file false` with no rows). A copy can read the file it writes.
- Only a text that is one statement beginning with `copy` is rewritten. A
  `%%sql` cell runs its statements one by one, so each of its copies is. The
  preload doesn't split other texts: DuckDB gets them as written.
- A statement sent while a copy is queued or running goes after it.
- DuckDB kept blocks of a parquet file it had read and used them for the new
  content, which failed. Before the next statement, the preload now turns
  `enable_external_file_cache` off and on again, after a `copy` and after a
  `load` that reads a file of the folder again. It does so before a prepared
  statement is made or run too. Where DuckDB refuses (`lock_configuration`),
  the statement runs anyway.
- File registrations and copies run one at a time, so two requests for one
  folder file can no longer mark it as written by a query (#1657). `close`
  starts a new queue, as duckdb-wasm never settles what was pending when its
  worker ends.

What it can't do:

- Some copies run as written, and can still keep old content (#1670):
  - one in a text of several statements, as `jupyter.sql.query` can send;
  - one run through a prepared statement;
  - one with `partition_by` (or `partition by`), `per_thread_output`,
    `file_size_bytes`, `row_groups_per_file`, `return_files` or `return_stats`;
  - one whose target isn't a single-quoted string, `name` or `name.ext`, or has
    a backslash or a leading `~`;
  - one with anything after the target but options in parentheses or after
    `with`, such as `copy t to 'z.csv' csv header`.
- DuckDB holds the temporary file of a canceled copy until the next query. The
  next statement drops it.
