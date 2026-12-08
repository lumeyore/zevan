//! Shared integration test harness providing ephemeral ports, gateway startup, test clients, and mock upstreams.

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

/// Binds an ephemeral local TCP listener on port 0 and returns the listener and bound address.
pub(crate) async fn bind_ephemeral_listener() -> (TcpListener, SocketAddr) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    (listener, addr)
}

/// Reserves an available local address via port 0 for tests that must configure URLs before binding.
pub(crate) async fn reserve_free_addr() -> SocketAddr {
    let (listener, addr) = bind_ephemeral_listener().await;
    drop(listener);
    addr
}

/// Reserves an available local TCP port via port 0.
pub(crate) async fn reserve_free_port() -> u16 {
    reserve_free_addr().await.port()
}

/// Polls an async predicate until it returns `Some(T)` or times out.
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

/// Builds MCP tool call request parameters with optional JSON arguments.
pub(crate) fn tool_call_params(name: &str, args: Option<Value>) -> CallToolRequestParams {
    let mut req = CallToolRequestParams::new(name.to_string());
    if let Some(val) = args {
        req.arguments = Some(val.as_object().cloned().unwrap());
    }
    req
}

/// Invokes an MCP tool and returns the full call result.
pub(crate) async fn call_tool_result(
    peer: &Peer<RoleClient>,
    name: &str,
    args: Option<Value>,
) -> CallToolResult {
    peer.call_tool(tool_call_params(name, args)).await.unwrap()
}

/// Invokes an MCP tool and extracts its first text content block.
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

/// Lists all exposed tool names visible to the current session.
pub(crate) async fn list_tool_names(peer: &Peer<RoleClient>) -> Vec<String> {
    peer.list_all_tools()
        .await
        .unwrap()
        .into_iter()
        .map(|t| t.name.into_owned())
        .collect()
}

/// Parses an MCP HTTP JSON or SSE response body and returns the last JSON-RPC frame.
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

/// Event recorder handle attached to a mock test client.
#[derive(Clone, Default)]
pub(crate) struct TestClientRecorder {
    pub list_changed_count: Arc<AtomicUsize>,
    pub progress_events: Arc<Mutex<Vec<ProgressNotificationParam>>>,
}

/// Unified mock agent client shared across integration tests.
#[derive(Clone)]
pub(crate) struct TestAgentClient {
    name: &'static str,
    recorder: TestClientRecorder,
}

impl TestAgentClient {
    /// Creates a named mock agent client and its event recorder.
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

/// Connects a mock agent to the gateway and returns the client handle and recorder.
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

/// Connects a mock agent to the gateway and returns the client handle.
pub(crate) async fn connect_agent(
    url: &str,
    entry_token: &str,
    client_name: &'static str,
) -> Result<rmcp::service::RunningService<RoleClient, TestAgentClient>, String> {
    let (svc, _) = connect_agent_with_recorder(url, entry_token, client_name).await?;
    Ok(svc)
}

/// Connects a mock agent to the gateway and returns the client handle and list-changed counter.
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

/// Integration test gateway harness binding port 0 and exposing helper HTTP/MCP clients.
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
    /// Starts the test gateway with full custom configuration, tokens, and start options.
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

    /// Starts the test gateway with a custom `AppConfig`, overriding listen address to `127.0.0.1:0`.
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

    /// Starts the test gateway with default config and custom `GatewayStartOptions`.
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

    /// Starts the test gateway with default configuration.
    pub(crate) async fn start(
        global_manifest: GlobalManifest,
        projects: Vec<(&str, ProjectManifest)>,
    ) -> Self {
        Self::start_with_cfg(AppConfig::generate_default(), global_manifest, projects).await
    }

    /// Starts the test gateway with explicit entry tokens.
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

    /// Builds the full `/gateway` URL with optional project query parameter.
    pub(crate) fn gateway_url(&self, project: Option<&str>) -> String {
        match project {
            Some(pid) => format!("{}/gateway?project={pid}", self.base_url),
            None => format!("{}/gateway", self.base_url),
        }
    }

    /// Sends an authenticated JSON request to an admin API endpoint.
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

    /// Sends an authenticated GET request to an admin API endpoint and parses JSON.
    pub(crate) async fn admin_get(&self, path: &str) -> Value {
        self.admin_json(reqwest::Method::GET, path, None).await.1
    }

    /// Sends an authenticated POST request to an admin API endpoint and parses JSON.
    pub(crate) async fn admin_post(&self, path: &str, body: Option<Value>) -> Value {
        self.admin_json(reqwest::Method::POST, path, body).await.1
    }

    /// Sends an authenticated PUT request to an admin API endpoint and parses JSON.
    pub(crate) async fn admin_put(&self, path: &str, body: Value) -> Value {
        self.admin_json(reqwest::Method::PUT, path, Some(body))
            .await
            .1
    }

    /// Sends an authenticated DELETE request to an admin API endpoint and parses JSON.
    pub(crate) async fn admin_delete(&self, path: &str) -> Value {
        self.admin_json(reqwest::Method::DELETE, path, None).await.1
    }

    /// Probes a single upstream via the admin API and asserts success.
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

    /// Sends a raw POST request to `/gateway`.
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

    /// Performs a raw `2025-03-26` `initialize` handshake and returns the session ID.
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

    /// Gracefully shuts down the test gateway.
    pub(crate) async fn shutdown(self) {
        self.gw.shutdown().await;
    }
}
