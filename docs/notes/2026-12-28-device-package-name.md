## 2026-12-28, the device packages take the organization's name (#1369)

`@tlockney/ganymede-device` is now `@ganymede-notebook/device`, and the
JupyterLab extension `@tlockney/jupyterlab-ganymede-device` is
`@ganymede-notebook/jupyterlab-device`, beside `@ganymede-notebook/probe`.
Neither is published, so there is no old package to deprecate. Notebooks
don't change: `device` is a global in the apps, and `connectDevice` is
imported by URL.

The extension's name is its plugin ID and its folder. JupyterLab treats
the old and the new as two extensions, so the install steps say to delete
the old folder.

`@tlockney/cdp-kernel` keeps its name until cdp-kernel publishes under
the new one.

Also: `docs/privacy.md` says where Mac app 0.24 and 0.25 read their update
feed from, which the address change left out.
