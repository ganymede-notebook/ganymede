//! The run ledger (#1303) where the server and `LocalHost` set it up: each
//! keeps it in the Jupyter data dir, and a server that stops says so in
//! the records of the runs it cut short.

use async_trait::async_trait;
use ganymede_kernel_host::protocol::content::ExecuteRequest;
use ganymede_kernel_host::testing::{FakeKernel, ReplyOrder};
use ganymede_kernel_host::{
    in_process, in_process_pair, KernelSession, KernelTransport, Kernelspec, KernelspecSource,
    LaunchOptions, LaunchedKernel, Provisioner, TransportFactory,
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
    let mut rows = db.prepare("SELECT status, error FROM runs").unwrap();
    let rows = rows.query_map([], |r| Ok((r.get(0)?, r.get(1)?))).unwrap();
    rows.map(Result::unwrap).collect()
}

/// `run_with` records runs in the data dir, and one the stop cuts short is
/// `cancelled` by the time it returns.
#[tokio::test(flavor = "multi_thread")]
async fn a_server_stopped_during_a_run_records_it_as_cancelled() {
    let (_env, data) = own_data_dir().await;
    let root = tempfile::tempdir().unwrap();
    notebook(&root.path().join("slow.ipynb"), "local", "sleep 30000");
    let cfg = Config {
        port: 0,
        token: Some("t".into()),
        root_dir: root.path().into(),
        cookie_secret_file: Some(root.path().join("secret")),
        notary_dir: Some(root.path().join("notary")),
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
            provisioner: Some(app.clone()),
            transports: Some(app),
            room_locks: RoomLocks::Off,
            ..Default::default()
        },
    ));
    let url = url_rx.await.unwrap();
    let addr = url.trim_start_matches("http://").split('/').next().unwrap();
    let request = {
        let addr = addr.to_string();
        let body = json!({"path": "slow.ipynb"});
        tokio::spawn(async move { call(&addr, "POST", "/api/notebooks/run", Some(body)).await })
    };
    let mut busy = false;
    for _ in 0..500 {
        let (_, kernels) = call(addr, "GET", "/api/kernels", None).await;
        busy = kernels[0]["execution_state"] == "busy";
        if busy {
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    assert!(busy, "the run's kernel never got busy");

    stop_tx.send(()).await.unwrap();
    tokio::time::timeout(Duration::from_secs(30), server)
        .await
        .expect("the server stopped")
        .unwrap()
        .unwrap();
    assert_eq!(
        records(data.path()),
        [(
            "cancelled".to_string(),
            Some("the server stopped before the run ended".to_string())
        )]
    );
    request.abort();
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
    let call = r#"host notebooks.run {"path": "inner.ipynb"}"#;
    for _ in 0..500 {
        // The host comm opens once the kernel has said hello.
        let request = ExecuteRequest::new(call);
        session
            .execute(request, Duration::from_secs(10))
            .await
            .expect("executed");
        if !records(data.path()).is_empty() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    let records = records(data.path());
    assert_eq!(
        records.first().map(|r| r.0.as_str()),
        Some("error"),
        "{records:?}"
    );
    host.shutdown().await;
}
