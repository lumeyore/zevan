//! Integration tests for cold-start probing, historical catalog cache protection, and re-probing on connection edits.

use std::{fs, sync::Arc, time::Duration};

use indexmap::IndexMap;
use rmcp::model::{Implementation, Tool};
use serde_json::{Value, json};
use zevan_core::{
    AppConfig, CatalogEntry, DataPaths, GatewayStartOptions, GlobalManifest, ShareScope,
    SleepPolicy, ToolFilterRules, ZevanStore, start_gateway, start_gateway_with_options,
};

use crate::harness::{
    TestGatewayHarness, connect_agent, find_upstream_status, http_upstream, list_tool_names,
    make_entry_token, make_tool, managed_node_http_upstream, path_posix, project_manifest,
    reserve_free_port, sse_upstream, start_gated_http_upstream, start_mock_http_upstream,
    start_mock_legacy_sse_upstream, stdio_upstream, wait_until, with_selected,
    write_managed_http_node_script, write_stdio_sentinel_script,
};

#[tokio::test]
async fn startup_http_probe_liveness_and_standby_catalog_protection() {
    let temp_dir = tempfile::tempdir().unwrap();
    let stdio_flag = temp_dir.path().join("stdio_spawned.flag");
    let stdio_script = temp_dir.path().join("sentinel_stdio_mcp.mjs");
    write_stdio_sentinel_script(&stdio_script, &stdio_flag);

    let live_http_addr = start_mock_http_upstream().await;
    let live_sse_addr = start_mock_legacy_sse_upstream().await;
    let dead_http_srv = start_gated_http_upstream(
        "mock-http",
        vec![
            make_tool("ping_global", "Global ping tool"),
            make_tool("hidden_secret", "Should be filtered by deny rule"),
        ],
        false,
    )
    .await;
    let dead_http_addr = dead_http_srv.addr;

    let data_dir = temp_dir.path().join("data");
    let paths = DataPaths::from_root(data_dir.clone());
    paths.ensure_dirs().unwrap();

    let admin_token = "zv_adm_probe_secret_123456";
    let entry_token = "zv_ent_probe_secret_654321";
    let mut cfg = AppConfig::generate_default();
    cfg.listen = "127.0.0.1:0".into();
    cfg.admin_token = admin_token.into();
    cfg.entry_tokens = vec![make_entry_token("default", entry_token, None, None, None)];
    fs::write(&paths.config_file, serde_json::to_vec_pretty(&cfg).unwrap()).unwrap();

    let mut live_http_def =
        http_upstream(format!("http://{live_http_addr}/mcp"), ShareScope::Global);
    live_http_def.title = Some("Live HTTP".into());
    let mut dead_http_def =
        http_upstream(format!("http://{dead_http_addr}/mcp"), ShareScope::Global);
    dead_http_def.title = Some("Dead IntelliJ HTTP".into());
    dead_http_def.tools = ToolFilterRules {
        allow: vec![],
        deny: vec!["hidden_secret".into()],
    };
    let mut disabled_http_def = http_upstream(
        format!("http://{dead_http_addr}/disabled"),
        ShareScope::Global,
    );
    disabled_http_def.title = Some("Disabled HTTP".into());
    disabled_http_def.enabled = false;

    let proj_root = temp_dir.path().join("probe-proj");
    fs::create_dir_all(&proj_root).unwrap();
    let proj_root_str = path_posix(&proj_root);
    let mut live_sse_def = sse_upstream(format!("http://{live_sse_addr}/sse"), ShareScope::Project);
    live_sse_def.title = Some("Project SSE".into());
    live_sse_def = with_selected(live_sse_def, &["proj-probe"]);
    let mut lazy_stdio_def = stdio_upstream(&stdio_script, ShareScope::Session);
    lazy_stdio_def.title = Some("Lazy STDIO".into());
    lazy_stdio_def.cwd = Some("${projectRoot}".into());
    lazy_stdio_def = with_selected(lazy_stdio_def, &["proj-probe"]);

    let global_manifest = GlobalManifest {
        upstreams: IndexMap::from([
            ("live-http".into(), live_http_def.clone()),
            ("dead-http".into(), dead_http_def.clone()),
            ("disabled-http".into(), disabled_http_def),
            ("live-sse".into(), live_sse_def.clone()),
            ("lazy-stdio".into(), lazy_stdio_def.clone()),
        ]),
        ..GlobalManifest::default()
    };
    fs::write(
        &paths.global_file,
        serde_json::to_vec_pretty(&global_manifest).unwrap(),
    )
    .unwrap();

    let proj_manifest = project_manifest("Probe Project", &proj_root);
    fs::write(
        paths.project_file("proj-probe"),
        serde_json::to_vec_pretty(&proj_manifest).unwrap(),
    )
    .unwrap();

    // Seed historical catalog cache to simulate pre-restart catalog and filter state
    {
        let store = ZevanStore::open(&paths.db_file).unwrap();
        let schema = Arc::new(serde_json::Map::from_iter([(
            "type".to_string(),
            json!("object"),
        )]));
        let cached_http_tools = vec![
            Tool::new("ping_global", "Cached ping tool", schema.clone()),
            Tool::new("hidden_secret", "Cached denied tool", schema.clone()),
        ];
        for (fp, up, proj, srv, instr, tools) in [
            (
                live_http_def.catalog_fingerprint(None),
                "live-http",
                "",
                "mock-http",
                Some("Cached live http"),
                cached_http_tools.clone(),
            ),
            (
                dead_http_def.catalog_fingerprint(None),
                "dead-http",
                "",
                "intellij",
                Some("Cached dead http"),
                cached_http_tools,
            ),
            (
                live_sse_def.catalog_fingerprint(None),
                "live-sse",
                "",
                "mock-sse",
                None,
                vec![Tool::new("open_file", "Open file", schema.clone())],
            ),
            (
                lazy_stdio_def.catalog_fingerprint(Some(&proj_root_str)),
                "lazy-stdio",
                "proj-probe",
                "sentinel-stdio",
                None,
                vec![Tool::new("lazy_echo", "Lazy stdio tool", schema)],
            ),
        ] {
            store
                .upsert_catalog(&CatalogEntry {
                    fingerprint: fp,
                    upstream: up.into(),
                    project: proj.into(),
                    fetched_at: 1_700_000_000,
                    server_info: Some(Implementation::new(srv, "1.0.0")),
                    instructions: instr.map(Into::into),
                    tools,
                })
                .unwrap();
        }
    }

    let http_client = reqwest::Client::new();
    let get_json = |base: &str, path: &str| {
        let cli = http_client.clone();
        let url = format!("{base}/api/v1{path}");
        async move {
            cli.get(url)
                .bearer_auth(admin_token)
                .send()
                .await
                .unwrap()
                .json::<Value>()
                .await
                .unwrap()
        }
    };
    let put_json = |base: &str, path: &str, body: Value| {
        let cli = http_client.clone();
        let url = format!("{base}/api/v1{path}");
        async move {
            cli.put(url)
                .bearer_auth(admin_token)
                .json(&body)
                .send()
                .await
                .unwrap()
                .json::<Value>()
                .await
                .unwrap()
        }
    };

    // Phase 1: cold start with startup probe disabled leaves cached items in standby without spawning STDIO
    let gw_cold = start_gateway_with_options(
        Some(data_dir.clone()),
        GatewayStartOptions {
            startup_probe: false,
            ..Default::default()
        },
    )
    .await
    .expect("start cold gateway");
    let cold_list = get_json(&format!("http://{}", gw_cold.listen_addr), "/upstreams").await;
    for (scope, name, expected) in [
        ("global", "live-http", "standby"),
        ("global", "dead-http", "standby"),
        ("global", "disabled-http", "disabled"),
        ("global", "live-sse", "standby"),
        ("global", "lazy-stdio", "standby"),
    ] {
        assert_eq!(find_upstream_status(&cold_list, scope, name), expected);
    }
    assert!(!stdio_flag.exists());
    gw_cold.shutdown().await;

    // Phase 2: default startup probes global HTTP upstreams asynchronously while project upstreams stay standby
    let gw = start_gateway(Some(data_dir)).await.expect("start gateway");
    let base = format!("http://{}", gw.listen_addr);
    let probed_list = wait_until(
        Duration::from_secs(12),
        Duration::from_millis(120),
        "startup async probe to settle",
        || async {
            let list = get_json(&base, "/upstreams").await;
            (find_upstream_status(&list, "global", "live-http") == "ready"
                && find_upstream_status(&list, "global", "dead-http") == "failed")
                .then_some(list)
        },
    )
    .await;
    assert_eq!(
        find_upstream_status(&probed_list, "global", "live-sse"),
        "standby"
    );

    // Connecting an explicit project session triggers on-demand project probing
    let proj_client = connect_agent(
        &format!("{base}/gateway?project=proj-probe"),
        entry_token,
        "codex",
    )
    .await
    .expect("connect explicit project session");
    let probed_list = wait_until(
        Duration::from_secs(12),
        Duration::from_millis(120),
        "on-demand project probe for live-sse",
        || async {
            let list = get_json(&base, "/upstreams").await;
            (find_upstream_status(&list, "global", "live-sse") == "ready").then_some(list)
        },
    )
    .await;
    assert_eq!(
        get_json(&base, "/overview").await["activeProjectIds"],
        json!(["proj-probe"])
    );
    let _ = proj_client.cancel().await;

    assert_eq!(
        find_upstream_status(&probed_list, "global", "lazy-stdio"),
        "standby"
    );
    assert_eq!(
        find_upstream_status(&probed_list, "global", "disabled-http"),
        "disabled"
    );
    assert!(!stdio_flag.exists());

    let health: Value = http_client
        .get(format!("{base}/health"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(health["runningInstances"], 0);

    // Unreachable HTTP transitions to failed while preserving cached catalog, filter rules, and overview failure entry
    let dead_detail = get_json(&base, "/upstreams/global/dead-http").await;
    assert_eq!(dead_detail["status"], "failed");
    assert!(
        dead_detail["failure"]["message"]
            .as_str()
            .is_some_and(|m| !m.is_empty())
    );
    let dead_tools = dead_detail["tools"].as_array().unwrap();
    assert_eq!(dead_tools.len(), 2);
    assert_eq!(
        dead_tools
            .iter()
            .find(|t| t["originalName"] == "hidden_secret")
            .unwrap()["allowed"],
        false
    );

    let overview = get_json(&base, "/overview").await;
    let failed_entry = overview["pending"]["failedInstances"]
        .as_array()
        .unwrap()
        .iter()
        .find(|f| f["scope"] == "global" && f["name"] == "dead-http")
        .unwrap();
    assert_eq!(failed_entry["transport"], "http");
    assert!(
        !overview["pending"]["unprobedUpstreams"]
            .as_array()
            .unwrap()
            .iter()
            .any(|u| u["scope"] == "global" && u["name"] == "dead-http")
    );

    // Editing non-connection field title preserves liveness; editing headers clears liveness and auto-reprobes
    let live_detail = get_json(&base, "/upstreams/global/live-http").await;
    let mut title_def = live_detail["definition"].clone();
    title_def["title"] = json!("Live HTTP Renamed");
    assert_eq!(
        put_json(
            &base,
            "/upstreams/global/live-http",
            json!({ "revision": live_detail["revision"], "definition": title_def }),
        )
        .await["ok"],
        true
    );
    let after_title = get_json(&base, "/upstreams/global/live-http").await;
    assert_eq!(after_title["status"], "ready");

    let mut bad_hdr = after_title["definition"].clone();
    bad_hdr["headers"] = json!({ "X-Zevan-Test": "invalid\nvalue" });
    assert_eq!(
        put_json(
            &base,
            "/upstreams/global/live-http",
            json!({ "revision": after_title["revision"], "definition": bad_hdr }),
        )
        .await["ok"],
        true
    );
    let after_bad_hdr = get_json(&base, "/upstreams/global/live-http").await;
    assert_ne!(after_bad_hdr["status"], "ready");

    let mut valid_hdr = after_bad_hdr["definition"].clone();
    valid_hdr["headers"] = json!({ "X-Zevan-Test": "1" });
    let put_valid = put_json(
        &base,
        "/upstreams/global/live-http",
        json!({ "revision": after_bad_hdr["revision"], "definition": valid_hdr }),
    )
    .await;
    assert_eq!(put_valid["ok"], true);
    assert_eq!(put_valid["autoProbing"], true);
    wait_until(
        Duration::from_secs(8),
        Duration::from_millis(80),
        "live-http auto re-probe to ready",
        || async {
            (get_json(&base, "/upstreams/global/live-http").await["status"] == "ready")
                .then_some(())
        },
    )
    .await;

    // Bringing the gated mock online and manually testing restores ready while keeping denylist filters
    dead_http_srv.set_online(true);

    let retest_resp: Value = http_client
        .post(format!("{base}/api/v1/upstreams/test"))
        .bearer_auth(admin_token)
        .json(&json!({ "scope": "global", "name": "dead-http" }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(retest_resp["ok"], true);
    let recovered_detail = get_json(&base, "/upstreams/global/dead-http").await;
    assert_eq!(recovered_detail["status"], "ready");
    assert!(recovered_detail["failure"].is_null());
    assert_eq!(
        recovered_detail["tools"]
            .as_array()
            .unwrap()
            .iter()
            .find(|t| t["originalName"] == "hidden_secret")
            .unwrap()["allowed"],
        false
    );

    dead_http_srv.shutdown().await;
    gw.shutdown().await;
}

#[tokio::test]
async fn on_demand_managed_wake_respects_wait_budget_without_drop_cancelling_startup() {
    let script_dir = tempfile::tempdir().unwrap();
    let managed_script = script_dir.path().join("delayed_managed.mjs");
    write_managed_http_node_script(&managed_script);
    let delayed_def = |port: u16| {
        let mut def =
            managed_node_http_upstream(port, &managed_script, SleepPolicy::OnDemand, false);
        def.managed
            .as_mut()
            .unwrap()
            .env
            .insert("TEST_START_DELAY_MS".into(), "900".into());
        def
    };
    let (slow_port, cancel_port) = (reserve_free_port().await, reserve_free_port().await);
    let slow_def = delayed_def(slow_port);
    let slow_fp = slow_def.catalog_fingerprint(None);
    let cancel_def = delayed_def(cancel_port);
    let cancel_fp = cancel_def.catalog_fingerprint(None);

    let mut global = GlobalManifest::default();
    global.upstreams.insert("slow-mng".into(), slow_def);
    global.upstreams.insert("cancel-mng".into(), cancel_def);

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
        .set_on_demand_probe_timing(Duration::from_millis(250), Duration::from_secs(30));

    let mut cli = connect_agent(&h.gateway_url(None), &h.entry_token, "codex")
        .await
        .unwrap();
    assert!(
        !list_tool_names(cli.peer())
            .await
            .contains(&"slow-mng__managed_echo".to_string())
    );
    // Cancel cancel-mng's probe token mid-startup; ensure_running finishes cleanly without writing catalog.
    h.gw.state.cancel_upstream_probes("global", "cancel-mng");

    wait_until(
        Duration::from_secs(10),
        Duration::from_millis(100),
        "slow-mng completes startup and catalog while cancel-mng transitions cleanly to Running",
        || async {
            let mgr = h.gw.state.upstream_pool.managed_runtime();
            let has_slow_cat =
                h.gw.state
                    .store
                    .get_catalog_cached("slow-mng", "", &slow_fp)
                    .ok()
                    .flatten()
                    .is_some();
            (has_slow_cat
                && mgr.is_running("global", "slow-mng")
                && mgr.is_running("global", "cancel-mng"))
            .then_some(())
        },
    )
    .await;
    assert!(
        h.gw.state
            .store
            .get_catalog_cached("cancel-mng", "", &cancel_fp)
            .unwrap()
            .is_none(),
        "cancelled managed probe must obey probe_ct after ensure_running resolves"
    );
    assert!(
        list_tool_names(cli.peer())
            .await
            .contains(&"slow-mng__managed_echo".to_string())
    );

    let _ = cli.close().await;
    h.shutdown().await;
}
