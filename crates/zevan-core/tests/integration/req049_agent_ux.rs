//! End-to-end integration tests for v0.2.3 agent-UX polish: standardized `[zevan:<category>]`
//! gateway error prefixes, pure upstream `isError: true` passthrough, and `zevan__call_tool`
//! fallback-only guidance.

use std::{net::SocketAddr, sync::Arc};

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
use serde_json::json;
use zevan_core::{AppConfig, GatewayStartOptions, GlobalManifest, ShareScope};

use crate::harness::{
    TestGatewayHarness, call_tool_result, connect_agent, http_upstream, make_tool,
    reserve_free_port, start_gated_http_upstream,
};

#[derive(Clone)]
struct ErrorPassthroughUpstream {
    tools: Vec<Tool>,
}

impl ServerHandler for ErrorPassthroughUpstream {
    fn get_info(&self) -> ServerConfig {
        ServerConfig::new(ServerCapabilities::builder().enable_tools().build())
            .with_server_info(Implementation::new("err-upstream", "1.0.0"))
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
        if req.name.as_ref() == "boom" {
            return Ok(CallToolResponse::Complete(CallToolResult::error(vec![
                ContentBlock::text("upstream business error: record locked"),
            ])));
        }
        Ok(CallToolResponse::Complete(CallToolResult::success(vec![
            ContentBlock::text(format!("ok:{}", req.name)),
        ])))
    }
}

async fn start_error_passthrough_upstream(tools: Vec<Tool>) -> SocketAddr {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let svc = StreamableHttpService::new(
        move || {
            Ok(ErrorPassthroughUpstream {
                tools: tools.clone(),
            })
        },
        Arc::new(LocalSessionManager::default()),
        StreamableHttpServerConfig::default().disable_allowed_hosts(),
    );
    tokio::spawn(async move {
        let _ = axum::serve(listener, Router::new().route_service("/mcp", svc)).await;
    });
    addr
}

#[tokio::test]
async fn req049_gateway_error_categories_upstream_passthrough_and_fallback_guidance() {
    let req_schema = Arc::new(
        json!({ "type": "object", "required": ["q"], "properties": { "q": { "type": "string" } } })
            .as_object()
            .cloned()
            .unwrap(),
    );
    let mut proxy_tools: Vec<Tool> = (0..7)
        .map(|i| make_tool(&format!("op_{i:02}"), &format!("Run op {i:02}.")))
        .collect();
    proxy_tools.push(Tool::new(
        "boom",
        "Returns upstream error.",
        req_schema.clone(),
    ));
    proxy_tools.push(make_tool("shared_op", "Shared proxy op."));
    let proxy_addr = start_error_passthrough_upstream(proxy_tools).await;

    let native_addr = start_error_passthrough_upstream(vec![
        Tool::new("boom", "Returns upstream error.", req_schema),
        make_tool("shared_op", "Shared native op."),
        make_tool("blocked_op", "Blocked tool."),
    ])
    .await;

    let flaky_srv =
        start_gated_http_upstream("flaky-srv", vec![make_tool("ping", "Flaky ping.")], true).await;
    let dead_port = reserve_free_port().await;

    let mut cfg = AppConfig::generate_default();
    cfg.on_demand_tool_discovery = true;
    let mut global = GlobalManifest::default();
    global.upstreams.insert(
        "err-proxy".into(),
        http_upstream(format!("http://{proxy_addr}/mcp"), ShareScope::Global),
    );
    let mut native_def = http_upstream(format!("http://{native_addr}/mcp"), ShareScope::Global);
    native_def.tools.deny = vec!["blocked_op".into()];
    global.upstreams.insert("err-native".into(), native_def);
    global.upstreams.insert(
        "flaky-svc".into(),
        http_upstream(format!("http://{}/mcp", flaky_srv.addr), ShareScope::Global),
    );
    global.upstreams.insert(
        "cold-offline".into(),
        http_upstream(
            format!("http://127.0.0.1:{dead_port}/mcp"),
            ShareScope::Global,
        ),
    );

    let h = TestGatewayHarness::start_custom(
        tempfile::tempdir().unwrap(),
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
    for srv in ["err-proxy", "err-native", "flaky-svc"] {
        h.assert_probe_ok("global", srv).await;
    }
    flaky_srv.shutdown().await;

    let mut cli = connect_agent(&h.gateway_url(None), &h.entry_token, "windsurf")
        .await
        .unwrap();
    let instr = cli
        .peer()
        .peer_info()
        .and_then(|info| info.instructions.clone())
        .unwrap_or_default();
    assert!(instr.contains("action \"call\" when catalog parameter signatures are clear"));
    assert!(instr.contains("only as a fallback when your client does not refresh `tools/list`"));

    let tools = cli.peer().list_all_tools().await.unwrap();
    let call_tool_desc = tools
        .iter()
        .find(|t| t.name.as_ref() == "zevan__call_tool")
        .and_then(|t| t.description.as_deref())
        .unwrap();
    assert!(call_tool_desc.contains("Fallback-only"));
    assert!(
        call_tool_desc
            .contains("only as a fallback when your client does not refresh `tools/list`")
    );

    let cases = [
        (
            "err-proxy",
            json!({ "action": "bogus" }),
            "[zevan:validation]",
        ),
        (
            "err-proxy",
            json!({ "action": "call" }),
            "[zevan:validation]",
        ),
        (
            "err-proxy",
            json!({ "action": "call", "tool": "boom", "arguments": {} }),
            "[zevan:validation]",
        ),
        (
            "zevan__use_project",
            json!({ "project": 42 }),
            "[zevan:validation]",
        ),
        (
            "zevan__use_project",
            json!({ "project": "missing" }),
            "[zevan:routing]",
        ),
        (
            "err-proxy",
            json!({ "action": "call", "tool": "no_such_tool" }),
            "[zevan:routing]",
        ),
        (
            "zevan__call_tool",
            json!({ "tool": "shared_op" }),
            "[zevan:routing]",
        ),
        (
            "zevan__call_tool",
            json!({ "tool": "err-native__blocked_op" }),
            "[zevan:permission]",
        ),
        (
            "zevan__call_tool",
            json!({ "tool": "zevan__use_project" }),
            "[zevan:permission]",
        ),
        ("flaky-svc__ping", json!({}), "[zevan:upstream]"),
        (
            "zevan__call_tool",
            json!({ "tool": "cold-offline__ping" }),
            "[zevan:upstream]",
        ),
    ];
    for (tool_name, args, expected_prefix) in cases {
        let res = call_tool_result(cli.peer(), tool_name, Some(args)).await;
        assert_eq!(res.is_error, Some(true), "expected error for {tool_name}");
        let txt = res.content[0].as_text().unwrap().text.as_str();
        assert!(
            txt.starts_with(expected_prefix),
            "tool `{tool_name}` expected prefix `{expected_prefix}`, got: {txt}"
        );
    }

    // Critical invariant: genuine upstream `isError: true` stays 100% pure passthrough.
    for (tool_name, args) in [
        ("err-native__boom", json!({ "q": "test" })),
        (
            "err-proxy",
            json!({ "action": "call", "tool": "boom", "arguments": { "q": "test" } }),
        ),
    ] {
        let res = call_tool_result(cli.peer(), tool_name, Some(args)).await;
        assert_eq!(res.is_error, Some(true));
        let txt = res.content[0].as_text().unwrap().text.as_str();
        assert_eq!(txt, "upstream business error: record locked");
        assert!(!txt.starts_with("[zevan:"));
    }

    let _ = cli.close().await;
    h.shutdown().await;
}
