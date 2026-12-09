//! Integration tests for background offline backoff recheck, manual recheck API, and graceful shutdown with active SSE.

use std::{fs, sync::atomic::Ordering, time::Duration};

use indexmap::IndexMap;
use serde_json::json;
use zevan_core::{
    AppConfig, GatewayStartOptions, GlobalManifest, OfflineRecheckBackoff, ShareScope,
};

use crate::harness::{
    TestGatewayHarness, connect_recording_agent, find_upstream_status, http_upstream, make_tool,
    project_manifest, start_gated_http_upstream, stdio_upstream, wait_until, with_selected,
    write_stdio_sentinel_script,
};

/// Verifies background backoff recheck skips ineligible services, preserves caches while failing, and auto-recovers.
#[tokio::test]
async fn background_offline_recheck_recovers_delayed_http_skips_ineligible_and_preserves_catalog() {
    let temp_dir = tempfile::tempdir().unwrap();
    let stdio_flag = temp_dir.path().join("bg_recheck_stdio.flag");
    let stdio_script = temp_dir.path().join("bg_recheck_stdio.mjs");
    write_stdio_sentinel_script(&stdio_script, &stdio_flag);

    let healthy_srv = start_gated_http_upstream(
        "healthy-srv",
        vec![make_tool("healthy_ping", "Healthy ping")],
        true,
    )
    .await;
    let disabled_srv = start_gated_http_upstream(
        "disabled-srv",
        vec![make_tool("disabled_ping", "Disabled ping")],
        true,
    )
    .await;
    let cached_srv = start_gated_http_upstream(
        "cached-srv",
        vec![make_tool("preserved_tool", "Preserved tool")],
        true,
    )
    .await;
    let delayed_srv = start_gated_http_upstream(
        "delayed-srv",
        vec![make_tool("recovered_tool", "Recovered tool")],
        false,
    )
    .await;
    let healthy_addr = healthy_srv.addr;
    let disabled_addr = disabled_srv.addr;
    let cached_addr = cached_srv.addr;
    let delayed_addr = delayed_srv.addr;
    let healthy_hits = healthy_srv.hits.clone();
    let disabled_hits = disabled_srv.hits.clone();

    let mk_http = |title: &str, url: String, enabled: bool| {
        let mut def = http_upstream(url, ShareScope::Global);
        def.title = Some(title.into());
        def.startup_timeout_sec = Some(2);
        def.enabled = enabled;
        def
    };
    let mut stdio_def = stdio_upstream(&stdio_script, ShareScope::Session);
    stdio_def.title = Some("Sentinel Stdio".into());
    stdio_def.startup_timeout_sec = Some(2);

    let global = GlobalManifest {
        upstreams: IndexMap::from([
            (
                "healthy-http".into(),
                mk_http("Healthy HTTP", format!("http://{healthy_addr}/mcp"), true),
            ),
            (
                "disabled-http".into(),
                mk_http(
                    "Disabled HTTP",
                    format!("http://{disabled_addr}/mcp"),
                    false,
                ),
            ),
            ("sentinel-stdio".into(), stdio_def),
            (
                "cached-offline".into(),
                mk_http("Cached Offline", format!("http://{cached_addr}/mcp"), true),
            ),
            (
                "delayed-http".into(),
                mk_http("Delayed HTTP", format!("http://{delayed_addr}/mcp"), true),
            ),
        ]),
        ..GlobalManifest::default()
    };

    let h = TestGatewayHarness::start_custom(
        temp_dir,
        AppConfig::generate_default(),
        global,
        vec![],
        GatewayStartOptions {
            startup_probe: true,
            startup_probe_timeout_sec: 2,
            offline_recheck: true,
            offline_recheck_backoff: OfflineRecheckBackoff::with_intervals([
                Duration::from_millis(60),
                Duration::from_millis(120),
                Duration::from_millis(240),
            ]),
            ..Default::default()
        },
    )
    .await;

    // Wait for initial startup probes to converge
    wait_until(
        Duration::from_secs(6),
        Duration::from_millis(50),
        "initial probe states",
        || async {
            let list = h.admin_get("/upstreams").await;
            (find_upstream_status(&list, "global", "healthy-http") == "ready"
                && find_upstream_status(&list, "global", "cached-offline") == "ready"
                && find_upstream_status(&list, "global", "delayed-http") == "failed")
                .then_some(())
        },
    )
    .await;

    // Toggle cached-offline unavailable and probe it so it enters failed state with cached catalog
    cached_srv.set_online(false);
    assert_eq!(
        h.admin_post(
            "/upstreams/test",
            Some(json!({ "scope": "global", "name": "cached-offline" })),
        )
        .await["ok"],
        false
    );
    let baseline_healthy_hits = healthy_hits.load(Ordering::SeqCst);
    assert_eq!(disabled_hits.load(Ordering::SeqCst), 0);

    let (mut watch_cli, notify_counter) =
        connect_recording_agent(&h.gateway_url(None), &h.entry_token, "claude-code")
            .await
            .expect("connect watch client");
    tokio::time::sleep(Duration::from_millis(120)).await;

    // Repeated backoff failures never touch STDIO/disabled/healthy upstreams and preserve historical caches
    tokio::time::sleep(Duration::from_millis(320)).await;
    assert!(!stdio_flag.exists());
    assert_eq!(disabled_hits.load(Ordering::SeqCst), 0);
    assert_eq!(healthy_hits.load(Ordering::SeqCst), baseline_healthy_hits);

    let cached_detail = h.admin_get("/upstreams/global/cached-offline").await;
    assert_eq!(cached_detail["status"], "failed");
    assert_eq!(cached_detail["tools"].as_array().map(Vec::len), Some(1));
    assert_eq!(cached_detail["tools"][0]["originalName"], "preserved_tool");

    let ov_fail = h.admin_get("/overview").await;
    assert!(
        ov_fail["pending"]["failedInstances"]
            .as_array()
            .unwrap()
            .iter()
            .any(|f| f["scope"] == "global" && f["name"] == "cached-offline")
    );

    // Bring up delayed-http on its original bound port and verify auto-recovery plus list_changed
    let before_recovery = notify_counter.load(Ordering::SeqCst);
    delayed_srv.set_online(true);

    wait_until(
        Duration::from_secs(6),
        Duration::from_millis(60),
        "delayed-http auto-recovery",
        || async {
            let d = h.admin_get("/upstreams/global/delayed-http").await;
            (d["status"] == "ready"
                && d["failure"].is_null()
                && d["tools"].as_array().is_some_and(|t| t.len() == 1)
                && notify_counter.load(Ordering::SeqCst) > before_recovery)
                .then_some(())
        },
    )
    .await;

    // Background offline recheck and recovery must never spawn STDIO or touch disabled/healthy services.
    assert!(!stdio_flag.exists());
    assert_eq!(disabled_hits.load(Ordering::SeqCst), 0);
    assert_eq!(healthy_hits.load(Ordering::SeqCst), baseline_healthy_hits);

    let cli_tools = watch_cli.peer().list_all_tools().await.unwrap();
    assert!(
        cli_tools
            .iter()
            .any(|t| t.name.as_ref() == "delayed-http__recovered_tool")
    );
    let ov_after = h.admin_get("/overview").await;
    assert!(
        !ov_after["pending"]["failedInstances"]
            .as_array()
            .unwrap()
            .iter()
            .any(|f| f["name"] == "delayed-http")
    );

    let _ = watch_cli.close().await;
    tokio::join!(
        healthy_srv.shutdown(),
        disabled_srv.shutdown(),
        cached_srv.shutdown(),
        delayed_srv.shutdown()
    );
    h.shutdown().await;
}

/// Verifies manual offline recheck API auth, scope filtering, accurate counts, and skip rules.
#[tokio::test]
async fn manual_recheck_offline_api_reports_accurate_stats_and_respects_scope_and_filters() {
    let temp_dir = tempfile::tempdir().unwrap();
    let stdio_flag = temp_dir.path().join("manual_recheck_stdio.flag");
    let stdio_script = temp_dir.path().join("manual_recheck_stdio.mjs");
    write_stdio_sentinel_script(&stdio_script, &stdio_flag);

    let healthy_srv = start_gated_http_upstream(
        "healthy-srv",
        vec![make_tool("healthy_tool", "Healthy tool")],
        true,
    )
    .await;
    let disabled_srv = start_gated_http_upstream(
        "disabled-srv",
        vec![make_tool("disabled_tool", "Disabled tool")],
        true,
    )
    .await;
    let glob_rec_srv = start_gated_http_upstream(
        "glob-rec-srv",
        vec![make_tool("glob_rec_tool", "Global recovered tool")],
        false,
    )
    .await;
    let glob_dead_srv = start_gated_http_upstream("glob-dead-srv", vec![], false).await;
    let proj_rec_srv = start_gated_http_upstream(
        "alpha-srv",
        vec![make_tool("alpha_tool", "Alpha tool")],
        false,
    )
    .await;
    let healthy_addr = healthy_srv.addr;
    let disabled_addr = disabled_srv.addr;
    let glob_rec_addr = glob_rec_srv.addr;
    let glob_dead_addr = glob_dead_srv.addr;
    let proj_rec_addr = proj_rec_srv.addr;
    let healthy_hits = healthy_srv.hits.clone();
    let disabled_hits = disabled_srv.hits.clone();

    let mk_http = |url: String, share: ShareScope, enabled: bool| {
        let mut def = http_upstream(url, share);
        def.startup_timeout_sec = Some(2);
        def.enabled = enabled;
        def
    };
    let mut stdio_def = stdio_upstream(&stdio_script, ShareScope::Session);
    stdio_def.startup_timeout_sec = Some(2);

    let global = GlobalManifest {
        upstreams: IndexMap::from([
            (
                "healthy-http".into(),
                mk_http(
                    format!("http://{healthy_addr}/mcp"),
                    ShareScope::Global,
                    true,
                ),
            ),
            (
                "disabled-http".into(),
                mk_http(
                    format!("http://{disabled_addr}/mcp"),
                    ShareScope::Global,
                    false,
                ),
            ),
            ("sentinel-stdio".into(), stdio_def),
            (
                "glob-recover".into(),
                mk_http(
                    format!("http://{glob_rec_addr}/mcp"),
                    ShareScope::Global,
                    true,
                ),
            ),
            (
                "glob-dead".into(),
                mk_http(
                    format!("http://{glob_dead_addr}/mcp"),
                    ShareScope::Global,
                    true,
                ),
            ),
            (
                "proj-recover".into(),
                with_selected(
                    mk_http(
                        format!("http://{proj_rec_addr}/mcp"),
                        ShareScope::Project,
                        true,
                    ),
                    &["alpha"],
                ),
            ),
        ]),
        ..GlobalManifest::default()
    };

    let alpha_root = temp_dir.path().join("alpha-repo");
    fs::create_dir_all(&alpha_root).unwrap();
    let alpha_manifest = project_manifest("Alpha", &alpha_root);

    let h = TestGatewayHarness::start_custom(
        temp_dir,
        AppConfig::generate_default(),
        global,
        vec![("alpha", alpha_manifest)],
        GatewayStartOptions {
            startup_probe: false,
            offline_recheck: false,
            ..Default::default()
        },
    )
    .await;

    // Verify authentication and 404 on legacy endpoint path
    assert_eq!(
        h.http
            .post(format!("{}/api/v1/upstreams/recheck-offline", h.base_url))
            .send()
            .await
            .unwrap()
            .status()
            .as_u16(),
        401
    );
    assert_eq!(
        h.http
            .post(format!("{}/api/upstreams/recheck-offline", h.base_url))
            .bearer_auth(&h.admin_token)
            .send()
            .await
            .unwrap()
            .status()
            .as_u16(),
        404
    );

    h.assert_probe_ok("global", "healthy-http").await;
    let baseline_healthy_hits = healthy_hits.load(Ordering::SeqCst);

    // Bring alpha upstream online and recheck with scope="alpha"
    proj_rec_srv.set_online(true);

    assert_eq!(
        h.admin_post(
            "/upstreams/recheck-offline",
            Some(json!({ "scope": "alpha" }))
        )
        .await,
        json!({ "checked": 1, "recovered": 1, "stillFailed": 0 })
    );
    assert_eq!(
        h.admin_post(
            "/upstreams/recheck-offline",
            Some(json!({ "scope": "alpha" }))
        )
        .await,
        json!({ "checked": 0, "recovered": 0, "stillFailed": 0 })
    );

    // Bring global recovery upstream online and run full recheck with empty body
    glob_rec_srv.set_online(true);

    assert_eq!(
        h.admin_post("/upstreams/recheck-offline", None).await,
        json!({ "checked": 2, "recovered": 1, "stillFailed": 1 })
    );
    assert!(!stdio_flag.exists());
    assert_eq!(disabled_hits.load(Ordering::SeqCst), 0);
    assert_eq!(healthy_hits.load(Ordering::SeqCst), baseline_healthy_hits);

    // After disabling the last offline upstream, full recheck returns all zeros
    let dead_detail = h.admin_get("/upstreams/global/glob-dead").await;
    let mut disabled_dead = dead_detail["definition"].clone();
    disabled_dead["enabled"] = json!(false);
    let _ = h
        .admin_put(
            "/upstreams/global/glob-dead",
            json!({ "revision": dead_detail["revision"], "definition": disabled_dead }),
        )
        .await;
    assert_eq!(
        h.admin_post("/upstreams/recheck-offline", None).await,
        json!({ "checked": 0, "recovered": 0, "stillFailed": 0 })
    );

    tokio::join!(
        healthy_srv.shutdown(),
        disabled_srv.shutdown(),
        glob_rec_srv.shutdown(),
        glob_dead_srv.shutdown(),
        proj_rec_srv.shutdown()
    );
    h.shutdown().await;
}

/// Verifies gateway graceful shutdown returns promptly while admin SSE event streams are connected.
#[tokio::test]
async fn shutdown_returns_promptly_while_admin_events_sse_is_connected() {
    let h = TestGatewayHarness::start(GlobalManifest::default(), vec![]).await;
    let mut sse_resp = h
        .http
        .get(format!("{}/api/v1/events", h.base_url))
        .bearer_auth(&h.admin_token)
        .send()
        .await
        .unwrap();
    assert!(sse_resp.status().is_success());

    let first_chunk = tokio::time::timeout(Duration::from_secs(2), sse_resp.chunk())
        .await
        .expect("initial sse chunk timeout")
        .unwrap()
        .expect("initial sse bytes");
    assert!(String::from_utf8_lossy(&first_chunk).contains("connected"));

    let reader = tokio::spawn(async move { while let Ok(Some(_)) = sse_resp.chunk().await {} });
    let started = std::time::Instant::now();
    tokio::time::timeout(Duration::from_secs(2), h.shutdown())
        .await
        .expect("gateway shutdown must not hang with active SSE client");
    assert!(started.elapsed() < Duration::from_secs(2));

    tokio::time::timeout(Duration::from_secs(2), reader)
        .await
        .expect("sse reader should terminate cleanly on shutdown")
        .unwrap();
}
