## 2027-01-01, The script time-out test has more room (#1608)

- **Seen:** on a slow simulator `run()` ended 1.98 s after the test saw the loop,
  over the test's 1.6 s, though it hadn't waited for the 2.5 s loop.
- **Fix, in the test only:** the loop lasts 8 s and `run()` must end within
  5 s. The clock starts inside the widget save, before the script can start
  its loop, so a run that waited can't pass.
- **Cost:** the loop's thread, which nothing can interrupt, now keeps a core
  busy for up to 8 s, past the end of the test.
