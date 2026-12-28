//! The run ledger (#1303) where the server and `LocalHost` set it up: each
//! keeps it in the Jupyter data dir, and a server that stops says so in
//! the records of the runs it cut short.

use async_trait::async_trait;
use ganymede_kernel_host::protocol::content::ExecuteRequest;
use ganymede_kernel_host::protocol::{Channel, Message};
use ganymede_kernel_host::testing::{FakeKernel, ReplyOrder};
use ganymede_kernel_host::{
    in_process, in_process_pair, KernelSession, KernelTransport, Kernelspec, KernelspecSource,
    LaunchOptions, LaunchedKernel, Provisioner, TransportFactory, TransportSink,
};
use ganymede_server::config::Config;
use ganymede_server::serve::{run_with, LocalHost, RoomLocks, Startup};
use serde_json::{json, Value};
use std::path::Path;
use std::sync::Arc;
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;

/// `JUPYTER_DATA_DIR` is the process's: one test at a time has it.
static DATA_DIR: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

/// A data dir of this test's own, set as `JUPYTER_DATA_DIR` until the guard
/// drops.
async fn own_data_dir() -> (tokio::sync::MutexGuard<'static, ()>, tempfile::TempDir) {
    let guard = DATA_DIR.lock().await;
    let data = tempfile::tempdir().unwrap();
    std::env::set_var("JUPYTER_DATA_DIR", data.path());
    std::env::set_var("JUPYTER_RUNTIME_DIR", data.path().join("runtime"));
    (guard, data)
}

struct App;

impl KernelspecSource for App {
    fn list(&self) -> ganymede_kernel_host::Result<Vec<Kernelspec>> {
        let mut spec: Kernelspec = serde_json::from_value(json!({
            "argv": [],
            "display_name": "In-app",
            "language": "fake",
        }))?;
        spec.name = "local".into();
        Ok(vec![spec])
    }
}

#[async_trait]
impl Provisioner for App {
    async fn launch(
        &self,
        _: &Kernelspec,
        _: LaunchOptions,
    ) -> ganymede_kernel_host::Result<LaunchedKernel> {
        Ok(in_process())
    }
}

#[async_trait]
impl TransportFactory for App {
    async fn connect(&self, _: &LaunchedKernel) -> ganymede_kernel_host::Result<KernelTransport> {
        let (host, side) = in_process_pair(64);
        FakeKernel::spawn(side, ReplyOrder::IdleThenReply);
        Ok(host)
    }
}

async fn call(addr: &str, method: &str, path: &str, body: Option<Value>) -> (u16, Value) {
    let body = body.map(|b| b.to_string()).unwrap_or_default();
    let mut s = TcpStream::connect(addr).await.unwrap();
    let req = format!(
        "{method} {path} HTTP/1.1\r\nHost: {addr}\r\nAuthorization: token t\r\n\
         Content-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
    s.write_all(req.as_bytes()).await.unwrap();
    let mut out = String::new();
    s.read_to_string(&mut out).await.unwrap();
    let (head, rest) = out.split_once("\r\n\r\n").unwrap_or_default();
    let code = head.get(9..12).and_then(|c| c.parse().ok()).unwrap_or(0);
    (code, serde_json::from_str(rest).unwrap_or(Value::Null))
}

fn notebook(path: &Path, kernel: &str, source: &str) {
    let nb = json!({"cells": [{"cell_type": "code", "execution_count": null, "id": "c",
            "metadata": {}, "outputs": [], "source": source}],
        "metadata": {"kernelspec": {"name": kernel, "display_name": kernel}},
        "nbformat": 4, "nbformat_minor": 5});
    std::fs::write(path, nb.to_string()).unwrap();
}

/// `(status, error)` of every record in `data`'s database, read directly.
fn records(data: &Path) -> Vec<(String, Option<String>)> {
    let db = data.join("ganymede_runs.db");
    if !db.exists() {
        return Vec::new();
    }
    let db = rusqlite::Connection::open(db).unwrap();
    // The file is there before its tables are.
    let mut rows = match db.prepare("SELECT status, error FROM runs") {
        Err(e) if e.to_string().contains("no such table") => return Vec::new(),
        rows => rows.unwrap(),
    };
    let rows = rows.query_map([], |r| Ok((r.get(0)?, r.get(1)?))).unwrap();
    rows.map(Result::unwrap).collect()
}

#[test]
fn a_database_with_no_table_yet_has_no_records() {
    let data = tempfile::tempdir().unwrap();
    std::fs::write(data.path().join("ganymede_runs.db"), "").unwrap();
    assert_eq!(records(data.path()), []);
}

/// `run_with` on `root`, with in-app kernels reached through `transports`:
/// its task, its address, and what stops it.
async fn serve(
    root: &Path,
    transports: Arc<dyn TransportFactory>,
) -> (
    tokio::task::JoinHandle<anyhow::Result<()>>,
    String,
    tokio::sync::mpsc::Sender<()>,
) {
    let cfg = Config {
        port: 0,
        token: Some("t".into()),
        root_dir: root.into(),
        cookie_secret_file: Some(root.join("secret")),
        notary_dir: Some(root.join("notary")),
        ..Default::default()
    };
    let (url_tx, url_rx) = tokio::sync::oneshot::channel();
    let (stop_tx, stop_rx) = tokio::sync::mpsc::channel(1);
    let app = Arc::new(App);
    let server = tokio::spawn(run_with(
        cfg,
        Startup {
            on_listening: Some(Box::new(move |url: &str| {
                let _ = url_tx.send(url.to_string());
            })),
            stop: Some(stop_rx),
            kernelspecs: Some(app.clone()),
            provisioner: Some(app),
            transports: Some(transports),
            room_locks: RoomLocks::Off,
            ..Default::default()
        },
    ));
    let url = url_rx.await.unwrap();
    let addr = url.trim_start_matches("http://").split('/').next().unwrap();
    (server, addr.to_string(), stop_tx)
}

/// Ask for a run of `slow.ipynb`, and wait for its kernel to be busy.
async fn start_slow_run(addr: &str) -> tokio::task::JoinHandle<(u16, Value)> {
    let request = {
        let addr = addr.to_string();
        let body = json!({"path": "slow.ipynb"});
        tokio::spawn(async move { call(&addr, "POST", "/api/notebooks/run", Some(body)).await })
    };
    for _ in 0..500 {
        let (_, kernels) = call(addr, "GET", "/api/kernels", None).await;
        if kernels[0]["execution_state"] == "busy" {
            return request;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    panic!("the run's kernel never got busy");
}

/// `run_with` records runs in the data dir, and one the stop cuts short is
/// `cancelled` by the time it returns.
#[tokio::test(flavor = "multi_thread")]
async fn a_server_stopped_during_a_run_records_it_as_cancelled() {
    let (_env, data) = own_data_dir().await;
    let root = tempfile::tempdir().unwrap();
    notebook(&root.path().join("slow.ipynb"), "local", "sleep 30000");
    let (server, addr, stop_tx) = serve(root.path(), Arc::new(App)).await;
    let request = start_slow_run(&addr).await;

    stop_tx.send(()).await.unwrap();
    tokio::time::timeout(Duration::from_secs(30), server)
        .await
        .expect("the server stopped")
        .unwrap()
        .unwrap();
    assert_eq!(records(data.path()), [stopped()]);
    request.abort();
}

/// Ask the host API for a run of `inner.ipynb`, once, as soon as the kernel
/// has it. The cell ends at once, before the run does.
async fn run_inner(session: &KernelSession) {
    let timeout = Duration::from_secs(10);
    for _ in 0..500 {
        // The host comm opens once the kernel has said hello.
        let hello = ExecuteRequest::new("host-hello");
        let hello = session.execute(hello, timeout).await.expect("executed");
        if hello.outputs.iter().any(|m| {
            m.content["text"]
                .as_str()
                .is_some_and(|text| text != "no host\n")
        }) {
            let call = r#"host notebooks.run {"path": "inner.ipynb"}"#;
            let call = ExecuteRequest::new(call);
            session.execute(call, timeout).await.expect("executed");
            return;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    panic!("the kernel never got the host API");
}

/// `LocalHost` (`ganymede execute`) records a nested `notebooks.run`.
#[tokio::test]
async fn a_local_hosts_nested_run_is_recorded() {
    let (_env, data) = own_data_dir().await;
    let root = tempfile::tempdir().unwrap();
    notebook(&root.path().join("outer.ipynb"), "absent", "");
    // A kernel that isn't installed: the run is recorded without one.
    notebook(&root.path().join("inner.ipynb"), "absent", "");
    let mut cfg = Config {
        config_dir: Some(data.path().join("config")),
        ..Default::default()
    };
    cfg.host.run = vec![String::new()];
    let host = LocalHost::new(&cfg, root.path()).unwrap();

    let (transport, side) = in_process_pair(64);
    FakeKernel::spawn_with_host(side, ReplyOrder::IdleThenReply);
    let session = KernelSession::start(transport, None);
    // As `ganymede execute`: the kernel answers before the host attaches.
    session.nudge(Duration::from_secs(10)).await.unwrap();
    let _link = host.attach(&session, Some("outer.ipynb".into()));
    run_inner(&session).await;
    for _ in 0..1000 {
        if records(data.path()).iter().any(|r| r.0 != "running") {
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    let records = records(data.path());
    let statuses: Vec<_> = records.iter().map(|r| r.0.as_str()).collect();
    assert_eq!(statuses, ["error"], "{records:?}");
    host.shutdown().await;
}

/// `LocalHost::shutdown` with a nested run still going: the run is
/// recorded as cut short by the stop, also when its call is dropped, and is
/// written by the time `shutdown` returns.
#[cfg(unix)]
#[tokio::test]
async fn a_local_host_shut_down_during_a_nested_run_records_it_first() {
    let (_env, data) = own_data_dir().await;
    let root = tempfile::tempdir().unwrap();
    notebook(&root.path().join("outer.ipynb"), "absent", "");
    notebook(&root.path().join("inner.ipynb"), "stuck", "");
    // A kernel that starts and never answers, so the run stays going.
    let specs = data.path().join("specs");
    std::fs::create_dir_all(specs.join("kernels/stuck")).unwrap();
    let spec = json!({"argv": ["sh", "-c", "exec sleep 600"], "display_name": "Stuck",
        "language": "none"});
    std::fs::write(specs.join("kernels/stuck/kernel.json"), spec.to_string()).unwrap();
    let mut cfg = Config {
        config_dir: Some(data.path().join("config")),
        kernelspec_roots: vec![specs],
        ..Default::default()
    };
    cfg.host.run = vec![String::new()];
    let host = LocalHost::new(&cfg, root.path()).unwrap();

    let (transport, side) = in_process_pair(64);
    FakeKernel::spawn_with_host(side, ReplyOrder::IdleThenReply);
    let session = KernelSession::start(transport, None);
    session.nudge(Duration::from_secs(10)).await.unwrap();
    let link = host.attach(&session, Some("outer.ipynb".into()));
    run_inner(&session).await;
    for _ in 0..1000 {
        if !records(data.path()).is_empty() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    assert_eq!(records(data.path()), [("running".to_string(), None)]);

    // The database is busy as it stops, so the run's end takes a moment.
    let other = rusqlite::Connection::open(data.path().join("ganymede_runs.db")).unwrap();
    other.execute_batch("BEGIN IMMEDIATE").unwrap();
    let release = std::thread::spawn(move || {
        std::thread::sleep(Duration::from_millis(1000));
        other.execute_batch("COMMIT").unwrap();
    });
    let mut stopping = std::pin::pin!(host.shutdown());
    assert!(futures::poll!(stopping.as_mut()).is_pending());
    // As `ganymede execute` ending: the call is dropped as the host stops.
    drop(link);
    stopping.await;
    assert_eq!(records(data.path()), [stopped()]);
    release.join().unwrap();
}

/// The record of a run the server's stop cut short.
fn stopped() -> (String, Option<String>) {
    (
        "cancelled".to_string(),
        Some("the server stopped before the run ended".to_string()),
    )
}

/// An in-app kernel that ignores `shutdown_request`, and says it got one.
struct Deaf(tokio::sync::mpsc::UnboundedSender<()>);

struct DeafSink(
    Arc<dyn TransportSink>,
    tokio::sync::mpsc::UnboundedSender<()>,
);

#[async_trait]
impl TransportSink for DeafSink {
    async fn send(&self, channel: Channel, msg: Message) -> ganymede_kernel_host::Result<()> {
        if msg.msg_type() == "shutdown_request" {
            let _ = self.1.send(());
            return Ok(());
        }
        self.0.send(channel, msg).await
    }
    async fn heartbeat(&self, timeout: Duration) -> ganymede_kernel_host::Result<bool> {
        self.0.heartbeat(timeout).await
    }
    async fn close(&self) {
        self.0.close().await
    }
}

#[async_trait]
impl TransportFactory for Deaf {
    async fn connect(
        &self,
        launched: &LaunchedKernel,
    ) -> ganymede_kernel_host::Result<KernelTransport> {
        let kernel = App.connect(launched).await?;
        Ok(KernelTransport {
            sink: Arc::new(DeafSink(kernel.sink, self.0.clone())),
            incoming: kernel.incoming,
        })
    }
}

/// A client that goes away while the server is stopping didn't end its
/// run: the stop did.
#[tokio::test(flavor = "multi_thread")]
async fn a_client_gone_while_the_server_stops_does_not_end_the_run() {
    let (_env, data) = own_data_dir().await;
    let root = tempfile::tempdir().unwrap();
    notebook(&root.path().join("slow.ipynb"), "local", "sleep 30000");
    let (asked_tx, mut asked) = tokio::sync::mpsc::unbounded_channel();
    let (server, addr, stop) = serve(root.path(), Arc::new(Deaf(asked_tx))).await;
    let request = start_slow_run(&addr).await;

    stop.send(()).await.unwrap();
    // Its kernel is asked to shut down, and doesn't: the run is still going.
    asked.recv().await.expect("a shutdown_request");
    request.abort();
    tokio::time::timeout(Duration::from_secs(30), server)
        .await
        .expect("the server stopped")
        .unwrap()
        .unwrap();
    assert_eq!(records(data.path()), [stopped()]);
}
