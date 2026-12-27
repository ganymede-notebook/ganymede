## 2026-12-26, a package for exploring APIs (#1329)

`packages/probe` (`@ganymede-notebook/probe`) has the call card
(`probe.fetch`), the endpoint card and calls from an OpenAPI description
(`probe.openApi`), the field table (`probe.shape`) and a search through a
value (`probe.inspect`). The guide is [probe.md](../probe.md).

It is one file with no imports, so that Deno can import it by URL and Node
and Bun from a copy beside the notebook. There is no npm release. The browser
kernel imports it from the app: `scripts/kernel-modules.ts` bundles it, and
names the bundle by a hash of the source as well as the version and lockfile,
or a web view would keep a cached copy after a change (#1240).

Choices made while building it:

- Outputs are saved in notebooks, so hiding is two steps that are never
  mixed. Learning reads each value or text as it arrived and remembers its
  secrets. Hiding replaces what is under a secret name and what was
  remembered, both found in the text as it is, so that neither cuts the other.
- One scanner finds the credentials in a text, for both steps. Separate
  regular expressions for each had let a value be remembered half hidden, and
  one took quadratic time. A text is read once for all remembered secrets,
  through an index of them, since an answer can hold thousands. A very long one
  is then searched for with Knuth, Morris and Pratt's search, since `indexOf`
  can be quadratic there.
- What a request carried under a secret name is always remembered. What an
  answer holds is remembered only when it looks like a secret, or a JSON
  schema's `string` or a provider's name spoiled later output.
- A tree is filled level by level, the plain text within its own budget of
  characters, so that one large field doesn't hide the ones after it.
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
