//! JSON-RPC ids between many clients and one shared server (#269).
//!
//! Every `jupyterlab-lsp` client numbers its requests from its own
//! counter, so two tabs on one server send requests with the same id. The
//! relay gives each client request an id of its own on the way to the
//! server, and sends the response back to that client alone, with the
//! client's id restored. A request from the server (`workspace/configuration`,
//! `client/registerCapability`) goes to one client, whose answer is the
//! one the server gets. Notifications go to every client, as before.
//!
//! The server is initialized once, however many clients say they are the
//! first. The first `initialize` goes to it, and one that arrives before it
//! is answered is held. When the server's success answer comes, the relay
//! sends `initialized` itself, then answers the client that asked and those
//! held; from then on an `initialize` is answered here with the server's one
//! result, under the client's own id. Every client's own `initialized` is
//! dropped. A server can't take a second handshake: ruff exits if anything
//! but `initialized` follows its answer, and refuses another `initialize`
//! once it runs. Nor can the handshake wait on a client, which may leave or
//! go silent. An error answer goes to the client that asked and isn't kept,
//! and the next held `initialize` is sent.
//!
//! The answer to `initialize` also says which position encoding the server
//! chose, which the relay's document copy counts in (see `documents.rs`).
//!
//! Items in an answer that a later request resolves (completion items,
//! code actions, ...) are marked with the document their request named,
//! and the mark is taken off again when the client resolves one, so the
//! relay knows which document the resolve is about (#339). The mark
//! wraps the item's `data` as `{"ganymede.doc": <n>, "data": <the
//! server's data>}`, where `n` numbers the document in this router, to
//! keep large completion lists small. A resolve's answer is marked too,
//! so a resolved item resolved again keeps its document.
//!
//! Workspace folders are shared too (#1538). The server hears of a folder
//! when the first client adds it, and of its removal when the last client
//! that added it removes it or leaves. The server's
//! `workspace/workspaceFolders` is answered here with every folder held,
//! since no one client knows them all. Folders a client names in
//! `initialize` count as added by it, and the forwarded `initialize` says
//! the client takes folders, whichever client sent it: the server's one
//! handshake serves clients that add them later.
//!
//! The server is also told that its client watches files for it (#1547),
//! where the platform can. A server's registration for
//! `workspace/didChangeWatchedFiles` is the relay's: it is answered here and
//! kept, and `watch.rs` watches the folders held while there is one.

use crate::documents::{self, Encoding};
use crate::watch;
use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet, HashMap, VecDeque};
use std::sync::Arc;

/// The key, in an item's `data`, of the router's number for the document
/// the request that returned the item named.
const ITEM_DOC: &str = "ganymede.doc";

/// The notification by which workspace folders come and go.
pub(crate) const FOLDERS_CHANGED: &str = "workspace/didChangeWorkspaceFolders";

/// A workspace folder the server has, under the URI and name it was told,
/// and the clients that added it.
struct Folder {
    uri: String,
    name: String,
    clients: BTreeSet<u64>,
}

impl Folder {
    fn json(&self) -> Value {
        json!({"uri": self.uri, "name": self.name})
    }
}

/// How to mark the answer to a request: its items, or (for a resolve) the
/// one item it returns, with document number `doc`.
#[derive(Clone, Copy)]
struct Mark {
    doc: u64,
    one: bool,
}

/// Where a message from the server goes.
#[derive(Debug, PartialEq)]
pub enum Route {
    /// Every client: a notification, or a message the relay can't read.
    All,
    /// One client.
    To(u64, Arc<str>),
    /// No client: the answer to a request whose client has left.
    Nowhere,
}

/// A message the relay sends of its own, besides the one in hand, in the
/// order to send them (see [`Router::take_outbox`]).
#[derive(Debug, PartialEq)]
pub enum Out {
    Server(String),
    /// A change of the server's workspace folders, around which the open
    /// documents are reopened (see `Documents::reopening`).
    Folders(String),
    Client(u64, Arc<str>),
    /// What to watch from now on: these folders, by URI, or nothing.
    Watch(Vec<String>),
}

/// Where the server's one handshake is.
#[derive(Default)]
enum Handshake {
    #[default]
    NotAsked,
    /// The `initialize` with the relay's id `ours` isn't answered yet.
    Asked { ours: u64 },
    /// The server answered, and was sent `initialized`.
    Done { result: Value },
}

/// An `initialize` waiting for the handshake under way.
struct Held {
    client: u64,
    id: Value,
    request: Value,
}

#[derive(Default)]
pub struct Router {
    next: u64,
    /// The relay's id for a client request, to the client, its own id,
    /// and for a request whose answer holds items to resolve, how to mark
    /// them.
    pending: HashMap<u64, (u64, Value, Option<Mark>)>,
    /// Documents that marked items name, by number, and the numbers by
    /// document. Kept when the server restarts (see [`Router::restart`]),
    /// so they last as long as the session: one short entry per document
    /// ever completed on, which the notebooks a person opens bound.
    documents: Vec<String>,
    numbers: HashMap<String, u64>,
    /// A server request's id (as JSON text), to the client asked and the
    /// request, so it can be asked of another client if that one leaves.
    asked: HashMap<String, (u64, Arc<str>)>,
    handshake: Handshake,
    held: VecDeque<Held>,
    outbox: Vec<Out>,
    /// The workspace folders, by URI as two spellings compare equal.
    folders: BTreeMap<String, Folder>,
    /// Changes of folders to send once the handshake under way ends:
    /// nothing may come between `initialize` and `initialized`.
    deferred: Vec<String>,
    /// The position encoding the server chose.
    encoding: Encoding,
    /// The file changes the server asked to hear of. Shared with whoever
    /// matches against them, away from the router.
    watched: Arc<watch::Registrations>,
}

impl Router {
    /// A message from `client`, rewritten for the server; `None` when it
    /// goes nowhere (an answer to a server request asked of another
    /// client, a cancel for a request already answered), waits for the
    /// handshake, or is replaced (a change of folders). What else to send
    /// is in [`Router::take_outbox`].
    pub fn client_message(&mut self, client: u64, message: String) -> Option<String> {
        let Ok(mut v) = serde_json::from_str::<Value>(&message) else {
            return Some(message);
        };
        let Some(obj) = v.as_object_mut() else {
            return Some(message);
        };
        let method = obj.get("method").and_then(Value::as_str).map(str::to_owned);
        match (obj.get("id").filter(|id| !id.is_null()).cloned(), method) {
            (Some(id), Some(method)) if method == "initialize" => self.initialize(client, id, v),
            // A request: give it the relay's own id.
            (Some(id), Some(method)) => {
                self.next += 1;
                let params = obj.get_mut("params");
                let mark = if documents::returns_items(&method) {
                    let uri = params
                        .and_then(|p| p.get("textDocument")?.get("uri")?.as_str())
                        .map(str::to_owned);
                    uri.map(|uri| Mark {
                        doc: self.number(uri),
                        one: false,
                    })
                } else if documents::resolves_item(&method) {
                    params.and_then(unmark).map(|doc| Mark { doc, one: true })
                } else {
                    None
                };
                self.pending.insert(self.next, (client, id, mark));
                obj.insert("id".into(), self.next.into());
                Some(v.to_string())
            }
            // An answer to a server request: only from the client asked.
            (Some(id), None) => {
                let key = id.to_string();
                match self.asked.get(&key) {
                    Some((asked, _)) if *asked == client => {
                        self.asked.remove(&key);
                        Some(message)
                    }
                    _ => None,
                }
            }
            // The relay sends the server its own.
            (None, Some(m)) if m == "initialized" => None,
            (None, Some(m)) if m == FOLDERS_CHANGED => {
                match self.change_folders(client, v.get("params")) {
                    Some(()) => None,
                    // Not a change the relay can read: the server's to judge.
                    None => Some(message),
                }
            }
            (None, Some(m)) if m == "$/cancelRequest" => {
                let theirs = obj.get("params").and_then(|p| p.get("id")).cloned()?;
                let held = self
                    .held
                    .iter()
                    .position(|h| h.client == client && h.id == theirs);
                if held.and_then(|i| self.held.remove(i)).is_some() {
                    let error = json!({"code": -32800, "message": "Request cancelled"});
                    let answer = json!({"jsonrpc": "2.0", "id": theirs, "error": error});
                    self.outbox
                        .push(Out::Client(client, answer.to_string().into()));
                    return None;
                }
                let ours = self
                    .pending
                    .iter()
                    .find(|(_, (c, id, _))| *c == client && *id == theirs)
                    .map(|(ours, _)| *ours)?;
                v["params"]["id"] = ours.into();
                Some(v.to_string())
            }
            _ => Some(message),
        }
    }

    /// What the relay has to send of its own since this was last asked:
    /// queue these, in order, before letting go of the router.
    pub fn take_outbox(&mut self) -> Vec<Out> {
        std::mem::take(&mut self.outbox)
    }

    /// A client's change of folders: the server is told of those this
    /// client is the first to add or the last to remove. `None`, with
    /// nothing changed, when `params` isn't such a change.
    fn change_folders(&mut self, client: u64, params: Option<&Value>) -> Option<()> {
        let event = params?.get("event")?;
        let removed = folders_in(event.get("removed")?)?;
        let added = folders_in(event.get("added")?)?;
        let (new, gone) = self.count_folders(client, &removed, &added);
        self.tell_folders(new, gone);
        Some(())
    }

    /// Records what `client` removed and added, and returns the folders
    /// that are new to the server and those no client holds any more.
    fn count_folders(
        &mut self,
        client: u64,
        removed: &[(&str, &str)],
        added: &[(&str, &str)],
    ) -> (Vec<Value>, Vec<Value>) {
        let mut left = BTreeSet::new();
        for (uri, _) in removed {
            let key = documents::comparable(uri);
            if let Some(folder) = self.folders.get_mut(&key) {
                if folder.clients.remove(&client) && folder.clients.is_empty() {
                    left.insert(key);
                }
            }
        }
        // Before the emptied ones go, so one removed and added back at
        // once stays as the server has it.
        let mut new = Vec::new();
        for (uri, name) in added {
            let folder = self
                .folders
                .entry(documents::comparable(uri))
                .or_insert_with(|| {
                    let folder = Folder {
                        uri: uri.to_string(),
                        name: name.to_string(),
                        clients: BTreeSet::new(),
                    };
                    new.push(folder.json());
                    folder
                });
            folder.clients.insert(client);
        }
        let mut gone = Vec::new();
        for key in left {
            if self.folders.get(&key).is_some_and(|f| f.clients.is_empty()) {
                gone.extend(self.folders.remove(&key).map(|folder| folder.json()));
            }
        }
        (new, gone)
    }

    /// Queues the server's change of folders, when there is one.
    fn tell_folders(&mut self, added: Vec<Value>, removed: Vec<Value>) {
        if added.is_empty() && removed.is_empty() {
            return;
        }
        if !self.watched.is_empty() {
            self.watch_folders();
        }
        let message = json!({"jsonrpc": "2.0", "method": FOLDERS_CHANGED,
            "params": {"event": {"added": added, "removed": removed}}})
        .to_string();
        if matches!(self.handshake, Handshake::Asked { .. }) {
            self.deferred.push(message);
        } else {
            self.outbox.push(Out::Folders(message));
        }
    }

    /// Queues what is to be watched now.
    fn watch_folders(&mut self) {
        let folders = if self.watched.is_empty() {
            Vec::new()
        } else {
            self.folders.values().map(|f| f.uri.clone()).collect()
        };
        self.outbox.push(Out::Watch(folders));
    }

    /// What the server asked to hear of, once its handshake is done.
    pub(crate) fn registrations(&self) -> Option<Arc<watch::Registrations>> {
        matches!(self.handshake, Handshake::Done { .. }).then(|| self.watched.clone())
    }

    /// A server's `client/registerCapability` or `unregisterCapability`,
    /// with its list under `key`. Takes what is for watched files, and
    /// leaves the rest in `message` for a client. `false` when nothing is
    /// left, and the server is answered; a message with nothing for watched
    /// files is left as it is.
    fn take_watched(&mut self, id: &Value, message: &mut Value, key: &str) -> bool {
        let Some(list) = message
            .get_mut("params")
            .and_then(|p| p.get_mut(key))
            .and_then(Value::as_array_mut)
        else {
            return true;
        };
        let (ours, rest): (Vec<Value>, Vec<Value>) = std::mem::take(list)
            .into_iter()
            .partition(|r| r.get("method").and_then(Value::as_str) == Some(watch::METHOD));
        let left = !rest.is_empty() || ours.is_empty();
        *list = rest;
        if !ours.is_empty() {
            let watched = Arc::make_mut(&mut self.watched);
            for registration in &ours {
                if key == "registrations" {
                    watched.register(registration);
                } else if let Some(id) = registration.get("id").and_then(Value::as_str) {
                    watched.unregister(id);
                }
            }
            // Each time, so a watcher that couldn't be made is tried again.
            self.watch_folders();
        }
        if !left {
            let answer = json!({"jsonrpc": "2.0", "id": id, "result": null});
            self.outbox.push(Out::Server(answer.to_string()));
        }
        left
    }

    /// `client` left: the server hears of the folders no other client
    /// added. Apart from [`Router::disconnect`], since the caller has to
    /// hold the documents for it.
    pub fn leave_folders(&mut self, client: u64) {
        let mut gone = Vec::new();
        self.folders.retain(|_, folder| {
            let last = folder.clients.remove(&client) && folder.clients.is_empty();
            if last {
                gone.push(folder.json());
            }
            !last
        });
        self.tell_folders(Vec::new(), gone);
    }

    /// A client's `initialize`: for the server, held, or answered.
    fn initialize(&mut self, client: u64, id: Value, request: Value) -> Option<String> {
        match &self.handshake {
            Handshake::NotAsked => Some(self.ask(client, id, request)),
            Handshake::Asked { .. } => {
                self.held.push_back(Held {
                    client,
                    id,
                    request,
                });
                None
            }
            Handshake::Done { result } => {
                self.outbox.push(Out::Client(client, answer(&id, result)));
                self.initialize_folders(client, &request);
                None
            }
        }
    }

    /// The folders a later client named in its `initialize`, which is
    /// answered here: added as by a change.
    fn initialize_folders(&mut self, client: u64, request: &Value) {
        if let Some(added) = named_folders(request) {
            let (new, _) = self.count_folders(client, &[], &added);
            self.tell_folders(new, Vec::new());
        }
    }

    /// `request`, an `initialize`, rewritten to start the handshake.
    fn ask(&mut self, client: u64, id: Value, mut request: Value) -> String {
        self.next += 1;
        self.pending.insert(self.next, (client, id, None));
        self.handshake = Handshake::Asked { ours: self.next };
        // The server reads these from the request itself.
        if let Some(added) = named_folders(&request) {
            self.count_folders(client, &[], &added);
        }
        declare_capabilities(&mut request);
        if let Some(request) = request.as_object_mut() {
            request.insert("id".into(), self.next.into());
        }
        request.to_string()
    }

    /// The server answered the `initialize` it was sent. The client that
    /// sent it gets the answer as any response, after what is queued here.
    fn handshake_answered(&mut self, result: Option<Value>) {
        let Some(result) = result else {
            // Not kept: the next one held has its turn.
            self.handshake = Handshake::NotAsked;
            // The server took none of the folders.
            self.folders.clear();
            self.deferred.clear();
            if let Some(held) = self.held.pop_front() {
                let request = self.ask(held.client, held.id, held.request);
                self.outbox.push(Out::Server(request));
            }
            return;
        };
        let chosen = result
            .get("capabilities")
            .and_then(|c| c.get("positionEncoding"))
            .and_then(Value::as_str);
        self.encoding = Encoding::from_lsp(chosen);
        // Ahead of every answer, so no request comes before it.
        self.outbox.push(Out::Server(initialized()));
        self.outbox
            .extend(self.deferred.drain(..).map(Out::Folders));
        let held: Vec<Held> = self.held.drain(..).collect();
        self.handshake = Handshake::Done {
            result: result.clone(),
        };
        for held in held {
            self.outbox
                .push(Out::Client(held.client, answer(&held.id, &result)));
            self.initialize_folders(held.client, &held.request);
        }
    }

    /// Where a message from the server goes. `clients` are the clients
    /// connected now, in the order to ask them.
    pub fn server_message(&mut self, message: &str, clients: &[u64]) -> Route {
        let Ok(mut v) = serde_json::from_str::<Value>(message) else {
            return Route::All;
        };
        let Some(obj) = v.as_object_mut() else {
            return Route::All;
        };
        let id = obj.get("id").filter(|id| !id.is_null()).cloned();
        match (id, obj.contains_key("method")) {
            (Some(id), true)
                if obj.get("method").and_then(Value::as_str)
                    == Some("workspace/workspaceFolders") =>
            {
                let folders: Vec<Value> = self.folders.values().map(Folder::json).collect();
                let result = (!folders.is_empty()).then_some(folders);
                let answer = json!({"jsonrpc": "2.0", "id": id, "result": result});
                self.outbox.push(Out::Server(answer.to_string()));
                Route::Nowhere
            }
            // A request from the server: ask one client.
            (Some(id), true) => {
                // The misspelling is the LSP's.
                let key = match obj.get("method").and_then(Value::as_str) {
                    Some("client/registerCapability") if watch::SUPPORTED => Some("registrations"),
                    Some("client/unregisterCapability") if watch::SUPPORTED => {
                        Some("unregisterations")
                    }
                    _ => None,
                };
                let message: Arc<str> = match key {
                    Some(key) => {
                        if !self.take_watched(&id, &mut v, key) {
                            return Route::Nowhere;
                        }
                        v.to_string().into()
                    }
                    None => message.into(),
                };
                let Some(&client) = clients.first() else {
                    return Route::Nowhere;
                };
                self.asked.insert(id.to_string(), (client, message.clone()));
                Route::To(client, message)
            }
            // A response: to the client whose request it answers.
            (Some(id), false) => {
                let ours = id.as_u64();
                if matches!(self.handshake, Handshake::Asked { ours: asked } if ours == Some(asked))
                {
                    let result = obj.get("result").filter(|r| !r.is_null()).cloned();
                    self.handshake_answered(result);
                }
                let Some((client, theirs, mark)) = ours.and_then(|ours| self.pending.remove(&ours))
                else {
                    return Route::Nowhere;
                };
                obj.insert("id".into(), theirs);
                if let (Some(m), Some(result)) = (mark, obj.get_mut("result")) {
                    if m.one {
                        if let Some(item) = result.as_object_mut() {
                            mark_item(item, m.doc);
                        }
                    } else {
                        mark_items(result, m.doc);
                    }
                }
                Route::To(client, v.to_string().into())
            }
            _ => Route::All,
        }
    }

    /// The document a resolve request's item was returned for, from the
    /// mark this router put on it; `None` for any other message.
    pub(crate) fn item_document(&self, message: &Value) -> Option<&str> {
        let method = message.get("method")?.as_str()?;
        if !documents::resolves_item(method) {
            return None;
        }
        let doc = mark_of(message.get("params")?)?;
        self.documents
            .get(usize::try_from(doc).ok()?)
            .map(String::as_str)
    }

    /// This router's number for `uri`.
    fn number(&mut self, uri: String) -> u64 {
        if let Some(&n) = self.numbers.get(&uri) {
            return n;
        }
        let n = self.documents.len() as u64;
        self.documents.push(uri.clone());
        self.numbers.insert(uri, n);
        n
    }

    /// A new server process: forget the old one's requests, folders and
    /// encoding, but keep the document numbers, so an item marked before
    /// the restart that a client resolves after it still names its own
    /// document, not one numbered alike since (#356).
    pub fn restart(&mut self) {
        *self = Router {
            documents: std::mem::take(&mut self.documents),
            numbers: std::mem::take(&mut self.numbers),
            ..Router::default()
        };
    }

    /// The position encoding the server chose in its `initialize` result.
    pub(crate) fn encoding(&self) -> Encoding {
        self.encoding
    }

    /// `client` left: answers to its requests go nowhere, and what the
    /// server asked of it is asked of the next client in `remaining`. Its
    /// folders go by [`Router::leave_folders`].
    pub fn disconnect(&mut self, client: u64, remaining: &[u64]) -> Vec<(u64, Arc<str>)> {
        self.pending.retain(|_, (c, _, _)| *c != client);
        self.held.retain(|h| h.client != client);
        let Some(&next) = remaining.first() else {
            self.asked.retain(|_, (c, _)| *c != client);
            return Vec::new();
        };
        let mut resend = Vec::new();
        for (asked, message) in self.asked.values_mut() {
            if *asked == client {
                *asked = next;
                resend.push((next, message.clone()));
            }
        }
        resend
    }
}

/// The URI and name of each folder in `list`; `None` when it isn't a
/// list of folders.
fn folders_in(list: &Value) -> Option<Vec<(&str, &str)>> {
    list.as_array()?
        .iter()
        .map(|f| Some((f.get("uri")?.as_str()?, f.get("name")?.as_str()?)))
        .collect()
}

/// The folders an `initialize` request names.
fn named_folders(request: &Value) -> Option<Vec<(&str, &str)>> {
    folders_in(request.get("params")?.get("workspaceFolders")?)
}

/// Has an `initialize` request say its client takes workspace folders:
/// the server is initialized once, for every client, and some (JupyterLab's)
/// don't say it. Where the relay can watch files, it says the client does,
/// with whole patterns, not ones relative to a folder.
fn declare_capabilities(request: &mut Value) {
    let Some(params) = request.get_mut("params").and_then(Value::as_object_mut) else {
        return;
    };
    let capabilities = params.entry("capabilities").or_insert_with(|| json!({}));
    let Some(capabilities) = capabilities.as_object_mut() else {
        return;
    };
    let workspace = capabilities.entry("workspace").or_insert_with(|| json!({}));
    if let Some(workspace) = workspace.as_object_mut() {
        workspace.insert("workspaceFolders".into(), true.into());
        if watch::SUPPORTED {
            workspace.insert(
                "didChangeWatchedFiles".into(),
                json!({"dynamicRegistration": true, "relativePatternSupport": false}),
            );
        }
    }
}

/// The answer to a held `initialize`: the server's result.
fn answer(id: &Value, result: &Value) -> Arc<str> {
    json!({"jsonrpc": "2.0", "id": id, "result": result})
        .to_string()
        .into()
}

/// The `initialized` the relay sends the server.
fn initialized() -> String {
    json!({"jsonrpc": "2.0", "method": "initialized", "params": {}}).to_string()
}

/// Marks each item in `result` (an answer to a request that
/// [`documents::returns_items`]) with document number `doc`. Items are
/// the elements of an array result or of a completion list's `items`; a
/// `Command` (whose `command` is a string) is left as it is, since it is
/// never resolved. An item without `data` of its own takes a completion
/// list's `itemDefaults.data`, which is marked in its place: the client
/// fills it into those items, so they come back marked.
fn mark_items(result: &mut Value, doc: u64) {
    let default = result
        .get_mut("itemDefaults")
        .and_then(Value::as_object_mut)
        .filter(|d| d.contains_key("data"));
    let has_default = default.is_some();
    if let Some(d) = default {
        mark_item(d, doc);
    }
    let items = match result {
        Value::Array(items) => items,
        Value::Object(list) => match list.get_mut("items") {
            Some(Value::Array(items)) => items,
            _ => return,
        },
        _ => return,
    };
    for item in items.iter_mut().filter_map(Value::as_object_mut) {
        if item.get("command").is_some_and(Value::is_string) {
            continue;
        }
        if has_default && !item.contains_key("data") {
            continue;
        }
        mark_item(item, doc);
    }
}

/// Wraps `item`'s `data` (or none) in a mark naming document `doc`.
fn mark_item(item: &mut serde_json::Map<String, Value>, doc: u64) {
    let mut mark = serde_json::Map::new();
    mark.insert(ITEM_DOC.into(), doc.into());
    if let Some(data) = item.remove("data") {
        mark.insert("data".into(), data);
    }
    item.insert("data".into(), Value::Object(mark));
}

/// The document number in the mark on a resolve's item (`params`).
fn mark_of(params: &Value) -> Option<u64> {
    params.get("data")?.get(ITEM_DOC)?.as_u64()
}

/// Takes the mark off a resolve's item, giving the server its own `data`
/// back, and returns the document number it held. `data` the router
/// didn't mark is left as it is.
fn unmark(params: &mut Value) -> Option<u64> {
    let doc = mark_of(params)?;
    let item = params.as_object_mut()?;
    let Some(Value::Object(mut mark)) = item.remove("data") else {
        unreachable!("an object holds the mark")
    };
    if let Some(data) = mark.remove("data") {
        item.insert("data".into(), data);
    }
    Some(doc)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn to(route: Route) -> (u64, Value) {
        match route {
            Route::To(c, m) => (c, serde_json::from_str(&m).unwrap()),
            other => panic!("expected one client, got {other:?}"),
        }
    }

    fn sent(m: Option<String>) -> Value {
        serde_json::from_str(&m.expect("sent")).unwrap()
    }

    #[test]
    fn same_request_id_from_two_clients_answers_each_alone() {
        let mut r = Router::default();
        let req = json!({"jsonrpc": "2.0", "id": 5, "method": "textDocument/hover"}).to_string();
        let a = sent(r.client_message(1, req.clone()));
        let b = sent(r.client_message(2, req));
        assert_ne!(a["id"], b["id"]);

        // Answered in the other order.
        let reply =
            |id: &Value, who: &str| json!({"jsonrpc": "2.0", "id": id, "result": who}).to_string();
        let (client, m) = to(r.server_message(&reply(&b["id"], "b"), &[1, 2]));
        assert_eq!(
            (client, m["id"].clone(), m["result"].clone()),
            (2, json!(5), json!("b"))
        );
        let (client, m) = to(r.server_message(&reply(&a["id"], "a"), &[1, 2]));
        assert_eq!(
            (client, m["id"].clone(), m["result"].clone()),
            (1, json!(5), json!("a"))
        );
        // A second answer to the same request goes nowhere.
        assert_eq!(
            r.server_message(&reply(&a["id"], "a"), &[1, 2]),
            Route::Nowhere
        );
    }

    /// Items in an answer carry the document their request named, and
    /// the server gets its own `data` back when one is resolved (#339).
    #[test]
    fn items_carry_their_document_through_a_resolve() {
        let mut r = Router::default();
        let complete = json!({"id": 1, "method": "textDocument/completion",
            "params": {"textDocument": {"uri": "file:///a.ipynb"}}});
        let ours = sent(r.client_message(1, complete.to_string()));
        let answer = json!({"id": ours["id"], "result": {
            "itemDefaults": {"data": "default"},
            "items": [{"label": "x", "data": {"k": 1}}, {"label": "y"}]}});
        let (_, m) = to(r.server_message(&answer.to_string(), &[1]));
        let items = &m["result"]["items"];
        assert_eq!(
            items[0]["data"],
            json!({"ganymede.doc": 0, "data": {"k": 1}})
        );
        // An item without data inherits the marked default.
        assert_eq!(items[1].get("data"), None);
        assert_eq!(
            m["result"]["itemDefaults"]["data"],
            json!({"ganymede.doc": 0, "data": "default"})
        );
        let resolve = json!({"id": 2, "method": "completionItem/resolve", "params": items[0]});
        let ours = sent(r.client_message(1, resolve.to_string()));
        assert_eq!(ours["params"], json!({"label": "x", "data": {"k": 1}}));
        // The client fills the marked default into `y`, which then
        // resolves with the document and the server's default.
        let mut y = items[1].clone();
        y["data"] = m["result"]["itemDefaults"]["data"].clone();
        let resolve = json!({"id": 6, "method": "completionItem/resolve", "params": y});
        assert_eq!(r.item_document(&resolve), Some("file:///a.ipynb"));
        let ours = sent(r.client_message(1, resolve.to_string()));
        assert_eq!(ours["params"], json!({"label": "y", "data": "default"}));

        // A code action list: commands are left alone, and an action
        // without data gets none back.
        let actions = json!({"id": 3, "method": "textDocument/codeAction",
            "params": {"textDocument": {"uri": "file:///b.ipynb"}}});
        let ours = sent(r.client_message(1, actions.to_string()));
        let answer = json!({"id": ours["id"], "result": [
            {"title": "run", "command": "x.run"},
            {"title": "fix", "kind": "quickfix"}]});
        let (_, m) = to(r.server_message(&answer.to_string(), &[1]));
        assert_eq!(m["result"][0], json!({"title": "run", "command": "x.run"}));
        assert_eq!(m["result"][1]["data"], json!({"ganymede.doc": 1}));
        let resolve = json!({"id": 4, "method": "codeAction/resolve", "params": m["result"][1]});
        let ours = sent(r.client_message(1, resolve.to_string()));
        assert_eq!(ours["params"], json!({"title": "fix", "kind": "quickfix"}));

        // Data the relay didn't mark passes through, objects or not.
        for data in [json!({"k": 2}), json!(7), json!("s"), json!([1])] {
            let resolve =
                json!({"id": 5, "method": "codeLens/resolve", "params": {"data": data.clone()}});
            assert_eq!(r.item_document(&resolve), None);
            let ours = sent(r.client_message(1, resolve.to_string()));
            assert_eq!(ours["params"], json!({"data": data}));
        }
    }

    /// A resolve's answer keeps the item's document, so it can be
    /// resolved again; the router names it to the document table.
    #[test]
    fn a_resolved_item_keeps_its_document() {
        let mut r = Router::default();
        let complete = json!({"id": 1, "method": "textDocument/completion",
            "params": {"textDocument": {"uri": "file:///a.ipynb"}}});
        let ours = sent(r.client_message(1, complete.to_string()));
        let answer = json!({"id": ours["id"], "result": [{"label": "x", "data": 3}]});
        let (_, m) = to(r.server_message(&answer.to_string(), &[1]));
        let resolve =
            json!({"id": 2, "method": "completionItem/resolve", "params": m["result"][0]});
        assert_eq!(r.item_document(&resolve), Some("file:///a.ipynb"));
        let ours = sent(r.client_message(1, resolve.to_string()));
        assert_eq!(ours["params"], json!({"label": "x", "data": 3}));
        let answer = json!({"id": ours["id"], "result": {"label": "x", "detail": "d", "data": 3}});
        let (_, m) = to(r.server_message(&answer.to_string(), &[1]));
        assert_eq!(m["result"]["data"], json!({"ganymede.doc": 0, "data": 3}));
        let again = json!({"id": 3, "method": "completionItem/resolve", "params": m["result"]});
        assert_eq!(r.item_document(&again), Some("file:///a.ipynb"));
    }

    /// A restart forgets requests but not document numbers, so an item
    /// from before it still names its document (#356).
    #[test]
    fn a_restart_keeps_document_numbers() {
        let mut r = Router::default();
        let complete = |uri: &str| {
            json!({"id": 1, "method": "textDocument/completion",
                "params": {"textDocument": {"uri": uri}}})
            .to_string()
        };
        let ours = sent(r.client_message(1, complete("file:///a.ipynb")));
        let answer = json!({"id": ours["id"], "result": [{"label": "x"}]});
        let (_, m) = to(r.server_message(&answer.to_string(), &[1]));
        let stale = json!({"id": 2, "method": "completionItem/resolve", "params": m["result"][0]});
        r.restart();
        assert!(r.pending.is_empty());
        let ours = sent(r.client_message(1, complete("file:///b.ipynb")));
        let answer = json!({"id": ours["id"], "result": [{"label": "y"}]});
        let (_, m) = to(r.server_message(&answer.to_string(), &[1]));
        assert_eq!(m["result"][0]["data"], json!({"ganymede.doc": 1}));
        assert_eq!(r.item_document(&stale), Some("file:///a.ipynb"));
    }

    #[test]
    fn string_ids_come_back_as_strings() {
        let mut r = Router::default();
        let ours = sent(r.client_message(1, json!({"id": "x", "method": "m"}).to_string()));
        let (_, m) =
            to(r.server_message(&json!({"id": ours["id"], "result": null}).to_string(), &[1]));
        assert_eq!(m["id"], "x");
    }

    #[test]
    fn notifications_go_to_all_and_pass_unchanged() {
        let mut r = Router::default();
        let n = r#"{"jsonrpc":"2.0","method":"textDocument/publishDiagnostics","params":{}}"#;
        assert_eq!(r.server_message(n, &[1, 2]), Route::All);
        assert_eq!(r.server_message("not json", &[1, 2]), Route::All);
        assert_eq!(r.client_message(1, n.into()).as_deref(), Some(n));
    }

    #[test]
    fn a_server_request_is_asked_of_one_client() {
        let mut r = Router::default();
        let ask =
            json!({"jsonrpc": "2.0", "id": 0, "method": "workspace/configuration"}).to_string();
        let (client, _) = to(r.server_message(&ask, &[1, 2]));
        assert_eq!(client, 1);
        let answer = json!({"jsonrpc": "2.0", "id": 0, "result": [{}]}).to_string();
        assert_eq!(r.client_message(2, answer.clone()), None);
        assert_eq!(
            r.client_message(1, answer.clone()).as_deref(),
            Some(&*answer)
        );
        // Answered once.
        assert_eq!(r.client_message(1, answer), None);
    }

    #[test]
    fn a_leaving_client_hands_on_what_it_was_asked() {
        let mut r = Router::default();
        let ask = json!({"id": 3, "method": "client/registerCapability"}).to_string();
        to(r.server_message(&ask, &[1, 2]));
        let mine = sent(r.client_message(1, json!({"id": 9, "method": "m"}).to_string()));
        let resend = r.disconnect(1, &[2]);
        assert_eq!(resend, vec![(2, Arc::from(ask.as_str()))]);
        assert_eq!(
            r.server_message(&json!({"id": mine["id"], "result": 1}).to_string(), &[2]),
            Route::Nowhere
        );
        let answer = json!({"id": 3, "result": null}).to_string();
        assert!(r.client_message(2, answer).is_some());
    }

    fn init(r: &mut Router, client: u64, id: u64) -> Option<String> {
        r.client_message(
            client,
            json!({"jsonrpc": "2.0", "id": id, "method": "initialize", "params": {"c": client}})
                .to_string(),
        )
    }

    const INITIALIZED: &str = r#"{"jsonrpc":"2.0","method":"initialized","params":{"n":1}}"#;

    fn ok(id: &Value) -> String {
        json!({"id": id, "result": {"capabilities": {"positionEncoding": "utf-8"}}}).to_string()
    }

    fn refused(id: &Value) -> String {
        json!({"id": id, "error": {"code": -32603, "message": "no"}}).to_string()
    }

    /// The client `outbox` gives for what is to be watched.
    const WATCH: u64 = u64::MAX;

    /// The outbox, parsed: who each message is for (`0` is the server).
    fn outbox(r: &mut Router) -> Vec<(u64, Value)> {
        r.take_outbox()
            .into_iter()
            .map(|o| match o {
                Out::Server(m) | Out::Folders(m) => (0, serde_json::from_str(&m).unwrap()),
                Out::Client(c, m) => (c, serde_json::from_str(&m).unwrap()),
                Out::Watch(folders) => (WATCH, json!(folders)),
            })
            .collect()
    }

    fn kept(client: u64, id: u64) -> (u64, Value) {
        (
            client,
            json!({"jsonrpc": "2.0", "id": id,
                "result": {"capabilities": {"positionEncoding": "utf-8"}}}),
        )
    }

    fn relays_initialized() -> (u64, Value) {
        (0, serde_json::from_str(&initialized()).unwrap())
    }

    #[test]
    fn one_handshake_reaches_the_server() {
        let mut r = Router::default();
        let first = sent(init(&mut r, 1, 7));
        // Before the answer: held.
        assert_eq!(init(&mut r, 2, 8), None);
        assert_eq!(init(&mut r, 3, 9), None);
        assert_eq!(outbox(&mut r), []);
        // The answer: `initialized` to the server, ahead of the held answers.
        let (client, m) = to(r.server_message(&ok(&first["id"]), &[1, 2, 3]));
        assert_eq!((client, m["id"].clone()), (1, json!(7)));
        assert_eq!(
            outbox(&mut r),
            [relays_initialized(), kept(2, 8), kept(3, 9)]
        );
        // A later client is answered here, with its own id.
        assert_eq!(init(&mut r, 4, 2), None);
        assert_eq!(outbox(&mut r), [kept(4, 2)]);
    }

    #[test]
    fn a_clients_initialized_is_dropped() {
        let mut r = Router::default();
        assert_eq!(r.client_message(1, INITIALIZED.into()), None);
        let first = sent(init(&mut r, 1, 7));
        assert_eq!(r.client_message(1, INITIALIZED.into()), None);
        assert_eq!(outbox(&mut r), []);
        to(r.server_message(&ok(&first["id"]), &[1]));
        assert_eq!(outbox(&mut r), [relays_initialized()]);
        assert_eq!(r.client_message(1, INITIALIZED.into()), None);
        assert_eq!(outbox(&mut r), []);
    }

    #[test]
    fn an_error_is_not_kept_and_the_next_held_one_is_sent() {
        let mut r = Router::default();
        let first = sent(init(&mut r, 1, 7));
        init(&mut r, 2, 8);
        init(&mut r, 3, 9);
        let (client, m) = to(r.server_message(&refused(&first["id"]), &[1, 2, 3]));
        assert_eq!((client, m["id"].clone()), (1, json!(7)));
        let out = outbox(&mut r);
        assert_eq!(out.len(), 1, "{out:?}");
        assert_eq!(out[0].0, 0);
        assert_eq!(out[0].1["params"]["c"], 2);
        let (client, m) = to(r.server_message(&ok(&out[0].1["id"]), &[1, 2, 3]));
        assert_eq!((client, m["id"].clone()), (2, json!(8)));
        assert_eq!(outbox(&mut r), [relays_initialized(), kept(3, 9)]);
        // With nothing held, the next to ask goes to the server.
        let mut r = Router::default();
        let first = sent(init(&mut r, 1, 7));
        to(r.server_message(&refused(&first["id"]), &[1]));
        assert!(init(&mut r, 1, 8).is_some());
    }

    #[test]
    fn a_client_that_leaves_before_the_answer_is_finished_for() {
        let mut r = Router::default();
        let first = sent(init(&mut r, 1, 7));
        init(&mut r, 2, 8);
        r.disconnect(1, &[2]);
        assert_eq!(outbox(&mut r), []);
        assert_eq!(r.server_message(&ok(&first["id"]), &[2]), Route::Nowhere);
        assert_eq!(outbox(&mut r), [relays_initialized(), kept(2, 8)]);
        // The encoding is the server's, whoever asked.
        assert_eq!(r.encoding(), Encoding::Utf8);
    }

    #[test]
    fn a_client_that_leaves_before_an_error_passes_the_turn() {
        let mut r = Router::default();
        let first = sent(init(&mut r, 1, 7));
        init(&mut r, 2, 8);
        r.disconnect(1, &[2]);
        r.server_message(&refused(&first["id"]), &[2]);
        let out = outbox(&mut r);
        assert_eq!(out[0].1["params"]["c"], 2, "{out:?}");
    }

    /// Two tabs number alike: a cancel forgets only the sender's.
    #[test]
    fn a_cancel_forgets_the_senders_held_request() {
        let mut r = Router::default();
        let first = sent(init(&mut r, 1, 7));
        init(&mut r, 2, 8);
        init(&mut r, 3, 8);
        let cancel = json!({"method": "$/cancelRequest", "params": {"id": 8}});
        assert_eq!(r.client_message(3, cancel.to_string()), None);
        let cancelled = outbox(&mut r);
        assert_eq!(cancelled.len(), 1, "{cancelled:?}");
        assert_eq!(cancelled[0].0, 3);
        to(r.server_message(&ok(&first["id"]), &[1, 2, 3]));
        assert_eq!(outbox(&mut r), [relays_initialized(), kept(2, 8)]);
    }

    #[test]
    fn a_held_client_that_leaves_or_cancels_is_forgotten() {
        let mut r = Router::default();
        let first = sent(init(&mut r, 1, 7));
        init(&mut r, 2, 8);
        init(&mut r, 3, 9);
        init(&mut r, 4, 10);
        r.disconnect(2, &[1, 3, 4]);
        let cancel = json!({"method": "$/cancelRequest", "params": {"id": 9}});
        assert_eq!(r.client_message(3, cancel.to_string()), None);
        assert_eq!(
            outbox(&mut r),
            [(
                3,
                json!({"jsonrpc": "2.0", "id": 9,
                    "error": {"code": -32800, "message": "Request cancelled"}})
            )]
        );
        to(r.server_message(&ok(&first["id"]), &[1, 3, 4]));
        let out = outbox(&mut r);
        assert_eq!(out[1..], [kept(4, 10)], "{out:?}");
    }

    #[test]
    fn a_restart_forgets_the_handshake() {
        let mut r = Router::default();
        let first = sent(init(&mut r, 1, 7));
        to(r.server_message(&ok(&first["id"]), &[1]));
        r.take_outbox();
        r.restart();
        assert_eq!(r.encoding(), Encoding::Utf16);
        assert_eq!(outbox(&mut r), []);
        assert!(init(&mut r, 2, 8).is_some());
    }

    #[test]
    fn the_initialize_result_sets_the_encoding() {
        let mut r = Router::default();
        assert_eq!(r.encoding(), Encoding::Utf16);
        let ours = sent(init(&mut r, 1, 0));
        // Another response doesn't count.
        let other = sent(r.client_message(1, json!({"id": 1, "method": "m"}).to_string()));
        r.server_message(&ok(&other["id"]), &[1]);
        assert_eq!(r.encoding(), Encoding::Utf16);
        // Nor does an error.
        to(r.server_message(&refused(&ours["id"]), &[1]));
        assert_eq!(r.encoding(), Encoding::Utf16);
        let ours = sent(init(&mut r, 1, 2));
        to(r.server_message(&ok(&ours["id"]), &[1]));
        assert_eq!(r.encoding(), Encoding::Utf8);
    }

    const PKG: &str = "file:///c%3A/w/pkg";

    fn folder(uri: &str) -> Value {
        json!({"uri": uri, "name": "pkg"})
    }

    fn change(added: &[&str], removed: &[&str]) -> Value {
        let list = |uris: &[&str]| uris.iter().map(|u| folder(u)).collect::<Vec<_>>();
        json!({"jsonrpc": "2.0", "method": FOLDERS_CHANGED,
            "params": {"event": {"added": list(added), "removed": list(removed)}}})
    }

    /// What the server is told when `client` changes folders.
    fn told(r: &mut Router, client: u64, added: &[&str], removed: &[&str]) -> Vec<(u64, Value)> {
        let message = change(added, removed).to_string();
        assert_eq!(r.client_message(client, message), None);
        outbox(r)
    }

    fn server(added: &[&str], removed: &[&str]) -> Vec<(u64, Value)> {
        vec![(0, change(added, removed))]
    }

    #[test]
    fn the_server_hears_of_a_folder_from_its_first_client_and_its_last() {
        let mut r = Router::default();
        assert_eq!(told(&mut r, 1, &[PKG], &[]), server(&[PKG], &[]));
        // Added again, by another client, and spelled another way.
        assert_eq!(told(&mut r, 1, &[PKG], &[]), []);
        assert_eq!(told(&mut r, 2, &["file:///C:/w/pkg"], &[]), []);
        // Removed by one of the two, then by one that never added it.
        assert_eq!(told(&mut r, 1, &[], &[PKG]), []);
        assert_eq!(told(&mut r, 3, &[], &[PKG]), []);
        // The last: under the URI the server was told.
        assert_eq!(
            told(&mut r, 2, &[], &["file:///C:/w/pkg"]),
            server(&[], &[PKG])
        );
        assert_eq!(told(&mut r, 2, &[], &[PKG]), []);
    }

    #[test]
    fn a_change_names_only_what_the_server_hasnt_heard() {
        let mut r = Router::default();
        let (a, b, c) = ("file:///a", "file:///b", "file:///c");
        told(&mut r, 1, &[a, b], &[]);
        told(&mut r, 2, &[b], &[]);
        assert_eq!(told(&mut r, 1, &[c], &[a, b]), server(&[c], &[a]));
        // Out and in at once is no change.
        assert_eq!(told(&mut r, 1, &[c], &[c]), []);
    }

    #[test]
    fn a_client_that_leaves_gives_up_its_folders() {
        let mut r = Router::default();
        let (a, b) = ("file:///a", "file:///b");
        told(&mut r, 1, &[a, b], &[]);
        told(&mut r, 2, &[b], &[]);
        r.leave_folders(1);
        assert_eq!(outbox(&mut r), server(&[], &[a]));
        r.leave_folders(3);
        assert_eq!(outbox(&mut r), []);
        r.leave_folders(2);
        assert_eq!(outbox(&mut r), server(&[], &[b]));
    }

    #[test]
    fn the_server_is_told_every_folder_held() {
        let mut r = Router::default();
        let ask = json!({"jsonrpc": "2.0", "id": "f", "method": "workspace/workspaceFolders"});
        let answer =
            |result: Value| vec![(0, json!({"jsonrpc": "2.0", "id": "f", "result": result}))];
        // Not asked of a client.
        assert_eq!(r.server_message(&ask.to_string(), &[1, 2]), Route::Nowhere);
        assert_eq!(outbox(&mut r), answer(json!(null)));
        told(&mut r, 1, &["file:///a"], &[]);
        told(&mut r, 2, &["file:///b"], &[]);
        assert_eq!(r.server_message(&ask.to_string(), &[1, 2]), Route::Nowhere);
        assert_eq!(
            outbox(&mut r),
            answer(json!([folder("file:///a"), folder("file:///b")]))
        );
    }

    #[test]
    fn a_restart_forgets_the_folders() {
        let mut r = Router::default();
        told(&mut r, 1, &[PKG], &[]);
        r.restart();
        assert_eq!(told(&mut r, 2, &[PKG], &[]), server(&[PKG], &[]));
    }

    #[test]
    fn a_change_of_folders_the_relay_cant_read_passes_as_it_is() {
        let mut r = Router::default();
        for params in [
            json!(null),
            json!({"event": {"added": [folder(PKG)]}}),
            json!({"event": {"added": [folder(PKG)], "removed": [{"uri": 1, "name": "x"}]}}),
            json!({"event": {"added": [folder(PKG), {"uri": PKG}], "removed": []}}),
        ] {
            let message = json!({"method": FOLDERS_CHANGED, "params": params}).to_string();
            assert_eq!(
                r.client_message(1, message.clone()).as_deref(),
                Some(&*message)
            );
            assert_eq!(outbox(&mut r), []);
        }
        // None of them was counted.
        assert_eq!(told(&mut r, 2, &[PKG], &[]), server(&[PKG], &[]));
    }

    /// `client`'s `initialize`, naming `uris` as its folders.
    fn init_in(r: &mut Router, client: u64, uris: &[&str]) -> Option<String> {
        let folders: Vec<Value> = uris.iter().map(|u| folder(u)).collect();
        let message = json!({"jsonrpc": "2.0", "id": client, "method": "initialize",
            "params": {"workspaceFolders": folders}});
        r.client_message(client, message.to_string())
    }

    /// The folder changes in the outbox.
    fn changes(r: &mut Router) -> Vec<(u64, Value)> {
        let mut out = outbox(r);
        out.retain(|(_, m)| m["method"] == FOLDERS_CHANGED);
        out
    }

    #[test]
    fn the_forwarded_initialize_says_the_client_takes_folders() {
        for params in [
            json!({}),
            json!({"capabilities": {}}),
            json!({"capabilities": {"workspace": {"workspaceFolders": false}}}),
        ] {
            let mut r = Router::default();
            let message = json!({"id": 1, "method": "initialize", "params": params});
            let ours = sent(r.client_message(1, message.to_string()));
            assert_eq!(
                ours["params"]["capabilities"]["workspace"]["workspaceFolders"],
                true
            );
        }
        // The rest of what the client said stays.
        let mut r = Router::default();
        let message = json!({"id": 1, "method": "initialize", "params":
            {"rootUri": "file:///r", "capabilities": {"workspace": {"applyEdit": true}}}});
        let mut ours = sent(r.client_message(1, message.to_string()));
        // Watched files are for another test.
        ours["params"]["capabilities"]["workspace"]
            .as_object_mut()
            .unwrap()
            .remove("didChangeWatchedFiles");
        assert_eq!(
            ours["params"],
            json!({"rootUri": "file:///r",
                "capabilities": {"workspace": {"applyEdit": true, "workspaceFolders": true}}})
        );
    }

    #[test]
    fn folders_named_in_the_first_initialize_are_its_clients() {
        let mut r = Router::default();
        let ours = sent(init_in(&mut r, 1, &[PKG]));
        // The server has them from the request.
        to(r.server_message(&ok(&ours["id"]), &[1]));
        assert_eq!(changes(&mut r), []);
        let ask = json!({"id": "f", "method": "workspace/workspaceFolders"});
        r.server_message(&ask.to_string(), &[1]);
        assert_eq!(outbox(&mut r)[0].1["result"], json!([folder(PKG)]));
        assert_eq!(told(&mut r, 2, &[PKG], &[]), []);
        r.leave_folders(2);
        r.leave_folders(1);
        assert_eq!(outbox(&mut r), server(&[], &[PKG]));
    }

    #[test]
    fn folders_named_in_a_later_initialize_are_added() {
        let mut r = Router::default();
        let ours = sent(init_in(&mut r, 1, &["file:///a"]));
        // One held, one after the answer.
        assert_eq!(init_in(&mut r, 2, &["file:///a", "file:///b"]), None);
        to(r.server_message(&ok(&ours["id"]), &[1, 2]));
        let out = outbox(&mut r);
        assert_eq!(out[0], relays_initialized());
        assert_eq!(out[1].0, 2);
        assert_eq!(out[2..], server(&["file:///b"], &[]), "{out:?}");
        assert_eq!(init_in(&mut r, 3, &["file:///c"]), None);
        assert_eq!(changes(&mut r), server(&["file:///c"], &[]));
        r.leave_folders(3);
        assert_eq!(outbox(&mut r), server(&[], &["file:///c"]));
        r.leave_folders(1);
        assert_eq!(outbox(&mut r), []);
    }

    #[test]
    fn a_change_of_folders_waits_for_the_handshake() {
        let mut r = Router::default();
        let ours = sent(init_in(&mut r, 1, &[PKG]));
        init(&mut r, 2, 8);
        r.disconnect(1, &[2]);
        r.leave_folders(1);
        assert_eq!(outbox(&mut r), []);
        r.server_message(&ok(&ours["id"]), &[2]);
        let out = outbox(&mut r);
        assert_eq!(out[0], relays_initialized());
        assert_eq!(out[1..2], server(&[], &[PKG]), "{out:?}");
    }

    #[test]
    fn a_refused_initialize_leaves_no_folders() {
        let mut r = Router::default();
        let first = sent(init_in(&mut r, 1, &["file:///a"]));
        init_in(&mut r, 2, &["file:///b"]);
        r.server_message(&refused(&first["id"]), &[1, 2]);
        let out = outbox(&mut r);
        r.server_message(&ok(&out[0].1["id"]), &[1, 2]);
        r.take_outbox();
        // The first client's went with its `initialize`.
        assert_eq!(
            told(&mut r, 3, &["file:///a"], &[]),
            server(&["file:///a"], &[])
        );
        assert_eq!(told(&mut r, 3, &["file:///b"], &[]), []);
    }

    /// The first client leaves before the server refuses its `initialize`:
    /// the server isn't told to remove a folder it never had.
    #[test]
    fn a_refused_initialize_leaves_no_removal() {
        let mut r = Router::default();
        let first = sent(init_in(&mut r, 1, &["file:///a"]));
        init(&mut r, 2, 8);
        r.disconnect(1, &[2]);
        r.leave_folders(1);
        r.server_message(&refused(&first["id"]), &[2]);
        let out = outbox(&mut r);
        r.server_message(&ok(&out[0].1["id"]), &[2]);
        assert_eq!(outbox(&mut r), [relays_initialized()]);
    }

    #[test]
    fn cancel_names_the_relays_id() {
        let mut r = Router::default();
        r.client_message(1, json!({"id": 4, "method": "a"}).to_string());
        let ours = sent(r.client_message(2, json!({"id": 4, "method": "b"}).to_string()));
        let cancel = json!({"jsonrpc": "2.0", "method": "$/cancelRequest", "params": {"id": 4}});
        let c = sent(r.client_message(2, cancel.to_string()));
        assert_eq!(c["params"]["id"], ours["id"]);
        // A cancel for a request already answered goes nowhere.
        r.server_message(&json!({"id": ours["id"], "result": 0}).to_string(), &[1, 2]);
        assert_eq!(r.client_message(2, cancel.to_string()), None);
    }

    fn register(id: &str, method: &str) -> Value {
        json!({"id": id, "method": method,
            "registerOptions": {"watchers": [{"globPattern": "**"}]}})
    }

    fn capability(method: &str, key: &str, id: u64, list: &[Value]) -> String {
        json!({"jsonrpc": "2.0", "id": id, "method": method, "params": {key: list}}).to_string()
    }

    fn registers(id: u64, list: &[Value]) -> String {
        capability("client/registerCapability", "registrations", id, list)
    }

    fn unregisters(id: u64, ids: &[&str]) -> String {
        let list: Vec<Value> = ids.iter().map(|i| register(i, watch::METHOD)).collect();
        capability("client/unregisterCapability", "unregisterations", id, &list)
    }

    fn null_answer(id: u64) -> (u64, Value) {
        (0, json!({"jsonrpc": "2.0", "id": id, "result": null}))
    }

    /// The relay keeps what a server registers for watched files, answers it
    /// itself, and says what to watch while there is a registration.
    #[cfg(any(target_os = "linux", target_os = "macos", target_os = "windows"))]
    #[test]
    fn registrations_for_watched_files_are_the_relays() {
        let mut r = Router::default();
        told(&mut r, 1, &["file:///a"], &[]);
        let both = [register("1", watch::METHOD), register("2", watch::METHOD)];
        assert_eq!(r.server_message(&registers(7, &both), &[1]), Route::Nowhere);
        assert_eq!(
            outbox(&mut r),
            [(WATCH, json!(["file:///a"])), null_answer(7)]
        );
        // Each registration says again what to watch, so that a watcher
        // that couldn't be made is tried again.
        r.server_message(&registers(8, &both[..1]), &[1]);
        assert_eq!(
            outbox(&mut r),
            [(WATCH, json!(["file:///a"])), null_answer(8)]
        );
        // A folder added while registered.
        r.client_message(1, change(&["file:///b"], &[]).to_string());
        assert_eq!(
            outbox(&mut r)[0],
            (WATCH, json!(["file:///a", "file:///b"]))
        );
        r.leave_folders(1);
        assert_eq!(outbox(&mut r)[0], (WATCH, json!([])));

        r.server_message(&unregisters(9, &["1"]), &[]);
        assert_eq!(outbox(&mut r), [(WATCH, json!([])), null_answer(9)]);
        r.server_message(&unregisters(10, &["2"]), &[]);
        assert_eq!(outbox(&mut r), [(WATCH, json!([])), null_answer(10)]);
        // With none left, a change of folders says nothing about watching.
        r.client_message(1, change(&["file:///c"], &[]).to_string());
        assert_eq!(outbox(&mut r).len(), 1);
    }

    /// Only the watched files' part of a registration stays; a client is
    /// asked the rest, and its answer is the server's one.
    #[cfg(any(target_os = "linux", target_os = "macos", target_os = "windows"))]
    #[test]
    fn a_mixed_registration_asks_a_client_for_the_rest() {
        let mut r = Router::default();
        let other = register("o", "textDocument/formatting");
        let mixed = [register("w", watch::METHOD), other.clone()];
        let (client, m) = to(r.server_message(&registers(3, &mixed), &[4]));
        assert_eq!(client, 4);
        assert_eq!(m["params"]["registrations"], json!([other]));
        // No answer of the relay's own.
        assert_eq!(outbox(&mut r), [(WATCH, json!([]))]);
        let answer = json!({"jsonrpc": "2.0", "id": 3, "result": null}).to_string();
        assert_eq!(r.client_message(4, answer.clone()), Some(answer));
        assert!(!r.watched.is_empty());

        // Nothing for watched files: as the server sent it.
        let raw = registers(5, std::slice::from_ref(&other));
        assert_eq!(
            r.server_message(&raw, &[4]),
            Route::To(4, raw.as_str().into())
        );
        assert_eq!(outbox(&mut r), []);
    }

    #[test]
    fn a_restart_forgets_the_registrations() {
        let mut r = Router::default();
        r.server_message(&registers(1, &[register("1", watch::METHOD)]), &[1]);
        r.restart();
        assert!(r.watched.is_empty());
    }

    /// The server is told its client watches files, where the relay can.
    #[test]
    fn the_forwarded_initialize_says_the_client_watches_files() {
        let mut r = Router::default();
        let ours = sent(init(&mut r, 1, 1));
        let watched = &ours["params"]["capabilities"]["workspace"]["didChangeWatchedFiles"];
        if watch::SUPPORTED {
            assert_eq!(
                *watched,
                json!({"dynamicRegistration": true, "relativePatternSupport": false})
            );
        } else {
            assert_eq!(*watched, Value::Null);
        }
    }
}
