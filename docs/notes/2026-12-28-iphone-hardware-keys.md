## 2026-12-28, hardware keys on the iPhone (#1273)

**What.** With a hardware keyboard, the iPhone app's notebook takes the
command-mode keys (A, B, X, J, K, H, `?`) after a tap on a cell, and ⌘. as
Esc, as the iPad's does.

**Why.** WebKit on iOS gives the page a hardware key only during a text
input session. The iPad app hands the page the presses (#1347); the iPhone's
did not, though it uses the same web view.

**Evidence.** A temporary UI test pressed B with the hand-over turned off, on
the iPhone simulator in CI. In one of two runs nothing was inserted within 6 s.
In the other WebKit gave the page the press itself, 0.6 s late, as it does
with a first press on the iPad. With the hand-over on, B, A and X each ran
once in both runs, and the other keys worked.

**How.** The one gate is split. `PageWebView.takesPresses` says whether a
press goes to the page, on both devices: not from an unselected iPad tab's
web view, one off screen, as the iPhone's page is while it waits, running, in
a transparent view behind the folder list, or one under a sheet, such as the
Outline (the iPad's page took keys there too). `claimsKeyboard` now only means
taking the keyboard without a tap, which stays the iPad's.

**Tests.** `IOSPhoneKeyDeliveryUITests` (the keys run once each, and keys
typed on the folder list or over the Outline leave the notebook alone) and a unit test of
`takesPresses`.
