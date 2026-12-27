## 2026-12-27, a clippy baseline that can only shrink (#1378)

`scripts/clippy-baseline.mjs` runs clippy with `disallowed_methods`, four
panic lints and `let_underscore_must_use`, and compares a count per file
and lint with `scripts/clippy-baseline.json`. CI runs it in the `rust`
job. [Development](../development.md#build-and-test) says how to use it.

- The `clippy.toml` is in `scripts/clippy-conf/`, not at the root, so the
  `-D warnings` steps and a plain `cargo clippy` don't change.
- Test code is what `cargo clippy --all-targets` reports and `cargo
  clippy` doesn't, so it runs twice. Sleeps count only in test code; the
  rest only outside it.
- `.lock().unwrap()` doesn't count. `.read()` and `.write()` on an
  `RwLock` do, and are in the baseline.

Reading the sites outside tests for panics a client can reach and state
written in place found one panic: the lab page's template renderer on
`{#}` or `{%}` in the installed `index.html`.
