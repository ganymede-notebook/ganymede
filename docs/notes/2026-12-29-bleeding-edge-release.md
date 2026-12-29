## 2026-12-29, Bleeding edge offers a new release (#1495)

A Mac on Bleeding edge didn't see 0.26.0: that channel reads only
`main-build`'s feed, and since #1402 the Mac main build runs nightly, so the
feed still offered a build of 0.25.0. The release run now copies the
release's signed feed to `main-build`. The feed can be copied unchanged
because its download address is the release's own zip, and main builds after
it are numbered above the release (`609.96` above `609`), so the next one
takes over. The job shares a concurrency group with the Mac workflow's
publish job, by its literal name, since both write that file.
