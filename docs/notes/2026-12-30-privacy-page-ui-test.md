## 2026-12-30, the iPhone test of the privacy page (#1562)

- `testAFileShowsAfterTheCrashReportQuestionsPrivacyPage` waited 15 s for
  the app to leave the foreground after Privacy…, and once it didn't (run
  52754982662).
- The cause was a slow Safari, not a lost tap or a fault in the app. The
  run's result bundle shows the tap working and iOS starting Safari 1.3 s
  later. It was Safari's first start on that simulator: a report Safari
  wrote 28 s after it started has it still connecting its first window, and
  the app stays in front until there is one.
- First starts that passed in other runs took 6 to 13 s, and the retry in
  the same run, with Safari started once, under 3 s.
- The test now waits up to 90 s, and its failure says whether the question
  is still up, which tells a lost tap from a slow Safari.
