//! 前缀缓存保护集成测试：防抖批合并、豁免通道、冻结语义与安全路由边界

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
            reconcile_debounce: Some(Duration::from_millis(280)),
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

    // 连续 3 次背靠背配置变更合并为停手后单次 list_changed
    for deny in [vec!["pong"], vec![], vec!["pong"]] {
        let mut up = http_upstream(format!("http://{g_addr}/mcp"), ShareScope::Global);
        up.tools.deny = deny.into_iter().map(String::from).collect();
        put_upstream(&gw, "global", "z-svc", up).await;
    }

    wait_until(
        Duration::from_secs(3),
        Duration::from_millis(15),
        "single debounced list_changed",
        || async { (list_changed.load(Ordering::SeqCst) >= 1).then_some(()) },
    )
    .await;
    tokio::time::sleep(Duration::from_millis(320)).await;
    assert_eq!(
        list_changed.load(Ordering::SeqCst),
        1,
        "连续配置变更应合并为单次推送"
    );

    // 拉长防抖窗口至 30s，校验 use_project 与 sync-tools 走立即通道零等待
    gw.gw.state.set_reconcile_debounce(Duration::from_secs(30));

    let t0 = Instant::now();
    let _ = call_tool_text(
        peer,
        "zevan__use_project",
        Some(json!({ "project": "alpha" })),
    )
    .await;
    wait_until(
        Duration::from_secs(1),
        Duration::from_millis(10),
        "immediate list_changed from use_project",
        || async { (list_changed.load(Ordering::SeqCst) >= 2).then_some(()) },
    )
    .await;
    assert!(t0.elapsed() < Duration::from_secs(2));
    assert_eq!(
        list_tool_names(peer).await,
        vec![
            "zevan__use_project",
            "zevan__call_tool",
            "z-svc__ping",
            "a-svc__run",
        ]
    );

    // 恢复 pong 被 30s 防抖拦截，手动 sync-tools 立即同步不等待 30s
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
        Duration::from_secs(1),
        Duration::from_millis(10),
        "immediate list_changed from sync-tools",
        || async { (list_changed.load(Ordering::SeqCst) >= 3).then_some(()) },
    )
    .await;
    assert!(t1.elapsed() < Duration::from_secs(2));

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

    // 入口令牌调用手动同步管理接口必须返回 401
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

    // 禁用 pong 并启用新服务 extra-svc：冻结会话不推 list_changed 但计入待同步数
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

    // 安全路由边界：按冻结列表调用已禁用工具被拒绝
    let blocked_tool = call_tool_result(peer, "g-svc__pong", Some(json!({}))).await;
    assert_eq!(blocked_tool.is_error, Some(true));
    let blocked_tool_text = blocked_tool.content[0].as_text().unwrap().text.clone();
    assert!(
        blocked_tool_text.contains("禁用"),
        "expected disabled tool Chinese error, got: {blocked_tool_text}"
    );

    // 兜底元工具可调用冻结后新启用的服务工具
    let fallback_out = call_tool_text(
        peer,
        "zevan__call_tool",
        Some(json!({ "tool": "extra-svc__extra_op", "arguments": {} })),
    )
    .await;
    assert_eq!(fallback_out, "called:extra_op");

    // 停用 g-svc 后，旧会话按冻结列表调用其工具被明确拒绝
    let mut g_disabled = http_upstream(format!("http://{g_addr}/mcp"), ShareScope::Global);
    g_disabled.enabled = false;
    put_upstream(&gw, "global", "g-svc", g_disabled.clone()).await;
    let blocked_svc = call_tool_result(peer, "g-svc__ping", Some(json!({}))).await;
    assert_eq!(blocked_svc.is_error, Some(true));
    let blocked_svc_text = blocked_svc.content[0].as_text().unwrap().text.clone();
    assert!(
        blocked_svc_text.contains("已停用"),
        "expected disabled service Chinese error, got: {blocked_svc_text}"
    );

    // 还原配置回到与冻结视图一致时，待同步计数自动清回 0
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

    // 再次制造差异并调用手动同步接口：推送 1 次并清零待同步数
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

    // 再次制造差异后关闭 freezeSessionTools：自动恢复同步并清零计数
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
