## 2026-12-28, A Sentry error no longer stops a release (#1493)

In the 0.26.0 release, both macOS build jobs failed, and with them the
release. `sentry-cli debug-files upload --wait` waits at most 300 seconds
for Sentry to process the files. Sentry was still processing them when that
ran out, and `sentry-cli` reported `An unknown error occurred` and exited 1.

Uploads of debug files and source maps now go through
`scripts/sentry-upload.sh`. It tries twice, then leaves a warning on the
run and exits 0. The CLI's upload, the app's dSYMs and the web source maps
all use it. `sourcemaps inject` is local work and still fails the build.

Since an upload error only warns, a missing file has to fail somewhere
else. `scripts/cli-debug-files.sh` checks for the binary and its debug
info. On Linux and macOS it looks for line tables of `ganymede-cli`'s own
sources: a Linux binary built without debug info still has a `.debug_line`
section, from Rust's standard library. On Windows it checks that the `.exe`
and `.pdb` exist. It also runs on pull requests that change the
release scripts, which tries it on all five targets before a release.

Each attempt has a limit of 240 seconds, so a Sentry that accepts the
connection and never answers can't use up a job's time. The CLI's upload
waits for processing with `--wait-for 120`, which ends inside that limit.

`scripts/test-sentry-upload-platform.sh` tries the upload script with the
real CLI and with hung `node` processes, on all five targets in those pull requests,
because a break there would only warn at a release. In Git Bash the script
also ends native process trees with `taskkill`.

Also here, because this change runs the Mac builds anyway (#1498): a Mac
test of a command sent as a notebook opens had 200 ms to open it, which a
stalled runner can miss. It now has one second.
