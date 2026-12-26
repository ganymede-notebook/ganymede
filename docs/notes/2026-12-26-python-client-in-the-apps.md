## 2026-12-26, Python client in the apps (#1096)

- The apps' Python (Pyodide) comes with `ganymede`. It works offline with
  no install.
- The web build has no Python, so `apps/web/scripts/python-client-wheel.ts`
  writes the wheel itself: a stored zip with fixed dates and sorted names.
  No new dependency. It adds about 51 kB to the built app, fetched only
  when a cell imports `ganymede`.
- The bundled wheel's file name has a build tag made from its hash. The
  service worker caches Pyodide's files by URL, and a main build can change
  the client without changing its version.
- The `python-client` CI job compares that wheel with hatchling's: the same
  files and the same metadata that matters. Hatchling's METADATA also has a
  summary, links, classifiers and the README.
- A release attaches the hatchling wheel and its `.sha256`, for other
  Pythons. Main builds don't: it would take a new job and would leave old
  versions' wheels on the prerelease.
- A change to the client's sources runs the web jobs, not the macOS ones.
  So the Mac app's main build picks it up only with the next app change.
