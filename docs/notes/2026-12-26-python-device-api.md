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
- A reloaded page sends no `comm_close`, so with no call in flight
  `ganymede.device()`, and a call after 1 s of silence, ping the link first
  (#1355). It follows protocol.md's "Over a Jupyter comm" as the TypeScript
  package does: a silent comm is kept, unused, while the kernel announces,
  and is the link again only if it spoke and nothing replaced it. The wire
  is unchanged.
- Python differs where it must. There is no background task, so an announce
  lasts while someone waits for it: a caller whose own `timeout=` ends
  first leaves a silent comm in place, unused, and the next one pings and
  announces. `device(timeout=)` bounds the whole call, ping included.
  The ping takes at most half of what a caller has left, so a short
  `timeout=` still reaches the announce, and a reloaded page.
- `pick_date` follows `device.ts`, where a `Date` is an instant. A `date`
  goes out as noon in the kernel's time zone (midnight as `min`, the end
  of the day as `max`), so a nearby device shows the same day.
- The app and the kernel can be in different zones, so `ui.pickDate` now
  answers ISO 8601 with the device's offset (`+00:00` for UTC, never `Z`).
  Python takes a date or time from that offset. `Z` means an older app.
  `min` and `max` are still compared as instants. The Swift change is not
  compiled here.
- Streams, handles, permissions and the other on-device namespaces are not
  in the client.

The charts and DuckDB examples read the Seattle weather CSV from jsDelivr
instead of raw.githubusercontent.com. `web-examples-browser` failed twice on
one commit with no rows from that URL, while the same commit passed on
another machine at the same time; the log doesn't show the response. The CDN
serves the same bytes.
