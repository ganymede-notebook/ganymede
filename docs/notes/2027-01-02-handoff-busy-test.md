## 2027-01-02, The handoff test's busy cell (#1674)

`handoff.rs`'s `busy` scenario failed once in CI: no kernel was busy right
after the test had seen one busy. `KernelSession::execute` returns when the
session has the reply and the `idle` status, but another task applies the
statuses to the kernel's model. So the busy state the test saw could be the
last cell's. The test's `run` now waits until a client has that cell's `idle`,
which comes after the model has it.
