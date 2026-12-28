## 2026-12-28, the docs, examples and skills use `ganymede` (#1429)

The current docs, the landing page, the example notebooks and the agent skills
name the TypeScript object `ganymede`. `jupyter` is the same object and keeps
working. The example notebooks keep their saved outputs: only the cells' text
changed.

`ganymede` needs cdp-kernel 0.21.0. A server uses whatever cdp-kernel its
machine has, so the skills say to write `jupyter` when `typeof ganymede` is
`"undefined"`.

Left with the old name: the cells the app writes (a new notebook's sample, the
data view's and the DuckDB console's exports), which switch last;
`connectDevice(jupyter.comm)`, which is for kernels without
`ganymede.device()`; design records, the saved journals in `examples/journals`
and the code primer, which is generated from its own document. The comm target
`jupyter.widget` is a wire format and doesn't change.
