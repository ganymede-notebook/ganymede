## 2026-12-28, past runs in the Python client (#1425)

- `h.runs.list` and `h.runs.get` pass params and answers through, like
  `h.notebooks`. There is no iterator: a cell pages with `next` and
  `cursor`.
- There is no check of `methods` in the client. The server's
  `unavailable` message already says whether it is too old or its run
  record is off.
