//! A gateway that logs in with a password (#1276), against a stand-in for
//! `jupyter_server`'s login and kernel routes. A real `jupyter_server` is
//! in `stock_jupyter.rs`.

use axum::extract::{Request, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use ganymede_gateway::Gateway;
use ganymede_kernel_host::{KernelspecSource, LaunchOptions, Provisioner, TransportFactory};
use serde_json::json;
use std::collections::HashSet;
use std::sync::{Arc, Mutex};
use std::time::Duration;

const PASSWORD: &str = "pw with s&=cret";
/// `PASSWORD` as the login form sends it.
const ENCODED: &str = "pw+with+s%26%3Dcret";
const COOKIE: &str = "jupyterlike-session";

/// What the stand-in does, and what it has seen. `GET login` sets `_xsrf`;
/// `POST login` with the password and that token answers 302 and a session
/// cookie; the API wants the cookie and a matching `X-XSRFToken`.
#[derive(Default)]
struct Jl {
    password: String,
    issued: u32,
    sessions: HashSet<String>,
    gets: u32,
    posts: u32,
    /// Method, path and headers of each request but the login's.
    api: Vec<(String, String, HeaderMap)>,
    /// The API turns every session down.
    deny: bool,
    /// `GET login` answers this instead of 200.
    page_status: Option<u16>,
    /// `POST login` takes this long to answer.
    post_delay: Duration,
    /// `POST login` answers this whatever the password.
    post_status: Option<u16>,
    /// The API redirects a request here, a good session or not.
    redirect: Option<String>,
    /// The API answers 500, repeating the cookies and the password.
    echo: Option<Echo>,
    /// The session cookie's value is quoted, as Tornado quotes one with a
    /// `=` in it.
    quoted: bool,
    /// The websocket handshake answers this.
    ws_status: Option<u16>,
    /// Websocket handshakes asked for.
    handshakes: u32,
}

#[derive(Clone, Copy)]
enum Echo {
    /// A body of plain text.
    Text,
    /// A JSON body's `message`.
    Message,
    /// A `message` whose 200th character is within the password.
    LongPassword,
    /// The same, within the session cookie.
    LongCookie,
}

type Shared = Arc<Mutex<Jl>>;

fn cookie(headers: &HeaderMap, name: &str) -> Option<String> {
    let line = headers.get("cookie")?.to_str().ok()?;
    line.split("; ")
        .find_map(|c| c.strip_prefix(&format!("{name}=")))
        .map(String::from)
}

async fn login_page(State(jl): State<Shared>) -> Response {
    let (status, xsrf) = {
        let mut s = jl.lock().unwrap();
        s.gets += 1;
        s.issued += 1;
        (
            s.page_status.unwrap_or(200),
            format!("xsrf-{:04}", s.issued),
        )
    };
    (
        StatusCode::from_u16(status).unwrap(),
        [("set-cookie", format!("_xsrf={xsrf}; Path=/"))],
        "<form>login</form>",
    )
        .into_response()
}

async fn login(State(jl): State<Shared>, req: Request) -> Response {
    let (parts, body) = req.into_parts();
    let body = axum::body::to_bytes(body, 1 << 16).await.unwrap();
    let form: Vec<(String, String)> =
        reqwest::Url::parse(&format!("http://x/?{}", String::from_utf8_lossy(&body)))
            .unwrap()
            .query_pairs()
            .map(|(k, v)| (k.into_owned(), v.into_owned()))
            .collect();
    let field = |n: &str| form.iter().find(|(k, _)| k == n).map(|(_, v)| v.clone());
    let delay = {
        let mut s = jl.lock().unwrap();
        s.posts += 1;
        s.post_delay
    };
    tokio::time::sleep(delay).await;
    let mut s = jl.lock().unwrap();
    if let Some(status) = s.post_status {
        return StatusCode::from_u16(status).unwrap().into_response();
    }
    if field("password").as_deref() != Some(&s.password)
        || field("_xsrf") != cookie(&parts.headers, "_xsrf")
    {
        return "<form>login: invalid password</form>".into_response();
    }
    s.issued += 1;
    let mut id = format!("session-{:04}", s.issued);
    if s.quoted {
        id = format!("\"2|1:0|{id}|ab==\"");
    }
    s.sessions.insert(id.clone());
    (
        StatusCode::FOUND,
        [
            ("location", "/".to_string()),
            ("set-cookie", format!("{COOKIE}={id}; Path=/")),
        ],
    )
        .into_response()
}

/// `secret` as a server may repeat it: as it is and without the quotes
/// around it, JSON-escaped, form-encoded and percent-encoded.
fn forms(secret: &str) -> Vec<String> {
    let json = serde_json::Value::from(secret).to_string();
    let form: String = reqwest::Url::parse_with_params("http://x/", [("a", secret)])
        .unwrap()
        .query()
        .unwrap()[2..]
        .into();
    vec![
        secret.into(),
        secret.trim_matches('"').into(),
        json[1..json.len() - 1].into(),
        form.replace('+', "%20"),
        form,
    ]
}

/// Records the request and says why it is not let in, if it isn't.
fn gate(jl: &Shared, method: &str, path: &str, headers: &HeaderMap) -> Option<Response> {
    let mut s = jl.lock().unwrap();
    s.api.push((method.into(), path.into(), headers.clone()));
    if let Some(location) = &s.redirect {
        return Some((StatusCode::FOUND, [("location", location.clone())]).into_response());
    }
    let session = cookie(headers, COOKIE).is_some_and(|c| s.sessions.contains(&c));
    let xsrf = cookie(headers, "_xsrf");
    let sent = headers.get("x-xsrftoken").and_then(|v| v.to_str().ok());
    if s.deny || !session || xsrf.is_none() || xsrf.as_deref() != sent {
        return Some(StatusCode::FORBIDDEN.into_response());
    }
    if let Some(echo) = s.echo {
        let secrets = [
            headers["cookie"].to_str().unwrap().to_string(),
            cookie(headers, COOKIE).unwrap(),
            xsrf.unwrap(),
            s.password.clone(),
        ];
        let all: Vec<String> = secrets.iter().flat_map(|s| forms(s)).collect();
        let text = format!("then {}", all.join(" and "));
        let status = StatusCode::INTERNAL_SERVER_ERROR;
        let long = |secret: &str| {
            let text = format!("{}{secret} end", "x".repeat(196));
            (status, axum::Json(json!({ "message": text }))).into_response()
        };
        return Some(match echo {
            Echo::LongPassword => long(&secrets[3]),
            Echo::LongCookie => long(&secrets[1]),
            Echo::Text => (status, text).into_response(),
            Echo::Message => (status, axum::Json(json!({ "message": text }))).into_response(),
        });
    }
    None
}

async fn api(State(jl): State<Shared>, req: Request) -> Response {
    let (method, path) = (req.method().to_string(), req.uri().path().to_string());
    if let Some(no) = gate(&jl, &method, &path, req.headers()) {
        return no;
    }
    match (method.as_str(), path.as_str()) {
        ("GET", "/api/kernelspecs") => axum::Json(json!({
            "default": "fake",
            "kernelspecs": {"fake": {"spec": {
                "argv": [], "display_name": "Fake", "language": "fake",
            }}},
        }))
        .into_response(),
        ("POST", "/api/kernels") => {
            (StatusCode::CREATED, axum::Json(json!({"id": "k1"}))).into_response()
        }
        _ => StatusCode::NO_CONTENT.into_response(),
    }
}

async fn channels(
    State(jl): State<Shared>,
    ws: axum::extract::ws::WebSocketUpgrade,
    parts: axum::http::request::Parts,
) -> Response {
    let status = {
        let mut s = jl.lock().unwrap();
        s.handshakes += 1;
        s.ws_status
    };
    if let Some(status) = status {
        return StatusCode::from_u16(status).unwrap().into_response();
    }
    if let Some(no) = gate(&jl, "GET", parts.uri.path(), &parts.headers) {
        return no;
    }
    ws.protocols(["v1.kernel.websocket.jupyter.org"])
        .on_upgrade(|mut socket| async move { while socket.recv().await.is_some() {} })
}

/// Serves `app` on a port of its own; its `http://host:port/`.
async fn serve(app: axum::Router) -> String {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    format!("http://{addr}/")
}

async fn jupyterlike() -> (String, Shared) {
    let jl: Shared = Arc::new(Mutex::new(Jl {
        password: PASSWORD.into(),
        ..Default::default()
    }));
    let app = axum::Router::new()
        .route("/login", axum::routing::get(login_page).post(login))
        .route("/api/kernels/k1/channels", axum::routing::get(channels))
        .fallback(api)
        .with_state(jl.clone());
    (serve(app).await, jl)
}

fn counts(jl: &Shared) -> (u32, u32) {
    let s = jl.lock().unwrap();
    (s.gets, s.posts)
}

/// The server forgets every session, as a restart or an expiry does.
fn expire(jl: &Shared) {
    jl.lock().unwrap().sessions.clear();
}

fn error(gateway: &Gateway) -> String {
    gateway.status().error.expect("an error")
}

/// Nothing of the password or a session.
fn assert_no_secret(text: &str) {
    for secret in [PASSWORD, ENCODED, "session-", "xsrf-"] {
        assert!(!text.contains(secret), "{secret:?} in {text:?}");
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn the_session_is_sent_and_never_authorization() {
    let (url, jl) = jupyterlike().await;
    let gateway = Gateway::with_password(&url, PASSWORD).unwrap();
    assert_eq!(counts(&jl), (0, 0), "no request yet");
    gateway.refresh().await.unwrap();
    let spec = gateway.list().unwrap().remove(0);
    let launched = gateway
        .launch(&spec, LaunchOptions::default())
        .await
        .unwrap();
    let transport = gateway.connect(&launched).await.unwrap();
    launched.process.interrupt().await.unwrap();
    launched.process.kill().await.unwrap();
    drop(transport);
    assert_eq!(counts(&jl), (1, 1), "one login for them all");

    let api = jl.lock().unwrap().api.clone();
    let asked: Vec<_> = api.iter().map(|(m, p, _)| format!("{m} {p}")).collect();
    assert_eq!(
        asked,
        [
            "GET /api/kernelspecs",
            "POST /api/kernels",
            "GET /api/kernels/k1/channels",
            "POST /api/kernels/k1/interrupt",
            "DELETE /api/kernels/k1",
        ]
    );
    for (_, path, headers) in &api {
        assert!(headers.get("authorization").is_none(), "{path}");
        assert!(cookie(headers, COOKIE).is_some(), "{path}");
        assert_eq!(headers["x-xsrftoken"], "xsrf-0001", "{path}");
        assert_eq!(headers["ganymede-client"], "ganymede-gateway", "{path}");
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn an_ended_session_is_replaced_once_for_a_request() {
    let (url, jl) = jupyterlike().await;
    let gateway = Gateway::with_password(&url, PASSWORD).unwrap();
    gateway.refresh().await.unwrap();
    expire(&jl);
    // A change, sent again with its body.
    let spec = gateway.list().unwrap().remove(0);
    gateway
        .launch(&spec, LaunchOptions::default())
        .await
        .unwrap();
    assert_eq!(counts(&jl), (2, 2));
}

#[tokio::test(flavor = "multi_thread")]
async fn an_ended_session_is_replaced_once_for_the_websocket() {
    let (url, jl) = jupyterlike().await;
    let gateway = Gateway::with_password(&url, PASSWORD).unwrap();
    gateway.refresh().await.unwrap();
    let spec = gateway.list().unwrap().remove(0);
    let launched = gateway
        .launch(&spec, LaunchOptions::default())
        .await
        .unwrap();
    expire(&jl);
    gateway.connect(&launched).await.unwrap();
    assert_eq!(counts(&jl), (2, 2));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_server_that_denies_every_session_costs_one_login_per_delay() {
    let (url, jl) = jupyterlike().await;
    // One that never accepted the session: no login is made again.
    jl.lock().unwrap().deny = true;
    let gateway = Gateway::with_password(&url, PASSWORD).unwrap();
    for _ in 0..3 {
        gateway.refresh().await.unwrap_err();
    }
    assert!(error(&gateway).contains("403"), "{}", error(&gateway));
    assert_eq!(counts(&jl), (1, 1));

    // One that did, and then denies all: one more.
    jl.lock().unwrap().deny = false;
    gateway.refresh().await.unwrap();
    jl.lock().unwrap().deny = true;
    for _ in 0..4 {
        gateway.refresh().await.unwrap_err();
    }
    assert!(error(&gateway).contains("403"), "{}", error(&gateway));
    assert_eq!(counts(&jl), (2, 2));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_wrong_password_is_sent_once() {
    let (url, jl) = jupyterlike().await;
    // No delay: only the gateway's memory of the answer holds it back.
    let gateway = Gateway::with_password(&url, "wrong-password")
        .unwrap()
        .with_login_retry_delay(Duration::ZERO);
    for _ in 0..3 {
        gateway.refresh().await.unwrap_err();
        assert_eq!(error(&gateway), "gateway refused the password");
    }
    // Not even once the server would take it.
    jl.lock().unwrap().password = "wrong-password".into();
    gateway.refresh().await.unwrap_err();
    assert_eq!(counts(&jl), (1, 1));
    assert!(jl.lock().unwrap().api.is_empty());
}

#[tokio::test(flavor = "multi_thread")]
async fn a_401_or_403_to_the_login_is_final_too() {
    for status in [401, 403] {
        let (url, jl) = jupyterlike().await;
        jl.lock().unwrap().post_status = Some(status);
        let gateway = Gateway::with_password(&url, PASSWORD)
            .unwrap()
            .with_login_retry_delay(Duration::ZERO);
        gateway.refresh().await.unwrap_err();
        gateway.refresh().await.unwrap_err();
        assert_eq!(error(&gateway), "gateway refused the password");
        assert_eq!(counts(&jl), (1, 1), "{status}");
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_password_changed_under_a_session_is_refused_once() {
    let (url, jl) = jupyterlike().await;
    let gateway = Gateway::with_password(&url, PASSWORD)
        .unwrap()
        .with_login_retry_delay(Duration::ZERO);
    gateway.refresh().await.unwrap();
    expire(&jl);
    jl.lock().unwrap().password = "changed".into();
    for _ in 0..3 {
        gateway.refresh().await.unwrap_err();
        assert_eq!(error(&gateway), "gateway refused the password");
    }
    assert_eq!(counts(&jl), (2, 2));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_login_that_fails_otherwise_is_tried_again() {
    for (page, post) in [
        (Some(502), None),
        (Some(404), None),
        (None, Some(502)),
        (None, Some(429)),
        (None, Some(404)),
    ] {
        let (url, jl) = jupyterlike().await;
        {
            let mut s = jl.lock().unwrap();
            s.page_status = page;
            s.post_status = post;
        }
        let gateway = Gateway::with_password(&url, PASSWORD)
            .unwrap()
            .with_login_retry_delay(Duration::ZERO);
        gateway.refresh().await.unwrap_err();
        let e = error(&gateway);
        let status = page.or(post).unwrap().to_string();
        assert!(e.contains(&status) && !e.contains("refused"), "{e}");
        assert_no_secret(&e);
        {
            let mut s = jl.lock().unwrap();
            s.page_status = None;
            s.post_status = None;
        }
        gateway.refresh().await.unwrap();
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_failed_login_waits_out_the_delay() {
    let (url, jl) = jupyterlike().await;
    jl.lock().unwrap().post_status = Some(502);
    let gateway = Gateway::with_password(&url, PASSWORD).unwrap();
    gateway.refresh().await.unwrap_err();
    jl.lock().unwrap().post_status = None;
    gateway.refresh().await.unwrap_err();
    assert_eq!(counts(&jl), (1, 1));
}

#[tokio::test(flavor = "multi_thread")]
async fn no_redirect_is_followed() {
    // Another host, which records what reaches it.
    let hits = Arc::new(Mutex::new(0));
    let count = hits.clone();
    let elsewhere = serve(axum::Router::new().fallback(move || {
        *count.lock().unwrap() += 1;
        async { "{}" }
    }))
    .await;
    let (url, jl) = jupyterlike().await;
    let gateway = Gateway::with_password(&url, PASSWORD).unwrap();
    gateway.refresh().await.unwrap();
    for location in [
        format!("{elsewhere}api/kernelspecs"),
        format!("{elsewhere}login"),
    ] {
        jl.lock().unwrap().redirect = Some(location);
        gateway.refresh().await.unwrap_err();
        assert!(error(&gateway).contains("302"), "{}", error(&gateway));
    }
    assert_eq!(*hits.lock().unwrap(), 0);
    assert_eq!(counts(&jl), (1, 1), "another host's login is not ours");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_redirect_to_login_ends_the_session() {
    let (url, jl) = jupyterlike().await;
    let gateway = Gateway::with_password(&url, PASSWORD).unwrap();
    gateway.refresh().await.unwrap();
    jl.lock().unwrap().redirect = Some("/login?next=%2Fapi".into());
    gateway.refresh().await.unwrap_err();
    assert!(
        error(&gateway).contains("redirected to the login page"),
        "{}",
        error(&gateway)
    );
    assert_eq!(counts(&jl), (2, 2));
}

#[tokio::test(flavor = "multi_thread")]
async fn requests_that_arrive_together_share_one_login() {
    let (url, jl) = jupyterlike().await;
    let gateway = Arc::new(Gateway::with_password(&url, PASSWORD).unwrap());
    let all: Vec<_> = (0..8)
        .map(|_| {
            let g = gateway.clone();
            tokio::spawn(async move { g.refresh().await })
        })
        .collect();
    for r in all {
        r.await.unwrap().unwrap();
    }
    assert_eq!(counts(&jl), (1, 1));
}

#[tokio::test(flavor = "multi_thread")]
async fn what_the_server_repeats_has_no_password_or_cookie() {
    let password = r#"a "quoted" pass word"#;
    for echo in [Echo::Text, Echo::Message] {
        let (url, jl) = jupyterlike().await;
        {
            let mut s = jl.lock().unwrap();
            s.password = password.into();
            s.quoted = true;
            s.echo = Some(echo);
        }
        let gateway = Gateway::with_password(&url, password).unwrap();
        let e = gateway.refresh().await.unwrap_err().to_string();
        for text in [e, error(&gateway)] {
            match echo {
                // Nothing of a body that isn't a JSON `message`.
                Echo::Text => assert!(
                    text.ends_with("/api/kernelspecs: 500 Internal Server Error"),
                    "{text}"
                ),
                _ => assert!(text.contains("500 Internal Server Error then"), "{text}"),
            }
            for secret in ["quoted", "word", "session-", "xsrf-"] {
                assert!(!text.contains(secret), "not taken out: {text:?}");
            }
        }
    }
}

/// A long message is cut after the secrets are taken out: one that crosses
/// the cut would lose its end, and not be found.
#[tokio::test(flavor = "multi_thread")]
async fn no_part_of_a_secret_is_left_where_a_message_is_cut() {
    for echo in [Echo::LongPassword, Echo::LongCookie] {
        let (url, jl) = jupyterlike().await;
        jl.lock().unwrap().echo = Some(echo);
        let gateway = Gateway::with_password(&url, PASSWORD).unwrap();
        gateway.refresh().await.unwrap_err();
        let e = error(&gateway);
        assert!(
            e.ends_with(&format!(" {} end", "x".repeat(196))),
            "nothing between the two: {e}"
        );
    }
}

/// A client that goes away takes its request with it, not the server's
/// answer to the password.
#[tokio::test(flavor = "multi_thread")]
async fn a_request_dropped_during_the_login_does_not_lose_the_refusal() {
    let (url, jl) = jupyterlike().await;
    {
        let mut s = jl.lock().unwrap();
        s.password = "changed".into();
        s.post_delay = Duration::from_millis(600);
    }
    let gateway = Gateway::with_password(&url, PASSWORD)
        .unwrap()
        .with_login_retry_delay(Duration::ZERO);
    let begun = async {
        while counts(&jl).1 == 0 {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    };
    tokio::select! {
        _ = gateway.refresh() => panic!("the login was not slow"),
        () = begun => {}
    }
    for _ in 0..2 {
        gateway.refresh().await.unwrap_err();
        assert_eq!(error(&gateway), "gateway refused the password");
    }
    assert_eq!(counts(&jl), (1, 1));
}

/// The same for the login that replaces an ended session, over REST and
/// for the websocket.
#[tokio::test(flavor = "multi_thread")]
async fn a_request_dropped_during_a_second_login_does_not_lose_the_refusal() {
    for websocket in [false, true] {
        let (gateway, kernel, jl) = launched(Some(Duration::ZERO)).await;
        expire(&jl);
        {
            let mut s = jl.lock().unwrap();
            s.password = "changed".into();
            s.post_delay = Duration::from_millis(600);
        }
        let begun = async {
            while counts(&jl).1 < 2 {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        };
        let request = async {
            if websocket {
                drop(gateway.connect(&kernel).await);
            } else {
                drop(gateway.refresh().await);
            }
        };
        tokio::select! {
            () = request => panic!("the login was not slow"),
            () = begun => {}
        }
        for _ in 0..2 {
            gateway.refresh().await.unwrap_err();
            assert_eq!(error(&gateway), "gateway refused the password");
        }
        assert_eq!(counts(&jl), (2, 2), "websocket: {websocket}");
    }
}

/// Without a password a redirect is followed, as it always was.
#[tokio::test(flavor = "multi_thread")]
async fn a_token_gateway_follows_a_redirect() {
    let url = serve(
        axum::Router::new()
            .route(
                "/api/kernelspecs",
                axum::routing::get(|| async { axum::response::Redirect::temporary("/moved") }),
            )
            .route(
                "/moved",
                axum::routing::get(|| async { axum::Json(json!({"kernelspecs": {}})) }),
            ),
    )
    .await;
    Gateway::new(&url, None).unwrap().refresh().await.unwrap();
}

/// A gateway whose kernel is launched, so it has a session the server has
/// accepted.
async fn launched(
    retry_delay: Option<Duration>,
) -> (Gateway, ganymede_kernel_host::LaunchedKernel, Shared) {
    let (url, jl) = jupyterlike().await;
    let mut gateway = Gateway::with_password(&url, PASSWORD).unwrap();
    if let Some(delay) = retry_delay {
        gateway = gateway.with_login_retry_delay(delay);
    }
    gateway.refresh().await.unwrap();
    let spec = gateway.list().unwrap().remove(0);
    let launched = gateway
        .launch(&spec, LaunchOptions::default())
        .await
        .unwrap();
    (gateway, launched, jl)
}

/// The error of a websocket that isn't opened. It doesn't wait for one
/// that is retried for ever.
async fn refused(gateway: &Gateway, launched: &ganymede_kernel_host::LaunchedKernel) -> String {
    tokio::time::timeout(Duration::from_secs(5), gateway.connect(launched))
        .await
        .expect("an answer")
        .err()
        .expect("refused")
        .to_string()
}

#[tokio::test(flavor = "multi_thread")]
async fn a_handshake_that_fails_otherwise_makes_no_login() {
    let (gateway, kernel, jl) = launched(None).await;
    jl.lock().unwrap().ws_status = Some(404);
    let e = refused(&gateway, &kernel).await;
    assert!(e.contains("404"), "{e}");
    assert_eq!(counts(&jl), (1, 1));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_password_changed_under_a_session_is_said_for_the_websocket() {
    let (gateway, kernel, jl) = launched(Some(Duration::ZERO)).await;
    expire(&jl);
    jl.lock().unwrap().password = "changed".into();
    for _ in 0..2 {
        let e = refused(&gateway, &kernel).await;
        assert!(e.ends_with("gateway refused the password"), "{e}");
    }
    assert_eq!(counts(&jl), (2, 2));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_refused_handshake_costs_one_login_per_delay() {
    let (gateway, kernel, jl) = launched(None).await;
    jl.lock().unwrap().ws_status = Some(403);
    let e = refused(&gateway, &kernel).await;
    assert!(e.contains("403"), "{e}");
    assert_eq!(counts(&jl), (2, 2));
    // The new session is accepted, so only the delay holds the next back,
    // and the server's own answer is returned.
    gateway.refresh().await.unwrap();
    let e = refused(&gateway, &kernel).await;
    assert!(e.contains("403"), "{e}");
    assert_eq!(counts(&jl), (2, 2));
    assert_eq!(jl.lock().unwrap().handshakes, 3);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_server_that_refuses_every_handshake_gets_one_more_login() {
    let (gateway, kernel, jl) = launched(Some(Duration::ZERO)).await;
    jl.lock().unwrap().ws_status = Some(403);
    let e = refused(&gateway, &kernel).await;
    assert!(e.contains("403"), "{e}");
    assert_eq!(counts(&jl), (2, 2));
    assert_eq!(jl.lock().unwrap().handshakes, 2);
}

/// A launched kernel on a gateway that has no session, and may log in again
/// for a turned down one: the next handshake is the first use of a new one.
async fn without_a_session(
    delay: Duration,
) -> (Gateway, ganymede_kernel_host::LaunchedKernel, Shared) {
    let (gateway, kernel, jl) = launched(Some(delay)).await;
    expire(&jl);
    jl.lock().unwrap().post_status = Some(502);
    gateway.refresh().await.unwrap_err();
    jl.lock().unwrap().post_status = None;
    tokio::time::sleep(delay).await;
    (gateway, kernel, jl)
}

#[tokio::test(flavor = "multi_thread")]
async fn a_fresh_session_never_accepted_is_not_replaced_for_the_websocket() {
    // Long enough that the session is still fresh on a busy machine.
    let (gateway, kernel, jl) = without_a_session(Duration::from_secs(3)).await;
    let before = counts(&jl);
    jl.lock().unwrap().ws_status = Some(403);
    let e = refused(&gateway, &kernel).await;
    assert!(e.contains("403"), "{e}");
    assert_eq!(counts(&jl), (before.0 + 1, before.1 + 1));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_good_handshake_accepts_the_session() {
    let (gateway, kernel, jl) = without_a_session(Duration::from_millis(500)).await;
    let _transport = gateway.connect(&kernel).await.unwrap();
    let before = counts(&jl);
    // Turned down while fresh: replaced, as it was accepted.
    jl.lock().unwrap().ws_status = Some(403);
    refused(&gateway, &kernel).await;
    assert_eq!(counts(&jl), (before.0 + 1, before.1 + 1));
}

/// [`Gateway::refresh`]'s error, without waiting for a request that is sent
/// for ever.
async fn refresh_error(gateway: &Gateway) -> String {
    tokio::time::timeout(Duration::from_secs(5), gateway.refresh())
        .await
        .expect("an answer")
        .expect_err("refused")
        .to_string()
}

#[tokio::test(flavor = "multi_thread")]
async fn a_server_that_refuses_every_request_gets_one_more_login() {
    let (gateway, _kernel, jl) = launched(Some(Duration::ZERO)).await;
    jl.lock().unwrap().deny = true;
    let e = refresh_error(&gateway).await;
    assert!(e.contains("403"), "{e}");
    assert_eq!(counts(&jl), (2, 2));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_request_refused_again_within_the_delay_gets_the_servers_answer() {
    let (gateway, _kernel, jl) = launched(None).await;
    jl.lock().unwrap().deny = true;
    refresh_error(&gateway).await;
    jl.lock().unwrap().deny = false;
    gateway.refresh().await.unwrap();
    jl.lock().unwrap().deny = true;
    let e = refresh_error(&gateway).await;
    assert!(e.contains("403"), "{e}");
    assert_eq!(counts(&jl), (2, 2));
}

#[test]
fn an_empty_password_or_a_user_in_the_url_is_an_error() {
    assert!(Gateway::with_password("http://h/", "").is_err());
    for url in [
        "http://someone@h/",
        "http://:hunter2@h/",
        "http://someone:hunter2@h/",
    ] {
        let e = Gateway::with_password(url, "pw")
            .err()
            .expect("refused")
            .to_string();
        assert!(!e.contains("hunter2"), "{e}");
    }
}
