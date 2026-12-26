//! `ganymede runs`: the run ledger's records, read from its database with
//! no server.

use anyhow::{Context, Result};
use clap::builder::PossibleValuesParser;
use clap::Args;
use ganymede_engine::nbformat::strip_ansi;
use ganymede_server::ledger::cli::{self, Query};
use serde_json::Value;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::ExitCode;

/// The width a table line is cut to, when `COLUMNS` doesn't say.
const WIDTH: usize = 100;
/// The fewest characters parameters are cut to.
const MIN_PARAMS: usize = 20;

#[derive(Args)]
pub struct RunsArgs {
    /// A notebook, for its runs, or a folder, for the runs of the notebooks
    /// now under it. Default: the current directory.
    path: Option<PathBuf>,
    /// Only runs with this status.
    #[arg(long, value_parser = PossibleValuesParser::new(cli::STATUSES))]
    status: Option<String>,
    /// Only runs this kind of caller asked for.
    #[arg(long, value_parser = PossibleValuesParser::new(cli::CALLERS))]
    caller: Option<String>,
    /// Only runs started at or after an RFC 3339 time, or a date (its
    /// midnight in UTC).
    #[arg(long, value_name = "TIME", value_parser = since)]
    since: Option<i64>,
    /// The most runs to list.
    #[arg(long, value_name = "N", default_value_t = 20,
          value_parser = clap::value_parser!(u32).range(1..))]
    limit: u32,
    /// One JSON record per line, as `GET /api/runs` answers them, with
    /// absolute paths.
    #[arg(long)]
    json: bool,
}

fn since(text: &str) -> std::result::Result<i64, String> {
    cli::parse_since(text).ok_or_else(|| "not an RFC 3339 time or a date".to_string())
}

pub fn run(args: RunsArgs) -> Result<ExitCode> {
    let listing = cli::list(&Query {
        path: args.path,
        status: args.status,
        caller: args.caller,
        since_ms: args.since,
        limit: args.limit as usize,
    })
    .map_err(anyhow::Error::msg)?;
    if listing.runs.is_empty() {
        eprintln!("no runs recorded");
        return Ok(ExitCode::SUCCESS);
    }
    let text = if args.json {
        listing.runs.iter().map(json_line).collect()
    } else {
        let cwd = std::env::current_dir().context("the current directory")?;
        let cwd = cwd.canonicalize().unwrap_or(cwd);
        let width = std::env::var("COLUMNS")
            .ok()
            .and_then(|c| c.parse().ok())
            .unwrap_or(WIDTH);
        table(&listing.runs, &cwd, width)
    };
    let mut out = std::io::stdout().lock();
    match out.write_all(text.as_bytes()).and_then(|()| out.flush()) {
        // `ganymede runs | head`.
        Err(e) if e.kind() == std::io::ErrorKind::BrokenPipe => return Ok(ExitCode::SUCCESS),
        written => written.context("writing to stdout")?,
    }
    if listing.more && !args.json {
        eprintln!("older runs are not shown; --limit shows more");
    }
    Ok(ExitCode::SUCCESS)
}

/// Whether a terminal would act on `c`, or reorder the text around it.
fn unsafe_to_print(c: char) -> bool {
    c.is_control()
        || matches!(c, '\u{61c}' | '\u{200e}' | '\u{200f}' | '\u{2028}'..='\u{202e}' | '\u{2066}'..='\u{2069}')
}

/// `text` with such characters written out, as `\u{1b}`.
fn shown(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for c in text.chars() {
        if unsafe_to_print(c) {
            out.extend(c.escape_default());
        } else {
            out.push(c);
        }
    }
    out
}

/// A record as one line of JSON. Its strings keep their values: what JSON
/// leaves raw, such as U+009B, is written as `\u009b`.
fn json_line(run: &Value) -> String {
    let mut line = String::new();
    for c in run.to_string().chars() {
        if unsafe_to_print(c) {
            line.push_str(&format!("\\u{:04x}", u32::from(c)));
        } else {
            line.push(c);
        }
    }
    line.push('\n');
    line
}

fn cut(text: &str, width: usize) -> String {
    if text.chars().count() <= width {
        return text.to_string();
    }
    let mut cut: String = text.chars().take(width.saturating_sub(1)).collect();
    cut.push('…');
    cut
}

fn duration(ms: Option<u64>) -> String {
    let Some(ms) = ms else {
        return "-".into();
    };
    let s = ms / 1000;
    match s {
        0 => format!("{ms}ms"),
        1..=59 => format!("{}.{}s", s, ms % 1000 / 100),
        60..=3599 => format!("{}m{:02}s", s / 60, s % 60),
        _ => format!("{}h{:02}m", s / 3600, s % 3600 / 60),
    }
}

/// One line per run, and under a failed one its error's first line.
fn table(runs: &[Value], cwd: &Path, width: usize) -> String {
    let rows: Vec<[String; 5]> = runs
        .iter()
        .map(|run| {
            let text = |v: &Value| v.as_str().unwrap_or_default().to_string();
            let caller = match run["caller"]["name"].as_str() {
                Some(name) => format!("{} {name}", text(&run["caller"]["kind"])),
                None => text(&run["caller"]["kind"]),
            };
            let path = Path::new(run["path"].as_str().unwrap_or_default());
            let path = path.strip_prefix(cwd).unwrap_or(path);
            [
                cli::local_time(run["started_at"].as_str().unwrap_or_default()),
                text(&run["status"]),
                duration(run["duration_ms"].as_u64()),
                cut(&shown(&caller), 30),
                shown(&path.to_string_lossy()),
            ]
        })
        .collect();
    let mut widths = [0; 5];
    for row in &rows {
        for (w, cell) in widths.iter_mut().zip(row) {
            *w = (*w).max(cell.chars().count());
        }
    }
    let mut out = String::new();
    for (row, run) in rows.iter().zip(runs) {
        let mut line = String::new();
        for (cell, w) in row.iter().zip(widths) {
            line.push_str(&format!("{cell:<w$}  "));
        }
        let params: Vec<String> = run["params"]
            .as_object()
            .into_iter()
            .flatten()
            .map(|(name, value)| match value.as_str() {
                Some(s) => format!("{name}={s}"),
                None => format!("{name}={value}"),
            })
            .collect();
        let room = width.saturating_sub(line.chars().count()).max(MIN_PARAMS);
        line.push_str(&cut(&shown(&params.join(" ")), room));
        out.push_str(line.trim_end());
        out.push('\n');
        if let Some(error) = run["error"].as_str() {
            let first = strip_ansi(error.lines().next().unwrap_or_default());
            out.push_str(&format!("  {}\n", shown(&first)));
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn durations_are_short() {
        assert_eq!(duration(None), "-");
        assert_eq!(duration(Some(420)), "420ms");
        assert_eq!(duration(Some(4_750)), "4.7s");
        assert_eq!(duration(Some(125_000)), "2m05s");
        assert_eq!(duration(Some(3_720_000)), "1h02m");
    }

    #[test]
    fn a_table_never_holds_a_control_character() {
        let bad = "a\u{1b}[2J\u{7}\u{9b}31m\u{202e}\r\nb";
        let run = json!({"path": format!("/w/{bad}.ipynb"), "status": "error",
            "started_at": "2026-12-26T08:00:00Z", "duration_ms": 1,
            "caller": {"kind": "http", "name": bad}, "params": {bad: bad, "n": [bad]},
            "error": bad});
        let out = table(std::slice::from_ref(&run), Path::new("/w"), 500);
        assert!(
            !out.chars().any(|c| c != '\n' && unsafe_to_print(c)),
            "{out:?}"
        );
        // The name, the caller, a parameter and the error are all there.
        assert_eq!(out.lines().count(), 2, "{out}");
        assert!(out.contains("\\u{1b}"), "{out}");

        let line = json_line(&run);
        assert!(!line.trim_end().chars().any(unsafe_to_print), "{line:?}");
        assert_eq!(serde_json::from_str::<Value>(&line).unwrap(), run);
    }

    #[test]
    fn parameters_are_cut_to_the_width() {
        let run = json!({"path": "/w/a.ipynb", "status": "ok", "caller": {"kind": "cli"},
            "started_at": "2026-12-26T08:00:00Z", "params": {"long": "x".repeat(200)}});
        let out = table(&[run], Path::new("/w"), 80);
        let line = out.lines().next().unwrap();
        assert_eq!(line.chars().count(), 80, "{line}");
        assert!(line.contains("  a.ipynb  long=xxx"), "{line}");
        assert!(line.ends_with('…'), "{line}");
    }
}
