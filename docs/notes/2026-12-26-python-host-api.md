## 2026-12-26, Python host API (#1097)

- `await ganymede.host()` is the Python client's `jupyter.host()`: the
  same methods and error codes, with dicts for parameters and results.
- The package loads after the kernel starts, so it opens the comm itself.
  Once its target is registered it also takes the server's open. A
  `taken` answer means the server still holds a comm this kernel is about
  to close, so it opens again until its wait ends.
- Replies arrive on a subshell's thread in ipykernel. Futures are resolved
  on the waiting loop.
- ipykernel's interrupt queues a callback from a signal handler without
  waking the loop, so a cell awaiting only a reply stayed stuck. The
  client's waits wake every 0.1 s.
- Where TypeScript takes an `AbortSignal`, Python cancels the task. That
  raises `CancelledError`, not `HostError`. A per-call `timeout=` gives
  the `timeout` code.
- The device API is not done.
