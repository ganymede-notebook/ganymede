## 2026-12-28, Language servers for other clients (#1453)

**What.** `GET /lsp/status` has `rootUri` and `virtualDocumentsUri`, and
the mount forwards `lsp/status` and `lsp/ws/{name}` to a connected
machine.

**Why.** A language server client other than JupyterLab couldn't learn the
root's `file://` URI, and couldn't reach a machine's language servers.

**How.** The URIs come from the functions the lab page config uses, on the
root `serve.rs` canonicalizes once for both. The relay is the one the
other sockets use; a name stays percent-encoded on the way through.

**Limit.** The mount's socket to a machine takes frames up to 16 MiB
(tungstenite's default), so a larger server message closes it. `/lsp/ws`
itself sends up to the 64 MiB the stdio framing accepts.
