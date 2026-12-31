## 2026-12-31, Written notes in the Mac update window (#1590)

- **Problem:** written release notes (#1500) could only be put on a release
  that was already out. The update window reads the signed `appcast.xml` that
  `release.yml` attaches to the release, so it showed pull request titles.
- **Now the notes can be saved before the release**, as
  `release-notes/vX.Y.Z.md` on the release branch. `release-notes.mjs save`
  writes it from a preview, `page` makes the release's body from it and
  `update` the update window's text. Without the file, both give what
  `release.yml` and `release-app.sh` gave before.
- **The update window** drops the pull request references that end a line,
  outside code blocks, and ends with a link to the release.
- **A preview before the release** has no release page to read, so it takes
  the pull requests from the checkout's `CHANGELOG.md` and the cdp-kernel
  version from `apps/web/package.json`. `release.sh` starts one on the
  release branch.
- **A saved file can be edited by hand.** `release-notes.test.mjs` checks
  each one against its `CHANGELOG.md` section, and a change under
  `release-notes/` counts as code, so CI runs the test.
