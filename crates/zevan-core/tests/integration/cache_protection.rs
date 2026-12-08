//! Integration tests for prefix cache protection: debounced batching, immediate channels, freeze mode, and safety boundaries.

use std::{
    sync::atomic::Ordering,
    time::{Duration, Instant},
};

use indexmap::IndexMap;
use reqwest::StatusCode;
use serde_json::json;
use zevan_core::{AppConfig, GatewayStartOptions, GlobalManifest, ShareScope, UpstreamDef};

use crate::harness::{
    TestGatewayHarness, call_tool_result, call_tool_text, connect_recording_agent, http_upstream,
    list_tool_names, make_tool, project_manifest, start_dynamic_http_upstream, wait_until,
};

async fn put_upstream(gw: &TestGatewayHarness, scope: &str, name: &str, def: UpstreamDef) {
    let (st, body) = gw
        .admin_json(
            reqwest::Method::PUT,
            &format!("/upstreams/{scope}/{name}"),
            Some(json!({ "definition": def })),
        )
        .await;
    assert_eq!(
        st,
        StatusCode::OK,
        "put upstream {scope}/{name} failed: {body}"
    );
}

#[tokio::test]
async fn reconcile_debounce_batches_config_changes_and_exempts_switch_and_sync() {
    let g_addr =
        start_dynamic_http_upstream(vec![make_tool("ping", "Ping"), make_tool("pong", "Pong")])
            .await;
    let p_addr = start_dynamic_http_upstream(vec![make_tool("run", "Project run")]).await;

    let mut global_ups = IndexMap::new();
    global_ups.insert(
        "z-svc".into(),
        http_upstream(format!("http://{g_addr}/mcp"), ShareScope::Global),
    );
    let mut proj_ups = IndexMap::new();
    proj_ups.insert(
        "a-svc".into(),
        http_upstream(format!("http://{p_addr}/mcp"), ShareScope::Project),
    );

    let proj_root = tempfile::tempdir().unwrap();
    let gw = TestGatewayHarness::start_with_options(
        GlobalManifest {
            upstreams: global_ups,
            ..Default::default()
        },
        vec![(
            "alpha",
            project_manifest("Alpha", proj_root.path(), proj_ups),
        )],
        GatewayStartOptions {
            startup_probe: false,
            offline_recheck: false,
            reconcile_debounce: Some(Duration::from_millis(800)),
            ..Default::default()
        },
    )
    .await;

    gw.assert_probe_ok("global", "z-svc").await;
    gw.assert_probe_ok("alpha", "a-svc").await;
    gw.gw.state.flush_reconcile_sessions().await;

    let (client, list_changed) =
        connect_recording_agent(&gw.gateway_url(None), &gw.entry_token, "claude-code")
            .await
            .unwrap();
    let peer = client.peer();
    assert_eq!(list_changed.load(Ordering::SeqCst), 0);

    // Three back-to-back config edits coalesce into a single trailing list_changed notification
    for deny in [vec!["pong"], vec![], vec!["pong"]] {
        let mut up = http_upstream(format!("http://{g_addr}/mcp"), ShareScope::Global);
        up.tools.deny = deny.into_iter().map(String::from).collect();
        put_upstream(&gw, "global", "z-svc", up).await;
    }

    wait_until(
        Duration::from_secs(5),
        Duration::from_millis(15),
        "single debounced list_changed",
        || async { (list_changed.load(Ordering::SeqCst) >= 1).then_some(()) },
    )
    .await;
    // Flush any residual debounced work, then confirm no duplicate notification arrives in a short quiet window
    gw.gw.state.flush_reconcile_sessions().await;
    tokio::time::sleep(Duration::from_millis(150)).await;
    assert_eq!(
        list_changed.load(Ordering::SeqCst),
        1,
        "back-to-back config edits must coalesce into a single notification"
    );

    // Under a 30s debounce window, use_project and sync-tools still bypass immediately
    gw.gw.state.set_reconcile_debounce(Duration::from_secs(30));

    let t0 = Instant::now();
    let _ = call_tool_text(
        peer,
        "zevan__use_project",
        Some(json!({ "project": "alpha" })),
    )
    .await;
    wait_until(
        Duration::from_secs(3),
        Duration::from_millis(10),
        "immediate list_changed from use_project",
        || async { (list_changed.load(Ordering::SeqCst) >= 2).then_some(()) },
    )
    .await;
    assert!(t0.elapsed() < Duration::from_secs(5));
    assert_eq!(
        list_tool_names(peer).await,
        vec![
            "zevan__use_project",
            "zevan__call_tool",
            "z-svc__ping",
            "a-svc__run",
        ]
    );

    // Restoring pong is held by the 30s debounce until manual sync-tools flushes immediately
    let up = http_upstream(format!("http://{g_addr}/mcp"), ShareScope::Global);
    put_upstream(&gw, "global", "z-svc", up).await;
    assert_eq!(list_changed.load(Ordering::SeqCst), 2);

    let t1 = Instant::now();
    let (sync_st, sync_body) = gw
        .admin_json(reqwest::Method::POST, "/sessions/sync-tools", None)
        .await;
    assert_eq!(sync_st, StatusCode::OK);
    assert_eq!(sync_body["synced"], 1);
    wait_until(
        Duration::from_secs(3),
        Duration::from_millis(10),
        "immediate list_changed from sync-tools",
        || async { (list_changed.load(Ordering::SeqCst) >= 3).then_some(()) },
    )
    .await;
    assert!(t1.elapsed() < Duration::from_secs(5));

    let _ = client.cancel().await;
    gw.shutdown().await;
}

#[tokio::test]
async fn freeze_session_tools_blocks_stale_calls_allows_meta_fallback_and_syncs() {
    let g_addr =
        start_dynamic_http_upstream(vec![make_tool("ping", "Ping"), make_tool("pong", "Pong")])
            .await;
    let extra_addr =
        start_dynamic_http_upstream(vec![make_tool("extra_op", "Extra operation")]).await;

    let mut cfg = AppConfig::generate_default();
    cfg.freeze_session_tools = true;

    let mut global_ups = IndexMap::new();
    global_ups.insert(
        "g-svc".into(),
        http_upstream(format!("http://{g_addr}/mcp"), ShareScope::Global),
    );
    let mut extra_def = http_upstream(format!("http://{extra_addr}/mcp"), ShareScope::Global);
    extra_def.enabled = false;
    global_ups.insert("extra-svc".into(), extra_def);

    let gw = TestGatewayHarness::start_with_cfg(
        cfg,
        GlobalManifest {
            upstreams: global_ups,
            ..Default::default()
        },
        vec![],
    )
    .await;

    gw.assert_probe_ok("global", "g-svc").await;

    let settings = gw.admin_get("/settings").await;
    assert_eq!(settings["freezeSessionTools"], true);
    assert_eq!(settings["config"]["freezeSessionTools"], true);
    assert_eq!(settings["frozenPendingSessions"], 0);
    let overview = gw.admin_get("/overview").await;
    assert_eq!(overview["freezeSessionTools"], true);
    assert_eq!(overview["frozenPendingSessions"], 0);

    // Calling the manual sync admin endpoint with an entry token must return 401
    let unauth = gw
        .http
        .post(format!("{}/api/v1/sessions/sync-tools", gw.base_url))
        .bearer_auth(&gw.entry_token)
        .send()
        .await
        .unwrap();
    assert_eq!(unauth.status(), StatusCode::UNAUTHORIZED);

    let (client, list_changed) =
        connect_recording_agent(&gw.gateway_url(None), &gw.entry_token, "claude-code")
            .await
            .unwrap();
    let peer = client.peer();
    let initial_tools = list_tool_names(peer).await;
    assert!(initial_tools.contains(&"g-svc__ping".to_string()));
    assert!(initial_tools.contains(&"g-svc__pong".to_string()));

    // Disabling pong and adding extra-svc leaves frozen sessions unnotified while incrementing pending count
    let mut g_deny_pong = http_upstream(format!("http://{g_addr}/mcp"), ShareScope::Global);
    g_deny_pong.tools.deny = vec!["pong".into()];
    put_upstream(&gw, "global", "g-svc", g_deny_pong.clone()).await;
    let extra_enabled = http_upstream(format!("http://{extra_addr}/mcp"), ShareScope::Global);
    put_upstream(&gw, "global", "extra-svc", extra_enabled).await;
    gw.assert_probe_ok("global", "extra-svc").await;

    assert_eq!(list_changed.load(Ordering::SeqCst), 0);
    assert_eq!(list_tool_names(peer).await, initial_tools);
    assert_eq!(gw.admin_get("/settings").await["frozenPendingSessions"], 1);
    assert_eq!(gw.admin_get("/overview").await["frozenPendingSessions"], 1);
    let sessions = gw.admin_get("/sessions").await;
    assert_eq!(sessions["online"][0]["hasPendingToolUpdate"], true);

    // Security boundary: calling a disabled tool from a frozen list is rejected
    let blocked_tool = call_tool_result(peer, "g-svc__pong", Some(json!({}))).await;
    assert_eq!(blocked_tool.is_error, Some(true));
    let blocked_tool_text = blocked_tool.content[0].as_text().unwrap().text.clone();
    assert!(
        blocked_tool_text.contains("is disabled"),
        "expected disabled tool error, got: {blocked_tool_text}"
    );

    // Fallback meta-tool can invoke newly enabled tools even while the session list is frozen
    let fallback_out = call_tool_text(
        peer,
        "zevan__call_tool",
        Some(json!({ "tool": "extra-svc__extra_op", "arguments": {} })),
    )
    .await;
    assert_eq!(fallback_out, "called:extra_op");

    // Disabling g-svc rejects calls to its tools from the frozen session list
    let mut g_disabled = http_upstream(format!("http://{g_addr}/mcp"), ShareScope::Global);
    g_disabled.enabled = false;
    put_upstream(&gw, "global", "g-svc", g_disabled.clone()).await;
    let blocked_svc = call_tool_result(peer, "g-svc__ping", Some(json!({}))).await;
    assert_eq!(blocked_svc.is_error, Some(true));
    let blocked_svc_text = blocked_svc.content[0].as_text().unwrap().text.clone();
    assert!(
        blocked_svc_text.contains("is disabled"),
        "expected disabled service error, got: {blocked_svc_text}"
    );

    // Reverting config back to match the frozen view resets pending count to 0
    put_upstream(
        &gw,
        "global",
        "g-svc",
        http_upstream(format!("http://{g_addr}/mcp"), ShareScope::Global),
    )
    .await;
    let mut extra_off = http_upstream(format!("http://{extra_addr}/mcp"), ShareScope::Global);
    extra_off.enabled = false;
    put_upstream(&gw, "global", "extra-svc", extra_off).await;
    assert_eq!(gw.admin_get("/overview").await["frozenPendingSessions"], 0);

    // Introducing drift again and calling manual sync pushes once and clears pending count
    put_upstream(&gw, "global", "g-svc", g_deny_pong).await;
    assert_eq!(gw.admin_get("/overview").await["frozenPendingSessions"], 1);
    let sync_res = gw.admin_post("/sessions/sync-tools", None).await;
    assert_eq!(sync_res["synced"], 1);
    wait_until(
        Duration::from_secs(2),
        Duration::from_millis(15),
        "sync-tools list_changed",
        || async { (list_changed.load(Ordering::SeqCst) >= 1).then_some(()) },
    )
    .await;
    assert_eq!(gw.admin_get("/overview").await["frozenPendingSessions"], 0);
    let synced_tools = list_tool_names(peer).await;
    assert!(synced_tools.contains(&"g-svc__ping".to_string()));
    assert!(!synced_tools.contains(&"g-svc__pong".to_string()));

    // Disabling freezeSessionTools while drifted automatically syncs and clears pending count
    put_upstream(&gw, "global", "g-svc", g_disabled).await;
    assert_eq!(gw.admin_get("/overview").await["frozenPendingSessions"], 1);
    let cur_settings = gw.admin_get("/settings").await;
    let mut next_cfg = cur_settings["config"].clone();
    next_cfg["freezeSessionTools"] = json!(false);
    let (put_st, put_body) = gw
        .admin_json(
            reqwest::Method::PUT,
            "/settings",
            Some(json!({ "revision": cur_settings["revision"], "config": next_cfg })),
        )
        .await;
    assert_eq!(put_st, StatusCode::OK, "PUT /settings failed: {put_body}");
    let after_settings = gw.admin_get("/settings").await;
    assert_eq!(after_settings["freezeSessionTools"], false);
    assert_eq!(after_settings["frozenPendingSessions"], 0);
    wait_until(
        Duration::from_secs(2),
        Duration::from_millis(15),
        "unfreeze auto sync list_changed",
        || async { (list_changed.load(Ordering::SeqCst) >= 2).then_some(()) },
    )
    .await;
    assert!(
        !list_tool_names(peer)
            .await
            .contains(&"g-svc__ping".to_string())
    );

    let _ = client.cancel().await;
    gw.shutdown().await;
}

#[tokio::test]
async fn changing_config_language_does_not_trigger_mcp_list_changed() {
    let g_addr = start_dynamic_http_upstream(vec![make_tool("ping", "Ping")]).await;
    let p_addr = start_dynamic_http_upstream(vec![make_tool("run", "Run project tool")]).await;

    let mut global_ups = IndexMap::new();
    global_ups.insert(
        "g-svc".into(),
        http_upstream(format!("http://{g_addr}/mcp"), ShareScope::Global),
    );
    let mut proj_ups = IndexMap::new();
    proj_ups.insert(
        "p-svc".into(),
        http_upstream(format!("http://{p_addr}/mcp"), ShareScope::Project),
    );

    let proj_root = tempfile::tempdir().unwrap();
    let gw = TestGatewayHarness::start_with_options(
        GlobalManifest {
            upstreams: global_ups,
            ..Default::default()
        },
        vec![(
            "alpha",
            project_manifest("Alpha", proj_root.path(), proj_ups),
        )],
        GatewayStartOptions {
            startup_probe: false,
            offline_recheck: false,
            reconcile_debounce: Some(Duration::ZERO),
            ..Default::default()
        },
    )
    .await;

    gw.assert_probe_ok("global", "g-svc").await;
    gw.assert_probe_ok("alpha", "p-svc").await;
    gw.gw.state.flush_reconcile_sessions().await;

    let (auto_client, auto_list_changed) =
        connect_recording_agent(&gw.gateway_url(None), &gw.entry_token, "claude-code")
            .await
            .unwrap();
    let (iso_client, iso_list_changed) =
        connect_recording_agent(&gw.gateway_url(Some("alpha")), &gw.entry_token, "codex")
            .await
            .unwrap();

    let tools_before = auto_client.peer().list_all_tools().await.unwrap();
    assert_eq!(auto_list_changed.load(Ordering::SeqCst), 0);
    assert_eq!(iso_list_changed.load(Ordering::SeqCst), 0);

    let mut ev_rx = gw.gw.state.subscribe_events();
    for target_lang in ["ja", "de", "zh-CN", "fr", "en", "system"] {
        let cur = gw.admin_get("/settings").await;
        let mut next_cfg = cur["config"].clone();
        next_cfg["language"] = json!(target_lang);
        let (st, body) = gw
            .admin_json(
                reqwest::Method::PUT,
                "/settings",
                Some(json!({ "revision": cur["revision"], "config": next_cfg })),
            )
            .await;
        assert_eq!(st, StatusCode::OK, "PUT /settings {target_lang}: {body}");
    }

    gw.gw.state.flush_reconcile_sessions().await;
    tokio::time::sleep(Duration::from_millis(120)).await;

    assert_eq!(
        auto_list_changed.load(Ordering::SeqCst),
        0,
        "changing config.language must never trigger notifications/tools/list_changed on auto sessions"
    );
    assert_eq!(
        iso_list_changed.load(Ordering::SeqCst),
        0,
        "changing config.language must never trigger notifications/tools/list_changed on project-isolated sessions"
    );

    let tools_after = auto_client.peer().list_all_tools().await.unwrap();
    assert_eq!(
        serde_json::to_value(&tools_before).unwrap(),
        serde_json::to_value(&tools_after).unwrap(),
        "MCP tool schemas and descriptions must stay byte-identical across language changes"
    );

    let mut locale_events = 0usize;
    while let Ok(ev) = ev_rx.try_recv() {
        if ev.event_name() == "locale_changed" {
            locale_events += 1;
        }
    }
    assert_eq!(
        locale_events, 6,
        "each language switch should emit a locale_changed gateway event"
    );

    let _ = auto_client.cancel().await;
    let _ = iso_client.cancel().await;
    gw.shutdown().await;
}
