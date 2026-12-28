## 2026-12-28, `ganymede.device()` in TypeScript (#1426)

TypeScript cells can call `await ganymede.device()`, as Python cells do. In
the app's own TypeScript kernel the device preload sets it, and a headless run
has a `ganymede` object with only that call. It resolves to the same object as
the `device` global, or to a device whose new `available` is `false`. This
needs no cdp-kernel release: 0.21.0 already passes `ganymede` to a preload.
cdp-kernel's own `device()`, for kernels with no preload, comes with its next
release (ganymede-notebook/cdp-kernel#631); until then the type checker doesn't
know the name.

For a kernel that runs as a process, the device package has
`src/remote-preload.ts`, for `cdp-kernel install --preload`. It calls
`connectDevice`, and asks nothing until a cell does.
