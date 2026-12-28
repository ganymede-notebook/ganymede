## 2026-12-28, The dSYM line table warning, and repo merge leftovers (#1382, #1252)

Every signed build warned that the dSYM had no line tables for
`ganymede-ffi`. The check looked for `ganymede-ffi/src/lib.rs`, but
`dwarfdump --debug-line` prints a file's directory and its name on
separate lines in DWARF 4, which rustc writes for Apple, so it could
never match. It now looks for the directory. In DWARF 5, clang's default
for macOS 15 and later, the name can hold the whole path; it takes that
too.
`test-sentry-dsyms.sh` runs it on real dSYMs, one with the tables, one
with another crate's and one with none, in the `apple-macos` job.

Left over from the repo merge: old paths in `fonts.py`, `contrast.test.ts`
and the web architecture page, and `app-screenshots.sh ~/src/ganymede-ui`,
the old way to call it, which would have written the screenshots into that
checkout. It refuses a git checkout now.
