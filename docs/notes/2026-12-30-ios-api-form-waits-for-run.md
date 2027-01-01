## 2026-12-30, the iOS probe form test waits for Run before tapping it

The nightly Apple UI tests at 4647d4a ran the probe form test from #1544 on
the iPad and iPhone for the first time. On the iPad the form's field never
came in 90 seconds, and the page's tree held only the code cell, with no
output: the cell hadn't run. The test tapped Run as soon as the notebook
opened, while the Mac version waits for Run to be enabled first. Run is
dimmed until the kernel is ready, so the early tap ran nothing.

The iOS test now waits up to 60 seconds for Run to be enabled, as the Mac one
does. The iPhone failed later, at the Send button after the first answer, and
this doesn't change that.

That wait wasn't enough: on the branch the iPad tapped an enabled Run and the
cell still never ran, and the run on main at a63033e failed the same way. The
test now also prints the kernel chip's label when the form doesn't come, so
the next failure says whether the kernel started.

On 2027-01-01 the nightly run at a1cce46 failed on the iPhone in the
connected machine test the same way: it tapped Run as soon as the device
cell's text showed, and the cell's output never came. Every iOS test that taps
Run now calls `tapRunWhenReady()`, which waits up to 60 seconds for Run to be
enabled first: the probe form test, the connected machine test's two cells,
and three navigation tests.
