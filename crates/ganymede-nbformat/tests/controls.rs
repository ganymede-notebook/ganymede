//! How the HTML and Markdown exports show widget controls and other widgets
//! (ganymede#1628).

use ganymede_nbformat::{to_html, to_markdown, CodeMode, HtmlOptions, Notebook};
use serde_json::{json, Map, Value};

const CSS: &str = ".cdpk-control { display: inline-flex; }";
const VIEW: &str = "application/vnd.jupyter.widget-view+json";
const NOTE: &str = "This page shows saved output, so its controls are locked. To move them, open the notebook in Ganymede.";
const MD_NOTE: &str =
    "*Controls at their saved values. To change them, open the notebook in Ganymede.*";
const WIDGET_NOTE: &str = "An interactive widget. To use it, open the notebook in Ganymede.";

/// A widget output, with its `text/plain` as cdp-kernel writes it.
fn widget(id: &str) -> Value {
    output(json!({VIEW: {"model_id": id}, "text/plain": format!("Widget({id})")}))
}

fn output(data: Value) -> Value {
    json!({"output_type": "display_data", "metadata": {}, "data": data})
}

fn image() -> Value {
    output(json!({"image/svg+xml": "<svg></svg>", "text/plain": "Plot"}))
}

fn stream() -> Value {
    json!({"output_type": "stream", "name": "stdout", "text": "printed\n"})
}

/// A notebook of one code cell, with the saved state of `models`: each a
/// control's state, which gets the controls' CSS.
fn notebook(outputs: Vec<Value>, models: &[(&str, Value)]) -> Notebook {
    let mut state = Map::new();
    for (id, model) in models {
        let mut model = model.clone();
        let fields = model.as_object_mut().unwrap();
        fields.entry("_css").or_insert_with(|| CSS.into());
        fields.insert("_esm".into(), "SECRET_VIEW_CODE".into());
        state.insert((*id).to_owned(), json!({"state": model}));
    }
    serde_json::from_value(json!({
        "nbformat": 4, "nbformat_minor": 5,
        "metadata": {"widgets": {"application/vnd.jupyter.widget-state+json": {"state": state}}},
        "cells": [{"cell_type": "code", "id": "a", "metadata": {}, "execution_count": 1,
            "source": "controls()", "outputs": outputs}]
    }))
    .unwrap()
}

/// The page's cells, without its style and script.
fn html_with(nb: &Notebook, opts: &HtmlOptions) -> String {
    let page = to_html(nb, "n", opts).body;
    let from = page.find("<article").unwrap();
    let to = page.find("</article>").unwrap();
    page[from..to].to_owned()
}

fn html(nb: &Notebook) -> String {
    html_with(nb, &HtmlOptions::default())
}

fn markdown(nb: &Notebook) -> String {
    let body = to_markdown(nb, "n").body;
    body.strip_prefix("```\ncontrols()\n```\n\n")
        .unwrap()
        .trim_end()
        .to_owned()
}

#[test]
fn each_kind_is_locked_at_its_saved_value() {
    let models = [
        (
            "d",
            json!({"label": "Wheel", "value": 52,
                "options": [{"label": "30 teeth", "value": 30}, {"label": "52 teeth", "value": 52.0}]}),
        ),
        (
            "s",
            json!({"label": "Start x", "min": -1.9, "max": 1.9, "step": 0.1, "value": 0.30000000000000004}),
        ),
        (
            "l",
            json!({"label": "Rate", "min": 0.001, "max": 1, "scale": "log", "value": 0.1}),
        ),
        ("c", json!({"label": "Filled", "value": true})),
        (
            "t",
            json!({"label": "Title", "value": "", "placeholder": "a title"}),
        ),
        ("k", json!({"label": "Color", "value": "#4f7cac"})),
        ("u", json!({"options": ["a", "b"], "value": "z"})),
    ];
    let nb = notebook(models.iter().map(|(id, _)| widget(id)).collect(), &models);
    let page = html(&nb);
    for expected in [
        "<label><span>Wheel</span><select disabled><option>52 teeth</option></select></label>",
        "<label><span>Start x</span><input type=\"range\" disabled min=\"-1.9\" max=\"1.9\" step=\"any\" value=\"0.30000000000000004\"><span class=\"value\">0.3</span></label>",
        "<label><span>Rate</span><input type=\"range\" disabled min=\"0\" max=\"1000\" step=\"any\" value=\"667\"><span class=\"value\">0.1</span></label>",
        "<label><input type=\"checkbox\" disabled checked><span>Filled</span></label>",
        "<label><span>Title</span><input type=\"text\" disabled value=\"\" placeholder=\"a title\"></label>",
        "<label><span>Color</span><input type=\"color\" disabled value=\"#4f7cac\"><span class=\"value\">#4f7cac</span></label>",
        "<label><select disabled aria-label=\"Control\"><option>&quot;z&quot;</option></select></label>",
    ] {
        assert!(page.contains(expected), "{expected}\n{page}");
    }
    assert_eq!(page.matches(NOTE).count(), 1, "{page}");
    assert!(!page.contains("Widget(") && !page.contains("SECRET_VIEW_CODE"));

    assert_eq!(
        markdown(&nb),
        format!(
            "Wheel: **52 teeth** · Start x: **0.3** · Rate: **0.1** · Filled: **on** · \
             Title: **(empty)** · Color: **#4f7cac** · **\"z\"**\n\n{MD_NOTE}"
        )
    );
}

#[test]
fn panels_take_the_output_after_their_controls() {
    let model = json!({"label": "On", "value": false});
    let models = [("a", model.clone()), ("b", model)];
    let panel = |outputs: Vec<Value>| html(&notebook(outputs, &models));

    let page = panel(vec![widget("a"), widget("b"), image()]);
    assert_eq!(page.matches("class=\"panel\"").count(), 1);
    assert_eq!(page.matches(NOTE).count(), 1);
    let inside = format!("{NOTE}</p><figure class=\"image\">");
    assert!(page.contains(&inside), "{page}");
    assert!(page.contains("</figure></div></div></section>"), "{page}");

    // A stream stays outside, and so does what follows it.
    let page = panel(vec![widget("a"), stream(), image()]);
    assert!(
        page.contains(&format!("{NOTE}</p></div><pre class=\"stream\">")),
        "{page}"
    );

    // Alone, and two rows in one cell.
    let page = panel(vec![widget("a")]);
    assert!(page.contains(&format!("{NOTE}</p></div></div></section>")));
    let page = panel(vec![widget("a"), image(), widget("b"), image()]);
    assert_eq!(page.matches("class=\"panel\"").count(), 2);
    assert_eq!(page.matches(NOTE).count(), 2);

    // Another widget stays outside.
    let page = panel(vec![widget("a"), widget("unsaved")]);
    assert!(
        page.contains(&format!("{NOTE}</p></div><p class=\"left-out\">")),
        "{page}"
    );

    let md = markdown(&notebook(vec![widget("a"), widget("b"), stream()], &models));
    assert_eq!(
        md,
        format!("On: **off** · On: **off**\n\n{MD_NOTE}\n\n```\nprinted\n```")
    );
}

#[test]
fn a_cell_with_only_a_panel_shows_with_code_hidden() {
    let nb = notebook(vec![widget("a")], &[("a", json!({"value": true}))]);
    let page = html_with(
        &nb,
        &HtmlOptions {
            code: CodeMode::Hidden,
            ..HtmlOptions::default()
        },
    );
    assert!(page.contains("type=\"checkbox\" disabled checked aria-label=\"Control\""));
    assert!(!page.contains("controls()"));
}

#[test]
fn the_text_of_a_control_is_redacted_and_escaped() {
    let models = [
        (
            "t",
            json!({"label": "in /home/tom/a <b>", "value": "/home/tom/\"x\" {{y}}", "placeholder": "/home/tom"}),
        ),
        (
            "d",
            json!({"label": "D", "value": "v",
                "options": [{"label": "/home/tom/<o>", "value": "v"}]}),
        ),
        (
            "u",
            json!({"label": "U", "value": {"at": "/home/tom"}, "options": []}),
        ),
    ];
    let nb = notebook(models.iter().map(|(id, _)| widget(id)).collect(), &models);
    let page = html_with(
        &nb,
        &HtmlOptions {
            redact: vec![("/home/tom".into(), "~".into())],
            ..HtmlOptions::default()
        },
    );
    assert!(!page.contains("/home/tom"), "{page}");
    for expected in [
        "<span>in ~/a &lt;b&gt;</span>",
        "value=\"~/&quot;x&quot; {{y}}\" placeholder=\"~\"",
        "<option>~/&lt;o&gt;</option>",
        "<option>{&quot;at&quot;:&quot;~&quot;}</option>",
    ] {
        assert!(page.contains(expected), "{expected}\n{page}");
    }
}

#[test]
fn markdown_in_labels_and_values_is_escaped() {
    let nb = notebook(
        vec![widget("t")],
        &[(
            "t",
            json!({"label": "1. *a*\n\n# [b]", "value": " <img src=x>\r\n`c` ", "placeholder": ""}),
        )],
    );
    assert_eq!(
        markdown(&nb),
        format!("1\\. \\*a\\* # \\[b\\]: **\\<img src=x\\> \\`c\\`**\n\n{MD_NOTE}")
    );
}

#[test]
fn a_saved_control_with_html_is_still_a_control() {
    let mut view = widget("a");
    view["data"]["text/html"] = "<p>still form</p>".into();
    let nb = notebook(vec![view], &[("a", json!({"value": true}))]);
    assert!(html(&nb).contains("type=\"checkbox\""));
    assert!(!html(&nb).contains("still form"));
    assert!(markdown(&nb).starts_with("**on**"));
}

#[test]
fn widgets_that_are_not_controls() {
    let not_controls = [
        // No saved state.
        notebook(vec![widget("a")], &[]),
        // Another widget's CSS, and an unknown shape.
        notebook(
            vec![widget("a")],
            &[("a", json!({"value": true, "_css": "button {}"}))],
        ),
        notebook(vec![widget("a")], &[("a", json!({"count": 10}))]),
        notebook(
            vec![widget("a")],
            &[("a", json!({"min": 2, "max": 1, "value": 1}))],
        ),
        // Only the view.
        notebook(vec![output(json!({VIEW: {"model_id": "a"}}))], &[]),
    ];
    for nb in &not_controls {
        let page = html(nb);
        assert!(
            page.contains(&format!("<p class=\"left-out\">{WIDGET_NOTE}</p>")),
            "{page}"
        );
        assert!(!page.contains("Widget(") && !page.contains("disabled"));
        assert_eq!(markdown(nb), WIDGET_NOTE);
    }

    // Another library's text says something, and other entries show.
    let slider = notebook(
        vec![output(
            json!({VIEW: {"model_id": "a"}, "text/plain": "IntSlider(value=7)"}),
        )],
        &[],
    );
    assert!(html(&slider).contains("<pre class=\"text\">IntSlider(value=7)</pre>"));
    assert_eq!(markdown(&slider), "```\nIntSlider(value=7)\n```");

    let mut view = widget("a");
    view["data"]["text/markdown"] = "**still**".into();
    let with_markdown = notebook(vec![view], &[]);
    assert!(html(&with_markdown).contains("<strong>still</strong>"));
    assert_eq!(markdown(&with_markdown), "**still**");

    // An image's description isn't the placeholder.
    let mut view = widget("a");
    view["data"]["image/svg+xml"] = "<svg></svg>".into();
    assert!(html(&notebook(vec![view], &[])).contains("alt=\"Output image\""));

    // An image that doesn't decode leaves the note, not the placeholder.
    let mut view = widget("a");
    view["data"]["image/png"] = "%%%".into();
    let bad = notebook(vec![view], &[]);
    assert!(html(&bad).contains(WIDGET_NOTE));
    assert_eq!(markdown(&bad), WIDGET_NOTE);
}

#[test]
fn an_outputs_own_state_is_the_one_shown() {
    let mut view = widget("a");
    view["metadata"]["docs"] = json!({"state": {"label": "R", "value": 2, "min": 0, "max": 9}});
    let model = json!({"label": "R", "value": 7, "min": 0, "max": 9});
    let nb = notebook(vec![view, stream(), widget("a")], &[("a", model.clone())]);
    let md = markdown(&nb);
    assert!(
        md.starts_with("R: **2**") && md.contains("R: **7**"),
        "{md}"
    );
    let page = html(&nb);
    assert!(page.contains("value=\"2\"") && page.contains("value=\"7\""));

    // As the docs site: an output's state without a value gives no control,
    // and the saved one doesn't fill it in.
    let mut view = widget("a");
    view["metadata"]["docs"] = json!({"state": {"label": "R"}});
    assert_eq!(
        markdown(&notebook(vec![view], &[("a", model)])),
        WIDGET_NOTE
    );
}

/// A value no option has is written as JSON, whose keys are text too.
#[test]
fn an_unmatched_value_is_redacted_in_keys_and_values() {
    let nb = notebook(
        vec![widget("d")],
        &[(
            "d",
            json!({"options": ["a"], "value": {"/home/tom/k": "/home/tom/v"}}),
        )],
    );
    let page = html_with(
        &nb,
        &HtmlOptions {
            redact: vec![("/home/tom".into(), "~".into())],
            ..Default::default()
        },
    );
    assert!(page.contains("{&quot;~/k&quot;:&quot;~/v&quot;}"), "{page}");
}

/// JSON doubles a backslash, so a Windows path is redacted before it is
/// quoted. Keys that become one name both show.
#[test]
fn an_unmatched_value_is_redacted_before_it_is_json() {
    let home = r"C:\Users\tom";
    let value = json!({
        "C:\\Users\\tom\\k": ["C:\\Users\\tom\\v", {"C:\\Users\\tom": 41}],
        "~\\k": null,
    });
    let nb = notebook(
        vec![widget("d")],
        &[("d", json!({"options": ["a"], "value": value}))],
    );
    let page = html_with(
        &nb,
        &HtmlOptions {
            redact: vec![(home.into(), "~".into()), ("41".into(), "[n]".into())],
            ..Default::default()
        },
    );
    for part in [
        r#"&quot;~\\k&quot;:[&quot;~\\v&quot;,{&quot;~&quot;:[n]}]"#,
        r#"&quot;~\\k&quot;:null"#,
    ] {
        assert!(page.contains(part), "{part}: {page}");
    }
    assert!(!page.contains("Users"), "{page}");
}

#[test]
fn markdown_escapes_each_mark_and_joins_lines() {
    let nb = notebook(
        vec![widget("t")],
        &[(
            "t",
            json!({"label": "a&b ~c~ $d$ e|f", "value": "g\rh", "placeholder": ""}),
        )],
    );
    assert_eq!(
        markdown(&nb),
        format!("a\\&b \\~c\\~ \\$d\\$ e\\|f: **g h**\n\n{MD_NOTE}")
    );
}
