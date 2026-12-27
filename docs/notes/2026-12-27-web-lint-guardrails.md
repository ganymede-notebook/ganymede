## 2026-12-27, web: lint rules for the web app's recurring bug classes (#1378)

`apps/web/eslint.config.js` now has type-aware rules for `src/` and the
packages' `src/` (floating and misused promises, `await` of a non-promise,
non-`Error` throws and rejections, non-exhaustive switches, `sort()` with no
comparer), refuses a rejection handler that does nothing (`.catch(() => {})`) with no
comment in it (a rule of our
own, `scripts/eslint-rules.mjs`), `JSON.parse` outside `parseJson`, browser
storage outside its wrapping modules, and in `e2e/` floating promises and
`waitForTimeout`. Existing violations are in `eslint-suppressions.json`,
ESLint's bulk suppressions: a count that no longer occurs fails the run.
Nothing stops the file growing (`--suppress-all`), but growth shows in the
diff, and review refuses it. `npm run lint` went from 25 s to about 70 s.

`ignoreVoid: false` means `void f()` is refused too: most of the app's voided
promises go to functions that report their own failures, but nothing tells
those apart from the ones that don't. No single helper takes most of them, so
they are baselined rather than allowed by name. Reading them found four
actions that failed without a word, now fixed: the sidebar's Shut Down,
Settings' Forget saved keys, Shut Down Kernel and Shut Down Other Kernels in
the command palette, and Rename Symbol when the language service doesn't
answer.

`packages/jupyterlab-device/src` is linted too, with nothing to baseline.

Review also found: a palette failure's notice outliving a retry or a server
switch, Refresh Kernel List failing without a word, Forget saved keys stopping
at the first failure, and Save removing a key the sheet couldn't read. Fixed.

An `eslint-disable` comment with no ` -- reason` fails `npm run lint`, checked
by a second ESLint run with inline config off so a blanket disable can't hide it.
