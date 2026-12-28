## 2026-12-28, the cdp-kernel main e2e run gets 35 minutes

The scheduled "Web e2e against cdp-kernel main" run failed on 2026-12-28
(0c119fe) at its 20 minute `--global-timeout`: 298 tests had passed and 15
hadn't run, with none failing. The same suite passed in 19 minutes on
2026-12-21, with 279 tests. It has grown since, and it runs on one worker, so
it outgrew the limit. The global timeout is now 35 minutes and the job's limit
45, so a hang still fails the run before the job is cancelled.
