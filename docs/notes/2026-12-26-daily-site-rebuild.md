## 2026-12-26, Rebuild the site daily (#1142)

- The `Pages` workflow now also runs on a daily schedule. It fetches
  cdp-kernel's reference pages and chart gallery from its `main`, but only
  built when something changed here or a release shipped, so changes there
  waited.
- A schedule rather than a dispatch from cdp-kernel: a dispatch needs a token
  there with write access to this repository.
- The issue's other item, an MCP tool for one entry, is still open.
- A manual run no longer takes a ref to deploy. CodeQL flagged it on this
  pull request: the ref's code ran with write access to the Actions cache of
  `main`. With a daily run, another ref would also be replaced within a day.
- Only a run on `main` deploys. A manual run on another branch only builds.
