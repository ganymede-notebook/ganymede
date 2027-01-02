## 2027-01-02, The handoff test's busy cell (#1674)

`handoff.rs`'s `busy` scenario failed once in CI: no kernel was busy right
after the test had seen one busy. A cell's reply comes before its `idle`
status, so the state it saw was the last cell's. The helper that starts a cell
now waits for `idle` before it sends one, and for `busy` after.
