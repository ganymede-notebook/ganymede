## 2026-12-29, the code primer says `ganymede` (#1494)

The book page (`site/book`) used `jupyter.*` for the kernel's API and
called five parts unreleased that 0.26.0 has. Both are changed in the book's
own document and the page is rebuilt from it. Its date is now "27 Dec
2026, and release 0.26.0", since only that release's facts were checked
again. The rebuild also brings in four sentences reworded for #1504.

The app docs now say that the notebooks the app writes need cdp-kernel
0.21.0 or later on a server that brings its own kernel, since they use
`ganymede` (review of #1492).
