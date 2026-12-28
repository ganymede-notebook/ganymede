//! `ganymede execute --record` and `ganymede runs` (#1303), with the
//! built-in `fake` kernel.

mod common;

use common::*;
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::process::{Command, Output, Stdio};
use std::time::{Duration, Instant};

/// A data dir and a canonical folder of one test's own.
struct Place {
    data: tempfile::TempDir,
    _work: tempfile::TempDir,
    work: PathBuf,
}

fn place() -> Place {
    let work = tempfile::tempdir().unwrap();
    Place {
        data: tempfile::tempdir().unwrap(),
        work: work.path().canonicalize().unwrap(),
        _work: work,
    }
}

impl Place {
    fn command(&self, cwd: &str, args: &[&str]) -> Command {
        let mut c = ganymede(args);
        c.env("JUPYTER_DATA_DIR", self.data.path())
            .env("TZ", "UTC")
            .env_remove("COLUMNS")
            .current_dir(self.work.join(cwd));
        c
    }

    fn output(&self, cwd: &str, args: &[&str]) -> Output {
        self.command(cwd, args).output().unwrap()
    }

    /// Write a notebook of `cells` on `kernel` at `path` under the folder.
    fn notebook_on(&self, path: &str, kernel: &str, cells: &[&str]) {
        let cells: Vec<Value> = cells
            .iter()
            .enumerate()
            .map(|(i, source)| {
                json!({"cell_type": "code", "execution_count": null, "id": format!("c{i}"),
                    "metadata": {}, "outputs": [], "source": source})
            })
            .collect();
        let kernelspec = match kernel {
            "" => json!({}),
            k => json!({"kernelspec": {"name": k, "display_name": k}}),
        };
        let nb = json!({"cells": cells, "metadata": kernelspec,
            "nbformat": 4, "nbformat_minor": 5});
        let path = self.work.join(path);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, nb.to_string()).unwrap();
    }

    fn notebook(&self, path: &str, cells: &[&str]) {
        self.notebook_on(path, "fake", cells);
    }

    fn db(&self) -> PathBuf {
        self.data.path().join("ganymede_runs.db")
    }

    fn ids_db(&self) -> PathBuf {
        self.data.path().join("ganymede_file_ids.db")
    }

    /// Run and record `notebook` from `cwd`.
    fn record(&self, cwd: &str, notebook: &str, more: &[&str]) -> Output {
        let mut args = vec!["execute", "--record", "--results", notebook];
        args.extend(more);
        self.output(cwd, &args)
    }

    /// What `runs --json` lists, newest first.
    fn runs(&self, args: &[&str]) -> Vec<Value> {
        let mut all = vec!["runs", "--json"];
        all.extend(args);
        let out = self.output("", &all);
        assert!(out.status.success(), "{}", stderr(&out));
        stdout(&out)
            .lines()
            .map(|l| serde_json::from_str(l).unwrap())
            .collect()
    }

    fn only_run(&self) -> Value {
        let mut runs = self.runs(&[]);
        assert_eq!(runs.len(), 1, "{runs:#?}");
        runs.remove(0)
    }

    /// `column` of every row, oldest first, read from the database itself.
    fn column(&self, column: &str) -> Vec<String> {
        if !self.db().exists() {
            return Vec::new();
        }
        let db = rusqlite::Connection::open(self.db()).unwrap();
        let sql = format!("SELECT ifnull({column}, '') FROM runs ORDER BY seq");
        let Ok(mut rows) = db.prepare(&sql) else {
            return Vec::new();
        };
        let Ok(rows) = rows.query_map([], |r| r.get(0)) else {
            return Vec::new();
        };
        rows.filter_map(Result::ok).collect()
    }

    fn at(&self, path: &str) -> String {
        self.work.join(path).to_str().unwrap().to_string()
    }
}

/// The results line.
fn line(out: &Output) -> Value {
    serde_json::from_str(stdout(out).trim()).unwrap_or_else(|e| panic!("{e}: {}", stderr(out)))
}

#[test]
fn nothing_is_recorded_without_the_flag() {
    let p = place();
    p.notebook("a.ipynb", &["1"]);
    let out = run_ok(p.command("", &["execute", "--results", "a.ipynb"]));
    assert!(line(&out).get("run_id").is_none());
    assert!(!p.db().exists());
}

#[test]
fn a_run_that_ends_is_recorded_ok() {
    let p = place();
    p.notebook("a.ipynb", &[r#"result m {"v": 2}"#]);
    let out = p.record("", "a.ipynb", &["-p", "day=2026-12-26", "-p", "n=7"]);
    assert!(out.status.success(), "{}", stderr(&out));
    let run = p.only_run();
    assert_eq!(line(&out)["run_id"], run["id"]);
    assert_eq!(run["status"], "ok");
    assert_eq!(run["caller"], json!({"kind": "cli"}));
    assert_eq!(run["params"], json!({"day": "2026-12-26", "n": 7}));
    assert_eq!(run["results"], json!({"m": {"v": 2}}));
    assert_eq!(run["kernel"], "fake");
    assert_eq!(run["path"], p.at("a.ipynb"));
    assert!(run["source_hash"].as_str().unwrap().starts_with("v1:"));
    for name in ["path_at_run", "error", "checks", "copy", "request_id"] {
        assert!(run.get(name).is_none(), "{name}: {run}");
    }
    assert!(run["duration_ms"].is_u64() && run["finished_at"].is_string());
}

#[test]
fn allowed_errors_end_ok() {
    let p = place();
    p.notebook("a.ipynb", &["raise", "1"]);
    let out = p.record("", "a.ipynb", &["--allow-errors"]);
    assert!(out.status.success(), "{}", stderr(&out));
    assert_eq!(p.only_run()["status"], "ok");
}

#[test]
fn a_failed_cell_or_a_dead_kernel_is_an_error_with_the_earlier_results() {
    for (cell, says) in [("raise", "cell 1 failed"), ("die", "kernel")] {
        let p = place();
        p.notebook("a.ipynb", &["result m 1", cell, "result n 2"]);
        let out = p.record("", "a.ipynb", &[]);
        assert_eq!(out.status.code(), Some(1));
        let run = p.only_run();
        assert_eq!(run["status"], "error", "{cell}");
        assert_eq!(run["error"], line(&out)["error"], "{cell}");
        assert!(run["error"].as_str().unwrap().contains(says), "{run}");
        assert_eq!(run["results"], json!({"m": 1}), "{cell}");
        assert_eq!(line(&out)["run_id"], run["id"]);
    }
}

#[test]
fn a_cell_past_its_timeout_is_recorded_as_timeout() {
    let p = place();
    p.notebook("a.ipynb", &["result m 1", "sleep 60000"]);
    let out = p.record("", "a.ipynb", &["--timeout", "1"]);
    assert_eq!(out.status.code(), Some(1));
    let run = p.only_run();
    assert_eq!(run["status"], "timeout", "{run}");
    assert!(
        run["error"].as_str().unwrap().contains("timed out"),
        "{run}"
    );
    assert_eq!(run["results"], json!({"m": 1}));
}

#[test]
fn a_kernel_that_does_not_start_is_recorded_as_an_error() {
    let p = place();
    p.notebook_on("a.ipynb", "no-such-kernel", &["1"]);
    let out = p.record("", "a.ipynb", &[]);
    assert_eq!(out.status.code(), Some(1));
    let run = p.only_run();
    assert_eq!(run["status"], "error");
    assert_eq!(run["kernel"], "no-such-kernel");
    assert_eq!(run["error"], line(&out)["error"]);
    assert_eq!(line(&out)["run_id"], run["id"]);
}

#[test]
fn what_fails_before_a_kernel_is_not_recorded() {
    let p = place();
    std::fs::write(p.work.join("bad.ipynb"), "not json").unwrap();
    p.notebook_on("nameless.ipynb", "", &["1"]);
    for name in ["bad.ipynb", "nameless.ipynb", "missing.ipynb"] {
        let out = p.record("", name, &[]);
        assert_eq!(out.status.code(), Some(1), "{name}");
        assert!(line(&out).get("run_id").is_none(), "{name}");
    }
    assert!(p.column("status").is_empty());
}

#[test]
fn a_failed_check_is_ok_with_checks_and_the_reference_is_not_recorded() {
    let p = place();
    p.notebook("a.ipynb", &["result m 1"]);
    p.notebook("ref.ipynb", &["result m 2"]);
    std::fs::write(p.work.join("want.json"), r#"{"results": {"m": 3}}"#).unwrap();
    for flags in [["--expect", "want.json"], ["--expect-from", "ref.ipynb"]] {
        let out = p.record("", "a.ipynb", &flags);
        assert_eq!(out.status.code(), Some(1), "{}", stderr(&out));
        let run = p.runs(&[]).remove(0);
        assert_eq!(run["status"], "ok");
        assert_eq!(run["checks"], line(&out)["checks"]);
        assert_eq!(run["checks"]["passed"], false);
    }
    assert_eq!(p.column("path"), ["a.ipynb", "a.ipynb"]);
}

#[test]
fn an_output_that_cannot_be_written_is_an_error() {
    let p = place();
    p.notebook("a.ipynb", &["result m 1"]);
    let out = p.record("", "a.ipynb", &["-o", "no/such/dir/out.ipynb"]);
    assert_eq!(out.status.code(), Some(1));
    let run = p.only_run();
    assert_eq!(run["status"], "error", "{run}");
    assert!(run["error"].as_str().unwrap().contains("writing"), "{run}");
    assert_eq!(run["results"], json!({"m": 1}));
    assert!(run.get("copy").is_none());
}

#[test]
fn copy_is_the_output_under_the_root_that_is_not_the_notebook() {
    let p = place();
    p.notebook("proj/a.ipynb", &["1"]);
    for (flags, copy) in [
        (vec!["-o", "out.ipynb"], Some(p.at("proj/out.ipynb"))),
        (vec!["-o", "../out.ipynb"], None),
        (vec!["-o", "./a.ipynb"], None),
        (vec!["--inplace"], None),
    ] {
        let mut args = vec!["execute", "--record", "a.ipynb"];
        args.extend(&flags);
        run_ok(p.command("proj", &args));
        let run = p.runs(&[]).remove(0);
        assert_eq!(run["copy"].as_str(), copy.as_deref(), "{flags:?}");
    }
    let args = ["execute", "--record", "a.ipynb", "-o", "-"];
    run_ok(p.command("proj", &args));
    assert!(p.runs(&[])[0].get("copy").is_none());
}

#[test]
fn the_root_is_the_current_directory_or_the_notebooks_folder_outside_it() {
    let p = place();
    p.notebook("proj/sub/a.ipynb", &["1"]);
    std::fs::create_dir_all(p.work.join("elsewhere")).unwrap();
    assert!(p.record("proj", "sub/a.ipynb", &[]).status.success());
    let outside = p.record("elsewhere", "../proj/sub/a.ipynb", &[]);
    assert!(outside.status.success(), "{}", stderr(&outside));
    assert_eq!(p.column("root"), [p.at("proj"), p.at("proj/sub")]);
    assert_eq!(p.column("path"), ["sub/a.ipynb", "a.ipynb"]);
    assert!(p.column("caller_name").iter().all(String::is_empty));
}

/// As a server records it, for the host API's `runs.list` to check.
#[cfg(unix)]
#[test]
fn a_run_through_a_link_records_where_it_led() {
    let p = place();
    p.notebook("private/a.ipynb", &["1"]);
    std::os::unix::fs::symlink("private/a.ipynb", p.work.join("link.ipynb")).unwrap();
    for notebook in ["link.ipynb", "private/a.ipynb"] {
        assert!(p.record("", notebook, &[]).status.success());
    }
    assert_eq!(p.column("leads_to"), ["private/a.ipynb", ""]);
}

#[test]
fn an_unusable_ledger_warns_once_and_changes_nothing_else() {
    let p = place();
    p.notebook("a.ipynb", &["result m 1"]);
    p.notebook("b.ipynb", &["raise"]);
    std::fs::create_dir(p.db()).unwrap();
    let out = p.output("", &["execute", "--record", "a.ipynb", "b.ipynb"]);
    assert_eq!(out.status.code(), Some(1), "b fails, as without --record");
    let warnings = stderr(&out).matches("isn't recorded").count();
    assert_eq!(warnings, 1, "{}", stderr(&out));

    let out = p.record("", "a.ipynb", &[]);
    assert!(out.status.success(), "{}", stderr(&out));
    assert!(line(&out).get("run_id").is_none());
    assert_eq!(line(&out)["results"], json!({"m": 1}));
}

/// `execute --record` of a cell that doesn't end, once its row is made and
/// its kernel has had the time to get busy.
#[cfg(unix)]
fn start_endless(p: &Place, cell: &str, more: &[&str]) -> KillOnDrop {
    let (child, lines) = start_endless_with_stderr(p, cell, more);
    std::thread::spawn(move || lines.for_each(drop));
    child
}

/// [`start_endless`], with the lines of stderr still to come.
#[cfg(unix)]
fn start_endless_with_stderr(
    p: &Place,
    cell: &str,
    more: &[&str],
) -> (KillOnDrop, impl Iterator<Item = String> + Send + 'static) {
    p.notebook("a.ipynb", &["result m 1", cell]);
    let child = p
        .command("", &["execute", "--record", "-v", "--results", "a.ipynb"])
        .args(more)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    let mut child = KillOnDrop(child);
    // `-v` says when the first cell has ended, so the second is going.
    let err = child.0.stderr.take().unwrap();
    let lines = std::io::BufRead::lines(std::io::BufReader::new(err));
    let mut lines = lines.map(Result::unwrap);
    assert!(
        lines.any(|l| l.contains("cell 0 [1] ok")),
        "the first cell never ended"
    );
    assert_eq!(p.column("status"), ["running"]);
    (child, lines)
}

#[cfg(unix)]
fn signal(child: &KillOnDrop, name: &str) {
    let status = Command::new("kill")
        .args([format!("-{name}"), child.0.id().to_string()])
        .status()
        .unwrap();
    assert!(status.success());
}

#[cfg(unix)]
fn wait(child: &mut KillOnDrop) -> (Option<i32>, String) {
    let deadline = Instant::now() + Duration::from_secs(30);
    loop {
        if let Some(status) = child.0.try_wait().unwrap() {
            let mut out = String::new();
            std::io::Read::read_to_string(child.0.stdout.as_mut().unwrap(), &mut out).unwrap();
            return (status.code(), out);
        }
        assert!(Instant::now() < deadline, "still running");
        std::thread::sleep(Duration::from_millis(10));
    }
}

#[cfg(unix)]
#[test]
fn a_run_stopped_by_a_signal_is_recorded_as_cancelled_before_it_exits() {
    for (signals, cell, code) in [
        (&["TERM"][..], "sleep 600000", 143),
        (&["HUP"][..], "sleep 600000", 129),
        (&["INT", "INT"][..], "hang 600000", 130),
    ] {
        let p = place();
        let mut child = start_endless(&p, cell, &[]);
        for (i, s) in signals.iter().enumerate() {
            if i > 0 {
                // Apart, so both are delivered, and within the window.
                std::thread::sleep(Duration::from_millis(300));
            }
            signal(&child, s);
        }
        let (status, out) = wait(&mut child);
        assert_eq!(status, Some(code), "{signals:?}");
        // Read from the database: no later reader has tidied it.
        assert_eq!(p.column("status"), ["cancelled"], "{signals:?}");
        assert_eq!(p.column("error"), ["stopped by a signal"]);
        assert_eq!(p.column("results"), [r#"{"m":1}"#]);
        let line: Value = serde_json::from_str(out.trim()).unwrap();
        assert_eq!(p.column("id"), [line["run_id"].as_str().unwrap()]);
    }
}

/// A stopper may not wait for the kernel, so the row doesn't either.
#[cfg(unix)]
#[test]
fn a_run_stopped_by_a_signal_is_recorded_before_its_kernel_is_stopped() {
    let p = place();
    let (mut child, mut lines) = start_endless_with_stderr(&p, "hang 600000", &[]);
    signal(&child, "TERM");
    assert!(lines.any(|l| l == "ganymede: stopping kernel"));
    assert_eq!(p.column("status"), ["cancelled"]);
    std::thread::spawn(move || lines.for_each(drop));
    wait(&mut child);
}

#[cfg(unix)]
#[test]
fn a_killed_runs_row_is_cancelled_by_the_next_reader() {
    let p = place();
    let mut child = start_endless(&p, "sleep 600000", &[]);
    // While it lives, a reader leaves its row alone.
    assert_eq!(p.only_run()["status"], "running");
    signal(&child, "KILL");
    wait(&mut child);
    assert_eq!(p.column("status"), ["running"]);
    let run = p.only_run();
    assert_eq!(run["status"], "cancelled");
    assert_eq!(run["error"], "the command stopped before the run ended");
    assert!(run["duration_ms"].is_null());
    let table = stdout(&p.output("", &["runs"]));
    assert!(table.contains("cancelled  -  "), "{table}");
}

#[test]
fn reading_with_no_database_makes_none() {
    let p = place();
    for args in [&["runs"][..], &["runs", "--json"], &["runs", "a.ipynb"]] {
        let out = p.output("", args);
        assert!(out.status.success());
        assert_eq!(stderr(&out), "no runs recorded\n");
        assert_eq!(stdout(&out), "");
    }
    assert_eq!(std::fs::read_dir(p.data.path()).unwrap().count(), 0);
}

#[test]
fn an_unreadable_database_is_an_error_and_nothing_found_is_not() {
    let p = place();
    p.notebook("a.ipynb", &["1"]);
    assert!(p.record("", "a.ipynb", &[]).status.success());
    let out = p.output("", &["runs", "--status", "error", "--json"]);
    assert!(out.status.success());
    assert_eq!(
        (stdout(&out), stderr(&out)),
        ("".into(), "no runs recorded\n".into())
    );

    std::fs::write(p.db(), "not a database".repeat(100)).unwrap();
    let out = p.output("", &["runs"]);
    assert_eq!(out.status.code(), Some(1), "{}", stderr(&out));
    assert!(
        stderr(&out).contains("ganymede_runs.db"),
        "{}",
        stderr(&out)
    );
}

#[test]
fn a_notebooks_runs_are_listed_from_every_root() {
    let p = place();
    p.notebook("proj/a.ipynb", &["1"]);
    p.notebook("proj/b.ipynb", &["1"]);
    // `/`, as for the Mac app, and a project folder nested in it.
    let absolute = p.at("proj/a.ipynb");
    for (cwd, notebook) in [
        ("/", absolute.as_str()),
        ("proj", "a.ipynb"),
        ("proj", "b.ipynb"),
        ("", "proj/a.ipynb"),
    ] {
        assert!(p.record(cwd, notebook, &[]).status.success());
    }
    let ids = p.column("id");
    let listed = |args: &[&str]| -> Vec<String> {
        p.runs(args)
            .iter()
            .map(|r| r["id"].as_str().unwrap().to_string())
            .collect()
    };
    // Newest first over both roots.
    let a = [ids[3].clone(), ids[1].clone(), ids[0].clone()];
    assert_eq!(listed(&["proj/a.ipynb"]), a);
    assert_eq!(listed(&[&p.at("proj/a.ipynb")]), a);
    assert_eq!(listed(&["proj/b.ipynb"]), [ids[2].clone()]);
    assert_eq!(listed(&["proj"]).len(), 4);
    assert_eq!(listed(&[]).len(), 4);
    for run in p.runs(&["proj/a.ipynb"]) {
        assert_eq!(run["path"], p.at("proj/a.ipynb"));
    }
    assert_eq!(p.column("root")[0], "/");
}

#[test]
fn a_renamed_notebook_keeps_its_runs_and_a_deleted_one_is_found_by_its_path() {
    let p = place();
    p.notebook("proj/a.ipynb", &["1"]);
    assert!(p.record("proj", "a.ipynb", &[]).status.success());
    // As a server rooted here renames and deletes.
    let ids = ganymede_contents::FileIds::open(&p.ids_db(), &p.work.join("proj"));
    std::fs::rename(p.work.join("proj/a.ipynb"), p.work.join("proj/b.ipynb")).unwrap();
    ids.moved("a.ipynb", "b.ipynb");
    let run = p.runs(&["proj/b.ipynb"]).remove(0);
    assert_eq!(run["path"], p.at("proj/b.ipynb"));
    assert_eq!(run["path_at_run"], p.at("proj/a.ipynb"));
    assert!(p.runs(&["proj/a.ipynb"]).is_empty());

    std::fs::remove_file(p.work.join("proj/b.ipynb")).unwrap();
    ids.removed("b.ipynb");
    // At the path it ran at, which is all the ledger knows of it now.
    assert_eq!(p.runs(&["proj/a.ipynb"]).len(), 1);
    // Also when its folder is gone.
    std::fs::remove_dir_all(p.work.join("proj")).unwrap();
    assert_eq!(p.runs(&["proj/a.ipynb"]).len(), 1);
    // A new file there lists none of them.
    p.notebook("proj/a.ipynb", &["1"]);
    assert!(p.runs(&["proj/a.ipynb"]).is_empty());
}

#[test]
fn a_folder_lists_what_is_under_it_by_components() {
    let p = place();
    p.notebook("proj/a.ipynb", &["1"]);
    p.notebook("proj2/b.ipynb", &["1"]);
    for notebook in ["proj/a.ipynb", "proj2/b.ipynb"] {
        assert!(p.record("", notebook, &[]).status.success());
    }
    let out = run_ok(p.command("proj", &["runs"]));
    let table = stdout(&out);
    assert_eq!(table.lines().count(), 1, "{table}");
    // The start in local time, and the path from the current directory.
    let started = p.runs(&["proj"])[0]["started_at"].clone();
    let started = started.as_str().unwrap()[..19].replace('T', " ");
    assert!(table.starts_with(&format!("{started}  ok  ")), "{table}");
    assert!(table.contains("  cli  a.ipynb"), "{table}");
    assert_eq!(p.runs(&["proj2"]).len(), 1);
}

#[test]
fn reading_changes_no_file_ids_also_under_a_root_that_is_gone() {
    let p = place();
    p.notebook("gone/a.ipynb", &["1"]);
    assert!(p.record("gone", "a.ipynb", &[]).status.success());
    let ids = || -> Vec<(String, String, String)> {
        let db = rusqlite::Connection::open(p.ids_db()).unwrap();
        let mut rows = db
            .prepare("SELECT id, root, path FROM file_ids ORDER BY id")
            .unwrap();
        let rows = rows
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
            .unwrap();
        rows.map(Result::unwrap).collect()
    };
    let before = ids();
    std::fs::remove_dir_all(p.work.join("gone")).unwrap();
    assert_eq!(p.runs(&[]).len(), 1);
    assert_eq!(p.runs(&["gone/a.ipynb"]).len(), 1);
    assert_eq!(ids(), before);
}

#[test]
fn options_filter_and_limit_the_list() {
    let p = place();
    p.notebook("ok.ipynb", &["1"]);
    p.notebook("bad.ipynb", &["raise"]);
    for n in ["ok.ipynb", "bad.ipynb", "ok.ipynb"] {
        p.record("", n, &[]);
    }
    assert_eq!(p.runs(&["--status", "error"]).len(), 1);
    assert_eq!(p.runs(&["--status", "ok"]).len(), 2);
    assert_eq!(p.runs(&["--caller", "cli"]).len(), 3);
    assert_eq!(p.runs(&["--caller", "http"]).len(), 0);
    assert_eq!(p.runs(&["--since", "2000-01-01"]).len(), 3);
    assert_eq!(p.runs(&["--since", "2100-01-01T00:00:00Z"]).len(), 0);
    let two = p.runs(&["--limit", "2"]);
    assert_eq!(two, p.runs(&[])[..2]);
    let out = p.output("", &["runs", "--limit", "2"]);
    assert!(stderr(&out).contains("--limit"), "{}", stderr(&out));
    let out = p.output("", &["runs", "--limit", "3"]);
    assert_eq!(stderr(&out), "");
    for bad in [
        ["--status", "done"],
        ["--caller", "me"],
        ["--since", "yesterday"],
        ["--limit", "0"],
    ] {
        let out = p.output("", &["runs", bad[0], bad[1]]);
        assert_eq!(out.status.code(), Some(2), "{bad:?}");
    }
    // The error's first line, under its run.
    let out = stdout(&p.output("", &["runs", "--status", "error"]));
    let lines: Vec<&str> = out.lines().collect();
    assert_eq!(lines.len(), 2, "{out}");
    assert!(lines[1].starts_with("  cell 0 failed"), "{out}");
}

#[test]
fn control_characters_do_not_reach_the_terminal() {
    let p = place();
    p.notebook("a\u{1b}[31m.ipynb", &["1"]);
    let out = p.record("", "a\u{1b}[31m.ipynb", &["-p", "x=\u{1b}]0;hi\u{7}\u{9b}"]);
    assert!(out.status.success(), "{}", stderr(&out));
    for args in [&["runs"][..], &["runs", "--json"]] {
        let text = stdout(&p.output("", args));
        let raw: Vec<char> = text
            .chars()
            .filter(|c| c.is_control() && *c != '\n')
            .collect();
        assert!(raw.is_empty(), "{args:?}: {text:?}");
    }
    assert_eq!(p.only_run()["params"]["x"], "\u{1b}]0;hi\u{7}\u{9b}");
}

#[test]
fn json_is_the_apis_record_with_absolute_paths() {
    let p = place();
    p.notebook("a.ipynb", &["result m 1"]);
    run_ok(p.command("", &["execute", "--record", "a.ipynb", "-o", "o.ipynb"]));
    let run = p.only_run();
    let mut names: Vec<&str> = run
        .as_object()
        .unwrap()
        .keys()
        .map(String::as_str)
        .collect();
    names.sort_unstable();
    assert_eq!(
        names,
        [
            "caller",
            "copy",
            "duration_ms",
            "finished_at",
            "id",
            "kernel",
            "params",
            "path",
            "results",
            "source_hash",
            "started_at",
            "status"
        ]
    );
    for name in ["path", "copy"] {
        assert!(
            Path::new(run[name].as_str().unwrap()).is_absolute(),
            "{run}"
        );
    }
}

impl Place {
    fn sql(&self, sql: &str) {
        let db = rusqlite::Connection::open(self.db()).unwrap();
        db.execute_batch(sql).unwrap();
    }

    /// Add `count` copies of the first row, newer than it, with `set`, SQL
    /// expressions for columns, in which `n` counts from 1.
    fn copies(&self, count: u32, set: &[(&str, String)]) {
        let columns = [
            "id",
            "root",
            "file_id",
            "path",
            "source_hash",
            "kernel",
            "caller",
            "params",
            "status",
            "results",
            "checks_omitted",
            "started_ms",
            "instance",
        ];
        let values: Vec<String> = columns
            .iter()
            .map(|c| match set.iter().find(|(name, _)| name == c) {
                Some((_, value)) => value.clone(),
                None if *c == "id" => "'copy' || n".into(),
                None => c.to_string(),
            })
            .collect();
        self.sql(&format!(
            "WITH RECURSIVE count(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM count \
             WHERE n < {count}) INSERT INTO runs ({}) SELECT {} FROM runs, count \
             WHERE seq = 1",
            columns.join(", "),
            values.join(", "),
        ));
    }

    /// How many records `runs --json` lists for `path`.
    fn count(&self, path: &str) -> usize {
        self.runs(&[path]).len()
    }
}

/// `execute --record` of `notebooks`, which must run and say once why
/// none is recorded.
fn not_recorded(p: &Place) {
    let plain = stderr(&p.output("", &["execute", "--results", "a.ipynb"]));
    let out = p.record("", "a.ipynb", &[]);
    assert!(out.status.success(), "{}", stderr(&out));
    assert!(line(&out).get("run_id").is_none(), "{}", stdout(&out));
    let said = stderr(&out);
    assert_eq!(said.matches("isn't recorded").count(), 1, "{said}");
    assert!(said.contains("a.ipynb: this run isn't recorded"), "{said}");
    assert!(said.contains("file ids"), "{said}");
    // What the command says of the database without `--record`, and no more.
    let others = |text: &str| text.matches("per-process").count();
    assert_eq!(others(&said), others(&plain), "a second warning: {said}");
}

#[test]
fn a_run_whose_file_id_cannot_be_stored_is_not_recorded() {
    let p = place();
    p.notebook("a.ipynb", &["1"]);
    std::fs::write(p.ids_db(), "not a database".repeat(100)).unwrap();
    not_recorded(&p);
    assert!(p.column("id").is_empty());

    std::fs::remove_file(p.ids_db()).unwrap();
    ganymede_contents::FileIds::open(&p.ids_db(), &p.work);
    let other = rusqlite::Connection::open(p.ids_db()).unwrap();
    other.execute_batch("BEGIN EXCLUSIVE").unwrap();
    not_recorded(&p);
    assert!(p.column("id").is_empty());
    other.execute_batch("ROLLBACK").unwrap();

    // It opens, and refuses the id.
    other
        .execute_batch(
            "CREATE TRIGGER t BEFORE INSERT ON file_ids \
             BEGIN SELECT RAISE(ABORT, 'no'); END",
        )
        .unwrap();
    not_recorded(&p);
    assert!(p.column("id").is_empty());
}

/// A mount with no folder on disk has an empty root. Its paths are not
/// relative to the current directory.
#[test]
fn a_record_with_an_empty_root_is_not_listed() {
    let p = place();
    p.notebook("sub/a.ipynb", &["1"]);
    assert!(p.record("", "sub/a.ipynb", &[]).status.success());
    p.copies(1, &[("root", "''".into()), ("file_id", "'x'".into())]);
    for path in ["sub", "sub/a.ipynb"] {
        assert_eq!(p.count(path), 1, "{path}");
    }
}

#[test]
fn a_warning_names_the_notebook_and_comes_again_for_another_reason() {
    let p = place();
    for name in ["a.ipynb", "b.ipynb", "c.ipynb"] {
        p.notebook(name, &["1"]);
    }
    assert!(p.record("", "a.ipynb", &[]).status.success());
    p.sql(
        "CREATE TRIGGER a BEFORE INSERT ON runs WHEN NEW.path = 'a.ipynb' \
         BEGIN SELECT RAISE(ABORT, 'first reason'); END; \
         CREATE TRIGGER b BEFORE INSERT ON runs WHEN NEW.path <> 'a.ipynb' \
         BEGIN SELECT RAISE(ABORT, 'second reason'); END",
    );
    let args = ["execute", "--record", "a.ipynb", "b.ipynb", "c.ipynb"];
    let said = stderr(&run_ok(p.command("", &args)));
    let warnings: Vec<&str> = said
        .lines()
        .filter(|l| l.contains("isn't recorded"))
        .collect();
    assert_eq!(warnings.len(), 2, "{said}");
    assert!(warnings[0].contains("a.ipynb: ") && warnings[0].contains("first reason"));
    assert!(warnings[1].contains("b.ipynb: ") && warnings[1].contains("second reason"));
}

/// One connection serves every root: more of them than files may be open.
#[cfg(unix)]
#[test]
fn many_roots_are_read_with_few_files_open() {
    let p = place();
    p.notebook("a.ipynb", &["1"]);
    assert!(p.record("", "a.ipynb", &[]).status.success());
    p.copies(200, &[("root", "root || '/r' || n".into())]);
    let mut sh = Command::new("sh");
    sh.args(["-c", "ulimit -n 64 && exec \"$0\" runs --limit 500 --json"])
        .arg(ganymede(&[]).get_program())
        .env("JUPYTER_DATA_DIR", p.data.path())
        .current_dir(&p.work);
    let out = sh.output().unwrap();
    assert!(out.status.success(), "{}", stderr(&out));
    assert_eq!(stdout(&out).lines().count(), 201);
}

/// A page of the ledger ends at 4 MiB: the list reads on.
#[test]
fn large_records_are_listed_up_to_the_limit() {
    let p = place();
    p.notebook("a.ipynb", &["1"]);
    assert!(p.record("", "a.ipynb", &[]).status.success());
    let params = "'{\"x\":\"' || hex(zeroblob(1 << 19)) || '\"}'";
    p.copies(9, &[("params", params.into())]);
    let out = p.output("", &["runs", "--limit", "8"]);
    assert_eq!(stdout(&out).lines().count(), 8, "{}", stderr(&out));
    assert!(stderr(&out).contains("--limit"), "{}", stderr(&out));
}

#[cfg(unix)]
#[test]
fn a_table_shows_local_time() {
    let p = place();
    p.notebook("a.ipynb", &["1"]);
    assert!(p.record("", "a.ipynb", &[]).status.success());
    // 2026-01-02 03:04:05 UTC.
    p.sql("UPDATE runs SET started_ms = 1767323045000");
    let out = p.command("", &["runs"]).env("TZ", "Asia/Tokyo").output();
    let table = stdout(&out.unwrap());
    assert!(table.starts_with("2026-01-02 12:04:05  "), "{table}");
}

#[test]
fn an_unreadable_id_database_is_an_error() {
    let p = place();
    p.notebook("a.ipynb", &["1"]);
    assert!(p.record("", "a.ipynb", &[]).status.success());
    std::fs::write(p.ids_db(), "not a database".repeat(100)).unwrap();
    let out = p.output("", &["runs"]);
    assert_eq!(out.status.code(), Some(1), "{}", stderr(&out));
    let said = stderr(&out);
    assert!(said.contains("ganymede_file_ids.db"), "{said}");
}

#[test]
fn reading_makes_no_id_database() {
    let p = place();
    p.notebook("a.ipynb", &["1"]);
    assert!(p.record("", "a.ipynb", &[]).status.success());
    std::fs::remove_file(p.ids_db()).unwrap();
    assert_eq!(p.count("."), 1);
    assert!(!p.ids_db().exists());
}

/// A notebook or a folder asked for through a linked folder, a `..` across
/// a link, and a server's record under a path that goes through one.
#[cfg(unix)]
#[test]
fn linked_paths_find_their_records() {
    use std::os::unix::fs::symlink;
    let p = place();
    for name in ["real/a.ipynb", "other/a.ipynb", "a.ipynb"] {
        p.notebook(name, &["1"]);
    }
    std::fs::create_dir(p.work.join("other/sub")).unwrap();
    symlink("real", p.work.join("link")).unwrap();
    symlink("other/sub", p.work.join("deep")).unwrap();
    for name in ["real/a.ipynb", "other/a.ipynb", "a.ipynb"] {
        assert!(p.record("", name, &[]).status.success());
    }
    assert_eq!(p.count("link/a.ipynb"), 1);
    assert_eq!(p.count("link"), 1);
    // `deep/..` is `other`, not the folder `deep` is in.
    let run = p.runs(&["deep/../a.ipynb"]);
    assert_eq!(run.len(), 1, "{run:?}");
    assert_eq!(run[0]["path"], p.at("other/a.ipynb"));
    assert_eq!(p.count("deep/.."), 1);

    // As a server keeps a notebook run through the link.
    let (id, _) = ganymede_contents::FileIds::open(&p.ids_db(), &p.work).index("link/a.ipynb");
    p.copies(
        1,
        &[
            ("file_id", format!("'{id}'")),
            ("path", "'link/a.ipynb'".into()),
        ],
    );
    assert_eq!(p.count("link/a.ipynb"), 2);
}

/// A server's record under a linked folder is found by the folder the link
/// leads to, also when that isn't under the record's root.
#[cfg(unix)]
#[test]
fn records_made_through_a_linked_folder_are_found() {
    use std::os::unix::fs::symlink;
    let p = place();
    for name in ["real/a.ipynb", "other/b.ipynb"] {
        p.notebook(name, &["1"]);
    }
    std::fs::create_dir(p.work.join("sub")).unwrap();
    symlink("real", p.work.join("link")).unwrap();
    symlink("../real", p.work.join("other/out")).unwrap();
    assert!(p.record("", "other/b.ipynb", &[]).status.success());
    // As a server rooted at the folder, and one rooted at `other`, keep a
    // notebook run through a link.
    let ids = p.ids_db();
    let roots = [
        (p.work.clone(), "link/a.ipynb"),
        (p.work.join("other"), "out/a.ipynb"),
    ];
    for (root, path) in roots {
        let (id, _) = ganymede_contents::FileIds::open(&ids, &root).index(path);
        let root = format!("'{}'", root.display());
        p.copies(
            1,
            &[
                ("id", format!("'{path}'")),
                ("root", root),
                ("file_id", format!("'{id}'")),
                ("path", format!("'{path}'")),
            ],
        );
    }
    let listed = |cwd: &str, args: &[&str]| -> Vec<String> {
        let mut all = vec!["runs", "--json"];
        all.extend(args);
        let out = p.output(cwd, &all);
        let mut ids: Vec<String> = stdout(&out)
            .lines()
            .map(|l| serde_json::from_str::<Value>(l).unwrap())
            .map(|r| r["id"].as_str().unwrap().to_string())
            .collect();
        ids.sort();
        ids
    };
    let both = ["link/a.ipynb", "out/a.ipynb"];
    for (cwd, args) in [
        ("", &["real/a.ipynb"][..]),
        ("", &["real"]),
        ("link", &[]),
        ("link", &["a.ipynb"]),
        ("sub", &["../link/a.ipynb"]),
    ] {
        assert_eq!(listed(cwd, args), both, "{cwd}: {args:?}");
    }
    // A folder also holds what a link under it leads to outside it.
    let under_other = listed("", &["other"]);
    assert!(
        under_other.contains(&both[1].to_string()),
        "{under_other:?}"
    );

    // Through a linked folder, a record whose path goes on through another
    // link is found by the path as written.
    p.notebook("other/c.ipynb", &["1"]);
    symlink("../other", p.work.join("real/far")).unwrap();
    let path = "link/far/c.ipynb";
    let (id, _) = ganymede_contents::FileIds::open(&ids, &p.work).index(path);
    p.copies(
        1,
        &[
            ("id", format!("'{path}'")),
            ("file_id", format!("'{id}'")),
            ("path", format!("'{path}'")),
        ],
    );
    assert_eq!(listed("", &["link"]), [both[0], path, both[1]]);
}

/// A notebook caller's name is under the root it was recorded with, one
/// this command knows or not; with no root recorded it is as stored.
#[test]
fn a_notebook_callers_name_is_absolute_or_as_stored() {
    for (root, name) in [("'/elsewhere'", "/elsewhere/v.ipynb"), ("NULL", "v.ipynb")] {
        let p = place();
        p.notebook("a.ipynb", &["1"]);
        assert!(p.record("", "a.ipynb", &[]).status.success());
        p.sql(&format!(
            "UPDATE runs SET caller = 'notebook', caller_name = 'v.ipynb', caller_root = {root}"
        ));
        assert_eq!(p.only_run()["caller"]["name"], name);
        let table = stdout(&p.output("", &["runs"]));
        assert!(table.contains(&format!("  notebook {name}  ")), "{table}");
    }
}

/// With `--json` too, stderr says that there are more.
#[test]
fn json_says_that_there_are_more() {
    let p = place();
    p.notebook("a.ipynb", &["1"]);
    for _ in 0..2 {
        assert!(p.record("", "a.ipynb", &[]).status.success());
    }
    let out = p.output("", &["runs", "--json", "--limit", "1"]);
    assert_eq!(stdout(&out).lines().count(), 1);
    assert!(stderr(&out).contains("--limit"), "{}", stderr(&out));
}

/// An end the database refused is tried again before the command exits.
#[cfg(unix)]
#[test]
fn an_end_refused_once_is_written_before_the_command_exits() {
    use std::io::{BufRead, BufReader};
    let p = place();
    p.notebook("a.ipynb", &["sleep 1000"]);
    let args = ["execute", "--record", "--results", "a.ipynb"];
    let mut command = p.command("", &args);
    command.stdout(Stdio::piped()).stderr(Stdio::null());
    let mut child = KillOnDrop(command.spawn().unwrap());
    let deadline = Instant::now() + Duration::from_secs(30);
    while p.column("status") != ["running"] {
        assert!(Instant::now() < deadline, "no row");
        std::thread::sleep(Duration::from_millis(20));
    }
    let other = rusqlite::Connection::open(p.db()).unwrap();
    other.execute_batch("BEGIN IMMEDIATE").unwrap();
    // The results line comes after the end was tried.
    let mut line = String::new();
    BufReader::new(child.0.stdout.as_mut().unwrap())
        .read_line(&mut line)
        .unwrap();
    assert_eq!(p.column("status"), ["running"], "{line}");
    other.execute_batch("ROLLBACK").unwrap();
    assert_eq!(wait(&mut child).0, Some(0));
    assert_eq!(p.column("status"), ["ok"]);
}

#[test]
fn a_folder_that_is_gone_still_lists_its_runs() {
    let p = place();
    for name in ["proj/a.ipynb", "proj/sub/b.ipynb", "proj2/c.ipynb"] {
        p.notebook(name, &["1"]);
        assert!(p.record("", name, &[]).status.success());
    }
    std::fs::remove_dir_all(p.work.join("proj")).unwrap();
    assert_eq!(p.count("proj"), 2);
    assert_eq!(p.count("proj/sub"), 1);
}

#[test]
fn columns_sets_the_tables_width() {
    let p = place();
    p.notebook("a.ipynb", &["1"]);
    let long = format!("x={}", "y".repeat(200));
    assert!(p.record("", "a.ipynb", &["-p", &long]).status.success());
    let out = p.command("", &["runs"]).env("COLUMNS", "70").output();
    let table = stdout(&out.unwrap());
    assert_eq!(table.lines().next().unwrap().chars().count(), 70, "{table}");
}

#[test]
fn an_errors_colours_are_taken_out() {
    let p = place();
    p.notebook("a.ipynb", &["1"]);
    assert!(p.record("", "a.ipynb", &[]).status.success());
    p.sql(
        "UPDATE runs SET status = 'error', \
         error = char(27) || '[31mBoom' || char(27) || '[0m' || char(10) || 'more'",
    );
    let table = stdout(&p.output("", &["runs"]));
    assert_eq!(table.lines().nth(1), Some("  Boom"), "{table}");
}

/// `ganymede runs | head`: the reader closes before all is written.
#[test]
fn a_closed_pipe_is_not_an_error() {
    let p = place();
    p.notebook("a.ipynb", &["1"]);
    assert!(p.record("", "a.ipynb", &[]).status.success());
    // More than a pipe holds.
    let params = "'{\"x\":\"' || hex(zeroblob(1 << 19)) || '\"}'";
    p.copies(2, &[("params", params.into())]);
    let mut command = p.command("", &["runs", "--json"]);
    command.stdout(Stdio::piped()).stderr(Stdio::piped());
    let mut child = command.spawn().unwrap();
    drop(child.stdout.take());
    let out = child.wait_with_output().unwrap();
    assert!(out.status.success(), "{}", stderr(&out));
    assert_eq!(stderr(&out), "");
}

#[cfg(unix)]
#[test]
fn a_run_stopped_by_a_signal_keeps_its_checks() {
    let p = place();
    std::fs::write(p.work.join("want.json"), r#"{"results": {"n": 2}}"#).unwrap();
    let mut child = start_endless(&p, "sleep 600000", &["--expect", "want.json"]);
    signal(&child, "TERM");
    wait(&mut child);
    let checks: Value = serde_json::from_str(&p.column("checks")[0]).unwrap();
    assert_eq!(checks["passed"], false, "{checks}");
}
