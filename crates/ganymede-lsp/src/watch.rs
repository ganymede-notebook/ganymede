//! Files changed on disk by other programs, told to a server that asks to
//! hear of them (#1547).
//!
//! A server registers patterns for `workspace/didChangeWatchedFiles`
//! ([`Registrations`], kept by `router.rs`). While it has a registration,
//! the workspace folders its clients share are watched, and what changes
//! there is collected and told in one notification. Only names are looked
//! at, never what a file holds.
//!
//! Only a folder that is a directory strictly under the server's root is
//! watched, or the root itself unless that is a filesystem or drive root:
//! clients name the folders, so this is checked on canonical paths.
//!
//! macOS and Windows watch each outermost folder with all below it. Linux
//! (inotify) needs a watch for each directory, of which a user has only so
//! many, so the tree is walked and `IGNORED` directories cost nothing.
//!
//! When events are lost (the queue here or the OS's is full, or the watcher
//! fails), the watches are made again and the folders walked for files
//! changed since the queue was last empty. What was deleted meanwhile isn't
//! known.
//!
//! Symlinks aren't followed. On other platforms nothing is watched, and a
//! server isn't told that the client can.

use crate::glob::{split, Glob, Names};
use serde_json::{json, Value};
use std::collections::BTreeMap;

/// Whether this platform can watch.
pub(crate) const SUPPORTED: bool = cfg!(any(
    target_os = "linux",
    target_os = "macos",
    target_os = "windows"
));

/// The notification, and the capability a server registers for it.
pub(crate) const METHOD: &str = "workspace/didChangeWatchedFiles";

/// The most changes in one notification; more go in further ones.
const MAX_CHANGES: usize = 1000;

/// The notifications that tell a server of `changes`, each a `FileEvent`.
pub(crate) fn notifications(changes: &[Value]) -> impl Iterator<Item = String> + '_ {
    changes.chunks(MAX_CHANGES).map(|changes| {
        json!({"jsonrpc": "2.0", "method": METHOD, "params": {"changes": changes}}).to_string()
    })
}

/// The LSP's `FileChangeType`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
// Nothing makes one where nothing is watched.
#[cfg_attr(
    not(any(target_os = "linux", target_os = "macos", target_os = "windows")),
    allow(dead_code)
)]
pub(crate) enum ChangeType {
    Created = 1,
    Changed = 2,
    Deleted = 3,
}

impl ChangeType {
    /// The bit for this type in a watcher's `kind`.
    fn bit(self) -> u64 {
        match self {
            ChangeType::Created => 1,
            ChangeType::Changed => 2,
            ChangeType::Deleted => 4,
        }
    }
}

/// One path that changed.
#[derive(Debug)]
pub(crate) struct Change {
    /// Its URI, under the folder's as a client named it.
    pub uri: String,
    pub kind: ChangeType,
    /// What to tell a watcher that doesn't take `kind`, where it could be
    /// either: a file renamed onto (as many are saved) is `Created` though it
    /// may have been there, and one found after a loss `Changed` though it
    /// may be new.
    pub or: Option<ChangeType>,
    /// Its path from each workspace folder that holds it, `/` between.
    pub relative: Vec<String>,
    /// Its whole path, `/` between, for a server's absolute patterns: as
    /// its folder was named, and canonical.
    pub absolute: Vec<String>,
}

/// What a server has registered for, by registration id.
#[derive(Debug, Default, Clone)]
pub(crate) struct Registrations(BTreeMap<String, Vec<(Glob, u64)>>);

impl Registrations {
    /// Records `registration`, in place of one with its id. A watcher that
    /// can't be read is left out.
    pub(crate) fn register(&mut self, registration: &Value) {
        let Some(id) = registration.get("id").and_then(Value::as_str) else {
            return;
        };
        let watchers = registration
            .get("registerOptions")
            .and_then(|o| o.get("watchers"))
            .and_then(Value::as_array)
            .map(|list| list.iter().filter_map(watcher).collect())
            .unwrap_or_default();
        self.0.insert(id.to_owned(), watchers);
    }

    pub(crate) fn unregister(&mut self, id: &str) {
        self.0.remove(id);
    }

    pub(crate) fn is_empty(&self) -> bool {
        self.0.is_empty()
    }

    /// What to tell of `change`, if any watcher asked: its type, or else
    /// its other one.
    pub(crate) fn tell(&self, change: &Change) -> Option<ChangeType> {
        let paths = |list: &[String]| list.iter().map(|p| split(p)).collect::<Vec<Names>>();
        let (relative, absolute) = (paths(&change.relative), paths(&change.absolute));
        let either = change.kind.bit() | change.or.map_or(0, ChangeType::bit);
        let mut instead = None;
        for (glob, kinds) in self.0.values().flatten() {
            // A server may give a whole path, being told that the client
            // takes no patterns relative to a folder.
            if kinds & either != 0 && glob.matches(&relative, &absolute) {
                if kinds & change.kind.bit() != 0 {
                    return Some(change.kind);
                }
                instead = change.or;
            }
        }
        instead
    }
}

/// A `FileSystemWatcher`: its pattern and the kinds it wants, all three
/// unless it says. A `RelativePattern`, which the server is told not to
/// send, is skipped.
fn watcher(value: &Value) -> Option<(Glob, u64)> {
    let glob = Glob::new(value.get("globPattern")?.as_str()?)?;
    let kind = match value.get("kind") {
        None | Some(Value::Null) => 7,
        Some(kind) => kind.as_u64()?,
    };
    Some((glob, kind))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn many_changes_go_in_several_notifications() {
        assert_eq!(notifications(&[]).count(), 0);
        let changes: Vec<Value> = (0..2001).map(|i| json!(i)).collect();
        let sent: Vec<Value> = notifications(&changes)
            .map(|m| serde_json::from_str(&m).unwrap())
            .collect();
        let sizes: Vec<usize> = sent
            .iter()
            .map(|m| m["params"]["changes"].as_array().unwrap().len())
            .collect();
        assert_eq!(sizes, [1000, 1000, 1]);
        assert_eq!(sent[2]["method"], METHOD);
        assert_eq!(sent[2]["params"]["changes"][0], 2000);
    }

    fn change(kind: ChangeType, relative: &str) -> Change {
        Change {
            uri: String::new(),
            kind,
            or: None,
            relative: vec![relative.into()],
            absolute: vec![format!("/root/{relative}")],
        }
    }

    fn wants(r: &Registrations, change: &Change) -> bool {
        r.tell(change).is_some()
    }

    fn registration(id: &str, watchers: Value) -> Value {
        json!({"id": id, "method": METHOD, "registerOptions": {"watchers": watchers}})
    }

    #[test]
    fn registrations_are_kept_by_id() {
        let mut r = Registrations::default();
        assert!(r.is_empty());
        let py = change(ChangeType::Changed, "a/b.py");
        let toml = change(ChangeType::Changed, "ruff.toml");
        r.register(&registration("1", json!([{"globPattern": "**/*.py"}])));
        r.register(&registration("2", json!([{"globPattern": "**/*.toml"}])));
        assert!(wants(&r, &py) && wants(&r, &toml));
        // The same id again replaces what it asked.
        r.register(&registration("1", json!([{"globPattern": "*.md"}])));
        assert!(!wants(&r, &py));
        r.unregister("2");
        r.unregister("unknown");
        assert!(!wants(&r, &toml) && !r.is_empty());
        r.unregister("1");
        assert!(r.is_empty());
    }

    #[test]
    fn a_watcher_that_cant_be_read_is_skipped() {
        let mut r = Registrations::default();
        r.register(&registration(
            "1",
            json!([
                {"globPattern": {"baseUri": "file:///r", "pattern": "**"}},
                {"globPattern": "{a"},
                {"globPattern": "**", "kind": "all"},
                {},
                7,
                {"globPattern": "x", "kind": null},
            ]),
        ));
        r.register(&json!({"id": "2", "method": METHOD}));
        r.register(&json!({"method": METHOD}));
        assert!(wants(&r, &change(ChangeType::Created, "x")));
        assert!(!wants(&r, &change(ChangeType::Created, "a")));
    }

    #[test]
    fn a_watcher_is_told_the_kinds_it_asked_for() {
        use ChangeType::{Changed, Created, Deleted};
        for (kind, wanted) in [
            (json!(1), [true, false, false]),
            (json!(2), [false, true, false]),
            (json!(4), [false, false, true]),
            (json!(5), [true, false, true]),
            (Value::Null, [true, true, true]),
        ] {
            let mut r = Registrations::default();
            let watchers = json!([{"globPattern": "**", "kind": kind}]);
            r.register(&registration("1", watchers));
            let got = [Created, Changed, Deleted].map(|t| wants(&r, &change(t, "a")));
            assert_eq!(got, wanted, "{kind}");
        }
    }

    /// A change that could be of two types is told as the other to a
    /// watcher that takes only that.
    #[test]
    fn a_change_of_either_type_is_told_as_the_one_taken() {
        use ChangeType::{Changed, Created};
        for (kind, or) in [(Created, Changed), (Changed, Created)] {
            let mut either = change(kind, "a");
            either.or = Some(or);
            for (takes, told) in [(kind.bit(), Some(kind)), (or.bit(), Some(or)), (4, None)] {
                let mut r = Registrations::default();
                let watchers = json!([{"globPattern": "**", "kind": takes}]);
                r.register(&registration("1", watchers));
                assert_eq!(r.tell(&either), told, "{kind:?} {takes}");
            }
            // A watcher of its own type goes first.
            let mut r = Registrations::default();
            r.register(&registration(
                "1",
                json!([{"globPattern": "**", "kind": or.bit()}]),
            ));
            r.register(&registration(
                "2",
                json!([{"globPattern": "a", "kind": kind.bit()}]),
            ));
            assert_eq!(r.tell(&either), Some(kind));
        }
        // With one type, there is no other.
        let mut r = Registrations::default();
        r.register(&registration(
            "1",
            json!([{"globPattern": "**", "kind": 2}]),
        ));
        assert_eq!(r.tell(&change(Created, "a")), None);
    }

    /// A relative pattern is about the path from the folder, an absolute
    /// one about the whole path.
    #[test]
    fn patterns_match_from_the_folder_or_the_whole_path() {
        let mut r = Registrations::default();
        let file = change(ChangeType::Changed, "src/a.rs");
        for (pattern, wanted) in [
            ("src/*.rs", true),
            ("*.rs", false),
            ("root/src/*.rs", false),
            ("**/root/**", false),
            ("/root/src/*.rs", true),
            ("/other/**", false),
        ] {
            r.register(&registration("1", json!([{"globPattern": pattern}])));
            assert_eq!(wants(&r, &file), wanted, "{pattern}");
        }
    }
}

#[cfg(any(target_os = "linux", target_os = "macos", target_os = "windows"))]
pub(crate) use os::Watching;

/// Nothing is watched here.
#[cfg(not(any(target_os = "linux", target_os = "macos", target_os = "windows")))]
pub(crate) struct Watching;

#[cfg(not(any(target_os = "linux", target_os = "macos", target_os = "windows")))]
impl Watching {
    pub(crate) fn start(
        _: std::path::PathBuf,
        _: impl Fn(Vec<Change>) + Send + 'static,
    ) -> Option<Self> {
        None
    }

    pub(crate) fn folders(&self, _: Vec<String>) {}
}

#[cfg(any(target_os = "linux", target_os = "macos", target_os = "windows"))]
mod os {
    use super::{Change, ChangeType};
    use notify::event::{ModifyKind, RemoveKind, RenameMode};
    use notify::{EventKind, RecursiveMode};
    use std::collections::BTreeMap;
    use std::path::{Component, Path, PathBuf};
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
    use std::sync::mpsc::{self, RecvTimeoutError, TryRecvError, TrySendError};
    use std::sync::{Arc, Mutex};
    use std::time::{Duration, Instant, SystemTime};

    /// Directories that tools generate, whatever the language, too large or
    /// too busy to watch: nothing below one is told. A workspace folder so
    /// named is watched all the same.
    const IGNORED: &[&str] = &[
        ".git",
        ".hg",
        ".svn",
        "node_modules",
        ".venv",
        "venv",
        "__pycache__",
        ".mypy_cache",
        ".ruff_cache",
        ".pytest_cache",
        ".ipynb_checkpoints",
        ".virtual_documents",
        "target",
        "dist",
        "build",
    ];

    /// The most directories watched for one server: one each on Linux, one a
    /// folder elsewhere.
    const MAX_DIRS: usize = 5000;

    /// How often a folder that isn't there, or lost its watch, is looked for.
    const RETRY: Duration = Duration::from_secs(2);

    /// Changes are collected until this long passes without one,
    const QUIET: Duration = Duration::from_millis(100);
    /// and this long at most.
    const LONGEST: Duration = Duration::from_secs(1);

    /// Whether the OS watches a directory with all below it.
    const RECURSIVE: bool = !cfg!(target_os = "linux");

    /// The most events waiting for the thread; more are lost, as when the
    /// OS's own queue overflows.
    const QUEUE: usize = 16384;

    /// How far before the queue was last empty a file's time may be and the
    /// file still count as changed since: file systems' clocks are coarse,
    /// and an event takes a while to arrive.
    const SLACK: Duration = Duration::from_secs(2);

    /// What the thread is woken by: an event, or `None` for a look at
    /// [`Shared`].
    type Message = Option<notify::Result<notify::Event>>;

    /// What the thread is told. Not by the channel, which may be full: the
    /// sender holds the relay's lock, and the OS watcher's thread must go on
    /// while this one waits for it to add a watch, so neither may block.
    struct Shared {
        folders: Mutex<Option<Vec<String>>>,
        stop: AtomicBool,
        /// The events in the channel.
        queued: AtomicUsize,
        loss: Mutex<Loss>,
        /// How often the thread has gone round.
        #[cfg(test)]
        passes: AtomicUsize,
    }

    struct Loss {
        /// Whether events were lost, and nothing has made up for it yet.
        pending: bool,
        /// When the channel was last found empty with none lost: what is
        /// lost changed after this.
        since: SystemTime,
    }

    impl Default for Shared {
        fn default() -> Self {
            Shared {
                folders: Mutex::default(),
                stop: AtomicBool::new(false),
                queued: AtomicUsize::new(0),
                loss: Mutex::new(Loss {
                    pending: false,
                    since: SystemTime::now(),
                }),
                #[cfg(test)]
                passes: AtomicUsize::new(0),
            }
        }
    }

    /// What the OS watcher calls with each event.
    type Handler = Box<dyn FnMut(notify::Result<notify::Event>) + Send>;
    type Watcher = Box<dyn notify::Watcher + Send>;

    /// The platform's watcher, which doesn't say when a file is opened or
    /// closed: a server reading a project would fill the queue with that.
    fn os_watcher(handler: Handler) -> notify::Result<Watcher> {
        let config = notify::Config::default()
            .with_follow_symlinks(false)
            .with_event_kinds(notify::EventKindMask::CORE);
        let watcher = <notify::RecommendedWatcher as notify::Watcher>::new(handler, config)?;
        Ok(Box::new(watcher))
    }

    fn handler(events: mpsc::SyncSender<Message>, shared: Arc<Shared>) -> Handler {
        Box::new(move |event| {
            let found = shared.queued.fetch_add(1, Ordering::SeqCst);
            {
                let mut loss = shared.loss.lock().unwrap();
                // The watcher failed, or the OS's own queue overflowed.
                loss.pending |= !matches!(&event, Ok(e) if !e.need_rescan());
                if found == 0 && !loss.pending {
                    loss.since = SystemTime::now();
                }
            }
            // Disconnected when the thread has ended.
            if let Err(e) = events.try_send(Some(event)) {
                shared.queued.fetch_sub(1, Ordering::SeqCst);
                if matches!(e, TrySendError::Full(_)) {
                    shared.loss.lock().unwrap().pending = true;
                }
            }
        })
    }

    /// One server's watches, on a thread of their own, since walking and
    /// looking at files block. Dropping it ends them.
    pub(crate) struct Watching {
        tx: mpsc::SyncSender<Message>,
        shared: Arc<Shared>,
    }

    impl Watching {
        /// Watches nothing until told the folders. `root_dir` is the
        /// server's; `deliver` gets what changed. `None` when there is no
        /// watcher to be had.
        pub(crate) fn start(
            root_dir: PathBuf,
            deliver: impl Fn(Vec<Change>) + Send + 'static,
        ) -> Option<Self> {
            Self::start_with(root_dir, deliver, os_watcher, RETRY)
        }

        fn start_with(
            root_dir: PathBuf,
            deliver: impl Fn(Vec<Change>) + Send + 'static,
            make: impl FnOnce(Handler) -> notify::Result<Watcher>,
            retry: Duration,
        ) -> Option<Self> {
            let (tx, rx) = mpsc::sync_channel(QUEUE);
            let shared = Arc::new(Shared::default());
            let watcher = match make(handler(tx.clone(), shared.clone())) {
                Ok(watcher) => watcher,
                Err(e) => {
                    tracing::info!("no file watcher for a language server: {e}");
                    return None;
                }
            };
            let mut worker = Worker::new(root_dir, watcher, shared.clone(), MAX_DIRS);
            worker.retry = retry;
            let thread = std::thread::Builder::new()
                .name("lsp file watch".into())
                .spawn(move || worker.run(&rx, &deliver));
            match thread {
                Ok(_) => Some(Watching { tx, shared }),
                Err(e) => {
                    tracing::info!("no file watcher for a language server: {e}");
                    None
                }
            }
        }

        /// The workspace folders, by URI, in place of those told before.
        pub(crate) fn folders(&self, uris: Vec<String>) {
            *self.shared.folders.lock().unwrap() = Some(uris);
            self.wake();
        }

        fn wake(&self) {
            // A full queue wakes the thread by itself.
            if let Err(TrySendError::Disconnected(_)) = self.tx.try_send(None) {
                tracing::debug!("the file watcher is gone");
            }
        }

        /// Something to see the thread and the watcher end by.
        #[cfg(all(test, unix))]
        pub(crate) fn alive(&self) -> impl Fn() -> bool {
            let shared = Arc::downgrade(&self.shared);
            move || shared.strong_count() > 0
        }
    }

    impl Drop for Watching {
        fn drop(&mut self) {
            self.shared.stop.store(true, Ordering::Relaxed);
            self.wake();
        }
    }

    /// A workspace folder: the path its URI names, and the canonical one.
    struct Folder {
        named: PathBuf,
        real: PathBuf,
    }

    type Identity = (u64, u64);

    /// Which directory is at `path`, to tell one made anew from the one
    /// watched; only whether there is one, where that can't be told.
    fn identity(path: &Path) -> Option<Identity> {
        let found = std::fs::metadata(path).ok()?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            Some((found.dev(), found.ino()))
        }
        #[cfg(not(unix))]
        {
            let _ = found;
            Some((0, 0))
        }
    }

    /// What a walk notes of the files it finds.
    #[derive(Clone, Copy)]
    enum Walk {
        /// Nothing: it only watches.
        Watch,
        /// Each as new.
        New,
        /// Those changed since then.
        Since(SystemTime),
    }

    /// How a path in [`Worker::pending`] was first seen.
    #[derive(Debug, Clone, Copy)]
    struct Seen {
        new: bool,
        /// See [`Change::or`].
        or: Option<ChangeType>,
    }

    struct Worker {
        root_dir: PathBuf,
        watcher: Watcher,
        /// [`RECURSIVE`], but for tests.
        recursive: bool,
        folders: Vec<Folder>,
        /// The paths of folders that weren't there when told, or may not be
        /// watched, to try again.
        missing: Vec<PathBuf>,
        /// Whether one of them wasn't there when last tried.
        absent: bool,
        /// [`RETRY`], but for tests.
        retry: Duration,
        /// The directories with a watch of their own, and which each was.
        watched: BTreeMap<PathBuf, Option<Identity>>,
        max: usize,
        /// Whether the limit was reached, and logged.
        full: bool,
        /// Whether a watch went while the limit was reached, so that what
        /// was left out may now fit.
        rewalk: bool,
        /// The paths that changed.
        pending: BTreeMap<PathBuf, Seen>,
        /// When the first and the last of them came.
        since: Option<(Instant, Instant)>,
        shared: Arc<Shared>,
    }

    impl Worker {
        fn new(root_dir: PathBuf, watcher: Watcher, shared: Arc<Shared>, max: usize) -> Self {
            Worker {
                root_dir,
                watcher,
                recursive: RECURSIVE,
                folders: Vec::new(),
                missing: Vec::new(),
                absent: false,
                retry: RETRY,
                watched: BTreeMap::new(),
                max,
                full: false,
                rewalk: false,
                pending: BTreeMap::new(),
                since: None,
                shared,
            }
        }

        fn stopped(&self) -> bool {
            self.shared.stop.load(Ordering::Relaxed)
        }

        fn run(&mut self, rx: &mpsc::Receiver<Message>, deliver: &dyn Fn(Vec<Change>)) {
            // When to look for a lost folder again.
            let mut again = None;
            while !self.stopped() {
                #[cfg(test)]
                self.shared.passes.fetch_add(1, Ordering::SeqCst);
                let folders = self.shared.folders.lock().unwrap().take();
                if let Some(uris) = folders {
                    self.set_folders(&uris);
                }
                let due = self
                    .since
                    .map(|(first, last)| (last + QUIET).min(first + LONGEST));
                if due.is_some_and(|due| due <= Instant::now()) {
                    let changes = self.flush();
                    if !changes.is_empty() {
                        deliver(changes);
                    }
                    continue;
                }
                if !self.lost() {
                    again = None;
                } else if *again.get_or_insert_with(|| Instant::now() + self.retry)
                    <= Instant::now()
                {
                    again = None;
                    self.restore();
                    continue;
                }
                let message = match rx.try_recv() {
                    Ok(message) => message,
                    Err(TryRecvError::Disconnected) => return,
                    // What is left to do waits for the queue to empty, so a
                    // burst costs one walk.
                    Err(TryRecvError::Empty) => {
                        let lost = self.shared.loss.lock().unwrap().pending;
                        if lost {
                            self.rescan();
                            continue;
                        }
                        if std::mem::take(&mut self.rewalk) {
                            self.cover(Walk::Watch);
                            continue;
                        }
                        let received = match due.into_iter().chain(again).min() {
                            None => rx.recv().map_err(|_| RecvTimeoutError::Disconnected),
                            Some(due) => {
                                rx.recv_timeout(due.saturating_duration_since(Instant::now()))
                            }
                        };
                        match received {
                            Ok(message) => message,
                            Err(RecvTimeoutError::Timeout) => continue,
                            Err(RecvTimeoutError::Disconnected) => return,
                        }
                    }
                };
                if let Some(event) = message {
                    self.shared.queued.fetch_sub(1, Ordering::SeqCst);
                    match event {
                        Ok(event) => self.event(event),
                        Err(e) => tracing::debug!("file watcher: {e}"),
                    }
                }
            }
        }

        /// Watches what `uris` allow, keeping the watches that still hold.
        fn set_folders(&mut self, uris: &[String]) {
            let had = self.reals();
            self.folders.clear();
            self.missing.clear();
            self.absent = false;
            if let Ok(root) = self.root_dir.canonicalize() {
                for named in uris.iter().filter_map(|u| folder_path(u, &root)) {
                    self.add(&root, named);
                }
            }
            let reals = self.reals();
            let inside = |path: &Path| reals.iter().any(|f| below(f, path, true).is_some());
            let unwanted: Vec<PathBuf> = self
                .watched
                .keys()
                .filter(|dir| {
                    if self.recursive {
                        !reals.contains(dir) || inside(dir)
                    } else {
                        !reals.contains(dir) && !inside(dir)
                    }
                })
                .cloned()
                .collect();
            let changed = !unwanted.is_empty() || reals.iter().any(|f| !had.contains(f));
            for dir in unwanted {
                self.unwatch(&dir);
            }
            // At the limit, what was left out may fit now.
            if changed && std::mem::take(&mut self.full) {
                self.cover(Walk::Watch);
                return;
            }
            for real in &reals {
                if !self.recursive {
                    if !self.watched.contains_key(real) {
                        self.walk(real.clone(), Walk::Watch);
                    }
                } else if !inside(real) {
                    self.watch(real);
                }
            }
        }

        /// Takes the folder at `named`, or keeps the path to try again.
        fn add(&mut self, root: &Path, named: PathBuf) {
            let there = named.canonicalize().ok().filter(|real| real.is_dir());
            self.absent |= there.is_none();
            match there {
                Some(real) if admits(root, &real) => self.folders.push(Folder { named, real }),
                _ => self.missing.push(named),
            }
        }

        /// Whether a folder isn't there, or lost its watch, so that only
        /// looking again will find it; not one the limit left out.
        fn lost(&self) -> bool {
            self.absent
                || (!self.full
                    && self
                        .folders
                        .iter()
                        .any(|f| !self.watched.contains_key(&f.real) && !self.covered(&f.real)))
        }

        fn reals(&self) -> Vec<PathBuf> {
            self.folders.iter().map(|f| f.real.clone()).collect()
        }

        /// Whether another folder's watch, where one takes all below it,
        /// covers `real`: one inside another is watched with it, unless the
        /// other passes it over.
        fn covered(&self, real: &Path) -> bool {
            self.recursive
                && self
                    .folders
                    .iter()
                    .any(|f| below(&f.real, real, true).is_some())
        }

        /// Watches all the folders, walking each anew.
        fn cover(&mut self, how: Walk) {
            for real in self.reals() {
                if self.covered(&real) || (self.recursive && !self.watch(&real)) {
                    continue;
                }
                if !self.recursive || !matches!(how, Walk::Watch) {
                    self.walk(real, how);
                }
            }
        }

        /// Watches `dir`, unless it is watched already or the limit is
        /// reached. Whether it is watched.
        fn watch(&mut self, dir: &Path) -> bool {
            if self.watched.contains_key(dir) {
                return true;
            }
            if self.watched.len() >= self.max {
                self.full_up(&format!("{} directories", self.max));
                return false;
            }
            let mode = if self.recursive {
                RecursiveMode::Recursive
            } else {
                RecursiveMode::NonRecursive
            };
            match self.watcher.watch(dir, mode) {
                Ok(()) => {
                    self.watched.insert(dir.to_owned(), identity(dir));
                    true
                }
                Err(e) if matches!(e.kind, notify::ErrorKind::MaxFilesWatch) => {
                    self.full_up("the system's limit");
                    false
                }
                Err(e) => {
                    tracing::debug!("not watching {}: {e}", dir.display());
                    false
                }
            }
        }

        fn full_up(&mut self, limit: &str) {
            if !self.full {
                self.full = true;
                tracing::info!(
                    "watching no more for a language server, at {limit}: \
                     it won't hear of changes in the rest"
                );
            }
        }

        fn unwatch(&mut self, dir: &Path) {
            self.watched.remove(dir);
            // The OS may have dropped it already, with the directory.
            if let Err(e) = self.watcher.unwatch(dir) {
                tracing::trace!("unwatching {}: {e}", dir.display());
            }
        }

        /// Drops the watches on `dir` and below it, gone or renamed away.
        fn forget(&mut self, dir: &Path) {
            let gone: Vec<PathBuf> = self
                .watched
                .range(dir.to_owned()..)
                .map(|(watched, _)| watched)
                .take_while(|watched| watched.starts_with(dir))
                .cloned()
                .collect();
            self.rewalk |= self.full && !gone.is_empty();
            if self.rewalk {
                self.full = false;
            }
            for dir in gone {
                self.unwatch(&dir);
            }
        }

        /// Walks `top` and what is below it, but for what is ignored:
        /// watching each directory where the OS doesn't itself, and noting
        /// files as `how` says.
        fn walk(&mut self, top: PathBuf, how: Walk) {
            // Each with whether all its files are to be noted.
            let mut dirs = vec![(top.clone(), false)];
            while let Some((dir, all)) = dirs.pop() {
                if self.stopped() {
                    return;
                }
                // Before reading it, so nothing made meanwhile is missed.
                if !self.recursive && !self.watch(&dir) {
                    continue;
                }
                // A directory moved here keeps the times of what is in it,
                // but on Unix its own name's is new.
                let moved = matches!(how, Walk::Since(then) if cfg!(unix)
                    && std::fs::symlink_metadata(&dir).is_ok_and(|m| changed_since(&m, then)));
                // All below it too, but not below the folder itself, whose
                // time any file made in it changes.
                let below = all || (moved && dir != top);
                let Ok(entries) = std::fs::read_dir(&dir) else {
                    continue;
                };
                for entry in entries.flatten() {
                    let Ok(kind) = entry.file_type() else {
                        continue;
                    };
                    if kind.is_dir() {
                        if !ignored(&entry.file_name()) {
                            if matches!(how, Walk::New) {
                                self.note(entry.path(), NEW, true);
                            }
                            dirs.push((entry.path(), below));
                        }
                        continue;
                    }
                    match how {
                        Walk::Watch => {}
                        Walk::New => self.note(entry.path(), NEW, false),
                        Walk::Since(then) => {
                            if all
                                || moved
                                || entry.metadata().is_ok_and(|m| changed_since(&m, then))
                            {
                                self.note(entry.path(), FOUND, false);
                            }
                        }
                    }
                }
            }
        }

        /// Whether a workspace folder holds `path` and doesn't pass it over.
        fn holds(&self, path: &Path, is_dir: bool) -> bool {
            self.folders
                .iter()
                .any(|f| below(&f.real, path, is_dir).is_some())
        }

        /// Records a change of `path`, to be told shortly.
        fn note(&mut self, path: PathBuf, seen: Seen, is_dir: bool) {
            if !self.holds(&path, is_dir) {
                return;
            }
            let first = self.pending.entry(path).or_insert(seen);
            // A rename onto it says more than what came before.
            if seen.new && seen.or.is_some() {
                *first = seen;
            }
            let now = Instant::now();
            self.since = Some((self.since.map_or(now, |(first, _)| first), now));
        }

        fn event(&mut self, event: notify::Event) {
            // Reading a file, or a change of its times or mode alone,
            // changes nothing a server reads. `Both` says again what `From`
            // and `To` did.
            if matches!(
                event.kind,
                EventKind::Access(_)
                    | EventKind::Modify(
                        ModifyKind::Metadata(_) | ModifyKind::Name(RenameMode::Both)
                    )
            ) {
                return;
            }
            let (gone, seen) = match event.kind {
                EventKind::Remove(_) | EventKind::Modify(ModifyKind::Name(RenameMode::From)) => {
                    (true, THERE)
                }
                EventKind::Create(_) => (false, NEW),
                // macOS names neither end of a rename: whether the path is
                // there says which it is.
                EventKind::Modify(ModifyKind::Name(_)) => (false, RENAMED),
                _ => (false, THERE),
            };
            for path in event.paths {
                let found = std::fs::symlink_metadata(&path);
                let missing = matches!(&found, Err(e) if e.kind() == std::io::ErrorKind::NotFound);
                let dir = found.is_ok_and(|m| m.is_dir());
                let is_dir = dir || matches!(event.kind, EventKind::Remove(RemoveKind::Folder));
                // A directory gone loses its watch, so that it can have one
                // again; so does one replaced, where each has its own.
                if gone || missing || (!self.recursive && seen.new && dir) {
                    self.forget(&path);
                }
                let made = seen.new && dir && self.holds(&path, true);
                self.note(path.clone(), seen, is_dir);
                // One made or moved in may hold files already, which no
                // event names.
                if made {
                    self.walk(path, Walk::New);
                }
            }
        }

        /// Events were lost: makes the watches again, directories made
        /// meanwhile included, and notes the files changed since the queue
        /// was last empty. What was deleted isn't known.
        fn rescan(&mut self) {
            tracing::info!(
                "file events for a language server were lost: looking for changed files"
            );
            let since = {
                let mut loss = self.shared.loss.lock().unwrap();
                loss.pending = false;
                std::mem::replace(&mut loss.since, SystemTime::now())
            };
            for dir in std::mem::take(&mut self.watched).into_keys() {
                self.unwatch(&dir);
            }
            self.cover(Walk::Since(since - SLACK));
        }

        /// Watches again a folder that lost its watch, or wasn't there, and
        /// is there now.
        fn restore(&mut self) {
            // A walk to come takes in what the limit left out, without
            // telling it all as new.
            if self.rewalk {
                return;
            }
            if let Ok(root) = self.root_dir.canonicalize() {
                self.absent = false;
                for named in std::mem::take(&mut self.missing) {
                    self.add(&root, named);
                }
            }
            for real in self.reals() {
                // Deleted while something holds it open, a directory keeps
                // its watch, and no event says it is gone.
                if self
                    .watched
                    .get(&real)
                    .is_some_and(|was| *was != identity(&real))
                {
                    self.forget(&real);
                }
                if self.watched.contains_key(&real)
                    || self.covered(&real)
                    // It must still be itself, not now a link out.
                    || !real.canonicalize().is_ok_and(|now| now == real && now.is_dir())
                {
                    continue;
                }
                if !self.recursive || self.watch(&real) {
                    self.walk(real, Walk::New);
                }
            }
        }

        /// The changes collected, each as what became of its path.
        fn flush(&mut self) -> Vec<Change> {
            self.restore();
            self.since = None;
            std::mem::take(&mut self.pending)
                .into_iter()
                .filter_map(|(path, seen)| {
                    let (kind, is_dir) = match std::fs::symlink_metadata(&path) {
                        Err(e)
                            if matches!(
                                e.kind(),
                                std::io::ErrorKind::NotFound | std::io::ErrorKind::NotADirectory
                            ) =>
                        {
                            (ChangeType::Deleted, false)
                        }
                        // A directory's own change says nothing its files'
                        // don't.
                        Ok(m) if m.is_dir() && !seen.new => return None,
                        m => {
                            let kind = if seen.new {
                                ChangeType::Created
                            } else {
                                ChangeType::Changed
                            };
                            (kind, m.is_ok_and(|m| m.is_dir()))
                        }
                    };
                    let mut change = self.change(&path, kind, is_dir)?;
                    if kind != ChangeType::Deleted {
                        change.or = seen.or;
                    }
                    Some(change)
                })
                .collect()
        }

        fn change(&self, path: &Path, kind: ChangeType, is_dir: bool) -> Option<Change> {
            let held: Vec<(&Folder, String)> = self
                .folders
                .iter()
                .filter_map(|f| Some((f, below(&f.real, path, is_dir)?)))
                .collect();
            // Named under the innermost folder.
            let (folder, rest) = held
                .iter()
                .max_by_key(|(f, _)| f.real.components().count())?;
            let named = folder.named.join(rest);
            let mut absolute = vec![slashed(&named), slashed(path)];
            absolute.dedup();
            Some(Change {
                uri: crate::file_uri(&named),
                kind,
                or: None,
                absolute,
                relative: held.into_iter().map(|(_, rest)| rest).collect(),
            })
        }
    }

    const THERE: Seen = Seen {
        new: false,
        or: None,
    };
    const NEW: Seen = Seen {
        new: true,
        or: None,
    };
    const RENAMED: Seen = Seen {
        new: true,
        or: Some(ChangeType::Changed),
    };
    /// Found changed after a loss.
    const FOUND: Seen = Seen {
        new: false,
        or: Some(ChangeType::Created),
    };

    /// `path` with `/` between, and without the `\\?\` that Windows puts
    /// on a canonical one.
    fn slashed(path: &Path) -> String {
        let path = path.to_string_lossy().replace('\\', "/");
        match path.strip_prefix("//?/") {
            Some(rest) => match rest.strip_prefix("UNC/") {
                Some(share) => format!("//{share}"),
                None => rest.to_owned(),
            },
            None => path,
        }
    }

    /// Whether the file's data, or on Unix its name or mode, changed at
    /// `then` or since. A file moved here keeps its old data's time.
    fn changed_since(m: &std::fs::Metadata, then: SystemTime) -> bool {
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            let since = then
                .duration_since(SystemTime::UNIX_EPOCH)
                .unwrap_or_default();
            if (m.ctime(), m.ctime_nsec()) >= (since.as_secs() as i64, since.subsec_nanos().into())
            {
                return true;
            }
        }
        m.modified().is_ok_and(|at| at >= then)
    }

    /// The host and share a Windows network path names, in lower case.
    #[cfg(any(not(unix), test))]
    fn share(path: &str) -> Option<(String, String)> {
        let path = path.replace('\\', "/").to_lowercase();
        let rest = path
            .strip_prefix("//?/unc/")
            .or_else(|| path.strip_prefix("//"))?;
        let mut names = rest.split('/');
        let (host, share) = (names.next()?, names.next()?);
        let named = !host.is_empty() && !matches!(host, "?" | ".") && !share.is_empty();
        named.then(|| (host.into(), share.into()))
    }

    /// Whether Windows may look at `path`: looking at a network path talks
    /// to its host, so only the `root`'s own share is looked at.
    #[cfg(any(not(unix), test))]
    fn on_this_machine_or_share(path: &str, root: &str) -> bool {
        let two = path.as_bytes().get(..2);
        let network = two.is_some_and(|two| two.iter().all(|b| matches!(b, b'/' | b'\\')));
        !network || share(path).is_some_and(|s| share(root) == Some(s))
    }

    /// The path a folder's `file:` URI names.
    fn folder_path(uri: &str, root: &Path) -> Option<PathBuf> {
        let rest = uri.strip_prefix("file://")?;
        let (host, path) = rest.split_at(rest.find('/')?);
        let host = if host.eq_ignore_ascii_case("localhost") {
            ""
        } else {
            host
        };
        let bytes: Vec<u8> = percent_encoding::percent_decode_str(path).collect();
        #[cfg(unix)]
        {
            // No host is this machine's here, whatever the root.
            let _ = root;
            use std::os::unix::ffi::OsStringExt;
            host.is_empty()
                .then(|| PathBuf::from(std::ffi::OsString::from_vec(bytes)))
        }
        #[cfg(not(unix))]
        {
            let path = String::from_utf8(bytes).ok()?;
            let path = if host.is_empty() {
                // `/C:/...` is the drive's path.
                match path.as_bytes() {
                    [b'/', drive, b':', ..] if drive.is_ascii_alphabetic() => path.get(1..)?.into(),
                    _ => path,
                }
            } else {
                format!("//{host}{path}")
            };
            on_this_machine_or_share(&path, &root.to_string_lossy()).then(|| path.into())
        }
    }

    /// Whether the canonical `folder` may be watched under the canonical
    /// `root`: below it, or the root itself when that isn't a whole
    /// filesystem or drive.
    fn admits(root: &Path, folder: &Path) -> bool {
        folder.starts_with(root) && (folder != root || root.parent().is_some())
    }

    fn ignored(name: &std::ffi::OsStr) -> bool {
        IGNORED.iter().any(|ignored| name == *ignored)
    }

    /// `path` from `folder`, `/` between; `None` when it isn't below it, is
    /// in an ignored directory (or is one), or has a name that isn't UTF-8.
    fn below(folder: &Path, path: &Path, is_dir: bool) -> Option<String> {
        let rest = path.strip_prefix(folder).ok()?;
        let mut names = Vec::new();
        for part in rest.components() {
            let Component::Normal(name) = part else {
                return None;
            };
            names.push(name);
        }
        let (last, parents) = names.split_last()?;
        if parents.iter().any(|n| ignored(n)) || (is_dir && ignored(last)) {
            return None;
        }
        let names: Option<Vec<&str>> = names.iter().map(|n| n.to_str()).collect();
        Some(names?.join("/"))
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        fn worker(root: &Path, max: usize) -> (Worker, mpsc::Receiver<Message>) {
            let (tx, rx) = mpsc::sync_channel(QUEUE);
            let shared = Arc::default();
            let shared: Arc<Shared> = shared;
            let watcher = os_watcher(handler(tx, shared.clone())).expect("a watcher");
            let worker = Worker::new(root.into(), watcher, shared, max);
            (worker, rx)
        }

        /// The directories with a watch, from `root`.
        fn watched(w: &Worker, root: &Path) -> Vec<String> {
            w.watched
                .keys()
                .map(|d| {
                    let rest = d.strip_prefix(root).unwrap();
                    rest.to_string_lossy().replace('\\', "/")
                })
                .collect()
        }

        fn make(root: &Path, dirs: &[&str]) {
            for dir in dirs {
                std::fs::create_dir_all(root.join(dir)).unwrap();
            }
        }

        fn path_of(uri: &str) -> Option<PathBuf> {
            folder_path(uri, Path::new("/"))
        }

        #[test]
        fn folder_uris_name_paths() {
            let dir = tempfile::tempdir().unwrap();
            let path = dir.path().join("a b#c%d é");
            assert_eq!(path_of(&crate::file_uri(&path)), Some(path));
            assert_eq!(path_of("untitled:x"), None);
            #[cfg(unix)]
            {
                assert_eq!(path_of("file://localhost/a"), Some("/a".into()));
                assert_eq!(path_of("file://LocalHost/a"), Some("/a".into()));
                assert_eq!(path_of("file://elsewhere/a"), None);
            }
            #[cfg(windows)]
            assert_eq!(path_of("file:///c%3A/a"), Some("c:/a".into()));
        }

        #[test]
        fn a_folder_is_watched_only_under_the_root() {
            let base = if cfg!(windows) { "C:\\" } else { "/" };
            let base = Path::new(base);
            let root = base.join("r").join("p");
            assert!(admits(&root, &root));
            assert!(admits(&root, &root.join("a")));
            assert!(!admits(&root, base));
            assert!(!admits(&root, &base.join("r")));
            assert!(!admits(&root, &base.join("r").join("pa")));
            // A whole filesystem isn't watched, but a folder of it is.
            assert!(!admits(base, base));
            assert!(admits(base, &root));
        }

        #[test]
        fn folders_outside_the_root_are_passed_over() {
            let dir = tempfile::tempdir().unwrap();
            let base = dir.path().canonicalize().unwrap();
            make(&base, &["root/in", "out/deep"]);
            let root = base.join("root");
            std::fs::write(root.join("file"), "").unwrap();
            let (mut w, _rx) = worker(&root, 100);
            let uri = |path: &Path| crate::file_uri(path);
            #[cfg_attr(not(unix), allow(unused_mut))]
            let mut uris = vec![
                uri(&base),
                uri(&base.join("out")),
                uri(&root.join("in/../../out")),
                uri(&root.join("file")),
                uri(&root.join("missing")),
                "file:///".to_string(),
            ];
            #[cfg(unix)]
            {
                std::os::unix::fs::symlink(base.join("out"), root.join("link")).unwrap();
                uris.push(uri(&root.join("link")));
                // Nor is a link followed on the way down.
                std::os::unix::fs::symlink(base.join("out"), root.join("in/link")).unwrap();
            }
            w.set_folders(&uris);
            assert_eq!(watched(&w, &root), Vec::<String>::new());
            w.set_folders(&[uri(&root.join("in"))]);
            assert_eq!(watched(&w, &root), ["in"]);
        }

        #[test]
        fn nested_folders_are_watched_once_and_ignored_ones_not() {
            let dir = tempfile::tempdir().unwrap();
            let root = dir.path().canonicalize().unwrap();
            make(
                &root,
                &["a/b/c", "a/node_modules/x", "a/.git/objects", "a/build/d"],
            );
            let (mut w, _rx) = worker(&root, 100);
            let uri = |path: &str| crate::file_uri(&root.join(path));
            let all = |recursive: &[&str], each: &[&str]| {
                let wanted = if RECURSIVE { recursive } else { each };
                wanted.iter().map(|s| s.to_string()).collect::<Vec<_>>()
            };
            w.set_folders(&[uri("a/b"), uri("a")]);
            assert_eq!(watched(&w, &root), all(&["a"], &["a", "a/b", "a/b/c"]));
            w.set_folders(&[uri("a/b")]);
            assert_eq!(watched(&w, &root), all(&["a/b"], &["a/b", "a/b/c"]));
            // A folder that is itself named as an ignored one.
            w.set_folders(&[uri("a"), uri("a/build")]);
            assert_eq!(
                watched(&w, &root),
                all(
                    &["a", "a/build"],
                    &["a", "a/b", "a/b/c", "a/build", "a/build/d"]
                )
            );
            w.set_folders(&[]);
            assert_eq!(watched(&w, &root), Vec::<String>::new());
        }

        #[cfg(target_os = "linux")]
        #[test]
        fn the_directories_watched_are_limited() {
            let dir = tempfile::tempdir().unwrap();
            let root = dir.path().canonicalize().unwrap();
            make(&root, &["a", "b", "c", "d"]);
            let (mut w, _rx) = worker(&root, 3);
            w.set_folders(&[crate::file_uri(&root)]);
            assert_eq!(w.watched.len(), 3);
            assert!(w.full);
        }

        /// Each path once, as what became of it, from the events in the
        /// order they came.
        #[test]
        fn changes_are_typed_by_what_became_of_the_path() {
            use notify::event::{AccessKind, CreateKind, DataChange, MetadataKind};
            let dir = tempfile::tempdir().unwrap();
            let root = dir.path().canonicalize().unwrap();
            make(&root, &["d", "node_modules"]);
            for name in ["new", "old", "back", "read", "node_modules/x"] {
                std::fs::write(root.join(name), "").unwrap();
            }
            let (mut w, _rx) = worker(&root, 100);
            w.set_folders(&[crate::file_uri(&root)]);
            let data = EventKind::Modify(ModifyKind::Data(DataChange::Any));
            let create = EventKind::Create(CreateKind::File);
            let remove = EventKind::Remove(RemoveKind::File);
            for (kind, name) in [
                (create, "new"),
                (data, "new"),
                (data, "old"),
                (create, "brief"),
                (remove, "brief"),
                (remove, "back"),
                (create, "back"),
                (data, "node_modules/x"),
                (data, "d"),
                (EventKind::Access(AccessKind::Any), "read"),
                (
                    EventKind::Modify(ModifyKind::Metadata(MetadataKind::Any)),
                    "read",
                ),
            ] {
                w.event(notify::Event::new(kind).add_path(root.join(name)));
            }
            let got: Vec<(String, ChangeType)> = w
                .flush()
                .into_iter()
                .map(|c| (c.relative[0].clone(), c.kind))
                .collect();
            let want = [
                // There again when told, and first seen going.
                ("back", ChangeType::Changed),
                ("brief", ChangeType::Deleted),
                ("new", ChangeType::Created),
                ("old", ChangeType::Changed),
            ];
            assert_eq!(got, want.map(|(p, k)| (p.to_string(), k)));
            assert!(w.since.is_none());
        }

        /// What changes in quick succession comes in one delivery.
        #[test]
        fn changes_are_collected_until_quiet() {
            let dir = tempfile::tempdir().unwrap();
            let root = dir.path().canonicalize().unwrap();
            let (tx, rx) = mpsc::sync_channel(100);
            let watching = Watching::start(root.clone(), move |changes| {
                tx.send(changes).unwrap();
            })
            .unwrap();
            watching.folders(vec![crate::file_uri(&root)]);
            // Until the watch is there, a write is missed.
            let deadline = Instant::now() + Duration::from_secs(10);
            loop {
                std::fs::write(root.join("first"), "").unwrap();
                if rx.recv_timeout(Duration::from_millis(500)).is_ok() {
                    break;
                }
                assert!(Instant::now() < deadline, "nothing watched");
            }
            while rx.recv_timeout(Duration::from_millis(500)).is_ok() {}
            for name in ["a", "b", "c"] {
                std::fs::write(root.join(name), "").unwrap();
            }
            let got = rx.recv_timeout(Duration::from_secs(10)).unwrap();
            let names: Vec<&str> = got.iter().map(|c| c.relative[0].as_str()).collect();
            // macOS may split a burst over its own latency.
            if cfg!(target_os = "linux") {
                assert_eq!(names, ["a", "b", "c"]);
            }
            drop(watching);
            // The thread ends, and with it the sender.
            let ended = loop {
                match rx.recv_timeout(Duration::from_secs(10)) {
                    Ok(_) => {}
                    Err(e) => break e,
                }
            };
            assert_eq!(ended, RecvTimeoutError::Disconnected);
        }

        /// A watcher that takes `limit` directories, as inotify at the
        /// user's limit does, and runs `then` at each watch.
        struct Limited {
            watched: Arc<AtomicUsize>,
            limit: Arc<AtomicUsize>,
            then: Box<dyn FnMut() + Send>,
        }

        impl notify::Watcher for Limited {
            fn new<F: notify::EventHandler>(_: F, _: notify::Config) -> notify::Result<Self> {
                Err(notify::Error::generic("not made so"))
            }
            fn watch(&mut self, path: &Path, _: RecursiveMode) -> notify::Result<()> {
                (self.then)();
                if !path.exists() {
                    return Err(notify::Error::new(notify::ErrorKind::PathNotFound));
                }
                if self.watched.load(Ordering::SeqCst) >= self.limit.load(Ordering::SeqCst) {
                    return Err(notify::Error::new(notify::ErrorKind::MaxFilesWatch));
                }
                self.watched.fetch_add(1, Ordering::SeqCst);
                Ok(())
            }
            fn unwatch(&mut self, _: &Path) -> notify::Result<()> {
                self.watched.fetch_sub(1, Ordering::SeqCst);
                Ok(())
            }
            fn kind() -> notify::WatcherKind {
                notify::WatcherKind::NullWatcher
            }
        }

        /// A worker over `root` with a fake watcher, a directory at a time as
        /// on Linux, and the fake's count and limit.
        fn limited(root: &Path, limit: usize) -> (Worker, Arc<AtomicUsize>, Arc<AtomicUsize>) {
            let watched = Arc::<AtomicUsize>::default();
            let limit = Arc::new(AtomicUsize::new(limit));
            let watcher = Limited {
                watched: watched.clone(),
                limit: limit.clone(),
                then: Box::new(|| {}),
            };
            let mut w = Worker::new(root.into(), Box::new(watcher), Arc::default(), 100);
            w.recursive = false;
            (w, watched, limit)
        }

        fn uri(path: &Path) -> String {
            crate::file_uri(path)
        }

        fn temp() -> (tempfile::TempDir, PathBuf) {
            let dir = tempfile::tempdir().unwrap();
            let root = dir.path().canonicalize().unwrap();
            (dir, root)
        }

        fn told(w: &mut Worker) -> Vec<(String, ChangeType)> {
            w.flush()
                .into_iter()
                .map(|c| (c.relative[0].clone(), c.kind))
                .collect()
        }

        fn each(list: &[(&str, ChangeType)]) -> Vec<(String, ChangeType)> {
            list.iter().map(|(p, k)| (p.to_string(), *k)).collect()
        }

        fn event(w: &mut Worker, kind: EventKind, path: PathBuf) {
            w.event(notify::Event::new(kind).add_path(path));
        }

        #[test]
        fn a_watcher_that_cant_be_made_is_none() {
            let failed = Watching::start_with(
                "/".into(),
                |_| {},
                |_| Err(notify::Error::generic("no more instances")),
                RETRY,
            );
            assert!(failed.is_none());
        }

        #[test]
        fn reading_a_file_queues_nothing() {
            let (_dir, root) = temp();
            std::fs::write(root.join("read"), "x").unwrap();
            let (mut w, rx) = worker(&root, 100);
            w.set_folders(&[uri(&root)]);
            std::fs::read(root.join("read")).unwrap();
            std::fs::write(root.join("written"), "x").unwrap();
            let first = rx.recv_timeout(Duration::from_secs(10)).unwrap();
            let paths = first.unwrap().unwrap().paths;
            // macOS may still tell of the file's making.
            if cfg!(target_os = "linux") {
                assert_eq!(paths, [root.join("written")]);
            }
        }

        /// The system's limit ends the watching; once a watch goes, what
        /// was left out is watched.
        #[test]
        fn a_watch_that_goes_at_the_limit_makes_room() {
            let (_dir, root) = temp();
            make(&root, &["a/x", "b/y"]);
            let (mut w, count, _) = limited(&root, 3);
            w.set_folders(&[uri(&root.join("a")), uri(&root.join("b"))]);
            assert!(w.full);
            assert_eq!(watched(&w, &root), ["a", "a/x", "b"]);
            std::fs::remove_dir_all(root.join("a")).unwrap();
            event(
                &mut w,
                EventKind::Remove(RemoveKind::Folder),
                root.join("a"),
            );
            assert!(w.rewalk && !w.full);
            // The thread walks again once it has nothing else to do.
            let (tx, rx) = mpsc::sync_channel(1);
            let shared = w.shared.clone();
            let thread = std::thread::spawn(move || {
                w.run(&rx, &|_| {});
                w
            });
            let deadline = Instant::now() + Duration::from_secs(10);
            while count.load(Ordering::SeqCst) < 2 {
                assert!(Instant::now() < deadline, "not walked again");
                std::thread::yield_now();
            }
            shared.stop.store(true, Ordering::Relaxed);
            tx.send(None).unwrap();
            w = thread.join().unwrap();
            assert_eq!(watched(&w, &root), ["b", "b/y"]);
        }

        /// A folder taken away at the limit makes room for what was left out.
        #[test]
        fn a_folder_taken_away_at_the_limit_makes_room() {
            let (_dir, root) = temp();
            make(&root, &["a/x", "b/y"]);
            let (mut w, _, _) = limited(&root, 3);
            let b = uri(&root.join("b"));
            w.set_folders(&[uri(&root.join("a")), b.clone()]);
            assert_eq!(watched(&w, &root), ["a", "a/x", "b"]);
            w.set_folders(&[b]);
            assert_eq!(watched(&w, &root), ["b", "b/y"]);
            assert!(!w.full);
        }

        /// A folder added at the limit, in place of another or not, has
        /// everything walked again.
        #[test]
        fn a_folder_added_at_the_limit_has_all_walked_again() {
            let (_dir, root) = temp();
            make(&root, &["a/x", "a/y", "b/z"]);
            let (a, b) = (uri(&root.join("a")), uri(&root.join("b")));
            // Swapped in one change.
            let (mut w, _, _) = limited(&root, 2);
            w.set_folders(std::slice::from_ref(&a));
            assert!(w.full);
            w.set_folders(std::slice::from_ref(&b));
            assert_eq!(watched(&w, &root), ["b", "b/z"]);
            assert!(!w.full);

            // Added, the system having room again.
            let (mut w, _, limit) = limited(&root, 2);
            w.set_folders(std::slice::from_ref(&a));
            limit.store(100, Ordering::SeqCst);
            w.set_folders(&[a, b]);
            assert_eq!(watched(&w, &root), ["a", "a/x", "a/y", "b", "b/z"]);
        }

        /// A folder the limit left out isn't told as all new when room is
        /// made: the walk to come takes it in.
        #[test]
        fn a_folder_left_out_at_the_limit_isnt_told_as_new() {
            let (_dir, root) = temp();
            make(&root, &["a", "b", "c"]);
            std::fs::write(root.join("c/f"), "").unwrap();
            let (mut w, _, _) = limited(&root, 2);
            w.set_folders(&["a", "b", "c"].map(|f| uri(&root.join(f))));
            std::fs::remove_dir(root.join("b")).unwrap();
            let remove = EventKind::Remove(RemoveKind::Folder);
            event(&mut w, remove, root.join("b"));
            std::fs::write(root.join("a/g"), "").unwrap();
            event(&mut w, EventKind::Modify(ModifyKind::Any), root.join("a/g"));
            assert_eq!(told(&mut w), each(&[("g", ChangeType::Changed)]));
        }

        /// Making up for a loss reads all of a folder that has one watch,
        /// however many directories; else the watched ones.
        #[test]
        fn the_walk_after_a_loss_is_limited_only_by_the_watches() {
            let (_dir, root) = temp();
            make(&root, &["a/b"]);
            std::fs::write(root.join("a/b/f"), "").unwrap();
            for (recursive, want) in [(true, &[("a/b/f", ChangeType::Changed)][..]), (false, &[])] {
                let (mut w, _, _) = limited(&root, 1);
                w.recursive = recursive;
                w.max = 1;
                w.set_folders(&[uri(&root)]);
                w.rescan();
                assert_eq!(told(&mut w), each(want), "{recursive}");
            }
        }

        /// A folder gone, however that is told, loses its watch.
        #[test]
        fn a_folder_gone_loses_its_watch() {
            let (_dir, root) = temp();
            make(&root, &["p"]);
            let (mut w, _, _) = limited(&root, 100);
            w.recursive = true;
            let uris = [uri(&root.join("p"))];
            // Told gone, though there again by now.
            w.set_folders(&uris);
            event(
                &mut w,
                EventKind::Remove(RemoveKind::Folder),
                root.join("p"),
            );
            assert_eq!(watched(&w, &root), Vec::<String>::new());
            // Not told gone, as by macOS, which names neither end of a rename.
            w.set_folders(&uris);
            std::fs::remove_dir(root.join("p")).unwrap();
            let renamed = EventKind::Modify(ModifyKind::Name(RenameMode::Any));
            event(&mut w, renamed, root.join("p"));
            assert_eq!(watched(&w, &root), Vec::<String>::new());
        }

        /// Writes `file` and waits until the watcher tells of it.
        fn heard(rx: &mpsc::Receiver<Message>, file: PathBuf) {
            while rx.recv_timeout(Duration::from_millis(500)).is_ok() {}
            std::fs::write(&file, "").unwrap();
            loop {
                let event = rx.recv_timeout(Duration::from_secs(10)).expect("not heard");
                if event.unwrap().unwrap().paths.contains(&file) {
                    return;
                }
            }
        }

        /// A directory put where another was has a watch of its own.
        #[test]
        fn a_directory_replaced_is_watched_anew() {
            let (_dir, root) = temp();
            make(&root, &["p/d", "other"]);
            let p = root.join("p");
            let (mut w, rx) = worker(&root, 100);
            w.set_folders(&[uri(&p)]);
            std::fs::rename(p.join("d"), root.join("out")).unwrap();
            std::fs::rename(root.join("other"), p.join("d")).unwrap();
            let to = EventKind::Modify(ModifyKind::Name(RenameMode::To));
            event(&mut w, to, p.join("d"));
            heard(&rx, p.join("d/f"));
        }

        /// A directory renamed away loses its watches, and those below.
        #[test]
        fn a_directory_renamed_away_is_forgotten() {
            let (_dir, root) = temp();
            make(&root, &["p/a/b/c", "p/ab"]);
            let p = root.join("p");
            let (mut w, _rx) = worker(&root, 100);
            w.set_folders(&[uri(&p)]);
            std::fs::rename(p.join("a"), root.join("out")).unwrap();
            let from = EventKind::Modify(ModifyKind::Name(RenameMode::From));
            event(&mut w, from, p.join("a"));
            let left: &[&str] = if RECURSIVE { &["p"] } else { &["p", "p/ab"] };
            assert_eq!(watched(&w, &root), left);
        }

        /// A folder deleted loses its watch, and has one again when made
        /// again: with the next change of folders, or the next changes told.
        #[test]
        fn a_folder_made_again_is_watched_again() {
            for by_folders in [true, false] {
                let (_dir, root) = temp();
                make(&root, &["p", "q"]);
                let p = root.join("p");
                let (mut w, _rx) = worker(&root, 100);
                let uris = [uri(&p), uri(&root.join("q"))];
                w.set_folders(&uris);
                std::fs::remove_dir(&p).unwrap();
                event(&mut w, EventKind::Remove(RemoveKind::Folder), p.clone());
                assert_eq!(watched(&w, &root), ["q"]);
                make(&root, &["p"]);
                std::fs::write(p.join("f"), "").unwrap();
                if by_folders {
                    w.set_folders(&uris);
                } else {
                    let data = EventKind::Modify(ModifyKind::Any);
                    std::fs::write(root.join("q/g"), "").unwrap();
                    event(&mut w, data, root.join("q/g"));
                    let want = [("f", ChangeType::Created), ("g", ChangeType::Changed)];
                    assert_eq!(told(&mut w), each(&want));
                }
                assert_eq!(watched(&w, &root), ["p", "q"]);
            }
        }

        /// A folder not there when the folders are told is tried again.
        #[test]
        fn a_folder_missing_when_told_is_tried_again() {
            let (_dir, root) = temp();
            make(&root, &["p", "q"]);
            let p = root.join("p");
            let (mut w, _rx) = worker(&root, 100);
            let uris = [uri(&p), uri(&root.join("q"))];
            w.set_folders(&uris);
            std::fs::remove_dir(&p).unwrap();
            event(&mut w, EventKind::Remove(RemoveKind::Folder), p.clone());
            // As with a registration.
            w.set_folders(&uris);
            let data = EventKind::Modify(ModifyKind::Any);
            std::fs::write(root.join("q/g"), "").unwrap();
            event(&mut w, data, root.join("q/g"));
            assert_eq!(told(&mut w), each(&[("g", ChangeType::Changed)]));
            make(&root, &["p"]);
            std::fs::write(p.join("f"), "").unwrap();
            event(&mut w, data, root.join("q/g"));
            let want = [("f", ChangeType::Created), ("g", ChangeType::Changed)];
            assert_eq!(told(&mut w), each(&want));
            assert_eq!(watched(&w, &root), ["p", "q"]);
        }

        /// A watcher of the one folder `p`, looking again soon for a lost
        /// one, and what it tells.
        fn lone(p: &Path) -> (Watching, mpsc::Receiver<Vec<Change>>) {
            let (tx, rx) = mpsc::channel();
            let deliver = move |changes| {
                // The test may be over.
                let _ = tx.send(changes);
            };
            let retry = Duration::from_millis(20);
            let root = p.parent().unwrap().to_owned();
            let watching = Watching::start_with(root, deliver, os_watcher, retry).unwrap();
            watching.folders(vec![uri(p)]);
            (watching, rx)
        }

        /// Waits to be told of `file`, and says how.
        fn told_of(rx: &mpsc::Receiver<Vec<Change>>, file: &str) -> ChangeType {
            loop {
                let changes = rx.recv_timeout(Duration::from_secs(10)).expect("not told");
                if let Some(change) = changes.iter().find(|c| c.relative[0] == file) {
                    return change.kind;
                }
            }
        }

        #[test]
        fn the_one_folder_missing_when_told_is_found() {
            let (_dir, root) = temp();
            let p = root.join("p");
            let (_watching, rx) = lone(&p);
            std::thread::sleep(Duration::from_millis(200)); // allow-sleep: the folders are taken while p is missing
                                                            // All at once, so the file is in it when it is found.
            make(&root, &["new"]);
            std::fs::write(root.join("new/f"), "").unwrap();
            std::fs::rename(root.join("new"), &p).unwrap();
            assert_eq!(told_of(&rx, "f"), ChangeType::Created);
        }

        /// Linux only: not tried where one watch takes a folder. With the
        /// folder held open, as by a program working in it, inotify doesn't
        /// say it went.
        #[cfg(target_os = "linux")]
        #[test]
        fn the_one_folder_deleted_and_made_again_is_found() {
            for (held, gone_a_while) in [(false, true), (true, true), (true, false)] {
                let (_dir, root) = temp();
                let p = root.join("p");
                make(&root, &["p", "new"]);
                std::fs::write(p.join("old"), "").unwrap();
                std::fs::write(root.join("new/f"), "").unwrap();
                let (_watching, rx) = lone(&p);
                let _open = held.then(|| std::fs::File::open(&p).unwrap());
                std::thread::sleep(Duration::from_millis(200)); // allow-sleep: lets the folder be watched
                std::fs::remove_dir_all(&p).unwrap();
                if gone_a_while {
                    assert_eq!(told_of(&rx, "old"), ChangeType::Deleted);
                    std::thread::sleep(Duration::from_millis(200)); // allow-sleep: looked for while it is gone
                }
                std::fs::rename(root.join("new"), &p).unwrap();
                assert_eq!(
                    told_of(&rx, "f"),
                    ChangeType::Created,
                    "{held} {gone_a_while}"
                );
            }
        }

        /// How often the thread wakes in `time`, with no changes on disk.
        fn passes(watching: &Watching, time: Duration) -> usize {
            let before = watching.shared.passes.load(Ordering::SeqCst);
            std::thread::sleep(time); // allow-sleep: counts what happens in it
            watching.shared.passes.load(Ordering::SeqCst) - before
        }

        #[test]
        fn a_folder_that_stays_missing_is_looked_for_with_pauses() {
            let (_dir, root) = temp();
            let (watching, _rx) = lone(&root.join("p"));
            let passes = passes(&watching, Duration::from_millis(500));
            // Every 20 ms, twice round each time.
            assert!((2..=60).contains(&passes), "{passes}");
        }

        #[test]
        fn looking_ends_when_a_change_elsewhere_finds_the_folder() {
            let (_dir, root) = temp();
            make(&root, &["q"]);
            let (p, q) = (root.join("p"), root.join("q"));
            let (tx, rx) = mpsc::channel();
            let deliver = move |changes| {
                let _ = tx.send(changes);
            };
            // Long enough for the change to come first.
            let retry = Duration::from_millis(1500);
            let watching = Watching::start_with(root, deliver, os_watcher, retry).unwrap();
            watching.folders(vec![uri(&p), uri(&q)]);
            std::thread::sleep(Duration::from_millis(200)); // allow-sleep: the folders are taken while p is missing
            std::fs::create_dir(&p).unwrap();
            std::fs::write(q.join("f"), "").unwrap();
            told_of(&rx, "f");
            std::thread::sleep(retry); // allow-sleep: past when it would look again
            let passes = passes(&watching, Duration::from_millis(500));
            assert!(passes <= 5, "{passes}");
        }

        #[test]
        fn a_folder_found_or_inside_another_isnt_looked_for() {
            let (_dir, root) = temp();
            let (mut w, _, _) = limited(&root, 9);
            w.set_folders(&[uri(&root.join("p"))]);
            assert!(w.lost());
            make(&root, &["p/in"]);
            w.restore();
            assert!(!w.lost());

            w.recursive = true;
            w.set_folders(&[uri(&root.join("p")), uri(&root.join("p/in"))]);
            assert_eq!(watched(&w, &root), ["p"]);
            assert!(!w.lost());
        }

        /// Only a folder that may yet be found is looked for.
        #[test]
        fn a_folder_left_out_or_outside_isnt_looked_for() {
            let (_dir, base) = temp();
            make(&base, &["root/a", "root/b", "out"]);
            let root = base.join("root");
            let (mut w, _, _) = limited(&root, 1);
            w.set_folders(&[uri(&base.join("out"))]);
            assert!(!w.lost());
            w.set_folders(&[uri(&root.join("a")), uri(&root.join("b"))]);
            assert!(w.full && !w.lost());
            w.set_folders(&[uri(&root.join("none"))]);
            assert!(w.lost());
        }

        /// What was renamed onto and then deleted is only deleted, also to a
        /// server that takes changes alone.
        #[test]
        fn a_file_renamed_onto_then_deleted_is_not_changed() {
            let (_dir, root) = temp();
            let f = root.join("f");
            let (mut w, _, _) = limited(&root, 100);
            w.set_folders(&[uri(&root)]);
            std::fs::write(&f, "").unwrap();
            let to = EventKind::Modify(ModifyKind::Name(RenameMode::To));
            event(&mut w, to, f.clone());
            std::fs::remove_file(&f).unwrap();
            let changes = w.flush();
            assert_eq!(changes[0].kind, ChangeType::Deleted);
            assert_eq!(changes[0].or, None);
        }

        #[test]
        fn an_ignored_directory_deleted_isnt_told() {
            let (_dir, root) = temp();
            let (mut w, _, _) = limited(&root, 100);
            w.set_folders(&[uri(&root)]);
            let remove = EventKind::Remove(RemoveKind::Folder);
            event(&mut w, remove, root.join("node_modules"));
            assert_eq!(told(&mut w), each(&[]));
        }

        /// Where one watch takes a folder, a directory moved in is read
        /// whole, however many it holds.
        #[test]
        fn a_directory_moved_in_is_walked_whole() {
            let (_dir, root) = temp();
            let (mut w, _, _) = limited(&root, 1);
            w.recursive = true;
            w.max = 1;
            w.set_folders(&[uri(&root)]);
            make(&root, &["in/a/b"]);
            std::fs::write(root.join("in/a/b/f"), "").unwrap();
            let to = EventKind::Modify(ModifyKind::Name(RenameMode::To));
            event(&mut w, to, root.join("in"));
            assert!(told(&mut w).iter().any(|(p, _)| p == "in/a/b/f"));
        }

        /// A folder that is now a link out isn't watched again.
        #[cfg(unix)]
        #[test]
        fn a_folder_made_a_link_out_isnt_watched_again() {
            let (_dir, base) = temp();
            make(&base, &["root/p", "root/q", "out"]);
            std::fs::write(base.join("out/secret"), "").unwrap();
            let root = base.join("root");
            let (mut w, _rx) = worker(&root, 100);
            w.set_folders(&[uri(&root.join("p")), uri(&root.join("q"))]);
            std::fs::remove_dir(root.join("p")).unwrap();
            std::os::unix::fs::symlink(base.join("out"), root.join("p")).unwrap();
            event(
                &mut w,
                EventKind::Remove(RemoveKind::Folder),
                root.join("p"),
            );
            std::fs::write(root.join("q/g"), "").unwrap();
            event(&mut w, EventKind::Modify(ModifyKind::Any), root.join("q/g"));
            assert_eq!(told(&mut w), each(&[("g", ChangeType::Changed)]));
            assert_eq!(watched(&w, &root), ["q"]);
        }

        /// After a loss the watches are made again, and the files changed
        /// since the queue was last empty are told as changed.
        #[test]
        fn events_lost_are_made_up_for() {
            let (_dir, root) = temp();
            make(&root, &["d", "node_modules"]);
            let (mut w, rx) = worker(&root, 100);
            w.set_folders(&[uri(&root)]);
            // Made again unheard: the old watch is on a directory gone.
            std::fs::remove_dir(root.join("d")).unwrap();
            make(&root, &["d"]);
            for name in ["d/a", "node_modules/x"] {
                std::fs::write(root.join(name), "").unwrap();
            }
            w.rescan();
            assert_eq!(told(&mut w), each(&[("d/a", ChangeType::Changed)]));

            while rx.recv_timeout(Duration::from_millis(500)).is_ok() {}
            std::fs::write(root.join("d/b"), "").unwrap();
            let deadline = Instant::now() + Duration::from_secs(10);
            loop {
                assert!(Instant::now() < deadline, "d isn't watched");
                let event = rx.recv_timeout(Duration::from_secs(10)).unwrap();
                if event.unwrap().unwrap().paths.contains(&root.join("d/b")) {
                    break;
                }
            }

            // Nothing from before the queue was last empty: an old time of
            // data, and of the name too where there is one.
            let later = SystemTime::now() + Duration::from_secs(100);
            w.shared.loss.lock().unwrap().since = later;
            w.rescan();
            assert_eq!(told(&mut w), []);
            // The data's time alone is enough.
            let file = std::fs::File::options()
                .write(true)
                .open(root.join("d/a"))
                .unwrap();
            file.set_modified(later).unwrap();
            w.shared.loss.lock().unwrap().since = later;
            w.rescan();
            assert_eq!(told(&mut w), each(&[("d/a", ChangeType::Changed)]));
        }

        /// A file moved in keeps its data's time; its name's is new.
        #[cfg(unix)]
        #[test]
        fn a_file_moved_in_during_a_loss_is_told() {
            let (_dir, root) = temp();
            let (mut w, _rx) = worker(&root, 100);
            w.set_folders(&[uri(&root)]);
            let file = std::fs::File::create(root.join("old")).unwrap();
            file.set_modified(SystemTime::UNIX_EPOCH).unwrap();
            w.rescan();
            assert_eq!(told(&mut w), each(&[("old", ChangeType::Changed)]));
        }

        fn since(shared: &Shared) -> SystemTime {
            shared.loss.lock().unwrap().since
        }

        /// The time of the last empty queue moves as an event arrives in an
        /// empty one, and never once events are lost.
        #[test]
        fn the_handler_notes_a_loss_and_when_the_queue_was_empty() {
            let old = SystemTime::UNIX_EPOCH;
            let other = || Ok(notify::Event::new(EventKind::Other));
            let rescan =
                || Ok(notify::Event::new(EventKind::Other).set_flag(notify::event::Flag::Rescan));
            let fresh = || {
                let shared = Arc::<Shared>::default();
                shared.loss.lock().unwrap().since = old;
                let (tx, rx) = mpsc::sync_channel(2);
                (handler(tx, shared.clone()), shared, rx)
            };
            let pending = |shared: &Shared| shared.loss.lock().unwrap().pending;

            let (mut handle, shared, _rx) = fresh();
            handle(other());
            assert!(since(&shared) > old && !pending(&shared));
            // One waiting already.
            shared.loss.lock().unwrap().since = old;
            handle(other());
            assert_eq!(since(&shared), old);
            // No room.
            handle(other());
            assert!(pending(&shared));
            assert_eq!(shared.queued.load(Ordering::SeqCst), 2);

            for lost in [rescan(), Err(notify::Error::generic("broken"))] {
                let (mut handle, shared, _rx) = fresh();
                handle(lost);
                assert!(pending(&shared));
                assert_eq!(since(&shared), old);
            }
        }

        /// Events dropped from a full queue are made up for, though draining
        /// it takes long and another arrives as the last is handled.
        #[test]
        fn a_loss_drained_slowly_still_tells_what_was_dropped() {
            let (_dir, root) = temp();
            let (tx, rx) = mpsc::sync_channel(1);
            let shared = Arc::<Shared>::default();
            let handle = Arc::new(Mutex::new(handler(tx.clone(), shared.clone())));
            let other = notify::Event::new(EventKind::Modify(ModifyKind::Any));
            // Arrives while the last event is handled, which watches.
            let arrives = Arc::new(AtomicBool::new(false));
            let (theirs, then, event) = (handle.clone(), arrives.clone(), other.clone());
            let watcher = Limited {
                watched: Arc::default(),
                limit: Arc::new(AtomicUsize::new(100)),
                then: Box::new(move || {
                    if then.swap(false, Ordering::SeqCst) {
                        (theirs.lock().unwrap())(Ok(event.clone()));
                    }
                }),
            };
            let mut w = Worker::new(root.clone(), Box::new(watcher), shared.clone(), 100);
            w.recursive = false;
            w.set_folders(&[uri(&root)]);

            make(&root, &["d"]);
            let create = EventKind::Create(notify::event::CreateKind::Folder);
            let made = notify::Event::new(create).add_path(root.join("d"));
            (handle.lock().unwrap())(Ok(made));
            std::fs::write(root.join("a.py"), "").unwrap();
            (handle.lock().unwrap())(Ok(other.add_path(root.join("a.py"))));
            // Longer than the slack.
            std::thread::sleep(SLACK + Duration::from_millis(100)); // allow-sleep: lets the file age
            arrives.store(true, Ordering::SeqCst);

            let (got, delivered) = mpsc::channel();
            let thread = std::thread::spawn(move || {
                w.run(&rx, &|changes| got.send(changes).unwrap());
            });
            let changes = delivered.recv_timeout(Duration::from_secs(10)).unwrap();
            assert!(!arrives.load(Ordering::SeqCst));
            assert!(changes.iter().any(|c| c.relative[0] == "a.py"));
            // Each counted out again.
            assert_eq!(shared.queued.load(Ordering::SeqCst), 0);
            shared.stop.store(true, Ordering::Relaxed);
            tx.send(None).unwrap();
            thread.join().unwrap();
        }

        /// What one walk has made up for, the next doesn't look for, and a
        /// file it finds may be new.
        #[test]
        fn a_walk_after_a_loss_moves_the_time_on() {
            let (_dir, root) = temp();
            std::fs::write(root.join("a"), "").unwrap();
            let (mut w, _rx) = worker(&root, 100);
            w.set_folders(&[uri(&root)]);
            w.shared.loss.lock().unwrap().pending = true;
            let before = SystemTime::now();
            w.rescan();
            assert!(since(&w.shared) >= before);
            assert!(!w.shared.loss.lock().unwrap().pending);
            assert_eq!(w.flush()[0].or, Some(ChangeType::Created));
        }

        /// A directory moved in keeps the times of all in it, but not its
        /// own name's.
        #[cfg(unix)]
        #[test]
        fn a_directory_moved_in_during_a_loss_is_told_whole() {
            let (_dir, base) = temp();
            make(&base, &["root/still", "out/sub"]);
            for name in ["root/still/f", "out/g", "out/sub/h"] {
                let file = std::fs::File::create(base.join(name)).unwrap();
                file.set_modified(SystemTime::UNIX_EPOCH).unwrap();
            }
            let root = base.join("root");
            let (mut w, _rx) = worker(&root, 100);
            w.set_folders(&[uri(&root)]);
            let pause = || std::thread::sleep(Duration::from_millis(50)); // allow-sleep: file times are coarse
            pause();
            w.shared.loss.lock().unwrap().since = SystemTime::now() + SLACK;
            pause();
            std::fs::rename(base.join("out"), root.join("in")).unwrap();
            w.rescan();
            let want = [
                ("in/g", ChangeType::Changed),
                ("in/sub/h", ChangeType::Changed),
            ];
            assert_eq!(told(&mut w), each(&want));
        }

        /// Changes that never pause are told all the same.
        #[test]
        fn changes_without_a_pause_are_told_within_the_cap() {
            let (_dir, root) = temp();
            let (tx, rx) = mpsc::channel();
            let watching = Watching::start(root.clone(), move |changes| {
                let _ = tx.send(changes);
            })
            .unwrap();
            watching.folders(vec![uri(&root)]);
            let deadline = Instant::now() + Duration::from_secs(10);
            while rx.recv_timeout(Duration::from_millis(10)).is_err() {
                assert!(Instant::now() < deadline, "nothing told");
                std::fs::write(root.join("busy"), "x").unwrap();
            }
        }

        #[test]
        fn a_rename_onto_a_path_makes_it_new() {
            let (_dir, root) = temp();
            std::fs::write(root.join("a"), "").unwrap();
            let (mut w, _rx) = worker(&root, 100);
            w.set_folders(&[uri(&root)]);
            let data = EventKind::Modify(ModifyKind::Any);
            let to = EventKind::Modify(ModifyKind::Name(RenameMode::To));
            event(&mut w, data, root.join("a"));
            event(&mut w, to, root.join("a"));
            let changes = w.flush();
            assert_eq!(changes[0].kind, ChangeType::Created);
            assert_eq!(changes[0].or, Some(ChangeType::Changed));
            // `Both` says nothing more.
            let both = EventKind::Modify(ModifyKind::Name(RenameMode::Both));
            w.event(
                notify::Event::new(both)
                    .add_path(root.join("b"))
                    .add_path(root.join("a")),
            );
            assert!(w.since.is_none());
        }

        /// What was in a directory that is now a file is gone.
        #[cfg(unix)]
        #[test]
        fn a_path_below_a_file_is_deleted() {
            let (_dir, root) = temp();
            std::fs::write(root.join("d"), "").unwrap();
            let (mut w, _rx) = worker(&root, 100);
            w.set_folders(&[uri(&root)]);
            event(&mut w, EventKind::Modify(ModifyKind::Any), root.join("d/x"));
            assert_eq!(told(&mut w), each(&[("d/x", ChangeType::Deleted)]));
        }

        /// A directory with an ignored name isn't told; a file so named is.
        /// Those moved in are told with what they hold.
        #[test]
        fn directories_are_told_as_made() {
            let (_dir, root) = temp();
            let (mut w, _rx) = worker(&root, 100);
            w.set_folders(&[uri(&root)]);
            make(&root, &["in/sub/build", "build"]);
            std::fs::write(root.join("in/sub/f"), "").unwrap();
            std::fs::write(root.join("in/dist"), "").unwrap();
            let create = EventKind::Create(notify::event::CreateKind::Folder);
            event(&mut w, create, root.join("in"));
            event(&mut w, create, root.join("build"));
            use ChangeType::Created;
            let want = [
                ("in", Created),
                ("in/dist", Created),
                ("in/sub", Created),
                ("in/sub/f", Created),
            ];
            assert_eq!(told(&mut w), each(&want));
        }

        /// A change is named under the innermost folder, by that folder's
        /// own name for it, and matched from each folder that holds it.
        #[cfg(unix)]
        #[test]
        fn a_change_is_named_as_the_client_named_the_innermost_folder() {
            let (_dir, root) = temp();
            make(&root, &["outer/inner"]);
            std::os::unix::fs::symlink(root.join("outer/inner"), root.join("link")).unwrap();
            let (mut w, _rx) = worker(&root, 100);
            w.set_folders(&[uri(&root.join("outer")), uri(&root.join("link"))]);
            let path = root.join("outer/inner/f");
            let change = w.change(&path, ChangeType::Changed, false).unwrap();
            assert_eq!(change.uri, uri(&root.join("link/f")));
            assert_eq!(change.relative, ["inner/f", "f"]);
            // From either folder, and by either name of the whole path.
            let at = slashed(&root);
            let patterns = [
                "inner/f".to_string(),
                "f".to_string(),
                format!("{at}/link/f"),
                format!("{at}/outer/inner/f"),
            ];
            for pattern in patterns {
                let mut r = super::super::Registrations::default();
                r.register(&serde_json::json!({"id": "1", "registerOptions":
                    {"watchers": [{"globPattern": pattern}]}}));
                assert!(r.tell(&change).is_some(), "{pattern}");
            }
        }

        #[test]
        fn a_canonical_windows_path_is_plain() {
            assert_eq!(slashed(Path::new(r"\\?\C:\r\a")), "C:/r/a");
            assert_eq!(slashed(Path::new(r"\\?\UNC\h\s\a")), "//h/s/a");
        }

        #[test]
        fn only_the_roots_own_share_is_looked_at() {
            let root = r"\\?\UNC\Host\share\r";
            for path in [r"C:\a", "/a", "//host/SHARE/b", r"\\host\share"] {
                assert!(on_this_machine_or_share(path, root), "{path}");
            }
            for path in [
                "//other/share",
                "//host/c$",
                r"\\?\C:\a",
                "//./pipe/x",
                "//host",
                r"/\other\share",
            ] {
                assert!(!on_this_machine_or_share(path, root), "{path}");
                assert!(!on_this_machine_or_share(path, r"\\?\C:\r"), "{path}");
            }
        }
    }
}
