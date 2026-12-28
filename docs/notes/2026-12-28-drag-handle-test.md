## 2026-12-28, A test for the hidden drag handle, and notes inside lists (#1264)

The fix that hides a read-only notebook's add-cell buttons on touch
screens also hides the cell's drag handle, but the test only looked at
the buttons. It now checks the handle on a tablet too; a phone has none.

GitHub renders an alert (`> [!NOTE]`) only at the top level. Inside a list
item it shows the marker as text, so `CLAUDE.md` now says to write an
"Unreleased" note there as a plain quote. `scripts/release.sh` and
`check-unreleased` look for `**Unreleased.**`, which stays.
