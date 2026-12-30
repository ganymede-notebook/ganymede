//! Language servers for `jupyterlab-lsp`, as the `jupyter-lsp` server
//! extension provides them: `GET /lsp/status` lists the configured
//! servers, and `/lsp/ws/{name}` relays JSON-RPC between websocket clients
//! and the server's stdio.
//!
//! Servers come only from configuration, in `jupyter-lsp`'s spec format
//! (`argv`, `languages`, `mime_types`, ...). There is no autodetection and
//! no built-in spec, so the host still knows no language.
//!
//! Each configured server runs as one process shared by every client of
//! it: started when the first client connects, ended when the last one
//! leaves. The relay initializes the server once, and later clients are
//! answered with its result. Notifications from the server go to every client,
//! diagnostics about an open document only to those whose text it is; a
//! response goes only to the client whose request it answers, and a request
//! from the server is asked of one client (see `router.rs`, which also
//! keeps the workspace folders clients share; the open documents are
//! reopened around a change of them). The server
//! gets one copy of each open document however many clients edit it (see
//! `documents.rs`), and notebook documents are also written to disk for
//! servers that read files (see [`shadow`]). A server that asks to hear of
//! files changed on disk is told of those in its clients' folders (see
//! `watch.rs`).
//!
//! Because the process is shared, one client can't end it: the relay
//! answers a client's `shutdown` itself, and forwards neither `shutdown`
//! nor `exit`.
//!
//! On iOS and wasm an app cannot start processes, so
//! [`LspManager::supported`] is false and [`LspManager::connect`] fails.

// Without processes, the relay's process side is never reached.
#![cfg_attr(
    any(
        target_os = "ios",
        target_os = "tvos",
        target_os = "watchos",
        target_os = "visionos",
        target_family = "wasm"
    ),
    allow(dead_code)
)]

mod documents;
pub mod framing;
mod glob;
mod router;
pub mod shadow;
mod watch;

use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, PoisonError, RwLock, Weak};
use tokio::sync::mpsc;

/// The spec format version `jupyter-lsp` 2.x reports.
pub const SPEC_VERSION: u32 = 2;

/// Where virtual documents are written, under the contents root, as
/// `jupyter-lsp`'s default `virtual_documents_dir`.
pub const VIRTUAL_DOCUMENTS_DIR: &str = ".virtual_documents";

#[derive(Debug, thiserror::Error)]
pub enum Error {
    #[error("no language server named {0:?}")]
    NotFound(String),
    #[error("language servers are not available on this platform")]
    Unsupported,
    #[error("could not start language server {0:?}: {1}")]
    Spawn(String, String),
}

impl Error {
    /// The HTTP status to answer with.
    pub fn status(&self) -> u16 {
        match self {
            Error::NotFound(_) => 404,
            Error::Unsupported | Error::Spawn(..) => 500,
        }
    }
}

pub type Result<T> = std::result::Result<T, Error>;

/// One language server, in `jupyter-lsp`'s spec format. Fields this crate
/// doesn't use (`urls`, `install`, `config_schema`,
/// `workspace_configuration`, ...) are kept and reported to clients as
/// they are.
#[derive(Debug, Clone, Default, PartialEq, Deserialize, Serialize)]
pub struct LanguageServerSpec {
    /// The command, which must speak LSP on stdin and stdout. Empty turns
    /// the server off, as in `jupyter-lsp`.
    #[serde(default)]
    pub argv: Vec<String>,
    /// Languages it serves, matched against a document's language.
    #[serde(default)]
    pub languages: Vec<String>,
    /// MIME types it serves, matched against an editor's MIME type.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub mime_types: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub display_name: Option<String>,
    /// Added to the server's environment. `$VAR` and `${VAR}` in a value
    /// are replaced from the server's own environment; `$$` is a `$`.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub env: BTreeMap<String, String>,
    /// Write notebooks' virtual documents to disk for this server. True
    /// by default, as in `jupyter-lsp`; servers that keep documents in
    /// memory can turn it off.
    #[serde(default = "yes")]
    pub requires_documents_on_disk: bool,
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

fn yes() -> bool {
    true
}

impl LanguageServerSpec {
    /// The spec as `/lsp/status` reports it: with the command and
    /// environment blanked, as `jupyter-lsp` does, so the page learns
    /// nothing about the machine.
    pub fn censored(&self) -> Value {
        let mut v = serde_json::to_value(self).unwrap_or_else(|_| json!({}));
        if let Value::Object(m) = &mut v {
            m.insert("version".into(), SPEC_VERSION.into());
            m.insert("argv".into(), json!([""]));
            if m.contains_key("debug_argv") {
                m.insert("debug_argv".into(), json!([""]));
            }
            if m.contains_key("env") {
                m.insert("env".into(), json!({}));
            }
        }
        v
    }
}

#[derive(Debug, Clone, Default)]
pub struct LspConfig {
    /// Keyed by the name used in `/lsp/ws/{name}`.
    pub servers: BTreeMap<String, LanguageServerSpec>,
    /// The contents root: servers start here, and virtual documents are
    /// written under it.
    pub root_dir: PathBuf,
}

/// A `file://` URI for a path, as the `rootUri` of the lab page config and
/// of `/lsp/status`.
/// Percent-encoded as Python's `Path.as_uri()` does, so a root with a
/// space (iCloud's `Mobile Documents`), `#`, `?`, or `%` gives a valid URI.
/// A Windows verbatim path (`\\?\C:\...`, what `canonicalize` returns)
/// becomes `file:///C:/...`.
pub fn file_uri(path: &Path) -> String {
    file_uri_str(&path.to_string_lossy())
}

/// Bytes left as they are in a `file://` path: what Python's `quote`
/// keeps, plus `:` for a Windows drive.
const URI_PATH: &percent_encoding::AsciiSet = &percent_encoding::NON_ALPHANUMERIC
    .remove(b'/')
    .remove(b'-')
    .remove(b'_')
    .remove(b'.')
    .remove(b'~')
    .remove(b':');

fn file_uri_str(path: &str) -> String {
    let p = if let Some(unc) = path.strip_prefix(r"\\?\UNC\") {
        format!("//{unc}")
    } else {
        path.strip_prefix(r"\\?\").unwrap_or(path).to_string()
    };
    let p = p.replace('\\', "/");
    let encoded = percent_encoding::utf8_percent_encode(&p, URI_PATH).to_string();
    if let Some(unc) = encoded.strip_prefix("//") {
        // A UNC share: the server is the URI's host.
        format!("file://{unc}")
    } else if encoded.starts_with('/') {
        format!("file://{encoded}")
    } else {
        format!("file:///{encoded}")
    }
}

/// `virtualDocumentsUri` for the page config and `/lsp/status`.
pub fn virtual_documents_uri(root_dir: &Path) -> String {
    file_uri(&root_dir.join(VIRTUAL_DOCUMENTS_DIR))
}

pub struct LspManager {
    sessions: RwLock<BTreeMap<String, Arc<Session>>>,
    shadow: Arc<shadow::Shadow>,
    root_dir: PathBuf,
}

impl LspManager {
    /// Specs with an empty `argv` are left out.
    pub fn new(config: LspConfig) -> Self {
        let dir = config.root_dir.join(VIRTUAL_DOCUMENTS_DIR);
        let uri = virtual_documents_uri(&config.root_dir);
        let manager = LspManager {
            sessions: Default::default(),
            shadow: Arc::new(shadow::Shadow::new(dir, uri)),
            root_dir: config.root_dir,
        };
        manager.set_servers(config.servers);
        manager
    }

    /// Takes `servers` in place of the ones it has, while it runs. A server
    /// whose spec is the same goes on with its process and clients. One that
    /// changed or is gone is stopped, which ends its clients.
    pub fn set_servers(&self, servers: BTreeMap<String, LanguageServerSpec>) {
        let mut sessions = self
            .sessions
            .write()
            .unwrap_or_else(PoisonError::into_inner);
        let mut before = std::mem::take(&mut *sessions);
        for (name, spec) in servers {
            if spec.argv.is_empty() {
                tracing::info!(server = %name, "language server has no argv; skipped");
                continue;
            }
            let session = match before.remove(&name) {
                Some(same) if same.spec == spec => same,
                changed => {
                    if let Some(old) = changed {
                        old.stop();
                    }
                    Arc::new_cyclic(|me| Session {
                        name: name.clone(),
                        spec,
                        state: Mutex::new(State::default()),
                        documents: tokio::sync::Mutex::new((0, documents::Documents::default())),
                        processes: tokio::sync::watch::channel(0).0,
                        root_dir: self.root_dir.clone(),
                        me: me.clone(),
                    })
                }
            };
            sessions.insert(name, session);
        }
        for gone in before.values() {
            gone.stop();
        }
    }

    fn sessions(&self) -> Vec<Arc<Session>> {
        self.sessions
            .read()
            .unwrap_or_else(PoisonError::into_inner)
            .values()
            .cloned()
            .collect()
    }

    /// Whether this platform can start language servers at all.
    pub fn supported() -> bool {
        process::SUPPORTED
    }

    /// Whether any server is configured.
    pub fn is_empty(&self) -> bool {
        self.sessions
            .read()
            .unwrap_or_else(PoisonError::into_inner)
            .is_empty()
    }

    /// `GET /lsp/status`: `{"version", "sessions", "specs", "rootUri",
    /// "virtualDocumentsUri", "workspaceFolders"}`. The first three are
    /// `jupyter-lsp`'s. The URIs are those the lab page config has, for a
    /// client that doesn't load that page: the root's `file://` URI, and
    /// that of [`VIRTUAL_DOCUMENTS_DIR`] under it. `workspaceFolders` says
    /// the relay shares folders between clients, so one may name them: a
    /// connected machine can run a release that passes them straight on.
    pub fn status(&self) -> Value {
        let all = self.sessions();
        let sessions: Map<String, Value> =
            all.iter().map(|s| (s.name.clone(), s.model())).collect();
        let specs: Map<String, Value> = all
            .iter()
            .map(|s| (s.name.clone(), s.spec.censored()))
            .collect();
        json!({
            "version": SPEC_VERSION,
            "sessions": sessions,
            "specs": specs,
            "rootUri": file_uri(&self.root_dir),
            "virtualDocumentsUri": virtual_documents_uri(&self.root_dir),
            "workspaceFolders": true,
        })
    }

    /// Attaches a client to a server, starting the server if no client
    /// has it open.
    ///
    /// # Panics
    ///
    /// Outside a Tokio runtime: the client keeps the runtime's handle to
    /// clean up when it's dropped.
    pub fn connect(&self, name: &str) -> Result<LspClient> {
        // Held until it has started: `set_servers` then stops it if it goes.
        let sessions = self.sessions.read().unwrap_or_else(PoisonError::into_inner);
        let session = sessions
            .get(name)
            .cloned()
            .ok_or_else(|| Error::NotFound(name.into()))?;
        let mut st = session.state.lock().unwrap();
        if st.running.is_none() {
            st.generation += 1;
            let running = process::start(&session, st.generation, &self.root_dir)?;
            st.running = Some(running);
            st.router.restart();
            st.status = Status::Started;
            tracing::info!(server = %session.name, argv = ?session.spec.argv, "language server started");
        }
        let (tx, rx) = mpsc::unbounded_channel();
        st.next_client += 1;
        let id = st.next_client;
        st.clients.insert(id, tx);
        let to_server = st.running.as_ref().expect("started").to_server.clone();
        let generation = st.generation;
        drop(st);
        let shadow = session
            .spec
            .requires_documents_on_disk
            .then(|| self.shadow.clone());
        Ok(LspClient {
            session,
            id,
            generation,
            rx,
            to_server,
            shadow,
            // See `# Panics` above.
            runtime: tokio::runtime::Handle::current(),
        })
    }

    /// Ends every server, as the server stops.
    pub fn shutdown_all(&self) {
        for s in self.sessions() {
            s.stop();
        }
    }

    /// [`Self::shutdown_all`], then waits for the processes to exit and be
    /// reaped, five seconds at most: for a host about to `exec`.
    pub async fn shutdown_all_and_wait(&self) {
        self.shutdown_all();
        let ended = async {
            for s in self.sessions() {
                let _ = s.processes.subscribe().wait_for(|n| *n == 0).await;
            }
        };
        let _ = tokio::time::timeout(std::time::Duration::from_secs(5), ended).await;
    }
}

impl Drop for LspManager {
    fn drop(&mut self) {
        self.shutdown_all();
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
enum Status {
    #[default]
    NotStarted,
    Started,
    Stopped,
}

impl Status {
    fn as_str(self) -> &'static str {
        match self {
            Status::NotStarted => "not_started",
            Status::Started => "started",
            Status::Stopped => "stopped",
        }
    }
}

struct Session {
    name: String,
    spec: LanguageServerSpec,
    state: Mutex<State>,
    /// The open documents, for the process of the generation beside them.
    /// Held while a document message is written to disk and sent, so
    /// clients' changes reach the disk and the server in one order.
    documents: tokio::sync::Mutex<(u64, documents::Documents)>,
    /// Processes not yet ended and reaped, stopped ones included.
    processes: tokio::sync::watch::Sender<usize>,
    /// The contents root, under which alone folders are watched.
    root_dir: PathBuf,
    /// Itself, for the file watcher's thread.
    me: Weak<Session>,
}

#[derive(Default)]
struct State {
    status: Status,
    /// Bumped per process, so a process that ended late can't clear its
    /// successor.
    generation: u64,
    running: Option<process::Running>,
    clients: BTreeMap<u64, mpsc::UnboundedSender<Arc<str>>>,
    next_client: u64,
    /// Request ids between the clients and this process.
    router: router::Router,
    /// The watches on the workspace folders, while the server has
    /// registered for file changes.
    watching: Option<watch::Watching>,
    last_handler_message_at: Option<String>,
    last_server_message_at: Option<String>,
}

impl State {
    /// Queues `message` for `client`, if it is still connected.
    fn send(&self, client: u64, message: Arc<str>) {
        if let Some(tx) = self.clients.get(&client) {
            if tx.send(message).is_err() {
                tracing::debug!("a language server client left before its message");
            }
        }
    }

    /// Queues `message` for the server, if it is running.
    fn tell_server(&self, message: String) {
        if let Some(r) = &self.running {
            if r.to_server.send(message).is_err() {
                tracing::debug!("language server gone before the relay's message");
            }
        }
    }

    /// Queues what the relay has to send of its own, in its order. `docs`
    /// is held by the caller, so no document message comes between a change
    /// of folders and the reopening around it.
    fn flush(&mut self, session: &Session, docs: &(u64, documents::Documents)) {
        for out in self.router.take_outbox() {
            match out {
                router::Out::Server(message) => self.tell_server(message),
                router::Out::Folders(message) => {
                    // A table of another process has nothing open in this one.
                    let (close, open) = if docs.0 == self.generation {
                        docs.1.reopening()
                    } else {
                        Default::default()
                    };
                    for m in close {
                        self.tell_server(m.to_string());
                    }
                    self.tell_server(message);
                    for m in open {
                        self.tell_server(m.to_string());
                    }
                }
                router::Out::Client(client, message) => self.send(client, message),
                router::Out::Watch(folders) => self.watch(session, folders),
            }
        }
    }

    /// Watches `folders` for the running process; none ends the watches.
    fn watch(&mut self, session: &Session, folders: Vec<String>) {
        if folders.is_empty() || self.running.is_none() {
            self.watching = None;
            return;
        }
        if self.watching.is_none() {
            let (me, generation) = (session.me.clone(), self.generation);
            self.watching = watch::Watching::start(session.root_dir.clone(), move |changes| {
                if let Some(session) = me.upgrade() {
                    session.files_changed(generation, &changes);
                }
            });
        }
        if let Some(watching) = &self.watching {
            watching.folders(folders);
        }
    }
}

impl Session {
    fn model(&self) -> Value {
        let st = self.state.lock().unwrap();
        json!({
            "handler_count": st.clients.len(),
            "status": st.status.as_str(),
            "last_handler_message_at": st.last_handler_message_at,
            "last_server_message_at": st.last_server_message_at,
            "spec": self.spec.censored(),
        })
    }

    /// A message from the server process `generation`. Diagnostics about an
    /// open document go by the document (see `documents.rs`); the rest by
    /// [`Self::route`]. The reader awaits each, so they keep their order.
    async fn server_message(&self, generation: u64, message: String) {
        const METHOD: &str = "textDocument/publishDiagnostics";
        let parsed = message
            .contains("publishDiagnostics")
            .then(|| serde_json::from_str::<Value>(&message).ok())
            .flatten()
            .filter(|v| v.get("method").and_then(Value::as_str) == Some(METHOD));
        // Documents before state, as everywhere. Held while sending, so a
        // client catching up gets no older diagnostics after these, and for
        // the handshake's end, which may change the server's folders.
        let mut docs = self.documents.lock().await;
        if let Some(parsed) = parsed {
            if docs.0 == generation {
                let mut st = self.state.lock().unwrap();
                if st.generation != generation {
                    return;
                }
                let ids: Vec<u64> = st.clients.keys().copied().collect();
                if let Some(send) = docs.1.diagnostics(&parsed, &message, &ids) {
                    st.last_server_message_at = Some(now_iso());
                    for (client, message) in send {
                        st.send(client, message);
                    }
                    return;
                }
            }
        }
        self.route(&docs, generation, message);
    }

    /// A notification to every client, a response to the client that asked,
    /// a request to one client.
    fn route(&self, docs: &(u64, documents::Documents), generation: u64, message: String) {
        let mut st = self.state.lock().unwrap();
        // A process being ended still talks: not to its successor's clients.
        if st.generation != generation {
            return;
        }
        st.last_server_message_at = Some(now_iso());
        let ids: Vec<u64> = st.clients.keys().copied().collect();
        let route = st.router.server_message(&message, &ids);
        st.flush(self, docs);
        match route {
            router::Route::All => {
                let message: Arc<str> = message.into();
                st.clients.retain(|_, tx| tx.send(message.clone()).is_ok());
            }
            router::Route::To(client, message) => st.send(client, message),
            router::Route::Nowhere => {}
        }
    }

    /// Tells the server process `generation` of the changes it asked for.
    /// Matched without the lock, which every client's messages wait on.
    fn files_changed(&self, generation: u64, changes: &[watch::Change]) {
        let registrations = self.state.lock().unwrap().router.registrations();
        let Some(registrations) = registrations else {
            return;
        };
        let wanted: Vec<Value> = changes
            .iter()
            .filter_map(|change| {
                let kind = registrations.tell(change)? as u8;
                Some(json!({"uri": change.uri, "type": kind}))
            })
            .collect();
        let st = self.state.lock().unwrap();
        if st.generation != generation {
            return;
        }
        for message in watch::notifications(&wanted) {
            st.tell_server(message);
        }
    }

    /// The server hears of the folders only the departed client `id` had.
    fn leave_folders(&self, docs: &(u64, documents::Documents), generation: u64, id: u64) {
        let mut st = self.state.lock().unwrap();
        if st.generation == generation {
            st.router.leave_folders(id);
            st.flush(self, docs);
        }
    }

    /// The process `generation` ended: its clients are closed, and the
    /// next client starts a new one.
    fn ended(&self, generation: u64) {
        let mut st = self.state.lock().unwrap();
        if st.generation != generation || st.running.is_none() {
            return;
        }
        st.running = None;
        st.watching = None;
        st.status = Status::Stopped;
        st.clients.clear();
        st.router.restart();
        tracing::info!(server = %self.name, "language server exited");
    }

    fn stop(&self) {
        let mut st = self.state.lock().unwrap();
        if let Some(r) = st.running.take() {
            r.kill();
            st.status = Status::Stopped;
            tracing::info!(server = %self.name, "language server stopped");
        }
        st.watching = None;
        st.clients.clear();
        st.router.restart();
    }

    fn disconnect(&self, id: u64) {
        let mut st = self.state.lock().unwrap();
        st.clients.remove(&id);
        let remaining: Vec<u64> = st.clients.keys().copied().collect();
        for (client, message) in st.router.disconnect(id, &remaining) {
            st.send(client, message);
        }
        if st.clients.is_empty() {
            st.watching = None;
            if let Some(r) = st.running.take() {
                r.kill();
                st.status = Status::Stopped;
                tracing::info!(server = %self.name, "language server stopped: no clients");
            }
        }
    }
}

/// One websocket's view of a server.
pub struct LspClient {
    session: Arc<Session>,
    id: u64,
    /// The server process this client is attached to.
    generation: u64,
    rx: mpsc::UnboundedReceiver<Arc<str>>,
    to_server: mpsc::UnboundedSender<String>,
    shadow: Option<Arc<shadow::Shadow>>,
    /// Where the cleanup on drop runs, so it runs even when the client is
    /// dropped outside the runtime.
    runtime: tokio::runtime::Handle,
}

impl LspClient {
    pub fn server(&self) -> &str {
        &self.session.name
    }

    /// Sends a JSON-RPC message to the server. A document message is
    /// first reconciled with other clients' (see `documents.rs`), and the
    /// document written to disk if it is a virtual one. `shutdown` and
    /// `exit` stay here.
    pub async fn send(&self, message: String) {
        let value = serde_json::from_str::<Value>(&message).ok();
        let method = value
            .as_ref()
            .and_then(|v| v.get("method"))
            .and_then(Value::as_str);
        if let (Some(value), Some("shutdown" | "exit")) = (&value, method) {
            self.leave(value);
            return;
        }
        let is_document = method.is_some_and(|m| m.starts_with("textDocument/did"));
        let is_initialized = method == Some("initialized");
        let is_folders = method == Some(router::FOLDERS_CHANGED);
        // Document notifications (`didOpen`, `didChange`, `didClose`)
        // go through the document table, by their method rather than by
        // text another message may also contain (#356); requests go
        // through `router.rs`, which rewrites their ids.
        let Some(value) = value.filter(|_| is_document) else {
            // A request about a document waits for the document lock, so
            // the requester's text (when the server has another tab's)
            // goes first and no other tab's change comes between. So does
            // a change of folders, which reopens the documents.
            let docs = if documents::may_name_document(&message) {
                self.resync_for_request(&message).await
            } else {
                self.session.documents.lock().await
            };
            let mut st = self.session.state.lock().unwrap();
            st.last_handler_message_at = Some(now_iso());
            let routed = message.contains("\"id\"") || is_initialized || is_folders;
            let message = if routed && st.generation == self.generation {
                let message = st.router.client_message(self.id, message);
                st.flush(&self.session, &docs);
                message
            } else {
                Some(message)
            };
            drop(st);
            if let Some(message) = message {
                let _ = self.to_server.send(message);
            }
            return;
        };
        let encoding = {
            let mut st = self.session.state.lock().unwrap();
            st.last_handler_message_at = Some(now_iso());
            st.router.encoding()
        };
        let mut docs = self.session.documents.lock().await;
        if self.generation < docs.0 {
            // A client of a process that has ended: the message goes
            // nowhere, and the table is the new process's.
            let _ = self.to_server.send(message);
            return;
        }
        if self.generation > docs.0 {
            *docs = (self.generation, documents::Documents::default());
        }
        docs.1.encoding = encoding;
        let (relay, changed) = docs.1.client_message(self.id, &value);
        if let (Some(shadow), Some(uri)) = (&self.shadow, changed) {
            write_shadow(&self.session.name, shadow, &uri, docs.1.text(&uri)).await;
        }
        match relay {
            documents::Relay::AsIs => {
                let _ = self.to_server.send(message);
            }
            documents::Relay::Replace(v) => {
                let _ = self.to_server.send(v.to_string());
            }
            documents::Relay::Drop => {
                // The server has this text already and won't speak of it
                // again, so this client gets what it said.
                let uri = value
                    .get("params")
                    .and_then(|p| p.get("textDocument")?.get("uri")?.as_str());
                if let Some(kept) = uri.and_then(|u| docs.1.kept_diagnostics(self.id, u)) {
                    let st = self.session.state.lock().unwrap();
                    st.send(self.id, kept);
                }
            }
        }
    }

    /// A client ending its own session with `shutdown` or `exit`. Other
    /// clients use the same process, so neither reaches it: a `shutdown`
    /// request is answered here, to this client alone, and the process
    /// stops when the last client is dropped, as it does otherwise.
    fn leave(&self, message: &Value) {
        let mut st = self.session.state.lock().unwrap();
        st.last_handler_message_at = Some(now_iso());
        let id = message.get("id").filter(|id| !id.is_null());
        if message["method"] != "shutdown" {
            return;
        }
        if let (Some(id), Some(tx)) = (id, st.clients.get(&self.id)) {
            let answer = json!({"jsonrpc": "2.0", "id": id, "result": null});
            if tx.send(answer.to_string().into()).is_err() {
                tracing::debug!(server = %self.session.name, "shutdown answered after the client left");
            }
        }
    }

    /// Before a request about a document, sends the server this client's
    /// text if it has another's (see `Documents::before_request`).
    /// Returns the document lock, to hold until the request is sent.
    async fn resync_for_request(
        &self,
        message: &str,
    ) -> tokio::sync::MutexGuard<'_, (u64, documents::Documents)> {
        let Ok(value) = serde_json::from_str::<Value>(message) else {
            return self.session.documents.lock().await;
        };
        // The mark on a resolve's item, read from this parse of the
        // message: the router takes it off its own copy as it rewrites
        // the request for the server.
        let item_document = {
            let st = self.session.state.lock().unwrap();
            (st.generation == self.generation)
                .then(|| st.router.item_document(&value).map(str::to_owned))
                .flatten()
        };
        let mut docs = self.session.documents.lock().await;
        if docs.0 != self.generation {
            return docs;
        }
        if let Some((change, uri)) =
            docs.1
                .before_request(self.id, &value, item_document.as_deref())
        {
            if let Some(shadow) = &self.shadow {
                write_shadow(&self.session.name, shadow, &uri, docs.1.text(&uri)).await;
            }
            let _ = self.to_server.send(change.to_string());
        }
        docs
    }

    /// The next message from the server; `None` once the server has
    /// exited or was stopped.
    pub async fn recv(&mut self) -> Option<Arc<str>> {
        self.rx.recv().await
    }
}

impl Drop for LspClient {
    fn drop(&mut self) {
        // Close what only this client had open, so the server doesn't
        // keep it and a later `didOpen` isn't a second one, and give the
        // server another client's text where it had this one's. Then give
        // up its folders, which reopens what is still open. Moot when this
        // was the last client: the server stops below.
        let (session, id, generation) = (self.session.clone(), self.id, self.generation);
        let (to_server, shadow) = (self.to_server.clone(), self.shadow.clone());
        self.runtime.spawn(async move {
            let mut docs = session.documents.lock().await;
            if docs.0 == generation {
                let (send, changed) = docs.1.disconnect(id);
                if let Some(shadow) = &shadow {
                    for uri in &changed {
                        write_shadow(&session.name, shadow, uri, docs.1.text(uri)).await;
                    }
                }
                for m in send {
                    let _ = to_server.send(m.to_string());
                }
            }
            session.leave_folders(&docs, generation, id);
        });
        self.session.disconnect(self.id);
    }
}

async fn write_shadow(server: &str, shadow: &shadow::Shadow, uri: &str, text: Option<&str>) {
    let Some(text) = text else { return };
    if let Err(e) = shadow.write(uri, text).await {
        tracing::warn!(server, "virtual document not written: {e}");
    }
}

fn now_iso() -> String {
    iso_micros_offset(jiff::Timestamp::now())
}

/// `t` as `YYYY-MM-DDTHH:MM:SS.ffffff+00:00`: UTC, six fraction digits
/// (truncated, not rounded), and the offset spelled out, not `Z`.
fn iso_micros_offset(t: jiff::Timestamp) -> String {
    t.strftime("%Y-%m-%dT%H:%M:%S.%6f+00:00").to_string()
}

/// A bare program name found in `path` with one of the `pathext`
/// extensions (`.COM;.EXE;.BAT;.CMD` on Windows), as `shutil.which` looks
/// it up. `None` for a name with an extension or a directory in it, and
/// for one not found: it is then run as given.
fn find_program(
    name: &str,
    path: Option<std::ffi::OsString>,
    pathext: Option<std::ffi::OsString>,
) -> Option<PathBuf> {
    let bare = Path::new(name);
    if bare.extension().is_some() || bare.components().count() != 1 {
        return None;
    }
    let pathext = pathext.unwrap_or_else(|| ".COM;.EXE;.BAT;.CMD".into());
    let exts: Vec<String> = pathext
        .to_string_lossy()
        .split(';')
        .filter(|e| !e.is_empty())
        .map(str::to_string)
        .collect();
    std::env::split_paths(&path?)
        .flat_map(|dir| exts.iter().map(move |e| dir.join(format!("{name}{e}"))))
        .find(|p| p.is_file())
}

/// `$VAR`, `${VAR}`, and `$$` in `value`, from `lookup`, as Python's
/// `string.Template.safe_substitute`: unknown names are left as written.
fn expand_env(value: &str, lookup: impl Fn(&str) -> Option<String>) -> String {
    let mut out = String::with_capacity(value.len());
    let mut rest = value;
    while let Some(i) = rest.find('$') {
        out.push_str(&rest[..i]);
        let after = &rest[i + 1..];
        if let Some(a) = after.strip_prefix('$') {
            out.push('$');
            rest = a;
            continue;
        }
        let ident_len = |s: &str| {
            s.char_indices()
                .find(|(j, c)| {
                    !(c.is_ascii_alphanumeric() || *c == '_') || (*j == 0 && c.is_ascii_digit())
                })
                .map_or(s.len(), |(j, _)| j)
        };
        let (name, consumed) = if let Some(braced) = after.strip_prefix('{') {
            match braced.find('}') {
                Some(end) if end > 0 && ident_len(&braced[..end]) == end => {
                    (&braced[..end], end + 2)
                }
                _ => ("", 0),
            }
        } else {
            let n = ident_len(after);
            (&after[..n], n)
        };
        match (name.is_empty(), lookup(name)) {
            (false, Some(v)) => out.push_str(&v),
            _ => {
                out.push('$');
                out.push_str(&after[..consumed]);
            }
        }
        rest = &after[consumed..];
    }
    out.push_str(rest);
    out
}

#[cfg(not(any(
    target_os = "ios",
    target_os = "tvos",
    target_os = "watchos",
    target_os = "visionos",
    target_family = "wasm"
)))]
mod process {
    use super::{expand_env, find_program, framing, Error, Result, Session};
    #[cfg(windows)]
    use ganymede_kernel_host::process::job;
    use std::path::Path;
    use std::process::Stdio;
    use std::sync::Arc;
    use tokio::sync::{mpsc, oneshot};

    pub const SUPPORTED: bool = true;

    pub struct Running {
        pub to_server: mpsc::UnboundedSender<String>,
        kill: oneshot::Sender<()>,
    }

    impl Running {
        pub fn kill(self) {
            let _ = self.kill.send(());
        }
    }

    pub fn start(session: &Arc<Session>, generation: u64, cwd: &Path) -> Result<Running> {
        let spec = &session.spec;
        let spawn_err = |e: String| Error::Spawn(session.name.clone(), e);
        let (prog, args) = spec
            .argv
            .split_first()
            .ok_or_else(|| spawn_err("empty argv".into()))?;
        // npm installs servers on Windows as `.cmd` shims, which
        // `CreateProcess` doesn't find by bare name; look them up through
        // `PATHEXT`, as `jupyter-lsp`'s `shutil.which` does.
        let program = if cfg!(windows) {
            find_program(prog, std::env::var_os("PATH"), std::env::var_os("PATHEXT"))
                .map(|p| p.into_os_string())
                .unwrap_or_else(|| prog.into())
        } else {
            prog.into()
        };
        let mut cmd = tokio::process::Command::new(program);
        // Its own process group (a job object on Windows), so stopping it
        // also stops what it started (`typescript-language-server` runs
        // `tsserver`; npm shims wrap the real server in a shell). Started
        // suspended on Windows so it can't start a child before it is in
        // its job; `job::adopt` resumes it.
        #[cfg(unix)]
        cmd.process_group(0);
        #[cfg(windows)]
        cmd.creation_flags(job::CREATE_SUSPENDED);
        cmd.args(args)
            .current_dir(cwd)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::inherit())
            .kill_on_drop(true);
        for (k, v) in &spec.env {
            cmd.env(k, expand_env(v, |name| std::env::var(name).ok()));
        }
        let mut child = cmd.spawn().map_err(|e| spawn_err(e.to_string()))?;
        #[cfg(windows)]
        let job = job::adopt(&child).map_err(|e| {
            let _ = child.start_kill();
            spawn_err(format!("resuming the server: {e}"))
        })?;
        let mut stdin = child.stdin.take().expect("piped stdin");
        let stdout = child.stdout.take().expect("piped stdout");
        let (to_server, mut from_clients) = mpsc::unbounded_channel::<String>();
        let (kill, killed) = oneshot::channel::<()>();

        tokio::spawn(async move {
            while let Some(msg) = from_clients.recv().await {
                if let Err(e) = framing::write_message(&mut stdin, &msg).await {
                    tracing::debug!("language server stdin closed: {e}");
                    break;
                }
            }
        });
        let reader_session = session.clone();
        tokio::spawn(async move {
            let mut r = tokio::io::BufReader::new(stdout);
            loop {
                match framing::read_message(&mut r).await {
                    Ok(Some(msg)) => reader_session.server_message(generation, msg).await,
                    Ok(None) => break,
                    Err(e) => {
                        tracing::warn!(server = %reader_session.name, "bad message from language server: {e}");
                        break;
                    }
                }
            }
            reader_session.ended(generation);
        });
        let name = session.name.clone();
        let pid = child.id();
        session.processes.send_modify(|n| *n += 1);
        let counted = session.clone();
        tokio::spawn(async move {
            tokio::select! {
                _ = killed => {
                    // Windows has no SIGTERM: end the whole job now.
                    #[cfg(windows)]
                    if let Some(job) = &job {
                        let _ = job.terminate();
                    }
                    // SIGTERM to the group, a moment to exit, then SIGKILL.
                    signal_group(pid, Signal::Term);
                    let grace = std::time::Duration::from_secs(2);
                    if tokio::time::timeout(grace, child.wait()).await.is_err() {
                        let _ = child.kill().await;
                    }
                }
                status = child.wait() => {
                    tracing::debug!(server = %name, ?status, "language server exited");
                }
            }
            // Whatever is left in its group (or job) goes too, as kernels'
            // does.
            signal_group(pid, Signal::Kill);
            #[cfg(windows)]
            if let Some(job) = job {
                let _ = job.terminate();
            }
            counted.processes.send_modify(|n| *n -= 1);
        });
        Ok(Running { to_server, kill })
    }
    enum Signal {
        Term,
        Kill,
    }

    /// Signals the server's process group (unix; a no-op elsewhere: on
    /// Windows its job is terminated instead).
    #[allow(unused_variables)]
    fn signal_group(pid: Option<u32>, signal: Signal) {
        #[cfg(unix)]
        if let Some(pid) = pid.and_then(|p| i32::try_from(p).ok()) {
            let sig = match signal {
                Signal::Term => libc::SIGTERM,
                Signal::Kill => libc::SIGKILL,
            };
            // SAFETY: `kill` takes no pointers. The group is the server's
            // own (`process_group(0)`); a group id is not reused while it
            // has members, and with none left this finds nothing.
            unsafe {
                libc::kill(-pid, sig);
            }
        }
    }
}

#[cfg(any(
    target_os = "ios",
    target_os = "tvos",
    target_os = "watchos",
    target_os = "visionos",
    target_family = "wasm"
))]
mod process {
    use super::{Error, Result, Session};
    use std::path::Path;
    use std::sync::Arc;
    use tokio::sync::mpsc;

    pub const SUPPORTED: bool = false;

    pub struct Running {
        pub to_server: mpsc::UnboundedSender<String>,
    }

    impl Running {
        pub fn kill(self) {}
    }

    pub fn start(_: &Arc<Session>, _: u64, _: &Path) -> Result<Running> {
        Err(Error::Unsupported)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn file_uris_are_encoded() {
        assert_eq!(file_uri_str("/srv/nb"), "file:///srv/nb");
        assert_eq!(
            file_uri_str("/Users/u/Library/Mobile Documents/a#b?c%d/é"),
            "file:///Users/u/Library/Mobile%20Documents/a%23b%3Fc%25d/%C3%A9"
        );
        assert_eq!(file_uri_str(r"C:\Users\u\nb"), "file:///C:/Users/u/nb");
        assert_eq!(file_uri_str(r"\\?\C:\Users\u"), "file:///C:/Users/u");
        assert_eq!(
            file_uri_str(r"\\?\UNC\server\share\nb"),
            "file://server/share/nb"
        );
    }

    #[test]
    fn program_lookup_tries_pathext() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("pyright-langserver.CMD"), "").unwrap();
        std::fs::write(dir.path().join("plain"), "").unwrap();
        let path = std::env::join_paths([Path::new("/nonexistent"), dir.path()]).unwrap();
        let exts = Some(std::ffi::OsString::from(".COM;.EXE;.BAT;.CMD"));
        assert_eq!(
            find_program("pyright-langserver", Some(path.clone()), exts.clone()),
            Some(dir.path().join("pyright-langserver.CMD"))
        );
        // A name with an extension or a directory is used as given.
        assert_eq!(
            find_program("plain.exe", Some(path.clone()), exts.clone()),
            None
        );
        assert_eq!(find_program("./x", Some(path.clone()), exts.clone()), None);
        assert_eq!(find_program("missing", Some(path), exts), None);
    }

    #[test]
    fn env_expansion_is_safe_substitute() {
        let env = |n: &str| match n {
            "HOME" => Some("/home/u".to_string()),
            "A_1" => Some("x".to_string()),
            _ => None,
        };
        assert_eq!(expand_env("$HOME/bin", env), "/home/u/bin");
        assert_eq!(expand_env("${HOME}x:${A_1}", env), "/home/ux:x");
        assert_eq!(
            expand_env("$$HOME $NOPE ${NOPE} $ ${", env),
            "$HOME $NOPE ${NOPE} $ ${"
        );
        assert_eq!(expand_env("plain", env), "plain");
    }

    #[test]
    fn spec_from_json_and_censored() {
        let spec: LanguageServerSpec = serde_json::from_value(json!({
            "argv": ["/opt/ls", "--stdio"],
            "languages": ["python"],
            "env": {"SECRET": "1"},
            "debug_argv": ["/opt/ls", "-v"],
            "urls": {"home": "https://example.org"},
        }))
        .unwrap();
        assert!(spec.requires_documents_on_disk);
        assert_eq!(spec.extra["urls"]["home"], "https://example.org");
        let c = spec.censored();
        assert_eq!(c["argv"], json!([""]));
        assert_eq!(c["debug_argv"], json!([""]));
        assert_eq!(c["env"], json!({}));
        assert_eq!(c["version"], 2);
        assert_eq!(c["languages"], json!(["python"]));
        assert_eq!(c["urls"]["home"], "https://example.org");
        assert_eq!(c["requires_documents_on_disk"], true);
    }

    #[test]
    fn status_lists_configured_servers() {
        let mut servers = BTreeMap::new();
        servers.insert(
            "on".to_string(),
            LanguageServerSpec {
                argv: vec!["ls".into()],
                languages: vec!["r".into()],
                ..Default::default()
            },
        );
        servers.insert("off".to_string(), LanguageServerSpec::default());
        let m = LspManager::new(LspConfig {
            servers,
            root_dir: "/srv/nb".into(),
        });
        let s = m.status();
        assert_eq!(s["version"], 2);
        assert_eq!(s["sessions"].as_object().unwrap().len(), 1);
        assert_eq!(s["sessions"]["on"]["status"], "not_started");
        assert_eq!(s["sessions"]["on"]["handler_count"], 0);
        assert_eq!(s["sessions"]["on"]["last_server_message_at"], Value::Null);
        assert_eq!(s["specs"]["on"]["languages"], json!(["r"]));
        assert!(matches!(m.connect("off"), Err(Error::NotFound(_))));
        assert_eq!(
            virtual_documents_uri(Path::new("/srv/nb")),
            "file:///srv/nb/.virtual_documents"
        );
    }
}

#[cfg(all(test, unix))]
mod set_servers_tests {
    use super::*;

    fn cat(languages: &[&str]) -> LanguageServerSpec {
        LanguageServerSpec {
            argv: vec!["cat".into()],
            languages: languages.iter().map(|l| l.to_string()).collect(),
            ..Default::default()
        }
    }

    fn named(specs: &[(&str, LanguageServerSpec)]) -> BTreeMap<String, LanguageServerSpec> {
        specs
            .iter()
            .map(|(n, s)| (n.to_string(), s.clone()))
            .collect()
    }

    /// What `c` is sent next; `None` once its server is stopped.
    async fn next(c: &mut LspClient) -> Option<Arc<str>> {
        tokio::time::timeout(std::time::Duration::from_secs(10), c.recv())
            .await
            .expect("an answer or the end")
    }

    #[tokio::test]
    async fn only_the_changed_and_the_gone_are_stopped() {
        let root = tempfile::tempdir().unwrap();
        let py = cat(&["python"]);
        let m = LspManager::new(LspConfig {
            servers: named(&[
                ("same", py.clone()),
                ("changed", py.clone()),
                ("gone", py.clone()),
            ]),
            root_dir: root.path().into(),
        });
        let mut same = m.connect("same").unwrap();
        let mut changed = m.connect("changed").unwrap();
        let mut gone = m.connect("gone").unwrap();
        let ended = gone.session.clone();

        m.set_servers(named(&[
            ("same", py.clone()),
            ("changed", cat(&["r"])),
            ("new", py.clone()),
            ("off", LanguageServerSpec::default()),
        ]));

        assert!(next(&mut changed).await.is_none());
        assert!(next(&mut gone).await.is_none());
        same.send(r#"{"method":"still"}"#.into()).await;
        assert!(next(&mut same).await.unwrap().contains("still"));
        let waited = ended.processes.subscribe();
        let reaped = async { waited.clone().wait_for(|n| *n == 0).await.map(|_| ()) };
        tokio::time::timeout(std::time::Duration::from_secs(10), reaped)
            .await
            .expect("the process ends")
            .unwrap();

        let s = m.status();
        let names: Vec<&String> = s["sessions"].as_object().unwrap().keys().collect();
        assert_eq!(names, ["changed", "new", "same"]);
        assert_eq!(s["sessions"]["same"]["status"], "started");
        assert_eq!(s["sessions"]["changed"]["status"], "not_started");
        assert_eq!(s["specs"]["changed"]["languages"], json!(["r"]));
        assert!(matches!(m.connect("gone"), Err(Error::NotFound(_))));

        let mut new = m.connect("new").unwrap();
        new.send(r#"{"method":"hello"}"#.into()).await;
        assert!(next(&mut new).await.unwrap().contains("hello"));

        // A client of a server that was stopped leaves its successor alone.
        let _again = m.connect("changed").unwrap();
        drop(changed);
        assert_eq!(m.status()["sessions"]["changed"]["status"], "started");

        m.set_servers(BTreeMap::new());
        assert!(m.is_empty());
        assert!(next(&mut same).await.is_none());
    }
}

#[cfg(test)]
mod iso_tests {
    use super::*;

    /// Fixed instants, so the format is pinned independent of the clock. The
    /// expected strings are what chrono's formatting gave before the port.
    #[test]
    fn format_is_pinned() {
        // 2026-01-02T03:04:05Z
        let at = |nanos: i32| jiff::Timestamp::new(1_767_323_045, nanos).unwrap();
        for (nanos, want) in [
            (0, "2026-01-02T03:04:05.000000+00:00"),
            (123000000, "2026-01-02T03:04:05.123000+00:00"),
            (123456000, "2026-01-02T03:04:05.123456+00:00"),
            (123456789, "2026-01-02T03:04:05.123456+00:00"),
            (1000, "2026-01-02T03:04:05.000001+00:00"),
            (100, "2026-01-02T03:04:05.000000+00:00"),
            (999999999, "2026-01-02T03:04:05.999999+00:00"),
        ] {
            assert_eq!(iso_micros_offset(at(nanos)), want, "nanos {nanos}");
        }
    }
}

#[cfg(all(test, unix))]
mod watch_tests {
    use super::*;
    use std::time::Duration;

    /// A session of a server running `argv`, with one client, its handshake
    /// done if `ready`, and registered for every file.
    fn session(argv: &[&str], ready: bool) -> (LspManager, LspClient, tempfile::TempDir) {
        let root = tempfile::tempdir().unwrap();
        let spec = LanguageServerSpec {
            argv: argv.iter().map(|s| s.to_string()).collect(),
            ..Default::default()
        };
        let manager = LspManager::new(LspConfig {
            servers: BTreeMap::from([("s".to_string(), spec)]),
            root_dir: root.path().into(),
        });
        let client = manager.connect("s").unwrap();
        {
            let mut st = client.session.state.lock().unwrap();
            let params = json!({"rootUri": file_uri(root.path())});
            let initialize = json!({"id": 1, "method": "initialize", "params": params});
            let ours = st.router.client_message(client.id, initialize.to_string());
            let ours: Value = serde_json::from_str(&ours.unwrap()).unwrap();
            if ready {
                let answer = json!({"id": ours["id"], "result": {}}).to_string();
                st.router.server_message(&answer, &[client.id]);
            }
            let register = json!({"id": 9, "method": "client/registerCapability", "params":
                {"registrations": [{"id": "w", "method": watch::METHOD,
                    "registerOptions": {"watchers": [{"globPattern": "**"}]}}]}});
            st.router
                .server_message(&register.to_string(), &[client.id]);
            st.router.take_outbox();
        }
        (manager, client, root)
    }

    fn change(name: &str) -> watch::Change {
        watch::Change {
            uri: name.into(),
            kind: watch::ChangeType::Changed,
            or: None,
            relative: vec![name.into()],
            absolute: vec![],
        }
    }

    /// The next thing `cat` sends back of what it was told.
    async fn heard(c: &mut LspClient) -> String {
        let message = tokio::time::timeout(Duration::from_secs(10), c.recv()).await;
        message.unwrap().unwrap().to_string()
    }

    #[cfg(any(target_os = "linux", target_os = "macos"))]
    #[tokio::test]
    async fn changes_go_to_the_process_watched_for_once_it_is_ready() {
        let (_m, mut c, _root) = session(&["cat"], true);
        c.session
            .files_changed(c.generation + 1, &[change("stale")]);
        c.session.files_changed(c.generation, &[change("fresh")]);
        let got = heard(&mut c).await;
        assert!(got.contains("fresh"), "{got}");

        let (_m, mut c, _root) = session(&["cat"], false);
        c.session.files_changed(c.generation, &[change("early")]);
        c.send(r#"{"method":"ping"}"#.into()).await;
        let got = heard(&mut c).await;
        assert!(got.contains("ping"), "{got}");
    }

    /// Waits for a watcher's thread to end.
    async fn ended(alive: impl Fn() -> bool) {
        let deadline = std::time::Instant::now() + Duration::from_secs(10);
        while alive() {
            assert!(std::time::Instant::now() < deadline, "still watching");
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    }

    /// Starts `c`'s session watching its root, and says how to see it end.
    fn watching(c: &LspClient, root: &std::path::Path) -> impl Fn() -> bool {
        let mut st = c.session.state.lock().unwrap();
        st.watch(&c.session, vec![file_uri(root)]);
        st.watching.as_ref().expect("a watcher").alive()
    }

    #[cfg(any(target_os = "linux", target_os = "macos"))]
    #[tokio::test]
    async fn no_process_has_no_watcher() {
        let (m, c, root) = session(&["cat"], true);
        m.shutdown_all();
        let watching = {
            let mut st = c.session.state.lock().unwrap();
            st.watch(&c.session, vec![file_uri(root.path())]);
            st.watching.is_some()
        };
        // Asserted unlocked: dropping the client locks too.
        assert!(!watching);
    }

    #[cfg(any(target_os = "linux", target_os = "macos"))]
    #[tokio::test]
    async fn the_watcher_ends_with_the_process_and_the_last_client() {
        // Stopped, then started again.
        let (m, c, root) = session(&["cat"], true);
        let alive = watching(&c, root.path());
        assert!(alive());
        m.shutdown_all();
        ended(alive).await;
        let again = m.connect("s").unwrap();
        assert!(again.session.state.lock().unwrap().watching.is_none());

        // The last client leaves.
        let alive = watching(&again, root.path());
        drop(again);
        ended(alive).await;

        // The process exits by itself.
        let (_m, c, root) = session(&["sh", "-c", "read line"], true);
        let alive = watching(&c, root.path());
        c.send("{}".into()).await;
        ended(alive).await;
    }
}
