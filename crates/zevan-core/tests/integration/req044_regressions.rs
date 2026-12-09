//! Regression tests for Wave 3C-BE fixes covering effective override catalog lookup,
//! unassigned managed/pooled cleanup, explicit vs omitted `projectScope` promotion,
//! and deterministic managed admin playground share scope.

use std::fs;

use reqwest::StatusCode;
use serde_json::json;
use zevan_core::{AppConfig, GatewayStartOptions, GlobalManifest, ShareScope, SleepPolicy};

use crate::harness::{
    TestGatewayHarness, call_tool_text, connect_agent, http_upstream, make_tool,
    managed_node_http_upstream, project_manifest, reserve_free_port, start_dynamic_http_upstream,
    stdio_upstream, with_selected, write_managed_node_http_script, write_stdio_mcp_script,
};

#[tokio::test]
async fn req044_overrides_honor_effective_runtime_scope_and_project_expanded_fallback() {
    let sel_addr = start_dynamic_http_upstream(vec![
        make_tool("alpha_read", "Read alpha record"),
        make_tool("alpha_write", "Write alpha record"),
    ])
    .await;

    let temp_dir = tempfile::tempdir().unwrap();
    let alpha_root = temp_dir.path().join("alpha");
    fs::create_dir_all(&alpha_root).unwrap();

    let stdio_script = temp_dir.path().join("exp_override_stdio.mjs");
    write_stdio_mcp_script(
        &stdio_script,
        "",
        "exp-stdio",
        None,
        r#"[{ name: 'exp_ping', description: 'Ping expanded', inputSchema: { type: 'object' } }, { name: 'exp_pong', description: 'Pong expanded', inputSchema: { type: 'object' } }]"#,
        r#"process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: 'ok' }], isError: false } }) + '\n');"#,
    );

    let mut exp_def = stdio_upstream(&stdio_script, ShareScope::Project);
    exp_def.cwd = Some("${projectRoot}".into());
    exp_def = with_selected(exp_def, &["alpha"]);

    let mut global = GlobalManifest::default();
    global.upstreams.insert(
        "sel-svc".into(),
        with_selected(
            http_upstream(format!("http://{sel_addr}/mcp"), ShareScope::Global),
            &["alpha"],
        ),
    );
    global.upstreams.insert("exp-svc".into(), exp_def);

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

    // Non-expanded `selected` service caches under `"global"`, expanded service under `"alpha"`.
    h.assert_probe_ok("global", "sel-svc").await;
    h.assert_probe_ok("alpha", "exp-svc").await;

    // 1. Aliasing `alpha_read` to existing tool `alpha_write` via project route must conflict (409).
    let (st_conflict, _) = h
        .admin_json(
            reqwest::Method::PUT,
            "/upstreams/alpha/sel-svc/tools/alpha_read/overrides",
            Some(json!({
                "scopeType": "default",
                "aliasSuffix": "alpha_write"
            })),
        )
        .await;
    assert_eq!(
        st_conflict,
        StatusCode::CONFLICT,
        "selected service accessed via project scope must load global catalog for conflict check"
    );

    // 2. Save a valid override and an orphaned override, then clean orphans via project route.
    let (st_valid, _) = h
        .admin_json(
            reqwest::Method::PUT,
            "/upstreams/alpha/sel-svc/tools/alpha_read/overrides",
            Some(json!({
                "scopeType": "default",
                "aliasSuffix": "read_clean"
            })),
        )
        .await;
    assert_eq!(st_valid, StatusCode::OK);

    let (st_orphan, _) = h
        .admin_json(
            reqwest::Method::PUT,
            "/upstreams/alpha/sel-svc/tools/deleted_ghost_tool/overrides",
            Some(json!({
                "scopeType": "default",
                "aliasSuffix": "ghost_alias"
            })),
        )
        .await;
    assert_eq!(st_orphan, StatusCode::OK);

    let (st_clean, clean_body) = h
        .admin_json(
            reqwest::Method::DELETE,
            "/upstreams/alpha/sel-svc/overrides/orphaned",
            None,
        )
        .await;
    assert_eq!(st_clean, StatusCode::OK);
    assert_eq!(clean_body["removed"], 1);

    let listed = h.admin_get("/upstreams/alpha/sel-svc/overrides").await;
    let items = listed["items"].as_array().unwrap();
    assert_eq!(items.len(), 1);
    assert_eq!(items[0]["originalToolName"], "alpha_read");

    // 3. Global route on project-expanded service falls back to bound project catalog for conflicts.
    let (st_exp_conflict, _) = h
        .admin_json(
            reqwest::Method::PUT,
            "/upstreams/global/exp-svc/tools/exp_ping/overrides",
            Some(json!({
                "scopeType": "default",
                "aliasSuffix": "exp_pong"
            })),
        )
        .await;
    assert_eq!(
        st_exp_conflict,
        StatusCode::CONFLICT,
        "global route on project-expanded service must fall back to bound project catalog"
    );

    // Also verify `list_upstreams` with clientId (direct catalog path) resolves expanded tools.
    let list_direct = h.admin_get("/upstreams?clientId=claude-code").await;
    let exp_item = list_direct["items"]
        .as_array()
        .unwrap()
        .iter()
        .find(|item| item["name"] == "exp-svc")
        .unwrap();
    assert_eq!(exp_item["totalTools"], 2);

    h.shutdown().await;
}

#[tokio::test]
async fn req044_unassigned_transition_stops_managed_and_excludes_overview_failures() {
    let temp_dir = tempfile::tempdir().unwrap();
    let alpha_root = temp_dir.path().join("alpha");
    fs::create_dir_all(&alpha_root).unwrap();

    let managed_script = temp_dir.path().join("unassign_managed.mjs");
    write_managed_node_http_script(&managed_script);
    let managed_port = reserve_free_port().await;

    let mut global = GlobalManifest::default();
    global.upstreams.insert(
        "mng-sel".into(),
        with_selected(
            managed_node_http_upstream(managed_port, &managed_script, SleepPolicy::OnDemand, false),
            &["alpha"],
        ),
    );
    global.upstreams.insert(
        "dead-unassigned".into(),
        with_selected(
            http_upstream("http://127.0.0.1:1/mcp", ShareScope::Global),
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

    // Start the managed service by calling a tool via alpha.
    h.assert_probe_ok("global", "mng-sel").await;
    let mut cli = connect_agent(&h.gateway_url(Some("alpha")), &h.entry_token, "claude-code")
        .await
        .unwrap();
    let ping = call_tool_text(cli.peer(), "mng-sel__managed_ping", None).await;
    assert!(ping.contains("starts=1"));
    let _ = cli.close().await;

    let before = h.admin_get("/upstreams/global/mng-sel").await;
    assert_eq!(before["status"], "running");

    // Trigger a real probe failure on `dead-unassigned` while still bound to `alpha`.
    let (st_probe_fail, _) = h
        .admin_json(
            reqwest::Method::POST,
            "/upstreams/test",
            Some(json!({ "scope": "global", "name": "dead-unassigned" })),
        )
        .await;
    assert_eq!(st_probe_fail, StatusCode::OK);
    let overview_before = h.admin_get("/overview").await;
    let failed_before = overview_before["pending"]["failedInstances"]
        .as_array()
        .unwrap();
    assert!(
        failed_before
            .iter()
            .any(|item| item["name"] == "dead-unassigned"),
        "expected dead-unassigned failure before unbinding: {failed_before:?}"
    );

    // Unbind both services from `alpha` -> transition to `unassigned`, stopping managed runtime.
    let (st_unbind, body_unbind) = h
        .admin_json(
            reqwest::Method::PUT,
            "/projects/alpha/services",
            Some(json!({ "serviceNames": [] })),
        )
        .await;
    assert_eq!(st_unbind, StatusCode::OK);
    let transitioned: Vec<&str> = body_unbind["transitionedToUnassigned"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|v| v.as_str())
        .collect();
    assert!(transitioned.contains(&"mng-sel"));
    assert!(transitioned.contains(&"dead-unassigned"));

    let after = h.admin_get("/upstreams/global/mng-sel").await;
    assert_eq!(after["projectScope"]["mode"], "unassigned");
    assert_ne!(after["status"], "running");
    assert!(after["instances"].as_array().unwrap().is_empty());

    // Overview pending.failedInstances must exclude the unassigned service's failure.
    let overview = h.admin_get("/overview").await;
    let failed = overview["pending"]["failedInstances"].as_array().unwrap();
    assert!(
        !failed.iter().any(|item| item["name"] == "dead-unassigned"),
        "unassigned service failures must be excluded from overview pending.failedInstances"
    );

    h.shutdown().await;
}

#[tokio::test]
async fn req044_put_project_upstream_distinguishes_omitted_vs_explicit_all_scope() {
    let addr = start_dynamic_http_upstream(vec![make_tool("ping", "Ping")]).await;
    let temp_dir = tempfile::tempdir().unwrap();
    let alpha_root = temp_dir.path().join("alpha");
    fs::create_dir_all(&alpha_root).unwrap();

    let mut global = GlobalManifest::default();
    global.upstreams.insert(
        "promo-svc".into(),
        with_selected(
            http_upstream(format!("http://{addr}/mcp"), ShareScope::Global),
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

    // 1. Omitting `projectScope` on PUT /upstreams/alpha/promo-svc preserves `selected(["alpha"])`.
    let (st_omit, _) = h
        .admin_json(
            reqwest::Method::PUT,
            "/upstreams/alpha/promo-svc",
            Some(json!({
                "definition": {
                    "transport": "http",
                    "url": format!("http://{addr}/mcp"),
                    "enabled": true
                }
            })),
        )
        .await;
    assert_eq!(st_omit, StatusCode::OK);
    let after_omit = h.admin_get("/upstreams/global/promo-svc").await;
    assert_eq!(after_omit["projectScope"]["mode"], "selected");
    assert_eq!(after_omit["projectScope"]["projects"], json!(["alpha"]));

    // 2. Explicit `projectScope: { mode: "all", projects: [] }` promotes service to `all`.
    let (st_all, _) = h
        .admin_json(
            reqwest::Method::PUT,
            "/upstreams/alpha/promo-svc",
            Some(json!({
                "definition": {
                    "transport": "http",
                    "url": format!("http://{addr}/mcp"),
                    "enabled": true,
                    "projectScope": { "mode": "all", "projects": [] }
                }
            })),
        )
        .await;
    assert_eq!(st_all, StatusCode::OK);
    let after_all = h.admin_get("/upstreams/global/promo-svc").await;
    assert_eq!(after_all["projectScope"]["mode"], "all");
    assert_eq!(after_all["projectScope"]["projects"], json!([]));

    h.shutdown().await;
}

#[tokio::test]
async fn req044_managed_admin_playground_uses_global_share_scope() {
    let temp_dir = tempfile::tempdir().unwrap();
    let alpha_root = temp_dir.path().join("alpha");
    let beta_root = temp_dir.path().join("beta");
    fs::create_dir_all(&alpha_root).unwrap();
    fs::create_dir_all(&beta_root).unwrap();

    let managed_script = temp_dir.path().join("playground_managed.mjs");
    write_managed_node_http_script(&managed_script);
    let managed_port = reserve_free_port().await;

    let mut managed_def =
        managed_node_http_upstream(managed_port, &managed_script, SleepPolicy::OnDemand, false);
    managed_def.share = Some(ShareScope::Project);
    managed_def = with_selected(managed_def, &["alpha", "beta"]);

    let mut global = GlobalManifest::default();
    global.upstreams.insert("pg-mng".into(), managed_def);

    let h = TestGatewayHarness::start_custom(
        temp_dir,
        AppConfig::generate_default(),
        global,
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

    let (st_a, res_a) = h
        .admin_json(
            reqwest::Method::POST,
            "/upstreams/alpha/pg-mng/tools/call",
            Some(json!({ "toolName": "managed_ping", "arguments": {} })),
        )
        .await;
    assert_eq!(st_a, StatusCode::OK);

    let (st_b, res_b) = h
        .admin_json(
            reqwest::Method::POST,
            "/upstreams/beta/pg-mng/tools/call",
            Some(json!({ "toolName": "managed_ping", "arguments": {} })),
        )
        .await;
    assert_eq!(st_b, StatusCode::OK);

    assert_eq!(res_a["ok"], true, "alpha playground failed: {res_a}");
    assert_eq!(res_b["ok"], true, "beta playground failed: {res_b}");
    let text_a = res_a["content"][0]["text"].as_str().unwrap();
    let text_b = res_b["content"][0]["text"].as_str().unwrap();
    assert_eq!(
        text_a, text_b,
        "admin playground calls to managed service across projects must share 1 global instance"
    );
    assert!(text_a.contains("starts=1"));
    assert_eq!(h.gw.state.upstream_pool.list_instances().len(), 1);

    h.shutdown().await;
}
