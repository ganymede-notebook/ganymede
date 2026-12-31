## 2026-12-31, Text editor in the apps: the last review points (#1568)

- **An iPad text file takes keys again when its tab is back.** A hidden tab
  gives up the keyboard, and only a notebook's page took it again. The
  editor's container now remembers that it was being typed in, and takes the
  keyboard back unless another view on screen has it. A tab that wasn't being
  typed in doesn't, so no on-screen keyboard comes up for a file that is only
  read.
- **So does a notebook's cell.** Its page took the keyboard back and the cell's
  editor still had the page's focus, but WebKit types in a field only once it
  is focused while the web view has the keyboard, so keys went nowhere. A UI
  test written for the text file showed it. The page model remembers that a cell
  was being typed in, and sends `command-mode` and `edit-mode` once the page has
  the keyboard, which focuses the cell anew.
- **Two conditions of `late-ios-keys.ts` have a test:** a late ⌃H throws
  nothing, and a change isn't forgotten when the frame of an earlier one ends.
  Its limit for merged presses is in the note of #1567.
- **The iPad menu test looks again before its second tap,** which would close a
  menu that opened late.
