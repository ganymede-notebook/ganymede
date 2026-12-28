## 2026-12-28, Mac: three things that failed without a word (#1358, #1366, #1379)

**Open Example Notebooks** just after a window's tabs are restored went to
the page the restore had replaced, and did nothing. As ⌘N does since
#1286, it now opens a tab of its own in the window.

**A full restart of the background server** checks the server again when
its turn comes. When that check couldn't tell, the restart was dropped
until some other event asked for a check. `notRestarted` now tries again
after the delay a busy server gets, so the callers' own special cases for
"couldn't tell" are gone.

**Forget Saved Keys** swallowed a refused Keychain delete. It now tries
each provider's key and names the ones that stayed. A refused *read* also
looked like a missing key, all the way to the page: `SecretStore.read`
throws instead, so the page's `agentKeys` "get" reports it, and
`KeychainCredentialStore.list()` lists such a key rather than leaving it
out.

The settings screen also had a bug the web sheet had: a field left empty
because its key couldn't be read deleted that key when the screen closed,
if the Keychain was unlocked by then. `AgentKeyField` now saves only a
change from what it was shown.
