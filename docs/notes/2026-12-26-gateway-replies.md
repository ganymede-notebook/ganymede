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
- Tests: the routing and a resumed connection in `ganymede-api`, and two
  websocket clients behind a front server in
  `crates/ganymede-server/tests/gateway.rs`.
- The server in front opens no host comm for a gateway's kernel, as
  [Host API](../host-api.md#which-server-answers) says. It used to try: the
  gateway dropped the reply to its `create_subshell_request`, so it gave up.
  With replies routed, its comm would open and replace the gateway's, and
  code in the remote kernel could read the notebooks on the front machine
  under that machine's `[host]` grant.
- A kernel counts as the gateway's when its spec or its process says so. A
  restart can move a kernel to the gateway whose spec was listed as this
  machine's (a spec that has since gone from this machine).
