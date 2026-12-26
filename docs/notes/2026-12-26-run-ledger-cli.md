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
