## 2026-12-28, more time for the web e2e run against cdp-kernel main (#1465)

The weekly run stopped at its own 20-minute limit with 15 of the tests
left and none failed. The limit is 30 minutes now, and the job's 45, as in
`apps.yml`. The suite's limit stays below the job's, so a hanging suite
ends as a failure and not as cancelled.
