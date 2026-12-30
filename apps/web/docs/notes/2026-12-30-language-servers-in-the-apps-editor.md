## 2026-12-30, language servers in the apps' text editor (#1570)

The editor's page (`file.html`) still has no server: `connect-src` stays
`'none'`, and it has no address or token. It asks the app, through a second
message handler that answers with a promise, for three things about its file's
server: `lsp/status`, a folder's names and types, and sockets to the servers
that status named. `lib/lsp/app-servers.ts` turns that into the
`ServerSource` the browser's editor uses, so everything above the socket is
the same code.

Things that are easy to get wrong:

- `connection.ts` takes a way to open a socket, not server settings, and
  `file-load.ts` must not import JupyterLab's services: the page would load
  them for every file. `page-servers.ts` holds what a page with a server needs.
- The app tells the page a socket is open as soon as it is started. What is
  sent before the server answers waits in `URLSessionWebSocketTask`.
- `URLSessionWebSocketTask` refuses messages over 1 MB unless told otherwise,
  and a completion list can be longer.
- A page that loads again starts its socket ids over, so `ready` closes the
  earlier page's sockets, and a late message is checked against its task.
- `URLSession` keeps a started socket until it is cancelled, whatever the app
  still holds, and the language server runs as long. The iPhone's screen and a
  Mac window of one file don't close their document, so they `leave()` it, and
  `EditorLanguageServers` cancels its sockets when it goes.
- A document must not keep a closure of the view that shows it: the closure
  holds the view, whose `@State` holds the document, and neither is freed. So
  a definition's place waits in `EditorDocument.jump` for the view.
- Each iPad window has its own editor of a file, so a definition's place goes
  to the tab of the window that asked (`IPadTabStore.reveal`). On the Mac a
  file has one editor in all windows (`EditorDocument.show`).
- The Mac's paths begin with a slash and the contents API's don't. The page
  gets the second, and a definition's path is written as the asking file's is.
