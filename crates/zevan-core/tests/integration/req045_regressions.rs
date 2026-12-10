//! Regression tests for REQ-045 on-demand probing edge cases, collision-renamed catalog backfill,
//! `Manual` managed policy safety, slow-probe background completion, and compact meta-tool footprint.

use std::{fs, path::Path, sync::atomic::Ordering, time::Duration};

use rmcp::model::Tool;
use zevan_core::{
    AppConfig, CatalogEntry, DataPaths, GatewayEvent, GatewayStartOptions, GlobalManifest,
    ProjectScope, ShareScope, SleepPolicy, ZevanStore, start_gateway_with_options,
};

use crate::harness::{
    TestGatewayHarness, call_tool_result, connect_agent, connect_recording_agent, http_upstream,
    list_tool_names, make_tool, managed_node_http_upstream, path_posix, project_manifest,
    reserve_free_port, start_dynamic_http_upstream, start_gated_http_upstream,
    start_hanging_http_upstream, stdio_upstream, wait_until, with_selected,
    write_managed_http_node_script, write_stdio_mcp_script, write_stdio_sentinel_script,
};

fn make_tool_set(prefix: &str, count: usize) -> Vec<Tool> {
    (0..count)
        .map(|idx| {
            make_tool(
                &format!("{prefix}_{idx:02}"),
                &format!("Run {prefix} {idx:02}."),
            )
        })
        .collect()
}

fn write_delayed_stdio_script(path: &Path, delay_ms: u64, tool_name: &str) {
    let preamble = format!("await new Promise((resolve) => setTimeout(resolve, {delay_ms}));\n");
    let tools_js = format!(
        r#"[{{ name: '{tool_name}', description: 'Delayed STDIO tool', inputSchema: {{ type: 'object' }} }}]"#
    );
    let call_js = format!(
        r#"process.stdout.write(JSON.stringify({{ jsonrpc: '2.0', id: msg.id, result: {{ content: [{{ type: 'text', text: 'called:{tool_name}' }}], isError: false }} }}) + '\n');"#
    );
    write_stdio_mcp_script(path, &preamble, "delayed-stdio", None, &tools_js, &call_js);
}

#[tokio::test]
async fn req045_backfill_handles_collision_renamed_and_preserves_existing_v2_rows() {
    let tmp = tempfile::tempdir().unwrap();
    let proj_id = "acme-agent-workspace";
    let acme_root = tmp.path().join(proj_id);
    fs::create_dir_all(&acme_root).unwrap();
    let data_dir = tmp.path().join("data");
    let paths = DataPaths::from_root(data_dir.clone());
    paths.ensure_dirs().unwrap();

    let mut cfg = AppConfig::generate_default();
    cfg.listen = "127.0.0.1:0".into();
    let mut global = GlobalManifest::default();

    // Case 1: Truncated base + truncated project slug (`ide-bridge` -> `ide-bridg-acme-a`).
    let mut trunc_def = http_upstream("http://127.0.0.1:10/mcp", ShareScope::Global);
    trunc_def.project_scope = ProjectScope::selected([proj_id]);
    let trunc_old_fp = trunc_def.catalog_fingerprint(Some(&path_posix(&acme_root)));
    let trunc_dst_fp = trunc_def.catalog_fingerprint(None);
    global
        .upstreams
        .insert("ide-bridg-acme-a".into(), trunc_def);

    // Case 2: Truncated base + `-2` attempt suffix (`ide-bridge` -> `ide-bri-acme-a-2`).
    let mut attempt2_def = http_upstream("http://127.0.0.1:12/mcp", ShareScope::Global);
    attempt2_def.project_scope = ProjectScope::selected([proj_id]);
    let attempt2_old_fp = attempt2_def.catalog_fingerprint(Some(&path_posix(&acme_root)));
    let attempt2_dst_fp = attempt2_def.catalog_fingerprint(None);
    global
        .upstreams
        .insert("ide-bri-acme-a-2".into(), attempt2_def);

    // Case 3: Secondary name fallback when legacy fingerprint drifted (`bridge` -> `bridge-acme-a-2`).
    let mut fallback_def = http_upstream("http://127.0.0.1:13/mcp", ShareScope::Global);
    fallback_def.project_scope = ProjectScope::selected([proj_id]);
    let fallback_dst_fp = fallback_def.catalog_fingerprint(None);
    global
        .upstreams
        .insert("bridge-acme-a-2".into(), fallback_def);

    // Case 4: Existing v2 row must never be overwritten by any legacy project row.
    let mut fresh_def = http_upstream("http://127.0.0.1:11/mcp", ShareScope::Global);
    fresh_def.project_scope = ProjectScope::selected([proj_id]);
    let fresh_dst_fp = fresh_def.catalog_fingerprint(None);
    global.upstreams.insert("already-fresh".into(), fresh_def);

    fs::write(&paths.config_file, serde_json::to_vec_pretty(&cfg).unwrap()).unwrap();
    fs::write(
        &paths.global_file,
        serde_json::to_vec_pretty(&global).unwrap(),
    )
    .unwrap();
    fs::write(
        paths.project_file(proj_id),
        serde_json::to_vec_pretty(&project_manifest("Acme Workspace", &acme_root)).unwrap(),
    )
    .unwrap();

    {
        let store = ZevanStore::open(&paths.db_file).unwrap();
        let rows = [
            (trunc_old_fp, "ide-bridge", proj_id, 250, "bridge_search"),
            (
                attempt2_old_fp,
                "ide-bridge",
                proj_id,
                260,
                "bridge_symbols",
            ),
            (
                "fp-drifted-legacy".into(),
                "bridge",
                proj_id,
                270,
                "bridge_fallback",
            ),
            (fresh_dst_fp.clone(), "already-fresh", "", 500, "v2_tool"),
            (
                "fp-stale-legacy".into(),
                "already-fresh",
                proj_id,
                999,
                "stale_tool",
            ),
        ];
        for (fp, up, proj, ts, tool) in rows {
            store
                .upsert_catalog(&CatalogEntry {
                    fingerprint: fp,
                    upstream: up.into(),
                    project: proj.into(),
                    fetched_at: ts,
                    server_info: None,
                    instructions: Some(format!("instr:{tool}")),
                    tools: vec![make_tool(tool, "Test tool")],
                })
                .unwrap();
        }
    }

    for _ in 0..2 {
        let gw = start_gateway_with_options(
            Some(data_dir.clone()),
            GatewayStartOptions {
                startup_probe: false,
                offline_recheck: false,
                ..Default::default()
            },
        )
        .await
        .unwrap();
        let trunc_entry = gw
            .state
            .store
            .get_catalog_cached("ide-bridg-acme-a", "", &trunc_dst_fp)
            .unwrap()
            .expect("truncated collision-renamed upstream must backfill by fingerprint");
        assert_eq!(trunc_entry.entry.tools[0].name.as_ref(), "bridge_search");
        assert_eq!(
            trunc_entry.entry.instructions.as_deref(),
            Some("instr:bridge_search")
        );
        let attempt2_entry = gw
            .state
            .store
            .get_catalog_cached("ide-bri-acme-a-2", "", &attempt2_dst_fp)
            .unwrap()
            .expect("-2 collision-renamed upstream must backfill by fingerprint");
        assert_eq!(
            attempt2_entry.entry.tools[0].name.as_ref(),
            "bridge_symbols"
        );
        let fallback_entry = gw
            .state
            .store
            .get_catalog_cached("bridge-acme-a-2", "", &fallback_dst_fp)
            .unwrap()
            .expect("drifted-fp -2 truncated pid_slug upstream must backfill via name fallback");
        assert_eq!(
            fallback_entry.entry.tools[0].name.as_ref(),
            "bridge_fallback"
        );
        let fresh_entry = gw
            .state
            .store
            .get_catalog_cached("already-fresh", "", &fresh_dst_fp)
            .unwrap()
            .expect("existing v2 row must remain intact");
        assert_eq!(fresh_entry.entry.tools[0].name.as_ref(), "v2_tool");
        gw.shutdown().await;
    }
}

#[tokio::test]
async fn req045_on_demand_skips_stopped_manual_managed_and_completes_slow_probe_in_background() {
    let script_dir = tempfile::tempdir().unwrap();
    let slow_script = script_dir.path().join("slow_stdio.mjs");
    let manual_script = script_dir.path().join("manual_managed.mjs");
    write_delayed_stdio_script(&slow_script, 2200, "slow_ping");
    write_managed_http_node_script(&manual_script);
    let fast_addr = start_dynamic_http_upstream(vec![make_tool("fast_ping", "Fast HTTP op")]).await;
    let manual_port = reserve_free_port().await;

    let mut global = GlobalManifest::default();
    global.upstreams.insert(
        "fast-http".into(),
        http_upstream(format!("http://{fast_addr}/mcp"), ShareScope::Global),
    );
    global.upstreams.insert(
        "slow-stdio".into(),
        stdio_upstream(&slow_script, ShareScope::Global),
    );
    global.upstreams.insert(
        "manual-svc".into(),
        managed_node_http_upstream(manual_port, &manual_script, SleepPolicy::Manual, false),
    );

    let h = TestGatewayHarness::start_custom(
        tempfile::tempdir().unwrap(),
        AppConfig::generate_default(),
        global,
        vec![],
        GatewayStartOptions {
            startup_probe: false,
            offline_recheck: false,
            reconcile_debounce: Some(Duration::ZERO),
            ..Default::default()
        },
    )
    .await;
    h.gw.state
        .set_on_demand_probe_timing(Duration::from_millis(900), Duration::from_secs(30));

    let mut events_rx = h.gw.state.subscribe_events();
    let (cli, list_changed_count) =
        connect_recording_agent(&h.gateway_url(None), &h.entry_token, "codex")
            .await
            .unwrap();

    // Fast upstream returns within wait_budget while slow upstream continues in background.
    let initial_tools = list_tool_names(cli.peer()).await;
    assert!(
        initial_tools.contains(&"fast-http__fast_ping".to_string()),
        "fast upstream should be present immediately: {initial_tools:?}"
    );
    assert!(
        !initial_tools.contains(&"slow-stdio__slow_ping".to_string()),
        "slow upstream exceeding wait budget should not stall initial response: {initial_tools:?}"
    );
    assert!(
        !h.gw
            .state
            .upstream_pool
            .managed_runtime()
            .is_running("global", "manual-svc"),
        "stopped Manual managed service must never be auto-started by on-demand probe"
    );

    // Wait for slow upstream background probe to finish, broadcast list_changed, and persist catalog.
    let after_slow = wait_until(
        Duration::from_secs(8),
        Duration::from_millis(80),
        "slow background probe completes and notifies list_changed",
        || async {
            let names = list_tool_names(cli.peer()).await;
            (names.contains(&"slow-stdio__slow_ping".to_string())
                && list_changed_count.load(Ordering::SeqCst) > 0)
                .then_some(names)
        },
    )
    .await;
    assert!(after_slow.contains(&"slow-stdio__slow_ping".to_string()));

    let mut saw_slow_status_event = false;
    while let Ok(ev) = events_rx.try_recv() {
        if matches!(
            ev,
            GatewayEvent::UpstreamStatusChanged { ref name, .. } if name == "slow-stdio"
        ) {
            saw_slow_status_event = true;
        }
    }
    assert!(
        saw_slow_status_event,
        "background slow probe must emit UpstreamStatusChanged SSE event"
    );

    let _ = cli.cancel().await;
    h.shutdown().await;
}

#[tokio::test]
async fn req045_on_demand_meta_tools_serialized_json_footprint_is_compact() {
    let g1_addr = start_dynamic_http_upstream(make_tool_set("docs_query", 15)).await;
    let g2_addr = start_dynamic_http_upstream(make_tool_set("repo_search", 14)).await;
    let p1_addr = start_dynamic_http_upstream(make_tool_set("db_exec", 4)).await;
    let p2_addr = start_dynamic_http_upstream(make_tool_set("design_view", 4)).await;
    let p3_addr = start_dynamic_http_upstream(make_tool_set("issue_track", 4)).await;

    let temp_dir = tempfile::tempdir().unwrap();
    let r1 = temp_dir.path().join("alpha");
    let r2 = temp_dir.path().join("beta");
    let r3 = temp_dir.path().join("gamma");
    for dir in [&r1, &r2, &r3] {
        fs::create_dir_all(dir).unwrap();
    }

    let mut global = GlobalManifest::default();
    global.upstreams.insert(
        "docs-hub".into(),
        http_upstream(format!("http://{g1_addr}/mcp"), ShareScope::Global),
    );
    global.upstreams.insert(
        "code-hub".into(),
        http_upstream(format!("http://{g2_addr}/mcp"), ShareScope::Global),
    );
    global.upstreams.insert(
        "alpha-db".into(),
        with_selected(
            http_upstream(format!("http://{p1_addr}/mcp"), ShareScope::Global),
            &["alpha"],
        ),
    );
    global.upstreams.insert(
        "beta-design".into(),
        with_selected(
            http_upstream(format!("http://{p2_addr}/mcp"), ShareScope::Global),
            &["beta"],
        ),
    );
    global.upstreams.insert(
        "gamma-issue".into(),
        with_selected(
            http_upstream(format!("http://{p3_addr}/mcp"), ShareScope::Global),
            &["gamma"],
        ),
    );

    let mut cfg = AppConfig::generate_default();
    cfg.on_demand_tool_discovery = true;
    let h = TestGatewayHarness::start_custom(
        temp_dir,
        cfg,
        global,
        vec![
            ("alpha", project_manifest("Alpha", &r1)),
            ("beta", project_manifest("Beta", &r2)),
            ("gamma", project_manifest("Gamma", &r3)),
        ],
        GatewayStartOptions {
            startup_probe: false,
            offline_recheck: false,
            ..Default::default()
        },
    )
    .await;
    for svc in [
        "docs-hub",
        "code-hub",
        "alpha-db",
        "beta-design",
        "gamma-issue",
    ] {
        h.assert_probe_ok("global", svc).await;
    }

    let mut cli = connect_agent(&h.gateway_url(None), &h.entry_token, "windsurf")
        .await
        .unwrap();
    let tools = cli.peer().list_all_tools().await.unwrap();
    let names: Vec<&str> = tools.iter().map(|t| t.name.as_ref()).collect();
    assert_eq!(
        names,
        vec![
            "zevan__use_project",
            "zevan__call_tool",
            "code-hub",
            "docs-hub",
        ]
    );
    let total_bytes: usize = tools
        .iter()
        .map(|tool| serde_json::to_vec(tool).unwrap().len())
        .sum();
    assert!(
        total_bytes <= 10_240,
        "per-server folded tools JSON footprint must stay compact (<= 10240 bytes), got {total_bytes}"
    );

    let _ = cli.close().await;
    h.shutdown().await;
}

#[tokio::test]
async fn req045_on_demand_probe_guards_stale_writes_caps_hung_upstream_and_reconciles_on_reload() {
    let script_dir = tempfile::tempdir().unwrap();
    let slow_script = script_dir.path().join("superseded_stdio.mjs");
    write_delayed_stdio_script(&slow_script, 1500, "stale_op");
    let fresh_addr = start_dynamic_http_upstream(vec![make_tool("fresh_op", "Fresh op")]).await;
    let (hung_addr, hung_ct) = start_hanging_http_upstream().await;
    let broken_srv = start_gated_http_upstream("broken-srv", vec![], false).await;

    let mut hung_def = http_upstream(format!("http://{hung_addr}/mcp"), ShareScope::Global);
    hung_def.startup_timeout_sec = Some(60);
    let slow_def = stdio_upstream(&slow_script, ShareScope::Global);
    let old_slow_fp = slow_def.catalog_fingerprint(None);

    let mut global = GlobalManifest::default();
    global.upstreams.insert("swap-svc".into(), slow_def);
    global.upstreams.insert("hung-http".into(), hung_def);
    global.upstreams.insert(
        "reload-fix".into(),
        http_upstream(
            format!("http://{}/mcp", broken_srv.addr),
            ShareScope::Global,
        ),
    );

    let h = TestGatewayHarness::start_custom(
        tempfile::tempdir().unwrap(),
        AppConfig::generate_default(),
        global.clone(),
        vec![],
        GatewayStartOptions {
            startup_probe: false,
            offline_recheck: false,
            ..Default::default()
        },
    )
    .await;
    h.gw.state
        .set_on_demand_probe_timing(Duration::from_millis(500), Duration::from_secs(30));

    let mut cli = connect_agent(&h.gateway_url(None), &h.entry_token, "codex")
        .await
        .unwrap();
    // Initial tools/list starts slow-svc and hung-http in background and puts reload-fix in 30s cooldown.
    let _ = list_tool_names(cli.peer()).await;

    // Supersede swap-svc and fix reload-fix directly in global.json, then reload from disk.
    let mut updated = global;
    updated.upstreams.insert(
        "swap-svc".into(),
        http_upstream(format!("http://{fresh_addr}/mcp"), ShareScope::Global),
    );
    updated.upstreams.insert(
        "reload-fix".into(),
        http_upstream(format!("http://{fresh_addr}/mcp"), ShareScope::Global),
    );
    fs::write(
        &h.gw.state.paths.global_file,
        serde_json::to_vec_pretty(&updated).unwrap(),
    )
    .unwrap();
    h.gw.state.reload_from_disk().await.unwrap();

    // Reload must clear reload-fix's 30s cooldown immediately and swap-svc must resolve to fresh_op.
    let after_reload = list_tool_names(cli.peer()).await;
    assert!(
        after_reload.contains(&"reload-fix__fresh_op".to_string()),
        "reload_from_disk must clear on-demand cooldown immediately: {after_reload:?}"
    );
    assert!(
        after_reload.contains(&"swap-svc__fresh_op".to_string()),
        "superseded swap-svc must expose fresh_op: {after_reload:?}"
    );
    tokio::time::sleep(Duration::from_millis(1600)).await;
    assert!(
        h.gw.state
            .store
            .get_catalog_cached("swap-svc", "", &old_slow_fp)
            .unwrap()
            .is_none(),
        "superseded in-flight probe must not write stale catalog"
    );

    // Hung mock upstream with startupTimeoutSec=60 must terminate within bounded ~5s cap and enter cooldown.
    wait_until(
        Duration::from_secs(8),
        Duration::from_millis(100),
        "hung-http bounded probe timeout cap",
        || async {
            (h.admin_get("/upstreams/global/hung-http").await["status"] == "failed").then_some(())
        },
    )
    .await;
    let started = std::time::Instant::now();
    let _ = list_tool_names(cli.peer()).await;
    assert!(
        started.elapsed() < Duration::from_secs(2),
        "timed-out hung-http must be in failure cooldown rather than re-stalling"
    );

    hung_ct.cancel();
    broken_srv.shutdown().await;
    let _ = cli.close().await;
    h.shutdown().await;
}

#[tokio::test]
async fn req045_unmounted_project_upstream_is_never_probed_on_auto_gateway() {
    let temp_dir = tempfile::tempdir().unwrap();
    let alpha_root = temp_dir.path().join("alpha");
    fs::create_dir_all(&alpha_root).unwrap();
    let stdio_flag = temp_dir.path().join("unmounted_stdio.flag");
    let stdio_script = temp_dir.path().join("unmounted_stdio.mjs");
    write_stdio_sentinel_script(&stdio_script, &stdio_flag);

    let glob_addr = start_dynamic_http_upstream(vec![make_tool("glob_op", "Global op")]).await;
    let alpha_srv = start_gated_http_upstream(
        "alpha-srv",
        vec![make_tool("alpha_op", "Alpha project op")],
        true,
    )
    .await;

    let mut cfg = AppConfig::generate_default();
    cfg.on_demand_tool_discovery = true;
    cfg.on_demand_tool_threshold = 0;

    let mut global = GlobalManifest::default();
    global.upstreams.insert(
        "glob-svc".into(),
        http_upstream(format!("http://{glob_addr}/mcp"), ShareScope::Global),
    );
    global.upstreams.insert(
        "alpha-svc".into(),
        with_selected(
            http_upstream(format!("http://{}/mcp", alpha_srv.addr), ShareScope::Global),
            &["alpha"],
        ),
    );
    global.upstreams.insert(
        "alpha-stdio".into(),
        with_selected(
            stdio_upstream(&stdio_script, ShareScope::Global),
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

    let mut cli = connect_agent(&h.gateway_url(None), &h.entry_token, "windsurf")
        .await
        .unwrap();
    // Populate global service catalog so on-demand folding (threshold=0) exposes proxy `glob-svc`.
    let listed = list_tool_names(cli.peer()).await;
    assert_eq!(
        listed,
        vec!["zevan__use_project", "zevan__call_tool", "glob-svc"]
    );
    let _ = call_tool_result(
        cli.peer(),
        "zevan__call_tool",
        Some(serde_json::json!({ "action": "schema", "tool": "alpha-svc__alpha_op" })),
    )
    .await;
    let _ = call_tool_result(
        cli.peer(),
        "zevan__call_tool",
        Some(serde_json::json!({ "tool": "alpha-svc__alpha_op" })),
    )
    .await;
    let _ = call_tool_result(
        cli.peer(),
        "zevan__call_tool",
        Some(serde_json::json!({ "tool": "alpha-stdio__op" })),
    )
    .await;

    assert_eq!(
        alpha_srv.hits.load(Ordering::SeqCst),
        0,
        "unmounted project HTTP upstream must not be probed"
    );
    assert!(
        !stdio_flag.exists(),
        "unmounted project STDIO upstream must not be spawned"
    );

    alpha_srv.shutdown().await;
    let _ = cli.close().await;
    h.shutdown().await;
}
