## 2026-12-28, SVG exports with `>` in a root attribute (#1485)

The HTML export ended an SVG's root tag at the first `>`, even one inside a
quoted value, so it could miss the `xmlns` that followed and add a second one.
The browser then refused the image. It now reads the tag's attributes with
their quotes and decides from their names which namespaces are missing.
