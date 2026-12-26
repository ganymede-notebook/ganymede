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
  kernel keeps the comm while it announces and sends no call on it. If no
  new comm came by the end of the announce but the old one spoke, it goes
  back to the old one. It doesn't go back sooner: a slow page that did run
  the cell sends its late pong just before it closes the old comm to open
  a new one.
- The 10 s of failing at once starts only from a call that found no link.
  A cell that was running when the page reloaded gets no answer, and its
  first failed call must not make the next cell fail. A second one still
  can, as before: the kernel can't tell the two cells apart. A new
  `connectDevice` ignores the 10 s.
- A cell that joined another's unanswered announce makes its own, since
  the other cell may be from before the reload.
- The page keeps its old comm until the new one can open, so a new comm
  that gets no subshell doesn't cost a link that worked.
- Closing the comm on `pagehide` would only speed this up, and a killed
  app never gets to it, so the page doesn't.
- This is the TypeScript half. #1355 stays open for Python's
  `ganymede.device()`, which gets the same rule, with the same 1 s, in
  #1097.
