## 2026-12-27, checks for scripts, workflows and Swift sources (#1378)

New tests cover `release.sh`, the changelog rules and the Simulator
scripts, and new checks cover the workflows, the Swift sources and pull
requests that change code without a test
([Development](../development.md#ci) lists them).

What writing them showed:

- git-cliff's rules are only as good as the commits a test gives them.
  `test-changelog.sh` uses GitHub as committer for merges and squashes,
  and someone else for a branch commit, because the rules tell them apart
  that way.
- A checker that reads source line by line has to blank comments and
  strings first: the JavaScript inside Swift strings has its own empty
  `catch {}`.
- macOS runners have no `timeout` command, so a bounded
  `playwright install-deps` runs only on Linux there (`v8-spike.yml`).

Left for later (#1379): "Forget keys" in the iPad and iPhone agent
settings drops a failed Keychain delete without saying so
(`SettingsScreen.swift`, `forgetKeys`). It is in the baseline, as are the
UI test harness seeding a token with `try?` (`UITestHarness.swift`) and
`dropLegacy` in `Remote.swift`, which drops the error on purpose.
