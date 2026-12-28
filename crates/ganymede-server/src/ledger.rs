//! The run ledger (#1303): one record per notebook run, in a SQLite
//! database in the Jupyter data dir, `ganymede_runs.db`. An index only: the
//! notebook and any copy under `runs/` stay the source of truth.
//!
//! Every method that touches the database blocks, so async callers use
//! `spawn_blocking` (as `Ledger::begin` and `RunRecord::finish` do).
//! Parameters, results, checks and error text never reach the log.
//!
//! **A busy database** holds an operation for at most 2 seconds. After one
//! gives up, the operations of the next 10 seconds try without waiting, so
//! a database left locked doesn't hold up every run. A run's end that can't
//! be written is kept and tried again: without waiting before each later
//! operation, and with a last wait when the server stops and when the
//! ledger is dropped.
//!
//! **Renamed folders.** A rename queues the move of its records
//! (`Ledger::queue_move`), and the queue is applied, oldest first, before
//! anything else the ledger does, until each move is committed.
//!
//! **A database deleted or replaced** while the ledger has it open is
//! noticed at the next use, which opens what is at the path now.
//!
//! **Rows left at `running`.** A ledger that records takes an instance id
//! and holds an exclusive lock on `ganymede_runs/<instance>.lock` beside
//! the database while it lives, as `room_lock.rs` does for rooms. A
//! `running` row whose instance's lock can be taken, or has no lock file,
//! belonged to a server that died, and becomes `cancelled`. A ledger whose
//! own file is deleted makes it again at its next use.

pub mod cli;

use ganymede_contents::FileIds;
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde_json::{json, Map, Value};
use std::collections::hash_map::Entry;
use std::collections::{HashMap, VecDeque};
use std::fs::{File, OpenOptions, TryLockError};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};

/// The most records kept for one root; the oldest are pruned first.
const MAX_RUNS: usize = 5_000;
/// The most bytes of JSON the named results of one record take.
const MAX_RESULTS: usize = 1 << 20;
/// The most bytes of JSON a record's checks take.
const MAX_CHECKS: usize = 1 << 20;
/// The most characters of a record's error.
const MAX_ERROR: usize = 2_000;
/// A page of records ends once it passes this many bytes of JSON.
const PAGE_BYTES: usize = 4 << 20;
/// The most finishes kept to try again.
const MAX_PENDING: usize = 100;
/// How long to wait for another writer.
const BUSY: Duration = Duration::from_secs(2);
/// How long operations don't wait after one gave up on a busy database.
const BACKOFF: Duration = Duration::from_secs(10);
/// [`NewRun::leads_to`] for a link that leads out of the root, or can't be
/// followed. No grant of a path inside a root covers it.
pub(crate) const OUTSIDE_ROOT: &str = "/";
/// The statuses a record can have.
pub(crate) const STATUSES: [&str; 5] = ["running", "ok", "error", "timeout", "cancelled"];
/// Who can have asked for a run.
pub(crate) const CALLERS: [&str; 3] = ["http", "notebook", "cli"];
/// The `error` of a run by `execute --record` whose command was killed.
const COMMAND_STOPPED: &str = "the command stopped before the run ended";
/// The `error` of a run whose server died, or stopped.
pub(crate) const SERVER_STOPPED: &str = "the server stopped before the run ended";
/// The `error` of a run whose request was dropped.
const CALLER_GONE: &str = "the caller went away";

/// The record of notebook runs. The default is off: it records nothing.
pub struct Ledger {
    path: Option<PathBuf>,
    state: Mutex<State>,
    /// Folder renames whose records haven't moved yet, oldest first. Its
    /// own lock, so a rename queues one while the database is busy.
    moves: Mutex<VecDeque<Move>>,
    max_runs: usize,
    busy: Duration,
    backoff: Duration,
    /// Records begun and not yet ended, for [`Ledger::settle`].
    open_runs: AtomicUsize,
    /// The server is stopping, so a run dropped now didn't lose its caller.
    stopping: AtomicBool,
}

#[derive(Default)]
struct State {
    /// Opened on first use.
    db: Option<Open>,
    /// This ledger's instance id and its held lock, from the first record.
    instance: Option<(String, File)>,
    /// Finishes the database refused, by record id, to apply before the
    /// next operation.
    pending: VecDeque<(String, Finished)>,
    /// When an operation last gave up on a busy database.
    busy_at: Option<Instant>,
}

impl Default for Ledger {
    fn default() -> Self {
        Ledger {
            path: None,
            state: Mutex::default(),
            moves: Mutex::default(),
            max_runs: MAX_RUNS,
            busy: BUSY,
            backoff: BACKOFF,
            open_runs: AtomicUsize::new(0),
            stopping: AtomicBool::new(false),
        }
    }
}

/// The open database, and which file it was opened on.
struct Open {
    db: Connection,
    file: Option<FileIdentity>,
}

/// A file's device and inode on Unix; elsewhere only that there is one.
type FileIdentity = (u64, u64);

/// Stats `path` without opening it, which would drop SQLite's locks when
/// closed.
#[cfg(unix)]
fn identity(path: &Path) -> Option<FileIdentity> {
    use std::os::unix::fs::MetadataExt;
    std::fs::metadata(path).ok().map(|m| (m.dev(), m.ino()))
}

#[cfg(not(unix))]
fn identity(path: &Path) -> Option<FileIdentity> {
    path.exists().then_some((0, 0))
}

/// A folder renamed from `old` to `new`, absolute paths, at `at_ms`.
#[derive(Clone)]
struct Move {
    old: PathBuf,
    new: PathBuf,
    at_ms: i64,
}

/// Why the ledger couldn't do something.
#[derive(Debug)]
pub(crate) enum Error {
    /// There is no database path.
    Off,
    Db(rusqlite::Error),
    Io(std::io::Error),
    /// The file ids couldn't be looked up, for a query that decides who
    /// sees a record.
    FileIds(String),
}

impl std::fmt::Display for Error {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Error::Off => f.write_str("the run ledger is off"),
            Error::Db(e) => e.fmt(f),
            Error::Io(e) => e.fmt(f),
            Error::FileIds(e) => write!(f, "file ids: {e}"),
        }
    }
}

impl From<rusqlite::Error> for Error {
    fn from(e: rusqlite::Error) -> Self {
        Error::Db(e)
    }
}

impl From<std::io::Error> for Error {
    fn from(e: std::io::Error) -> Self {
        Error::Io(e)
    }
}

impl Error {
    /// Another writer holds the database.
    fn is_busy(&self) -> bool {
        use rusqlite::ErrorCode::{DatabaseBusy, DatabaseLocked};
        matches!(self, Error::Db(rusqlite::Error::SqliteFailure(e, _))
            if matches!(e.code, DatabaseBusy | DatabaseLocked))
    }
}

type Result<T> = std::result::Result<T, Error>;

/// A run about to start.
pub(crate) struct NewRun {
    /// The disk root of the notebook's mount, `""` when it has none.
    pub root: String,
    pub file_id: String,
    /// The notebook's path relative to the root.
    pub path: String,
    /// Where `path` led, when it went through a symlink: relative to the
    /// root, or [`OUTSIDE_ROOT`].
    pub leads_to: Option<String>,
    /// The caller's `id` for the run.
    pub request_id: Option<String>,
    pub source_hash: String,
    pub kernel: String,
    /// `http`, `notebook` or `cli`.
    pub caller: &'static str,
    /// A person's login, or the calling notebook's path relative to
    /// `caller_root`.
    pub caller_name: Option<String>,
    /// The disk root of the calling notebook's mount, as `root` is.
    pub caller_root: Option<String>,
    pub params: Map<String, Value>,
}

/// How a run ended.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Status {
    Ok,
    Error,
    Timeout,
    Cancelled,
}

impl Status {
    fn as_str(self) -> &'static str {
        match self {
            Status::Ok => "ok",
            Status::Error => "error",
            Status::Timeout => "timeout",
            Status::Cancelled => "cancelled",
        }
    }
}

/// What a run ended with.
pub(crate) struct Outcome {
    pub status: Status,
    pub results: Map<String, Value>,
    pub checks: Option<Value>,
    pub error: Option<String>,
    /// The `runs/` copy, relative to the root.
    pub copy: Option<String>,
}

/// An [`Outcome`] as its row holds it.
struct Finished {
    status: &'static str,
    results: String,
    results_omitted: Option<String>,
    checks: Option<String>,
    checks_omitted: bool,
    error: Option<String>,
    copy: Option<String>,
    finished_ms: i64,
    duration_ms: i64,
}

impl Finished {
    fn new(outcome: Outcome, started: Instant) -> Self {
        let (results, omitted) = fit_results(outcome.results);
        let (checks, checks_omitted) = match outcome.checks {
            None => (None, false),
            Some(checks) => {
                let text = checks.to_string();
                if text.len() > MAX_CHECKS {
                    let passed = json!({"passed": checks["passed"] == true});
                    (Some(passed.to_string()), true)
                } else {
                    (Some(text), false)
                }
            }
        };
        Finished {
            status: outcome.status.as_str(),
            results: Value::Object(results).to_string(),
            results_omitted: (!omitted.is_empty()).then(|| json!(omitted).to_string()),
            checks,
            checks_omitted,
            error: outcome.error.map(cut_error),
            copy: outcome.copy,
            finished_ms: jiff::Timestamp::now().as_millisecond(),
            duration_ms: i64::try_from(started.elapsed().as_millis()).unwrap_or(i64::MAX),
        }
    }
}

/// `results` within [`MAX_RESULTS`], leaving out the largest until the rest
/// fit; and the names left out.
fn fit_results(mut results: Map<String, Value>) -> (Map<String, Value>, Vec<String>) {
    // `"name":value,`; the braces and the missing last comma make one more.
    let mut sizes: Vec<(usize, String)> = results
        .iter()
        .map(|(name, value)| {
            let size = json!(name).to_string().len() + value.to_string().len() + 2;
            (size, name.clone())
        })
        .collect();
    let mut total: usize = 1 + sizes.iter().map(|(size, _)| size).sum::<usize>();
    sizes.sort_by(|a, b| b.cmp(a));
    let mut omitted = Vec::new();
    for (size, name) in sizes {
        if total <= MAX_RESULTS {
            break;
        }
        total -= size;
        results.shift_remove(&name);
        omitted.push(name);
    }
    (results, omitted)
}

fn cut_error(error: String) -> String {
    if error.chars().count() <= MAX_ERROR {
        return error;
    }
    let mut cut: String = error.chars().take(MAX_ERROR - 1).collect();
    cut.push('…');
    cut
}

/// A row at `running`. Dropped without [`RunRecord::finish`], the run's
/// caller went away, or the server is stopping, and the row says which.
pub(crate) struct RunRecord {
    id: String,
    open: Option<OpenRow>,
}

struct OpenRow {
    open: OpenRun,
    started: Instant,
}

/// One of [`Ledger::open_runs`], until dropped.
struct OpenRun(Arc<Ledger>);

impl OpenRun {
    fn new(ledger: Arc<Ledger>) -> OpenRun {
        ledger.open_runs.fetch_add(1, Ordering::SeqCst);
        OpenRun(ledger)
    }
}

impl Drop for OpenRun {
    fn drop(&mut self) {
        self.0.open_runs.fetch_sub(1, Ordering::SeqCst);
    }
}

impl RunRecord {
    /// The record's id.
    pub fn id(&self) -> &str {
        &self.id
    }

    /// End the row with `outcome`. Completes even when the caller is
    /// dropped while it waits.
    pub async fn finish(mut self, outcome: Outcome) {
        let Some(row) = self.open.take() else { return };
        let id = self.id.clone();
        let written = tokio::task::spawn_blocking(move || {
            let finished = Finished::new(outcome, row.started);
            row.open.0.finish(id, finished);
        });
        if let Err(e) = written.await {
            tracing::warn!("run {}: the run ledger's write didn't run: {e}", self.id);
        }
    }
}

impl Drop for RunRecord {
    fn drop(&mut self) {
        let Some(row) = self.open.take() else { return };
        let stopped = row.open.0.stopping.load(Ordering::SeqCst);
        let id = std::mem::take(&mut self.id);
        let write = move || {
            let outcome = Outcome {
                status: Status::Cancelled,
                results: Map::new(),
                checks: None,
                error: Some(if stopped { SERVER_STOPPED } else { CALLER_GONE }.into()),
                copy: None,
            };
            let finished = Finished::new(outcome, row.started);
            row.open.0.finish(id, finished);
        };
        match tokio::runtime::Handle::try_current() {
            Ok(runtime) => {
                runtime.spawn_blocking(write);
            }
            Err(_) => write(),
        }
    }
}

/// The file ids of one root, as a query looks them up.
pub(crate) trait RootIds: Send + Sync {
    /// The id `path` has, without making one.
    fn try_get(&self, path: &str) -> std::result::Result<Option<String>, String>;
    /// The path an id names now.
    fn try_path(&self, id: &str) -> std::result::Result<Option<String>, String>;

    /// [`RootIds::try_get`], taking a failed lookup for no id.
    fn get(&self, path: &str) -> Option<String> {
        self.try_get(path).unwrap_or_else(|e| {
            tracing::warn!("file id for {path}: {e}");
            None
        })
    }

    /// [`RootIds::try_path`], taking a failed lookup for no path.
    fn path(&self, id: &str) -> Option<String> {
        self.try_path(id).unwrap_or_else(|e| {
            tracing::warn!("file id {id}: {e}");
            None
        })
    }
}

impl RootIds for FileIds {
    fn try_get(&self, path: &str) -> std::result::Result<Option<String>, String> {
        FileIds::try_get(self, path)
    }

    fn try_path(&self, id: &str) -> std::result::Result<Option<String>, String> {
        FileIds::try_path(self, id)
    }
}

/// One of a server's roots: what a query may see.
pub(crate) struct Root {
    /// As the rows' `root` holds it.
    pub key: String,
    /// The mount's name; `""` in single-root mode.
    pub mount: String,
    pub ids: Arc<dyn RootIds>,
}

impl Root {
    /// Whether this is a root of `ganymede runs`, which mounts each at its
    /// own path, to answer absolute ones. A mount's name is never absolute.
    fn is_absolute(&self) -> bool {
        Path::new(&self.mount).is_absolute()
    }

    /// The API path of `rel`, a path relative to this root.
    fn to_virtual(&self, rel: &str) -> String {
        if self.is_absolute() {
            return match rel {
                "" => self.mount.clone(),
                rel => Path::new(&self.mount)
                    .join(rel)
                    .to_string_lossy()
                    .into_owned(),
            };
        }
        match (self.mount.as_str(), rel) {
            ("", _) => rel.to_string(),
            (mount, "") => mount.to_string(),
            (mount, _) => format!("{mount}/{rel}"),
        }
    }
}

/// What decides whether a record is seen, known before it is read.
pub(crate) struct Subject<'a> {
    /// The name of the root's mount; `""` in single-root mode.
    pub mount: &'a str,
    /// The API path the record's file id has now, if it has one.
    pub path: Option<&'a str>,
    /// The API path it had at the time of the run. Another file may be there
    /// now, so it must not decide what a grant shows.
    pub path_at_run: &'a str,
    /// Where that path is on disk; `None` also when the root has no
    /// directory.
    pub file: Option<&'a Path>,
    /// The API path, or [`OUTSIDE_ROOT`], where the run led when its path
    /// went through a symlink. `None` the first time a record is asked
    /// about, and for a run through no link.
    pub leads_to: Option<&'a str>,
}

/// Whether to show a record. Asked of its notebook first, and if that
/// passes and the run went through a link, again with where it led.
pub(crate) type Keep<'k> = dyn FnMut(&Subject) -> bool + 'k;

/// Which records a query wants.
#[derive(Default)]
pub(crate) struct Filter {
    /// Runs of one notebook: its root's key and its path relative to it.
    pub path: Option<(String, String)>,
    pub status: Option<String>,
    pub caller: Option<String>,
    /// Runs started at or after this, in milliseconds.
    pub since_ms: Option<i64>,
    /// Only rows older than this one (the cursor).
    pub before: Option<i64>,
    pub limit: usize,
}

/// A page of records, newest first.
pub(crate) struct Page {
    pub runs: Vec<Value>,
    pub next: Option<String>,
}

/// What [`Ledger::delete`] did.
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum Deleted {
    Done,
    Missing,
    Running,
}

/// The columns [`record`] reads.
const COLUMNS: &str = "seq, id, root, file_id, path, request_id, source_hash, kernel, caller, \
     caller_name, caller_root, params, status, results, results_omitted, checks, checks_omitted, error, copy, \
     started_ms, finished_ms, duration_ms";

/// A row as the API answers it to a reader with `roots`, given the path
/// (relative to `root`) its notebook's file id has `now`. A calling
/// notebook is named by the reader's path for it, or not at all when its
/// root isn't one of `roots`. A row that holds no root for it (schema
/// version 1) holds the recording server's own path, which only a reader
/// that decides nothing by it (`as_stored`) is given.
fn record(
    row: &rusqlite::Row<'_>,
    roots: &[Root],
    root: &Root,
    now: Option<&str>,
    as_stored: bool,
) -> rusqlite::Result<Value> {
    let parsed = |text: String| serde_json::from_str::<Value>(&text).unwrap_or(Value::Null);
    let time = |ms: i64| {
        jiff::Timestamp::from_millisecond(ms)
            .ok()
            .map(ganymede_api::iso_micros)
    };
    let at_run = root.to_virtual(&row.get::<_, String>("path")?);
    let path = match now {
        Some(rel) => root.to_virtual(rel),
        None => at_run.clone(),
    };
    let mut out = Map::new();
    let mut put = |name: &str, value: Value| {
        out.insert(name.to_string(), value);
    };
    put("id", row.get::<_, String>("id")?.into());
    if let Some(id) = row.get::<_, Option<String>>("request_id")? {
        put("request_id", id.into());
    }
    let moved = path != at_run;
    put("path", path.into());
    if moved {
        put("path_at_run", at_run.into());
    }
    put("source_hash", row.get::<_, String>("source_hash")?.into());
    put("kernel", row.get::<_, String>("kernel")?.into());
    let kind: String = row.get("caller")?;
    let mut caller = json!({"kind": kind});
    if let Some(name) = row.get::<_, Option<String>>("caller_name")? {
        let name = match row.get::<_, Option<String>>("caller_root")? {
            _ if kind != "notebook" => Some(name),
            // `ganymede runs` reads the whole disk: any root is its own.
            Some(key) if root.is_absolute() => {
                Some(Path::new(&key).join(name).to_string_lossy().into_owned())
            }
            Some(key) => roots
                .iter()
                .find(|r| r.key == key)
                .map(|r| r.to_virtual(&name)),
            None => (as_stored || root.is_absolute()).then_some(name),
        };
        if let Some(name) = name {
            caller["name"] = name.into();
        }
    }
    put("caller", caller);
    put("params", parsed(row.get("params")?));
    put("status", row.get::<_, String>("status")?.into());
    put("results", parsed(row.get("results")?));
    if let Some(omitted) = row.get::<_, Option<String>>("results_omitted")? {
        put("results_omitted", parsed(omitted));
    }
    if let Some(checks) = row.get::<_, Option<String>>("checks")? {
        put("checks", parsed(checks));
    }
    if row.get::<_, bool>("checks_omitted")? {
        put("checks_omitted", true.into());
    }
    if let Some(error) = row.get::<_, Option<String>>("error")? {
        put("error", error.into());
    }
    if let Some(copy) = row.get::<_, Option<String>>("copy")? {
        put("copy", root.to_virtual(&copy).into());
    }
    put("started_at", json!(time(row.get("started_ms")?)));
    let finished: Option<i64> = row.get("finished_ms")?;
    put("finished_at", json!(finished.and_then(time)));
    put(
        "duration_ms",
        json!(row.get::<_, Option<i64>>("duration_ms")?),
    );
    Ok(Value::Object(out))
}

impl Ledger {
    /// A ledger kept in the database at `path`, which is opened on first
    /// use.
    pub fn at(path: PathBuf) -> Ledger {
        let mut ledger = Ledger::default();
        ledger.path = Some(path);
        ledger
    }

    /// Whether this ledger has somewhere to record.
    pub(crate) fn is_on(&self) -> bool {
        self.path.is_some()
    }

    fn lock(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn queued(&self) -> MutexGuard<'_, VecDeque<Move>> {
        self.moves.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Run `op` with the database open, after applying the queued moves and
    /// trying any finishes left to apply. A failed open is tried again at the
    /// next call. A busy database is waited for, unless an operation gave up
    /// on it just now.
    fn with_db<T>(
        &self,
        op: impl FnOnce(&mut Connection, &mut State, &Path) -> Result<T>,
    ) -> Result<T> {
        let path = self.path.as_deref().ok_or(Error::Off)?;
        let mut state = self.lock();
        let gave_up = state.busy_at.is_some_and(|at| at.elapsed() < self.backoff);
        let wait = if gave_up { Duration::ZERO } else { self.busy };
        // No database, so no records to move.
        if !path.exists() {
            self.queued().clear();
        }
        // Out of the state for as long as `op` needs both.
        let mut open = match connect(&mut state, path, wait) {
            Ok(open) => open,
            Err(e) => {
                state.note_busy(&e, wait);
                return Err(e);
            }
        };
        let result = (|| {
            let db = &mut open.db;
            // Neither holds this operation up.
            wait_at_most(db, Duration::ZERO)?;
            if let Err(e) = self.apply_moves(db) {
                tracing::warn!("run ledger: a renamed folder's records haven't moved yet: {e}");
            }
            apply_pending(db, &mut state.pending);
            if let Err(e) = restore_lock(&mut state, path) {
                tracing::warn!("run ledger: cannot make its lock file again: {e}");
            }
            wait_at_most(db, wait)?;
            op(db, &mut state, path)
        })();
        match &result {
            // Anything else but a busy database may be this connection's
            // fault: close it, and open another at the next use.
            Err(e) if !e.is_busy() => drop(open),
            _ => state.db = Some(open),
        }
        if let Err(e) = &result {
            state.note_busy(e, wait);
        }
        result
    }

    /// Apply the queued moves, oldest first. One stays queued until it is
    /// committed.
    fn apply_moves(&self, db: &mut Connection) -> Result<()> {
        loop {
            // Only the holder of the state lock takes from the queue.
            let Some(next) = self.queued().front().cloned() else {
                return Ok(());
            };
            move_roots(db, &next)?;
            self.queued().pop_front();
        }
    }

    /// The server is about to stop: a run dropped from now on was stopped
    /// by it.
    pub(crate) fn server_stopping(&self) {
        self.stopping.store(true, Ordering::SeqCst);
    }

    /// Wait, at most `limit`, for the runs in flight to write their ends,
    /// then try the finishes the database refused: the process may exit as
    /// soon as this returns.
    pub(crate) async fn settle(self: &Arc<Self>, limit: Duration) {
        let deadline = Instant::now() + limit;
        while self.open_runs.load(Ordering::SeqCst) > 0 && Instant::now() < deadline {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        let ledger = self.clone();
        let flushed = tokio::task::spawn_blocking(move || ledger.flush()).await;
        if let Err(e) = flushed {
            tracing::warn!("run ledger: the last writes didn't run: {e}");
        }
    }

    /// Try what is left to write, waiting for a busy database.
    fn flush(&self) {
        let Some(path) = self.path.as_deref() else {
            return;
        };
        self.last_try(path, &mut self.lock());
    }

    /// Apply the queued moves and the finishes left over, opening the
    /// database if need be, and waiting for a busy one.
    fn last_try(&self, path: &Path, state: &mut State) {
        if !path.exists() {
            self.queued().clear();
            state.pending.clear();
        }
        if self.queued().is_empty() && state.pending.is_empty() {
            return;
        }
        let mut open = match connect(state, path, self.busy) {
            Ok(open) => open,
            Err(e) => {
                tracing::warn!("run ledger: the last writes didn't run: {e}");
                return;
            }
        };
        if let Err(e) = wait_at_most(&mut open.db, self.busy) {
            tracing::warn!("run ledger: {e}");
        }
        if let Err(e) = self.apply_moves(&mut open.db) {
            tracing::warn!("run ledger: a renamed folder's records haven't moved: {e}");
        }
        apply_pending(&open.db, &mut state.pending);
        state.db = Some(open);
    }

    /// The folder at `old` was renamed to `new`, absolute paths: queue the
    /// move of the records of roots at or inside it, which go with them as
    /// their file ids do. Doesn't touch the database, so a rename queues its
    /// move before letting the next one start.
    pub(crate) fn queue_move(&self, old: PathBuf, new: PathBuf) {
        if self.path.is_none() {
            return;
        }
        let at_ms = jiff::Timestamp::now().as_millisecond();
        self.queued().push_back(Move { old, new, at_ms });
    }

    /// Apply the queued moves now, waiting for a busy database. Those it
    /// can't apply stay queued, with a warning. Blocks.
    pub(crate) fn apply_queued_moves(&self) {
        let Some(path) = self.path.as_deref() else {
            return;
        };
        // No database, nothing recorded: a rename doesn't make one.
        if !path.exists() {
            self.queued().clear();
            return;
        }
        if let Err(e) = self.with_db(|db, _, _| self.apply_moves(db)) {
            tracing::warn!("run ledger: a renamed folder's records haven't moved yet: {e}");
        }
    }

    /// Add a row at `running` for `run`. `None` when the ledger is off, or,
    /// with a warning, when it can't be written: the run goes on either way.
    ///
    /// The row's guard comes back from the blocking thread by value, so a
    /// caller dropped while it waits still ends the row.
    pub(crate) async fn begin(self: &Arc<Self>, run: NewRun) -> Option<RunRecord> {
        self.path.as_ref()?;
        let open = OpenRun::new(self.clone());
        tokio::task::spawn_blocking(move || Ledger::insert(open, run))
            .await
            .unwrap_or_else(|e| {
                tracing::warn!("run ledger: the record didn't run: {e}");
                None
            })
    }

    fn insert(open: OpenRun, run: NewRun) -> Option<RunRecord> {
        let id = uuid::Uuid::new_v4().to_string();
        match open.0.try_insert(&id, run) {
            Ok(()) => Some(RunRecord {
                id,
                open: Some(OpenRow {
                    open,
                    started: Instant::now(),
                }),
            }),
            Err(e) => {
                tracing::warn!("run {id} isn't recorded: {e}");
                None
            }
        }
    }

    fn try_insert(&self, id: &str, run: NewRun) -> Result<()> {
        self.with_db(|db, state, path| {
            // No row goes in under an instance with no lock file.
            restore_lock(state, path)?;
            if state.instance.is_none() {
                state.instance = Some(take_instance(db, path)?);
            }
            let instance = state.instance.as_ref().map(|(id, _)| id.as_str());
            let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
            tx.execute(
                "INSERT INTO runs (id, root, file_id, path, request_id, source_hash, kernel, \
                 caller, caller_name, params, status, results, checks_omitted, started_ms, \
                 instance, leads_to, caller_root) \
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, 'running', '{}', 0, ?11, ?12, \
                 ?13, ?14)",
                params![
                    id,
                    run.root,
                    run.file_id,
                    run.path,
                    run.request_id,
                    run.source_hash,
                    run.kernel,
                    run.caller,
                    run.caller_name,
                    Value::Object(run.params).to_string(),
                    jiff::Timestamp::now().as_millisecond(),
                    instance,
                    run.leads_to,
                    run.caller_root,
                ],
            )?;
            // Keep the newest rows of this root; a running one is never
            // pruned.
            tx.execute(
                "DELETE FROM runs WHERE root = ?1 AND status <> 'running' AND seq <= \
                 (SELECT seq FROM runs WHERE root = ?1 ORDER BY seq DESC LIMIT 1 OFFSET ?2)",
                params![run.root, i64::try_from(self.max_runs).unwrap_or(i64::MAX)],
            )?;
            tx.commit()?;
            Ok(())
        })
    }

    /// Write a run's end, whatever its row says now; kept to try again when
    /// the database refuses. By record id: another database at the path
    /// numbers its rows afresh.
    fn finish(&self, id: String, finished: Finished) {
        let written = self.with_db(|db, _, _| Ok(update(db, &id, &finished)?));
        if let Err(e) = written {
            tracing::warn!("run ledger: a run's end isn't written yet: {e}");
            let mut state = self.lock();
            state.pending.push_back((id, finished));
            if state.pending.len() > MAX_PENDING {
                state.pending.pop_front();
            }
        }
    }

    /// As [`Ledger::with_db`], after ending the rows of servers that died.
    fn read<T>(&self, op: impl FnOnce(&mut Connection) -> Result<T>) -> Result<T> {
        self.with_db(|db, state, path| {
            sweep_or_warn(db, path, state);
            op(db)
        })
    }

    /// The records under `roots` that pass `filter` and `keep`. Reads on
    /// until the page is full. With a `keep`, which decides who sees what,
    /// a file id lookup that fails is an error; without, the record is
    /// shown at its path at the time of the run.
    pub(crate) fn list(
        &self,
        roots: &[Root],
        filter: &Filter,
        keep: Option<&mut Keep<'_>>,
    ) -> Result<Page> {
        self.page_of(roots, filter, keep)
    }

    /// The roots that have records.
    fn recorded_roots(&self) -> Result<Vec<String>> {
        self.read(|db| {
            let mut statement = db.prepare("SELECT DISTINCT root FROM runs")?;
            let roots = statement.query_map([], |row| row.get(0))?;
            Ok(roots.collect::<rusqlite::Result<_>>()?)
        })
    }

    /// The record `id`, if it is under one of `roots`.
    pub(crate) fn get(&self, roots: &[Root], id: &str) -> Result<Option<Value>> {
        self.get_in(roots, id, None)
    }

    /// As [`Ledger::get`], if `keep` shows it, with lookups as
    /// [`Ledger::list`] makes them with a `keep`.
    pub(crate) fn get_kept(
        &self,
        roots: &[Root],
        id: &str,
        keep: &mut Keep<'_>,
    ) -> Result<Option<Value>> {
        self.get_in(roots, id, Some(keep))
    }

    /// Delete the record `id`, if it is under one of `roots` and its run has
    /// ended.
    pub(crate) fn delete(&self, roots: &[Root], id: &str) -> Result<Deleted> {
        self.read(|db| delete_in(db, roots, id))
    }
}

/// The paths file ids have now, each looked up once in a query.
struct Lookups {
    /// A failed lookup is an error, not an id with no path.
    strict: bool,
    seen: HashMap<(String, String), Option<String>>,
}

impl Lookups {
    fn new(strict: bool) -> Self {
        Lookups {
            strict,
            seen: HashMap::new(),
        }
    }

    fn path(&mut self, root: &Root, file_id: String) -> Result<Option<String>> {
        Ok(match self.seen.entry((root.key.clone(), file_id)) {
            Entry::Occupied(found) => found.get().clone(),
            Entry::Vacant(empty) => {
                let id = &empty.key().1;
                let path = if self.strict {
                    root.ids.try_path(id).map_err(Error::FileIds)?
                } else {
                    root.ids.path(id)
                };
                empty.insert(path).clone()
            }
        })
    }
}

/// What a query reads of a row before it decides anything: small columns,
/// which SQLite gets without reading through the large ones.
struct Candidate {
    seq: i64,
    id: String,
    root: String,
    file_id: String,
    /// Its path at the time of the run.
    path: String,
}

/// A candidate the reader may see so far.
struct Passed<'r> {
    row: Candidate,
    root: &'r Root,
    now: Option<String>,
}

/// Ask `keep` about a row of `root` whose file id has the path `now` and
/// had `at_run`, and that led to `leads_to`, as the row holds it.
fn ask(
    root: &Root,
    now: Option<&str>,
    at_run: &str,
    leads_to: Option<&str>,
    keep: &mut Keep<'_>,
) -> bool {
    let path = now.map(|rel| root.to_virtual(rel));
    let file = now
        .filter(|_| !root.key.is_empty())
        .map(|rel| Path::new(&root.key).join(rel));
    let leads_to = leads_to.map(|to| {
        if to == OUTSIDE_ROOT {
            to.to_string()
        } else {
            root.to_virtual(to)
        }
    });
    keep(&Subject {
        mount: &root.mount,
        path: path.as_deref(),
        path_at_run: &root.to_virtual(at_run),
        file: file.as_deref(),
        leads_to: leads_to.as_deref(),
    })
}

/// Where row `id` of `root` led; `None` when the row is no longer there.
fn read_leads_to(db: &Connection, id: &str, root: &str) -> Result<Option<Option<String>>> {
    Ok(db
        .prepare("SELECT leads_to FROM runs WHERE id = ?1 AND root = ?2")?
        .query_row([id, root], |row| row.get(0))
        .optional()?)
}

/// The record of `passed`; `None` when its row is no longer there, or no
/// longer has `status`.
fn read_record(
    db: &Connection,
    roots: &[Root],
    passed: &Passed<'_>,
    status: Option<&str>,
    as_stored: bool,
) -> Result<Option<Value>> {
    let sql = format!(
        "SELECT {COLUMNS} FROM runs WHERE id = ?1 AND root = ?2 AND (?3 IS NULL OR status = ?3)"
    );
    Ok(db
        .prepare(&sql)?
        .query_row(params![passed.row.id, passed.row.root, status], |row| {
            record(row, roots, passed.root, passed.now.as_deref(), as_stored)
        })
        .optional()?)
}

impl Ledger {
    /// [`Ledger::list`]. The ledger's lock, and SQLite's read lock with it,
    /// are held only while rows are read: never while a file id is looked
    /// up or `keep` decides, which may wait for a slow disk. So rows are
    /// taken in batches, and one deleted in between is left out.
    fn page_of(
        &self,
        roots: &[Root],
        filter: &Filter,
        mut keep: Option<&mut Keep<'_>>,
    ) -> Result<Page> {
        // Opens the database, and ends the rows of servers that died.
        self.read(|_| Ok(()))?;
        let mut page = Page {
            runs: Vec::new(),
            next: None,
        };
        // No large column: those are read for the rows the page shows.
        let mut sql = "SELECT seq, id, root, file_id, path FROM runs WHERE ".to_string();
        let mut args: Vec<rusqlite::types::Value> = Vec::new();
        let mut arg = |value: rusqlite::types::Value| {
            args.push(value);
            format!("?{}", args.len())
        };
        // A file id's runs, whatever its path was. A file with no id has
        // never run; where there is no file (deleted), the runs at that
        // path whose own file is gone too.
        let mut gone_only = false;
        match &filter.path {
            Some((key, rel)) => {
                let Some(root) = roots.iter().find(|r| &r.key == key) else {
                    return Ok(page);
                };
                sql += &format!("root = {}", arg(key.clone().into()));
                let id = match keep {
                    Some(_) => root.ids.try_get(rel).map_err(Error::FileIds)?,
                    None => root.ids.get(rel),
                };
                match id {
                    Some(id) => sql += &format!(" AND file_id = {}", arg(id.into())),
                    None => {
                        if !key.is_empty() && Path::new(key).join(rel).symlink_metadata().is_ok() {
                            return Ok(page);
                        }
                        gone_only = true;
                        sql += &format!(" AND path = {}", arg(rel.clone().into()));
                    }
                }
            }
            None if roots.is_empty() => return Ok(page),
            None => {
                let marks: Vec<String> = roots.iter().map(|r| arg(r.key.clone().into())).collect();
                sql += &format!("root IN ({})", marks.join(", "));
            }
        }
        if let Some(status) = &filter.status {
            sql += &format!(" AND status = {}", arg(status.clone().into()));
        }
        if let Some(caller) = &filter.caller {
            sql += &format!(" AND caller = {}", arg(caller.clone().into()));
        }
        if let Some(since) = filter.since_ms {
            sql += &format!(" AND started_ms >= {}", arg(since.into()));
        }
        // The batch's cursor and size.
        let size = filter.limit.saturating_add(1).clamp(50, 500);
        sql += &format!(
            " AND seq < ?{} ORDER BY seq DESC LIMIT {size}",
            args.len() + 1
        );

        let mut lookups = Lookups::new(keep.is_some());
        let as_stored = keep.is_none();
        let mut before = filter.before.unwrap_or(i64::MAX);
        let (mut bytes, mut last) = (0, 0);
        loop {
            let batch: Vec<Candidate> = self.with_db(|db, _, _| {
                let mut chosen = db.prepare(&sql)?;
                let cursor = rusqlite::types::Value::from(before);
                let rows = chosen
                    .query_map(
                        rusqlite::params_from_iter(args.iter().chain([&cursor])),
                        |row| {
                            Ok(Candidate {
                                seq: row.get("seq")?,
                                id: row.get("id")?,
                                root: row.get("root")?,
                                file_id: row.get("file_id")?,
                                path: row.get("path")?,
                            })
                        },
                    )?
                    .collect::<rusqlite::Result<_>>()?;
                Ok(rows)
            })?;
            let full_batch = batch.len() == size;
            if let Some(row) = batch.last() {
                before = row.seq;
            }

            let mut passed = Vec::new();
            for row in batch {
                let Some(root) = roots.iter().find(|r| r.key == row.root) else {
                    continue;
                };
                let now = lookups.path(root, row.file_id.clone())?;
                if gone_only && now.is_some() {
                    continue;
                }
                if let Some(keep) = keep.as_deref_mut() {
                    if !ask(root, now.as_deref(), &row.path, None, keep) {
                        continue;
                    }
                }
                passed.push(Passed { row, root, now });
            }

            // Where a run led is past the row's large values: read only for
            // those whose notebook passed, and asked about once let go.
            if let Some(keep) = keep.as_deref_mut() {
                let led = self.with_db(|db, _, _| {
                    passed
                        .iter()
                        .map(|p| read_leads_to(db, &p.row.id, &p.row.root))
                        .collect::<Result<Vec<_>>>()
                })?;
                passed = passed
                    .into_iter()
                    .zip(led)
                    .filter(|(p, led)| match led {
                        None => false,
                        Some(None) => true,
                        Some(to) => ask(p.root, p.now.as_deref(), &p.row.path, to.as_deref(), keep),
                    })
                    .map(|(p, _)| p)
                    .collect();
            }

            let full_page = self.with_db(|db, _, _| {
                for p in &passed {
                    // `next` only when something more matches.
                    if page.runs.len() >= filter.limit || bytes > PAGE_BYTES {
                        page.next = Some(last.to_string());
                        return Ok(true);
                    }
                    let status = filter.status.as_deref();
                    let Some(run) = read_record(db, roots, p, status, as_stored)? else {
                        continue;
                    };
                    bytes += run.to_string().len();
                    last = p.row.seq;
                    page.runs.push(run);
                }
                Ok(false)
            })?;
            if full_page || !full_batch {
                return Ok(page);
            }
        }
    }

    /// [`Ledger::get`] and [`Ledger::get_kept`], holding the lock as
    /// [`Ledger::page_of`] does.
    fn get_in(
        &self,
        roots: &[Root],
        id: &str,
        keep: Option<&mut Keep<'_>>,
    ) -> Result<Option<Value>> {
        let found: Option<Candidate> = self.read(|db| {
            Ok(db
                .query_row(
                    "SELECT seq, id, root, file_id, path FROM runs WHERE id = ?1",
                    [id],
                    |row| {
                        Ok(Candidate {
                            seq: row.get(0)?,
                            id: row.get(1)?,
                            root: row.get(2)?,
                            file_id: row.get(3)?,
                            path: row.get(4)?,
                        })
                    },
                )
                .optional()?)
        })?;
        let Some(row) = found else {
            return Ok(None);
        };
        let Some(root) = roots.iter().find(|r| r.key == row.root) else {
            return Ok(None);
        };
        let as_stored = keep.is_none();
        let now = Lookups::new(!as_stored).path(root, row.file_id.clone())?;
        if let Some(keep) = keep {
            if !ask(root, now.as_deref(), &row.path, None, keep) {
                return Ok(None);
            }
            match self.with_db(|db, _, _| read_leads_to(db, &row.id, &row.root))? {
                None => return Ok(None),
                Some(None) => {}
                Some(to) => {
                    if !ask(root, now.as_deref(), &row.path, to.as_deref(), keep) {
                        return Ok(None);
                    }
                }
            }
        }
        let passed = Passed { row, root, now };
        self.with_db(|db, _, _| read_record(db, roots, &passed, None, as_stored))
    }
}

fn delete_in(db: &mut Connection, roots: &[Root], id: &str) -> Result<Deleted> {
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let row: Option<(String, String)> = tx
        .query_row("SELECT root, status FROM runs WHERE id = ?1", [id], |row| {
            Ok((row.get(0)?, row.get(1)?))
        })
        .optional()?;
    let done = match row {
        Some((root, status)) if roots.iter().any(|r| r.key == root) => {
            if status == "running" {
                Deleted::Running
            } else {
                tx.execute("DELETE FROM runs WHERE id = ?1", [id])?;
                Deleted::Done
            }
        }
        _ => Deleted::Missing,
    };
    tx.commit()?;
    Ok(done)
}

impl Drop for Ledger {
    fn drop(&mut self) {
        let Some(path) = self.path.clone() else {
            return;
        };
        let mut state = std::mem::take(self.state.get_mut().unwrap_or_else(|e| e.into_inner()));
        // One more try for what the database refused, while the lock still
        // says this ledger lives.
        self.last_try(&path, &mut state);
        if let Some((instance, lock)) = state.instance.take() {
            // Best effort: another ledger's cleanup removes a dead one.
            let _ = std::fs::remove_file(lock_path(&path, &instance));
            drop(lock);
        }
    }
}

/// The connection to the database now at `path`: the one the ledger has, or
/// a new one when there is none or it is on a file no longer there.
fn connect(state: &mut State, path: &Path, busy: Duration) -> Result<Open> {
    if let Some(open) = state.db.take() {
        if open.file.is_some() && open.file == identity(path) {
            return Ok(open);
        }
        // Closed before the other is opened.
        drop(open);
    }
    let mut db = open_db(path, busy)?;
    sweep_or_warn(&mut db, path, state);
    Ok(Open {
        file: identity(path),
        db,
    })
}

/// Give the records of the roots at or inside `to_move.old` their new root.
/// Only those begun by then: a new folder at the old path keeps its own.
fn move_roots(db: &mut Connection, to_move: &Move) -> Result<()> {
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    // Where notebooks ran, and where those that asked for a run were.
    let roots: Vec<String> = tx
        .prepare(
            "SELECT root FROM runs UNION \
             SELECT caller_root FROM runs WHERE caller_root IS NOT NULL",
        )?
        .query_map([], |row| row.get(0))?
        .collect::<rusqlite::Result<_>>()?;
    for root in roots {
        // By path components: `proj` isn't above `proj2`.
        let Ok(rest) = Path::new(&root).strip_prefix(&to_move.old) else {
            continue;
        };
        // `join` of an empty path would leave a trailing `/`.
        let to = if rest.as_os_str().is_empty() {
            to_move.new.clone()
        } else {
            to_move.new.join(rest)
        };
        for column in ["root", "caller_root"] {
            tx.execute(
                &format!("UPDATE runs SET {column} = ?2 WHERE {column} = ?1 AND started_ms <= ?3"),
                params![root, to.to_string_lossy(), to_move.at_ms],
            )?;
        }
    }
    tx.commit()?;
    Ok(())
}

impl State {
    /// Remember that an operation gave up on a busy database, when it had
    /// waited for it: one that didn't wait says nothing new, and must not
    /// keep the next ones from waiting for good.
    fn note_busy(&mut self, e: &Error, waited: Duration) {
        if e.is_busy() && !waited.is_zero() {
            self.busy_at = Some(Instant::now());
        }
    }
}

fn apply_pending(db: &Connection, pending: &mut VecDeque<(String, Finished)>) {
    while let Some((id, finished)) = pending.front() {
        if let Err(e) = update(db, id, finished) {
            tracing::warn!("run ledger: a run's end still isn't written: {e}");
            break;
        }
        pending.pop_front();
    }
}

fn update(db: &Connection, id: &str, f: &Finished) -> rusqlite::Result<()> {
    db.execute(
        "UPDATE runs SET status = ?2, results = ?3, results_omitted = ?4, checks = ?5, \
         checks_omitted = ?6, error = ?7, copy = ?8, finished_ms = ?9, duration_ms = ?10 \
         WHERE id = ?1",
        params![
            id,
            f.status,
            f.results,
            f.results_omitted,
            f.checks,
            f.checks_omitted,
            f.error,
            f.copy,
            f.finished_ms,
            f.duration_ms,
        ],
    )?;
    Ok(())
}

/// Make `path` readable and writable by its owner only, creating it first if
/// need be. SQLite gives its journal the database's mode.
#[cfg(unix)]
fn make_private(path: &Path) -> std::io::Result<()> {
    use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
    match OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(path)
    {
        Ok(_) => Ok(()),
        // By path, not through a second descriptor: closing one would drop
        // the locks SQLite holds on the file in this process.
        Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {
            let metadata = std::fs::metadata(path)?;
            if metadata.is_file() && metadata.permissions().mode() & 0o777 & !0o600 != 0 {
                std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600))?;
            }
            Ok(())
        }
        Err(e) => Err(e),
    }
}

#[cfg(not(unix))]
fn make_private(_: &Path) -> std::io::Result<()> {
    Ok(())
}

/// Let `db` wait up to `limit` for a lock. Every wait is set here, so a test
/// can count them.
fn wait_at_most(db: &mut Connection, limit: Duration) -> rusqlite::Result<()> {
    #[cfg(test)]
    if tests::counting_waits() {
        // Zero is no wait: no handler.
        return db.busy_handler((!limit.is_zero()).then_some(tests::count_wait as fn(i32) -> bool));
    }
    db.busy_timeout(limit)
}

fn open_db(path: &Path, busy: Duration) -> Result<Connection> {
    // One open at a time, so a new file is closed before SQLite locks it.
    static OPENING: Mutex<()> = Mutex::new(());
    let _opening = OPENING.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir)?;
    }
    make_private(path)?;
    let mut db = Connection::open(path)?;
    wait_at_most(&mut db, busy)?;
    // A deleted row's parameters and results don't stay in free pages.
    db.pragma_update(None, "secure_delete", true)?;
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let version: i64 = tx.query_row("PRAGMA user_version", [], |row| row.get(0))?;
    // A newer database is used as it is: later versions only add columns.
    if version < 1 {
        tx.execute_batch(
            "CREATE TABLE IF NOT EXISTS runs (
                 seq INTEGER PRIMARY KEY AUTOINCREMENT,
                 id TEXT NOT NULL UNIQUE,
                 root TEXT NOT NULL,
                 file_id TEXT NOT NULL,
                 path TEXT NOT NULL,
                 request_id TEXT,
                 source_hash TEXT NOT NULL,
                 kernel TEXT NOT NULL,
                 caller TEXT NOT NULL,
                 caller_name TEXT,
                 params TEXT NOT NULL,
                 status TEXT NOT NULL,
                 results TEXT NOT NULL,
                 results_omitted TEXT,
                 checks TEXT,
                 checks_omitted INTEGER NOT NULL,
                 error TEXT,
                 copy TEXT,
                 started_ms INTEGER NOT NULL,
                 finished_ms INTEGER,
                 duration_ms INTEGER,
                 instance TEXT NOT NULL
             );
             CREATE INDEX IF NOT EXISTS runs_by_root ON runs (root, seq);
             CREATE INDEX IF NOT EXISTS runs_by_file ON runs (root, file_id, seq);
             CREATE INDEX IF NOT EXISTS runs_running ON runs (instance) WHERE status = 'running';
             PRAGMA user_version = 1;",
        )?;
    }
    // Under the write lock the version was read with, so of two servers
    // opening an older database only one adds the column.
    if version < 2 {
        tx.execute_batch(
            "ALTER TABLE runs ADD COLUMN leads_to TEXT;
             ALTER TABLE runs ADD COLUMN caller_root TEXT;
             PRAGMA user_version = 2;",
        )?;
    }
    tx.commit()?;
    Ok(db)
}

/// The directory of instance locks, beside the database.
fn lock_dir(db: &Path) -> PathBuf {
    db.parent().unwrap_or(Path::new(".")).join("ganymede_runs")
}

fn lock_path(db: &Path, instance: &str) -> PathBuf {
    lock_dir(db).join(format!("{instance}.lock"))
}

/// Make and lock this ledger's lock file, and remove those of dead ledgers
/// with no running rows. Both inside one write transaction, so no cleanup
/// runs between another ledger's creating its file and locking it.
fn take_instance(db: &mut Connection, path: &Path) -> Result<(String, File)> {
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let dir = lock_dir(path);
    crate::server_info::create_private_dir(&dir)?;
    let instance = uuid::Uuid::new_v4().to_string();
    let lock = lock_file(&lock_path(path, &instance))?;
    for entry in std::fs::read_dir(&dir)?.flatten() {
        let name = entry.file_name();
        let Some(other) = name.to_str().and_then(|n| n.strip_suffix(".lock")) else {
            continue;
        };
        let running: bool = tx.query_row(
            "SELECT EXISTS (SELECT 1 FROM runs WHERE status = 'running' AND instance = ?1)",
            [other],
            |row| row.get(0),
        )?;
        if other == instance || running {
            continue;
        }
        let Ok(file) = OpenOptions::new().write(true).open(entry.path()) else {
            continue;
        };
        if file.try_lock().is_ok() {
            // Best effort: it is tried again by the next ledger.
            let _ = std::fs::remove_file(entry.path());
        }
    }
    tx.commit()?;
    Ok((instance, lock))
}

/// With its lock file gone, as when the directory of locks is deleted, this
/// ledger would pass for a dead one: make the file again, under the same
/// instance id, so the runs it has going are still its own.
fn restore_lock(state: &mut State, path: &Path) -> Result<()> {
    let Some((instance, lock)) = &mut state.instance else {
        return Ok(());
    };
    let target = lock_path(path, instance);
    if !matches!(target.try_exists(), Ok(false)) {
        return Ok(());
    }
    crate::server_info::create_private_dir(&lock_dir(path))?;
    // Locked under another name first: no other ledger sees it unlocked.
    let new = target.with_extension("new");
    // One left by a try that failed, or a process that died, is stale: the
    // name is this ledger's own.
    let _ = std::fs::remove_file(&new);
    let file = lock_file(&new)?;
    if let Err(e) = std::fs::rename(&new, &target) {
        let _ = std::fs::remove_file(&new);
        return Err(e.into());
    }
    // The old handle, on the deleted file, is dropped here.
    *lock = file;
    Ok(())
}

/// Create the file at `path`, which must not exist, and lock it.
fn lock_file(path: &Path) -> std::io::Result<File> {
    let file = OpenOptions::new().create_new(true).write(true).open(path)?;
    if let Err(e) = file.try_lock() {
        // Not left behind unlocked, where it would pass for a dead one.
        let _ = std::fs::remove_file(path);
        return Err(match e {
            TryLockError::Error(e) => e,
            TryLockError::WouldBlock => std::io::ErrorKind::WouldBlock.into(),
        });
    }
    Ok(file)
}

/// End the `running` rows of ledgers that died.
fn sweep(db: &Connection, path: &Path, own: &str) -> Result<()> {
    let instances: Vec<String> = db
        .prepare("SELECT DISTINCT instance FROM runs WHERE status = 'running' AND instance <> ?1")?
        .query_map([own], |row| row.get(0))?
        .collect::<rusqlite::Result<_>>()?;
    for instance in instances {
        // Held while the rows are ended.
        let _lock = match OpenOptions::new()
            .write(true)
            .open(lock_path(path, &instance))
        {
            Ok(file) => match file.try_lock() {
                Ok(()) => Some(file),
                // Alive, or unknown: leave it.
                Err(_) => continue,
            },
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
            Err(_) => continue,
        };
        db.execute(
            "UPDATE runs SET status = 'cancelled', \
             error = CASE caller WHEN 'cli' THEN ?3 ELSE ?2 END \
             WHERE status = 'running' AND instance = ?1",
            params![instance, SERVER_STOPPED, COMMAND_STOPPED],
        )?;
    }
    Ok(())
}

fn sweep_or_warn(db: &mut Connection, path: &Path, state: &mut State) {
    let own = state.instance.as_ref().map_or("", |(id, _)| id.as_str());
    if let Err(e) = sweep(db, path, own) {
        tracing::warn!("run ledger: cannot end a stopped server's runs: {e}");
        if e.is_busy() {
            // Nor wait again for what `op` does next.
            state.busy_at = Some(Instant::now());
            if let Err(e) = wait_at_most(db, Duration::ZERO) {
                tracing::warn!("run ledger: {e}");
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::Cell;

    thread_local! {
        /// The waits for a lock this thread began, once it counts them.
        static WAITS: Cell<Option<u32>> = const { Cell::new(None) };
    }

    /// Counts this thread's waits until dropped: with one test thread, the
    /// next test runs on it too.
    struct CountWaits;

    impl CountWaits {
        fn start() -> CountWaits {
            WAITS.set(Some(0));
            CountWaits
        }
    }

    impl Drop for CountWaits {
        fn drop(&mut self) {
            WAITS.set(None);
        }
    }

    pub(super) fn counting_waits() -> bool {
        WAITS.get().is_some()
    }

    /// A busy handler that counts a wait and ends it at once. Time can't
    /// tell one wait from two on a slow machine (#1392).
    pub(super) fn count_wait(_: i32) -> bool {
        WAITS.set(WAITS.get().map(|n| n + 1));
        false
    }

    fn roots(keys: &[&str]) -> Vec<Root> {
        keys.iter()
            .map(|key| Root {
                key: key.to_string(),
                mount: String::new(),
                ids: Arc::new(FileIds::in_memory()),
            })
            .collect()
    }

    fn new_run(root: &str) -> NewRun {
        NewRun {
            root: root.into(),
            file_id: "f".into(),
            path: "a.ipynb".into(),
            leads_to: None,
            request_id: None,
            source_hash: "v1:00000000".into(),
            kernel: "fake".into(),
            caller: "http",
            caller_name: None,
            caller_root: None,
            params: Map::new(),
        }
    }

    fn outcome(status: Status) -> Outcome {
        Outcome {
            status,
            results: Map::new(),
            checks: None,
            error: None,
            copy: None,
        }
    }

    fn all(ledger: &Ledger, root: &str) -> Vec<Value> {
        let filter = Filter {
            limit: 1000,
            ..Default::default()
        };
        ledger.list(&roots(&[root]), &filter, None).unwrap().runs
    }

    fn temp() -> (tempfile::TempDir, PathBuf) {
        let dir = tempfile::tempdir().unwrap();
        let db = dir.path().join("data").join("runs.db");
        (dir, db)
    }

    async fn one(ledger: &Arc<Ledger>, root: &str, end: Outcome) -> String {
        let record = ledger.begin(new_run(root)).await.expect("recorded");
        let id = record.id().to_string();
        record.finish(end).await;
        id
    }

    #[tokio::test]
    async fn the_default_records_nothing() {
        let ledger = Arc::new(Ledger::default());
        assert!(ledger.begin(new_run("/r")).await.is_none());
        assert!(matches!(ledger.get(&roots(&["/r"]), "x"), Err(Error::Off)));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn the_database_and_its_journal_are_private() {
        use std::os::unix::fs::PermissionsExt;
        let mode = |p: &Path| std::fs::metadata(p).unwrap().permissions().mode() & 0o777;
        let (_dir, db) = temp();
        let ledger = Arc::new(Ledger::at(db.clone()));
        assert!(!db.exists(), "opened on first use");
        one(&ledger, "/r", outcome(Status::Ok)).await;
        assert_eq!(mode(&db), 0o600);
        assert_eq!(mode(&lock_dir(&db)), 0o700);
        {
            let mut state = ledger.lock();
            let connection = &mut state.db.as_mut().unwrap().db;
            let tx = connection.transaction().unwrap();
            tx.execute("UPDATE runs SET kernel = 'other'", []).unwrap();
            let journal = db.with_file_name("runs.db-journal");
            assert_eq!(mode(&journal), 0o600);
        }
        // An existing wider file is narrowed.
        drop(ledger);
        std::fs::set_permissions(&db, std::fs::Permissions::from_mode(0o644)).unwrap();
        assert_eq!(all(&Ledger::at(db.clone()), "/r").len(), 1);
        assert_eq!(mode(&db), 0o600);
    }

    #[tokio::test]
    async fn pruning_is_per_root_and_spares_running_rows() {
        let (_dir, db) = temp();
        let mut ledger = Ledger::at(db);
        ledger.max_runs = 2;
        let ledger = Arc::new(ledger);
        let running = ledger.begin(new_run("/a")).await.unwrap();
        let other = one(&ledger, "/b", outcome(Status::Ok)).await;
        let old = one(&ledger, "/a", outcome(Status::Ok)).await;
        let kept = one(&ledger, "/a", outcome(Status::Ok)).await;
        let newest = one(&ledger, "/a", outcome(Status::Ok)).await;
        let ids = |root| -> Vec<String> {
            all(&ledger, root)
                .iter()
                .map(|r| r["id"].as_str().unwrap().to_string())
                .collect()
        };
        assert_eq!(ids("/a"), [&newest, &kept, running.id()]);
        assert!(!ids("/a").contains(&old));
        assert_eq!(ids("/b"), [other]);
    }

    #[tokio::test]
    async fn large_results_checks_and_errors_are_cut() {
        let (_dir, db) = temp();
        let ledger = Arc::new(Ledger::at(db));
        let mut end = outcome(Status::Error);
        end.results = Map::from_iter([
            ("small".to_string(), json!(1)),
            ("huge".to_string(), json!("h".repeat(MAX_RESULTS))),
            ("large".to_string(), json!("l".repeat(MAX_RESULTS / 2))),
            ("middle".to_string(), json!("m".repeat(MAX_RESULTS / 3))),
        ]);
        end.checks = Some(json!({"passed": false, "results": "c".repeat(MAX_CHECKS)}));
        end.error = Some(format!("{}é and more", "x".repeat(MAX_ERROR - 2)));
        let id = one(&ledger, "/r", end).await;
        let run = ledger.get(&roots(&["/r"]), &id).unwrap().unwrap();
        let results: Vec<&String> = run["results"].as_object().unwrap().keys().collect();
        assert_eq!(results, ["small", "large", "middle"]);
        assert_eq!(run["results_omitted"], json!(["huge"]));
        assert_eq!(run["checks"], json!({"passed": false}));
        assert_eq!(run["checks_omitted"], true);
        let error = run["error"].as_str().unwrap();
        assert_eq!(error.chars().count(), MAX_ERROR);
        assert!(error.ends_with("xé…"), "{}", &error[error.len() - 8..]);
    }

    #[tokio::test]
    async fn a_dead_instances_runs_are_cancelled_and_a_live_ones_are_not() {
        let (_dir, db) = temp();
        let dying = Arc::new(Ledger::at(db.clone()));
        let living = Arc::new(Ledger::at(db.clone()));
        let dead = dying.begin(new_run("/r")).await.unwrap();
        let alive = living.begin(new_run("/r")).await.unwrap();
        let reader = Ledger::at(db.clone());
        let status = |id: &str| reader.get(&roots(&["/r"]), id).unwrap().unwrap();
        assert_eq!(status(dead.id())["status"], "running");

        // The lock goes, as when a process dies; its file stays.
        let (instance, lock) = dying.lock().instance.take().unwrap();
        drop(lock);
        let run = status(dead.id());
        assert_eq!(run["status"], "cancelled");
        assert_eq!(run["error"], SERVER_STOPPED);
        assert_eq!(run["finished_at"], Value::Null);
        assert_eq!(run["duration_ms"], Value::Null);
        assert_eq!(status(alive.id())["status"], "running");

        // A ledger that starts recording removes the dead one's file.
        assert!(lock_path(&db, &instance).exists());
        let next = Arc::new(Ledger::at(db.clone()));
        one(&next, "/r", outcome(Status::Ok)).await;
        assert!(!lock_path(&db, &instance).exists());
        assert_eq!(status(alive.id())["status"], "running");

        // A wrongly swept run's own end still wins.
        let id = dead.id().to_string();
        dead.finish(outcome(Status::Ok)).await;
        assert_eq!(status(&id)["status"], "ok");

        // No lock file at all is a dead server too.
        let (instance, lock) = living.lock().instance.take().unwrap();
        std::fs::remove_file(lock_path(&db, &instance)).unwrap();
        drop(lock);
        assert_eq!(status(alive.id())["status"], "cancelled");
    }

    #[tokio::test]
    async fn a_finish_the_database_refused_is_tried_again() {
        let (_dir, db) = temp();
        let ledger = Arc::new(Ledger::at(db.clone()));
        let record = ledger.begin(new_run("/r")).await.unwrap();
        let id = record.id().to_string();
        let other = Connection::open(&db).unwrap();
        other
            .execute_batch(
                "CREATE TRIGGER refuse BEFORE UPDATE ON runs \
                 BEGIN SELECT RAISE(FAIL, 'refused'); END",
            )
            .unwrap();
        record.finish(outcome(Status::Ok)).await;
        let status = || ledger.get(&roots(&["/r"]), &id).unwrap().unwrap()["status"].clone();
        assert_eq!(status(), "running");
        other.execute_batch("DROP TRIGGER refuse").unwrap();
        assert_eq!(status(), "ok");
    }

    #[tokio::test]
    async fn an_unopenable_database_records_nothing_until_it_opens() {
        let dir = tempfile::tempdir().unwrap();
        let db = dir.path().join("runs.db");
        std::fs::create_dir(&db).unwrap();
        let ledger = Arc::new(Ledger::at(db.clone()));
        assert!(ledger.begin(new_run("/r")).await.is_none());
        std::fs::remove_dir(&db).unwrap();
        assert!(ledger.begin(new_run("/r")).await.is_some());
    }

    #[test]
    fn two_ledgers_record_at_once() {
        let (_dir, db) = temp();
        let barrier = Arc::new(std::sync::Barrier::new(2));
        let threads: Vec<_> = (0..2)
            .map(|_| {
                let (db, barrier) = (db.clone(), barrier.clone());
                std::thread::spawn(move || {
                    let ledger = Arc::new(Ledger::at(db));
                    barrier.wait();
                    for _ in 0..25 {
                        let record = Ledger::insert(OpenRun::new(ledger.clone()), new_run("/r"))
                            .expect("recorded");
                        // No runtime here: the drop writes inline.
                        drop(record);
                    }
                })
            })
            .collect();
        for thread in threads {
            thread.join().unwrap();
        }
        let runs = all(&Ledger::at(db), "/r");
        assert_eq!(runs.len(), 50);
        assert!(runs.iter().all(|r| r["status"] == "cancelled"), "{runs:?}");
    }

    #[tokio::test]
    async fn a_newer_database_still_opens() {
        let (_dir, db) = temp();
        one(&Arc::new(Ledger::at(db.clone())), "/r", outcome(Status::Ok)).await;
        let other = Connection::open(&db).unwrap();
        other
            .execute_batch("ALTER TABLE runs ADD COLUMN later TEXT; PRAGMA user_version = 7")
            .unwrap();
        let ledger = Arc::new(Ledger::at(db));
        one(&ledger, "/r", outcome(Status::Ok)).await;
        assert_eq!(all(&ledger, "/r").len(), 2);
        let version: i64 = other
            .query_row("PRAGMA user_version", [], |row| row.get(0))
            .unwrap();
        assert_eq!(version, 7);
    }

    #[tokio::test]
    async fn a_dropped_record_is_cancelled() {
        let (_dir, db) = temp();
        let ledger = Arc::new(Ledger::at(db));
        let record = ledger.begin(new_run("/r")).await.unwrap();
        let id = record.id().to_string();
        drop(record);
        let run = until_ended(&ledger, &id).await;
        assert_eq!(run["status"], "cancelled");
        assert_eq!(run["error"], CALLER_GONE);
        assert!(run["finished_at"].is_string(), "{run}");
    }

    async fn until_ended(ledger: &Ledger, id: &str) -> Value {
        for _ in 0..500 {
            let run = ledger.get(&roots(&["/r"]), id).unwrap().unwrap();
            if run["status"] != "running" {
                return run;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        panic!("still running");
    }

    #[tokio::test]
    async fn a_begin_dropped_while_it_waits_leaves_no_running_row() {
        let (_dir, db) = temp();
        let ledger = Arc::new(Ledger::at(db.clone()));
        one(&ledger, "/r", outcome(Status::Ok)).await;
        let other = Connection::open(&db).unwrap();
        other.execute_batch("BEGIN IMMEDIATE").unwrap();
        let waiting = {
            let ledger = ledger.clone();
            tokio::spawn(async move {
                let _record = ledger.begin(new_run("/r")).await;
                std::future::pending::<()>().await;
            })
        };
        // The blocking thread holds the state while SQLite waits.
        while ledger.state.try_lock().is_ok() {
            tokio::task::yield_now().await;
        }
        waiting.abort();
        assert!(waiting.await.unwrap_err().is_cancelled());
        other.execute_batch("COMMIT").unwrap();
        for _ in 0..500 {
            let runs = all(&ledger, "/r");
            if runs.len() == 2 && runs[0]["status"] == "cancelled" {
                return;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        panic!("{:?}", all(&ledger, "/r"));
    }

    #[tokio::test]
    async fn a_deleted_records_parameters_leave_the_file() {
        const SECRET: &str = "s3cr3t-parameter-6c1f";
        let (_dir, db) = temp();
        let ledger = Arc::new(Ledger::at(db.clone()));
        let mut run = new_run("/r");
        // Long enough to spill onto pages that are freed.
        run.params = Map::from_iter([("key".to_string(), json!(SECRET.repeat(1000)))]);
        let record = ledger.begin(run).await.unwrap();
        let id = record.id().to_string();
        record.finish(outcome(Status::Ok)).await;
        let holds = || {
            let bytes = std::fs::read(&db).unwrap();
            bytes.windows(SECRET.len()).any(|w| w == SECRET.as_bytes())
        };
        assert!(holds());
        assert_eq!(ledger.delete(&roots(&["/r"]), &id).unwrap(), Deleted::Done);
        assert!(!holds());
    }

    /// Make every UPDATE of `db` fail, until the trigger is dropped.
    fn refuse_updates(db: &Path) -> Connection {
        let other = Connection::open(db).unwrap();
        other
            .execute_batch(
                "CREATE TRIGGER refuse BEFORE UPDATE ON runs \
                 BEGIN SELECT RAISE(FAIL, 'refused'); END",
            )
            .unwrap();
        other
    }

    #[tokio::test]
    async fn a_refused_finish_is_tried_once_more_when_the_ledger_is_dropped() {
        let (_dir, db) = temp();
        let ledger = Arc::new(Ledger::at(db.clone()));
        let record = ledger.begin(new_run("/r")).await.unwrap();
        let id = record.id().to_string();
        let other = refuse_updates(&db);
        record.finish(outcome(Status::Ok)).await;
        other.execute_batch("DROP TRIGGER refuse").unwrap();
        assert_eq!(Arc::strong_count(&ledger), 1);
        drop(ledger);
        let reader = Ledger::at(db);
        let run = reader.get(&roots(&["/r"]), &id).unwrap().unwrap();
        assert_eq!(run["status"], "ok", "{run}");
    }

    #[tokio::test]
    async fn the_oldest_refused_finishes_are_dropped_past_the_cap() {
        let (_dir, db) = temp();
        let ledger = Arc::new(Ledger::at(db.clone()));
        let mut records = Vec::new();
        for _ in 0..MAX_PENDING + 3 {
            records.push(ledger.begin(new_run("/r")).await.unwrap());
        }
        let other = refuse_updates(&db);
        for record in records {
            record.finish(outcome(Status::Ok)).await;
        }
        assert_eq!(ledger.lock().pending.len(), MAX_PENDING);
        other.execute_batch("DROP TRIGGER refuse").unwrap();
        let runs = all(&ledger, "/r");
        // Newest first: the three oldest were given up.
        let statuses: Vec<&str> = runs.iter().map(|r| r["status"].as_str().unwrap()).collect();
        assert!(statuses[..MAX_PENDING].iter().all(|s| *s == "ok"));
        assert_eq!(statuses[MAX_PENDING..], ["running"; 3]);
    }

    #[tokio::test]
    async fn a_locked_database_holds_runs_up_for_one_wait_not_one_each() {
        assert_eq!(Ledger::default().busy, Duration::from_secs(2));
        let (_dir, db) = temp();
        let mut ledger = Ledger::at(db.clone());
        ledger.backoff = Duration::from_secs(3600);
        let ledger = Arc::new(ledger);
        let record = ledger.begin(new_run("/r")).await.unwrap();
        // A finish left to apply, which no later run may wait for.
        let other = refuse_updates(&db);
        record.finish(outcome(Status::Ok)).await;
        // The refusal closed the connection, and opening one waits by itself.
        all(&ledger, "/r");
        assert!(ledger.lock().db.is_some() && !ledger.lock().pending.is_empty());
        other.execute_batch("BEGIN EXCLUSIVE").unwrap();

        // Not `begin`: the waits are counted on this thread.
        let begin = || Ledger::insert(OpenRun::new(ledger.clone()), new_run("/r"));
        let _counting = CountWaits::start();
        assert!(begin().is_none());
        assert_eq!(WAITS.get(), Some(1));
        // And the ones after it don't wait at all.
        for _ in 0..4 {
            assert!(begin().is_none());
        }
        assert_eq!(WAITS.get(), Some(1));
        other.execute_batch("COMMIT; DROP TRIGGER refuse").unwrap();
    }

    #[tokio::test]
    async fn a_ledger_waits_again_once_the_backoff_passes() {
        let (_dir, db) = temp();
        let mut ledger = Ledger::at(db.clone());
        ledger.busy = Duration::from_secs(1);
        ledger.backoff = Duration::from_millis(50);
        let ledger = Arc::new(ledger);
        one(&ledger, "/r", outcome(Status::Ok)).await;
        let other = Connection::open(&db).unwrap();
        other.execute_batch("BEGIN IMMEDIATE").unwrap();
        assert!(ledger.begin(new_run("/r")).await.is_none());
        std::thread::sleep(Duration::from_millis(60));
        let release = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(200));
            other.execute_batch("COMMIT").unwrap();
        });
        assert!(ledger.begin(new_run("/r")).await.is_some());
        release.join().unwrap();
    }

    #[tokio::test]
    async fn a_run_dropped_as_the_server_stops_says_so() {
        let (_dir, db) = temp();
        let ledger = Arc::new(Ledger::at(db));
        let record = ledger.begin(new_run("/r")).await.unwrap();
        let id = record.id().to_string();
        ledger.server_stopping();
        drop(record);
        ledger.settle(Duration::from_secs(5)).await;
        let run = ledger.get(&roots(&["/r"]), &id).unwrap().unwrap();
        assert_eq!(run["status"], "cancelled", "{run}");
        assert_eq!(run["error"], SERVER_STOPPED);
    }

    #[tokio::test]
    async fn settling_waits_for_open_runs_and_retries_refused_writes() {
        let (_dir, db) = temp();
        let ledger = Arc::new(Ledger::at(db.clone()));
        // Read past the ledger, which would itself retry.
        let status = |id: &str| -> String {
            let db = Connection::open(&db).unwrap();
            db.query_row("SELECT status FROM runs WHERE id = ?1", [id], |r| r.get(0))
                .unwrap()
        };
        let refused = ledger.begin(new_run("/r")).await.unwrap();
        let refused_id = refused.id().to_string();
        let other = refuse_updates(&db);
        refused.finish(outcome(Status::Ok)).await;
        other.execute_batch("DROP TRIGGER refuse").unwrap();
        ledger.settle(Duration::from_secs(5)).await;
        assert_eq!(status(&refused_id), "ok");

        let open = ledger.begin(new_run("/r")).await.unwrap();
        let open_id = open.id().to_string();
        let ended = tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(100)).await;
            open.finish(outcome(Status::Ok)).await;
        });
        ledger.settle(Duration::from_secs(5)).await;
        assert_eq!(status(&open_id), "ok");
        ended.await.unwrap();
    }

    #[tokio::test]
    async fn a_renamed_folder_takes_the_roots_inside_it_by_components() {
        let (_dir, db) = temp();
        let ledger = Arc::new(Ledger::at(db.clone()));
        // No database yet: a rename doesn't make one.
        moved(&ledger, "/t/proj", "/t/new");
        assert!(!db.exists());
        for root in ["/t/proj", "/t/proj/sub", "/t/proj2", "/t", ""] {
            one(&ledger, root, outcome(Status::Ok)).await;
        }
        moved(&ledger, "/t/proj", "/t/new");
        for (root, count) in [
            ("/t/new", 1),
            ("/t/new/sub", 1),
            ("/t/proj", 0),
            ("/t/proj/sub", 0),
            ("/t/proj2", 1),
            ("/t", 1),
            ("", 1),
        ] {
            assert_eq!(all(&ledger, root).len(), count, "{root}");
        }
    }

    /// A folder rename, as `Collab::rename` reports it.
    fn moved(ledger: &Ledger, old: &str, new: &str) {
        ledger.queue_move(old.into(), new.into());
        ledger.apply_queued_moves();
    }

    /// Hold the database as another writer does.
    fn hold(db: &Path) -> Connection {
        let other = Connection::open(db).unwrap();
        other.execute_batch("BEGIN IMMEDIATE").unwrap();
        other
    }

    fn release_in(other: Connection, delay: Duration) -> std::thread::JoinHandle<()> {
        std::thread::spawn(move || {
            std::thread::sleep(delay);
            other.execute_batch("COMMIT").unwrap();
        })
    }

    /// `(root, status)` of the row `id`, read past the ledger.
    fn row(db: &Path, id: &str) -> (String, String) {
        let db = Connection::open(db).unwrap();
        db.query_row("SELECT root, status FROM runs WHERE id = ?1", [id], |r| {
            Ok((r.get(0)?, r.get(1)?))
        })
        .unwrap()
    }

    fn waiting_a_second(db: &Path) -> Ledger {
        let mut ledger = Ledger::at(db.to_path_buf());
        ledger.busy = Duration::from_secs(1);
        ledger
    }

    #[tokio::test]
    async fn a_move_takes_only_the_rows_begun_before_it() {
        let (_dir, db) = temp();
        let ledger = Arc::new(Ledger::at(db.clone()));
        let before = one(&ledger, "/t/a", outcome(Status::Ok)).await;
        ledger.queue_move("/t/a".into(), "/t/b".into());
        // A new folder at the old path, recorded by another server before
        // the move is applied.
        std::thread::sleep(Duration::from_millis(5));
        let other = Arc::new(Ledger::at(db.clone()));
        let after = one(&other, "/t/a", outcome(Status::Ok)).await;
        ledger.apply_queued_moves();
        assert_eq!(row(&db, &before).0, "/t/b");
        assert_eq!(row(&db, &after).0, "/t/a");
        assert!(ledger.queued().is_empty());
    }

    #[tokio::test]
    async fn a_move_with_no_database_is_forgotten() {
        let (_dir, db) = temp();
        let ledger = Arc::new(Ledger::at(db.clone()));
        ledger.queue_move("/t/a".into(), "/t/b".into());
        ledger.apply_queued_moves();
        assert!(!db.exists() && ledger.queued().is_empty());
        ledger.queue_move("/t/a".into(), "/t/b".into());
        one(&ledger, "/t/a", outcome(Status::Ok)).await;
        assert!(ledger.queued().is_empty());
        assert_eq!(all(&ledger, "/t/a").len(), 1);
    }

    /// `settle` and the ledger's drop both wait for a busy database, for a
    /// run's end and for a rename's move.
    #[tokio::test]
    async fn the_last_writes_wait_for_a_busy_database() {
        for settle in [true, false] {
            let (_dir, db) = temp();
            let ledger = Arc::new(waiting_a_second(&db));
            let record = ledger.begin(new_run("/t/a")).await.unwrap();
            let id = record.id().to_string();
            let other = hold(&db);
            record.finish(outcome(Status::Ok)).await;
            ledger.queue_move("/t/a".into(), "/t/b".into());
            // In the backoff: this leaves the connection not waiting.
            ledger.get(&roots(&["/t/a"]), &id).unwrap();
            let release = release_in(other, Duration::from_millis(200));
            if settle {
                ledger.settle(Duration::from_secs(5)).await;
                assert_eq!(row(&db, &id), ("/t/b".into(), "ok".into()));
            } else {
                assert_eq!(Arc::strong_count(&ledger), 1);
                drop(ledger);
                assert_eq!(row(&db, &id), ("/t/b".into(), "ok".into()));
            }
            release.join().unwrap();
        }
    }

    /// An operation that didn't wait doesn't start the backoff again, or a
    /// run every few seconds would keep the ledger from ever waiting.
    #[tokio::test]
    async fn an_operation_that_did_not_wait_does_not_extend_the_backoff() {
        let (_dir, db) = temp();
        let mut ledger = waiting_a_second(&db);
        ledger.backoff = Duration::from_secs(3600);
        let ledger = Arc::new(ledger);
        one(&ledger, "/r", outcome(Status::Ok)).await;
        let _other = hold(&db);
        assert!(ledger.begin(new_run("/r")).await.is_none());
        let waited = ledger.lock().busy_at;
        assert!(waited.is_some());
        assert!(ledger.begin(new_run("/r")).await.is_none());
        assert_eq!(ledger.lock().busy_at, waited);
    }

    #[tokio::test]
    async fn a_busy_sweep_is_the_only_wait_of_its_operation() {
        let (_dir, db) = temp();
        let ledger = Arc::new(Ledger::at(db.clone()));
        let id = one(&ledger, "/r", outcome(Status::Ok)).await;
        let dying = Arc::new(Ledger::at(db.clone()));
        let dead = dying.begin(new_run("/r")).await.unwrap();
        drop(dying.lock().instance.take());
        let other = hold(&db);
        let _counting = CountWaits::start();
        let deleted = ledger.delete(&roots(&["/r"]), &id);
        assert!(deleted.is_err_and(|e| e.is_busy()));
        assert_eq!(WAITS.get(), Some(1));
        other.execute_batch("COMMIT").unwrap();
        drop(dead);
    }

    /// A read succeeds while another holds the write lock, so only its sweep
    /// can start the backoff.
    #[tokio::test]
    async fn a_busy_sweep_starts_the_backoff_for_reads() {
        let (_dir, db) = temp();
        let mut ledger = Ledger::at(db.clone());
        ledger.backoff = Duration::from_secs(3600);
        let ledger = Arc::new(ledger);
        one(&ledger, "/r", outcome(Status::Ok)).await;
        let dying = Arc::new(Ledger::at(db.clone()));
        let dead = dying.begin(new_run("/r")).await.unwrap();
        drop(dying.lock().instance.take());
        let other = hold(&db);
        let _counting = CountWaits::start();
        for _ in 0..3 {
            assert_eq!(all(&ledger, "/r").len(), 2);
            assert_eq!(WAITS.get(), Some(1));
        }
        other.execute_batch("COMMIT").unwrap();
        drop(dead);
    }

    #[tokio::test]
    async fn a_connection_that_fails_is_replaced() {
        let (_dir, db) = temp();
        let ledger = Arc::new(Ledger::at(db));
        one(&ledger, "/r", outcome(Status::Ok)).await;
        ledger
            .lock()
            .db
            .as_ref()
            .unwrap()
            .db
            .execute_batch("PRAGMA query_only = ON")
            .unwrap();
        assert!(ledger.begin(new_run("/r")).await.is_none());
        assert!(ledger.begin(new_run("/r")).await.is_some());
    }

    #[tokio::test]
    async fn a_deleted_lock_folder_keeps_the_runs_still_going() {
        let (_dir, db) = temp();
        let ledger = Arc::new(Ledger::at(db.clone()));
        let going = ledger.begin(new_run("/r")).await.unwrap();
        let id = going.id().to_string();
        std::fs::remove_dir_all(lock_dir(&db)).unwrap();

        one(&ledger, "/r", outcome(Status::Ok)).await;
        let status =
            |ledger: &Ledger| ledger.get(&roots(&["/r"]), &id).unwrap().unwrap()["status"].clone();
        assert_eq!(status(&ledger), "running");
        assert_eq!(
            ledger.delete(&roots(&["/r"]), &id).unwrap(),
            Deleted::Running
        );
        let other = Ledger::at(db.clone());
        assert_eq!(status(&other), "running");
        assert_eq!(
            other.delete(&roots(&["/r"]), &id).unwrap(),
            Deleted::Running
        );

        // A read alone makes the lock again too.
        std::fs::remove_dir_all(lock_dir(&db)).unwrap();
        assert_eq!(status(&ledger), "running");
        assert_eq!(status(&Ledger::at(db.clone())), "running");

        going.finish(outcome(Status::Ok)).await;
        assert_eq!(row(&db, &id).1, "ok");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_deleted_or_replaced_database_is_opened_again() {
        let (_dir, db) = temp();
        let delete = || {
            for suffix in ["", "-journal", "-wal", "-shm"] {
                let mut file = db.clone().into_os_string();
                file.push(suffix);
                let _ = std::fs::remove_file(file);
            }
        };
        let ids = |ledger: &Ledger| -> Vec<String> {
            all(ledger, "/r")
                .iter()
                .map(|r| r["id"].as_str().unwrap().to_string())
                .collect()
        };
        let ledger = Arc::new(Ledger::at(db.clone()));
        let in_flight = ledger.begin(new_run("/r")).await.unwrap();
        delete();
        let id = one(&ledger, "/r", outcome(Status::Ok)).await;
        assert_eq!(ids(&ledger), std::slice::from_ref(&id));
        // The first row of the old file and of the new one share a `seq`.
        in_flight.finish(outcome(Status::Error)).await;
        assert_eq!(row(&db, &id).1, "ok");
        assert_eq!(ids(&ledger), std::slice::from_ref(&id));

        // Another file at the path, made by another server.
        delete();
        let other = one(&Arc::new(Ledger::at(db.clone())), "/r", outcome(Status::Ok)).await;
        let next = one(&ledger, "/r", outcome(Status::Ok)).await;
        assert_eq!(ids(&Ledger::at(db.clone())), [next, other]);

        // With the locks deleted too, its runs aren't taken for a dead
        // ledger's.
        std::fs::remove_dir_all(lock_dir(&db)).unwrap();
        let running = ledger.begin(new_run("/r")).await.unwrap();
        let reader = Ledger::at(db.clone());
        reader
            .list(&roots(&["/r"]), &Filter::default(), None)
            .unwrap();
        assert_eq!(row(&db, running.id()).1, "running");
    }

    /// Make `db` what a version 1 ledger left.
    fn as_version_1(db: &Path) -> Connection {
        let other = Connection::open(db).unwrap();
        other
            .execute_batch(
                "ALTER TABLE runs DROP COLUMN leads_to; \
                 ALTER TABLE runs DROP COLUMN caller_root; PRAGMA user_version = 1",
            )
            .unwrap();
        other
    }

    fn version(db: &Connection) -> i64 {
        db.query_row("PRAGMA user_version", [], |row| row.get(0))
            .unwrap()
    }

    #[tokio::test]
    async fn a_version_1_database_is_migrated() {
        let (_dir, db) = temp();
        one(&Arc::new(Ledger::at(db.clone())), "/r", outcome(Status::Ok)).await;
        let other = as_version_1(&db);
        let ledger = Arc::new(Ledger::at(db.clone()));
        one(&ledger, "/r", outcome(Status::Ok)).await;
        assert_eq!(version(&other), 2);
        assert_eq!(all(&ledger, "/r").len(), 2);
    }

    /// Another server migrating holds the write lock: this one reads the
    /// version after it, and doesn't add the column again.
    #[tokio::test]
    async fn a_database_another_server_is_migrating_opens() {
        let (_dir, db) = temp();
        one(&Arc::new(Ledger::at(db.clone())), "/r", outcome(Status::Ok)).await;
        let other = as_version_1(&db);
        other
            .execute_batch(
                "BEGIN IMMEDIATE; ALTER TABLE runs ADD COLUMN leads_to TEXT; \
                 ALTER TABLE runs ADD COLUMN caller_root TEXT; PRAGMA user_version = 2",
            )
            .unwrap();
        let release = release_in(other, Duration::from_millis(200));
        let ledger = Arc::new(Ledger::at(db));
        one(&ledger, "/r", outcome(Status::Ok)).await;
        assert_eq!(all(&ledger, "/r").len(), 2);
        release.join().unwrap();
    }

    /// The lock file of `ledger`, deleted.
    fn lose_lock(ledger: &Ledger, db: &Path) -> PathBuf {
        let instance = ledger.lock().instance.as_ref().unwrap().0.clone();
        let lock = lock_path(db, &instance);
        std::fs::remove_file(&lock).unwrap();
        lock
    }

    #[tokio::test]
    async fn a_leftover_new_lock_file_is_replaced() {
        let (_dir, db) = temp();
        let ledger = Arc::new(Ledger::at(db.clone()));
        one(&ledger, "/r", outcome(Status::Ok)).await;
        let lock = lose_lock(&ledger, &db);
        std::fs::write(lock.with_extension("new"), "").unwrap();
        assert!(ledger.begin(new_run("/r")).await.is_some());
        assert!(lock.exists() && !lock.with_extension("new").exists());
    }

    /// No row goes in under an instance whose lock file can't be made
    /// again: another ledger would end it.
    #[tokio::test]
    async fn a_run_is_not_recorded_without_the_lock_file() {
        let (_dir, db) = temp();
        let ledger = Arc::new(Ledger::at(db.clone()));
        one(&ledger, "/r", outcome(Status::Ok)).await;
        let lock = lose_lock(&ledger, &db);
        // In the way of the new file, and not removed as a stale one.
        std::fs::create_dir(lock.with_extension("new")).unwrap();
        assert!(ledger.begin(new_run("/r")).await.is_none());
        assert_eq!(all(&ledger, "/r").len(), 1);
        std::fs::remove_dir(lock.with_extension("new")).unwrap();
        assert!(ledger.begin(new_run("/r")).await.is_some());
    }

    /// A root mounted at `mount`, with file ids in memory.
    fn mounted(key: &str, mount: &str) -> Root {
        Root {
            key: key.to_string(),
            mount: mount.to_string(),
            ids: Arc::new(FileIds::in_memory()),
        }
    }

    fn any(limit: usize) -> Filter {
        Filter {
            limit,
            ..Default::default()
        }
    }

    /// A run a notebook asked for, `v.ipynb` in the root `caller_root`.
    async fn asked_by(ledger: &Arc<Ledger>, root: &str, caller_root: &str) -> String {
        let mut run = new_run(root);
        run.caller = "notebook";
        run.caller_name = Some("v.ipynb".into());
        run.caller_root = Some(caller_root.into());
        let record = ledger.begin(run).await.expect("recorded");
        record.id().to_string()
    }

    /// A version 1 row holds the recording server's API path for the calling
    /// notebook: a reader that decides by paths isn't given it.
    #[tokio::test]
    async fn a_callers_name_with_no_root_is_given_only_as_stored() {
        let (_dir, db) = temp();
        let ledger = Arc::new(Ledger::at(db.clone()));
        let id = asked_by(&ledger, "/r", "/r").await;
        Connection::open(&db)
            .unwrap()
            .execute("UPDATE runs SET caller_root = NULL", [])
            .unwrap();
        let roots = [mounted("/r", "Work")];
        let stored = ledger.get(&roots, &id).unwrap().unwrap();
        assert_eq!(stored["caller"]["name"], "v.ipynb");
        let mut keep = |_: &Subject| true;
        let kept = ledger.get_kept(&roots, &id, &mut keep).unwrap().unwrap();
        assert_eq!(kept["caller"], json!({"kind": "notebook"}));
        let listed = ledger.list(&roots, &any(10), Some(&mut keep)).unwrap();
        assert_eq!(listed.runs[0]["caller"], json!({"kind": "notebook"}));
    }

    /// A renamed folder takes the root a caller was named under too.
    #[tokio::test]
    async fn a_renamed_folder_takes_the_callers_root() {
        let (_dir, db) = temp();
        let ledger = Arc::new(Ledger::at(db));
        let id = asked_by(&ledger, "/r", "/t/proj").await;
        moved(&ledger, "/t/proj", "/t/new");
        let run = ledger.get(&roots(&["/r", "/t/new"]), &id).unwrap().unwrap();
        assert_eq!(run["caller"]["name"], "v.ipynb");
    }

    /// A link that led out of the root stays so in a mount: it isn't made a
    /// path of the mount, which a grant of the mount would cover.
    #[tokio::test]
    async fn outside_the_root_stays_outside_in_a_mount() {
        let (_dir, db) = temp();
        let ledger = Arc::new(Ledger::at(db));
        let mut run = new_run("/r");
        run.leads_to = Some(OUTSIDE_ROOT.into());
        ledger.begin(run).await.unwrap();
        let mut asked = Vec::new();
        ledger
            .list(
                &[mounted("/r", "Work")],
                &any(10),
                Some(&mut |s: &Subject| {
                    asked.push(s.leads_to.map(str::to_string));
                    true
                }),
            )
            .unwrap();
        assert_eq!(asked, [None, Some(OUTSIDE_ROOT.to_string())]);
    }

    /// Rows past one batch are read on, in order, and `next` continues.
    #[tokio::test]
    async fn a_page_reads_on_over_the_batches() {
        let (_dir, db) = temp();
        let ledger = Arc::new(Ledger::at(db));
        let mut ids = Vec::new();
        for n in 0..130 {
            let mut run = new_run("/r");
            run.file_id = if n % 60 == 1 { "seen" } else { "other" }.into();
            ids.push(ledger.begin(run).await.unwrap().id().to_string());
        }
        let roots = roots(&["/r"]);
        let mut calls = 0;
        let mut keep = |_: &Subject| {
            // Every 60th row from the second oldest: 121, 61 and 1.
            calls += 1;
            (131 - calls) % 60 == 2
        };
        let page = ledger.list(&roots, &any(2), Some(&mut keep)).unwrap();
        let got: Vec<&str> = page
            .runs
            .iter()
            .map(|r| r["id"].as_str().unwrap())
            .collect();
        assert_eq!(got, [&ids[121], &ids[61]]);
        let filter = Filter {
            before: page.next.map(|c| c.parse().unwrap()),
            ..any(2)
        };
        let mut all = |_: &Subject| true;
        let rest = ledger.list(&roots, &filter, Some(&mut all)).unwrap();
        assert_eq!(rest.runs[0]["id"], ids[60].as_str());
    }

    /// While `keep` decides, nothing of the database is held: another run
    /// begins, in this ledger and in another on the same database.
    #[tokio::test(flavor = "multi_thread")]
    async fn a_slow_keep_holds_up_no_run() {
        use std::sync::mpsc;
        for by_id in [false, true] {
            let (_dir, db) = temp();
            let ledger = Arc::new(Ledger::at(db.clone()));
            let second = Arc::new(Ledger::at(db));
            let id = one(&ledger, "/r", outcome(Status::Ok)).await;
            let (entered, is_in) = mpsc::channel();
            let (release, released) = mpsc::channel::<()>();
            let reader = ledger.clone();
            let query = std::thread::spawn(move || {
                let mut first = true;
                let mut keep = |_: &Subject| {
                    if std::mem::take(&mut first) {
                        entered.send(()).unwrap();
                        // Times out only when a `begin` waits for this.
                        released.recv_timeout(Duration::from_secs(10)).is_ok()
                    } else {
                        true
                    }
                };
                let roots = roots(&["/r"]);
                if by_id {
                    reader.get_kept(&roots, &id, &mut keep).unwrap().is_some()
                } else {
                    let page = reader.list(&roots, &any(10), Some(&mut keep)).unwrap();
                    !page.runs.is_empty()
                }
            });
            is_in.recv().unwrap();
            for ledger in [&ledger, &second] {
                let begun = ledger.begin(new_run("/r")).await;
                assert!(begun.is_some(), "by_id {by_id}");
            }
            release.send(()).unwrap();
            assert!(query.join().unwrap(), "keep waited out, by_id {by_id}");
        }
    }

    /// A row that leaves the status asked for, between the batch and the
    /// read of its record, is left out.
    #[tokio::test]
    async fn a_row_whose_status_changes_during_a_read_is_left_out() {
        let (_dir, db) = temp();
        let ledger = Arc::new(Ledger::at(db.clone()));
        one(&ledger, "/r", outcome(Status::Ok)).await;
        let other = Connection::open(&db).unwrap();
        let mut keep = |_: &Subject| {
            other
                .execute("UPDATE runs SET status = 'error'", [])
                .unwrap();
            true
        };
        let filter = Filter {
            status: Some("ok".into()),
            ..any(10)
        };
        let page = ledger
            .list(&roots(&["/r"]), &filter, Some(&mut keep))
            .unwrap();
        assert_eq!(page.runs, Vec::<Value>::new());
    }

    /// A root with no directory has no file to look at: its paths are not
    /// taken as ones in the working directory.
    #[tokio::test]
    async fn a_root_with_no_directory_has_no_file_to_look_at() {
        let (_dir, db) = temp();
        let ledger = Arc::new(Ledger::at(db));
        let ids = Arc::new(FileIds::in_memory());
        let file_id = ids.index("a.ipynb").0;
        let mut run = new_run("");
        run.file_id = file_id;
        ledger.begin(run).await.unwrap();
        let root = Root {
            key: String::new(),
            mount: String::new(),
            ids,
        };
        let mut asked = Vec::new();
        let mut keep = |s: &Subject| {
            asked.push((s.path.map(str::to_string), s.file.map(Path::to_path_buf)));
            true
        };
        ledger.list(&[root], &any(10), Some(&mut keep)).unwrap();
        assert_eq!(asked, [(Some("a.ipynb".to_string()), None)]);
    }

    /// A row deleted between the reads of one query is left out, not an
    /// error: at either of the times `keep` is asked.
    #[tokio::test]
    async fn a_row_deleted_during_a_read_is_left_out() {
        for at in [1, 2] {
            let (_dir, db) = temp();
            let ledger = Arc::new(Ledger::at(db.clone()));
            let kept = one(&ledger, "/r", outcome(Status::Ok)).await;
            let mut run = new_run("/r");
            run.leads_to = Some("b.ipynb".into());
            let gone = ledger.begin(run).await.unwrap().id().to_string();
            let roots = roots(&["/r"]);
            let other = Connection::open(&db).unwrap();
            let delete_at = |calls: &mut i32| {
                *calls += 1;
                if *calls == at {
                    other
                        .execute("DELETE FROM runs WHERE id = ?1", [&gone])
                        .unwrap();
                }
            };
            let mut calls = 0;
            let mut keep = |_: &Subject| {
                delete_at(&mut calls);
                true
            };
            // The newest, `gone`, is asked about first; then `kept`; then
            // where `gone` led.
            let got = if at == 1 {
                ledger.get_kept(&roots, &gone, &mut keep).unwrap()
            } else {
                let page = ledger.list(&roots, &any(10), Some(&mut keep)).unwrap();
                let ids: Vec<&str> = page
                    .runs
                    .iter()
                    .map(|r| r["id"].as_str().unwrap())
                    .collect();
                assert_eq!(ids, [&kept]);
                None
            };
            assert!(got.is_none(), "{got:?}");
        }
    }

    /// A failed file id lookup is the query's error, not the ledger's: its
    /// connection stays.
    #[tokio::test]
    async fn a_failed_file_id_lookup_keeps_the_connection() {
        let (dir, db) = temp();
        let ledger = Arc::new(Ledger::at(db));
        let id = one(&ledger, "/r", outcome(Status::Ok)).await;
        let ids_db = dir.path().join("ids.db");
        let roots = [Root {
            key: "/r".into(),
            mount: String::new(),
            ids: Arc::new(FileIds::open(&ids_db, Path::new("/r"))),
        }];
        Connection::open(&ids_db)
            .unwrap()
            .execute_batch("DROP TABLE file_ids")
            .unwrap();
        // Marks the connection: a temp table goes with it.
        let mark = |sql: &str| {
            ledger
                .with_db(|db, _, _| Ok(db.execute_batch(sql)?))
                .is_ok()
        };
        assert!(mark("CREATE TEMP TABLE mark (x)"));
        let mut keep = |_: &Subject| true;
        for failed in [
            ledger.list(&roots, &any(10), Some(&mut keep)).err(),
            ledger.get_kept(&roots, &id, &mut keep).err(),
        ] {
            assert!(matches!(failed, Some(Error::FileIds(_))), "{failed:?}");
        }
        assert!(mark("SELECT * FROM mark"), "another connection");
    }
}
