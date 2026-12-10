//! End-to-end integration tests for frequency-based pinned hot tools,
//! per-server folding with `Exposed directly:` hints, proxy compatibility,
//! token alignment, recommendations API, clear-logs decoupling, and delete cascade.

use std::{
    fs,
    net::SocketAddr,
    sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    },
};

use axum::Router;
use reqwest::{Method, StatusCode};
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
use zevan_core::{AppConfig, GatewayStartOptions, GlobalManifest, ShareScope};

use crate::harness::{
    TestGatewayHarness, call_tool_result, call_tool_text, connect_agent, http_upstream,
    project_manifest, with_selected,
};

#[derive(Clone)]
struct PinMockUpstream {
    name: &'static str,
    tools: Arc<Vec<Tool>>,
    hits: Arc<AtomicUsize>,
    fail_tool: Option<&'static str>,
}

impl ServerHandler for PinMockUpstream {
    fn get_info(&self) -> ServerConfig {
        ServerConfig::new(ServerCapabilities::builder().enable_tools().build())
            .with_server_info(Implementation::new(self.name, "1.0.0"))
            .with_protocol_version(ProtocolVersion::V_2025_03_26)
    }

    async fn list_tools(
        &self,
        _req: Option<PaginatedRequestParams>,
        _ctx: RequestContext<rmcp::RoleServer>,
    ) -> Result<ListToolsResult, rmcp::ErrorData> {
        Ok(ListToolsResult::with_all_items((*self.tools).clone()))
    }

    async fn call_tool(
        &self,
        req: CallToolRequestParams,
        _ctx: RequestContext<rmcp::RoleServer>,
    ) -> Result<CallToolResponse, rmcp::ErrorData> {
        self.hits.fetch_add(1, Ordering::SeqCst);
        if self.fail_tool == Some(req.name.as_ref()) {
            return Ok(CallToolResponse::Complete(CallToolResult::error(vec![
                ContentBlock::text(format!("upstream-err:{}:{}", self.name, req.name)),
            ])));
        }
        Ok(CallToolResponse::Complete(CallToolResult::success(vec![
            ContentBlock::text(format!("ok:{}:{}", self.name, req.name)),
        ])))
    }
}

async fn start_pin_mock(
    name: &'static str,
    prefix: &str,
    count: usize,
    fail_tool: Option<&'static str>,
) -> (SocketAddr, Arc<AtomicUsize>) {
    let schema = Arc::new(
        json!({
            "type": "object",
            "properties": {
                "query": { "type": "string", "description": "Search input" }
            }
        })
        .as_object()
        .cloned()
        .unwrap(),
    );
    let tools: Vec<Tool> = (1..=count)
        .map(|i| {
            Tool::new(
                format!("{prefix}{i:02}"),
                format!("Execute {name} operation {i:02}."),
                schema.clone(),
            )
        })
        .collect();
    let shared_tools = Arc::new(tools);
    let hits = Arc::new(AtomicUsize::new(0));
    let t = shared_tools.clone();
    let h = hits.clone();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let svc = StreamableHttpService::new(
        move || {
            Ok(PinMockUpstream {
                name,
                tools: t.clone(),
                hits: h.clone(),
                fail_tool,
            })
        },
        Arc::new(LocalSessionManager::default()),
        StreamableHttpServerConfig::default().disable_allowed_hosts(),
    );
    tokio::spawn(async move {
        let _ = axum::serve(listener, Router::new().route_service("/mcp", svc)).await;
    });
    (addr, hits)
}

fn tool_text(res: &CallToolResult) -> &str {
    res.content[0].as_text().unwrap().text.as_str()
}

#[tokio::test]
async fn pinned_tools_folding_proxy_compat_disabled_override_and_token_alignment() {
    let (big_addr, big_hits) = start_pin_mock("bigsrv", "t", 10, None).await;
    let (small_addr, _) = start_pin_mock("smallsrv", "s", 4, None).await;
    let temp_dir = tempfile::tempdir().unwrap();

    let mut cfg = AppConfig::generate_default();
    cfg.on_demand_tool_discovery = true;
    cfg.on_demand_tool_threshold = 8;
    cfg.pinned_tools = vec![
        "bigsrv__t05".into(),
        "bigsrv__t02".into(),
        "bigsrv__t09".into(), // denied below; must never be exposed
    ];

    let mut global = GlobalManifest::default();
    let mut big_def = http_upstream(format!("http://{big_addr}/mcp"), ShareScope::Global);
    big_def.tools.deny = vec!["t09".into()];
    global.upstreams.insert("bigsrv".into(), big_def);
    global.upstreams.insert(
        "smallsrv".into(),
        http_upstream(format!("http://{small_addr}/mcp"), ShareScope::Global),
    );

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
    h.assert_probe_ok("global", "bigsrv").await;
    h.assert_probe_ok("global", "smallsrv").await;

    let client = connect_agent(&h.gateway_url(None), &h.entry_token, "windsurf")
        .await
        .unwrap();
    let tools = client.peer().list_all_tools().await.unwrap();
    let names: Vec<&str> = tools.iter().map(|t| t.name.as_ref()).collect();

    // Pinned enabled tools are exposed natively alongside the bigsrv proxy; denied t09 is never exposed
    assert!(names.contains(&"zevan__use_project"));
    assert!(names.contains(&"zevan__call_tool"));
    assert!(names.contains(&"bigsrv"));
    assert!(names.contains(&"bigsrv__t02"));
    assert!(names.contains(&"bigsrv__t05"));
    assert!(!names.contains(&"bigsrv__t09"));
    assert!(!names.contains(&"bigsrv__t01"));
    assert!(names.contains(&"smallsrv__s01"));
    assert!(!names.contains(&"smallsrv"));

    // Proxy description excludes pinned tools from folded catalog and adds `Exposed directly:` above footer
    let proxy = tools.iter().find(|t| t.name.as_ref() == "bigsrv").unwrap();
    let desc = proxy.description.as_deref().unwrap_or("");
    assert!(desc.contains("Tools (7):"), "got: {desc}");
    assert!(!desc.contains("- t02("));
    assert!(!desc.contains("- t05("));
    assert!(!desc.contains("- t09("));
    let exposed_idx = desc
        .find("Exposed directly: bigsrv__t02, bigsrv__t05")
        .expect("Exposed directly line must be present and sorted");
    let footer_idx = desc
        .find("Call directly with ")
        .expect("proxy footer must be present");
    assert!(
        exposed_idx < footer_idx,
        "Exposed directly must appear right above footer: {desc}"
    );

    // Proxy `schema` and `call` remain backward-compatible for pinned tools, and direct native call works
    let schema_res = call_tool_result(
        client.peer(),
        "bigsrv",
        Some(json!({ "action": "schema", "tools": ["t02"] })),
    )
    .await;
    assert_ne!(schema_res.is_error, Some(true));
    assert!(tool_text(&schema_res).contains("bigsrv__t02"));

    let proxy_call = call_tool_text(
        client.peer(),
        "bigsrv",
        Some(json!({ "action": "call", "tool": "t02", "arguments": { "query": "hi" } })),
    )
    .await;
    assert_eq!(proxy_call, "ok:bigsrv:t02");

    let native_call =
        call_tool_text(client.peer(), "bigsrv__t05", Some(json!({ "query": "ok" }))).await;
    assert_eq!(native_call, "ok:bigsrv:t05");
    assert_eq!(big_hits.load(Ordering::SeqCst), 2);

    // Token estimates and `pinned` flags match identically across detail, preview, and overview
    let (st, detail) = h
        .admin_json(Method::GET, "/upstreams/global/bigsrv", None)
        .await;
    assert_eq!(st, StatusCode::OK);
    let detail_tokens = detail["estimatedTokens"].as_u64().unwrap();
    let t02_detail = detail["tools"]
        .as_array()
        .unwrap()
        .iter()
        .find(|t| t["originalName"] == "t02")
        .unwrap();
    let t01_detail = detail["tools"]
        .as_array()
        .unwrap()
        .iter()
        .find(|t| t["originalName"] == "t01")
        .unwrap();
    assert_eq!(t02_detail["pinned"], true);
    assert_eq!(t01_detail["pinned"], false);

    let (st, preview) = h.admin_json(Method::GET, "/preview/global", None).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(preview["serviceTokens"]["bigsrv"], json!(detail_tokens));
    assert_eq!(
        preview["pinnedTools"],
        json!(["bigsrv__t02", "bigsrv__t05", "bigsrv__t09"])
    );

    let (st, overview) = h.admin_json(Method::GET, "/overview", None).await;
    assert_eq!(st, StatusCode::OK);
    let ov_big = overview["servers"]
        .as_array()
        .unwrap()
        .iter()
        .find(|s| s["rawName"] == "bigsrv")
        .unwrap();
    assert_eq!(ov_big["estimatedTokens"], json!(detail_tokens));

    // Pinning all remaining enabled tools of bigsrv omits the proxy tool completely
    let all_enabled: Vec<String> = (1..=10)
        .filter(|&i| i != 9)
        .map(|i| format!("bigsrv__t{i:02}"))
        .collect();
    let (st, _) = h
        .admin_json(
            Method::PUT,
            "/pinned-tools",
            Some(json!({ "pinnedTools": all_enabled })),
        )
        .await;
    assert_eq!(st, StatusCode::OK);

    let tools_after = client.peer().list_all_tools().await.unwrap();
    let names_after: Vec<&str> = tools_after.iter().map(|t| t.name.as_ref()).collect();
    assert!(
        !names_after.contains(&"bigsrv"),
        "proxy tool must be omitted when 0 unpinned tools remain"
    );
    assert!(names_after.contains(&"bigsrv__t01"));
    assert!(names_after.contains(&"bigsrv__t10"));
    assert!(!names_after.contains(&"bigsrv__t09"));

    let _ = client.cancel().await;
    h.shutdown().await;
}

#[tokio::test]
async fn pin_recommendations_quota_put_clear_logs_and_delete_cascade() {
    let (big_addr, _) = start_pin_mock("bigsrv", "t", 20, None).await;
    let (small_addr, _) = start_pin_mock("smallsrv", "s", 5, None).await;
    let (proj_addr, _) = start_pin_mock("projsrv", "p", 12, Some("p03")).await;
    let temp_dir = tempfile::tempdir().unwrap();
    let proj_root = temp_dir.path().join("demo");
    fs::create_dir_all(&proj_root).unwrap();

    let mut cfg = AppConfig::generate_default();
    cfg.on_demand_tool_discovery = true;
    cfg.on_demand_tool_threshold = 8;

    let mut global = GlobalManifest::default();
    global.upstreams.insert(
        "bigsrv".into(),
        http_upstream(format!("http://{big_addr}/mcp"), ShareScope::Global),
    );
    global.upstreams.insert(
        "smallsrv".into(),
        http_upstream(format!("http://{small_addr}/mcp"), ShareScope::Global),
    );
    global.upstreams.insert(
        "projsrv".into(),
        with_selected(
            http_upstream(format!("http://{proj_addr}/mcp"), ShareScope::Global),
            &["demo"],
        ),
    );

    let demo_manifest = project_manifest("Demo", &proj_root);
    let h = TestGatewayHarness::start_custom(
        temp_dir,
        cfg,
        global,
        vec![("demo", demo_manifest)],
        GatewayStartOptions {
            startup_probe: false,
            offline_recheck: false,
            ..Default::default()
        },
    )
    .await;
    for srv in ["bigsrv", "smallsrv", "projsrv"] {
        h.assert_probe_ok("global", srv).await;
    }

    // Generate real calls across smallsrv (always native), 18 tools in bigsrv, and projsrv (including ToolError)
    let global_client = connect_agent(&h.gateway_url(None), &h.entry_token, "windsurf")
        .await
        .unwrap();
    for _ in 0..3 {
        let _ = call_tool_text(global_client.peer(), "smallsrv__s01", Some(json!({}))).await;
    }
    for i in 1..=18usize {
        let repeats = if i <= 3 {
            4
        } else if i <= 16 {
            2
        } else {
            1
        };
        let tool = format!("t{i:02}");
        for _ in 0..repeats {
            let _ = call_tool_text(
                global_client.peer(),
                "bigsrv",
                Some(json!({ "action": "call", "tool": tool, "arguments": {} })),
            )
            .await;
        }
    }
    // Blocked call on nonexistent tool must not inflate usage counts
    let _ = call_tool_result(
        global_client.peer(),
        "bigsrv",
        Some(json!({ "action": "call", "tool": "nonexistent", "arguments": {} })),
    )
    .await;

    let proj_client = connect_agent(&h.gateway_url(Some("demo")), &h.entry_token, "windsurf")
        .await
        .unwrap();
    for _ in 0..2 {
        let _ = call_tool_text(
            proj_client.peer(),
            "projsrv",
            Some(json!({ "action": "call", "tool": "p02", "arguments": {} })),
        )
        .await;
    }
    let err_res = call_tool_result(
        proj_client.peer(),
        "projsrv",
        Some(json!({ "action": "call", "tool": "p03", "arguments": {} })),
    )
    .await;
    assert_eq!(err_res.is_error, Some(true));

    // Verify global recommendations: base = 2 meta + 5 smallsrv + 1 bigsrv proxy = 8; quota = min(15, 24 - 8) = 15
    let (st, rec) = h
        .admin_json(Method::GET, "/pinned-tools/recommendations", None)
        .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(rec["baseExposedTools"], json!(8));
    assert_eq!(rec["maxExposedTools"], json!(24));
    assert_eq!(rec["maxRecommendedPins"], json!(15));
    assert_eq!(rec["baseAlwaysExposedCalls30d"], json!(3));
    assert_eq!(rec["totalCalls30d"], json!(3 + 3 * 4 + 13 * 2 + 2));

    let candidates = rec["candidates"].as_array().unwrap();
    assert_eq!(candidates.len(), 18);
    assert!(
        candidates.iter().all(|c| c["upstream"] == "bigsrv"),
        "small <=8 services must be excluded from candidates"
    );
    assert_eq!(candidates[0]["toolId"], "bigsrv__t01");
    assert_eq!(candidates[0]["calls30d"], json!(4));
    let rec_count = candidates
        .iter()
        .filter(|c| c["recommended"] == true)
        .count();
    assert_eq!(rec_count, 15);
    assert_eq!(candidates[15]["recommended"], false);
    assert_eq!(candidates[16]["toolId"], "bigsrv__t17");
    assert_eq!(candidates[16]["calls30d"], json!(1));
    assert_eq!(candidates[16]["recommended"], false);

    // Clear call logs with default resetUsageStats=false preserves tool_usage_daily
    let (st, cleared) = h.admin_json(Method::DELETE, "/calls", None).await;
    assert_eq!(st, StatusCode::OK);
    assert!(cleared["deleted"].as_u64().unwrap() > 0);
    let (_, calls_after) = h.admin_json(Method::GET, "/calls", None).await;
    assert_eq!(calls_after["total"], json!(0));
    let (_, rec_after_clear) = h
        .admin_json(Method::GET, "/pinned-tools/recommendations", None)
        .await;
    assert_eq!(rec_after_clear["totalCalls30d"], rec["totalCalls30d"]);

    // PUT /api/v1/pinned-tools canonicalizes, validates format, and replaces global & project pins
    let (st, _) = h
        .admin_json(
            Method::PUT,
            "/pinned-tools",
            Some(json!({ "pinnedTools": ["invalid_no_sep"] })),
        )
        .await;
    assert_eq!(st, StatusCode::BAD_REQUEST);

    let (st, upd_global) = h
        .admin_json(
            Method::PUT,
            "/pinned-tools",
            Some(json!({
                "pinnedTools": [" bigsrv__t03 ", "bigsrv__t01", "bigsrv__t01", "projsrv__p02"]
            })),
        )
        .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(
        upd_global["pinnedTools"],
        json!(["bigsrv__t01", "bigsrv__t03"])
    );

    let (st, _) = h
        .admin_json(
            Method::PUT,
            "/pinned-tools",
            Some(json!({ "project": "missing", "pinnedTools": ["projsrv__p02"] })),
        )
        .await;
    assert_eq!(st, StatusCode::NOT_FOUND);

    let (st, upd_proj) = h
        .admin_json(
            Method::PUT,
            "/pinned-tools",
            Some(json!({ "project": "demo", "pinnedTools": ["projsrv__p02"] })),
        )
        .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(upd_proj["project"], "demo");
    assert_eq!(upd_proj["pinnedTools"], json!(["projsrv__p02"]));

    // Project recommendations include ToolError call on p03; calls_30d==1 stays unrecommended
    let (st, proj_rec) = h
        .admin_json(
            Method::GET,
            "/pinned-tools/recommendations?project=demo",
            None,
        )
        .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(proj_rec["baseExposedTools"], json!(1));
    assert_eq!(proj_rec["totalCalls30d"], json!(3));
    assert_eq!(proj_rec["currentPinnedTools"], json!(["projsrv__p02"]));
    let proj_cands = proj_rec["candidates"].as_array().unwrap();
    assert_eq!(proj_cands.len(), 2);
    assert_eq!(proj_cands[0]["toolId"], "projsrv__p02");
    assert_eq!(proj_cands[0]["calls30d"], json!(2));
    assert_eq!(proj_cands[0]["recommended"], true);
    assert_eq!(proj_cands[1]["toolId"], "projsrv__p03");
    assert_eq!(proj_cands[1]["calls30d"], json!(1));
    assert_eq!(proj_cands[1]["recommended"], false);

    // Project preview surfaces project vs global pin flags
    let (st, proj_preview) = h
        .admin_json(Method::GET, "/projects/demo/preview", None)
        .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(proj_preview["pinnedTools"], json!(["projsrv__p02"]));
    let p02 = proj_preview["tools"]
        .as_array()
        .unwrap()
        .iter()
        .find(|t| t["originalName"] == "p02")
        .unwrap();
    assert_eq!(p02["pinned"], true);
    assert_eq!(p02["globalPinned"], false);

    // Clear with resetUsageStats=true wipes usage counters without touching pinnedTools in config
    let (st, _) = h
        .admin_json(Method::DELETE, "/calls?resetUsageStats=true", None)
        .await;
    assert_eq!(st, StatusCode::OK);
    let (_, rec_reset) = h
        .admin_json(Method::GET, "/pinned-tools/recommendations", None)
        .await;
    assert_eq!(rec_reset["totalCalls30d"], json!(0));
    assert_eq!(
        rec_reset["currentPinnedTools"],
        json!(["bigsrv__t01", "bigsrv__t03"])
    );

    // Deleting an upstream cascades cleanup of stale pinnedTools in both config.json and projects/*.json
    let (st, _) = h
        .admin_json(Method::DELETE, "/upstreams/global/projsrv", None)
        .await;
    assert_eq!(st, StatusCode::OK);
    let proj_raw: Value =
        serde_json::from_str(&fs::read_to_string(h.gw.state.paths.project_file("demo")).unwrap())
            .unwrap();
    assert!(
        proj_raw.get("pinnedTools").is_none(),
        "deleting projsrv must remove its pinnedTools from demo.json: {proj_raw}"
    );

    let (st, _) = h
        .admin_json(Method::DELETE, "/upstreams/global/bigsrv", None)
        .await;
    assert_eq!(st, StatusCode::OK);
    let cfg_raw: Value =
        serde_json::from_str(&fs::read_to_string(&h.gw.state.paths.config_file).unwrap()).unwrap();
    assert!(
        cfg_raw.get("pinnedTools").is_none(),
        "deleting bigsrv must remove its pinnedTools from config.json: {cfg_raw}"
    );

    let _ = global_client.cancel().await;
    let _ = proj_client.cancel().await;
    h.shutdown().await;
}
