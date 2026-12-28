## 2026-12-28, Docs: bad TeX on a cell API page no longer stops the site (#1473)

- The cell API pages are copied at each site build, some from cdp-kernel's
  main, so a sentence there with two dollar signs could stop the deploy with
  no change here.
- On `cell-api/` pages, math KaTeX can't read now stays as source and the build
  warns, naming the page. Every other page still fails the build.
