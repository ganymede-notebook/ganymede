## 2026-12-28, Code font in agent replies (#1450)

Code in the agent panel takes the code font's face, style and ligatures:
fences, inline code, language labels, and the code, arguments and output on
tool, approval and edit cards. Its size is still the agent text's, never the
code font's size. With the system font chosen, nothing changes.

- The stylesheet names `var(--code-font, var(--font-mono))` in the panel's four
  monospace rules. `font-feature-settings` comes after each `font` shorthand,
  which would reset it.
- In the apps, `AgentFonts` holds the face, style and ligatures, so a change to
  them redraws the panel. SwiftUI doesn't follow Dynamic Type for a font made
  from a Core Text face, so it also holds the panel's `dynamicTypeSize`.
- SwiftUI doesn't embolden or slant such a font either. Bold code is built with its own
  weight (the `wght` axis, or Iosevka's bold file), and inline code drops the
  Markdown intents that would have SwiftUI change the font.
- `CodeFont.face` caches what it makes, so a streamed reply doesn't build a
  font per row on each snapshot.
- Italic code (comments, `*` around inline code) takes the face's italic file,
  which JetBrains Mono and Iosevka have, and stays upright in the others.
- `CodeFont.catalog` can be set, so the tests host the panel with the
  checkout's fonts.
