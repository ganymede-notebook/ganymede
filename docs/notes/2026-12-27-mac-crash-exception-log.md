## 2026-12-27, Mac UI tests print the app's logged exception after a crash (#1361)

The Mac app's crash as the View menu opens (#1361) ends in
`+[NSApplication _crashOnException:]` under `-[NSWindow layoutIfNeeded]`. Its
crash reports have no `asi` and no `lastExceptionBacktrace`, so the job log's
summary of them gives the stack but not which exception AppKit threw, and the
reports' artifact can't always be downloaded. AppKit writes the exception to
the system log before it crashes, so the "Print app crash reports" step of
`apple-ui-tests.yml` now also prints the Ganymede process's log lines that
mention an exception or start with `***`, from the last 3 hours, when there was
a crash report.
