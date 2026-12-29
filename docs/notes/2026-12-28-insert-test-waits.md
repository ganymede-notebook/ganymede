## 2026-12-28, An iPad test no longer fails when the simulator stalls (#1515)

`testStepsOfAnInsertTheNotebookTakesOrRefuses` sometimes failed on CI: an
expectation was not fulfilled within 5 seconds. No answer was lost. In the
failed run on `main` the app logged `insert 1: taken` 14 ms after `received`,
but the wait gave up and the next line of the test ran 67 seconds later. In a
pull request's run `couldn't insert` was logged 5.2 seconds after `handed
over`, and the test ended 39 seconds after it began. The whole test process
stood still: in the run on `main`, tests that wait for nothing took 27 seconds
just before it and 64 seconds just after. The hosted simulator stalls in the first tests after it starts.

This test, and `testConfiguredInsertRunsInsertSnippetOnTheTargetsPage`, which
waits the same way, now wait by turns of the main actor instead of by seconds:
they yield until the callback has run, at most 1000 times. Everything between
the Insert and its callbacks runs in main-actor tasks, so a stall delays the
turns and the work together. A longer timeout would have had to exceed a
minute, and a lost answer would then take that long to report.
