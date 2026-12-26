## 2026-12-26, Python device API (#1097)

- `await ganymede.device()` is `connectDevice` for Python: the same comm
  handshake, pings, reconnect and fail-fast, with `snake_case` names.
- Only the remote subset is offered, in the apps' in-app Python too, which
  reaches the app through the page like any server kernel. A test reads
  `support.ts` and checks the Python list equals it, and CI runs the
  Python client's job when that file changes.
- `_comm.py` holds what the host and device clients share: the wait that
  wakes the loop for an interrupt, settling a future from the subshell's
  thread, the subshell check and the `handle_msg` override.
- There is no background task. Calls in flight send the pings themselves,
  and the last caller to stop waiting for an announce closes it.
- A ping is counted unanswered until the app says anything, and two in a
  row drop the link. A cell that blocks the loop can't drop it by itself.
- `pick_date` follows `device.ts`, where a `Date` is an instant. A `date`
  goes out as noon in the kernel's time zone (midnight as `min`, the end
  of the day as `max`), so a nearby device shows the same day.
- Streams, handles, permissions and the other on-device namespaces are not
  in the client.
