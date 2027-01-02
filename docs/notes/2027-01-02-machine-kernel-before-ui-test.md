## 2027-01-02, UI tests start a machine's kernel first (#1648)

- A nightly iPhone run failed: the machine's test server took 25 s to launch a
  kernel on a busy runner, and the app showed that the machine did not answer
  within 30 seconds, so the cell never ran.
- The iOS tests that run a cell on a machine now start the notebook's kernel
  and wait for it before they launch the app. Only tests changed.
- A later iPhone run failed in the same test before it tapped Run: the first
  check found Run dimmed, and the next took 29 s because the runner answered
  each accessibility lookup slowly. The recording shows Run was ready long
  before. These tests now wait up to 90 s for a machine's notebook and output.
- The app's 30 s limit is unchanged.
