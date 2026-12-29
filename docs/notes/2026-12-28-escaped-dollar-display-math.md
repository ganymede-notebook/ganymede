## 2026-12-28, An escaped dollar sign in display math (#1456)

A docs script test now renders `$$a\$$$` and expects one display block with
`a` and a dollar sign, and nothing after it. If the display math pattern stops
reading `\$` as one character, the math ends one dollar early, KaTeX gets
`a\` and the build fails.
