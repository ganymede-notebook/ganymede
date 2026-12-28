## 2026-12-28, `ganymede.device()` in TypeScript (#1426)

TypeScript cells can call `await ganymede.device()`, as Python cells do. In
the app's own TypeScript kernel the device preload sets it, and a headless run
has a `ganymede` object with only that call. It resolves to the same object as
the `device` global, or to a device whose new `available` is `false`. This
needs no cdp-kernel release: 0.21.0 already passes `ganymede` to a preload.
0.21.0 has no `device()` of its own, so a kernel with no preload lacks the call
and the type checker doesn't know the name. cdp-kernel's `main` has one
(ganymede-notebook/cdp-kernel#631), not released yet.

For a kernel that runs as a process, the device package has
`src/remote-preload.ts`, for `cdp-kernel install --preload`. It calls
`connectDevice`, and asks nothing until a cell does. The link to the page is
now kept on `globalThis`, because a kernel can load the preload and
`connectDevice` from two copies of the package, and a second link would take
the page's answers from the first.
