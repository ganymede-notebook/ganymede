## 2027-01-02, Terminal codes that redaction read past (#1692)

On a published page, `/home/tom`, a rare terminal code and `main` showed as
`/home/tommain`: redaction did not count the code as a break, so it saw one
longer name. A forward tab (`CSI Y`), next and previous page (`CSI U` and
`V`) and the screen test `ESC # 8` now end a name, and so do the other cursor
moves of the same kinds, `CSI j` and `k`, `ESC 6` and `ESC 9`. The line size
codes (`ESC # 3` to `6`) and erasing (`CSI K`) still don't, because what
follows them is shown next to the name.
