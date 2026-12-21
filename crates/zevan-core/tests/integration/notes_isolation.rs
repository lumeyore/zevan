//! Integration tests for MCP UI-only upstream notes and SQLite v10 skill group notes.

use std::{
    fs,
    sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    },
};

use anyhow::Result;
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
use zevan_core::{
    AppConfig, GatewayEvent, GatewayStartOptions, GlobalManifest, ProjectManifest, ProjectScope,
    TransportKind, UpstreamDef,
};

use crate::harness::{TestGatewayHarness, make_entry_token, path_posix};

#[derive(Clone)]
struct CountingMockUpstream {
    list_hits: Arc<AtomicUsize>,
}

impl ServerHandler for CountingMockUpstream {
    fn get_info(&self) -> ServerConfig {
        ServerConfig::new(ServerCapabilities::builder().enable_tools().build())
            .with_server_info(Implementation::new("mock-notes-mcp", "1.0.0"))
            .with_instructions("Mock service instructions for note isolation check")
            .with_protocol_version(ProtocolVersion::V_2025_03_26)
    }

    async fn list_tools(
        &self,
        _req: Option<PaginatedRequestParams>,
        _ctx: RequestContext<rmcp::RoleServer>,
    ) -> std::result::Result<ListToolsResult, rmcp::ErrorData> {
        self.list_hits.fetch_add(1, Ordering::SeqCst);
        let schema = Arc::new(serde_json::Map::from_iter([(
            "type".to_string(),
            json!("object"),
        )]));
        Ok(ListToolsResult::with_all_items(vec![Tool::new(
            "query_items",
            "Query sample records",
            schema,
        )]))
    }

    async fn call_tool(
        &self,
        req: CallToolRequestParams,
        _ctx: RequestContext<rmcp::RoleServer>,
    ) -> std::result::Result<CallToolResponse, rmcp::ErrorData> {
        Ok(CallToolResponse::Complete(CallToolResult::success(vec![
            ContentBlock::text(format!("ok:{}", req.name)),
        ])))
    }
}

async fn start_notes_harness(
    global: GlobalManifest,
    projects: Vec<(&str, ProjectManifest)>,
) -> TestGatewayHarness {
    let mut cfg = AppConfig::generate_default();
    cfg.entry_tokens = vec![make_entry_token(
        "w13-client",
        "zv_tok_w13_notes_entry",
        Some("claude-code"),
        Some("claude-code"),
        Some("#2563eb"),
    )];
    let h = TestGatewayHarness::start_custom(
        tempfile::tempdir().unwrap(),
        cfg,
        global,
        projects,
        GatewayStartOptions {
            startup_probe: false,
            offline_recheck: false,
            ..Default::default()
        },
    )
    .await;
    h.gw.state.set_skills_home_dir(h.skills_home_dir());
    h
}

async fn admin_ok(h: &TestGatewayHarness, method: Method, path: &str, body: Value) -> Value {
    let body_opt = (!body.is_null()).then_some(body);
    let (st, val) = h.admin_json(method, path, body_opt).await;
    assert_eq!(st, StatusCode::OK, "{path}: {val}");
    val
}

async fn mcp_post(
    h: &TestGatewayHarness,
    session_id: Option<&str>,
    body: Value,
) -> Result<(Option<String>, String)> {
    let extra = session_id
        .map(|sid| vec![("mcp-session-id", sid)])
        .unwrap_or_default();
    let resp = h.post_mcp_raw(&h.entry_token, &extra, body).await;
    assert!(resp.status().is_success(), "MCP POST: {}", resp.status());
    let next_sid = resp
        .headers()
        .get("mcp-session-id")
        .and_then(|v| v.to_str().ok())
        .map(String::from);
    Ok((next_sid, resp.text().await?))
}

#[tokio::test]
async fn upstream_note_patch_no_reprobe_backup_and_mcp_protocol_isolation() -> Result<()> {
    let list_hits = Arc::new(AtomicUsize::new(0));
    let up_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
    let up_addr = up_listener.local_addr()?;
    let up_ct = tokio_util::sync::CancellationToken::new();
    let up_ct_srv = up_ct.clone();
    let hits_for_srv = Arc::clone(&list_hits);
    let up_handle = tokio::spawn(async move {
        let svc = StreamableHttpService::new(
            move || {
                Ok(CountingMockUpstream {
                    list_hits: Arc::clone(&hits_for_srv),
                })
            },
            Arc::new(LocalSessionManager::default()),
            StreamableHttpServerConfig::default().disable_allowed_hosts(),
        );
        let _ = axum::serve(up_listener, Router::new().route_service("/mcp", svc))
            .with_graceful_shutdown(async move { up_ct_srv.cancelled().await })
            .await;
    });

    let tmp = tempfile::tempdir()?;
    let proj_root = tmp.path().join("alpha-repo");
    fs::create_dir_all(&proj_root)?;
    let up_url = format!("http://{up_addr}/mcp");

    let mut global = GlobalManifest::default();
    global.upstreams.insert(
        "global-svc".into(),
        UpstreamDef {
            title: Some("Global Service".into()),
            description: Some("GLOBAL_DESC_VISIBLE_TO_MCP".into()),
            transport: TransportKind::Http,
            url: Some(up_url.clone()),
            project_scope: ProjectScope::all(),
            ..Default::default()
        },
    );
    global.upstreams.insert(
        "proj-svc".into(),
        UpstreamDef {
            title: Some("Project Service".into()),
            description: Some("PROJ_DESC_VISIBLE_TO_MCP".into()),
            transport: TransportKind::Http,
            url: Some(up_url),
            project_scope: ProjectScope::selected(["alpha"]),
            ..Default::default()
        },
    );

    let h = start_notes_harness(
        global,
        vec![(
            "alpha",
            ProjectManifest {
                name: "alpha".into(),
                root: path_posix(&proj_root),
                ..Default::default()
            },
        )],
    )
    .await;

    // Populate catalogs once so both services have cached tools
    for (scope, name) in [("global", "global-svc"), ("alpha", "proj-svc")] {
        let body = admin_ok(
            &h,
            Method::POST,
            "/upstreams/test",
            json!({ "scope": scope, "name": name }),
        )
        .await;
        assert_eq!(body["ok"], true);
    }
    let hits_before_notes = list_hits.load(Ordering::SeqCst);
    assert!(hits_before_notes >= 2);

    // PATCH note on global and project-bound services without re-probing
    let mut events = h.gw.state.subscribe_events();
    let global_note = "UI_ONLY_GLOBAL_NOTE_SENTINEL_991";
    let proj_note = "UI_ONLY_PROJ_NOTE_SENTINEL_992";

    let patch_g = admin_ok(
        &h,
        Method::PATCH,
        "/upstreams/global/global-svc/note",
        json!({ "note": format!("  {global_note}  ") }),
    )
    .await;
    assert_eq!(patch_g["ok"], true);
    assert_eq!(patch_g["note"], global_note);

    let patch_p = admin_ok(
        &h,
        Method::PATCH,
        "/upstreams/ALPHA/proj-svc/note",
        json!({ "note": proj_note }),
    )
    .await;
    assert_eq!(patch_p["ok"], true);
    assert_eq!(patch_p["note"], proj_note);

    // Validation: > 200 Unicode chars rejected with 400; unknown/unbound scope 404
    let (st_long, _) = h
        .admin_json(
            Method::PATCH,
            "/upstreams/global/global-svc/note",
            Some(json!({ "note": "备".repeat(201) })),
        )
        .await;
    assert_eq!(st_long, StatusCode::BAD_REQUEST);
    let (st_unbound, _) = h
        .admin_json(
            Method::PATCH,
            "/upstreams/alpha/global-svc/note",
            Some(json!({ "note": "wrong scope" })),
        )
        .await;
    assert_eq!(st_unbound, StatusCode::NOT_FOUND);
    let (st_missing, _) = h
        .admin_json(
            Method::PATCH,
            "/upstreams/global/no-such-svc/note",
            Some(json!({ "note": "missing" })),
        )
        .await;
    assert_eq!(st_missing, StatusCode::NOT_FOUND);

    let mut saw_status_event = false;
    while let Ok(ev) = events.try_recv() {
        if matches!(ev, GatewayEvent::UpstreamStatusChanged { .. }) {
            saw_status_event = true;
        }
    }
    assert!(saw_status_event);

    // Verify summary, detail, and project detail expose `note`
    let list_resp = admin_ok(&h, Method::GET, "/upstreams", Value::Null).await;
    let items = list_resp["items"].as_array().unwrap();
    assert_eq!(
        items.iter().find(|i| i["name"] == "global-svc").unwrap()["note"],
        global_note
    );
    assert_eq!(
        items.iter().find(|i| i["name"] == "proj-svc").unwrap()["note"],
        proj_note
    );

    let detail_g = admin_ok(&h, Method::GET, "/upstreams/global/global-svc", Value::Null).await;
    assert_eq!(detail_g["note"], global_note);
    assert_eq!(detail_g["definition"]["note"], global_note);

    let proj_detail = admin_ok(&h, Method::GET, "/projects/alpha", Value::Null).await;
    assert_eq!(proj_detail["services"][0]["note"], proj_note);

    // PUT changing only icon + note skips auto-probe
    let mut updated_def = detail_g["definition"].clone();
    updated_def["icon"] = json!("database");
    updated_def["note"] = json!(global_note);
    let put_resp = admin_ok(
        &h,
        Method::PUT,
        "/upstreams/global/global-svc",
        json!({ "revision": detail_g["revision"], "definition": updated_def }),
    )
    .await;
    assert_eq!(put_resp["autoProbing"], false);

    // Give any unexpected spawned task turns to execute before asserting zero extra probes
    for _ in 0..8 {
        tokio::task::yield_now().await;
    }
    assert_eq!(list_hits.load(Ordering::SeqCst), hits_before_notes);

    // Protected contract: MCP protocol responses must NEVER leak UpstreamDef.note
    let (sid, init_body) = mcp_post(
        &h,
        None,
        json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "initialize",
            "params": {
                "protocolVersion": "2025-03-26",
                "capabilities": {},
                "clientInfo": { "name": "claude-code", "version": "1.0.0" }
            }
        }),
    )
    .await?;
    let sid = sid.expect("mcp-session-id");
    mcp_post(
        &h,
        Some(&sid),
        json!({ "jsonrpc": "2.0", "method": "notifications/initialized" }),
    )
    .await?;
    let (_, tools_body) = mcp_post(
        &h,
        Some(&sid),
        json!({ "jsonrpc": "2.0", "id": 2, "method": "tools/list", "params": {} }),
    )
    .await?;
    let (_, use_proj_body) = mcp_post(
        &h,
        Some(&sid),
        json!({
            "jsonrpc": "2.0",
            "id": 3,
            "method": "tools/call",
            "params": { "name": "zevan__use_project", "arguments": { "project": "alpha" } }
        }),
    )
    .await?;
    let combined_mcp = format!("{init_body}\n{tools_body}\n{use_proj_body}");
    assert!(combined_mcp.contains("PROJ_DESC_VISIBLE_TO_MCP"));
    assert!(!combined_mcp.contains(global_note) && !combined_mcp.contains(proj_note));

    // Backup export & restore preserves UpstreamDef.note
    let exported = admin_ok(&h, Method::GET, "/backup/export?redact=true", Value::Null).await;
    assert_eq!(
        exported["global"]["upstreams"]["global-svc"]["note"],
        global_note
    );
    assert_eq!(
        exported["global"]["upstreams"]["proj-svc"]["note"],
        proj_note
    );

    let dst = start_notes_harness(GlobalManifest::default(), vec![]).await;
    admin_ok(
        &dst,
        Method::POST,
        "/backup/import",
        json!({ "mode": "merge", "backup": exported }),
    )
    .await;
    let dst_list = admin_ok(&dst, Method::GET, "/upstreams", Value::Null).await;
    assert_eq!(
        dst_list["items"]
            .as_array()
            .unwrap()
            .iter()
            .find(|i| i["name"] == "global-svc")
            .unwrap()["note"],
        global_note
    );

    // Clearing note via empty string and null normalizes to None
    let cleared_g = admin_ok(
        &h,
        Method::PATCH,
        "/upstreams/global/global-svc/note",
        json!({ "note": "   " }),
    )
    .await;
    assert_eq!(cleared_g["note"], Value::Null);
    let detail_cleared =
        admin_ok(&h, Method::GET, "/upstreams/global/global-svc", Value::Null).await;
    assert!(detail_cleared.get("note").is_none());

    let cleared_p = admin_ok(
        &h,
        Method::PATCH,
        "/upstreams/alpha/proj-svc/note",
        json!({ "note": null }),
    )
    .await;
    assert_eq!(cleared_p["note"], Value::Null);

    dst.shutdown().await;
    h.shutdown().await;
    up_ct.cancel();
    let _ = up_handle.await;
    Ok(())
}

#[tokio::test]
async fn skill_group_notes_http_api_and_backup_roundtrip() -> Result<()> {
    let src = start_notes_harness(GlobalManifest::default(), vec![]).await;

    let init_list = admin_ok(&src, Method::GET, "/skills", Value::Null).await;
    assert_eq!(init_list["groupNotes"], json!({}));

    admin_ok(
        &src,
        Method::POST,
        "/skills/blank",
        json!({ "dirName": "lark-docs", "description": "Lark docs" }),
    )
    .await;

    let mut events = src.gw.state.subscribe_events();
    let set1 = admin_ok(
        &src,
        Method::PUT,
        "/skills/group-notes",
        json!({ "groupKey": " prefix:lark ", "note": " 飞书官方套件 " }),
    )
    .await;
    assert_eq!(set1["groupKey"], "prefix:lark");
    assert_eq!(set1["note"], "飞书官方套件");
    assert_eq!(set1["groupNotes"], json!({ "prefix:lark": "飞书官方套件" }));
    assert!(matches!(
        events.try_recv(),
        Ok(GatewayEvent::SkillsChanged { .. })
    ));

    let set2 = admin_ok(
        &src,
        Method::PUT,
        "/skills/group-notes",
        json!({ "groupKey": "repo:anthropics/skills", "note": "Official pack" }),
    )
    .await;
    assert_eq!(
        set2["groupNotes"]["repo:anthropics/skills"],
        "Official pack"
    );

    let list_after = admin_ok(&src, Method::GET, "/skills", Value::Null).await;
    assert_eq!(
        list_after["groupNotes"],
        json!({
            "prefix:lark": "飞书官方套件",
            "repo:anthropics/skills": "Official pack"
        })
    );

    for bad in [
        json!({ "groupKey": "   ", "note": "ok" }),
        json!({ "groupKey": "a".repeat(161), "note": "ok" }),
        json!({ "groupKey": "prefix:bad key", "note": "ok" }),
        json!({ "groupKey": "prefix:lark", "note": "备".repeat(201) }),
    ] {
        let (st_bad, _) = src
            .admin_json(Method::PUT, "/skills/group-notes", Some(bad))
            .await;
        assert_eq!(st_bad, StatusCode::BAD_REQUEST);
    }

    // Export full backup with skills and restore into fresh gateway (Merge then Overwrite)
    let exported = admin_ok(
        &src,
        Method::GET,
        "/backup/export?includeSkills=true",
        Value::Null,
    )
    .await;
    assert_eq!(
        exported["skills"]["groupNotes"],
        json!({
            "prefix:lark": "飞书官方套件",
            "repo:anthropics/skills": "Official pack"
        })
    );

    let dst = start_notes_harness(GlobalManifest::default(), vec![]).await;
    admin_ok(
        &dst,
        Method::PUT,
        "/skills/group-notes",
        json!({ "groupKey": "prefix:lark", "note": "本地旧备注" }),
    )
    .await;

    admin_ok(
        &dst,
        Method::POST,
        "/backup/import",
        json!({ "mode": "merge", "backup": exported }),
    )
    .await;
    let after_merge = admin_ok(&dst, Method::GET, "/skills", Value::Null).await;
    assert_eq!(after_merge["groupNotes"]["prefix:lark"], "本地旧备注");
    assert_eq!(
        after_merge["groupNotes"]["repo:anthropics/skills"],
        "Official pack"
    );

    admin_ok(
        &dst,
        Method::POST,
        "/backup/import",
        json!({ "mode": "overwrite", "backup": exported }),
    )
    .await;
    let after_overwrite = admin_ok(&dst, Method::GET, "/skills", Value::Null).await;
    assert_eq!(after_overwrite["groupNotes"]["prefix:lark"], "飞书官方套件");

    // Clearing group note via null and empty string deletes the record
    let clear_resp = admin_ok(
        &src,
        Method::PUT,
        "/skills/group-notes",
        json!({ "groupKey": "prefix:lark", "note": null }),
    )
    .await;
    assert_eq!(clear_resp["note"], Value::Null);
    assert!(clear_resp["groupNotes"].get("prefix:lark").is_none());

    let clear_empty = admin_ok(
        &src,
        Method::PUT,
        "/skills/group-notes",
        json!({ "groupKey": "repo:anthropics/skills", "note": "" }),
    )
    .await;
    assert_eq!(clear_empty["note"], Value::Null);
    assert_eq!(clear_empty["groupNotes"], json!({}));

    dst.shutdown().await;
    src.shutdown().await;
    Ok(())
}
