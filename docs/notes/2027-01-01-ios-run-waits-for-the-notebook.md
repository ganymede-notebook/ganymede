## 2027-01-01, iOS Run waits for the page's notebook to open

On the iPad and iPhone, a tap on an enabled Run sometimes ran nothing (#1637).
The UI tests hit it: the probe form test on the iPad and the connected machine
test on the iPhone each waited for Run to be enabled, tapped it, and got no
output, and no kernel log was written.

Run was enabled by `PageState.hasNotebook`, which is true once the page sets
`path`, as it starts to open a notebook. The page answers a notebook command
only once its notebook controller is in (`if (!c) return false;` in
`App.tsx`'s command handler), which it reports as `notebookOpen`. A run sent
between the two was dropped without a word.

Run on the iPad (the toolbar's button and the run capsule), Run Cell's menu on
iOS and the iPhone's run pill now stay dimmed until
`PageState.notebookHasOpened`. The UI tests' `waitForNotebookOpen`, which waits
for Run to be enabled, then waits for the notebook to have opened too. The Mac's
Run button already follows `editsCells` and its tests haven't shown the drop;
it isn't changed here.
