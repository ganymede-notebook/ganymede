## 2026-12-28, CI: app jobs build one library slice, and main saves the large caches (#1397)

Each app job in CI built `GanymedeFFI.xcframework` with all three slices and
linked one. In `apple-ios` (run 52077275736, 2026-12-27) compiling them
took 12m41s. `apple-macos`, `apple-ios` and the UI test jobs now pass
`apple-setup`'s `ffi-targets`, and a UI test job reads the slice the
`apps.yml` job for its platform cached.

GitHub keeps 10 GB of caches for a repository and evicts the least recently
used. In that run the two app jobs saved about 4.5 GB: the Swift packages
(1.8 GB, evicted between `apple-macos` restoring them and `apple-ios` asking
44 minutes later), `target/` twice from `apple-macos` (0.9 GB each, one Rust
cache step for the XCFramework and one for the CLI) and once from `apple-ios`
(0.7 GB), and the XCFramework (0.2 GB). A pull request's entries can be read
only by that pull request, but count the same. So:

- `Swatinem/rust-cache` and the Swift packages are saved only on `main`. Pull
  requests restore `main`'s. What is lost is a second push reusing its own
  first build after a `Cargo.lock` or `Package.resolved` change.
  `v8-spike.yml` keeps its own Rust cache, since it runs on pull requests, not on pushes to `main`.
- The CLI's CI build has its own target folder and one Rust cache for every
  job that builds it. The web e2e jobs each had a copy of the same build.
  Sharing `target/` with the XCFramework would compile some dependencies once
  instead of twice, but then whichever was built alone first would be saved
  under the key both read.
- The XCFramework's key leaves out `ganymede-cli` and `ganymede-engine`. A
  merge that changes only those runs `apple-macos` but not `apple-ios`, so
  `main` would have saved no simulator slice under the new key.
