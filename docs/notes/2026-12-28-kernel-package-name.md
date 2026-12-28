## 2026-12-28, cdp-kernel's package takes the organization's name (#1369)

cdp-kernel 0.21.0 is the first release as `@ganymede-notebook/cdp-kernel`.
The apps bundle it, and CI, the container and the install steps install
it. `@tlockney/cdp-kernel` stops at 0.20.1.

Both packages install a `cdp-kernel` command, and npm stops with `EEXIST`
rather than replace the other package's. So when the old package
is installed, `install.sh` installs the new one in a scratch directory,
which shows that npm can fetch it, then removes the old one. A failed
download leaves people with the kernel they had.

`ganymede update` tells people who have the old package to remove it
first. The command is the same in both packages, so it looks at where the
command links to, or on Windows, where npm writes a script, at the
`node_modules` beside it.

`spikes/v8-engine` keeps the old name: it pins 0.9.0, which exists only
there.
