## 2026-12-26, Device calls after a page reload (#1355)

- A page reload sends the kernel no `comm_close`, and the kernel pinged
  only while calls were in flight. The first call after a reload waited
  about 15 s and failed `disconnected`.
- The kernel now pings an idle link before it uses it again, and announces
  again when nothing answers within 1 s. The wire is unchanged: released
  apps already answer pings.
- Every `connectDevice` pings. A call pings only after a second without a
  message from the app, so a loop of calls costs no extra round trips.
- With calls in flight nothing changes. Dropping the link would reject a
  call that may have a dialog open.
- Python's client gets the same rule, with the same 1 s, in #1097.
