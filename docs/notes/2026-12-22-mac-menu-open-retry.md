## 2026-12-22, Mac UI tests open a menu again when the click opened nothing (#1351)

`MacAccessibilityAndLayoutUITests.testZenModeInFullScreen` failed in the
2026-12-25 nightly on macOS (614671b): after a click on View, its Enter Full
Screen item, found by its `toggleFullScreen:` identifier, never showed. The
click went through with no warning and the app was still running at
teardown, so the menu didn't open. Why isn't known.

`openMenu(_:showing:)` (by title) and `openMenu(_:showing:named:)` (for an
item found another way) open a menu and wait for an item, and open the menu
again, up to three times, when the item isn't there. If the app has quit by
the end of a wait, they fail without trying again, with "the app quit while
opening View" (with the menu's name), since another try can't help. The helpers (`ensureForeground`, `menuItem`, `openMenu`,
`closeMenus`) are an extension of `GanymedeUITestCase`, so every macOS UI
test has them.

The branch's own Mac UI run at ed9c1f0 (52000011905) then failed
`MacAgentSettingsUITests.testApprovalsAndTheAutoRunLimitPersistAcrossARelaunch`
the same way with a pop-up: the test read the Approvals pop-up's items,
pressed Escape, clicked the pop-up again a quarter of a second later, and
its menu never showed, with the app still running. The next run (52017522443,
a1bfe8a) showed why, once `pick(_:in:)` retried: its later clicks landed on
the Model pop-up. The Model menu shows only once the provider's models load,
and it moves the pop-ups below it, so the Approvals pop-up found by its row
before then can be somewhere else by the click. The test now waits for the
Model menu before it finds Approvals, and `pick(_:in:)` finds its pop-up
again for each of up to three clicks.

Two other failures first read as the same thing were the app crashing as View
was opened: `MacMachineDeviceAndTerminalUITests.testAnSSHOnlyMachineDimsNewTerminalAndOffersItsSSHTerminal`
(2026-12-22, 6030031) and `MacWorkspaceUITests.testQuitInZenModeReopensTheLayout`
(2026-12-26, 824cf5d, and this branch's run at 064a95e). Their crash reports
were captured a second or two after the click, with
`+[NSApplication _crashOnException:]` under `-[NSWindow layoutIfNeeded]`, and
XCTest then logged "Unable to monitor event loop". Those tests use the helper
too, so a crash there now fails with the message above; the crash itself is
#1361.
