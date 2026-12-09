//! Integration tests for save-triggered auto-probing, catalog cache protection, and description priority in auto-routing.

use std::{
    fs,
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};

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
use serde_json::{Value, json};
use zevan_core::{AppConfig, DataPaths, GatewayStartOptions, GlobalManifest};

use crate::harness::{
    TestGatewayHarness, bind_ephemeral_listener, connect_recording_agent, make_tool, path_posix,
    project_manifest, start_dynamic_http_upstream, wait_until, write_stdio_sentinel_script,
};

#[derive(Clone)]
struct DynamicOrderUpstream {
    include_refund: Arc<AtomicBool>,
}

impl ServerHandler for DynamicOrderUpstream {
    fn get_info(&self) -> ServerConfig {
        ServerConfig::new(ServerCapabilities::builder().enable_tools().build())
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
        if self.include_refund.load(Ordering::SeqCst) {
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
    let temp_dir = tempfile::tempdir().unwrap();
    let stdio_flag = temp_dir.path().join("save_stdio_spawned.flag");
    let stdio_script = temp_dir.path().join("save_sentinel_stdio.mjs");
    write_stdio_sentinel_script(&stdio_script, &stdio_flag);

    let include_refund = Arc::new(AtomicBool::new(false));
    let (up_listener, up_addr) = bind_ephemeral_listener().await;
    let up_shutdown = tokio_util::sync::CancellationToken::new();
    let up_shutdown_srv = up_shutdown.clone();
    let up_flag = include_refund.clone();
    let up_handle = tokio::spawn(async move {
        let svc = StreamableHttpService::new(
            move || {
                Ok(DynamicOrderUpstream {
                    include_refund: up_flag.clone(),
                })
            },
            Arc::new(LocalSessionManager::default()),
            StreamableHttpServerConfig::default().disable_allowed_hosts(),
        );
        let _ = axum::serve(up_listener, Router::new().route_service("/mcp", svc))
            .with_graceful_shutdown(async move {
                up_shutdown_srv.cancelled().await;
            })
            .await;
    });

    let shop_root = temp_dir.path().join("shop-repo");
    fs::create_dir_all(&shop_root).unwrap();
    let h = TestGatewayHarness::start_custom(
        temp_dir,
        AppConfig::generate_default(),
        GlobalManifest::default(),
        vec![],
        GatewayStartOptions::default(),
    )
    .await;
    let paths = DataPaths::from_root(h.data_dir.clone());

    let (mut auto_cli, notify_counter) =
        connect_recording_agent(&h.gateway_url(None), &h.entry_token, "claude-code")
            .await
            .expect("connect watch client");
    tokio::time::sleep(Duration::from_millis(120)).await;

    // Create project shop with leading and trailing whitespace in description
    assert_eq!(
        h.admin_post(
            "/projects",
            Some(json!({
                "id": "shop",
                "name": "零售商城",
                "root": shop_root.to_string_lossy(),
                "description": "  核心零售交易与订单履约系统  "
            })),
        )
        .await["ok"],
        true
    );
    assert_eq!(
        h.admin_get("/projects/shop").await["manifest"]["description"],
        "核心零售交易与订单履约系统"
    );

    // Adding STDIO or disabled HTTP skips probing, and blank descriptions are omitted
    let create_stdio = h
        .admin_post(
            "/upstreams",
            Some(json!({
                "scope": "shop",
                "name": "sentinel-cli",
                "definition": {
                    "transport": "stdio",
                    "command": "node",
                    "args": [stdio_script.to_string_lossy()],
                    "description": "   \n  ",
                    "enabled": true
                }
            })),
        )
        .await;
    assert_eq!(create_stdio["ok"], true);
    assert_eq!(create_stdio["autoProbing"], false);

    let create_disabled = h
        .admin_post(
            "/upstreams",
            Some(json!({
                "scope": "shop",
                "name": "disabled-api",
                "definition": { "transport": "http", "url": format!("http://{up_addr}/mcp"), "enabled": false }
            })),
        )
        .await;
    assert_eq!(create_disabled["ok"], true);
    assert_eq!(create_disabled["autoProbing"], false);

    tokio::time::sleep(Duration::from_millis(250)).await;
    assert!(!stdio_flag.exists());
    let global_val: Value =
        serde_json::from_str(&fs::read_to_string(&paths.global_file).unwrap()).unwrap();
    assert!(
        global_val["upstreams"]["sentinel-cli"]
            .get("description")
            .is_none()
    );

    // Adding enabled HTTP upstream order-api auto-probes and pushes list_changed
    let before_create = notify_counter.load(Ordering::SeqCst);
    let create_http = h
        .admin_post(
            "/upstreams",
            Some(json!({
                "scope": "shop",
                "name": "order-api",
                "definition": {
                    "title": "Order API",
                    "transport": "http",
                    "url": format!("http://{up_addr}/mcp"),
                    "enabled": true
                }
            })),
        )
        .await;
    assert_eq!(create_http["ok"], true);
    assert_eq!(create_http["autoProbing"], true);

    let order_detail = wait_until(
        Duration::from_secs(8),
        Duration::from_millis(80),
        "auto probe after creating order-api",
        || async {
            let d = h.admin_get("/upstreams/shop/order-api").await;
            (d["status"] == "ready"
                && d["tools"].as_array().is_some_and(|t| t.len() == 1)
                && notify_counter.load(Ordering::SeqCst) > before_create)
                .then_some(d)
        },
    )
    .await;

    let use_proj_desc = |tools: &[Tool]| -> String {
        tools
            .iter()
            .find(|t| t.name == "zevan__use_project")
            .and_then(|t| t.description.as_deref())
            .unwrap_or("")
            .to_string()
    };

    let desc_1 = use_proj_desc(&auto_cli.peer().list_all_tools().await.unwrap());
    assert!(desc_1.contains("purpose: 核心零售交易与订单履约系统"));
    assert!(
        desc_1.contains("order-api (Order API) (1 tools): 服务端默认说明：查询历史订单与账单明细")
    );

    // Editing upstream with manual description and new tool auto-reprobes, pushes notify, and overrides default instructions
    include_refund.store(true, Ordering::SeqCst);
    let before_edit = notify_counter.load(Ordering::SeqCst);
    let edit_http = h
        .admin_put(
            "/upstreams/shop/order-api",
            json!({
                "revision": order_detail["revision"],
                "definition": {
                    "title": "Order API",
                    "description": "  手写优先说明：查询实时订单并执行售后退款  ",
                    "transport": "http",
                    "url": format!("http://{up_addr}/mcp"),
                    "enabled": true
                }
            }),
        )
        .await;
    assert_eq!(edit_http["ok"], true);
    assert_eq!(edit_http["autoProbing"], true);

    let order_detail = wait_until(
        Duration::from_secs(8),
        Duration::from_millis(80),
        "auto probe after editing order-api",
        || async {
            let d = h.admin_get("/upstreams/shop/order-api").await;
            (d["status"] == "ready"
                && d["tools"].as_array().is_some_and(|t| t.len() == 2)
                && notify_counter.load(Ordering::SeqCst) > before_edit)
                .then_some(d)
        },
    )
    .await;
    assert_eq!(
        order_detail["definition"]["description"],
        "手写优先说明：查询实时订单并执行售后退款"
    );
    let desc_2 = use_proj_desc(&auto_cli.peer().list_all_tools().await.unwrap());
    assert!(
        desc_2
            .contains("order-api (Order API) (2 tools): 手写优先说明：查询实时订单并执行售后退款")
            && !desc_2.contains("服务端默认说明")
    );

    // Clearing project description pushes notification and removes the empty field from disk JSON
    let shop_cur = h.admin_get("/projects/shop").await;
    let before_proj_clear = notify_counter.load(Ordering::SeqCst);
    assert_eq!(
        h.admin_put(
            "/projects/shop",
            json!({
                "revision": shop_cur["revision"],
                "name": "零售商城",
                "root": shop_cur["manifest"]["root"],
                "description": "   "
            }),
        )
        .await["ok"],
        true
    );
    wait_until(
        Duration::from_secs(5),
        Duration::from_millis(50),
        "tools/list_changed after clearing project description",
        || async { (notify_counter.load(Ordering::SeqCst) > before_proj_clear).then_some(()) },
    )
    .await;
    let shop_cleared: Value =
        serde_json::from_str(&fs::read_to_string(paths.project_file("shop")).unwrap()).unwrap();
    assert!(shop_cleared.get("description").is_none());
    assert!(!use_proj_desc(&auto_cli.peer().list_all_tools().await.unwrap()).contains("purpose:"));

    // Editing after upstream shutdown marks failed while preserving 2 cached tools and falling back to instructions summary
    up_shutdown.cancel();
    let _ = up_handle.await;
    let order_pre_off = h.admin_get("/upstreams/shop/order-api").await;
    let off_edit = h
        .admin_put(
            "/upstreams/shop/order-api",
            json!({
                "revision": order_pre_off["revision"],
                "definition": {
                    "title": "Order API Offline",
                    "description": "",
                    "transport": "http",
                    "url": format!("http://{up_addr}/mcp"),
                    "enabled": true
                }
            }),
        )
        .await;
    assert_eq!(off_edit["ok"], true);
    assert_eq!(off_edit["autoProbing"], true);

    let failed_detail = wait_until(
        Duration::from_secs(8),
        Duration::from_millis(80),
        "offline edit auto-probe to failed",
        || async {
            let d = h.admin_get("/upstreams/shop/order-api").await;
            (d["status"] == "failed").then_some(d)
        },
    )
    .await;
    assert_eq!(failed_detail["tools"].as_array().map(Vec::len), Some(2));
    assert!(
        use_proj_desc(&auto_cli.peer().list_all_tools().await.unwrap())
            .contains("服务端默认说明：查询历史订单与账单明细")
    );
    assert!(!stdio_flag.exists());

    let _ = auto_cli.close().await;
    h.shutdown().await;
}

#[tokio::test]
async fn project_expanded_remote_save_and_root_change_probe_all_bound_scopes() {
    let up_addr = start_dynamic_http_upstream(vec![make_tool("scan_repo", "Scan repo")]).await;
    let temp_dir = tempfile::tempdir().unwrap();
    let alpha_root = temp_dir.path().join("alpha-v1");
    let alpha_root_v2 = temp_dir.path().join("alpha-v2");
    let beta_root = temp_dir.path().join("beta-v1");
    for dir in [&alpha_root, &alpha_root_v2, &beta_root] {
        fs::create_dir_all(dir).unwrap();
    }

    let h = TestGatewayHarness::start_custom(
        temp_dir,
        AppConfig::generate_default(),
        GlobalManifest::default(),
        vec![
            ("alpha", project_manifest("Alpha", &alpha_root)),
            ("beta", project_manifest("Beta", &beta_root)),
        ],
        GatewayStartOptions {
            startup_probe: false,
            offline_recheck: false,
            ..Default::default()
        },
    )
    .await;

    // 1. Saving a project-expanded upstream bound to Selected(["alpha", "beta"]) probes BOTH scopes.
    let sel_res = h
        .admin_post(
            "/upstreams",
            Some(json!({
                "scope": "global",
                "name": "exp-sel",
                "definition": {
                    "transport": "http",
                    "url": format!("http://{up_addr}/mcp"),
                    "headers": { "x-project-root": "${projectRoot}" },
                    "share": "project",
                    "enabled": true,
                    "projectScope": { "mode": "selected", "projects": ["alpha", "beta"] }
                }
            })),
        )
        .await;
    assert_eq!(sel_res["ok"], true);
    assert_eq!(sel_res["autoProbing"], true);

    let snap = h.gw.state.current_snapshot();
    let sel_def = snap.global.data.upstreams.get("exp-sel").unwrap().clone();
    let sel_fp_alpha = sel_def.catalog_fingerprint(Some(&path_posix(&alpha_root)));
    let sel_fp_beta = sel_def.catalog_fingerprint(Some(&path_posix(&beta_root)));
    assert_ne!(sel_fp_alpha, sel_fp_beta);

    wait_until(
        Duration::from_secs(8),
        Duration::from_millis(80),
        "Selected project-expanded upstream auto-probes both alpha and beta",
        || async {
            let has_a =
                h.gw.state
                    .store
                    .get_catalog_cached("exp-sel", "alpha", &sel_fp_alpha)
                    .ok()
                    .flatten()
                    .is_some();
            let has_b =
                h.gw.state
                    .store
                    .get_catalog_cached("exp-sel", "beta", &sel_fp_beta)
                    .ok()
                    .flatten()
                    .is_some();
            (has_a && has_b).then_some(())
        },
    )
    .await;

    // 2. Saving a project-expanded upstream with mode=All auto-probes every registered project scope.
    let all_res = h
        .admin_post(
            "/upstreams",
            Some(json!({
                "scope": "global",
                "name": "exp-all",
                "definition": {
                    "transport": "http",
                    "url": format!("http://{up_addr}/mcp"),
                    "headers": { "x-project-root": "${projectRoot}" },
                    "share": "project",
                    "enabled": true,
                    "projectScope": { "mode": "all", "projects": [] }
                }
            })),
        )
        .await;
    assert_eq!(all_res["ok"], true);
    assert_eq!(all_res["autoProbing"], true);

    let snap = h.gw.state.current_snapshot();
    let all_def = snap.global.data.upstreams.get("exp-all").unwrap().clone();
    let all_fp_alpha = all_def.catalog_fingerprint(Some(&path_posix(&alpha_root)));
    let all_fp_beta = all_def.catalog_fingerprint(Some(&path_posix(&beta_root)));

    wait_until(
        Duration::from_secs(8),
        Duration::from_millis(80),
        "All-scoped project-expanded upstream auto-probes both alpha and beta",
        || async {
            let has_a =
                h.gw.state
                    .store
                    .get_catalog_cached("exp-all", "alpha", &all_fp_alpha)
                    .ok()
                    .flatten()
                    .is_some();
            let has_b =
                h.gw.state
                    .store
                    .get_catalog_cached("exp-all", "beta", &all_fp_beta)
                    .ok()
                    .flatten()
                    .is_some();
            (has_a && has_b).then_some(())
        },
    )
    .await;

    // 3. Updating project alpha's root re-probes the All-scoped project-expanded upstream.
    let alpha_cur = h.admin_get("/projects/alpha").await;
    let edit_alpha = h
        .admin_put(
            "/projects/alpha",
            json!({
                "revision": alpha_cur["revision"],
                "name": "Alpha",
                "root": path_posix(&alpha_root_v2)
            }),
        )
        .await;
    assert_eq!(edit_alpha["ok"], true);

    let all_fp_alpha_v2 = all_def.catalog_fingerprint(Some(&path_posix(&alpha_root_v2)));
    assert_ne!(all_fp_alpha, all_fp_alpha_v2);
    wait_until(
        Duration::from_secs(8),
        Duration::from_millis(80),
        "root change on alpha re-probes All-scoped project-expanded upstream",
        || async {
            h.gw.state
                .store
                .get_catalog_cached("exp-all", "alpha", &all_fp_alpha_v2)
                .ok()
                .flatten()
                .map(|_| ())
        },
    )
    .await;

    h.shutdown().await;
}
