//! Integration tests for auth guards, CSP and body limits, structured errors, secret protection, and release guards.

use std::{fs, path::Path, sync::Arc, time::Duration};

use reqwest::StatusCode;
use rmcp::model::CallToolRequestParams;
use serde_json::{Value, json};
use zevan_core::{
    AgentVisibilityRules, AppConfig, DataPaths, EntryToken, GatewayStartOptions, GlobalManifest,
    ProjectManifest, ShareScope, ToolFilterRules, TransportKind, UpstreamDef, start_gateway,
    start_gateway_with_options,
};

use crate::harness::{
    self, TestGatewayHarness as GatewayHarness, connect_agent, start_counting_http_upstream,
    start_mock_http_upstream, with_selected,
};

#[tokio::test]
async fn token_color_overview_clients_and_sse_events_verification() {
    use futures::StreamExt;

    let http_up_addr = start_mock_http_upstream().await;

    let temp_dir = tempfile::tempdir().unwrap();
    let data_dir = temp_dir.path().join("data");
    let paths = DataPaths::from_root(data_dir.clone());
    paths.ensure_dirs().unwrap();

    let admin_token = "zv_adm_orbit_secret_123456";
    let default_entry_token = "zv_ent_default_token_3a8c";

    let mut cfg = AppConfig::generate_default();
    cfg.listen = "127.0.0.1:0".into();
    cfg.admin_token = admin_token.into();
    cfg.entry_tokens = vec![EntryToken {
        name: "default".into(),
        token: default_entry_token.into(),
        agent: None,
        client_kind: None,
        color: None,
    }];
    fs::write(&paths.config_file, serde_json::to_vec_pretty(&cfg).unwrap()).unwrap();

    let mut global_manifest = GlobalManifest::default();
    global_manifest.upstreams.insert(
        "glob-http".into(),
        UpstreamDef {
            title: Some("Global HTTP".into()),
            transport: TransportKind::Http,
            url: Some(format!("http://{http_up_addr}/mcp")),
            share: Some(ShareScope::Global),
            tools: ToolFilterRules {
                allow: vec![],
                deny: vec!["hidden_*".into()],
            },
            startup_timeout_sec: Some(15),
            ..Default::default()
        },
    );
    fs::write(
        &paths.global_file,
        serde_json::to_vec_pretty(&global_manifest).unwrap(),
    )
    .unwrap();

    let gw = start_gateway(Some(data_dir)).await.expect("start gateway");
    let base = format!("http://{}", gw.listen_addr);
    let http_client = reqwest::Client::new();

    // Probe upstream so its tools can be invoked
    let probe: Value = http_client
        .post(format!("{base}/api/v1/upstreams/test"))
        .bearer_auth(admin_token)
        .json(&json!({ "scope": "global", "name": "glob-http" }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(probe["ok"], true);

    // Verify GET /api/v1/tokens fills default badge colors and redacted suffixes
    let tokens_before: Value = http_client
        .get(format!("{base}/api/v1/tokens"))
        .bearer_auth(admin_token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let entries_before = tokens_before["entryTokens"].as_array().unwrap();
    assert_eq!(entries_before.len(), 1);
    assert_eq!(entries_before[0]["color"], "#2ead94");
    assert_eq!(entries_before[0]["suffix"], "···3a8c");

    // Create named token and verify PATCH updates color without rotating the secret
    let created: Value = http_client
        .post(format!("{base}/api/v1/tokens/entry"))
        .bearer_auth(admin_token)
        .json(&json!({ "name": "zcode", "clientKind": "zcode" }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(created["ok"], true);
    assert_eq!(created["item"]["color"], "#3226b5");
    assert_eq!(created["item"]["clientKind"], "zcode");
    let zcode_token = created["item"]["token"].as_str().unwrap().to_string();

    let created_custom: Value = http_client
        .post(format!("{base}/api/v1/tokens/entry"))
        .bearer_auth(admin_token)
        .json(&json!({ "name": "CustomBot" }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(created_custom["ok"], true);
    assert!(created_custom["item"]["clientKind"].is_null());

    // Legacy named badge colors return 400
    let named_color_resp = http_client
        .patch(format!("{base}/api/v1/tokens/entry/zcode"))
        .bearer_auth(admin_token)
        .json(&json!({ "color": "amber" }))
        .send()
        .await
        .unwrap();
    assert_eq!(named_color_resp.status().as_u16(), 400);

    let patched: Value = http_client
        .patch(format!("{base}/api/v1/tokens/entry/zcode"))
        .bearer_auth(admin_token)
        .json(&json!({ "color": "#D36E09" }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(patched["ok"], true);
    assert_eq!(patched["item"]["color"], "#d36e09");
    assert_eq!(patched["item"]["clientKind"], "zcode");

    // Confirm token secret was not rotated while color and clientKind persisted
    let tokens_after: Value = http_client
        .get(format!("{base}/api/v1/tokens"))
        .bearer_auth(admin_token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let zcode_entry = tokens_after["entryTokens"]
        .as_array()
        .unwrap()
        .iter()
        .find(|t| t["name"] == "zcode")
        .unwrap();
    assert_eq!(zcode_entry["token"], zcode_token);
    assert_eq!(zcode_entry["color"], "#d36e09");
    assert_eq!(zcode_entry["clientKind"], "zcode");
    let custom_entry = tokens_after["entryTokens"]
        .as_array()
        .unwrap()
        .iter()
        .find(|t| t["name"] == "CustomBot")
        .unwrap();
    assert!(custom_entry["clientKind"].is_null());

    // Verify /api/v1/events auth: entry token gets 401, admin token gets 200
    let sse_unauth = http_client
        .get(format!("{base}/api/v1/events"))
        .bearer_auth(&zcode_token)
        .send()
        .await
        .unwrap();
    assert_eq!(sse_unauth.status().as_u16(), 401);

    let sse_resp = http_client
        .get(format!("{base}/api/v1/events"))
        .bearer_auth(admin_token)
        .send()
        .await
        .unwrap();
    assert_eq!(sse_resp.status().as_u16(), 200);
    let content_type = sse_resp
        .headers()
        .get("content-type")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    assert!(
        content_type.contains("text/event-stream"),
        "expected text/event-stream, got {content_type}"
    );

    // Collect SSE event frames in the background
    let collected = Arc::new(tokio::sync::Mutex::new(Vec::<Value>::new()));
    let collected_bg = collected.clone();
    let sse_reader = tokio::spawn(async move {
        let mut stream = sse_resp.bytes_stream();
        let mut buf = String::new();
        while let Some(chunk) = stream.next().await {
            let Ok(bytes) = chunk else { break };
            buf.push_str(&String::from_utf8_lossy(&bytes));
            while let Some(pos) = buf.find("\n\n") {
                let frame = buf[..pos].to_string();
                buf = buf[pos + 2..].to_string();
                for line in frame.lines() {
                    if let Some(payload) = line.strip_prefix("data:")
                        && let Ok(val) = serde_json::from_str::<Value>(payload.trim())
                    {
                        collected_bg.lock().await.push(val);
                    }
                }
            }
        }
    });

    // Wait for initial SSE frame then perform connect, normal call, and blocked call
    tokio::time::sleep(Duration::from_millis(80)).await;
    let mut zcode_cli = connect_agent(&format!("{base}/gateway"), &zcode_token, "zcode")
        .await
        .expect("connect zcode");

    let call_res = zcode_cli
        .peer()
        .call_tool(CallToolRequestParams::new("glob-http__ping_global"))
        .await
        .expect("call ping_global");
    assert_eq!(
        call_res.content[0].as_text().unwrap().text,
        "pong:ping_global"
    );

    // Invoking a tool hidden by deny rules emits a call_blocked event
    let blocked_res = zcode_cli
        .peer()
        .call_tool(CallToolRequestParams::new("glob-http__hidden_secret"))
        .await;
    assert!(blocked_res.is_err());

    // Verify /api/v1/overview activeClients, servers, and recentCall
    let ov_online: Value = http_client
        .get(format!("{base}/api/v1/overview"))
        .bearer_auth(admin_token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let active_clients = ov_online["activeClients"].as_array().unwrap();
    let zc = active_clients
        .iter()
        .find(|c| c["name"] == "zcode")
        .expect("zcode must appear in activeClients");
    assert_eq!(zc["online"], true);
    assert_eq!(zc["status"], "online");
    assert_eq!(zc["color"], "#d36e09");
    assert_eq!(zc["clientKind"], "zcode");
    assert!(zc.get("scopeLabel").is_none());
    assert!(zc.get("projectId").is_none());
    assert!(zc.get("accessibleServerIds").is_none());
    assert_eq!(zc["scopes"][0]["scope"], "global");
    assert_eq!(zc["lastTool"], "ping_global");
    assert!(
        zc["accessibleServerKeys"]
            .as_array()
            .unwrap()
            .iter()
            .any(|s| s == "global/glob-http")
    );
    assert_eq!(ov_online["recentCall"]["toolName"], "ping_global");
    assert_eq!(ov_online["recentCall"]["clientKind"], "zcode");
    let custom_idle = active_clients
        .iter()
        .find(|c| c["name"] == "CustomBot")
        .expect("CustomBot must appear as idle client");
    assert_eq!(custom_idle["status"], "idle");
    assert!(custom_idle["clientKind"].is_null());

    // Verify /api/v1/calls includes resolved clientKind
    let calls_after: Value = http_client
        .get(format!("{base}/api/v1/calls?agent=zcode"))
        .bearer_auth(admin_token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(calls_after["items"][0]["clientKind"], "zcode");
    assert!(
        ov_online["servers"]
            .as_array()
            .unwrap()
            .iter()
            .any(|s| s["id"] == "glob-http" && s["toolCount"] == 1)
    );

    // Close session and verify transition to recent plus session_disconnected broadcast
    let _ = zcode_cli.close().await;
    tokio::time::sleep(Duration::from_millis(200)).await;

    let ov_after_close: Value = http_client
        .get(format!("{base}/api/v1/overview"))
        .bearer_auth(admin_token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let zc_after = ov_after_close["activeClients"]
        .as_array()
        .unwrap()
        .iter()
        .find(|c| c["name"] == "zcode")
        .expect("zcode should remain as recent client");
    assert_eq!(zc_after["online"], false);
    assert_eq!(zc_after["status"], "recent");

    sse_reader.abort();
    let events = collected.lock().await;
    let types: Vec<&str> = events
        .iter()
        .filter_map(|v| v.get("type").and_then(Value::as_str))
        .collect();
    assert!(
        types.contains(&"session_connected"),
        "missing session_connected in {types:?}"
    );
    assert!(
        types.contains(&"call_started"),
        "missing call_started in {types:?}"
    );
    assert!(
        types.contains(&"call_finished"),
        "missing call_finished in {types:?}"
    );
    assert!(
        types.contains(&"call_blocked"),
        "missing call_blocked in {types:?}"
    );
    assert!(
        types.contains(&"session_disconnected"),
        "missing session_disconnected in {types:?}"
    );

    gw.shutdown().await;
}

// ==================== Blocked calls, built-in meta-tools, and client visibility priority ====================

/// Verifies client visibility priority, built-in meta-tool logging, and blocked-call audit isolation.
#[tokio::test]
async fn blocked_calls_builtin_meta_tools_and_client_visibility_priority_e2e() {
    let temp_dir = tempfile::tempdir().unwrap();
    let data_dir = temp_dir.path().join("data");
    let paths = DataPaths::from_root(data_dir.clone());
    paths.ensure_dirs().unwrap();

    let (up_addr, _) = start_counting_http_upstream("run_action").await;
    let admin_token = "zv_adm_v020_test_888888";
    let claude_desk_token = "zv_ent_claude_desk_111111";
    let cursor_token = "zv_ent_cursor_222222";

    let mut cfg = AppConfig::generate_default();
    cfg.listen = "127.0.0.1:0".into();
    cfg.admin_token = admin_token.into();
    cfg.entry_tokens = vec![
        EntryToken {
            name: "Claude Code Desktop".into(),
            token: claude_desk_token.into(),
            agent: None,
            client_kind: Some("claude-code".into()),
            color: Some("#2ead94".into()),
        },
        EntryToken {
            name: "Cursor".into(),
            token: cursor_token.into(),
            agent: None,
            client_kind: Some("cursor".into()),
            color: Some("#3226b5".into()),
        },
    ];
    fs::write(&paths.config_file, serde_json::to_vec_pretty(&cfg).unwrap()).unwrap();

    let mut global_manifest = GlobalManifest::default();
    global_manifest.upstreams.insert(
        "cc-only".into(),
        UpstreamDef {
            title: Some("Claude Only".into()),
            transport: TransportKind::Http,
            url: Some(format!("http://{up_addr}/mcp")),
            share: Some(ShareScope::Global),
            agents: AgentVisibilityRules {
                only: vec!["claude-code".into()],
            },
            startup_timeout_sec: Some(15),
            ..Default::default()
        },
    );
    let proj_root = temp_dir.path().join("proj-alpha");
    fs::create_dir_all(&proj_root).unwrap();
    global_manifest.upstreams.insert(
        "proj-up".into(),
        with_selected(
            UpstreamDef {
                transport: TransportKind::Http,
                url: Some(format!("http://{up_addr}/mcp")),
                share: Some(ShareScope::Project),
                startup_timeout_sec: Some(15),
                ..Default::default()
            },
            &["AlphaMix"],
        ),
    );
    fs::write(
        &paths.global_file,
        serde_json::to_vec_pretty(&global_manifest).unwrap(),
    )
    .unwrap();
    let proj_manifest = ProjectManifest {
        root: proj_root.to_string_lossy().replace('\\', "/"),
        ..Default::default()
    };
    fs::write(
        paths.project_file("AlphaMix"),
        serde_json::to_vec_pretty(&proj_manifest).unwrap(),
    )
    .unwrap();

    let gw = start_gateway_with_options(
        Some(data_dir),
        GatewayStartOptions {
            startup_probe: true,
            ..Default::default()
        },
    )
    .await
    .expect("start gateway");
    let base = format!("http://{}", gw.listen_addr);
    let http_client = reqwest::Client::new();

    for (sc, nm) in [("global", "cc-only"), ("AlphaMix", "proj-up")] {
        let _: Value = http_client
            .post(format!("{base}/api/v1/upstreams/test"))
            .bearer_auth(admin_token)
            .json(&json!({ "scope": sc, "name": nm }))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
    }

    // Verify client visibility allow/block enforcement and audit persistence
    let mut claude_cli = connect_agent(&format!("{base}/gateway"), claude_desk_token, "other-mcp")
        .await
        .unwrap();
    let claude_tools = claude_cli.peer().list_all_tools().await.unwrap();
    assert!(
        claude_tools
            .iter()
            .any(|t| t.name.as_ref() == "cc-only__run_action")
    );

    let mut cursor_cli = connect_agent(&format!("{base}/gateway"), cursor_token, "cursor")
        .await
        .unwrap();
    let cursor_tools = cursor_cli.peer().list_all_tools().await.unwrap();
    assert!(
        !cursor_tools
            .iter()
            .any(|t| t.name.as_ref() == "cc-only__run_action")
    );

    let mut blocked_req = CallToolRequestParams::new("cc-only__run_action");
    blocked_req.arguments = Some(serde_json::Map::from_iter([(
        "apiKey".into(),
        json!("top-secret-key"),
    )]));
    assert!(cursor_cli.peer().call_tool(blocked_req).await.is_err());

    // Verify built-in meta-tool logging and passthrough deduplication
    let mut use_ok = CallToolRequestParams::new("zevan__use_project");
    use_ok.arguments = Some(serde_json::Map::from_iter([(
        "project".into(),
        json!("alphamix"),
    )]));
    let use_ok_res = claude_cli.peer().call_tool(use_ok).await.unwrap();
    assert_ne!(use_ok_res.is_error, Some(true));

    let mut call_pass = CallToolRequestParams::new("zevan__call_tool");
    call_pass.arguments = Some(serde_json::Map::from_iter([
        ("tool".into(), json!("proj-up__run_action")),
        ("arguments".into(), json!({})),
    ]));
    let call_pass_res = claude_cli.peer().call_tool(call_pass).await.unwrap();
    assert_ne!(call_pass_res.is_error, Some(true));

    let mut call_recursive = CallToolRequestParams::new("zevan__call_tool");
    call_recursive.arguments = Some(serde_json::Map::from_iter([(
        "tool".into(),
        json!("zevan__use_project"),
    )]));
    let rec_res = claude_cli.peer().call_tool(call_recursive).await.unwrap();
    assert_eq!(rec_res.is_error, Some(true));

    let mut call_missing = CallToolRequestParams::new("zevan__call_tool");
    call_missing.arguments = Some(serde_json::Map::new());
    let miss_res = claude_cli.peer().call_tool(call_missing).await.unwrap();
    assert_eq!(miss_res.is_error, Some(true));

    let mut use_bad = CallToolRequestParams::new("zevan__use_project");
    use_bad.arguments = Some(serde_json::Map::from_iter([(
        "project".into(),
        json!("ghost-proj"),
    )]));
    let bad_res = claude_cli.peer().call_tool(use_bad).await.unwrap();
    assert_eq!(bad_res.is_error, Some(true));

    // Verify stateless call to an unregistered project is blocked
    let _ = http_client
        .post(format!("{base}/gateway?project=unreg-proj"))
        .bearer_auth(cursor_token)
        .header("Accept", "application/json, text/event-stream")
        .header("MCP-Protocol-Version", "2026-07-28")
        .header("Mcp-Method", "tools/call")
        .header("Mcp-Name", "any_tool")
        .json(&json!({
            "jsonrpc": "2.0",
            "id": 9,
            "method": "tools/call",
            "params": {
                "name": "any_tool",
                "arguments": {},
                "_meta": {
                    "io.modelcontextprotocol/protocolVersion": "2026-07-28",
                    "io.modelcontextprotocol/clientInfo": { "name": "cursor", "version": "1.0.0" },
                    "io.modelcontextprotocol/clientCapabilities": {}
                }
            }
        }))
        .send()
        .await
        .unwrap();

    // Verify blocked call filtering, payload redaction, and metric isolation
    let blocked_list: Value = http_client
        .get(format!("{base}/api/v1/calls?status=blocked"))
        .bearer_auth(admin_token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let blocked_items = blocked_list["items"].as_array().unwrap();
    assert_eq!(blocked_items.len(), 3);
    let vis_blocked = blocked_items
        .iter()
        .find(|i| i["upstream"] == "cc-only")
        .expect("cc-only blocked item");
    let vis_detail: Value = http_client
        .get(format!("{base}/api/v1/calls/{}", vis_blocked["id"]))
        .bearer_auth(admin_token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(
        vis_detail["requestJson"]
            .as_str()
            .unwrap()
            .contains("[REDACTED]")
    );

    let builtin_list: Value = http_client
        .get(format!("{base}/api/v1/calls?upstream=zevan"))
        .bearer_auth(admin_token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(builtin_list["items"].as_array().unwrap().len(), 4);

    let overview: Value = http_client
        .get(format!("{base}/api/v1/overview"))
        .bearer_auth(admin_token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(overview["callsToday"]["total"], 1);
    assert_eq!(overview["callsToday"]["failed"], 0);
    let cc_srv = overview["servers"]
        .as_array()
        .unwrap()
        .iter()
        .find(|s| s["scopedId"] == "global/cc-only")
        .unwrap();
    assert!(cc_srv["lastTool"].is_null());
    let alpha_proj = overview["projects"]
        .as_array()
        .unwrap()
        .iter()
        .find(|p| p["id"] == "AlphaMix")
        .unwrap();
    assert_eq!(alpha_proj["name"], "AlphaMix");

    let _ = claude_cli.close().await;
    let _ = cursor_cli.close().await;
    gw.shutdown().await;
}

/// Verifies fresh initialization creates no entry tokens and allows deleting the last entry token.
#[tokio::test]
async fn default_init_has_no_entry_tokens_and_allows_deleting_last_token() {
    let temp_dir = tempfile::tempdir().unwrap();
    let paths = DataPaths::from_root(temp_dir.path().to_path_buf());
    let snap = zevan_core::ConfigSnapshot::load_or_init(&paths).unwrap();
    assert!(snap.config.data.entry_tokens.is_empty());

    let mut cfg = snap.config.data.clone();
    cfg.listen = "127.0.0.1:0".into();
    let admin_token = cfg.admin_token.expose().to_string();
    zevan_core::save_versioned_json(
        &paths.config_file,
        &paths.backups_dir,
        "config",
        Some(&snap.config.revision),
        &cfg,
    )
    .unwrap();

    let gw = start_gateway_with_options(
        Some(temp_dir.path().to_path_buf()),
        GatewayStartOptions {
            startup_probe: false,
            offline_recheck: false,
            ..GatewayStartOptions::default()
        },
    )
    .await
    .unwrap();
    let base = format!("http://127.0.0.1:{}", gw.listen_addr.port());
    let http_client = reqwest::Client::new();

    // Verify initial token list and overview token count are empty
    let init_tokens: Value = http_client
        .get(format!("{base}/api/v1/tokens"))
        .bearer_auth(&admin_token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(init_tokens["entryTokens"].as_array().unwrap().is_empty());

    let init_overview: Value = http_client
        .get(format!("{base}/api/v1/overview"))
        .bearer_auth(&admin_token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(init_overview["entryTokenCount"], 0);

    // With zero entry tokens, missing, forged, and admin tokens on /gateway all return 401
    let init_no_tok = http_client
        .post(format!("{base}/gateway"))
        .json(&json!({"jsonrpc":"2.0","id":1,"method":"ping"}))
        .send()
        .await
        .unwrap();
    assert_eq!(init_no_tok.status().as_u16(), 401);

    let init_forged_tok = http_client
        .post(format!("{base}/gateway"))
        .bearer_auth("zv_ent_forged_00001")
        .json(&json!({"jsonrpc":"2.0","id":1,"method":"ping"}))
        .send()
        .await
        .unwrap();
    assert_eq!(init_forged_tok.status().as_u16(), 401);

    let init_admin_tok = http_client
        .post(format!("{base}/gateway"))
        .bearer_auth(&admin_token)
        .json(&json!({"jsonrpc":"2.0","id":1,"method":"ping"}))
        .send()
        .await
        .unwrap();
    assert_eq!(init_admin_tok.status().as_u16(), 401);

    // Create a single entry token then delete the last remaining token
    let created: Value = http_client
        .post(format!("{base}/api/v1/tokens/entry"))
        .bearer_auth(&admin_token)
        .json(&json!({
            "name": "Cursor",
            "clientKind": "cursor",
            "revision": init_tokens["revision"],
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(created["ok"], true);
    let rev_after_create = created["revision"].as_str().unwrap();
    let created_token = created["item"]["token"].as_str().unwrap().to_string();

    let del_resp = http_client
        .delete(format!(
            "{base}/api/v1/tokens/entry/Cursor?revision={rev_after_create}"
        ))
        .bearer_auth(&admin_token)
        .send()
        .await
        .unwrap();
    assert_eq!(del_resp.status().as_u16(), 200);
    let del_body: Value = del_resp.json().await.unwrap();
    assert_eq!(del_body["ok"], true);

    let after_delete: Value = http_client
        .get(format!("{base}/api/v1/tokens"))
        .bearer_auth(&admin_token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(after_delete["entryTokens"].as_array().unwrap().is_empty());

    // After deleting the last entry token, missing, deleted, and admin tokens on /gateway all return 401
    let del_no_tok = http_client
        .post(format!("{base}/gateway"))
        .json(&json!({"jsonrpc":"2.0","id":1,"method":"ping"}))
        .send()
        .await
        .unwrap();
    assert_eq!(del_no_tok.status().as_u16(), 401);

    let del_old_tok = http_client
        .post(format!("{base}/gateway"))
        .bearer_auth(&created_token)
        .json(&json!({"jsonrpc":"2.0","id":1,"method":"ping"}))
        .send()
        .await
        .unwrap();
    assert_eq!(del_old_tok.status().as_u16(), 401);

    let del_admin_tok = http_client
        .post(format!("{base}/gateway"))
        .bearer_auth(&admin_token)
        .json(&json!({"jsonrpc":"2.0","id":1,"method":"ping"}))
        .send()
        .await
        .unwrap();
    assert_eq!(del_admin_tok.status().as_u16(), 401);

    gw.shutdown().await;
}

/// Verifies UI CSP/security headers, external theme-boot.js without inline scripts, and 16 MiB backup body limit.
#[tokio::test]
async fn d2_ui_csp_headers_external_theme_boot_and_backup_body_limit() {
    let h = harness::TestGatewayHarness::start(GlobalManifest::default(), vec![]).await;

    // Verify headers on embedded static assets (/ui/.gitkeep exists even without building ui/dist)
    let expected_csp = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: https://github.com https://avatars.githubusercontent.com; font-src 'self' data:; connect-src 'self' ipc: http://ipc.localhost; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'";
    let gitkeep_resp = h
        .http
        .get(format!("{}/ui/.gitkeep", h.base_url))
        .send()
        .await
        .unwrap();
    assert_eq!(gitkeep_resp.status(), reqwest::StatusCode::OK);
    assert_eq!(
        gitkeep_resp
            .headers()
            .get("content-security-policy")
            .and_then(|v| v.to_str().ok()),
        Some(expected_csp)
    );
    assert_eq!(
        gitkeep_resp
            .headers()
            .get("referrer-policy")
            .and_then(|v| v.to_str().ok()),
        Some("no-referrer")
    );
    assert_eq!(
        gitkeep_resp
            .headers()
            .get("x-content-type-options")
            .and_then(|v| v.to_str().ok()),
        Some("nosniff")
    );

    // Verify source HTML template and external boot script contain no inline scripts
    let index_src = include_str!("../../../../ui/index.html");
    assert!(
        index_src.contains(r#"<script src="/ui/theme-boot.js"></script>"#),
        "ui/index.html must load external /ui/theme-boot.js"
    );
    assert!(
        !index_src.contains("<script>"),
        "ui/index.html must not contain inline <script> blocks"
    );
    let theme_boot_src = include_str!("../../../../ui/public/theme-boot.js");
    assert!(theme_boot_src.contains("zevan_theme_mode"));

    // When ui/dist is built, also verify live HTTP responses for /ui/ and /ui/theme-boot.js
    let ui_resp = h
        .http
        .get(format!("{}/ui/", h.base_url))
        .send()
        .await
        .unwrap();
    assert_eq!(
        ui_resp
            .headers()
            .get("content-security-policy")
            .and_then(|v| v.to_str().ok()),
        Some(expected_csp)
    );
    if ui_resp.status() == reqwest::StatusCode::OK {
        let html = ui_resp.text().await.unwrap();
        assert!(
            html.contains(r#"<script src="/ui/theme-boot.js"></script>"#),
            "embedded index.html must load external /ui/theme-boot.js"
        );
        assert!(
            !html.contains("<script>"),
            "embedded index.html must not contain inline <script> blocks"
        );

        let boot_resp = h
            .http
            .get(format!("{}/ui/theme-boot.js", h.base_url))
            .send()
            .await
            .unwrap();
        assert_eq!(boot_resp.status(), reqwest::StatusCode::OK);
        let boot_js = boot_resp.text().await.unwrap();
        assert!(boot_js.contains("zevan_theme_mode"));
    }

    // Standard admin endpoints keep the 2 MiB body limit
    let oversize = "a".repeat(2 * 1024 * 1024 + 1024);
    let normal_payload = format!(r#"{{"id":"oversize","note":"{oversize}"}}"#);
    let normal_stream = tokio_stream::iter(
        normal_payload
            .into_bytes()
            .chunks(64 * 1024)
            .map(|chunk| Ok::<Vec<u8>, std::io::Error>(chunk.to_vec()))
            .collect::<Vec<_>>(),
    );
    let normal_resp = h
        .http
        .post(format!("{}/api/v1/projects", h.base_url))
        .bearer_auth(&h.admin_token)
        .header("content-type", "application/json")
        .body(reqwest::Body::wrap_stream(normal_stream))
        .send()
        .await
        .unwrap();
    assert_eq!(
        normal_resp.status(),
        reqwest::StatusCode::PAYLOAD_TOO_LARGE,
        "ordinary admin routes must reject >2 MiB body"
    );

    // Backup preview endpoint relaxes limit to 16 MiB so a 3 MiB payload does not return 413
    let backup_oversize = "a".repeat(3 * 1024 * 1024);
    let backup_body = serde_json::to_vec(&json!({
        "bundle": {
            "schemaVersion": 1,
            "exportedAt": "2026-12-05T00:00:00Z",
            "redacted": true,
            "global": { "upstreams": {} },
            "projects": {
                "big-proj": {
                    "root": "",
                    "note": backup_oversize,
                    "upstreams": {}
                }
            }
        }
    }))
    .unwrap();
    let backup_resp = h
        .http
        .post(format!("{}/api/v1/backup/preview", h.base_url))
        .bearer_auth(&h.admin_token)
        .header("content-type", "application/json")
        .body(backup_body)
        .send()
        .await
        .unwrap();
    assert_ne!(
        backup_resp.status(),
        reqwest::StatusCode::PAYLOAD_TOO_LARGE,
        "backup/preview must accept 3 MiB payload"
    );

    h.shutdown().await;
}

/// Verifies HTTP guard rejection bursts aggregate by normalized key and flush cleanly on shutdown.
#[tokio::test]
async fn d3_http_rejected_burst_aggregates_and_flushes_on_shutdown() {
    let h = harness::TestGatewayHarness::start(GlobalManifest::default(), vec![]).await;
    let db_path = h.gw.state.paths.db_file.clone();

    // Trigger 60 cross-origin rejections across distinct paths and 40 invalid entry token rejections
    for i in 0..60usize {
        let resp = h
            .http
            .get(format!("{}/health", h.base_url))
            .header(
                "origin",
                format!("https://evil-burst.example:8443/p/{i}?k={i}"),
            )
            .send()
            .await
            .unwrap();
        assert_eq!(resp.status(), reqwest::StatusCode::FORBIDDEN);
    }
    for _ in 0..40usize {
        let resp = h
            .http
            .post(format!("{}/gateway", h.base_url))
            .bearer_auth("zv_invalid_token_00000000")
            .send()
            .await
            .unwrap();
        assert_eq!(resp.status(), reqwest::StatusCode::UNAUTHORIZED);
    }

    // Before shutdown, rejections stay aggregated in memory rather than flushing 100 individual rows
    assert!(h.gw.state.store.pending_rejected_key_count() <= 2);
    let _keep_dir = h._temp_dir;
    h.gw.shutdown().await;

    // After shutdown, verify all aggregated counts flushed into SQLite across just 2 rows
    let verify = zevan_core::ZevanStore::open(&db_path).unwrap();
    let origin_summary = verify
        .list_rejected_summary(Some("origin_or_host"))
        .unwrap();
    assert_eq!(origin_summary.len(), 1);
    assert_eq!(origin_summary[0].detail, "https://evil-burst.example");
    assert_eq!(origin_summary[0].count, 60);

    let token_summary = verify.list_rejected_summary(Some("entry_token")).unwrap();
    assert_eq!(token_summary.len(), 1);
    assert_eq!(token_summary[0].count, 40);
    drop(verify);
    drop(_keep_dir);
}

/// Verifies X-Zevan-Request-Id headers, structured error bodies, and SSE resync_required on lag.
#[tokio::test]
async fn t08_structured_error_request_id_and_sse_resync_required() {
    let dir = tempfile::tempdir().unwrap();
    let paths = DataPaths::from_root(dir.path().to_path_buf());
    let init_snap = zevan_core::ConfigSnapshot::load_or_init(&paths).unwrap();
    let mut cfg = init_snap.config.data.clone();
    cfg.listen = "127.0.0.1:0".into();
    let admin_token = cfg.admin_token.expose().to_string();
    zevan_core::save_versioned_json(
        &paths.config_file,
        &paths.backups_dir,
        "config",
        Some(&init_snap.config.revision),
        &cfg,
    )
    .unwrap();

    let gw = start_gateway_with_options(
        Some(dir.path().to_path_buf()),
        GatewayStartOptions {
            startup_probe: false,
            offline_recheck: false,
            ..GatewayStartOptions::default()
        },
    )
    .await
    .unwrap();
    let base_url = format!("http://127.0.0.1:{}", gw.listen_addr.port());
    let http = reqwest::Client::new();

    // 1. Successful responses include X-Zevan-Request-Id
    let ok_resp = http.get(format!("{base_url}/health")).send().await.unwrap();
    assert_eq!(ok_resp.status(), reqwest::StatusCode::OK);
    let ok_req_id = ok_resp
        .headers()
        .get("x-zevan-request-id")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_string();
    assert!(!ok_req_id.is_empty());

    // 2. 404 responses return code=NOT_FOUND, error text, and matching requestId
    let nf_resp = http
        .get(format!("{base_url}/api/v1/projects/nonexistent-t08"))
        .bearer_auth(&admin_token)
        .send()
        .await
        .unwrap();
    assert_eq!(nf_resp.status(), reqwest::StatusCode::NOT_FOUND);
    let nf_hdr_id = nf_resp
        .headers()
        .get("x-zevan-request-id")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_string();
    let nf_body: Value = nf_resp.json().await.unwrap();
    assert_eq!(nf_body["code"], json!("NOT_FOUND"));
    assert_eq!(nf_body["requestId"], json!(nf_hdr_id));
    assert!(nf_body["error"].as_str().is_some_and(|s| !s.is_empty()));

    // 3. 401 and 403 guard errors also return structured bodies with matching requestId
    let unauth_resp = http
        .get(format!("{base_url}/api/v1/overview"))
        .send()
        .await
        .unwrap();
    assert_eq!(unauth_resp.status(), reqwest::StatusCode::UNAUTHORIZED);
    let unauth_hdr_id = unauth_resp
        .headers()
        .get("x-zevan-request-id")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_string();
    let unauth_body: Value = unauth_resp.json().await.unwrap();
    assert_eq!(unauth_body["code"], json!("UNAUTHORIZED"));
    assert_eq!(unauth_body["requestId"], json!(unauth_hdr_id));

    let forb_resp = http
        .get(format!("{base_url}/health"))
        .header("Origin", "http://evil.example.com")
        .send()
        .await
        .unwrap();
    assert_eq!(forb_resp.status(), reqwest::StatusCode::FORBIDDEN);
    let forb_hdr_id = forb_resp
        .headers()
        .get("x-zevan-request-id")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_string();
    let forb_body: Value = forb_resp.json().await.unwrap();
    assert_eq!(forb_body["code"], json!("FORBIDDEN"));
    assert_eq!(forb_body["requestId"], json!(forb_hdr_id));

    // 4. Slow SSE consumer exceeding broadcast capacity (>256) receives resync_required
    let mut sse_resp = http
        .get(format!("{base_url}/api/v1/events"))
        .bearer_auth(&admin_token)
        .send()
        .await
        .unwrap();
    assert_eq!(sse_resp.status(), reqwest::StatusCode::OK);
    // Consume initial connected comment frame first to ensure subscription is active
    let first_chunk = tokio::time::timeout(Duration::from_secs(3), sse_resp.chunk())
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    assert!(String::from_utf8_lossy(&first_chunk).contains("connected"));

    // Emit more events than the 256 broadcast buffer capacity to trigger Lagged
    for i in 0..320u64 {
        gw.state
            .emit_event(zevan_core::GatewayEvent::UpstreamWaking {
                scope: "global".into(),
                name: format!("burst-{i}"),
                ts: i as i64,
            });
    }

    let mut collected = String::new();
    let mut saw_resync = false;
    let deadline = tokio::time::Instant::now() + Duration::from_secs(3);
    while tokio::time::Instant::now() < deadline {
        match tokio::time::timeout(Duration::from_millis(500), sse_resp.chunk()).await {
            Ok(Ok(Some(bytes))) => {
                collected.push_str(&String::from_utf8_lossy(&bytes));
                if collected.contains("\"type\":\"resync_required\"")
                    && collected.contains("\"skipped\":")
                {
                    saw_resync = true;
                    break;
                }
            }
            _ => break,
        }
    }
    assert!(
        saw_resync,
        "SSE stream must emit resync_required on broadcast lag, got: {}",
        &collected[..collected.len().min(600)]
    );

    gw.shutdown().await;
}

#[tokio::test]
async fn wave4a_p0_05_p1_17_preflight_slug_validation_and_env_secret_preservation() {
    let h = GatewayHarness::start(GlobalManifest::default(), vec![]).await;

    // Path traversal upstream names return 400
    let (st_traversal, _) = h
        .admin_json(
            reqwest::Method::POST,
            "/upstreams/managed/preflight",
            Some(json!({
                "scope": "global",
                "name": "../../etc",
                "definition": {
                    "transport": "http",
                    "url": "http://127.0.0.1:19901/mcp",
                    "managed": {
                        "enabled": true,
                        "runtime": "binary",
                        "command": "node"
                    }
                }
            })),
        )
        .await;
    assert_eq!(st_traversal, StatusCode::BAD_REQUEST);

    // Reserved service name zevan is rejected in both preflight and create
    let (st_zevan, _) = h
        .admin_json(
            reqwest::Method::POST,
            "/upstreams/managed/preflight",
            Some(json!({
                "scope": "global",
                "name": "zevan",
                "definition": {
                    "transport": "http",
                    "url": "http://127.0.0.1:19902/mcp",
                    "managed": {
                        "enabled": true,
                        "runtime": "binary",
                        "command": "node"
                    }
                }
            })),
        )
        .await;
    assert_eq!(st_zevan, StatusCode::BAD_REQUEST);

    // Preflight preserves ${env:...} and ${VAR} literals without echoing host environment values
    let host_secret_val = std::env::var("CARGO_MANIFEST_DIR").unwrap();
    assert!(!host_secret_val.is_empty());

    let (st_ok, body) = h
        .admin_json(
            reqwest::Method::POST,
            "/upstreams/managed/preflight",
            Some(json!({
                "scope": "global",
                "name": "",
                "definition": {
                    "transport": "http",
                    "url": "http://127.0.0.1:19903/mcp",
                    "managed": {
                        "enabled": true,
                        "runtime": "binary",
                        "command": "node",
                        "args": [
                            "--custom-opt=${env:CARGO_MANIFEST_DIR}",
                            "--data=${serviceDataDir}"
                        ],
                        "env": {
                            "APP_CTX": "${env:CARGO_MANIFEST_DIR}"
                        }
                    }
                }
            })),
        )
        .await;
    assert_eq!(
        st_ok,
        StatusCode::OK,
        "empty name must fallback to preview: {body}"
    );
    let preview = body["commandPreview"].as_str().unwrap_or("");
    let resolved_args_str = body["resolvedArgs"].to_string();
    assert!(
        !preview.contains(&host_secret_val),
        "commandPreview leaked host env value: {preview}"
    );
    assert!(
        !resolved_args_str.contains(&host_secret_val),
        "resolvedArgs leaked host env value: {resolved_args_str}"
    );
    assert!(
        resolved_args_str.contains("${env:CARGO_MANIFEST_DIR}"),
        "preflight must keep env placeholder literal: {resolved_args_str}"
    );

    h.shutdown().await;
}

// ==================== Release workflow prerelease and CHANGELOG guard ====================

#[test]
fn wave4a_p0_10_release_workflow_prerelease_and_changelog_guard() {
    let manifest_dir = Path::new(env!("CARGO_MANIFEST_DIR"));
    let repo_root = manifest_dir.parent().unwrap().parent().unwrap();

    let release_yml = fs::read_to_string(repo_root.join(".github/workflows/release.yml")).unwrap();
    assert!(
        release_yml.contains("is_prerelease"),
        "release.yml must compute is_prerelease output in prepare job"
    );
    assert!(
        release_yml.contains("--prerelease") && release_yml.contains("--latest=false"),
        "release.yml must pass --prerelease and --latest=false for pre-release tags"
    );
    assert!(
        release_yml.contains("CHANGELOG.md"),
        "release.yml must validate CHANGELOG.md section"
    );

    let changelog = fs::read_to_string(repo_root.join("CHANGELOG.md")).unwrap();
    let hdr = format!("## [{}]", env!("CARGO_PKG_VERSION"));
    let mut lines = changelog.lines();
    let ok = |r: &str| r.is_empty() || r.starts_with([' ', '-']);
    let found = lines.any(|l| l.strip_prefix(&hdr).is_some_and(ok));
    assert!(found, "CHANGELOG.md must contain section {hdr}");
    let sec: Vec<&str> = lines.take_while(|l| !l.starts_with("## [")).collect();
    let has = |ts: &[&str]| ts.iter().any(|t| sec.iter().any(|l| l.trim() == *t));
    let en = ["### Added", "### Changed", "### Fixed"];
    let zh = ["### 新增", "### 改进", "### 错误修复"];
    assert!(has(&en), "missing EN subsection in {hdr}");
    assert!(has(&zh), "missing ZH subsection in {hdr}");
    assert!(!changelog.to_ascii_lowercase().contains("reeve"));
}
