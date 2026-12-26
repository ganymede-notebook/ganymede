## 2026-12-26, a package for exploring APIs (#1329)

`packages/probe` (`@tlockney/ganymede-probe`) has the call card
(`probe.fetch`), the endpoint card and calls from an OpenAPI description
(`probe.openApi`), the field table (`probe.shape`) and a search through a
value (`probe.inspect`). The guide is [probe.md](../probe.md).

It is one file with no imports, so that Deno can import it by URL and Node
and Bun from a copy beside the notebook. There is no npm release. The browser
kernel imports it from the app: `scripts/kernel-modules.ts` bundles it, and
names the bundle by a hash of the source as well as the version and lockfile,
or a web view would keep a cached copy after a change (#1240).

Choices made while building it:

- Outputs are saved in notebooks, so a credential is hidden by its name and
  its value is remembered and replaced wherever it comes back. Overlapping
  values are replaced as one.
- `Reply.data` is a getter, not an enumerable field. The browser kernel's
  `console.log` lists enumerable fields, so it can't print what an API said
  back. `console.log(reply)` and `JSON.stringify(reply)` elsewhere show a
  copy of the data with secrets hidden.
- The call card lists headers as lines. The app labels any output with a
  `<table>` as "Table". `shape` and `describe` are tables and say so.
- `openApi` checks the origin of the address it is about to call, not only
  the description's server string, and sets the path on the parsed URL, so
  that a path such as `@host` can't change the host.

In the browser kernel the editor has no types for the module: cdp-kernel
looks for a bare specifier's types only on its CDN. Nothing is marked under
the import, and names complete, but a callback's parameter on one of its
values is marked as an implicit `any`. Serving declarations needs a change in
cdp-kernel.

`scripts/probe-kernels.mjs` runs it on the Node, Deno and Bun kernels, in the
"Web examples" workflow. It shares `scripts/ganymede-run.mjs` with
`examples-kernels.mjs`.
