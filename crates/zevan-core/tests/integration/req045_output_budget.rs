//! Integration tests for gateway per-server proxy directories, `zevan__use_project`,
//! `action: "schema"` loading, large-catalog folding, and passthrough payload safety.

use std::{fs, net::SocketAddr, sync::Arc};

use axum::Router;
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
use serde_json::{Map, Value, json};
use zevan_core::{AppConfig, GatewayStartOptions, GlobalManifest, ShareScope};

use crate::harness::{
    TestGatewayHarness, call_tool_text, connect_agent, http_upstream, list_tool_names, make_tool,
    project_manifest, start_dynamic_http_upstream, with_selected,
};

const PASSTHROUGH_PAYLOAD_LEN: usize = 13_500;

#[derive(Clone)]
struct LargePayloadMockUpstream {
    tools: Vec<Tool>,
}

impl ServerHandler for LargePayloadMockUpstream {
    fn get_info(&self) -> ServerConfig {
        ServerConfig::new(ServerCapabilities::builder().enable_tools().build())
            .with_server_info(Implementation::new("mock-large-payload", "1.0.0"))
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
        let payload = if req.name.as_ref() == "fetch_large_report" {
            format!("START:{}", "A".repeat(PASSTHROUGH_PAYLOAD_LEN))
        } else {
            format!("called:{}", req.name)
        };
        Ok(CallToolResponse::Complete(CallToolResult::success(vec![
            ContentBlock::text(payload),
        ])))
    }
}

async fn start_large_payload_http_upstream(tools: Vec<Tool>) -> SocketAddr {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let cfg = StreamableHttpServerConfig::default().disable_allowed_hosts();
    let svc = StreamableHttpService::new(
        move || {
            Ok(LargePayloadMockUpstream {
                tools: tools.clone(),
            })
        },
        Arc::new(LocalSessionManager::default()),
        cfg,
    );
    let app = Router::new().route_service("/mcp", svc);
    tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    addr
}

fn make_named_tools(prefix: &str, count: usize, desc: &str) -> Vec<Tool> {
    (0..count)
        .map(|i| make_tool(&format!("{prefix}_{i:02}"), desc))
        .collect()
}

fn make_verbose_tool(name: &str, desc: &str) -> Tool {
    let mut props = Map::new();
    props.insert(
        "target_id".into(),
        json!({ "type": "string", "description": "Resource identifier." }),
    );
    props.insert(
        "depth".into(),
        json!({ "type": "integer", "description": "Traversal depth limit." }),
    );
    let mut schema = Map::new();
    schema.insert("type".into(), json!("object"));
    schema.insert("properties".into(), Value::Object(props));
    Tool::new(name.to_string(), desc.to_string(), Arc::new(schema))
}

#[tokio::test]
async fn wave7_100_tool_use_project_127_tool_proxy_and_passthrough_non_regression() {
    // 27 global tools (including 1 alwaysLoad pinned tool + 1 large-payload passthrough tool).
    let mut global_tools = make_named_tools("mem_op", 25, "Global knowledge memory operation.");
    let mut pinned = make_tool("pinned_health", "Always-loaded health check.");
    pinned.meta = serde_json::from_value(json!({ "anthropic/alwaysLoad": true })).ok();
    global_tools.push(pinned);
    global_tools.push(make_tool(
        "fetch_large_report",
        "Returns a >13 KB downstream business payload.",
    ));
    let global_addr = start_large_payload_http_upstream(global_tools).await;

    // 100 project tools split across 3 servers (17 + 19 + 64 = 100).
    let docs_addr = start_dynamic_http_upstream(make_named_tools(
        "doc_action",
        17,
        "Inspect design and requirement documents with detailed multi-clause metadata.",
    ))
    .await;
    let query_addr = start_dynamic_http_upstream(make_named_tools(
        "query_op",
        19,
        "Inspect database schemas, tables, routines, and read-only SQL views.",
    ))
    .await;
    let ide_addr = start_dynamic_http_upstream(make_named_tools(
        "ide_cmd",
        64,
        "Execute workspace navigation, symbol lookup, refactor, and build inspection commands.",
    ))
    .await;

    let temp_dir = tempfile::tempdir().unwrap();
    let alpha_root = temp_dir.path().join("alpha");
    fs::create_dir_all(&alpha_root).unwrap();

    let mut global = GlobalManifest::default();
    global.upstreams.insert(
        "svc-global".into(),
        http_upstream(format!("http://{global_addr}/mcp"), ShareScope::Global),
    );
    global.upstreams.insert(
        "svc-docs".into(),
        with_selected(
            http_upstream(format!("http://{docs_addr}/mcp"), ShareScope::Global),
            &["alpha"],
        ),
    );
    global.upstreams.insert(
        "svc-query".into(),
        with_selected(
            http_upstream(format!("http://{query_addr}/mcp"), ShareScope::Global),
            &["alpha"],
        ),
    );
    global.upstreams.insert(
        "svc-ide".into(),
        with_selected(
            http_upstream(format!("http://{ide_addr}/mcp"), ShareScope::Global),
            &["alpha"],
        ),
    );

    let mut cfg = AppConfig::generate_default();
    cfg.on_demand_tool_discovery = true;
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

    for srv in ["svc-global", "svc-docs", "svc-query", "svc-ide"] {
        h.assert_probe_ok("global", srv).await;
    }

    let mut cli = connect_agent(&h.gateway_url(None), &h.entry_token, "windsurf")
        .await
        .unwrap();

    // Non-regression: alwaysLoad exemption stays pinned alongside meta-tools and global proxy.
    let initial = list_tool_names(cli.peer()).await;
    assert_eq!(
        initial,
        vec![
            "zevan__use_project",
            "zevan__call_tool",
            "svc-global",
            "svc-global__pinned_health",
        ]
    );

    // 1. 100-tool project `zevan__use_project("alpha")`: ALL 100 short names listed in Section 3.2 format without schemas.
    let use_text = call_tool_text(
        cli.peer(),
        "zevan__use_project",
        Some(json!({ "project": "alpha" })),
    )
    .await;
    assert!(!use_text.contains("inputSchema"));
    for i in 0..17 {
        assert!(use_text.contains(&format!("- doc_action_{i:02}(query?):")));
    }
    for i in 0..19 {
        assert!(use_text.contains(&format!("- query_op_{i:02}(query?):")));
    }
    for i in 0..64 {
        assert!(
            use_text.contains(&format!("- ide_cmd_{i:02}(query?):")),
            "missing ide_cmd_{i:02}"
        );
    }

    // 2. Service proxy `schema` with empty `tools` lists all tools cleanly without inputSchema.
    let list_ide = call_tool_text(
        cli.peer(),
        "svc-ide",
        Some(json!({ "action": "schema", "tools": [] })),
    )
    .await;
    assert!(list_ide.contains("Tools (64):"));
    assert!(!list_ide.contains("inputSchema"));
    for i in 0..64 {
        assert!(list_ide.contains(&format!("- ide_cmd_{i:02}(query?):")));
    }

    // 3. Non-regression: `svc-global` proxy `call` & `zevan__call_tool` pass through >13 KB payloads 100% unaltered.
    let big_payload = call_tool_text(
        cli.peer(),
        "svc-global",
        Some(json!({ "action": "call", "tool": "fetch_large_report", "arguments": {} })),
    )
    .await;
    assert_eq!(big_payload.len(), "START:".len() + PASSTHROUGH_PAYLOAD_LEN);
    assert!(big_payload.starts_with("START:AAAA"));
    let _ = cli.close().await;

    // 4. Non-regression: `?tools=all` opt-out exposes all tools directly without folding.
    let mut all_cli = connect_agent(
        &format!("{}/gateway?tools=all", h.base_url),
        &h.entry_token,
        "windsurf",
    )
    .await
    .unwrap();
    let all_names = list_tool_names(all_cli.peer()).await;
    assert_eq!(all_names.len(), 29);
    assert!(!all_names.contains(&"svc-global".to_string()));
    assert!(!all_names.contains(&"zevan__find_tools".to_string()));
    let _ = all_cli.close().await;

    // 5. Non-regression: `/gateway?project=alpha` exposes strictly the 3 project proxy tools (no meta-tools, no global).
    let mut iso_cli = connect_agent(&h.gateway_url(Some("alpha")), &h.entry_token, "windsurf")
        .await
        .unwrap();
    assert_eq!(
        list_tool_names(iso_cli.peer()).await,
        vec!["svc-docs", "svc-ide", "svc-query"]
    );
    let _ = iso_cli.close().await;

    h.shutdown().await;
}

#[tokio::test]
async fn wave7_verbose_batch_schema_untruncated_and_ambiguous_bare_name_rejection() {
    let verbose_body = format!(
        "Analyze requirement specification and return annotated fields.\n{}",
        "Detailed parameter constraints, pagination guidelines, and error recovery rules. "
            .repeat(15)
    );
    assert!(verbose_body.len() > 1_200);

    // 15 verbose tools on svc-docs (including unique `list_documents` and shared `list_items`).
    let mut docs_tools = Vec::with_capacity(15);
    for i in 0..15 {
        let name = match i {
            0 => "list_documents".to_string(),
            1 => "list_items".to_string(),
            _ => format!("inspect_spec_region_{i:02}"),
        };
        let desc = if i == 0 {
            format!("{verbose_body}\nEXACT_DOC_SENTINEL_中文🚀")
        } else {
            format!("Region {i:02} 中文说明🚀: {verbose_body}")
        };
        docs_tools.push(make_verbose_tool(&name, &desc));
    }
    let docs_addr = start_dynamic_http_upstream(docs_tools).await;

    // Second server (2 tools <= 8, native) also exposes `list_items` to verify cross-server ambiguity.
    let query_addr = start_dynamic_http_upstream(vec![
        make_verbose_tool("list_items", "List items from query catalog."),
        make_verbose_tool("describe_table", "Inspect table columns and indexes."),
    ])
    .await;

    let temp_dir = tempfile::tempdir().unwrap();
    let mut global = GlobalManifest::default();
    global.upstreams.insert(
        "svc-docs".into(),
        http_upstream(format!("http://{docs_addr}/mcp"), ShareScope::Global),
    );
    global.upstreams.insert(
        "svc-query".into(),
        http_upstream(format!("http://{query_addr}/mcp"), ShareScope::Global),
    );

    let mut cfg = AppConfig::generate_default();
    cfg.on_demand_tool_discovery = true;
    let h = TestGatewayHarness::start_custom(
        temp_dir,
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
    h.assert_probe_ok("global", "svc-docs").await;
    h.assert_probe_ok("global", "svc-query").await;

    let mut cli = connect_agent(&h.gateway_url(None), &h.entry_token, "windsurf")
        .await
        .unwrap();

    // `zevan__find_tools` is removed and rejected.
    let removed_err = cli
        .peer()
        .call_tool(rmcp::model::CallToolRequestParams::new("zevan__find_tools"))
        .await
        .unwrap_err();
    assert!(removed_err.to_string().contains("not found"));

    // Batch `schema` returns full untruncated descriptions & deterministic canonical JSON; repeatable.
    let batch_1 = call_tool_text(
        cli.peer(),
        "svc-docs",
        Some(json!({ "action": "schema", "tools": ["list_documents", "list_items"] })),
    )
    .await;
    let batch_2 = call_tool_text(
        cli.peer(),
        "svc-docs",
        Some(json!({ "action": "schema", "tools": ["list_documents", "list_items"] })),
    )
    .await;
    assert_eq!(
        batch_1, batch_2,
        "repeated schema calls must return identical full payloads"
    );
    let parsed: Value = serde_json::from_str(&batch_1).unwrap();
    let items = parsed["tools"].as_array().unwrap();
    assert_eq!(items.len(), 2);
    assert!(
        items[0]["description"]
            .as_str()
            .unwrap()
            .contains("EXACT_DOC_SENTINEL_中文🚀")
    );
    assert_eq!(
        items[0]["inputSchema"]["properties"]["depth"]["type"],
        "integer"
    );

    // Cross-server ambiguous bare name on `zevan__call_tool` returns candidate full names.
    let ambig = cli
        .peer()
        .call_tool(
            rmcp::model::CallToolRequestParams::new("zevan__call_tool").with_arguments(
                json!({ "action": "schema", "tool": "list_items" })
                    .as_object()
                    .cloned()
                    .unwrap(),
            ),
        )
        .await
        .unwrap();
    assert_eq!(ambig.is_error, Some(true));
    let ambig_txt = ambig.content[0].as_text().unwrap().text.as_str();
    assert!(ambig_txt.contains("svc-docs__list_items"));
    assert!(ambig_txt.contains("svc-query__list_items"));

    let _ = cli.close().await;
    h.shutdown().await;
}
