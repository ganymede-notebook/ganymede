//! What `ganymede execute --record` and `ganymede runs` need of the run
//! ledger. Both use the database in the Jupyter data dir directly, with no
//! server. Every record is of one notebook run; see [`Recorder`] and
//! [`list`].

use super::{
    Filter, Ledger, NewRun, OpenRow, OpenRun, Outcome, Root, RootIds, RunRecord, Status, Subject,
};
use ganymede_contents::{FileIds, FileIdsDb};
use ganymede_nbformat::Notebook;
use serde_json::{Map, Value};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Instant;

/// The values a record's `status` takes.
pub const STATUSES: [&str; 5] = super::STATUSES;
/// The values a record's `caller.kind` takes.
pub const CALLERS: [&str; 3] = super::CALLERS;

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
            // An id the database doesn't have would never be found again.
            let ids = crate::serve::file_ids_db().ok_or(super::Error::Off)?;
            let file_id = FileIds::try_open(&ids, &run.root)
                .and_then(|ids| ids.try_index(&run.path))
                .map_err(super::Error::FileIds)?;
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

/// One root's ids, over the connection all roots share.
struct SharedIds {
    db: Arc<FileIdsDb>,
    root: String,
}

impl RootIds for SharedIds {
    fn try_get(&self, path: &str) -> Result<Option<String>, String> {
        self.db.try_get(&self.root, path)
    }

    fn try_path(&self, id: &str) -> Result<Option<String>, String> {
        self.db.try_path(&self.root, id)
    }
}

/// The place a query names, in each spelling its records may be under: with
/// symlinked folders resolved, and as written.
struct Place {
    paths: Vec<PathBuf>,
    /// Whether what is under the paths belongs too: a folder, or nothing,
    /// which may have been a folder or a notebook.
    folder: bool,
    /// The records' folders, each resolved once.
    dirs: HashMap<PathBuf, PathBuf>,
}

impl Place {
    fn of(path: Option<&Path>) -> std::io::Result<Place> {
        let written = std::path::absolute(path.unwrap_or(Path::new(".")))?;
        let is_dir = written.is_dir();
        let folder = is_dir || written.symlink_metadata().is_err();
        let resolved = if is_dir {
            written.canonicalize()?
        } else {
            resolve_dirs(&written)
        };
        let mut paths = vec![resolved];
        if paths[0] != written {
            paths.push(written);
        }
        Ok(Place {
            paths,
            folder,
            dirs: HashMap::new(),
        })
    }

    /// Whether a record whose notebook is now at `current` belongs here;
    /// `exists` is whether its file id still has a path.
    fn holds(&mut self, current: &Path, exists: bool) -> bool {
        // A new file at a deleted notebook's path lists none of its runs.
        if !self.folder && !exists {
            return false;
        }
        // A record's path may go through a link: a server keeps the path
        // it ran a notebook by.
        let resolved = self.resolved(current);
        [current, &resolved].iter().any(|current| {
            // By components, so `proj` doesn't hold `proj2`.
            self.paths.iter().any(|p| match self.folder {
                true => current.starts_with(p),
                false => current == p,
            })
        })
    }

    /// [`resolve_dirs`] of `path`, looking at each folder once.
    fn resolved(&mut self, path: &Path) -> PathBuf {
        let (Some(dir), Some(name)) = (path.parent(), path.file_name()) else {
            return path.to_path_buf();
        };
        self.dirs
            .entry(dir.to_path_buf())
            .or_insert_with(|| {
                let resolved = resolve_dirs(path);
                resolved.parent().unwrap_or(dir).to_path_buf()
            })
            .join(name)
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
    let mut place = Place::of(query.path.as_deref()).map_err(|e| e.to_string())?;
    let ids_db = crate::serve::file_ids_db();
    let ids_db = match ids_db {
        Some(path) if exists(&path)? => Some(path),
        _ => None,
    };
    let keys: Vec<String> = ledger
        .recorded_roots()
        .map_err(cannot)?
        .into_iter()
        // A mount with no folder on disk has an empty key: no path is there.
        // Every other root: a link under any of them may lead to the place.
        .filter(|key| !key.is_empty())
        .collect();
    // Only read from: looking a path up makes no id.
    let shared = match &ids_db {
        Some(path) if !keys.is_empty() => {
            let db =
                FileIdsDb::open(path).map_err(|e| format!("can't read {}: {e}", path.display()))?;
            Some(Arc::new(db))
        }
        _ => None,
    };
    let roots: Vec<Root> = keys
        .into_iter()
        .map(|key| {
            let ids: Arc<dyn RootIds> = match &shared {
                Some(db) => Arc::new(SharedIds {
                    db: db.clone(),
                    root: key.clone(),
                }),
                None => Arc::new(FileIds::in_memory()),
            };
            Root {
                mount: key.clone(),
                key,
                ids,
            }
        })
        .collect();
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
