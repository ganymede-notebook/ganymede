## 2026-12-30, The Mac toolbar's title gives way (#1561)

- **Cause:** the toolbar's title could take up to 320 points in any window.
  In a narrow window with a long kernel chip, the chip, Run and the
  Share, More and Inspector group went into the overflow menu.
- **Fix:** the title's width now depends on the detail column's width, the
  sidebar, the chip's words and the buttons that come and go
  (`ToolbarTitleWidth`). It stays between 80 and 320 points. Pointing at a
  cut title shows all of it and the save note, which is cut at the same
  width.
- **Its limits:** the widths of the other items are measured by hand on
  macOS 26. At 80 points the title stops giving way, so a small window can
  still overflow: below about 900 points with the sidebar. So can a
  journal's window of 1000 points with the sidebar, whatever its title. With
  the sidebar hidden, one that also asks for trust and a missing kernel does
  not fit. In a narrow window the kernel's button moves when a
  button such as Trust comes or goes.
- **How it was found:** a Mac UI test failed now and then (GitHub run 52754982662). Its results
  showed only the title and the overflow button in the toolbar. The title
  held random digits, and the runs with the wider ones failed.
