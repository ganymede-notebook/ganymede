## 2026-12-26, recording and reading runs from the command line (#1303)

`ganymede execute --record` writes to the run ledger with the caller `cli`,
and `ganymede runs` reads it with no server. Both go through
`ganymede_server::ledger::cli`, so the ledger's own types stay private.

- A record needs a root. The command's is the current directory, as `serve`
  and `--grant` have it, or the notebook's folder for one outside it. A
  server lists a record only if that folder is one of its roots, so
  `ganymede runs` asks every recorded root instead.
- `runs` gives each root its own absolute path as its mount name, so the
  records come out with absolute paths, and one query pages over all roots
  in the order of `seq`.
- A root's file ids are only looked up: nothing is indexed, checked for a
  grant or restamped, also when the root is gone.
- A signalled run's row is written before the kernel is shut down.
- A record goes in only under a file id the database has. `FileIds::index`
  answers an id kept in memory when the database fails, and a record under
  one would never be found, so `--record` uses `try_open` and `try_index`
  and doesn't record when they fail.
- `runs` looks ids up over one connection (`FileIdsDb`) for all roots. A
  connection each failed once a few hundred folders had records.
- A path with nothing at it may have been a folder or a notebook, so it is
  matched as both.
- Both spellings of a path are matched, with its folders resolved and as
  written: a server keeps the path it ran a notebook by, links included. No
  stored path holds `..`, so the written one needs no special case for it.
- A killed command's row says the command stopped, not the server.
