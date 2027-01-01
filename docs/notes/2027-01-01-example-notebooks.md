## 2027-01-01, example notebooks show the newer features (#1620)

- The DuckDB notebook is SQL cells now. `scripts/examples.mjs` takes a
  ` ```sql ` fence whose first line is `%%sql`.
- Controls are in Start Here, Charts, DuckDB, Generative Art and Widgets.
  Device has maps, text in pictures, calendar and secrets; its cells aren't
  run by the build, so they have no saved outputs.
- Three new notebooks: 10 Explore an API, 11 Math, 12 Parameters and Results.
  09 Document an API stays the finished guide; 10 is how to get there.
- `examples.mjs` saves a snapshot for each widget a cell shows, so the docs
  site runs all of a cell's controls. Before, example pages had a note that the
  widget needs a kernel.
- An API that reflects the request's origin in a CORS header would save the
  build server's address in the notebook. `examples.test.ts` catches it; pick
  an API that answers `*`.
