## 2026-12-31, Text editor in the apps: the last review points (#1568)

- **An iPad text file takes keys again when its tab is back.** A hidden tab
  gives up the keyboard, and only a notebook's page took it again. The
  editor's container now remembers that it was being typed in, and takes the
  keyboard back unless another view on screen has it. A tab that wasn't being
  typed in doesn't, so no on-screen keyboard comes up for a file that is only
  read.
- **So does a notebook's cell.** Its page took the keyboard back, but giving it
  up ends the cell's editing, so the letters typed next were command mode's
  keys: X would cut the cell. A UI test written for the text file showed it.
  The page model remembers that a cell was being typed in and asks for
  `edit-mode` once the page has the keyboard.
- **Two conditions of `late-ios-keys.ts` have a test:** a late ⌃H throws
  nothing, and a change isn't forgotten when the frame of an earlier one ends.
  Its limit for merged presses is in the note of #1567.
- **The iPad menu test looks again before its second tap,** which would close a
  menu that opened late.
