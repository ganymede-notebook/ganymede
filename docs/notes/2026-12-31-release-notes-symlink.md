## 2026-12-31, Release notes script through a symlink (#1596)

`release-notes.mjs` run through a symlinked path printed nothing and exited 0, so
`release-app.sh` failed only after archiving and notarizing the app. It now
compares the real path of `argv[1]` with its own, as the journal hook does.
