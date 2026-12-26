//! What `ganymede execute --record` and `ganymede runs` need of the run
//! ledger. Both use the database in the Jupyter data dir directly, with no
//! server. Every record is of one notebook run; see [`Recorder`] and
//! [`list`].

use super::{Filter, Ledger, NewRun, OpenRow, OpenRun, Outcome, Root, RunRecord, Status, Subject};
use ganymede_contents::FileIds;
use ganymede_nbformat::Notebook;
use serde_json::{Map, Value};
use std::path::{Component, Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};

/// The values a record's `status` takes.
pub const STATUSES: [&str; 5] = super::STATUSES;
/// The values a record's `caller.kind` takes.
pub const CALLERS: [&str; 3] = super::CALLERS;

/// How long [`Recorder::settle`] waits for ends still being written.
const SETTLE: Duration = Duration::from_secs(5);

/// A record's `source_hash` for `nb`, taken before anything changes it.
pub fn fingerprint(nb: &Notebook) -> String {
    ganymede_documents::schema::source_fingerprint(nb)
}

/// An RFC 3339 time, or a date as its midnight in UTC, in milliseconds.
pub fn parse_since(since: &str) -> Option<i64> {
    crate::routes::parse_since(since)
}

/// A record's time, such as `started_at`, in the local time zone, to the
/// second. As it is if it isn't a time.
pub fn local_time(time: &str) -> String {
    match time.parse::<jiff::Timestamp>() {
        Ok(at) => at
            .to_zoned_datetime(jiff::tz::TimeZone::system())
            .strftime("%Y-%m-%d %H:%M:%S")
            .to_string(),
        Err(_) => time.to_string(),
    }
}

/// A run about to start.
pub struct Start {
    /// The canonical folder the record is filed under, as a server's root.
    pub root: PathBuf,
    /// The notebook's API path under `root`.
    pub path: String,
    /// [`fingerprint`] of the notebook.
    pub source_hash: String,
    pub kernel: String,
    pub params: Map<String, Value>,
}

/// How a recorded run ended.
pub enum Ended {
    Ok,
    /// The kernel didn't start, a cell failed, the kernel died, or the
    /// output couldn't be written.
    Failed(String),
    /// A cell passed its time limit.
    TimedOut(String),
    /// A signal stopped the command.
    Signalled,
}

/// The records `ganymede execute --record` makes, with caller `cli`.
pub struct Recorder {
    ledger: Arc<Ledger>,
}

/// One run's row, at `running` until [`Record::finish`].
pub struct Record(RunRecord);

impl Default for Recorder {
    fn default() -> Self {
        Self::new()
    }
}

impl Recorder {
    /// A recorder into the database in the Jupyter data dir, which is
    /// opened at the first run.
    pub fn new() -> Recorder {
        Recorder {
            ledger: crate::serve::run_ledger(),
        }
    }

    /// Add `run`'s row, or say why it can't be.
    pub async fn begin(&self, run: Start) -> Result<Record, String> {
        let ledger = self.ledger.clone();
        if !ledger.is_on() {
            return Err("there is no Jupyter data directory".into());
        }
        tokio::task::spawn_blocking(move || {
            // Before the file ids, so an unusable data dir is one error.
            ledger.with_db(|_, _, _| Ok(()))?;
            let (file_id, _) = crate::serve::file_ids(&run.root).index(&run.path);
            let id = uuid::Uuid::new_v4().to_string();
            ledger.try_insert(
                &id,
                NewRun {
                    root: run.root.to_string_lossy().into_owned(),
                    file_id,
                    leads_to: crate::collab::leads_to_under(&run.root, &run.path),
                    path: run.path,
                    request_id: None,
                    source_hash: run.source_hash,
                    kernel: run.kernel,
                    caller: "cli",
                    caller_name: None,
                    caller_root: None,
                    params: run.params,
                },
            )?;
            Ok::<_, super::Error>(Record(RunRecord {
                id,
                open: Some(OpenRow {
                    open: OpenRun::new(ledger),
                    started: Instant::now(),
                }),
            }))
        })
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| e.to_string())
    }

    /// Write what is left to write, before the process exits.
    pub async fn settle(&self) {
        self.ledger.settle(SETTLE).await;
    }
}

impl Record {
    /// The record's id: the results line's `run_id`.
    pub fn id(&self) -> &str {
        self.0.id()
    }

    /// End the row. `copy` is the file written, relative to the root.
    pub async fn finish(
        self,
        ended: Ended,
        results: Map<String, Value>,
        checks: Option<Value>,
        copy: Option<String>,
    ) {
        let (status, error) = match ended {
            Ended::Ok => (Status::Ok, None),
            Ended::Failed(e) => (Status::Error, Some(e)),
            Ended::TimedOut(e) => (Status::Timeout, Some(e)),
            Ended::Signalled => (Status::Cancelled, Some("stopped by a signal".to_string())),
        };
        let outcome = Outcome {
            status,
            results,
            checks,
            error,
            copy,
        };
        self.0.finish(outcome).await;
    }
}

/// What `ganymede runs` asks for.
pub struct Query {
    /// A notebook, or a folder; `None` is the current directory.
    pub path: Option<PathBuf>,
    /// One of [`STATUSES`].
    pub status: Option<String>,
    /// One of [`CALLERS`].
    pub caller: Option<String>,
    /// From [`parse_since`].
    pub since_ms: Option<i64>,
    pub limit: usize,
}

/// The records a [`Query`] matches.
#[derive(Default)]
pub struct Listing {
    /// Newest first, as `GET /api/runs` answers them, with `path`,
    /// `path_at_run` and `copy` absolute.
    pub runs: Vec<Value>,
    /// Whether more than `limit` match.
    pub more: bool,
}

/// The place a query names, in each spelling its records may be under: with
/// symlinked folders resolved, and as written.
struct Place {
    paths: Vec<PathBuf>,
    folder: bool,
    /// Whether there is a file at a notebook's path.
    file_exists: bool,
}

impl Place {
    fn of(path: Option<&Path>) -> std::io::Result<Place> {
        let written = std::path::absolute(path.unwrap_or(Path::new(".")))?;
        let folder = written.is_dir();
        let resolved = if folder {
            written.canonicalize()?
        } else {
            resolve_dirs(&written)
        };
        let file_exists = !folder && resolved.symlink_metadata().is_ok();
        let mut paths = vec![resolved];
        // With `..`, the written form doesn't name a place by itself.
        if !written.components().any(|c| c == Component::ParentDir) && paths[0] != written {
            paths.push(written);
        }
        Ok(Place {
            paths,
            folder,
            file_exists,
        })
    }

    /// Whether records under `root` can be at this place.
    fn may_be_under(&self, root: &Path) -> bool {
        self.paths.iter().any(|p| match self.folder {
            true => p.starts_with(root) || root.starts_with(p),
            false => p != root && p.starts_with(root),
        })
    }

    /// Whether a record whose notebook is now at `current` belongs here;
    /// `exists` is whether its file id still has a path.
    fn holds(&self, current: &Path, exists: bool) -> bool {
        // By components, so `proj` doesn't hold `proj2`.
        if self.folder {
            return self.paths.iter().any(|p| current.starts_with(p));
        }
        // A new file at a deleted notebook's path lists none of its runs.
        (exists || !self.file_exists) && self.paths.iter().any(|p| current == p)
    }
}

/// `path` with the deepest folder that exists resolved. The notebook's own
/// name is kept, so a symlinked notebook is found by it.
fn resolve_dirs(path: &Path) -> PathBuf {
    for dir in path.ancestors().skip(1) {
        if let (Ok(real), Ok(rest)) = (dir.canonicalize(), path.strip_prefix(dir)) {
            return real.join(rest);
        }
    }
    path.to_path_buf()
}

/// The records `query` asks for, from the database in the Jupyter data dir.
/// With no database there are none, and none is made. An error is a
/// database that can't be read.
pub fn list(query: &Query) -> Result<Listing, String> {
    let Some(db) = crate::serve::runs_db() else {
        return Ok(Listing::default());
    };
    let exists = |path: &Path| {
        path.try_exists()
            .map_err(|e| format!("{}: {e}", path.display()))
    };
    if !exists(&db)? {
        return Ok(Listing::default());
    }
    let cannot = |e: super::Error| format!("can't read {}: {e}", db.display());
    let ledger = Ledger::at(db.clone());
    let place = Place::of(query.path.as_deref()).map_err(|e| e.to_string())?;
    let ids_db = crate::serve::file_ids_db();
    let ids_db = match ids_db {
        Some(path) if exists(&path)? => Some(path),
        _ => None,
    };
    let mut roots = Vec::new();
    for key in ledger.recorded_roots().map_err(cannot)? {
        // A mount with no folder on disk has an empty key: no path is there.
        if key.is_empty() || !place.may_be_under(Path::new(&key)) {
            continue;
        }
        // Only read from: looking a path up makes no id.
        let ids = match &ids_db {
            Some(path) => {
                let ids = FileIds::open(path, Path::new(&key));
                if !ids.is_persistent() {
                    return Err(format!("can't read {}", path.display()));
                }
                ids
            }
            None => FileIds::in_memory(),
        };
        roots.push(Root {
            mount: key.clone(),
            key,
            ids: Arc::new(ids),
        });
    }
    let mut filter = Filter {
        status: query.status.clone(),
        caller: query.caller.clone(),
        since_ms: query.since_ms,
        ..Default::default()
    };
    let mut listing = Listing::default();
    loop {
        filter.limit = query.limit - listing.runs.len();
        let page = ledger
            .list(
                &roots,
                &filter,
                Some(&mut |subject: &Subject| {
                    let current = subject.path.unwrap_or(subject.path_at_run);
                    place.holds(Path::new(current), subject.path.is_some())
                }),
            )
            .map_err(cannot)?;
        listing.runs.extend(page.runs);
        // A page also ends by its size.
        match page.next.and_then(|next| next.parse().ok()) {
            Some(next) if listing.runs.len() < query.limit => filter.before = Some(next),
            next => {
                listing.more = next.is_some();
                return Ok(listing);
            }
        }
    }
}
