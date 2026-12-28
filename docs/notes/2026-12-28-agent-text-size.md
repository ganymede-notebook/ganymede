## 2026-12-28, Agent text size (#1445)

The agent panel has its own text size, saved with the code and Markdown
fonts as `codeFont.agentSize` and clamped to 8 to 32. With none set, the
panel keeps its own sizes, and iPad and iPhone still follow the system text
size. Two bars change layout at the default size, where they used to
overflow: the browser's meta bar with a session badge, and the native top bar
in a narrow inspector with a long mode label.

- Native panel: `AgentFonts` turns a text style into a font, scaled by the
  size over the style's standard callout size. Button titles grow up to 15
  points on the Mac, so the longest fits a card in the narrowest inspector. On
  iPad and iPhone, where they start at 15, they grow to 24, or to the size the
  system text setting gives if that is larger, and wrap when they must. Their font is on the
  label's text: AppKit ignores one set on the button, but grows the bezel to
  fit its label.
- Native top bar: one row where it fits, otherwise the model's name over the
  controls, where the mode's label may truncate.
- On iPad and iPhone, Accept and Reject stack when they don't fit side by
  side, and New starts from the size the system gives it, 15 points (#1469).
- On iPad and iPhone the Settings stepper starts from the callout size at the
  person's current text size.
- Browser panel: `--agent-scale` on the root multiplies the panel's pixel font
  sizes in `app.css`, and those of the agent-off and loading views. The list
  indent keeps room for "10." at every size, in wide system fonts too.
- Browser meta bar: with a session badge it did not fit one row at the default
  size, which cut off the Settings button. It wraps to two rows: the badge
  beside the model's name, then the mode, New and Settings. At large sizes it
  takes more rows.
- The editor and terminal don't redraw for it. The notification key
  `markdownOnly` is now `codeUnchanged`.
