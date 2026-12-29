## 2026-12-28, A Sentry error no longer stops a release (#1493)

In the 0.26.0 release, `sentry-cli debug-files upload --wait` got
`An unknown error occurred` from Sentry and exited 1. That failed the two
macOS build jobs, and with them the release.

Uploads of debug files and source maps now go through
`scripts/sentry-upload.sh`. It tries twice, then leaves a warning on the
run and exits 0. The CLI's upload, the app's dSYMs and the web source maps
all use it. `sourcemaps inject` is local work and still fails the build.

Since an upload error only warns, a missing file has to fail somewhere
else. `scripts/cli-debug-files.sh` checks for the binary and its debug
info. On Linux and macOS it looks for line tables of `ganymede-cli`'s own
sources: a Linux binary built without debug info still has a `.debug_line`
section, from Rust's standard library. On Windows it checks that the `.exe`
and `.pdb` exist. It runs on pull requests too, which tries it on all five
targets before a release.

The CLI's upload uses `--wait-for 300` instead of `--wait`, so a stuck
Sentry can't use up the job's 45 minutes.
