## 2026-12-26, the run ledger, part 1 (#1303)

`POST /api/notebooks/run` and `notebooks.run` now record each run in
`ganymede_runs.db` (`ledger.rs`), and `GET`/`DELETE /api/runs` read and
remove the records. The host API's `runs.list` and `runs.get`, and
`ganymede execute --record` with `ganymede runs`, come next; they reuse
`Ledger::list` and its `keep` closure.

- A server that dies leaves rows at `running`. Each ledger that records
  holds a lock file named for its instance, and a row whose instance's lock
  can be taken is ended as `cancelled`. Lock files are made and removed
  inside a write transaction, so no cleanup can take a file between its
  creation and its lock.
- The row's guard comes back from `spawn_blocking` by value. A request
  dropped while the insert waits on a busy database drops the output, and
  the guard's drop ends the row.
- The database file is created `0600` by path before SQLite opens it.
  Opening a second descriptor on an existing database and closing it would
  drop the POSIX locks SQLite holds in the process, so an existing file is
  only `chmod`ed.
- Connected machines forward `api/runs` and `api/runs/{id}`.
