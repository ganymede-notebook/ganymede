//! What a room run writes into a notebook's `metadata.widgets` (#1631), so
//! the widgets its outputs show can be drawn with no kernel.
//!
//! An open app writes that state too, and knows what the server doesn't: a
//! person's clicks and sliders. It also leaves out the keys that hold their
//! defaults, so its entries are kept and put back as they are, never merged
//! with what the server heard. The server changes an entry in the file only
//! with what the running cell changed since someone else last wrote it, and
//! removes one only when a run replaced, or a tool dropped, the outputs that
//! showed it, or the kernel closed the widget.

use crate::AppState;
use ganymede_api::KernelManager;
use ganymede_documents::schema::{self, Roots};
use ganymede_documents::yrs::TransactionMut;
use ganymede_exec::{saved_widget, WidgetChange, WidgetChanges};
use serde_json::{json, Map, Value};
use std::collections::{BTreeMap, BTreeSet};
use std::sync::{Arc, Mutex};

const MIME: &str = "application/vnd.jupyter.widget-state+json";

/// The most the state and buffers kept for one kernel's widgets may take,
/// roughly, in bytes.
const LIMIT: usize = 64 << 20;

/// What the server keeps about the widgets of one kernel process.
#[derive(Debug)]
pub(crate) struct Heard {
    /// Comm id to what is kept of the widget.
    widgets: BTreeMap<String, Kept>,
    /// The ids of [`Heard::widgets`] by when they last changed.
    by_age: BTreeMap<u64, String>,
    clock: u64,
    /// What [`Heard::widgets`] takes, and may.
    size: usize,
    limit: usize,
    /// The running cells, by their room's document (its `guid`, which a
    /// rename keeps).
    turns: BTreeMap<String, Turn>,
}

#[derive(Debug)]
struct Kept {
    held: Held,
    size: usize,
    /// When it last changed.
    at: u64,
}

#[derive(Debug)]
enum Held {
    /// A widget runs have heard of: its whole state and buffers.
    Known(WidgetChange),
    /// An entry the server took out of a file, as the file had it, with
    /// what runs have heard since. Kept when it is put back.
    Removed(Value),
}

/// What a running cell has changed, from its first widget change on.
#[derive(Debug)]
struct Turn {
    /// The file's entries as last seen.
    before: Map<String, Value>,
    /// The cell's changes to the file's entries, and to widgets new to the
    /// file, not overtaken by someone else's write.
    pending: WidgetChanges,
}

pub(crate) type Known = Mutex<Heard>;

impl Default for Heard {
    fn default() -> Self {
        Heard::limited(LIMIT)
    }
}

impl Heard {
    fn limited(limit: usize) -> Self {
        Heard {
            widgets: BTreeMap::new(),
            by_age: BTreeMap::new(),
            clock: 0,
            size: 0,
            limit,
            turns: BTreeMap::new(),
        }
    }

    fn take(&mut self, id: &str) -> Option<Kept> {
        let kept = self.widgets.remove(id)?;
        self.by_age.remove(&kept.at);
        self.size -= kept.size;
        Some(kept)
    }

    fn keep(&mut self, id: &str, held: Held, size: usize) {
        self.take(id);
        self.clock += 1;
        let at = self.clock;
        self.size += size;
        self.by_age.insert(at, id.to_string());
        self.widgets.insert(id.to_string(), Kept { held, size, at });
    }

    /// Drop what changed longest ago, until the rest fits. Never what the
    /// `current` change is for.
    fn trim(&mut self, current: impl Fn(&str) -> bool) {
        while self.size > self.limit {
            let Some(id) = self.by_age.values().find(|id| !current(id)).cloned() else {
                return;
            };
            self.take(&id);
        }
    }

    /// Add a change to what is kept. A closed widget is forgotten.
    fn change(&mut self, id: &str, change: &WidgetChange) {
        let kept = self.take(id);
        if change.closed {
            return;
        }
        let (held, size) = match kept {
            None => (Held::Known(change.clone()), change_size(change)),
            Some(Kept {
                held: Held::Known(mut w),
                size,
                ..
            }) => {
                let size = if change.opened {
                    change_size(change)
                } else {
                    let old = keys_size(Some(&w.state), w.buffers.values(), &change.keys);
                    size.saturating_sub(old) + change_size(change)
                };
                w.then(change.clone());
                (Held::Known(w), size)
            }
            Some(Kept {
                held: Held::Removed(mut entry),
                size,
                ..
            }) => {
                let old = keys_size(
                    entry.get("state").and_then(Value::as_object),
                    buffers(&entry).into_iter(),
                    &change.keys,
                );
                apply(&mut entry, change);
                let size = if change.opened {
                    entry_size(&entry)
                } else {
                    size.saturating_sub(old) + change_size(change)
                };
                (Held::Removed(entry), size)
            }
        };
        self.keep(id, held, size);
        self.trim(|other| other == id);
    }

    /// Changes `new` from the cell running in the room `doc`, with
    /// `metadata.widgets` as it is now: an entry written with other content
    /// since it was last seen was written after what the cell had changed
    /// so far, which is dropped. An entry that went is no newer value.
    pub(crate) fn arrive(&mut self, doc: &str, current: Option<&Value>, new: WidgetChanges) {
        let mut turn = self.turns.remove(doc).unwrap_or_else(|| Turn {
            before: entries(current).cloned().unwrap_or_default(),
            pending: WidgetChanges::new(),
        });
        let current = entries(current);
        for (id, entry) in current.into_iter().flatten() {
            if !same_entry(turn.before.get(id), Some(entry)) {
                turn.pending.remove(id);
                turn.before.insert(id.clone(), entry.clone());
            }
        }
        for (id, change) in new {
            let in_file = current.is_some_and(|c| c.contains_key(&id));
            let kept = self.widgets.get(&id).map(|k| &k.held);
            if !in_file && matches!(kept, Some(Held::Removed(_))) {
                // Its entry is here, so nothing is left to apply later; a
                // close still takes the links to it.
                self.change(&id, &change);
                if !change.closed {
                    continue;
                }
            }
            turn.pending.entry(id).or_default().then(change);
        }
        self.turns.insert(doc.to_string(), turn);
    }

    /// Keep `entry`, just taken out of the file of the room `doc`, with
    /// what the cell running there has changed and not had
    /// overtaken.
    fn removed(&mut self, doc: &str, id: &str, mut entry: Value) {
        if let Some(turn) = self.turns.get_mut(doc) {
            if let Some(change) = turn.pending.remove(id) {
                if change.closed {
                    self.take(id);
                    return;
                }
                if same_entry(turn.before.get(id), Some(&entry)) {
                    apply(&mut entry, &change);
                }
            }
        }
        let size = entry_size(&entry);
        self.keep(id, Held::Removed(entry), size);
    }

    /// The entry to write for a widget the file lacks. A removed one is
    /// kept, for a notebook that shows it later or loses this write.
    fn put_back(&self, id: &str) -> Option<Value> {
        match &self.widgets.get(id)?.held {
            Held::Known(w) => whole(w),
            Held::Removed(entry) => Some(entry.clone()),
        }
    }

    pub(crate) fn is_empty(&self) -> bool {
        self.widgets.is_empty()
    }

    fn ids(&self) -> impl Iterator<Item = &String> {
        self.widgets.keys()
    }

    /// What is kept of a widget, if that says what it is.
    fn entry(&self, id: &str) -> Option<Entry<'_>> {
        match &self.widgets.get(id)?.held {
            Held::Removed(entry) => Some(Entry::Saved(entry)),
            Held::Known(w) => w
                .state
                .contains_key("_model_name")
                .then_some(Entry::Heard(w)),
        }
    }

    /// Whether a cell running in the room `doc` changed a widget.
    pub(crate) fn has_turn(&self, doc: &str) -> bool {
        self.turns.contains_key(doc)
    }

    /// The cell running in the room `doc` is done, its last changes `new`:
    /// what is left to apply to the file's entries.
    pub(crate) fn end_turn(
        &mut self,
        doc: &str,
        current: Option<&Value>,
        new: WidgetChanges,
    ) -> WidgetChanges {
        self.arrive(doc, current, new);
        let turn = self.turns.remove(doc);
        turn.map(|t| t.pending).unwrap_or_default()
    }

    fn holds(&self, id: &str) -> bool {
        self.widgets.contains_key(id)
    }
}

fn size(v: &Value) -> usize {
    match v {
        Value::String(s) => s.len(),
        Value::Array(a) => a.iter().map(size).sum(),
        Value::Object(m) => m.iter().map(|(k, v)| k.len() + size(v)).sum(),
        _ => 8,
    }
}

fn map_size(m: &Map<String, Value>) -> usize {
    m.iter().map(|(k, v)| k.len() + size(v)).sum()
}

fn change_size(w: &WidgetChange) -> usize {
    map_size(&w.state) + w.buffers.values().map(size).sum::<usize>()
}

/// The size of a saved entry's state and buffers.
fn entry_size(entry: &Value) -> usize {
    let state = entry.get("state").map_or(0, size);
    state + entry.get("buffers").map_or(0, size)
}

/// What `keys` and their buffers take of a widget.
fn keys_size<'a>(
    state: Option<&Map<String, Value>>,
    buffers: impl Iterator<Item = &'a Value>,
    keys: &BTreeSet<String>,
) -> usize {
    let held = keys.iter().filter_map(|k| state?.get_key_value(k));
    let held: usize = held.map(|(k, v)| k.len() + size(v)).sum();
    let theirs = buffers.filter(|b| buffer_key(b).is_some_and(|k| keys.contains(k)));
    held + theirs.map(size).sum::<usize>()
}

/// Add a change to what is known.
pub(crate) fn remember(known: &Known, id: &str, change: &WidgetChange) {
    known.lock().expect("known widgets").change(id, change);
}

/// A widget, as a saved entry or as heard.
#[derive(Clone, Copy)]
enum Entry<'a> {
    Saved(&'a Value),
    Heard(&'a WidgetChange),
}

impl<'a> Entry<'a> {
    fn model_name(self) -> Option<&'a str> {
        match self {
            Entry::Saved(e) => e.get("model_name")?.as_str(),
            Entry::Heard(w) => w.state.get("_model_name")?.as_str(),
        }
    }

    fn state(self) -> Option<&'a Map<String, Value>> {
        match self {
            Entry::Saved(e) => e.get("state")?.as_object(),
            Entry::Heard(w) => Some(&w.state),
        }
    }
}

/// The saved entries of `metadata.widgets`.
fn entries(widgets: Option<&Value>) -> Option<&Map<String, Value>> {
    widgets?.get(MIME)?.get("state")?.as_object()
}

/// `metadata.widgets` after a cell ran.
pub(crate) struct Run<'a> {
    /// The room's document.
    pub doc: &'a str,
    /// `metadata.widgets` now.
    pub current: Option<&'a Value>,
    /// The cell's changes to apply to the file's entries
    /// ([`Heard::end_turn`]).
    pub changes: &'a WidgetChanges,
    /// The widgets the notebook's outputs show now: these stay.
    pub shown: &'a [String],
    /// Those of [`Run::shown`] to write state for: not the ones only cells
    /// marked to drop their outputs show.
    pub added: &'a [String],
    /// The widgets that outputs replaced by runs showed.
    pub replaced: &'a [String],
}

impl Run<'_> {
    /// What `metadata.widgets` should be: `None` to leave it, `Some(None)`
    /// to remove it. `heard` is the kernel's, this cell's changes included.
    pub(crate) fn merge(&self, heard: &mut Heard) -> Option<Option<Value>> {
        let mut widgets = match self.current {
            None => Map::new(),
            Some(Value::Object(m)) => m.clone(),
            // Not ours to repair.
            Some(_) => return None,
        };
        let mut object = match widgets.get(MIME) {
            None => json!({"state": {}, "version_major": 2, "version_minor": 0}),
            Some(o) => o.clone(),
        };
        let file = match object.get("state") {
            Some(Value::Object(s)) => s.clone(),
            _ => return None,
        };

        let mut next = file.clone();
        let mut closed = BTreeSet::new();
        for (id, change) in self.changes {
            if change.closed {
                next.remove(id);
                closed.insert(id.clone());
            } else if let Some(entry) = next.get_mut(id) {
                apply(entry, change);
            }
        }
        // A widget the cell changed and left open: whole if it opened it,
        // should the limit have let that go.
        let own = |id: &str| self.changes.get(id).filter(|w| !w.closed);
        // What the replaced outputs showed, as things were before the cell
        // changed them; what is shown, as they are now.
        let find = |from: &[String], entries: &Map<String, Value>| {
            let entry = |id: &str| {
                let saved = entries.get(id).map(Entry::Saved);
                let opened = || own(id).map(Entry::Heard);
                saved.or_else(|| heard.entry(id)).or_else(opened)
            };
            let all = entries.keys().chain(heard.ids());
            referenced(from, all.chain(self.changes.keys()), entry)
        };
        let shown = find(self.shown, &next);
        let mut gone: BTreeSet<String> = find(self.replaced, &file)
            .difference(&shown)
            .cloned()
            .collect();
        // So does what a widget the cell changed or closed named before and
        // no longer does: not all it names, or a change to a box no output
        // shows would take its children.
        let mut let_go = Vec::new();
        for id in self.changes.keys() {
            let now = named(next.get(id));
            let before = named(file.get(id)).into_iter();
            let_go.extend(before.filter(|r| !now.contains(r)));
        }
        // With what those held before the cell.
        let dropped = find(&let_go, &file);
        // But not what is shown or what another entry that stays names: a
        // widget may be in two boxes, or have moved. A link names its ends
        // but doesn't hold them.
        let mut staying: Vec<String> = shown.iter().cloned().collect();
        staying.extend(
            next.iter()
                .filter(|(id, e)| !dropped.contains(*id) && link_ends(Entry::Saved(e)).is_none())
                .map(|(id, _)| id.clone()),
        );
        // Only through what the file will still have.
        let held = referenced(&staying, next.keys(), |id| {
            let entry = next.get(id).filter(|_| !gone.contains(id));
            entry.map(Entry::Saved)
        });
        // What is shown may have no entry yet, and then isn't in `held`.
        let dropped = dropped.difference(&held);
        gone.extend(dropped.filter(|&id| !shown.contains(id)).cloned());
        let added = find(self.added, &next);
        for id in added {
            if next.contains_key(&id) {
                continue;
            }
            let opened = || whole(own(&id)?);
            if let Some(entry) = heard.put_back(&id).or_else(opened) {
                next.insert(id, entry);
            }
        }
        remove(&mut next, gone, closed, self.doc, heard);

        if same_map(&next, &file) {
            return None;
        }
        if let Value::Object(o) = &mut object {
            o.insert("state".into(), Value::Object(next));
        }
        widgets.insert(MIME.into(), object);
        Some(without_empty_state(widgets))
    }
}

/// `widgets` as to be saved after a change to its entries: without the state
/// object when it holds no entry and nothing but its version, as an app
/// writes none for a notebook with no widgets; `None` when nothing else is
/// in `widgets`.
fn without_empty_state(mut widgets: Map<String, Value>) -> Option<Value> {
    let bare = widgets
        .get(MIME)
        .and_then(Value::as_object)
        .is_some_and(|o| {
            o.iter().all(|(k, v)| match k.as_str() {
                "state" => v.as_object().is_some_and(Map::is_empty),
                k => k == "version_major" || k == "version_minor",
            })
        });
    if bare {
        widgets.remove(MIME);
    }
    (!widgets.is_empty()).then_some(Value::Object(widgets))
}

/// The widget ids the saved entry `entry` names.
fn named(entry: Option<&Value>) -> Vec<String> {
    let mut ids = Vec::new();
    if let Some(state) = entry.and_then(|e| Entry::Saved(e).state()) {
        refs_in(state, &mut ids);
    }
    ids
}

/// Take `gone` out of `state`, the entries of the room `doc`,
/// keeping each in `heard`. Links with an end among them or among `closed`
/// (widgets already taken out for good) go the same way.
fn remove(
    state: &mut Map<String, Value>,
    mut gone: BTreeSet<String>,
    closed: BTreeSet<String>,
    doc: &str,
    heard: &mut Heard,
) {
    let links: Vec<String> = state
        .iter()
        .filter(|(_, e)| {
            link_ends(Entry::Saved(e)).is_some_and(|ends| {
                ends.iter()
                    .any(|&end| gone.contains(end) || closed.contains(end))
            })
        })
        .map(|(id, _)| id.clone())
        .collect();
    gone.extend(links);
    for id in &gone {
        if let Some(entry) = state.remove(id) {
            heard.removed(doc, id, entry);
        }
    }
    heard.trim(|id| gone.contains(id));
}

/// The two widgets a link's (`jslink`, `jsdlink`) entry joins.
fn link_ends(entry: Entry<'_>) -> Option<[&str; 2]> {
    let name = entry.model_name()?;
    if name != "LinkModel" && name != "DirectionalLinkModel" {
        return None;
    }
    let state = entry.state()?;
    let end = |key: &str| {
        let end = state.get(key)?.get(0)?;
        end.as_str()?.strip_prefix("IPY_MODEL_")
    };
    Some([end("source")?, end("target")?])
}

/// A known widget's saved entry. One with no `_model_name` is not a widget,
/// or only its later changes are known.
fn whole(w: &WidgetChange) -> Option<Value> {
    w.state
        .contains_key("_model_name")
        .then(|| saved_widget(&w.state, &w.buffers))
}

/// The state key a saved buffer belongs to.
fn buffer_key(buffer: &Value) -> Option<&str> {
    buffer.get("path")?.get(0)?.as_str()
}

/// The order saved buffers go in, as [`saved_widget`] writes them.
fn buffer_path(buffer: &Value) -> String {
    buffer["path"].to_string()
}

/// An entry's buffers, by path.
fn buffers(entry: &Value) -> Vec<&Value> {
    let found = entry.get("buffers").and_then(Value::as_array);
    let mut found: Vec<&Value> = found.into_iter().flatten().collect();
    found.sort_by_cached_key(|b| buffer_path(b));
    found
}

/// The ids of the entries in `widgets` that `heard` holds nothing of.
pub(crate) fn unheld(widgets: Option<&Value>, heard: &Heard) -> Vec<String> {
    let ids = entries(widgets).into_iter().flatten().map(|(id, _)| id);
    ids.filter(|id| !heard.holds(id)).cloned().collect()
}

/// What is kept about the widgets of the kernel `kernel_id`, if it runs.
pub(crate) fn known_of(kernels: &KernelManager, kernel_id: &str) -> Option<Arc<Known>> {
    Some(kernels.get(kernel_id).ok()?.process_state())
}

/// The kernels that may keep what is dropped from one notebook.
pub(crate) struct Kernels {
    /// Each running kernel's, with when it last ran something for the
    /// notebook.
    running: Vec<(Option<String>, Arc<Known>)>,
    /// The notebook's session kernel's.
    session: Option<Arc<Known>>,
}

impl Kernels {
    /// Where to keep entries dropped from outputs that showed `dropped`: a
    /// kernel that holds one of those widgets; else the notebook's
    /// session's; else the last to run it
    /// (`POST /api/kernels/{id}/execute` needs no session).
    pub(crate) fn choose(&self, dropped: &[String]) -> Option<&Arc<Known>> {
        self.holder(dropped)
            .or(self.session.as_ref())
            .or_else(|| latest(self.running.iter().filter(|(ran, _)| ran.is_some())))
    }

    /// The kernel that holds one of `ids`, the one that last ran the
    /// notebook if several do.
    fn holder(&self, ids: &[String]) -> Option<&Arc<Known>> {
        latest(self.running.iter().filter(|(_, known)| {
            let heard = known.lock().expect("known widgets");
            ids.iter().any(|id| heard.holds(id))
        }))
    }

    #[cfg(test)]
    pub(crate) fn only(known: Arc<Known>) -> Self {
        Kernels {
            running: Vec::new(),
            session: Some(known),
        }
    }
}

/// Of `kernels`, the one that last ran the notebook.
fn latest<'a>(
    kernels: impl Iterator<Item = &'a (Option<String>, Arc<Known>)>,
) -> Option<&'a Arc<Known>> {
    kernels.max_by(|a, b| a.0.cmp(&b.0)).map(|(_, k)| k)
}

/// Each running kernel's [`Known`], with when it last ran something for the
/// notebook at `path`.
fn running(kernels: &KernelManager, path: &str) -> Vec<(Option<String>, Arc<Known>)> {
    let running = kernels.list().into_iter().filter_map(|model| {
        let kernel = kernels.get(&model.id).ok()?;
        let runs = kernel.executions(usize::MAX);
        let ran = runs
            .into_iter()
            .find(|e| e.notebook.as_deref() == Some(path))
            .map(|e| e.started_at);
        Some((ran, kernel.process_state()))
    });
    running.collect()
}

/// Move each of `ids` that a run on the kernel keeping `own` removed from
/// the notebook at `path` to a running kernel that holds that widget, if
/// one does.
pub(crate) fn hand_over(kernels: &KernelManager, path: &str, own: &Arc<Known>, ids: &[String]) {
    // The lock on `own` is never held with another's.
    let removed: Vec<&String> = {
        let heard = own.lock().expect("known widgets");
        ids.iter().filter(|id| heard.holds(id)).collect()
    };
    if removed.is_empty() {
        return;
    }
    let mut others = Kernels {
        running: running(kernels, path),
        session: None,
    };
    others.running.retain(|(_, k)| !Arc::ptr_eq(k, own));
    let (mut moved, mut received) = (BTreeSet::new(), Vec::new());
    for id in removed {
        let Some(to) = others.holder(std::slice::from_ref(id)) else {
            continue;
        };
        let kept = own.lock().expect("known widgets").take(id);
        if let Some(Kept { held, size, .. }) = kept {
            let mut heard = to.lock().expect("known widgets");
            heard.keep(id, held, size);
            moved.insert(id.as_str());
            received.push(to);
        }
    }
    // Only now, so that none goes before it has its entry.
    for to in received {
        let mut heard = to.lock().expect("known widgets");
        heard.trim(|id| moved.contains(id));
    }
}

/// The [`Kernels`] of the notebook at `path`.
pub(crate) fn kernels_of(state: &AppState, path: &str) -> Kernels {
    let sessions = state.sessions.list();
    let session = sessions
        .into_iter()
        .find(|s| s.path == path)
        .and_then(|s| known_of(&state.kernels, &s.kernel.id));
    Kernels {
        running: running(&state.kernels, path),
        session,
    }
}

/// Take out of `metadata.widgets` what only the outputs just dropped
/// showed: `dropped` is what they showed ([`schema::cell_widget_view_ids`]
/// before they went), and the document no longer has them.
pub(crate) fn forget_dropped(
    txn: &mut TransactionMut,
    roots: &Roots,
    dropped: &[String],
    kernels: &Kernels,
) {
    if dropped.is_empty() {
        return;
    }
    let Some(current) = schema::widgets(txn, roots).map(|a| schema::any_to_json(&a)) else {
        return;
    };
    let kept = schema::widget_view_ids(txn, roots);
    let none = Arc::<Known>::default();
    let known = kernels.choose(dropped).unwrap_or(&none);
    let mut heard = known.lock().expect("known widgets");
    let doc = txn.doc().guid().to_string();
    if let Some(next) = without(&current, dropped, &kept, &doc, &mut heard) {
        schema::set_widgets(txn, roots, next);
    }
}

/// `widgets` without the entries that `dropped` refers to and `kept`
/// doesn't, which go to `heard`; `None` when that is all of them still, and
/// `Some(None)` when `widgets` is to be removed.
fn without(
    widgets: &Value,
    dropped: &[String],
    kept: &[String],
    doc: &str,
    heard: &mut Heard,
) -> Option<Option<Value>> {
    let state = entries(Some(widgets))?;
    let find = |shown| referenced(shown, state.keys(), |id| state.get(id).map(Entry::Saved));
    let kept = find(kept);
    let gone: BTreeSet<String> = find(dropped).difference(&kept).cloned().collect();
    if gone.is_empty() {
        return None;
    }
    let mut next = widgets.as_object()?.clone();
    let left = next.get_mut(MIME)?.get_mut("state")?.as_object_mut()?;
    remove(left, gone, BTreeSet::new(), doc, heard);
    Some(without_empty_state(next))
}

/// Apply a cell's changes to an entry of the file.
fn apply(entry: &mut Value, change: &WidgetChange) {
    if change.opened {
        if let Some(w) = whole(change) {
            *entry = w;
        }
        return;
    }
    let Some(Value::Object(state)) = entry.get_mut("state") else {
        return;
    };
    state.retain(|k, _| !change.keys.contains(k));
    state.extend(change.state.clone());
    let mut buffers: Vec<Value> = entry
        .get("buffers")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    buffers.retain(|b| buffer_key(b).is_none_or(|k| !change.keys.contains(k)));
    buffers.extend(change.buffers.values().cloned());
    buffers.sort_by_cached_key(buffer_path);
    let Value::Object(entry) = entry else {
        return;
    };
    if buffers.is_empty() {
        entry.remove("buffers");
    } else {
        entry.insert("buffers".into(), Value::Array(buffers));
    }
}

/// The widgets in `shown`, those they refer to, directly or through others,
/// and the links (`jslink`, `jsdlink`) between any of them. The references
/// are followed as the app's `referencedIds` follows them; the links are
/// the server's own addition.
fn referenced<'a>(
    shown: &[String],
    all: impl Iterator<Item = &'a String>,
    entry: impl Fn(&str) -> Option<Entry<'a>>,
) -> BTreeSet<String> {
    let mut queue: Vec<String> = shown.to_vec();
    let mut found = BTreeSet::new();
    // A link has no view and no widget names it: it is found by its ends.
    let links: Vec<(&String, [&str; 2])> = all
        .filter_map(|id| Some((id, link_ends(entry(id)?)?)))
        .collect();
    loop {
        while let Some(id) = queue.pop() {
            if found.contains(&id) {
                continue;
            }
            if let Some(w) = entry(&id) {
                if let Some(state) = w.state() {
                    refs_in(state, &mut queue);
                }
                found.insert(id);
            }
        }
        queue.extend(
            links
                .iter()
                .filter(|(id, ends)| {
                    !found.contains(*id) && ends.iter().all(|&e| found.contains(e))
                })
                .map(|(id, _)| (*id).clone()),
        );
        if queue.is_empty() {
            return found;
        }
    }
}

/// The widget ids a saved state names: `"IPY_MODEL_<id>"` strings, and the
/// `model_id` of the views an Output widget holds.
fn refs_in(object: &Map<String, Value>, out: &mut Vec<String>) {
    if let Some(Value::String(id)) = object.get("model_id") {
        out.push(id.clone());
    }
    object.values().for_each(|v| refs(v, out));
}

fn refs(v: &Value, out: &mut Vec<String>) {
    match v {
        Value::String(s) => {
            if let Some(id) = s.strip_prefix("IPY_MODEL_") {
                out.push(id.to_string());
            }
        }
        Value::Array(a) => a.iter().for_each(|v| refs(v, out)),
        Value::Object(m) => refs_in(m, out),
        _ => {}
    }
}

/// Equal, numbers by value: a kernel's `1.0` is `1` once a JavaScript
/// client has written it.
fn same_value(a: &Value, b: &Value) -> bool {
    match (a, b) {
        (Value::Number(a), Value::Number(b)) => a == b || a.as_f64() == b.as_f64(),
        (Value::Array(a), Value::Array(b)) => {
            a.len() == b.len() && a.iter().zip(b).all(|(a, b)| same_value(a, b))
        }
        (Value::Object(a), Value::Object(b)) => same_map(a, b),
        _ => a == b,
    }
}

/// [`same`] for saved entries, whose buffers may be in any order.
fn same_entry(a: Option<&Value>, b: Option<&Value>) -> bool {
    let (Some(a @ Value::Object(x)), Some(b @ Value::Object(y))) = (a, b) else {
        return same(a, b);
    };
    let rest = |m: &Map<String, Value>| {
        let mut m = m.clone();
        m.remove("buffers");
        m
    };
    same_map(&rest(x), &rest(y)) && buffers(a) == buffers(b)
}

fn same(a: Option<&Value>, b: Option<&Value>) -> bool {
    match (a, b) {
        (Some(a), Some(b)) => same_value(a, b),
        _ => a.is_none() && b.is_none(),
    }
}

fn same_map(a: &Map<String, Value>, b: &Map<String, Value>) -> bool {
    a.len() == b.len() && a.iter().all(|(k, v)| same(Some(v), b.get(k)))
}

#[cfg(test)]
pub(super) mod tests {
    use super::*;

    /// A change as a `comm_open` of `name` with `state` gives it.
    fn open(name: &str, mut state: Value) -> WidgetChange {
        state["_model_name"] = json!(name);
        WidgetChange {
            opened: true,
            ..update(state)
        }
    }

    pub(super) fn update(state: Value) -> WidgetChange {
        let Value::Object(state) = state else {
            panic!("an object")
        };
        WidgetChange {
            keys: state.keys().cloned().collect(),
            state,
            ..Default::default()
        }
    }

    fn closed() -> WidgetChange {
        WidgetChange {
            closed: true,
            ..Default::default()
        }
    }

    fn changes<const N: usize>(c: [(&str, WidgetChange); N]) -> WidgetChanges {
        c.map(|(id, c)| (id.to_string(), c)).into()
    }

    /// `metadata.widgets` holding `entries`.
    fn file(entries: &[(&str, Value)]) -> Value {
        let state: Map<String, Value> = entries
            .iter()
            .map(|(id, e)| (id.to_string(), e.clone()))
            .collect();
        json!({MIME: {"state": state, "version_major": 2, "version_minor": 0}})
    }

    fn entry(change: &WidgetChange) -> Value {
        whole(change).unwrap()
    }

    fn slider(value: i64) -> WidgetChange {
        open("IntSliderModel", json!({ "value": value }))
    }

    struct Case {
        name: &'static str,
        current: Option<Value>,
        before: Option<Value>,
        cell: WidgetChanges,
        known: WidgetChanges,
        shown: Vec<&'static str>,
        replaced: Vec<&'static str>,
        want: Option<Option<Value>>,
    }

    /// The notebook's path.
    const P: &str = "nb.ipynb";

    fn heard(known: WidgetChanges) -> Heard {
        let mut heard = Heard::default();
        for (id, w) in known {
            let size = change_size(&w);
            heard.keep(&id, Held::Known(w), size);
        }
        heard
    }

    fn removed(heard: &Heard) -> BTreeMap<&str, &Value> {
        let mut found = BTreeMap::new();
        for (id, k) in &heard.widgets {
            if let Held::Removed(e) = &k.held {
                found.insert(id.as_str(), e);
            }
        }
        found
    }

    fn ids(ids: &[&str]) -> Vec<String> {
        ids.iter().map(|s| s.to_string()).collect()
    }

    #[test]
    fn merge_rules() {
        let s = |v| entry(&slider(v));
        let one = |v| Some(file(&[("a", s(v))]));
        let boxed = open("VBoxModel", json!({"children": ["IPY_MODEL_a"]}));
        let out = open(
            "OutputModel",
            json!({"outputs": [{"data": {"application/vnd.jupyter.widget-view+json": {"model_id": "a"}}}]}),
        );
        let link = open(
            "LinkModel",
            json!({"source": ["IPY_MODEL_a", "value"], "target": ["IPY_MODEL_b", "value"]}),
        );
        let mut dlink = link.clone();
        dlink
            .state
            .insert("_model_name".into(), json!("DirectionalLinkModel"));
        let case = |name, current: Option<Value>, cell, known, shown, want| Case {
            name,
            before: current.clone(),
            current,
            cell,
            known,
            shown,
            replaced: vec![],
            want,
        };
        let replaced = |name, current: Option<Value>, shown, want| Case {
            replaced: vec!["a"],
            ..case(name, current, changes([]), changes([]), shown, want)
        };
        let cases = [
            case(
                "a new shown widget is written",
                None,
                changes([("a", slider(1))]),
                changes([("a", slider(1))]),
                vec!["a"],
                Some(one(1)),
            ),
            case(
                "a widget made in an earlier cell and shown now is written",
                None,
                changes([]),
                changes([("a", slider(1))]),
                vec!["a"],
                Some(one(1)),
            ),
            case(
                "a widget nothing shows is not",
                None,
                changes([("a", slider(1))]),
                changes([("a", slider(1))]),
                vec![],
                None,
            ),
            case(
                "one with no model name is not",
                None,
                changes([("a", update(json!({"value": 1})))]),
                changes([("a", update(json!({"value": 1})))]),
                vec!["a"],
                None,
            ),
            case(
                "children and Output widgets' views are kept with their parent",
                None,
                changes([]),
                changes([("a", slider(1)), ("v", boxed.clone()), ("o", out.clone())]),
                vec!["v", "o"],
                Some(Some(file(&[
                    ("a", s(1)),
                    ("o", entry(&out)),
                    ("v", entry(&boxed)),
                ]))),
            ),
            case(
                "an Output widget shown alone keeps what its views name",
                None,
                changes([]),
                changes([("a", slider(1)), ("o", out.clone())]),
                vec!["o"],
                Some(Some(file(&[("a", s(1)), ("o", entry(&out))]))),
            ),
            case(
                "a link between two kept widgets is kept",
                None,
                changes([]),
                changes([("a", slider(1)), ("b", slider(2)), ("l", link.clone())]),
                vec!["a", "b"],
                Some(Some(file(&[("a", s(1)), ("b", s(2)), ("l", entry(&link))]))),
            ),
            case(
                "a link with one end gone is not",
                None,
                changes([]),
                changes([("a", slider(1)), ("l", link.clone())]),
                vec!["a"],
                Some(one(1)),
            ),
            case(
                "an entry in the file gets only the cell's changes",
                Some(file(&[(
                    "a",
                    entry(&open("IntSliderModel", json!({"value": 7, "max": 10}))),
                )])),
                changes([("a", update(json!({"max": 20})))]),
                changes([("a", slider(1))]),
                vec!["a"],
                Some(Some(file(&[(
                    "a",
                    entry(&open("IntSliderModel", json!({"value": 7, "max": 20}))),
                )]))),
            ),
            case(
                "an entry the cell didn't change stays as a person left it",
                one(7),
                changes([]),
                changes([("a", slider(1))]),
                vec!["a"],
                None,
            ),
            Case {
                name: "an entry written while the cell ran stays",
                current: one(7),
                before: one(1),
                cell: changes([("a", update(json!({"value": 2})))]),
                known: changes([("a", slider(2))]),
                shown: vec!["a"],
                replaced: vec![],
                want: None,
            },
            Case {
                name: "also when the cell closed the widget",
                current: one(7),
                before: one(1),
                cell: changes([("a", closed())]),
                known: changes([]),
                shown: vec![],
                replaced: vec![],
                want: None,
            },
            case(
                "a shown widget the file lacks is written from what is known",
                Some(file(&[])),
                changes([]),
                changes([("a", slider(1))]),
                vec!["a"],
                Some(one(1)),
            ),
            replaced(
                "what replaced outputs showed goes, whoever wrote it",
                one(7),
                vec![],
                Some(None),
            ),
            replaced("unless something shows it", one(7), vec!["a"], None),
            case(
                "widgets that are no object are left alone",
                Some(json!(3)),
                changes([]),
                changes([("a", slider(1))]),
                vec!["a"],
                None,
            ),
            case(
                "a closed widget goes",
                one(1),
                changes([("a", closed())]),
                changes([]),
                vec!["a"],
                Some(None),
            ),
            case(
                "an entry no output showed before or shows now is the app's",
                one(1),
                changes([]),
                changes([("a", slider(1))]),
                vec![],
                None,
            ),
            case(
                "a widget the server doesn't know stays",
                Some(file(&[("z", s(9))])),
                changes([("a", slider(1))]),
                changes([("a", slider(1))]),
                vec!["a"],
                Some(Some(file(&[("a", s(1)), ("z", s(9))]))),
            ),
            case(
                "other keys are kept",
                Some(json!({"other": 1, MIME: {"state": {}, "extra": 2}})),
                changes([]),
                changes([("a", slider(1))]),
                vec!["a"],
                Some(Some(
                    json!({"other": 1, MIME: {"state": {"a": s(1)}, "extra": 2}}),
                )),
            ),
            case(
                "state this server can't read is left alone",
                Some(json!({MIME: {"state": 3}})),
                changes([]),
                changes([("a", slider(1))]),
                vec!["a"],
                None,
            ),
            case(
                "a directional link between two kept widgets is kept",
                None,
                changes([]),
                changes([("a", slider(1)), ("b", slider(2)), ("l", dlink.clone())]),
                vec!["a", "b"],
                Some(Some(file(&[
                    ("a", s(1)),
                    ("b", s(2)),
                    ("l", entry(&dlink)),
                ]))),
            ),
            case(
                "a widget opened again replaces the entry whole",
                Some(file(&[(
                    "a",
                    entry(&open("IntSliderModel", json!({"value": 7, "max": 10}))),
                )])),
                changes([("a", slider(1))]),
                changes([("a", slider(1))]),
                vec!["a"],
                Some(one(1)),
            ),
        ];
        for c in cases {
            let shown: Vec<String> = c.shown.iter().map(|s| s.to_string()).collect();
            let mut heard = heard(c.known.clone());
            // The cell's changes arrive with the file as it was, and the
            // cell ends with it as it is.
            heard.arrive(P, c.before.as_ref(), c.cell);
            let changes = heard.end_turn(P, c.current.as_ref(), WidgetChanges::new());
            let replaced: Vec<String> = c.replaced.iter().map(|s| s.to_string()).collect();
            let run = Run {
                doc: P,
                current: c.current.as_ref(),
                changes: &changes,
                shown: &shown,
                added: &shown,
                replaced: &replaced,
            };
            assert_eq!(run.merge(&mut heard), c.want, "{}", c.name);
        }
    }

    /// A cell's changes as they arrive, with the file as it is then.
    #[test]
    fn a_write_drops_only_what_came_before_it() {
        let s = |v| entry(&slider(v));
        let value = |v| changes([("a", update(json!({ "value": v })))]);
        let (start, app) = (file(&[("a", s(1))]), file(&[("a", s(42))]));
        let end = |steps: Vec<(&Value, WidgetChanges)>, last: &Value| {
            // A closed widget is forgotten as the close arrives.
            let closed = steps.iter().any(|(_, new)| new.values().any(|c| c.closed));
            let mut known = changes([("a", slider(100))]);
            known.retain(|_, _| !closed);
            let mut heard = heard(known);
            heard.arrive(P, Some(&start), WidgetChanges::new());
            for (now, new) in steps {
                heard.arrive(P, Some(now), new);
            }
            let changes = heard.end_turn(P, Some(last), WidgetChanges::new());
            let shown = ["a".to_string()];
            let run = Run {
                doc: P,
                current: Some(last),
                changes: &changes,
                shown: &shown,
                added: &shown,
                replaced: &[],
            };
            run.merge(&mut heard)
        };
        // The app wrote, then the kernel changed it: the kernel's.
        assert_eq!(
            end(vec![(&start, value(5)), (&app, value(100))], &app),
            Some(Some(file(&[("a", s(100))])))
        );
        // The kernel changed it, then the app wrote: the app's.
        assert_eq!(end(vec![(&start, value(5))], &app), None);
        // A close after the app's write.
        assert_eq!(
            end(vec![(&app, changes([("a", closed())]))], &app),
            Some(None)
        );
        // A close before it.
        assert_eq!(end(vec![(&start, changes([("a", closed())]))], &app), None);
        // The app removed it, and the kernel changed it after: back it is.
        let gone = file(&[]);
        assert_eq!(
            end(vec![(&gone, value(100))], &gone),
            Some(Some(file(&[("a", s(100))])))
        );
    }

    /// Whether a change to `value` is still pending after the app rewrote
    /// `before` as each of `after`.
    fn pending_after(before: &Value, after: &[&Value]) -> Vec<bool> {
        let mut heard = Heard::default();
        let change = changes([("a", update(json!({"value": 5})))]);
        heard.arrive(P, Some(before), change);
        let pending = |now: &&Value| {
            heard.arrive(P, Some(now), WidgetChanges::new());
            heard.turns[P].pending.contains_key("a")
        };
        after.iter().map(pending).collect()
    }

    #[test]
    fn buffers_in_another_order_are_no_write() {
        let buffer =
            |key: &str, data: &str| json!({"data": data, "encoding": "base64", "path": [key]});
        let with = |buffers: Value| {
            let mut e = entry(&slider(1));
            e["buffers"] = buffers;
            file(&[("a", e)])
        };
        let before = with(json!([buffer("x", "AA=="), buffer("y", "AA==")]));
        let turned = with(json!([buffer("y", "AA=="), buffer("x", "AA==")]));
        // A write of nothing but a buffer is a write.
        let other = with(json!([buffer("y", "AA=="), buffer("x", "AQ==")]));
        assert_eq!(pending_after(&before, &[&turned, &other]), [true, false]);
    }

    /// The ids of what the cell still has to apply.
    fn pending(heard: &Heard) -> Vec<&str> {
        heard.turns[P].pending.keys().map(String::as_str).collect()
    }

    /// An entry that went and came back as it was is no write.
    #[test]
    fn an_entry_that_went_is_no_newer_value() {
        let (there, gone) = (file(&[("a", entry(&slider(1)))]), file(&[]));
        assert_eq!(pending_after(&there, &[&gone, &there]), [true, true]);
    }

    /// Only entries the server holds and the file lacks take a change in
    /// place of the file; a close still takes their links.
    #[test]
    fn what_stays_pending_is_for_the_file() {
        let e = entry(&slider(1));
        let holding = |ids: &[&str]| {
            let mut heard = Heard::default();
            for id in ids {
                heard.keep(id, Held::Removed(e.clone()), entry_size(&e));
            }
            heard
        };
        let value = update(json!({"value": 5}));
        let mut heard = holding(&["back", "gone", "shut"]);
        let now = file(&[("back", e.clone())]);
        let new = [
            ("back", value.clone()),
            ("gone", value.clone()),
            ("new", value.clone()),
            ("shut", closed()),
        ];
        heard.arrive(P, Some(&now), changes(new));
        assert_eq!(pending(&heard), ["back", "new", "shut"]);
        assert_eq!(removed(&heard)["gone"]["state"]["value"], 5);
        // A removal takes the change with it.
        let now = file(&[("a", e.clone())]);
        let mut heard = Heard::default();
        heard.arrive(P, Some(&now), changes([("a", value)]));
        without(&now, &ids(&["a"]), &[], P, &mut heard).unwrap();
        assert_eq!(pending(&heard), Vec::<&str>::new());
        assert_eq!(removed(&heard)["a"]["state"]["value"], 5);
    }

    /// Numbers compare by value, in lists too.
    #[test]
    fn an_entry_written_with_the_same_content_drops_nothing() {
        let with = |v: Value| file(&[("a", entry(&open("M", json!({ "value": v }))))]);
        let before = with(json!([1.0, {"x": 2.0}]));
        let (same, other) = (with(json!([1, {"x": 2}])), with(json!([1, {"x": 3}])));
        assert_eq!(pending_after(&before, &[&same, &other]), [true, false]);
    }

    #[test]
    fn dropped_outputs_take_what_only_they_showed() {
        let boxed = entry(&open("VBoxModel", json!({"children": ["IPY_MODEL_a"]})));
        let link = entry(&open(
            "LinkModel",
            json!({"source": ["IPY_MODEL_a", "value"], "target": ["IPY_MODEL_b", "value"]}),
        ));
        let widgets = file(&[
            ("v", boxed),
            ("a", entry(&slider(1))),
            ("b", entry(&slider(2))),
            ("l", link),
            ("z", entry(&slider(3))),
        ]);
        let left = |dropped: &[&str], kept: &[&str]| {
            let mut heard = Heard::default();
            without(&widgets, &ids(dropped), &ids(kept), P, &mut heard).map(|w| {
                let w = w.unwrap();
                let mut left: Vec<String> = entries(Some(&w)).unwrap().keys().cloned().collect();
                left.sort();
                // What went is kept, as it was.
                for (id, e) in removed(&heard) {
                    assert_eq!(Some(e), entries(Some(&widgets)).unwrap().get(id));
                }
                let gone = removed(&heard).into_keys().map(str::to_string);
                let mut all: Vec<String> = gone.chain(left.clone()).collect();
                all.sort();
                assert_eq!(all, ids(&["a", "b", "l", "v", "z"]));
                left
            })
        };
        // The box, its child, and the link between two that go.
        assert_eq!(left(&["v", "b"], &[]), Some(ids(&["z"])));
        // What another output still shows stays.
        assert_eq!(left(&["v"], &["a"]), Some(ids(&["a", "b", "l", "z"])));
        assert_eq!(left(&["a"], &["v"]), None);
        assert_eq!(left(&[], &[]), None);
        // A link goes with either of its ends.
        assert_eq!(left(&["a"], &["b", "z"]), Some(ids(&["b", "v", "z"])));
        let odd = without(&json!(3), &ids(&["a"]), &[], P, &mut Heard::default());
        assert_eq!(odd, None);
    }

    #[test]
    fn a_change_reaches_a_removed_entry_and_a_close_forgets_it() {
        let known = Known::default();
        let mut app = entry(&slider(1));
        app["state"] = json!({});
        let size = entry_size(&app);
        known.lock().unwrap().keep("a", Held::Removed(app), size);
        remember(&known, "a", &update(json!({"value": 5})));
        assert_eq!(
            removed(&known.lock().unwrap())["a"]["state"],
            json!({"value": 5})
        );
        remember(&known, "a", &closed());
        assert!(known.lock().unwrap().is_empty());
    }

    /// A removed entry says what its widget holds, over what was heard,
    /// and is still kept once it is back.
    #[test]
    fn a_removed_entry_is_put_back_and_kept() {
        let boxed = |child: &str| {
            let children = [format!("IPY_MODEL_{child}")];
            open("VBoxModel", json!({ "children": children }))
        };
        let (a, b) = (("a", slider(1)), ("b", slider(2)));
        let mut heard = heard(changes([("v", boxed("a")), a, b]));
        let gone = entry(&boxed("b"));
        let size = entry_size(&gone);
        heard.keep("v", Held::Removed(gone), size);
        let (empty, shown) = (file(&[]), ids(&["v"]));
        let run = Run {
            doc: P,
            current: Some(&empty),
            changes: &changes([]),
            shown: &shown,
            added: &shown,
            replaced: &[],
        };
        let next = run.merge(&mut heard).unwrap().unwrap();
        let want = file(&[("b", entry(&slider(2))), ("v", entry(&boxed("b")))]);
        assert_eq!(next, want);
        assert_eq!(removed(&heard)["v"], &entry(&boxed("b")));
    }

    /// What [`Heard::size`] should be.
    pub(super) fn measured(heard: &Heard) -> usize {
        let of = |k: &Kept| match &k.held {
            Held::Known(w) => change_size(w),
            Held::Removed(e) => entry_size(e),
        };
        heard.widgets.values().map(of).sum()
    }

    fn text(len: usize) -> WidgetChange {
        open("M", json!({ "v": "x".repeat(len) }))
    }

    pub(super) fn held(heard: &Heard) -> Vec<&str> {
        heard.ids().map(String::as_str).collect()
    }

    #[test]
    fn what_changed_longest_ago_goes_over_the_limit() {
        // Two of these fit and three don't.
        let one = change_size(&text(100));
        let mut heard = Heard::limited(2 * one + one / 2);
        heard.change("a", &text(100));
        heard.change("b", &text(100));
        heard.change("a", &update(json!({"v": "y".repeat(100)})));
        assert_eq!(held(&heard), ["a", "b"]);
        heard.change("c", &text(100));
        assert_eq!(held(&heard), ["a", "c"]);
        // What just fits stays.
        let mut exact = Heard::limited(2 * one);
        exact.change("a", &text(100));
        exact.change("b", &text(100));
        assert_eq!(held(&exact), ["a", "b"]);
        assert_eq!(heard.size, measured(&heard));
        // Never the one the change is for, however big.
        heard.change("a", &text(1000));
        assert_eq!(held(&heard), ["a"]);
        heard.change("a", &update(json!({"v": ""})));
        assert_eq!(heard.size, measured(&heard));
        heard.change("a", &closed());
        assert_eq!((heard.size, heard.by_age.len()), (0, 0));
    }

    /// Keys and buffers replaced are no longer counted, in a known widget or
    /// a removed entry.
    #[test]
    fn the_size_kept_follows_each_change() {
        let buffer = |len: usize| WidgetChange {
            keys: ["b".to_string()].into(),
            buffers: [(
                r#"["b"]"#.to_string(),
                json!({"data": "A".repeat(len), "encoding": "base64", "path": ["b"]}),
            )]
            .into(),
            ..Default::default()
        };
        let mut heard = Heard::default();
        heard.change("a", &text(10));
        let gone = entry(&text(10));
        let size = entry_size(&gone);
        heard.keep("r", Held::Removed(gone), size);
        assert_eq!(heard.size, measured(&heard));
        for id in ["a", "r"] {
            for change in [
                buffer(500),
                buffer(20),
                update(json!({"v": "longer than it was", "w": [1, {"x": "y"}]})),
                update(json!({"b": 1})),
                text(3),
            ] {
                heard.change(id, &change);
                assert_eq!(heard.size, measured(&heard), "{id} {change:?}");
            }
        }
    }

    /// What one clear removes is all kept, and what is older goes.
    #[test]
    fn entries_removed_together_are_kept_over_the_limit() {
        let e = entry(&text(100));
        let mut heard = Heard::limited(entry_size(&e));
        heard.change("old", &text(10));
        let widgets = file(&[("a", e.clone()), ("b", e)]);
        // One of them was known until now.
        heard.limit = usize::MAX;
        heard.change("a", &text(100));
        heard.limit = entry_size(&widgets[MIME]["state"]["a"]);
        without(&widgets, &ids(&["a", "b"]), &[], P, &mut heard).unwrap();
        assert_eq!(held(&heard), ["a", "b"]);
        assert_eq!((heard.size, heard.by_age.len()), (measured(&heard), 2));
    }

    /// A rerun closes the box that held `a` and shows a new one: `a` goes
    /// with the old box, as it does when the box just lets go of it.
    #[test]
    fn what_a_replaced_widget_held_is_found_as_it_was() {
        let boxed = |child: &str| {
            let children = [format!("IPY_MODEL_{child}")];
            open("VBoxModel", json!({ "children": children }))
        };
        let now = file(&[("v", entry(&boxed("a"))), ("a", entry(&slider(1)))]);
        let b = ("b", slider(2));
        for (cell, new_box) in [
            (changes([("v", closed()), b.clone()]), "w"),
            (
                changes([
                    ("v", update(json!({"children": ["IPY_MODEL_b"]}))),
                    b.clone(),
                ]),
                "v",
            ),
        ] {
            let mut known = changes([b.clone()]);
            if new_box == "w" {
                known.insert("w".into(), boxed("b"));
            }
            let (replaced, shown) = (ids(&["v"]), ids(&[new_box]));
            let run = Run {
                doc: P,
                current: Some(&now),
                changes: &cell,
                shown: &shown,
                added: &shown,
                replaced: &replaced,
            };
            let next = run.merge(&mut heard(known)).unwrap().unwrap();
            let mut left: Vec<&String> = entries(Some(&next)).unwrap().keys().collect();
            left.sort();
            let mut want = vec!["b", new_box];
            want.sort();
            assert_eq!(left, want);
        }
    }

    #[test]
    fn a_closed_widget_takes_its_links_and_stays_forgotten() {
        let link = open(
            "LinkModel",
            json!({"source": ["IPY_MODEL_a", "value"], "target": ["IPY_MODEL_b", "value"]}),
        );
        let now = file(&[
            ("a", entry(&slider(1))),
            ("b", entry(&slider(2))),
            ("l", entry(&link)),
        ]);
        let shown = ["b".to_string()];
        let run = Run {
            doc: P,
            current: Some(&now),
            changes: &changes([("a", closed())]),
            shown: &shown,
            added: &shown,
            replaced: &[],
        };
        let mut heard = Heard::default();
        let next = run.merge(&mut heard);
        assert_eq!(next, Some(Some(file(&[("b", entry(&slider(2)))]))));
        assert_eq!(removed(&heard).into_keys().collect::<Vec<_>>(), ["l"]);
    }

    /// Each widget is a box of children, or a slider with none.
    #[test]
    fn a_change_takes_only_what_it_lets_go() {
        let boxed = |children: &[&str]| {
            let children: Vec<String> = children.iter().map(|c| format!("IPY_MODEL_{c}")).collect();
            open("VBoxModel", json!({ "children": children }))
        };
        let children = |of: &[&str]| update(json!({ "children": boxed(of).state["children"] }));
        let other = || update(json!({"x": 1}));
        type Widgets = Vec<(&'static str, WidgetChange)>;
        type Ids = &'static [&'static str];
        type Row = (&'static str, Widgets, Widgets, Ids, Ids, Ids);
        let link = || {
            let ends = json!({"source": ["IPY_MODEL_a", "value"],
                "target": ["IPY_MODEL_b", "value"]});
            open("LinkModel", ends)
        };
        // The file, the cell's changes, what replaced outputs showed, what is
        // shown, and what is left.
        let cases: [Row; 15] = [
            (
                "a box keeps its child when another key is set",
                vec![("v", boxed(&["a"])), ("a", slider(1))],
                vec![("v", other())],
                &[],
                &[],
                &["a", "v"],
            ),
            (
                "only the child let go goes",
                vec![
                    ("v", boxed(&["a", "b"])),
                    ("a", slider(1)),
                    ("b", slider(2)),
                ],
                vec![("v", children(&["b"]))],
                &[],
                &[],
                &["b", "v"],
            ),
            (
                "what it shares with one still named stays",
                vec![
                    ("v", boxed(&["a", "b"])),
                    ("a", boxed(&["s"])),
                    ("b", boxed(&["s"])),
                    ("s", slider(1)),
                ],
                vec![("v", children(&["b"]))],
                &[],
                &[],
                &["b", "s", "v"],
            ),
            (
                "a child moved to another box stays",
                vec![("v", boxed(&["a"])), ("w", boxed(&[])), ("a", slider(1))],
                vec![("v", children(&[])), ("w", children(&["a"]))],
                &[],
                &[],
                &["a", "v", "w"],
            ),
            (
                "a changed child that is let go takes its own",
                vec![("v", boxed(&["c"])), ("c", boxed(&["k"])), ("k", slider(1))],
                vec![("v", children(&[])), ("c", other())],
                &[],
                &[],
                &["v"],
            ),
            (
                "a replaced box that changed goes with its children",
                vec![("v", boxed(&["a"])), ("a", slider(1))],
                vec![("v", other())],
                &["v"],
                &[],
                &[],
            ),
            (
                "a closed box's children go",
                vec![("v", boxed(&["a"])), ("a", slider(1))],
                vec![("v", closed())],
                &[],
                &[],
                &[],
            ),
            (
                "a child let go that an output shows stays",
                vec![("v", boxed(&["a"])), ("a", slider(1))],
                vec![("v", children(&[]))],
                &[],
                &["a"],
                &["a", "v"],
            ),
            (
                "boxes that name each other stay when other keys are set",
                vec![("v", boxed(&["c"])), ("c", boxed(&["v"]))],
                vec![("v", other()), ("c", other())],
                &[],
                &[],
                &["c", "v"],
            ),
            (
                "a replaced box that takes a child holds it no longer",
                vec![("v", boxed(&["a"])), ("w", boxed(&[])), ("a", slider(1))],
                vec![("v", children(&[])), ("w", children(&["a"]))],
                &["w"],
                &[],
                &["v"],
            ),
            (
                "also where a box that stays names that one",
                vec![
                    ("v", boxed(&["a"])),
                    ("w", boxed(&["r"])),
                    ("r", boxed(&[])),
                    ("a", slider(1)),
                ],
                vec![("v", children(&[])), ("r", children(&["a"]))],
                &["r"],
                &[],
                &["v", "w"],
            ),
            (
                "a child let go stays in a new box that is shown",
                vec![("v", boxed(&["a"])), ("a", slider(1))],
                vec![("v", children(&[])), ("n", boxed(&["a"]))],
                &[],
                &["n"],
                &["a", "n", "v"],
            ),
            (
                "a link stays with its ends, one shown and one moved",
                vec![
                    ("v", boxed(&["a", "b"])),
                    ("w", boxed(&[])),
                    ("a", slider(1)),
                    ("b", slider(2)),
                    ("l", link()),
                ],
                vec![("v", children(&[])), ("w", children(&["a"]))],
                &[],
                &["b"],
                &["a", "b", "l", "v", "w"],
            ),
            (
                "a link doesn't keep a child let go",
                vec![
                    ("v", boxed(&["a", "b"])),
                    ("a", slider(1)),
                    ("b", slider(2)),
                    ("l", link()),
                ],
                vec![("v", children(&["b"]))],
                &[],
                &[],
                &["b", "v"],
            ),
            (
                "a child let go stays in a box the cell didn't change",
                vec![("v", boxed(&["a"])), ("w", boxed(&["a"])), ("a", slider(1))],
                vec![("v", closed())],
                &[],
                &[],
                &["a", "w"],
            ),
        ];
        for (name, now, cell, replaced, shown, left) in cases {
            let now: Vec<(&str, Value)> = now.iter().map(|(id, w)| (*id, entry(w))).collect();
            let now = file(&now);
            let cell: WidgetChanges = cell
                .into_iter()
                .map(|(id, c)| (id.to_string(), c))
                .collect();
            let (replaced, shown) = (ids(replaced), ids(shown));
            let run = Run {
                doc: P,
                current: Some(&now),
                changes: &cell,
                shown: &shown,
                added: &shown,
                replaced: &replaced,
            };
            let next = run.merge(&mut Heard::default());
            // `None` leaves the file as it was.
            let next = next.unwrap_or_else(|| Some(now.clone()));
            let mut found: Vec<&String> = entries(next.as_ref())
                .into_iter()
                .flatten()
                .map(|(id, _)| id)
                .collect();
            found.sort();
            assert_eq!(found, left, "{name}");
        }
    }

    /// Taking the last entry takes the state object, and `metadata.widgets`,
    /// unless they hold something else.
    #[test]
    fn a_state_left_empty_goes() {
        let a = entry(&slider(1));
        let take = |widgets: &Value| {
            without(widgets, &ids(&["a"]), &[], P, &mut Heard::default()).unwrap()
        };
        let alone = file(&[("a", a.clone())]);
        assert_eq!(take(&alone), None);
        let mut beside = alone.clone();
        beside["other"] = json!(1);
        assert_eq!(take(&beside), Some(json!({"other": 1})));
        let mut extra = alone;
        extra[MIME]["extra"] = json!(2);
        let mut want = file(&[]);
        want[MIME]["extra"] = json!(2);
        assert_eq!(take(&extra), Some(want));
    }

    #[test]
    fn buffers_keep_path_order_and_compare_by_path() {
        let buffer = |key: &str| json!({"data": "AA==", "encoding": "base64", "path": [key]});
        let mut w = entry(&open("M", json!({})));
        w["buffers"] = json!([buffer("y")]);
        let mut change = update(json!({}));
        change.keys.insert("x".into());
        change.buffers.insert(r#"["x"]"#.into(), buffer("x"));
        apply(&mut w, &change);
        assert_eq!(w["buffers"], json!([buffer("x"), buffer("y")]));
        let mut turned = w.clone();
        turned["buffers"] = json!([buffer("y"), buffer("x")]);
        assert!(same_entry(Some(&w), Some(&turned)));
    }

    #[test]
    fn a_change_replaces_a_keys_buffers() {
        let buffer =
            |data: &str, key: &str| json!({"data": data, "encoding": "base64", "path": [key]});
        let mut w = entry(&open("M", json!({"v": 1})));
        w["buffers"] = json!([buffer("AA==", "x"), buffer("AQ==", "y")]);
        let mut change = update(json!({}));
        change.keys.insert("x".into());
        change
            .buffers
            .insert(r#"["x"]"#.into(), buffer("Ag==", "x"));
        apply(&mut w, &change);
        assert_eq!(
            w["buffers"],
            json!([buffer("Ag==", "x"), buffer("AQ==", "y")])
        );
        // A plain value that became a buffer is gone.
        let mut change = update(json!({}));
        change.keys.insert("v".into());
        change
            .buffers
            .insert(r#"["v"]"#.into(), buffer("Aw==", "v"));
        apply(&mut w, &change);
        assert_eq!(w["state"], json!({"_model_name": "M"}));
        apply(&mut w, &update(json!({"v": 1})));
        // Both set to plain values: no buffers are left.
        apply(&mut w, &update(json!({"x": 2, "y": 3})));
        assert_eq!(w.get("buffers"), None);
        assert_eq!(
            w["state"],
            json!({"_model_name": "M", "v": 1, "x": 2, "y": 3})
        );
    }
}

/// Room runs, on the fake kernel.
#[cfg(test)]
mod run_tests {
    use super::MIME;
    use crate::collab::{notebook_room_id, send_to_notebook_room, Cmd};
    use crate::execute::{CellWidgets, RoomCmd, Selector};
    use crate::restart::testing::Fake;
    use ganymede_documents::schema;
    use serde_json::{json, Value};
    use std::path::{Path, PathBuf};
    use std::time::Duration;

    const VIEW: &str = "application/vnd.jupyter.widget-view+json";

    fn open(id: &str, value: i64) -> String {
        let state = json!({"_model_name": "IntSliderModel", "_model_module": "c",
            "_model_module_version": "2", "value": value, "max": 100});
        let content = json!({"comm_id": id, "target_name": "jupyter.widget",
            "data": {"state": state, "buffer_paths": []}});
        format!("comm_open {content}")
    }

    fn set(id: &str, key: &str, value: i64) -> String {
        let content = json!({"comm_id": id,
            "data": {"method": "update", "state": {key: value}, "buffer_paths": []}});
        format!("comm_msg {content}")
    }

    fn show(id: &str) -> String {
        let data = json!({ VIEW: {"model_id": id, "version_major": 2, "version_minor": 0} });
        format!("display_data {}", json!({"data": data, "metadata": {}}))
    }

    fn script(lines: &[String]) -> String {
        format!("script\n{}", lines.join("\n"))
    }

    struct Server {
        dir: tempfile::TempDir,
        file: PathBuf,
        fake: Fake,
        kernel: String,
    }

    /// A notebook whose code cells `c0`, `c1`, ... hold `sources`.
    fn notebook(sources: &[String]) -> Value {
        let cells: Vec<Value> = sources
            .iter()
            .enumerate()
            .map(|(i, source)| {
                json!({"cell_type": "code", "id": format!("c{i}"), "source": source,
                    "metadata": {}, "outputs": [], "execution_count": null})
            })
            .collect();
        json!({"cells": cells, "metadata": {}, "nbformat": 4, "nbformat_minor": 5})
    }

    /// An entry as an app writes it: no `_model_*` keys in the state, and
    /// none holding their default (`value` 0, `max` 100).
    fn app_shaped(entry: &mut Value) {
        let state = entry["state"].as_object_mut().unwrap();
        state.retain(|k, v| {
            let default = (k == "value" && *v == 0) || (k == "max" && *v == 100);
            !k.starts_with("_model") && !default
        });
    }

    /// The entry an app saves for a slider at `value`.
    fn app_slider(value: i64) -> Value {
        let mut entry = json!({"model_name": "IntSliderModel", "model_module": "c",
            "model_module_version": "2", "state": {"value": value}});
        app_shaped(&mut entry);
        entry
    }

    /// The line of a script that holds it until [`Server::go`].
    const WAIT: &str = "wait {go}";

    fn waiting() -> String {
        format!("stream {}", json!({"name": "stdout", "text": "waiting"}))
    }

    /// Replace `cell`'s source in the room.
    fn edit(cell: &'static str, source: String) -> Cmd {
        Cmd::With(Box::new(move |room| {
            room.edit(|txn, roots| {
                let cell = schema::find_cell(txn, roots, cell).unwrap();
                ganymede_documents::yrs::Map::insert(&cell, txn, "source", source.as_str());
            })
            .1
        }))
    }

    impl Server {
        /// Serving `nb.ipynb`, whose cells `c0`, `c1`, ... hold `sources`.
        async fn new(sources: &[String]) -> Server {
            Server::with(notebook(sources)).await
        }

        async fn with(nb: Value) -> Server {
            let dir = tempfile::tempdir().unwrap();
            let fake = Fake::new(dir.path());
            let go = dir.path().join("go");
            let file = dir.path().join("nb.ipynb");
            let nb = nb.to_string().replace("{go}", go.to_str().unwrap());
            std::fs::write(&file, nb).unwrap();
            let kernels = &fake.state.kernels;
            let kernel = kernels.start(Some("fake"), None).await.unwrap().id;
            Server {
                dir,
                file,
                fake,
                kernel,
            }
        }

        /// Let a script held at [`WAIT`] go on.
        fn go(&self) {
            std::fs::write(self.dir.path().join("go"), "").unwrap();
        }

        async fn run_in(&self, path: &str, cell: &str) -> bool {
            let end = crate::execute::run_and_wait(
                &self.fake.state,
                path,
                &self.kernel,
                vec![cell.into()],
                "test".into(),
                Duration::from_secs(30),
                None,
            )
            .await
            .unwrap();
            assert!(end.finished);
            end.all_ok
        }

        async fn run(&self, cell: &str) -> bool {
            self.run_in("nb.ipynb", cell).await
        }

        /// Run `cell`, and once it shows "waiting", do `meanwhile` and
        /// let it go on.
        async fn run_while(&self, cell: &str, meanwhile: impl std::future::Future<Output = ()>) {
            let (ok, ()) = tokio::join!(self.run(cell), async {
                self.shows("\"waiting\"").await;
                meanwhile.await;
                self.go();
            });
            assert!(ok);
        }

        async fn room_of(&self, path: &str, cmd: Cmd) {
            let state = &self.fake.state;
            let room = notebook_room_id(&state.collab, &state.contents, path)
                .await
                .unwrap();
            send_to_notebook_room(&state.collab, &state.contents, &room, cmd)
                .await
                .expect("a room");
        }

        async fn room(&self, cmd: Cmd) {
            self.room_of("nb.ipynb", cmd).await
        }

        /// `metadata.widgets` as the room of `path` has it.
        async fn widgets_of(&self, path: &str) -> Option<Value> {
            let (tx, rx) = tokio::sync::oneshot::channel();
            self.room_of(
                path,
                Cmd::With(Box::new(move |room| {
                    let (found, fx) = room.edit(|txn, roots| {
                        schema::widgets(txn, roots).map(|a| schema::any_to_json(&a))
                    });
                    let _ = tx.send(found);
                    fx
                })),
            )
            .await;
            rx.await.unwrap()
        }

        async fn widgets(&self) -> Option<Value> {
            self.widgets_of("nb.ipynb").await
        }

        /// Write the state as an open app does, with widget `id`'s `value`.
        async fn app_sets(&self, id: &str, value: i64) {
            let mut widgets = self.widgets().await.expect("saved state");
            widgets[MIME]["state"][id]["state"]["value"] = json!(value);
            for entry in widgets[MIME]["state"].as_object_mut().unwrap().values_mut() {
                app_shaped(entry);
            }
            self.room(Cmd::With(Box::new(move |room| {
                room.edit(|txn, roots| schema::set_widgets(txn, roots, Some(widgets)))
                    .1
            })))
            .await;
        }

        /// Widget `id`'s whole entry.
        async fn entry_of(&self, id: &str) -> Value {
            self.widgets().await.expect("saved state")[MIME]["state"][id].clone()
        }

        async fn state_of(&self, id: &str) -> Value {
            self.widgets().await.expect("saved state")[MIME]["state"][id]["state"].clone()
        }

        async fn ids(&self) -> Vec<String> {
            let state = self.widgets().await.expect("saved state")[MIME]["state"].clone();
            state.as_object().unwrap().keys().cloned().collect()
        }

        async fn sorted_ids(&self) -> Vec<String> {
            if self.widgets().await.is_none() {
                return Vec::new();
            }
            let mut ids = self.ids().await;
            ids.sort();
            ids
        }

        /// Wait until the room shows `text` in some output.
        async fn shows(&self, text: &str) {
            for _ in 0..1000 {
                let state = &self.fake.state;
                let nb = crate::mcp::notebook_with_led(state, "nb.ipynb").await;
                if nb
                    .is_some_and(|(nb, _)| serde_json::to_string(&nb.cells).unwrap().contains(text))
                {
                    return;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
            panic!("never showed {text}");
        }
    }
    /// `metadata` of the file once the room has saved `cell`'s run `count`.
    async fn saved(file: &Path, cell: usize, count: i64) -> Value {
        for _ in 0..1000 {
            let nb: Value = serde_json::from_slice(&std::fs::read(file).unwrap()).unwrap();
            if nb["cells"][cell]["execution_count"] == count {
                return nb["metadata"].clone();
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        panic!("never saved");
    }

    #[tokio::test]
    async fn a_run_saves_the_state_of_what_its_outputs_show() {
        let s = Server::new(&[
            script(&[open("a", 1), show("a")]),
            script(&[set("a", "value", 5)]),
        ])
        .await;
        assert!(s.run("c0").await);
        let metadata = saved(&s.file, 0, 1).await;
        let a = &metadata["widgets"][MIME]["state"]["a"];
        assert_eq!(a["model_name"], "IntSliderModel");
        assert_eq!(a["state"]["value"], 1);
        assert_eq!(metadata["widgets"][MIME]["version_major"], 2);
        // A later cell changes the same widget.
        assert!(s.run("c1").await);
        let metadata = saved(&s.file, 1, 2).await;
        assert_eq!(metadata["widgets"][MIME]["state"]["a"]["state"]["value"], 5);
    }

    /// `c0` makes and shows slider `a`; `c1` runs `then`.
    async fn slider_then(then: &[String]) -> Server {
        let s = Server::new(&[script(&[open("a", 1), show("a")]), script(then)]).await;
        assert!(s.run("c0").await);
        s
    }

    #[tokio::test]
    async fn the_kernels_change_after_an_apps_write_wins() {
        let s = slider_then(&[
            set("a", "value", 5),
            waiting(),
            WAIT.into(),
            set("a", "value", 100),
        ])
        .await;
        s.run_while("c1", s.app_sets("a", 5)).await;
        assert_eq!(s.state_of("a").await["value"], 100);
    }

    #[tokio::test]
    async fn a_close_after_an_apps_write_removes_the_entry() {
        let close = format!("comm_close {}", json!({"comm_id": "a"}));
        let s = slider_then(&[waiting(), WAIT.into(), close]).await;
        s.run_while("c1", s.app_sets("a", 42)).await;
        // The state object goes with its last entry, though an app wrote it.
        assert_eq!(s.widgets().await, None);
    }

    /// A change reaches the room about a second later, with no message after
    /// it: before what an app writes then.
    #[tokio::test(start_paused = true)]
    async fn an_apps_write_after_the_kernels_change_wins() {
        let s = slider_then(&[
            set("a", "value", 5),
            set("a", "value", 6),
            waiting(),
            WAIT.into(),
        ])
        .await;
        s.run_while("c1", async {
            tokio::time::sleep(Duration::from_secs(2)).await; // allow-sleep: paused clock
            s.app_sets("a", 42).await;
        })
        .await;
        assert_eq!(s.state_of("a").await["value"], 42);
    }

    #[tokio::test]
    async fn a_cell_deleted_while_it_ran_still_saves() {
        let s = slider_then(&[set("a", "value", 5), waiting(), WAIT.into()]).await;
        s.run_while(
            "c1",
            s.room(Cmd::With(Box::new(|room| {
                room.edit(|txn, roots| assert!(crate::room_ops::delete(txn, roots, "c1")))
                    .1
            }))),
        )
        .await;
        assert_eq!(s.state_of("a").await["value"], 5);
    }

    #[tokio::test]
    async fn a_widget_closed_by_the_run_that_made_it_is_not_saved() {
        let close = format!("comm_close {}", json!({"comm_id": "a"}));
        let s = Server::new(&[script(&[open("a", 1), show("a"), close])]).await;
        assert!(s.run("c0").await);
        assert_eq!(s.widgets().await, None);
    }

    #[tokio::test]
    async fn a_widget_shown_only_by_a_cell_that_drops_outputs_is_not_saved() {
        let mut nb = notebook(&[script(&[open("a", 1), show("a")])]);
        nb["cells"][0]["metadata"] = json!({"ganymede": {"outputs": "dropped"}});
        let s = Server::with(nb).await;
        assert!(s.run("c0").await);
        assert_eq!(s.widgets().await, None);
    }

    #[tokio::test]
    async fn known_widgets_belong_to_the_kernels_process() {
        let s = Server::new(&[script(&[open("a", 1)])]).await;
        let other = notebook(&[script(&[show("a")])]).to_string();
        for name in ["two.ipynb", "three.ipynb"] {
            std::fs::write(s.dir.path().join(name), &other).unwrap();
        }
        assert!(s.run("c0").await);
        // Another room, on the same kernel.
        assert!(s.run_in("two.ipynb", "c0").await);
        let state = s.widgets_of("two.ipynb").await.unwrap();
        assert_eq!(state[MIME]["state"]["a"]["state"]["value"], 1);

        let kernels = &s.fake.state.kernels;
        let held = || {
            let kernel = kernels.get(&s.kernel).unwrap();
            kernel.process_state::<super::Known>()
        };
        let before = held();
        kernels.restart(&s.kernel).await.unwrap();
        assert_eq!(std::sync::Arc::strong_count(&before), 1);
        assert!(s.run_in("three.ipynb", "c0").await);
        assert_eq!(s.widgets_of("three.ipynb").await, None);
        let before = held();
        kernels.shutdown(&s.kernel).await.unwrap();
        assert_eq!(std::sync::Arc::strong_count(&before), 1);
    }

    #[tokio::test]
    async fn an_apps_write_between_cells_keeps_the_keys_not_changed() {
        let s = Server::new(&[
            script(&[open("a", 1), show("a")]),
            script(&[set("a", "max", 200)]),
        ])
        .await;
        assert!(s.run("c0").await);
        s.app_sets("a", 42).await;
        assert!(s.run("c1").await);
        let state = s.state_of("a").await;
        assert_eq!(
            (state["value"].clone(), state["max"].clone()),
            (json!(42), json!(200))
        );
    }

    #[tokio::test]
    async fn a_rerun_drops_the_old_widget() {
        let id = |id: &str| script(&[open(id, 1), show(id)]);
        let s = Server::new(&[id("old")]).await;
        assert!(s.run("c0").await);
        let new = id("new");
        s.room(Cmd::With(Box::new(move |room| {
            room.edit(|txn, roots| {
                let cell = schema::find_cell(txn, roots, "c0").unwrap();
                ganymede_documents::yrs::Map::insert(&cell, txn, "source", new.as_str());
            })
            .1
        })))
        .await;
        assert!(s.run("c0").await);
        assert_eq!(s.ids().await, ["new"]);
    }

    /// Each run drops what the outputs it replaced showed, though the
    /// kernel that made it is gone.
    #[tokio::test]
    async fn reruns_across_restarts_leave_one_widget() {
        let id = |id: &str| script(&[open(id, 1), show(id)]);
        let s = Server::new(&[id("one")]).await;
        assert!(s.run("c0").await);
        for next in ["two", "three"] {
            s.fake.state.kernels.restart(&s.kernel).await.unwrap();
            s.room(edit("c0", id(next))).await;
            assert!(s.run("c0").await);
        }
        assert_eq!(s.ids().await, ["three"]);
    }

    #[tokio::test]
    async fn a_skipped_cells_cleared_outputs_take_their_widgets() {
        let s = Server::new(&["x".into(), script(&[open("a", 1), show("a")])]).await;
        assert!(s.run("c1").await);
        s.fake.state.kernels.restart(&s.kernel).await.unwrap();
        s.room(edit("c0", script(&["raise".into()]))).await;
        let end = crate::execute::run_and_wait(
            &s.fake.state,
            "nb.ipynb",
            &s.kernel,
            vec!["c0".into(), "c1".into()],
            "test".into(),
            Duration::from_secs(30),
            None,
        )
        .await
        .unwrap();
        assert!(!end.all_ok);
        assert_eq!(s.widgets().await, None);
    }

    #[tokio::test]
    async fn a_widget_shown_again_has_the_values_it_was_saved_with() {
        let s = slider_then(&[show("a")]).await;
        s.app_sets("a", 42).await;
        s.room(edit("c0", "x".into())).await;
        assert!(s.run("c0").await);
        assert_eq!(s.widgets().await, None);
        assert!(s.run("c1").await);
        assert_eq!(s.state_of("a").await["value"], 42);
    }

    /// The notebook's own code deleting a cell, as the MCP tools do.
    #[tokio::test]
    async fn a_cell_deleted_by_the_host_api_takes_its_widgets() {
        use ganymede_host::Responder;
        let mut s = Server::new(&[script(&[open("a", 1), show("a")]), script(&[show("a")])]).await;
        // On the notebook's own kernel, as the host API answers only that.
        let create = ganymede_api::SessionCreate {
            path: "nb.ipynb".into(),
            type_: Some("notebook".into()),
            ..Default::default()
        };
        s.kernel = s
            .fake
            .state
            .sessions
            .create(create)
            .await
            .unwrap()
            .kernel
            .id;
        assert!(s.run("c0").await);
        s.app_sets("a", 42).await;
        let api = crate::host::HostApi::new(s.fake.state.clone(), &Default::default());
        let caller = ganymede_host::Caller {
            kernel_id: s.kernel.clone(),
        };
        let source = script(&[open("a", 1), show("a")]);
        let hash = ganymede_documents::murmur2(source.as_bytes(), 0).to_string();
        api.call(
            &caller,
            "self.delete",
            json!({"id": "c0", "source_hash": hash}),
        )
        .await
        .unwrap();
        assert_eq!(s.widgets().await, None);
        assert!(s.run("c1").await);
        assert_eq!(s.state_of("a").await["value"], 42);
    }

    /// A notebook whose cell `c0` shows `a`, saved at 1.
    fn saved_slider() -> Value {
        let mut nb = notebook(&["x".into()]);
        nb["cells"][0]["outputs"] = json!([view("a")]);
        nb["metadata"]["widgets"] = saved_state(&[("a", app_slider(1))]);
        nb
    }

    /// An output showing widget `id`.
    fn view(id: &str) -> Value {
        json!({"output_type": "display_data", "data": {VIEW: {"model_id": id}}, "metadata": {}})
    }

    fn saved_state(entries: &[(&str, Value)]) -> Value {
        let state: serde_json::Map<String, Value> = entries
            .iter()
            .map(|(id, e)| (id.to_string(), e.clone()))
            .collect();
        json!({MIME: {"version_major": 2, "version_minor": 0, "state": state}})
    }

    /// What a run's worker tells the room when `c0` is done.
    fn done(outputs: Option<Vec<Value>>) -> Cmd {
        done_on(Default::default(), outputs)
    }

    fn done_on(known: std::sync::Arc<super::Known>, outputs: Option<Vec<Value>>) -> Cmd {
        Cmd::Exec(RoomCmd::Done {
            cell_id: "c0".into(),
            outputs,
            execution_count: None,
            ran_source_hash: None,
            widgets: CellWidgets::on(Some(known)),
            changed: false,
            on_done: None,
        })
    }

    #[tokio::test]
    async fn outputs_a_run_replaces_take_their_widgets() {
        // With the final outputs, and with the ones shown while it runs.
        let live = Cmd::Exec(RoomCmd::Outputs {
            cell_id: "c0".into(),
            outputs: Vec::new(),
            only_if: None,
        });
        for cmds in [vec![done(Some(Vec::new()))], vec![live, done(None)]] {
            let s = Server::with(saved_slider()).await;
            let before = s.widgets().await;
            for cmd in cmds {
                s.room(cmd).await;
            }
            assert_eq!(s.widgets().await, None);
            // Once: what is written after stays.
            s.room(Cmd::With(Box::new(move |room| {
                room.edit(|txn, roots| schema::set_widgets(txn, roots, before))
                    .1
            })))
            .await;
            s.room(done(None)).await;
            assert_eq!(s.ids().await, ["a"]);
        }
    }

    /// Changes sent while a cell runs are written when it is done, and
    /// only then.
    #[tokio::test]
    async fn a_cells_changes_end_with_it() {
        let s = Server::with(saved_slider()).await;
        let five = [("a".to_string(), super::tests::update(json!({"value": 5})))];
        let known = std::sync::Arc::<super::Known>::default();
        let changed = RoomCmd::Widgets(known.clone(), five.into());
        s.room(Cmd::Exec(changed)).await;
        assert_eq!(s.state_of("a").await["value"], 1);
        s.room(done_on(known.clone(), None)).await;
        assert_eq!(s.state_of("a").await["value"], 5);
        // As it was when the cell started: not applied again.
        s.app_sets("a", 1).await;
        s.room(done_on(known.clone(), None)).await;
        assert_eq!(s.state_of("a").await["value"], 1);
    }

    /// A cell that is not run, its outputs cleared, still keeps what was
    /// saved of their widgets.
    #[tokio::test]
    async fn a_cell_not_run_keeps_the_values_of_what_it_showed() {
        for deleted in [false, true] {
            let made = script(&[open("a", 1), show("a")]);
            let s = Server::new(&[made.clone(), script(&[show("a")])]).await;
            assert!(s.run("c0").await);
            s.app_sets("a", 42).await;
            // A kernel still starting holds the run before the cell's turn.
            let kernels = s.fake.state.kernels.clone();
            let permits = s.fake.kernels.open.available_permits() as u32;
            let closed = s.fake.kernels.open.acquire_many(permits).await;
            let (starting, id) = (kernels.clone(), s.kernel.clone());
            let restart = tokio::spawn(async move { starting.restart(&id).await });
            while kernels.get(&s.kernel).unwrap().model().execution_state != "restarting" {
                tokio::task::yield_now().await;
            }
            let (reply, queued) = tokio::sync::oneshot::channel();
            let (finished, end) = tokio::sync::oneshot::channel();
            // Deleted with no hash to check; else its source changes.
            let hash = (!deleted).then(|| ganymede_nbformat::source_hash(&made));
            s.room(Cmd::Exec(RoomCmd::Enqueue {
                work: s.fake.state.restart.work.begin(Some(&s.kernel)).unwrap(),
                kernels: kernels.clone(),
                kernel_id: s.kernel.clone(),
                cells: vec![Selector::Id("c0".into(), hash)],
                by: "test".into(),
                reply,
                finished: Some(finished),
                on_cell_done: None,
            }))
            .await;
            queued.await.unwrap().unwrap();
            if deleted {
                s.room(Cmd::With(Box::new(|room| {
                    room.edit(|txn, roots| assert!(crate::room_ops::delete(txn, roots, "c0")))
                        .1
                })))
                .await;
            } else {
                s.room(edit("c0", "changed".into())).await;
            }
            drop(closed);
            restart.await.unwrap().unwrap();
            end.await.unwrap();
            assert_eq!(s.widgets().await, None, "{deleted}");
            assert!(s.run("c1").await);
            assert_eq!(s.state_of("a").await["value"], 42, "{deleted}");
        }
    }

    /// `forget_dropped` for `cell`'s outputs, as a tool's clear does.
    fn clear(s: &Server, cell: &'static str) -> Cmd {
        clear_for(super::kernels_of(&s.fake.state, "nb.ipynb"), cell)
    }

    fn clear_for(kernels: super::Kernels, cell: &'static str) -> Cmd {
        Cmd::With(Box::new(move |room| {
            room.edit(|txn, roots| {
                let cell = schema::find_cell(txn, roots, cell).unwrap();
                let showed = schema::cell_widget_view_ids(txn, &cell);
                schema::set_outputs(txn, &cell, Vec::new());
                super::forget_dropped(txn, roots, &showed, &kernels);
            })
            .1
        }))
    }

    /// A widget the server never heard opened, its entry an app's: a batch
    /// that reruns what shows it keeps it as it is.
    #[tokio::test]
    async fn an_apps_entry_outlives_a_batch_that_shows_it_again() {
        let mut nb = notebook(&["x".into(), script(&[show("a")])]);
        nb["cells"][1]["outputs"] = json!([view("a")]);
        nb["metadata"]["widgets"] = saved_state(&[("a", app_slider(42))]);
        let s = Server::with(nb).await;
        let end = crate::execute::run_and_wait(
            &s.fake.state,
            "nb.ipynb",
            &s.kernel,
            vec!["c0".into(), "c1".into()],
            "test".into(),
            Duration::from_secs(30),
            None,
        )
        .await
        .unwrap();
        assert!(end.all_ok);
        assert_eq!(s.entry_of("a").await, app_slider(42));
    }

    #[tokio::test]
    async fn a_default_an_app_left_out_stays_left_out_until_the_kernel_changes_it() {
        let s = Server::new(&[
            script(&[open("a", 50), show("a")]),
            script(&[show("a")]),
            script(&[set("a", "value", 7)]),
        ])
        .await;
        assert!(s.run("c0").await);
        s.app_sets("a", 0).await;
        let saved = s.entry_of("a").await;
        assert_eq!(saved["state"].get("value"), None);
        s.room(clear(&s, "c0")).await;
        assert_eq!(s.widgets().await, None);
        assert!(s.run("c1").await);
        assert_eq!(s.entry_of("a").await, saved);
        // Removed again, then changed by the kernel.
        s.room(clear(&s, "c1")).await;
        assert!(s.run("c2").await);
        assert!(s.run("c1").await);
        assert_eq!(s.state_of("a").await["value"], 7);
    }

    #[tokio::test]
    async fn an_entry_removed_while_its_cell_runs_keeps_the_cells_change() {
        let s = slider_then(&[set("a", "value", 5), waiting(), WAIT.into(), show("a")]).await;
        s.app_sets("a", 42).await;
        s.run_while("c1", async {
            s.room(clear(&s, "c0")).await;
            assert_eq!(s.widgets().await, None);
        })
        .await;
        assert_eq!(s.state_of("a").await["value"], 5);
    }

    /// The same when the change was heard before an app last saw the entry:
    /// the removed entry takes it from the cell's changes.
    #[tokio::test(start_paused = true)]
    async fn a_change_sent_before_the_entry_went_is_applied_to_it() {
        let s = slider_then(&[set("a", "value", 5), waiting(), WAIT.into(), show("a")]).await;
        s.run_while("c1", async {
            tokio::time::sleep(Duration::from_secs(2)).await; // allow-sleep: paused clock
            s.room(clear(&s, "c0")).await;
        })
        .await;
        assert_eq!(s.state_of("a").await["value"], 5);
    }

    /// A widget still shown by a cell that drops its outputs stays.
    #[tokio::test]
    async fn what_a_marked_cell_still_shows_stays() {
        let mut nb = notebook(&["x".into(), "x".into()]);
        nb["cells"][0]["metadata"] = json!({"ganymede": {"outputs": "dropped"}});
        nb["cells"][0]["outputs"] = json!([view("a")]);
        nb["cells"][1]["outputs"] = json!([view("a")]);
        nb["metadata"]["widgets"] = saved_state(&[("a", app_slider(42))]);
        for tool in [false, true] {
            let s = Server::with(nb.clone()).await;
            if tool {
                s.room(clear(&s, "c1")).await;
            } else {
                assert!(s.run("c1").await);
            }
            assert_eq!(s.entry_of("a").await, app_slider(42), "{tool}");
        }
    }

    /// An app deletes a cell: what its outputs showed is the app's to drop,
    /// also an entry that says what the server heard.
    #[tokio::test]
    async fn an_entry_orphaned_by_an_app_is_left_alone() {
        let s = slider_then(&["hello".into()]).await;
        s.app_sets("a", 0).await;
        let saved = s.entry_of("a").await;
        s.room(Cmd::With(Box::new(|room| {
            room.edit(|txn, roots| assert!(crate::room_ops::delete(txn, roots, "c0")))
                .1
        })))
        .await;
        assert!(s.run("c1").await);
        assert_eq!(s.entry_of("a").await, saved);
    }

    /// A cell that only sets a key on a box no output shows leaves it its
    /// child.
    #[tokio::test]
    async fn a_change_to_a_box_nothing_shows_keeps_its_child() {
        let s = Server::new(&[
            script(&[open("a", 1), boxed("v", &["a"]), show("v")]),
            script(&[set("v", "x", 1)]),
        ])
        .await;
        assert!(s.run("c0").await);
        s.room(Cmd::With(Box::new(|room| {
            room.edit(|txn, roots| assert!(crate::room_ops::delete(txn, roots, "c0")))
                .1
        })))
        .await;
        assert!(s.run("c1").await);
        assert_eq!(s.sorted_ids().await, ["a", "v"]);
        assert_eq!(s.state_of("v").await["x"], 1);
    }

    /// A widget that had no entry in the file, as no output showed it, gets
    /// one when a cell takes it out of its box and shows it.
    #[tokio::test]
    async fn a_child_let_go_and_shown_is_saved() {
        let both = json!({"comm_id": "v", "data": {"method": "update", "buffer_paths": [],
            "state": {"children": ["IPY_MODEL_a", "IPY_MODEL_b"]}}});
        let closed: &[&str] = &["b"];
        for (lets_go, left) in [
            (children("v", "a"), &["a", "b", "v"][..]),
            (close("v"), closed),
        ] {
            let s = Server::new(&[
                script(&[open("a", 1), boxed("v", &["a"]), show("v")]),
                script(&[open("b", 2), format!("comm_msg {both}")]),
                script(&[lets_go, show("b")]),
            ])
            .await;
            assert!(s.run("c0").await);
            s.room(Cmd::With(Box::new(|room| {
                room.edit(|txn, roots| assert!(crate::room_ops::delete(txn, roots, "c0")))
                    .1
            })))
            .await;
            assert!(s.run("c1").await);
            assert_eq!(s.sorted_ids().await, ["a", "v"]);
            assert!(s.run("c2").await);
            assert_eq!(s.sorted_ids().await, left);
        }
    }

    /// A tool that clears the only output with a widget leaves no saved
    /// state behind, also where an app wrote it.
    #[tokio::test]
    async fn a_clear_of_the_last_widget_leaves_no_widgets_key() {
        let s = Server::with(saved_slider()).await;
        s.room(clear(&s, "c0")).await;
        assert_eq!(s.widgets().await, None);
    }

    /// With no kernel to keep it, what a run replaced waits for the next
    /// cell that has one.
    #[tokio::test]
    async fn a_cell_not_run_leaves_the_removal_to_one_that_is() {
        let s = Server::with(saved_slider()).await;
        s.room(Cmd::Exec(RoomCmd::Outputs {
            cell_id: "c0".into(),
            outputs: Vec::new(),
            only_if: None,
        }))
        .await;
        s.room(Cmd::Exec(RoomCmd::Done {
            cell_id: "c0".into(),
            outputs: None,
            execution_count: None,
            ran_source_hash: None,
            widgets: Default::default(),
            changed: false,
            on_done: None,
        }))
        .await;
        assert_eq!(s.ids().await, ["a"]);
        s.room(done(None)).await;
        assert_eq!(s.widgets().await, None);
    }

    /// An entry only an app ever heard of comes back with no widget message.
    #[tokio::test]
    async fn a_removed_entry_returns_though_nothing_was_heard() {
        let mut nb = notebook(&[script(&[show("a")])]);
        nb["cells"][0]["outputs"] = json!([view("a")]);
        nb["metadata"]["widgets"] = saved_state(&[("a", app_slider(42))]);
        let s = Server::with(nb).await;
        // The session's kernel, which has heard nothing.
        let kernel = s.fake.state.kernels.get(&s.kernel).unwrap();
        let kernels = super::Kernels {
            running: Vec::new(),
            session: Some(kernel.process_state()),
        };
        s.room(clear_for(kernels, "c0")).await;
        assert_eq!(s.widgets().await, None);
        // All at once, so that nothing counts as replaced.
        s.room(Cmd::Exec(RoomCmd::Done {
            cell_id: "c0".into(),
            outputs: Some(vec![view("a")]),
            execution_count: None,
            ran_source_hash: None,
            widgets: CellWidgets::on(Some(kernel.process_state())),
            changed: false,
            on_done: None,
        }))
        .await;
        assert_eq!(s.entry_of("a").await, app_slider(42));
    }

    /// A kernel with no session is found by what it ran.
    #[tokio::test]
    async fn the_kernel_for_what_is_dropped() {
        let mut s = Server::new(&[script(&[open("a", 1), show("a")])]).await;
        let other = notebook(&[script(&[open("b", 1), show("b")])]);
        std::fs::write(s.dir.path().join("other.ipynb"), other.to_string()).unwrap();
        let state = s.fake.state.clone();
        let chosen = |dropped: &str| {
            let kernels = super::kernels_of(&state, "nb.ipynb");
            let known = kernels.choose(&[dropped.to_string()]).cloned()?;
            let is = |id: &String| {
                let of = super::known_of(&state.kernels, id).unwrap();
                std::sync::Arc::ptr_eq(&of, &known)
            };
            state.kernels.list().into_iter().map(|k| k.id).find(is)
        };
        let session = |path: &str| {
            let create = ganymede_api::SessionCreate {
                path: path.into(),
                type_: Some("notebook".into()),
                ..Default::default()
            };
            let sessions = state.sessions.clone();
            async move { sessions.create(create).await.unwrap().kernel.id }
        };
        assert_eq!(chosen("a"), None);

        let first = s.kernel.clone();
        assert!(s.run("c0").await);
        s.kernel = session("other.ipynb").await;
        assert!(s.run_in("other.ipynb", "c0").await);
        // Another notebook's session and its later run are not this one's.
        assert_eq!(chosen("a"), Some(first.clone()));
        assert_eq!(chosen("x"), Some(first.clone()));

        // Of two that hold it, the later to run the notebook.
        s.kernel = state.kernels.start(Some("fake"), None).await.unwrap().id;
        let second = s.kernel.clone();
        assert!(s.run("c0").await);
        assert_eq!(chosen("a"), Some(second.clone()));
        assert_eq!(chosen("x"), Some(second.clone()));

        // A session goes before that, but not before a kernel that holds it.
        let own = session("nb.ipynb").await;
        assert_eq!(chosen("x"), Some(own));
        assert_eq!(chosen("a"), Some(second));
    }

    /// The views of `ids`, as a script's line.
    fn boxed(id: &str, children: &[&str]) -> String {
        let children: Vec<String> = children.iter().map(|c| format!("IPY_MODEL_{c}")).collect();
        let state = json!({"_model_name": "VBoxModel", "children": children});
        let content = json!({"comm_id": id, "target_name": "jupyter.widget",
            "data": {"state": state, "buffer_paths": []}});
        format!("comm_open {content}")
    }

    fn children(id: &str, of: &str) -> String {
        let state = json!({"children": [format!("IPY_MODEL_{of}")]});
        let content = json!({"comm_id": id,
            "data": {"method": "update", "state": state, "buffer_paths": []}});
        format!("comm_msg {content}")
    }

    fn close(id: &str) -> String {
        format!("comm_close {}", json!({"comm_id": id, "data": {}}))
    }

    /// A box that a later cell closes or empties takes what it held.
    #[tokio::test]
    async fn what_a_widget_held_before_the_cell_goes_with_it() {
        let first = script(&[open("s", 1), boxed("v", &["s"]), show("v")]);
        let closed: &[&str] = &[];
        for (then, left) in [
            (vec![close("v")], closed),
            (vec![open("o", 2), children("v", "o")], &["o", "v"]),
        ] {
            let s = Server::new(&[first.clone(), script(&then)]).await;
            assert!(s.run("c0").await);
            assert_eq!(s.sorted_ids().await, ["s", "v"]);
            assert!(s.run("c1").await);
            assert_eq!(s.sorted_ids().await, left);
        }
    }

    /// An entry put back is still the kernel's to give: to another
    /// notebook's removal of it, and to this one after a lost write.
    #[tokio::test]
    async fn an_entry_put_back_can_be_put_back_again() {
        let sources = [
            script(&[open("a", 1), show("a")]),
            "x".into(),
            script(&[show("a")]),
        ];
        let s = Server::new(&sources).await;
        let other = notebook(&[script(&[show("a")])]);
        std::fs::write(s.dir.path().join("other.ipynb"), other.to_string()).unwrap();
        assert!(s.run("c0").await);
        s.app_sets("a", 42).await;
        let saved = s.entry_of("a").await;
        // Rerun without it.
        s.room(edit("c0", "x".into())).await;
        assert!(s.run("c0").await);
        assert_eq!(s.widgets().await, None);
        assert!(s.run_in("other.ipynb", "c0").await);
        assert!(s.run("c2").await);
        assert_eq!(s.entry_of("a").await, saved);
        // Lost from the file, as a write at the same moment loses it.
        s.room(Cmd::With(Box::new(|room| {
            room.edit(|txn, roots| {
                let empty = saved_state(&[]);
                schema::set_widgets(txn, roots, Some(empty))
            })
            .1
        })))
        .await;
        assert!(s.run("c2").await);
        assert_eq!(s.entry_of("a").await, saved);
    }

    /// A run on another kernel leaves what it removes with the kernel that
    /// has the widget.
    #[tokio::test]
    async fn a_removed_entry_goes_to_the_kernel_that_holds_its_widget() {
        let mut s = Server::new(&[script(&[open("a", 1), show("a")]), script(&[show("a")])]).await;
        assert!(s.run("c0").await);
        s.app_sets("a", 42).await;
        let first = s.kernel.clone();
        s.kernel = s
            .fake
            .state
            .kernels
            .start(Some("fake"), None)
            .await
            .unwrap()
            .id;
        s.room(edit("c0", script(&[open("b", 2), show("b")]))).await;
        assert!(s.run("c0").await);
        assert_eq!(s.ids().await, ["b"]);
        // Moved, not copied.
        let second = super::known_of(&s.fake.state.kernels, &s.kernel).unwrap();
        assert!(!second.lock().unwrap().holds("a"));
        s.kernel = first;
        assert!(s.run("c1").await);
        assert_eq!(s.state_of("a").await["value"], 42);
    }

    /// The kernel that takes what a run removed drops older ones to stay in
    /// its limit, never what it was just given.
    #[tokio::test]
    async fn the_limit_applies_to_what_is_handed_over() {
        let both = script(&[open("a", 1), open("b", 2), show("a"), show("b")]);
        let mut s = Server::new(&[script(&[open("old", 3)]), both, "x".into()]).await;
        assert!(s.run("c0").await);
        assert!(s.run("c1").await);
        let first = super::known_of(&s.fake.state.kernels, &s.kernel).unwrap();
        first.lock().unwrap().limit = 1;
        s.kernel = s
            .fake
            .state
            .kernels
            .start(Some("fake"), None)
            .await
            .unwrap()
            .id;
        s.room(edit("c1", script(&["hello".into()]))).await;
        assert!(s.run("c1").await);
        let heard = first.lock().unwrap();
        assert_eq!(super::tests::held(&heard), ["a", "b"]);
        assert_eq!(heard.size, super::tests::measured(&heard));
    }

    /// With no kernel that holds it, what a run removes stays with its own.
    #[tokio::test]
    async fn a_removed_entry_no_kernel_holds_stays_with_the_run() {
        let mut nb = notebook(&["x".into(), script(&[show("a")])]);
        nb["cells"][0]["outputs"] = json!([view("a")]);
        nb["metadata"]["widgets"] = saved_state(&[("a", app_slider(42))]);
        let s = Server::with(nb).await;
        let kernels = &s.fake.state.kernels;
        kernels.start(Some("fake"), None).await.unwrap();
        assert!(s.run("c0").await);
        assert!(s.run("c1").await);
        assert_eq!(s.entry_of("a").await, app_slider(42));
    }

    /// What the running cell opened is saved though the limit let it go.
    #[tokio::test]
    async fn widgets_the_cell_opened_are_saved_over_the_limit() {
        let ends = json!({"_model_name": "LinkModel",
            "source": ["IPY_MODEL_a", "value"], "target": ["IPY_MODEL_b", "value"]});
        let link = json!({"comm_id": "l", "target_name": "jupyter.widget",
            "data": {"state": ends, "buffer_paths": []}});
        let lines = [
            open("a", 1),
            open("b", 2),
            format!("comm_open {link}"),
            boxed("h", &["a", "b"]),
            show("h"),
        ];
        let s = Server::new(&[script(&lines)]).await;
        let kernel = s.fake.state.kernels.get(&s.kernel).unwrap();
        kernel.process_state::<super::Known>().lock().unwrap().limit = 1;
        assert!(s.run("c0").await);
        assert_eq!(s.sorted_ids().await, ["a", "b", "h", "l"]);
    }

    /// `c0` shows `a` at 1; `c1` runs `then`, and while it waits `c0` is
    /// cleared, after `meanwhile`: before the change reached the room, and
    /// after.
    async fn cleared_while_running(then: &[String], sent: bool, app_writes: Option<i64>) -> Server {
        let mut lines = vec![set("a", "value", 5), waiting(), WAIT.into()];
        lines.extend_from_slice(then);
        let sources = [
            script(&[open("a", 1), show("a")]),
            script(&lines),
            script(&[show("a")]),
        ];
        let s = Server::new(&sources).await;
        assert!(s.run("c0").await);
        s.run_while("c1", async {
            if sent {
                tokio::time::sleep(Duration::from_secs(2)).await; // allow-sleep: paused clock
            }
            if let Some(value) = app_writes {
                s.app_sets("a", value).await;
            }
            s.room(clear(&s, "c0")).await;
        })
        .await;
        s
    }

    /// The app wrote after the change: its value, through the removal.
    #[tokio::test(start_paused = true)]
    async fn an_apps_write_outlives_a_removal_while_the_cell_runs() {
        let s = cleared_while_running(&[show("a")], true, Some(42)).await;
        assert_eq!(s.state_of("a").await["value"], 42);
    }

    #[tokio::test(start_paused = true)]
    async fn the_kernels_change_after_that_removal_wins() {
        let then = [set("a", "value", 7), show("a")];
        let s = cleared_while_running(&then, true, Some(42)).await;
        assert_eq!(s.state_of("a").await["value"], 7);
    }

    /// The cell that changed it ends without showing it: a later one that
    /// does gets the change.
    #[tokio::test(start_paused = true)]
    async fn a_removed_entry_has_the_running_cells_change() {
        for sent in [false, true] {
            let s = cleared_while_running(&[], sent, None).await;
            assert_eq!(s.widgets().await, None);
            assert!(s.run("c2").await);
            assert_eq!(s.state_of("a").await["value"], 5, "{sent}");
        }
    }

    /// A widget closed by the running cell is not kept by a removal.
    #[tokio::test(start_paused = true)]
    async fn a_widget_the_running_cell_closed_is_not_put_back() {
        for sent in [false, true] {
            let close = format!("comm_close {}", json!({"comm_id": "a", "data": {}}));
            let mut lines = vec![close, waiting(), WAIT.into()];
            lines.push(show("a"));
            let s = Server::new(&[script(&[open("a", 1), show("a")]), script(&lines)]).await;
            assert!(s.run("c0").await);
            s.run_while("c1", async {
                if sent {
                    tokio::time::sleep(Duration::from_secs(2)).await; // allow-sleep: paused clock
                }
                s.room(clear(&s, "c0")).await;
            })
            .await;
            assert_eq!(s.widgets().await, None, "{sent}");
        }
    }

    #[tokio::test]
    async fn a_failed_cell_saves_its_widgets() {
        let s = Server::new(&[script(&[open("a", 1), show("a"), "raise".into()])]).await;
        assert!(!s.run("c0").await);
        let metadata = saved(&s.file, 0, 1).await;
        assert_eq!(metadata["widgets"][MIME]["state"]["a"]["state"]["value"], 1);
    }

    #[tokio::test]
    async fn a_notebook_with_no_widgets_gets_no_widgets_key() {
        // A comm that is no widget's, too.
        let comm = json!({"comm_id": "x", "target_name": "t", "data": {"state": {"n": 1}}});
        let s = Server::new(&[
            "hello".into(),
            script(&[
                format!("comm_open {comm}"),
                format!("comm_close {}", json!({"comm_id": "x"})),
            ]),
        ])
        .await;
        assert!(s.run("c0").await);
        assert!(s.run("c1").await);
        assert_eq!(saved(&s.file, 1, 2).await.get("widgets"), None);
    }
}
