//! What a room run writes into a notebook's `metadata.widgets` (#1631), so
//! the widgets its outputs show can be drawn with no kernel.
//!
//! An open app writes that state too, and knows what the server doesn't:
//! a person's clicks and sliders. So the server writes an entry it finds in
//! the file only with what the running cell changed, leaves one that changed
//! while the cell ran, and removes one no output shows only if it still says
//! what the server last heard from the kernel.

use ganymede_exec::{saved_widget, WidgetChange, WidgetChanges};
use serde_json::{json, Map, Value};
use std::collections::BTreeSet;

const MIME: &str = "application/vnd.jupyter.widget-state+json";

/// Every widget the room's runs have heard of: comm id to its whole state
/// and buffers. A closed one is forgotten.
pub(crate) fn remember(known: &mut WidgetChanges, cell: &WidgetChanges) {
    for (id, change) in cell {
        if change.closed {
            known.remove(id);
        } else {
            known.entry(id.clone()).or_default().then(change.clone());
        }
    }
}

/// `metadata.widgets` after a cell ran.
pub(crate) struct Run<'a> {
    /// `metadata.widgets` now.
    pub current: Option<&'a Value>,
    /// `metadata.widgets` when the cell's turn came.
    pub before: Option<&'a Value>,
    /// What the cell's comm messages changed.
    pub cell: &'a WidgetChanges,
    /// [`remember`]ed, this cell's changes included.
    pub known: &'a WidgetChanges,
    /// The widgets the notebook's outputs show now.
    pub shown: &'a [String],
}

impl Run<'_> {
    /// What `metadata.widgets` should be: `None` to leave it, `Some(None)`
    /// to remove it. `created` says whether the server made the state
    /// object, which it then removes once it holds nothing.
    pub(crate) fn merge(&self, created: &mut bool) -> Option<Option<Value>> {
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
        let before = |id: &str| self.before.and_then(|w| w.get(MIME)?.get("state")?.get(id));
        // Written by someone else while the cell ran.
        let theirs = |id: &str| !same(file.get(id), before(id));

        let mut next = file.clone();
        for (id, change) in self.cell {
            if theirs(id) {
                continue;
            }
            if change.closed {
                next.remove(id);
            } else if let Some(entry) = next.get_mut(id) {
                apply(entry, change);
            }
        }
        // What each widget would say: the file's entry, else the kernel's.
        let entry = |id: &str| {
            next.get(id)
                .cloned()
                .or_else(|| self.known.get(id).and_then(whole))
        };
        let shown = referenced(self.shown, self.known.keys().chain(next.keys()), entry);
        for id in &shown {
            if !file.contains_key(id) && !theirs(id) {
                if let Some(w) = self.known.get(id).and_then(whole) {
                    next.insert(id.clone(), w);
                }
            }
        }
        for (id, w) in self.known {
            if !shown.contains(id) && !theirs(id) && same(next.get(id), whole(w).as_ref()) {
                next.remove(id);
            }
        }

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
    // Links show nothing: nothing refers to them.
    let links: Vec<(&String, Vec<String>)> = all
        .filter_map(|id| {
            let w = entry(id)?;
            let name = w.get("model_name")?.as_str()?;
            if name != "LinkModel" && name != "DirectionalLinkModel" {
                return None;
            }
            let end = |key: &str| {
                let end = w.get("state")?.get(key)?.get(0)?;
                end.as_str()?.strip_prefix("IPY_MODEL_")
            };
            Some((id, vec![end("source")?.into(), end("target")?.into()]))
        })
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
mod tests {
    use super::*;

    /// A change as a `comm_open` of `name` with `state` gives it.
    fn open(name: &str, mut state: Value) -> WidgetChange {
        state["_model_name"] = json!(name);
        WidgetChange {
            opened: true,
            ..update(state)
        }
    }

    fn update(state: Value) -> WidgetChange {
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
        let case = |name, current: Option<Value>, cell, known, shown, want| Case {
            name,
            before: current.clone(),
            current,
            cell,
            known,
            shown,
            want,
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
                want: None,
            },
            Case {
                name: "also when the cell closed the widget",
                current: one(7),
                before: one(1),
                cell: changes([("a", closed())]),
                known: changes([]),
                shown: vec![],
                want: None,
            },
            Case {
                name: "an entry removed while the cell ran stays removed",
                current: Some(file(&[])),
                before: one(1),
                cell: changes([]),
                known: changes([("a", slider(1))]),
                shown: vec!["a"],
                want: None,
            },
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
        ];
        for c in cases {
            let shown: Vec<String> = c.shown.iter().map(|s| s.to_string()).collect();
            let run = Run {
                current: c.current.as_ref(),
                before: c.before.as_ref(),
                cell: &c.cell,
                known: &c.known,
                shown: &shown,
            };
            assert_eq!(run.merge(&mut false), c.want, "{}", c.name);
        }
    }

    #[test]
    fn a_state_the_server_made_goes_once_empty() {
        let known = changes([("a", slider(1))]);
        let none = changes([]);
        let mut created = false;
        let shown = ["a".to_string()];
        let made = Run {
            current: None,
            before: None,
            cell: &none,
            known: &known,
            shown: &shown,
        }
        .merge(&mut created)
        .unwrap()
        .unwrap();
        assert!(created);
        let gone = Run {
            current: Some(&made),
            before: Some(&made),
            cell: &none,
            known: &known,
            shown: &[],
        }
        .merge(&mut created);
        assert_eq!(gone, Some(None));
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
            json!([buffer("AQ==", "y"), buffer("Ag==", "x")])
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
        _dir: tempfile::TempDir,
        file: PathBuf,
        fake: Fake,
        kernel: String,
    }

    impl Server {
        /// Serving `nb.ipynb`, whose cells `c0`, `c1`, ... hold `sources`.
        async fn new(sources: &[String]) -> Server {
            let dir = tempfile::tempdir().unwrap();
            let fake = Fake::new(dir.path());
            let cells: Vec<Value> = sources
                .iter()
                .enumerate()
                .map(|(i, source)| {
                    json!({"cell_type": "code", "id": format!("c{i}"), "source": source,
                        "metadata": {}, "outputs": [], "execution_count": null})
                })
                .collect();
            let nb = json!({"cells": cells, "metadata": {}, "nbformat": 4, "nbformat_minor": 5});
            let file = dir.path().join("nb.ipynb");
            std::fs::write(&file, nb.to_string()).unwrap();
            let kernels = &fake.state.kernels;
            let kernel = kernels.start(Some("fake"), None).await.unwrap().id;
            Server {
                _dir: dir,
                file,
                fake,
                kernel,
            }
        }

        async fn run(&self, cell: &str) -> bool {
            let end = crate::execute::run_and_wait(
                &self.fake.state,
                "nb.ipynb",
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

        async fn room(&self, cmd: Cmd) {
            let state = &self.fake.state;
            let room = notebook_room_id(&state.collab, &state.contents, "nb.ipynb")
                .await
                .unwrap();
            send_to_notebook_room(&state.collab, &state.contents, &room, cmd)
                .await
                .expect("a room");
        }

        /// `metadata.widgets` as the room has it.
        async fn widgets(&self) -> Option<Value> {
            let (tx, rx) = tokio::sync::oneshot::channel();
            self.room(Cmd::With(Box::new(move |room| {
                let (found, fx) = room.edit(|txn, roots| {
                    schema::widgets(txn, roots).map(|a| schema::any_to_json(&a))
                });
                let _ = tx.send(found);
                fx
            })))
            .await;
            rx.await.unwrap()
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

    #[tokio::test]
    async fn an_apps_write_survives_the_run_it_happens_in() {
        let printed = json!({"name": "stdout", "text": "waiting"});
        let s = Server::new(&[
            script(&[open("a", 1), show("a")]),
            script(&[
                set("a", "value", 5),
                format!("stream {printed}"),
                "sleep 1500".into(),
            ]),
        ])
        .await;
        assert!(s.run("c0").await);
        let (ok, ()) = tokio::join!(s.run("c1"), async {
            s.shows("\"waiting\"").await;
            s.app_sets("a", 42).await;
        });
        assert!(ok);
        assert_eq!(s.state_of("a").await["value"], 42);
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
        let state = s.widgets().await.unwrap()[MIME]["state"].clone();
        let ids: Vec<&String> = state.as_object().unwrap().keys().collect();
        assert_eq!(ids, ["new"]);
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
