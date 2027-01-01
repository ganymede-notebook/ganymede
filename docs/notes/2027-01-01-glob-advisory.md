## 2027-01-01, glob advisory in the web app's tooling (#1593)

- GHSA-w4g8-mp59-hhc3 (low, a custom `ignore` object's
  `childrenIgnored()` is skipped for a pattern that starts with a literal
  directory) covers `glob` 9.2.0 to 15.0.13. `apps/web` has it through
  workbox-build and `apps/web/packages/jupyterlab-device` through
  @jupyter/builder, for development only, and neither passes such an
  object.
- Both already had an npm override for `glob`, which pinned 15.0.5. An
  exact pin in `overrides` holds back security fixes too, so each now says
  15.0.20, and minimatch, path-scurry and
  @isaacs/nonrecursive-glob-match move with it.
