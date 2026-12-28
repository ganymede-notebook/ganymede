## 2026-12-28, Agent text size (#1445)

The agent panel has its own text size, saved with the code and Markdown
fonts as `codeFont.agentSize` and clamped to 8 to 32. With none set, the
panel looks as before, and iPad and iPhone still follow the system text size.

- Native panel: `AgentFonts` turns a text style into a font, scaled by the
  size over the style's standard callout size. Buttons grow through their
  control size, since AppKit bezels have fixed heights.
- Browser panel: `--agent-scale` on the root multiplies every panel font
  size in `app.css`.
- The editor and terminal don't redraw for it. The notification key
  `markdownOnly` is now `codeUnchanged`.
