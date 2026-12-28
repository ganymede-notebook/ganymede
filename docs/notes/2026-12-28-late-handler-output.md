## 2026-12-28, What a `device.on` handler prints late is shown (#1266)

A handler's `console.log` after its cell had ended showed only sometimes:
the kernel put it under the last message it had handled, and a comm
message, which the device API sends all the time, belongs to no cell.
cdp-kernel 0.21.0 puts it under the last cell run instead. The Mac UI test
for `background` and `foreground` now waits for the handlers' own lines,
where it only noted them before.
