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
- In-app Python's messages now read as a server kernel's. An integer past
  2^53 becomes a number (it lost the whole message), `None` becomes
  `null` (its key vanished), and a comm message's `null` is `None`, not
  Pyodide's `jsnull`. `pyodide-messages.worker.ts` does it in both
  Workers.
- The in-app display publisher takes ipykernel's `register_hook`, so an
  updated table keeps its id. Looking at a table in the Variables view
  takes no paging slot.
- A change to the client's sources runs the web jobs, not the macOS ones.
  So the Mac app's main build picks it up only with the next app change.
