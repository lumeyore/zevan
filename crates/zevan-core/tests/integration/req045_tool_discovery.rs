//! Integration tests for REQ-045 universal on-demand tool discovery, `zevan__find_tools`,
//! `alwaysLoad` exemption, `?tools=` overrides, tolerant `zevan__call_tool`, and isolated project rules.

use std::fs;

use reqwest::StatusCode;
use rmcp::model::Tool;
use serde_json::{Value, json};
use zevan_core::{AppConfig, EntryToken, GatewayStartOptions, GlobalManifest, ShareScope};

use crate::harness::{
    TestGatewayHarness, call_tool_result, call_tool_text, connect_agent, http_upstream,
    list_tool_names, make_tool, project_manifest, start_dynamic_http_upstream, with_selected,
};

fn make_tool_set(prefix: &str, count: usize, pin_first: bool) -> Vec<Tool> {
    let mut out = Vec::with_capacity(count);
    for idx in 0..count {
        let name = if idx == 0 && pin_first {
            "pinned_tool".to_string()
        } else {
            format!("{prefix}_{idx:02}")
        };
        let mut tool = make_tool(&name, &format!("Execute {prefix} workflow step {idx:02}."));
        if idx == 0 && pin_first {
            tool.meta = serde_json::from_value(json!({ "anthropic/alwaysLoad": true })).ok();
        }
        out.push(tool);
    }
    out
}

#[tokio::test]
async fn req045_on_demand_folding_client_routing_query_overrides_and_always_load() {
    let glob_addr = start_dynamic_http_upstream(make_tool_set("search_doc", 12, true)).await;
    let alpha_addr = start_dynamic_http_upstream(make_tool_set("order_op", 12, false)).await;

    let temp_dir = tempfile::tempdir().unwrap();
    let alpha_root = temp_dir.path().join("alpha");
    fs::create_dir_all(&alpha_root).unwrap();

    let mut global = GlobalManifest::default();
    global.upstreams.insert(
        "glob-big".into(),
        http_upstream(format!("http://{glob_addr}/mcp"), ShareScope::Global),
    );
    global.upstreams.insert(
        "alpha-big".into(),
        with_selected(
            http_upstream(format!("http://{alpha_addr}/mcp"), ShareScope::Global),
            &["alpha"],
        ),
    );

    let h = TestGatewayHarness::start_custom(
        temp_dir,
        AppConfig::generate_default(),
        global,
        vec![("alpha", project_manifest("Alpha", &alpha_root))],
        GatewayStartOptions {
            startup_probe: false,
            offline_recheck: false,
            ..Default::default()
        },
    )
    .await;

    h.assert_probe_ok("global", "glob-big").await;
    h.assert_probe_ok("global", "alpha-big").await;

    // 1. All clients fold uniformly above threshold (12 > 10) into meta-tools + alwaysLoad exemption.
    let expected_folded = vec![
        "zevan__use_project",
        "zevan__find_tools",
        "zevan__call_tool",
        "glob-big__pinned_tool",
    ];
    for client in ["claude-code", "codex", "antigravity", "pi"] {
        let mut cli = connect_agent(&h.gateway_url(None), &h.entry_token, client)
            .await
            .unwrap();
        assert_eq!(list_tool_names(cli.peer()).await, expected_folded);
        let _ = cli.close().await;
    }

    // 2. Client (`cursor`) folds >10 tools into meta-tools + alwaysLoad exemption.
    let mut cursor_cli = connect_agent(&h.gateway_url(None), &h.entry_token, "cursor")
        .await
        .unwrap();
    let cursor_tools = cursor_cli.peer().list_all_tools().await.unwrap();
    let cursor_names: Vec<&str> = cursor_tools.iter().map(|t| t.name.as_ref()).collect();
    assert_eq!(cursor_names, expected_folded);
    let find_desc = cursor_tools[1].description.as_deref().unwrap_or("");
    assert!(find_desc.chars().count() <= 1200);
    assert!(find_desc.contains("glob-big"));

    // 3. `zevan__find_tools` empty query lists concise names without inputSchema; keyword query returns full schemas.
    let empty_list = call_tool_text(cursor_cli.peer(), "zevan__find_tools", None).await;
    assert!(empty_list.contains("glob-big__search_doc_01"));
    assert!(!empty_list.contains("inputSchema:"));

    let search_res = call_tool_text(
        cursor_cli.peer(),
        "zevan__find_tools",
        Some(json!({ "query": "searching doc", "server": "glob-big" })),
    )
    .await;
    assert_eq!(search_res.matches("inputSchema:").count(), 3);
    assert!(search_res.contains("Additional matches ("));

    // 4. Tolerant `zevan__call_tool`: stringified JSON object arguments + client prefix + case-insensitivity.
    let tolerant_out = call_tool_text(
        cursor_cli.peer(),
        "zevan__call_tool",
        Some(json!({
            "tool": "mcp__zevan__GLOB-BIG__SEARCH_DOC_01",
            "arguments": "{\"query\":\"hello\"}"
        })),
    )
    .await;
    assert_eq!(tolerant_out, "called:search_doc_01");

    // 5. Missing tool call returns closest visible tool candidates (<= 5).
    let miss_res = call_tool_result(
        cursor_cli.peer(),
        "zevan__call_tool",
        Some(json!({ "tool": "glob-big__serch_doc_01" })),
    )
    .await;
    assert_eq!(miss_res.is_error, Some(true));
    let miss_txt = miss_res.content[0].as_text().unwrap().text.as_str();
    assert!(miss_txt.contains("Closest tools:"), "got: {miss_txt}");
    assert!(miss_txt.contains("glob-big__search_doc_01"));
    let _ = cursor_cli.close().await;

    // 6. Query overrides: `?tools=all` forces full tools for any client; `?tools=on-demand` keeps folding explicit.
    for client in ["cursor", "codex"] {
        let mut all_cli = connect_agent(
            &format!("{}/gateway?tools=all", h.base_url),
            &h.entry_token,
            client,
        )
        .await
        .unwrap();
        let all_names = list_tool_names(all_cli.peer()).await;
        assert_eq!(all_names.len(), 14);
        assert!(!all_names.contains(&"zevan__find_tools".to_string()));
        let _ = all_cli.close().await;
    }

    let mut codex_od = connect_agent(
        &format!("{}/gateway?tools=on-demand", h.base_url),
        &h.entry_token,
        "codex",
    )
    .await
    .unwrap();
    let codex_od_names = list_tool_names(codex_od.peer()).await;
    assert!(codex_od_names.contains(&"zevan__find_tools".to_string()));
    assert_eq!(codex_od_names.len(), 4);
    let _ = codex_od.close().await;

    h.shutdown().await;
}

#[tokio::test]
async fn req045_isolated_project_on_demand_forbids_use_project_and_settings_persist() {
    let glob_addr = start_dynamic_http_upstream(make_tool_set("glob_op", 12, false)).await;
    let alpha_addr = start_dynamic_http_upstream(make_tool_set("alpha_op", 12, false)).await;

    let temp_dir = tempfile::tempdir().unwrap();
    let alpha_root = temp_dir.path().join("alpha");
    fs::create_dir_all(&alpha_root).unwrap();

    let mut global = GlobalManifest::default();
    global.upstreams.insert(
        "glob-big".into(),
        http_upstream(format!("http://{glob_addr}/mcp"), ShareScope::Global),
    );
    global.upstreams.insert(
        "alpha-big".into(),
        with_selected(
            http_upstream(format!("http://{alpha_addr}/mcp"), ShareScope::Global),
            &["alpha"],
        ),
    );

    let h = TestGatewayHarness::start_custom(
        temp_dir,
        AppConfig::generate_default(),
        global,
        vec![("alpha", project_manifest("Alpha", &alpha_root))],
        GatewayStartOptions {
            startup_probe: false,
            offline_recheck: false,
            ..Default::default()
        },
    )
    .await;

    h.assert_probe_ok("global", "glob-big").await;
    h.assert_probe_ok("global", "alpha-big").await;

    // Isolated `/gateway?project=alpha` exposes ONLY `zevan__find_tools` + `zevan__call_tool` (NO `zevan__use_project`).
    let mut iso_cli = connect_agent(&h.gateway_url(Some("alpha")), &h.entry_token, "cursor")
        .await
        .unwrap();
    let iso_names = list_tool_names(iso_cli.peer()).await;
    assert_eq!(iso_names, vec!["zevan__find_tools", "zevan__call_tool"]);

    // `zevan__find_tools` inside isolated project strictly excludes global `All` tools.
    let listed = call_tool_text(iso_cli.peer(), "zevan__find_tools", None).await;
    assert!(listed.contains("alpha-big__alpha_op_01"));
    assert!(!listed.contains("glob-big"));

    // Calling project tool via `zevan__call_tool` with stringified arguments succeeds.
    let ok_call = call_tool_text(
        iso_cli.peer(),
        "zevan__call_tool",
        Some(json!({ "tool": "alpha-big__alpha_op_01", "arguments": "{}" })),
    )
    .await;
    assert_eq!(ok_call, "called:alpha_op_01");

    // Passing `project` parameter in isolated session is rejected.
    let bad_switch = call_tool_result(
        iso_cli.peer(),
        "zevan__call_tool",
        Some(json!({ "tool": "alpha-big__alpha_op_01", "project": "beta" })),
    )
    .await;
    assert_eq!(bad_switch.is_error, Some(true));
    let _ = iso_cli.close().await;

    // Settings API reads, updates, and preserves omitted REQ-045 config fields.
    let cur = h.admin_get("/settings").await;
    assert_eq!(cur["config"]["onDemandToolDiscovery"], true);
    assert_eq!(cur["config"]["onDemandToolThreshold"], 10);

    let mut updated_cfg = cur["config"].clone();
    updated_cfg["onDemandToolDiscovery"] = json!(false);
    updated_cfg["onDemandToolThreshold"] = json!(25);
    let (st_put, _) = h
        .admin_json(
            reqwest::Method::PUT,
            "/settings",
            Some(json!({ "revision": cur["revision"], "config": updated_cfg })),
        )
        .await;
    assert_eq!(st_put, StatusCode::OK);

    // Partial update omitting the new fields preserves the previously saved values.
    let cur2 = h.admin_get("/settings").await;
    let mut partial = cur2["config"].clone();
    partial
        .as_object_mut()
        .unwrap()
        .remove("onDemandToolDiscovery");
    partial
        .as_object_mut()
        .unwrap()
        .remove("onDemandToolThreshold");
    let (st_put2, _) = h
        .admin_json(
            reqwest::Method::PUT,
            "/settings",
            Some(json!({ "revision": cur2["revision"], "config": partial })),
        )
        .await;
    assert_eq!(st_put2, StatusCode::OK);
    let cur3 = h.admin_get("/settings").await;
    assert_eq!(cur3["config"]["onDemandToolDiscovery"], false);
    assert_eq!(cur3["config"]["onDemandToolThreshold"], 25);

    h.shutdown().await;
}

fn parse_mcp_json_response(body: &str) -> Value {
    if let Ok(v) = serde_json::from_str::<Value>(body) {
        return v;
    }
    body.lines()
        .filter_map(|line| line.strip_prefix("data:"))
        .filter_map(|rest| serde_json::from_str::<Value>(rest.trim()).ok())
        .find(|v| v.get("result").is_some() || v.get("error").is_some())
        .unwrap_or_else(|| json!({ "unexpectedPayload": body }))
}

async fn post_stateless_mcp(
    h: &TestGatewayHarness,
    path: &str,
    token: &str,
    id: u64,
    method: &str,
    mut params: Value,
) -> Value {
    let meta = json!({
        "io.modelcontextprotocol/protocolVersion": "2026-07-28",
        "io.modelcontextprotocol/clientInfo": { "name": "codex", "version": "1.0.0" },
        "io.modelcontextprotocol/clientCapabilities": {}
    });
    if let Some(obj) = params.as_object_mut() {
        obj.insert("_meta".into(), meta);
    }
    let mut req = h
        .http
        .post(format!("{}{path}", h.base_url))
        .bearer_auth(token)
        .header("Accept", "application/json, text/event-stream")
        .header("MCP-Protocol-Version", "2026-07-28")
        .header("Mcp-Method", method);
    if method == "tools/call"
        && let Some(tool_name) = params.get("name").and_then(Value::as_str)
    {
        req = req.header("Mcp-Name", tool_name);
    }
    let resp = req
        .json(&json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": method,
            "params": params
        }))
        .send()
        .await
        .unwrap();
    assert!(
        resp.status().is_success(),
        "stateless {method} failed with status {}",
        resp.status()
    );
    let body = resp.text().await.unwrap();
    parse_mcp_json_response(&body)
}

#[tokio::test]
async fn req045_stateless_tools_on_demand_preserves_project_and_compact_use_project() {
    let glob_addr = start_dynamic_http_upstream(make_tool_set("glob_op", 12, false)).await;
    let alpha_addr = start_dynamic_http_upstream(make_tool_set("alpha_op", 12, false)).await;

    let temp_dir = tempfile::tempdir().unwrap();
    let alpha_root = temp_dir.path().join("alpha");
    fs::create_dir_all(&alpha_root).unwrap();

    let mut cfg = AppConfig::generate_default();
    let codex_token = "zv_ent_stateless_codex_od_0001".to_string();
    cfg.entry_tokens.push(EntryToken {
        name: "CodexStateless".into(),
        token: codex_token.clone().into(),
        agent: Some("codex".into()),
        client_kind: Some("codex".into()),
        color: None,
    });

    let mut global = GlobalManifest::default();
    global.upstreams.insert(
        "glob-big".into(),
        http_upstream(format!("http://{glob_addr}/mcp"), ShareScope::Global),
    );
    global.upstreams.insert(
        "alpha-big".into(),
        with_selected(
            http_upstream(format!("http://{alpha_addr}/mcp"), ShareScope::Global),
            &["alpha"],
        ),
    );

    let h = TestGatewayHarness::start_custom(
        temp_dir,
        cfg,
        global,
        vec![("alpha", project_manifest("Alpha", &alpha_root))],
        GatewayStartOptions {
            startup_probe: false,
            offline_recheck: false,
            ..Default::default()
        },
    )
    .await;

    h.assert_probe_ok("global", "glob-big").await;
    h.assert_probe_ok("global", "alpha-big").await;

    let path = "/gateway?tools=on-demand";
    // 1. Initial stateless tools/list honors `?tools=on-demand` consistently.
    let list_1 = post_stateless_mcp(&h, path, &codex_token, 1, "tools/list", json!({})).await;
    let names_1: Vec<&str> = list_1["result"]["tools"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|t| t["name"].as_str())
        .collect();
    assert_eq!(
        names_1,
        vec![
            "zevan__use_project",
            "zevan__find_tools",
            "zevan__call_tool"
        ]
    );

    // 2. Stateless `zevan__use_project` returns compact tool list (no `inputSchema:` dump) in on-demand mode.
    let use_resp = post_stateless_mcp(
        &h,
        path,
        &codex_token,
        2,
        "tools/call",
        json!({ "name": "zevan__use_project", "arguments": { "project": "alpha" } }),
    )
    .await;
    let use_text = use_resp["result"]["content"][0]["text"].as_str().unwrap();
    assert!(
        use_text.contains("alpha-big__alpha_op_05"),
        "got: {use_text}"
    );
    assert!(use_text.contains("zevan__find_tools"), "got: {use_text}");
    assert!(use_text.contains("zevan__call_tool"), "got: {use_text}");
    assert!(
        !use_text.contains("inputSchema:"),
        "on-demand use_project output must omit full inputSchema JSON: {use_text}"
    );

    // 3. Consecutive stateless `tools/list` still preserves on-demand folding (not clobbered by mcp_auth_guard).
    let list_2 = post_stateless_mcp(&h, path, &codex_token, 3, "tools/list", json!({})).await;
    let names_2: Vec<&str> = list_2["result"]["tools"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|t| t["name"].as_str())
        .collect();
    assert_eq!(
        names_2,
        vec![
            "zevan__use_project",
            "zevan__find_tools",
            "zevan__call_tool"
        ]
    );

    // 4. Consecutive stateless `zevan__find_tools` & `zevan__call_tool` preserve active project `alpha`.
    let find_resp = post_stateless_mcp(
        &h,
        path,
        &codex_token,
        4,
        "tools/call",
        json!({ "name": "zevan__find_tools", "arguments": { "query": "alpha_op_05" } }),
    )
    .await;
    let find_text = find_resp["result"]["content"][0]["text"].as_str().unwrap();
    assert!(
        find_text.contains("alpha-big__alpha_op_05"),
        "expected active project alpha in stateless find_tools, got: {find_text}"
    );

    let call_resp = post_stateless_mcp(
        &h,
        path,
        &codex_token,
        5,
        "tools/call",
        json!({
            "name": "zevan__call_tool",
            "arguments": { "tool": "alpha-big__alpha_op_05", "arguments": {} }
        }),
    )
    .await;
    let call_text = call_resp["result"]["content"][0]["text"].as_str().unwrap();
    assert_eq!(call_text, "called:alpha_op_05");

    h.shutdown().await;
}

#[tokio::test]
async fn req045_frozen_project_index_stays_byte_identical_across_project_switches() {
    let alpha_addr = start_dynamic_http_upstream(make_tool_set("alpha_op", 10, false)).await;
    let beta_addr = start_dynamic_http_upstream(make_tool_set("beta_op", 2, false)).await;

    let temp_dir = tempfile::tempdir().unwrap();
    let alpha_root = temp_dir.path().join("alpha");
    let beta_root = temp_dir.path().join("beta");
    fs::create_dir_all(&alpha_root).unwrap();
    fs::create_dir_all(&beta_root).unwrap();

    let mut global = GlobalManifest::default();
    global.upstreams.insert(
        "alpha-big".into(),
        with_selected(
            http_upstream(format!("http://{alpha_addr}/mcp"), ShareScope::Global),
            &["alpha"],
        ),
    );
    global.upstreams.insert(
        "beta-svc".into(),
        with_selected(
            http_upstream(format!("http://{beta_addr}/mcp"), ShareScope::Global),
            &["beta"],
        ),
    );

    let h = TestGatewayHarness::start_custom(
        temp_dir,
        AppConfig::generate_default(),
        global,
        vec![
            ("alpha", project_manifest("Alpha", &alpha_root)),
            ("beta", project_manifest("Beta", &beta_root)),
        ],
        GatewayStartOptions {
            startup_probe: false,
            offline_recheck: false,
            ..Default::default()
        },
    )
    .await;

    h.assert_probe_ok("global", "alpha-big").await;
    h.assert_probe_ok("global", "beta-svc").await;

    let get_use_project_desc = |tools: Vec<Tool>| -> String {
        tools
            .into_iter()
            .find(|t| t.name.as_ref() == "zevan__use_project")
            .and_then(|t| t.description.map(|d| d.into_owned()))
            .unwrap()
    };

    let mut cli = connect_agent(&h.gateway_url(None), &h.entry_token, "codex")
        .await
        .unwrap();
    let desc_0 = get_use_project_desc(cli.peer().list_all_tools().await.unwrap());
    assert!(
        !desc_0.contains("alpha_op_09"),
        "initial top-6 alphabetical sample should exclude 10th tool: {desc_0}"
    );

    // Activate alpha and call the 10th tool repeatedly to create mid-session frequency drift.
    let _ = call_tool_text(
        cli.peer(),
        "zevan__use_project",
        Some(json!({ "project": "alpha" })),
    )
    .await;
    for _ in 0..4 {
        let out = call_tool_text(
            cli.peer(),
            "zevan__call_tool",
            Some(json!({ "tool": "alpha-big__alpha_op_09", "arguments": {} })),
        )
        .await;
        assert_eq!(out, "called:alpha_op_09");
    }
    h.gw.state.store.flush_call_audit().unwrap();

    // Switch to beta and back to alpha: existing session must preserve byte-identical Tier 0 prefix.
    let _ = call_tool_text(
        cli.peer(),
        "zevan__use_project",
        Some(json!({ "project": "beta" })),
    )
    .await;
    let desc_beta = get_use_project_desc(cli.peer().list_all_tools().await.unwrap());
    assert_eq!(
        desc_beta, desc_0,
        "zevan__use_project description must remain byte-identical across project switch"
    );

    let _ = call_tool_text(
        cli.peer(),
        "zevan__use_project",
        Some(json!({ "project": "alpha" })),
    )
    .await;
    let desc_alpha = get_use_project_desc(cli.peer().list_all_tools().await.unwrap());
    assert_eq!(desc_alpha, desc_0);

    // Confirm the frequency drift is real: a brand new session DOES rank `alpha_op_09` into top-6.
    let mut fresh_cli = connect_agent(&h.gateway_url(None), &h.entry_token, "codex")
        .await
        .unwrap();
    let desc_fresh = get_use_project_desc(fresh_cli.peer().list_all_tools().await.unwrap());
    assert!(
        desc_fresh.contains("alpha_op_09"),
        "fresh session should reflect updated call frequency: {desc_fresh}"
    );
    assert_ne!(desc_fresh, desc_0);

    let _ = fresh_cli.close().await;
    let _ = cli.close().await;
    h.shutdown().await;
}
