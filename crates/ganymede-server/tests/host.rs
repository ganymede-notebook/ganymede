//! The host API's server side (`docs/host-api.md`): what a kernel's
//! notebook calls read, and which paths a grant lets through.

use async_trait::async_trait;
use ganymede_api::{
    KernelManager, KernelManagerConfig, SessionCreate, SessionManager, StaticKernelspecs,
    TransportFactory,
};
use ganymede_contents::FsOptions;
use ganymede_host::{Caller, Responder};
use ganymede_kernel_host::protocol::ConnectionInfo;
use ganymede_kernel_host::testing::{FakeKernel, ReplyOrder};
use ganymede_kernel_host::{
    attach, in_process_pair, KernelTransport, Kernelspec, LaunchOptions, LaunchedKernel,
    Provisioner,
};
use ganymede_server::host::Owner;
use ganymede_server::host::{HostApi, HostConfig};
use ganymede_server::{build_router, AppState};
use serde_json::{json, Value};
use std::sync::Arc;
use std::time::{Duration, Instant};

const TOKEN: &str = "test-token";

struct FakeProvisioner;
#[async_trait]
impl Provisioner for FakeProvisioner {
    async fn launch(
        &self,
        _: &Kernelspec,
        _: LaunchOptions,
    ) -> ganymede_kernel_host::Result<LaunchedKernel> {
        Ok(attach(ConnectionInfo::new_tcp(
            "127.0.0.1",
            [1, 2, 3, 4, 5],
        )))
    }
}
struct FakeTransports;
#[async_trait]
impl TransportFactory for FakeTransports {
    async fn connect(&self, _: &LaunchedKernel) -> ganymede_kernel_host::Result<KernelTransport> {
        let (host, side) = in_process_pair(256);
        FakeKernel::spawn(side, ReplyOrder::IdleThenReply);
        Ok(host)
    }
}

/// The file ids for `root`, in a database in it.
fn file_ids(root: &std::path::Path) -> ganymede_contents::FileIds {
    let root = root.canonicalize().unwrap();
    let db = root.join(".ids.db");
    ganymede_contents::FileIds::open(&db, &root)
}

fn state(root: &std::path::Path) -> AppState {
    state_with(root, Arc::new(FakeProvisioner), Arc::new(FakeTransports))
}

fn state_with(
    root: &std::path::Path,
    provisioner: Arc<dyn Provisioner>,
    transports: Arc<dyn TransportFactory>,
) -> AppState {
    let spec = Kernelspec {
        name: "fake".into(),
        resource_dir: root.into(),
        gateway: false,
        argv: vec!["fake".into()],
        display_name: "Fake".into(),
        language: "fake".into(),
        interrupt_mode: ganymede_kernel_host::InterruptMode::Message,
        env: Default::default(),
        metadata: Default::default(),
        extra: Default::default(),
    };
    let kernels = Arc::new(KernelManager::new(
        Arc::new(StaticKernelspecs(vec![spec])),
        provisioner,
        transports,
        KernelManagerConfig {
            startup_timeout: Duration::from_secs(5),
            root_dir: root.into(),
            ..Default::default()
        },
    ));
    // File ids in a database, as the server keeps them, so a test can
    // store a grant from outside, as `ganymede grant` does.
    let collab = Arc::new(ganymede_server::collab::Collab::new(
        file_ids(root),
        root.canonicalize().ok(),
    ));
    AppState {
        sessions: Arc::new(SessionManager::new(kernels.clone())),
        kernels,
        // Saves keep their file's grant, built as the server builds it.
        contents: ganymede_server::serve::contents_for(root, FsOptions::default(), &collab)
            .unwrap(),
        token: Some(TOKEN.into()),
        cookie_secret: Arc::from(&b"test-secret"[..]),
        allow_origins: vec![],
        allow_credentials: false,
        allow_remote_access: false,
        local_hostnames: vec!["localhost".into()],
        trust_xheaders: false,
        tailnet_allow: Arc::from([]),
        tailnet_whois: None,
        tailnet_seen: Default::default(),
        max_body_size: 512 * 1024 * 1024,
        base_url: "/".into(),
        config_dir: root.join(".jupyter-config"),
        lab: None,
        static_dir: None,
        static_headers: Arc::new([]),
        frame_ancestors: ganymede_server::frame_ancestors_directive("'self'").unwrap(),
        collab,
        write_observer: Default::default(),
        terminals: None,
        lsp: None,
        mcp: None,
        metrics: Default::default(),
        runs: Default::default(),
        host: Default::default(),
        machines: Default::default(),
        mounts: Default::default(),
        registered: None,
        update: Default::default(),
        conns: Default::default(),
        restart: Default::default(),
    }
}

fn notebooks(root: &std::path::Path) {
    let nb = |cells: Value| {
        json!({"cells": cells, "metadata": {"kernelspec": {"name": "fake", "display_name": "Fake"}},
               "nbformat": 4, "nbformat_minor": 5})
        .to_string()
    };
    std::fs::create_dir_all(root.join("journal")).unwrap();
    std::fs::create_dir_all(root.join("journal-private")).unwrap();
    std::fs::write(
        root.join("journal/a.ipynb"),
        nb(json!([
            {"cell_type": "markdown", "id": "t", "metadata": {}, "source": "# Fremont Bridge"},
            {"cell_type": "markdown", "id": "f", "metadata": {},
             "source": "Workday mornings fell 19% against 2019."}])),
    )
    .unwrap();
    std::fs::write(
        root.join("journal-private/p.ipynb"),
        nb(json!([{"cell_type": "markdown", "id": "p", "metadata": {}, "source": "workday private"}])),
    )
    .unwrap();
    std::fs::write(
        root.join("index.ipynb"),
        nb(json!([{"cell_type": "markdown", "id": "i", "metadata": {}, "source": "# Index\nworkday"}])),
    )
    .unwrap();
}

/// A kernel started for `path`'s session, and a host API with `read`.
async fn setup(root: &std::path::Path, path: &str, read: &[&str]) -> (HostApi, Caller) {
    let state = state(root);
    let session = state
        .sessions
        .create(SessionCreate {
            path: path.into(),
            name: Some(path.into()),
            type_: Some("notebook".into()),
            kernel: Default::default(),
        })
        .await
        .unwrap();
    let config = HostConfig {
        read: read.iter().map(|s| s.to_string()).collect(),
        ..Default::default()
    };
    let caller = Caller {
        kernel_id: session.kernel.id.clone(),
    };
    (HostApi::new(state, &config), caller)
}

#[tokio::test]
async fn hello_names_the_notebook_and_methods() {
    let dir = tempfile::tempdir().unwrap();
    notebooks(dir.path());
    let (api, caller) = setup(dir.path(), "index.ipynb", &[""]).await;
    let hello = api.hello(&caller).await;
    assert_eq!(hello.notebook.as_deref(), Some("index.ipynb"));
    assert_eq!(
        hello.methods,
        [
            "notebooks.list",
            "notebooks.read",
            "notebooks.search",
            "notebooks.results",
            "self.add",
            "self.edit",
            "self.delete"
        ]
    );
    // A kernel with no notebook has nothing of its own to edit.
    let none = api
        .hello(&Caller {
            kernel_id: "no-such-kernel".into(),
        })
        .await;
    assert_eq!(none.notebook, None);
    assert_eq!(
        none.methods,
        [
            "notebooks.list",
            "notebooks.read",
            "notebooks.search",
            "notebooks.results"
        ]
    );
}

#[tokio::test]
async fn list_read_and_search_return_data() {
    let dir = tempfile::tempdir().unwrap();
    notebooks(dir.path());
    let (api, caller) = setup(dir.path(), "index.ipynb", &[""]).await;

    let list = api
        .call(&caller, "notebooks.list", json!({"dir": "journal"}))
        .await
        .unwrap();
    let list = list.as_array().unwrap();
    assert_eq!(list.len(), 1);
    assert_eq!(list[0]["path"], "journal/a.ipynb");
    assert_eq!(list[0]["title"], "Fremont Bridge");
    assert_eq!(list[0]["kernel"], "fake");

    let read = api
        .call(
            &caller,
            "notebooks.read",
            json!({"path": "journal/a.ipynb"}),
        )
        .await
        .unwrap();
    assert_eq!(read["notebook"]["cells"][1]["id"], "f");
    let source = "Workday mornings fell 19% against 2019.";
    assert_eq!(
        read["hashes"]["f"],
        ganymede_documents::murmur2(source.as_bytes(), 0).to_string()
    );

    let found = api
        .call(
            &caller,
            "notebooks.search",
            json!({"query": "workday", "dir": "journal"}),
        )
        .await
        .unwrap();
    assert_eq!(found["total"], 1);
    assert_eq!(found["hits"][0]["path"], "journal/a.ipynb");
    assert_eq!(found["hits"][0]["id"], "f");
    assert_eq!(found["hits"][0]["title"], "Fremont Bridge");

    let err = api
        .call(&caller, "notebooks.edit", json!({}))
        .await
        .unwrap_err();
    assert_eq!(err.code, "unavailable");
    let err = api
        .call(&caller, "notebooks.search", json!({"query": " "}))
        .await
        .unwrap_err();
    assert_eq!(err.code, "failed");
}

#[tokio::test]
async fn a_read_grant_matches_whole_segments() {
    let dir = tempfile::tempdir().unwrap();
    notebooks(dir.path());
    let (api, caller) = setup(dir.path(), "index.ipynb", &["journal"]).await;
    let read = |path: &'static str| api.call(&caller, "notebooks.read", json!({ "path": path }));
    assert!(read("journal/a.ipynb").await.is_ok());
    assert_eq!(
        read("journal-private/p.ipynb").await.unwrap_err().code,
        "denied"
    );
    assert_eq!(
        read("journal/../journal-private/p.ipynb")
            .await
            .unwrap_err()
            .code,
        "denied"
    );
    // Its own notebook, outside the grant, is readable.
    assert!(read("index.ipynb").await.is_ok());
    // A search from the root covers only what the grant reaches.
    let found = api
        .call(&caller, "notebooks.search", json!({"query": "workday"}))
        .await
        .unwrap();
    let paths: Vec<&str> = found["hits"]
        .as_array()
        .unwrap()
        .iter()
        .map(|h| h["path"].as_str().unwrap())
        .collect();
    assert_eq!(paths, ["index.ipynb", "journal/a.ipynb"]);
    // Listing the root shows directories, and only the readable notebooks.
    let list = api
        .call(&caller, "notebooks.list", json!({}))
        .await
        .unwrap();
    let paths: Vec<&str> = list
        .as_array()
        .unwrap()
        .iter()
        .map(|e| e["path"].as_str().unwrap())
        .collect();
    assert!(
        paths.contains(&"index.ipynb") && paths.contains(&"journal"),
        "{paths:?}"
    );
    // Not the directories the grant doesn't reach.
    assert!(!paths.contains(&"journal-private"), "{paths:?}");
    // A directory outside the grant can't be listed.
    let err = api
        .call(&caller, "notebooks.list", json!({"dir": "journal-private"}))
        .await
        .unwrap_err();
    assert_eq!(err.code, "denied");
}

#[tokio::test]
async fn no_read_grant_leaves_only_its_own_notebook() {
    let dir = tempfile::tempdir().unwrap();
    notebooks(dir.path());
    let (api, caller) = setup(dir.path(), "index.ipynb", &[]).await;
    assert!(api
        .call(&caller, "notebooks.read", json!({"path": "index.ipynb"}))
        .await
        .is_ok());
    assert_eq!(
        api.call(
            &caller,
            "notebooks.read",
            json!({"path": "journal/a.ipynb"})
        )
        .await
        .unwrap_err()
        .code,
        "denied"
    );
}

#[tokio::test]
async fn results_come_from_a_notebooks_outputs_under_the_read_grant() {
    let dir = tempfile::tempdir().unwrap();
    notebooks(dir.path());
    let result = |name: &str, value: Value| {
        json!({"output_type": "display_data", "metadata": {},
               "data": {"application/vnd.ganymede.result+json": {"name": name, "value": value},
                        "text/plain": name.to_string()}})
    };
    let nb = json!({"cells": [
        {"cell_type": "code", "id": "a", "metadata": {}, "source": "", "execution_count": 1,
         "outputs": [result("weekday_drop", json!(-0.19)), result("days", json!(3))]},
        {"cell_type": "code", "id": "b", "metadata": {}, "source": "", "execution_count": 2,
         "outputs": [result("days", json!(5))]}],
        "metadata": {}, "nbformat": 4, "nbformat_minor": 5});
    for path in ["journal/r.ipynb", "journal-private/r.ipynb"] {
        std::fs::write(dir.path().join(path), nb.to_string()).unwrap();
    }
    let (api, caller) = setup(dir.path(), "index.ipynb", &["journal"]).await;
    let results = api
        .call(
            &caller,
            "notebooks.results",
            json!({"path": "journal/r.ipynb"}),
        )
        .await
        .unwrap();
    // The last output of a name wins.
    assert_eq!(results, json!({"weekday_drop": -0.19, "days": 5}));
    // A notebook without results has none.
    assert_eq!(
        api.call(&caller, "notebooks.results", json!({"path": "index.ipynb"}))
            .await
            .unwrap(),
        json!({})
    );
    let err = api
        .call(
            &caller,
            "notebooks.results",
            json!({"path": "journal-private/r.ipynb"}),
        )
        .await
        .unwrap_err();
    assert_eq!(err.code, "denied");
}

#[tokio::test]
async fn a_notebooks_own_grant_replaces_the_defaults() {
    let dir = tempfile::tempdir().unwrap();
    notebooks(dir.path());
    let (api, caller) = setup(dir.path(), "index.ipynb", &[""]).await;
    let read = |path: &'static str| {
        let (api, caller) = (&api, &caller);
        async move {
            api.call(caller, "notebooks.read", json!({ "path": path }))
                .await
                .map(|_| ())
                .map_err(|e| e.code)
        }
    };
    assert_eq!(read("journal-private/p.ipynb").await, Ok(()));

    // As `ganymede grant index.ipynb read=journal edit_self=false` stores it.
    let ids = file_ids(dir.path());
    let (id, _) = ids.index("index.ipynb");
    ids.set_grant(&id, Some(r#"{"read":["journal"],"edit_self":false}"#), None)
        .unwrap();
    assert_eq!(read("journal-private/p.ipynb").await, Err("denied"));
    assert_eq!(read("journal/a.ipynb").await, Ok(()));
    assert_eq!(read("index.ipynb").await, Ok(()));
    assert!(!api
        .hello(&caller)
        .await
        .methods
        .iter()
        .any(|m| m.starts_with("self.")));
    let err = api
        .call(&caller, "self.add", json!({"source": "x"}))
        .await
        .unwrap_err();
    assert_eq!(err.code, "denied");
    assert!(err.message.contains("edit_self"), "{}", err.message);

    // The grant follows a rename made through the server.
    let app = ganymede_server::build_router(state(dir.path()));
    let (s, v) = http(
        &app,
        "PATCH",
        "/api/contents/index.ipynb",
        Some(json!({"path": "home.ipynb"})),
    )
    .await;
    assert_eq!(s, 200, "{v}");
    let (api, caller) = setup(dir.path(), "home.ipynb", &[""]).await;
    let err = api
        .call(
            &caller,
            "notebooks.read",
            json!({"path": "journal-private/p.ipynb"}),
        )
        .await
        .unwrap_err();
    assert_eq!(err.code, "denied");

    // Removed, the defaults apply again.
    ids.set_grant(&id, None, None).unwrap();
    assert!(api
        .call(
            &caller,
            "notebooks.read",
            json!({"path": "journal-private/p.ipynb"})
        )
        .await
        .is_ok());
}

/// The kernels running a `notebooks.run`, by the launch variable the
/// server gave them.
fn run_kernels(api_state: &AppState) -> Vec<String> {
    api_state
        .kernels
        .list()
        .into_iter()
        .filter(|k| {
            api_state
                .kernels
                .get(&k.id)
                .is_ok_and(|k| k.launch_var("GANYMEDE_HOST_RUN").is_some())
        })
        .map(|k| k.id)
        .collect()
}

#[tokio::test]
async fn a_notebook_runs_another_under_its_run_grant() {
    let dir = tempfile::tempdir().unwrap();
    notebooks(dir.path());
    let code = |id: &str, src: &str| json!({"cell_type": "code", "execution_count": null, "id": id, "metadata": {}, "outputs": [], "source": src});
    std::fs::create_dir(dir.path().join("reports")).unwrap();
    let write = |name: &str, cells: Vec<Value>| {
        let nb = json!({"cells": cells, "nbformat": 4, "nbformat_minor": 5,
            "metadata": {"kernelspec": {"name": "fake", "display_name": "Fake"}}});
        std::fs::write(dir.path().join(name), nb.to_string()).unwrap();
    };
    write("reports/r.ipynb", vec![code("a", "result total 42")]);
    write(
        "reports/slow.ipynb",
        vec![code("a", "result early true"), code("b", "sleep 3000")],
    );
    let state = state(dir.path());
    let session = state
        .sessions
        .create(SessionCreate {
            path: "index.ipynb".into(),
            name: None,
            type_: Some("notebook".into()),
            kernel: Default::default(),
        })
        .await
        .unwrap();
    let caller = Caller {
        kernel_id: session.kernel.id.clone(),
    };
    let api = Arc::new(HostApi::new(
        state.clone(),
        &HostConfig {
            run: vec!["reports".into()],
            ..Default::default()
        },
    ));
    assert!(api
        .hello(&caller)
        .await
        .methods
        .contains(&"notebooks.run".to_string()));

    let ran = api
        .call(&caller, "notebooks.run", json!({"path": "reports/r.ipynb"}))
        .await
        .unwrap();
    assert_eq!(
        ran,
        json!({"path": "reports/r.ipynb", "status": "ok", "results": {"total": 42}})
    );
    // `expect` (#1161) adds `checks`; a failed check is not a run error.
    let checked = api
        .call(
            &caller,
            "notebooks.run",
            json!({"path": "reports/r.ipynb",
                   "expect": {"results": {"total": 42.0000000001, "gone": 1}}}),
        )
        .await
        .unwrap();
    assert_eq!(checked["status"], "ok");
    assert_eq!(checked["checks"]["passed"], false);
    assert_eq!(checked["checks"]["results"]["total"]["pass"], true);
    assert_eq!(checked["checks"]["results"]["gone"]["reason"], "missing");
    let err = api
        .call(
            &caller,
            "notebooks.run",
            json!({"path": "reports/r.ipynb", "expect": {"results": 1}}),
        )
        .await
        .unwrap_err();
    assert_eq!(err.code, "failed");
    assert!(err.message.contains("expect"), "{}", err.message);
    let err = api
        .call(&caller, "notebooks.run", json!({"path": "journal/a.ipynb"}))
        .await
        .unwrap_err();
    assert_eq!(err.code, "denied");
    assert!(err.message.contains("run grant"), "{}", err.message);

    // A copy holds the source and its outputs, so keeping one needs a
    // read of the source: a run grant plus a read of runs/ alone must not
    // turn into a read of the notebook it runs.
    let narrow = HostApi::new(
        state.clone(),
        &HostConfig {
            read: vec!["runs".into()],
            run: vec!["reports".into()],
            ..Default::default()
        },
    );
    let err = narrow
        .call(
            &caller,
            "notebooks.run",
            json!({"path": "reports/r.ipynb", "save": "copy"}),
        )
        .await
        .unwrap_err();
    assert_eq!(err.code, "denied");
    assert!(err.message.contains("read grant"), "{}", err.message);
    assert!(!dir.path().join("runs").exists());

    // The run's kernel gets the intersection of the two grants: the
    // called notebook may read only journal/, so its run may too.
    let ids = file_ids(dir.path());
    let (id, _) = ids.index("reports/slow.ipynb");
    ids.set_grant(&id, Some(r#"{"read":["journal"]}"#), None)
        .unwrap();
    // The first run's kernel shuts down after its call returns; wait for
    // it so the loop below finds the slow run's kernel.
    while !run_kernels(&state).is_empty() {
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    let running = tokio::spawn({
        let (api, caller) = (api.clone(), caller.clone());
        async move {
            api.call(
                &caller,
                "notebooks.run",
                json!({"path": "reports/slow.ipynb"}),
            )
            .await
        }
    });
    let run_kernel = loop {
        if let Some(k) = run_kernels(&state).pop() {
            break Caller { kernel_id: k };
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    };
    let hello = api.hello(&run_kernel).await;
    assert_eq!(hello.notebook.as_deref(), Some("reports/slow.ipynb"));
    assert!(
        !hello.methods.iter().any(|m| m.starts_with("self.")),
        "a run writes nothing: {:?}",
        hello.methods
    );
    let read = |path: &'static str| {
        let (api, k) = (&api, &run_kernel);
        async move {
            api.call(k, "notebooks.read", json!({ "path": path }))
                .await
                .map(|_| ())
                .map_err(|e| e.code)
        }
    };
    assert_eq!(read("journal/a.ipynb").await, Ok(()));
    assert_eq!(read("journal-private/p.ipynb").await, Err("denied"));

    // A run may run another, one deeper, under the narrowed run grant.
    let nested = api
        .call(
            &run_kernel,
            "notebooks.run",
            json!({"path": "reports/r.ipynb"}),
        )
        .await
        .unwrap();
    assert_eq!(nested["results"], json!({"total": 42}));

    // Cancelling the call (the comm aborts it) shuts the run's kernel
    // down.
    running.abort();
    let _ = running.await;
    for _ in 0..200 {
        if run_kernels(&state).is_empty() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    assert!(run_kernels(&state).is_empty());
}

#[tokio::test]
async fn a_kernel_has_two_runs_in_flight_at_most() {
    let dir = tempfile::tempdir().unwrap();
    notebooks(dir.path());
    let nb = json!({"cells": [{"cell_type": "code", "execution_count": null, "id": "a",
                               "metadata": {}, "outputs": [], "source": "sleep 400"}],
                    "nbformat": 4, "nbformat_minor": 5,
                    "metadata": {"kernelspec": {"name": "fake", "display_name": "Fake"}}});
    std::fs::write(dir.path().join("slow.ipynb"), nb.to_string()).unwrap();
    let state = state(dir.path());
    let session = state
        .sessions
        .create(SessionCreate {
            path: "index.ipynb".into(),
            name: None,
            type_: Some("notebook".into()),
            kernel: Default::default(),
        })
        .await
        .unwrap();
    let caller = Caller {
        kernel_id: session.kernel.id.clone(),
    };
    let api = Arc::new(HostApi::new(
        state.clone(),
        &HostConfig {
            run: vec![String::new()],
            ..Default::default()
        },
    ));
    let calls: Vec<_> = (0..3)
        .map(|_| {
            let (api, caller) = (api.clone(), caller.clone());
            tokio::spawn(async move {
                api.call(&caller, "notebooks.run", json!({"path": "slow.ipynb"}))
                    .await
            })
        })
        .collect();
    let mut most = 0;
    while !calls.iter().all(|c| c.is_finished()) {
        most = most.max(run_kernels(&state).len());
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    for c in calls {
        assert_eq!(c.await.unwrap().unwrap()["status"], "ok");
    }
    assert_eq!(most, 2);
}

fn paths_of(v: &Value, key: &str) -> Vec<String> {
    v.as_array()
        .unwrap()
        .iter()
        .map(|e| e[key].as_str().unwrap().to_string())
        .collect()
}

#[tokio::test]
async fn an_empty_grant_still_searches_and_lists_its_own_notebook() {
    let dir = tempfile::tempdir().unwrap();
    notebooks(dir.path());
    let (api, caller) = setup(dir.path(), "index.ipynb", &[]).await;
    let found = api
        .call(&caller, "notebooks.search", json!({"query": "workday"}))
        .await
        .unwrap();
    assert_eq!(paths_of(&found["hits"], "path"), ["index.ipynb"]);
    let list = api
        .call(&caller, "notebooks.list", json!({}))
        .await
        .unwrap();
    assert_eq!(paths_of(&list, "path"), ["index.ipynb"]);
}

#[cfg(unix)]
#[tokio::test]
async fn a_symlink_in_a_granted_folder_leads_nowhere_else() {
    let dir = tempfile::tempdir().unwrap();
    notebooks(dir.path());
    std::os::unix::fs::symlink(
        dir.path().join("journal-private"),
        dir.path().join("journal/link"),
    )
    .unwrap();
    let (api, caller) = setup(dir.path(), "index.ipynb", &["journal"]).await;
    let err = api
        .call(
            &caller,
            "notebooks.read",
            json!({"path": "journal/link/p.ipynb"}),
        )
        .await
        .unwrap_err();
    assert_eq!(err.code, "denied");
    let found = api
        .call(
            &caller,
            "notebooks.search",
            json!({"query": "private", "dir": "journal"}),
        )
        .await
        .unwrap();
    assert_eq!(found["hits"], json!([]), "{found}");
}

#[cfg(unix)]
#[tokio::test]
async fn a_granted_folder_that_is_a_symlink_still_covers_its_notebooks() {
    let dir = tempfile::tempdir().unwrap();
    notebooks(dir.path());
    std::fs::create_dir(dir.path().join("archive")).unwrap();
    std::fs::rename(
        dir.path().join("journal"),
        dir.path().join("archive/journal"),
    )
    .unwrap();
    std::os::unix::fs::symlink(
        dir.path().join("archive/journal"),
        dir.path().join("journal"),
    )
    .unwrap();
    let (api, caller) = setup(dir.path(), "index.ipynb", &["journal"]).await;
    assert!(api
        .call(
            &caller,
            "notebooks.read",
            json!({"path": "journal/a.ipynb"})
        )
        .await
        .is_ok());
}

#[tokio::test]
async fn a_notebook_that_joins_the_kernel_does_not_take_its_place() {
    let dir = tempfile::tempdir().unwrap();
    notebooks(dir.path());
    let state = state(dir.path());
    let create = |path: String, kernel: Option<String>| SessionCreate {
        path,
        name: None,
        type_: Some("notebook".into()),
        kernel: ganymede_api::sessions::KernelRef {
            id: kernel,
            name: None,
        },
    };
    let first = state
        .sessions
        .create(create("index.ipynb".into(), None))
        .await
        .unwrap();
    let caller = Caller {
        kernel_id: first.kernel.id.clone(),
    };
    let api = HostApi::new(
        state.clone(),
        &HostConfig {
            read: vec![],
            ..Default::default()
        },
    );
    assert_eq!(
        api.hello(&caller).await.notebook.as_deref(),
        Some("index.ipynb")
    );
    // Several notebooks join, so one sorts before the first by id.
    for i in 0..8 {
        state
            .sessions
            .create(create(
                format!("j{i}.ipynb"),
                Some(caller.kernel_id.clone()),
            ))
            .await
            .unwrap();
    }
    assert_eq!(
        api.hello(&caller).await.notebook.as_deref(),
        Some("index.ipynb")
    );
}

/// The cells of `path` as `notebooks.read` returns them: `(id, source, hash)`.
async fn cells(api: &HostApi, caller: &Caller, path: &str) -> Vec<(String, String, String)> {
    let read = api
        .call(caller, "notebooks.read", json!({ "path": path }))
        .await
        .unwrap();
    read["notebook"]["cells"]
        .as_array()
        .unwrap()
        .iter()
        .map(|c| {
            let id = c["id"].as_str().unwrap().to_string();
            let source = match &c["source"] {
                Value::String(s) => s.clone(),
                Value::Array(a) => a.iter().filter_map(Value::as_str).collect(),
                _ => String::new(),
            };
            let hash = read["hashes"][&id].as_str().unwrap().to_string();
            (id, source, hash)
        })
        .collect()
}

/// Cell `id`'s `metadata.ganymede.agent` in `path`, as `notebooks.read`
/// returns it.
async fn provenance(api: &HostApi, caller: &Caller, path: &str, id: &str) -> Value {
    let read = api
        .call(caller, "notebooks.read", json!({ "path": path }))
        .await
        .unwrap();
    read["notebook"]["cells"]
        .as_array()
        .unwrap()
        .iter()
        .find(|c| c["id"] == id)
        .map(|c| c["metadata"]["ganymede"]["agent"].clone())
        .unwrap()
}

#[tokio::test]
async fn self_edits_carry_provenance_and_history() {
    let dir = tempfile::tempdir().unwrap();
    notebooks(dir.path());
    let (api, caller) = setup(dir.path(), "index.ipynb", &[]).await;

    let added = api
        .call(&caller, "self.add", json!({"source": "x = 1"}))
        .await
        .unwrap();
    let id = added["id"].as_str().unwrap().to_string();
    let agent = provenance(&api, &caller, "index.ipynb", &id).await;
    assert_eq!(agent["by"], "kernel");
    assert_eq!(agent["mode"], "note");
    assert!(agent["at"].is_string(), "{agent}");
    assert!(agent.get("history").is_none(), "{agent}");

    let hash = cells(&api, &caller, "index.ipynb")
        .await
        .into_iter()
        .find(|c| c.0 == id)
        .unwrap()
        .2;
    api.call(
        &caller,
        "self.edit",
        json!({"id": id, "source": "x = 2", "source_hash": hash}),
    )
    .await
    .unwrap();
    let agent = provenance(&api, &caller, "index.ipynb", &id).await;
    assert_eq!(agent["by"], "kernel");
    let history = agent["history"].as_array().unwrap();
    assert_eq!(history.len(), 1);
    assert_eq!(history[0]["source"], "x = 1");
    assert_eq!(history[0]["by"], "kernel");
}

#[tokio::test]
async fn self_calls_hold_the_room_until_the_kernel_ends() {
    let dir = tempfile::tempdir().unwrap();
    notebooks(dir.path());
    let mut state = state(dir.path());
    state.collab = Arc::new(
        ganymede_server::collab::Collab::new(file_ids(dir.path()), dir.path().canonicalize().ok())
            .with_cleanup_delay(Duration::from_millis(50)),
    );
    let (collab, kernels) = (state.collab.clone(), state.kernels.clone());
    let session = state
        .sessions
        .create(SessionCreate {
            path: "index.ipynb".into(),
            name: Some("index.ipynb".into()),
            type_: Some("notebook".into()),
            kernel: Default::default(),
        })
        .await
        .unwrap();
    let caller = Caller {
        kernel_id: session.kernel.id.clone(),
    };
    let api = HostApi::new(state, &HostConfig::default());

    api.call(&caller, "self.add", json!({"source": "x = 1"}))
        .await
        .unwrap();
    // No client has the notebook open, yet its room stays.
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert_eq!(collab.open_rooms(), 1);

    kernels.shutdown(&caller.kernel_id).await.unwrap();
    let deadline = Instant::now() + Duration::from_secs(5);
    while collab.open_rooms() > 0 {
        assert!(Instant::now() < deadline, "the room outlived its kernel");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

#[tokio::test]
async fn a_notebook_adds_edits_and_deletes_its_own_cells() {
    let dir = tempfile::tempdir().unwrap();
    notebooks(dir.path());
    let (api, caller) = setup(dir.path(), "index.ipynb", &[]).await;
    let first = cells(&api, &caller, "index.ipynb").await[0].clone();

    let added = api
        .call(
            &caller,
            "self.add",
            json!({"cell_type": "markdown", "source": "| a |", "after": first.0}),
        )
        .await
        .unwrap();
    let id = added["id"].as_str().unwrap().to_string();
    let now = cells(&api, &caller, "index.ipynb").await;
    assert_eq!(now.len(), 2);
    assert_eq!(
        (now[1].0.as_str(), now[1].1.as_str()),
        (id.as_str(), "| a |")
    );

    // An edit names the hash it read.
    let hash = now[1].2.clone();
    api.call(
        &caller,
        "self.edit",
        json!({"id": id, "source": "| b |", "source_hash": hash}),
    )
    .await
    .unwrap();
    assert_eq!(cells(&api, &caller, "index.ipynb").await[1].1, "| b |");
    // The old hash is stale now.
    let err = api
        .call(
            &caller,
            "self.edit",
            json!({"id": id, "source": "| c |", "source_hash": hash}),
        )
        .await
        .unwrap_err();
    assert_eq!(err.code, "failed");
    assert!(
        err.message.starts_with("source_mismatch"),
        "{}",
        err.message
    );
    let err = api
        .call(
            &caller,
            "self.delete",
            json!({"id": id, "source_hash": hash}),
        )
        .await
        .unwrap_err();
    assert!(
        err.message.starts_with("source_mismatch"),
        "{}",
        err.message
    );

    let hash = cells(&api, &caller, "index.ipynb").await[1].2.clone();
    api.call(
        &caller,
        "self.delete",
        json!({"id": id, "source_hash": hash}),
    )
    .await
    .unwrap();
    assert_eq!(cells(&api, &caller, "index.ipynb").await.len(), 1);

    let err = api
        .call(
            &caller,
            "self.delete",
            json!({"id": "nope", "source_hash": "0"}),
        )
        .await
        .unwrap_err();
    assert_eq!(err.message, "no cell nope");

    // Bad params fail without touching the notebook.
    for params in [
        json!({"cell_type": 1, "source": "x = 1"}),
        json!({"cell_type": "heading", "source": "x"}),
        json!({"source": "x", "after": "nope"}),
    ] {
        let err = api.call(&caller, "self.add", params).await.unwrap_err();
        assert_eq!(err.code, "failed", "{}", err.message);
    }
    assert_eq!(cells(&api, &caller, "index.ipynb").await.len(), 1);

    // A kernel with no notebook has nothing to edit.
    let err = api
        .call(
            &Caller {
                kernel_id: "no-such-kernel".into(),
            },
            "self.add",
            json!({"source": "x"}),
        )
        .await
        .unwrap_err();
    assert_eq!(err.code, "unavailable");
}

#[tokio::test]
async fn edit_self_off_takes_the_self_calls_away() {
    let dir = tempfile::tempdir().unwrap();
    notebooks(dir.path());
    let state = state(dir.path());
    let session = state
        .sessions
        .create(SessionCreate {
            path: "index.ipynb".into(),
            name: None,
            type_: Some("notebook".into()),
            kernel: Default::default(),
        })
        .await
        .unwrap();
    let caller = Caller {
        kernel_id: session.kernel.id.clone(),
    };
    let api = HostApi::new(
        state,
        &HostConfig {
            edit_self: false,
            ..Default::default()
        },
    );
    assert!(!api
        .hello(&caller)
        .await
        .methods
        .iter()
        .any(|m| m.starts_with("self.")));
    let err = api
        .call(
            &caller,
            "self.add",
            json!({"cell_type": "markdown", "source": "x"}),
        )
        .await
        .unwrap_err();
    assert_eq!(err.code, "denied");
    assert!(err.message.contains("[host] edit_self"), "{}", err.message);
}

/// Starts `notebooks.run` of `path` from `from` and returns the call and
/// the run's kernel once it is up.
async fn start_run(
    api: &Arc<HostApi>,
    state: &AppState,
    from: &Caller,
    path: &'static str,
) -> (
    tokio::task::JoinHandle<Result<Value, ganymede_host::HostError>>,
    Caller,
) {
    let before = run_kernels(state);
    let call = tokio::spawn({
        let (api, from) = (api.clone(), from.clone());
        async move {
            api.call(&from, "notebooks.run", json!({ "path": path }))
                .await
        }
    });
    let kernel = loop {
        if let Some(k) = run_kernels(state).into_iter().find(|k| !before.contains(k)) {
            break Caller { kernel_id: k };
        }
        assert!(
            !call.is_finished(),
            "the run ended before its kernel was seen"
        );
        tokio::time::sleep(Duration::from_millis(10)).await;
    };
    (call, kernel)
}

/// A caller in a fresh state with a session on index.ipynb and `config`,
/// and reports/slow.ipynb to run.
async fn run_setup(root: &std::path::Path, config: HostConfig) -> (Arc<HostApi>, AppState, Caller) {
    notebooks(root);
    std::fs::create_dir(root.join("reports")).unwrap();
    let nb = json!({"cells": [{"cell_type": "code", "execution_count": null, "id": "a",
        "metadata": {}, "outputs": [], "source": "sleep 3000"}],
        "nbformat": 4, "nbformat_minor": 5,
        "metadata": {"kernelspec": {"name": "fake", "display_name": "Fake"}}});
    std::fs::write(root.join("reports/slow.ipynb"), nb.to_string()).unwrap();
    let state = state(root);
    let session = state
        .sessions
        .create(SessionCreate {
            path: "index.ipynb".into(),
            name: None,
            type_: Some("notebook".into()),
            kernel: Default::default(),
        })
        .await
        .unwrap();
    let caller = Caller {
        kernel_id: session.kernel.id.clone(),
    };
    (
        Arc::new(HostApi::new(state.clone(), &config)),
        state,
        caller,
    )
}

/// A run may read its own notebook, but may not copy it under runs/ for
/// a caller that may not read it.
#[tokio::test]
async fn a_run_copies_itself_only_for_callers_that_may_read_it() {
    let dir = tempfile::tempdir().unwrap();
    let (api, state, caller) = run_setup(
        dir.path(),
        HostConfig {
            read: vec!["runs".into()],
            run: vec!["reports".into()],
            ..Default::default()
        },
    )
    .await;
    let (call, run) = start_run(&api, &state, &caller, "reports/slow.ipynb").await;
    let err = api
        .call(
            &run,
            "notebooks.run",
            json!({"path": "reports/slow.ipynb", "save": "copy"}),
        )
        .await
        .unwrap_err();
    assert_eq!(err.code, "denied");
    assert!(err.message.contains("read grant"), "{}", err.message);
    call.abort();
}

#[tokio::test]
async fn runs_nest_at_most_three_deep() {
    let dir = tempfile::tempdir().unwrap();
    let (api, state, caller) = run_setup(
        dir.path(),
        HostConfig {
            run: vec!["reports".into()],
            ..Default::default()
        },
    )
    .await;
    let mut from = caller;
    let mut calls = Vec::new();
    for depth in 1..=3 {
        let (call, kernel) = start_run(&api, &state, &from, "reports/slow.ipynb").await;
        let can_run = api
            .hello(&kernel)
            .await
            .methods
            .contains(&"notebooks.run".to_string());
        assert_eq!(can_run, depth < 3, "depth {depth}");
        calls.push(call);
        from = kernel;
    }
    let err = api
        .call(
            &from,
            "notebooks.run",
            json!({"path": "reports/slow.ipynb"}),
        )
        .await
        .unwrap_err();
    assert_eq!(err.code, "denied");
    assert!(err.message.contains("3 deep"), "{}", err.message);
    for c in calls {
        c.abort();
    }
}

#[cfg(unix)]
#[tokio::test]
async fn a_run_reads_through_no_symlink_its_caller_may_not() {
    let dir = tempfile::tempdir().unwrap();
    let (api, state, caller) = run_setup(
        dir.path(),
        HostConfig {
            read: vec!["journal".into()],
            run: vec!["reports".into()],
            ..Default::default()
        },
    )
    .await;
    // journal/link leads to journal-private, which the caller may not
    // read; the run notebook's own grant names the link.
    std::os::unix::fs::symlink(
        dir.path().join("journal-private"),
        dir.path().join("journal/link"),
    )
    .unwrap();
    let ids = file_ids(dir.path());
    let (id, _) = ids.index("reports/slow.ipynb");
    ids.set_grant(&id, Some(r#"{"read":["journal/link"]}"#), None)
        .unwrap();
    let (call, run) = start_run(&api, &state, &caller, "reports/slow.ipynb").await;
    for path in ["journal/link/p.ipynb", "journal-private/p.ipynb"] {
        let err = api
            .call(&run, "notebooks.read", json!({ "path": path }))
            .await
            .unwrap_err();
        assert_eq!(err.code, "denied", "{path}");
    }
    call.abort();
}

/// A run through `POST /api/notebooks/run` answers as the notebook it
/// runs, with that notebook's own grant, not the `[host]` defaults, and
/// without self.* calls (#745).
#[tokio::test]
async fn an_http_run_has_its_notebooks_grant() {
    let dir = tempfile::tempdir().unwrap();
    // The defaults read everything and edit their own notebook.
    let (api, state, _) = run_setup(
        dir.path(),
        HostConfig {
            read: vec!["".into()],
            ..Default::default()
        },
    )
    .await;
    let ids = file_ids(dir.path());
    let (id, _) = ids.index("reports/slow.ipynb");
    ids.set_grant(&id, Some(r#"{"read":["journal"]}"#), None)
        .unwrap();

    let http_kernels = |state: &AppState| -> Vec<String> {
        state
            .kernels
            .list()
            .into_iter()
            .filter(|k| {
                state.kernels.get(&k.id).is_ok_and(|k| {
                    k.launch_var(ganymede_server::run::NOTEBOOK_ENV).is_some()
                        && k.launch_var("GANYMEDE_HOST_RUN").is_none()
                })
            })
            .map(|k| k.id)
            .collect()
    };
    let call = tokio::spawn({
        let state = state.clone();
        async move {
            let request =
                ganymede_server::run::RunRequest::from_value(json!({"path": "reports/slow.ipynb"}))
                    .unwrap();
            ganymede_server::run::run_notebook(&state, &request, Vec::new())
                .await
                .map_err(|e| e.message)
        }
    });
    let run = loop {
        if let Some(k) = http_kernels(&state).pop() {
            break Caller { kernel_id: k };
        }
        assert!(
            !call.is_finished(),
            "the run ended before its kernel was seen"
        );
        tokio::time::sleep(Duration::from_millis(10)).await;
    };

    let hello = api.hello(&run).await;
    assert_eq!(hello.notebook.as_deref(), Some("reports/slow.ipynb"));
    assert!(!hello.methods.iter().any(|m| m.starts_with("self.")));
    api.call(&run, "notebooks.read", json!({"path": "journal/a.ipynb"}))
        .await
        .unwrap();
    for path in ["index.ipynb", "journal-private/p.ipynb"] {
        let err = api
            .call(&run, "notebooks.read", json!({ "path": path }))
            .await
            .unwrap_err();
        assert_eq!(err.code, "denied", "{path}");
        assert!(err.message.contains("read grant"), "{}", err.message);
    }
    let err = api
        .call(
            &run,
            "self.add",
            json!({"cell_type": "markdown", "source": "x"}),
        )
        .await
        .unwrap_err();
    assert_eq!(err.code, "denied");

    // Renamed during the run, as the contents API records a rename: the
    // run keeps its notebook's grant, and another notebook moved to the
    // old path doesn't lend it its own.
    ids.moved("reports/slow.ipynb", "reports/renamed.ipynb");
    let (other, _) = ids.index("reports/slow.ipynb");
    ids.set_grant(&other, Some(r#"{"read":[""]}"#), None)
        .unwrap();
    assert_eq!(
        api.hello(&run).await.notebook.as_deref(),
        Some("reports/renamed.ipynb")
    );
    api.call(&run, "notebooks.read", json!({"path": "journal/a.ipynb"}))
        .await
        .unwrap();
    let err = api
        .call(&run, "notebooks.read", json!({"path": "index.ipynb"}))
        .await
        .unwrap_err();
    assert_eq!(err.code, "denied");
    // Gone: no grant at all, not the defaults.
    ids.removed("reports/renamed.ipynb");
    let err = api
        .call(&run, "notebooks.read", json!({"path": "journal/a.ipynb"}))
        .await
        .unwrap_err();
    assert_eq!(err.code, "denied");
    call.abort();

    // A run of a path that isn't a notebook leaves no file id (#574).
    let request =
        ganymede_server::run::RunRequest::from_value(json!({"path": "typo.ipynb"})).unwrap();
    let err = ganymede_server::run::run_notebook(&state, &request, Vec::new())
        .await
        .unwrap_err();
    assert_eq!(err.status, 404);
    assert!(ids.get("typo.ipynb").is_none());
}

#[tokio::test]
async fn a_run_waiting_for_a_slot_sees_a_revoked_grant() {
    let dir = tempfile::tempdir().unwrap();
    let (api, state, caller) = run_setup(
        dir.path(),
        HostConfig {
            run: vec!["reports".into()],
            ..Default::default()
        },
    )
    .await;
    let (a, _) = start_run(&api, &state, &caller, "reports/slow.ipynb").await;
    let (b, _) = start_run(&api, &state, &caller, "reports/slow.ipynb").await;
    // Both slots are taken, so this one waits.
    let waiting = tokio::spawn({
        let (api, caller) = (api.clone(), caller.clone());
        async move {
            api.call(
                &caller,
                "notebooks.run",
                json!({"path": "reports/slow.ipynb"}),
            )
            .await
        }
    });
    tokio::time::sleep(Duration::from_millis(50)).await;
    assert!(!waiting.is_finished());
    let ids = file_ids(dir.path());
    let (id, _) = ids.index("index.ipynb");
    ids.set_grant(&id, Some(r#"{"run":[]}"#), None).unwrap();
    a.abort();
    let err = waiting.await.unwrap().unwrap_err();
    assert_eq!(err.code, "denied");
    b.abort();
}

/// `method` on `path` through the server's router, with its token.
async fn http(app: &axum::Router, method: &str, path: &str, body: Option<Value>) -> (u16, Value) {
    use tower::ServiceExt;
    let req = axum::http::Request::builder()
        .method(method)
        .uri(path)
        .header("authorization", format!("token {TOKEN}"))
        .header("content-type", "application/json");
    let body = body.map_or_else(axum::body::Body::empty, |b| b.to_string().into());
    let resp = app.clone().oneshot(req.body(body).unwrap()).await.unwrap();
    let status = resp.status().as_u16();
    let bytes = axum::body::to_bytes(resp.into_body(), usize::MAX)
        .await
        .unwrap();
    (
        status,
        serde_json::from_slice(&bytes).unwrap_or(Value::Null),
    )
}

#[tokio::test]
async fn the_grants_route_sets_reads_and_revokes_a_notebooks_grant() {
    let dir = tempfile::tempdir().unwrap();
    notebooks(dir.path());
    let mut state = state(dir.path());
    state.host = Arc::new(HostConfig {
        read: vec!["journal".into()],
        ..Default::default()
    });
    let session = state
        .sessions
        .create(SessionCreate {
            path: "index.ipynb".into(),
            name: None,
            type_: Some("notebook".into()),
            kernel: Default::default(),
        })
        .await
        .unwrap();
    let caller = Caller {
        kernel_id: session.kernel.id.clone(),
    };
    let api = HostApi::new(state.clone(), &state.host);
    let app = ganymede_server::build_router(state.clone());
    let url = "/api/host/grants/index.ipynb";

    let (s, v) = http(&app, "GET", url, None).await;
    assert_eq!(s, 200, "{v}");
    assert_eq!(v["path"], "index.ipynb");
    assert_eq!(v["grant"], json!({}));
    assert_eq!(v["defaults"]["read"], json!(["journal"]));
    assert_eq!(v["defaults"]["edit_self"], true);
    assert_eq!(v["defaults"]["run"], json!([]));

    // A grant set here reaches the running kernel on its next call.
    let (s, v) = http(
        &app,
        "PUT",
        url,
        Some(json!({"read": ["/journal-private/"], "run": ["journal"]})),
    )
    .await;
    assert_eq!(s, 200, "{v}");
    assert_eq!(
        v["grant"],
        json!({"read": ["journal-private"], "run": ["journal"]})
    );
    assert_eq!(http(&app, "GET", url, None).await.1["grant"], v["grant"]);
    let hello = api.hello(&caller).await;
    assert!(hello.methods.contains(&"notebooks.run".to_string()));
    let read = api
        .call(
            &caller,
            "notebooks.read",
            json!({"path": "journal/a.ipynb"}),
        )
        .await;
    assert_eq!(read.unwrap_err().code, "denied");

    // Bad grants and missing notebooks.
    let (s, v) = http(&app, "PUT", url, Some(json!({"reads": ["x"]}))).await;
    assert_eq!(s, 400, "{v}");
    let (s, _) = http(&app, "PUT", url, Some(json!({"read": "journal"}))).await;
    assert_eq!(s, 400);
    let (s, _) = http(&app, "PUT", url, Some(json!(["read"]))).await;
    assert_eq!(s, 400);
    for bad in ["journal/..", "../x", "a/../journal"] {
        let (s, v) = http(&app, "PUT", url, Some(json!({ "run": [bad] }))).await;
        assert_eq!(s, 400, "{bad}");
        assert!(v["message"].as_str().unwrap().contains("`..`"), "{v}");
    }
    // Nothing was stored by the refused ones.
    assert_eq!(
        http(&app, "GET", url, None).await.1["grant"],
        json!({"read": ["journal-private"], "run": ["journal"]})
    );
    let (s, _) = http(&app, "GET", "/api/host/grants/nope.ipynb", None).await;
    assert_eq!(s, 404);
    // A folder isn't a notebook.
    let (s, _) = http(&app, "PUT", "/api/host/grants/journal", Some(json!({}))).await;
    assert_eq!(s, 400);
    // No token, no grant.
    let req = axum::http::Request::builder()
        .method("PUT")
        .uri(url)
        .header("content-type", "application/json")
        .body(axum::body::Body::from(r#"{"read":[""]}"#))
        .unwrap();
    let resp = tower::ServiceExt::oneshot(app.clone(), req).await.unwrap();
    assert_eq!(resp.status().as_u16(), 403);

    // DELETE, and PUT `{}`, both revoke.
    let (s, v) = http(&app, "DELETE", url, None).await;
    assert_eq!(s, 200, "{v}");
    assert_eq!(v["grant"], json!({}));
    assert!(!api
        .hello(&caller)
        .await
        .methods
        .contains(&"notebooks.run".to_string()));
    http(&app, "PUT", url, Some(json!({"edit_self": false}))).await;
    let (_, v) = http(&app, "PUT", url, Some(json!({}))).await;
    assert_eq!(v["grant"], json!({}));
    assert!(file_ids(dir.path()).grants().is_empty());
}

#[tokio::test]
async fn the_grants_route_refuses_when_ids_live_in_memory() {
    let dir = tempfile::tempdir().unwrap();
    notebooks(dir.path());
    let mut state = state(dir.path());
    state.collab = Arc::new(ganymede_server::collab::Collab::new(
        ganymede_contents::FileIds::in_memory(),
        dir.path().canonicalize().ok(),
    ));
    let app = ganymede_server::build_router(state);
    let (s, v) = http(
        &app,
        "PUT",
        "/api/host/grants/index.ipynb",
        Some(json!({"run": ["x"]})),
    )
    .await;
    assert_eq!(s, 409, "{v}");
}

/// A kernel the server didn't start, such as `ganymede execute`'s, is
/// its notebook's kernel once pinned, under that notebook's own grant
/// with no self.* calls, and nobody's once unpinned.
#[tokio::test]
async fn a_pinned_kernel_is_its_notebooks_kernel_until_unpinned() {
    let dir = tempfile::tempdir().unwrap();
    notebooks(dir.path());
    let config = HostConfig {
        read: vec![],
        ..Default::default()
    };
    let api = HostApi::new(state(dir.path()), &config);
    let caller = Caller {
        kernel_id: "execute-kernel".into(),
    };
    api.pin(&caller.kernel_id, Some("./index.ipynb".into()));
    assert_eq!(
        api.hello(&caller).await.notebook.as_deref(),
        Some("index.ipynb")
    );
    // No read grant, but a notebook always reads itself.
    assert!(api
        .call(&caller, "notebooks.read", json!({"path": "index.ipynb"}))
        .await
        .is_ok());
    // Its notebook's own grant applies, but never self.*: whoever pinned
    // the kernel writes the notebook.
    let ids = file_ids(dir.path());
    let (id, _) = ids.index("index.ipynb");
    ids.set_grant(&id, Some(r#"{"read":["journal"],"edit_self":true}"#), None)
        .unwrap();
    assert_eq!(
        api.call(
            &caller,
            "notebooks.read",
            json!({"path": "journal/a.ipynb"})
        )
        .await
        .map(|_| ()),
        Ok(())
    );
    assert!(!api
        .hello(&caller)
        .await
        .methods
        .iter()
        .any(|m| m.starts_with("self.")));
    assert_eq!(
        api.call(&caller, "self.add", json!({"source": "x"}))
            .await
            .unwrap_err()
            .code,
        "denied"
    );
    api.unpin(&caller.kernel_id);
    assert_eq!(api.hello(&caller).await.notebook, None);
    assert_eq!(
        api.call(&caller, "notebooks.read", json!({"path": "index.ipynb"}))
            .await
            .unwrap_err()
            .code,
        "denied"
    );
}

/// What `GET /api/host/grants/index.ipynb` says the notebook's own grant is.
async fn own_grant(app: &axum::Router) -> Value {
    let (s, v) = http(app, "GET", "/api/host/grants/index.ipynb", None).await;
    assert_eq!(s, 200, "{v}");
    v["grant"].clone()
}

const GRANT_URL: &str = "/api/host/grants/index.ipynb";

/// A grant stays through every save the server makes: the contents API,
/// a notebook's room, a rename (#767).
#[tokio::test]
async fn a_grant_survives_saves_through_the_server() {
    let dir = tempfile::tempdir().unwrap();
    notebooks(dir.path());
    let state = state(dir.path());
    let app = ganymede_server::build_router(state.clone());
    let want = json!({"read": ["journal"], "edit_self": true});
    let (s, v) = http(&app, "PUT", GRANT_URL, Some(want.clone())).await;
    assert_eq!(s, 200, "{v}");
    assert_eq!(own_grant(&app).await, want);

    // The contents API.
    let text = std::fs::read_to_string(dir.path().join("index.ipynb")).unwrap();
    let mut nb: Value = serde_json::from_str(&text).unwrap();
    nb["cells"].as_array_mut().unwrap().push(
        json!({"cell_type": "markdown", "id": "n", "metadata": {}, "source": "added by a client"}),
    );
    let (s, v) = http(
        &app,
        "PUT",
        "/api/contents/index.ipynb",
        Some(json!({"type": "notebook", "format": "json", "content": nb})),
    )
    .await;
    assert_eq!(s, 200, "{v}");
    let on_disk = std::fs::read_to_string(dir.path().join("index.ipynb")).unwrap();
    assert!(on_disk.contains("added by a client"));
    assert_eq!(own_grant(&app).await, want, "kept through a REST save");

    // The notebook's room, saved by its own edit.
    let session = state
        .sessions
        .create(SessionCreate {
            path: "index.ipynb".into(),
            name: None,
            type_: Some("notebook".into()),
            kernel: Default::default(),
        })
        .await
        .unwrap();
    let caller = Caller {
        kernel_id: session.kernel.id.clone(),
    };
    let api = HostApi::new(state.clone(), &state.host);
    api.call(&caller, "self.add", json!({"source": "from the room"}))
        .await
        .unwrap();
    state.collab.flush_all().await;
    let on_disk = std::fs::read_to_string(dir.path().join("index.ipynb")).unwrap();
    assert!(on_disk.contains("from the room"), "the room saved");
    assert_eq!(own_grant(&app).await, want, "kept through a room save");

    // A checkpoint restored, a rename.
    let (s, v) = http(&app, "POST", "/api/contents/index.ipynb/checkpoints", None).await;
    assert_eq!(s, 201, "{v}");
    let (s, _) = http(
        &app,
        "POST",
        &format!(
            "/api/contents/index.ipynb/checkpoints/{}",
            v["id"].as_str().unwrap()
        ),
        None,
    )
    .await;
    assert_eq!(s, 204);
    assert_eq!(own_grant(&app).await, want, "kept through a restore");
    let (s, v) = http(
        &app,
        "PATCH",
        "/api/contents/index.ipynb",
        Some(json!({"path": "home.ipynb"})),
    )
    .await;
    assert_eq!(s, 200, "{v}");
    let (s, v) = http(&app, "GET", "/api/host/grants/home.ipynb", None).await;
    assert_eq!(s, 200, "{v}");
    assert_eq!(v["grant"], want, "kept through a rename");
}

/// A file replaced outside the server keeps its path's file id, and must
/// not keep its grant; `ganymede grant --list` reads the same store.
#[tokio::test]
async fn a_grant_is_dropped_when_its_file_is_rewritten_on_disk() {
    let dir = tempfile::tempdir().unwrap();
    notebooks(dir.path());
    let state = state(dir.path());
    let app = ganymede_server::build_router(state.clone());
    let want = json!({"read": ["journal"]});
    http(&app, "PUT", GRANT_URL, Some(want.clone())).await;
    assert_eq!(own_grant(&app).await, want);

    std::fs::write(
        dir.path().join("index.ipynb"),
        "{\"replaced\": true, \"by\": \"git\"}",
    )
    .unwrap();
    assert_eq!(own_grant(&app).await, json!({}), "back to the defaults");
    // Gone from the store, not only hidden.
    assert!(file_ids(dir.path()).grants().is_empty());
    // And it stays gone.
    assert_eq!(own_grant(&app).await, json!({}));
}

/// A kernel's own calls see the drop too, not only the grants route.
#[tokio::test]
async fn a_kernel_loses_a_dropped_grant() {
    let dir = tempfile::tempdir().unwrap();
    notebooks(dir.path());
    let (api, caller) = setup(dir.path(), "index.ipynb", &[""]).await;
    let ids = file_ids(dir.path());
    let (id, _) = ids.index("index.ipynb");
    let stamp =
        ganymede_contents::api_file_stamp(&dir.path().canonicalize().unwrap(), "index.ipynb");
    ids.set_grant(&id, Some(r#"{"read":["journal"]}"#), stamp.as_deref())
        .unwrap();
    let read = || async {
        api.call(
            &caller,
            "notebooks.read",
            json!({"path": "journal-private/p.ipynb"}),
        )
        .await
        .map(|_| ())
        .map_err(|e| e.code)
    };
    assert_eq!(read().await, Err("denied"));
    let nb = std::fs::read_to_string(dir.path().join("index.ipynb")).unwrap();
    std::fs::write(dir.path().join("index.ipynb"), format!("{nb} ")).unwrap();
    assert_eq!(read().await, Ok(()), "the [host] defaults apply again");
}

/// A save by the server of a file that changed outside it doesn't bless
/// the new content: the grant goes first.
#[tokio::test]
async fn a_server_save_does_not_bless_a_file_changed_outside() {
    let dir = tempfile::tempdir().unwrap();
    notebooks(dir.path());
    let app = ganymede_server::build_router(state(dir.path()));
    http(&app, "PUT", GRANT_URL, Some(json!({"read": ["journal"]}))).await;
    std::fs::write(dir.path().join("index.ipynb"), "{\"replaced\": true}").unwrap();
    let (s, v) = http(
        &app,
        "PUT",
        "/api/contents/index.ipynb",
        Some(json!({"type": "file", "format": "text", "content": "{\"replaced\": 2}"})),
    )
    .await;
    assert_eq!(s, 200, "{v}");
    assert_eq!(own_grant(&app).await, json!({}));
}

/// A grant from before stamps has none; the first read stamps it, and a
/// rewrite after that drops it.
#[tokio::test]
async fn a_grant_without_a_stamp_is_stamped_on_first_use() {
    let dir = tempfile::tempdir().unwrap();
    notebooks(dir.path());
    let app = ganymede_server::build_router(state(dir.path()));
    let ids = file_ids(dir.path());
    let (id, _) = ids.index("index.ipynb");
    ids.set_grant(&id, Some(r#"{"read":["journal"]}"#), None)
        .unwrap();
    assert_eq!(own_grant(&app).await, json!({"read": ["journal"]}));
    std::fs::write(dir.path().join("index.ipynb"), "{\"replaced\": true}").unwrap();
    assert_eq!(own_grant(&app).await, json!({}));
}

/// A file replaced by a rename (`git checkout`, an editor, a download)
/// with the same size and the old modification time is a new file.
#[cfg(unix)]
#[tokio::test]
async fn a_same_size_replacement_with_the_old_mtime_drops_the_grant() {
    let dir = tempfile::tempdir().unwrap();
    notebooks(dir.path());
    let app = ganymede_server::build_router(state(dir.path()));
    http(&app, "PUT", GRANT_URL, Some(json!({"read": ["journal"]}))).await;
    let file = dir.path().join("index.ipynb");
    let mut bytes = std::fs::read(&file).unwrap();
    let mtime = std::fs::metadata(&file).unwrap().modified().unwrap();
    let at = bytes.iter().position(|b| *b == b'#').unwrap();
    bytes[at] = b'$';
    let new = dir.path().join("index.ipynb.new");
    std::fs::write(&new, &bytes).unwrap();
    std::fs::File::options()
        .write(true)
        .open(&new)
        .unwrap()
        .set_modified(mtime)
        .unwrap();
    std::fs::rename(&new, &file).unwrap();
    assert_eq!(own_grant(&app).await, json!({}));
}

/// `chmod` and the like are not edits: the grant stays.
#[cfg(unix)]
#[tokio::test]
async fn a_chmod_does_not_drop_the_grant() {
    use std::os::unix::fs::PermissionsExt;
    let dir = tempfile::tempdir().unwrap();
    notebooks(dir.path());
    let app = ganymede_server::build_router(state(dir.path()));
    let want = json!({"read": ["journal"]});
    http(&app, "PUT", GRANT_URL, Some(want.clone())).await;
    let file = dir.path().join("index.ipynb");
    std::fs::set_permissions(&file, std::fs::Permissions::from_mode(0o600)).unwrap();
    assert_eq!(own_grant(&app).await, want);
    std::fs::hard_link(&file, dir.path().join("alias.ipynb")).unwrap();
    assert_eq!(own_grant(&app).await, want);
}

/// A file replaced outside and then renamed through the server doesn't
/// take its grant to the new name.
#[tokio::test]
async fn a_replaced_file_renamed_through_the_server_loses_its_grant() {
    let dir = tempfile::tempdir().unwrap();
    notebooks(dir.path());
    let app = ganymede_server::build_router(state(dir.path()));
    http(&app, "PUT", GRANT_URL, Some(json!({"read": ["journal"]}))).await;
    std::fs::write(dir.path().join("index.ipynb"), "{\"replaced\": true}").unwrap();
    let (s, v) = http(
        &app,
        "PATCH",
        "/api/contents/index.ipynb",
        Some(json!({"path": "home.ipynb"})),
    )
    .await;
    assert_eq!(s, 200, "{v}");
    let (s, v) = http(&app, "GET", "/api/host/grants/home.ipynb", None).await;
    assert_eq!(s, 200, "{v}");
    assert_eq!(v["grant"], json!({}));
}

/// `notebooks.run` records its run (#1303) as the calling notebook's, and
/// `record: false` leaves it out.
#[tokio::test]
async fn a_notebooks_run_is_recorded_under_its_name() {
    let dir = tempfile::tempdir().unwrap();
    let data = tempfile::tempdir().unwrap();
    notebooks(dir.path());
    let nb = json!({"cells": [], "nbformat": 4, "nbformat_minor": 5,
        "metadata": {"kernelspec": {"name": "fake", "display_name": "Fake"}}});
    std::fs::write(dir.path().join("r.ipynb"), nb.to_string()).unwrap();
    let mut state = state(dir.path());
    state.runs = Arc::new(ganymede_server::ledger::Ledger::at(
        data.path().join("runs.db"),
    ));
    let session = state
        .sessions
        .create(SessionCreate {
            path: "index.ipynb".into(),
            name: None,
            type_: Some("notebook".into()),
            kernel: Default::default(),
        })
        .await
        .unwrap();
    let caller = Caller {
        kernel_id: session.kernel.id.clone(),
    };
    let config = HostConfig {
        run: vec![String::new()],
        ..Default::default()
    };
    let api = HostApi::new(state.clone(), &config);
    let app = build_router(state);

    let quiet = json!({"path": "r.ipynb", "record": false});
    let ran = api.call(&caller, "notebooks.run", quiet).await.unwrap();
    assert!(ran.get("run_id").is_none(), "{ran}");
    let ran = api
        .call(&caller, "notebooks.run", json!({"path": "r.ipynb"}))
        .await
        .unwrap();
    let (status, listed) = http(&app, "GET", "/api/runs?caller=notebook", None).await;
    assert_eq!(status, 200, "{listed}");
    assert_eq!(listed["runs"].as_array().unwrap().len(), 1, "{listed}");
    assert_eq!(listed["runs"][0]["id"], ran["run_id"]);
    assert_eq!(
        listed["runs"][0]["caller"],
        json!({"kind": "notebook", "name": "index.ipynb"})
    );
}

/// Between a restart's kernels being adopted and its sessions, a kernel has
/// the notebook carried for it, or none. One whose session did not arrive
/// keeps none, rather than that of another session on the kernel (#1307).
#[tokio::test]
async fn a_kernels_owner_is_the_one_carried_or_none() {
    let dir = tempfile::tempdir().unwrap();
    notebooks(dir.path());
    let (api, caller) = setup(dir.path(), "index.ipynb", &[""]).await;
    let carried = |session_id: &str| {
        vec![Owner {
            kernel_id: caller.kernel_id.clone(),
            session_id: Some(session_id.into()),
            path: Some("/journal/a.ipynb".into()),
        }]
    };
    let notebook = |caller: Caller| {
        let api = &api;
        async move { api.hello(&caller).await.notebook }
    };
    let other = Caller {
        kernel_id: "other".into(),
    };

    api.begin_adopting(carried("gone"));
    assert_eq!(
        notebook(caller.clone()).await.as_deref(),
        Some("journal/a.ipynb")
    );
    api.begin_adopting(Vec::new());
    assert_eq!(notebook(caller.clone()).await, None);
    assert_eq!(notebook(other).await, None);

    api.begin_adopting(carried("gone"));
    api.adopted();
    assert_eq!(notebook(caller.clone()).await, None);

    // No notebook and no grant at all: not the defaults, which would let a
    // notebook read the whole root. Its session on the kernel changes
    // nothing.
    let reads = || async {
        let params = json!({"path": "journal/a.ipynb"});
        let read = api.call(&caller, "notebooks.read", params).await;
        read.map(drop).map_err(|e| e.code)
    };
    assert!(reads().await.is_err());
    api.begin_adopting(vec![Owner {
        kernel_id: caller.kernel_id.clone(),
        session_id: None,
        path: None,
    }]);
    assert!(reads().await.is_err());
    api.adopted();
    assert!(reads().await.is_err());
    assert_eq!(notebook(caller.clone()).await, None);
}

// `runs.list` and `runs.get` (#1303).

/// A root with [`notebooks`] and the server's app, recording to a ledger.
struct Recorded {
    dir: tempfile::TempDir,
    state: AppState,
    app: axum::Router,
}

/// Write a one-cell notebook at `path`, run by the fake kernel.
fn write_cell(root: &std::path::Path, path: &str, source: &str) {
    let nb = json!({"cells": [{"cell_type": "code", "execution_count": null, "id": "a",
        "metadata": {}, "outputs": [], "source": source}],
        "nbformat": 4, "nbformat_minor": 5,
        "metadata": {"kernelspec": {"name": "fake", "display_name": "Fake"}}});
    let file = root.join(path);
    std::fs::create_dir_all(file.parent().unwrap()).unwrap();
    std::fs::write(file, nb.to_string()).unwrap();
}

fn recorded(db: &std::path::Path) -> Recorded {
    let dir = tempfile::tempdir().unwrap();
    notebooks(dir.path());
    for path in ["index.ipynb", "journal/a.ipynb", "journal-private/p.ipynb"] {
        write_cell(dir.path(), path, "1 + 1");
    }
    let mut state = state(dir.path());
    state.runs = Arc::new(ganymede_server::ledger::Ledger::at(db.to_path_buf()));
    Recorded {
        dir,
        app: build_router(state.clone()),
        state,
    }
}

fn ledger_db() -> (tempfile::TempDir, std::path::PathBuf) {
    let data = tempfile::tempdir().unwrap();
    let db = data.path().join("runs.db");
    (data, db)
}

impl Recorded {
    /// Run `path` over HTTP, and the record's id.
    async fn run(&self, path: &str) -> String {
        self.run_with(json!({ "path": path })).await
    }

    async fn run_with(&self, body: Value) -> String {
        let (status, ran) = http(&self.app, "POST", "/api/notebooks/run", Some(body)).await;
        assert_eq!(status, 200, "{ran}");
        ran["run_id"].as_str().expect("recorded").to_string()
    }

    /// The kernel of a session on `path`.
    async fn caller(&self, path: &str) -> Caller {
        let session = self
            .state
            .sessions
            .create(SessionCreate {
                path: path.into(),
                name: Some(path.into()),
                type_: Some("notebook".into()),
                kernel: Default::default(),
            })
            .await
            .unwrap();
        Caller {
            kernel_id: session.kernel.id,
        }
    }

    fn api(&self, read: &[&str]) -> HostApi {
        let config = HostConfig {
            read: read.iter().map(|s| s.to_string()).collect(),
            run: vec![String::new()],
            ..Default::default()
        };
        HostApi::new(self.state.clone(), &config)
    }

    async fn delete(&self, path: &str) {
        let url = format!("/api/contents/{path}");
        let (status, body) = http(&self.app, "DELETE", &url, None).await;
        assert_eq!(status, 204, "{body}");
    }

    async fn rename(&self, from: &str, to: &str) {
        let url = format!("/api/contents/{from}");
        let (status, body) = http(&self.app, "PATCH", &url, Some(json!({ "path": to }))).await;
        assert_eq!(status, 200, "{body}");
    }
}

/// The ids `runs.list` answers, newest first.
async fn run_ids(api: &HostApi, caller: &Caller, params: Value) -> Vec<String> {
    let listed = api.call(caller, "runs.list", params).await.unwrap();
    ids_in(&listed)
}

fn ids_in(listed: &Value) -> Vec<String> {
    paths_of(&listed["runs"], "id")
}

/// Whether `runs.get` answers `id`, which `runs.list` must agree with.
async fn sees_run(api: &HostApi, caller: &Caller, id: &str) -> bool {
    let listed = run_ids(api, caller, json!({}))
        .await
        .iter()
        .any(|r| r == id);
    let got = api.call(caller, "runs.get", json!({ "id": id })).await;
    match got {
        Ok(ref run) => assert_eq!(run["id"], id),
        Err(ref e) => assert_eq!(
            (e.code, e.message.as_str()),
            ("failed", "no such run"),
            "{e:?}"
        ),
    }
    assert_eq!(listed, got.is_ok(), "list and get differ on {id}");
    listed
}

/// A notebook sees the runs of what it may read, and of itself whatever its
/// grant, and no others.
#[tokio::test]
async fn run_records_follow_the_read_grant() {
    let (_data, db) = ledger_db();
    let r = recorded(&db);
    let readable = r.run("journal/a.ipynb").await;
    let own = r.run("index.ipynb").await;
    let outside = r.run("journal-private/p.ipynb").await;
    let caller = r.caller("index.ipynb").await;

    let api = r.api(&["journal"]);
    assert!(sees_run(&api, &caller, &readable).await);
    assert!(!sees_run(&api, &caller, &outside).await);
    // Its own notebook, with no read grant at all.
    let api = r.api(&[]);
    assert!(sees_run(&api, &caller, &own).await);
    assert!(!sees_run(&api, &caller, &readable).await);
    // No record has this id: the same answer as for a hidden one.
    assert!(!sees_run(&api, &caller, "no-such-id").await);
}

/// A deleted notebook's last path isn't known (it may have been renamed
/// out of a grant first), so only a grant of the whole root sees its runs:
/// not one on where it ran, and not being at that path now.
#[tokio::test]
async fn a_deleted_notebooks_runs_need_a_grant_of_everything() {
    let (_data, db) = ledger_db();
    let r = recorded(&db);
    let moved = r.run("journal/a.ipynb").await;
    r.rename("journal/a.ipynb", "journal-private/a2.ipynb")
        .await;
    r.delete("journal-private/a2.ipynb").await;
    let own = r.run("index.ipynb").await;
    r.delete("index.ipynb").await;
    write_cell(r.dir.path(), "index.ipynb", "2");
    let caller = r.caller("index.ipynb").await;

    let api = r.api(&["journal"]);
    assert!(!sees_run(&api, &caller, &moved).await);
    assert!(run_ids(&api, &caller, json!({})).await.is_empty());
    assert!(!sees_run(&r.api(&["index.ipynb"]), &caller, &own).await);
    let api = r.api(&[""]);
    assert!(sees_run(&api, &caller, &moved).await);
    assert!(sees_run(&api, &caller, &own).await);
}

/// A file removed outside the server keeps its file id and path, and a link
/// may be left dangling: neither is there to be read.
#[tokio::test]
async fn a_notebook_with_no_file_needs_a_grant_of_everything() {
    let (_data, db) = ledger_db();
    let r = recorded(&db);
    let removed = r.run("journal/a.ipynb").await;
    std::fs::remove_file(r.dir.path().join("journal/a.ipynb")).unwrap();
    let caller = r.caller("index.ipynb").await;
    assert!(!sees_run(&r.api(&["journal"]), &caller, &removed).await);
    assert!(sees_run(&r.api(&[""]), &caller, &removed).await);

    #[cfg(unix)]
    {
        let root = r.dir.path();
        write_cell(root, "journal/target.ipynb", "1");
        std::os::unix::fs::symlink("target.ipynb", root.join("journal/link.ipynb")).unwrap();
        let linked = r.run("journal/link.ipynb").await;
        assert!(sees_run(&r.api(&["journal"]), &caller, &linked).await);
        std::fs::remove_file(root.join("journal/target.ipynb")).unwrap();
        assert!(!sees_run(&r.api(&["journal"]), &caller, &linked).await);
        assert!(sees_run(&r.api(&[""]), &caller, &linked).await);
    }
}

/// A file id lookup that fails can't say where a notebook is now: the call
/// is `unavailable`, not an answer from where it was at the run.
#[tokio::test]
async fn a_failed_file_id_lookup_is_unavailable() {
    let (_data, db) = ledger_db();
    let r = recorded(&db);
    let id = r.run("journal/a.ipynb").await;
    let caller = r.caller("index.ipynb").await;
    let api = r.api(&["journal"]);
    assert!(sees_run(&api, &caller, &id).await);
    rusqlite::Connection::open(r.dir.path().join(".ids.db"))
        .unwrap()
        .execute_batch("DROP TABLE file_ids")
        .unwrap();
    for (method, params) in [
        ("runs.list", json!({})),
        ("runs.list", json!({"path": "journal/a.ipynb"})),
        ("runs.get", json!({ "id": id })),
    ] {
        let got = api.call(&caller, method, params.clone()).await;
        let err = got.expect_err(&format!("{method} {params}"));
        assert_eq!(
            (err.code, &*err.message),
            ("unavailable", "the run ledger isn't available"),
            "{method} {params}"
        );
    }
}

/// A link in a granted folder opens nothing outside the grant: not the
/// runs of the notebook it leads to.
#[cfg(unix)]
#[tokio::test]
async fn a_symlink_shows_no_runs_of_what_it_leads_to() {
    let (_data, db) = ledger_db();
    let r = recorded(&db);
    let root = r.dir.path();
    std::os::unix::fs::symlink(
        "../journal-private/p.ipynb",
        root.join("journal/link.ipynb"),
    )
    .unwrap();
    let linked = r.run("journal/link.ipynb").await;
    let caller = r.caller("index.ipynb").await;
    assert!(!sees_run(&r.api(&["journal"]), &caller, &linked).await);
    let api = r.api(&["journal", "journal-private"]);
    assert!(sees_run(&api, &caller, &linked).await);
}

/// A run through a link, a file's or a folder's, stays hidden from grants
/// that don't cover where it led, once an ordinary file takes the link's
/// place. Where it led is in no record.
#[cfg(unix)]
#[tokio::test]
async fn a_run_through_a_link_needs_a_grant_of_where_it_led() {
    use std::os::unix::fs::symlink;
    let (_data, db) = ledger_db();
    let r = recorded(&db);
    let root = r.dir.path();
    write_cell(root, "journal-private/g.ipynb", "1");
    symlink(
        "../journal-private/p.ipynb",
        root.join("journal/link.ipynb"),
    )
    .unwrap();
    symlink("../journal-private", root.join("journal/dir")).unwrap();
    let file = r.run("journal/link.ipynb").await;
    let folder = r.run("journal/dir/g.ipynb").await;

    for link in ["journal/link.ipynb", "journal/dir"] {
        std::fs::remove_file(root.join(link)).unwrap();
    }
    for path in ["journal/link.ipynb", "journal/dir/g.ipynb"] {
        write_cell(root, path, "2");
    }
    let caller = r.caller("index.ipynb").await;
    let api = r.api(&["journal"]);
    for id in [&file, &folder] {
        assert!(!sees_run(&api, &caller, id).await, "{id}");
    }
    let api = r.api(&["journal", "journal-private"]);
    assert!(sees_run(&api, &caller, &file).await);
    assert!(sees_run(&api, &caller, &folder).await);
    for id in [&file, &folder] {
        let (_, record) = http(&r.app, "GET", &format!("/api/runs/{id}"), None).await;
        assert!(record.get("leads_to").is_none(), "{record}");
        let got = api.call(&caller, "runs.get", json!({ "id": id })).await;
        assert!(got.unwrap().get("leads_to").is_none());
    }
}

/// A caller that sees none of many large records gets its answer without
/// reading them: they are decided by their notebooks alone. Parsing all of
/// them takes over a minute in a debug build.
#[tokio::test]
async fn hidden_records_are_not_read() {
    let (_data, db) = ledger_db();
    let r = recorded(&db);
    r.run("journal-private/p.ipynb").await;
    // Copies of that one row, with 100 KB of parameters each: an array of
    // numbers, which is slow to parse.
    rusqlite::Connection::open(&db)
        .unwrap()
        .execute_batch(
            "CREATE TEMP TABLE big AS
                 SELECT '[' || replace(hex(zeroblob(50000)), '00', '1,') || '1]' AS params;
             WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 4999)
             INSERT INTO runs (id, root, file_id, path, source_hash, kernel, caller, params,
                 status, results, checks_omitted, started_ms, instance)
             SELECT 'copy-' || i, root, file_id, path, source_hash, kernel, caller, big.params,
                 status, results, 0, started_ms, instance
             FROM n, runs, big WHERE runs.seq = 1",
        )
        .unwrap();
    let caller = r.caller("index.ipynb").await;
    let api = r.api(&["journal"]);
    let started = Instant::now();
    let listed = api.call(&caller, "runs.list", json!({})).await.unwrap();
    let took = started.elapsed();
    assert_eq!(listed, json!({"runs": [], "next": null}));
    assert!(took < Duration::from_secs(15), "{took:?}");
}

/// A run's kernel sees what both its caller and its own notebook may read.
#[tokio::test]
async fn a_nested_runs_records_pass_every_grant_up_the_chain() {
    let (_data, db) = ledger_db();
    let r = recorded(&db);
    write_cell(r.dir.path(), "reports/slow.ipynb", "sleep 30000");
    let wide = Some(json!({"read": [""]}));
    let grant = "/api/host/grants/reports/slow.ipynb";
    let (status, body) = http(&r.app, "PUT", grant, wide).await;
    assert_eq!(status, 200, "{body}");
    let readable = r.run("journal/a.ipynb").await;
    let outside = r.run("journal-private/p.ipynb").await;
    let caller = r.caller("index.ipynb").await;
    let api = Arc::new(r.api(&["journal"]));
    let (call, run) = start_run(&api, &r.state, &caller, "reports/slow.ipynb").await;
    assert!(sees_run(&api, &run, &readable).await);
    assert!(!sees_run(&api, &run, &outside).await);
    call.abort();
    // A grant naming a link the caller's grant covers textually leads out
    // of it: the caller's grant, checked where the link goes, still holds.
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink("../journal-private", r.dir.path().join("journal/dir")).unwrap();
        let linked = Some(json!({"read": ["journal/dir"]}));
        let (status, body) = http(&r.app, "PUT", grant, linked).await;
        assert_eq!(status, 200, "{body}");
        let (call, run) = start_run(&api, &r.state, &caller, "reports/slow.ipynb").await;
        assert!(!sees_run(&api, &run, &outside).await);
        call.abort();
    }
}

/// What only the callers' grants hide from a run that reads widely: a
/// deleted notebook's run, and a run that went through a link out of them.
#[cfg(unix)]
#[tokio::test]
async fn a_nested_runs_outer_grants_hide_gone_and_linked_notebooks() {
    let (_data, db) = ledger_db();
    let r = recorded(&db);
    let root = r.dir.path();
    write_cell(root, "reports/slow.ipynb", "sleep 30000");
    write_cell(root, "journal/gone.ipynb", "1");
    let link = root.join("journal/link.ipynb");
    std::os::unix::fs::symlink("../journal-private/p.ipynb", &link).unwrap();
    std::os::unix::fs::symlink("../journal-private", root.join("journal/dir")).unwrap();
    let gone = r.run("journal/gone.ipynb").await;
    let linked = r.run("journal/link.ipynb").await;
    r.delete("journal/gone.ipynb").await;
    std::fs::remove_file(&link).unwrap();
    write_cell(root, "journal/link.ipynb", "2");
    let caller = r.caller("index.ipynb").await;
    let api = Arc::new(r.api(&["journal"]));
    // The whole root; and the linked file by name, with the link to where
    // it led, so that the run's own grant covers both ends.
    for read in [json!([""]), json!(["journal/dir", "journal/link.ipynb"])] {
        let grant = "/api/host/grants/reports/slow.ipynb";
        let body = Some(json!({ "read": read }));
        let (status, body) = http(&r.app, "PUT", grant, body).await;
        assert_eq!(status, 200, "{body}");
        let (call, run) = start_run(&api, &r.state, &caller, "reports/slow.ipynb").await;
        for id in [&gone, &linked] {
            assert!(!sees_run(&api, &run, id).await, "{read}: {id}");
        }
        call.abort();
    }
}

/// A folder now at a notebook's path is no notebook: the run is one of a
/// notebook that is gone.
#[tokio::test]
async fn a_folder_at_a_notebooks_path_is_not_the_notebook() {
    let (_data, db) = ledger_db();
    let r = recorded(&db);
    let id = r.run("journal/a.ipynb").await;
    let path = r.dir.path().join("journal/a.ipynb");
    std::fs::remove_file(&path).unwrap();
    std::fs::create_dir(&path).unwrap();
    let caller = r.caller("index.ipynb").await;
    assert!(!sees_run(&r.api(&["journal"]), &caller, &id).await);
    assert!(sees_run(&r.api(&[""]), &caller, &id).await);
}

/// A link replaced between the load of a notebook and its record: what was
/// read may not be what the path leads to, so only a grant of everything
/// covers the record. The file id database, held by another writer, holds
/// the run between the two.
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn a_link_changed_before_the_record_needs_a_grant_of_everything() {
    let (_data, db) = ledger_db();
    let r = recorded(&db);
    let root = r.dir.path().to_path_buf();
    let link = root.join("journal/link.ipynb");
    std::os::unix::fs::symlink("../journal-private/p.ipynb", &link).unwrap();
    let ids = rusqlite::Connection::open(root.join(".ids.db")).unwrap();
    ids.execute_batch("BEGIN EXCLUSIVE").unwrap();
    let app = r.app.clone();
    let run = tokio::spawn(async move {
        let body = json!({"path": "journal/link.ipynb"});
        http(&app, "POST", "/api/notebooks/run", Some(body)).await
    });
    // Long enough to read the notebook; the id database waits 5 s.
    tokio::time::sleep(Duration::from_secs(1)).await;
    assert!(!run.is_finished());
    std::fs::remove_file(&link).unwrap();
    write_cell(&root, "journal/link.ipynb", "2");
    ids.execute_batch("ROLLBACK").unwrap();
    let (status, ran) = run.await.unwrap();
    assert_eq!(status, 200, "{ran}");
    let id = ran["run_id"].as_str().unwrap();
    let caller = r.caller("index.ipynb").await;
    assert!(!sees_run(&r.api(&["journal"]), &caller, id).await);
    assert!(sees_run(&r.api(&[""]), &caller, id).await);
}

impl Recorded {
    /// Open the room of the notebook at `path`, as a client does, and leave
    /// it unedited: it stays open for a while.
    async fn open_room(&self, path: &str) -> String {
        let url = format!("/api/collaboration/session/{path}");
        let body = json!({"format": "json", "type": "notebook"});
        let (status, session) = http(&self.app, "PUT", &url, Some(body)).await;
        assert!(status == 200 || status == 201, "{status} {session}");
        let id = format!("json:notebook:{}", session["fileId"].as_str().unwrap());
        let kernel = self.caller("index.ipynb").await.kernel_id;
        let url = format!("/api/kernels/{kernel}/execute");
        // A cell it doesn't have: the room opens, and nothing runs.
        let body = json!({"document_id": id, "cells": [{"cell_id": "nope"}]});
        let (status, answer) = http(&self.app, "POST", &url, Some(body)).await;
        assert_eq!(status, 400, "{answer}");
        assert_eq!(answer["error"], "cell_not_found");
        id
    }

    /// The source `notebooks.read` answers for `path`, from its room.
    async fn source(&self, caller: &Caller, path: &str) -> String {
        let read = self.api(&[""]);
        let got = read
            .call(caller, "notebooks.read", json!({ "path": path }))
            .await
            .unwrap();
        got.to_string()
    }
}

/// Where each record of `db` led, oldest first.
fn led(db: &std::path::Path) -> Vec<Option<String>> {
    let db = rusqlite::Connection::open(db).unwrap();
    let mut rows = db
        .prepare("SELECT leads_to FROM runs ORDER BY seq")
        .unwrap();
    let rows = rows.query_map([], |r| r.get(0)).unwrap();
    rows.map(Result::unwrap).collect()
}

/// A run from an open room is of what the room holds, which it read through
/// a link that an ordinary file has replaced since. The file isn't a
/// notebook, so the room can't take it in.
#[cfg(unix)]
#[tokio::test]
async fn a_room_opened_through_a_link_now_a_file_needs_a_grant_of_everything() {
    let (_data, db) = ledger_db();
    let r = recorded(&db);
    let link = r.dir.path().join("journal/link.ipynb");
    std::os::unix::fs::symlink("../journal-private/p.ipynb", &link).unwrap();
    r.open_room("journal/link.ipynb").await;
    std::fs::remove_file(&link).unwrap();
    std::fs::write(&link, "not a notebook").unwrap();
    let id = r.run("journal/link.ipynb").await;
    let caller = r.caller("index.ipynb").await;
    assert!(!sees_run(&r.api(&["journal"]), &caller, &id).await);
    assert!(sees_run(&r.api(&[""]), &caller, &id).await);
}

/// The other way around: the room read a file that a link has replaced.
#[cfg(unix)]
#[tokio::test]
async fn a_room_opened_on_a_file_now_a_link_needs_a_grant_of_everything() {
    let (_data, db) = ledger_db();
    let r = recorded(&db);
    let root = r.dir.path();
    write_cell(root, "journal/b.ipynb", "1");
    std::fs::write(root.join("journal-private/bad.ipynb"), "not a notebook").unwrap();
    r.open_room("journal/b.ipynb").await;
    std::fs::remove_file(root.join("journal/b.ipynb")).unwrap();
    std::os::unix::fs::symlink("../journal-private/bad.ipynb", root.join("journal/b.ipynb"))
        .unwrap();
    let id = r.run("journal/b.ipynb").await;
    assert_eq!(led(&db), [Some("/".to_string())]);
    let caller = r.caller("index.ipynb").await;
    let api = r.api(&["journal", "journal-private"]);
    assert!(!sees_run(&api, &caller, &id).await);
}

/// Once the room has reloaded, a run records where the path leads now.
#[cfg(unix)]
#[tokio::test]
async fn a_reloaded_room_records_what_is_there_now() {
    let (_data, db) = ledger_db();
    let r = recorded(&db);
    let root = r.dir.path();
    write_cell(root, "journal-private/q.ipynb", "'from q'");
    let link = root.join("journal/link.ipynb");
    std::os::unix::fs::symlink("../journal-private/p.ipynb", &link).unwrap();
    let caller = r.caller("index.ipynb").await;
    r.open_room("journal/link.ipynb").await;
    let reloaded = |text: &'static str| {
        let (r, caller) = (&r, &caller);
        async move {
            let deadline = Instant::now() + Duration::from_secs(10);
            while !r.source(caller, "journal/link.ipynb").await.contains(text) {
                assert!(Instant::now() < deadline, "the room never read {text}");
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        }
    };
    std::fs::remove_file(&link).unwrap();
    write_cell(root, "journal/link.ipynb", "'a file'");
    reloaded("a file").await;
    r.run("journal/link.ipynb").await;
    std::fs::remove_file(&link).unwrap();
    std::os::unix::fs::symlink("../journal-private/q.ipynb", &link).unwrap();
    reloaded("from q").await;
    r.run("journal/link.ipynb").await;
    assert_eq!(led(&db), [None, Some("journal-private/q.ipynb".into())]);
}

/// An open room on an ordinary notebook records no target, also after the
/// notebook is renamed and after the room has saved it.
#[tokio::test]
async fn an_ordinary_notebooks_room_records_no_target() {
    let (_data, db) = ledger_db();
    let r = recorded(&db);
    let id = r.open_room("journal/a.ipynb").await;
    r.run("journal/a.ipynb").await;
    r.rename("journal/a.ipynb", "journal/b.ipynb").await;
    r.run("journal/b.ipynb").await;
    let kernel = r.caller("index.ipynb").await.kernel_id;
    let url = format!("/api/kernels/{kernel}/execute");
    let body = json!({"document_id": id, "cells": "all", "wait": 10});
    let (status, answer) = http(&r.app, "POST", &url, Some(body)).await;
    assert_eq!(status, 200, "{answer}");
    let file = r.dir.path().join("journal/b.ipynb");
    let deadline = Instant::now() + Duration::from_secs(10);
    while !std::fs::read_to_string(&file)
        .unwrap()
        .contains("ran_source_hash")
    {
        assert!(Instant::now() < deadline, "the room never saved");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    r.run("journal/b.ipynb").await;
    assert_eq!(led(&db), [None, None, None]);
}

/// A room takes where its path leads again when the notebook is renamed,
/// here into a linked folder.
#[cfg(unix)]
#[tokio::test]
async fn a_room_renamed_into_a_linked_folder_records_where_it_is() {
    let (_data, db) = ledger_db();
    let r = recorded(&db);
    std::os::unix::fs::symlink("../journal-private", r.dir.path().join("journal/dir")).unwrap();
    r.open_room("journal/a.ipynb").await;
    r.rename("journal/a.ipynb", "journal/dir/moved.ipynb").await;
    r.run("journal/dir/moved.ipynb").await;
    assert_eq!(led(&db), [Some("journal-private/moved.ipynb".into())]);
}

/// A relative link renamed into another folder leads to another file,
/// which the room hasn't read.
#[cfg(unix)]
#[tokio::test]
async fn a_renamed_relative_link_is_not_what_its_room_read() {
    let (_data, db) = ledger_db();
    let r = recorded(&db);
    let root = r.dir.path();
    std::fs::create_dir_all(root.join("journal/sub")).unwrap();
    std::fs::create_dir_all(root.join("journal/journal")).unwrap();
    std::fs::write(root.join("journal/journal/a.ipynb"), "not a notebook").unwrap();
    std::os::unix::fs::symlink("../journal/a.ipynb", root.join("journal/link.ipynb")).unwrap();
    r.open_room("journal/link.ipynb").await;
    r.rename("journal/link.ipynb", "journal/sub/link.ipynb")
        .await;
    r.run("journal/sub/link.ipynb").await;
    assert_eq!(led(&db), [Some("/".to_string())]);
}

/// A kernel with no notebook and no grant sees no record.
#[tokio::test]
async fn a_kernel_with_no_grant_sees_no_runs() {
    let (_data, db) = ledger_db();
    let r = recorded(&db);
    let id = r.run("index.ipynb").await;
    let caller = r.caller("index.ipynb").await;
    let api = r.api(&[""]);
    assert!(sees_run(&api, &caller, &id).await);
    api.begin_adopting(vec![Owner {
        kernel_id: caller.kernel_id.clone(),
        session_id: None,
        path: None,
    }]);
    api.adopted();
    assert!(!sees_run(&api, &caller, &id).await);
}

/// A run started by a kernel with no notebook records a notebook's run
/// with no name.
#[tokio::test]
async fn a_run_by_a_kernel_with_no_notebook_names_none() {
    let (_data, db) = ledger_db();
    let r = recorded(&db);
    let kernel = r
        .state
        .kernels
        .start_with_env(Some("fake"), None, None, Vec::new())
        .await
        .unwrap();
    let caller = Caller {
        kernel_id: kernel.id.clone(),
    };
    let api = r.api(&[""]);
    let params = json!({"path": "journal/a.ipynb"});
    let ran = api.call(&caller, "notebooks.run", params).await.unwrap();
    let id = ran["run_id"].as_str().expect("recorded");
    let (_, record) = http(&r.app, "GET", &format!("/api/runs/{id}"), None).await;
    assert_eq!(record["caller"], json!({"kind": "notebook"}));
}

/// Another server's root, recorded in the same database, is not this one's.
#[tokio::test]
async fn another_roots_runs_are_not_seen() {
    let (_data, db) = ledger_db();
    let here = recorded(&db);
    let there = recorded(&db);
    let mine = here.run("journal/a.ipynb").await;
    let theirs = there.run("journal/a.ipynb").await;
    let caller = here.caller("index.ipynb").await;
    let api = here.api(&[""]);
    assert!(sees_run(&api, &caller, &mine).await);
    assert!(!sees_run(&api, &caller, &theirs).await);
}

/// A page fills up with readable records, and `next` is there only while
/// more of them are.
#[tokio::test]
async fn run_pages_count_only_what_the_caller_sees() {
    let (_data, db) = ledger_db();
    let r = recorded(&db);
    let mut seen = Vec::new();
    for _ in 0..3 {
        r.run("journal-private/p.ipynb").await;
        seen.insert(0, r.run("journal/a.ipynb").await);
        r.run("journal-private/p.ipynb").await;
    }
    let caller = r.caller("index.ipynb").await;
    let api = r.api(&["journal"]);
    let page = |params: Value| api.call(&caller, "runs.list", params);

    let first = page(json!({"limit": 2})).await.unwrap();
    assert_eq!(ids_in(&first), seen[..2], "{first}");
    let next = first["next"].as_str().expect("more to come");
    let second = page(json!({"limit": 2, "cursor": next})).await.unwrap();
    assert_eq!(ids_in(&second), seen[2..], "{second}");
    assert_eq!(second["next"], Value::Null);
    // Only unreadable ones are older than the last page.
    let all = page(json!({"limit": 3})).await.unwrap();
    assert_eq!(ids_in(&all), seen);
    assert_eq!(all["next"], Value::Null);
    // As REST, a limit under 1 is 1.
    assert_eq!(run_ids(&api, &caller, json!({"limit": 0})).await, seen[..1]);
}

/// The filters are `GET /api/runs`', with its error texts.
#[tokio::test]
async fn run_filters_and_bad_values() {
    let (_data, db) = ledger_db();
    let r = recorded(&db);
    write_cell(r.dir.path(), "journal/bad.ipynb", "raise");
    let ok = r.run("journal/a.ipynb").await;
    let bad = r.run("journal/bad.ipynb").await;
    let caller = r.caller("index.ipynb").await;
    let api = r.api(&[""]);
    let ran = api
        .call(&caller, "notebooks.run", json!({"path": "journal/a.ipynb"}))
        .await
        .unwrap();
    let nested = ran["run_id"].as_str().unwrap().to_string();
    let get = |params: Value| run_ids(&api, &caller, params);

    assert_eq!(get(json!({})).await, [&*nested, &bad, &ok]);
    assert_eq!(get(json!({"path": "journal/bad.ipynb"})).await, [&*bad]);
    assert_eq!(get(json!({"status": "error"})).await, [&*bad]);
    assert_eq!(get(json!({"caller": "notebook"})).await, [&*nested]);
    assert_eq!(get(json!({"since": "2000-01-01"})).await.len(), 3);
    assert!(get(json!({"since": "2100-01-01T00:00:00Z"}))
        .await
        .is_empty());
    // Null is absent, and an unknown parameter is ignored, as elsewhere.
    let spare = json!({"status": null, "path": null, "limit": null, "colour": "red"});
    assert_eq!(get(spare).await.len(), 3);

    let status = "status must be one of running, ok, error, timeout, cancelled";
    let since = "since must be an RFC 3339 time or a date";
    let limit = "limit must be a whole number";
    for (params, message) in [
        (json!({"status": "done"}), status),
        (json!({"status": 1}), "`status` must be a string"),
        (
            json!({"caller": "me"}),
            "caller must be one of http, notebook, cli",
        ),
        (json!({"caller": true}), "`caller` must be a string"),
        (json!({"since": "yesterday"}), since),
        (json!({"since": 0}), "`since` must be a string"),
        (json!({"limit": "2"}), limit),
        (json!({"limit": 1.5}), limit),
        (json!({"limit": -1}), limit),
        (json!({"cursor": "x"}), "unknown cursor"),
        (json!({"cursor": 3}), "`cursor` must be a string"),
        (json!({"path": 3}), "`path` must be a string"),
    ] {
        let err = api
            .call(&caller, "runs.list", params.clone())
            .await
            .unwrap_err();
        assert_eq!((err.code, &*err.message), ("failed", message), "{params}");
    }
    for params in [json!({}), json!({"id": 3})] {
        let err = api.call(&caller, "runs.get", params).await.unwrap_err();
        assert_eq!(
            (err.code, &*err.message),
            ("failed", "`id` must be a string")
        );
    }
}

/// A `path` outside the grant, or with `..`, is `denied`, before the ledger
/// is asked: one that is off says the same.
#[tokio::test]
async fn a_run_path_outside_the_grant_is_denied() {
    let dir = tempfile::tempdir().unwrap();
    notebooks(dir.path());
    let (api, caller) = setup(dir.path(), "index.ipynb", &["journal"]).await;
    for (path, message) in [
        (
            "journal-private/p.ipynb",
            "journal-private/p.ipynb is outside this notebook's read grant",
        ),
        (
            "journal/../journal/a.ipynb",
            "journal/../journal/a.ipynb: `..` is not allowed",
        ),
    ] {
        let err = api
            .call(&caller, "runs.list", json!({ "path": path }))
            .await
            .unwrap_err();
        assert_eq!((err.code, &*err.message), ("denied", message));
    }
}

/// `hello` lists the run methods only with a ledger, and a ledger that is off
/// or can't be opened is `unavailable`, saying no more.
#[tokio::test]
async fn run_methods_need_the_ledger() {
    let (data, db) = ledger_db();
    let r = recorded(&db);
    let caller = r.caller("index.ipynb").await;
    let methods = r.api(&[""]).hello(&caller).await.methods;
    assert!(methods.contains(&"runs.list".to_string()), "{methods:?}");
    assert!(methods.contains(&"runs.get".to_string()), "{methods:?}");

    let off = state(r.dir.path());
    let mut unopenable = state(r.dir.path());
    unopenable.runs = Arc::new(ganymede_server::ledger::Ledger::at(
        data.path().to_path_buf(),
    ));
    for (state, listed) in [(off, false), (unopenable, true)] {
        let api = HostApi::new(state, &HostConfig::default());
        let methods = api.hello(&caller).await.methods;
        assert_eq!(methods.iter().any(|m| m.starts_with("runs.")), listed);
        for (method, params) in [("runs.list", json!({})), ("runs.get", json!({"id": "x"}))] {
            let err = api.call(&caller, method, params).await.unwrap_err();
            assert_eq!(
                (err.code, &*err.message),
                ("unavailable", "the run ledger isn't available")
            );
        }
    }
}

/// `runs.get` of `id` as a kernel on `journal/v.ipynb` sees it, with `read`.
async fn viewed(r: &Recorded, read: &[&str], id: &str) -> Value {
    write_cell(r.dir.path(), "journal/v.ipynb", "1");
    let caller = r.caller("journal/v.ipynb").await;
    let api = r.api(read);
    let got = api
        .call(&caller, "runs.get", json!({ "id": id }))
        .await
        .unwrap();
    let listed = api.call(&caller, "runs.list", json!({})).await.unwrap();
    let same = listed["runs"].as_array().unwrap().iter();
    assert!(same.into_iter().any(|run| *run == got), "{got} {listed}");
    got
}

#[tokio::test]
async fn a_calling_notebooks_name_is_shown_only_to_those_who_may_read_it() {
    let (_data, db) = ledger_db();
    let r = recorded(&db);
    let caller = r.caller("index.ipynb").await;
    let ran = r
        .api(&[""])
        .call(&caller, "notebooks.run", json!({"path": "journal/a.ipynb"}))
        .await
        .unwrap();
    let id = ran["run_id"].as_str().unwrap();
    let narrow = viewed(&r, &["journal"], id).await;
    assert_eq!(narrow["caller"], json!({"kind": "notebook"}));
    let wide = viewed(&r, &[""], id).await;
    assert_eq!(
        wide["caller"],
        json!({"kind": "notebook", "name": "index.ipynb"})
    );
}

#[tokio::test]
async fn a_persons_login_is_never_shown() {
    let (_data, db) = ledger_db();
    let r = recorded(&db);
    let tailnet = r
        .app
        .clone()
        .layer(axum::Extension(ganymede_server::auth::TailnetUser(
            "ann@example.com".into(),
        )));
    let body = Some(json!({"path": "journal/a.ipynb"}));
    let (status, ran) = http(&tailnet, "POST", "/api/notebooks/run", body).await;
    assert_eq!(status, 200, "{ran}");
    let id = ran["run_id"].as_str().unwrap();
    let (_, record) = http(&r.app, "GET", &format!("/api/runs/{id}"), None).await;
    assert_eq!(record["caller"]["name"], "ann@example.com", "{record}");
    let seen = viewed(&r, &[""], id).await;
    assert_eq!(seen["caller"], json!({"kind": "http"}));
}

#[tokio::test]
async fn where_a_notebook_ran_is_shown_only_to_those_who_may_read_it() {
    let (_data, db) = ledger_db();
    let r = recorded(&db);
    let id = r.run("journal-private/p.ipynb").await;
    r.rename("journal-private/p.ipynb", "journal/moved.ipynb")
        .await;
    let narrow = viewed(&r, &["journal"], &id).await;
    assert_eq!(narrow["path"], "journal/moved.ipynb");
    assert!(narrow.get("path_at_run").is_none(), "{narrow}");
    let wide = viewed(&r, &[""], &id).await;
    assert_eq!(wide["path_at_run"], "journal-private/p.ipynb");
}

#[tokio::test]
async fn a_runs_copy_is_shown_only_to_those_who_may_read_it() {
    let (_data, db) = ledger_db();
    let r = recorded(&db);
    let id = r
        .run_with(json!({"path": "journal/a.ipynb", "save": "copy"}))
        .await;
    let narrow = viewed(&r, &["journal"], &id).await;
    assert!(narrow.get("copy").is_none(), "{narrow}");
    let wide = viewed(&r, &["journal", "runs"], &id).await;
    let copy = wide["copy"].as_str().unwrap();
    assert!(copy.starts_with("runs/journal/a/"), "{copy}");
}

/// Parameters and results stay out of the log through the run record calls.
#[test]
fn run_record_calls_log_no_parameters_or_results() {
    const SECRET: &str = "host-runs-secret-51c2";
    #[derive(Clone, Default)]
    struct Sink(Arc<std::sync::Mutex<Vec<u8>>>);
    impl std::io::Write for Sink {
        fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
            self.0.lock().unwrap().extend_from_slice(bytes);
            Ok(bytes.len())
        }
        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }
    let sink = Sink::default();
    let writer = sink.clone();
    // For the whole test binary, the only test to set one: a thread's own
    // subscriber misses lines that other tests' threads logged first.
    let subscriber = tracing_subscriber::fmt()
        .with_max_level(tracing::Level::TRACE)
        .with_ansi(false)
        .with_writer(move || writer.clone())
        .finish();
    tracing::subscriber::set_global_default(subscriber).unwrap();
    let runtime = tokio::runtime::Runtime::new().unwrap();
    runtime.block_on(async {
        let (_data, db) = ledger_db();
        let r = recorded(&db);
        write_cell(
            r.dir.path(),
            "journal/s.ipynb",
            &format!("result out \"{SECRET}\""),
        );
        let id = r
            .run_with(json!({"path": "journal/s.ipynb", "params": {"key": SECRET}}))
            .await;
        let caller = r.caller("index.ipynb").await;
        let api = r.api(&[""]);
        let got = api.call(&caller, "runs.get", json!({ "id": id })).await;
        let got = got.unwrap();
        assert_eq!(got["params"]["key"], SECRET);
        assert_eq!(got["results"]["out"], SECRET);
        api.call(&caller, "runs.list", json!({})).await.unwrap();
        api.call(&caller, "runs.list", json!({"status": "no"}))
            .await
            .unwrap_err();
        // A line these calls do log, so the check below reads a live log.
        let off = HostApi::new(state(r.dir.path()), &HostConfig::default());
        off.call(&caller, "runs.list", json!({})).await.unwrap_err();
    });
    let logged = String::from_utf8_lossy(&sink.0.lock().unwrap()).into_owned();
    assert!(logged.contains("run ledger"), "nothing was logged");
    assert!(!logged.contains(SECRET), "{logged}");
}
