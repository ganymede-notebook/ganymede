## 2026-12-28, cdp-kernel's package takes the organization's name (#1369)

cdp-kernel 0.21.0 is the first release as `@ganymede-notebook/cdp-kernel`.
The apps bundle it, and CI, the container and the install steps install
it. `@tlockney/cdp-kernel` stops at 0.20.1.

Both packages install a `cdp-kernel` command, and npm stops with `EEXIST`
rather than replace the other package's. So `install.sh` removes the old
package first when it is installed, and `ganymede update` tells people who
have the old one to do the same. It looks at where the `cdp-kernel`
command links to, because the command itself is the same in both.

`spikes/v8-engine` keeps the old name: it pins 0.9.0, which exists only
there.
