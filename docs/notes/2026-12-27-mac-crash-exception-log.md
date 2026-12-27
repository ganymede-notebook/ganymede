## 2026-12-27, Mac UI tests print the app's logged exception after a crash (#1361)

The Mac app's crash as the View menu opens (#1361) ends in
`+[NSApplication _crashOnException:]` under `-[NSWindow layoutIfNeeded]`. Its
crash reports have no `asi` and no `lastExceptionBacktrace`, so the job log's
summary of them gives where AppKit crashed, not which exception was thrown or
by what code.

AppKit logs the exception before it crashes. A check on the hosted runner
(macOS 26.7.3, the scratch branch `claude/scratch-crash-log`, run 52087814704)
crashed a small AppKit app named Ganymede by throwing from a view's `layout`.
`log show` then held two entries for it: a fault from
`com.apple.hiservices:HIExceptions` with the exception's name and its reason
hidden (shown as private), and an error from `com.apple.AppKit:General` with the
whole backtrace from where it was thrown, the app's own `layout` frame
included. The app's stderr was empty.

So the "Print app crash reports" step of `apple-ui-tests.yml` now also prints
the Ganymede process's log lines that mention an exception or start with
`***`, from the last 3 hours, when there was a crash report. That gives the
exception's name and the code that threw it, though not its reason. It keeps
`log show`'s errors and says if it failed.
