## 2026-12-29, First previews of the written release notes (#1506)

The `Release notes` workflow ran as a preview for v0.24.0, v0.25.0 and
v0.26.0: twice each, on the merged prompt and on a changed one. All six runs
succeeded.

- **Order.** Told only "most important first", the model put run history or
  the server at the top. The prompt now gives the order: apps, notebooks,
  other machines, then the server and command line.
- **Docs site.** The merged prompt already left out "changes to the
  documentation site", but v0.24.0's notes still had a section on it. Naming
  what counts (its pages, examples, look and logo) stopped that.
- **Breaking changes.** cdp-kernel's new package name and the removal of
  celld came under "Before you update" with both prompts.
- **Trying a prompt.** A preview may run on a branch, so a prompt can be
  tried before it merges.
