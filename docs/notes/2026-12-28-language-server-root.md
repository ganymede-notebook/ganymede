## 2026-12-28, Language servers for other clients (#1453)

**What.** `GET /lsp/status` has `rootUri` and `virtualDocumentsUri`, and
the mount forwards `lsp/status` and `lsp/ws/{name}` to a connected
machine.

**Why.** A language server client other than JupyterLab couldn't learn the
root's `file://` URI, and couldn't reach a machine's language servers.

**How.** The URIs come from the functions the lab page config uses, on the
root `serve.rs` canonicalizes once for both. The relay is the one the
other sockets use; a name stays percent-encoded on the way through.

**Limits.** An `lsp/ws` socket takes frames up to the 64 MiB the stdio
framing accepts, on `/lsp/ws` itself and on both ends of the mount; the
other mounted sockets keep the libraries' 16 MiB frames. A connected
machine running an older Ganymede still takes at most 16 MiB in a frame
from the page.

**Shutdown.** The server process is shared, so the relay answers a
client's `shutdown` with a null result and forwards neither it nor `exit`.
The process stops when the last client leaves, as before.
