## 2027-01-01, Written release notes in TestFlight (#1600)

- **Problem:** the release page and the Mac app's update window show a
  release's written notes (#1590), but TestFlight's "What to Test" still
  listed pull request titles.
- **A release's build now gets the written notes**, from
  `release-notes/vX.Y.Z.md`, in `testflight-notes.mjs`. Without the file, or
  with nothing in it for iPad and iPhone, the list is as before.
- **What testers see:** an item stays when a pull request it cites changes
  the iPad and iPhone app, by the rule the list already used. An item
  whose first sentence names only the Mac goes, and so does a section for
  the Mac; `--release` and the release's log name what was left out. The prompt asks for Mac-only changes
  in bullets of their own. cdp-kernel's items stay, since the app has that
  kernel, though some are about Node only.
- **Plain text**, since TestFlight shows Markdown's marks, and whole items
  are dropped at 4,000 characters. The `Built from` line stays last: the
  next build starts its list there.
- **Only `release.yml` passes the release's tag.** A build made between
  releases has the last release's version, and would otherwise repeat its
  notes.
