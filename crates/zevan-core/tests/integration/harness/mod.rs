//! 集成测试共享基础设施，提供端口分配、网关启动、测试客户端与模拟上游

mod builders;
mod mocks;

use std::{
    fs,
    future::Future,
    net::SocketAddr,
    path::PathBuf,
    sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    },
    time::Duration,
};

use parking_lot::Mutex;
use reqwest::StatusCode;
use rmcp::{
    ClientHandler, RoleClient,
    model::{
        CallToolRequestParams, CallToolResult, ClientCapabilities, ClientConfig, Implementation,
        ProgressNotificationParam, ProtocolVersion,
    },
    service::{ClientLifecycleMode, ClientServiceExt, NotificationContext, Peer},
    transport::{
        StreamableHttpClientTransport, streamable_http_client::StreamableHttpClientTransportConfig,
    },
};
use serde_json::{Value, json};
use tokio::net::TcpListener;
use zevan_core::{
    AppConfig, DataPaths, EntryToken, GatewayStartOptions, GlobalManifest, ProjectManifest,
    RunningGateway, start_gateway_with_options,
};

pub(crate) use builders::*;
pub(crate) use mocks::*;

/// 绑定本机临时 0 端口并返回监听器与实际地址
pub(crate) async fn bind_ephemeral_listener() -> (TcpListener, SocketAddr) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    (listener, addr)
}

/// 绑定 0 端口读取实际可用地址后释放，用于需提前写入地址的测试
pub(crate) async fn reserve_free_addr() -> SocketAddr {
    let (listener, addr) = bind_ephemeral_listener().await;
    drop(listener);
    addr
}

/// 绑定 0 端口读取实际可用端口号后释放
pub(crate) async fn reserve_free_port() -> u16 {
    reserve_free_addr().await.port()
}

/// 轮询等待异步条件成立并返回结果
pub(crate) async fn wait_until<T, F, Fut>(
    timeout: Duration,
    interval: Duration,
    desc: &str,
    mut check: F,
) -> T
where
    F: FnMut() -> Fut,
    Fut: Future<Output = Option<T>>,
{
    let deadline = tokio::time::Instant::now() + timeout;
    loop {
        if let Some(val) = check().await {
            return val;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "timed out waiting for: {desc}"
        );
        tokio::time::sleep(interval).await;
    }
}

/// 构造带参数的 MCP 工具调用请求
pub(crate) fn tool_call_params(name: &str, args: Option<Value>) -> CallToolRequestParams {
    let mut req = CallToolRequestParams::new(name.to_string());
    if let Some(val) = args {
        req.arguments = Some(val.as_object().cloned().unwrap());
    }
    req
}

/// 调用 MCP 工具并返回完整结果
pub(crate) async fn call_tool_result(
    peer: &Peer<RoleClient>,
    name: &str,
    args: Option<Value>,
) -> CallToolResult {
    peer.call_tool(tool_call_params(name, args)).await.unwrap()
}

/// 调用 MCP 工具并读取首条文本内容
pub(crate) async fn call_tool_text(
    peer: &Peer<RoleClient>,
    name: &str,
    args: Option<Value>,
) -> String {
    call_tool_result(peer, name, args).await.content[0]
        .as_text()
        .unwrap()
        .text
        .clone()
}

/// 获取当前会话可见的全部工具名称列表
pub(crate) async fn list_tool_names(peer: &Peer<RoleClient>) -> Vec<String> {
    peer.list_all_tools()
        .await
        .unwrap()
        .into_iter()
        .map(|t| t.name.into_owned())
        .collect()
}

/// 解析 MCP HTTP JSON 或 SSE 响应体并返回最后一条 JSON-RPC 帧
pub(crate) async fn parse_mcp_http_response(resp: reqwest::Response) -> Value {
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
        let last_json = text
            .lines()
            .filter_map(|line| line.strip_prefix("data:"))
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .filter_map(|s| serde_json::from_str::<Value>(s).ok())
            .next_back();
        assert!(
            last_json.is_some(),
            "no JSON-RPC data frame in SSE body: {text}"
        );
        last_json.unwrap()
    } else {
        let parsed = serde_json::from_str(&text);
        assert!(parsed.is_ok(), "invalid JSON body ({parsed:?}): {text}");
        parsed.unwrap()
    }
}

/// 统一测试客户端事件记录句柄
#[derive(Clone, Default)]
pub(crate) struct TestClientRecorder {
    pub list_changed_count: Arc<AtomicUsize>,
    pub progress_events: Arc<Mutex<Vec<ProgressNotificationParam>>>,
}

/// 统一模拟 Agent 客户端，替代各测试文件的多份客户端实现
#[derive(Clone)]
pub(crate) struct TestAgentClient {
    name: &'static str,
    recorder: TestClientRecorder,
}

impl TestAgentClient {
    /// 构造指定名称的模拟客户端及其事件记录器
    pub(crate) fn new(name: &'static str) -> (Self, TestClientRecorder) {
        let recorder = TestClientRecorder::default();
        (
            Self {
                name,
                recorder: recorder.clone(),
            },
            recorder,
        )
    }
}

impl ClientHandler for TestAgentClient {
    fn get_info(&self) -> ClientConfig {
        let mut cfg = ClientConfig::new(
            ClientCapabilities::default(),
            Implementation::new(self.name, "1.0.0"),
        );
        cfg.protocol_version = ProtocolVersion::V_2025_03_26;
        cfg
    }

    async fn on_tool_list_changed(&self, _ctx: NotificationContext<RoleClient>) {
        self.recorder
            .list_changed_count
            .fetch_add(1, Ordering::SeqCst);
    }

    async fn on_progress(
        &self,
        params: ProgressNotificationParam,
        _ctx: NotificationContext<RoleClient>,
    ) {
        self.recorder.progress_events.lock().push(params);
    }
}

/// 连接网关并返回客户端运行句柄与事件记录器
pub(crate) async fn connect_agent_with_recorder(
    url: &str,
    entry_token: &str,
    client_name: &'static str,
) -> Result<
    (
        rmcp::service::RunningService<RoleClient, TestAgentClient>,
        TestClientRecorder,
    ),
    String,
> {
    let (handler, recorder) = TestAgentClient::new(client_name);
    let cfg = StreamableHttpClientTransportConfig::with_uri(url.to_string())
        .auth_header(entry_token.to_string());
    let transport = StreamableHttpClientTransport::with_client(reqwest::Client::new(), cfg);
    let svc = handler
        .serve_with_lifecycle(transport, ClientLifecycleMode::Initialize)
        .await
        .map_err(|e| e.to_string())?;
    Ok((svc, recorder))
}

/// 连接网关并仅返回客户端运行句柄
pub(crate) async fn connect_agent(
    url: &str,
    entry_token: &str,
    client_name: &'static str,
) -> Result<rmcp::service::RunningService<RoleClient, TestAgentClient>, String> {
    let (svc, _) = connect_agent_with_recorder(url, entry_token, client_name).await?;
    Ok(svc)
}

/// 连接网关并返回客户端运行句柄与工具变更计数器
pub(crate) async fn connect_recording_agent(
    url: &str,
    entry_token: &str,
    client_name: &'static str,
) -> Result<
    (
        rmcp::service::RunningService<RoleClient, TestAgentClient>,
        Arc<AtomicUsize>,
    ),
    String,
> {
    let (svc, recorder) = connect_agent_with_recorder(url, entry_token, client_name).await?;
    Ok((svc, recorder.list_changed_count))
}

/// 统一测试网关运行脚手架，监听 0 端口后读取实际绑定端口
pub(crate) struct TestGatewayHarness {
    pub _temp_dir: tempfile::TempDir,
    pub data_dir: PathBuf,
    pub gw: RunningGateway,
    pub base_url: String,
    pub admin_token: String,
    pub entry_token: String,
    pub http: reqwest::Client,
}

impl TestGatewayHarness {
    /// 按完整参数启动网关，保留自定义入口令牌与启动选项
    pub(crate) async fn start_custom(
        temp_dir: tempfile::TempDir,
        mut cfg: AppConfig,
        global_manifest: GlobalManifest,
        projects: Vec<(&str, ProjectManifest)>,
        options: GatewayStartOptions,
    ) -> Self {
        let data_dir = temp_dir.path().join("data");
        let paths = DataPaths::from_root(data_dir.clone());
        paths.ensure_dirs().unwrap();

        let admin_token = if cfg.admin_token.expose().is_empty() {
            "zv_adm_harness_test_secret_001".to_string()
        } else {
            cfg.admin_token.expose().to_string()
        };
        cfg.listen = "127.0.0.1:0".into();
        cfg.admin_token = admin_token.clone().into();
        if cfg.entry_tokens.is_empty() {
            cfg.entry_tokens = vec![make_entry_token(
                "default",
                "zv_ent_harness_test_secret_002",
                None,
                None,
                None,
            )];
        }
        let entry_token = cfg.entry_tokens[0].token.expose().to_string();

        fs::write(&paths.config_file, serde_json::to_vec_pretty(&cfg).unwrap()).unwrap();
        fs::write(
            &paths.global_file,
            serde_json::to_vec_pretty(&global_manifest).unwrap(),
        )
        .unwrap();
        for (pid, pmanifest) in projects {
            fs::write(
                paths.project_file(pid),
                serde_json::to_vec_pretty(&pmanifest).unwrap(),
            )
            .unwrap();
        }

        let mut options = options;
        options.reconcile_debounce.get_or_insert(Duration::ZERO);
        let gw = start_gateway_with_options(Some(data_dir.clone()), options)
            .await
            .unwrap();
        let base_url = format!("http://{}", gw.listen_addr);
        Self {
            _temp_dir: temp_dir,
            data_dir,
            gw,
            base_url,
            admin_token,
            entry_token,
            http: reqwest::Client::new(),
        }
    }

    /// 按自定义配置启动网关，监听地址自动设为 127.0.0.1:0
    pub(crate) async fn start_with_cfg(
        mut cfg: AppConfig,
        global_manifest: GlobalManifest,
        projects: Vec<(&str, ProjectManifest)>,
    ) -> Self {
        cfg.admin_token = "zv_adm_harness_test_secret_001".into();
        cfg.entry_tokens = vec![make_entry_token(
            "default",
            "zv_ent_harness_test_secret_002",
            None,
            None,
            None,
        )];
        Self::start_custom(
            tempfile::tempdir().unwrap(),
            cfg,
            global_manifest,
            projects,
            GatewayStartOptions {
                startup_probe: false,
                offline_recheck: false,
                ..Default::default()
            },
        )
        .await
    }

    /// 使用默认配置与自定义启动选项启动网关
    pub(crate) async fn start_with_options(
        global_manifest: GlobalManifest,
        projects: Vec<(&str, ProjectManifest)>,
        options: GatewayStartOptions,
    ) -> Self {
        Self::start_custom(
            tempfile::tempdir().unwrap(),
            AppConfig::generate_default(),
            global_manifest,
            projects,
            options,
        )
        .await
    }

    /// 使用默认配置启动测试网关
    pub(crate) async fn start(
        global_manifest: GlobalManifest,
        projects: Vec<(&str, ProjectManifest)>,
    ) -> Self {
        Self::start_with_cfg(AppConfig::generate_default(), global_manifest, projects).await
    }

    /// 使用指定入口令牌列表启动测试网关
    pub(crate) async fn start_with_tokens(
        tokens: Vec<EntryToken>,
        global_manifest: GlobalManifest,
        projects: Vec<(&str, ProjectManifest)>,
        options: GatewayStartOptions,
    ) -> Self {
        let mut cfg = AppConfig::generate_default();
        cfg.entry_tokens = tokens;
        Self::start_custom(
            tempfile::tempdir().unwrap(),
            cfg,
            global_manifest,
            projects,
            options,
        )
        .await
    }

    /// 返回网关 `/gateway` 入口完整地址
    pub(crate) fn gateway_url(&self, project: Option<&str>) -> String {
        match project {
            Some(pid) => format!("{}/gateway?project={pid}", self.base_url),
            None => format!("{}/gateway", self.base_url),
        }
    }

    /// 发送带管理令牌的 JSON 管理面请求
    pub(crate) async fn admin_json(
        &self,
        method: reqwest::Method,
        path: &str,
        body: Option<Value>,
    ) -> (StatusCode, Value) {
        let mut req = self
            .http
            .request(method, format!("{}/api/v1{path}", self.base_url))
            .bearer_auth(&self.admin_token);
        if let Some(val) = body {
            req = req.json(&val);
        }
        let resp = req.send().await.unwrap();
        let status = resp.status();
        let text = resp.text().await.unwrap();
        let parsed = serde_json::from_str(&text).unwrap_or_else(|_| json!({ "raw": text }));
        (status, parsed)
    }

    /// 发送 GET 管理面请求并解析 JSON
    pub(crate) async fn admin_get(&self, path: &str) -> Value {
        self.admin_json(reqwest::Method::GET, path, None).await.1
    }

    /// 发送 POST 管理面请求并解析 JSON
    pub(crate) async fn admin_post(&self, path: &str, body: Option<Value>) -> Value {
        self.admin_json(reqwest::Method::POST, path, body).await.1
    }

    /// 发送 PUT 管理面请求并解析 JSON
    pub(crate) async fn admin_put(&self, path: &str, body: Value) -> Value {
        self.admin_json(reqwest::Method::PUT, path, Some(body))
            .await
            .1
    }

    /// 发送 DELETE 管理面请求并解析 JSON
    pub(crate) async fn admin_delete(&self, path: &str) -> Value {
        self.admin_json(reqwest::Method::DELETE, path, None).await.1
    }

    /// 探测单个上游并断言返回成功
    pub(crate) async fn assert_probe_ok(&self, scope: &str, name: &str) -> Value {
        let resp = self
            .admin_post(
                "/upstreams/test",
                Some(json!({ "scope": scope, "name": name })),
            )
            .await;
        assert_eq!(resp["ok"], true, "probe failed for {scope}/{name}: {resp}");
        resp
    }

    /// 发送原始 POST `/gateway` MCP 请求
    pub(crate) async fn post_mcp_raw(
        &self,
        token: &str,
        extra_headers: &[(&str, &str)],
        body: Value,
    ) -> reqwest::Response {
        let mut req = self
            .http
            .post(format!("{}/gateway", self.base_url))
            .bearer_auth(token)
            .header("Accept", "application/json, text/event-stream");
        for (k, v) in extra_headers {
            req = req.header(*k, *v);
        }
        req.json(&body).send().await.unwrap()
    }

    /// 完成原始 2025-03-26 `initialize` 握手并返回会话 ID
    pub(crate) async fn init_mcp_session(
        &self,
        token: &str,
        client_name: &str,
        version: &str,
        send_initialized: bool,
    ) -> String {
        let resp = self
            .post_mcp_raw(
                token,
                &[],
                json!({
                    "jsonrpc": "2.0",
                    "id": 1,
                    "method": "initialize",
                    "params": {
                        "protocolVersion": "2025-03-26",
                        "capabilities": {},
                        "clientInfo": { "name": client_name, "version": version }
                    }
                }),
            )
            .await;
        let sid_hdr = resp.headers().get("mcp-session-id");
        assert!(sid_hdr.is_some(), "missing mcp-session-id header");
        let sid = sid_hdr.unwrap().to_str().unwrap().to_string();
        let _ = parse_mcp_http_response(resp).await;
        if send_initialized {
            let _ = self
                .post_mcp_raw(
                    token,
                    &[("Mcp-Session-Id", &sid)],
                    json!({ "jsonrpc": "2.0", "method": "notifications/initialized" }),
                )
                .await;
        }
        sid
    }

    /// 优雅关闭测试网关
    pub(crate) async fn shutdown(self) {
        self.gw.shutdown().await;
    }
}
