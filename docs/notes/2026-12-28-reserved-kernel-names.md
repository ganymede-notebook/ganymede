## 2026-12-28, Refused kernel names in Settings (#1305)

**What.** When the background server refuses an in-app kernel because
`[kernel_providers] reserve` keeps its name for another program, Settings ›
General › Background Server now names the kernel and says to remove the
entry and restart the server.

**Why.** An entry written by a build signed by another team, or by hand,
left the background server without the app's kernels, and only the app's
log said so.

**How.** `KernelProviderClient` tells the reservation refusal apart from
other permanent ones by the server's whole wording. `KernelProviderManager`
is `@Observable` and keeps each refusal with the token it was made under, so
it is forgotten wherever retries resume. Only the background server's
refusals are named.

A restart with `ganymede restart` keeps the server's pid, token and socket,
so the app isn't told of it. `retryReserved` registers the refused names
again whenever the app reads the background server's status, which Settings
does as it opens and as the app becomes active. The message stays until the
server accepts the name or says that another program holds it: it checks
`reserve` first, so either answer means the entry is no longer the cause.
