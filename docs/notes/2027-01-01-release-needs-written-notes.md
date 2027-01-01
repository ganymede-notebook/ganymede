## 2027-01-01, A release pull request needs its written notes (#1626)

- **Problem:** nothing enforced saving `release-notes/vX.Y.Z.md` before the
  merge. Without it the release goes out with pull request titles, and the
  Mac app's update window can't be changed afterwards: its feed is signed.
- **The `PR links an issue` check now fails** a pull request that changes
  the workspace version until the file is there and not empty
  (`scripts/check-pr-release-notes.mjs`). It goes by the version, not the
  branch or title. Prereleases pass.
- **When the model is down**, a description line
  `No written notes: <reason>` lets the release through.
