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
- A run cut short because someone asked (the server stopping, a kernel
  shut down or restarted, a removed mount) is `cancelled`.
  `KernelManager::requested_stop` tells that from a death, without reading
  messages. A stopping server waits up to 5 seconds for the records of the
  runs it cut short.
- A rename of a folder moves `runs.root` for the roots at or inside it, by
  path components, as the file ids move.
- A run stopped while its kernel boots is `cancelled` too: the stop is
  noted before the boot is told to end, and taken back if refused.
- A rename queues its records' move under the move lock and writes it
  after; the ledger applies the queue, oldest first, before anything else,
  until each move is committed. A move takes only rows begun by then.
- A restart in place settles the ledger before `exec`, which runs no
  `Drop`.
- A connection that fails for another reason than a busy database is
  closed, and one whose file is gone or replaced is reopened. A run's end
  is keyed by the record's id, as another file numbers its rows afresh.
- By path, a file with no id lists nothing; where there is no file, the
  runs recorded at that path whose own file is gone.
- A busy database holds one operation for 2 seconds; the next 10 seconds
  don't wait. Retried writes never wait, except as the server stops and as
  the ledger is dropped.
