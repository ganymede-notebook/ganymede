## 2026-12-28, the site moved to ganymede-notebook.com (#1369)

ganymede-notebook.com is the site's domain, to match the organization's
name. GitHub Pages serves one custom domain per site, so ganymede-server.com
redirects at Cloudflare, path and query included. That domain has to stay
registered: released apps, the published install command and links elsewhere
use it.

Some names keep `ganymede-server`, because they are identifiers and not
addresses: the event schemas (`https://ganymede-server.com/events/...`),
which clients compare, and the apps' bundle ID and app group
(`com.ganymede-server.Ganymede`), which macOS and iOS tie settings,
keychain items and updates to.

cdp-kernel's docs still link to the old domain, so the site's build
(`docs/scripts/fetch-cell-api.mjs`) turns links to either into its own
pages.
