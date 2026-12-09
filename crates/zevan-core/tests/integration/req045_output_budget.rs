//! Integration tests for Wave 7 gateway 10 KB folding guardrail:
//! compact server-grouped directories for `zevan__use_project` & `zevan__find_tools("")`,
//! exact-match fast path, byte-budgeted fuzzy search, 400-tool budget clamping, and passthrough safety.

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

fn assert_all_emitted_schemas_are_valid_json(output: &str) {
    for line in output.lines() {
        if let Some(raw) = line.strip_prefix("inputSchema: ") {
            let parsed: Result<Value, _> = serde_json::from_str(raw);
            assert!(parsed.is_ok(), "invalid JSON schema line: {raw}");
        }
    }
}

#[tokio::test]
async fn wave7_100_tool_use_project_127_tool_find_tools_and_passthrough_non_regression() {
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

    for srv in ["svc-global", "svc-docs", "svc-query", "svc-ide"] {
        h.assert_probe_ok("global", srv).await;
    }

    let mut cli = connect_agent(&h.gateway_url(None), &h.entry_token, "antigravity")
        .await
        .unwrap();

    // Non-regression: alwaysLoad exemption stays pinned alongside the 3 meta-tools.
    let initial = list_tool_names(cli.peer()).await;
    assert_eq!(
        initial,
        vec![
            "zevan__use_project",
            "zevan__find_tools",
            "zevan__call_tool",
            "svc-global__pinned_health",
        ]
    );

    // 1. 100-tool project `zevan__use_project("alpha")`: ALL 100 tool names present & < 7,500 bytes.
    let use_text = call_tool_text(
        cli.peer(),
        "zevan__use_project",
        Some(json!({ "project": "alpha" })),
    )
    .await;
    assert!(
        use_text.len() < 7_500,
        "100-tool use_project exceeded 7,500 bytes: {} bytes",
        use_text.len()
    );
    assert!(!use_text.contains("inputSchema:"));
    for i in 0..17 {
        assert!(use_text.contains(&format!("svc-docs__doc_action_{i:02}")));
    }
    for i in 0..19 {
        assert!(use_text.contains(&format!("svc-query__query_op_{i:02}")));
    }
    // Explicitly check middle tools (#45..#63) as well as first and last across all 64 IDE tools.
    for i in 0..64 {
        assert!(
            use_text.contains(&format!("svc-ide__ide_cmd_{i:02}")),
            "missing svc-ide__ide_cmd_{i:02}"
        );
    }

    // 2. 127-tool empty-query `zevan__find_tools("")`: ALL 127 tool names present & < 7,500 bytes.
    let list_127 = call_tool_text(
        cli.peer(),
        "zevan__find_tools",
        Some(json!({ "query": "" })),
    )
    .await;
    assert!(
        list_127.len() < 7_500,
        "127-tool empty find_tools exceeded 7,500 bytes: {} bytes",
        list_127.len()
    );
    assert!(list_127.contains("Visible tools (127 total across 4 server(s)):"));
    assert!(!list_127.contains("inputSchema:"));
    for i in 0..25 {
        assert!(list_127.contains(&format!("svc-global__mem_op_{i:02}")));
    }
    assert!(list_127.contains("svc-global__pinned_health"));
    assert!(list_127.contains("svc-global__fetch_large_report"));
    for i in 0..64 {
        assert!(list_127.contains(&format!("svc-ide__ide_cmd_{i:02}")));
    }

    // 3. Non-regression: `zevan__call_tool` passes through >13 KB business payloads 100% unaltered.
    let big_payload = call_tool_text(
        cli.peer(),
        "zevan__call_tool",
        Some(json!({ "tool": "svc-global__fetch_large_report", "arguments": {} })),
    )
    .await;
    assert_eq!(big_payload.len(), "START:".len() + PASSTHROUGH_PAYLOAD_LEN);
    assert!(big_payload.starts_with("START:AAAA"));
    let _ = cli.close().await;

    // 4. Non-regression: `?tools=all` opt-out exposes all tools directly without folding.
    let mut all_cli = connect_agent(
        &format!("{}/gateway?tools=all", h.base_url),
        &h.entry_token,
        "antigravity",
    )
    .await
    .unwrap();
    let all_names = list_tool_names(all_cli.peer()).await;
    assert_eq!(all_names.len(), 29);
    assert!(!all_names.contains(&"zevan__find_tools".to_string()));
    let _ = all_cli.close().await;

    // 5. Non-regression: `/gateway?project=alpha` strictly isolates project tools without global tools.
    let mut iso_cli = connect_agent(&h.gateway_url(Some("alpha")), &h.entry_token, "antigravity")
        .await
        .unwrap();
    assert_eq!(
        list_tool_names(iso_cli.peer()).await,
        vec!["zevan__find_tools", "zevan__call_tool"]
    );
    let iso_list = call_tool_text(iso_cli.peer(), "zevan__find_tools", None).await;
    assert!(iso_list.contains("Visible tools (100 total across 3 server(s)):"));
    assert!(!iso_list.contains("svc-global"));
    assert!(iso_list.len() < 7_500);
    let _ = iso_cli.close().await;

    h.shutdown().await;
}

#[tokio::test]
async fn wave7_verbose_exact_ambiguous_fuzzy_and_400_tool_guardrail() {
    let verbose_body = format!(
        "Analyze requirement specification and return annotated fields.\n{}",
        "Detailed parameter constraints, pagination guidelines, and error recovery rules. "
            .repeat(15)
    );
    assert!(verbose_body.len() > 1_200);

    // 15 verbose tools on svc-docs (including unique `list_documents` and ambiguous `list_items`).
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

    // Second server also exposes `list_items` to verify ambiguous bare name does NOT collapse.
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

    let h = TestGatewayHarness::start_custom(
        temp_dir,
        AppConfig::generate_default(),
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

    let mut cli = connect_agent(&h.gateway_url(None), &h.entry_token, "antigravity")
        .await
        .unwrap();

    // Exact exposed name -> ONLY 1 schema, 100% untruncated description, < 7,680 bytes.
    let exact_exp = call_tool_text(
        cli.peer(),
        "zevan__find_tools",
        Some(json!({ "query": "svc-docs__list_documents" })),
    )
    .await;
    assert_eq!(exact_exp.matches("inputSchema:").count(), 1);
    assert!(exact_exp.contains("EXACT_DOC_SENTINEL_中文🚀"));
    assert!(exact_exp.len() < 7_680, "exact_exp len={}", exact_exp.len());
    assert_all_emitted_schemas_are_valid_json(&exact_exp);

    // Unique bare original name -> same exact-match fast path.
    let exact_bare = call_tool_text(
        cli.peer(),
        "zevan__find_tools",
        Some(json!({ "query": "list_documents" })),
    )
    .await;
    assert_eq!(exact_bare.matches("inputSchema:").count(), 1);
    assert!(exact_bare.contains("EXACT_DOC_SENTINEL_中文🚀"));
    assert!(exact_bare.len() < 7_680);

    // Ambiguous bare original name -> returns both candidates without collapsing.
    let ambiguous = call_tool_text(
        cli.peer(),
        "zevan__find_tools",
        Some(json!({ "query": "list_items" })),
    )
    .await;
    assert!(ambiguous.contains("svc-docs__list_items"));
    assert!(ambiguous.contains("svc-query__list_items"));
    assert!(ambiguous.matches("inputSchema:").count() >= 2);
    assert!(ambiguous.len() <= 7_680);

    // Fuzzy keyword lookup over 15 verbose tools -> valid complete JSON schemas, <= 7,680 bytes.
    let fuzzy = call_tool_text(
        cli.peer(),
        "zevan__find_tools",
        Some(json!({ "query": "specification fields" })),
    )
    .await;
    assert!(fuzzy.len() <= 7_680, "fuzzy len={}", fuzzy.len());
    assert!(fuzzy.matches("inputSchema:").count() <= 3);
    assert!(fuzzy.contains("Additional matches ("));
    assert_all_emitted_schemas_are_valid_json(&fuzzy);

    let _ = cli.close().await;
    h.shutdown().await;
}

#[tokio::test]
async fn wave7_extreme_400_tool_empty_find_tools_stays_within_byte_budget() {
    let s1 = start_dynamic_http_upstream(make_named_tools("alpha_task", 100, "Task op.")).await;
    let s2 = start_dynamic_http_upstream(make_named_tools("beta_task", 100, "Task op.")).await;
    let s3 = start_dynamic_http_upstream(make_named_tools("gamma_task", 100, "Task op.")).await;
    let s4 = start_dynamic_http_upstream(make_named_tools("delta_task", 100, "Task op.")).await;

    let mut global = GlobalManifest::default();
    for (name, addr) in [
        ("svc-alpha", s1),
        ("svc-beta", s2),
        ("svc-gamma", s3),
        ("svc-delta", s4),
    ] {
        global.upstreams.insert(
            name.into(),
            http_upstream(format!("http://{addr}/mcp"), ShareScope::Global),
        );
    }

    let h = TestGatewayHarness::start_custom(
        tempfile::tempdir().unwrap(),
        AppConfig::generate_default(),
        global,
        vec![],
        GatewayStartOptions {
            startup_probe: false,
            offline_recheck: false,
            ..Default::default()
        },
    )
    .await;
    for srv in ["svc-alpha", "svc-beta", "svc-gamma", "svc-delta"] {
        h.assert_probe_ok("global", srv).await;
    }

    let mut cli = connect_agent(&h.gateway_url(None), &h.entry_token, "antigravity")
        .await
        .unwrap();
    let out = call_tool_text(
        cli.peer(),
        "zevan__find_tools",
        Some(json!({ "query": "" })),
    )
    .await;
    assert!(
        out.len() <= 7_680,
        "400-tool empty find_tools exceeded 7,680 bytes: {} bytes",
        out.len()
    );
    assert!(out.contains("Visible tools (400 total across 4 server(s)):"));
    assert!(out.contains("pass server=\"svc-alpha\" to inspect"));
    assert!(out.contains("pass server=\"svc-delta\" to inspect"));

    let _ = cli.close().await;
    h.shutdown().await;
}
