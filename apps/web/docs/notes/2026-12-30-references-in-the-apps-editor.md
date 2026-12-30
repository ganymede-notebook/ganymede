## 2026-12-30, references in the apps' text editor (#1573)

The apps' editor page shows the browser app's `ReferencesPanel` under the
text. The page has no React until the first list (`lib/file-references.ts`).
The panel takes a function that reads a file, not a backend, since this page
has none: it asks the app (`{ask: 'read', path}`), which answers with the text
of a file in its server's folder and nothing else.

The panel's `max-height` is a share of its container, so the page wraps the
editor and the panel in `#file-page`, which is what the on-screen keyboard
shrinks now.
