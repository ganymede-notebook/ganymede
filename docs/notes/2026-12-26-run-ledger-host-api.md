## 2026-12-26, reading run records from a notebook (#1303)

The host API has `runs.list` and `runs.get`. They answer what
`GET /api/runs` does, for the records of the notebooks the caller may read.

- The grant check is a set of functions over `Collab`, so the ledger's
  `keep` closure runs it on the blocking thread. Each path is resolved, and
  each file id looked up, once per call.
- A record is decided by where its notebook is now. With no file there (no
  path for the id, no file at it, a dangling link), the last path isn't
  known: a delete drops the id, and the notebook may have been renamed out of
  a grant first. Only a grant of the whole root sees it.
- A file id lookup that fails is `unavailable` in the host API. REST still
  shows the record at its path at the time of the run.
- A file replaced outside Ganymede keeps its path's file id, so its runs
  stay the notebook's at that path. Nothing tries to tell.
- A run through a symlink records where it led (`runs.leads_to`), which the
  grant must cover too, and which no record answers.
- That column is schema version 2. An older build uses a version 2 database
  as it is, as it does any newer one; the runs it records have no
  `leads_to`, as those recorded before the column have none.
- `keep` decides before a record is read: the query selects no large column,
  and `leads_to`, the last one, is read only for a row whose notebook passed.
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
