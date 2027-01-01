## 2027-01-01, iOS tests wait longer for events that must come (#1625)

- **Seen:** `PyodideSettingsTests` waited 5 s for a notification on a slow
  simulator and failed, in a pull request that changed no app code. The test
  took 36.7 s, against 0.1 to 1.5 s in other runs.
- **Fix, in the tests only:** the unit tests' waits of 2 or 5 s for an event
  that must come, both expectations and the polling in `APIReferenceTests`,
  `OpenedFilesTests`, `PageModelTests` and `ServerCapabilitiesTests`, now allow
  60 s. Polls that counted passes have a time limit instead. A wait ends when
  its event comes, so a passing test takes as long as before.
- **Left alone:** waits that check something stops promptly, such as the 2 s
  one for a cancelled request in `ServerCapabilitiesTests`: the request's own
  time limit would stop it later, so a longer wait could pass without the
  cancellation. Waits in test files that run only on the Mac also keep their
  limits.
