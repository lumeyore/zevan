//! Mock MCP upstream servers and Node test script generators for integration tests.

use std::{
    fs,
    net::SocketAddr,
    path::Path,
    sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    },
};

use axum::{
    Json, Router,
    extract::State as AxumState,
    response::sse::{Event, Sse},
    routing::{get, post},
};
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
use tokio::{net::TcpListener, sync::mpsc};
use tokio_stream::wrappers::ReceiverStream;

use super::bind_ephemeral_listener;

/// Builds a mock MCP tool with a default query argument schema.
pub(crate) fn make_tool(name: &str, desc: &str) -> Tool {
    let schema = Arc::new(
        json!({
            "type": "object",
            "properties": {
                "query": { "type": "string", "description": "Search query" }
            }
        })
        .as_object()
        .cloned()
        .unwrap(),
    );
    Tool::new(name.to_string(), desc.to_string(), schema)
}

/// Mock Streamable HTTP upstream exposing two fixed tools.
#[derive(Clone)]
pub(crate) struct MockHttpUpstream;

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

/// Starts a mock Streamable HTTP upstream with a fixed tool set.
pub(crate) async fn start_mock_http_upstream() -> SocketAddr {
    let (listener, addr) = bind_ephemeral_listener().await;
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

/// Mock Streamable HTTP upstream serving a caller-supplied tool list.
#[derive(Clone)]
struct DynamicMockHttpUpstream {
    tools: Vec<Tool>,
}

impl ServerHandler for DynamicMockHttpUpstream {
    fn get_info(&self) -> ServerConfig {
        let caps = ServerCapabilities::builder().enable_tools().build();
        ServerConfig::new(caps)
            .with_server_info(Implementation::new("mock-dynamic-http", "1.0.0"))
            .with_protocol_version(ProtocolVersion::V_2025_03_26)
    }

    async fn list_tools(
        &self,
        _req: Option<PaginatedRequestParams>,
        _ctx: RequestContext<rmcp::RoleServer>,
    ) -> Result<ListToolsResult, rmcp::ErrorData> {
        Ok(ListToolsResult::with_all_items(self.tools.clone()))
    }

    async fn call_tool(
        &self,
        req: CallToolRequestParams,
        _ctx: RequestContext<rmcp::RoleServer>,
    ) -> Result<CallToolResponse, rmcp::ErrorData> {
        Ok(CallToolResponse::Complete(CallToolResult::success(vec![
            ContentBlock::text(format!("called:{}", req.name)),
        ])))
    }
}

/// Starts a mock Streamable HTTP upstream with a custom tool set.
pub(crate) async fn start_dynamic_http_upstream(tools: Vec<Tool>) -> SocketAddr {
    let (listener, addr) = bind_ephemeral_listener().await;
    let cfg = StreamableHttpServerConfig::default().disable_allowed_hosts();
    let svc = StreamableHttpService::new(
        move || {
            Ok(DynamicMockHttpUpstream {
                tools: tools.clone(),
            })
        },
        Arc::new(LocalSessionManager::default()),
        cfg,
    );
    let app = Router::new()
        .route("/health", get(|| async { "ok" }))
        .route_service("/mcp", svc);
    tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    addr
}

type MockSseSender = mpsc::Sender<Result<Event, std::convert::Infallible>>;

#[derive(Clone)]
struct MockSseState {
    tx: Arc<tokio::sync::Mutex<Option<MockSseSender>>>,
}

/// Starts a mock legacy HTTP+SSE upstream server.
pub(crate) async fn start_mock_legacy_sse_upstream() -> SocketAddr {
    let (listener, addr) = bind_ephemeral_listener().await;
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

/// Checks whether a process with the given PID is still alive.
pub(crate) fn is_pid_alive(pid: u32) -> bool {
    #[cfg(windows)]
    {
        let out = std::process::Command::new("tasklist")
            .args(["/FI", &format!("PID eq {pid}"), "/NH"])
            .output();
        match out {
            Ok(o) => String::from_utf8_lossy(&o.stdout).contains(&pid.to_string()),
            Err(_) => false,
        }
    }
    #[cfg(unix)]
    {
        std::process::Command::new("kill")
            .args(["-0", &pid.to_string()])
            .status()
            .is_ok_and(|s| s.success())
    }
}

/// Hit-counting mock Streamable HTTP upstream for probe and offline recheck tests.
#[derive(Clone)]
pub(crate) struct CountingHttpUpstream {
    pub server_name: &'static str,
    pub tool_name: &'static str,
    pub hits: Arc<AtomicUsize>,
}

impl ServerHandler for CountingHttpUpstream {
    fn get_info(&self) -> ServerConfig {
        self.hits.fetch_add(1, Ordering::SeqCst);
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

/// Spawns a hit-counting mock HTTP upstream supporting graceful shutdown.
pub(crate) async fn spawn_counting_http_server(
    listener: TcpListener,
    server_name: &'static str,
    tool_name: &'static str,
    hits: Arc<AtomicUsize>,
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

/// Starts a cancellable hit-counting HTTP upstream and returns its addr, hit counter, cancel token, and handle.
pub(crate) async fn start_cancellable_counting_http(
    server_name: &'static str,
    tool_name: &'static str,
) -> (
    SocketAddr,
    Arc<AtomicUsize>,
    tokio_util::sync::CancellationToken,
    tokio::task::JoinHandle<()>,
) {
    let (listener, addr) = bind_ephemeral_listener().await;
    let hits = Arc::new(AtomicUsize::new(0));
    let ct = tokio_util::sync::CancellationToken::new();
    let handle =
        spawn_counting_http_server(listener, server_name, tool_name, hits.clone(), ct.clone())
            .await;
    (addr, hits, ct, handle)
}

/// Starts a hit-counting mock HTTP upstream and returns its addr and hit counter.
pub(crate) async fn start_counting_http_upstream(
    tool_name: &'static str,
) -> (SocketAddr, Arc<AtomicUsize>) {
    let (listener, addr) = bind_ephemeral_listener().await;
    let hits = Arc::new(AtomicUsize::new(0));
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

/// Writes a parameterized local managed Node HTTP MCP server script.
fn write_managed_http_script(
    path: &Path,
    server_name: &str,
    tool_name: &str,
    session_id: &str,
    reply_expr: &str,
    emit_startup_logs: bool,
) {
    let startup_logs = if emit_startup_logs {
        "console.log(`MANAGED_STDOUT_READY pid=${process.pid} starts=${next} token=sk-secret-demo-1234567890`);\nconsole.error(`MANAGED_STDERR_BOOT port=${port}`);\n"
    } else {
        ""
    };
    let script = format!(
        r#"
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';

const port = Number(process.env.TEST_PORT || '0');
const dataDir = process.env.SERVICE_DATA_DIR || process.cwd();
fs.mkdirSync(dataDir, {{ recursive: true }});
const counterFile = path.join(dataDir, 'starts.count');
const prev = fs.existsSync(counterFile) ? Number(fs.readFileSync(counterFile, 'utf8') || '0') : 0;
const next = prev + 1;
fs.writeFileSync(counterFile, String(next), 'utf8');
{startup_logs}
const server = http.createServer((req, res) => {{
  if (req.method === 'GET' && req.url === '/health') {{
    res.writeHead(200, {{ 'content-type': 'text/plain' }});
    res.end('ok');
    return;
  }}
  if (req.method === 'DELETE' && req.url === '/mcp') {{ res.writeHead(200); res.end(); return; }}
  if (req.method === 'GET' && req.url === '/mcp') {{ res.writeHead(405); res.end(); return; }}
  if (req.method === 'POST' && req.url === '/mcp') {{
    let raw = '';
    req.on('data', (chunk) => {{ raw += chunk; }});
    req.on('end', () => {{
      let msg;
      try {{ msg = JSON.parse(raw); }} catch {{ res.writeHead(400); res.end(); return; }}
      if (msg.method === 'notifications/initialized' || msg.id === undefined) {{
        res.writeHead(202); res.end(); return;
      }}
      let result = {{}};
      if (msg.method === 'initialize') {{
        result = {{
          protocolVersion: '2025-03-26',
          capabilities: {{ tools: {{}} }},
          serverInfo: {{ name: '{server_name}', version: '1.0.0' }},
        }};
      }} else if (msg.method === 'tools/list') {{
        result = {{
          tools: [{{
            name: '{tool_name}',
            description: 'Managed local HTTP MCP tool',
            inputSchema: {{ type: 'object', properties: {{ msg: {{ type: 'string' }} }} }},
          }}],
        }};
      }} else if (msg.method === 'tools/call') {{
        result = {{ content: [{{ type: 'text', text: {reply_expr} }}], isError: false }};
      }}
      res.writeHead(200, {{ 'content-type': 'application/json', 'mcp-session-id': '{session_id}' }});
      res.end(JSON.stringify({{ jsonrpc: '2.0', id: msg.id, result }}));
    }});
    return;
  }}
  res.writeHead(404); res.end();
}});
server.listen(port, '127.0.0.1');
"#
    );
    fs::write(path, script).unwrap();
}

/// Writes a managed Node HTTP MCP script emitting both stdout and stderr startup logs.
pub(crate) fn write_managed_http_node_script(path: &Path) {
    write_managed_http_script(
        path,
        "managed-node-mcp",
        "managed_echo",
        "managed-sess-1",
        "`managed-ok:pid=${process.pid}:starts=${next}:${msg.params?.name || ''}`",
        true,
    );
}

/// Writes a quiet managed Node HTTP MCP script.
pub(crate) fn write_managed_node_http_script(path: &Path) {
    write_managed_http_script(
        path,
        "managed-wave4a",
        "managed_ping",
        "managed-sess-w4",
        "`pid=${process.pid}:starts=${next}`",
        false,
    );
}

/// Writes a parameterized Node STDIO MCP server script.
pub(crate) fn write_stdio_mcp_script(
    path: &Path,
    preamble: &str,
    server_name: &str,
    instructions: Option<&str>,
    tools_json: &str,
    call_body_js: &str,
) {
    let instr_field = instructions
        .map(|s| format!(", instructions: {}", serde_json::to_string(s).unwrap()))
        .unwrap_or_default();
    let script = format!(
        r#"
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
{preamble}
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
        serverInfo: {{ name: '{server_name}', version: '1.0.0' }}{instr_field}
      }}
    }}) + '\n');
  }} else if (msg.method === 'tools/list') {{
    process.stdout.write(JSON.stringify({{
      jsonrpc: '2.0', id: msg.id,
      result: {{ tools: {tools_json} }}
    }}) + '\n');
  }} else if (msg.method === 'tools/call') {{
    {call_body_js}
  }}
}});
"#
    );
    fs::write(path, script).unwrap();
}

/// Writes a STDIO sentinel script that creates a flag file on start to verify probes never spawn STDIO.
pub(crate) fn write_stdio_sentinel_script(path: &Path, flag_path: &Path) {
    let flag_json = serde_json::to_string(&flag_path.to_string_lossy().to_string()).unwrap();
    write_stdio_mcp_script(
        path,
        &format!("fs.writeFileSync({flag_json}, 'spawned');"),
        "sentinel-stdio",
        None,
        r#"[{ name: 'lazy_echo', description: 'Lazy stdio tool', inputSchema: { type: 'object' } }]"#,
        r#"process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: 'lazy' }], isError: false } }) + '\n');"#,
    );
}
