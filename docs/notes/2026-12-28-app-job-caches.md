## 2026-12-28, CI: app jobs build one library slice, and only main saves Rust caches (#1397)

Each app job in CI built `GanymedeFFI.xcframework` with all three slices and
linked one. In `apple-ios` (run 52077275736, 2026-12-27) that step took
13m41s. `apple-macos`, `apple-ios` and the UI test jobs now pass
`apple-setup`'s `ffi-targets`, and a UI test job reads the slice the
`apps.yml` job for its platform cached.

GitHub keeps 10 GB of caches for a repository and evicts the least recently
used. The three-slice framework was a 1.7 GB entry for each version of
`crates/`, and in that run `apple-macos` also saved its `target/` twice (0.9 GB
each: one Rust cache step for the XCFramework, one for the CLI) and
`apple-ios` 0.7 GB. Entries were evicted before anything read them. So:

- `Swatinem/rust-cache` saves only on `main`. A pull request's copy can be
  read only by that pull request. A first push still restores `main`'s; what
  is lost is a second push reusing its own first build after a `Cargo.lock`
  change. `v8-spike.yml` keeps its own, since it never runs on `main`.
- The CLI's Rust cache has one key for every job that builds it, where each
  web e2e job had its own copy of the same build, and `apple-setup` skips it
  when the XCFramework's step already covers `target/`.
- The CI XCFramework has no line tables. For the iOS features built on
  Linux, they are 230 of the static library's 391 MB. A crash report from a
  test run still names the Rust functions, without lines. Signed builds keep
  them.
- The CLI's CI build uses the XCFramework build's `strip`, debug and
  deployment target settings, so on a Mac its dependencies aren't compiled a
  second time.

Caches stored under the old keys aren't read any more, so the first run on
`main` after the merge builds everything once.
