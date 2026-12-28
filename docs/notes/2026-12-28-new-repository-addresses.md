## 2026-12-28, the repositories moved to ganymede-notebook (#1369)

ganymede, cdp-kernel, obsidian-notebook-library and ganymede-meta were
transferred to the `ganymede-notebook` organization on 2026-12-28. GitHub
redirects the old addresses for git, pages, releases and the Mac app's
update feeds, as long as nobody creates a repository at an old name. This
change replaces the addresses in code, workflows and docs. Changelogs, dev
logs and the review evals keep the old ones.

Unchanged: `tlockney/ganymede-ui` and `tlockney/ganymede-device`, which
didn't move, and the npm names under `@tlockney`, which change separately
(#1369, steps 12 and 13).

Container images don't move with a repository. The old address keeps the
images through 0.25.0, and the next release publishes to
`ghcr.io/ganymede-notebook/ganymede`, where GitHub creates the package as
private: make it public once.

Attestations don't move either. `gh attestation verify --repo` finds none
for 0.25.0 under the new or the old repository name; `--owner tlockney`
does. `--signer-repo tlockney/ganymede` keeps out archives another
repository of that owner attested. [Install](../install.md#verify-a-download) says so.
