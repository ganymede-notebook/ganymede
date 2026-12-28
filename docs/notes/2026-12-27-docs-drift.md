## 2026-12-27, Docs drift: code requirement example, iPad shortcuts, roadmap, book through 2026-12-27 (#1410)

From the weekly docs freshness check (window 2026-12-21 to 2026-12-27):

- `docs/reference.md` and `docs/kernel-provider.md` showed a `reserve`
  requirement for `net.lockney.Ganymede`. The app's bundle ID is
  `com.ganymede-server.Ganymede`, so a copy of the example refused it.
- `docs/app.md` said ? and H don't open the shortcuts list on the iPad;
  they have since `apps/web/src/lib/hardware-keys.ts`.
- `docs/roadmap.md` linked the closed #1329 as next; #1356 and #1347 are
  what is left.
- `site/index.html`: Python runs in the iPad and iPhone app too, and a
  missing space.
- The code primer (`site/book/index.html`, `docs/images/book/cover.png`)
  is rebuilt, checked against the changes merged through 2026-12-27:
  - Chapter 1: two repositories, ganymede and cdp-kernel, both under
    `ganymede-notebook`, and what joins them. Every link moved, which
    also covers the book's part of #1252.
  - Chapters 3 to 5: kernels that outlive a server restart
    (`handoff.rs`, `restart.rs`).
  - Chapters 7 and 9: the run ledger, `ganymede restart` and the Python
    client.
  - Chapters 10 to 12: Pyodide subshells, the `probe` and
    `jupyterlab-device` packages, reopening notebooks at launch, and
    `ganymede.device()`.
  - Chapter 13: the workflows as they are now, app releases from this
    repository, and a reviewer that doesn't wait for CI.

The primer's Markdown export now adds each diagram's labels as a
paragraph; the build drops it.
