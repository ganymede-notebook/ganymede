## 2026-12-28, A switch for our own Mac (#1419)

GitHub is short of Macs: our Mac jobs wait up to hours, and one that waits
about two is dropped. The repository variable `MINI_JOBS` can now send
`apple-device-swift`, `apple-macos` and `apple-ios` of `apps.yml` to a Mac
mini of ours. No runner takes them yet, so it stays unset and nothing has
moved.

The `changes` job decides, in one place: only for runs the owner started, on
this repository's own branches. That isn't the protection, since a pull
request can change the workflow. The plan is that the mini checks the same
things itself before it takes a job, and runs each one in a virtual machine
that is deleted afterwards. The variable stays unset until that is in place.
