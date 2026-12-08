//! Integration tests for managed HTTP/STDIO lifecycle, singleflight wake, log buffers, port conflicts, cancellation, and auto-restart guards.

use std::{collections::BTreeMap, fs, path::Path, sync::Arc, time::Duration};

use parking_lot::Mutex;
use reqwest::StatusCode;
use rmcp::model::CallToolRequestParams;
use serde_json::{Value, json};
use tokio::net::TcpListener;
use tokio_util::sync::CancellationToken;
use zevan_core::{
    ConfigSnapshot, DataPaths, GatewayEvent, GlobalManifest, LifecycleState, ManagedRuntimeKind,
    ManagedRuntimeManager, ManagedUpstreamConfig, ServiceLogStore, SleepPolicy, TransportKind,
    UpstreamDef,
};

use crate::harness::{
    TestGatewayHarness, call_tool_text, connect_recording_agent, is_pid_alive, list_tool_names,
    managed_node_http_upstream, path_posix, reserve_free_port, wait_until,
    write_managed_http_node_script, write_stdio_mcp_script,
};

/// Writes a STDIO MCP script that increments a start counter file and logs to stderr.
fn write_stdio_counter_script(path: &Path) {
    write_stdio_mcp_script(
        path,
        r#"
const dataDir = process.env.SERVICE_DATA_DIR || process.cwd();
fs.mkdirSync(dataDir, { recursive: true });
const counterFile = path.join(dataDir, 'stdio_starts.count');
const prev = fs.existsSync(counterFile) ? Number(fs.readFileSync(counterFile, 'utf8') || '0') : 0;
const next = prev + 1;
fs.writeFileSync(counterFile, String(next), 'utf8');
console.error(`STDIO_BOOT starts=${next}`);
"#,
        "stdio-counter",
        None,
        r#"[{ name: 'stdio_ping', description: 'Ping STDIO worker', inputSchema: { type: 'object' } }]"#,
        r#"process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: `stdio-ok:starts=${next}` }], isError: false } }) + '\n');"#,
    );
}

#[tokio::test]
async fn req012_managed_http_and_stdio_lifecycle_singleflight_logs_and_port_conflict() {
    let script_dir = tempfile::tempdir().unwrap();
    let managed_script = script_dir.path().join("managed_http_mcp.mjs");
    let stdio_script = script_dir.path().join("stdio_counter_mcp.mjs");
    write_managed_http_node_script(&managed_script);
    write_stdio_counter_script(&stdio_script);

    let managed_port = reserve_free_port().await;
    let mut managed_def =
        managed_node_http_upstream(managed_port, &managed_script, SleepPolicy::OnDemand, false);
    if let Some(m) = managed_def.managed.as_mut() {
        m.auto_restart = false;
        m.max_restarts = 0;
    }

    let mut global = GlobalManifest::default();
    global.upstreams.insert("local-managed".into(), managed_def);
    global.upstreams.insert(
        "local-stdio".into(),
        UpstreamDef {
            transport: TransportKind::Stdio,
            command: Some("node".into()),
            args: vec![path_posix(&stdio_script)],
            env: BTreeMap::from([("SERVICE_DATA_DIR".into(), "${serviceDataDir}".into())]),
            sleep_policy: SleepPolicy::OnDemand,
            idle_sleep_sec: 600,
            ..Default::default()
        },
    );

    let h = TestGatewayHarness::start(global, vec![]).await;

    // Health endpoint version matches Cargo package version
    let health: Value = h
        .http
        .get(format!("{}/health", h.base_url))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(health["version"], env!("CARGO_PKG_VERSION"));

    // Managed runtime preflight API
    let (st, preflight) = h
        .admin_json(
            reqwest::Method::POST,
            "/upstreams/managed/preflight",
            Some(json!({
                "scope": "global",
                "name": "local-managed",
                "definition": {
                    "transport": "http",
                    "url": format!("http://127.0.0.1:{managed_port}/mcp"),
                    "managed": {
                        "enabled": true,
                        "runtime": "node",
                        "command": "node",
                        "args": [path_posix(&managed_script)],
                        "readyUrl": format!("http://127.0.0.1:{managed_port}/health")
                    }
                }
            })),
        )
        .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(preflight["available"], true);
    assert_eq!(preflight["portAvailable"], true);
    assert!(
        preflight["commandPreview"]
            .as_str()
            .unwrap()
            .contains("node")
    );

    // Manually start managed HTTP service and verify catalog cache, status, and ${serviceDataDir}
    let (st, start_res) = h
        .admin_json(
            reqwest::Method::POST,
            "/upstreams/global/local-managed/start",
            None,
        )
        .await;
    assert_eq!(st, StatusCode::OK, "start response: {start_res}");
    assert_eq!(start_res["status"], "running");
    assert_eq!(start_res["lifecycle"]["state"], "running");
    assert!(start_res["lifecycle"]["pid"].as_u64().is_some());

    let managed_data_dir =
        DataPaths::from_root(h.data_dir.clone()).service_data_dir("global", "local-managed");
    assert!(managed_data_dir.is_dir());
    let starts_file = managed_data_dir.join("starts.count");
    assert_eq!(fs::read_to_string(&starts_file).unwrap().trim(), "1");

    // Log ring buffer reading, filtering, redaction, and clearing
    let (all_logs, joined) = wait_until(
        Duration::from_secs(3),
        Duration::from_millis(25),
        "managed stdout and stderr logs buffered",
        || async {
            let (st, body) = h
                .admin_json(
                    reqwest::Method::GET,
                    "/upstreams/global/local-managed/logs?stream=all",
                    None,
                )
                .await;
            if st != StatusCode::OK {
                return None;
            }
            let joined = body["lines"]
                .as_array()?
                .iter()
                .filter_map(Value::as_str)
                .collect::<Vec<_>>()
                .join("\n");
            (joined.contains("MANAGED_STDOUT_READY") && joined.contains("MANAGED_STDERR_BOOT"))
                .then_some((body, joined))
        },
    )
    .await;
    assert!(!all_logs["entries"].as_array().unwrap().is_empty());
    assert!(!joined.contains("sk-secret-demo-1234567890"));

    // Runtime memory endpoint authentication and response snapshot shape
    let mem_url = format!("{}/api/v1/runtime/memory", h.base_url);
    assert_eq!(
        h.http.get(&mem_url).send().await.unwrap().status(),
        StatusCode::UNAUTHORIZED
    );
    assert_eq!(
        h.http
            .get(&mem_url)
            .bearer_auth(&h.entry_token)
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::UNAUTHORIZED
    );
    let (mem_st, mem_body) = h
        .admin_json(reqwest::Method::GET, "/runtime/memory", None)
        .await;
    assert_eq!(mem_st, StatusCode::OK);
    assert!(mem_body.get("selfMemoryBytes").is_some());
    #[cfg(any(windows, target_os = "linux"))]
    assert!(mem_body["selfMemoryBytes"].as_u64().is_some_and(|b| b > 0));
    let mem_services = mem_body["services"].as_array().unwrap();
    let managed_mem = mem_services
        .iter()
        .find(|item| item["scope"] == "global" && item["name"] == "local-managed")
        .expect("running managed service must appear in runtime memory snapshot");
    assert!(managed_mem.get("memoryBytes").is_some());

    let (st, stderr_only) = h
        .admin_json(
            reqwest::Method::GET,
            "/upstreams/global/local-managed/logs?stream=stderr&keyword=BOOT",
            None,
        )
        .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(stderr_only["entries"].as_array().unwrap().len(), 1);
    assert_eq!(stderr_only["entries"][0]["stream"], "stderr");

    assert_eq!(
        h.admin_json(
            reqwest::Method::DELETE,
            "/upstreams/global/local-managed/logs",
            None
        )
        .await
        .0,
        StatusCode::OK
    );
    assert_eq!(
        h.admin_get("/upstreams/global/local-managed/logs").await["total"],
        0
    );

    // Sleep managed HTTP and start/sleep STDIO service
    let (st, sleep_res) = h
        .admin_json(
            reqwest::Method::POST,
            "/upstreams/global/local-managed/sleep",
            None,
        )
        .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(sleep_res["status"], "sleeping");
    assert_eq!(sleep_res["lifecycle"]["state"], "sleeping");

    assert_eq!(
        h.admin_json(
            reqwest::Method::POST,
            "/upstreams/global/local-stdio/start",
            None
        )
        .await
        .0,
        StatusCode::OK
    );
    let (st, stdio_sleep) = h
        .admin_json(
            reqwest::Method::POST,
            "/upstreams/global/local-stdio/sleep",
            None,
        )
        .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(stdio_sleep["status"], "sleeping");

    let stdio_counter = DataPaths::from_root(h.data_dir.clone())
        .service_data_dir("global", "local-stdio")
        .join("stdio_starts.count");
    assert_eq!(fs::read_to_string(&stdio_counter).unwrap().trim(), "1");

    // tools/list during sleep hits cache without waking managed HTTP or STDIO services
    let mut ev_rx = h.gw.state.subscribe_events();
    let (client, _) = connect_recording_agent(&h.gateway_url(None), &h.entry_token, "Claude Code")
        .await
        .unwrap();
    let tool_names = list_tool_names(client.peer()).await;
    assert!(
        tool_names
            .iter()
            .any(|n| n == "local-managed__managed_echo")
    );
    assert!(tool_names.iter().any(|n| n == "local-stdio__stdio_ping"));
    assert_eq!(fs::read_to_string(&starts_file).unwrap().trim(), "1");
    assert_eq!(fs::read_to_string(&stdio_counter).unwrap().trim(), "1");

    // 4 concurrent tools/call requests coalesce into 1 wake and broadcast UpstreamWaking
    let mut join_set = tokio::task::JoinSet::new();
    for idx in 0..4 {
        let peer = client.peer().clone();
        join_set.spawn(async move {
            let args = serde_json::Map::from_iter([("msg".into(), json!(format!("call-{idx}")))]);
            peer.call_tool(
                CallToolRequestParams::new("local-managed__managed_echo").with_arguments(args),
            )
            .await
            .unwrap()
        });
    }
    while let Some(res) = join_set.join_next().await {
        let out = res.unwrap();
        assert_ne!(out.is_error, Some(true));
        assert!(out.content[0].as_text().unwrap().text.contains("starts=2"));
    }
    assert_eq!(fs::read_to_string(&starts_file).unwrap().trim(), "2");

    let mut saw_waking = false;
    while let Ok(ev) = ev_rx.try_recv() {
        if matches!(
            ev,
            GatewayEvent::UpstreamWaking { ref scope, ref name, .. }
            if scope == "global" && name == "local-managed"
        ) {
            saw_waking = true;
        }
    }
    assert!(saw_waking, "must broadcast UpstreamWaking event on wake");

    // Sleeping STDIO wakes on demand for tools/call; sleep-all sleeps every running service
    assert!(
        call_tool_text(client.peer(), "local-stdio__stdio_ping", None)
            .await
            .contains("starts=2")
    );
    let (st, sleep_all) = h
        .admin_json(reqwest::Method::POST, "/upstreams/sleep-all", None)
        .await;
    assert_eq!(st, StatusCode::OK);
    assert!(sleep_all["sleptCount"].as_u64().unwrap() >= 2);

    // Port conflict precheck: external listener is never killed and service transitions to failed
    let blocker = TcpListener::bind(("127.0.0.1", managed_port))
        .await
        .unwrap();
    let (st, conflict_err) = h
        .admin_json(
            reqwest::Method::POST,
            "/upstreams/global/local-managed/start",
            None,
        )
        .await;
    assert_eq!(st, StatusCode::INTERNAL_SERVER_ERROR);
    assert!(conflict_err["error"].as_str().unwrap().contains("occupied"));
    let detail = h.admin_get("/upstreams/global/local-managed").await;
    assert_eq!(detail["status"], "failed");
    assert_eq!(detail["lifecycle"]["state"], "failed");
    assert_eq!(blocker.local_addr().unwrap().port(), managed_port);
    drop(blocker);

    let _ = client.cancel().await;
    h.shutdown().await;
}

#[tokio::test]
async fn wave4a_p0_02_p1_04_starting_cancel_stop_all_no_orphan_and_restart_stale_guard() {
    let dir = tempfile::tempdir().unwrap();
    let paths = DataPaths::from_root(dir.path().join("data"));
    paths.ensure_dirs().unwrap();
    let pid_file = dir.path().join("slow_child.pid");
    let slow_script = dir.path().join("never_ready.mjs");
    fs::write(
        &slow_script,
        format!(
            "import fs from 'node:fs'; fs.writeFileSync({}, String(process.pid)); setInterval(()=>{{}}, 1000);",
            serde_json::to_string(&path_posix(&pid_file)).unwrap()
        ),
    )
    .unwrap();

    let port = reserve_free_port().await;
    let slow_def = UpstreamDef {
        transport: TransportKind::Http,
        url: Some(format!("http://127.0.0.1:{port}/mcp")),
        managed: Some(ManagedUpstreamConfig {
            enabled: true,
            runtime: ManagedRuntimeKind::Binary,
            command: Some("node".into()),
            args: vec![path_posix(&slow_script)],
            start_timeout_sec: 60,
            stop_grace_sec: 1,
            auto_restart: false,
            max_restarts: 0,
            ..Default::default()
        }),
        ..Default::default()
    };

    let mgr = Arc::new(ManagedRuntimeManager::new(
        paths.clone(),
        Arc::new(ServiceLogStore::new(200)),
        CancellationToken::new(),
    ));

    // Interrupt a slow-starting service via sleep, reconcile, and stop_all_async without leaving orphan processes
    let mgr_start = mgr.clone();
    let def_start = slow_def.clone();
    let start_task = tokio::spawn(async move {
        mgr_start
            .ensure_running("global", "slow-svc", &def_start, None, None, || {})
            .await
    });
    wait_until(
        Duration::from_secs(5),
        Duration::from_millis(25),
        "slow child pid file",
        || async { pid_file.exists().then_some(()) },
    )
    .await;
    let child_pid: u32 = fs::read_to_string(&pid_file)
        .unwrap()
        .trim()
        .parse()
        .unwrap();

    let empty_snap = ConfigSnapshot::load_or_init(&paths).unwrap();
    let t0 = tokio::time::Instant::now();
    let (_sleep_res, _, _) = tokio::join!(
        mgr.sleep_service("global", "slow-svc", false),
        mgr.reconcile_with_config(&empty_snap),
        mgr.stop_all_async(),
    );
    assert!(start_task.await.unwrap().is_err());
    assert!(t0.elapsed() < Duration::from_secs(3));
    assert_eq!(
        mgr.current_state("global", "slow-svc"),
        Some(LifecycleState::Stopped)
    );
    wait_until(
        Duration::from_secs(3),
        Duration::from_millis(25),
        "slow child process terminated",
        || async { (!is_pid_alive(child_pid)).then_some(()) },
    )
    .await;

    // autoRestart stays Starting during backoff; disabling during backoff aborts restart and transitions to Stopped
    let crash_port = reserve_free_port().await;
    let crash_script = dir.path().join("crash_once.mjs");
    fs::write(
        &crash_script,
        r#"
import http from 'node:http';
const port = Number(process.env.TEST_PORT);
let exiting = false;
const srv = http.createServer((req, res) => {
  res.writeHead(200);
  res.end('ok', () => {
    if (!exiting) { exiting = true; setTimeout(() => process.exit(1), 150); }
  });
});
srv.listen(port, '127.0.0.1');
"#,
    )
    .unwrap();

    let crash_def = UpstreamDef {
        transport: TransportKind::Http,
        url: Some(format!("http://127.0.0.1:{crash_port}/mcp")),
        managed: Some(ManagedUpstreamConfig {
            enabled: true,
            runtime: ManagedRuntimeKind::Binary,
            command: Some("node".into()),
            args: vec![path_posix(&crash_script)],
            env: BTreeMap::from([("TEST_PORT".into(), crash_port.to_string())]),
            ready_url: Some(format!("http://127.0.0.1:{crash_port}/health")),
            start_timeout_sec: 10,
            stop_grace_sec: 1,
            auto_restart: true,
            max_restarts: 2,
            ..Default::default()
        }),
        ..Default::default()
    };

    let paths2 = DataPaths::from_root(dir.path().join("data2"));
    paths2.ensure_dirs().unwrap();
    let mut snap_enabled = ConfigSnapshot::load_or_init(&paths2).unwrap();
    snap_enabled
        .global
        .data
        .upstreams
        .insert("crash-svc".into(), crash_def.clone());
    let shared_snap = Arc::new(Mutex::new(Arc::new(snap_enabled)));

    let mgr2 = Arc::new(ManagedRuntimeManager::new(
        paths2,
        Arc::new(ServiceLogStore::new(100)),
        CancellationToken::new(),
    ));
    mgr2.set_restart_reset_window(Duration::from_millis(200));
    let snap_reader = shared_snap.clone();
    mgr2.set_snapshot_provider(Arc::new(move || snap_reader.lock().clone()));
    mgr2.ensure_running("global", "crash-svc", &crash_def, None, None, || {})
        .await
        .unwrap();

    wait_until(
        Duration::from_secs(3),
        Duration::from_millis(30),
        "crash-svc backoff state Starting",
        || async {
            (mgr2.current_state("global", "crash-svc") == Some(LifecycleState::Starting))
                .then_some(())
        },
    )
    .await;

    {
        let mut guard = shared_snap.lock();
        let mut updated = (**guard).clone();
        updated
            .global
            .data
            .upstreams
            .get_mut("crash-svc")
            .unwrap()
            .enabled = false;
        *guard = Arc::new(updated);
    }

    wait_until(
        Duration::from_secs(3),
        Duration::from_millis(50),
        "disabled crash-svc abort restart to Stopped",
        || async {
            (mgr2.current_state("global", "crash-svc") == Some(LifecycleState::Stopped))
                .then_some(())
        },
    )
    .await;
    mgr2.stop_all_async().await;
}
