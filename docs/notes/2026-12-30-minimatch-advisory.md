## 2026-12-30, minimatch advisory in the web app's tooling (#1558)

- GHSA-p9q2-3w37-w9wr (moderate, slow compile of a crafted glob) covers
  `minimatch` 11.0.0 to 11.0.24. `apps/web` and
  `apps/web/packages/jupyterlab-device` had it through eslint,
  typescript-eslint and glob, for development only. Both lockfiles now have
  11.0.28, the version cdp-kernel uses.
- `apps/web` had four copies of `minimatch` 11. Every range allows 11.0.28,
  so one copy replaces them, and no override is needed.
