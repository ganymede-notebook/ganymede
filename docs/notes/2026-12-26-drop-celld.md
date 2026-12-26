## 2026-12-26, Drop celld from the docs, the book and the agent skill (#1333)

cdp-kernel removed its deprecated celld target (tlockney/cdp-kernel#584,
pull request tlockney/cdp-kernel#613) after its latest release, 0.20.1. The install docs, the chart runtimes
table, the book, the web app's README and the agent's TypeScript skill no
longer mention celld.

`install.sh` drops it from the help text only. It still passes any
`--runtime` value to cdp-kernel, so `--runtime celld` works as before with
0.20.1, and a cdp-kernel release without the target explains itself.

The comment in `apps/web/src/lib/state-reset.ts` changes with #1312, whose
pull request runs the app builds anyway.
