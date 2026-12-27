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
  `leads_to`, as those recorded before the column have none. Such rows come
  only from unreleased builds, so the user docs don't mention them.
- A link is what leads elsewhere: `leads_to` is recorded only when something
  under the root is a symlink, since a case-insensitive disk also resolves
  another spelling. It is taken before the notebook is read and again after;
  if the two differ, the record is as for a link out of the root.
- A run from an open room is of what the room holds, which may be what a link
  led to earlier. So the room keeps where its path led, taken before and after
  each read of its file and again after a save, and the run records it only if
  the disk still says the same. After a rename it is taken only if the file at
  the new path is what the room read: a relative link moved to another folder
  leads to another file.
- A calling notebook is stored as its root and the path under it
  (`caller_root`, `caller_name`; also version 2), and answered as the
  reader's path for it. A version 1 row has only the recording server's API
  path: REST shows it as stored, and the host API leaves it out.
- `keep` decides before a record is read: the query selects no large column,
  and `leads_to`, after them in the row, is read only for a row whose
  notebook passed.
- Neither the ledger's lock nor SQLite's read lock is held while file ids are
  looked up or `keep` looks at files: a slow disk would hold up every run of
  every server on the database. Rows are read in batches, again by id and
  root, and one deleted or moved in between is left out.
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
