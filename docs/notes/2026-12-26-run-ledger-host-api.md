## 2026-12-26, reading run records from a notebook (#1303)

The host API has `runs.list` and `runs.get`. They answer what
`GET /api/runs` does, for the records of the notebooks the caller may read.

- The grant check is a set of functions over `Collab`, so the ledger's
  `keep` closure runs it on the blocking thread. Each path is resolved once
  per call.
- A record whose file id has no path is a deleted notebook's. Only the grant
  counts for it: the caller's own notebook at that path is another file.
- A path to a file that is gone was checked as written. It is now resolved
  through the part of it that exists, so a linked folder can't show the
  records of a notebook outside the grant; a dangling link leads nowhere.
  This applies to every grant check, not only run records.
- `GET /api/runs` and `runs.list` read their filters with one function
  (`routes::runs_filter`), so their limits and error texts are the same.
- A record names paths beside its notebook's (`path_at_run`, `copy`, the
  calling notebook), and each is checked as well. A person's login is left
  out.
- A test that reads the log with a thread's own tracing subscriber can pass
  whatever the code logs: a line first hit on another test's thread may be
  cached as of no interest. The new test sets the global default instead.
- A ledger whose lock file is deleted makes it again under the same instance
  id. A new id would have left its own running records to be ended by its
  next sweep.
- Notebook Access counts `runs.list` and `runs.get` among the reads.
