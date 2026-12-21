//! Integration tests for REQ-044 single-track unified MCP storage, projectScope routing,
//! Tier 0/1 prefix protection, batch project-service bindings, and runtime sharing.

use std::{fs, sync::atomic::Ordering, time::Duration};

use reqwest::StatusCode;
use serde_json::json;
use zevan_core::{
    AppConfig, GatewayStartOptions, GlobalManifest, ProjectScope, ShareScope, SleepPolicy,
};

use crate::harness::{
    TestGatewayHarness, call_tool_text, connect_agent, http_upstream, list_tool_names,
    managed_node_http_upstream, path_posix, project_manifest, reserve_free_port,
    start_cancellable_counting_http, start_mock_http_upstream, stdio_upstream, with_selected,
    write_managed_node_http_script, write_stdio_mcp_script,
};

#[tokio::test]
async fn req044_single_track_routing_prefix_stability_and_per_project_disabled_tools() {
    let http_addr = start_mock_http_upstream().await;
    let (unassigned_addr, unassigned_hits, un_ct, un_handle) =
        start_cancellable_counting_http("unassigned-srv", "unassigned_op").await;

    let temp_dir = tempfile::tempdir().unwrap();
    let alpha_root = temp_dir.path().join("alpha");
    let beta_root = temp_dir.path().join("beta");
    fs::create_dir_all(&alpha_root).unwrap();
    fs::create_dir_all(&beta_root).unwrap();

    let mut global = GlobalManifest::default();
    global.upstreams.insert(
        "glob-svc".into(),
        http_upstream(format!("http://{http_addr}/mcp"), ShareScope::Global),
    );
    global.upstreams.insert(
        "shared-svc".into(),
        with_selected(
            http_upstream(format!("http://{http_addr}/mcp"), ShareScope::Global),
            &["alpha", "beta"],
        ),
    );
    global.upstreams.insert(
        "alpha-only".into(),
        with_selected(
            http_upstream(format!("http://{http_addr}/mcp"), ShareScope::Global),
            &["alpha"],
        ),
    );
    let mut unassigned_def =
        http_upstream(format!("http://{unassigned_addr}/mcp"), ShareScope::Global);
    unassigned_def.project_scope = ProjectScope::unassigned();
    global
        .upstreams
        .insert("unassigned-svc".into(), unassigned_def);

    let mut alpha_manifest = project_manifest("Alpha", &alpha_root);
    alpha_manifest.disabled_tools = vec!["shared-svc::hidden_secret".into()];
    let beta_manifest = project_manifest("Beta", &beta_root);

    let h = TestGatewayHarness::start_custom(
        temp_dir,
        AppConfig::generate_default(),
        global,
        vec![("alpha", alpha_manifest), ("beta", beta_manifest)],
        GatewayStartOptions {
            startup_probe: true,
            offline_recheck: false,
            ..Default::default()
        },
    )
    .await;

    // Wait briefly and verify Unassigned service was NEVER auto-probed on startup, while manual test works.
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert_eq!(unassigned_hits.load(Ordering::SeqCst), 0);
    h.assert_probe_ok("global", "unassigned-svc").await;
    assert!(unassigned_hits.load(Ordering::SeqCst) >= 1);

    for name in ["glob-svc", "shared-svc", "alpha-only"] {
        h.assert_probe_ok("global", name).await;
    }

    // 1. `/gateway` (no active project) exposes ONLY `All` services + meta-tools (never `Unassigned`).
    let mut auto_cli = connect_agent(&h.gateway_url(None), &h.entry_token, "claude-code")
        .await
        .unwrap();
    let tools_none = auto_cli.peer().list_all_tools().await.unwrap();
    let names_none: Vec<&str> = tools_none.iter().map(|t| t.name.as_ref()).collect();
    assert_eq!(
        names_none,
        vec![
            "zevan__use_project",
            "zevan__call_tool",
            "glob-svc__hidden_secret",
            "glob-svc__ping_global",
        ]
    );
    let tier0_none = serde_json::to_string(&tools_none[..4]).unwrap();

    // 2. Activating `alpha` appends Tier 1 services after byte-identical Tier 0 prefix and applies alpha disabledTools.
    let _ = call_tool_text(
        auto_cli.peer(),
        "zevan__use_project",
        Some(json!({ "project": "alpha" })),
    )
    .await;
    let tools_alpha = auto_cli.peer().list_all_tools().await.unwrap();
    assert_eq!(
        serde_json::to_string(&tools_alpha[..4]).unwrap(),
        tier0_none,
        "Tier 0 prefix must stay byte-for-byte identical after activating alpha"
    );
    let names_alpha: Vec<&str> = tools_alpha.iter().map(|t| t.name.as_ref()).collect();
    assert!(names_alpha.contains(&"shared-svc__ping_global"));
    assert!(!names_alpha.contains(&"shared-svc__hidden_secret"));
    assert!(names_alpha.contains(&"alpha-only__ping_global"));
    assert!(!names_alpha.iter().any(|n| n.starts_with("unassigned-svc")));

    // 3. Switching to `beta` keeps Tier 0 byte-identical and exposes `shared-svc__hidden_secret` independently.
    let _ = call_tool_text(
        auto_cli.peer(),
        "zevan__use_project",
        Some(json!({ "project": "beta" })),
    )
    .await;
    let tools_beta = auto_cli.peer().list_all_tools().await.unwrap();
    assert_eq!(
        serde_json::to_string(&tools_beta[..4]).unwrap(),
        tier0_none,
        "Tier 0 prefix must stay byte-for-byte identical after switching to beta"
    );
    let names_beta: Vec<&str> = tools_beta.iter().map(|t| t.name.as_ref()).collect();
    assert!(names_beta.contains(&"shared-svc__hidden_secret"));
    assert!(names_beta.contains(&"shared-svc__ping_global"));
    assert!(!names_beta.iter().any(|n| n.starts_with("alpha-only")));
    let _ = auto_cli.close().await;

    // 4. Isolated `/gateway?project=alpha` strictly omits `All`, `Unassigned`, and `zevan__use_project`.
    let mut iso_alpha = connect_agent(&h.gateway_url(Some("alpha")), &h.entry_token, "claude-code")
        .await
        .unwrap();
    let iso_names = list_tool_names(iso_alpha.peer()).await;
    assert!(!iso_names.contains(&"zevan__use_project".to_string()));
    assert!(!iso_names.iter().any(|n| n.starts_with("glob-svc")));
    assert!(!iso_names.iter().any(|n| n.starts_with("unassigned-svc")));
    assert!(!iso_names.contains(&"shared-svc__hidden_secret".to_string()));
    assert!(iso_names.contains(&"shared-svc__ping_global".to_string()));
    assert!(iso_names.contains(&"alpha-only__ping_global".to_string()));
    let _ = iso_alpha.close().await;

    // 5. Overview tokenSummary counts `shared-svc` once (no double-counting across alpha/beta) and excludes `Unassigned`.
    let ov = h.admin_get("/overview").await;
    let servers = ov["servers"].as_array().unwrap();
    assert!(!servers.iter().any(|s| s["rawName"] == "unassigned-svc"));
    let glob_tok = servers
        .iter()
        .find(|s| s["scopedId"] == "global/glob-svc")
        .unwrap()["estimatedTokens"]
        .as_u64()
        .unwrap();
    let shared_beta_tok = servers
        .iter()
        .find(|s| s["scopedId"] == "beta/shared-svc")
        .unwrap()["estimatedTokens"]
        .as_u64()
        .unwrap();
    let alpha_only_tok = servers
        .iter()
        .find(|s| s["scopedId"] == "alpha/alpha-only")
        .unwrap()["estimatedTokens"]
        .as_u64()
        .unwrap();
    assert_eq!(ov["tokenSummary"]["globalEnabledTokens"], glob_tok);
    assert_eq!(
        ov["tokenSummary"]["projectEnabledTokens"],
        shared_beta_tok + alpha_only_tok
    );

    un_ct.cancel();
    let _ = un_handle.await;
    h.shutdown().await;
}

#[tokio::test]
async fn req044_project_services_batch_rename_cascade_and_last_project_unassigned_invariant() {
    let http_addr = start_mock_http_upstream().await;
    let temp_dir = tempfile::tempdir().unwrap();
    let alpha_root = temp_dir.path().join("alpha");
    let beta_root = temp_dir.path().join("beta");
    fs::create_dir_all(&alpha_root).unwrap();
    fs::create_dir_all(&beta_root).unwrap();

    let mut global = GlobalManifest::default();
    global.upstreams.insert(
        "glob-svc".into(),
        http_upstream(format!("http://{http_addr}/mcp"), ShareScope::Global),
    );
    global.upstreams.insert(
        "shared-svc".into(),
        with_selected(
            http_upstream(format!("http://{http_addr}/mcp"), ShareScope::Global),
            &["alpha", "beta"],
        ),
    );
    global.upstreams.insert(
        "solo-svc".into(),
        with_selected(
            http_upstream(format!("http://{http_addr}/mcp"), ShareScope::Global),
            &["alpha"],
        ),
    );
    let mut spare = http_upstream(format!("http://{http_addr}/mcp"), ShareScope::Global);
    spare.project_scope = ProjectScope::unassigned();
    global.upstreams.insert("spare-svc".into(), spare);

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

    // 1. Batch bind `spare-svc` and unbind `solo-svc` via `PUT /projects/alpha/services`.
    let (st_batch, batch_res) = h
        .admin_json(
            reqwest::Method::PUT,
            "/projects/alpha/services",
            Some(json!({ "serviceNames": ["shared-svc", "spare-svc"] })),
        )
        .await;
    assert_eq!(st_batch, StatusCode::OK);
    assert_eq!(batch_res["added"], json!(["spare-svc"]));
    assert_eq!(batch_res["removed"], json!(["solo-svc"]));
    assert_eq!(batch_res["transitionedToUnassigned"], json!(["solo-svc"]));

    // Critical anti-regression invariant: removing last project transitions to `unassigned`, NEVER `all`.
    let solo_after = h.admin_get("/upstreams/global/solo-svc").await;
    assert_eq!(solo_after["projectScope"]["mode"], "unassigned");
    assert_eq!(solo_after["projectScope"]["projects"], json!([]));

    // Alias route `PUT /projects/beta/upstreams` also works and rejects binding an `all` service.
    let (st_bad_all, _) = h
        .admin_json(
            reqwest::Method::PUT,
            "/projects/beta/upstreams",
            Some(json!({ "serviceNames": ["glob-svc"] })),
        )
        .await;
    assert_eq!(st_bad_all, StatusCode::BAD_REQUEST);

    // 2. Rename `alpha` -> `alpha-v2` cascades into global.json `projectScope.projects`.
    let alpha_detail = h.admin_get("/projects/alpha").await;
    let (st_ren, _) = h
        .admin_json(
            reqwest::Method::PUT,
            "/projects/alpha",
            Some(json!({
                "newId": "alpha-v2",
                "name": "Alpha V2",
                "root": alpha_detail["manifest"]["root"],
                "revision": alpha_detail["revision"]
            })),
        )
        .await;
    assert_eq!(st_ren, StatusCode::OK);
    let shared_after_ren = h.admin_get("/upstreams/global/shared-svc").await;
    assert_eq!(
        shared_after_ren["projectScope"]["projects"],
        json!(["alpha-v2", "beta"])
    );
    let spare_after_ren = h.admin_get("/upstreams/global/spare-svc").await;
    assert_eq!(
        spare_after_ren["projectScope"]["projects"],
        json!(["alpha-v2"])
    );

    // 3. Delete `alpha-v2`: `shared-svc` keeps `["beta"]`, `spare-svc` transitions to `unassigned` (never `all`).
    let alpha_v2 = h.admin_get("/projects/alpha-v2").await;
    let rev = alpha_v2["revision"].as_str().unwrap();
    let (st_del, _) = h
        .admin_json(
            reqwest::Method::DELETE,
            &format!("/projects/alpha-v2?revision={rev}"),
            None,
        )
        .await;
    assert_eq!(st_del, StatusCode::OK);

    let shared_after_del = h.admin_get("/upstreams/global/shared-svc").await;
    assert_eq!(shared_after_del["projectScope"]["mode"], "selected");
    assert_eq!(
        shared_after_del["projectScope"]["projects"],
        json!(["beta"])
    );

    let spare_after_del = h.admin_get("/upstreams/global/spare-svc").await;
    assert_eq!(spare_after_del["projectScope"]["mode"], "unassigned");
    assert_eq!(spare_after_del["projectScope"]["projects"], json!([]));

    h.shutdown().await;
}

#[tokio::test]
async fn req044_managed_single_instance_sharing_and_project_expanded_stdio() {
    let temp_dir = tempfile::tempdir().unwrap();
    let alpha_root = temp_dir.path().join("alpha-ws");
    let beta_root = temp_dir.path().join("beta-ws");
    fs::create_dir_all(&alpha_root).unwrap();
    fs::create_dir_all(&beta_root).unwrap();

    let managed_script = temp_dir.path().join("shared_managed_http.mjs");
    write_managed_node_http_script(&managed_script);
    let stdio_script = temp_dir.path().join("cwd_stdio.mjs");
    write_stdio_mcp_script(
        &stdio_script,
        "",
        "cwd-stdio",
        None,
        r#"[{ name: 'get_cwd', description: 'Return process cwd', inputSchema: { type: 'object' } }]"#,
        r#"process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: process.cwd().replace(/\\/g, '/') }], isError: false } }) + '\n');"#,
    );

    let managed_port = reserve_free_port().await;
    let managed_def = with_selected(
        managed_node_http_upstream(managed_port, &managed_script, SleepPolicy::OnDemand, false),
        &["alpha", "beta"],
    );
    let mut stdio_def = stdio_upstream(&stdio_script, ShareScope::Project);
    stdio_def.cwd = Some("${projectRoot}".into());
    stdio_def = with_selected(stdio_def, &["alpha", "beta"]);

    let mut global = GlobalManifest::default();
    global.upstreams.insert("shared-mng".into(), managed_def);
    global.upstreams.insert("proj-stdio".into(), stdio_def);

    let alpha_canon = fs::canonicalize(&alpha_root).unwrap_or_else(|_| alpha_root.clone());
    let beta_canon = fs::canonicalize(&beta_root).unwrap_or_else(|_| beta_root.clone());
    let strip_win_verbatim = |p: &std::path::Path| -> String {
        let s = path_posix(p);
        s.strip_prefix("//?/UNC/")
            .map(|unc| format!("//{unc}"))
            .or_else(|| s.strip_prefix("//?/").map(String::from))
            .unwrap_or(s)
            .to_ascii_lowercase()
    };
    let expected_alpha = strip_win_verbatim(&alpha_canon);
    let expected_beta = strip_win_verbatim(&beta_canon);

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

    h.assert_probe_ok("global", "shared-mng").await;
    h.assert_probe_ok("alpha", "proj-stdio").await;
    h.assert_probe_ok("beta", "proj-stdio").await;

    let mut alpha_cli = connect_agent(&h.gateway_url(Some("alpha")), &h.entry_token, "claude-code")
        .await
        .unwrap();
    let mut beta_cli = connect_agent(&h.gateway_url(Some("beta")), &h.entry_token, "claude-code")
        .await
        .unwrap();

    // Managed HTTP shared across alpha and beta reuses a single process PID (starts=1).
    let mng_a = call_tool_text(alpha_cli.peer(), "shared-mng__managed_ping", None).await;
    let mng_b = call_tool_text(beta_cli.peer(), "shared-mng__managed_ping", None).await;
    assert_eq!(
        mng_a, mng_b,
        "managed service must share 1 process across projects"
    );
    assert!(mng_a.contains("starts=1"));

    // Unmanaged STDIO with `${projectRoot}` expands independently per active project.
    let cwd_a = call_tool_text(alpha_cli.peer(), "proj-stdio__get_cwd", None)
        .await
        .to_ascii_lowercase();
    let cwd_b = call_tool_text(beta_cli.peer(), "proj-stdio__get_cwd", None)
        .await
        .to_ascii_lowercase();
    assert_eq!(cwd_a, expected_alpha);
    assert_eq!(cwd_b, expected_beta);
    assert_ne!(cwd_a, cwd_b);

    let _ = alpha_cli.close().await;
    let _ = beta_cli.close().await;
    h.shutdown().await;
}
