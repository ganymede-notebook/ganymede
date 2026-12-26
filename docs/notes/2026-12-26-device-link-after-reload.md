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
  call that may have a dialog open. A call still encoding its params
  counts as in flight.
- A silent comm is not dropped at once. A live page can take over 1 s to
  answer, and only the page that ran the cell answers an announce. So the
  kernel keeps the comm while it announces, sends no call on it, and goes
  back to it if it speaks.
- Known gap: when the slow page did run the cell, its late pong arrives
  before it closes the old comm to open a new one. The kernel goes back to
  the old comm, turns the new one away, and a call sent in between fails
  `disconnected`. The call after that reconnects.
- The 10 s of failing at once starts only from a call that found no link.
  A cell that was running when the page reloaded gets no answer, and must
  not make the next cell fail.
- This is the TypeScript half. #1355 stays open for Python's
  `ganymede.device()`, which gets the same rule, with the same 1 s, in
  #1097.
