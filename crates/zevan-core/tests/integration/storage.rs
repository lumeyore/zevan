//! Integration tests for SQLite call audit, pagination, project rename persistence, backup import, and schema version guards.

use std::{collections::BTreeMap, fs, net::SocketAddr, time::Duration};

use axum::{Json, Router, http::StatusCode, response::IntoResponse, routing::post};
use rmcp::model::CallToolRequestParams;
use serde_json::{Value, json};
use zevan_core::{
    AppConfig, DataPaths, EntryToken, GatewayStartOptions, GlobalManifest, ProjectManifest,
    ShareScope, TransportKind, UpstreamDef, start_gateway, start_gateway_with_options,
};

use crate::harness::{
    bind_ephemeral_listener, connect_agent, connect_recording_agent, start_counting_http_upstream,
    start_mock_http_upstream, test_call_record_base, with_selected,
};

async fn start_mock_payload_http_upstream() -> SocketAddr {
    let (listener, addr) = bind_ephemeral_listener().await;

    let app = Router::new().route(
        "/mcp",
        post(|Json(msg): Json<Value>| async move {
            let method = msg.get("method").and_then(Value::as_str).unwrap_or("");
            let id = msg.get("id").cloned();
            if id.is_none() {
                return StatusCode::ACCEPTED.into_response();
            }
            let body = match method {
                "initialize" => json!({
                    "jsonrpc": "2.0",
                    "id": id,
                    "result": {
                        "protocolVersion": "2025-03-26",
                        "capabilities": { "tools": {} },
                        "serverInfo": { "name": "payload-mock", "version": "1.0.0" }
                    }
                }),
                "tools/list" => json!({
                    "jsonrpc": "2.0",
                    "id": id,
                    "result": {
                        "tools": [
                            {
                                "name": "echo_secret",
                                "description": "Echo normal and secret fields",
                                "inputSchema": { "type": "object" }
                            },
                            {
                                "name": "big_blob",
                                "description": "Return >32KB UTF-8 payload",
                                "inputSchema": { "type": "object" }
                            },
                            {
                                "name": "fail_tool",
                                "description": "Return MCP tool error",
                                "inputSchema": { "type": "object" }
                            }
                        ]
                    }
                }),
                "tools/call" => {
                    let tool_name = msg
                        .pointer("/params/name")
                        .and_then(Value::as_str)
                        .unwrap_or("");
                    match tool_name {
                        "big_blob" => {
                            let big = "汉字载荷🚀".repeat(3500);
                            json!({
                                "jsonrpc": "2.0",
                                "id": id,
                                "result": {
                                    "content": [{ "type": "text", "text": big }],
                                    "isError": false
                                }
                            })
                        }
                        "fail_tool" => json!({
                            "jsonrpc": "2.0",
                            "id": id,
                            "result": {
                                "content": [{ "type": "text", "text": "simulated upstream tool_error" }],
                                "isError": true
                            }
                        }),
                        _ => json!({
                            "jsonrpc": "2.0",
                            "id": id,
                            "result": {
                                "content": [{ "type": "text", "text": "echo-ok" }],
                                "structuredContent": {
                                    "ok": true,
                                    "api_key": "should-be-redacted-in-response"
                                },
                                "isError": false
                            }
                        }),
                    }
                }
                _ => json!({ "jsonrpc": "2.0", "id": id, "result": {} }),
            };
            Json(body).into_response()
        }),
    );

    tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    addr
}

#[tokio::test]
async fn call_logs_filter_and_detail_payload_verification() {
    let up_addr = start_mock_payload_http_upstream().await;

    let temp_dir = tempfile::tempdir().unwrap();
    let data_dir = temp_dir.path().join("data");
    let paths = DataPaths::from_root(data_dir.clone());
    paths.ensure_dirs().unwrap();

    let admin_token = "zv_adm_cdet_secret_123456";
    let zcode_token = "zv_ent_zcode_cdet_123456";
    let claude_token = "zv_ent_claude_cdet_123456";

    let mut cfg = AppConfig::generate_default();
    cfg.listen = "127.0.0.1:0".into();
    cfg.admin_token = admin_token.into();
    cfg.entry_tokens = vec![
        EntryToken {
            name: "ZCode".into(),
            token: zcode_token.into(),
            agent: None,
            client_kind: Some("zcode".into()),
            color: Some("#d36e09".into()),
        },
        EntryToken {
            name: "Claude Code".into(),
            token: claude_token.into(),
            agent: None,
            client_kind: Some("claude-code".into()),
            color: Some("#2ead94".into()),
        },
    ];
    fs::write(&paths.config_file, serde_json::to_vec_pretty(&cfg).unwrap()).unwrap();

    let mut global_manifest = GlobalManifest::default();
    global_manifest.upstreams.insert(
        "memory".into(),
        UpstreamDef {
            title: Some("Memory Mock".into()),
            transport: TransportKind::Http,
            url: Some(format!("http://{up_addr}/mcp")),
            share: Some(ShareScope::Global),
            startup_timeout_sec: Some(15),
            ..Default::default()
        },
    );
    global_manifest.upstreams.insert(
        "memory-demo".into(),
        with_selected(
            UpstreamDef {
                title: Some("Memory Demo".into()),
                transport: TransportKind::Http,
                url: Some(format!("http://{up_addr}/mcp")),
                share: Some(ShareScope::Project),
                startup_timeout_sec: Some(15),
                ..Default::default()
            },
            &["demo-app"],
        ),
    );
    fs::write(
        &paths.global_file,
        serde_json::to_vec_pretty(&global_manifest).unwrap(),
    )
    .unwrap();

    let demo_proj = ProjectManifest {
        name: "Demo Project".into(),
        root: temp_dir.path().to_string_lossy().replace('\\', "/"),
        ..Default::default()
    };
    fs::write(
        paths.project_file("demo-app"),
        serde_json::to_vec_pretty(&demo_proj).unwrap(),
    )
    .unwrap();

    let gw = start_gateway(Some(data_dir)).await.expect("start gateway");
    let base = format!("http://{}", gw.listen_addr);
    let http_client = reqwest::Client::new();

    // Probe global and project upstream catalogs first
    for (scope, name) in [("global", "memory"), ("demo-app", "memory-demo")] {
        let probe: Value = http_client
            .post(format!("{base}/api/v1/upstreams/test"))
            .bearer_auth(admin_token)
            .json(&json!({ "scope": scope, "name": name }))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(probe["ok"], true, "probe {scope}/{name} failed: {probe}");
    }

    // Global ZCode session invokes a tool with sensitive arguments
    let mut zcode_global = connect_agent(&format!("{base}/gateway"), zcode_token, "zcode")
        .await
        .expect("connect zcode global");
    let mut secret_args = serde_json::Map::new();
    secret_args.insert("query".into(), json!("search-docs"));
    secret_args.insert("apiKey".into(), json!("test-secret-placeholder-002"));
    secret_args.insert(
        "auth".into(),
        json!({ "password": "pw123", "access_token": "tok-xyz", "safe": "visible" }),
    );
    let _ = zcode_global
        .peer()
        .call_tool(CallToolRequestParams::new("memory__echo_secret").with_arguments(secret_args))
        .await
        .expect("call echo_secret");

    // Global ZCode session triggers 32 KiB UTF-8 truncation on an oversized response
    let _ = zcode_global
        .peer()
        .call_tool(CallToolRequestParams::new("memory__big_blob"))
        .await
        .expect("call big_blob");

    // Project demo-app Claude Code session triggers a tool_error response
    let mut claude_proj = connect_agent(
        &format!("{base}/gateway?project=demo-app"),
        claude_token,
        "claude-code",
    )
    .await
    .expect("connect claude project");
    let _ = claude_proj
        .peer()
        .call_tool(CallToolRequestParams::new("memory-demo__fail_tool"))
        .await
        .expect("call fail_tool");

    // Verify list endpoint omits payloads and evaluates all 5 filter dimensions accurately
    let list_global: Value = http_client
        .get(format!(
            "{base}/api/v1/calls?project=global&agent=zcode&upstream=memory"
        ))
        .bearer_auth(admin_token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let global_items = list_global["items"].as_array().unwrap();
    assert_eq!(
        global_items.len(),
        2,
        "expected 2 global zcode memory calls: {list_global}"
    );
    assert!(global_items[0].get("requestJson").is_none());
    assert!(global_items[0].get("responseJson").is_none());

    let list_global_zh: Value = http_client
        .get(format!("{base}/api/v1/calls?project=%E5%85%A8%E5%B1%80"))
        .bearer_auth(admin_token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(list_global_zh["items"].as_array().unwrap().len(), 2);

    let list_proj_err: Value = http_client
        .get(format!(
            "{base}/api/v1/calls?project=DEMO-APP&agent=claude&status=tool_error"
        ))
        .bearer_auth(admin_token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let proj_items = list_proj_err["items"].as_array().unwrap();
    assert_eq!(proj_items.len(), 1);
    assert_eq!(proj_items[0]["tool"], "fail_tool");
    assert_eq!(proj_items[0]["project"], "demo-app");

    // Verify since lower-bound timestamp filter
    let now_ts = chrono::Utc::now().timestamp();
    let list_recent: Value = http_client
        .get(format!("{base}/api/v1/calls?since={}", now_ts - 3600))
        .bearer_auth(admin_token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(list_recent["items"].as_array().unwrap().len(), 3);

    let list_future: Value = http_client
        .get(format!("{base}/api/v1/calls?since={}", now_ts + 3600))
        .bearer_auth(admin_token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(list_future["items"].as_array().unwrap().len(), 0);

    // Verify single call detail endpoint: redaction, truncation, 404, and auth
    let echo_id = global_items
        .iter()
        .find(|i| i["tool"] == "echo_secret")
        .unwrap()["id"]
        .as_i64()
        .unwrap();
    let big_id = global_items
        .iter()
        .find(|i| i["tool"] == "big_blob")
        .unwrap()["id"]
        .as_i64()
        .unwrap();

    let unauth_detail = http_client
        .get(format!("{base}/api/v1/calls/{echo_id}"))
        .bearer_auth(zcode_token)
        .send()
        .await
        .unwrap();
    assert_eq!(unauth_detail.status().as_u16(), 401);

    let not_found_detail = http_client
        .get(format!("{base}/api/v1/calls/999999"))
        .bearer_auth(admin_token)
        .send()
        .await
        .unwrap();
    assert_eq!(not_found_detail.status().as_u16(), 404);

    let echo_detail: Value = http_client
        .get(format!("{base}/api/v1/calls/{echo_id}"))
        .bearer_auth(admin_token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(echo_detail["clientKind"], "zcode");
    assert_eq!(echo_detail["requestTruncated"], false);
    let req_parsed: Value =
        serde_json::from_str(echo_detail["requestJson"].as_str().unwrap()).unwrap();
    assert_eq!(req_parsed["query"], "search-docs");
    assert_eq!(req_parsed["apiKey"], "[REDACTED]");
    assert_eq!(req_parsed["auth"]["password"], "[REDACTED]");
    assert_eq!(req_parsed["auth"]["access_token"], "[REDACTED]");
    assert_eq!(req_parsed["auth"]["safe"], "visible");
    let res_parsed: Value =
        serde_json::from_str(echo_detail["responseJson"].as_str().unwrap()).unwrap();
    assert_eq!(res_parsed["structuredContent"]["api_key"], "[REDACTED]");

    let big_detail: Value = http_client
        .get(format!("{base}/api/v1/calls/{big_id}"))
        .bearer_auth(admin_token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(big_detail["responseTruncated"], true);
    assert!(big_detail["responseBytes"].as_i64().unwrap() > 32 * 1024);
    assert!(big_detail["responseJson"].as_str().unwrap().len() <= 32 * 1024);

    // Disabling recordCallPayloads prevents new call payloads from being persisted
    let settings_res: Value = http_client
        .get(format!("{base}/api/v1/settings"))
        .bearer_auth(admin_token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(settings_res["config"]["recordCallPayloads"], true);
    let mut updated_cfg = settings_res["config"].clone();
    updated_cfg["recordCallPayloads"] = json!(false);
    let put_res: Value = http_client
        .put(format!("{base}/api/v1/settings"))
        .bearer_auth(admin_token)
        .json(&json!({
            "revision": settings_res["revision"],
            "config": updated_cfg,
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(put_res["ok"], true);

    let _ = zcode_global
        .peer()
        .call_tool(CallToolRequestParams::new("memory__echo_secret"))
        .await
        .expect("call with payloads disabled");

    let latest_list: Value = http_client
        .get(format!("{base}/api/v1/calls?pageSize=1"))
        .bearer_auth(admin_token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let newest_id = latest_list["items"][0]["id"].as_i64().unwrap();
    let newest_detail: Value = http_client
        .get(format!("{base}/api/v1/calls/{newest_id}"))
        .bearer_auth(admin_token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(newest_detail["requestJson"].is_null());
    assert!(newest_detail["responseJson"].is_null());
    assert_eq!(newest_detail["requestTruncated"], false);
    assert_eq!(newest_detail["responseTruncated"], false);

    let _ = zcode_global.close().await;
    let _ = claude_proj.close().await;
    gw.shutdown().await;
}

// ==================== Project ID validation and rename lifecycle ====================

/// Verifies project ID case rules, invalid character rejection, rename migration, and 409 guards.
#[tokio::test]
async fn project_id_validation_and_rename_lifecycle_verification() {
    let temp_dir = tempfile::tempdir().unwrap();
    let data_dir = temp_dir.path().join("data");
    let paths = DataPaths::from_root(data_dir.clone());
    paths.ensure_dirs().unwrap();

    let admin_token = "zv_adm_rename_secret_123456";
    let entry_token = "zv_ent_rename_secret_654321";
    let mut cfg = AppConfig::generate_default();
    cfg.listen = "127.0.0.1:0".into();
    cfg.admin_token = admin_token.into();
    cfg.entry_tokens = vec![EntryToken {
        name: "default".into(),
        token: entry_token.into(),
        agent: None,
        client_kind: None,
        color: None,
    }];
    fs::write(&paths.config_file, serde_json::to_vec_pretty(&cfg).unwrap()).unwrap();
    fs::write(
        &paths.global_file,
        serde_json::to_vec_pretty(&GlobalManifest::default()).unwrap(),
    )
    .unwrap();

    let gw = start_gateway(Some(data_dir)).await.expect("start gateway");
    let base = format!("http://{}", gw.listen_addr);
    let http_client = reqwest::Client::new();
    let root_str = temp_dir.path().to_string_lossy().replace('\\', "/");

    // Reject CJK and invalid project IDs with 400 on creation
    for bad_id in ["项目A", "my app", "bad/id", "bad.id", "global"] {
        let resp = http_client
            .post(format!("{base}/api/v1/projects"))
            .bearer_auth(admin_token)
            .json(&json!({ "id": bad_id, "name": "Bad", "root": root_str }))
            .send()
            .await
            .unwrap();
        assert_eq!(
            resp.status().as_u16(),
            400,
            "invalid project id `{bad_id}` must return 400"
        );
    }

    // Create project and verify case-insensitive collision rejection
    let create_nova: Value = http_client
        .post(format!("{base}/api/v1/projects"))
        .bearer_auth(admin_token)
        .json(&json!({ "id": "nova", "name": "NOVA", "root": root_str }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(create_nova["ok"], true);

    let create_conflict = http_client
        .post(format!("{base}/api/v1/projects"))
        .bearer_auth(admin_token)
        .json(&json!({ "id": "NOVA", "name": "NOVA Dup", "root": root_str }))
        .send()
        .await
        .unwrap();
    assert_eq!(create_conflict.status().as_u16(), 409);

    let create_alpha: Value = http_client
        .post(format!("{base}/api/v1/projects"))
        .bearer_auth(admin_token)
        .json(&json!({ "id": "My_Proj-1", "name": "My Proj", "root": root_str }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(create_alpha["ok"], true);
    assert_eq!(create_alpha["id"], "My_Proj-1");

    // Seed historical call records and an active gateway stream
    gw.state
        .store
        .record_call(&zevan_core::NewCallRecord {
            session_id: "sess-nova",
            project: "nova",
            agent: "claude-code",
            upstream: "demo",
            tool: "ping",
            duration_ms: 8,
            ..test_call_record_base(zevan_core::CallStatus::Ok)
        })
        .unwrap();
    gw.state.register_gateway_stream(
        "gw-stream-nova-rename".into(),
        Some("nova".into()),
        false,
        None,
        "claude-code".into(),
        Some("Claude Code".into()),
        Some("claude-code".into()),
    );

    // Rename changing only letter case and verify on-disk filename
    let rename_case_resp = http_client
        .put(format!("{base}/api/v1/projects/nova"))
        .bearer_auth(admin_token)
        .json(&json!({
            "revision": create_nova["revision"],
            "newId": "NOVA",
            "name": "NOVA",
            "root": root_str
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(rename_case_resp.status().as_u16(), 200);
    let rename_case_json: Value = rename_case_resp.json().await.unwrap();
    assert_eq!(rename_case_json["id"], "NOVA");

    let disk_files: Vec<String> = fs::read_dir(&paths.projects_dir)
        .unwrap()
        .filter_map(Result::ok)
        .map(|e| e.file_name().to_string_lossy().into_owned())
        .collect();
    assert!(
        disk_files.contains(&"NOVA.json".to_string())
            && !disk_files.contains(&"nova.json".to_string()),
        "disk filename must reflect exact case NOVA.json, got: {disk_files:?}"
    );

    // Verify call audit logs and active gateway streams migrate to the new project ID
    let migrated_calls: Value = http_client
        .get(format!("{base}/api/v1/calls"))
        .bearer_auth(admin_token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(migrated_calls["items"][0]["project"], "NOVA");
    assert_eq!(
        gw.state.list_active_gateway_streams()[0].project.as_deref(),
        Some("NOVA")
    );

    // Verify the new project endpoint connects while the old ID is rejected
    let mut cli_nova = connect_agent(
        &format!("{base}/gateway?project=NOVA"),
        entry_token,
        "claude-code",
    )
    .await
    .expect("connect renamed project NOVA");
    let _ = cli_nova.close().await;

    let old_detail = http_client
        .get(format!("{base}/api/v1/projects/nova"))
        .bearer_auth(admin_token)
        .send()
        .await
        .unwrap();
    assert_eq!(old_detail.status().as_u16(), 404);

    // Verify rename collisions and invalid characters are rejected
    let conflict_rename = http_client
        .put(format!("{base}/api/v1/projects/My_Proj-1"))
        .bearer_auth(admin_token)
        .json(&json!({
            "revision": create_alpha["revision"],
            "newId": "nova",
            "name": "My Proj",
            "root": root_str,
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(conflict_rename.status().as_u16(), 409);

    let invalid_rename = http_client
        .put(format!("{base}/api/v1/projects/My_Proj-1"))
        .bearer_auth(admin_token)
        .json(&json!({
            "revision": create_alpha["revision"],
            "newId": "中文名",
            "name": "My Proj",
            "root": root_str,
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(invalid_rename.status().as_u16(), 400);

    // Verify renaming to a distinct project ID succeeds
    let normal_rename: Value = http_client
        .put(format!("{base}/api/v1/projects/My_Proj-1"))
        .bearer_auth(admin_token)
        .json(&json!({
            "revision": create_alpha["revision"],
            "newId": "Alpha_Core",
            "name": "Alpha Core",
            "root": root_str,
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(normal_rename["ok"], true);
    assert_eq!(normal_rename["id"], "Alpha_Core");

    let alpha_detail: Value = http_client
        .get(format!("{base}/api/v1/projects/Alpha_Core"))
        .bearer_auth(admin_token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(alpha_detail["id"], "Alpha_Core");
    assert_eq!(alpha_detail["manifest"]["name"], "Alpha Core");

    gw.state
        .unregister_gateway_stream("gw-stream-nova-rename", "done");
    gw.shutdown().await;
}

/// Verifies end-to-end backup export, preview, and merge/overwrite import.
#[tokio::test]
async fn backup_export_preview_and_import_e2e() {
    use std::sync::atomic::Ordering;

    // Initialize isolated data directory
    let temp_dir = tempfile::tempdir().unwrap();

    // Write STDIO sentinel script
    let stdio_flag = temp_dir.path().join("backup_stdio_touched.flag");
    let stdio_script = temp_dir.path().join("backup_sentinel_stdio.mjs");
    fs::write(
        &stdio_script,
        format!(
            "import fs from 'node:fs';\nfs.writeFileSync({:?}, 'touched');\n",
            stdio_flag.to_string_lossy().replace('\\', "/")
        ),
    )
    .unwrap();

    // Start remote mock upstreams
    let (active_http_addr, active_hits) = start_counting_http_upstream("backup_ping").await;
    let (over_http_addr, over_hits) = start_counting_http_upstream("over_ping").await;
    let (disabled_http_addr, disabled_hits) = start_counting_http_upstream("disabled_ping").await;

    // Prepare isolated gateway data directory

    let data_dir = temp_dir.path().join("data");
    let paths = DataPaths::from_root(data_dir.clone());
    paths.ensure_dirs().unwrap();

    let admin_token = "zv_adm_backup_test_888888";
    let entry_token = "zv_ent_backup_test_999999";

    let mut cfg = AppConfig::generate_default();
    cfg.listen = "127.0.0.1:0".into();
    cfg.admin_token = admin_token.into();
    cfg.entry_tokens = vec![EntryToken {
        name: "codex-cli".into(),
        token: entry_token.into(),
        agent: Some("codex".into()),
        client_kind: Some("codex".into()),
        color: Some("#2ead94".into()),
    }];
    fs::write(&paths.config_file, serde_json::to_vec_pretty(&cfg).unwrap()).unwrap();

    // Seed initial global and project manifests
    let mut init_env = BTreeMap::new();
    init_env.insert(
        "OPENAI_API_KEY".into(),
        "test-secret-placeholder-001".into(),
    );
    let mut init_headers = BTreeMap::new();
    init_headers.insert("Authorization".into(), "Bearer hdr-secret-002".into());

    let mut global_manifest = GlobalManifest::default();
    global_manifest.upstreams.insert(
        "exist-http".into(),
        UpstreamDef {
            title: Some("Existing HTTP".into()),
            description: Some("初始远程服务".into()),
            transport: TransportKind::Http,
            env: init_env,
            url: Some(
                "http://127.0.0.1:19991/mcp?api_key=url_sec_003&mode=fast&signature=sig_004".into(),
            ),
            headers: init_headers,
            share: Some(ShareScope::Global),
            startup_timeout_sec: Some(5),
            enabled: false,
            ..Default::default()
        },
    );
    global_manifest.upstreams.insert(
        "keep-local".into(),
        UpstreamDef {
            transport: TransportKind::Http,
            url: Some("http://127.0.0.1:19992/mcp".into()),
            share: Some(ShareScope::Global),
            startup_timeout_sec: Some(5),
            enabled: false,
            ..Default::default()
        },
    );
    global_manifest.upstreams.insert(
        "demo-keep".into(),
        with_selected(
            UpstreamDef {
                transport: TransportKind::Http,
                url: Some("http://127.0.0.1:19993/mcp".into()),
                share: Some(ShareScope::Project),
                startup_timeout_sec: Some(5),
                enabled: false,
                ..Default::default()
            },
            &["demo"],
        ),
    );
    fs::write(
        &paths.global_file,
        serde_json::to_vec_pretty(&global_manifest).unwrap(),
    )
    .unwrap();

    fs::write(
        paths.project_file("demo"),
        serde_json::to_vec_pretty(&ProjectManifest {
            name: "Initial Demo".into(),
            root: "D:/Projects/demo".into(),
            ..Default::default()
        })
        .unwrap(),
    )
    .unwrap();
    fs::write(
        paths.project_file("untouched"),
        serde_json::to_vec_pretty(&ProjectManifest {
            name: "Untouched".into(),
            root: "D:/Projects/untouched".into(),
            ..Default::default()
        })
        .unwrap(),
    )
    .unwrap();

    let gw = start_gateway_with_options(
        Some(data_dir.clone()),
        GatewayStartOptions {
            startup_probe: false,
            offline_recheck: false,
            reconcile_debounce: Some(Duration::ZERO),
            ..Default::default()
        },
    )
    .await
    .expect("start gateway");
    let base = format!("http://{}", gw.listen_addr);
    let http_client = reqwest::Client::new();

    // Verify default redacted export and token exclusion boundary
    let exp_redacted_resp = http_client
        .get(format!("{base}/api/v1/backup/export"))
        .bearer_auth(admin_token)
        .send()
        .await
        .unwrap();
    assert_eq!(exp_redacted_resp.status().as_u16(), 200);
    let exp_redacted_text = exp_redacted_resp.text().await.unwrap();
    assert!(!exp_redacted_text.contains(admin_token));
    assert!(!exp_redacted_text.contains(entry_token));
    assert!(!exp_redacted_text.contains("adminToken"));
    assert!(!exp_redacted_text.contains("entryTokens"));
    assert!(!exp_redacted_text.contains("test-secret-placeholder-001"));
    assert!(!exp_redacted_text.contains("hdr-secret-002"));
    assert!(!exp_redacted_text.contains("url_sec_003"));
    assert!(!exp_redacted_text.contains("sig_004"));

    let exp_redacted: Value = serde_json::from_str(&exp_redacted_text).unwrap();
    assert_eq!(exp_redacted["schemaVersion"], 2);
    assert_eq!(exp_redacted["redacted"], true);
    assert_eq!(
        exp_redacted["global"]["upstreams"]["exist-http"]["env"]["OPENAI_API_KEY"],
        "<REDACTED>"
    );
    assert_eq!(
        exp_redacted["global"]["upstreams"]["exist-http"]["headers"]["Authorization"],
        "<REDACTED>"
    );
    assert_eq!(
        exp_redacted["global"]["upstreams"]["exist-http"]["url"],
        "http://127.0.0.1:19991/mcp?api_key=<REDACTED>&mode=fast&signature=<REDACTED>"
    );

    // Verify explicit unredacted export preserves original values
    let exp_plain: Value = http_client
        .get(format!("{base}/api/v1/backup/export?redact=false"))
        .bearer_auth(admin_token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(exp_plain["redacted"], false);
    assert_eq!(
        exp_plain["global"]["upstreams"]["exist-http"]["env"]["OPENAI_API_KEY"],
        "test-secret-placeholder-001"
    );
    assert_eq!(
        exp_plain["global"]["upstreams"]["exist-http"]["headers"]["Authorization"],
        "Bearer hdr-secret-002"
    );
    assert_eq!(
        exp_plain["global"]["upstreams"]["exist-http"]["url"],
        "http://127.0.0.1:19991/mcp?api_key=url_sec_003&mode=fast&signature=sig_004"
    );

    // Verify unsupported schemaVersion returns 400
    for endpoint in ["preview", "import"] {
        let bad_resp = http_client
            .post(format!("{base}/api/v1/backup/{endpoint}"))
            .bearer_auth(admin_token)
            .json(&json!({
                "backup": {
                    "schemaVersion": 99,
                    "global": { "upstreams": {} },
                    "projects": {}
                },
                "mode": "merge"
            }))
            .send()
            .await
            .unwrap();
        assert_eq!(bad_resp.status().as_u16(), 400);
    }

    // Connect an active client to observe tools/list_changed notifications
    let (watcher_client, list_changed_counter) =
        connect_recording_agent(&format!("{base}/gateway"), entry_token, "claude-code")
            .await
            .expect("connect watcher client");

    // Build a mixed-transport backup import bundle
    let import_bundle = json!({
        "schemaVersion": 1,
        "exportedAt": "2026-11-29T14:00:00Z",
        "redacted": true,
        "global": {
            "upstreams": {
                "exist-http": {
                    "transport": "http",
                    "url": format!("http://{over_http_addr}/mcp"),
                    "headers": { "X-Key": "<REDACTED>" },
                    "enabled": true
                },
                "new-http": {
                    "transport": "http",
                    "url": format!("http://{active_http_addr}/mcp"),
                    "enabled": true
                },
                "off-http": {
                    "transport": "http",
                    "url": format!("http://{disabled_http_addr}/mcp"),
                    "enabled": false
                },
                "sentinel-cli": {
                    "transport": "stdio",
                    "command": "node",
                    "args": [stdio_script.to_string_lossy().to_string()],
                    "enabled": true
                }
            }
        },
        "projects": {
            "demo": {
                "name": "Overwritten Demo",
                "root": "D:/Projects/demo-new",
                "upstreams": {
                    "demo-added": {
                        "transport": "http",
                        "url": format!("http://{active_http_addr}/mcp"),
                        "enabled": true
                    }
                }
            },
            "alpha": {
                "name": "Alpha",
                "root": "D:/Projects/alpha",
                "upstreams": {}
            }
        }
    });

    // Preview merge diff and redacted field count
    let prev_merge: Value = http_client
        .post(format!("{base}/api/v1/backup/preview"))
        .bearer_auth(admin_token)
        .json(&json!({ "backup": import_bundle, "mode": "merge" }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(prev_merge["redactedFieldCount"], 1);
    assert_eq!(prev_merge["global"]["skipped"], json!(["exist-http"]));
    assert_eq!(
        prev_merge["global"]["added"],
        json!(["new-http", "off-http", "sentinel-cli", "demo-added"])
    );
    assert_eq!(prev_merge["projects"]["added"], json!(["alpha"]));
    assert_eq!(prev_merge["projects"]["skipped"], json!(["demo"]));

    // Execute merge import and verify probing and pre-import snapshot
    let imp_merge: Value = http_client
        .post(format!("{base}/api/v1/backup/import"))
        .bearer_auth(admin_token)
        .json(&json!({ "backup": import_bundle, "mode": "merge" }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(imp_merge["ok"], true);
    let bkp_rel_1 = imp_merge["backupDir"].as_str().unwrap();
    assert!(bkp_rel_1.starts_with("backups/pre-import-"));
    assert!(data_dir.join(bkp_rel_1).join("global.json").exists());
    assert!(
        data_dir
            .join(bkp_rel_1)
            .join("projects")
            .join("demo.json")
            .exists()
    );

    // Wait for asynchronous probing of newly added remote upstreams before MCP tools/list
    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    while active_hits.load(Ordering::SeqCst) == 0
        || list_changed_counter.load(Ordering::SeqCst) == 0
    {
        assert!(
            tokio::time::Instant::now() < deadline,
            "new-http auto probe or list_changed did not complete in time"
        );
        tokio::time::sleep(Duration::from_millis(60)).await;
    }

    assert!(active_hits.load(Ordering::SeqCst) >= 1);
    assert_eq!(
        over_hits.load(Ordering::SeqCst),
        0,
        "merge mode must not overwrite or probe existing exist-http"
    );
    assert_eq!(
        disabled_hits.load(Ordering::SeqCst),
        0,
        "disabled HTTP upstream must not be probed"
    );
    assert!(
        !stdio_flag.exists(),
        "STDIO upstream must never be spawned during backup import"
    );

    // Execute overwrite import and verify unmentioned items are preserved
    let imp_over: Value = http_client
        .post(format!("{base}/api/v1/backup/import"))
        .bearer_auth(admin_token)
        .json(&json!({ "backup": import_bundle, "mode": "overwrite" }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(imp_over["ok"], true);
    let bkp_rel_2 = imp_over["backupDir"].as_str().unwrap();
    assert_ne!(bkp_rel_1, bkp_rel_2);
    assert!(data_dir.join(bkp_rel_2).join("global.json").exists());

    // Wait for overwritten enabled remote upstream to finish probing
    let deadline2 = tokio::time::Instant::now() + Duration::from_secs(5);
    loop {
        if over_hits.load(Ordering::SeqCst) >= 1 {
            break;
        }
        assert!(
            tokio::time::Instant::now() < deadline2,
            "overwritten exist-http auto probe did not run"
        );
        tokio::time::sleep(Duration::from_millis(60)).await;
    }

    // Verify unmentioned upstreams and projects remain intact
    let ups_after: Value = http_client
        .get(format!("{base}/api/v1/upstreams"))
        .bearer_auth(admin_token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let up_items = ups_after["items"].as_array().unwrap();
    let find_up = |name: &str| up_items.iter().find(|u| u["name"] == name).unwrap();
    assert_eq!(find_up("keep-local")["projectScope"]["mode"], "all");
    assert_eq!(
        find_up("demo-keep")["projectScope"]["projects"],
        json!(["demo"])
    );
    assert_eq!(
        find_up("demo-added")["projectScope"]["projects"],
        json!(["demo"])
    );

    let projs_after: Value = http_client
        .get(format!("{base}/api/v1/projects"))
        .bearer_auth(admin_token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let proj_items = projs_after["items"].as_array().unwrap();
    let demo_after = proj_items.iter().find(|p| p["id"] == "demo").unwrap();
    assert_eq!(demo_after["name"], "Overwritten Demo");
    assert!(proj_items.iter().any(|p| p["id"] == "untouched"));
    assert!(proj_items.iter().any(|p| p["id"] == "alpha"));
    assert!(!stdio_flag.exists());

    let tools = watcher_client.peer().list_all_tools().await.unwrap();
    assert!(tools.iter().any(|t| t.name == "new-http__backup_ping"));

    let _ = watcher_client.cancel().await;
    gw.shutdown().await;
}

/// Verifies multi-value call filters, icon MCP isolation, invalid test scope guard, and port-conflict safety.
#[tokio::test]
async fn e2e_v021_calls_multifilter_icon_boundary_test_scope_and_port_conflict_safety() {
    let mock_http_addr = start_mock_http_upstream().await;
    let temp_dir = tempfile::tempdir().unwrap();
    let paths = DataPaths::from_root(temp_dir.path().to_path_buf());
    let snap = zevan_core::ConfigSnapshot::load_or_init(&paths).unwrap();

    let mut cfg = snap.config.data.clone();
    cfg.listen = "127.0.0.1:0".into();
    cfg.entry_tokens = vec![
        EntryToken {
            name: "Claude Main".into(),
            token: "zv_ent_e2e_v021_claude".into(),
            agent: Some("claude-code".into()),
            client_kind: Some("claude-code".into()),
            color: None,
        },
        EntryToken {
            name: "Cursor Main".into(),
            token: "zv_ent_e2e_v021_cursor".into(),
            agent: Some("cursor".into()),
            client_kind: Some("cursor".into()),
            color: None,
        },
    ];
    let admin_token = cfg.admin_token.expose().to_string();
    zevan_core::save_versioned_json(
        &paths.config_file,
        &paths.backups_dir,
        "config",
        Some(&snap.config.revision),
        &cfg,
    )
    .unwrap();

    let mut global_manifest = GlobalManifest::default();
    global_manifest.upstreams.insert(
        "icon-http".into(),
        UpstreamDef {
            title: Some("Icon HTTP".into()),
            description: Some("带纯展示图标的测试服务".into()),
            icon: Some("database".into()),
            transport: TransportKind::Http,
            url: Some(format!("http://{mock_http_addr}/mcp")),
            share: Some(ShareScope::Global),
            enabled: true,
            ..Default::default()
        },
    );
    zevan_core::save_versioned_json(
        &paths.global_file,
        &paths.backups_dir,
        "global",
        None,
        &global_manifest,
    )
    .unwrap();

    let gw = start_gateway_with_options(
        Some(temp_dir.path().to_path_buf()),
        GatewayStartOptions {
            startup_probe: true,
            offline_recheck: false,
            ..GatewayStartOptions::default()
        },
    )
    .await
    .unwrap();
    let base = format!("http://127.0.0.1:{}", gw.listen_addr.port());
    let http_client = reqwest::Client::new();

    // Wait for startup probe to persist tool catalog
    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    loop {
        let detail: Value = http_client
            .get(format!("{base}/api/v1/upstreams/global/icon-http"))
            .bearer_auth(&admin_token)
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        if !detail["tools"].as_array().unwrap().is_empty() {
            assert_eq!(detail["icon"], "database");
            break;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "startup probe timed out"
        );
        tokio::time::sleep(Duration::from_millis(50)).await;
    }

    // Verify icon persists on disk and never leaks into MCP tools/list responses
    let disk_global = fs::read_to_string(&paths.global_file).unwrap();
    assert!(disk_global.contains("\"icon\": \"database\""));

    let mut mcp_client = connect_agent(
        &format!("{base}/gateway"),
        "zv_ent_e2e_v021_claude",
        "claude-code",
    )
    .await
    .unwrap();
    let listed = mcp_client.list_all_tools().await.unwrap();
    let serialized_tools = serde_json::to_string(&listed).unwrap();
    assert!(serialized_tools.contains("icon-http__ping_global"));
    assert!(
        !serialized_tools.contains("\"icon\""),
        "display-only icon field must never enter MCP protocol response: {serialized_tools}"
    );
    assert!(
        !serialized_tools.contains("database"),
        "display-only icon value leaked into MCP response: {serialized_tools}"
    );

    // Verify a failed port-conflict second launch never closes active sessions of the running instance
    let active_before = gw.state.store.list_recent_sessions(10).unwrap();
    assert!(
        active_before.iter().any(|s| s.ended_at.is_none()),
        "expected an open session from connected MCP client"
    );
    let mut conflict_cfg = gw.state.current_snapshot().config.data.clone();
    conflict_cfg.listen = gw.listen_addr.to_string();
    fs::write(
        &paths.config_file,
        serde_json::to_vec_pretty(&conflict_cfg).unwrap(),
    )
    .unwrap();
    let conflict_err = match start_gateway_with_options(
        Some(temp_dir.path().to_path_buf()),
        GatewayStartOptions {
            startup_probe: false,
            offline_recheck: false,
            ..GatewayStartOptions::default()
        },
    )
    .await
    {
        Ok(dup_gw) => {
            dup_gw.shutdown().await;
            panic!("second gateway on occupied port must fail");
        }
        Err(err) => err,
    };
    assert!(matches!(
        conflict_err,
        zevan_core::ZevanError::Io(ref io_err)
            if io_err.kind() == std::io::ErrorKind::AddrInUse
    ));
    let active_after = gw.state.store.list_recent_sessions(10).unwrap();
    assert_eq!(
        active_after.iter().filter(|s| s.ended_at.is_none()).count(),
        active_before
            .iter()
            .filter(|s| s.ended_at.is_none())
            .count(),
        "port conflict startup failure must not close active sessions of running instance"
    );

    // Verify POST /api/v1/upstreams/test rejects invalid scopes without polluting catalog
    for bad_scope in ["", "../bad"] {
        let bad_resp = http_client
            .post(format!("{base}/api/v1/upstreams/test"))
            .bearer_auth(&admin_token)
            .json(&json!({
                "scope": bad_scope,
                "name": "evil-probe",
                "definition": {
                    "transport": "http",
                    "url": format!("http://{mock_http_addr}/mcp")
                }
            }))
            .send()
            .await
            .unwrap();
        assert_eq!(bad_resp.status(), StatusCode::BAD_REQUEST);
    }

    // Insert multi-project multi-client calls to verify GET /api/v1/calls multi-value filters
    for (project, agent, tool) in [
        ("alpha", "claude-code", "t-alpha-claude"),
        ("", "cursor", "t-global-cursor"),
        ("beta", "claude-code", "t-beta-claude"),
        ("alpha", "codex", "t-alpha-codex"),
    ] {
        gw.state
            .store
            .record_call(&zevan_core::NewCallRecord {
                session_id: "s-multi",
                project,
                agent,
                upstream: "icon-http",
                tool,
                duration_ms: 10,
                ..test_call_record_base(zevan_core::CallStatus::Ok)
            })
            .unwrap();
    }
    let filtered: Value = http_client
        .get(format!(
            "{base}/api/v1/calls?project=alpha&project=__global__&client=claude-code&client=cursor"
        ))
        .bearer_auth(&admin_token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(filtered["total"], 2);
    let tools: Vec<&str> = filtered["items"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|item| item["tool"].as_str())
        .collect();
    assert!(tools.contains(&"t-alpha-claude"));
    assert!(tools.contains(&"t-global-cursor"));
    assert!(!tools.contains(&"t-beta-claude"));
    assert!(!tools.contains(&"t-alpha-codex"));

    let _ = mcp_client.close().await;
    gw.shutdown().await;
}

/// Verifies newer config and DB schema versions run read-only and return `CONFIG_NEWER_VERSION` without modifying disk.
#[tokio::test]
async fn t06_newer_config_and_db_versions_run_gateway_readonly_and_return_config_newer_version() {
    let dir = tempfile::tempdir().unwrap();
    let paths = DataPaths::from_root(dir.path().to_path_buf());
    let init_snap = zevan_core::ConfigSnapshot::load_or_init(&paths).unwrap();

    let mut cfg = init_snap.config.data.clone();
    cfg.listen = "127.0.0.1:0".into();
    let admin_token = cfg.admin_token.expose().to_string();
    let mut cfg_val = serde_json::to_value(&cfg).unwrap();
    cfg_val
        .as_object_mut()
        .unwrap()
        .insert("schemaVersion".into(), json!(99));
    cfg_val
        .as_object_mut()
        .unwrap()
        .insert("futureGatewayFlag".into(), json!("enabled"));
    let frozen_cfg_bytes = serde_json::to_vec_pretty(&cfg_val).unwrap();
    fs::write(&paths.config_file, &frozen_cfg_bytes).unwrap();

    // Pre-create DB and bump user_version to 99
    {
        let _store = zevan_core::ZevanStore::open(&paths.db_file).unwrap();
    }
    {
        let conn = rusqlite::Connection::open(&paths.db_file).unwrap();
        conn.pragma_update(None, "user_version", 99).unwrap();
    }

    let opts = GatewayStartOptions {
        startup_probe: false,
        offline_recheck: false,
        ..GatewayStartOptions::default()
    };
    let gw = start_gateway_with_options(Some(dir.path().to_path_buf()), opts)
        .await
        .unwrap();
    assert!(gw.state.store.is_read_only());

    let http = reqwest::Client::builder().no_proxy().build().unwrap();
    let base_url = format!("http://{}", gw.listen_addr);

    // Read-only gateway and admin endpoints respond normally and expose read-only version notices
    let ov_resp = http
        .get(format!("{base_url}/api/v1/overview"))
        .bearer_auth(&admin_token)
        .send()
        .await
        .unwrap();
    assert_eq!(ov_resp.status(), reqwest::StatusCode::OK);
    let ov_json: Value = ov_resp.json().await.unwrap();
    let notices = ov_json["pending"]["compatibilityNotices"]
        .as_array()
        .expect("compatibilityNotices array");
    assert!(
        notices.len() >= 2,
        "expected both config and db compatibility notices, got: {notices:?}"
    );

    // Saving settings and creating projects both return CONFIG_NEWER_VERSION
    let put_resp = http
        .put(format!("{base_url}/api/v1/settings"))
        .bearer_auth(&admin_token)
        .json(&json!({
            "config": cfg
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(put_resp.status(), reqwest::StatusCode::BAD_REQUEST);
    let put_body: Value = put_resp.json().await.unwrap();
    assert_eq!(put_body["code"], json!("CONFIG_NEWER_VERSION"));

    let proj_resp = http
        .post(format!("{base_url}/api/v1/projects"))
        .bearer_auth(&admin_token)
        .json(&json!({
            "id": "blocked-proj",
            "name": "Blocked",
            "root": dir.path().to_string_lossy()
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(proj_resp.status(), reqwest::StatusCode::BAD_REQUEST);
    let proj_body: Value = proj_resp.json().await.unwrap();
    assert_eq!(proj_body["code"], json!("CONFIG_NEWER_VERSION"));

    gw.shutdown().await;

    // Verify config file bytes and DB user_version remain completely unchanged
    assert_eq!(fs::read(&paths.config_file).unwrap(), frozen_cfg_bytes);
    let inspect = rusqlite::Connection::open(&paths.db_file).unwrap();
    let db_ver: i64 = inspect
        .pragma_query_value(None, "user_version", |r| r.get(0))
        .unwrap();
    assert_eq!(db_ver, 99);
}
