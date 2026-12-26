## 2026-12-26, Replies through a Ganymede gateway (#1337)

- With a Ganymede server as `gateway_url`, the clients of the server in front
  got iopub output but no `execute_reply`, nor other shell, control or stdin
  messages.
- The gateway routed those by the `header.session` of a connection's first
  message only. The front server sends its own `kernel_info_request` first,
  then every client's messages on the same connection, each with its own
  session.
- `jupyter_server` gives each websocket its own DEALER sockets, so a reply
  goes back to the socket that sent the request, whatever session it names.
- The bridge now keeps every session a connection has sent, for as long as
  the connection's queue, and routes a reply to each connection that has sent
  its parent's session.
- The server in front opens no host comm for a gateway's kernel, as
  [Host API](../host-api.md#which-server-answers) says. It used to try: the
  gateway dropped the reply to its `create_subshell_request`, so it gave up.
  With replies routed, its comm would open and replace the gateway's, and
  code in the remote kernel could read the notebooks on the front machine
  under that machine's `[host]` grant.
- Whether a kernel is the gateway's is asked of its process
  (`KernelProcess::is_remote`), not its kernelspec. The spec is the one the
  kernel first started with, and a restart can move a kernel from the gateway
  to this machine (when an app has registered a kernel of that name), where
  it needs its host comm.
- A server in front on 0.24.0 has no such check, and now gets its replies. So
  the gateway drops a client's `comm_open` of `ganymede.host.v1`, on shell or
  control, when it holds the kernel's host link. That server's
  `create_subshell_request` still reaches the kernel.
- A boot now attaches the host comm before it stops counting as booting, so
  a client's message that waited for the boot finds the link.
- Tests: the routing, a resumed connection, the dropped `comm_open` and the
  link following a kernel between machines in `ganymede-api`; two websocket
  clients and the host calls of a gateway's kernel behind a front server in
  `crates/ganymede-server/tests/gateway.rs`. The gateway now hides a front
  server that tries to open the comm, so that test counts the subshell
  requests that reach the kernel.
