//! Regression tests for v0.2.3 default-off full exposure, live-permission-first ambiguity
//! resolution, blocked schema auditing, sleeping managed proxy behavior, and cold auto-probe.

use std::fs;

use reqwest::{Method, StatusCode};
use rmcp::model::Tool;
use serde_json::{Value, json};
use zevan_core::{
    AppConfig, DataPaths, GatewayEvent, GatewayStartOptions, GlobalManifest, ShareScope,
    SleepPolicy,
};

use crate::harness::{
    TestGatewayHarness, call_tool_result, call_tool_text, connect_agent, http_upstream,
    list_tool_names, make_tool, managed_node_http_upstream, reserve_free_port,
    start_dynamic_http_upstream, write_managed_node_http_script,
};

fn tool_text(res: &rmcp::model::CallToolResult) -> &str {
    res.content[0].as_text().unwrap().text.as_str()
}

fn make_n_tools(prefix: &str, count: usize) -> Vec<Tool> {
    (0..count)
        .map(|i| {
            make_tool(
                &format!("{prefix}_{i:02}"),
                &format!("Run {prefix} {i:02}."),
            )
        })
        .collect()
}

async fn mutate_upstream_def(h: &TestGatewayHarness, path: &str, mutate: impl FnOnce(&mut Value)) {
    let detail = h.admin_get(path).await;
    let mut def = detail["definition"].clone();
    mutate(&mut def);
    let (st, _) = h
        .admin_json(
            Method::PUT,
            path,
            Some(json!({ "revision": detail["revision"], "definition": def })),
        )
        .await;
    assert_eq!(st, StatusCode::OK);
}

#[tokio::test]
async fn req049_default_config_exposes_all_native_tools_with_full_exposure_instructions() {
    let big_addr = start_dynamic_http_upstream(make_n_tools("op", 12)).await;
    let mut global = GlobalManifest::default();
    global.upstreams.insert(
        "big-svc".into(),
        http_upstream(format!("http://{big_addr}/mcp"), ShareScope::Global),
    );

    let cfg = AppConfig::generate_default();
    assert!(!cfg.on_demand_tool_discovery);
    assert_eq!(cfg.on_demand_tool_threshold, 8);

    let h = TestGatewayHarness::start_custom(
        tempfile::tempdir().unwrap(),
        cfg,
        global,
        vec![],
        GatewayStartOptions {
            startup_probe: false,
            offline_recheck: false,
            ..Default::default()
        },
    )
    .await;
    h.assert_probe_ok("global", "big-svc").await;

    let mut cli = connect_agent(&h.gateway_url(None), &h.entry_token, "windsurf")
        .await
        .unwrap();
    let instr = cli
        .peer()
        .peer_info()
        .and_then(|info| info.instructions.clone())
        .unwrap_or_default();
    assert!(
        instr.starts_with("[Zevan Tool Mode] full exposure:"),
        "expected full exposure instructions, got: {instr}"
    );
    let names = list_tool_names(cli.peer()).await;
    assert_eq!(names.len(), 2 + 12);
    assert!(!names.contains(&"big-svc".to_string()));
    assert!(names.contains(&"big-svc__op_00".to_string()));
    assert!(names.contains(&"big-svc__op_11".to_string()));

    let _ = cli.close().await;
    h.shutdown().await;
}

#[tokio::test]
async fn req049_frozen_session_live_permission_resolves_ambiguity_and_audits_blocked_schema() {
    // Three servers share short name `search`; `svc-a` has 9 tools (folded proxy) including
    // case-variant `Lookup` and `lookup` to test both cross-server and single-server collision.
    let mut tools_a = make_n_tools("a_op", 6);
    tools_a.push(make_tool("search", "Search A."));
    tools_a.push(make_tool("Lookup", "Lookup upper."));
    tools_a.push(make_tool("lookup", "Lookup lower."));
    let addr_a = start_dynamic_http_upstream(tools_a).await;
    let addr_b = start_dynamic_http_upstream(vec![make_tool("search", "Search B.")]).await;
    let addr_c = start_dynamic_http_upstream(vec![make_tool("search", "Search C.")]).await;

    let mut cfg = AppConfig::generate_default();
    cfg.on_demand_tool_discovery = true;
    cfg.freeze_session_tools = true;
    let mut global = GlobalManifest::default();
    global.upstreams.insert(
        "svc-a".into(),
        http_upstream(format!("http://{addr_a}/mcp"), ShareScope::Global),
    );
    global.upstreams.insert(
        "svc-b".into(),
        http_upstream(format!("http://{addr_b}/mcp"), ShareScope::Global),
    );
    global.upstreams.insert(
        "svc-c".into(),
        http_upstream(format!("http://{addr_c}/mcp"), ShareScope::Global),
    );

    let h = TestGatewayHarness::start_custom(
        tempfile::tempdir().unwrap(),
        cfg,
        global,
        vec![],
        GatewayStartOptions {
            startup_probe: false,
            offline_recheck: false,
            ..Default::default()
        },
    )
    .await;
    for srv in ["svc-a", "svc-b", "svc-c"] {
        h.assert_probe_ok("global", srv).await;
    }

    let mut ev_rx = h.gw.state.subscribe_events();
    let mut cli = connect_agent(&h.gateway_url(None), &h.entry_token, "windsurf")
        .await
        .unwrap();
    let _ = cli.peer().list_all_tools().await.unwrap();

    // Disable `svc-a` search and `Lookup` while session stays frozen.
    mutate_upstream_def(&h, "/upstreams/global/svc-a", |d| {
        d["tools"]["deny"] = json!(["search", "Lookup"]);
    })
    .await;

    // 1. Cross-server ambiguity lists ONLY live-valid candidates (svc-b, svc-c), never disabled svc-a.
    let amb = call_tool_result(
        cli.peer(),
        "zevan__call_tool",
        Some(json!({ "tool": "search", "arguments": {} })),
    )
    .await;
    assert_eq!(amb.is_error, Some(true));
    let amb_txt = tool_text(&amb);
    assert!(amb_txt.contains("svc-b__search") && amb_txt.contains("svc-c__search"));
    assert!(
        !amb_txt.contains("svc-a__search"),
        "disabled candidate must not leak in ambiguity error: {amb_txt}"
    );

    // 2. Single-server case-insensitive collision (`LOOKUP`): `Lookup` is disabled, so sole enabled
    //    `lookup` executes directly through the `svc-a` proxy without leaking `Lookup`.
    let resolved_ci = call_tool_text(
        cli.peer(),
        "svc-a",
        Some(json!({ "action": "call", "tool": "LOOKUP", "arguments": {} })),
    )
    .await;
    assert_eq!(resolved_ci, "called:lookup");

    // 3. Disable `svc-c` too -> sole remaining live-valid `search` on `svc-b` succeeds via short name.
    mutate_upstream_def(&h, "/upstreams/global/svc-c", |d| {
        d["enabled"] = json!(false);
    })
    .await;
    let sole_ok = call_tool_text(
        cli.peer(),
        "zevan__call_tool",
        Some(json!({ "tool": "search", "arguments": {} })),
    )
    .await;
    assert_eq!(sole_ok, "called:search");

    // 4. Disable `svc-b` as well -> 0 live-valid candidates returns permission rejection (Blocked).
    mutate_upstream_def(&h, "/upstreams/global/svc-b", |d| {
        d["enabled"] = json!(false);
    })
    .await;
    let all_blocked = call_tool_result(
        cli.peer(),
        "zevan__call_tool",
        Some(json!({ "tool": "search", "arguments": {} })),
    )
    .await;
    assert_eq!(all_blocked.is_error, Some(true));
    assert!(!tool_text(&all_blocked).contains("ambiguous"));

    // 5. `<server>(action: "schema")` full permission rejection emits CallStatus::Blocked + CallBlocked.
    while ev_rx.try_recv().is_ok() {}
    let schema_denied = call_tool_result(
        cli.peer(),
        "svc-a",
        Some(json!({ "action": "schema", "tools": ["search"] })),
    )
    .await;
    assert_eq!(schema_denied.is_error, Some(true));
    assert!(!tool_text(&schema_denied).contains("inputSchema"));

    mutate_upstream_def(&h, "/upstreams/global/svc-a", |d| {
        d["enabled"] = json!(false);
    })
    .await;
    let empty_schema_denied = call_tool_result(
        cli.peer(),
        "svc-a",
        Some(json!({ "action": "schema", "tools": [] })),
    )
    .await;
    assert_eq!(empty_schema_denied.is_error, Some(true));

    let mut blocked_events = Vec::new();
    while let Ok(ev) = ev_rx.try_recv() {
        if let GatewayEvent::CallBlocked {
            server_id,
            tool_name,
            ..
        } = ev
        {
            blocked_events.push((server_id, tool_name));
        }
    }
    assert!(
        blocked_events.contains(&(Some("svc-a".into()), "search".into())),
        "expected CallBlocked for svc-a/search, got: {blocked_events:?}"
    );
    assert!(
        blocked_events.contains(&(Some("svc-a".into()), "svc-a".into())),
        "expected CallBlocked for svc-a whole-service schema rejection, got: {blocked_events:?}"
    );

    h.gw.state.store.flush_call_audit().unwrap();
    let calls = h.admin_get("/calls?status=blocked&limit=20").await;
    let items = calls["items"].as_array().unwrap();
    assert!(
        items
            .iter()
            .any(|c| c["upstream"] == "svc-a" && c["tool"] == "search" && c["status"] == "blocked"),
        "expected blocked audit row for svc-a/search"
    );
    assert!(
        items
            .iter()
            .any(|c| c["upstream"] == "svc-a" && c["tool"] == "svc-a" && c["status"] == "blocked"),
        "expected blocked audit row for svc-a empty schema"
    );

    let _ = cli.close().await;
    h.shutdown().await;
}

#[tokio::test]
async fn req049_sleeping_managed_proxy_schema_stays_asleep_and_call_wakes_on_demand() {
    let script_dir = tempfile::tempdir().unwrap();
    let managed_script = script_dir.path().join("managed_sleep_proxy.mjs");
    write_managed_node_http_script(&managed_script);

    let port = reserve_free_port().await;
    let mut managed_def =
        managed_node_http_upstream(port, &managed_script, SleepPolicy::OnDemand, false);
    if let Some(m) = managed_def.managed.as_mut() {
        m.auto_restart = false;
        m.max_restarts = 0;
    }

    let mut cfg = AppConfig::generate_default();
    cfg.on_demand_tool_discovery = true;
    cfg.on_demand_tool_threshold = 0;
    let mut global = GlobalManifest::default();
    global.upstreams.insert("mng-sleep".into(), managed_def);

    let h = TestGatewayHarness::start_custom(
        tempfile::tempdir().unwrap(),
        cfg,
        global,
        vec![],
        GatewayStartOptions {
            startup_probe: false,
            offline_recheck: false,
            ..Default::default()
        },
    )
    .await;

    // Initial probe caches catalog and starts managed process once.
    h.assert_probe_ok("global", "mng-sleep").await;
    let starts_file = DataPaths::from_root(h.data_dir.clone())
        .service_data_dir("global", "mng-sleep")
        .join("starts.count");
    assert_eq!(fs::read_to_string(&starts_file).unwrap().trim(), "1");

    // Put managed service to sleep and confirm sleeping state.
    let (st, sleep_res) = h
        .admin_json(Method::POST, "/upstreams/global/mng-sleep/sleep", None)
        .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(sleep_res["status"], "sleeping");

    let mut cli = connect_agent(&h.gateway_url(None), &h.entry_token, "windsurf")
        .await
        .unwrap();
    assert!(
        list_tool_names(cli.peer())
            .await
            .contains(&"mng-sleep".into())
    );

    // Proxy `action: "schema"` returns cached schema WITHOUT waking the sleeping service.
    let schema_txt = call_tool_text(
        cli.peer(),
        "mng-sleep",
        Some(json!({ "action": "schema", "tools": ["managed_ping"] })),
    )
    .await;
    let schema_val: Value = serde_json::from_str(&schema_txt).unwrap();
    assert_eq!(schema_val["server"], "mng-sleep");
    assert_eq!(schema_val["tools"][0]["shortName"], "managed_ping");
    assert!(schema_val["tools"][0]["inputSchema"].is_object());
    assert_eq!(
        fs::read_to_string(&starts_file).unwrap().trim(),
        "1",
        "schema query must not wake sleeping managed service"
    );
    let detail_asleep = h.admin_get("/upstreams/global/mng-sleep").await;
    assert_eq!(detail_asleep["status"], "sleeping");

    // Proxy `action: "call"` wakes the managed service on demand and executes.
    let call_out = call_tool_text(
        cli.peer(),
        "mng-sleep",
        Some(json!({ "action": "call", "tool": "managed_ping", "arguments": { "msg": "wake" } })),
    )
    .await;
    assert!(call_out.contains("starts=2"), "got: {call_out}");
    assert_eq!(fs::read_to_string(&starts_file).unwrap().trim(), "2");

    let _ = cli.close().await;
    h.shutdown().await;
}

#[tokio::test]
async fn req049_cold_service_direct_proxy_call_triggers_auto_probe_and_executes() {
    let cold_addr = start_dynamic_http_upstream(make_n_tools("cold_op", 9)).await;

    let mut cfg = AppConfig::generate_default();
    cfg.on_demand_tool_discovery = true;
    let mut global = GlobalManifest::default();
    global.upstreams.insert(
        "cold-svc".into(),
        http_upstream(format!("http://{cold_addr}/mcp"), ShareScope::Global),
    );

    let h = TestGatewayHarness::start_custom(
        tempfile::tempdir().unwrap(),
        cfg,
        global,
        vec![],
        GatewayStartOptions {
            startup_probe: false,
            offline_recheck: false,
            ..Default::default()
        },
    )
    .await;

    // Do NOT probe or call `list_tools`: invoke folded proxy directly on first request.
    let mut cli = connect_agent(&h.gateway_url(None), &h.entry_token, "windsurf")
        .await
        .unwrap();
    let out = call_tool_text(
        cli.peer(),
        "cold-svc",
        Some(json!({ "action": "call", "tool": "cold_op_04", "arguments": {} })),
    )
    .await;
    assert_eq!(out, "called:cold_op_04");

    let _ = cli.close().await;
    h.shutdown().await;
}

#[tokio::test]
async fn req049_native_tool_search_clients_stay_full_in_auto_and_honor_on_demand_override() {
    let rich_schema = std::sync::Arc::new(
        json!({
            "type": "object",
            "required": ["query", "scope"],
            "properties": {
                "query": { "type": "string", "description": "Full-text query expression with boolean operators and field filters" },
                "scope": { "type": "string", "description": "Target workspace or repository identifier to search within" },
                "limit": { "type": "integer", "description": "Maximum number of matching records returned in one response" },
                "cursor": { "type": "string", "description": "Opaque pagination cursor returned by the previous call" }
            }
        })
        .as_object()
        .cloned()
        .unwrap(),
    );
    let big_tools: Vec<Tool> = (0..10)
        .map(|i| {
            Tool::new(
                format!("op_{i:02}"),
                format!("Run operation {i:02} with structured filters and pagination."),
                rich_schema.clone(),
            )
        })
        .collect();
    let big_addr = start_dynamic_http_upstream(big_tools).await;
    let mut global = GlobalManifest::default();
    global.upstreams.insert(
        "big-svc".into(),
        http_upstream(format!("http://{big_addr}/mcp"), ShareScope::Global),
    );

    let mut cfg = AppConfig::generate_default();
    cfg.on_demand_tool_discovery = true;
    cfg.on_demand_tool_threshold = 8;

    let h = TestGatewayHarness::start_custom(
        tempfile::tempdir().unwrap(),
        cfg,
        global,
        vec![],
        GatewayStartOptions {
            startup_probe: false,
            offline_recheck: false,
            ..Default::default()
        },
    )
    .await;
    h.assert_probe_ok("global", "big-svc").await;

    let native_clients = [
        "claude-code",
        "codex",
        "antigravity",
        "cursor",
        "qoder",
        "pi",
        "opencode",
        "kiro-cli",
        "kimi",
        "zcode",
        "Claude Code",
        "codex-mcp-client",
        "antigravity-cli",
        "agy",
        "pi-mcp-adapter",
        "kimi-cli",
    ];
    for client in native_clients {
        let mut cli = connect_agent(&h.gateway_url(None), &h.entry_token, client)
            .await
            .unwrap();
        let instr = cli
            .peer()
            .peer_info()
            .and_then(|info| info.instructions.clone())
            .unwrap_or_default();
        assert!(
            instr.starts_with("[Zevan Tool Mode] full exposure:"),
            "native-search client `{client}` must get full exposure instructions, got: {instr}"
        );
        let names = list_tool_names(cli.peer()).await;
        assert_eq!(names.len(), 2 + 10, "native-search client `{client}`");
        assert!(!names.contains(&"big-svc".to_string()));
        assert!(names.contains(&"big-svc__op_00".to_string()));
        let _ = cli.close().await;
    }

    // Explicit `?tools=on-demand` still forces per-server folding for native-search clients
    for client in ["claude-code", "codex", "antigravity"] {
        let mut cli = connect_agent(
            &format!("{}/gateway?tools=on-demand", h.base_url),
            &h.entry_token,
            client,
        )
        .await
        .unwrap();
        let instr = cli
            .peer()
            .peer_info()
            .and_then(|info| info.instructions.clone())
            .unwrap_or_default();
        assert!(
            instr.starts_with("[Zevan Tool Mode] per-server folding:"),
            "explicit ?tools=on-demand for `{client}` got: {instr}"
        );
        let names = list_tool_names(cli.peer()).await;
        assert_eq!(
            names,
            vec!["zevan__use_project", "zevan__call_tool", "big-svc"]
        );
        let _ = cli.close().await;
    }

    // Non-exempt clients fold services above threshold under Auto when onDemandToolDiscovery=true
    let non_exempt_clients = [
        "vscode",
        "codebuddy",
        "workbuddy",
        "windsurf",
        "trae",
        "gemini-cli",
        "dsh",
        "cline",
        "zed",
        "unknown",
    ];
    for client in non_exempt_clients {
        let mut cli = connect_agent(&h.gateway_url(None), &h.entry_token, client)
            .await
            .unwrap();
        let names = list_tool_names(cli.peer()).await;
        assert_eq!(
            names,
            vec!["zevan__use_project", "zevan__call_tool", "big-svc"],
            "non-exempt client `{client}` should fold"
        );
        let _ = cli.close().await;
    }

    // Admin preview tokens match actual exposure: claude-code (full) > windsurf == all (folded)
    let prev_claude = h.admin_get("/preview/global?agent=claude-code").await;
    let prev_windsurf = h.admin_get("/preview/global?agent=windsurf").await;
    let prev_all = h.admin_get("/preview/global?agent=all").await;
    let tok_claude = prev_claude["estimatedTokens"].as_u64().unwrap();
    let tok_windsurf = prev_windsurf["estimatedTokens"].as_u64().unwrap();
    let tok_all = prev_all["estimatedTokens"].as_u64().unwrap();
    assert_eq!(tok_windsurf, tok_all);
    assert!(
        tok_claude > tok_windsurf,
        "claude-code preview ({tok_claude}) must exceed folded windsurf preview ({tok_windsurf})"
    );

    // Turning onDemandToolDiscovery=false keeps native-search clients in full native exposure
    let settings = h.admin_get("/settings").await;
    let mut next_cfg = settings["config"].clone();
    next_cfg["onDemandToolDiscovery"] = json!(false);
    let (st, _) = h
        .admin_json(
            Method::PUT,
            "/settings",
            Some(json!({ "revision": settings["revision"], "config": next_cfg })),
        )
        .await;
    assert_eq!(st, StatusCode::OK);
    let mut cli_off = connect_agent(&h.gateway_url(None), &h.entry_token, "claude-code")
        .await
        .unwrap();
    assert_eq!(list_tool_names(cli_off.peer()).await.len(), 2 + 10);
    let _ = cli_off.close().await;

    h.shutdown().await;
}
