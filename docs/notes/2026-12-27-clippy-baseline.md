## 2026-12-27, a clippy baseline that can only shrink (#1378)

`scripts/clippy-baseline.mjs` runs clippy with `disallowed_methods`, six
panic lints and `let_underscore_must_use`, and compares a count per file
and lint with `scripts/clippy-baseline.json`. CI runs it in the `rust`
job. [Development](../development.md#build-and-test) says how to use it.

- The `clippy.toml` is in `scripts/clippy-conf/`, not at the root, so the
  `-D warnings` steps and a plain `cargo clippy` don't change.
- Test code is what `cargo clippy --all-targets` reports and `cargo
  clippy` doesn't, so it runs twice. Sleeps count only in test code; the
  rest only outside it.
- A sleep inside a polling loop doesn't count. At first it did, and one
  day of merges added a dozen polls that would each have had to raise the
  baseline, which teaches people to raise it without looking.
- A count above the baseline fails; one below is only a notice, so two
  pull requests that lower one count, or a newer clippy that finds fewer
  sites, don't turn main red. CI installs the latest stable Rust, so one
  that finds more does, as with the `-D warnings` steps.
- The lints run with `--force-warn`, so an `#[allow]` doesn't hide a site.
- It runs only on Linux: the counts are Linux's.
- These lints would not have caught #476 or #478.
- `.lock().unwrap()` and `.lock().expect("...")` don't count. `.read()` and
  `.write()` on an `RwLock` do, and are in the baseline.
- A missing `clippy.toml` fails the run. Clippy itself falls back to its
  defaults, which refuse no method, and every such count would drop to 0
  with only a notice.

Reading the sites outside tests for panics a client can reach and state
written in place found one panic: the lab page's template renderer on
`{#}` or `{%}` in the installed `index.html`.
