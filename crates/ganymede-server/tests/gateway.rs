//! `gateway_url`: the server's kernels run on another Jupyter server (here
//! a second Ganymede server with in-process kernels).
#![cfg(feature = "gateway")]

mod common;

use async_trait::async_trait;
use common::temp_data_dir;
use futures::{SinkExt, StreamExt};
use ganymede_kernel_host::protocol::{content::ExecuteRequest, ws::v1, Channel, Message};
use ganymede_kernel_host::testing::{FakeKernel, ReplyOrder};
use ganymede_kernel_host::{
    in_process, in_process_pair, KernelTransport, Kernelspec, KernelspecSource, LaunchOptions,
    LaunchedKernel, Provisioner, TransportFactory, TransportSink,
};
use ganymede_server::config::Config;
use ganymede_server::serve::{check_startup, run_with, Startup};
use serde_json::{json, Value};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;
use tokio_tungstenite::tungstenite::{client::IntoClientRequest, Message as TMsg};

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

/// One request with the token; the status code and JSON body.
async fn call(
    addr: &str,
    token: &str,
    method: &str,
    path: &str,
    body: Option<Value>,
) -> (u16, Value) {
    let body = body.map(|b| b.to_string()).unwrap_or_default();
    let mut s = TcpStream::connect(addr).await.unwrap();
    let req = format!(
        "{method} {path} HTTP/1.1\r\nHost: {addr}\r\nAuthorization: token {token}\r\n\
         Content-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
    s.write_all(req.as_bytes()).await.unwrap();
    let mut out = String::new();
    s.read_to_string(&mut out).await.unwrap();
    let (head, rest) = out.split_once("\r\n\r\n").unwrap();
    let code = head[9..12].parse().unwrap();
    (code, serde_json::from_str(rest).unwrap_or(Value::Null))
}

/// Starts a server with `startup`'s kernels; its `host:port` and stopper.
async fn serve_with(cfg: Config, startup: Startup) -> (String, tokio::sync::mpsc::Sender<()>) {
    let (url_tx, url_rx) = tokio::sync::oneshot::channel();
    let (stop_tx, stop_rx) = tokio::sync::mpsc::channel(1);
    temp_data_dir();
    tokio::spawn(run_with(
        cfg,
        Startup {
            on_listening: Some(Box::new(move |url: &str| {
                let _ = url_tx.send(url.to_string());
            })),
            stop: Some(stop_rx),
            // Locking isn't under test; keep lock files out of the real runtime dir.
            room_locks: ganymede_server::serve::RoomLocks::Off,
            ..startup
        },
    ));
    let url = url_rx.await.unwrap();
    let addr = url.trim_start_matches("http://").split('/').next().unwrap();
    (addr.to_string(), stop_tx)
}

/// Starts a server whose kernels are `app`'s, in-process fakes.
async fn serve(cfg: Config, app: Option<Arc<App>>) -> (String, tokio::sync::mpsc::Sender<()>) {
    serve_with(
        cfg,
        Startup {
            kernelspecs: app.clone().map(|a| a as _),
            provisioner: app.clone().map(|a| a as _),
            transports: app.map(|a| a as _),
            ..Default::default()
        },
    )
    .await
}

/// A kernelspec root under `root` holding one spec named `name`.
fn kernelspec_root(root: &std::path::Path, name: &str) -> std::path::PathBuf {
    let dir = root.join("kernels").join(name);
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::write(
        dir.join("kernel.json"),
        json!({"argv": ["fake"], "display_name": "Here", "language": "fake"}).to_string(),
    )
    .unwrap();
    root.to_path_buf()
}

fn config(root: &std::path::Path, name: &str, token: &str) -> Config {
    Config {
        port: 0,
        token: Some(token.into()),
        root_dir: root.into(),
        cookie_secret_file: Some(root.join(format!("{name}-cookie"))),
        notary_dir: Some(root.join(format!("{name}-notary"))),
        ..Default::default()
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn kernels_run_on_the_gateway() {
    let root = tempfile::tempdir().unwrap();
    let (remote, stop_remote) =
        serve(config(root.path(), "remote", "r"), Some(Arc::new(App))).await;
    let mut cfg = config(root.path(), "local", "t");
    cfg.gateway_url = Some(format!("http://{remote}/"));
    cfg.gateway_token = Some("r".into());
    let (local, stop_local) = serve(cfg, None).await;

    // The kernelspecs arrive once the first refresh has run.
    let mut specs = Value::Null;
    for _ in 0..50 {
        specs = call(&local, "t", "GET", "/api/kernelspecs", None).await.1;
        if specs["kernelspecs"]["local"].is_object() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    assert_eq!(
        specs["kernelspecs"]["local"]["spec"]["display_name"], "In-app",
        "{specs}"
    );
    // The remote's in-app spec has no directory, so none is invented.
    assert!(
        specs["kernelspecs"]["local"].get("resource_dir").is_none(),
        "{specs}"
    );

    let (code, kernel) = call(
        &local,
        "t",
        "POST",
        "/api/kernels",
        Some(json!({"name": "local"})),
    )
    .await;
    assert_eq!(code, 201, "{kernel}");
    let (_, on_remote) = call(&remote, "r", "GET", "/api/kernels", None).await;
    assert_eq!(on_remote.as_array().unwrap().len(), 1, "{on_remote}");

    let path = format!("/api/kernels/{}", kernel["id"].as_str().unwrap());
    let (code, _) = call(&local, "t", "DELETE", &path, None).await;
    assert_eq!(code, 204);
    let (_, on_remote) = call(&remote, "r", "GET", "/api/kernels", None).await;
    assert_eq!(on_remote.as_array().unwrap().len(), 0, "{on_remote}");

    stop_local.send(()).await.unwrap();
    stop_remote.send(()).await.unwrap();
}

type Socket = tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<TcpStream>>;

/// A kernel's channels websocket, v1 framing.
async fn channels(addr: &str, token: &str, kernel_id: &str, session_id: &str) -> Socket {
    let mut req = format!("ws://{addr}/api/kernels/{kernel_id}/channels?session_id={session_id}")
        .into_client_request()
        .unwrap();
    req.headers_mut()
        .insert("Sec-WebSocket-Protocol", v1::SUBPROTOCOL.parse().unwrap());
    req.headers_mut()
        .insert("Authorization", format!("token {token}").parse().unwrap());
    tokio_tungstenite::connect_async(req).await.unwrap().0
}

async fn next_message(ws: &mut Socket) -> (Channel, Message) {
    loop {
        let frame = tokio::time::timeout(Duration::from_secs(10), ws.next())
            .await
            .expect("a message in time")
            .unwrap()
            .unwrap();
        if let TMsg::Binary(b) = frame {
            return v1::decode(&b).unwrap();
        }
    }
}

/// Reads until the `execute_reply` to `request`. No other request's reply
/// may arrive on the way.
async fn own_reply(ws: &mut Socket, request: &Message) {
    loop {
        let (channel, msg) = next_message(ws).await;
        if channel == Channel::Shell && msg.msg_type() == "execute_reply" {
            assert_eq!(msg.parent_id(), Some(request.msg_id()));
            return;
        }
    }
}

/// The front server sends all its clients' messages to the gateway on one
/// connection, after a `kernel_info_request` of its own, each client with
/// its own `header.session` (#1337).
#[tokio::test(flavor = "multi_thread")]
async fn each_client_behind_a_gateway_gets_its_replies() {
    let root = tempfile::tempdir().unwrap();
    let (remote, stop_remote) =
        serve(config(root.path(), "remote", "r"), Some(Arc::new(App))).await;
    let mut cfg = config(root.path(), "local", "t");
    cfg.gateway_url = Some(format!("http://{remote}/"));
    cfg.gateway_token = Some("r".into());
    let (local, stop_local) = serve(cfg, None).await;

    // The gateway's kernelspecs arrive once the first refresh has run.
    let mut kernel = (0, Value::Null);
    for _ in 0..100 {
        let body = Some(json!({"name": "local"}));
        kernel = call(&local, "t", "POST", "/api/kernels", body).await;
        if kernel.0 == 201 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert_eq!(kernel.0, 201, "{}", kernel.1);
    let id = kernel.1["id"].as_str().unwrap();

    let mut a = channels(&local, "t", id, "tab-a").await;
    let mut b = channels(&local, "t", id, "tab-b").await;
    // A connection that has sent nothing gets every reply, so the front
    // must have read from both before either runs a cell.
    for (ws, session) in [(&mut a, "sess-a"), (&mut b, "sess-b")] {
        let info = Message::new("kernel_info_request", session, "u", &json!({}));
        let frame = v1::encode(Channel::Shell, &info).unwrap();
        ws.send(TMsg::Binary(frame.into())).await.unwrap();
        // `b` may get `a`'s reply first.
        while next_message(ws).await.1.parent_id() != Some(info.msg_id()) {}
    }
    // Twice: the other's reply from the first round would be queued ahead
    // of a client's own from the second.
    for _ in 0..2 {
        let mut sent = Vec::new();
        for (ws, session) in [(&mut a, "sess-a"), (&mut b, "sess-b")] {
            let exec = Message::new("execute_request", session, "u", &ExecuteRequest::new("hi"));
            let frame = v1::encode(Channel::Shell, &exec).unwrap();
            ws.send(TMsg::Binary(frame.into())).await.unwrap();
            sent.push(exec);
        }
        own_reply(&mut a, &sent[0]).await;
        own_reply(&mut b, &sent[1]).await;
    }

    stop_local.send(()).await.unwrap();
    stop_remote.send(()).await.unwrap();
}

/// [`App`], with kernels that have a host API client. It counts the
/// `create_subshell_request`s that reach them: a server asks for one before
/// it opens its host comm.
#[derive(Default)]
struct HostApp {
    subshells: Arc<AtomicUsize>,
}

struct CountSubshells(Arc<dyn TransportSink>, Arc<AtomicUsize>);

#[async_trait]
impl TransportSink for CountSubshells {
    async fn send(&self, channel: Channel, msg: Message) -> ganymede_kernel_host::Result<()> {
        if msg.msg_type() == "create_subshell_request" {
            self.1.fetch_add(1, Ordering::SeqCst);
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
impl TransportFactory for HostApp {
    async fn connect(&self, _: &LaunchedKernel) -> ganymede_kernel_host::Result<KernelTransport> {
        let (mut host, side) = in_process_pair(256);
        FakeKernel::spawn_with_host(side, ReplyOrder::IdleThenReply);
        host.sink = Arc::new(CountSubshells(host.sink, self.subshells.clone()));
        Ok(host)
    }
}

/// Sends a request and returns its shell reply and what the cell printed.
/// With `until`, reads on until the printed text contains it: the host's
/// answer comes after the cell ends.
async fn request(
    ws: &mut Socket,
    msg_type: &str,
    content: Value,
    until: Option<&str>,
) -> (Value, String) {
    let msg = Message::new(msg_type, "sess-a", "u", &content);
    let frame = v1::encode(Channel::Shell, &msg).unwrap();
    ws.send(TMsg::Binary(frame.into())).await.unwrap();
    let (mut reply, mut printed) = (None, String::new());
    loop {
        if let Some(reply) = &reply {
            if until.is_none_or(|u| printed.contains(u) && printed.ends_with('\n')) {
                return (Value::clone(reply), printed);
            }
        }
        let (channel, got) = next_message(ws).await;
        if got.parent_id() != Some(msg.msg_id()) {
            continue;
        }
        if channel == Channel::Shell {
            reply = Some(got.content);
        } else if got.msg_type() == "stream" {
            printed.push_str(got.content["text"].as_str().unwrap());
        }
    }
}

async fn run_cell(ws: &mut Socket, code: &str, until: Option<&str>) -> String {
    let content = serde_json::to_value(ExecuteRequest::new(code)).unwrap();
    request(ws, "execute_request", content, until).await.1
}

/// The kernel's host calls are answered by the gateway, which runs it, not
/// by the server in front: that one would read this machine's notebooks
/// for code on the other (#1337).
async fn assert_the_gateway_answers(front: &str, kernel_id: &str) {
    // The comm opens once a server's boot has ended.
    for _ in 0..200 {
        let path = format!("/api/kernels/{kernel_id}");
        let (_, model) = call(front, "t", "GET", &path, None).await;
        if model["execution_state"] == "idle" {
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    let mut ws = channels(front, "t", kernel_id, "tab-a").await;
    let mut hello = String::new();
    for _ in 0..200 {
        hello = run_cell(&mut ws, "host-hello", Some("\n")).await;
        if hello != "no host\n" {
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    assert_ne!(hello, "no host\n", "the gateway's comm");

    // A comm from the front would be asked for within milliseconds of its
    // boot; give it a second to show up before the calls.
    let mut comms = 0;
    for _ in 0..50 {
        let content = json!({"target_name": "ganymede.host.v1"});
        let (reply, _) = request(&mut ws, "comm_info_request", content, None).await;
        comms = reply["comms"].as_object().unwrap().len();
        if comms > 1 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }

    let list = run_cell(&mut ws, "host notebooks.list {}", Some("host ")).await;
    assert!(list.contains("REMOTE.ipynb"), "{list}");
    assert!(!list.contains("LAPTOP.ipynb"), "{list}");
    let read = r#"host notebooks.read {"path":"LAPTOP.ipynb"}"#;
    let read = run_cell(&mut ws, read, Some("host ")).await;
    assert!(read.contains(r#""error""#), "{read}");
    assert!(!read.contains("laptop secret"), "{read}");
    assert_eq!(comms, 1, "one host comm, the gateway's");
}

#[tokio::test(flavor = "multi_thread")]
async fn the_gateway_alone_answers_its_kernels_host_calls() {
    let remote_root = tempfile::tempdir().unwrap();
    let front_root = tempfile::tempdir().unwrap();
    for (root, name, source) in [
        (&remote_root, "REMOTE.ipynb", "remote"),
        (&front_root, "LAPTOP.ipynb", "laptop secret"),
    ] {
        let nb = json!({"cells": [{"cell_type": "markdown", "id": "a", "metadata": {},
                                   "source": source}],
                        "metadata": {}, "nbformat": 4, "nbformat_minor": 5});
        std::fs::write(root.path().join(name), nb.to_string()).unwrap();
    }
    let subshells = Arc::new(AtomicUsize::new(0));
    let app = Arc::new(App);
    let (remote, stop_remote) = serve_with(
        config(remote_root.path(), "remote", "r"),
        Startup {
            kernelspecs: Some(app.clone() as _),
            provisioner: Some(app as _),
            transports: Some(Arc::new(HostApp {
                subshells: subshells.clone(),
            }) as _),
            ..Default::default()
        },
    )
    .await;
    let mut cfg = config(front_root.path(), "local", "t");
    cfg.gateway_url = Some(format!("http://{remote}/"));
    cfg.gateway_token = Some("r".into());
    let (local, stop_local) = serve(cfg, None).await;

    // The gateway's kernelspecs arrive once the first refresh has run.
    let mut kernel = (0, Value::Null);
    for _ in 0..100 {
        let body = Some(json!({"name": "local"}));
        kernel = call(&local, "t", "POST", "/api/kernels", body).await;
        if kernel.0 == 201 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert_eq!(kernel.0, 201, "{}", kernel.1);
    let id = kernel.1["id"].as_str().unwrap();
    assert_the_gateway_answers(&local, id).await;
    assert_eq!(
        subshells.load(Ordering::SeqCst),
        1,
        "only the gateway asked"
    );

    let restart = format!("/api/kernels/{id}/restart");
    let (code, body) = call(&local, "t", "POST", &restart, None).await;
    assert_eq!(code, 200, "{body}");
    assert_the_gateway_answers(&local, id).await;
    assert_eq!(
        subshells.load(Ordering::SeqCst),
        2,
        "one for each boot there"
    );

    stop_local.send(()).await.unwrap();
    stop_remote.send(()).await.unwrap();
}

#[tokio::test(flavor = "multi_thread")]
async fn lists_this_machines_kernels_beside_the_gateways_and_runs_each_there() {
    let root = tempfile::tempdir().unwrap();
    let (remote, stop_remote) = serve(
        config(root.path(), "remote", "sekrit-remote"),
        Some(Arc::new(App)),
    )
    .await;
    // This machine can run kernels too, through the app's in-process ones.
    let app = Arc::new(App);
    let mut cfg = config(root.path(), "local", "t");
    cfg.gateway_url = Some(format!("http://{remote}/"));
    cfg.gateway_token = Some("sekrit-remote".into());
    cfg.kernelspec_roots = vec![kernelspec_root(root.path(), "here")];
    let (local, stop_local) = serve_with(
        cfg,
        Startup {
            provisioner: Some(app.clone() as Arc<dyn Provisioner>),
            transports: Some(app as Arc<dyn TransportFactory>),
            ..Default::default()
        },
    )
    .await;

    // Both lists, once the first refresh has run.
    let mut specs = Value::Null;
    for _ in 0..50 {
        specs = call(&local, "t", "GET", "/api/kernelspecs", None).await.1;
        // Both lists in one answer: the first refresh runs beside startup.
        if specs["kernelspecs"]["here"].is_object() && specs["kernelspecs"]["local"].is_object() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    assert!(
        specs["kernelspecs"]["here"].is_object(),
        "this machine's kernels are listed too: {specs}"
    );
    assert_eq!(
        specs["kernelspecs"]["local"]["gateway"], true,
        "the gateway's spec says where it runs: {specs}"
    );
    assert!(
        specs["kernelspecs"]["here"].get("gateway").is_none(),
        "a local spec says nothing: {specs}"
    );
    assert_eq!(specs["gateway"]["reachable"], true, "{specs}");
    assert_eq!(specs["gateway"]["error"], Value::Null, "{specs}");
    // The URL's host alone: no port needed, nothing path, query or token.
    assert_eq!(specs["gateway"]["name"], "127.0.0.1", "{specs}");
    let body = specs.to_string();
    assert!(!body.contains("sekrit-remote"), "no token: {body}");

    // A local-only spec launches here; a gateway spec launches there.
    let (code, kernel) = call(
        &local,
        "t",
        "POST",
        "/api/kernels",
        Some(json!({"name": "here"})),
    )
    .await;
    assert_eq!(code, 201, "{kernel}");
    let (rc, on_remote) = call(&remote, "sekrit-remote", "GET", "/api/kernels", None).await;
    assert_eq!(
        on_remote.as_array().map(|a| a.len()),
        Some(0),
        "the local kernel runs here: {rc} {on_remote}"
    );

    let (code, kernel) = call(
        &local,
        "t",
        "POST",
        "/api/kernels",
        Some(json!({"name": "local"})),
    )
    .await;
    assert_eq!(code, 201, "{kernel}");
    let (_, on_remote) = call(&remote, "sekrit-remote", "GET", "/api/kernels", None).await;
    assert_eq!(
        on_remote.as_array().unwrap().len(),
        1,
        "the gateway's kernel runs there: {on_remote}"
    );

    stop_local.send(()).await.unwrap();
    stop_remote.send(()).await.unwrap();
}

#[tokio::test(flavor = "multi_thread")]
async fn an_unreachable_gateway_still_lists_local_kernels_and_says_why() {
    let root = tempfile::tempdir().unwrap();
    // A port that nothing listens on, once this listener goes.
    let port = std::net::TcpListener::bind("127.0.0.1:0")
        .unwrap()
        .local_addr()
        .unwrap()
        .port();
    let app = Arc::new(App);
    let mut cfg = config(root.path(), "local", "t");
    cfg.gateway_url = Some(format!("http://127.0.0.1:{port}/secret-base/"));
    cfg.gateway_token = Some("tok-sekrit".into());
    cfg.gateway_name = Some("workmbp".into());
    cfg.kernelspec_roots = vec![kernelspec_root(root.path(), "here")];
    let (local, stop_local) = serve_with(
        cfg,
        Startup {
            provisioner: Some(app.clone() as Arc<dyn Provisioner>),
            transports: Some(app as Arc<dyn TransportFactory>),
            ..Default::default()
        },
    )
    .await;

    let mut specs = Value::Null;
    for _ in 0..100 {
        specs = call(&local, "t", "GET", "/api/kernelspecs", None).await.1;
        if specs["gateway"]["error"].is_string() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert!(
        specs["kernelspecs"]["here"].is_object(),
        "the local kernels are listed with the gateway down: {specs}"
    );
    assert_eq!(specs["gateway"]["name"], "workmbp", "{specs}");
    assert_eq!(specs["gateway"]["reachable"], false, "{specs}");
    let error = specs["gateway"]["error"].as_str().unwrap();
    assert!(!error.is_empty(), "{specs}");
    // Neither the token nor the URL's path is reported.
    let body = specs.to_string();
    assert!(!body.contains("tok-sekrit"), "{body}");
    assert!(!body.contains("secret-base"), "{body}");

    stop_local.send(()).await.unwrap();
}

/// A server that offers a password login and says no to every password; its
/// address and how many logins were posted.
async fn refusing_login() -> (String, Arc<AtomicUsize>) {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap().to_string();
    let posts = Arc::new(AtomicUsize::new(0));
    let count = posts.clone();
    let page = || async { ([("set-cookie", "_xsrf=abc; Path=/")], "<form>login</form>") };
    let app = axum::Router::new().route(
        "/login",
        axum::routing::get(page).post(move || {
            count.fetch_add(1, Ordering::SeqCst);
            async { "<form>invalid password</form>" }
        }),
    );
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    (addr, posts)
}

/// `gateway_password` logs in at the gateway, and `/api/kernelspecs` says
/// when it is refused (#1276).
#[tokio::test(flavor = "multi_thread")]
async fn a_refused_gateway_password_is_reported() {
    let root = tempfile::tempdir().unwrap();
    let (remote, posts) = refusing_login().await;
    let mut cfg = config(root.path(), "local", "t");
    cfg.gateway_url = Some(format!("http://{remote}/"));
    cfg.gateway_password = Some("not-it-sekrit".into());
    // An empty token is none, not a second credential.
    cfg.gateway_token = Some(String::new());
    assert!(!format!("{cfg:?}").contains("not-it-sekrit"));
    check_startup(&cfg).unwrap();
    let app = Arc::new(App);
    let (local, stop) = serve(cfg, Some(app)).await;

    let mut specs = Value::Null;
    for _ in 0..100 {
        specs = call(&local, "t", "GET", "/api/kernelspecs", None).await.1;
        if specs["gateway"]["error"].is_string() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert_eq!(
        specs["gateway"]["error"], "gateway refused the password",
        "{specs}"
    );
    assert!(!specs.to_string().contains("sekrit"), "{specs}");
    assert_eq!(posts.load(Ordering::SeqCst), 1);
    stop.send(()).await.unwrap();
}

/// A token and a password for the gateway stop the server from starting,
/// without either value being said.
#[tokio::test]
async fn a_gateway_token_and_password_together_are_an_error() {
    let root = tempfile::tempdir().unwrap();
    let mut cfg = config(root.path(), "local", "t");
    cfg.gateway_url = Some("http://127.0.0.1:1/".into());
    cfg.gateway_token = Some("tok-sekrit".into());
    cfg.gateway_password = Some("pw-sekrit".into());
    temp_data_dir();
    let started = tokio::time::timeout(
        Duration::from_secs(10),
        ganymede_server::serve::run_with(cfg.clone(), Startup::default()),
    )
    .await
    .expect("the server started");
    for error in [check_startup(&cfg).unwrap_err(), started.unwrap_err()] {
        let error = format!("{error:#}");
        assert!(
            error.contains("gateway_token") && error.contains("gateway_password"),
            "{error}"
        );
        assert!(!error.contains("sekrit"), "{error}");
    }
}
