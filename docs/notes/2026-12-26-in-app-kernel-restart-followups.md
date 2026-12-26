## 2026-12-26, follow-ups to the in-app kernels on the background server (#1312)

- A test covers a restart that becomes owed while the restart question is
  open: **Later** answers the question that was asked, so the newer restart
  stays owed.
- `apps-mac-automation.md` says that an unsigned build writes the setting
  but doesn't restart the server for it. A restart by hand opens the socket,
  but the app registers its kernels only with a server it verified, which an
  unsigned build never does, so they don't appear there.
- A comment in `state-reset.ts` no longer names celld. It was part of #1333,
  but an app source file starts the macOS builds, which the docs change for
  that issue doesn't need.
