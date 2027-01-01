//! Reading the widget controls (`ganymede.controls` in cdp-kernel) an output
//! shows, for the HTML and Markdown exports, which show them locked at their
//! saved values (ganymede#1628).
//!
//! A control is a widget view whose model has `.cdpk-control` in its `_css`
//! and one of the shapes in [`Kind`]. The model's state comes from the
//! notebook's saved widget state. An output with a state of its own, in
//! `metadata.docs.state` (the model once the output's cell had run), gives
//! it instead, over the saved model's fixed keys ([`FIXED_KEYS`]), as the
//! docs site's `widgetModel` does. Only `label` and the fields `Kind` holds
//! are read besides `_css`: never the view's code.

use crate::{MimeBundle, Notebook, Output};
use serde_json::{Map, Value};

const WIDGET_VIEW: &str = "application/vnd.jupyter.widget-view+json";
const WIDGET_STATE: &str = "application/vnd.jupyter.widget-state+json";

/// State keys a model never changes, which an output's own state leaves out:
/// `fixedKeys` in `docs/scripts/fetch-examples.mjs`.
const FIXED_KEYS: &[&str] = &[
    "_esm",
    "_css",
    "_anywidget_id",
    "_model_name",
    "_model_module",
    "_model_module_version",
    "_view_name",
    "_view_module",
    "_view_module_version",
];

/// A widget model's state: the saved one, or an output's own over the saved
/// model's fixed keys.
#[derive(Clone, Copy)]
struct State<'a> {
    saved: &'a Map<String, Value>,
    /// The output's `metadata.docs`.
    own: Option<&'a Map<String, Value>>,
}

impl<'a> State<'a> {
    fn get(self, key: &str) -> Option<&'a Value> {
        let Some(own) = self.own else {
            return self.saved.get(key);
        };
        own.get("state").and_then(|s| s.get(key)).or_else(|| {
            FIXED_KEYS
                .contains(&key)
                .then(|| self.saved.get(key))
                .flatten()
        })
    }
}

/// What an export shows for a widget it has nothing else to show for.
pub(crate) const WIDGET_NOTE: &str =
    "An interactive widget. To use it, open the notebook in Ganymede.";

/// A control at its saved value. The text is the notebook author's.
#[derive(Debug, PartialEq)]
pub(crate) struct Control<'a> {
    /// Empty when the control has none.
    pub label: &'a str,
    pub kind: Kind<'a>,
}

#[derive(Debug, PartialEq)]
pub(crate) enum Kind<'a> {
    Dropdown {
        /// The chosen option's label; `None` when no option has the value.
        chosen: Option<&'a str>,
        value: &'a Value,
    },
    Slider {
        min: f64,
        max: f64,
        value: f64,
        log: bool,
    },
    Checkbox(bool),
    Text {
        value: &'a str,
        placeholder: &'a str,
    },
    /// A `#rrggbb` color.
    Color(&'a str),
}

impl Kind<'_> {
    /// Where a log slider's thumb sits on 0..=1000, as `logPosition` in
    /// cdp-kernel's `controls.mjs`.
    pub(crate) fn log_position(min: f64, max: f64, value: f64) -> f64 {
        let low = min.log10();
        let position = (value.log10() - low) / (max.log10() - low) * 1000.0;
        // A value of 0 or less has no logarithm: the bottom of the scale.
        if position.is_nan() {
            0.0
        } else {
            position.clamp(0.0, 1000.0).round()
        }
    }
}

/// The bundle of an output that has one.
fn data(output: &Output) -> Option<&MimeBundle> {
    match output {
        Output::DisplayData(d) => Some(&d.data),
        Output::ExecuteResult(r) => Some(&r.data),
        _ => None,
    }
}

/// The model a widget view shows.
fn model_id(data: &MimeBundle) -> Option<&str> {
    data.get(WIDGET_VIEW)?.get("model_id")?.as_str()
}

/// Whether the bundle is a widget's view.
pub(crate) fn is_widget(data: &MimeBundle) -> bool {
    model_id(data).is_some()
}

/// Whether `text` is the `text/plain` cdp-kernel gives a widget,
/// `Widget(<its model id>)`, which says nothing to a reader.
pub(crate) fn is_placeholder(data: &MimeBundle, text: &str) -> bool {
    model_id(data).is_some_and(|id| {
        text.strip_prefix("Widget(")
            .and_then(|t| t.strip_suffix(')'))
            == Some(id)
    })
}

/// Whether an output after a row of controls goes in their panel: one with
/// data to show that isn't another widget.
pub(crate) fn joins_panel(output: &Output) -> bool {
    data(output).is_some_and(|d| !is_widget(d))
}

/// The metadata of an output that has a bundle.
fn metadata(output: &Output) -> Option<&Map<String, Value>> {
    match output {
        Output::DisplayData(d) => Some(&d.metadata),
        Output::ExecuteResult(r) => Some(&r.metadata),
        _ => None,
    }
}

/// The control `output` shows, when the notebook has its model saved and the
/// model has a control's shape.
pub(crate) fn control<'a>(nb: &'a Notebook, output: &'a Output) -> Option<Control<'a>> {
    let id = model_id(data(output)?)?;
    let saved = nb
        .metadata
        .get("widgets")?
        .get(WIDGET_STATE)?
        .get("state")?
        .get(id)?
        .get("state")?
        .as_object()?;
    let own = metadata(output)?.get("docs").and_then(Value::as_object);
    let state = State { saved, own };
    if !state.get("_css")?.as_str()?.contains(".cdpk-control") {
        return None;
    }
    Some(Control {
        label: state.get("label").and_then(Value::as_str).unwrap_or(""),
        kind: kind(state)?,
    })
}

fn kind(state: State<'_>) -> Option<Kind<'_>> {
    let value = state.get("value")?;
    if let Some(options) = state.get("options").and_then(Value::as_array) {
        let options: Option<Vec<(&str, Option<&Value>)>> = options
            .iter()
            .map(|o| match o {
                // A plain string is its own label and value.
                Value::String(s) => Some((s.as_str(), None)),
                o => Some((o.get("label")?.as_str()?, Some(o.get("value")?))),
            })
            .collect();
        if let Some(options) = options {
            let chosen = options
                .into_iter()
                .find(|(label, v)| match v {
                    Some(v) => json_equal(v, value),
                    None => value.as_str() == Some(label),
                })
                .map(|(label, _)| label);
            return Some(Kind::Dropdown { chosen, value });
        }
    }
    if let (Some(min), Some(max), Some(value)) = (
        state.get("min").and_then(Value::as_f64),
        state.get("max").and_then(Value::as_f64),
        value.as_f64(),
    ) {
        let log = state.get("scale").and_then(Value::as_str) == Some("log");
        if min < max && (!log || min > 0.0) {
            return Some(Kind::Slider {
                min,
                max,
                value,
                log,
            });
        }
    }
    match value {
        Value::Bool(b) => Some(Kind::Checkbox(*b)),
        Value::String(value) => match state.get("placeholder") {
            Some(p) => Some(Kind::Text {
                value,
                placeholder: p.as_str()?,
            }),
            None => is_color(value).then_some(Kind::Color(value)),
        },
        _ => None,
    }
}

fn is_color(value: &str) -> bool {
    value
        .strip_prefix('#')
        .is_some_and(|hex| hex.len() == 6 && hex.bytes().all(|b| b.is_ascii_hexdigit()))
}

/// Deep equality of JSON values as the live dropdown compares them: numbers
/// by value, so `1` is `1.0`.
fn json_equal(a: &Value, b: &Value) -> bool {
    match (a, b) {
        (Value::Number(a), Value::Number(b)) => a.as_f64() == b.as_f64(),
        (Value::Array(a), Value::Array(b)) => {
            a.len() == b.len() && a.iter().zip(b).all(|(a, b)| json_equal(a, b))
        }
        (Value::Object(a), Value::Object(b)) => {
            a.len() == b.len()
                && a.iter()
                    .all(|(k, a)| b.get(k).is_some_and(|b| json_equal(a, b)))
        }
        _ => a == b,
    }
}

/// A finite number as JavaScript writes it (`String(n)`).
pub(crate) fn js_number(n: f64) -> String {
    if n == 0.0 {
        return "0".to_owned();
    }
    if (1e-6..1e21).contains(&n.abs()) {
        return n.to_string();
    }
    let s = format!("{n:e}");
    if s.contains("e-") {
        s
    } else {
        s.replace('e', "e+")
    }
}

/// A slider's value as its live view shows it: to 12 significant digits.
pub(crate) fn readout(n: f64) -> String {
    js_number(format!("{n:.11e}").parse().unwrap_or(n))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn saved(state: &Value) -> State<'_> {
        State {
            saved: state.as_object().unwrap(),
            own: None,
        }
    }

    fn of(state: Value) -> Option<String> {
        kind(saved(&state)).map(|k| format!("{k:?}"))
    }

    #[test]
    fn shapes() {
        let starts = |state: Value, name: &str| {
            let got = of(state.clone());
            assert!(
                got.as_deref().is_some_and(|g| g.starts_with(name)),
                "{state}: {got:?}"
            );
        };
        starts(json!({"options": ["a"], "value": "a"}), "Dropdown");
        starts(json!({"min": 0, "max": 1, "value": 0.5}), "Slider");
        starts(json!({"value": false}), "Checkbox");
        starts(json!({"value": "#000000", "placeholder": ""}), "Text");
        starts(json!({"value": "#aBc123"}), "Color");
        for state in [
            json!({}),
            json!({"value": 1}),
            json!({"value": "plain"}),
            json!({"value": "#abc"}),
            json!({"value": "x", "placeholder": 1}),
            json!({"value": "#000000", "placeholder": 1}),
            json!({"options": [1], "value": 1}),
            json!({"options": [{"label": "a"}], "value": 1}),
            json!({"min": 1, "max": 1, "value": 1}),
            json!({"min": 0, "max": 1, "value": 1, "scale": "log"}),
            json!({"min": "0", "max": 1, "value": 1}),
        ] {
            assert_eq!(of(state.clone()), None, "{state}");
        }
    }

    #[test]
    fn dropdown_values_compare_as_json() {
        let state = json!({"options": [{"label": "one", "value": {"a": [1.0], "b": null}}],
            "value": {"b": null, "a": [1]}});
        assert!(matches!(
            kind(saved(&state)),
            Some(Kind::Dropdown {
                chosen: Some("one"),
                ..
            })
        ));
    }

    #[test]
    fn json_of_another_size_or_type_is_not_equal() {
        for (a, b) in [
            (json!({"a": 1}), json!({"a": 1, "b": 2})),
            (json!([1]), json!([1, 2])),
            (json!([1]), json!({"0": 1})),
        ] {
            assert!(!json_equal(&a, &b), "{a} {b}");
            assert!(!json_equal(&b, &a), "{b} {a}");
        }
    }

    #[test]
    fn numbers_as_javascript_writes_them() {
        for (n, text) in [
            (0.1 + 0.2, "0.3"),
            (25.0, "25"),
            (-0.0, "0"),
            (1.0 / 3.0, "0.333333333333"),
            (1e-7, "1e-7"),
            (1.5e21, "1.5e+21"),
        ] {
            assert_eq!(readout(n), text);
        }
        assert_eq!(Kind::log_position(0.001, 1.0, 0.1).to_string(), "667");
        assert_eq!(Kind::log_position(0.001, 1.0, 5.0), 1000.0);
        assert_eq!(Kind::log_position(0.001, 1.0, -1.0), 0.0);
    }
}
