//! End-to-end integration tests for REQ-049 per-server folding, proxy schema/call validation,
//! mode declarations, prefix-cache freeze stability, and token estimation consistency.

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
        Tool, ToolAnnotations,
    },
    service::RequestContext,
    transport::streamable_http_server::{
        StreamableHttpServerConfig, StreamableHttpService, session::local::LocalSessionManager,
    },
};
use serde_json::{Value, json};
use zevan_core::{
    AppConfig, GatewayEvent, GatewayStartOptions, GlobalManifest, OverrideScopeType, ShareScope,
    ToolOverrideRecord,
};

use crate::harness::{
    TestGatewayHarness, call_tool_result, call_tool_text, connect_agent, http_upstream,
    project_manifest, with_selected,
};

#[derive(Clone)]
struct CountingMockUpstream {
    name: &'static str,
    tools: Arc<parking_lot::RwLock<Vec<Tool>>>,
    call_hits: Arc<AtomicUsize>,
}

impl ServerHandler for CountingMockUpstream {
    fn get_info(&self) -> ServerConfig {
        ServerConfig::new(ServerCapabilities::builder().enable_tools().build())
            .with_server_info(Implementation::new(self.name, "1.0.0"))
            .with_instructions(format!("{}: Knowledge and workflow tools.", self.name))
            .with_protocol_version(ProtocolVersion::V_2025_03_26)
    }

    async fn list_tools(
        &self,
        _req: Option<PaginatedRequestParams>,
        _ctx: RequestContext<rmcp::RoleServer>,
    ) -> Result<ListToolsResult, rmcp::ErrorData> {
        Ok(ListToolsResult::with_all_items(self.tools.read().clone()))
    }

    async fn call_tool(
        &self,
        req: CallToolRequestParams,
        _ctx: RequestContext<rmcp::RoleServer>,
    ) -> Result<CallToolResponse, rmcp::ErrorData> {
        self.call_hits.fetch_add(1, Ordering::SeqCst);
        Ok(CallToolResponse::Complete(CallToolResult::success(vec![
            ContentBlock::text(format!("ok:{}:{}", self.name, req.name)),
        ])))
    }
}

async fn start_counting_upstream(
    name: &'static str,
    tools: Vec<Tool>,
) -> (
    SocketAddr,
    Arc<parking_lot::RwLock<Vec<Tool>>>,
    Arc<AtomicUsize>,
) {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let shared_tools = Arc::new(parking_lot::RwLock::new(tools));
    let call_hits = Arc::new(AtomicUsize::new(0));
    let t = shared_tools.clone();
    let h = call_hits.clone();
    let svc = StreamableHttpService::new(
        move || {
            Ok(CountingMockUpstream {
                name,
                tools: t.clone(),
                call_hits: h.clone(),
            })
        },
        Arc::new(LocalSessionManager::default()),
        StreamableHttpServerConfig::default().disable_allowed_hosts(),
    );
    tokio::spawn(async move {
        let _ = axum::serve(listener, Router::new().route_service("/mcp", svc)).await;
    });
    (addr, shared_tools, call_hits)
}

fn tool_text(res: &CallToolResult) -> &str {
    res.content[0].as_text().unwrap().text.as_str()
}

fn rich_tool(
    name: &str,
    desc: &str,
    schema: Value,
    read_only: Option<bool>,
    destructive: Option<bool>,
    always_load: bool,
) -> Tool {
    let mut tool = Tool::new(
        name.to_string(),
        desc.to_string(),
        Arc::new(schema.as_object().cloned().unwrap()),
    );
    if read_only.is_some() || destructive.is_some() {
        let mut ann = ToolAnnotations::default();
        ann.read_only_hint = read_only;
        ann.destructive_hint = destructive;
        tool.annotations = Some(ann);
    }
    if always_load {
        tool.meta = serde_json::from_value(json!({ "anthropic/alwaysLoad": true })).ok();
    }
    tool
}

fn make_catalog_tools(prefix: &str, regular: usize, pinned: usize) -> Vec<Tool> {
    let mut out = Vec::with_capacity(regular + pinned);
    for i in 0..pinned {
        out.push(rich_tool(
            &format!("{prefix}_pin_{i:02}"),
            &format!("Pinned {prefix} helper {i:02}. Extra detail."),
            json!({ "type": "object", "properties": { "id": { "type": "string" } } }),
            Some(true),
            None,
            true,
        ));
    }
    let default_schema = json!({
        "type": "object", "required": [],
        "properties": { "target": { "type": "string", "default": null } }
    });
    for i in 0..regular {
        let (name, desc, ro, dest) = match i {
            0 => (
                "search_docs".into(),
                "Search indexed documentation across collections. Supports filters and pagination."
                    .into(),
                Some(true),
                None,
            ),
            1 => (
                "delete_record".into(),
                "Permanently delete a record by ID. Cannot be undone.".into(),
                None,
                Some(true),
            ),
            2 => (
                "drop_unannotated".into(),
                "Drop temporary scratch cache without annotations.".into(),
                None,
                None,
            ),
            _ => (
                format!("{prefix}_op_{i:02}"),
                format!("Run {prefix} operation {i:02} with parameters."),
                None,
                None,
            ),
        };
        let schema = if i == 0 {
            json!({
                "$schema": "https://json-schema.org/draft/2020-12/schema",
                "$id": "https://example.com/search_docs.json",
                "$comment": "internal",
                "title": "Search Docs Input",
                "type": "object",
                "required": ["query"],
                "$defs": { "Filter": { "type": "object", "title": "Filter", "properties": { "score": { "type": "number", "default": null, "examples": [0.8] } } } },
                "properties": {
                    "query": { "type": "string", "minLength": 2, "examples": ["rust"] },
                    "limit": { "type": "integer", "minimum": 1, "default": null },
                    "filters": { "type": "array", "items": { "$ref": "#/$defs/Filter" } }
                }
            })
        } else {
            default_schema.clone()
        };
        out.push(rich_tool(&name, &desc, schema, ro, dest, false));
    }
    out
}

#[tokio::test]
async fn req049_threshold_boundaries_directory_validation_events_and_tokens() {
    // 4 services: svc-eight (8->native), svc-nine (9->proxy), svc-pin-eq (8+1->native), svc-pin-gt (9+1->proxy+1).
    let (addr_8, _, _) = start_counting_upstream("svc-eight", make_catalog_tools("e", 8, 0)).await;
    let (addr_9, _, hits_9) =
        start_counting_upstream("svc-nine", make_catalog_tools("n", 9, 0)).await;
    let (addr_peq, _, _) =
        start_counting_upstream("svc-pin-eq", make_catalog_tools("pe", 8, 1)).await;
    let (addr_pgt, _, _) =
        start_counting_upstream("svc-pin-gt", make_catalog_tools("pg", 9, 1)).await;

    let temp_dir = tempfile::tempdir().unwrap();
    let alpha_root = temp_dir.path().join("alpha");
    fs::create_dir_all(&alpha_root).unwrap();

    let mut cfg = AppConfig::generate_default();
    cfg.on_demand_tool_discovery = true;
    cfg.tool_overrides.push(ToolOverrideRecord {
        service_id: "svc-nine".into(),
        original_tool_name: "search_docs".into(),
        scope_type: OverrideScopeType::Default,
        scope_id: None,
        alias_suffix: Some("find_docs".into()),
        description: None,
        updated_at: 1_700_000_000,
    });

    let mut global = GlobalManifest::default();
    let mut def_8 = http_upstream(format!("http://{addr_8}/mcp"), ShareScope::Global);
    def_8.description = Some("Small utility service.".into());
    let mut def_9 = http_upstream(format!("http://{addr_9}/mcp"), ShareScope::Global);
    def_9.description = Some("Document indexing and search engine.".into());
    global.upstreams.insert("svc-eight".into(), def_8);
    global.upstreams.insert("svc-nine".into(), def_9);
    global.upstreams.insert(
        "svc-pin-eq".into(),
        http_upstream(format!("http://{addr_peq}/mcp"), ShareScope::Global),
    );
    global.upstreams.insert(
        "svc-pin-gt".into(),
        with_selected(
            http_upstream(format!("http://{addr_pgt}/mcp"), ShareScope::Global),
            &["alpha"],
        ),
    );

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
    for srv in ["svc-eight", "svc-nine", "svc-pin-eq", "svc-pin-gt"] {
        h.assert_probe_ok("global", srv).await;
    }

    let mut ev_rx = h.gw.state.subscribe_events();
    let mut cli = connect_agent(&h.gateway_url(None), &h.entry_token, "windsurf")
        .await
        .unwrap();

    // 1. Mode declaration in `instructions` first paragraph.
    let init_instr = cli
        .peer()
        .peer_info()
        .and_then(|info| info.instructions.clone())
        .unwrap_or_default();
    assert!(
        init_instr
            .starts_with("[Zevan Tool Mode] per-server folding: servers with more than 8 tools"),
        "unexpected instructions: {init_instr}"
    );

    // 2. Boundary checks on global services:
    // svc-eight (8 native) + svc-nine (1 proxy) + svc-pin-eq (9 native) + 2 meta-tools = 20 tools.
    let tools = cli.peer().list_all_tools().await.unwrap();
    let names: Vec<&str> = tools.iter().map(|t| t.name.as_ref()).collect();
    assert_eq!(names[0], "zevan__use_project");
    assert_eq!(names[1], "zevan__call_tool");
    assert!(!names.contains(&"zevan__find_tools"));
    assert!(names.contains(&"svc-nine") && !names.contains(&"svc-nine__find_docs"));
    assert!(!names.contains(&"svc-eight") && names.contains(&"svc-eight__search_docs"));
    assert!(!names.contains(&"svc-pin-eq") && names.contains(&"svc-pin-eq__pe_pin_00"));
    assert_eq!(names.len(), 2 + 8 + 1 + 9);

    // 3. Proxy tool description format: sorted short names (alias used), explicit annotations only, deterministic.
    let desc_9 = find_tool_desc(&tools, "svc-nine");
    assert!(desc_9.starts_with("Document indexing and search engine.\nTools (9):\n"));
    for needle in [
        "- delete_record(target?): Permanently delete a record by ID [destructive]",
        "- drop_unannotated(target?): Drop temporary scratch cache without annotations\n",
        "- find_docs(query*, filters?, limit?): Search indexed documentation across collections [read-only]",
    ] {
        assert!(desc_9.contains(needle), "missing `{needle}` in:\n{desc_9}");
    }
    assert!(!desc_9.contains("search_docs("));
    assert!(desc_9.ends_with(
        r#"Call directly with {"action":"call","tool":"...","arguments":{...}} when parameters are clear; use {"action":"schema","tools":[...]} for full parameter details."#
    ));
    let tools_repeat = cli.peer().list_all_tools().await.unwrap();
    assert_eq!(
        serde_json::to_vec(&tools).unwrap(),
        serde_json::to_vec(&tools_repeat).unwrap()
    );

    // 4. Batch `schema` action: lossless cleanup ($ref inlined, $schema/$id/$comment/default:null stripped, examples/title kept).
    let schema_text = call_tool_text(
        cli.peer(),
        "svc-nine",
        Some(json!({ "action": "schema", "tools": ["find_docs", "delete_record"] })),
    )
    .await;
    let schema_val: Value = serde_json::from_str(&schema_text).unwrap();
    assert_eq!(schema_val["server"], "svc-nine");
    let find_schema = &schema_val["tools"][0]["inputSchema"];
    assert_eq!(find_schema["title"], "Search Docs Input");
    assert!(find_schema.get("$schema").is_none() && find_schema.get("$defs").is_none());
    assert_eq!(
        find_schema["properties"]["query"]["examples"],
        json!(["rust"])
    );
    assert_eq!(
        find_schema["properties"]["filters"]["items"]["properties"]["score"]["examples"],
        json!([0.8])
    );
    assert!(find_schema["properties"]["limit"].get("default").is_none());

    // 5. Pre-call validation failure does NOT forward upstream; returns JSON paths + full schema.
    let bad_call = call_tool_result(
        cli.peer(),
        "svc-nine",
        Some(json!({
            "action": "call",
            "tool": "FIND_DOCS",
            "arguments": { "limit": "not-an-int", "filters": [{ "score": "bad" }] }
        })),
    )
    .await;
    assert_eq!(bad_call.is_error, Some(true));
    assert_eq!(
        hits_9.load(Ordering::SeqCst),
        0,
        "invalid args must never reach upstream"
    );
    let bad_txt = bad_call.content[0].as_text().unwrap().text.as_str();
    assert!(bad_txt.starts_with("[zevan:validation] "), "got: {bad_txt}");
    assert!(
        bad_txt.contains("- $: missing properties 'query'"),
        "got: {bad_txt}"
    );
    assert!(bad_txt.contains("- $.limit:"), "got: {bad_txt}");
    assert!(bad_txt.contains("- $.filters[0].score:"), "got: {bad_txt}");
    assert!(bad_txt.contains("inputSchema: {"), "got: {bad_txt}");

    // 6. Valid proxy `call` (by alias, case-insensitive) forwards upstream, logs real upstream+tool, emits CallFinished.
    let ok_call = call_tool_text(
        cli.peer(),
        "svc-nine",
        Some(json!({
            "action": "call",
            "tool": "find_docs",
            "arguments": { "query": "zevan", "limit": 5, "filters": [{ "score": 0.9 }] }
        })),
    )
    .await;
    assert_eq!(ok_call, "ok:svc-nine:search_docs");
    assert_eq!(hits_9.load(Ordering::SeqCst), 1);
    let mut saw_finished = false;
    while let Ok(ev) = ev_rx.try_recv() {
        if let GatewayEvent::CallFinished {
            server_id,
            tool_name,
            ok,
            ..
        } = ev
            && server_id == "svc-nine"
            && tool_name == "search_docs"
            && ok
        {
            saw_finished = true;
        }
    }
    assert!(
        saw_finished,
        "expected CallFinished event for real upstream+tool"
    );
    h.gw.state.store.flush_call_audit().unwrap();
    let calls = h.admin_get("/calls?limit=20").await;
    assert!(
        calls["items"]
            .as_array()
            .unwrap()
            .iter()
            .any(|c| c["upstream"] == "svc-nine"
                && c["tool"] == "search_docs"
                && c["status"] == "ok")
    );

    // 7. Project activation appends `svc-pin-gt` (proxy) + `svc-pin-gt__pg_pin_00` (alwaysLoad) without altering prefix bytes.
    let prefix_before = serde_json::to_vec(&tools).unwrap();
    let _ = call_tool_text(
        cli.peer(),
        "zevan__use_project",
        Some(json!({ "project": "alpha" })),
    )
    .await;
    let tools_after = cli.peer().list_all_tools().await.unwrap();
    assert_eq!(
        serde_json::to_vec(&tools_after[..tools.len()]).unwrap(),
        prefix_before,
        "global prefix bytes must stay identical across project activation"
    );
    let tail_names: Vec<&str> = tools_after[tools.len()..]
        .iter()
        .map(|t| t.name.as_ref())
        .collect();
    assert_eq!(tail_names, vec!["svc-pin-gt", "svc-pin-gt__pg_pin_00"]);

    // 8. Overview & Project Preview token estimates reflect folded proxy exposure and drop vs full exposure.
    let ov_folded = h.admin_get("/overview").await;
    let prev_folded = h.admin_get("/projects/alpha/preview").await;
    let folded_global_tok = ov_folded["tokenSummary"]["globalEnabledTokens"]
        .as_u64()
        .unwrap();
    let folded_proj_tok = prev_folded["estimatedTokens"].as_u64().unwrap();
    assert!(prev_folded["serviceTokens"]["svc-pin-gt"].as_u64().unwrap() == folded_proj_tok);

    // Flip `onDemandToolDiscovery = false` -> full exposure tokens are strictly higher & instructions switch to full exposure.
    let settings = h.admin_get("/settings").await;
    let mut next_cfg = settings["config"].clone();
    next_cfg["onDemandToolDiscovery"] = json!(false);
    let (st, _) = h
        .admin_json(
            Method::PUT,
            "/settings",
            Some(json!({ "revision": settings["revision"], "config": next_cfg })),
        )
        .await;
    assert_eq!(st, StatusCode::OK);

    let ov_full = h.admin_get("/overview").await;
    let prev_full = h.admin_get("/projects/alpha/preview").await;
    assert!(
        ov_full["tokenSummary"]["globalEnabledTokens"]
            .as_u64()
            .unwrap()
            > folded_global_tok,
        "full exposure global tokens must exceed folded proxy tokens"
    );
    assert!(
        prev_full["estimatedTokens"].as_u64().unwrap() > folded_proj_tok,
        "full exposure project preview tokens must exceed folded proxy tokens"
    );

    let mut full_cli = connect_agent(&h.gateway_url(None), &h.entry_token, "windsurf")
        .await
        .unwrap();
    let full_instr = full_cli
        .peer()
        .peer_info()
        .and_then(|info| info.instructions.clone())
        .unwrap_or_default();
    assert!(full_instr.starts_with("[Zevan Tool Mode] full exposure:"));

    let _ = full_cli.close().await;
    let _ = cli.close().await;
    h.shutdown().await;
}

fn find_tool_desc<'a>(tools: &'a [Tool], name: &str) -> &'a str {
    tools
        .iter()
        .find(|t| t.name.as_ref() == name)
        .and_then(|t| t.description.as_deref())
        .unwrap()
}

async fn mutate_upstream_def(h: &TestGatewayHarness, path: &str, mutate: impl FnOnce(&mut Value)) {
    let detail = h.admin_get(path).await;
    let mut def = detail["definition"].clone();
    mutate(&mut def);
    let (st, _) = h
        .admin_json(
            Method::PUT,
            path,
            Some(json!({ "revision": detail["revision"], "definition": def })),
        )
        .await;
    assert_eq!(st, StatusCode::OK);
}

#[tokio::test]
async fn req049_freeze_mode_preserves_proxy_description_until_new_session() {
    let (addr, shared_tools, _) =
        start_counting_upstream("svc-freeze", make_catalog_tools("f", 9, 0)).await;

    let mut cfg = AppConfig::generate_default();
    cfg.on_demand_tool_discovery = true;
    cfg.freeze_session_tools = true;
    let mut global = GlobalManifest::default();
    global.upstreams.insert(
        "svc-freeze".into(),
        http_upstream(format!("http://{addr}/mcp"), ShareScope::Global),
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
    h.assert_probe_ok("global", "svc-freeze").await;

    let mut frozen_cli = connect_agent(&h.gateway_url(None), &h.entry_token, "windsurf")
        .await
        .unwrap();
    let before = frozen_cli.peer().list_all_tools().await.unwrap();
    let before_desc = find_tool_desc(&before, "svc-freeze").to_string();
    assert!(before_desc.contains("Tools (9):"));

    // Mutate upstream catalog (add 10th tool) and re-probe.
    shared_tools.write().push(rich_tool(
        "z_new_tool",
        "Newly added tenth tool.",
        json!({ "type": "object" }),
        Some(true),
        None,
        false,
    ));
    h.assert_probe_ok("global", "svc-freeze").await;
    h.gw.state.flush_reconcile_sessions().await;

    // Existing frozen session MUST keep identical proxy tool description.
    let still_frozen = frozen_cli.peer().list_all_tools().await.unwrap();
    assert_eq!(find_tool_desc(&still_frozen, "svc-freeze"), before_desc);

    // Brand-new session sees the updated 10-tool proxy description.
    let mut fresh_cli = connect_agent(&h.gateway_url(None), &h.entry_token, "windsurf")
        .await
        .unwrap();
    let fresh = fresh_cli.peer().list_all_tools().await.unwrap();
    let fresh_desc = find_tool_desc(&fresh, "svc-freeze");
    assert!(fresh_desc.contains("Tools (10):"));
    assert!(fresh_desc.contains("- z_new_tool(): Newly added tenth tool [read-only]"));

    // Disabling a tool after session start must block `schema` and hide it from typo suggestions.
    mutate_upstream_def(&h, "/upstreams/global/svc-freeze", |d| {
        d["tools"]["deny"] = json!(["delete_record"]);
    })
    .await;
    let deny = call_tool_result(
        frozen_cli.peer(),
        "svc-freeze",
        Some(json!({ "action": "schema", "tools": ["delete_record"] })),
    )
    .await;
    assert_eq!(deny.is_error, Some(true));
    assert!(!tool_text(&deny).contains("inputSchema"));
    let typo = call_tool_result(
        frozen_cli.peer(),
        "svc-freeze",
        Some(json!({ "action": "schema", "tools": ["delete_recor"] })),
    )
    .await;
    assert_eq!(typo.is_error, Some(true));
    assert!(!tool_text(&typo).contains("delete_record"));

    // Disabling the entire service must make empty `tools: []` schema return an error instead of `Tools (0):`.
    mutate_upstream_def(&h, "/upstreams/global/svc-freeze", |d| {
        d["enabled"] = json!(false);
    })
    .await;
    let empty_schema = call_tool_result(
        frozen_cli.peer(),
        "svc-freeze",
        Some(json!({ "action": "schema", "tools": [] })),
    )
    .await;
    assert_eq!(empty_schema.is_error, Some(true));

    let _ = fresh_cli.close().await;
    let _ = frozen_cli.close().await;
    h.shutdown().await;
}
