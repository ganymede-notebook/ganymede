## 2026-12-27, counting the run ledger's waits (#1392)

Two run ledger tests took a time under 1.8 seconds as proof of one
1-second wait for a locked database. On the macOS runner they failed every
time they ran, at 2.0 to 2.4 seconds.

- That looks like two waits, but counted on macOS it is one. Tests whose
  operation has only one statement that can wait took as long there, up to
  about 2.7 seconds. SQLite's busy timeout adds up
  the sleeps it asked for, not the time they took: 19 sleeps for a second,
  so about 60 ms extra on each doubles it. A longer timeout sleeps more
  often, so its excess grows with it.
- The ledger sets every wait in one function (`wait_at_most`). A test that
  counts waits gets a busy handler there that counts and gives up at once.
  A second wait, in the ledger or in SQLite, is a second count on any
  machine. Other tests and the server use SQLite's own timeout.
- The backoff test also depended on sleeps. It compares when the last wait
  was noted instead.
- A read succeeds while another connection holds the write lock, so only its
  sweep notes that the database is busy. A new test covers that.
- The macOS job passes without running a test when nothing it covers
  changed. Two such passes made these failures look intermittent.
