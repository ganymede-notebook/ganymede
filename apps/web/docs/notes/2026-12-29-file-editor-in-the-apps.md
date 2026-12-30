## 2026-12-29, the shared file editor in the Apple apps (#1502)

The Mac, iPad and iPhone apps edit files in `lib/file-editor.ts`, held by
`file.html`. The native text view, its typing help and line numbers are gone.

Things that are easy to get wrong:

- The page owns the text. The app has a copy that may be a moment old, so a
  save asks first, and a reload from disk is something the page may refuse.
- Change the document's state inside the page's reply, not after an `await`
  of it: a script message delivered in between would be read against the old
  state.
- `edited` is posted at once on the first edit after a set or a taken text.
  That is what makes a close right after typing see a dirty file.
- The web view is the document's, not the SwiftUI view's. A container takes
  it when it comes on screen, and an update takes it back only if no
  container on screen has it.
- The editor's page has a data store of its own, so it can't read the cells'
  Wrap Code switch: the notebook page tells the app in its `state` message,
  and only a change counts, or a page never switched would turn wrap off.
- Emmet's Tab switch starts on, so there a page's first word counts only
  when it is off.
- Unit tests that load a page run on macOS only. On the iOS simulator they run
  in no app, and on GitHub's Macs WebKit's processes stopped answering there
  for minutes. Longer waits, `inactiveSchedulingPolicy` and another data store
  didn't help. `IOSWorkspaceUITests` opens the editor in the app instead.
- A `WKWebView` in no window is suspended by default, so a hidden tab's page
  sets `inactiveSchedulingPolicy = .none`.
- SwiftUI's `accessibilityHidden` doesn't reach the web view inside a
  representable: the container answers for it, on the Mac as on iPad.
- On iOS, WebKit places the cursor for the tap that gives the focus, and
  CodeMirror can put its own back before it hears of that. `firstTap` takes
  WebKit's at the click.
- A hidden iPad tab keeps the keyboard unless told to end editing, and typing
  goes on in it.
