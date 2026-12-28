## 2026-12-28, the web e2e run against cdp-kernel main passes again (#1465)

The weekly run stopped at its own 20-minute limit with 15 of the tests
left and none failed. The limit is 30 minutes now, and the job's 45, as in
`apps.yml`. The suite's limit stays below the job's, so a hanging suite
ends as a failure and not as cancelled.

With time to finish, it showed one failure: a test of the API reference
looked for `jupyter.display`, which cdp-kernel's `main` lists as
`ganymede.display`. That test, three of the agent's and the iPad and
iPhone UI tests now accept the entry under either name. The web tests ran
with both versions. The iPad and iPhone tests ran only with the pinned
0.21.0, so the new name is untested there until the pin moves.

The whole suite took 20.5 minutes, and grew from 279 to 316 tests in a
week.
