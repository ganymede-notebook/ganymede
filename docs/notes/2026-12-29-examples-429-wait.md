## 2026-12-29, the examples on Node, Deno and Bun wait before running again

Web examples failed on main at ec9d91b (2026-12-28) in its node job:
`02-web-apis` failed with Wikipedia's `429 Too many requests`, ran again at
once as `scripts/examples-kernels.mjs` allows, and got the same answer. The
job passed when it was run again later. Wikipedia refuses a shared CI address
for a while, so an immediate second run seldom helps.

An example whose cells all finished but failed now runs again after 20
seconds, and once more after another 60. One that timed out or lost its kernel
still isn't run again, so a hang can't multiply the job's time.

On 2027-01-01 the review of #1618 noted that the retry line didn't say why an
example failed, and the reason was lost once a later run passed. In #1618's
own CI, `02-web-apis` failed twice and then passed, and the log can't say
whether Wikipedia refused it. The retry line now prints the failing cells and
their errors, as the final line does for an example that still fails.
