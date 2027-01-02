## 2027-01-02, Terminal codes that redaction read past (#1692)

On a published page, `/home/tom`, a rare terminal code and `main` showed as
`/home/tommain`: redaction did not count the code as a break, so it saw one
longer name. These now end a name: a forward tab (`CSI Y`), the page codes
(`CSI U` and `V`, and `CSI P`, `Q` and `R` with a space before the letter),
the screen test `ESC # 8`, and the cursor moves `CSI j`, `CSI k`, `ESC 6`,
`ESC 9`, `ESC K` and `ESC L`. The line size codes (`ESC # 3` to `6`) and
erasing (`CSI K`) still don't, because what follows them is shown next to the
name.
