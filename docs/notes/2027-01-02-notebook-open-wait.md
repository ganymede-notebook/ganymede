## 2027-01-02, iPad UI tests: the notebook-open wait uses its timeout twice (#1691)

On the iPad, `waitForNotebookOpen` waits for Run to be enabled and then to stay
in place. The second wait always had 30 s, even where a test asked for 90 s for
a slow runner. It now gets the test's timeout, and never less than 30 s, since
some tests ask for 15 s.
