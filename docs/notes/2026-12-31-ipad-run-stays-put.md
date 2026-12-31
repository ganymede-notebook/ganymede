## 2026-12-31, Run stays in place while an iPad notebook opens (#1594)

The iPad toolbar added the inspector button once a notebook was open, which
moved Run left by about a button's width. A UI test that had already read
Run's position tapped its old place and opened the run menu; a person's tap
could miss the same way. The button now shows from the start, disabled until
a notebook is open, like Run and Share.

The toolbar can still change as a notebook opens (Trust, Notebook Access and
the journal picker come when the page reports them), so on the iPad the UI
tests' `waitForNotebookOpen` also waits until Run's frame has stayed the same
for a second (`waitForStill`).
