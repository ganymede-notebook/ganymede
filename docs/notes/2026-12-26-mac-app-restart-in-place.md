## 2026-12-26, the Mac app restarts its background server in place (#1308)

After an app update the app asks a server with `"restart_in_place": true` in
its info file to restart in place (#1307), so kernels keep their state, and
counts open terminals before its own restart of an out-of-date server
(#1304). Decisions worth knowing:

- **Nothing to lose still restarts fully**, which also picks up a changed
  LaunchAgent plist. A restart in place keeps the old arguments.
- **A busy kernel is waited for**, with one 60 s retry pending at a time.
- **Each question has its own consent.** A yes is kept for the same process
  (pid and `ganymede_started`) and covers no more than the question showed.
  `end_kernels: true` covers any number of kernels, so it is sent only
  straight after a `would_end` answer the yes covers. After a new yes, and on a
  later try, the request goes without it first.
- **A lost server's error isn't cleared by a check.** launchd starts the
  server again at once, so nobody would see it.
- **A 422 never leads to a full restart unasked**, even with nothing to lose.
- **A handled process is keyed by pid and `ganymede_started`**, so a check that
  calls it current and then stale again doesn't repeat a question.
- **The same pid needs telling.** The process watch doesn't fire, and the
  kernel provider client's refusals are keyed by token, which stays, so the
  app tells it the server restarted. Its connection drops and retries by itself.
- **One try per process.** A server still out of date after a restart in place
  is offered a full one, so the app can't restart it in a loop.
- **Restart in place has its own place in the queue.** A waiting one doesn't
  stand for a full restart asked for meanwhile, since it may be refused.
- **Redirects are refused** on the app's requests to a stale server, so its
  token goes only to the server's own URL.
- With `token = ""` the request carries an XSRF cookie and header, as
  `ganymede restart` does.

The menu bar's restart and the MCP settings' restart are still full restarts.

To check on a Mac, after updating a signed build with a kernel running:

- launchd keeps the job running with the same pid;
- the new process passes the app's checks: launched path, live path, version
  and signature, and the menu bar leaves **Update Ready**;
- the in-app kernels come back.
