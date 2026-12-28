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

A third spec, `page-kernels.spec.ts`, failed its first try in both complete
local runs, but not because of the port: it loaded DuckDB from a CDN that
refused some requests (#1405, its own note).

The first complete run in CI also found a spec that failed on the narrow and
short touch sizes, on any system: `probe-form.spec.ts`, new that day, tapped
the sidebar's New Notebook button, which is hidden there, and then the form
under the note about where the notebook is saved. It now uses the empty page's
button and dismisses the note.
