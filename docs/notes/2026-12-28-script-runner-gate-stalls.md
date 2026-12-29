## 2026-12-28, ScriptRunner stream tests wait through a simulator stall (#1524)

`testFetchAllowsBodyless1xxHEAD204And304WithOversizedContentLength` failed
once in `apple-ios`, and #1524 asked whether `ScriptRunner.fetch` can miss
the cap on a 304 with a body. It can't: `BoundedFetchDelegate` counts every
chunk whatever the status, and reports `tooLarge` first on completion. In the
failed run the "over 1024 bytes" reply and the stopped assertion passed; only
the three assertions about pacing failed.

- **Cause, from the log, not reproduced on a simulator.** The test took 34 s
  while the next ones took milliseconds, which fits the simulator stalling
  the process, as it did in #1515. `CountingStreamGate` gave up after 5 s on
  the wall clock and then let every remaining chunk through, so after the
  stall its overdue timer beat the delegate's late callback.
- **Fix, tests only.** The gate and `CountingStreamTracker.waitUntilStopped`
  give up after 100 ticks of 100 ms, each scheduled by the one before. A stall
  costs one tick (`testAStallCostsAWaitOneTick`). If cancellation breaks, the
  stream still drains after 10 s, well under the fetch's 20 s request timeout.
- **Measured on Linux** (Swift 6.2.3), with the old and new gate and tracker
  copied into an executable, 10 processes in parallel, stopped for 7 s with
  `SIGSTOP` during the wait (the tracker's wait started alongside the gate's):

  | | callback 5 ms after the wake-up | callback due during the stall |
  | --- | --- | --- |
  | old gate fell back | 10 of 10 | 0 of 10 |
  | old tracker gave up | 10 of 10 | 4 of 10 |
  | new gate fell back | 0 of 10 | 0 of 10 |
  | new tracker gave up | 0 of 10 | 0 of 10 |

  With no callback at all, the new gate, then at 150 ticks, fell back in all
  10 after 15.0 s and drained.
- **Not run on a simulator.** The test file parses on Linux and the helpers
  compile there; no Mac or simulator has run the tests.
