## 2026-12-29, MCP: look up one API entry (#1142)

An agent on `ganymede mcp` had no way to ask what a function such as
`ganymede.table` takes. New tool `kernel_inspect` sends the notebook's
kernel an `inspect_request` and returns what it answers: with cdp-kernel
the declared signature and the doc comment the reference pages are
generated from, with ipykernel the docstring.

It asks the kernel rather than serving bundled pages because the server
knows no language, and the kernel's answer matches the version installed.

The issue asked for a read-only tool. This one changes no notebook and
runs no cell, but it can start a kernel, and a kernel may run code to
look a name up, so `--read-only` and `--no-execute` refuse it. It waits 30 seconds, then
fails without interrupting the kernel, since a shell request behind a
running cell waits for that cell.

Checked with cdp-kernel's main and Node 24: `ganymede.table` returns the
whole reference entry, with parameters and example. The first lookup
doesn't, and nor does the first after 10 minutes without requests:
cdp-kernel starts its language service on a lookup, however old the
kernel, and ends it when idle, so meanwhile it answers from the runtime
alone. The server can't tell, since it knows no language, so the tool's
description says to ask again.

Left out: listing or searching names, `detail_level` 1, images from the
reply, and a mention in the journal plugin's skill, which ships apart from
the server and may meet one without the tool. The server's `journal`
prompt does mention it.
