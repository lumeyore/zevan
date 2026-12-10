//! Integration tests for lossless v1->v2 SQLite catalog migration, startup backfill,
//! Agent on-demand auto-activation probing, singleflight dedupe, failure cooldown, and AlwaysOn catalog probing.

use std::{collections::BTreeMap, fs, path::Path, time::Duration};

use reqwest::StatusCode;
use serde_json::json;
use zevan_core::{
    AppConfig, CatalogEntry, DataPaths, GatewayStartOptions, GlobalManifest, ProjectScope,
    ShareScope, SleepPolicy, TransportKind, UpstreamDef, ZevanStore, start_gateway_with_options,
};

use crate::harness::{
    TestGatewayHarness, call_tool_text, connect_agent, find_upstream_status, http_upstream,
    list_tool_names, make_tool, managed_node_http_upstream, path_posix, project_manifest,
    reserve_free_port, start_dynamic_http_upstream, stdio_upstream, wait_until, with_selected,
    write_managed_http_node_script, write_stdio_mcp_script,
};

fn write_counter_stdio_script(path: &Path, delay_ms: u64, tool_name: &str) {
    let preamble = format!(
        r#"
const counterFile = process.env.PROBE_COUNTER_FILE;
if (counterFile) {{
  const prev = fs.existsSync(counterFile) ? Number(fs.readFileSync(counterFile, 'utf8') || '0') : 0;
  fs.writeFileSync(counterFile, String(prev + 1), 'utf8');
}}
const delayMs = {delay_ms};
if (delayMs > 0) {{
  const end = Date.now() + delayMs;
  while (Date.now() < end) {{}}
}}
"#
    );
    let tools_js = format!(
        r#"[{{ name: '{tool_name}', description: 'Counter STDIO tool', inputSchema: {{ type: 'object' }} }}]"#
    );
    let call_js = format!(
        r#"process.stdout.write(JSON.stringify({{ jsonrpc: '2.0', id: msg.id, result: {{ content: [{{ type: 'text', text: 'called:{tool_name}' }}], isError: false }} }}) + '\n');"#
    );
    write_stdio_mcp_script(path, &preamble, "counter-stdio", None, &tools_js, &call_js);
}

#[tokio::test]
async fn catalog_v1_to_v2_migration_and_idempotent_startup_backfill() {
    // Part A: v1 -> v2 live migration copies project-scoped catalog rows into unified global scope.
    let tmp_a = tempfile::tempdir().unwrap();
    let alpha_root = tmp_a.path().join("alpha");
    fs::create_dir_all(&alpha_root).unwrap();
    let data_dir_a = tmp_a.path().join("data");
    let paths_a = DataPaths::from_root(data_dir_a.clone());
    paths_a.ensure_dirs().unwrap();

    let legacy_def = http_upstream("http://127.0.0.1:9/mcp", ShareScope::Global);
    let old_fp = legacy_def.catalog_fingerprint(Some(&path_posix(&alpha_root)));
    let new_fp = legacy_def.catalog_fingerprint(None);
    assert_ne!(old_fp, new_fp);

    let mut cfg_v1 = serde_json::to_value(AppConfig::generate_default()).unwrap();
    cfg_v1["schemaVersion"] = json!(1);
    cfg_v1["listen"] = json!("127.0.0.1:0");
    fs::write(
        &paths_a.config_file,
        serde_json::to_vec_pretty(&cfg_v1).unwrap(),
    )
    .unwrap();
    fs::write(
        &paths_a.global_file,
        serde_json::to_vec_pretty(&json!({ "schemaVersion": 1, "upstreams": {} })).unwrap(),
    )
    .unwrap();
    fs::write(
        paths_a.project_file("alpha"),
        serde_json::to_vec_pretty(&json!({
            "schemaVersion": 1,
            "name": "Alpha",
            "root": path_posix(&alpha_root),
            "upstreams": {
                "legacy-svc": {
                    "transport": "http",
                    "url": "http://127.0.0.1:9/mcp",
                    "share": "global",
                    "startupTimeoutSec": 15
                }
            }
        }))
        .unwrap(),
    )
    .unwrap();

    {
        let store = ZevanStore::open(&paths_a.db_file).unwrap();
        store
            .upsert_catalog(&CatalogEntry {
                fingerprint: old_fp,
                upstream: "legacy-svc".into(),
                project: "alpha".into(),
                fetched_at: 1_700_000_000,
                server_info: None,
                instructions: Some("legacy instructions".into()),
                tools: vec![make_tool("migrated_op", "Preserved v1 tool")],
            })
            .unwrap();
    }

    let gw_a = start_gateway_with_options(
        Some(data_dir_a),
        GatewayStartOptions {
            startup_probe: false,
            offline_recheck: false,
            ..Default::default()
        },
    )
    .await
    .unwrap();
    let cached = gw_a
        .state
        .store
        .get_catalog_cached("legacy-svc", "", &new_fp)
        .unwrap()
        .expect("v1 -> v2 migration must preserve legacy-svc catalog under unified scope");
    assert_eq!(cached.entry.tools.len(), 1);
    assert_eq!(cached.entry.tools[0].name.as_ref(), "migrated_op");
    assert_eq!(
        cached.entry.instructions.as_deref(),
        Some("legacy instructions")
    );
    gw_a.shutdown().await;

    // Part B: Already-migrated v2 DB backfills newest non-empty legacy project row idempotently.
    let tmp_b = tempfile::tempdir().unwrap();
    let p1 = tmp_b.path().join("alpha");
    let p2 = tmp_b.path().join("beta");
    fs::create_dir_all(&p1).unwrap();
    fs::create_dir_all(&p2).unwrap();
    let data_dir_b = tmp_b.path().join("data");
    let paths_b = DataPaths::from_root(data_dir_b.clone());
    paths_b.ensure_dirs().unwrap();

    let mut cfg_b = AppConfig::generate_default();
    cfg_b.listen = "127.0.0.1:0".into();
    let mut global_b = GlobalManifest::default();
    let mut sel_def = http_upstream("http://127.0.0.1:9/mcp", ShareScope::Global);
    sel_def.project_scope = ProjectScope::selected(["alpha", "beta"]);
    let dst_fp = sel_def.catalog_fingerprint(None);
    global_b.upstreams.insert("selected-svc".into(), sel_def);

    fs::write(
        &paths_b.config_file,
        serde_json::to_vec_pretty(&cfg_b).unwrap(),
    )
    .unwrap();
    fs::write(
        &paths_b.global_file,
        serde_json::to_vec_pretty(&global_b).unwrap(),
    )
    .unwrap();
    fs::write(
        paths_b.project_file("alpha"),
        serde_json::to_vec_pretty(&project_manifest("Alpha", &p1)).unwrap(),
    )
    .unwrap();
    fs::write(
        paths_b.project_file("beta"),
        serde_json::to_vec_pretty(&project_manifest("Beta", &p2)).unwrap(),
    )
    .unwrap();

    {
        let store = ZevanStore::open(&paths_b.db_file).unwrap();
        // Older non-empty row in alpha
        store
            .upsert_catalog(&CatalogEntry {
                fingerprint: "fp-alpha".into(),
                upstream: "selected-svc".into(),
                project: "alpha".into(),
                fetched_at: 100,
                server_info: None,
                instructions: None,
                tools: vec![make_tool("older_tool", "Older")],
            })
            .unwrap();
        // Newer non-empty row in beta (should win)
        store
            .upsert_catalog(&CatalogEntry {
                fingerprint: "fp-beta".into(),
                upstream: "selected-svc".into(),
                project: "beta".into(),
                fetched_at: 200,
                server_info: None,
                instructions: Some("from beta".into()),
                tools: vec![make_tool("newest_tool", "Newest")],
            })
            .unwrap();
        // Even newer empty-tools row in alpha (must be skipped)
        store
            .upsert_catalog(&CatalogEntry {
                fingerprint: "fp-alpha-empty".into(),
                upstream: "selected-svc".into(),
                project: "alpha".into(),
                fetched_at: 300,
                server_info: None,
                instructions: None,
                tools: vec![],
            })
            .unwrap();
    }

    for _ in 0..2 {
        let gw_b = start_gateway_with_options(
            Some(data_dir_b.clone()),
            GatewayStartOptions {
                startup_probe: false,
                offline_recheck: false,
                ..Default::default()
            },
        )
        .await
        .unwrap();
        let entry = gw_b
            .state
            .store
            .get_catalog_cached("selected-svc", "", &dst_fp)
            .unwrap()
            .expect("startup backfill must populate unified catalog row");
        assert_eq!(entry.entry.tools.len(), 1);
        assert_eq!(entry.entry.tools[0].name.as_ref(), "newest_tool");
        assert_eq!(entry.entry.instructions.as_deref(), Some("from beta"));
        gw_b.shutdown().await;
    }
}

#[tokio::test]
async fn agent_on_demand_auto_probe_covers_all_mcp_entry_points_without_pinning_stdio() {
    let script_dir = tempfile::tempdir().unwrap();
    let stdio_script = script_dir.path().join("cold_stdio.mjs");
    write_counter_stdio_script(&stdio_script, 0, "cold_ping");

    let alpha_addr =
        start_dynamic_http_upstream(vec![make_tool("alpha_op", "Alpha project operation")]).await;
    let beta_tools: Vec<_> = (0..12)
        .map(|i| make_tool(&format!("beta_op_{i:02}"), "Beta workflow operation"))
        .collect();
    let beta_addr = start_dynamic_http_upstream(beta_tools).await;
    let gamma_addr =
        start_dynamic_http_upstream(vec![make_tool("gamma_op", "Gamma direct call")]).await;
    let direct_addr =
        start_dynamic_http_upstream(vec![make_tool("direct_op", "Direct global call")]).await;

    let temp_dir = tempfile::tempdir().unwrap();
    let alpha_root = temp_dir.path().join("alpha");
    let beta_root = temp_dir.path().join("beta");
    let gamma_root = temp_dir.path().join("gamma");
    for dir in [&alpha_root, &beta_root, &gamma_root] {
        fs::create_dir_all(dir).unwrap();
    }

    let mut global = GlobalManifest::default();
    global.upstreams.insert(
        "stdio-cold".into(),
        stdio_upstream(&stdio_script, ShareScope::Global),
    );
    global.upstreams.insert(
        "alpha-cold".into(),
        with_selected(
            http_upstream(format!("http://{alpha_addr}/mcp"), ShareScope::Global),
            &["alpha"],
        ),
    );
    global.upstreams.insert(
        "beta-cold".into(),
        with_selected(
            http_upstream(format!("http://{beta_addr}/mcp"), ShareScope::Global),
            &["beta"],
        ),
    );
    global.upstreams.insert(
        "gamma-cold".into(),
        with_selected(
            http_upstream(format!("http://{gamma_addr}/mcp"), ShareScope::Global),
            &["gamma"],
        ),
    );
    global.upstreams.insert(
        "direct-cold".into(),
        http_upstream(format!("http://{direct_addr}/mcp"), ShareScope::Global),
    );

    let h = TestGatewayHarness::start_custom(
        temp_dir,
        AppConfig::generate_default(),
        global,
        vec![
            ("alpha", project_manifest("Alpha", &alpha_root)),
            ("beta", project_manifest("Beta", &beta_root)),
            ("gamma", project_manifest("Gamma", &gamma_root)),
        ],
        GatewayStartOptions {
            startup_probe: false,
            offline_recheck: false,
            ..Default::default()
        },
    )
    .await;

    // 1. Direct `<server>__<tool>` call on a fresh session auto-probes `direct-cold` before tools/list.
    let mut direct_cli = connect_agent(&h.gateway_url(None), &h.entry_token, "codex")
        .await
        .unwrap();
    let direct_out =
        call_tool_text(direct_cli.peer(), "direct-cold__direct_op", Some(json!({}))).await;
    assert_eq!(direct_out, "called:direct_op");
    let _ = direct_cli.close().await;

    // 2. First `tools/list` auto-probes cold global STDIO upstream without pinning its process running.
    let mut cli = connect_agent(&h.gateway_url(None), &h.entry_token, "claude-code")
        .await
        .unwrap();
    let names = list_tool_names(cli.peer()).await;
    assert!(
        names.contains(&"stdio-cold__cold_ping".to_string()),
        "expected cold STDIO tool on first tools/list, got: {names:?}"
    );
    let running_names: Vec<String> =
        h.gw.state
            .upstream_pool
            .list_instances()
            .into_iter()
            .map(|it| it.upstream)
            .collect();
    assert!(
        !running_names.iter().any(|u| u == "stdio-cold"),
        "STDIO probe must close transient child rather than pinning it running: {running_names:?}"
    );

    // 3. `zevan__use_project` auto-probes cold project-selected upstream immediately.
    let use_txt = call_tool_text(
        cli.peer(),
        "zevan__use_project",
        Some(json!({ "project": "alpha" })),
    )
    .await;
    assert!(
        use_txt.contains("### alpha-cold") && use_txt.contains("- alpha_op(query?):"),
        "expected cold alpha tool in use_project summary: {use_txt}"
    );

    // 4. `zevan__call_tool` targeting a cold project upstream with `project` binding auto-probes and executes.
    let gamma_out = call_tool_text(
        cli.peer(),
        "zevan__call_tool",
        Some(json!({ "tool": "gamma-cold__gamma_op", "project": "gamma", "arguments": {} })),
    )
    .await;
    assert_eq!(gamma_out, "called:gamma_op");
    let _ = cli.close().await;

    // 5. Service proxy `schema` on an isolated cold project with >8 tools auto-probes and returns schemas.
    let mut beta_cli = connect_agent(
        &format!("{}/gateway?project=beta&tools=on-demand", h.base_url),
        &h.entry_token,
        "cursor",
    )
    .await
    .unwrap();
    let found = call_tool_text(
        beta_cli.peer(),
        "beta-cold",
        Some(json!({ "action": "schema", "tools": ["beta_op_05"] })),
    )
    .await;
    assert!(
        found.contains("beta-cold__beta_op_05"),
        "expected cold beta tool from proxy schema: {found}"
    );
    let _ = beta_cli.close().await;

    h.shutdown().await;
}

#[tokio::test]
async fn on_demand_probe_dedupes_concurrent_callers_and_applies_resettable_failure_cooldown() {
    let script_dir = tempfile::tempdir().unwrap();
    let ok_script = script_dir.path().join("slow_ok_stdio.mjs");
    let fix_script = script_dir.path().join("fixed_stdio.mjs");
    let counter_file = script_dir.path().join("probe_starts.count");
    write_counter_stdio_script(&ok_script, 250, "dedupe_ping");
    write_counter_stdio_script(&fix_script, 0, "recovered_ping");

    let mut dedupe_def = stdio_upstream(&ok_script, ShareScope::Global);
    dedupe_def.env = BTreeMap::from([("PROBE_COUNTER_FILE".into(), path_posix(&counter_file))]);

    let broken_def = UpstreamDef {
        transport: TransportKind::Stdio,
        command: Some("zevan_nonexistent_probe_binary_xyz".into()),
        args: vec![],
        startup_timeout_sec: Some(5),
        ..Default::default()
    };

    let mut global = GlobalManifest::default();
    global.upstreams.insert("dedupe-stdio".into(), dedupe_def);
    global.upstreams.insert("broken-stdio".into(), broken_def);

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
    h.gw.state
        .set_on_demand_probe_timing(Duration::from_secs(5), Duration::from_secs(30));

    let mut c1 = connect_agent(&h.gateway_url(None), &h.entry_token, "codex")
        .await
        .unwrap();
    let mut c2 = connect_agent(&h.gateway_url(None), &h.entry_token, "cursor")
        .await
        .unwrap();
    let mut c3 = connect_agent(&h.gateway_url(None), &h.entry_token, "claude-code")
        .await
        .unwrap();

    let (t1, t2, t3) = tokio::join!(
        list_tool_names(c1.peer()),
        list_tool_names(c2.peer()),
        list_tool_names(c3.peer()),
    );
    for names in [&t1, &t2, &t3] {
        assert!(
            names.contains(&"dedupe-stdio__dedupe_ping".to_string()),
            "concurrent caller must receive deduped probe result: {names:?}"
        );
    }
    let starts: usize = fs::read_to_string(&counter_file)
        .unwrap()
        .trim()
        .parse()
        .unwrap();
    assert_eq!(starts, 1, "singleflight must spawn only one probe");

    // Repeated call during cooldown does not re-probe broken-stdio and returns immediately.
    let started = std::time::Instant::now();
    let during_cooldown = list_tool_names(c1.peer()).await;
    assert!(!during_cooldown.contains(&"broken-stdio__recovered_ping".to_string()));
    assert!(started.elapsed() < Duration::from_secs(2));

    // Saving a fixed definition immediately clears cooldown so the next request probes and succeeds.
    let fixed_def = stdio_upstream(&fix_script, ShareScope::Global);
    let (st, body) = h
        .admin_json(
            reqwest::Method::PUT,
            "/upstreams/global/broken-stdio",
            Some(json!({ "definition": fixed_def })),
        )
        .await;
    assert_eq!(st, StatusCode::OK, "put fixed upstream failed: {body}");

    let after_fix = list_tool_names(c1.peer()).await;
    assert!(
        after_fix.contains(&"broken-stdio__recovered_ping".to_string()),
        "saving upstream must clear failure cooldown and allow immediate auto-probe: {after_fix:?}"
    );

    let _ = c1.close().await;
    let _ = c2.close().await;
    let _ = c3.close().await;
    h.shutdown().await;
}

#[tokio::test]
async fn always_on_managed_service_auto_probes_catalog_on_startup() {
    let script_dir = tempfile::tempdir().unwrap();
    let managed_script = script_dir.path().join("always_on_managed.mjs");
    write_managed_http_node_script(&managed_script);
    let port = reserve_free_port().await;

    let mut global = GlobalManifest::default();
    global.upstreams.insert(
        "always-on-svc".into(),
        managed_node_http_upstream(port, &managed_script, SleepPolicy::AlwaysOn, false),
    );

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

    let list = wait_until(
        Duration::from_secs(12),
        Duration::from_millis(120),
        "AlwaysOn managed service running with populated catalog",
        || async {
            let list = h.admin_get("/upstreams").await;
            let running = find_upstream_status(&list, "global", "always-on-svc") == "running";
            let tools = list["items"]
                .as_array()
                .and_then(|arr| arr.iter().find(|it| it["name"] == "always-on-svc"))
                .and_then(|it| it["totalTools"].as_u64())
                .unwrap_or(0);
            (running && tools > 0).then_some(list)
        },
    )
    .await;
    assert_eq!(
        find_upstream_status(&list, "global", "always-on-svc"),
        "running"
    );

    h.shutdown().await;
}
