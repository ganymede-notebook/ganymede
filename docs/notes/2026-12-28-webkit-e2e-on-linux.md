## 2026-12-28, web: the nightly WebKit e2e suite runs on Linux, weekly on macOS (#1398)

`web-e2e-webkit.yml` took about 40 minutes of a macOS runner each night and
each time it was dispatched as a pull request's proof: about 13 hours from
2026-12-23 to 12-27. GitHub runs five macOS jobs at a time for us, so those
runs held up the app builds. The nightly and dispatched runs now use
`ubuntu-latest`; a run each Sunday, and a dispatch with
`runner: macos-latest`, use macOS. Dispatch macOS when a change depends on
Apple's port: fonts, media, scrolling or downloads.

Two things differ in Playwright's WebKit on Linux, and the specs allow for
them:

- A download's suggested name has underscores for spaces. The specs compare
  with `downloadName()` (`e2e/helpers.ts`), which changes the expected name
  only there.
- A wheel scroll is animated. The journal's follow test read the position it
  should keep while the scroll was still moving; it now waits for it to stop.
  The tall output test compares two boxes read one after the other, and
  retries.

One spec is less steady there: the in-page kernel's New Notebook from File
(`page-kernels.spec.ts`) failed its first try in both complete local runs,
once because DuckDB's worker didn't load, and passed on the retry. It passes
alone. The cause is open in #1405.
