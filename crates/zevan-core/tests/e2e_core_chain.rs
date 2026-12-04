#![allow(clippy::unwrap_used)]

//! zevan 核心链路端到端验证
//! 覆盖安全隔离、探测缓存、可见性与传输转发

use std::{collections::BTreeMap, fs, net::SocketAddr, sync::Arc, time::Duration};

use axum::{
    Json, Router,
    extract::{Request, State as AxumState},
    http::StatusCode,
    middleware::{self, Next},
    response::{
        IntoResponse, Response,
        sse::{Event, Sse},
    },
    routing::{get, post},
};
use indexmap::IndexMap;
use rmcp::{
    ClientHandler, RoleClient, ServerHandler,
    model::{
        CallToolRequestParams, CallToolResponse, CallToolResult, ClientCapabilities, ClientConfig,
        ContentBlock, Implementation, ListToolsResult, PaginatedRequestParams, ProtocolVersion,
        ServerCapabilities, ServerConfig, Tool,
    },
    service::{ClientLifecycleMode, ClientServiceExt, RequestContext},
    transport::{
        StreamableHttpClientTransport,
        streamable_http_client::StreamableHttpClientTransportConfig,
        streamable_http_server::{
            StreamableHttpServerConfig, StreamableHttpService, session::local::LocalSessionManager,
        },
    },
};
use serde_json::{Value, json};
use tokio::{net::TcpListener, sync::mpsc};
use tokio_stream::wrappers::ReceiverStream;
use zevan_core::{
    GatewayStartOptions,
    config::{
        AgentVisibilityRules, AppConfig, DataPaths, EntryToken, GlobalManifest, ProjectManifest,
        ShareScope, ToolFilterRules, TransportKind, UpstreamDef,
    },
    start_gateway, start_gateway_with_options,
};

/// 构造测试用调用记录基线
fn test_call_record_base(
    status: zevan_core::store::CallStatus,
) -> zevan_core::store::NewCallRecord<'static> {
    zevan_core::store::NewCallRecord {
        session_id: "",
        project: "",
        agent: "",
        upstream: "",
        tool: "",
        duration_ms: 0,
        status,
        error: None,
        request_json: None,
        response_json: None,
        request_bytes: None,
        response_bytes: None,
        request_truncated: false,
        response_truncated: false,
    }
}

// ==================== 测试用模拟 Streamable HTTP 上游 ====================

#[derive(Clone)]
struct MockHttpUpstream;

impl ServerHandler for MockHttpUpstream {
    fn get_info(&self) -> ServerConfig {
        let caps = ServerCapabilities::builder().enable_tools().build();
        ServerConfig::new(caps)
            .with_server_info(Implementation::new("mock-http", "1.0.0"))
            .with_instructions("Global HTTP upstream instructions.")
            .with_protocol_version(ProtocolVersion::V_2025_03_26)
    }

    async fn list_tools(
        &self,
        _req: Option<PaginatedRequestParams>,
        _ctx: RequestContext<rmcp::RoleServer>,
    ) -> Result<ListToolsResult, rmcp::ErrorData> {
        let schema = Arc::new(serde_json::Map::from_iter([(
            "type".to_string(),
            json!("object"),
        )]));
        Ok(ListToolsResult::with_all_items(vec![
            Tool::new("ping_global", "Global ping tool", schema.clone()),
            Tool::new("hidden_secret", "Should be filtered by deny rule", schema),
        ]))
    }

    async fn call_tool(
        &self,
        req: CallToolRequestParams,
        _ctx: RequestContext<rmcp::RoleServer>,
    ) -> Result<CallToolResponse, rmcp::ErrorData> {
        Ok(CallToolResponse::Complete(CallToolResult::success(vec![
            ContentBlock::text(format!("pong:{}", req.name)),
        ])))
    }
}

async fn start_mock_http_upstream() -> SocketAddr {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let cfg = StreamableHttpServerConfig::default().disable_allowed_hosts();
    let svc = StreamableHttpService::new(
        || Ok(MockHttpUpstream),
        Arc::new(LocalSessionManager::default()),
        cfg,
    );
    let app = Router::new().route_service("/mcp", svc);
    tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    addr
}

// ==================== 测试用模拟旧版 HTTP+SSE 上游 ====================

// 模拟 SSE 发送端类型
type MockSseSender = mpsc::Sender<Result<Event, std::convert::Infallible>>;

#[derive(Clone)]
struct MockSseState {
    // 活动事件发送端
    tx: Arc<tokio::sync::Mutex<Option<MockSseSender>>>,
}

async fn start_mock_legacy_sse_upstream() -> SocketAddr {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let state = MockSseState {
        tx: Arc::new(tokio::sync::Mutex::new(None)),
    };

    let app = Router::new()
        .route(
            "/sse",
            get(|AxumState(st): AxumState<MockSseState>| async move {
                let (tx, rx) = mpsc::channel(32);
                let _ = tx
                    .send(Ok(Event::default().event("endpoint").data("/message")))
                    .await;
                *st.tx.lock().await = Some(tx);
                Sse::new(ReceiverStream::new(rx))
            }),
        )
        .route(
            "/message",
            post(
                |AxumState(st): AxumState<MockSseState>, Json(msg): Json<Value>| async move {
                    let method = msg.get("method").and_then(Value::as_str).unwrap_or("");
                    let id = msg.get("id").cloned();
                    let reply = match method {
                        "initialize" => Some(json!({
                            "jsonrpc": "2.0",
                            "id": id,
                            "result": {
                                "protocolVersion": "2025-03-26",
                                "capabilities": { "tools": {} },
                                "serverInfo": { "name": "mock-sse", "version": "1.0.0" },
                                "instructions": "Project SSE instructions."
                            }
                        })),
                        "tools/list" => Some(json!({
                            "jsonrpc": "2.0",
                            "id": id,
                            "result": {
                                "tools": [{
                                    "name": "open_file",
                                    "description": "Open file via legacy SSE",
                                    "inputSchema": { "type": "object" }
                                }]
                            }
                        })),
                        "tools/call" => {
                            let arg_path = msg
                                .pointer("/params/arguments/path")
                                .and_then(Value::as_str)
                                .unwrap_or("none");
                            Some(json!({
                                "jsonrpc": "2.0",
                                "id": id,
                                "result": {
                                    "content": [{ "type": "text", "text": format!("opened:{arg_path}") }],
                                    "isError": false
                                }
                            }))
                        }
                        _ => None,
                    };
                    if let Some(resp_json) = reply
                        && let Some(ref sender) = *st.tx.lock().await
                    {
                        let _ = sender
                            .send(Ok(Event::default()
                                .event("message")
                                .data(resp_json.to_string())))
                            .await;
                    }
                    axum::http::StatusCode::ACCEPTED
                },
            ),
        )
        .with_state(state);

    tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    addr
}

// ==================== 模拟 Agent 客户端辅助 ====================

#[derive(Clone)]
struct NamedAgentClient(&'static str);

impl ClientHandler for NamedAgentClient {
    fn get_info(&self) -> ClientConfig {
        let mut cfg = ClientConfig::new(
            ClientCapabilities::default(),
            Implementation::new(self.0, "1.0.0"),
        );
        cfg.protocol_version = ProtocolVersion::V_2025_03_26;
        cfg
    }
}

async fn connect_agent(
    url: &str,
    entry_token: &str,
    client_name: &'static str,
) -> Result<rmcp::service::RunningService<RoleClient, NamedAgentClient>, String> {
    let cfg = StreamableHttpClientTransportConfig::with_uri(url.to_string())
        .auth_header(entry_token.to_string());
    let transport = StreamableHttpClientTransport::with_client(reqwest::Client::new(), cfg);
    NamedAgentClient(client_name)
        .serve_with_lifecycle(transport, ClientLifecycleMode::Initialize)
        .await
        .map_err(|e| e.to_string())
}

#[tokio::test]
async fn core_gateway_end_to_end_verification() {
    let temp_dir = tempfile::tempdir().unwrap();

    // 准备返回子进程真实 PID 的最小化 Node stdio MCP 脚本
    let stdio_script = temp_dir.path().join("mock_stdio_mcp.mjs");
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
        serverInfo: { name: 'mock-stdio', version: '1.0.0' }
      }
    }) + '\n');
  } else if (msg.method === 'tools/list') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0', id: msg.id,
      result: { tools: [{ name: 'whoami', description: 'Return worker PID', inputSchema: { type: 'object' } }] }
    }) + '\n');
  } else if (msg.method === 'tools/call') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0', id: msg.id,
      result: { content: [{ type: 'text', text: `pid:${process.pid}` }], isError: false }
    }) + '\n');
  }
});
"#,
    )
    .unwrap();

    let http_up_addr = start_mock_http_upstream().await;
    let sse_up_addr = start_mock_legacy_sse_upstream().await;

    // 为网关挑选空闲本地端口并写入初始配置
    let probe_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let gw_port = probe_listener.local_addr().unwrap().port();
    drop(probe_listener);

    let data_dir = temp_dir.path().join("data");
    let paths = DataPaths::from_root(data_dir.clone());
    paths.ensure_dirs().unwrap();

    let admin_token = "zv_adm_test_secret_123456";
    let entry_token = "zv_ent_test_secret_654321";

    let mut cfg = AppConfig::generate_default();
    cfg.listen = format!("127.0.0.1:{gw_port}");
    cfg.admin_token = admin_token.to_string();
    cfg.entry_tokens = vec![EntryToken {
        name: "default".into(),
        token: entry_token.to_string(),
        agent: None,
        client_kind: None,
        color: None,
    }];
    fs::write(&paths.config_file, serde_json::to_vec_pretty(&cfg).unwrap()).unwrap();

    // 仅对 claude-code 开放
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
            agents: AgentVisibilityRules {
                only: vec!["claude-code".into()],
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

    // demo 清单含 project 复用 SSE 与 session 隔离 stdio 上游
    let demo_root = temp_dir.path().join("demo-repo");
    fs::create_dir_all(&demo_root).unwrap();
    let mut demo_upstreams = IndexMap::new();
    demo_upstreams.insert(
        "ij-sse".into(),
        UpstreamDef {
            transport: TransportKind::Sse,
            url: Some(format!("http://{sse_up_addr}/sse")),
            share: Some(ShareScope::Project),
            startup_timeout_sec: Some(15),
            ..Default::default()
        },
    );
    demo_upstreams.insert(
        "echo-cli".into(),
        UpstreamDef {
            command: Some("node".into()),
            args: vec![stdio_script.to_string_lossy().to_string()],
            cwd: Some("${projectRoot}".into()),
            share: Some(ShareScope::Session),
            startup_timeout_sec: Some(15),
            ..Default::default()
        },
    );
    let demo_manifest = ProjectManifest {
        name: "Demo App".into(),
        root: demo_root.to_string_lossy().replace('\\', "/"),
        upstreams: demo_upstreams,
        ..Default::default()
    };
    fs::write(
        paths.project_file("demo"),
        serde_json::to_vec_pretty(&demo_manifest).unwrap(),
    )
    .unwrap();

    // 启动网关，下文显式调用测试连接探测单槽位 MockSseState
    let gw = start_gateway_with_options(
        Some(data_dir),
        GatewayStartOptions {
            startup_probe: false,
            ..Default::default()
        },
    )
    .await
    .expect("start gateway");
    let base = format!("http://{}", gw.listen_addr);
    let http_client = reqwest::Client::new();

    // 校验 `/mcp` 404、无令牌 401、跨源 403 与令牌隔离
    let removed_mcp = http_client
        .post(format!("{base}/mcp"))
        .bearer_auth(entry_token)
        .send()
        .await
        .unwrap();
    assert_eq!(removed_mcp.status().as_u16(), 404);

    let no_auth = http_client
        .post(format!("{base}/gateway"))
        .send()
        .await
        .unwrap();
    assert_eq!(no_auth.status().as_u16(), 401);

    let bad_origin = http_client
        .get(format!("{base}/health"))
        .header("Origin", "http://evil.example.com")
        .send()
        .await
        .unwrap();
    assert_eq!(bad_origin.status().as_u16(), 403);

    let wrong_token_admin = http_client
        .get(format!("{base}/api/v1/overview"))
        .bearer_auth(entry_token)
        .send()
        .await
        .unwrap();
    assert_eq!(wrong_token_admin.status().as_u16(), 401);

    // 未登记项目标识应拒绝握手并记入待处理列表，且不登记在线会话或污染活跃项目
    let bad_proj = connect_agent(
        &format!("{base}/gateway?project=not-registered"),
        entry_token,
        "claude-code",
    )
    .await;
    assert!(
        bad_proj.is_err(),
        "unregistered project must fail initialize"
    );
    let overview_after_bad_proj: Value = http_client
        .get(format!("{base}/api/v1/overview"))
        .bearer_auth(admin_token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(
        overview_after_bad_proj["onlineSessions"], 0,
        "unregistered project must not increment onlineSessions: {overview_after_bad_proj}"
    );
    let active_projects_after_bad: Vec<&str> = overview_after_bad_proj["activeProjectIds"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(Value::as_str)
        .collect();
    assert!(
        !active_projects_after_bad.contains(&"not-registered"),
        "unregistered project must not pollute activeProjectIds: {active_projects_after_bad:?}"
    );

    // 测试连接三上游，写目录缓存且不常驻实例
    for (scope, name) in [
        ("global", "glob-http"),
        ("demo", "ij-sse"),
        ("demo", "echo-cli"),
    ] {
        let resp: Value = http_client
            .post(format!("{base}/api/v1/upstreams/test"))
            .bearer_auth(admin_token)
            .json(&json!({ "scope": scope, "name": name }))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(
            resp["ok"], true,
            "test connection failed for {scope}/{name}: {resp}"
        );
    }

    let health_before: Value = http_client
        .get(format!("{base}/health"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(
        health_before["runningInstances"], 0,
        "probe must stop instances immediately"
    );

    // 全局入口对 claude-code 自动路由，暴露元与全局工具
    let mut claude_global = connect_agent(&format!("{base}/gateway"), entry_token, "claude-code")
        .await
        .expect("connect claude global");
    let global_tools = claude_global.peer().list_all_tools().await.unwrap();
    let global_names: Vec<&str> = global_tools.iter().map(|t| t.name.as_ref()).collect();
    assert_eq!(
        global_names,
        vec![
            "zevan__use_project",
            "zevan__call_tool",
            "glob-http__ping_global"
        ]
    );

    // demo 会话不继承全局，仅见项目专属工具与 instructions
    let mut claude_demo = connect_agent(
        &format!("{base}/gateway?project=demo"),
        entry_token,
        "claude-code",
    )
    .await
    .expect("connect claude demo");
    let demo_instr = claude_demo
        .peer()
        .peer_info()
        .and_then(|i| i.instructions.clone())
        .unwrap_or_default();
    assert!(
        !demo_instr.contains("## glob-http") && demo_instr.contains("## ij-sse"),
        "project must strictly isolate global upstream, got: {demo_instr}"
    );
    let demo_tools = claude_demo.peer().list_all_tools().await.unwrap();
    let demo_names: Vec<&str> = demo_tools.iter().map(|t| t.name.as_ref()).collect();
    assert_eq!(demo_names, vec!["ij-sse__open_file", "echo-cli__whoami"]);
    assert!(
        claude_demo
            .peer()
            .call_tool(CallToolRequestParams::new("glob-http__ping_global"))
            .await
            .is_err(),
        "project session must reject global-only tool calls"
    );

    // demo 项目会话对 codex 同样仅见项目级两个工具
    let mut codex_demo = connect_agent(
        &format!("{base}/gateway?project=demo"),
        entry_token,
        "codex-mcp-client",
    )
    .await
    .expect("connect codex demo");
    let codex_tools = codex_demo.peer().list_all_tools().await.unwrap();
    let codex_names: Vec<&str> = codex_tools.iter().map(|t| t.name.as_ref()).collect();
    assert_eq!(codex_names, vec!["ij-sse__open_file", "echo-cli__whoami"]);

    // 转发工具调用并验证三类传输与 session 级隔离
    let res_http = claude_global
        .peer()
        .call_tool(CallToolRequestParams::new("glob-http__ping_global"))
        .await
        .unwrap();
    assert_eq!(
        res_http.content[0].as_text().unwrap().text,
        "pong:ping_global"
    );

    let mut sse_call = CallToolRequestParams::new("ij-sse__open_file");
    sse_call.arguments = Some(serde_json::Map::from_iter([(
        "path".into(),
        json!("src/main.rs"),
    )]));
    let res_sse = claude_demo.peer().call_tool(sse_call).await.unwrap();
    assert_eq!(
        res_sse.content[0].as_text().unwrap().text,
        "opened:src/main.rs"
    );

    let pid_claude_1 = claude_demo
        .peer()
        .call_tool(CallToolRequestParams::new("echo-cli__whoami"))
        .await
        .unwrap()
        .content[0]
        .as_text()
        .unwrap()
        .text
        .clone();
    let pid_claude_2 = claude_demo
        .peer()
        .call_tool(CallToolRequestParams::new("echo-cli__whoami"))
        .await
        .unwrap()
        .content[0]
        .as_text()
        .unwrap()
        .text
        .clone();
    assert_eq!(
        pid_claude_1, pid_claude_2,
        "same session must reuse stdio PID"
    );

    let pid_codex = codex_demo
        .peer()
        .call_tool(CallToolRequestParams::new("echo-cli__whoami"))
        .await
        .unwrap()
        .content[0]
        .as_text()
        .unwrap()
        .text
        .clone();
    assert_ne!(
        pid_claude_1, pid_codex,
        "different sessions must isolate share=session stdio processes"
    );

    // 关闭 codex 会话，验证其 session 级实例随之回收
    let _ = codex_demo.close().await;
    tokio::time::sleep(Duration::from_millis(200)).await;

    // 核查调用统计与未登记项目审计
    let calls_resp: Value = http_client
        .get(format!("{base}/api/v1/calls?project=demo"))
        .bearer_auth(admin_token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let recorded_calls = calls_resp["items"].as_array().unwrap();
    assert_eq!(
        recorded_calls.len(),
        5,
        "demo session calls must include 4 ok and 1 blocked call"
    );
    assert_eq!(
        recorded_calls
            .iter()
            .filter(|c| c["status"] == "ok")
            .count(),
        4
    );
    assert_eq!(
        recorded_calls
            .iter()
            .filter(|c| c["status"] == "blocked")
            .count(),
        1
    );
    let global_calls_resp: Value = http_client
        .get(format!("{base}/api/v1/calls?project=global"))
        .bearer_auth(admin_token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(
        global_calls_resp["items"].as_array().unwrap().len(),
        1,
        "global session upstream call must be logged under global"
    );

    let overview: Value = http_client
        .get(format!("{base}/api/v1/overview"))
        .bearer_auth(admin_token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(
        overview["pending"]["unregisteredProjects"]
            .as_array()
            .unwrap()
            .iter()
            .any(|item| item["detail"] == "not-registered")
    );

    // 验证 `.mcp.json` 与 `.codex/config.toml` 的配置扫描与冲突检测
    fs::write(
        demo_root.join(".mcp.json"),
        r#"{ "mcpServers": { "docs-mcp": { "type": "http", "url": "http://127.0.0.1:19101/mcp" } } }"#,
    )
    .unwrap();
    fs::create_dir_all(demo_root.join(".codex")).unwrap();
    fs::write(
        demo_root.join(".codex").join("config.toml"),
        "[mcp_servers.docs-mcp]\nurl = \"http://localhost:19102/mcp\"\n",
    )
    .unwrap();

    let scan_resp: Value = http_client
        .post(format!("{base}/api/v1/import/scan"))
        .bearer_auth(admin_token)
        .json(&json!({
            "includeUserFiles": false,
            "projectRoots": [demo_root.to_string_lossy()]
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(scan_resp["candidates"].as_array().unwrap().len(), 2);
    assert_eq!(scan_resp["conflicts"][0]["hasDifference"], true);

    let _ = claude_global.close().await;
    let _ = claude_demo.close().await;
    gw.shutdown().await;
}

// ==================== Streamable HTTP 自定义请求头 X-API-Key 端到端验证 ====================

async fn start_mock_apikey_http_upstream(expected_key: &'static str) -> SocketAddr {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let cfg = StreamableHttpServerConfig::default().disable_allowed_hosts();
    let svc = StreamableHttpService::new(
        || Ok(MockHttpUpstream),
        Arc::new(LocalSessionManager::default()),
        cfg,
    );

    let require_api_key = move |req: Request, next: Next| async move {
        let values: Vec<&str> = req
            .headers()
            .get_all("x-api-key")
            .iter()
            .filter_map(|v| v.to_str().ok())
            .collect();
        if values.len() != 1 || values[0] != expected_key {
            return (
                StatusCode::UNAUTHORIZED,
                format!("missing or invalid X-API-Key (got {} values)", values.len()),
            )
                .into_response();
        }
        let resp: Response = next.run(req).await;
        resp
    };

    let app = Router::new()
        .route_service("/mcp", svc)
        .layer(middleware::from_fn(require_api_key));

    tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    addr
}

#[tokio::test]
async fn streamable_http_custom_api_key_header_verification() {
    let expected_key = "ov_secret_key_xyz";
    let http_up_addr = start_mock_apikey_http_upstream(expected_key).await;

    let temp_dir = tempfile::tempdir().unwrap();
    let data_dir = temp_dir.path().join("data");
    let paths = DataPaths::from_root(data_dir.clone());
    paths.ensure_dirs().unwrap();

    let probe_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let gw_port = probe_listener.local_addr().unwrap().port();
    drop(probe_listener);

    let admin_token = "zv_adm_hdr_secret_123456";
    let entry_token = "zv_ent_hdr_secret_654321";

    let mut cfg = AppConfig::generate_default();
    cfg.listen = format!("127.0.0.1:{gw_port}");
    cfg.admin_token = admin_token.to_string();
    cfg.entry_tokens = vec![EntryToken {
        name: "default".into(),
        token: entry_token.to_string(),
        agent: None,
        client_kind: None,
        color: None,
    }];
    fs::write(&paths.config_file, serde_json::to_vec_pretty(&cfg).unwrap()).unwrap();

    let mut headers = BTreeMap::new();
    headers.insert("X-API-Key".to_string(), expected_key.to_string());

    let mut global_manifest = GlobalManifest::default();
    global_manifest.upstreams.insert(
        "ov-http".into(),
        UpstreamDef {
            title: Some("Memory HTTP".into()),
            transport: TransportKind::Http,
            url: Some(format!("http://{http_up_addr}/mcp")),
            headers,
            share: Some(ShareScope::Global),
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

    // 缺少 X-API-Key 的探测必须返回 401 失败
    let unauth_resp: Value = http_client
        .post(format!("{base}/api/v1/upstreams/test"))
        .bearer_auth(admin_token)
        .json(&json!({
            "scope": "global",
            "name": "ov-http",
            "definition": {
                "transport": "http",
                "url": format!("http://{http_up_addr}/mcp"),
                "headers": {}
            }
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(unauth_resp["ok"], false, "missing X-API-Key must fail");
    let err_msg = unauth_resp["error"].as_str().unwrap_or("");
    assert!(
        err_msg.contains("401") || err_msg.to_lowercase().contains("auth"),
        "expected 401/auth error, got: {err_msg}"
    );

    // 携带正确 X-API-Key 的探测必须成功并拉取工具
    let ok_resp: Value = http_client
        .post(format!("{base}/api/v1/upstreams/test"))
        .bearer_auth(admin_token)
        .json(&json!({ "scope": "global", "name": "ov-http" }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(
        ok_resp["ok"], true,
        "valid X-API-Key must succeed: {ok_resp}"
    );
    assert!(
        ok_resp["tools"]
            .as_array()
            .unwrap()
            .iter()
            .any(|t| t["name"] == "ping_global")
    );

    // 正式会话调用 tools/call 时透传 X-API-Key 且不重复
    let mut client = connect_agent(&format!("{base}/gateway"), entry_token, "claude-code")
        .await
        .expect("connect agent");
    let res = client
        .peer()
        .call_tool(CallToolRequestParams::new("ov-http__ping_global"))
        .await
        .expect("call tool with X-API-Key");
    assert_eq!(res.content[0].as_text().unwrap().text, "pong:ping_global");

    let _ = client.close().await;
    gw.shutdown().await;
}

// ==================== MCP 2026-07-28 resultType 协议兼容与客户端身份优先级验证 ====================

async fn start_raw_legacy_mcp_http_upstream() -> SocketAddr {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();

    let app = Router::new().route(
        "/mcp",
        post(|Json(msg): Json<Value>| async move {
            let method = msg.get("method").and_then(Value::as_str).unwrap_or("");
            let id = msg.get("id").cloned();
            if id.is_none() {
                return StatusCode::ACCEPTED.into_response();
            }
            // 模拟旧版 2025-03-26 MCP 上游，响应不含 resultType
            let body = match method {
                "initialize" => json!({
                    "jsonrpc": "2.0",
                    "id": id,
                    "result": {
                        "protocolVersion": "2025-03-26",
                        "capabilities": { "tools": {} },
                        "serverInfo": { "name": "legacy-ov", "version": "1.0.0" }
                    }
                }),
                "tools/list" => json!({
                    "jsonrpc": "2.0",
                    "id": id,
                    "result": {
                        "tools": [{
                            "name": "find",
                            "description": "Legacy find tool without resultType",
                            "inputSchema": { "type": "object" }
                        }]
                    }
                }),
                "tools/call" => {
                    let tool_name = msg
                        .pointer("/params/name")
                        .and_then(Value::as_str)
                        .unwrap_or("unknown");
                    json!({
                        "jsonrpc": "2.0",
                        "id": id,
                        "result": {
                            "content": [{ "type": "text", "text": format!("legacy-ok:{tool_name}") }],
                            "isError": false
                        }
                    })
                }
                _ => json!({
                    "jsonrpc": "2.0",
                    "id": id,
                    "result": {}
                }),
            };
            Json(body).into_response()
        }),
    );

    tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    addr
}

async fn parse_mcp_http_response(resp: reqwest::Response) -> Value {
    let status = resp.status();
    let ct = resp
        .headers()
        .get("content-type")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_string();
    let text = resp.text().await.unwrap();
    assert!(
        status.is_success(),
        "MCP HTTP call failed with {status} ({ct}): {text}"
    );
    if ct.contains("text/event-stream") {
        let mut last_json = None;
        for line in text.lines() {
            if let Some(payload) = line.strip_prefix("data:") {
                let trimmed = payload.trim();
                if !trimmed.is_empty()
                    && let Ok(v) = serde_json::from_str::<Value>(trimmed)
                {
                    last_json = Some(v);
                }
            }
        }
        last_json.unwrap_or_else(|| panic!("no JSON-RPC data frame in SSE body: {text}"))
    } else {
        serde_json::from_str(&text).unwrap_or_else(|e| panic!("invalid JSON body ({e}): {text}"))
    }
}

#[tokio::test]
async fn protocol_result_type_and_client_identity_verification() {
    let legacy_up_addr = start_raw_legacy_mcp_http_upstream().await;

    let temp_dir = tempfile::tempdir().unwrap();
    let data_dir = temp_dir.path().join("data");
    let paths = DataPaths::from_root(data_dir.clone());
    paths.ensure_dirs().unwrap();

    let probe_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let gw_port = probe_listener.local_addr().unwrap().port();
    drop(probe_listener);

    let admin_token = "zv_adm_proto_secret_123456";
    let default_token = "zv_ent_default_secret_123456";
    let named_token = "zv_ent_antigravity_secret_123456";

    let mut cfg = AppConfig::generate_default();
    cfg.listen = format!("127.0.0.1:{gw_port}");
    cfg.admin_token = admin_token.to_string();
    cfg.entry_tokens = vec![
        EntryToken {
            name: "default".into(),
            token: default_token.to_string(),
            agent: None,
            client_kind: None,
            color: None,
        },
        EntryToken {
            name: "antigravity".into(),
            token: named_token.to_string(),
            agent: None,
            client_kind: None,
            color: None,
        },
    ];
    fs::write(&paths.config_file, serde_json::to_vec_pretty(&cfg).unwrap()).unwrap();

    let mut global_manifest = GlobalManifest::default();
    global_manifest.upstreams.insert(
        "legacy-ov".into(),
        UpstreamDef {
            title: Some("Legacy Memory".into()),
            transport: TransportKind::Http,
            url: Some(format!("http://{legacy_up_addr}/mcp")),
            share: Some(ShareScope::Global),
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

    // 先完成目录探测
    let probe_res: Value = http_client
        .post(format!("{base}/api/v1/upstreams/test"))
        .bearer_auth(admin_token)
        .json(&json!({ "scope": "global", "name": "legacy-ov" }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(probe_res["ok"], true, "probe failed: {probe_res}");

    // 场景 A：2026-07-28 内联客户端配合命名令牌 antigravity
    // 校验网关补齐 `"resultType": "complete"` 且标识记为 antigravity
    let inline_meta = json!({
        "io.modelcontextprotocol/protocolVersion": "2026-07-28",
        "io.modelcontextprotocol/clientInfo": { "name": "antigravity-agent", "version": "1.0.0" },
        "io.modelcontextprotocol/clientCapabilities": {}
    });

    let call_2026_resp = http_client
        .post(format!("{base}/gateway"))
        .bearer_auth(named_token)
        .header("Accept", "application/json, text/event-stream")
        .header("MCP-Protocol-Version", "2026-07-28")
        .header("Mcp-Method", "tools/call")
        .header("Mcp-Name", "legacy-ov__find")
        .json(&json!({
            "jsonrpc": "2.0",
            "id": 101,
            "method": "tools/call",
            "params": {
                "name": "legacy-ov__find",
                "arguments": {},
                "_meta": inline_meta
            }
        }))
        .send()
        .await
        .unwrap();
    let call_2026_json = parse_mcp_http_response(call_2026_resp).await;
    assert_eq!(
        call_2026_json["result"]["resultType"], "complete",
        "2026-07-28 tools/call MUST include resultType=complete, got: {call_2026_json}"
    );
    assert_eq!(
        call_2026_json["result"]["content"][0]["text"],
        "legacy-ok:find"
    );

    // 场景 B：旧版 MCP 2025-03-26 客户端用 default 令牌与未映射 clientInfo.name "MyCustomIDE"
    // 校验旧版响应不带 resultType 且日志保留 MyCustomIDE
    let init_b = http_client
        .post(format!("{base}/gateway"))
        .bearer_auth(default_token)
        .header("Accept", "application/json, text/event-stream")
        .json(&json!({
            "jsonrpc": "2.0",
            "id": 201,
            "method": "initialize",
            "params": {
                "protocolVersion": "2025-03-26",
                "capabilities": {},
                "clientInfo": { "name": "MyCustomIDE", "version": "2.1.0" }
            }
        }))
        .send()
        .await
        .unwrap();
    let sid_b = init_b
        .headers()
        .get("mcp-session-id")
        .expect("mcp-session-id header")
        .to_str()
        .unwrap()
        .to_string();
    let _ = parse_mcp_http_response(init_b).await;

    let _ = http_client
        .post(format!("{base}/gateway"))
        .bearer_auth(default_token)
        .header("Accept", "application/json, text/event-stream")
        .header("Mcp-Session-Id", &sid_b)
        .json(&json!({ "jsonrpc": "2.0", "method": "notifications/initialized" }))
        .send()
        .await
        .unwrap();

    let call_b_resp = http_client
        .post(format!("{base}/gateway"))
        .bearer_auth(default_token)
        .header("Accept", "application/json, text/event-stream")
        .header("Mcp-Session-Id", &sid_b)
        .json(&json!({
            "jsonrpc": "2.0",
            "id": 202,
            "method": "tools/call",
            "params": { "name": "legacy-ov__find", "arguments": {} }
        }))
        .send()
        .await
        .unwrap();
    let call_b_json = parse_mcp_http_response(call_b_resp).await;
    assert!(
        call_b_json["result"].get("resultType").is_none(),
        "legacy 2025-03-26 peer should have resultType stripped, got: {call_b_json}"
    );
    assert_eq!(
        call_b_json["result"]["content"][0]["text"],
        "legacy-ok:find"
    );

    // 场景 C：default 令牌 + 空 clientInfo.name -> 应记录为 "default" 而非 "unknown"
    let init_c = http_client
        .post(format!("{base}/gateway"))
        .bearer_auth(default_token)
        .header("Accept", "application/json, text/event-stream")
        .json(&json!({
            "jsonrpc": "2.0",
            "id": 301,
            "method": "initialize",
            "params": {
                "protocolVersion": "2025-03-26",
                "capabilities": {},
                "clientInfo": { "name": "", "version": "0.0.1" }
            }
        }))
        .send()
        .await
        .unwrap();
    let sid_c = init_c
        .headers()
        .get("mcp-session-id")
        .expect("mcp-session-id header")
        .to_str()
        .unwrap()
        .to_string();
    let _ = parse_mcp_http_response(init_c).await;

    let _ = http_client
        .post(format!("{base}/gateway"))
        .bearer_auth(default_token)
        .header("Accept", "application/json, text/event-stream")
        .header("Mcp-Session-Id", &sid_c)
        .json(&json!({ "jsonrpc": "2.0", "method": "notifications/initialized" }))
        .send()
        .await
        .unwrap();

    let call_c_resp = http_client
        .post(format!("{base}/gateway"))
        .bearer_auth(default_token)
        .header("Accept", "application/json, text/event-stream")
        .header("Mcp-Session-Id", &sid_c)
        .json(&json!({
            "jsonrpc": "2.0",
            "id": 302,
            "method": "tools/call",
            "params": { "name": "legacy-ov__find", "arguments": {} }
        }))
        .send()
        .await
        .unwrap();
    let call_c_json = parse_mcp_http_response(call_c_resp).await;
    assert_eq!(
        call_c_json["result"]["content"][0]["text"],
        "legacy-ok:find"
    );

    // 核查调用日志按客户端筛选与归属
    for expected_client in ["antigravity", "MyCustomIDE", "default"] {
        let calls: Value = http_client
            .get(format!("{base}/api/v1/calls?agent={expected_client}"))
            .bearer_auth(admin_token)
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        let arr = calls["items"].as_array().unwrap();
        assert_eq!(
            arr.len(),
            1,
            "expected 1 call for agent={expected_client}, got: {calls}"
        );
        assert_eq!(arr[0]["agent"], expected_client);
    }

    // 校验 `DELETE /api/v1/calls` 令牌隔离、删除数与总览归零
    let clear_unauth = http_client
        .delete(format!("{base}/api/v1/calls"))
        .bearer_auth(default_token)
        .send()
        .await
        .unwrap();
    assert_eq!(clear_unauth.status().as_u16(), 401);

    let clear_res: Value = http_client
        .delete(format!("{base}/api/v1/calls"))
        .bearer_auth(admin_token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(clear_res["deleted"], 3);

    let calls_after_clear: Value = http_client
        .get(format!("{base}/api/v1/calls"))
        .bearer_auth(admin_token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(calls_after_clear["items"].as_array().unwrap().is_empty());

    let ov_after_clear: Value = http_client
        .get(format!("{base}/api/v1/overview"))
        .bearer_auth(admin_token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(ov_after_clear["callsToday"]["total"], 0);
    assert!(ov_after_clear["recentCall"].is_null());
    assert_eq!(ov_after_clear["entryTokenCount"], 2);

    gw.shutdown().await;
}

// ==================== 项目级单工具 disabledTools 过滤与全局隔离验证 ====================

#[tokio::test]
async fn project_disabled_tools_isolation_verification() {
    let http_up_addr = start_mock_http_upstream().await;

    let temp_dir = tempfile::tempdir().unwrap();
    let data_dir = temp_dir.path().join("data");
    let paths = DataPaths::from_root(data_dir.clone());
    paths.ensure_dirs().unwrap();

    let probe_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let gw_port = probe_listener.local_addr().unwrap().port();
    drop(probe_listener);

    let admin_token = "zv_adm_ptool_secret_123456";
    let entry_token = "zv_ent_ptool_secret_654321";

    let mut cfg = AppConfig::generate_default();
    cfg.listen = format!("127.0.0.1:{gw_port}");
    cfg.admin_token = admin_token.to_string();
    cfg.entry_tokens = vec![EntryToken {
        name: "default".into(),
        token: entry_token.to_string(),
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
            startup_timeout_sec: Some(15),
            ..Default::default()
        },
    );
    fs::write(
        &paths.global_file,
        serde_json::to_vec_pretty(&global_manifest).unwrap(),
    )
    .unwrap();

    let alpha_root = temp_dir.path().join("alpha");
    let beta_root = temp_dir.path().join("beta");
    fs::create_dir_all(&alpha_root).unwrap();
    fs::create_dir_all(&beta_root).unwrap();

    for (pid, pname, proot) in [
        ("alpha", "Alpha", &alpha_root),
        ("beta", "Beta", &beta_root),
    ] {
        let mut proj_upstreams = IndexMap::new();
        proj_upstreams.insert(
            "proj-http".into(),
            UpstreamDef {
                title: Some("Project HTTP".into()),
                transport: TransportKind::Http,
                url: Some(format!("http://{http_up_addr}/mcp")),
                share: Some(ShareScope::Project),
                startup_timeout_sec: Some(15),
                ..Default::default()
            },
        );
        let manifest = ProjectManifest {
            name: pname.into(),
            root: proot.to_string_lossy().replace('\\', "/"),
            upstreams: proj_upstreams,
            ..Default::default()
        };
        fs::write(
            paths.project_file(pid),
            serde_json::to_vec_pretty(&manifest).unwrap(),
        )
        .unwrap();
    }

    let gw = start_gateway(Some(data_dir)).await.expect("start gateway");
    let base = format!("http://{}", gw.listen_addr);
    let http_client = reqwest::Client::new();

    for (scope, name) in [
        ("global", "glob-http"),
        ("alpha", "proj-http"),
        ("beta", "proj-http"),
    ] {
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

    let detail_alpha: Value = http_client
        .get(format!("{base}/api/v1/projects/alpha"))
        .bearer_auth(admin_token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let put_res: Value = http_client
        .put(format!("{base}/api/v1/projects/alpha"))
        .bearer_auth(admin_token)
        .json(&json!({
            "revision": detail_alpha["revision"],
            "name": "Alpha",
            "root": detail_alpha["manifest"]["root"],
            "disabledTools": ["proj-http::hidden_secret"]
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(put_res["ok"], true);

    let preview_alpha: Value = http_client
        .get(format!(
            "{base}/api/v1/projects/alpha/preview?agent=unknown"
        ))
        .bearer_auth(admin_token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(preview_alpha["totalTools"], 1);
    let ptools = preview_alpha["tools"].as_array().unwrap();
    assert_eq!(ptools.len(), 2);
    let hidden_item = ptools
        .iter()
        .find(|t| t["originalName"] == "hidden_secret")
        .unwrap();
    assert_eq!(hidden_item["enabled"], false);
    assert_eq!(hidden_item["toolKey"], "proj-http::hidden_secret");

    let mut alpha_cli = connect_agent(
        &format!("{base}/gateway?project=alpha"),
        entry_token,
        "claude-code",
    )
    .await
    .unwrap();
    let alpha_tools: Vec<String> = alpha_cli
        .peer()
        .list_all_tools()
        .await
        .unwrap()
        .into_iter()
        .map(|t| t.name.to_string())
        .collect();
    assert_eq!(alpha_tools, vec!["proj-http__ping_global"]);

    let mut global_cli = connect_agent(&format!("{base}/gateway"), entry_token, "claude-code")
        .await
        .unwrap();
    let global_tools: Vec<String> = global_cli
        .peer()
        .list_all_tools()
        .await
        .unwrap()
        .into_iter()
        .map(|t| t.name.to_string())
        .collect();
    assert_eq!(
        global_tools,
        vec![
            "zevan__use_project".to_string(),
            "zevan__call_tool".to_string(),
            "glob-http__ping_global".to_string(),
            "glob-http__hidden_secret".to_string(),
        ]
    );

    let mut beta_cli = connect_agent(
        &format!("{base}/gateway?project=beta"),
        entry_token,
        "claude-code",
    )
    .await
    .unwrap();
    let beta_tools: Vec<String> = beta_cli
        .peer()
        .list_all_tools()
        .await
        .unwrap()
        .into_iter()
        .map(|t| t.name.to_string())
        .collect();
    assert_eq!(beta_tools.len(), 2);

    let put_re_enable: Value = http_client
        .put(format!("{base}/api/v1/projects/alpha"))
        .bearer_auth(admin_token)
        .json(&json!({
            "revision": put_res["revision"],
            "name": "Alpha",
            "root": detail_alpha["manifest"]["root"],
            "disabledTools": []
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(put_re_enable["ok"], true);

    let alpha_tools_after: Vec<String> = alpha_cli
        .peer()
        .list_all_tools()
        .await
        .unwrap()
        .into_iter()
        .map(|t| t.name.to_string())
        .collect();
    assert_eq!(alpha_tools_after.len(), 2);

    let _ = alpha_cli.close().await;
    let _ = global_cli.close().await;
    let _ = beta_cli.close().await;
    gw.shutdown().await;
}

// ==================== 令牌色标持久化、总览客户端汇总与 SSE 事件流 ====================

#[tokio::test]
async fn token_color_overview_clients_and_sse_events_verification() {
    use futures::StreamExt;

    let http_up_addr = start_mock_http_upstream().await;

    let temp_dir = tempfile::tempdir().unwrap();
    let data_dir = temp_dir.path().join("data");
    let paths = DataPaths::from_root(data_dir.clone());
    paths.ensure_dirs().unwrap();

    let probe_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let gw_port = probe_listener.local_addr().unwrap().port();
    drop(probe_listener);

    let admin_token = "zv_adm_orbit_secret_123456";
    let default_entry_token = "zv_ent_default_token_3a8c";

    let mut cfg = AppConfig::generate_default();
    cfg.listen = format!("127.0.0.1:{gw_port}");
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

    // 探测上游以便调用工具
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

    // 校验读取 `GET /api/v1/tokens` 自动补齐默认色与尾号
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

    // 创建命名令牌并校验 PATCH 仅改色不轮换密钥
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

    // 旧命名色标返回 400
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

    // 确认密钥未被轮换、颜色与 clientKind 已持久化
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

    // 校验 `/api/v1/events` 鉴权：入口令牌 401，管理令牌 200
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

    // 后台收集 SSE 事件帧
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

    // 等待 SSE 首帧就绪后发起连接、正常与拦截调用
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

    // 尝试调用被 deny 规则隐藏的工具，应触发 call_blocked 事件
    let blocked_res = zcode_cli
        .peer()
        .call_tool(CallToolRequestParams::new("glob-http__hidden_secret"))
        .await;
    assert!(blocked_res.is_err());

    // 核查 /api/v1/overview 的 activeClients、servers 与 recentCall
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

    // 核查 /api/v1/calls 同步附带 clientKind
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

    // 关闭会话确认转为 recent 并广播 session_disconnected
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

// ==================== 调用日志筛选、详情载荷脱敏截断与开关验证 ====================

async fn start_mock_payload_http_upstream() -> SocketAddr {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();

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

    let probe_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let gw_port = probe_listener.local_addr().unwrap().port();
    drop(probe_listener);

    let admin_token = "zv_adm_cdet_secret_123456";
    let zcode_token = "zv_ent_zcode_cdet_123456";
    let claude_token = "zv_ent_claude_cdet_123456";

    let mut cfg = AppConfig::generate_default();
    cfg.listen = format!("127.0.0.1:{gw_port}");
    cfg.admin_token = admin_token.to_string();
    cfg.entry_tokens = vec![
        EntryToken {
            name: "ZCode".into(),
            token: zcode_token.to_string(),
            agent: None,
            client_kind: Some("zcode".into()),
            color: Some("#d36e09".into()),
        },
        EntryToken {
            name: "Claude Code".into(),
            token: claude_token.to_string(),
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
    fs::write(
        &paths.global_file,
        serde_json::to_vec_pretty(&global_manifest).unwrap(),
    )
    .unwrap();

    let mut demo_proj_upstreams = IndexMap::new();
    demo_proj_upstreams.insert(
        "memory".into(),
        UpstreamDef {
            title: Some("Memory Demo".into()),
            transport: TransportKind::Http,
            url: Some(format!("http://{up_addr}/mcp")),
            share: Some(ShareScope::Project),
            startup_timeout_sec: Some(15),
            ..Default::default()
        },
    );
    let demo_proj = ProjectManifest {
        name: "Demo Project".into(),
        root: temp_dir.path().to_string_lossy().replace('\\', "/"),
        upstreams: demo_proj_upstreams,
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

    // 先探测全局与项目上游工具目录
    for scope in ["global", "demo-app"] {
        let probe: Value = http_client
            .post(format!("{base}/api/v1/upstreams/test"))
            .bearer_auth(admin_token)
            .json(&json!({ "scope": scope, "name": "memory" }))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(probe["ok"], true, "probe {scope} failed: {probe}");
    }

    // 全局会话 ZCode 发起携带敏感字段的调用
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

    // 全局会话 ZCode 触发超大 UTF-8 返回体 32 KB 截断
    let _ = zcode_global
        .peer()
        .call_tool(CallToolRequestParams::new("memory__big_blob"))
        .await
        .expect("call big_blob");

    // 项目 demo-app 的 Claude Code 触发工具错误 tool_error
    let mut claude_proj = connect_agent(
        &format!("{base}/gateway?project=demo-app"),
        claude_token,
        "claude-code",
    )
    .await
    .expect("connect claude project");
    let _ = claude_proj
        .peer()
        .call_tool(CallToolRequestParams::new("memory__fail_tool"))
        .await
        .expect("call fail_tool");

    // 校验列表接口省略载荷且 5 个筛选条件准确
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

    // 校验 since 时间范围下限筛选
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

    // 校验单条详情接口：脱敏 + 截断 + 404 + 鉴权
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

    // 关闭 recordCallPayloads 后发起调用，确认载荷不落库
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

// ==================== 拓扑在线态：令牌归并、DELETE 下线与持久订阅 ====================

#[tokio::test]
async fn topology_online_state_and_subscription_lifecycle_verification() {
    use futures::StreamExt;

    let temp_dir = tempfile::tempdir().unwrap();
    let data_dir = temp_dir.path().join("data");
    let paths = DataPaths::from_root(data_dir.clone());
    paths.ensure_dirs().unwrap();

    let probe_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let gw_port = probe_listener.local_addr().unwrap().port();
    drop(probe_listener);

    let admin_token = "zv_adm_online_secret_123456";
    let zcode_token = "zv_ent_zcode_online_9905";
    let ag_token = "zv_ent_antigravity_online_fa41";

    let mut cfg = AppConfig::generate_default();
    cfg.listen = format!("127.0.0.1:{gw_port}");
    cfg.admin_token = admin_token.to_string();
    cfg.entry_tokens = vec![
        EntryToken {
            name: "Zcode".into(),
            token: zcode_token.to_string(),
            agent: Some("zcode".into()),
            client_kind: Some("zcode".into()),
            color: Some("#16a8c5".into()),
        },
        EntryToken {
            name: "Antigravity".into(),
            token: ag_token.to_string(),
            agent: None,
            client_kind: Some("antigravity".into()),
            color: Some("#2ead94".into()),
        },
    ];
    fs::write(&paths.config_file, serde_json::to_vec_pretty(&cfg).unwrap()).unwrap();
    fs::write(
        &paths.global_file,
        serde_json::to_vec_pretty(&GlobalManifest::default()).unwrap(),
    )
    .unwrap();

    let gw = start_gateway(Some(data_dir)).await.expect("start gateway");
    let base = format!("http://{}", gw.listen_addr);
    let http_client = reqwest::Client::new();

    // 订阅管理面 SSE 事件流，验证 session_connected / session_disconnected 实时广播
    let sse_resp = http_client
        .get(format!("{base}/api/v1/events"))
        .bearer_auth(admin_token)
        .send()
        .await
        .unwrap();
    assert_eq!(sse_resp.status().as_u16(), 200);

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
    tokio::time::sleep(Duration::from_millis(80)).await;

    // 场景 1：命名令牌 Zcode 绑定 zcode，仅完成 initialize
    let init_resp = http_client
        .post(format!("{base}/gateway"))
        .bearer_auth(zcode_token)
        .header("Accept", "application/json, text/event-stream")
        .json(&json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "initialize",
            "params": {
                "protocolVersion": "2025-03-26",
                "capabilities": {},
                "clientInfo": { "name": "zcode", "version": "1.0.0" }
            }
        }))
        .send()
        .await
        .unwrap();
    let zcode_sid = init_resp
        .headers()
        .get("mcp-session-id")
        .expect("mcp-session-id header")
        .to_str()
        .unwrap()
        .to_string();
    let _ = parse_mcp_http_response(init_resp).await;

    let ov_after_init: Value = http_client
        .get(format!("{base}/api/v1/overview"))
        .bearer_auth(admin_token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let clients_after_init = ov_after_init["activeClients"].as_array().unwrap();
    let zcode_cards: Vec<&Value> = clients_after_init
        .iter()
        .filter(|c| c["tokenId"] == "Zcode")
        .collect();
    assert_eq!(
        zcode_cards.len(),
        1,
        "Zcode token must merge into exactly one client card without idle duplicate: {ov_after_init}"
    );
    assert_eq!(zcode_cards[0]["name"], "Zcode");
    assert_eq!(zcode_cards[0]["online"], true);
    assert_eq!(zcode_cards[0]["status"], "online");
    assert_eq!(ov_after_init["onlineSessions"], 1);

    // 场景 2：DELETE `/gateway` 下线并广播 session_disconnected
    let del_resp = http_client
        .delete(format!("{base}/gateway"))
        .bearer_auth(zcode_token)
        .header("Mcp-Session-Id", &zcode_sid)
        .send()
        .await
        .unwrap();
    assert!(
        del_resp.status().is_success(),
        "DELETE /gateway failed: {}",
        del_resp.status()
    );
    tokio::time::sleep(Duration::from_millis(80)).await;

    let ov_after_delete: Value = http_client
        .get(format!("{base}/api/v1/overview"))
        .bearer_auth(admin_token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(ov_after_delete["onlineSessions"], 0);
    let zc_offline = ov_after_delete["activeClients"]
        .as_array()
        .unwrap()
        .iter()
        .find(|c| c["tokenId"] == "Zcode")
        .expect("Zcode card must still exist as idle");
    assert_eq!(zc_offline["online"], false);
    assert_eq!(zc_offline["status"], "idle");
    assert!(
        zc_offline["lastSeenAt"].as_i64().is_some(),
        "previously connected client must retain historical lastSeenAt so UI distinguishes standby vs never-connected: {zc_offline}"
    );
    let ag_never_connected = ov_after_delete["activeClients"]
        .as_array()
        .unwrap()
        .iter()
        .find(|c| c["tokenId"] == "Antigravity")
        .expect("Antigravity card must exist");
    assert_eq!(ag_never_connected["online"], false);
    assert!(
        ag_never_connected["lastSeenAt"].is_null(),
        "never-connected token must keep lastSeenAt=null so UI displays 待接入: {ag_never_connected}"
    );

    // 场景 3：2026-07-28 内联周期，discover、持久流与断开
    let inline_meta = json!({
        "io.modelcontextprotocol/protocolVersion": "2026-07-28",
        "io.modelcontextprotocol/clientInfo": { "name": "antigravity", "version": "2.0.0" },
        "io.modelcontextprotocol/clientCapabilities": {}
    });

    let discover_resp = http_client
        .post(format!("{base}/gateway"))
        .bearer_auth(ag_token)
        .header("Accept", "application/json, text/event-stream")
        .header("MCP-Protocol-Version", "2026-07-28")
        .header("Mcp-Method", "server/discover")
        .json(&json!({
            "jsonrpc": "2.0",
            "id": 10,
            "method": "server/discover",
            "params": { "_meta": inline_meta }
        }))
        .send()
        .await
        .unwrap();
    let _ = parse_mcp_http_response(discover_resp).await;

    let ov_after_discover: Value = http_client
        .get(format!("{base}/api/v1/overview"))
        .bearer_auth(admin_token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let ag_after_discover = ov_after_discover["activeClients"]
        .as_array()
        .unwrap()
        .iter()
        .find(|c| c["tokenId"] == "Antigravity")
        .expect("Antigravity must be visible after discover");
    assert_eq!(ag_after_discover["online"], true);
    assert_eq!(ag_after_discover["status"], "online");

    // 升级为 subscriptions/listen 持久长连接流
    let listen_resp = http_client
        .post(format!("{base}/gateway"))
        .bearer_auth(ag_token)
        .header("Accept", "application/json, text/event-stream")
        .header("MCP-Protocol-Version", "2026-07-28")
        .header("Mcp-Method", "subscriptions/listen")
        .json(&json!({
            "jsonrpc": "2.0",
            "id": 11,
            "method": "subscriptions/listen",
            "params": {
                "notifications": { "toolsListChanged": true },
                "_meta": inline_meta
            }
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(listen_resp.status().as_u16(), 200);
    let mut listen_stream = listen_resp.bytes_stream();
    let first_chunk = tokio::time::timeout(Duration::from_secs(3), listen_stream.next())
        .await
        .expect("subscriptions/listen ack timeout")
        .expect("subscriptions/listen stream ended early")
        .expect("subscriptions/listen chunk err");
    let first_text = String::from_utf8_lossy(&first_chunk);
    assert!(
        first_text.contains("notifications/subscriptions/acknowledged"),
        "expected subscription acknowledgment, got: {first_text}"
    );

    let ov_during_listen: Value = http_client
        .get(format!("{base}/api/v1/overview"))
        .bearer_auth(admin_token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(
        ov_during_listen["onlineSessions"], 1,
        "inline session must upgrade cleanly to subscription session without duplicates"
    );
    let ag_listening = ov_during_listen["activeClients"]
        .as_array()
        .unwrap()
        .iter()
        .find(|c| c["tokenId"] == "Antigravity")
        .unwrap();
    assert_eq!(ag_listening["online"], true);

    // 断开 subscriptions/listen 流广播下线并保留近期活跃
    drop(listen_stream);
    let mut disconnected_observed = false;
    for _ in 0..20 {
        tokio::time::sleep(Duration::from_millis(50)).await;
        let ov_check: Value = http_client
            .get(format!("{base}/api/v1/overview"))
            .bearer_auth(admin_token)
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        if ov_check["onlineSessions"] == 0 {
            let ag_off = ov_check["activeClients"]
                .as_array()
                .unwrap()
                .iter()
                .find(|c| c["tokenId"] == "Antigravity")
                .unwrap();
            assert_eq!(ag_off["online"], false);
            assert_eq!(
                ag_off["status"], "recent",
                "Antigravity disconnected after subscription without tool call should show recent activity, not idle: {ag_off}"
            );
            disconnected_observed = true;
            break;
        }
    }
    assert!(
        disconnected_observed,
        "dropping subscriptions/listen stream must promptly mark Antigravity offline"
    );

    // 场景 4：Axum `/gateway` 入口层统一追踪
    // 发起不经过 ZevanMcpHandler 回调的合法 MCP 通知返回 202 Accepted
    // 入口层立即识别对应令牌并标记卡片已连接
    let notif_resp = http_client
        .post(format!("{base}/gateway"))
        .bearer_auth(zcode_token)
        .header("Accept", "application/json, text/event-stream")
        .header("MCP-Protocol-Version", "2026-07-28")
        .header("Mcp-Method", "notifications/roots/list_changed")
        .json(&json!({
            "jsonrpc": "2.0",
            "method": "notifications/roots/list_changed"
        }))
        .send()
        .await
        .unwrap();
    assert!(
        notif_resp.status().is_success(),
        "authorized 2026-07-28 notification failed with {}",
        notif_resp.status()
    );

    let ov_after_ping: Value = http_client
        .get(format!("{base}/api/v1/overview"))
        .bearer_auth(admin_token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let zc_after_ping = ov_after_ping["activeClients"]
        .as_array()
        .unwrap()
        .iter()
        .find(|c| c["tokenId"] == "Zcode")
        .expect("Zcode must appear after authorized gateway notification");
    assert_eq!(
        zc_after_ping["online"], true,
        "any authorized /gateway request must mark token online: {ov_after_ping}"
    );
    assert_eq!(zc_after_ping["status"], "online");

    // 合法 session 的 `GET /gateway` 长流由 Drop Guard 追踪
    let init_ag = http_client
        .post(format!("{base}/gateway"))
        .bearer_auth(ag_token)
        .header("Accept", "application/json, text/event-stream")
        .json(&json!({
            "jsonrpc": "2.0",
            "id": 100,
            "method": "initialize",
            "params": {
                "protocolVersion": "2025-03-26",
                "capabilities": {},
                "clientInfo": { "name": "antigravity-sse", "version": "1.0.0" }
            }
        }))
        .send()
        .await
        .unwrap();
    let ag_sid = init_ag
        .headers()
        .get("mcp-session-id")
        .expect("mcp-session-id header")
        .to_str()
        .unwrap()
        .to_string();
    let _ = parse_mcp_http_response(init_ag).await;

    let get_sse_resp = http_client
        .get(format!("{base}/gateway"))
        .bearer_auth(ag_token)
        .header("Accept", "text/event-stream")
        .header("Mcp-Session-Id", &ag_sid)
        .send()
        .await
        .unwrap();
    assert_eq!(get_sse_resp.status().as_u16(), 200);
    assert!(
        get_sse_resp
            .headers()
            .get("content-type")
            .and_then(|v| v.to_str().ok())
            .is_some_and(|ct| ct.contains("text/event-stream"))
    );
    let get_sse_stream = get_sse_resp.bytes_stream();
    tokio::time::sleep(Duration::from_millis(60)).await;

    let ov_during_get_sse: Value = http_client
        .get(format!("{base}/api/v1/overview"))
        .bearer_auth(admin_token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let ag_during_sse = ov_during_get_sse["activeClients"]
        .as_array()
        .unwrap()
        .iter()
        .find(|c| c["tokenId"] == "Antigravity")
        .unwrap();
    assert_eq!(ag_during_sse["online"], true);
    assert_eq!(
        ov_during_get_sse["onlineSessions"], 2,
        "Zcode inline + Antigravity session+GET SSE must not double-count: {ov_during_get_sse}"
    );
    assert_eq!(
        gw.state.list_active_gateway_streams().len(),
        1,
        "GET /gateway SSE must be tracked by Axum entry-layer stream guard"
    );

    // 断开 `GET /gateway` SSE 流并验证 Drop Guard 及时释放
    drop(get_sse_stream);
    let del_ag = http_client
        .delete(format!("{base}/gateway"))
        .bearer_auth(ag_token)
        .header("Mcp-Session-Id", &ag_sid)
        .send()
        .await
        .unwrap();
    assert!(del_ag.status().is_success());

    let mut stream_cleaned = false;
    for _ in 0..20 {
        tokio::time::sleep(Duration::from_millis(50)).await;
        if gw.state.list_active_gateway_streams().is_empty() {
            stream_cleaned = true;
            break;
        }
    }
    assert!(
        stream_cleaned,
        "dropping GET /gateway SSE stream must clean up gateway_streams via Drop guard"
    );

    sse_reader.abort();
    let events = collected.lock().await;
    assert!(
        events
            .iter()
            .any(|e| e["type"] == "session_connected" && e["tokenId"] == "Zcode"),
        "missing Zcode session_connected in {events:?}"
    );
    assert!(
        events
            .iter()
            .any(|e| e["type"] == "session_disconnected" && e["tokenId"] == "Zcode"),
        "missing Zcode session_disconnected in {events:?}"
    );
    assert!(
        events
            .iter()
            .any(|e| e["type"] == "session_disconnected" && e["tokenId"] == "Antigravity"),
        "missing Antigravity session_disconnected in {events:?}"
    );

    gw.shutdown().await;
}

/// 校验项目列表与总览统计独立长流口径一致
#[tokio::test]
async fn project_list_counts_gateway_stream_consistent_with_overview() {
    // 准备临时测试目录
    let temp_dir = tempfile::tempdir().unwrap();
    let data_dir = temp_dir.path().join("data");
    let paths = DataPaths::from_root(data_dir.clone());
    paths.ensure_dirs().unwrap();

    // 分配临时监听端口
    let probe_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let gw_port = probe_listener.local_addr().unwrap().port();
    drop(probe_listener);

    // 写入网关与项目配置
    let admin_token = "zv_adm_proj_stream_123456";
    let mut cfg = AppConfig::generate_default();
    cfg.listen = format!("127.0.0.1:{gw_port}");
    cfg.admin_token = admin_token.to_string();
    fs::write(&paths.config_file, serde_json::to_vec_pretty(&cfg).unwrap()).unwrap();
    fs::write(
        &paths.global_file,
        serde_json::to_vec_pretty(&GlobalManifest::default()).unwrap(),
    )
    .unwrap();
    let proj_manifest = ProjectManifest {
        name: "Stream Demo".into(),
        root: temp_dir.path().to_string_lossy().replace('\\', "/"),
        ..Default::default()
    };
    fs::write(
        paths.project_file("stream-demo"),
        serde_json::to_vec_pretty(&proj_manifest).unwrap(),
    )
    .unwrap();

    // 启动网关并登记项目入口长流
    let gw = start_gateway(Some(data_dir)).await.expect("start gateway");
    let base = format!("http://{}", gw.listen_addr);
    let http_client = reqwest::Client::new();

    gw.state.register_gateway_stream(
        "gw-stream-proj-1".into(),
        Some("stream-demo".into()),
        "antigravity".into(),
        Some("Antigravity".into()),
        Some("antigravity".into()),
    );
    assert!(gw.state.list_active_sessions().is_empty());

    // 校验项目列表与总览均计入独立长流
    let projects_online: Value = http_client
        .get(format!("{base}/api/v1/projects"))
        .bearer_auth(admin_token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let overview_online: Value = http_client
        .get(format!("{base}/api/v1/overview"))
        .bearer_auth(admin_token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(projects_online["items"][0]["id"], "stream-demo");
    assert_eq!(projects_online["items"][0]["onlineSessions"], 1);
    assert_eq!(overview_online["projects"][0]["onlineSessions"], 1);
    assert_eq!(overview_online["onlineSessions"], 1);

    // 断开入口长流并校验两者归零
    gw.state
        .unregister_gateway_stream("gw-stream-proj-1", "stream_closed");
    let projects_offline: Value = http_client
        .get(format!("{base}/api/v1/projects"))
        .bearer_auth(admin_token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let overview_offline: Value = http_client
        .get(format!("{base}/api/v1/overview"))
        .bearer_auth(admin_token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(projects_offline["items"][0]["onlineSessions"], 0);
    assert_eq!(overview_offline["projects"][0]["onlineSessions"], 0);
    assert_eq!(overview_offline["onlineSessions"], 0);

    gw.shutdown().await;
}

/// 校验总览作用域隔离与跨作用域客户端聚合
#[tokio::test]
async fn overview_topology_scope_reachability_and_metadata() {
    let temp_dir = tempfile::tempdir().unwrap();
    let data_dir = temp_dir.path().join("data");
    let paths = DataPaths::from_root(data_dir.clone());
    paths.ensure_dirs().unwrap();

    let probe_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let gw_port = probe_listener.local_addr().unwrap().port();
    drop(probe_listener);

    let admin_token = "zv_adm_scope_meta_123456";
    let mut cfg = AppConfig::generate_default();
    cfg.listen = format!("127.0.0.1:{gw_port}");
    cfg.admin_token = admin_token.to_string();
    cfg.entry_tokens.push(EntryToken {
        name: "ZCode".into(),
        token: "zv_ent_zcode_multi_9905".into(),
        agent: Some("zcode".into()),
        client_kind: Some("zcode".into()),
        color: Some("#2563eb".into()),
    });
    fs::write(&paths.config_file, serde_json::to_vec_pretty(&cfg).unwrap()).unwrap();

    let mk_http_upstream = |title: &str, url: &str, enabled: bool| UpstreamDef {
        title: Some(title.into()),
        transport: TransportKind::Http,
        env: std::collections::BTreeMap::new(),
        url: Some(url.into()),
        headers: std::collections::BTreeMap::new(),
        share: Some(ShareScope::Global),
        startup_timeout_sec: Some(10),
        enabled,
        ..Default::default()
    };

    let mut global_upstreams = IndexMap::new();
    global_upstreams.insert(
        "glob-keep".into(),
        mk_http_upstream("Global Keep", "http://127.0.0.1:19901/mcp", true),
    );
    global_upstreams.insert(
        "glob-excluded".into(),
        mk_http_upstream("Global Excluded", "http://127.0.0.1:19902/mcp", true),
    );
    global_upstreams.insert(
        "shared-srv".into(),
        mk_http_upstream("Shared Global", "http://127.0.0.1:19903/mcp", true),
    );
    global_upstreams.insert(
        "glob-disabled".into(),
        mk_http_upstream("Global Disabled", "http://127.0.0.1:19904/mcp", false),
    );
    fs::write(
        &paths.global_file,
        serde_json::to_vec_pretty(&GlobalManifest {
            upstreams: global_upstreams,
        })
        .unwrap(),
    )
    .unwrap();

    let mut nova_upstreams = IndexMap::new();
    nova_upstreams.insert(
        "nova-only".into(),
        mk_http_upstream("NOVA Only", "http://127.0.0.1:19905/mcp", true),
    );
    nova_upstreams.insert(
        "shared-srv".into(),
        mk_http_upstream("Shared NOVA", "http://127.0.0.1:19906/mcp", true),
    );
    let nova_manifest = ProjectManifest {
        name: "NOVA".into(),
        root: temp_dir.path().to_string_lossy().replace('\\', "/"),
        upstreams: nova_upstreams,
        ..Default::default()
    };
    fs::write(
        paths.project_file("nova"),
        serde_json::to_vec_pretty(&nova_manifest).unwrap(),
    )
    .unwrap();

    let mut other_upstreams = IndexMap::new();
    other_upstreams.insert(
        "other-only".into(),
        mk_http_upstream("Other Only", "http://127.0.0.1:19907/mcp", true),
    );
    let other_manifest = ProjectManifest {
        name: "Other Proj".into(),
        root: temp_dir.path().to_string_lossy().replace('\\', "/"),
        upstreams: other_upstreams,
        ..Default::default()
    };
    fs::write(
        paths.project_file("other"),
        serde_json::to_vec_pretty(&other_manifest).unwrap(),
    )
    .unwrap();

    let gw = start_gateway(Some(data_dir)).await.expect("start gateway");
    let base = format!("http://{}", gw.listen_addr);
    let http_client = reqwest::Client::new();

    // 登记全局与项目多路在线连接
    gw.state.register_gateway_stream(
        "gw-stream-global".into(),
        None,
        "codex".into(),
        Some("Codex".into()),
        Some("codex".into()),
    );
    gw.state.register_gateway_stream(
        "gw-stream-nova".into(),
        Some("nova".into()),
        "claude-code".into(),
        Some("Claude Code".into()),
        Some("claude-code".into()),
    );
    gw.state.register_gateway_stream(
        "gw-stream-zcode-global".into(),
        None,
        "zcode".into(),
        Some("ZCode".into()),
        Some("zcode".into()),
    );
    gw.state.register_gateway_stream(
        "gw-stream-zcode-nova".into(),
        Some("nova".into()),
        "zcode".into(),
        Some("ZCode".into()),
        Some("zcode".into()),
    );

    // 写入双作用域调用记录验证排序
    gw.state
        .store
        .record_call(&zevan_core::store::NewCallRecord {
            session_id: "sess-zc-global",
            project: "",
            agent: "zcode",
            upstream: "glob-keep",
            tool: "old_global_tool",
            duration_ms: 25,
            ..test_call_record_base(zevan_core::store::CallStatus::Ok)
        })
        .unwrap();
    gw.state
        .store
        .record_call(&zevan_core::store::NewCallRecord {
            session_id: "sess-zc-nova",
            project: "nova",
            agent: "zcode",
            upstream: "nova-only",
            tool: "latest_nova_tool",
            duration_ms: 63,
            ..test_call_record_base(zevan_core::store::CallStatus::Ok)
        })
        .unwrap();

    let ov: Value = http_client
        .get(format!("{base}/api/v1/overview"))
        .bearer_auth(admin_token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();

    // 校验活跃会话与聚合在线客户端数
    assert_eq!(ov["onlineSessions"], 4);
    let clients = ov["activeClients"].as_array().unwrap();
    let online_clients: Vec<&Value> = clients.iter().filter(|c| c["online"] == true).collect();
    assert_eq!(
        online_clients.len(),
        3,
        "ZCode global+nova dual connections must aggregate into 1 online client: {online_clients:?}"
    );

    // 校验项目统计仅含专属上游
    let nova_proj = ov["projects"]
        .as_array()
        .unwrap()
        .iter()
        .find(|p| p["id"] == "nova")
        .expect("nova project present");
    assert_eq!(nova_proj["name"], "NOVA");
    assert_eq!(nova_proj["upstreamCount"], 2);

    let other_proj = ov["projects"]
        .as_array()
        .unwrap()
        .iter()
        .find(|p| p["id"] == "other")
        .expect("other project present");
    assert_eq!(other_proj["upstreamCount"], 1);

    // 校验服务列表作用域元数据与顺序
    let servers = ov["servers"].as_array().unwrap();
    let scoped_ids: Vec<&str> = servers
        .iter()
        .map(|s| s["scopedId"].as_str().unwrap())
        .collect();
    assert!(scoped_ids.contains(&"global/shared-srv"));
    assert!(scoped_ids.contains(&"nova/shared-srv"));
    assert!(scoped_ids.contains(&"nova/nova-only"));
    assert!(scoped_ids.contains(&"other/other-only"));

    let first_proj_idx = servers
        .iter()
        .position(|s| s["scope"] != "global")
        .expect("at least one project server");
    let last_global_idx = servers
        .iter()
        .rposition(|s| s["scope"] == "global")
        .expect("at least one global server");
    assert!(last_global_idx < first_proj_idx);

    let global_shared = servers
        .iter()
        .find(|s| s["scopedId"] == "global/shared-srv")
        .unwrap();
    assert!(global_shared["projectId"].is_null());
    assert!(global_shared["projectName"].is_null());

    let nova_srv = servers
        .iter()
        .find(|s| s["scopedId"] == "nova/nova-only")
        .unwrap();
    assert_eq!(nova_srv["projectId"], "nova");
    assert_eq!(nova_srv["projectName"], "NOVA");

    // 校验纯全局客户端可达范围
    let global_cli = online_clients
        .iter()
        .find(|c| c["id"] == "codex")
        .expect("codex global online client");
    let global_keys: Vec<&str> = global_cli["accessibleServerKeys"]
        .as_array()
        .unwrap()
        .iter()
        .map(|v| v.as_str().unwrap())
        .collect();
    assert_eq!(
        global_keys,
        vec![
            "global/glob-keep",
            "global/glob-excluded",
            "global/shared-srv"
        ]
    );

    // 校验纯项目客户端可达范围
    let nova_cli = online_clients
        .iter()
        .find(|c| c["id"] == "claude code")
        .expect("claude code nova online client");
    assert!(nova_cli.get("projectId").is_none());
    assert_eq!(nova_cli["scopes"][0]["scope"], "nova");
    assert_eq!(nova_cli["scopes"][0]["projectId"], "nova");
    let nova_keys: Vec<&str> = nova_cli["accessibleServerKeys"]
        .as_array()
        .unwrap()
        .iter()
        .map(|v| v.as_str().unwrap())
        .collect();
    assert_eq!(nova_keys, vec!["nova/nova-only", "nova/shared-srv"]);

    // 校验同令牌跨作用域合并结果
    let zcode_cli = online_clients
        .iter()
        .find(|c| c["id"] == "zcode")
        .expect("aggregated zcode online client");
    assert_eq!(zcode_cli["name"], "ZCode");
    assert_eq!(zcode_cli["tokenSuffix"], "···9905");
    assert!(zcode_cli.get("projectId").is_none());
    assert!(zcode_cli.get("scopeLabel").is_none());
    assert!(zcode_cli.get("accessibleServerIds").is_none());
    let zcode_scopes: Vec<(&str, &str)> = zcode_cli["scopes"]
        .as_array()
        .unwrap()
        .iter()
        .map(|s| (s["scope"].as_str().unwrap(), s["label"].as_str().unwrap()))
        .collect();
    assert_eq!(zcode_scopes, vec![("global", "全局"), ("nova", "NOVA")]);
    let zcode_keys: Vec<&str> = zcode_cli["accessibleServerKeys"]
        .as_array()
        .unwrap()
        .iter()
        .map(|v| v.as_str().unwrap())
        .collect();
    assert_eq!(
        zcode_keys,
        vec![
            "global/glob-keep",
            "global/glob-excluded",
            "global/shared-srv",
            "nova/nova-only",
            "nova/shared-srv",
        ]
    );
    assert_eq!(zcode_cli["lastTool"], "latest_nova_tool");
    assert_eq!(zcode_cli["lastLatencyMs"], 63);

    gw.state
        .unregister_gateway_stream("gw-stream-global", "done");
    gw.state.unregister_gateway_stream("gw-stream-nova", "done");
    gw.state
        .unregister_gateway_stream("gw-stream-zcode-global", "done");
    gw.state
        .unregister_gateway_stream("gw-stream-zcode-nova", "done");
    gw.shutdown().await;
}

/// 校验项目 ID 大小写、非法字符拒绝、改名与 409 防护
#[tokio::test]
async fn project_id_validation_and_rename_lifecycle_verification() {
    let temp_dir = tempfile::tempdir().unwrap();
    let data_dir = temp_dir.path().join("data");
    let paths = DataPaths::from_root(data_dir.clone());
    paths.ensure_dirs().unwrap();

    let probe_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let gw_port = probe_listener.local_addr().unwrap().port();
    drop(probe_listener);

    let admin_token = "zv_adm_rename_secret_123456";
    let entry_token = "zv_ent_rename_secret_654321";
    let mut cfg = AppConfig::generate_default();
    cfg.listen = format!("127.0.0.1:{gw_port}");
    cfg.admin_token = admin_token.to_string();
    cfg.entry_tokens = vec![EntryToken {
        name: "default".into(),
        token: entry_token.to_string(),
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

    // 创建时拒绝中文与非法字符并返回 400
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

    // 创建项目并校验大小写冲突拦截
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

    // 写入历史调用与在线长流
    gw.state
        .store
        .record_call(&zevan_core::store::NewCallRecord {
            session_id: "sess-nova",
            project: "nova",
            agent: "claude-code",
            upstream: "demo",
            tool: "ping",
            duration_ms: 8,
            ..test_call_record_base(zevan_core::store::CallStatus::Ok)
        })
        .unwrap();
    gw.state.register_gateway_stream(
        "gw-stream-nova-rename".into(),
        Some("nova".into()),
        "claude-code".into(),
        Some("Claude Code".into()),
        Some("claude-code".into()),
    );

    // 仅改大小写并核对磁盘文件名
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

    // 校验调用日志与在线长流同步迁移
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

    // 校验新入口可连且旧标识已失效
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

    // 校验改名冲突与非法字符拒绝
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

    // 校验跨名重命名成功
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

/// 校验默认 `/gateway` 自动路由索引、元工具与拓扑联动
/// 校验显式项目入口隔离
#[tokio::test]
async fn auto_mode_project_index_activation_fallback_and_topology_verification() {
    let temp_dir = tempfile::tempdir().unwrap();
    let data_dir = temp_dir.path().join("data");
    let paths = DataPaths::from_root(data_dir.clone());
    paths.ensure_dirs().unwrap();

    // 准备含 instructions 与多工具的最小化 Node stdio 脚本
    let stdio_script = temp_dir.path().join("mock_auto_stdio.mjs");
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
        serverInfo: { name: 'mock-auto-stdio', version: '1.0.0' },
        instructions: '# Design Kit\n设计稿标注与切图资源查询服务，支持按页面与图层检索设计参数。\n\n第二段补充细节。'
      }
    }) + '\n');
  } else if (msg.method === 'tools/list') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0', id: msg.id,
      result: {
        tools: [
          {
            name: 'get_design',
            description: 'Fetch project design asset',
            inputSchema: {
              type: 'object',
              properties: { id: { type: 'string' } },
              required: ['id']
            }
          },
          {
            name: 'list_pages',
            description: 'List design pages',
            inputSchema: { type: 'object' }
          },
          {
            name: 'disabled_tool',
            description: 'Disabled at project level',
            inputSchema: { type: 'object' }
          }
        ]
      }
    }) + '\n');
  } else if (msg.method === 'tools/call') {
    const tool = msg.params?.name ?? '';
    const id = msg.params?.arguments?.id ?? 'none';
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0', id: msg.id,
      result: { content: [{ type: 'text', text: `${tool}:${id}` }], isError: false }
    }) + '\n');
  }
});
"#,
    )
    .unwrap();

    let http_up_addr = start_mock_http_upstream().await;
    let sse_up_addr = start_mock_legacy_sse_upstream().await;

    let probe_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let gw_port = probe_listener.local_addr().unwrap().port();
    drop(probe_listener);

    let admin_token = "zv_adm_auto_secret_123456";
    let entry_token = "zv_ent_auto_qoder_654321";

    let mut cfg = AppConfig::generate_default();
    cfg.listen = format!("127.0.0.1:{gw_port}");
    cfg.admin_token = admin_token.to_string();
    cfg.entry_tokens = vec![EntryToken {
        name: "Qoder".into(),
        token: entry_token.to_string(),
        agent: Some("qoder".into()),
        client_kind: Some("qoder".into()),
        color: Some("#3226b5".into()),
    }];
    fs::write(&paths.config_file, serde_json::to_vec_pretty(&cfg).unwrap()).unwrap();

    // 全局上游：黑名单过滤 hidden_*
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

    // 构造项目 NOVA 与专属上游
    let nova_root = temp_dir.path().join("nova-workspace");
    fs::create_dir_all(&nova_root).unwrap();
    let mut nova_upstreams = IndexMap::new();
    nova_upstreams.insert(
        "design".into(),
        UpstreamDef {
            title: Some("Design Kit".into()),
            command: Some("node".into()),
            args: vec![stdio_script.to_string_lossy().to_string()],
            cwd: Some("${projectRoot}".into()),
            share: Some(ShareScope::Session),
            startup_timeout_sec: Some(15),
            ..Default::default()
        },
    );
    nova_upstreams.insert(
        "off-srv".into(),
        UpstreamDef {
            title: Some("Disabled Server".into()),
            transport: TransportKind::Http,
            url: Some(format!("http://{http_up_addr}/mcp")),
            share: Some(ShareScope::Global),
            startup_timeout_sec: Some(15),
            enabled: false,
            ..Default::default()
        },
    );
    let nova_manifest = ProjectManifest {
        name: "NOVA".into(),
        root: nova_root.to_string_lossy().replace('\\', "/"),
        disabled_tools: vec!["design::disabled_tool".into()],
        upstreams: nova_upstreams,
        ..Default::default()
    };
    fs::write(
        paths.project_file("NOVA"),
        serde_json::to_vec_pretty(&nova_manifest).unwrap(),
    )
    .unwrap();

    // 构造项目 alpha 与 SSE 上游
    let alpha_root = temp_dir.path().join("alpha-workspace");
    fs::create_dir_all(&alpha_root).unwrap();
    let mut alpha_upstreams = IndexMap::new();
    alpha_upstreams.insert(
        "ij-sse".into(),
        UpstreamDef {
            transport: TransportKind::Sse,
            url: Some(format!("http://{sse_up_addr}/sse")),
            share: Some(ShareScope::Project),
            startup_timeout_sec: Some(15),
            ..Default::default()
        },
    );
    let alpha_manifest = ProjectManifest {
        name: "Alpha App".into(),
        root: alpha_root.to_string_lossy().replace('\\', "/"),
        upstreams: alpha_upstreams,
        ..Default::default()
    };
    fs::write(
        paths.project_file("alpha"),
        serde_json::to_vec_pretty(&alpha_manifest).unwrap(),
    )
    .unwrap();

    let gw = start_gateway(Some(data_dir)).await.expect("start gateway");
    let base = format!("http://{}", gw.listen_addr);
    let http_client = reqwest::Client::new();

    // 探测全部启用上游写入缓存
    for (scope, name) in [
        ("global", "glob-http"),
        ("NOVA", "design"),
        ("alpha", "ij-sse"),
    ] {
        let resp: Value = http_client
            .post(format!("{base}/api/v1/upstreams/test"))
            .bearer_auth(admin_token)
            .json(&json!({ "scope": scope, "name": name }))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(resp["ok"], true, "probe failed for {scope}/{name}: {resp}");
    }

    // 校验显式项目入口硬隔离
    let mut isolated_proj = connect_agent(
        &format!("{base}/gateway?project=NOVA"),
        entry_token,
        "qoder",
    )
    .await
    .expect("connect explicit project");
    let isolated_proj_names: Vec<String> = isolated_proj
        .peer()
        .list_all_tools()
        .await
        .unwrap()
        .into_iter()
        .map(|t| t.name.into_owned())
        .collect();
    assert_eq!(
        isolated_proj_names,
        vec!["design__get_design", "design__list_pages"]
    );
    let _ = isolated_proj.close().await;
    tokio::time::sleep(Duration::from_millis(100)).await;

    // 校验默认入口自动项目路由
    let mut qoder_auto = connect_agent(&format!("{base}/gateway"), entry_token, "qoder")
        .await
        .expect("connect default gateway auto routing");
    let auto_instr = qoder_auto
        .peer()
        .peer_info()
        .and_then(|i| i.instructions.clone())
        .unwrap_or_default();
    let expected_nova_root = nova_root.to_string_lossy().replace('\\', "/");
    assert!(
        auto_instr.contains("NOVA")
            && auto_instr.contains(&expected_nova_root)
            && auto_instr.contains("design (Design Kit) (2 工具)")
            && auto_instr.contains("设计稿标注与切图资源查询服务")
            && auto_instr.contains("[工具示例: get_design, list_pages]")
            && !auto_instr.contains("disabled_tool")
            && !auto_instr.contains("off-srv")
            && auto_instr.contains("【条件式强制触发】")
            && auto_instr.contains("【反向拦截】")
            && auto_instr.contains("【克制防误触】")
            && auto_instr.contains("【双保险与续聊指引】")
            && auto_instr.contains("## glob-http"),
        "initialize instructions must include enhanced project capability index, strong rules and global instructions, got: {auto_instr}"
    );

    let initial_tools = qoder_auto.peer().list_all_tools().await.unwrap();
    let initial_names: Vec<&str> = initial_tools.iter().map(|t| t.name.as_ref()).collect();
    assert!(initial_names.contains(&"zevan__use_project"));
    assert!(initial_names.contains(&"zevan__call_tool"));
    assert!(initial_names.contains(&"glob-http__ping_global"));
    assert!(!initial_names.contains(&"design__get_design"));
    assert!(!initial_names.contains(&"ij-sse__open_file"));

    let use_proj_desc = initial_tools
        .iter()
        .find(|t| t.name == "zevan__use_project")
        .and_then(|t| t.description.as_deref())
        .unwrap_or("");
    assert!(
        use_proj_desc.contains("NOVA")
            && use_proj_desc.contains(&expected_nova_root)
            && use_proj_desc.contains("design (Design Kit) (2 工具)")
            && use_proj_desc.contains("[工具示例: get_design, list_pages]")
            && use_proj_desc.contains("【条件式强制触发】")
            && use_proj_desc.contains("【反向拦截】"),
        "zevan__use_project description must embed enhanced capability index and strong rules, got: {use_proj_desc}"
    );
    let call_tool_desc = initial_tools
        .iter()
        .find(|t| t.name == "zevan__call_tool")
        .and_then(|t| t.description.as_deref())
        .unwrap_or("");
    assert!(
        call_tool_desc.contains("无刷新兜底") && call_tool_desc.contains("project"),
        "zevan__call_tool description must clarify fallback and one-step rebind usage, got: {call_tool_desc}"
    );

    // 校验激活项目前的总览状态
    let overview_before: Value = http_client
        .get(format!("{base}/api/v1/overview"))
        .bearer_auth(admin_token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let qoder_before = overview_before["activeClients"]
        .as_array()
        .unwrap()
        .iter()
        .find(|c| c["id"] == "qoder")
        .expect("qoder client before activation");
    assert_eq!(qoder_before["online"], true);
    let scopes_before: Vec<&str> = qoder_before["scopes"]
        .as_array()
        .unwrap()
        .iter()
        .map(|s| s["scope"].as_str().unwrap())
        .collect();
    assert_eq!(scopes_before, vec!["global"]);

    // 校验未知项目返回错误与清单
    let mut bad_use = CallToolRequestParams::new("zevan__use_project");
    bad_use.arguments = Some(serde_json::Map::from_iter([(
        "project".into(),
        json!("nonexistent"),
    )]));
    let bad_use_res = qoder_auto.peer().call_tool(bad_use).await.unwrap();
    assert_eq!(bad_use_res.is_error, Some(true));
    let bad_use_text = bad_use_res.content[0].as_text().unwrap().text.as_str();
    assert!(bad_use_text.contains("NOVA") && bad_use_text.contains("alpha"));

    // 校验大小写不敏感激活项目
    let mut use_nova = CallToolRequestParams::new("zevan__use_project");
    use_nova.arguments = Some(serde_json::Map::from_iter([(
        "project".into(),
        json!("nova"),
    )]));
    let use_nova_res = qoder_auto.peer().call_tool(use_nova).await.unwrap();
    assert_ne!(use_nova_res.is_error, Some(true));
    let use_nova_text = use_nova_res.content[0].as_text().unwrap().text.as_str();
    assert!(
        use_nova_text.contains("NOVA")
            && use_nova_text.contains("design__get_design")
            && use_nova_text.contains("inputSchema")
            && use_nova_text.contains("zevan__call_tool")
            && !use_nova_text.contains("disabled_tool"),
        "zevan__use_project summary unexpected: {use_nova_text}"
    );

    let after_tools = qoder_auto.peer().list_all_tools().await.unwrap();
    let after_names: Vec<&str> = after_tools.iter().map(|t| t.name.as_ref()).collect();
    assert!(after_names.contains(&"zevan__use_project"));
    assert!(after_names.contains(&"zevan__call_tool"));
    assert!(after_names.contains(&"glob-http__ping_global"));
    assert!(after_names.contains(&"design__get_design"));
    assert!(!after_names.contains(&"design__disabled_tool"));
    assert!(!after_names.contains(&"glob-http__hidden_secret"));

    // 校验激活后总览双作用域联动
    let overview_after: Value = http_client
        .get(format!("{base}/api/v1/overview"))
        .bearer_auth(admin_token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let nova_proj_item = overview_after["projects"]
        .as_array()
        .unwrap()
        .iter()
        .find(|p| p["id"] == "NOVA")
        .expect("NOVA project item");
    assert_eq!(nova_proj_item["onlineSessions"], 1);
    let qoder_after = overview_after["activeClients"]
        .as_array()
        .unwrap()
        .iter()
        .find(|c| c["id"] == "qoder")
        .expect("qoder client after activation");
    let scopes_after: Vec<(&str, &str)> = qoder_after["scopes"]
        .as_array()
        .unwrap()
        .iter()
        .map(|s| (s["scope"].as_str().unwrap(), s["label"].as_str().unwrap()))
        .collect();
    assert_eq!(scopes_after, vec![("global", "全局"), ("NOVA", "NOVA")]);
    let qoder_server_keys: Vec<&str> = qoder_after["accessibleServerKeys"]
        .as_array()
        .unwrap()
        .iter()
        .map(|v| v.as_str().unwrap())
        .collect();
    assert_eq!(qoder_server_keys, vec!["global/glob-http", "NOVA/design"]);

    // 校验通过元工具调用与过滤拦截
    let mut call_proj = CallToolRequestParams::new("zevan__call_tool");
    call_proj.arguments = Some(serde_json::Map::from_iter([
        ("tool".into(), json!("design__get_design")),
        ("arguments".into(), json!({ "id": "art-42" })),
    ]));
    let call_proj_res = qoder_auto.peer().call_tool(call_proj).await.unwrap();
    assert_ne!(call_proj_res.is_error, Some(true));
    assert_eq!(
        call_proj_res.content[0].as_text().unwrap().text,
        "get_design:art-42"
    );

    // 校验禁用工具拦截
    let mut call_disabled = CallToolRequestParams::new("zevan__call_tool");
    call_disabled.arguments = Some(serde_json::Map::from_iter([(
        "tool".into(),
        json!("design__disabled_tool"),
    )]));
    let call_disabled_res = qoder_auto.peer().call_tool(call_disabled).await.unwrap();
    assert_eq!(
        call_disabled_res.is_error,
        Some(true),
        "disabled tool must not be callable via zevan__call_tool"
    );

    let mut call_denied = CallToolRequestParams::new("zevan__call_tool");
    call_denied.arguments = Some(serde_json::Map::from_iter([(
        "tool".into(),
        json!("glob-http__hidden_secret"),
    )]));
    let call_denied_res = qoder_auto.peer().call_tool(call_denied).await.unwrap();
    assert_eq!(
        call_denied_res.is_error,
        Some(true),
        "denied global tool must not be callable via zevan__call_tool"
    );

    // 校验调用日志归属项目
    let nova_calls: Value = http_client
        .get(format!("{base}/api/v1/calls?project=NOVA"))
        .bearer_auth(admin_token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let nova_call_items = nova_calls["items"].as_array().unwrap();
    assert_eq!(nova_call_items.len(), 3);
    assert!(nova_call_items.iter().any(|c| {
        c["project"] == "NOVA"
            && c["upstream"] == "design"
            && c["tool"] == "get_design"
            && c["status"] == "ok"
    }));
    assert!(nova_call_items.iter().any(|c| {
        c["project"] == "NOVA"
            && c["upstream"] == "design"
            && c["tool"] == "disabled_tool"
            && c["status"] == "blocked"
    }));
    assert!(nova_call_items.iter().any(|c| {
        c["project"] == "NOVA"
            && c["upstream"] == "zevan"
            && c["tool"] == "zevan__use_project"
            && c["status"] == "ok"
    }));

    // 校验传空项目一步回退全局
    let mut unload_via_call = CallToolRequestParams::new("zevan__call_tool");
    unload_via_call.arguments = Some(serde_json::Map::from_iter([
        ("project".into(), json!("")),
        ("tool".into(), json!("glob-http__ping_global")),
    ]));
    let unload_res = qoder_auto.peer().call_tool(unload_via_call).await.unwrap();
    assert_ne!(unload_res.is_error, Some(true));
    assert_eq!(
        unload_res.content[0].as_text().unwrap().text,
        "pong:ping_global"
    );
    let unloaded_tools = qoder_auto.peer().list_all_tools().await.unwrap();
    let unloaded_names: Vec<&str> = unloaded_tools.iter().map(|t| t.name.as_ref()).collect();
    assert!(!unloaded_names.contains(&"design__get_design"));

    // 校验删除绑定项目后自动回退
    let mut rebind_nova = CallToolRequestParams::new("zevan__use_project");
    rebind_nova.arguments = Some(serde_json::Map::from_iter([(
        "project".into(),
        json!("NOVA"),
    )]));
    let _ = qoder_auto.peer().call_tool(rebind_nova).await.unwrap();

    let del_nova = http_client
        .delete(format!("{base}/api/v1/projects/NOVA"))
        .bearer_auth(admin_token)
        .send()
        .await
        .unwrap();
    assert_eq!(del_nova.status().as_u16(), 200);

    let fallback_tools = qoder_auto.peer().list_all_tools().await.unwrap();
    let fallback_names: Vec<&str> = fallback_tools.iter().map(|t| t.name.as_ref()).collect();
    assert!(fallback_names.contains(&"zevan__use_project"));
    assert!(fallback_names.contains(&"zevan__call_tool"));
    assert!(fallback_names.contains(&"glob-http__ping_global"));
    assert!(!fallback_names.contains(&"design__get_design"));

    // 通过 zevan__call_tool 携带 project=alpha 切项并调用 SSE 工具
    let mut call_alpha = CallToolRequestParams::new("zevan__call_tool");
    call_alpha.arguments = Some(serde_json::Map::from_iter([
        ("tool".into(), json!("open_file")),
        ("project".into(), json!("alpha")),
        ("arguments".into(), json!({ "path": "README.md" })),
    ]));
    let call_alpha_res = qoder_auto.peer().call_tool(call_alpha).await.unwrap();
    assert_ne!(call_alpha_res.is_error, Some(true));
    assert_eq!(
        call_alpha_res.content[0].as_text().unwrap().text,
        "opened:README.md"
    );

    let alpha_calls: Value = http_client
        .get(format!("{base}/api/v1/calls?project=alpha"))
        .bearer_auth(admin_token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(alpha_calls["items"].as_array().unwrap().len(), 1);
    assert_eq!(alpha_calls["items"][0]["project"], "alpha");

    let _ = qoder_auto.close().await;
    gw.shutdown().await;
}

/// 校验自动路由拓扑同步与事件顺序
#[tokio::test]
async fn auto_mode_direct_call_tool_syncs_stream_inline_session_overview_and_event_order() {
    use zevan_core::state::GatewayEvent;

    let temp_dir = tempfile::tempdir().unwrap();
    let data_dir = temp_dir.path().join("data");
    let paths = DataPaths::from_root(data_dir.clone());
    paths.ensure_dirs().unwrap();

    // 模拟项目专属数据库工具服务
    let sqlkit_script = temp_dir.path().join("mock_sqlkit_mcp.mjs");
    fs::write(
        &sqlkit_script,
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
        serverInfo: { name: 'sqlkit', version: '1.0.0' }
      }
    }) + '\n');
  } else if (msg.method === 'tools/list') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0', id: msg.id,
      result: {
        tools: [{
          name: 'sql_list_databases',
          description: 'List databases in NOVA',
          inputSchema: { type: 'object' }
        }]
      }
    }) + '\n');
  } else if (msg.method === 'tools/call') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0', id: msg.id,
      result: { content: [{ type: 'text', text: 'databases:[nova_main]' }], isError: false }
    }) + '\n');
  }
});
"#,
    )
    .unwrap();

    let http_up_addr = start_mock_http_upstream().await;
    let probe_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let gw_port = probe_listener.local_addr().unwrap().port();
    drop(probe_listener);

    let admin_token = "zv_adm_topo_secret_123456";
    let entry_token = "zv_ent_topo_qoder_b6c5";

    let mut cfg = AppConfig::generate_default();
    cfg.listen = format!("127.0.0.1:{gw_port}");
    cfg.admin_token = admin_token.to_string();
    cfg.entry_tokens = vec![EntryToken {
        name: "Qoder".into(),
        token: entry_token.to_string(),
        agent: Some("qoder".into()),
        client_kind: Some("qoder".into()),
        color: Some("#3226b5".into()),
    }];
    fs::write(&paths.config_file, serde_json::to_vec_pretty(&cfg).unwrap()).unwrap();

    // 全局上游：memory-mcp
    let mut global_manifest = GlobalManifest::default();
    global_manifest.upstreams.insert(
        "memory-mcp".into(),
        UpstreamDef {
            title: Some("memory-mcp".into()),
            transport: TransportKind::Http,
            url: Some(format!("http://{http_up_addr}/mcp")),
            share: Some(ShareScope::Global),
            startup_timeout_sec: Some(15),
            ..Default::default()
        },
    );
    fs::write(
        &paths.global_file,
        serde_json::to_vec_pretty(&global_manifest).unwrap(),
    )
    .unwrap();

    // 构造项目 nova 与两个上游
    let nova_root = temp_dir.path().join("nova-repo");
    fs::create_dir_all(&nova_root).unwrap();
    let mut nova_upstreams = IndexMap::new();
    nova_upstreams.insert(
        "sqlkit".into(),
        UpstreamDef {
            title: Some("sqlkit".into()),
            command: Some("node".into()),
            args: vec![sqlkit_script.to_string_lossy().to_string()],
            cwd: Some("${projectRoot}".into()),
            share: Some(ShareScope::Project),
            startup_timeout_sec: Some(15),
            ..Default::default()
        },
    );
    nova_upstreams.insert(
        "unprobed-aux".into(),
        UpstreamDef {
            title: Some("Unprobed Aux".into()),
            transport: TransportKind::Http,
            url: Some(format!("http://{http_up_addr}/mcp")),
            share: Some(ShareScope::Project),
            startup_timeout_sec: Some(15),
            ..Default::default()
        },
    );
    let nova_manifest = ProjectManifest {
        name: "NOVA".into(),
        root: nova_root.to_string_lossy().replace('\\', "/"),
        upstreams: nova_upstreams,
        ..Default::default()
    };
    fs::write(
        paths.project_file("nova"),
        serde_json::to_vec_pretty(&nova_manifest).unwrap(),
    )
    .unwrap();

    // 关闭启动探测保留未探测样例
    let gw = start_gateway_with_options(
        Some(data_dir),
        GatewayStartOptions {
            startup_probe: false,
            ..Default::default()
        },
    )
    .await
    .expect("start gateway");
    let base = format!("http://{}", gw.listen_addr);
    let http_client = reqwest::Client::new();

    // 探测目标上游并保留未探测项
    for (scope, name) in [("global", "memory-mcp"), ("nova", "sqlkit")] {
        let resp: Value = http_client
            .post(format!("{base}/api/v1/upstreams/test"))
            .bearer_auth(admin_token)
            .json(&json!({ "scope": scope, "name": name }))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(resp["ok"], true, "probe failed for {scope}/{name}: {resp}");
    }

    let assert_overview_shows_global_and_nova = |overview: &Value, expected_online: u64| {
        assert_eq!(overview["onlineSessions"].as_u64(), Some(expected_online));
        let nova_proj = overview["projects"]
            .as_array()
            .unwrap()
            .iter()
            .find(|p| p["id"] == "nova")
            .expect("nova project overview");
        assert_eq!(nova_proj["onlineSessions"].as_u64(), Some(expected_online));

        let qoder = overview["activeClients"]
            .as_array()
            .unwrap()
            .iter()
            .find(|c| c["id"] == "qoder")
            .expect("qoder client in overview");
        assert_eq!(qoder["online"], true);
        let scopes: Vec<(&str, &str)> = qoder["scopes"]
            .as_array()
            .unwrap()
            .iter()
            .map(|s| (s["scope"].as_str().unwrap(), s["label"].as_str().unwrap()))
            .collect();
        assert_eq!(scopes, vec![("global", "全局"), ("nova", "NOVA")]);

        let keys: Vec<&str> = qoder["accessibleServerKeys"]
            .as_array()
            .unwrap()
            .iter()
            .map(|v| v.as_str().unwrap())
            .collect();
        assert_eq!(
            keys,
            vec!["global/memory-mcp", "nova/sqlkit", "nova/unprobed-aux"]
        );

        let servers = overview["servers"].as_array().unwrap();
        let sqlkit_srv = servers
            .iter()
            .find(|s| s["scopedId"] == "nova/sqlkit")
            .expect("nova/sqlkit server entry");
        assert_eq!(sqlkit_srv["projectName"], "NOVA");
        assert_eq!(sqlkit_srv["enabled"], true);
        let aux_srv = servers
            .iter()
            .find(|s| s["scopedId"] == "nova/unprobed-aux")
            .expect("nova/unprobed-aux server entry");
        assert_eq!(aux_srv["status"], "unprobed");
        assert_eq!(aux_srv["enabled"], true);
    };

    // 场景一：长流与无会话直调联动
    let inline_meta = json!({
        "io.modelcontextprotocol/protocolVersion": "2026-07-28",
        "io.modelcontextprotocol/clientInfo": { "name": "qoder", "version": "1.0.0" },
        "io.modelcontextprotocol/clientCapabilities": {}
    });

    gw.state.register_gateway_stream_with_mode(
        "gw-qoder-auto-stream".into(),
        None,
        true,
        None,
        "qoder".into(),
        Some("Qoder".into()),
        Some("qoder".into()),
    );
    let mut ev_rx = gw.state.subscribe_events();

    let stateless_call_resp = http_client
        .post(format!("{base}/gateway"))
        .bearer_auth(entry_token)
        .header("Accept", "application/json, text/event-stream")
        .header("MCP-Protocol-Version", "2026-07-28")
        .header("Mcp-Method", "tools/call")
        .header("Mcp-Name", "zevan__call_tool")
        .json(&json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "tools/call",
            "params": {
                "name": "zevan__call_tool",
                "arguments": {
                    "project": "nova",
                    "tool": "sqlkit__sql_list_databases"
                },
                "_meta": inline_meta
            }
        }))
        .send()
        .await
        .unwrap();
    assert!(
        stateless_call_resp.status().is_success(),
        "stateless auto call_tool failed: {}",
        stateless_call_resp.status()
    );
    let stateless_body = stateless_call_resp.text().await.unwrap();
    assert!(
        stateless_body.contains("databases:[nova_main]"),
        "expected sqlkit result, got: {stateless_body}"
    );

    // 校验连接事件早于调用事件
    let mut drained_events = Vec::new();
    while let Ok(ev) = ev_rx.try_recv() {
        drained_events.push(ev);
    }
    let connected_idx = drained_events
        .iter()
        .position(|e| {
            matches!(
                e,
                GatewayEvent::SessionConnected {
                    project_id: Some(pid),
                    ..
                } if pid == "nova"
            )
        })
        .expect("must emit SessionConnected for nova");
    let started_idx = drained_events
        .iter()
        .position(|e| {
            matches!(
                e,
                GatewayEvent::CallStarted {
                    server_id,
                    project_id: Some(pid),
                    ..
                } if server_id == "sqlkit" && pid == "nova"
            )
        })
        .expect("must emit CallStarted for nova/sqlkit");
    assert!(
        connected_idx < started_idx,
        "SessionConnected({connected_idx}) must precede CallStarted({started_idx})"
    );

    let overview_stream: Value = http_client
        .get(format!("{base}/api/v1/overview"))
        .bearer_auth(admin_token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_overview_shows_global_and_nova(&overview_stream, 1);

    // 校验后续请求继承长流项目
    let followup_resp = http_client
        .post(format!("{base}/gateway"))
        .bearer_auth(entry_token)
        .header("Accept", "application/json, text/event-stream")
        .header("MCP-Protocol-Version", "2026-07-28")
        .header("Mcp-Method", "tools/call")
        .header("Mcp-Name", "zevan__call_tool")
        .json(&json!({
            "jsonrpc": "2.0",
            "id": 2,
            "method": "tools/call",
            "params": {
                "name": "zevan__call_tool",
                "arguments": {
                    "tool": "sqlkit__sql_list_databases"
                },
                "_meta": inline_meta
            }
        }))
        .send()
        .await
        .unwrap();
    assert!(followup_resp.status().is_success());
    let followup_body = followup_resp.text().await.unwrap();
    assert!(followup_body.contains("databases:[nova_main]"));

    gw.state
        .unregister_gateway_stream("gw-qoder-auto-stream", "stream_closed");

    // 场景二：无状态 inline 直调项目
    while ev_rx.try_recv().is_ok() {}
    let inline_call_resp = http_client
        .post(format!("{base}/gateway"))
        .bearer_auth(entry_token)
        .header("Accept", "application/json, text/event-stream")
        .header("MCP-Protocol-Version", "2026-07-28")
        .header("Mcp-Method", "tools/call")
        .header("Mcp-Name", "zevan__call_tool")
        .json(&json!({
            "jsonrpc": "2.0",
            "id": 3,
            "method": "tools/call",
            "params": {
                "name": "zevan__call_tool",
                "arguments": {
                    "project": "nova",
                    "tool": "sqlkit__sql_list_databases"
                },
                "_meta": inline_meta
            }
        }))
        .send()
        .await
        .unwrap();
    assert!(inline_call_resp.status().is_success());
    let inline_body = inline_call_resp.text().await.unwrap();
    assert!(inline_body.contains("databases:[nova_main]"));

    let mut inline_events = Vec::new();
    while let Ok(ev) = ev_rx.try_recv() {
        inline_events.push(ev);
    }
    let inline_conn_idx = inline_events
        .iter()
        .position(|e| {
            matches!(
                e,
                GatewayEvent::SessionConnected {
                    project_id: Some(pid),
                    ..
                } if pid == "nova"
            )
        })
        .expect("inline auto call must emit SessionConnected for nova");
    let inline_start_idx = inline_events
        .iter()
        .position(|e| {
            matches!(
                e,
                GatewayEvent::CallStarted {
                    server_id,
                    project_id: Some(pid),
                    ..
                } if server_id == "sqlkit" && pid == "nova"
            )
        })
        .expect("inline auto call must emit CallStarted for nova/sqlkit");
    assert!(inline_conn_idx < inline_start_idx);

    let overview_inline: Value = http_client
        .get(format!("{base}/api/v1/overview"))
        .bearer_auth(admin_token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_overview_shows_global_and_nova(&overview_inline, 1);

    // 清理 inline 会话
    gw.state.finalize_session("inline:qoder", "closed");

    // 场景三：有状态会话直调项目
    let mut qoder_stateful = connect_agent(&format!("{base}/gateway"), entry_token, "qoder")
        .await
        .expect("connect stateful qoder default gateway");
    tokio::time::sleep(Duration::from_millis(80)).await;
    while ev_rx.try_recv().is_ok() {}

    let mut direct_call = CallToolRequestParams::new("zevan__call_tool");
    direct_call.arguments = Some(serde_json::Map::from_iter([
        ("project".into(), json!("nova")),
        ("tool".into(), json!("sqlkit__sql_list_databases")),
    ]));
    let direct_res = qoder_stateful.peer().call_tool(direct_call).await.unwrap();
    assert_ne!(direct_res.is_error, Some(true));
    assert_eq!(
        direct_res.content[0].as_text().unwrap().text,
        "databases:[nova_main]"
    );

    let mut stateful_events = Vec::new();
    while let Ok(ev) = ev_rx.try_recv() {
        stateful_events.push(ev);
    }
    let st_conn_idx = stateful_events
        .iter()
        .position(|e| {
            matches!(
                e,
                GatewayEvent::SessionConnected {
                    project_id: Some(pid),
                    ..
                } if pid == "nova"
            )
        })
        .expect("stateful direct call must emit SessionConnected for nova");
    let st_start_idx = stateful_events
        .iter()
        .position(|e| {
            matches!(
                e,
                GatewayEvent::CallStarted {
                    server_id,
                    project_id: Some(pid),
                    ..
                } if server_id == "sqlkit" && pid == "nova"
            )
        })
        .expect("stateful direct call must emit CallStarted for nova/sqlkit");
    assert!(st_conn_idx < st_start_idx);

    let overview_stateful: Value = http_client
        .get(format!("{base}/api/v1/overview"))
        .bearer_auth(admin_token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_overview_shows_global_and_nova(&overview_stateful, 1);

    let _ = qoder_stateful.close().await;
    gw.shutdown().await;
}

// ==================== 冷启动 standby、异步 HTTP/SSE 探测与目录保护 ====================

#[tokio::test]
async fn startup_http_probe_liveness_and_standby_catalog_protection() {
    let temp_dir = tempfile::tempdir().unwrap();

    // 哨兵 STDIO 脚本：拉起即写标记文件以校验不被冷启
    let stdio_flag = temp_dir.path().join("stdio_spawned.flag");
    let stdio_script = temp_dir.path().join("sentinel_stdio_mcp.mjs");
    fs::write(
        &stdio_script,
        format!(
            r#"
import fs from 'node:fs';
import readline from 'node:readline';
fs.writeFileSync({flag_json}, 'spawned');
const rl = readline.createInterface({{ input: process.stdin, crlfDelay: Infinity }});
rl.on('line', (line) => {{
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {{
    process.stdout.write(JSON.stringify({{
      jsonrpc: '2.0', id: msg.id,
      result: {{
        protocolVersion: '2025-03-26',
        capabilities: {{ tools: {{}} }},
        serverInfo: {{ name: 'sentinel-stdio', version: '1.0.0' }}
      }}
    }}) + '\n');
  }} else if (msg.method === 'tools/list') {{
    process.stdout.write(JSON.stringify({{
      jsonrpc: '2.0', id: msg.id,
      result: {{ tools: [{{ name: 'lazy_echo', description: 'Lazy stdio tool', inputSchema: {{ type: 'object' }} }}] }}
    }}) + '\n');
  }}
}});
"#,
            flag_json = serde_json::to_string(&stdio_flag.to_string_lossy().to_string()).unwrap()
        ),
    )
    .unwrap();

    let live_http_addr = start_mock_http_upstream().await;
    let live_sse_addr = start_mock_legacy_sse_upstream().await;

    // 挑选未监听端口模拟未启动的后台 HTTP 上游
    let dead_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let dead_http_addr = dead_listener.local_addr().unwrap();
    drop(dead_listener);

    let probe_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let gw_port = probe_listener.local_addr().unwrap().port();
    drop(probe_listener);

    let data_dir = temp_dir.path().join("data");
    let paths = DataPaths::from_root(data_dir.clone());
    paths.ensure_dirs().unwrap();

    let admin_token = "zv_adm_probe_secret_123456";
    let entry_token = "zv_ent_probe_secret_654321";

    let mut cfg = AppConfig::generate_default();
    cfg.listen = format!("127.0.0.1:{gw_port}");
    cfg.admin_token = admin_token.to_string();
    cfg.entry_tokens = vec![EntryToken {
        name: "default".into(),
        token: entry_token.to_string(),
        agent: None,
        client_kind: None,
        color: None,
    }];
    fs::write(&paths.config_file, serde_json::to_vec_pretty(&cfg).unwrap()).unwrap();

    let live_http_def = UpstreamDef {
        title: Some("Live HTTP".into()),
        transport: TransportKind::Http,
        url: Some(format!("http://{live_http_addr}/mcp")),
        share: Some(ShareScope::Global),
        startup_timeout_sec: Some(15),
        ..Default::default()
    };
    let dead_http_def = UpstreamDef {
        title: Some("Dead IntelliJ HTTP".into()),
        transport: TransportKind::Http,
        url: Some(format!("http://{dead_http_addr}/mcp")),
        share: Some(ShareScope::Global),
        tools: ToolFilterRules {
            allow: vec![],
            deny: vec!["hidden_secret".into()],
        },
        startup_timeout_sec: Some(15),
        ..Default::default()
    };
    let disabled_http_def = UpstreamDef {
        title: Some("Disabled HTTP".into()),
        transport: TransportKind::Http,
        url: Some(format!("http://{dead_http_addr}/disabled")),
        share: Some(ShareScope::Global),
        startup_timeout_sec: Some(15),
        enabled: false,
        ..Default::default()
    };

    let mut global_manifest = GlobalManifest::default();
    global_manifest
        .upstreams
        .insert("live-http".into(), live_http_def.clone());
    global_manifest
        .upstreams
        .insert("dead-http".into(), dead_http_def.clone());
    global_manifest
        .upstreams
        .insert("disabled-http".into(), disabled_http_def);
    fs::write(
        &paths.global_file,
        serde_json::to_vec_pretty(&global_manifest).unwrap(),
    )
    .unwrap();

    let proj_root = temp_dir.path().join("probe-proj");
    fs::create_dir_all(&proj_root).unwrap();
    let proj_root_str = proj_root.to_string_lossy().replace('\\', "/");

    let live_sse_def = UpstreamDef {
        title: Some("Project SSE".into()),
        transport: TransportKind::Sse,
        url: Some(format!("http://{live_sse_addr}/sse")),
        share: Some(ShareScope::Project),
        startup_timeout_sec: Some(15),
        ..Default::default()
    };
    let lazy_stdio_def = UpstreamDef {
        title: Some("Lazy STDIO".into()),
        command: Some("node".into()),
        args: vec![stdio_script.to_string_lossy().to_string()],
        cwd: Some("${projectRoot}".into()),
        share: Some(ShareScope::Session),
        startup_timeout_sec: Some(15),
        ..Default::default()
    };
    let mut proj_upstreams = IndexMap::new();
    proj_upstreams.insert("live-sse".into(), live_sse_def.clone());
    proj_upstreams.insert("lazy-stdio".into(), lazy_stdio_def.clone());
    let proj_manifest = ProjectManifest {
        name: "Probe Project".into(),
        root: proj_root_str.clone(),
        upstreams: proj_upstreams,
        ..Default::default()
    };
    fs::write(
        paths.project_file("proj-probe"),
        serde_json::to_vec_pretty(&proj_manifest).unwrap(),
    )
    .unwrap();

    // 预置历史 catalog 缓存，模拟重启前目录与过滤配置
    {
        let store = zevan_core::store::ZevanStore::open(&paths.db_file).unwrap();
        let schema = Arc::new(serde_json::Map::from_iter([(
            "type".to_string(),
            json!("object"),
        )]));
        let cached_http_tools = vec![
            Tool::new("ping_global", "Cached ping tool", schema.clone()),
            Tool::new("hidden_secret", "Cached denied tool", schema.clone()),
        ];
        store
            .upsert_catalog(&zevan_core::store::CatalogEntry {
                fingerprint: live_http_def.catalog_fingerprint(None),
                upstream: "live-http".into(),
                project: String::new(),
                fetched_at: 1_700_000_000,
                server_info: Some(Implementation::new("mock-http", "1.0.0")),
                instructions: Some("Cached live http".into()),
                tools: cached_http_tools.clone(),
            })
            .unwrap();
        store
            .upsert_catalog(&zevan_core::store::CatalogEntry {
                fingerprint: dead_http_def.catalog_fingerprint(None),
                upstream: "dead-http".into(),
                project: String::new(),
                fetched_at: 1_700_000_000,
                server_info: Some(Implementation::new("intellij", "1.0.0")),
                instructions: Some("Cached dead http".into()),
                tools: cached_http_tools,
            })
            .unwrap();
        store
            .upsert_catalog(&zevan_core::store::CatalogEntry {
                fingerprint: live_sse_def.catalog_fingerprint(Some(&proj_root_str)),
                upstream: "live-sse".into(),
                project: "proj-probe".into(),
                fetched_at: 1_700_000_000,
                server_info: Some(Implementation::new("mock-sse", "1.0.0")),
                instructions: None,
                tools: vec![Tool::new("open_file", "Open file", schema.clone())],
            })
            .unwrap();
        store
            .upsert_catalog(&zevan_core::store::CatalogEntry {
                fingerprint: lazy_stdio_def.catalog_fingerprint(Some(&proj_root_str)),
                upstream: "lazy-stdio".into(),
                project: "proj-probe".into(),
                fetched_at: 1_700_000_000,
                server_info: Some(Implementation::new("sentinel-stdio", "1.0.0")),
                instructions: None,
                tools: vec![Tool::new("lazy_echo", "Lazy stdio tool", schema)],
            })
            .unwrap();
    }

    let http_client = reqwest::Client::new();

    // ==================== 阶段 1：冷启动仅命中历史缓存未验活返回 standby ====================
    let gw_cold = start_gateway_with_options(
        Some(data_dir.clone()),
        GatewayStartOptions {
            startup_probe: false,
            ..Default::default()
        },
    )
    .await
    .expect("start cold gateway");
    let cold_base = format!("http://{}", gw_cold.listen_addr);

    let cold_list: Value = http_client
        .get(format!("{cold_base}/api/v1/upstreams"))
        .bearer_auth(admin_token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let find_status = |list: &Value, scope: &str, name: &str| -> String {
        list["items"]
            .as_array()
            .unwrap()
            .iter()
            .find(|it| it["scope"] == scope && it["name"] == name)
            .and_then(|it| it["status"].as_str())
            .unwrap_or("")
            .to_string()
    };
    assert_eq!(find_status(&cold_list, "global", "live-http"), "standby");
    assert_eq!(find_status(&cold_list, "global", "dead-http"), "standby");
    assert_eq!(
        find_status(&cold_list, "global", "disabled-http"),
        "disabled"
    );
    assert_eq!(find_status(&cold_list, "proj-probe", "live-sse"), "standby");
    assert_eq!(
        find_status(&cold_list, "proj-probe", "lazy-stdio"),
        "standby"
    );
    assert!(
        !stdio_flag.exists(),
        "cold startup without probe must never spawn STDIO process"
    );

    gw_cold.shutdown().await;

    // ==================== 阶段 2：默认启动触发后台异步 HTTP/SSE 探测 ====================
    let gw = start_gateway(Some(data_dir.clone()))
        .await
        .expect("start gateway with startup probe");
    let base = format!("http://{}", gw.listen_addr);

    // 等待全局启动探测收敛
    let deadline = tokio::time::Instant::now() + Duration::from_secs(12);
    let mut probed_list = json!({});
    loop {
        probed_list = http_client
            .get(format!("{base}/api/v1/upstreams"))
            .bearer_auth(admin_token)
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        let s_live_http = find_status(&probed_list, "global", "live-http");
        let s_dead_http = find_status(&probed_list, "global", "dead-http");
        if s_live_http == "ready" && s_dead_http == "failed" {
            break;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "startup async probe did not settle in time: live-http={s_live_http}, dead-http={s_dead_http}"
        );
        tokio::time::sleep(Duration::from_millis(120)).await;
    }

    assert_eq!(
        find_status(&probed_list, "proj-probe", "live-sse"),
        "standby",
        "idle project remote upstream must not be probed on startup"
    );

    // 接入项目会话触发按需探测
    let proj_client = connect_agent(
        &format!("{base}/gateway?project=proj-probe"),
        entry_token,
        "codex",
    )
    .await
    .expect("connect explicit project session");
    let proj_probe_deadline = tokio::time::Instant::now() + Duration::from_secs(12);
    loop {
        probed_list = http_client
            .get(format!("{base}/api/v1/upstreams"))
            .bearer_auth(admin_token)
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        if find_status(&probed_list, "proj-probe", "live-sse") == "ready" {
            break;
        }
        assert!(
            tokio::time::Instant::now() < proj_probe_deadline,
            "on-demand project probe did not settle live-sse to ready: {probed_list}"
        );
        tokio::time::sleep(Duration::from_millis(120)).await;
    }
    let active_overview: Value = http_client
        .get(format!("{base}/api/v1/overview"))
        .bearer_auth(admin_token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(active_overview["activeProjectIds"], json!(["proj-probe"]));
    let _ = proj_client.cancel().await;

    // STDIO 上游保持 standby 且哨兵文件不存在，停用 HTTP 保持 disabled
    assert_eq!(
        find_status(&probed_list, "proj-probe", "lazy-stdio"),
        "standby"
    );
    assert_eq!(
        find_status(&probed_list, "global", "disabled-http"),
        "disabled"
    );
    assert!(
        !stdio_flag.exists(),
        "startup async probe must never spawn any STDIO child process"
    );

    // 启动探测探完即释放，不保留长驻实例
    let health: Value = http_client
        .get(format!("{base}/health"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(health["runningInstances"], 0);

    // 不可达 HTTP 转 failed 后，历史目录与开关过滤仍完好
    let dead_detail: Value = http_client
        .get(format!("{base}/api/v1/upstreams/global/dead-http"))
        .bearer_auth(admin_token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(dead_detail["status"], "failed");
    assert!(
        dead_detail["failure"]["message"]
            .as_str()
            .is_some_and(|m| !m.is_empty()),
        "failed HTTP upstream must expose failure message: {dead_detail}"
    );
    let dead_tools = dead_detail["tools"].as_array().unwrap();
    assert_eq!(
        dead_tools.len(),
        2,
        "failed startup probe must preserve cached catalog tools"
    );
    let hidden_tool = dead_tools
        .iter()
        .find(|t| t["originalName"] == "hidden_secret")
        .unwrap();
    assert_eq!(hidden_tool["allowed"], false);

    // 总览 pending.failedInstances 携带 transport="http" 且不重复列入 unprobedUpstreams
    let overview: Value = http_client
        .get(format!("{base}/api/v1/overview"))
        .bearer_auth(admin_token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let failed_entry = overview["pending"]["failedInstances"]
        .as_array()
        .unwrap()
        .iter()
        .find(|f| f["scope"] == "global" && f["name"] == "dead-http")
        .expect("dead-http must be reported in pending.failedInstances");
    assert_eq!(failed_entry["transport"], "http");
    assert!(
        !overview["pending"]["unprobedUpstreams"]
            .as_array()
            .unwrap()
            .iter()
            .any(|u| u["scope"] == "global" && u["name"] == "dead-http"),
        "failed upstream must not be duplicated in unprobedUpstreams"
    );

    // 改非连接字段 title 保留验活，改 headers 重置验活
    let live_detail: Value = http_client
        .get(format!("{base}/api/v1/upstreams/global/live-http"))
        .bearer_auth(admin_token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let mut title_only_def = live_detail["definition"].clone();
    title_only_def["title"] = json!("Live HTTP Renamed");
    let put_title_resp: Value = http_client
        .put(format!("{base}/api/v1/upstreams/global/live-http"))
        .bearer_auth(admin_token)
        .json(&json!({
            "revision": live_detail["revision"],
            "definition": title_only_def,
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(put_title_resp["ok"], true);
    let after_title: Value = http_client
        .get(format!("{base}/api/v1/upstreams/global/live-http"))
        .bearer_auth(admin_token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(
        after_title["status"], "ready",
        "editing non-connection metadata must preserve verified liveness"
    );

    // 改非法头重置验活，改回有效后重探恢复 ready
    let mut bad_hdr_def = after_title["definition"].clone();
    bad_hdr_def["headers"] = json!({ "X-Zevan-Test": "invalid\nvalue" });
    let put_bad_hdr_resp: Value = http_client
        .put(format!("{base}/api/v1/upstreams/global/live-http"))
        .bearer_auth(admin_token)
        .json(&json!({
            "revision": after_title["revision"],
            "definition": bad_hdr_def,
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(put_bad_hdr_resp["ok"], true);
    let after_bad_hdr: Value = http_client
        .get(format!("{base}/api/v1/upstreams/global/live-http"))
        .bearer_auth(admin_token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_ne!(
        after_bad_hdr["status"], "ready",
        "editing connection headers must immediately clear stale verified liveness"
    );

    let mut valid_hdr_def = after_bad_hdr["definition"].clone();
    valid_hdr_def["headers"] = json!({ "X-Zevan-Test": "1" });
    let put_valid_hdr_resp: Value = http_client
        .put(format!("{base}/api/v1/upstreams/global/live-http"))
        .bearer_auth(admin_token)
        .json(&json!({
            "revision": after_bad_hdr["revision"],
            "definition": valid_hdr_def,
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(put_valid_hdr_resp["ok"], true);
    assert_eq!(put_valid_hdr_resp["autoProbing"], true);
    let hdr_probe_deadline = tokio::time::Instant::now() + Duration::from_secs(8);
    loop {
        let cur: Value = http_client
            .get(format!("{base}/api/v1/upstreams/global/live-http"))
            .bearer_auth(admin_token)
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        if cur["status"] == "ready" {
            break;
        }
        assert!(
            tokio::time::Instant::now() < hdr_probe_deadline,
            "auto re-probe after editing headers did not settle to ready: {cur}"
        );
        tokio::time::sleep(Duration::from_millis(80)).await;
    }

    // 不可达端口拉起后重测恢复 ready，原黑名单仍生效
    let recovered_listener = TcpListener::bind(dead_http_addr).await.unwrap();
    let recovered_cfg = StreamableHttpServerConfig::default().disable_allowed_hosts();
    let recovered_svc = StreamableHttpService::new(
        || Ok(MockHttpUpstream),
        Arc::new(LocalSessionManager::default()),
        recovered_cfg,
    );
    let recovered_app = Router::new().route_service("/mcp", recovered_svc);
    let recovered_handle = tokio::spawn(async move {
        let _ = axum::serve(recovered_listener, recovered_app).await;
    });

    let retest_resp: Value = http_client
        .post(format!("{base}/api/v1/upstreams/test"))
        .bearer_auth(admin_token)
        .json(&json!({ "scope": "global", "name": "dead-http" }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(
        retest_resp["ok"], true,
        "retest after recovery failed: {retest_resp}"
    );

    let recovered_detail: Value = http_client
        .get(format!("{base}/api/v1/upstreams/global/dead-http"))
        .bearer_auth(admin_token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(recovered_detail["status"], "ready");
    assert!(recovered_detail["failure"].is_null());
    let recovered_hidden = recovered_detail["tools"]
        .as_array()
        .unwrap()
        .iter()
        .find(|t| t["originalName"] == "hidden_secret")
        .unwrap();
    assert_eq!(recovered_hidden["allowed"], false);

    recovered_handle.abort();
    gw.shutdown().await;
}

// ==================== 保存自动探测、缓存保护与用途说明索引优先级 ====================

#[derive(Clone)]
struct WatchListChangedClient {
    name: &'static str,
    list_changed_count: Arc<std::sync::atomic::AtomicUsize>,
}

impl ClientHandler for WatchListChangedClient {
    fn get_info(&self) -> ClientConfig {
        let mut cfg = ClientConfig::new(
            ClientCapabilities::default(),
            Implementation::new(self.name, "1.0.0"),
        );
        cfg.protocol_version = ProtocolVersion::V_2025_03_26;
        cfg
    }

    async fn on_tool_list_changed(&self, _context: rmcp::service::NotificationContext<RoleClient>) {
        self.list_changed_count
            .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
    }
}

#[derive(Clone)]
struct DynamicOrderUpstream {
    include_refund: Arc<std::sync::atomic::AtomicBool>,
}

impl ServerHandler for DynamicOrderUpstream {
    fn get_info(&self) -> ServerConfig {
        let caps = ServerCapabilities::builder().enable_tools().build();
        ServerConfig::new(caps)
            .with_server_info(Implementation::new("order-mcp", "1.0.0"))
            .with_instructions("服务端默认说明：查询历史订单与账单明细")
            .with_protocol_version(ProtocolVersion::V_2025_03_26)
    }

    async fn list_tools(
        &self,
        _req: Option<PaginatedRequestParams>,
        _ctx: RequestContext<rmcp::RoleServer>,
    ) -> Result<ListToolsResult, rmcp::ErrorData> {
        let schema = Arc::new(serde_json::Map::from_iter([(
            "type".to_string(),
            json!("object"),
        )]));
        let mut tools = vec![Tool::new("list_orders", "List orders", schema.clone())];
        if self
            .include_refund
            .load(std::sync::atomic::Ordering::SeqCst)
        {
            tools.push(Tool::new("refund_order", "Refund order", schema));
        }
        Ok(ListToolsResult::with_all_items(tools))
    }

    async fn call_tool(
        &self,
        req: CallToolRequestParams,
        _ctx: RequestContext<rmcp::RoleServer>,
    ) -> Result<CallToolResponse, rmcp::ErrorData> {
        Ok(CallToolResponse::Complete(CallToolResult::success(vec![
            ContentBlock::text(format!("executed:{}", req.name)),
        ])))
    }
}

#[tokio::test]
async fn save_upstream_auto_probe_and_routing_descriptions_e2e() {
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

    let temp_dir = tempfile::tempdir().unwrap();

    // 哨兵 STDIO 脚本：验证保存编辑不触发 STDIO 冷启
    let stdio_flag = temp_dir.path().join("save_stdio_spawned.flag");
    let stdio_script = temp_dir.path().join("save_sentinel_stdio.mjs");
    fs::write(
        &stdio_script,
        format!(
            "import fs from 'node:fs';\nfs.writeFileSync({}, 'spawned');\n",
            serde_json::to_string(&stdio_flag.to_string_lossy().to_string()).unwrap()
        ),
    )
    .unwrap();

    // 启动可动态切工具并可关停的模拟 HTTP 上游
    let include_refund = Arc::new(AtomicBool::new(false));
    let up_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let up_addr = up_listener.local_addr().unwrap();
    let up_shutdown = tokio_util::sync::CancellationToken::new();
    let up_shutdown_srv = up_shutdown.clone();
    let up_flag = include_refund.clone();
    let up_handle = tokio::spawn(async move {
        let cfg = StreamableHttpServerConfig::default().disable_allowed_hosts();
        let svc = StreamableHttpService::new(
            move || {
                Ok(DynamicOrderUpstream {
                    include_refund: up_flag.clone(),
                })
            },
            Arc::new(LocalSessionManager::default()),
            cfg,
        );
        let app = Router::new().route_service("/mcp", svc);
        let _ = axum::serve(up_listener, app)
            .with_graceful_shutdown(async move {
                up_shutdown_srv.cancelled().await;
            })
            .await;
    });

    // 初始化网关配置并启动
    let probe_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let gw_port = probe_listener.local_addr().unwrap().port();
    drop(probe_listener);

    let data_dir = temp_dir.path().join("data");
    let paths = DataPaths::from_root(data_dir.clone());
    paths.ensure_dirs().unwrap();

    let admin_token = "zv_adm_save_probe_123456";
    let entry_token = "zv_ent_save_probe_654321";

    let mut cfg = AppConfig::generate_default();
    cfg.listen = format!("127.0.0.1:{gw_port}");
    cfg.admin_token = admin_token.to_string();
    cfg.entry_tokens = vec![EntryToken {
        name: "default".into(),
        token: entry_token.to_string(),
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

    // 建立在线默认 /gateway 自动路由客户端，监听 notifications/tools/list_changed
    let notify_counter = Arc::new(AtomicUsize::new(0));
    let client_cfg = StreamableHttpClientTransportConfig::with_uri(format!("{base}/gateway"))
        .auth_header(entry_token.to_string());
    let transport = StreamableHttpClientTransport::with_client(reqwest::Client::new(), client_cfg);
    let mut auto_cli = WatchListChangedClient {
        name: "claude-code",
        list_changed_count: notify_counter.clone(),
    }
    .serve_with_lifecycle(transport, ClientLifecycleMode::Initialize)
    .await
    .expect("connect watch client");
    // 等待客户端 standalone SSE 通知流就绪
    tokio::time::sleep(Duration::from_millis(120)).await;

    // 创建带首尾空白 description 的项目 shop
    let shop_root = temp_dir.path().join("shop-repo");
    fs::create_dir_all(&shop_root).unwrap();
    let create_proj_resp: Value = http_client
        .post(format!("{base}/api/v1/projects"))
        .bearer_auth(admin_token)
        .json(&json!({
            "id": "shop",
            "name": "零售商城",
            "root": shop_root.to_string_lossy(),
            "description": "  核心零售交易与订单履约系统  "
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(create_proj_resp["ok"], true);

    let proj_detail_init: Value = http_client
        .get(format!("{base}/api/v1/projects/shop"))
        .bearer_auth(admin_token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(
        proj_detail_init["manifest"]["description"],
        "核心零售交易与订单履约系统"
    );

    // 新增 STDIO 与停用 HTTP 不探测，纯空白 description 省略
    let create_stdio_resp: Value = http_client
        .post(format!("{base}/api/v1/upstreams"))
        .bearer_auth(admin_token)
        .json(&json!({
            "scope": "shop",
            "name": "sentinel-cli",
            "definition": {
                "transport": "stdio",
                "command": "node",
                "args": [stdio_script.to_string_lossy()],
                "description": "   \n  ",
                "enabled": true
            }
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(create_stdio_resp["ok"], true);
    assert_eq!(create_stdio_resp["autoProbing"], false);

    let create_disabled_http_resp: Value = http_client
        .post(format!("{base}/api/v1/upstreams"))
        .bearer_auth(admin_token)
        .json(&json!({
            "scope": "shop",
            "name": "disabled-api",
            "definition": {
                "transport": "http",
                "url": format!("http://{up_addr}/mcp"),
                "enabled": false
            }
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(create_disabled_http_resp["ok"], true);
    assert_eq!(create_disabled_http_resp["autoProbing"], false);

    tokio::time::sleep(Duration::from_millis(250)).await;
    assert!(
        !stdio_flag.exists(),
        "saving STDIO upstream must never spawn local process"
    );
    let shop_json_on_disk = fs::read_to_string(paths.project_file("shop")).unwrap();
    let shop_json_val: Value = serde_json::from_str(&shop_json_on_disk).unwrap();
    assert!(
        shop_json_val["upstreams"]["sentinel-cli"]
            .get("description")
            .is_none(),
        "blank upstream description must not be written to disk: {shop_json_on_disk}"
    );

    // 新增启用 HTTP 上游 order-api，保存后探通并推 list_changed
    let count_before_http_create = notify_counter.load(Ordering::SeqCst);
    let create_http_resp: Value = http_client
        .post(format!("{base}/api/v1/upstreams"))
        .bearer_auth(admin_token)
        .json(&json!({
            "scope": "shop",
            "name": "order-api",
            "definition": {
                "title": "Order API",
                "transport": "http",
                "url": format!("http://{up_addr}/mcp"),
                "enabled": true
            }
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(create_http_resp["ok"], true);
    assert_eq!(create_http_resp["autoProbing"], true);

    let deadline = tokio::time::Instant::now() + Duration::from_secs(8);
    let mut order_detail: Value;
    loop {
        order_detail = http_client
            .get(format!("{base}/api/v1/upstreams/shop/order-api"))
            .bearer_auth(admin_token)
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        if order_detail["status"] == "ready"
            && order_detail["tools"]
                .as_array()
                .is_some_and(|t| t.len() == 1)
            && notify_counter.load(Ordering::SeqCst) > count_before_http_create
        {
            break;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "auto probe after creating HTTP upstream did not converge: status={}, notifies={}",
            order_detail["status"],
            notify_counter.load(Ordering::SeqCst)
        );
        tokio::time::sleep(Duration::from_millis(80)).await;
    }

    // 核对自动路由描述含项目用途及 instructions 摘要
    let tools_after_create = auto_cli.peer().list_all_tools().await.unwrap();
    let use_proj_desc_1 = tools_after_create
        .iter()
        .find(|t| t.name == "zevan__use_project")
        .and_then(|t| t.description.as_deref())
        .unwrap_or("");
    assert!(
        use_proj_desc_1.contains("用途: 核心零售交易与订单履约系统"),
        "auto index must include project description: {use_proj_desc_1}"
    );
    assert!(
        use_proj_desc_1
            .contains("order-api (Order API) (1 工具)：服务端默认说明：查询历史订单与账单明细"),
        "auto index must fallback to catalog.instructions when upstream description is absent: {use_proj_desc_1}"
    );

    // 编辑上游补手写 description 与新工具，自动重探推送通知
    include_refund.store(true, Ordering::SeqCst);
    let count_before_http_edit = notify_counter.load(Ordering::SeqCst);
    let edit_http_resp: Value = http_client
        .put(format!("{base}/api/v1/upstreams/shop/order-api"))
        .bearer_auth(admin_token)
        .json(&json!({
            "revision": order_detail["revision"],
            "definition": {
                "title": "Order API",
                "description": "  手写优先说明：查询实时订单并执行售后退款  ",
                "transport": "http",
                "url": format!("http://{up_addr}/mcp"),
                "enabled": true
            }
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(edit_http_resp["ok"], true);
    assert_eq!(edit_http_resp["autoProbing"], true);

    let deadline_edit = tokio::time::Instant::now() + Duration::from_secs(8);
    loop {
        order_detail = http_client
            .get(format!("{base}/api/v1/upstreams/shop/order-api"))
            .bearer_auth(admin_token)
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        if order_detail["status"] == "ready"
            && order_detail["tools"]
                .as_array()
                .is_some_and(|t| t.len() == 2)
            && notify_counter.load(Ordering::SeqCst) > count_before_http_edit
        {
            break;
        }
        assert!(
            tokio::time::Instant::now() < deadline_edit,
            "auto probe after editing HTTP upstream did not update to 2 tools: {order_detail}"
        );
        tokio::time::sleep(Duration::from_millis(80)).await;
    }
    assert_eq!(
        order_detail["definition"]["description"],
        "手写优先说明：查询实时订单并执行售后退款"
    );

    let tools_after_edit = auto_cli.peer().list_all_tools().await.unwrap();
    let use_proj_desc_2 = tools_after_edit
        .iter()
        .find(|t| t.name == "zevan__use_project")
        .and_then(|t| t.description.as_deref())
        .unwrap_or("");
    assert!(
        use_proj_desc_2
            .contains("order-api (Order API) (2 工具)：手写优先说明：查询实时订单并执行售后退款")
            && !use_proj_desc_2.contains("服务端默认说明"),
        "manual upstream description must override catalog.instructions: {use_proj_desc_2}"
    );

    // 清空 description 推通知，移除空字段且不输出空标签
    let shop_cur: Value = http_client
        .get(format!("{base}/api/v1/projects/shop"))
        .bearer_auth(admin_token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let count_before_proj_clear = notify_counter.load(Ordering::SeqCst);
    let clear_proj_desc_resp: Value = http_client
        .put(format!("{base}/api/v1/projects/shop"))
        .bearer_auth(admin_token)
        .json(&json!({
            "revision": shop_cur["revision"],
            "name": "零售商城",
            "root": shop_cur["manifest"]["root"],
            "description": "   "
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(clear_proj_desc_resp["ok"], true);

    let deadline_proj = tokio::time::Instant::now() + Duration::from_secs(5);
    while notify_counter.load(Ordering::SeqCst) <= count_before_proj_clear {
        assert!(
            tokio::time::Instant::now() < deadline_proj,
            "updating project description in auto index must broadcast tools/list_changed"
        );
        tokio::time::sleep(Duration::from_millis(50)).await;
    }

    let shop_after_clear_disk = fs::read_to_string(paths.project_file("shop")).unwrap();
    let shop_after_clear_val: Value = serde_json::from_str(&shop_after_clear_disk).unwrap();
    assert!(
        shop_after_clear_val.get("description").is_none(),
        "cleared project description must be omitted on disk: {shop_after_clear_disk}"
    );
    let tools_after_proj_clear = auto_cli.peer().list_all_tools().await.unwrap();
    let use_proj_desc_3 = tools_after_proj_clear
        .iter()
        .find(|t| t.name == "zevan__use_project")
        .and_then(|t| t.description.as_deref())
        .unwrap_or("");
    assert!(!use_proj_desc_3.contains("用途:"));

    // 关停上游后编辑 order-api 转 failed，仍保留 2 项工具缓存
    up_shutdown.cancel();
    let _ = up_handle.await;

    let order_before_offline: Value = http_client
        .get(format!("{base}/api/v1/upstreams/shop/order-api"))
        .bearer_auth(admin_token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let offline_edit_resp: Value = http_client
        .put(format!("{base}/api/v1/upstreams/shop/order-api"))
        .bearer_auth(admin_token)
        .json(&json!({
            "revision": order_before_offline["revision"],
            "definition": {
                "title": "Order API Offline",
                "description": "",
                "transport": "http",
                "url": format!("http://{up_addr}/mcp"),
                "enabled": true
            }
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(offline_edit_resp["ok"], true);
    assert_eq!(offline_edit_resp["autoProbing"], true);

    let deadline_offline = tokio::time::Instant::now() + Duration::from_secs(8);
    let mut failed_detail: Value;
    loop {
        failed_detail = http_client
            .get(format!("{base}/api/v1/upstreams/shop/order-api"))
            .bearer_auth(admin_token)
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        if failed_detail["status"] == "failed" {
            break;
        }
        assert!(
            tokio::time::Instant::now() < deadline_offline,
            "offline HTTP edit auto-probe did not settle to failed: {failed_detail}"
        );
        tokio::time::sleep(Duration::from_millis(80)).await;
    }
    assert_eq!(
        failed_detail["tools"].as_array().map(Vec::len),
        Some(2),
        "failed auto-probe must strictly preserve existing SQLite tool catalog cache"
    );

    // 清空手写说明后，索引回退保留缓存中的 instructions 摘要
    let tools_after_offline = auto_cli.peer().list_all_tools().await.unwrap();
    let use_proj_desc_4 = tools_after_offline
        .iter()
        .find(|t| t.name == "zevan__use_project")
        .and_then(|t| t.description.as_deref())
        .unwrap_or("");
    assert!(
        use_proj_desc_4.contains("服务端默认说明：查询历史订单与账单明细"),
        "clearing upstream description must fallback to preserved catalog.instructions: {use_proj_desc_4}"
    );

    assert!(
        !stdio_flag.exists(),
        "STDIO sentinel must remain unspawned throughout entire save/edit lifecycle"
    );

    let _ = auto_cli.close().await;
    gw.shutdown().await;
}

// ==================== 离线 HTTP/SSE 退避复检与一键重检 API ====================

#[derive(Clone)]
struct CountingHttpUpstream {
    server_name: &'static str,
    tool_name: &'static str,
    hits: Arc<std::sync::atomic::AtomicUsize>,
}

impl ServerHandler for CountingHttpUpstream {
    fn get_info(&self) -> ServerConfig {
        self.hits.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        let caps = ServerCapabilities::builder().enable_tools().build();
        ServerConfig::new(caps)
            .with_server_info(Implementation::new(self.server_name, "1.0.0"))
            .with_protocol_version(ProtocolVersion::V_2025_03_26)
    }

    async fn list_tools(
        &self,
        _req: Option<PaginatedRequestParams>,
        _ctx: RequestContext<rmcp::RoleServer>,
    ) -> Result<ListToolsResult, rmcp::ErrorData> {
        let schema = Arc::new(serde_json::Map::from_iter([(
            "type".to_string(),
            json!("object"),
        )]));
        Ok(ListToolsResult::with_all_items(vec![Tool::new(
            self.tool_name,
            "Counting test tool",
            schema,
        )]))
    }

    async fn call_tool(
        &self,
        req: CallToolRequestParams,
        _ctx: RequestContext<rmcp::RoleServer>,
    ) -> Result<CallToolResponse, rmcp::ErrorData> {
        Ok(CallToolResponse::Complete(CallToolResult::success(vec![
            ContentBlock::text(format!("ok:{}", req.name)),
        ])))
    }
}

async fn spawn_counting_http_server(
    listener: TcpListener,
    server_name: &'static str,
    tool_name: &'static str,
    hits: Arc<std::sync::atomic::AtomicUsize>,
    shutdown: tokio_util::sync::CancellationToken,
) -> tokio::task::JoinHandle<()> {
    tokio::spawn(async move {
        let cfg = StreamableHttpServerConfig::default().disable_allowed_hosts();
        let svc = StreamableHttpService::new(
            move || {
                Ok(CountingHttpUpstream {
                    server_name,
                    tool_name,
                    hits: hits.clone(),
                })
            },
            Arc::new(LocalSessionManager::default()),
            cfg,
        );
        let app = Router::new().route_service("/mcp", svc);
        let _ = axum::serve(listener, app)
            .with_graceful_shutdown(async move {
                shutdown.cancelled().await;
            })
            .await;
    })
}

/// 用毫秒级退避验证后台低频静默复检
/// 跳过 STDIO、停用与健康项，持续失败保缓存
/// 离线 HTTP 拉起后探通转 `ready` 并广播 `tools/list_changed`
#[tokio::test]
async fn background_offline_recheck_recovers_delayed_http_skips_ineligible_and_preserves_catalog() {
    use std::sync::atomic::{AtomicUsize, Ordering};
    use zevan_core::OfflineRecheckBackoff;

    let temp_dir = tempfile::tempdir().unwrap();

    // 哨兵 STDIO 脚本：一旦被进程拉起即写文件
    let stdio_flag = temp_dir.path().join("bg_recheck_stdio.flag");
    let stdio_script = temp_dir.path().join("bg_recheck_stdio.mjs");
    fs::write(
        &stdio_script,
        format!(
            "import fs from 'node:fs';\nfs.writeFileSync({}, 'spawned');\n",
            serde_json::to_string(&stdio_flag.to_string_lossy().to_string()).unwrap()
        ),
    )
    .unwrap();

    // 启动健康 HTTP 上游与停用探测监听 HTTP 上游
    let healthy_hits = Arc::new(AtomicUsize::new(0));
    let healthy_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let healthy_addr = healthy_listener.local_addr().unwrap();
    let healthy_ct = tokio_util::sync::CancellationToken::new();
    let healthy_handle = spawn_counting_http_server(
        healthy_listener,
        "healthy-srv",
        "healthy_ping",
        healthy_hits.clone(),
        healthy_ct.clone(),
    )
    .await;

    let disabled_hits = Arc::new(AtomicUsize::new(0));
    let disabled_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let disabled_addr = disabled_listener.local_addr().unwrap();
    let disabled_ct = tokio_util::sync::CancellationToken::new();
    let disabled_handle = spawn_counting_http_server(
        disabled_listener,
        "disabled-srv",
        "disabled_ping",
        disabled_hits.clone(),
        disabled_ct.clone(),
    )
    .await;

    // 临时服务写历史缓存后关闭，模拟带缓存离线
    let cached_hits = Arc::new(AtomicUsize::new(0));
    let cached_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let cached_addr = cached_listener.local_addr().unwrap();
    let cached_ct = tokio_util::sync::CancellationToken::new();
    let cached_handle = spawn_counting_http_server(
        cached_listener,
        "cached-srv",
        "preserved_tool",
        cached_hits,
        cached_ct.clone(),
    )
    .await;

    // 为 delayed-http 预留空闲端口，模拟初始离线后拉起
    let delayed_probe = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let delayed_addr = delayed_probe.local_addr().unwrap();
    drop(delayed_probe);

    let gw_probe = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let gw_port = gw_probe.local_addr().unwrap().port();
    drop(gw_probe);

    let data_dir = temp_dir.path().join("data");
    let paths = DataPaths::from_root(data_dir.clone());
    paths.ensure_dirs().unwrap();

    let admin_token = "zv_adm_bg_recheck_123456";
    let entry_token = "zv_ent_bg_recheck_654321";

    let mut cfg = AppConfig::generate_default();
    cfg.listen = format!("127.0.0.1:{gw_port}");
    cfg.admin_token = admin_token.to_string();
    cfg.entry_tokens = vec![EntryToken {
        name: "default".into(),
        token: entry_token.to_string(),
        agent: None,
        client_kind: None,
        color: None,
    }];
    fs::write(&paths.config_file, serde_json::to_vec_pretty(&cfg).unwrap()).unwrap();

    let mut global_manifest = GlobalManifest::default();
    global_manifest.upstreams.insert(
        "healthy-http".into(),
        UpstreamDef {
            title: Some("Healthy HTTP".into()),
            transport: TransportKind::Http,
            url: Some(format!("http://{healthy_addr}/mcp")),
            share: Some(ShareScope::Global),
            startup_timeout_sec: Some(2),
            ..Default::default()
        },
    );
    global_manifest.upstreams.insert(
        "disabled-http".into(),
        UpstreamDef {
            title: Some("Disabled HTTP".into()),
            transport: TransportKind::Http,
            url: Some(format!("http://{disabled_addr}/mcp")),
            share: Some(ShareScope::Global),
            startup_timeout_sec: Some(2),
            enabled: false,
            ..Default::default()
        },
    );
    global_manifest.upstreams.insert(
        "sentinel-stdio".into(),
        UpstreamDef {
            title: Some("Sentinel Stdio".into()),
            command: Some("node".into()),
            args: vec![stdio_script.to_string_lossy().to_string()],
            share: Some(ShareScope::Session),
            startup_timeout_sec: Some(2),
            ..Default::default()
        },
    );
    global_manifest.upstreams.insert(
        "cached-offline".into(),
        UpstreamDef {
            title: Some("Cached Offline".into()),
            transport: TransportKind::Http,
            url: Some(format!("http://{cached_addr}/mcp")),
            share: Some(ShareScope::Global),
            startup_timeout_sec: Some(2),
            ..Default::default()
        },
    );
    global_manifest.upstreams.insert(
        "delayed-http".into(),
        UpstreamDef {
            title: Some("Delayed HTTP".into()),
            transport: TransportKind::Http,
            url: Some(format!("http://{delayed_addr}/mcp")),
            share: Some(ShareScope::Global),
            startup_timeout_sec: Some(2),
            ..Default::default()
        },
    );
    fs::write(
        &paths.global_file,
        serde_json::to_vec_pretty(&global_manifest).unwrap(),
    )
    .unwrap();

    // 注入 `60ms -> 120ms -> 240ms` 毫秒级退避序列以实现秒级确定性验证
    let gw = start_gateway_with_options(
        Some(data_dir),
        GatewayStartOptions {
            startup_probe: true,
            startup_probe_timeout_sec: 2,
            offline_recheck: true,
            offline_recheck_backoff: OfflineRecheckBackoff::with_intervals([
                Duration::from_millis(60),
                Duration::from_millis(120),
                Duration::from_millis(240),
            ]),
        },
    )
    .await
    .expect("start gateway with custom backoff");
    let base = format!("http://{}", gw.listen_addr);
    let http_client = reqwest::Client::new();

    // 等待初始探测收敛：healthy-http 与 cached-offline 为 ready，delayed-http 为 failed
    let init_deadline = tokio::time::Instant::now() + Duration::from_secs(6);
    loop {
        let up_res: Value = http_client
            .get(format!("{base}/api/v1/upstreams"))
            .bearer_auth(admin_token)
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        let items = up_res["items"].as_array().unwrap();
        let healthy_st = items
            .iter()
            .find(|u| u["name"] == "healthy-http")
            .and_then(|u| u["status"].as_str());
        let cached_st = items
            .iter()
            .find(|u| u["name"] == "cached-offline")
            .and_then(|u| u["status"].as_str());
        let delayed_st = items
            .iter()
            .find(|u| u["name"] == "delayed-http")
            .and_then(|u| u["status"].as_str());
        if healthy_st == Some("ready") && cached_st == Some("ready") && delayed_st == Some("failed")
        {
            break;
        }
        assert!(
            tokio::time::Instant::now() < init_deadline,
            "initial probe states did not settle: {items:?}"
        );
        tokio::time::sleep(Duration::from_millis(50)).await;
    }

    // 关闭 cached-offline 并触发探测失败，进入带缓存失败态
    cached_ct.cancel();
    let _ = cached_handle.await;
    let force_fail_resp: Value = http_client
        .post(format!("{base}/api/v1/upstreams/test"))
        .bearer_auth(admin_token)
        .json(&json!({ "scope": "global", "name": "cached-offline" }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(force_fail_resp["ok"], false);

    let baseline_healthy_hits = healthy_hits.load(Ordering::SeqCst);
    assert_eq!(disabled_hits.load(Ordering::SeqCst), 0);

    // 连接活跃客户端监听 notifications/tools/list_changed
    let notify_counter = Arc::new(AtomicUsize::new(0));
    let cli_cfg = StreamableHttpClientTransportConfig::with_uri(format!("{base}/gateway"))
        .auth_header(entry_token.to_string());
    let mut watch_cli = WatchListChangedClient {
        name: "claude-code",
        list_changed_count: notify_counter.clone(),
    }
    .serve_with_lifecycle(
        StreamableHttpClientTransport::with_client(reqwest::Client::new(), cli_cfg),
        ClientLifecycleMode::Initialize,
    )
    .await
    .expect("connect watch client");
    tokio::time::sleep(Duration::from_millis(120)).await;

    // 多轮退避持续失败，不触碰 STDIO 且保历史缓存
    tokio::time::sleep(Duration::from_millis(320)).await;
    assert!(
        !stdio_flag.exists(),
        "background recheck must never cold-spawn STDIO upstream"
    );
    assert_eq!(
        disabled_hits.load(Ordering::SeqCst),
        0,
        "background recheck must never touch disabled upstream"
    );
    assert_eq!(
        healthy_hits.load(Ordering::SeqCst),
        baseline_healthy_hits,
        "background recheck must never re-probe already ready upstream"
    );

    let cached_detail: Value = http_client
        .get(format!("{base}/api/v1/upstreams/global/cached-offline"))
        .bearer_auth(admin_token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(cached_detail["status"], "failed");
    assert_eq!(
        cached_detail["tools"].as_array().map(Vec::len),
        Some(1),
        "repeated background recheck failures must strictly preserve existing SQLite tool catalog"
    );
    assert_eq!(cached_detail["tools"][0]["originalName"], "preserved_tool");

    let ov_during_fail: Value = http_client
        .get(format!("{base}/api/v1/overview"))
        .bearer_auth(admin_token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let failed_list = ov_during_fail["pending"]["failedInstances"]
        .as_array()
        .unwrap();
    assert!(
        failed_list
            .iter()
            .any(|f| f["scope"] == "global" && f["name"] == "cached-offline"),
        "failed banner identity (scope + name) must stay stable across background recheck failures"
    );

    // 原端口拉起 delayed-http，校验后台静默复检自动恢复
    let count_before_recovery = notify_counter.load(Ordering::SeqCst);
    let delayed_hits = Arc::new(AtomicUsize::new(0));
    let delayed_listener = TcpListener::bind(delayed_addr).await.unwrap();
    let delayed_ct = tokio_util::sync::CancellationToken::new();
    let delayed_handle = spawn_counting_http_server(
        delayed_listener,
        "delayed-srv",
        "recovered_tool",
        delayed_hits,
        delayed_ct.clone(),
    )
    .await;

    let recover_deadline = tokio::time::Instant::now() + Duration::from_secs(6);
    loop {
        let detail: Value = http_client
            .get(format!("{base}/api/v1/upstreams/global/delayed-http"))
            .bearer_auth(admin_token)
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        if detail["status"] == "ready"
            && detail["failure"].is_null()
            && detail["tools"].as_array().is_some_and(|t| t.len() == 1)
            && notify_counter.load(Ordering::SeqCst) > count_before_recovery
        {
            break;
        }
        assert!(
            tokio::time::Instant::now() < recover_deadline,
            "background offline recheck did not auto-recover delayed-http: detail={detail}, notifies={}",
            notify_counter.load(Ordering::SeqCst)
        );
        tokio::time::sleep(Duration::from_millis(60)).await;
    }

    // 校验可见工具含新恢复工具且无失败残留
    let cli_tools = watch_cli.peer().list_all_tools().await.unwrap();
    assert!(
        cli_tools
            .iter()
            .any(|t| t.name.as_ref() == "delayed-http__recovered_tool"),
        "active client must expose tool from auto-recovered upstream"
    );
    let ov_after_recover: Value = http_client
        .get(format!("{base}/api/v1/overview"))
        .bearer_auth(admin_token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(
        !ov_after_recover["pending"]["failedInstances"]
            .as_array()
            .unwrap()
            .iter()
            .any(|f| f["name"] == "delayed-http"),
        "recovered upstream must be cleared from overview failedInstances"
    );
    assert!(!stdio_flag.exists());
    assert_eq!(disabled_hits.load(Ordering::SeqCst), 0);
    assert_eq!(healthy_hits.load(Ordering::SeqCst), baseline_healthy_hits);

    let _ = watch_cli.close().await;
    healthy_ct.cancel();
    disabled_ct.cancel();
    delayed_ct.cancel();
    let _ = healthy_handle.await;
    let _ = disabled_handle.await;
    let _ = delayed_handle.await;
    gw.shutdown().await;
}

/// 校验手动重检离线远程服务接口
/// 覆盖 `scope` 过滤、全量重检与跳过 STDIO 和健康项
#[tokio::test]
async fn manual_recheck_offline_api_reports_accurate_stats_and_respects_scope_and_filters() {
    use std::sync::atomic::{AtomicUsize, Ordering};

    let temp_dir = tempfile::tempdir().unwrap();

    let stdio_flag = temp_dir.path().join("manual_recheck_stdio.flag");
    let stdio_script = temp_dir.path().join("manual_recheck_stdio.mjs");
    fs::write(
        &stdio_script,
        format!(
            "import fs from 'node:fs';\nfs.writeFileSync({}, 'spawned');\n",
            serde_json::to_string(&stdio_flag.to_string_lossy().to_string()).unwrap()
        ),
    )
    .unwrap();

    // 健康 HTTP、停用 HTTP
    let healthy_hits = Arc::new(AtomicUsize::new(0));
    let healthy_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let healthy_addr = healthy_listener.local_addr().unwrap();
    let healthy_ct = tokio_util::sync::CancellationToken::new();
    let healthy_handle = spawn_counting_http_server(
        healthy_listener,
        "healthy-srv",
        "healthy_tool",
        healthy_hits.clone(),
        healthy_ct.clone(),
    )
    .await;

    let disabled_hits = Arc::new(AtomicUsize::new(0));
    let disabled_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let disabled_addr = disabled_listener.local_addr().unwrap();
    let disabled_ct = tokio_util::sync::CancellationToken::new();
    let disabled_handle = spawn_counting_http_server(
        disabled_listener,
        "disabled-srv",
        "disabled_tool",
        disabled_hits.clone(),
        disabled_ct.clone(),
    )
    .await;

    // 预留三个离线端口：全局恢复、全局离线与 alpha 恢复
    let glob_rec_probe = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let glob_rec_addr = glob_rec_probe.local_addr().unwrap();
    drop(glob_rec_probe);

    let glob_dead_probe = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let glob_dead_addr = glob_dead_probe.local_addr().unwrap();
    drop(glob_dead_probe);

    let proj_rec_probe = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let proj_rec_addr = proj_rec_probe.local_addr().unwrap();
    drop(proj_rec_probe);

    let gw_probe = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let gw_port = gw_probe.local_addr().unwrap().port();
    drop(gw_probe);

    let data_dir = temp_dir.path().join("data");
    let paths = DataPaths::from_root(data_dir.clone());
    paths.ensure_dirs().unwrap();

    let admin_token = "zv_adm_manual_recheck_123456";
    let entry_token = "zv_ent_manual_recheck_654321";

    let mut cfg = AppConfig::generate_default();
    cfg.listen = format!("127.0.0.1:{gw_port}");
    cfg.admin_token = admin_token.to_string();
    cfg.entry_tokens = vec![EntryToken {
        name: "default".into(),
        token: entry_token.to_string(),
        agent: None,
        client_kind: None,
        color: None,
    }];
    fs::write(&paths.config_file, serde_json::to_vec_pretty(&cfg).unwrap()).unwrap();

    let mut global_manifest = GlobalManifest::default();
    global_manifest.upstreams.insert(
        "healthy-http".into(),
        UpstreamDef {
            transport: TransportKind::Http,
            url: Some(format!("http://{healthy_addr}/mcp")),
            share: Some(ShareScope::Global),
            startup_timeout_sec: Some(2),
            ..Default::default()
        },
    );
    global_manifest.upstreams.insert(
        "disabled-http".into(),
        UpstreamDef {
            transport: TransportKind::Http,
            url: Some(format!("http://{disabled_addr}/mcp")),
            share: Some(ShareScope::Global),
            startup_timeout_sec: Some(2),
            enabled: false,
            ..Default::default()
        },
    );
    global_manifest.upstreams.insert(
        "sentinel-stdio".into(),
        UpstreamDef {
            command: Some("node".into()),
            args: vec![stdio_script.to_string_lossy().to_string()],
            share: Some(ShareScope::Session),
            startup_timeout_sec: Some(2),
            ..Default::default()
        },
    );
    global_manifest.upstreams.insert(
        "glob-recover".into(),
        UpstreamDef {
            transport: TransportKind::Http,
            url: Some(format!("http://{glob_rec_addr}/mcp")),
            share: Some(ShareScope::Global),
            startup_timeout_sec: Some(2),
            ..Default::default()
        },
    );
    global_manifest.upstreams.insert(
        "glob-dead".into(),
        UpstreamDef {
            transport: TransportKind::Http,
            url: Some(format!("http://{glob_dead_addr}/mcp")),
            share: Some(ShareScope::Global),
            startup_timeout_sec: Some(2),
            ..Default::default()
        },
    );
    fs::write(
        &paths.global_file,
        serde_json::to_vec_pretty(&global_manifest).unwrap(),
    )
    .unwrap();

    let alpha_root = temp_dir.path().join("alpha-repo");
    fs::create_dir_all(&alpha_root).unwrap();
    let mut alpha_upstreams = IndexMap::new();
    alpha_upstreams.insert(
        "proj-recover".into(),
        UpstreamDef {
            transport: TransportKind::Http,
            url: Some(format!("http://{proj_rec_addr}/mcp")),
            share: Some(ShareScope::Project),
            startup_timeout_sec: Some(2),
            ..Default::default()
        },
    );
    let alpha_manifest = ProjectManifest {
        name: "Alpha".into(),
        root: alpha_root.to_string_lossy().replace('\\', "/"),
        upstreams: alpha_upstreams,
        ..Default::default()
    };
    fs::write(
        paths.project_file("alpha"),
        serde_json::to_vec_pretty(&alpha_manifest).unwrap(),
    )
    .unwrap();

    // 关闭自动探测与周期复检，由手动重检驱动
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

    // 鉴权校验：未携带管理员令牌必须返回 401
    let unauth_resp = http_client
        .post(format!("{base}/api/v1/upstreams/recheck-offline"))
        .send()
        .await
        .unwrap();
    assert_eq!(unauth_resp.status().as_u16(), 401);

    // 已移除的旧路径返回 404
    let removed_resp = http_client
        .post(format!("{base}/api/upstreams/recheck-offline"))
        .bearer_auth(admin_token)
        .send()
        .await
        .unwrap();
    assert_eq!(removed_resp.status().as_u16(), 404);

    // 先将 healthy-http 单测置为 ready，记录命中数基线
    let test_healthy: Value = http_client
        .post(format!("{base}/api/v1/upstreams/test"))
        .bearer_auth(admin_token)
        .json(&json!({ "scope": "global", "name": "healthy-http" }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(test_healthy["ok"], true);
    let baseline_healthy_hits = healthy_hits.load(Ordering::SeqCst);

    // 拉起 alpha 服务按 scope="alpha" 重检，仅恢复该项目 1 项
    let proj_hits = Arc::new(AtomicUsize::new(0));
    let proj_listener = TcpListener::bind(proj_rec_addr).await.unwrap();
    let proj_ct = tokio_util::sync::CancellationToken::new();
    let proj_handle = spawn_counting_http_server(
        proj_listener,
        "alpha-srv",
        "alpha_tool",
        proj_hits,
        proj_ct.clone(),
    )
    .await;

    let alpha_recheck: Value = http_client
        .post(format!("{base}/api/v1/upstreams/recheck-offline"))
        .bearer_auth(admin_token)
        .json(&json!({ "scope": "alpha" }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(
        alpha_recheck,
        json!({ "checked": 1, "recovered": 1, "stillFailed": 0 })
    );

    // 对健康项目 alpha 再次重检，0 离线项返回全 0
    let alpha_zero_recheck: Value = http_client
        .post(format!("{base}/api/v1/upstreams/recheck-offline"))
        .bearer_auth(admin_token)
        .json(&json!({ "scope": "alpha" }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(
        alpha_zero_recheck,
        json!({ "checked": 0, "recovered": 0, "stillFailed": 0 })
    );

    // 拉起服务并执行无请求体全量重检
    let glob_rec_hits = Arc::new(AtomicUsize::new(0));
    let glob_rec_listener = TcpListener::bind(glob_rec_addr).await.unwrap();
    let glob_rec_ct = tokio_util::sync::CancellationToken::new();
    let glob_rec_handle = spawn_counting_http_server(
        glob_rec_listener,
        "glob-rec-srv",
        "glob_rec_tool",
        glob_rec_hits,
        glob_rec_ct.clone(),
    )
    .await;

    let full_recheck: Value = http_client
        .post(format!("{base}/api/v1/upstreams/recheck-offline"))
        .bearer_auth(admin_token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(
        full_recheck,
        json!({ "checked": 2, "recovered": 1, "stillFailed": 1 }),
        "full recheck must inspect only glob-recover and glob-dead (skipping ready healthy-http, alpha/proj-recover, disabled-http and sentinel-stdio)"
    );

    assert!(
        !stdio_flag.exists(),
        "manual recheck must never touch STDIO"
    );
    assert_eq!(disabled_hits.load(Ordering::SeqCst), 0);
    assert_eq!(healthy_hits.load(Ordering::SeqCst), baseline_healthy_hits);

    // 停用最后一个离线项 glob-dead 后，全量重检返回全 0
    let dead_detail: Value = http_client
        .get(format!("{base}/api/v1/upstreams/global/glob-dead"))
        .bearer_auth(admin_token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let mut disabled_dead_def = dead_detail["definition"].clone();
    disabled_dead_def["enabled"] = json!(false);
    let _ = http_client
        .put(format!("{base}/api/v1/upstreams/global/glob-dead"))
        .bearer_auth(admin_token)
        .json(&json!({
            "revision": dead_detail["revision"],
            "definition": disabled_dead_def,
        }))
        .send()
        .await
        .unwrap();

    let all_zero_recheck: Value = http_client
        .post(format!("{base}/api/v1/upstreams/recheck-offline"))
        .bearer_auth(admin_token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(
        all_zero_recheck,
        json!({ "checked": 0, "recovered": 0, "stillFailed": 0 })
    );

    healthy_ct.cancel();
    disabled_ct.cancel();
    proj_ct.cancel();
    glob_rec_ct.cancel();
    let _ = healthy_handle.await;
    let _ = disabled_handle.await;
    let _ = proj_handle.await;
    let _ = glob_rec_handle.await;
    gw.shutdown().await;
}

// ==================== 工具 Schema 输出与单工具试运行验证 ====================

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
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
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
    let offline_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let offline_addr = offline_listener.local_addr().unwrap();
    drop(offline_listener);

    let gw_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let gw_port = gw_listener.local_addr().unwrap().port();
    drop(gw_listener);

    let data_dir = temp_dir.path().join("data");
    let paths = DataPaths::from_root(data_dir.clone());
    paths.ensure_dirs().unwrap();

    let admin_token = "zv_adm_play_secret_123456";
    let entry_token = "zv_ent_play_secret_654321";

    let mut cfg = AppConfig::generate_default();
    cfg.listen = format!("127.0.0.1:{gw_port}");
    cfg.admin_token = admin_token.to_string();
    cfg.entry_tokens = vec![EntryToken {
        name: "default".into(),
        token: entry_token.to_string(),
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
            url: Some(format!("http://{offline_addr}/mcp")),
            share: Some(ShareScope::Global),
            startup_timeout_sec: Some(2),
            ..Default::default()
        },
    );
    fs::write(
        &paths.global_file,
        serde_json::to_vec_pretty(&global_manifest).unwrap(),
    )
    .unwrap();

    let demo_root = temp_dir.path().join("demo-repo");
    fs::create_dir_all(&demo_root).unwrap();
    let mut demo_upstreams = IndexMap::new();
    demo_upstreams.insert(
        "echo-cli".into(),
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
    );
    let demo_manifest = ProjectManifest {
        name: "Demo Play".into(),
        root: demo_root.to_string_lossy().replace('\\', "/"),
        upstreams: demo_upstreams,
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

    // 探测 play-http，校验详情返回 inputSchema 与白名单态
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

    // 校验入口令牌调用管理试运行接口返回 401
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

    // 正常调用已启用工具并返回 durationMs 与 structuredContent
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

    // 白名单关闭态工具可试运行，校验省略与 null 入参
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

    // 区分上游工具返回 isError: true 与离线连接报错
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

    // 校验错误码：不存在 404，停用或非法入参返回 400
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
            .contains("停用")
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

    // STDIO 全工具 `deny=["*"]` 仍可试运行且用后即回收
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

    // 校验试运行不伪造总览节点且不污染 calls 表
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

// ==================== 配置包导出脱敏、预检校验与快照合并导入 ====================

/// 启动计数远程模拟服务
async fn start_counting_http_upstream(
    tool_name: &'static str,
) -> (SocketAddr, Arc<std::sync::atomic::AtomicUsize>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let hits = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let hits_clone = hits.clone();
    let cfg = StreamableHttpServerConfig::default().disable_allowed_hosts();
    let svc = StreamableHttpService::new(
        move || {
            Ok(CountingHttpUpstream {
                server_name: "backup-mock-http",
                tool_name,
                hits: hits_clone.clone(),
            })
        },
        Arc::new(LocalSessionManager::default()),
        cfg,
    );
    let app = Router::new().route_service("/mcp", svc);
    tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    (addr, hits)
}

/// 验证备份导出预检与导入全链路
#[tokio::test]
async fn backup_export_preview_and_import_e2e() {
    use std::sync::atomic::{AtomicUsize, Ordering};

    // 初始化隔离数据目录
    let temp_dir = tempfile::tempdir().unwrap();

    // 写入标准输入输出哨兵脚本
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

    // 启动远程模拟上游
    let (active_http_addr, active_hits) = start_counting_http_upstream("backup_ping").await;
    let (over_http_addr, over_hits) = start_counting_http_upstream("over_ping").await;
    let (disabled_http_addr, disabled_hits) = start_counting_http_upstream("disabled_ping").await;

    // 分配空闲网关监听端口
    let probe_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let gw_port = probe_listener.local_addr().unwrap().port();
    drop(probe_listener);

    let data_dir = temp_dir.path().join("data");
    let paths = DataPaths::from_root(data_dir.clone());
    paths.ensure_dirs().unwrap();

    let admin_token = "zv_adm_backup_test_888888";
    let entry_token = "zv_ent_backup_test_999999";

    let mut cfg = AppConfig::generate_default();
    cfg.listen = format!("127.0.0.1:{gw_port}");
    cfg.admin_token = admin_token.to_string();
    cfg.entry_tokens = vec![EntryToken {
        name: "codex-cli".into(),
        token: entry_token.to_string(),
        agent: Some("codex".into()),
        client_kind: Some("codex".into()),
        color: Some("#2ead94".into()),
    }];
    fs::write(&paths.config_file, serde_json::to_vec_pretty(&cfg).unwrap()).unwrap();

    // 写入初始全局与项目配置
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
    fs::write(
        &paths.global_file,
        serde_json::to_vec_pretty(&global_manifest).unwrap(),
    )
    .unwrap();

    let mut demo_ups = IndexMap::new();
    demo_ups.insert(
        "demo-keep".into(),
        UpstreamDef {
            transport: TransportKind::Http,
            url: Some("http://127.0.0.1:19993/mcp".into()),
            share: Some(ShareScope::Project),
            startup_timeout_sec: Some(5),
            enabled: false,
            ..Default::default()
        },
    );
    fs::write(
        paths.project_file("demo"),
        serde_json::to_vec_pretty(&ProjectManifest {
            name: "Initial Demo".into(),
            root: "D:/Projects/demo".into(),
            upstreams: demo_ups,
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

    // 启动网关服务
    let gw = start_gateway_with_options(
        Some(data_dir.clone()),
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

    // 校验默认脱敏导出与无令牌边界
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
    assert_eq!(exp_redacted["schemaVersion"], 1);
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

    // 校验显式不脱敏导出保留原值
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

    // 校验非法版本号返回 400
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

    // 建立在线客户端监听工具变更通知
    let list_changed_counter = Arc::new(AtomicUsize::new(0));
    let client_cfg = StreamableHttpClientTransportConfig::with_uri(format!("{base}/gateway"))
        .auth_header(entry_token.to_string());
    let transport = StreamableHttpClientTransport::with_client(reqwest::Client::new(), client_cfg);
    let watcher_client = WatchListChangedClient {
        name: "claude-code",
        list_changed_count: list_changed_counter.clone(),
    }
    .serve_with_lifecycle(transport, ClientLifecycleMode::Initialize)
    .await
    .expect("connect watcher client");

    // 构造混合协议测试导入包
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

    // 预检合并模式差异与脱敏计数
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
        json!(["new-http", "off-http", "sentinel-cli"])
    );
    assert_eq!(prev_merge["projects"]["added"], json!(["alpha"]));
    assert_eq!(prev_merge["projects"]["skipped"], json!(["demo"]));

    // 执行合并导入并校验探测与备份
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

    // 等待新增远程服务异步探测完成
    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    loop {
        let tools = watcher_client.peer().list_all_tools().await.unwrap();
        if tools.iter().any(|t| t.name == "new-http__backup_ping")
            && list_changed_counter.load(Ordering::SeqCst) > 0
        {
            break;
        }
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

    // 执行覆盖模式导入并校验保留未提及配置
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

    // 等待被覆盖启用的远程服务完成探测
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

    // 校验未提及服务与项目完整保留
    let ups_after: Value = http_client
        .get(format!("{base}/api/v1/upstreams"))
        .bearer_auth(admin_token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let up_keys: Vec<String> = ups_after["items"]
        .as_array()
        .unwrap()
        .iter()
        .map(|u| {
            format!(
                "{}/{}",
                u["scope"].as_str().unwrap(),
                u["name"].as_str().unwrap()
            )
        })
        .collect();
    assert!(up_keys.contains(&"global/keep-local".to_string()));
    assert!(up_keys.contains(&"demo/demo-keep".to_string()));
    assert!(up_keys.contains(&"demo/demo-added".to_string()));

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

    let _ = watcher_client.cancel().await;
    gw.shutdown().await;
}

/// 验证可见性优先级与拦截审计隔离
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
    fs::write(
        &paths.global_file,
        serde_json::to_vec_pretty(&global_manifest).unwrap(),
    )
    .unwrap();

    let proj_root = temp_dir.path().join("proj-alpha");
    fs::create_dir_all(&proj_root).unwrap();
    let mut proj_ups = IndexMap::new();
    proj_ups.insert(
        "proj-up".into(),
        UpstreamDef {
            transport: TransportKind::Http,
            url: Some(format!("http://{up_addr}/mcp")),
            share: Some(ShareScope::Project),
            startup_timeout_sec: Some(15),
            ..Default::default()
        },
    );
    let proj_manifest = ProjectManifest {
        root: proj_root.to_string_lossy().replace('\\', "/"),
        upstreams: proj_ups,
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

    // 校验客户端可见性放行与拦截落库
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

    // 校验内置元工具落库与透传去重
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

    // 校验无状态未登记项目调用拦截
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

    // 校验拦截筛选脱敏与统计隔离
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

/// 校验事件流存活时网关停机快速返回
#[tokio::test]
async fn shutdown_returns_promptly_while_admin_events_sse_is_connected() {
    let temp_dir = tempfile::tempdir().unwrap();
    let paths = DataPaths::from_root(temp_dir.path().to_path_buf());
    let snap = zevan_core::config::ConfigSnapshot::load_or_init(&paths).unwrap();
    let mut cfg = snap.config.data.clone();
    cfg.listen = "127.0.0.1:0".into();
    let admin_token = cfg.admin_token.clone();
    zevan_core::config::save_versioned_json(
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
    let mut sse_resp = http_client
        .get(format!("{base}/api/v1/events"))
        .bearer_auth(&admin_token)
        .send()
        .await
        .unwrap();
    assert!(sse_resp.status().is_success());

    // 读取首个事件流连通帧
    let first_chunk = tokio::time::timeout(Duration::from_secs(2), sse_resp.chunk())
        .await
        .expect("initial sse chunk timeout")
        .unwrap()
        .expect("initial sse bytes");
    let first_text = String::from_utf8_lossy(&first_chunk);
    assert!(
        first_text.contains("connected"),
        "unexpected initial sse payload: {first_text}"
    );

    // 后台持续读取事件流
    let reader = tokio::spawn(async move { while let Ok(Some(_)) = sse_resp.chunk().await {} });

    // 执行网关优雅停机
    let started = std::time::Instant::now();
    tokio::time::timeout(Duration::from_secs(2), gw.shutdown())
        .await
        .expect("gateway shutdown must not hang with active SSE client");
    assert!(started.elapsed() < Duration::from_secs(2));

    tokio::time::timeout(Duration::from_secs(2), reader)
        .await
        .expect("sse reader should terminate cleanly on shutdown")
        .unwrap();
}

/// 校验默认初始化空入口令牌并允许删除最后一个入口令牌
#[tokio::test]
async fn default_init_has_no_entry_tokens_and_allows_deleting_last_token() {
    let temp_dir = tempfile::tempdir().unwrap();
    let paths = DataPaths::from_root(temp_dir.path().to_path_buf());
    let snap = zevan_core::config::ConfigSnapshot::load_or_init(&paths).unwrap();
    assert!(snap.config.data.entry_tokens.is_empty());

    let probe_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let gw_port = probe_listener.local_addr().unwrap().port();
    drop(probe_listener);

    let mut cfg = snap.config.data.clone();
    cfg.listen = format!("127.0.0.1:{gw_port}");
    let admin_token = cfg.admin_token.clone();
    zevan_core::config::save_versioned_json(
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

    // 校验初始令牌列表与总览计数为空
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

    // 初始 0 令牌状态下，无令牌、伪造令牌与管理令牌请求 /gateway 均须返回 401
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

    // 创建单个入口令牌后删除最后一个令牌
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

    // 删光最后一个入口令牌后，无令牌、已删令牌与管理令牌请求 /gateway 均须返回 401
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

/// 端到端校验多值日志筛选、icon 不进 MCP 协议响应、test 接口非法 scope 拦截与端口冲突零误关会话
#[tokio::test]
async fn e2e_v021_calls_multifilter_icon_boundary_test_scope_and_port_conflict_safety() {
    let mock_http_addr = start_mock_http_upstream().await;
    let temp_dir = tempfile::tempdir().unwrap();
    let paths = DataPaths::from_root(temp_dir.path().to_path_buf());
    let snap = zevan_core::config::ConfigSnapshot::load_or_init(&paths).unwrap();

    let probe_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let gw_port = probe_listener.local_addr().unwrap().port();
    drop(probe_listener);

    let mut cfg = snap.config.data.clone();
    cfg.listen = format!("127.0.0.1:{gw_port}");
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
    let admin_token = cfg.admin_token.clone();
    zevan_core::config::save_versioned_json(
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
    zevan_core::config::save_versioned_json(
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

    // 等待启动探测落盘目录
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

    // 校验 icon 落盘且绝不进入 MCP tools/list 协议响应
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

    // 校验端口冲突二次启动失败不误关当前运行实例的活跃会话
    let active_before = gw.state.store.list_recent_sessions(10).unwrap();
    assert!(
        active_before.iter().any(|s| s.ended_at.is_none()),
        "expected an open session from connected MCP client"
    );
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
        zevan_core::error::ZevanError::Io(ref io_err)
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

    // 校验 POST /api/v1/upstreams/test 拦截非法 scope 且不污染 catalog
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

    // 写入多项目多客户端调用记录，校验 GET /api/v1/calls 多值组合筛选
    for (project, agent, tool) in [
        ("alpha", "claude-code", "t-alpha-claude"),
        ("", "cursor", "t-global-cursor"),
        ("beta", "claude-code", "t-beta-claude"),
        ("alpha", "codex", "t-alpha-codex"),
    ] {
        gw.state
            .store
            .record_call(&zevan_core::store::NewCallRecord {
                session_id: "s-multi",
                project,
                agent,
                upstream: "icon-http",
                tool,
                duration_ms: 10,
                ..test_call_record_base(zevan_core::store::CallStatus::Ok)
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
