## 2026-12-28, Inspector text size (#1451)

The Mac's interface text size now reaches the Variables inspector and the
column of icons a filled area folds into. The setting is the sidebar's,
`interfaceSize`, and its section in Settings is now "Sidebar and Inspector".

- `Inspector` applies `followingInterfaceSize` to the tab picker's row and to
  the Variables tab, not to the whole panel. The Agent tab has its own size and
  would otherwise inherit the font, the row size and the line limit.
- The variables views are shared with iPad, which reads the environment's unset
  default and keeps its fonts.
- While a size is set, rows of controls use `InterfaceWrapLayout`, which starts
  a new line for what doesn't fit. Unset, they are plain `HStack`s as before.
- The filter's row holds a text field, so it switches layouts through
  `AnyLayout`, which keeps the field and its focus.
- At a set size a variable row's hover buttons lie over its end, so its height
  doesn't change under the pointer.
- The hover buttons' backing is as high as the line under it, to cover its text.
- The message for no variables, and Show functions, set the size themselves when
  they are rows: the list replaces a row's font when it is the list's own.
- Indents stop growing at 18 points, and give way in a narrow row so that a
  deep name keeps some room. The expression result's height stops at 20.
- The tab picker takes a larger control size. AppKit draws its titles at its
  own size.
- A `FoldedStrip` row, over or under the terminal panel, keeps its size.
- `FillButton` and `copyToPasteboard` moved to their own files so the unit test
  targets can compile `Inspector.swift`.
