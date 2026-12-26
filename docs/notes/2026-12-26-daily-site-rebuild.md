## 2026-12-26, Rebuild the site daily (#1142)

- The `Pages` workflow now also runs on a daily schedule. It fetches
  cdp-kernel's reference pages and chart gallery from its `main`, but only
  built when something changed here or a release shipped, so changes there
  waited.
- A schedule rather than a dispatch from cdp-kernel: a dispatch needs a token
  there with write access to this repository.
- The issue's other item, an MCP tool for one entry, is still open.
