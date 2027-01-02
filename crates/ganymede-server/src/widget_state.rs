//! What a room run writes into a notebook's `metadata.widgets` (#1631), so
//! the widgets its outputs show can be drawn with no kernel.
//!
//! An open app writes that state too, and knows what the server doesn't:
//! a person's clicks and sliders. So the server changes an entry it finds in
//! the file only with what the running cell changed since someone else last
//! wrote it. It removes the entries that outputs it replaced or dropped
//! showed and nothing shows now, and those that say only what the kernel
//! did. What it removes it keeps, as the file had it, so showing the widget
//! again saves the same values.

use ganymede_api::KernelManager;
use ganymede_documents::schema::{self, Roots};
use ganymede_documents::yrs::TransactionMut;
use ganymede_exec::{saved_widget, WidgetChange, WidgetChanges};
use serde_json::{json, Map, Value};
use std::collections::{BTreeMap, BTreeSet};
use std::sync::{Arc, Mutex};

const MIME: &str = "application/vnd.jupyter.widget-state+json";

/// Every widget runs have heard of from one kernel process: comm id to its
/// whole state and buffers.
pub(crate) type Known = Mutex<WidgetChanges>;

/// Add a change to what is known. A closed widget is forgotten.
pub(crate) fn remember(known: &Known, id: &str, change: &WidgetChange) {
    let mut known = known.lock().expect("known widgets");
    if change.closed {
        known.remove(id);
    } else {
        known
            .entry(id.to_string())
            .or_default()
            .then(change.clone());
    }
}

/// The saved entries of `metadata.widgets`.
fn entries(widgets: Option<&Value>) -> Option<&Map<String, Value>> {
    widgets?.get(MIME)?.get("state")?.as_object()
}

/// What the running cell has changed, from its first widget change on.
pub(crate) struct Turn {
    /// The file's entries as last seen.
    before: Map<String, Value>,
    /// The cell's changes not overtaken by someone else's write.
    pub pending: WidgetChanges,
}

impl Turn {
    /// A turn that starts with `metadata.widgets` as it is.
    pub(crate) fn new(widgets: Option<&Value>) -> Self {
        Turn {
            before: entries(widgets).cloned().unwrap_or_default(),
            pending: WidgetChanges::new(),
        }
    }

    /// Changes `new` from the cell, with `metadata.widgets` as it is now:
    /// an entry written since it was last seen was written after what the
    /// cell had changed so far, which is dropped.
    pub(crate) fn arrive(&mut self, current: Option<&Value>, new: WidgetChanges) {
        let none = Map::new();
        let now = entries(current).unwrap_or(&none);
        let written: Vec<String> = self
            .before
            .keys()
            .chain(now.keys().filter(|id| !self.before.contains_key(*id)))
            .filter(|id| !same_entry(self.before.get(*id), now.get(*id)))
            .cloned()
            .collect();
        for id in written {
            self.pending.remove(&id);
            match now.get(&id) {
                Some(e) => self.before.insert(id.clone(), e.clone()),
                None => self.before.remove(&id),
            };
        }
        for (id, change) in new {
            self.pending.entry(id).or_default().then(change);
        }
    }
}

/// `metadata.widgets` after a cell ran.
pub(crate) struct Run<'a> {
    /// `metadata.widgets` now.
    pub current: Option<&'a Value>,
    /// The cell's changes to apply to the file's entries ([`Turn::pending`]).
    pub changes: &'a WidgetChanges,
    /// The widgets the notebook's outputs show now.
    pub shown: &'a [String],
    /// The widgets that outputs replaced by runs showed.
    pub replaced: &'a [String],
}

impl Run<'_> {
    /// What `metadata.widgets` should be: `None` to leave it, `Some(None)`
    /// to remove it. `known` is what is known of the kernel's widgets, this
    /// cell's changes included; removed entries are added to it. `created`
    /// says whether the server made the state object, which it then removes
    /// once it holds nothing.
    pub(crate) fn merge(
        &self,
        known: &mut WidgetChanges,
        created: &mut bool,
    ) -> Option<Option<Value>> {
        let mut widgets = match self.current {
            None => Map::new(),
            Some(Value::Object(m)) => m.clone(),
            // Not ours to repair.
            Some(_) => return None,
        };
        let had_object = widgets.contains_key(MIME);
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
        // What each widget would say: the file's entry, else the kernel's.
        let entry = |id: &str| {
            next.get(id)
                .cloned()
                .or_else(|| known.get(id).and_then(whole))
        };
        let find = |from| referenced(from, known.keys().chain(next.keys()), entry);
        let shown = find(self.shown);
        let mut gone: BTreeSet<String> = find(self.replaced).difference(&shown).cloned().collect();
        gone.extend(
            known
                .iter()
                .filter(|(id, w)| {
                    !shown.contains(*id) && next.get(*id).is_some_and(|e| still_says(e, w))
                })
                .map(|(id, _)| id.clone()),
        );
        for id in &shown {
            if !next.contains_key(id) {
                if let Some(w) = known.get(id).and_then(whole) {
                    next.insert(id.clone(), w);
                }
            }
        }
        remove(&mut next, gone, closed, known);

        if same_map(&next, &file) {
            return None;
        }
        let empty = next.is_empty();
        if let Value::Object(o) = &mut object {
            o.insert("state".into(), Value::Object(next));
        }
        *created |= !had_object;
        if empty && *created {
            widgets.remove(MIME);
            *created = false;
        } else {
            widgets.insert(MIME.into(), object);
        }
        Some((!widgets.is_empty()).then_some(Value::Object(widgets)))
    }
}

/// Take `gone` out of `state`, keeping in `known` what the file said of each,
/// over what the kernel did. Links with an end among them or among `closed`
/// (widgets already taken out for good) go the same way.
fn remove(
    state: &mut Map<String, Value>,
    mut gone: BTreeSet<String>,
    closed: BTreeSet<String>,
    known: &mut WidgetChanges,
) {
    let links: Vec<String> = state
        .iter()
        .filter(|(_, e)| {
            link_ends(e).is_some_and(|ends| {
                ends.iter()
                    .any(|end| gone.contains(end) || closed.contains(end))
            })
        })
        .map(|(id, _)| id.clone())
        .collect();
    gone.extend(links);
    for id in gone {
        if let Some(entry) = state.remove(&id) {
            known.entry(id).or_default().then(said(&entry));
        }
    }
}

/// An entry of the file as a change: its state keys and its buffers.
fn said(entry: &Value) -> WidgetChange {
    let state = entry.get("state").and_then(Value::as_object).cloned();
    let state = state.unwrap_or_default();
    let buffers: BTreeMap<String, Value> = buffers(entry)
        .into_iter()
        .map(|b| (buffer_path(b), b.clone()))
        .collect();
    let keys = buffers
        .values()
        .filter_map(buffer_key)
        .chain(state.keys().map(String::as_str))
        .map(str::to_string)
        .collect();
    WidgetChange {
        keys,
        state,
        buffers,
        ..Default::default()
    }
}

/// The two widgets a link's (`jslink`, `jsdlink`) entry joins.
fn link_ends(entry: &Value) -> Option<[String; 2]> {
    let name = entry.get("model_name")?.as_str()?;
    if name != "LinkModel" && name != "DirectionalLinkModel" {
        return None;
    }
    let end = |key: &str| {
        let end = entry.get("state")?.get(key)?.get(0)?;
        end.as_str()?.strip_prefix("IPY_MODEL_").map(str::to_string)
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

/// Whether an entry of the file says nothing the kernel didn't: each of its
/// state keys as the server knows it, and the same buffers. An app leaves
/// out the keys that hold their defaults.
fn still_says(entry: &Value, known: &WidgetChange) -> bool {
    let Some(state) = entry.get("state").and_then(Value::as_object) else {
        return false;
    };
    let mine: Vec<&Value> = known.buffers.values().collect();
    known.state.contains_key("_model_name")
        && state.iter().all(|(k, v)| same(Some(v), known.state.get(k)))
        && buffers(entry) == mine
}

/// What is known of the widgets of the kernel `kernel_id`, if it runs.
pub(crate) fn known_of(kernels: &KernelManager, kernel_id: &str) -> Option<Arc<Known>> {
    Some(kernels.get(kernel_id).ok()?.process_state())
}

/// Take out of `metadata.widgets` what only the outputs just dropped
/// showed: `dropped` is what they showed ([`schema::cell_widget_view_ids`]
/// before they went), and the document no longer has them. `known` is the
/// notebook's kernel's, if it has one.
pub(crate) fn forget_dropped(
    txn: &mut TransactionMut,
    roots: &Roots,
    dropped: &[String],
    known: Option<&Known>,
) {
    if dropped.is_empty() {
        return;
    }
    let Some(current) = schema::widgets(txn, roots).map(|a| schema::any_to_json(&a)) else {
        return;
    };
    let kept = schema::widget_view_ids(txn, roots);
    let none = Known::default();
    let mut known = known.unwrap_or(&none).lock().expect("known widgets");
    if let Some(next) = without(&current, dropped, &kept, &mut known) {
        schema::set_widgets(txn, roots, Some(next));
    }
}

/// `widgets` without the entries that `dropped` refers to and `kept`
/// doesn't, which go to `known`; `None` when that is all of them still.
fn without(
    widgets: &Value,
    dropped: &[String],
    kept: &[String],
    known: &mut WidgetChanges,
) -> Option<Value> {
    let state = entries(Some(widgets))?;
    let find = |shown| referenced(shown, state.keys(), |id| state.get(id).cloned());
    let kept = find(kept);
    let gone: BTreeSet<String> = find(dropped).difference(&kept).cloned().collect();
    if gone.is_empty() {
        return None;
    }
    let mut next = widgets.clone();
    let left = next.get_mut(MIME)?.get_mut("state")?.as_object_mut()?;
    remove(left, gone, BTreeSet::new(), known);
    Some(next)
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
/// and the links (`jslink`, `jsdlink`) between any of them, as the app's
/// `referencedIds` finds them.
fn referenced<'a>(
    shown: &[String],
    all: impl Iterator<Item = &'a String>,
    entry: impl Fn(&str) -> Option<Value>,
) -> BTreeSet<String> {
    let mut queue: Vec<String> = shown.to_vec();
    let mut found = BTreeSet::new();
    // A link (`jslink`, `jsdlink`) has no view and no widget names it: it
    // is found by its ends.
    let links: Vec<(&String, [String; 2])> = all
        .filter_map(|id| Some((id, link_ends(&entry(id)?)?)))
        .collect();
    loop {
        while let Some(id) = queue.pop() {
            if found.contains(&id) {
                continue;
            }
            if let Some(w) = entry(&id) {
                refs(&w, &mut queue);
                found.insert(id);
            }
        }
        queue.extend(
            links
                .iter()
                .filter(|(id, ends)| !found.contains(*id) && ends.iter().all(|e| found.contains(e)))
                .map(|(id, _)| (*id).clone()),
        );
        if queue.is_empty() {
            return found;
        }
    }
}

/// The widget ids a saved entry names: `"IPY_MODEL_<id>"` strings, and the
/// `model_id` of the views an Output widget holds.
fn refs(v: &Value, out: &mut Vec<String>) {
    match v {
        Value::String(s) => {
            if let Some(id) = s.strip_prefix("IPY_MODEL_") {
                out.push(id.to_string());
            }
        }
        Value::Array(a) => a.iter().for_each(|v| refs(v, out)),
        Value::Object(m) => {
            if let Some(Value::String(id)) = m.get("model_id") {
                out.push(id.clone());
            }
            m.values().for_each(|v| refs(v, out));
        }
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
                Some(Some(file(&[]))),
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
                Some(Some(file(&[]))),
            ),
            case(
                "one no output shows goes if it says what the server has",
                one(1),
                changes([]),
                changes([("a", slider(1))]),
                vec![],
                Some(Some(file(&[]))),
            ),
            case(
                "and stays if an app wrote it",
                one(7),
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
                "a float a client turned into an integer is the same",
                Some(file(&[(
                    "a",
                    entry(&open("FloatSliderModel", json!({"value": 1}))),
                )])),
                changes([]),
                changes([("a", open("FloatSliderModel", json!({"value": 1.0})))]),
                vec![],
                Some(Some(file(&[]))),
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
            case(
                "one no output shows goes though an app left defaults out",
                one(1),
                changes([]),
                changes([("a", open("IntSliderModel", json!({"value": 1, "max": 100})))]),
                vec![],
                Some(Some(file(&[]))),
            ),
            case(
                "and stays if one of the values left differs",
                one(7),
                changes([]),
                changes([("a", open("IntSliderModel", json!({"value": 1, "max": 100})))]),
                vec![],
                None,
            ),
        ];
        for c in cases {
            let shown: Vec<String> = c.shown.iter().map(|s| s.to_string()).collect();
            let mut turn = Turn::new(c.before.as_ref());
            // The cell's changes arrive with the file as it is at the end.
            turn.arrive(c.before.as_ref(), c.cell);
            turn.arrive(c.current.as_ref(), WidgetChanges::new());
            let replaced: Vec<String> = c.replaced.iter().map(|s| s.to_string()).collect();
            let run = Run {
                current: c.current.as_ref(),
                changes: &turn.pending,
                shown: &shown,
                replaced: &replaced,
            };
            let mut known = c.known.clone();
            assert_eq!(run.merge(&mut known, &mut false), c.want, "{}", c.name);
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
            let mut turn = Turn::new(Some(&start));
            for (now, new) in steps {
                turn.arrive(Some(now), new);
            }
            // As at the cell's end.
            turn.arrive(Some(last), WidgetChanges::new());
            let mut known = changes([("a", slider(100))]);
            known.retain(|_, _| !closed);
            let shown = ["a".to_string()];
            let run = Run {
                current: Some(last),
                changes: &turn.pending,
                shown: &shown,
                replaced: &[],
            };
            run.merge(&mut known, &mut false).map(Option::unwrap)
        };
        // The app wrote, then the kernel changed it: the kernel's.
        assert_eq!(
            end(vec![(&start, value(5)), (&app, value(100))], &app),
            Some(file(&[("a", s(100))]))
        );
        // The kernel changed it, then the app wrote: the app's.
        assert_eq!(end(vec![(&start, value(5))], &app), None);
        // A close after the app's write.
        assert_eq!(
            end(vec![(&app, changes([("a", closed())]))], &app),
            Some(file(&[]))
        );
        // A close before it.
        assert_eq!(end(vec![(&start, changes([("a", closed())]))], &app), None);
        // The app removed it, and the kernel changed it after: back it is.
        let gone = file(&[]);
        assert_eq!(
            end(vec![(&gone, value(100))], &gone),
            Some(file(&[("a", s(100))]))
        );
    }

    #[test]
    fn buffers_in_another_order_are_no_write() {
        let buffer = |key: &str| json!({"data": "AA==", "encoding": "base64", "path": [key]});
        let with = |order: [&str; 2]| {
            let mut e = entry(&slider(1));
            e["buffers"] = json!(order.map(buffer));
            file(&[("a", e)])
        };
        let mut turn = Turn::new(Some(&with(["x", "y"])));
        turn.arrive(
            Some(&with(["x", "y"])),
            changes([("a", update(json!({"value": 5})))]),
        );
        turn.arrive(Some(&with(["y", "x"])), WidgetChanges::new());
        assert!(turn.pending.contains_key("a"));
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
        let ids = |ids: &[&str]| ids.iter().map(|s| s.to_string()).collect::<Vec<_>>();
        let left = |dropped: &[&str], kept: &[&str]| {
            let mut known = WidgetChanges::new();
            without(&widgets, &ids(dropped), &ids(kept), &mut known).map(|w| {
                let mut left: Vec<String> = entries(Some(&w)).unwrap().keys().cloned().collect();
                left.sort();
                // What went is kept as the file had it.
                let mut all: Vec<String> = known.keys().chain(&left).cloned().collect();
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
        let odd = without(&json!(3), &ids(&["a"]), &[], &mut WidgetChanges::new());
        assert_eq!(odd, None);
    }

    #[test]
    fn a_removed_entry_is_known_as_the_file_had_it() {
        let buffer = |data: &str| json!({"data": data, "encoding": "base64", "path": ["x"]});
        let mut saved = entry(&slider(42));
        saved["buffers"] = json!([buffer("AQ==")]);
        let mut known = changes([(
            "a",
            open("IntSliderModel", json!({"value": 1, "max": 9, "x": 0})),
        )]);
        let mut state = file(&[("a", saved)])[MIME]["state"]
            .as_object()
            .unwrap()
            .clone();
        remove(
            &mut state,
            ["a".to_string()].into(),
            BTreeSet::new(),
            &mut known,
        );
        assert!(state.is_empty());
        // The file's values and buffers, over what the kernel did.
        let a = whole(&known["a"]).unwrap();
        assert_eq!(a["state"]["value"], 42);
        assert_eq!(a["state"]["max"], 9);
        assert_eq!(a["state"].get("x"), None);
        assert_eq!(a["buffers"], json!([buffer("AQ==")]));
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
        let mut known = WidgetChanges::new();
        let shown = ["b".to_string()];
        let run = Run {
            current: Some(&now),
            changes: &changes([("a", closed())]),
            shown: &shown,
            replaced: &[],
        };
        let next = run.merge(&mut known, &mut false);
        assert_eq!(next, Some(Some(file(&[("b", entry(&slider(2)))]))));
        assert_eq!(known.keys().collect::<Vec<_>>(), ["l"]);
    }

    #[test]
    fn a_state_the_server_made_goes_once_empty() {
        let mut known = changes([("a", slider(1))]);
        let none = changes([]);
        let mut created = false;
        let shown = ["a".to_string()];
        let made = Run {
            current: None,
            changes: &none,
            shown: &shown,
            replaced: &[],
        }
        .merge(&mut known, &mut created)
        .unwrap()
        .unwrap();
        assert!(created);
        let gone = Run {
            current: Some(&made),
            changes: &none,
            shown: &[],
            replaced: &[],
        }
        .merge(&mut known, &mut created);
        assert_eq!(gone, Some(None));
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
        let mut known = open("M", json!({}));
        for key in ["x", "y"] {
            known.buffers.insert(format!(r#"["{key}"]"#), buffer(key));
        }
        assert!(still_says(&turned, &known));
        known.buffers.remove(r#"["y"]"#);
        assert!(!still_says(&turned, &known));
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
    use crate::execute::{RoomCmd, Selector};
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

        /// Write widget `id`'s `value`, as an open app does.
        async fn app_sets(&self, id: &str, value: i64) {
            let mut widgets = self.widgets().await.expect("saved state");
            widgets[MIME]["state"][id]["state"]["value"] = json!(value);
            self.room(Cmd::With(Box::new(move |room| {
                room.edit(|txn, roots| schema::set_widgets(txn, roots, Some(widgets)))
                    .1
            })))
            .await;
        }

        async fn state_of(&self, id: &str) -> Value {
            self.widgets().await.expect("saved state")[MIME]["state"][id]["state"].clone()
        }

        async fn ids(&self) -> Vec<String> {
            let state = self.widgets().await.expect("saved state")[MIME]["state"].clone();
            state.as_object().unwrap().keys().cloned().collect()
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
        // The state object was the server's, so it goes too.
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
        assert_eq!(s.ids().await, Vec::<String>::new());
        assert!(s.run("c1").await);
        assert_eq!(s.state_of("a").await["value"], 42);
    }

    /// A notebook whose cell `c0` shows `a`, saved at 1.
    fn saved_slider() -> Value {
        let mut nb = notebook(&["x".into()]);
        nb["cells"][0]["outputs"] = json!([{"output_type": "display_data",
            "data": {VIEW: {"model_id": "a"}}, "metadata": {}}]);
        nb["metadata"]["widgets"] = json!({MIME: {"version_major": 2, "version_minor": 0,
            "state": {"a": {"model_name": "M", "state": {"_model_name": "M", "value": 1}}}}});
        nb
    }

    /// What a run's worker tells the room when `c0` is done.
    fn done(outputs: Option<Vec<Value>>) -> Cmd {
        Cmd::Exec(RoomCmd::Done {
            cell_id: "c0".into(),
            outputs,
            execution_count: None,
            ran_source_hash: None,
            widgets: Default::default(),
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
            assert_eq!(s.ids().await, Vec::<String>::new());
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
        s.room(Cmd::Exec(RoomCmd::Widgets(five.into()))).await;
        assert_eq!(s.state_of("a").await["value"], 1);
        s.room(done(None)).await;
        assert_eq!(s.state_of("a").await["value"], 5);
        // As it was when the cell started: not applied again.
        s.app_sets("a", 1).await;
        s.room(done(None)).await;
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
