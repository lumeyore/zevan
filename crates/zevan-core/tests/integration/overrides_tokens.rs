//! Integration tests for scoped tool overrides, conflict checks, cascade cleanup, token estimates, and tool playground.

use std::{fs, net::SocketAddr, sync::Arc, sync::atomic::Ordering, time::Duration};

use axum::Router;
use reqwest::StatusCode;
use rmcp::{
    ServerHandler,
    model::{
        CallToolRequestParams, CallToolResponse, CallToolResult, ContentBlock, Implementation,
        ListToolsResult, PaginatedRequestParams, ProtocolVersion, ServerCapabilities, ServerConfig,
        Tool,
    },
    service::RequestContext,
    transport::streamable_http_server::{
        StreamableHttpServerConfig, StreamableHttpService, session::local::LocalSessionManager,
    },
};
use serde_json::{Value, json};
use zevan_core::{
    AppConfig, DataPaths, EntryToken, GatewayStartOptions, GlobalManifest, OverrideScopeType,
    ProjectManifest, ShareScope, ToolFilterRules, ToolOverrideRecord, TransportKind, UpstreamDef,
    start_gateway_with_options, validate_tool_override_conflicts,
};

use crate::harness::{
    TestGatewayHarness, TestGatewayHarness as GatewayHarness, bind_ephemeral_listener,
    connect_recording_agent, make_tool, start_dynamic_http_upstream,
    start_dynamic_http_upstream as start_echo_http_upstream, start_gated_http_upstream, wait_until,
    with_selected,
};

#[derive(Clone)]
struct PlaygroundMockHttpUpstream;

impl ServerHandler for PlaygroundMockHttpUpstream {
    fn get_info(&self) -> ServerConfig {
        let caps = ServerCapabilities::builder().enable_tools().build();
        ServerConfig::new(caps)
            .with_server_info(Implementation::new("playground-mock", "1.0.0"))
            .with_protocol_version(ProtocolVersion::V_2025_03_26)
    }

    async fn list_tools(
        &self,
        _req: Option<PaginatedRequestParams>,
        _ctx: RequestContext<rmcp::RoleServer>,
    ) -> Result<ListToolsResult, rmcp::ErrorData> {
        let echo_schema = Arc::new(
            json!({
                "type": "object",
                "properties": {
                    "query": { "type": "string", "description": "检索关键词" },
                    "limit": { "type": "integer", "default": 10, "description": "最大返回条数" },
                    "mode": { "type": "string", "enum": ["fast", "deep"], "description": "检索模式" }
                },
                "required": ["query", "mode"]
            })
            .as_object()
            .unwrap()
            .clone(),
        );
        let ping_schema = Arc::new(
            json!({
                "type": "object",
                "properties": {
                    "ping": { "type": "boolean", "default": true }
                }
            })
            .as_object()
            .unwrap()
            .clone(),
        );
        let empty_schema = Arc::new(serde_json::Map::from_iter([(
            "type".to_string(),
            json!("object"),
        )]));

        Ok(ListToolsResult::with_all_items(vec![
            Tool::new("echo_params", "Echo query and mode", echo_schema),
            Tool::new(
                "disabled_but_testable",
                "Hidden from agents but testable in playground",
                ping_schema,
            ),
            Tool::new("fail_tool", "Returns MCP tool-level error", empty_schema),
        ]))
    }

    async fn call_tool(
        &self,
        req: CallToolRequestParams,
        _ctx: RequestContext<rmcp::RoleServer>,
    ) -> Result<CallToolResponse, rmcp::ErrorData> {
        match req.name.as_ref() {
            "echo_params" => Ok(CallToolResponse::Complete(CallToolResult::structured(
                json!({
                    "tool": "echo_params",
                    "received": req.arguments.unwrap_or_default(),
                }),
            ))),
            "disabled_but_testable" => {
                Ok(CallToolResponse::Complete(CallToolResult::success(vec![
                    ContentBlock::text("bypass-whitelist-ok"),
                ])))
            }
            "fail_tool" => Ok(CallToolResponse::Complete(CallToolResult::error(vec![
                ContentBlock::text("mock upstream business error"),
            ]))),
            other => Ok(CallToolResponse::Complete(CallToolResult::success(vec![
                ContentBlock::text(format!("unknown:{other}")),
            ]))),
        }
    }
}

async fn start_playground_mock_http_upstream() -> SocketAddr {
    let (listener, addr) = bind_ephemeral_listener().await;
    let cfg = StreamableHttpServerConfig::default().disable_allowed_hosts();
    let svc = StreamableHttpService::new(
        || Ok(PlaygroundMockHttpUpstream),
        Arc::new(LocalSessionManager::default()),
        cfg,
    );
    let app = Router::new().route_service("/mcp", svc);
    tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    addr
}

#[tokio::test]
async fn upstream_detail_schema_and_admin_tool_playground_e2e() {
    let temp_dir = tempfile::tempdir().unwrap();

    let stdio_script = temp_dir.path().join("play_stdio_mcp.mjs");
    fs::write(
        &stdio_script,
        r#"
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0', id: msg.id,
      result: {
        protocolVersion: '2025-03-26',
        capabilities: { tools: {} },
        serverInfo: { name: 'play-stdio', version: '1.0.0' }
      }
    }) + '\n');
  } else if (msg.method === 'tools/list') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0', id: msg.id,
      result: { tools: [{ name: 'stdio_ping', description: 'Ping via stdio', inputSchema: { type: 'object' } }] }
    }) + '\n');
  } else if (msg.method === 'tools/call') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0', id: msg.id,
      result: { content: [{ type: 'text', text: 'stdio-pong' }], isError: false }
    }) + '\n');
  }
});
"#,
    )
    .unwrap();

    let play_http_addr = start_playground_mock_http_upstream().await;
    let offline_srv = start_gated_http_upstream("offline-srv", vec![], false).await;
    let data_dir = temp_dir.path().join("data");
    let paths = DataPaths::from_root(data_dir.clone());
    paths.ensure_dirs().unwrap();

    let admin_token = "zv_adm_play_secret_123456";
    let entry_token = "zv_ent_play_secret_654321";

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

    let mut global_manifest = GlobalManifest::default();
    global_manifest.upstreams.insert(
        "play-http".into(),
        UpstreamDef {
            title: Some("Playground HTTP".into()),
            transport: TransportKind::Http,
            url: Some(format!("http://{play_http_addr}/mcp")),
            share: Some(ShareScope::Global),
            tools: ToolFilterRules {
                allow: vec![],
                deny: vec!["disabled_*".into()],
            },
            startup_timeout_sec: Some(5),
            ..Default::default()
        },
    );
    global_manifest.upstreams.insert(
        "disabled-http".into(),
        UpstreamDef {
            title: Some("Disabled HTTP".into()),
            transport: TransportKind::Http,
            url: Some(format!("http://{play_http_addr}/mcp")),
            share: Some(ShareScope::Global),
            startup_timeout_sec: Some(5),
            enabled: false,
            ..Default::default()
        },
    );
    global_manifest.upstreams.insert(
        "offline-http".into(),
        UpstreamDef {
            title: Some("Offline HTTP".into()),
            transport: TransportKind::Http,
            url: Some(format!("http://{}/mcp", offline_srv.addr)),
            share: Some(ShareScope::Global),
            startup_timeout_sec: Some(2),
            ..Default::default()
        },
    );
    let demo_root = temp_dir.path().join("demo-repo");
    fs::create_dir_all(&demo_root).unwrap();
    global_manifest.upstreams.insert(
        "echo-cli".into(),
        with_selected(
            UpstreamDef {
                title: Some("Demo Stdio".into()),
                command: Some("node".into()),
                args: vec![stdio_script.to_string_lossy().to_string()],
                cwd: Some("${projectRoot}".into()),
                share: Some(ShareScope::Session),
                tools: ToolFilterRules {
                    allow: vec![],
                    deny: vec!["*".into()],
                },
                startup_timeout_sec: Some(10),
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
    let demo_manifest = ProjectManifest {
        name: "Demo Play".into(),
        root: demo_root.to_string_lossy().replace('\\', "/"),
        ..Default::default()
    };
    fs::write(
        paths.project_file("demo"),
        serde_json::to_vec_pretty(&demo_manifest).unwrap(),
    )
    .unwrap();

    let gw = start_gateway_with_options(
        Some(data_dir),
        GatewayStartOptions {
            startup_probe: false,
            offline_recheck: false,
            ..Default::default()
        },
    )
    .await
    .expect("start gateway");
    let base = format!("http://{}", gw.listen_addr);
    let http_client = reqwest::Client::new();

    // Probe play-http and verify detail exposes inputSchema and allowlist state
    let test_resp: Value = http_client
        .post(format!("{base}/api/v1/upstreams/test"))
        .bearer_auth(admin_token)
        .json(&json!({ "scope": "global", "name": "play-http" }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(test_resp["ok"], true);

    let detail: Value = http_client
        .get(format!("{base}/api/v1/upstreams/global/play-http"))
        .bearer_auth(admin_token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let tools = detail["tools"].as_array().unwrap();
    let echo_tool = tools
        .iter()
        .find(|t| t["originalName"] == "echo_params")
        .expect("echo_params tool");
    assert_eq!(echo_tool["allowed"], true);
    assert_eq!(
        echo_tool["inputSchema"]["properties"]["query"]["type"],
        "string"
    );
    assert_eq!(
        echo_tool["inputSchema"]["required"],
        json!(["query", "mode"])
    );
    let disabled_tool = tools
        .iter()
        .find(|t| t["originalName"] == "disabled_but_testable")
        .expect("disabled_but_testable tool");
    assert_eq!(disabled_tool["allowed"], false);

    // Calling the admin playground endpoint with an entry token returns 401
    let unauth_resp = http_client
        .post(format!(
            "{base}/api/v1/upstreams/global/play-http/tools/call"
        ))
        .bearer_auth(entry_token)
        .json(&json!({ "toolName": "echo_params", "arguments": {} }))
        .send()
        .await
        .unwrap();
    assert_eq!(unauth_resp.status().as_u16(), 401);

    // Calling an enabled tool returns durationMs and structuredContent
    let call_ok: Value = http_client
        .post(format!(
            "{base}/api/v1/upstreams/global/play-http/tools/call"
        ))
        .bearer_auth(admin_token)
        .json(&json!({
            "toolName": "echo_params",
            "arguments": { "query": "zevan", "mode": "deep" }
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(call_ok["ok"], true);
    assert_eq!(call_ok["isError"], false);
    assert!(call_ok["durationMs"].as_i64().is_some_and(|ms| ms >= 0));
    assert_eq!(call_ok["structuredContent"]["tool"], "echo_params");
    assert_eq!(call_ok["structuredContent"]["received"]["query"], "zevan");

    // Denylisted tools remain testable in playground with omitted and null arguments
    let call_omitted: Value = http_client
        .post(format!(
            "{base}/api/v1/upstreams/global/play-http/tools/call"
        ))
        .bearer_auth(admin_token)
        .json(&json!({ "toolName": "disabled_but_testable" }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(call_omitted["ok"], true);
    assert_eq!(call_omitted["isError"], false);
    assert_eq!(call_omitted["content"][0]["text"], "bypass-whitelist-ok");

    let call_null_args: Value = http_client
        .post(format!(
            "{base}/api/v1/upstreams/global/play-http/tools/call"
        ))
        .bearer_auth(admin_token)
        .json(&json!({ "toolName": "disabled_but_testable", "arguments": null }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(call_null_args["ok"], true);
    assert_eq!(call_null_args["content"][0]["text"], "bypass-whitelist-ok");

    // Distinguish upstream isError: true tool responses from offline transport errors
    let tool_err_resp: Value = http_client
        .post(format!(
            "{base}/api/v1/upstreams/global/play-http/tools/call"
        ))
        .bearer_auth(admin_token)
        .json(&json!({ "toolName": "fail_tool", "arguments": {} }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(tool_err_resp["ok"], false);
    assert_eq!(tool_err_resp["isError"], true);
    assert!(
        tool_err_resp["error"]
            .as_str()
            .unwrap_or("")
            .contains("mock upstream business error")
    );

    let offline_resp: Value = http_client
        .post(format!(
            "{base}/api/v1/upstreams/global/offline-http/tools/call"
        ))
        .bearer_auth(admin_token)
        .json(&json!({ "toolName": "anything", "arguments": {} }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(offline_resp["ok"], false);
    assert_eq!(offline_resp["isError"], false);
    assert!(
        offline_resp["error"]
            .as_str()
            .is_some_and(|msg| !msg.trim().is_empty())
    );

    // Verify error codes: 404 for missing upstream, 400 for disabled upstream or invalid arguments
    let not_found_up = http_client
        .post(format!(
            "{base}/api/v1/upstreams/global/no-such-srv/tools/call"
        ))
        .bearer_auth(admin_token)
        .json(&json!({ "toolName": "x", "arguments": {} }))
        .send()
        .await
        .unwrap();
    assert_eq!(not_found_up.status().as_u16(), 404);

    let not_found_proj = http_client
        .post(format!(
            "{base}/api/v1/upstreams/no-such-proj/play-http/tools/call"
        ))
        .bearer_auth(admin_token)
        .json(&json!({ "toolName": "x", "arguments": {} }))
        .send()
        .await
        .unwrap();
    assert_eq!(not_found_proj.status().as_u16(), 404);

    let disabled_srv = http_client
        .post(format!(
            "{base}/api/v1/upstreams/global/disabled-http/tools/call"
        ))
        .bearer_auth(admin_token)
        .json(&json!({ "toolName": "echo_params", "arguments": {} }))
        .send()
        .await
        .unwrap();
    assert_eq!(disabled_srv.status().as_u16(), 400);
    let disabled_body: Value = disabled_srv.json().await.unwrap();
    assert!(
        disabled_body["error"]
            .as_str()
            .unwrap_or("")
            .contains("is disabled")
    );

    for bad_args in [json!(["not-object"]), json!("hello"), json!(42)] {
        let bad_resp = http_client
            .post(format!(
                "{base}/api/v1/upstreams/global/play-http/tools/call"
            ))
            .bearer_auth(admin_token)
            .json(&json!({ "toolName": "echo_params", "arguments": bad_args }))
            .send()
            .await
            .unwrap();
        assert_eq!(bad_resp.status().as_u16(), 400);
    }

    let empty_tool_resp = http_client
        .post(format!(
            "{base}/api/v1/upstreams/global/play-http/tools/call"
        ))
        .bearer_auth(admin_token)
        .json(&json!({ "toolName": "   ", "arguments": {} }))
        .send()
        .await
        .unwrap();
    assert_eq!(empty_tool_resp.status().as_u16(), 400);

    // STDIO upstream with deny=["*"] remains testable in playground and cleans up immediately
    let stdio_call: Value = http_client
        .post(format!("{base}/api/v1/upstreams/demo/echo-cli/tools/call"))
        .bearer_auth(admin_token)
        .json(&json!({ "toolName": "stdio_ping", "arguments": {} }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(stdio_call["ok"], true);
    assert_eq!(stdio_call["content"][0]["text"], "stdio-pong");

    let instances_resp: Value = http_client
        .get(format!("{base}/api/v1/instances"))
        .bearer_auth(admin_token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let has_playground_session_inst =
        instances_resp["items"]
            .as_array()
            .unwrap()
            .iter()
            .any(|inst| {
                inst["key"]
                    .as_str()
                    .is_some_and(|k| k.starts_with("session:playground-"))
            });
    assert!(
        !has_playground_session_inst,
        "session-scoped playground instance must be stopped immediately"
    );

    // Verify playground execution does not fabricate overview clients or pollute the calls table
    let overview: Value = http_client
        .get(format!("{base}/api/v1/overview"))
        .bearer_auth(admin_token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(overview["onlineSessions"], 0);
    assert_eq!(overview["activeClients"], json!([]));
    assert!(overview["recentCall"].is_null());

    let calls_resp: Value = http_client
        .get(format!("{base}/api/v1/calls"))
        .bearer_auth(admin_token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(calls_resp["items"], json!([]));

    gw.shutdown().await;
}

// ==================== Token estimation, scoped overrides, conflicts, and orphans ====================

#[tokio::test]
async fn req006_token_estimation_three_tier_overrides_conflicts_and_orphans() {
    let upstream_addr = start_dynamic_http_upstream(vec![
        make_tool(
            "search_issues",
            "Search repository issues with extensive markdown documentation and verbose upstream parameters",
        ),
        make_tool("create_issue", "Create a new repository issue"),
    ])
    .await;

    let mut global = GlobalManifest::default();
    global.upstreams.insert(
        "gh".into(),
        UpstreamDef {
            transport: TransportKind::Http,
            url: Some(format!("http://{upstream_addr}/mcp")),
            ..Default::default()
        },
    );
    let h = TestGatewayHarness::start(global, vec![]).await;

    // Probe to populate SQLite tool catalog cache
    let (st, probe) = h
        .admin_json(
            reqwest::Method::POST,
            "/upstreams/test",
            Some(json!({ "scope": "global", "name": "gh" })),
        )
        .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(probe["ok"], true);

    // Verify service-level and tool-level token estimates
    let (_, detail_all) = h
        .admin_json(reqwest::Method::GET, "/upstreams/global/gh", None)
        .await;
    let total_both = detail_all["estimatedTokens"].as_u64().unwrap();
    let tools_arr = detail_all["tools"].as_array().unwrap();
    let create_tokens = tools_arr
        .iter()
        .find(|t| t["originalName"] == "create_issue")
        .unwrap()["estimatedTokens"]
        .as_u64()
        .unwrap();
    let remain_tokens = tools_arr
        .iter()
        .find(|t| t["originalName"] != "create_issue")
        .unwrap()["estimatedTokens"]
        .as_u64()
        .unwrap();
    assert_eq!(total_both, create_tokens + remain_tokens);
    assert_eq!(detail_all["tools"][0]["overrideSource"], "upstream");

    // After denying create_issue, service token totals include only enabled tools
    let mut def_denied = UpstreamDef {
        transport: TransportKind::Http,
        url: Some(format!("http://{upstream_addr}/mcp")),
        tools: ToolFilterRules {
            allow: vec![],
            deny: vec!["create_issue".into()],
        },
        ..Default::default()
    };
    let (st, _) = h
        .admin_json(
            reqwest::Method::PUT,
            "/upstreams/global/gh",
            Some(json!({ "definition": def_denied })),
        )
        .await;
    assert_eq!(st, StatusCode::OK);
    let (_, detail_one) = h
        .admin_json(reqwest::Method::GET, "/upstreams/global/gh", None)
        .await;
    assert_eq!(
        detail_one["estimatedTokens"].as_u64().unwrap(),
        remain_tokens
    );

    // Re-enable all tools
    def_denied.tools.deny.clear();
    let (st, _) = h
        .admin_json(
            reqwest::Method::PUT,
            "/upstreams/global/gh",
            Some(json!({ "definition": def_denied })),
        )
        .await;
    assert_eq!(st, StatusCode::OK);

    // Connect two clients (Claude Code and Cursor) to verify saving overrides pushes list_changed
    let (claude_cli, claude_notif) = connect_recording_agent(
        &format!("{}/gateway", h.base_url),
        &h.entry_token,
        "Claude Code",
    )
    .await
    .unwrap();
    let (cursor_cli, cursor_notif) =
        connect_recording_agent(&format!("{}/gateway", h.base_url), &h.entry_token, "Cursor")
            .await
            .unwrap();

    // Reject invalid alias suffixes (^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$)
    let too_long = "a".repeat(65);
    for bad_alias in [
        "bad name",
        "bad/name",
        "-leading",
        "中文别名",
        too_long.as_str(),
    ] {
        let (st, _) = h
            .admin_json(
                reqwest::Method::PUT,
                "/upstreams/global/gh/tools/search_issues/overrides",
                Some(json!({
                    "scopeType": "default",
                    "aliasSuffix": bad_alias
                })),
            )
            .await;
        assert_eq!(st, StatusCode::BAD_REQUEST, "must reject alias {bad_alias}");
    }

    // Save two-tier scoped overrides: default + client(cursor)
    let (st, _) = h
        .admin_json(
            reqwest::Method::PUT,
            "/upstreams/global/gh/tools/search_issues/overrides",
            Some(json!({
                "scopeType": "default",
                "aliasSuffix": "find_issues",
                "description": "Default concise"
            })),
        )
        .await;
    assert_eq!(st, StatusCode::OK);

    let (st, _) = h
        .admin_json(
            reqwest::Method::PUT,
            "/upstreams/global/gh/tools/search_issues/overrides",
            Some(json!({
                "scopeType": "client",
                "scopeId": "cursor",
                "aliasSuffix": "issues"
            })),
        )
        .await;
    assert_eq!(st, StatusCode::OK);

    // Verify live conflict preview and save rejection (409 identifying conflicting tool)
    let (st, preview_conflict) = h
        .admin_json(
            reqwest::Method::POST,
            "/upstreams/global/gh/tools/create_issue/overrides/preview",
            Some(json!({
                "scopeType": "default",
                "aliasSuffix": "find_issues"
            })),
        )
        .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(preview_conflict["valid"], false);
    assert_eq!(preview_conflict["conflict"], true);
    assert!(
        preview_conflict["error"]
            .as_str()
            .unwrap()
            .contains("search_issues")
    );

    let (st, conflict_save) = h
        .admin_json(
            reqwest::Method::PUT,
            "/upstreams/global/gh/tools/create_issue/overrides",
            Some(json!({
                "scopeType": "client",
                "scopeId": "cursor",
                "aliasSuffix": "issues"
            })),
        )
        .await;
    assert_eq!(st, StatusCode::CONFLICT);
    assert!(
        conflict_save["error"]
            .as_str()
            .unwrap()
            .contains("search_issues")
    );

    // Verify client-side merge precedence: client > default > upstream original
    let claude_tools = claude_cli.peer().list_all_tools().await.unwrap();
    let claude_search = claude_tools
        .iter()
        .find(|t| t.name.as_ref() == "gh__find_issues")
        .expect("Claude should receive default alias gh__find_issues");
    assert_eq!(
        claude_search.description.as_deref(),
        Some("Default concise")
    );

    let cursor_tools = cursor_cli.peer().list_all_tools().await.unwrap();
    let cursor_search = cursor_tools
        .iter()
        .find(|t| t.name.as_ref() == "gh__issues")
        .expect("Cursor should receive client alias gh__issues");
    assert_eq!(
        cursor_search.description.as_deref(),
        Some("Default concise")
    );

    // Verify tools/call transparently resolves aliases back to original upstream tool names
    let call_res = cursor_cli
        .peer()
        .call_tool(CallToolRequestParams::new("gh__issues"))
        .await
        .unwrap();
    assert_eq!(
        call_res.content[0].as_text().unwrap().text.as_str(),
        "called:search_issues"
    );

    // Verify notifications/tools/list_changed was broadcast
    wait_until(
        Duration::from_secs(3),
        Duration::from_millis(20),
        "tools/list_changed",
        || async {
            (claude_notif.load(Ordering::SeqCst) > 0 && cursor_notif.load(Ordering::SeqCst) > 0)
                .then_some(())
        },
    )
    .await;

    // Verify token count drops significantly after saving concise description override
    let override_view = h
        .admin_get("/upstreams/global/gh/tools/search_issues/overrides?clientId=cursor")
        .await;
    let eff = &override_view["effective"];
    assert_eq!(eff["effectiveName"], "gh__issues");
    assert_eq!(eff["overrideSource"], "client");
    assert!(
        eff["estimatedTokens"].as_u64().unwrap() < eff["originalEstimatedTokens"].as_u64().unwrap()
    );

    // Verify orphaned override detection and one-click cleanup
    let (st, _) = h
        .admin_json(
            reqwest::Method::PUT,
            "/upstreams/global/gh/tools/deleted_upstream_tool/overrides",
            Some(json!({
                "scopeType": "default",
                "description": "Stale override"
            })),
        )
        .await;
    assert_eq!(st, StatusCode::OK);
    let svc_ov = h.admin_get("/upstreams/global/gh/overrides").await;
    assert_eq!(svc_ov["orphanedCount"], 1);
    let (st, cleaned) = h
        .admin_json(
            reqwest::Method::DELETE,
            "/upstreams/global/gh/overrides/orphaned",
            None,
        )
        .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(cleaned["removed"], 1);

    let _ = claude_cli.cancel().await;
    let _ = cursor_cli.cancel().await;
    h.shutdown().await;
}

// ==================== Override delete conflicts, rename chains, cascade cleanup, and reserved names ====================

#[tokio::test]
async fn wave4a_p1_08_p1_09_p1_10_p2_05_overrides_delete_conflict_chain_call_cascade_and_reserved()
{
    let long_orig = "very_long_original_tool_name_for_budget_truncation_case";
    let upstream_addr = start_echo_http_upstream(vec![
        make_tool("alpha", "Original alpha"),
        make_tool("beta", "Original beta"),
        make_tool(long_orig, "Original long tool"),
    ])
    .await;

    let mut global = GlobalManifest::default();
    global.upstreams.insert(
        "demo".into(),
        UpstreamDef {
            transport: TransportKind::Http,
            url: Some(format!("http://{upstream_addr}/mcp")),
            ..Default::default()
        },
    );

    global.upstreams.insert(
        "p-svc".into(),
        with_selected(
            UpstreamDef {
                transport: TransportKind::Http,
                url: Some(format!("http://{upstream_addr}/mcp")),
                ..Default::default()
            },
            &["proj-del"],
        ),
    );
    let proj_manifest = ProjectManifest {
        name: "Cascade Proj".into(),
        root: tempfile::tempdir()
            .unwrap()
            .path()
            .to_string_lossy()
            .replace('\\', "/"),
        ..Default::default()
    };

    let mut cfg = AppConfig::generate_default();
    cfg.tool_name_budget = 32;

    let h = GatewayHarness::start_with_cfg(cfg, global, vec![("proj-del", proj_manifest)]).await;

    // Probe to seed catalog cache
    let (st_t1, _) = h
        .admin_json(
            reqwest::Method::POST,
            "/upstreams/test",
            Some(json!({ "scope": "global", "name": "demo" })),
        )
        .await;
    assert_eq!(st_t1, StatusCode::OK);
    let (st_t2, _) = h
        .admin_json(
            reqwest::Method::POST,
            "/upstreams/test",
            Some(json!({ "scope": "proj-del", "name": "p-svc" })),
        )
        .await;
    assert_eq!(st_t2, StatusCode::OK);

    // Reject creating an upstream named zevan
    let (st_zevan, _) = h
        .admin_json(
            reqwest::Method::POST,
            "/upstreams",
            Some(json!({
                "scope": "global",
                "name": "zevan",
                "definition": {
                    "transport": "http",
                    "url": format!("http://{upstream_addr}/mcp")
                }
            })),
        )
        .await;
    assert_eq!(st_zevan, StatusCode::BAD_REQUEST);

    // Verify validate_tool_override_conflicts blocks collisions with built-in meta-tools
    let reserved_candidate = vec![ToolOverrideRecord {
        service_id: "zevan".into(),
        original_tool_name: "foo".into(),
        scope_type: OverrideScopeType::Default,
        scope_id: None,
        alias_suffix: Some("use_project".into()),
        description: None,
        updated_at: 1_700_000_000,
    }];
    let reserved_err =
        validate_tool_override_conflicts(&reserved_candidate, "global", "zevan", &[], 64);
    assert!(
        reserved_err.is_err(),
        "must reject override colliding with built-in zevan__use_project"
    );

    // Configure rename chain beta -> gamma and alpha -> beta; deleting beta override must return 409
    let (st_b, _) = h
        .admin_json(
            reqwest::Method::PUT,
            "/upstreams/global/demo/tools/beta/overrides",
            Some(json!({ "scopeType": "default", "aliasSuffix": "gamma" })),
        )
        .await;
    assert_eq!(st_b, StatusCode::OK);
    let (st_a, _) = h
        .admin_json(
            reqwest::Method::PUT,
            "/upstreams/global/demo/tools/alpha/overrides",
            Some(json!({ "scopeType": "default", "aliasSuffix": "beta" })),
        )
        .await;
    assert_eq!(st_a, StatusCode::OK);

    let (st_del_conflict, del_body) = h
        .admin_json(
            reqwest::Method::DELETE,
            "/upstreams/global/demo/tools/beta/overrides?scopeType=default",
            None,
        )
        .await;
    assert_eq!(
        st_del_conflict,
        StatusCode::CONFLICT,
        "deleting beta override would collide with alpha->beta: {del_body}"
    );
    assert_eq!(
        h.gw.state
            .current_snapshot()
            .config
            .data
            .tool_overrides
            .len(),
        2,
        "rejected delete must leave tool_overrides untouched"
    );

    // Configure an oversized alias to trigger tool_name_budget=32 truncation
    let long_alias = "super_long_custom_alias_suffix_exceeding_budget";
    let (st_long, _) = h
        .admin_json(
            reqwest::Method::PUT,
            &format!("/upstreams/global/demo/tools/{long_orig}/overrides"),
            Some(json!({ "scopeType": "default", "aliasSuffix": long_alias })),
        )
        .await;
    assert_eq!(st_long, StatusCode::OK);

    // Connect an MCP client to verify bare-name chain call, truncated alias call, and renamed-tool diagnostics
    let (cli, _) =
        connect_recording_agent(&format!("{}/gateway", h.base_url), &h.entry_token, "Cursor")
            .await
            .unwrap();

    // Bare name "beta" routes unambiguously to upstream tool alpha
    let res_chain = cli
        .peer()
        .call_tool(
            CallToolRequestParams::new("zevan__call_tool").with_arguments(
                json!({ "tool": "beta", "arguments": {} })
                    .as_object()
                    .cloned()
                    .unwrap(),
            ),
        )
        .await
        .unwrap();
    let chain_text = format!("{res_chain:?}");
    assert!(
        chain_text.contains("called:alpha"),
        "bare tool 'beta' must route to upstream 'alpha' without ambiguity: {chain_text}"
    );

    // Full alias_suffix remains callable via zevan__call_tool even after budget truncation
    let res_long = cli
        .peer()
        .call_tool(
            CallToolRequestParams::new("zevan__call_tool").with_arguments(
                json!({ "tool": long_alias, "arguments": {} })
                    .as_object()
                    .cloned()
                    .unwrap(),
            ),
        )
        .await
        .unwrap();
    let long_text = format!("{res_long:?}");
    assert!(
        long_text.contains(&format!("called:{long_orig}")),
        "truncated long alias_suffix must remain callable: {long_text}"
    );

    // Calling the old name demo__alpha returns an accurate diagnostic naming demo__beta
    let old_err = cli
        .peer()
        .call_tool(CallToolRequestParams::new("demo__alpha"))
        .await
        .unwrap_err();
    let old_err_text = old_err.to_string();
    assert!(
        old_err_text.contains("was renamed to") && old_err_text.contains("demo__beta"),
        "calling old name of renamed tool must report new exposed name: {old_err_text}"
    );

    let _ = cli.cancel().await;

    // Cascade-clean tool_overrides when deleting projects and upstreams
    let (st_proj_ov, _) = h
        .admin_json(
            reqwest::Method::PUT,
            "/upstreams/proj-del/p-svc/tools/alpha/overrides",
            Some(json!({ "scopeType": "default", "description": "proj desc" })),
        )
        .await;
    assert_eq!(st_proj_ov, StatusCode::OK);
    let (st_del_proj, _) = h
        .admin_json(reqwest::Method::DELETE, "/projects/proj-del", None)
        .await;
    assert_eq!(st_del_proj, StatusCode::OK);
    assert!(
        !h.gw
            .state
            .current_snapshot()
            .config
            .data
            .tool_overrides
            .iter()
            .any(|r| r.service_id.starts_with("proj-del/")),
        "deleting project must cascade-remove its tool overrides"
    );

    // Deleting global upstream demo cascade-cleans all global demo overrides
    let (st_del_up, _) = h
        .admin_json(reqwest::Method::DELETE, "/upstreams/global/demo", None)
        .await;
    assert_eq!(st_del_up, StatusCode::OK);
    assert!(
        !h.gw
            .state
            .current_snapshot()
            .config
            .data
            .tool_overrides
            .iter()
            .any(|r| r.service_id == "demo" || r.service_id == "global/demo"),
        "deleting upstream must cascade-remove its tool overrides"
    );

    h.shutdown().await;
}

// ==================== Token metric consistency across overview, upstreams, and preview ====================

#[tokio::test]
async fn wave4a_p1_11_token_metrics_consistent_across_overview_upstreams_and_preview() {
    let g_addr = start_echo_http_upstream(vec![
        make_tool("t1", "Short desc one"),
        make_tool("t2", "Short desc two"),
    ])
    .await;
    let p_addr = start_echo_http_upstream(vec![
        make_tool("p1", "Project tool one"),
        make_tool("p2", "Project tool two disabled in project"),
    ])
    .await;

    let mut global = GlobalManifest::default();
    global.upstreams.insert(
        "g-svc".into(),
        UpstreamDef {
            transport: TransportKind::Http,
            url: Some(format!("http://{g_addr}/mcp")),
            ..Default::default()
        },
    );

    global.upstreams.insert(
        "p-svc".into(),
        with_selected(
            UpstreamDef {
                transport: TransportKind::Http,
                url: Some(format!("http://{p_addr}/mcp")),
                ..Default::default()
            },
            &["proj-tok"],
        ),
    );
    let proj_manifest = ProjectManifest {
        name: "Token Project".into(),
        root: tempfile::tempdir()
            .unwrap()
            .path()
            .to_string_lossy()
            .replace('\\', "/"),
        disabled_tools: vec!["p-svc__p2".into()],
        ..Default::default()
    };

    let h = GatewayHarness::start(global, vec![("proj-tok", proj_manifest)]).await;

    for (scope, name) in [("global", "g-svc"), ("proj-tok", "p-svc")] {
        let (st, _) = h
            .admin_json(
                reqwest::Method::POST,
                "/upstreams/test",
                Some(json!({ "scope": scope, "name": name })),
            )
            .await;
        assert_eq!(st, StatusCode::OK);
    }

    // Add a verbose default override and verify overview, upstreams list, and global preview report identical tokens
    let long_desc = "Detailed default override description ".repeat(15);
    let (st_ov, _) = h
        .admin_json(
            reqwest::Method::PUT,
            "/upstreams/global/g-svc/tools/t1/overrides",
            Some(json!({
                "scopeType": "default",
                "description": long_desc
            })),
        )
        .await;
    assert_eq!(st_ov, StatusCode::OK);

    let (_, overview) = h.admin_json(reqwest::Method::GET, "/overview", None).await;
    let (_, upstreams_default) = h.admin_json(reqwest::Method::GET, "/upstreams", None).await;
    let (_, p_detail) = h
        .admin_json(reqwest::Method::GET, "/upstreams/proj-tok/p-svc", None)
        .await;
    let (_, global_preview) = h
        .admin_json(reqwest::Method::GET, "/preview/global", None)
        .await;
    let (_, proj_preview) = h
        .admin_json(reqwest::Method::GET, "/projects/proj-tok/preview", None)
        .await;

    // Verify overview exposes selfMemoryBytes and omits removed legacy profile fields
    assert!(overview.get("selfMemoryBytes").is_some());
    assert!(overview.get("profiles").is_none());
    assert!(overview.get("activeProfileId").is_none());
    #[cfg(any(target_os = "windows", target_os = "linux"))]
    assert!(
        overview["selfMemoryBytes"].as_u64().unwrap_or(0) > 0,
        "overview.selfMemoryBytes should report positive gateway RSS"
    );

    let ov_g = overview["servers"]
        .as_array()
        .unwrap()
        .iter()
        .find(|s| s["scope"] == "global" && s["name"] == "g-svc")
        .unwrap();
    let ov_p = overview["servers"]
        .as_array()
        .unwrap()
        .iter()
        .find(|s| s["scope"] == "proj-tok" && s["name"] == "p-svc")
        .unwrap();
    let up_g_def = upstreams_default["items"]
        .as_array()
        .unwrap()
        .iter()
        .find(|s| s["scope"] == "global" && s["name"] == "g-svc")
        .unwrap();
    let up_p = upstreams_default["items"]
        .as_array()
        .unwrap()
        .iter()
        .find(|s| s["scope"] == "global" && s["name"] == "p-svc")
        .unwrap();

    let g_tokens = up_g_def["estimatedTokens"].as_u64().unwrap();
    assert!(g_tokens > up_g_def["originalEstimatedTokens"].as_u64().unwrap());
    assert_eq!(ov_g["estimatedTokens"], g_tokens);

    // Global preview token sum matches g_tokens
    let global_preview_tokens: u64 = global_preview["tools"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|t| t["upstream"] == "g-svc")
        .map(|t| t["estimatedTokens"].as_u64().unwrap())
        .sum();
    assert_eq!(global_preview_tokens, g_tokens);

    // Project views deduct project.disabled_tools while unified service list keeps service-level count
    assert_eq!(up_p["exposedTools"], 2);
    assert_eq!(ov_p["toolCount"], 1);
    assert_eq!(proj_preview["totalTools"], 1);
    let p_tokens = ov_p["estimatedTokens"].as_u64().unwrap();
    assert_eq!(proj_preview["estimatedTokens"], p_tokens);
    let proj_preview_tokens: u64 = proj_preview["tools"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|t| t["upstream"] == "p-svc" && t["enabled"] == true)
        .map(|t| t["estimatedTokens"].as_u64().unwrap())
        .sum();
    assert_eq!(proj_preview_tokens, p_tokens);

    // overview.tokenSummary breakdown matches global and project totals
    assert_eq!(overview["tokenSummary"]["globalEnabledTokens"], g_tokens);
    assert_eq!(overview["tokenSummary"]["projectEnabledTokens"], p_tokens);
    assert_eq!(
        overview["tokenSummary"]["totalEnabledTokens"],
        g_tokens + p_tokens
    );

    // Project upstream detail tools[] carries projectDisabled flag
    let p2_detail = p_detail["tools"]
        .as_array()
        .unwrap()
        .iter()
        .find(|t| t["originalName"] == "p2")
        .unwrap();
    assert_eq!(p2_detail["projectDisabled"], true);

    h.shutdown().await;
}
