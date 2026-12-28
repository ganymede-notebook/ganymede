## 2026-12-27, ws 8.23.4 in the web app's lockfiles (#1407)

`apps/web` (8.23.1) and `apps/web/packages/jupyterlab-device` (8.23.2) now
resolve ws 8.23.4, which fixes two denial-of-service bugs: decompression that
went on past the payload limit (GHSA-8862-65x6-997w) and quadratic work on
many small buffered chunks (GHSA-25qv-j4h4-x525). ws comes in only through
other packages, and every range already allowed it, so only the lockfiles
change.

`npm audit` and Dependabot alerts didn't list either advisory on the day of
this change; they were named in the release notes of the ws bump Dependabot
opened for `validation/`. So when a dependency PR's notes name an advisory,
look for the same package in the other lockfiles too.
