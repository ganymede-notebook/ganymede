## 2027-01-02, updates to the first eight examples (#1647)

The review of the examples for newcomers also found changes for the older ones.

- **01 Start Here** lists the notebooks by what a reader wants to do, in place
  of one table of eighteen rows. The slider comes second, and raw output and
  custom display come last.
- **02 Web APIs** draws its bars with `ganymede.chart` and its map with Plot and
  coastlines. Both were built by hand as HTML and SVG.
- **04** is now called **SQL with DuckDB**: its name said nothing to a reader
  who knows SQL but not DuckDB. Its page on the docs site keeps its
  address, `04-duckdb`, from a list in `fetch-examples.mjs`.
- **05 Generative Art** starts with a short cell that draws thirty squares and
  adds a 3D landscape with three.js. WebGL works on an `OffscreenCanvas` in the
  browser kernel; Node, Deno and Bun have none, so there the cell says so.
- **07 UI Frameworks** says who it is for and starts with a small component.
- **08 Device** adds the camera, a reminder, the motion sensors and a widget for
  the Home Screen. Its cells were type-checked, not run on a device.
- The WebKit run of the web tests now also loads the model of **18 Run a Model**
  and searches with it, since that example leans on the browser's engine most.
- Text in an SVG needs `fill="currentColor"`: without it, the d3 chart's axis
  labels in 03 were black in the dark theme. Graphviz needs `fontcolor`.
