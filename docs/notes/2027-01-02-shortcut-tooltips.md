## 2027-01-02, Keyboard shortcuts in tooltips (#1682)

A tooltip now ends with the key that does the same thing, as the person has
it now, in the web page and the Mac app.

- Web: `withKeys` in `apps/web/src/lib/shortcuts.ts` leaves out keys the
  page doesn't bind (`browserOnly` in the apps, `appOwned` under the app's
  menus). React reads it through `useShortcutLabels`, whose snapshot is a
  revision counter, since the app's commands can change without
  `customizations()` changing. The cells' buttons subscribe themselves.
- JupyterLab names a toolbar button by its tooltip unless it has a label,
  so the move buttons get a label that CSS hides.
- Mac: `MacTooltip` in `UserMenuKeys.swift` holds each tooltip's words,
  command id and fixed key, and views pass it the person's keys in their
  body, so a table test covers the views the test target leaves out. The
  tabs take theirs from `TabShortcutResolver.label`, as the overview does.
- A tab's tooltip is on its select button, not the whole tab: a `.help` on
  a container replaces the help of the buttons inside it for accessibility,
  which hid the ×'s.
- No key where it would do something else: Fill (⇧⌘↩ fills the area with
  the keyboard), an inactive tab's × and an inactive cell's Collapse Code.
- Mac folded strips: Sidebar, the notebook and a shown Terminal Panel name
  the key that restores them; the strip that brings back a hidden panel
  names the panel's own. The inspector tabs' strips name
  none: the inspector has one key, which shows whichever tab was last.
- Left for [#1684](https://github.com/ganymede-notebook/ganymede/issues/1684):
  in the Mac app Run always names ⇧↩, and Trust, Notebook Access and the
  agent's New name no key given in Settings.
