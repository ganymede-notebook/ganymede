## 2026-12-28, Main builds run nightly, not on every merge (#1402)

Each merge to `main` started two sets of macOS jobs for the `main-build`
prerelease: `release.yml`'s two Mac builds of the CLI and the XCFramework,
and `apple-main-build.yml`'s signed Mac app. From December 23 to 27 they
took about 27 hours of macOS runner time, and pull requests waited behind
them, since GitHub runs only a few macOS jobs at once. Nobody needs a new
prerelease several times a day.

- **Both build once a night**, at 10:07 and 10:37 UTC, and on a manual run.
  A merge that isn't a release commit now builds nothing in `release.yml`.
  Releases work as before: the push of a release commit builds and
  publishes it.
- **A night with nothing new builds nothing.** `scripts/last-nightly.sh`
  asks GitHub for the commit of the workflow's last successful scheduled
  run, and `scripts/release-plan.sh` (the CLI) and
  `scripts/apps-ci-changes.sh` (the app) compare `main` with it. A failed
  night isn't counted, so the next one makes up for it. If GitHub can't
  answer, it builds. It also builds after a failed or manual run at
  another commit: that may have replaced the prerelease, and the commit may
  since have been reverted.
- **The schedule never publishes a release.** A nightly run could find a
  release commit whose own run is still building or has failed; it makes
  a main build of it instead.
- **What a run builds is now decided in a tested script.**
  `scripts/release-plan.sh` was inline in `release.yml`.
- **A re-run of an old night stops with an error** once `main` has moved on:
  its older files would otherwise stay on `main-build` until the next change.

What it costs: `install.sh --main` and the app's Bleeding edge channel can
be a day behind `main`, and a break that only a release build shows (such
as in the Windows or Intel Mac build) turns up the next morning rather
than right after the merge.
