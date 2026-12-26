//! `gateway_url`: the server's kernels run on another Jupyter server (here
//! a second Ganymede server with in-process kernels).
#![cfg(feature = "gateway")]

use async_trait::async_trait;
use futures::{SinkExt, StreamExt};
use ganymede_kernel_host::protocol::{content::ExecuteRequest, ws::v1, Channel, Message};
use ganymede_kernel_host::testing::{FakeKernel, ReplyOrder};
use ganymede_kernel_host::{
    in_process, in_process_pair, KernelTransport, Kernelspec, KernelspecSource, LaunchOptions,
    LaunchedKernel, Provisioner, TransportFactory,
};
use ganymede_server::config::Config;
use ganymede_server::serve::{run_with, Startup};
use serde_json::{json, Value};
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

/// Reads until the `execute_reply` to `request`. No other request's reply
/// may arrive on the way.
async fn own_reply(ws: &mut Socket, request: &Message) {
    loop {
        let frame = tokio::time::timeout(Duration::from_secs(10), ws.next())
            .await
            .expect("an execute_reply in time")
            .unwrap()
            .unwrap();
        let TMsg::Binary(b) = frame else { continue };
        let (channel, msg) = v1::decode(&b).unwrap();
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
