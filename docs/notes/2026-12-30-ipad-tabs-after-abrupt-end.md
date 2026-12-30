## 2026-12-30, iPad tabs after the app ends abruptly (#1563)

- An iPad scene keeps its tabs twice: in its scene storage and in the app's
  copy in UserDefaults. iPadOS writes scene storage out only now and then,
  so after a crash or a kill it can be older than the copy, and it won: the
  notebook that was open didn't come back.
- Each saved value now names its scene and counts its saves. When both name
  one scene, the higher count wins; values without the fields, from an
  earlier build, are read as before. A count, so a changed clock can't
  matter.
- A scene still waiting for its saved value writes no copy, which would take
  away what that value is compared with.
- Saved tabs encode with sorted keys, so an unchanged set doesn't count as
  a save.
