## 2026-12-29, The API form in the Mac and iPad apps (#1356)

- `ApiFormUITests.swift` fills in the `probe` form in the apps and sends it,
  with Return and with its button. It runs nightly on the Mac, iPad and iPhone.
- The cell replaces `fetch` with a function that answers for the API, so the
  test needs no server and no network.
