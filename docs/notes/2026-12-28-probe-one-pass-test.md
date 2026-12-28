## 2026-12-28, the one-pass test on a busy machine (#1435)

The test that a text of any shape is read in one pass allowed 200 ms of wall
time for 200,000 characters, and failed on a busy machine. It now compares the
reading with that of a text a quarter as long: it passes below 6 times as much,
or under 50 ms. The limits in that test file count the thread's CPU time, not
wall time, so waiting for the machine doesn't count, and the tests that could
reach Vitest's own 5 s of wall time have a longer one. An extra pass for each
place that costs little more than the reading itself at these lengths can
still go unseen.
