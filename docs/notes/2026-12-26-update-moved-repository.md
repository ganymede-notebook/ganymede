## 2026-12-26, `ganymede update` follows a moved repository (#1371)

`ganymede update` and the server's update check find the latest release
from where GitHub's `/releases/latest` redirects. They read only the first
redirect, which names the release's tag. For a transferred repository the
first redirect leads to the new address instead, so both would report that
no release is published. They now follow redirects until one names a
release. The server's check shares one twenty-second limit across its
requests, so a stopping server waits no longer than before.

Versions through 0.24.0 don't have this. A test that is off by default
asks GitHub about a repository that has moved:
`cargo test -p ganymede-cli moved_repository -- --ignored`.
