## 2026-12-26, PR reviews no longer wait for CI (#1349)

The scheduled reviewer used to skip a pull request, other than a release
one, until every check was green, so a review requested right after a
push did nothing. It now reviews while CI runs and says in the review that CI was pending. It
still skips a pull request with a failed check, since the author has to
push again. Merging still needs green CI and a passing review.
`CLAUDE.md` now says so.
