//! Integration tests for STDIO scoped log isolation, live truncation, data-dir creation, fingerprints, instances, and always-on wake.

use std::{collections::BTreeMap, path::Path, time::Duration};

use indexmap::IndexMap;
use reqwest::StatusCode;
use serde_json::json;
use zevan_core::{
    DataPaths, DockerManagedMode, GlobalManifest, LifecycleState, ManagedDockerConfig,
    ManagedRuntimeKind, ManagedUpstreamConfig, ShareScope, SleepPolicy, TransportKind, UpstreamDef,
};

use crate::harness::{
    TestGatewayHarness, managed_node_http_upstream, path_posix, project_manifest,
    reserve_free_port, wait_until, with_selected, write_managed_node_http_script,
    write_stdio_mcp_script,
};

fn write_stdio_marker_script(path: &Path) {
    write_stdio_mcp_script(
        path,
        "const marker = process.env.LOG_MARKER || 'STDIO_DEFAULT';\nconsole.error(`BOOT_MARKER=${marker} cwd=${process.cwd()}`);",
        "stdio-marker",
        None,
        r#"[{ name: 'marker_ping', description: 'Marker ping', inputSchema: { type: 'object' } }]"#,
        r#"console.error(`CALL_MARKER=${marker}`);
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: `ok:${marker}` }], isError: false } }) + '\n');"#,
    );
}

#[tokio::test]
async fn wave4a_p0_06_stdio_scoped_logs_isolated_and_live_truncate_effective() {
    let script_dir = tempfile::tempdir().unwrap();
    let stdio_script = script_dir.path().join("stdio_marker.mjs");
    write_stdio_marker_script(&stdio_script);
    let script_str = path_posix(&stdio_script);

    let mk_marker = |marker: &str| UpstreamDef {
        transport: TransportKind::Stdio,
        command: Some("node".into()),
        args: vec![script_str.clone()],
        env: BTreeMap::from([("LOG_MARKER".into(), marker.into())]),
        ..Default::default()
    };

    let mut global = GlobalManifest::default();
    global
        .upstreams
        .insert("global-log".into(), mk_marker("GLOBAL_ONLY_MARKER"));
    let mut proj_def = mk_marker("PROJECT_ONLY_MARKER");
    proj_def.cwd = Some("${projectRoot}".into());
    proj_def.share = Some(ShareScope::Project);
    global
        .upstreams
        .insert("proj-log".into(), with_selected(proj_def, &["proj-alpha"]));
    let proj_manifest = project_manifest("Alpha Project", script_dir.path());

    let h = TestGatewayHarness::start(global, vec![("proj-alpha", proj_manifest)]).await;

    for (scope, name) in [("global", "global-log"), ("proj-alpha", "proj-log")] {
        assert_eq!(
            h.admin_json(
                reqwest::Method::POST,
                &format!("/upstreams/{scope}/{name}/start"),
                None,
            )
            .await
            .0,
            StatusCode::OK
        );
    }

    let (g_logs, p_logs) = wait_until(
        Duration::from_secs(4),
        Duration::from_millis(50),
        "STDIO scoped stderr logs flushed",
        || async {
            let gl = h.admin_get("/upstreams/global/global-log/logs").await;
            let pl = h.admin_get("/upstreams/proj-alpha/proj-log/logs").await;
            (gl["entries"].to_string().contains("GLOBAL_ONLY_MARKER")
                && pl["entries"].to_string().contains("PROJECT_ONLY_MARKER"))
            .then_some((gl, pl))
        },
    )
    .await;

    let g_text = g_logs["entries"].to_string();
    let p_text = p_logs["entries"].to_string();
    assert!(g_text.contains("GLOBAL_ONLY_MARKER") && !g_text.contains("PROJECT_ONLY_MARKER"));
    assert!(p_text.contains("PROJECT_ONLY_MARKER") && !p_text.contains("GLOBAL_ONLY_MARKER"));

    // Clearing global logs while running returns 0 lines immediately without affecting project logs
    assert_eq!(
        h.admin_json(
            reqwest::Method::DELETE,
            "/upstreams/global/global-log/logs",
            None
        )
        .await
        .0,
        StatusCode::OK
    );
    let (st_after, g_after) = h
        .admin_json(
            reqwest::Method::GET,
            "/upstreams/global/global-log/logs",
            None,
        )
        .await;
    assert_eq!(st_after, StatusCode::OK);
    assert_eq!(g_after["total"], 0);
    assert!(g_after["entries"].as_array().unwrap().is_empty());
    assert!(
        h.admin_get("/upstreams/proj-alpha/proj-log/logs").await["entries"]
            .to_string()
            .contains("PROJECT_ONLY_MARKER")
    );

    h.shutdown().await;
}

#[tokio::test]
async fn wave4a_p1_01_p1_06_p1_07_p2_04_stdio_datadir_fingerprints_instances_and_always_on() {
    // Verify catalog_fingerprint, runtime_fingerprint, and global Docker template variable validation
    let mut managed_def = UpstreamDef {
        transport: TransportKind::Http,
        url: Some("http://127.0.0.1:19910/mcp".into()),
        managed: Some(ManagedUpstreamConfig {
            enabled: true,
            runtime: ManagedRuntimeKind::Binary,
            command: Some("node".into()),
            args: vec!["--v1".into()],
            ..Default::default()
        }),
        ..Default::default()
    };
    let cat_fp1 = managed_def.catalog_fingerprint(None);
    assert_ne!(
        managed_def.runtime_fingerprint(Some("/repo/a")),
        managed_def.runtime_fingerprint(Some("/repo/b"))
    );
    managed_def.managed.as_mut().unwrap().args = vec!["--v2".into()];
    assert_ne!(cat_fp1, managed_def.catalog_fingerprint(None));

    for mut bad_docker in [
        ManagedDockerConfig {
            image: Some("ghcr.io/${project}/mcp:latest".into()),
            ..Default::default()
        },
        ManagedDockerConfig {
            container_name: Some("zevan-${project}".into()),
            image: Some("ghcr.io/demo/mcp:latest".into()),
            ..Default::default()
        },
        ManagedDockerConfig {
            image: Some("ghcr.io/demo/mcp:latest".into()),
            ports: vec!["${project}:8080".into()],
            ..Default::default()
        },
    ] {
        bad_docker.mode = DockerManagedMode::Managed;
        let bad_def = UpstreamDef {
            transport: TransportKind::Http,
            url: Some("http://127.0.0.1:19911/mcp".into()),
            share: Some(ShareScope::Global),
            managed: Some(ManagedUpstreamConfig {
                enabled: true,
                runtime: ManagedRuntimeKind::Docker,
                docker: Some(bad_docker),
                ..Default::default()
            }),
            ..Default::default()
        };
        assert!(bad_def.validate("bad-dk").is_err());
    }

    // Verify data-dir creation, session-scoped manual start, instance controls, and always-on in a live gateway
    let script_dir = tempfile::tempdir().unwrap();
    let stdio_script = script_dir.path().join("stdio_dir.mjs");
    let managed_script = script_dir.path().join("managed_http.mjs");
    let always_script = script_dir.path().join("always_http.mjs");
    write_stdio_marker_script(&stdio_script);
    write_managed_node_http_script(&managed_script);
    write_managed_node_http_script(&always_script);

    let managed_port = reserve_free_port().await;
    let always_port = reserve_free_port().await;

    let mut always_def =
        managed_node_http_upstream(always_port, &always_script, SleepPolicy::AlwaysOn, true);
    always_def.enabled = false;
    let global = GlobalManifest {
        upstreams: IndexMap::from([
            (
                "stdio-dir".into(),
                UpstreamDef {
                    transport: TransportKind::Stdio,
                    share: Some(ShareScope::Global),
                    command: Some("node".into()),
                    args: vec![path_posix(&stdio_script)],
                    cwd: Some("${serviceDataDir}".into()),
                    ..Default::default()
                },
            ),
            (
                "stdio-sess".into(),
                UpstreamDef {
                    transport: TransportKind::Stdio,
                    share: Some(ShareScope::Session),
                    command: Some("node".into()),
                    args: vec![path_posix(&stdio_script)],
                    ..Default::default()
                },
            ),
            (
                "m-http".into(),
                managed_node_http_upstream(
                    managed_port,
                    &managed_script,
                    SleepPolicy::OnDemand,
                    true,
                ),
            ),
            ("m-always".into(), always_def),
        ]),
        ..GlobalManifest::default()
    };

    let h = TestGatewayHarness::start(global, vec![]).await;
    let expected_stdio_dir =
        DataPaths::from_root(h.data_dir.clone()).service_data_dir("global", "stdio-dir");
    assert!(!expected_stdio_dir.exists());

    // Starting STDIO automatically creates ${serviceDataDir}
    assert_eq!(
        h.admin_json(
            reqwest::Method::POST,
            "/upstreams/global/stdio-dir/start",
            None
        )
        .await
        .0,
        StatusCode::OK
    );
    assert!(expected_stdio_dir.is_dir());

    // Manually starting a share:session STDIO upstream does not leave a lingering session:manual instance
    assert_eq!(
        h.admin_json(
            reqwest::Method::POST,
            "/upstreams/global/stdio-sess/start",
            None
        )
        .await
        .0,
        StatusCode::OK
    );
    assert!(
        !h.admin_get("/instances")
            .await
            .to_string()
            .contains("session:manual:")
    );

    // Verify running instance totals, GET /instances entries, and POST /instances/stop after starting managed HTTP
    assert_eq!(
        h.admin_json(
            reqwest::Method::POST,
            "/upstreams/global/m-http/start",
            None
        )
        .await
        .0,
        StatusCode::OK
    );
    assert_eq!(h.gw.state.upstream_pool.count_running_instances(), 2);

    let instances_res = h.admin_get("/instances").await;
    let managed_item = instances_res["items"]
        .as_array()
        .unwrap()
        .iter()
        .find(|it| it["key"] == "managed:global:m-http")
        .unwrap();
    assert_eq!(managed_item["managed"], true);
    assert_eq!(managed_item["runtime"], "node");
    assert!(managed_item["pid"].as_u64().is_some());

    assert_eq!(
        h.admin_json(
            reqwest::Method::POST,
            "/instances/stop",
            Some(json!({ "key": "managed:global:m-http" })),
        )
        .await
        .0,
        StatusCode::OK
    );
    assert_eq!(
        h.gw.state
            .upstream_pool
            .managed_runtime()
            .current_state("global", "m-http"),
        Some(LifecycleState::Sleeping)
    );

    // Verify reap_idle_services honors global default idleStopMinutes
    assert_eq!(
        h.admin_json(
            reqwest::Method::POST,
            "/upstreams/global/m-http/start",
            None
        )
        .await
        .0,
        StatusCode::OK
    );
    tokio::time::sleep(Duration::from_millis(50)).await;
    let snap = h.gw.state.current_snapshot();
    assert_eq!(
        h.gw.state
            .upstream_pool
            .managed_runtime()
            .reap_idle_services(&snap, Duration::from_millis(10))
            .await,
        1
    );

    // Enabling an always_on managed service wakes it automatically
    let mut enable_always =
        h.gw.state
            .current_snapshot()
            .global
            .data
            .upstreams
            .get("m-always")
            .cloned()
            .unwrap();
    enable_always.enabled = true;
    assert_eq!(
        h.admin_json(
            reqwest::Method::PUT,
            "/upstreams/global/m-always",
            Some(json!({ "definition": enable_always })),
        )
        .await
        .0,
        StatusCode::OK
    );
    wait_until(
        Duration::from_secs(8),
        Duration::from_millis(80),
        "always_on m-always auto-wake",
        || async {
            (h.gw
                .state
                .upstream_pool
                .managed_runtime()
                .current_state("global", "m-always")
                == Some(LifecycleState::Running))
            .then_some(())
        },
    )
    .await;

    h.shutdown().await;
}
