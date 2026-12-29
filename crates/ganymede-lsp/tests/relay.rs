//! The relay against real processes. `cat` stands in for a language
//! server: it echoes each framed message back, so what a client sends
//! comes back to every client through the server's stdout.
#![cfg(unix)]

use ganymede_lsp::{LanguageServerSpec, LspConfig, LspManager, VIRTUAL_DOCUMENTS_DIR};
use serde_json::json;
use std::collections::BTreeMap;
use std::time::Duration;

fn manager(root: &std::path::Path, specs: &[(&str, &[&str], bool)]) -> LspManager {
    let servers: BTreeMap<String, LanguageServerSpec> = specs
        .iter()
        .map(|(name, argv, on_disk)| {
            (
                name.to_string(),
                LanguageServerSpec {
                    argv: argv.iter().map(|s| s.to_string()).collect(),
                    languages: vec!["fake".into()],
                    requires_documents_on_disk: *on_disk,
                    ..Default::default()
                },
            )
        })
        .collect();
    LspManager::new(LspConfig {
        servers,
        root_dir: root.into(),
    })
}

async fn next(c: &mut ganymede_lsp::LspClient) -> Option<String> {
    tokio::time::timeout(Duration::from_secs(10), c.recv())
        .await
        .expect("timed out waiting for the server")
        .map(|m| m.to_string())
}

#[tokio::test]
async fn shared_process_broadcasts_and_stops_with_last_client() {
    let root = tempfile::tempdir().unwrap();
    let m = manager(root.path(), &[("echo", &["cat"], false)]);
    let mut a = m.connect("echo").unwrap();
    let mut b = m.connect("echo").unwrap();
    let st = m.status();
    assert_eq!(st["sessions"]["echo"]["status"], "started");
    assert_eq!(st["sessions"]["echo"]["handler_count"], 2);

    // A notification goes to every client, unchanged.
    let msg = r#"{"jsonrpc":"2.0","method":"note","params":{"x":"é"}}"#;
    a.send(msg.into()).await;
    assert_eq!(next(&mut a).await.as_deref(), Some(msg));
    assert_eq!(next(&mut b).await.as_deref(), Some(msg));
    let st = m.status();
    assert!(st["sessions"]["echo"]["last_handler_message_at"].is_string());
    assert!(st["sessions"]["echo"]["last_server_message_at"].is_string());

    drop(a);
    assert_eq!(m.status()["sessions"]["echo"]["handler_count"], 1);
    drop(b);
    assert_eq!(m.status()["sessions"]["echo"]["status"], "stopped");

    // The next client starts a new process.
    let mut c = m.connect("echo").unwrap();
    c.send("{}".into()).await;
    assert_eq!(next(&mut c).await.as_deref(), Some("{}"));
}

#[tokio::test]
async fn exited_server_closes_clients_and_restarts_on_next_connect() {
    let root = tempfile::tempdir().unwrap();
    let m = manager(root.path(), &[("quits", &["sh", "-c", "exit 0"], false)]);
    let mut a = m.connect("quits").unwrap();
    assert_eq!(next(&mut a).await, None);
    assert_eq!(m.status()["sessions"]["quits"]["status"], "stopped");
    let mut b = m.connect("quits").unwrap();
    assert_eq!(next(&mut b).await, None);
}

#[tokio::test]
async fn unknown_and_unstartable_servers() {
    let root = tempfile::tempdir().unwrap();
    let m = manager(
        root.path(),
        &[("missing", &["/nonexistent/language-server"], false)],
    );
    assert_eq!(m.connect("nope").err().unwrap().status(), 404);
    assert_eq!(m.connect("missing").err().unwrap().status(), 500);
    assert_eq!(m.status()["sessions"]["missing"]["status"], "not_started");
}

#[tokio::test]
async fn env_reaches_the_server() {
    let root = tempfile::tempdir().unwrap();
    // Echoes a message whose body is the expanded variable.
    let script = r#"printf 'Content-Length: %s\r\n\r\n%s' "${#GANYMEDE_LSP_TEST}" "$GANYMEDE_LSP_TEST"; cat >/dev/null"#;
    let servers = BTreeMap::from([(
        "env".to_string(),
        LanguageServerSpec {
            argv: vec!["sh".into(), "-c".into(), script.into()],
            env: BTreeMap::from([("GANYMEDE_LSP_TEST".to_string(), "${HOME}|$$".to_string())]),
            ..Default::default()
        },
    )]);
    let m = LspManager::new(LspConfig {
        servers,
        root_dir: root.path().into(),
    });
    let mut c = m.connect("env").unwrap();
    let home = std::env::var("HOME").unwrap_or_default();
    assert_eq!(next(&mut c).await, Some(format!("{home}|$")));
}

#[tokio::test]
async fn virtual_documents_are_written_before_relaying() {
    let root = tempfile::tempdir().unwrap();
    let m = manager(
        root.path(),
        &[("disk", &["cat"], true), ("memory", &["cat"], false)],
    );
    let vd = ganymede_lsp::virtual_documents_uri(root.path());
    let open = |uri: &str, text: &str| {
        json!({"jsonrpc": "2.0", "method": "textDocument/didOpen", "params": {"textDocument": {
            "uri": uri, "languageId": "fake", "version": 0, "text": text}}})
        .to_string()
    };

    let mut disk = m.connect("disk").unwrap();
    let msg = open(&format!("{vd}/nb.ipynb"), "a = 1\n");
    disk.send(msg.clone()).await;
    // Relayed unchanged, and on disk by the time the server sees it.
    assert_eq!(next(&mut disk).await, Some(msg));
    let file = root.path().join(VIRTUAL_DOCUMENTS_DIR).join("nb.ipynb");
    assert_eq!(std::fs::read_to_string(&file).unwrap(), "a = 1\n");

    let mut memory = m.connect("memory").unwrap();
    let msg = open(&format!("{vd}/other.ipynb"), "b = 2\n");
    memory.send(msg.clone()).await;
    assert_eq!(next(&mut memory).await, Some(msg));
    assert!(!root
        .path()
        .join(VIRTUAL_DOCUMENTS_DIR)
        .join("other.ipynb")
        .exists());
}

/// Two tabs on one notebook: the server gets the document once, each
/// edit once, and one close when both tabs have left (#262).
#[tokio::test]
async fn two_clients_on_one_document_apply_each_edit_once() {
    let root = tempfile::tempdir().unwrap();
    let m = manager(root.path(), &[("disk", &["cat"], true)]);
    let vd = ganymede_lsp::virtual_documents_uri(root.path());
    let uri = format!("{vd}/nb.ipynb");
    let open = json!({"jsonrpc": "2.0", "method": "textDocument/didOpen", "params": {
        "textDocument": {"uri": uri, "languageId": "fake", "version": 0, "text": "a = 1\n"}}})
    .to_string();
    let edit = |version: i64| {
        json!({"jsonrpc": "2.0", "method": "textDocument/didChange", "params": {
            "textDocument": {"uri": uri, "version": version},
            "contentChanges": [{"range": {"start": {"line": 0, "character": 0},
                "end": {"line": 0, "character": 0}}, "text": "# x\n"}]}})
        .to_string()
    };
    let ping = r#"{"jsonrpc":"2.0","method":"ping"}"#;

    let mut a = m.connect("disk").unwrap();
    let b = m.connect("disk").unwrap();
    // Keeps the server running, and reads what it gets after `a` leaves.
    let mut c = m.connect("disk").unwrap();
    a.send(open.clone()).await;
    b.send(open.clone()).await;
    a.send(edit(1)).await;
    b.send(edit(1)).await;
    b.send(ping.into()).await;
    // What the server got, in order, up to the marker.
    let mut got = Vec::new();
    loop {
        let m = next(&mut a).await.unwrap();
        if m == ping {
            break;
        }
        got.push(serde_json::from_str::<serde_json::Value>(&m).unwrap());
    }
    let methods: Vec<_> = got.iter().map(|m| m["method"].clone()).collect();
    assert_eq!(
        methods,
        ["textDocument/didOpen", "textDocument/didChange"],
        "{got:?}"
    );
    let file = root.path().join(VIRTUAL_DOCUMENTS_DIR).join("nb.ipynb");
    assert_eq!(std::fs::read_to_string(&file).unwrap(), "# x\na = 1\n");

    // Both tabs leave: one didClose, after the second.
    drop(b);
    drop(a);
    let mut closes = 0;
    loop {
        let m = next(&mut c).await.unwrap();
        if m.contains("textDocument/didClose") {
            closes += 1;
            break;
        }
    }
    // Each tab's cleanup sends what it sends at once, under the documents
    // lock, and the close is the last of them, from whichever ran second.
    // So both have sent everything by now, and a marker sent now comes
    // after it all.
    c.send(ping.into()).await;
    loop {
        let m = next(&mut c).await.unwrap();
        if m == ping {
            break;
        }
        if m.contains("textDocument/didClose") {
            closes += 1;
        }
    }
    assert_eq!(closes, 1);
}

/// Tabs that don't share edits: a hover from the tab whose text the
/// server doesn't have reaches the server after that tab's full text,
/// and the virtual document on disk follows it.
#[tokio::test]
async fn a_request_from_a_tab_behind_follows_its_text() {
    let root = tempfile::tempdir().unwrap();
    let m = manager(root.path(), &[("disk", &["cat"], true)]);
    let vd = ganymede_lsp::virtual_documents_uri(root.path());
    let uri = format!("{vd}/nb.ipynb");
    let open = json!({"jsonrpc": "2.0", "method": "textDocument/didOpen", "params": {
        "textDocument": {"uri": uri, "languageId": "fake", "version": 0, "text": "a\n"}}})
    .to_string();
    let edit = json!({"jsonrpc": "2.0", "method": "textDocument/didChange", "params": {
        "textDocument": {"uri": uri, "version": 1},
        "contentChanges": [{"range": {"start": {"line": 0, "character": 1},
            "end": {"line": 0, "character": 1}}, "text": "b"}]}})
    .to_string();
    let hover = json!({"jsonrpc": "2.0", "id": 1, "method": "textDocument/hover", "params": {
        "textDocument": {"uri": uri}, "position": {"line": 0, "character": 0}}})
    .to_string();
    let ping = r#"{"jsonrpc":"2.0","method":"ping"}"#;

    let mut a = m.connect("disk").unwrap();
    let b = m.connect("disk").unwrap();
    a.send(open.clone()).await;
    b.send(open).await;
    a.send(edit).await;
    let file = root.path().join(VIRTUAL_DOCUMENTS_DIR).join("nb.ipynb");
    assert_eq!(std::fs::read_to_string(&file).unwrap(), "ab\n");
    b.send(hover).await;
    assert_eq!(std::fs::read_to_string(&file).unwrap(), "a\n");
    b.send(ping.into()).await;
    let mut got = Vec::new();
    loop {
        let m = next(&mut a).await.unwrap();
        if m == ping {
            break;
        }
        let v: serde_json::Value = serde_json::from_str(&m).unwrap();
        got.push((
            v["method"].clone(),
            v["params"]["contentChanges"][0]["text"].clone(),
        ));
    }
    assert_eq!(
        got,
        [
            (json!("textDocument/didOpen"), json!(null)),
            (json!("textDocument/didChange"), json!("b")),
            (json!("textDocument/didChange"), json!("a\n")),
            (json!("textDocument/hover"), json!(null)),
        ]
    );
}

/// A `completionItem/resolve` names no document: it reaches the server
/// after the text of the document the tab last asked about, even when
/// the other tab changed it in between (#334).
#[tokio::test]
async fn a_resolve_from_a_tab_behind_follows_its_text() {
    let root = tempfile::tempdir().unwrap();
    let m = manager(root.path(), &[("disk", &["cat"], true)]);
    let vd = ganymede_lsp::virtual_documents_uri(root.path());
    let uri = format!("{vd}/nb.ipynb");
    let open = json!({"jsonrpc": "2.0", "method": "textDocument/didOpen", "params": {
        "textDocument": {"uri": uri, "languageId": "fake", "version": 0, "text": "a\n"}}})
    .to_string();
    let edit = |version: i64, at: i64, text: &str| {
        json!({"jsonrpc": "2.0", "method": "textDocument/didChange", "params": {
            "textDocument": {"uri": uri, "version": version},
            "contentChanges": [{"range": {"start": {"line": 0, "character": at},
                "end": {"line": 0, "character": at}}, "text": text}]}})
        .to_string()
    };
    let complete = json!({"jsonrpc": "2.0", "id": 1, "method": "textDocument/completion",
        "params": {"textDocument": {"uri": uri}, "position": {"line": 0, "character": 1}}})
    .to_string();
    let resolve = json!({"jsonrpc": "2.0", "id": 2, "method": "completionItem/resolve",
        "params": {"label": "abc"}})
    .to_string();
    let ping = r#"{"jsonrpc":"2.0","method":"ping"}"#;

    let mut a = m.connect("disk").unwrap();
    let b = m.connect("disk").unwrap();
    a.send(open.clone()).await;
    b.send(open).await;
    a.send(edit(1, 1, "b")).await;
    b.send(complete).await;
    a.send(edit(2, 2, "c")).await;
    let file = root.path().join(VIRTUAL_DOCUMENTS_DIR).join("nb.ipynb");
    assert_eq!(std::fs::read_to_string(&file).unwrap(), "abc\n");
    b.send(resolve).await;
    assert_eq!(std::fs::read_to_string(&file).unwrap(), "a\n");
    b.send(ping.into()).await;
    let mut got = Vec::new();
    loop {
        let m = next(&mut a).await.unwrap();
        if m == ping {
            break;
        }
        let v: serde_json::Value = serde_json::from_str(&m).unwrap();
        got.push((
            v["method"].clone(),
            v["params"]["contentChanges"][0]["text"].clone(),
        ));
    }
    assert_eq!(
        got,
        [
            (json!("textDocument/didOpen"), json!(null)),
            (json!("textDocument/didChange"), json!("b")),
            (json!("textDocument/didChange"), json!("a\n")),
            (json!("textDocument/completion"), json!(null)),
            (json!("textDocument/didChange"), json!("abc\n")),
            (json!("textDocument/didChange"), json!("a\n")),
            (json!("completionItem/resolve"), json!(null)),
        ]
    );
}

/// A resolve goes by the document its item was returned for, not the
/// client's last request (#339, #356): complete on A, then on B, another
/// tab edits A, and resolving A's item sends this tab's text of A first.
#[tokio::test]
async fn a_resolve_follows_its_items_document_through_the_relay() {
    let root = tempfile::tempdir().unwrap();
    let m = manager(root.path(), &[("answers", &["perl", "-e", ANSWERS], true)]);
    let vd = ganymede_lsp::virtual_documents_uri(root.path());
    let (doc_a, doc_b) = (format!("{vd}/a.ipynb"), format!("{vd}/b.ipynb"));
    let open = |uri: &str| {
        json!({"jsonrpc": "2.0", "method": "textDocument/didOpen", "params": {
            "textDocument": {"uri": uri, "languageId": "fake", "version": 0, "text": "a\n"}}})
        .to_string()
    };
    // The server answers with the request, so `items` here come back as
    // the completion list.
    let complete = |id: u32, uri: &str| {
        json!({"jsonrpc": "2.0", "id": id, "method": "textDocument/completion",
            "params": {"textDocument": {"uri": uri}, "position": {"line": 0, "character": 1}},
            "items": [{"label": "x", "data": 7}]})
        .to_string()
    };
    let ping = r#"{"jsonrpc":"2.0","method":"ping"}"#;

    let mut a = m.connect("answers").unwrap();
    let b = m.connect("answers").unwrap();
    a.send(open(&doc_a)).await;
    a.send(open(&doc_b)).await;
    b.send(open(&doc_a)).await;
    a.send(complete(1, &doc_a)).await;
    a.send(complete(2, &doc_b)).await;
    let mut item = None;
    while item.is_none() {
        let v: serde_json::Value = serde_json::from_str(&next(&mut a).await.unwrap()).unwrap();
        if v["id"] == 1 {
            item = Some(v["result"]["items"][0].clone());
        }
    }
    let item = item.unwrap();
    assert_eq!(item["data"]["data"], 7, "marked: {item}");
    b.send(
        json!({"jsonrpc": "2.0", "method": "textDocument/didChange", "params": {
            "textDocument": {"uri": doc_a, "version": 1},
            "contentChanges": [{"text": "b edit\n"}]}})
        .to_string(),
    )
    .await;
    a.send(ping.into()).await;
    while next(&mut a).await.as_deref() != Some(ping) {}

    let resolve = json!({"jsonrpc": "2.0", "id": 3, "method": "completionItem/resolve",
        "params": item});
    a.send(resolve.to_string()).await;
    a.send(ping.into()).await;
    let mut got = Vec::new();
    loop {
        let m = next(&mut a).await.unwrap();
        if m == ping {
            break;
        }
        got.push(serde_json::from_str::<serde_json::Value>(&m).unwrap());
    }
    assert_eq!(got.len(), 2, "{got:?}");
    assert_eq!(got[0]["method"], "textDocument/didChange");
    assert_eq!(got[0]["params"]["textDocument"]["uri"], doc_a);
    assert_eq!(got[0]["params"]["contentChanges"][0]["text"], "a\n");
    // The server got its own data back.
    assert_eq!(got[1]["id"], 3);
    assert_eq!(got[1]["result"]["params"], json!({"label": "x", "data": 7}));
}

/// Clients sharing a server share its folders (#1538): it hears of one
/// added twice once, and of its removal when both have left.
#[tokio::test]
async fn a_folder_two_clients_share_stays_until_both_leave() {
    let root = tempfile::tempdir().unwrap();
    let m = manager(root.path(), &[("echo", &["cat"], false)]);
    let change = |added: serde_json::Value, removed: serde_json::Value| {
        json!({"jsonrpc": "2.0", "method": "workspace/didChangeWorkspaceFolders",
            "params": {"event": {"added": added, "removed": removed}}})
    };
    let folder = json!([{"uri": "file:///w/pkg", "name": "pkg"}]);
    let add = change(folder.clone(), json!([]));
    /// What the server got, in order, up to a marker sent now.
    async fn got(c: &mut ganymede_lsp::LspClient) -> Vec<serde_json::Value> {
        let ping = r#"{"jsonrpc":"2.0","method":"ping"}"#;
        c.send(ping.into()).await;
        let mut got = Vec::new();
        loop {
            let m = next(c).await.unwrap();
            if m == ping {
                return got;
            }
            got.push(serde_json::from_str(&m).unwrap());
        }
    }

    let a = m.connect("echo").unwrap();
    let b = m.connect("echo").unwrap();
    // Keeps the server running, and reads what it gets after they leave.
    let mut c = m.connect("echo").unwrap();
    a.send(add.to_string()).await;
    b.send(add.to_string()).await;
    assert_eq!(got(&mut c).await, [add]);
    drop(a);
    assert_eq!(got(&mut c).await, [] as [serde_json::Value; 0]);
    drop(b);
    // `b`'s folders go in a task of its own.
    let removed: serde_json::Value = serde_json::from_str(&next(&mut c).await.unwrap()).unwrap();
    assert_eq!(removed, change(json!([]), folder));
    assert_eq!(got(&mut c).await, [] as [serde_json::Value; 0]);
}

/// Another client's open document is closed before each change of folders
/// and opened again after, with its text and version, however the change
/// comes: an add, a removal, or a client leaving (#1538).
#[tokio::test]
async fn open_documents_are_reopened_around_a_change_of_folders() {
    let root = tempfile::tempdir().unwrap();
    let m = manager(root.path(), &[("echo", &["cat"], false)]);
    let uri = "file:///w/nb.py";
    let folder = json!([{"uri": "file:///w/pkg", "name": "pkg"}]);
    let change = |added: &serde_json::Value, removed: &serde_json::Value| {
        json!({"jsonrpc": "2.0", "method": "workspace/didChangeWorkspaceFolders",
            "params": {"event": {"added": added, "removed": removed}}})
    };
    let none = json!([]);
    let close = json!({"jsonrpc": "2.0", "method": "textDocument/didClose",
        "params": {"textDocument": {"uri": uri}}});
    let open = |version: i64, text: &str| {
        json!({"jsonrpc": "2.0", "method": "textDocument/didOpen", "params": {"textDocument": {
            "uri": uri, "languageId": "python", "version": version, "text": text}}})
    };
    let edit = json!({"jsonrpc": "2.0", "method": "textDocument/didChange", "params": {
        "textDocument": {"uri": uri, "version": 1},
        "contentChanges": [{"text": "b\n"}]}});
    async fn three(c: &mut ganymede_lsp::LspClient) -> [serde_json::Value; 3] {
        let mut got = [json!(null), json!(null), json!(null)];
        for m in &mut got {
            *m = serde_json::from_str(&next(c).await.unwrap()).unwrap();
        }
        got
    }

    let mut a = m.connect("echo").unwrap();
    let b = m.connect("echo").unwrap();
    a.send(open(0, "a\n").to_string()).await;
    a.send(edit.to_string()).await;
    for _ in 0..2 {
        next(&mut a).await.unwrap();
    }
    let reopened = open(1, "b\n");

    b.send(change(&folder, &none).to_string()).await;
    let got = three(&mut a).await;
    assert_eq!(
        got,
        [close.clone(), change(&folder, &none), reopened.clone()]
    );
    b.send(change(&none, &folder).to_string()).await;
    let got = three(&mut a).await;
    assert_eq!(
        got,
        [close.clone(), change(&none, &folder), reopened.clone()]
    );
    b.send(change(&folder, &none).to_string()).await;
    three(&mut a).await;
    drop(b);
    let got = three(&mut a).await;
    assert_eq!(got, [close, change(&none, &folder), reopened]);
}

/// A client of a stopped process can still be there when the next one is
/// told of a folder: its documents aren't opened in the new process.
#[tokio::test]
async fn a_change_of_folders_reopens_nothing_of_a_stopped_server() {
    let root = tempfile::tempdir().unwrap();
    let m = manager(root.path(), &[("echo", &["cat"], false)]);
    let open = json!({"jsonrpc": "2.0", "method": "textDocument/didOpen", "params": {
        "textDocument": {"uri": "file:///w/a.py", "languageId": "python", "version": 0,
            "text": "a\n"}}});
    let add = json!({"jsonrpc": "2.0", "method": "workspace/didChangeWorkspaceFolders",
        "params": {"event": {"added": [{"uri": "file:///w", "name": "w"}], "removed": []}}});
    let mut a = m.connect("echo").unwrap();
    a.send(open.to_string()).await;
    next(&mut a).await.unwrap();
    m.shutdown_all();
    let mut b = m.connect("echo").unwrap();
    b.send(add.to_string()).await;
    let first: serde_json::Value = serde_json::from_str(&next(&mut b).await.unwrap()).unwrap();
    assert_eq!(first, add);
    drop(a);
}

/// A request is routed by its method, even when its text names a
/// document notification (#356).
#[tokio::test]
async fn a_request_mentioning_a_document_notification_is_still_routed() {
    let root = tempfile::tempdir().unwrap();
    let m = manager(root.path(), &[("answers", &["perl", "-e", ANSWERS], false)]);
    let mut a = m.connect("answers").unwrap();
    let mut b = m.connect("answers").unwrap();
    let run = json!({"jsonrpc": "2.0", "id": 1, "method": "workspace/executeCommand",
        "params": {"command": "x", "arguments": ["textDocument/didOpen"]}})
    .to_string();
    a.send(run.clone()).await;
    b.send(run).await;
    let answer =
        |m: Option<String>| serde_json::from_str::<serde_json::Value>(&m.unwrap()).unwrap();
    let (got_a, got_b) = (answer(next(&mut a).await), answer(next(&mut b).await));
    assert_eq!((&got_a["id"], &got_b["id"]), (&json!(1), &json!(1)));
    assert_ne!(got_a["result"]["id"], got_b["result"]["id"]);
}

/// Answers each request with `{"id": <its id>, "result": <the request as
/// it arrived>}`, exits on an `exit` (or `quit`, which the relay forwards)
/// notification, and echoes anything else. Perl, which both CI runners
/// have, because `cat` can't answer.
const ANSWERS: &str = r#"
$| = 1; binmode STDIN; binmode STDOUT;
while (1) {
    my $len;
    while (defined(my $l = <STDIN>)) {
        $l =~ s/\r?\n$//;
        last if $l eq '' && defined $len;
        $len = $1 if $l =~ /^Content-Length:\s*(\d+)/i;
    }
    last unless defined $len;
    read(STDIN, my $body, $len) == $len or last;
    last if $body =~ /"method":"(exit|quit)"/;
    my $out = $body;
    if ($body =~ /"method"/ && $body =~ /"id":(\d+|"[^"]*")/) {
        $out = qq({"id":$1,"jsonrpc":"2.0","result":$body});
    }
    print "Content-Length: " . length($out) . "\r\n\r\n" . $out;
}
"#;

/// Two tabs number their requests alike: each gets the answer to its own
/// request, with its own id, and not the other's (#269).
#[tokio::test]
async fn two_clients_with_the_same_request_id_get_their_own_answers() {
    let root = tempfile::tempdir().unwrap();
    let m = manager(root.path(), &[("answers", &["perl", "-e", ANSWERS], false)]);
    let mut a = m.connect("answers").unwrap();
    let mut b = m.connect("answers").unwrap();
    let hover = |line: u32| {
        json!({"jsonrpc": "2.0", "id": 1, "method": "textDocument/hover",
            "params": {"position": {"line": line, "character": 0}}})
        .to_string()
    };
    a.send(hover(10)).await;
    b.send(hover(20)).await;
    let answer =
        |m: Option<String>| serde_json::from_str::<serde_json::Value>(&m.unwrap()).unwrap();
    let got_a = answer(next(&mut a).await);
    let got_b = answer(next(&mut b).await);
    assert_eq!(got_a["id"], 1);
    assert_eq!(got_b["id"], 1);
    assert_eq!(got_a["result"]["params"]["position"]["line"], 10);
    assert_eq!(got_b["result"]["params"]["position"]["line"], 20);
    // The server saw two different ids.
    assert_ne!(got_a["result"]["id"], got_b["result"]["id"]);

    // Neither got the other's answer: a notification is the next message.
    let ping = r#"{"jsonrpc":"2.0","method":"ping"}"#;
    a.send(ping.into()).await;
    assert_eq!(next(&mut a).await.as_deref(), Some(ping));
    assert_eq!(next(&mut b).await.as_deref(), Some(ping));
}

fn shutdown(id: serde_json::Value) -> String {
    json!({"jsonrpc": "2.0", "id": id, "method": "shutdown"}).to_string()
}

const EXIT: &str = r#"{"jsonrpc":"2.0","method":"exit"}"#;

fn parsed(m: Option<String>) -> serde_json::Value {
    serde_json::from_str(&m.expect("the socket ended")).unwrap()
}

/// `shutdown` is answered by the relay, to that client with its own id,
/// and neither it nor `exit` reaches the server, which `cat` would show by
/// echoing them.
#[tokio::test]
async fn shutdown_and_exit_stay_in_the_relay() {
    let root = tempfile::tempdir().unwrap();
    let m = manager(root.path(), &[("echo", &["cat"], false)]);
    let mut a = m.connect("echo").unwrap();
    let mut b = m.connect("echo").unwrap();
    for id in [json!(7), json!("seven")] {
        a.send(shutdown(id.clone())).await;
        assert_eq!(
            parsed(next(&mut a).await),
            json!({"jsonrpc": "2.0", "id": id, "result": null})
        );
    }
    a.send(EXIT.into()).await;
    let ping = r#"{"jsonrpc":"2.0","method":"ping"}"#;
    b.send(ping.into()).await;
    assert_eq!(next(&mut b).await.as_deref(), Some(ping));
    assert_eq!(next(&mut a).await.as_deref(), Some(ping));
}

/// One client leaving the protocol's way doesn't end the server the other
/// uses (`ANSWERS` exits on `exit`).
#[tokio::test]
async fn one_clients_exit_leaves_the_server_to_the_others() {
    let root = tempfile::tempdir().unwrap();
    let m = manager(root.path(), &[("answers", &["perl", "-e", ANSWERS], false)]);
    let a = m.connect("answers").unwrap();
    let mut b = m.connect("answers").unwrap();
    a.send(shutdown(json!(1))).await;
    a.send(EXIT.into()).await;
    b.send(json!({"jsonrpc": "2.0", "id": 2, "method": "textDocument/hover"}).to_string())
        .await;
    let got = parsed(next(&mut b).await);
    assert_eq!(got["id"], 2);
    assert_eq!(got["result"]["method"], "textDocument/hover");
    assert_eq!(m.status()["sessions"]["answers"]["status"], "started");
}

/// The only client's socket still works after `shutdown` and `exit`, and
/// the server stops when it closes.
#[tokio::test]
async fn a_sole_clients_server_stops_when_its_socket_closes() {
    let root = tempfile::tempdir().unwrap();
    let m = manager(root.path(), &[("answers", &["perl", "-e", ANSWERS], false)]);
    let mut a = m.connect("answers").unwrap();
    a.send(shutdown(json!(1))).await;
    assert_eq!(parsed(next(&mut a).await)["result"], json!(null));
    a.send(EXIT.into()).await;
    a.send(json!({"jsonrpc": "2.0", "id": 2, "method": "textDocument/hover"}).to_string())
        .await;
    assert_eq!(parsed(next(&mut a).await)["id"], 2);
    assert_eq!(m.status()["sessions"]["answers"]["status"], "started");
    drop(a);
    assert_eq!(m.status()["sessions"]["answers"]["status"], "stopped");
}

/// `shutdown` is answered while the server has yet to answer `initialize`.
#[tokio::test]
async fn shutdown_is_answered_before_initialize_is() {
    let root = tempfile::tempdir().unwrap();
    let m = manager(
        root.path(),
        &[("silent", &["sh", "-c", "cat >/dev/null"], false)],
    );
    let mut a = m.connect("silent").unwrap();
    a.send(json!({"jsonrpc": "2.0", "id": 1, "method": "initialize"}).to_string())
        .await;
    a.send(shutdown(json!(2))).await;
    assert_eq!(
        parsed(next(&mut a).await),
        json!({"jsonrpc": "2.0", "id": 2, "result": null})
    );
}

#[tokio::test]
async fn stopping_a_server_ends_what_it_started() {
    let root = tempfile::tempdir().unwrap();
    let pidfile = root.path().join("worker.pid");
    // A wrapper with a worker, as npm shims and typescript-language-server
    // (which runs tsserver) are.
    let script = format!("sleep 300 & echo $! > '{}'; cat", pidfile.display());
    let m = manager(root.path(), &[("wrapped", &["sh", "-c", &script], false)]);
    let mut c = m.connect("wrapped").unwrap();
    c.send("{}".into()).await;
    assert_eq!(next(&mut c).await.as_deref(), Some("{}"));
    let pid: i32 = std::fs::read_to_string(&pidfile)
        .unwrap()
        .trim()
        .parse()
        .unwrap();
    let alive = |pid: i32| {
        std::process::Command::new("kill")
            .args(["-0", &pid.to_string()])
            .status()
            .unwrap()
            .success()
    };
    assert!(alive(pid));
    drop(c);
    let deadline = std::time::Instant::now() + Duration::from_secs(10);
    while alive(pid) {
        assert!(
            std::time::Instant::now() < deadline,
            "worker {pid} outlived its server"
        );
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
}

/// A client of a server that has exited and been started again can still
/// send, and leaves: none of it reaches the new server's documents.
#[tokio::test]
async fn a_client_of_an_ended_server_leaves_the_new_ones_documents_alone() {
    let root = tempfile::tempdir().unwrap();
    let m = manager(root.path(), &[("answers", &["perl", "-e", ANSWERS], true)]);
    let vd = ganymede_lsp::virtual_documents_uri(root.path());
    let uri = format!("{vd}/nb.ipynb");
    let open = |text: &str| {
        json!({"jsonrpc": "2.0", "method": "textDocument/didOpen", "params": {
            "textDocument": {"uri": uri, "languageId": "fake", "version": 0, "text": text}}})
        .to_string()
    };
    let edit = json!({"jsonrpc": "2.0", "method": "textDocument/didChange", "params": {
        "textDocument": {"uri": uri, "version": 1},
        "contentChanges": [{"range": {"start": {"line": 0, "character": 0},
            "end": {"line": 0, "character": 0}}, "text": "# x\n"}]}})
    .to_string();
    let ping = r#"{"jsonrpc":"2.0","method":"ping"}"#;

    // The first server ends; its client stays connected.
    let mut old = m.connect("answers").unwrap();
    old.send(r#"{"jsonrpc":"2.0","method":"quit"}"#.into())
        .await;
    assert_eq!(next(&mut old).await, None);

    // A second server, and a client that opens the document.
    let mut new = m.connect("answers").unwrap();
    new.send(open("a = 1\n")).await;
    assert!(next(&mut new).await.unwrap().contains("didOpen"));

    // The old client opens other text, edits, and leaves.
    old.send(open("stale\n")).await;
    old.send(edit.clone()).await;
    drop(old);

    // The new client's edit fits the server's text, so it goes as sent,
    // and the file on disk is its text.
    new.send(edit).await;
    new.send(ping.into()).await;
    let mut got = Vec::new();
    loop {
        let m = next(&mut new).await.unwrap();
        if m == ping {
            break;
        }
        got.push(serde_json::from_str::<serde_json::Value>(&m).unwrap());
    }
    assert_eq!(got.len(), 1, "{got:?}");
    assert_eq!(got[0]["method"], "textDocument/didChange");
    assert!(
        got[0]["params"]["contentChanges"][0]["range"].is_object(),
        "{got:?}"
    );
    let file = root.path().join(VIRTUAL_DOCUMENTS_DIR).join("nb.ipynb");
    assert_eq!(std::fs::read_to_string(&file).unwrap(), "# x\na = 1\n");
}

/// A server as strict as ruff: it exits on anything but `initialized` after
/// answering `initialize`, and refuses a second `initialize`. It publishes
/// diagnostics for each text it gets, and answers any other request with
/// the methods it has received.
const STRICT: &str = r#"
$| = 1; binmode STDIN; binmode STDOUT;
sub emit { print "Content-Length: " . length($_[0]) . "\r\n\r\n" . $_[0] }
my (@seen, $awaiting);
while (1) {
    my $len;
    while (defined(my $l = <STDIN>)) {
        $l =~ s/\r?\n$//;
        last if $l eq '' && defined $len;
        $len = $1 if $l =~ /^Content-Length:\s*(\d+)/i;
    }
    last unless defined $len;
    read(STDIN, my $body, $len) == $len or last;
    my ($method) = $body =~ /"method":"([^"]*)"/;
    my ($id) = $body =~ /"id":(\d+)/;
    exit 1 if $awaiting && $method ne 'initialized';
    $awaiting = 0;
    if ($method eq 'initialize' && grep { $_ eq 'initialize' } @seen) {
        emit(qq({"jsonrpc":"2.0","id":$id,"error":{"code":-32601,"message":"again"}}));
    } elsif ($method eq 'initialize') {
        emit(qq({"jsonrpc":"2.0","id":$id,"result":{"capabilities":{"textDocumentSync":2}}}));
        $awaiting = 1;
    } elsif ($method =~ m{did(Open|Change)$}) {
        my ($uri) = $body =~ /"uri":"([^"]*)"/;
        my ($v) = $body =~ /"version":(\d+)/;
        emit(qq({"jsonrpc":"2.0","method":"textDocument/publishDiagnostics",)
            . qq("params":{"uri":"$uri","version":$v,"diagnostics":[]}}));
    } elsif (defined $id) {
        my $list = join ',', map { qq("$_") } @seen;
        emit(qq({"jsonrpc":"2.0","id":$id,"result":[$list]}));
    }
    push @seen, $method;
}
"#;

fn initialize() -> String {
    json!({"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {}}).to_string()
}

const INITIALIZED: &str = r#"{"jsonrpc":"2.0","method":"initialized","params":{}}"#;

/// What the strict server has received, asked by `c`.
async fn seen(c: &mut ganymede_lsp::LspClient) -> serde_json::Value {
    c.send(json!({"jsonrpc": "2.0", "id": 2, "method": "seen"}).to_string())
        .await;
    let got = parsed(next(c).await);
    assert_eq!(got["id"], 2, "{got}");
    got["result"].clone()
}

fn answered(m: &serde_json::Value) {
    assert_eq!(m["id"], 1, "{m}");
    assert_eq!(m["result"]["capabilities"]["textDocumentSync"], 2, "{m}");
}

/// Two tabs opened together on a server not yet running: it is
/// initialized once, and both have its answer under their own id.
#[tokio::test]
async fn clients_starting_together_share_one_handshake() {
    let root = tempfile::tempdir().unwrap();
    let m = manager(root.path(), &[("strict", &["perl", "-e", STRICT], false)]);
    let mut a = m.connect("strict").unwrap();
    let mut b = m.connect("strict").unwrap();
    a.send(initialize()).await;
    b.send(initialize()).await;
    answered(&parsed(next(&mut a).await));
    a.send(INITIALIZED.into()).await;
    answered(&parsed(next(&mut b).await));
    b.send(INITIALIZED.into()).await;
    // A third, once it runs.
    let mut c = m.connect("strict").unwrap();
    c.send(initialize()).await;
    answered(&parsed(next(&mut c).await));
    c.send(INITIALIZED.into()).await;
    assert_eq!(seen(&mut c).await, json!(["initialize", "initialized"]));
}

/// The tab that started the handshake stays but says nothing more: the
/// server has its `initialized` from the relay, and the other tabs their
/// answers.
#[tokio::test]
async fn a_silent_client_blocks_no_one() {
    let root = tempfile::tempdir().unwrap();
    let m = manager(root.path(), &[("strict", &["perl", "-e", STRICT], false)]);
    let mut a = m.connect("strict").unwrap();
    let mut b = m.connect("strict").unwrap();
    a.send(initialize()).await;
    b.send(initialize()).await;
    answered(&parsed(next(&mut a).await));
    answered(&parsed(next(&mut b).await));
    assert_eq!(seen(&mut b).await, json!(["initialize", "initialized"]));
}

/// The tab that started the handshake leaves in the middle of it: the
/// relay finishes it for the tab that waits.
#[tokio::test]
async fn a_handshake_outlives_the_client_that_started_it() {
    let root = tempfile::tempdir().unwrap();
    let m = manager(root.path(), &[("strict", &["perl", "-e", STRICT], false)]);
    let a = m.connect("strict").unwrap();
    let mut b = m.connect("strict").unwrap();
    a.send(initialize()).await;
    b.send(initialize()).await;
    drop(a);
    answered(&parsed(next(&mut b).await));
    b.send(INITIALIZED.into()).await;
    assert_eq!(seen(&mut b).await, json!(["initialize", "initialized"]));
}

/// Diagnostics reach the tabs whose text they are about, in each tab's own
/// version, and a tab that joins or catches up gets them without the
/// server saying them again.
#[tokio::test]
async fn diagnostics_follow_each_clients_text() {
    let root = tempfile::tempdir().unwrap();
    let m = manager(root.path(), &[("strict", &["perl", "-e", STRICT], false)]);
    let uri = format!(
        "{}/nb.ipynb",
        ganymede_lsp::virtual_documents_uri(root.path())
    );
    let open = |version: i64, text: &str| {
        json!({"jsonrpc": "2.0", "method": "textDocument/didOpen", "params": {
            "textDocument": {"uri": uri, "languageId": "fake", "version": version, "text": text}}})
        .to_string()
    };
    let change = |version: i64, text: &str| {
        json!({"jsonrpc": "2.0", "method": "textDocument/didChange", "params": {
            "textDocument": {"uri": uri, "version": version},
            "contentChanges": [{"text": text}]}})
        .to_string()
    };
    let version = |m: Option<String>| {
        let m = parsed(m);
        assert_eq!(m["method"], "textDocument/publishDiagnostics", "{m}");
        assert_eq!(m["params"]["uri"], uri);
        m["params"]["version"].as_i64().unwrap()
    };
    let mut a = m.connect("strict").unwrap();
    let mut b = m.connect("strict").unwrap();
    a.send(initialize()).await;
    answered(&parsed(next(&mut a).await));
    a.send(INITIALIZED.into()).await;

    a.send(open(3, "one")).await;
    assert_eq!(version(next(&mut a).await), 3);
    // `b` hasn't opened it: as the server sent it.
    assert_eq!(version(next(&mut b).await), 3);
    b.send(open(8, "one")).await;
    assert_eq!(version(next(&mut b).await), 8);
    // `a` moves on: what is said about its text isn't for `b`.
    a.send(change(4, "two")).await;
    assert_eq!(version(next(&mut a).await), 4);
    b.send(change(9, "two")).await;
    assert_eq!(version(next(&mut b).await), 9);
}

/// A `publishDiagnostics` for `uri`. Sent by a client, `ANSWERS` echoes it
/// as a server's.
fn published(uri: &str, version: i64) -> String {
    json!({"jsonrpc": "2.0", "method": "textDocument/publishDiagnostics",
        "params": {"uri": uri, "version": version, "diagnostics": []}})
    .to_string()
}

fn opened(uri: &str, version: i64) -> String {
    json!({"jsonrpc": "2.0", "method": "textDocument/didOpen", "params": {
        "textDocument": {"uri": uri, "languageId": "fake", "version": version, "text": "a\n"}}})
    .to_string()
}

#[tokio::test]
async fn diagnostics_count_as_the_servers_last_message() {
    let root = tempfile::tempdir().unwrap();
    let m = manager(root.path(), &[("answers", &["perl", "-e", ANSWERS], false)]);
    let uri = format!(
        "{}/nb.ipynb",
        ganymede_lsp::virtual_documents_uri(root.path())
    );
    let last = || m.status()["sessions"]["answers"]["last_server_message_at"].clone();
    let mut a = m.connect("answers").unwrap();
    a.send(opened(&uri, 0)).await;
    assert!(next(&mut a).await.unwrap().contains("didOpen"));
    let before = last();
    a.send(published(&uri, 0)).await;
    assert!(next(&mut a).await.unwrap().contains("publishDiagnostics"));
    assert_ne!(last(), before);
}

/// What a new server says of a document no client of it has opened yet
/// isn't judged by what the old server's clients had open.
#[tokio::test]
async fn a_new_servers_diagnostics_are_not_judged_by_the_old_documents() {
    let root = tempfile::tempdir().unwrap();
    let m = manager(root.path(), &[("answers", &["perl", "-e", ANSWERS], false)]);
    let uri = format!(
        "{}/nb.ipynb",
        ganymede_lsp::virtual_documents_uri(root.path())
    );
    let mut old = m.connect("answers").unwrap();
    old.send(opened(&uri, 5)).await;
    assert!(next(&mut old).await.unwrap().contains("didOpen"));
    old.send(r#"{"jsonrpc":"2.0","method":"quit"}"#.into())
        .await;
    assert_eq!(next(&mut old).await, None);

    let mut new = m.connect("answers").unwrap();
    // Older than the old table's version 5.
    new.send(published(&uri, 0)).await;
    let ping = r#"{"jsonrpc":"2.0","method":"ping"}"#;
    new.send(ping.into()).await;
    assert_eq!(next(&mut new).await, Some(published(&uri, 0)));
}

/// What a stopped server still says of an open document doesn't reach the
/// clients of the next.
#[tokio::test]
async fn a_stopped_servers_last_diagnostics_go_nowhere() {
    let root = tempfile::tempdir().unwrap();
    let uri = format!(
        "{}/nb.ipynb",
        ganymede_lsp::virtual_documents_uri(root.path())
    );
    // Echoes, and publishes once more on the way out.
    let script = r#"
        $| = 1;
        my $ghost = '{"jsonrpc":"2.0","method":"textDocument/publishDiagnostics","params":{"uri":"URI","diagnostics":[]}}';
        sub ghost { print "Content-Length: " . length($ghost) . "\r\n\r\n" . $ghost; exit }
        $SIG{TERM} = \&ghost;
        my $b;
        while (sysread(STDIN, $b, 4096)) { syswrite(STDOUT, $b) }
        ghost();
    "#
    .replace("URI", &uri);
    let m = manager(root.path(), &[("ghost", &["perl", "-e", &script], false)]);
    let ping = r#"{"jsonrpc":"2.0","method":"ping"}"#;
    // Kept, so the document stays in the table.
    let mut a = m.connect("ghost").unwrap();
    a.send(opened(&uri, 0)).await;
    assert!(next(&mut a).await.unwrap().contains("didOpen"));
    m.shutdown_all();
    let mut b = m.connect("ghost").unwrap();
    // Nothing to poll for: the stopped server's words must not arrive.
    tokio::time::sleep(Duration::from_secs(1)).await; // allow-sleep: waits to see nothing
    b.send(ping.into()).await;
    assert_eq!(next(&mut b).await.as_deref(), Some(ping));
}

/// What a stopped server still says doesn't reach the clients of the next.
#[tokio::test]
async fn a_stopped_servers_last_words_go_nowhere() {
    let root = tempfile::tempdir().unwrap();
    // Echoes, and speaks once more on the way out.
    let script = r#"
        $| = 1;
        my $ghost = '{"jsonrpc":"2.0","method":"ghost"}';
        sub ghost { print "Content-Length: " . length($ghost) . "\r\n\r\n" . $ghost; exit }
        $SIG{TERM} = \&ghost;
        my $b;
        while (sysread(STDIN, $b, 4096)) { syswrite(STDOUT, $b) }
        ghost();
    "#;
    let m = manager(root.path(), &[("ghost", &["perl", "-e", script], false)]);
    let ping = r#"{"jsonrpc":"2.0","method":"ping"}"#;
    let mut a = m.connect("ghost").unwrap();
    a.send(ping.into()).await;
    assert_eq!(next(&mut a).await.as_deref(), Some(ping));
    drop(a);
    let mut b = m.connect("ghost").unwrap();
    // Nothing to poll for: the stopped server's words must not arrive.
    tokio::time::sleep(Duration::from_secs(1)).await; // allow-sleep: waits to see nothing
    b.send(ping.into()).await;
    assert_eq!(next(&mut b).await.as_deref(), Some(ping));
}

/// Initializes, then, told to, registers for Python files (and `probe`,
/// by which a test sees the watch is there); passes on to its
/// clients, as `heard`, what it is told of files and of folders.
const WATCHER: &str = r#"
$| = 1; binmode STDIN; binmode STDOUT;
sub emit { print "Content-Length: " . length($_[0]) . "\r\n\r\n" . $_[0] }
while (1) {
    my $len;
    while (defined(my $l = <STDIN>)) {
        $l =~ s/\r?\n$//;
        last if $l eq '' && defined $len;
        $len = $1 if $l =~ /^Content-Length:\s*(\d+)/i;
    }
    last unless defined $len;
    read(STDIN, my $body, $len) == $len or last;
    my ($method) = $body =~ /"method":"([^"]*)"/;
    my ($id) = $body =~ /"id":(\d+)/;
    if (($method // '') eq 'initialize') {
        emit(qq({"jsonrpc":"2.0","id":$id,"result":{"capabilities":{}}}));
    } elsif (($method // '') eq 'initialized' && @ARGV) {
        emit(qq({"jsonrpc":"2.0","id":"r","method":"client/registerCapability",)
            . qq("params":{"registrations":[{"id":"w","method":"workspace/didChangeWatchedFiles",)
            . qq("registerOptions":{"watchers":[{"globPattern":"**/*.py"},{"globPattern":"probe"}]}}]}}));
    } elsif (($method // '') =~ /^workspace\//) {
        emit(qq({"jsonrpc":"2.0","method":"heard","params":$body}));
    }
}
"#;

/// The files and types in what `c` gets next; empty for any other message
/// and after half a second of none.
async fn changes(c: &mut ganymede_lsp::LspClient) -> Vec<(String, u64)> {
    let Ok(message) = tokio::time::timeout(Duration::from_millis(500), c.recv()).await else {
        return Vec::new();
    };
    let message = parsed(message.map(|m| m.to_string()));
    message["params"]["params"]["changes"]
        .as_array()
        .into_iter()
        .flatten()
        .map(|change| {
            (
                change["uri"].as_str().unwrap().to_string(),
                change["type"].as_u64().unwrap(),
            )
        })
        .collect()
}

/// Reads what the server is told until it includes `uri` with one of
/// `types`, keeping all of it in `heard`.
async fn told_of(
    c: &mut ganymede_lsp::LspClient,
    heard: &mut Vec<(String, u64)>,
    uri: &str,
    types: &[u64],
) {
    let from = heard.len();
    let deadline = std::time::Instant::now() + Duration::from_secs(20);
    while !heard[from..]
        .iter()
        .any(|(u, t)| u == uri && types.contains(t))
    {
        assert!(
            std::time::Instant::now() < deadline,
            "never told of {uri} as {types:?}: {heard:?}"
        );
        heard.extend(changes(c).await);
    }
}

/// Waits until a change in `folder` is told: the watch is made off the
/// relay's way, so a write just after it was asked for can be missed.
async fn watching(c: &mut ganymede_lsp::LspClient, folder: &std::path::Path) {
    let deadline = std::time::Instant::now() + Duration::from_secs(20);
    loop {
        assert!(std::time::Instant::now() < deadline, "nothing watched");
        std::fs::write(folder.join("probe"), "").unwrap();
        if changes(c).await.iter().any(|(u, _)| u.ends_with("/probe")) {
            return;
        }
    }
}

fn initialize_in(folder: &std::path::Path) -> String {
    json!({"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {"workspaceFolders":
        [{"uri": ganymede_lsp::file_uri(folder), "name": "p"}]}})
    .to_string()
}

/// A server that registers for watched files hears, of those it named, what
/// another program does in a client's folder, under the folder's URI as the
/// client named it (`/var` on macOS, not `/private/var`), until no client has
/// the folder.
#[tokio::test]
async fn a_server_that_registers_hears_of_files_changed_on_disk() {
    let root = tempfile::tempdir().unwrap();
    let folder = root.path().join("p");
    std::fs::create_dir_all(folder.join("node_modules")).unwrap();
    std::fs::write(folder.join("a b.py"), "1").unwrap();
    std::fs::write(folder.join("old.py"), "1").unwrap();
    let uri = |name: &str| ganymede_lsp::file_uri(&folder.join(name));
    let m = manager(
        root.path(),
        &[("watcher", &["perl", "-e", WATCHER, "register"], false)],
    );
    let mut a = m.connect("watcher").unwrap();
    // Has no folder, and keeps the server running.
    let mut b = m.connect("watcher").unwrap();
    a.send(initialize_in(&folder)).await;
    watching(&mut a, &folder).await;
    let mut heard = Vec::new();

    std::fs::write(folder.join("a b.py"), "2").unwrap();
    // macOS may still call a file made moments ago new.
    let changed: &[u64] = if cfg!(target_os = "macos") {
        &[1, 2]
    } else {
        &[2]
    };
    told_of(&mut a, &mut heard, &uri("a b.py"), changed).await;
    std::fs::write(folder.join("new.py"), "").unwrap();
    told_of(&mut a, &mut heard, &uri("new.py"), &[1]).await;
    std::fs::remove_file(folder.join("new.py")).unwrap();
    told_of(&mut a, &mut heard, &uri("new.py"), &[3]).await;

    // A rename: the old name gone, the new one made.
    let from = heard.len();
    std::fs::rename(folder.join("old.py"), folder.join("moved.py")).unwrap();
    told_of(&mut a, &mut heard, &uri("moved.py"), &[1]).await;
    if !heard[from..].contains(&(uri("old.py"), 3)) {
        told_of(&mut a, &mut heard, &uri("old.py"), &[3]).await;
    }

    // Nothing from an ignored folder, nor of a file not asked for, both
    // written before what is told.
    std::fs::write(folder.join("node_modules/x.py"), "").unwrap();
    std::fs::write(folder.join("notes.txt"), "").unwrap();
    std::fs::write(folder.join("after.py"), "").unwrap();
    told_of(&mut a, &mut heard, &uri("after.py"), &[1]).await;
    assert!(
        !heard
            .iter()
            .any(|(u, _)| u.contains("node_modules/") || u.ends_with("notes.txt")),
        "{heard:?}"
    );

    // A folder made later, and one moved in with a file already in it.
    std::fs::create_dir(folder.join("later")).unwrap();
    std::fs::write(folder.join("later/f.py"), "").unwrap();
    told_of(&mut a, &mut heard, &uri("later/f.py"), &[1]).await;
    std::fs::create_dir(root.path().join("outside")).unwrap();
    std::fs::write(root.path().join("outside/g.py"), "").unwrap();
    std::fs::rename(root.path().join("outside"), folder.join("in")).unwrap();
    told_of(&mut a, &mut heard, &uri("in/g.py"), &[1]).await;
    // And watched where it is now.
    std::fs::remove_file(folder.join("in/g.py")).unwrap();
    told_of(&mut a, &mut heard, &uri("in/g.py"), &[3]).await;

    // The folder's one client leaves: the server hears it go, and no more.
    drop(a);
    while parsed(next(&mut b).await)["params"]["method"] != "workspace/didChangeWorkspaceFolders" {}
    std::fs::write(folder.join("unheard.py"), "").unwrap();
    // Nothing to poll for.
    tokio::time::sleep(Duration::from_secs(1)).await; // allow-sleep: waits to see nothing
    let ping = r#"{"jsonrpc":"2.0","method":"workspace/ping"}"#;
    b.send(ping.into()).await;
    loop {
        let message = next(&mut b).await.unwrap();
        assert!(!message.contains("unheard.py"), "{message}");
        if message.contains("workspace/ping") {
            break;
        }
    }
}

#[tokio::test]
async fn a_server_that_registers_nothing_is_told_nothing() {
    let root = tempfile::tempdir().unwrap();
    let m = manager(root.path(), &[("quiet", &["perl", "-e", WATCHER], false)]);
    let mut a = m.connect("quiet").unwrap();
    a.send(initialize_in(root.path())).await;
    assert_eq!(parsed(next(&mut a).await)["id"], 1);
    std::fs::write(root.path().join("unheard.py"), "").unwrap();
    // Nothing to poll for.
    tokio::time::sleep(Duration::from_secs(1)).await; // allow-sleep: waits to see nothing
    let ping = r#"{"jsonrpc":"2.0","method":"workspace/ping"}"#;
    a.send(ping.into()).await;
    let message = next(&mut a).await.unwrap();
    assert!(message.contains("workspace/ping"), "{message}");
}
