## 2027-01-01, Browser storage: new items never replace one (#1603)

- **Problem:** JupyterLite's browser drive names an untitled item from a
  counter for each type and writes it without looking. New Notebook, New
  Folder and the examples could replace an item that had the name.
- **What the stock drive lost, on a real drive:** a notebook or text file
  was emptied. A folder kept its files under New Folder, but the examples
  then renamed that folder to `Examples`, taking the files along.
- **Fix:** `BrowserDrive` (`lib/browser-drive.ts`) moves the counter past
  taken names before the stock drive picks one, so every caller is covered.
- **Calls at once** run one at a time, so they get different names. Two
  browser tabs can still race each other.
- **Servers** use their own untitled names, as before.
