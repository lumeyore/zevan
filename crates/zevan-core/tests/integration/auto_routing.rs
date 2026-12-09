//! Integration tests for auto-routing project index, meta-tool switching/fallback, and direct-call topology event order.

use std::{fs, time::Duration};

use serde_json::{Value, json};
use zevan_core::{GatewayEvent, GatewayStartOptions, GlobalManifest, ShareScope, ToolFilterRules};

use crate::harness::{
    TestGatewayHarness, call_tool_result, call_tool_text, connect_agent, http_upstream,
    list_tool_names, make_entry_token, path_posix, project_manifest, sse_upstream,
    start_mock_http_upstream, start_mock_legacy_sse_upstream, stdio_upstream, with_selected,
    write_stdio_mcp_script,
};

/// Asserts that the event stream broadcasts project connection before the corresponding upstream call start.
fn assert_connected_before_call_started(
    ev_rx: &mut tokio::sync::broadcast::Receiver<GatewayEvent>,
    expected_project: &str,
    expected_server: &str,
) {
    let mut events = Vec::new();
    while let Ok(ev) = ev_rx.try_recv() {
        events.push(ev);
    }
    let connected_idx = events.iter().position(|e| {
        matches!(
            e,
            GatewayEvent::SessionConnected {
                project_id: Some(pid),
                ..
            } if pid == expected_project
        )
    });
    assert!(
        connected_idx.is_some(),
        "must emit SessionConnected for target project"
    );
    let started_idx = events.iter().position(|e| {
        matches!(
            e,
            GatewayEvent::CallStarted {
                server_id,
                project_id: Some(pid),
                ..
            } if server_id == expected_server && pid == expected_project
        )
    });
    assert!(
        started_idx.is_some(),
        "must emit CallStarted for target server/project"
    );
    let (connected_idx, started_idx) = (connected_idx.unwrap(), started_idx.unwrap());
    assert!(
        connected_idx < started_idx,
        "SessionConnected({connected_idx}) must precede CallStarted({started_idx})"
    );
}

/// Verifies default `/gateway` auto-routing index, meta-tools, topology updates, and isolated project entry.
#[tokio::test]
async fn auto_mode_project_index_activation_fallback_and_topology_verification() {
    let temp_dir = tempfile::tempdir().unwrap();
    let stdio_script = temp_dir.path().join("mock_auto_stdio.mjs");
    write_stdio_mcp_script(
        &stdio_script,
        "",
        "mock-auto-stdio",
        Some(
            "# Design Kit\n设计稿标注与切图资源查询服务，支持按页面与图层检索设计参数。\n\n第二段补充细节。",
        ),
        r#"[
          { name: 'get_design', description: 'Fetch project design asset', inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] } },
          { name: 'list_pages', description: 'List design pages', inputSchema: { type: 'object' } },
          { name: 'disabled_tool', description: 'Disabled at project level', inputSchema: { type: 'object' } }
        ]"#,
        r#"const tool = msg.params?.name ?? ''; const id = msg.params?.arguments?.id ?? 'none';
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: `${tool}:${id}` }], isError: false } }) + '\n');"#,
    );

    let http_up_addr = start_mock_http_upstream().await;
    let sse_up_addr = start_mock_legacy_sse_upstream().await;

    let mut glob_def = http_upstream(format!("http://{http_up_addr}/mcp"), ShareScope::Global);
    glob_def.title = Some("Global HTTP".into());
    glob_def.tools = ToolFilterRules {
        allow: vec![],
        deny: vec!["hidden_*".into()],
    };
    let mut global = GlobalManifest::default();
    global.upstreams.insert("glob-http".into(), glob_def);

    let nova_root = temp_dir.path().join("nova-workspace");
    let alpha_root = temp_dir.path().join("alpha-workspace");
    fs::create_dir_all(&nova_root).unwrap();
    fs::create_dir_all(&alpha_root).unwrap();
    let expected_nova_root = path_posix(&nova_root);

    let mut design_def = stdio_upstream(&stdio_script, ShareScope::Session);
    design_def.title = Some("Design Kit".into());
    design_def.cwd = Some("${projectRoot}".into());
    let mut off_def = http_upstream(format!("http://{http_up_addr}/mcp"), ShareScope::Global);
    off_def.title = Some("Disabled Server".into());
    off_def.enabled = false;
    let sse_def = sse_upstream(format!("http://{sse_up_addr}/sse"), ShareScope::Project);
    global
        .upstreams
        .insert("design".into(), with_selected(design_def, &["NOVA"]));
    global
        .upstreams
        .insert("off-srv".into(), with_selected(off_def, &["NOVA"]));
    global
        .upstreams
        .insert("ij-sse".into(), with_selected(sse_def, &["alpha"]));
    let mut nova_manifest = project_manifest("NOVA", &nova_root);
    nova_manifest.disabled_tools = vec!["design::disabled_tool".into()];

    let alpha_manifest = project_manifest("Alpha App", &alpha_root);

    let mut cfg = zevan_core::AppConfig::generate_default();
    cfg.entry_tokens = vec![make_entry_token(
        "Qoder",
        "zv_ent_auto_qoder_654321",
        Some("qoder"),
        Some("qoder"),
        Some("#3226b5"),
    )];
    let h = TestGatewayHarness::start_custom(
        temp_dir,
        cfg,
        global,
        vec![("NOVA", nova_manifest), ("alpha", alpha_manifest)],
        GatewayStartOptions::default(),
    )
    .await;

    for (scope, name) in [
        ("global", "glob-http"),
        ("NOVA", "design"),
        ("alpha", "ij-sse"),
    ] {
        h.assert_probe_ok(scope, name).await;
    }

    // Strict isolation for explicit project entry
    let mut isolated = connect_agent(&h.gateway_url(Some("NOVA")), &h.entry_token, "qoder")
        .await
        .expect("connect explicit project");
    assert_eq!(
        list_tool_names(isolated.peer()).await,
        vec!["design__get_design", "design__list_pages"]
    );
    let _ = isolated.close().await;
    tokio::time::sleep(Duration::from_millis(100)).await;

    // Default entry auto-routing: verify enriched project index and routing rules
    let mut qoder = connect_agent(&h.gateway_url(None), &h.entry_token, "qoder")
        .await
        .expect("connect auto routing");
    let auto_instr = qoder
        .peer()
        .peer_info()
        .and_then(|i| i.instructions.clone())
        .unwrap_or_default();
    for needle in [
        "NOVA",
        expected_nova_root.as_str(),
        "design (Design Kit) (2 tools)",
        "设计稿标注与切图资源查询服务",
        "[sample tools: get_design, list_pages]",
        "[Conditional Required Trigger]",
        "[Pre-Workaround Check]",
        "[Avoid Unneeded Mounting]",
        "[Fallback & Cross-Project Execution]",
        "## glob-http",
    ] {
        assert!(
            auto_instr.contains(needle),
            "instructions missing {needle:?}: {auto_instr}"
        );
    }
    assert!(!auto_instr.contains("disabled_tool") && !auto_instr.contains("off-srv"));

    let initial_tools = qoder.peer().list_all_tools().await.unwrap();
    let initial_names: Vec<&str> = initial_tools.iter().map(|t| t.name.as_ref()).collect();
    for present in [
        "zevan__use_project",
        "zevan__call_tool",
        "glob-http__ping_global",
    ] {
        assert!(initial_names.contains(&present));
    }
    for absent in ["design__get_design", "ij-sse__open_file"] {
        assert!(!initial_names.contains(&absent));
    }

    let tool_desc = |name: &str| {
        initial_tools
            .iter()
            .find(|t| t.name == name)
            .and_then(|t| t.description.as_deref())
            .unwrap_or("")
    };
    let use_proj_desc = tool_desc("zevan__use_project");
    for needle in [
        "NOVA",
        expected_nova_root.as_str(),
        "design (Design Kit) (2 tools)",
        "[sample tools: get_design, list_pages]",
        "[Conditional Required Trigger]",
        "[Pre-Workaround Check]",
    ] {
        assert!(
            use_proj_desc.contains(needle),
            "use_project missing {needle:?}"
        );
    }
    let call_tool_desc = tool_desc("zevan__call_tool");
    assert!(call_tool_desc.contains("fallback") && call_tool_desc.contains("project"));

    // Overview exposes only global scope prior to project activation
    let ov_before = h.admin_get("/overview").await;
    let qoder_before = ov_before["activeClients"]
        .as_array()
        .unwrap()
        .iter()
        .find(|c| c["id"] == "qoder")
        .unwrap();
    assert_eq!(qoder_before["online"], true);
    let scopes_before: Vec<&str> = qoder_before["scopes"]
        .as_array()
        .unwrap()
        .iter()
        .map(|s| s["scope"].as_str().unwrap())
        .collect();
    assert_eq!(scopes_before, vec!["global"]);

    // Unknown project returns an error listing candidate projects
    let bad_use = call_tool_result(
        qoder.peer(),
        "zevan__use_project",
        Some(json!({ "project": "nonexistent" })),
    )
    .await;
    assert_eq!(bad_use.is_error, Some(true));
    let bad_text = bad_use.content[0].as_text().unwrap().text.as_str();
    assert!(bad_text.contains("NOVA") && bad_text.contains("alpha"));

    // Case-insensitive activation of project NOVA
    let use_nova = call_tool_result(
        qoder.peer(),
        "zevan__use_project",
        Some(json!({ "project": "nova" })),
    )
    .await;
    assert_ne!(use_nova.is_error, Some(true));
    let use_nova_text = use_nova.content[0].as_text().unwrap().text.as_str();
    for needle in [
        "NOVA",
        "design__get_design",
        "inputSchema",
        "zevan__call_tool",
    ] {
        assert!(use_nova_text.contains(needle));
    }
    assert!(!use_nova_text.contains("disabled_tool"));

    let after_names = list_tool_names(qoder.peer()).await;
    for present in [
        "zevan__use_project",
        "zevan__call_tool",
        "glob-http__ping_global",
        "design__get_design",
    ] {
        assert!(after_names.iter().any(|n| n == present));
    }
    for absent in ["design__disabled_tool", "glob-http__hidden_secret"] {
        assert!(!after_names.iter().any(|n| n == absent));
    }

    // Overview reflects both global and activated project scopes after activation
    let ov_after = h.admin_get("/overview").await;
    assert_eq!(
        ov_after["projects"]
            .as_array()
            .unwrap()
            .iter()
            .find(|p| p["id"] == "NOVA")
            .unwrap()["onlineSessions"],
        1
    );
    let qoder_after = ov_after["activeClients"]
        .as_array()
        .unwrap()
        .iter()
        .find(|c| c["id"] == "qoder")
        .unwrap();
    let scopes_after: Vec<(&str, &str)> = qoder_after["scopes"]
        .as_array()
        .unwrap()
        .iter()
        .map(|s| (s["scope"].as_str().unwrap(), s["label"].as_str().unwrap()))
        .collect();
    assert_eq!(scopes_after, vec![("global", "Global"), ("NOVA", "NOVA")]);
    let qoder_keys: Vec<&str> = qoder_after["accessibleServerKeys"]
        .as_array()
        .unwrap()
        .iter()
        .map(|v| v.as_str().unwrap())
        .collect();
    assert_eq!(qoder_keys, vec!["global/glob-http", "NOVA/design"]);

    // Invoke via meta-tool and verify disabled/denylisted tools are blocked
    let call_proj = call_tool_result(
        qoder.peer(),
        "zevan__call_tool",
        Some(json!({ "tool": "design__get_design", "arguments": { "id": "art-42" } })),
    )
    .await;
    assert_ne!(call_proj.is_error, Some(true));
    assert_eq!(
        call_proj.content[0].as_text().unwrap().text,
        "get_design:art-42"
    );

    for blocked_tool in ["design__disabled_tool", "glob-http__hidden_secret"] {
        let res = call_tool_result(
            qoder.peer(),
            "zevan__call_tool",
            Some(json!({ "tool": blocked_tool })),
        )
        .await;
        assert_eq!(res.is_error, Some(true), "{blocked_tool} must be blocked");
    }

    // Call audit log attributes the invocation to project NOVA
    let nova_calls = h.admin_get("/calls?project=NOVA").await;
    let items = nova_calls["items"].as_array().unwrap();
    assert_eq!(items.len(), 3);
    for (up, tool, st) in [
        ("design", "get_design", "ok"),
        ("design", "disabled_tool", "blocked"),
        ("zevan", "zevan__use_project", "ok"),
    ] {
        assert!(items.iter().any(|c| {
            c["project"] == "NOVA" && c["upstream"] == up && c["tool"] == tool && c["status"] == st
        }));
    }

    // Passing an empty project switches back to global scope in one step
    assert_eq!(
        call_tool_text(
            qoder.peer(),
            "zevan__call_tool",
            Some(json!({ "project": "", "tool": "glob-http__ping_global" })),
        )
        .await,
        "pong:ping_global"
    );
    assert!(
        !list_tool_names(qoder.peer())
            .await
            .iter()
            .any(|n| n == "design__get_design")
    );

    // Deleting the active bound project automatically falls back to global scope
    let _ = call_tool_result(
        qoder.peer(),
        "zevan__use_project",
        Some(json!({ "project": "NOVA" })),
    )
    .await;
    let (del_st, _) = h
        .admin_json(reqwest::Method::DELETE, "/projects/NOVA", None)
        .await;
    assert_eq!(del_st.as_u16(), 200);
    let fb_names = list_tool_names(qoder.peer()).await;
    for present in [
        "zevan__use_project",
        "zevan__call_tool",
        "glob-http__ping_global",
    ] {
        assert!(fb_names.iter().any(|n| n == present));
    }
    assert!(!fb_names.iter().any(|n| n == "design__get_design"));

    // Passing project=alpha switches scope and invokes the SSE tool
    assert_eq!(
        call_tool_text(
            qoder.peer(),
            "zevan__call_tool",
            Some(json!({ "tool": "open_file", "project": "alpha", "arguments": { "path": "README.md" } })),
        )
        .await,
        "opened:README.md"
    );
    let alpha_calls = h.admin_get("/calls?project=alpha").await;
    assert_eq!(alpha_calls["items"].as_array().unwrap().len(), 1);
    assert_eq!(alpha_calls["items"][0]["project"], "alpha");

    let _ = qoder.close().await;
    h.shutdown().await;
}

/// Verifies direct `zevan__call_tool` topology sync and event ordering across streams, inline, and stateful sessions.
#[tokio::test]
async fn auto_mode_direct_call_tool_syncs_stream_inline_session_overview_and_event_order() {
    let temp_dir = tempfile::tempdir().unwrap();
    let sqlkit_script = temp_dir.path().join("mock_sqlkit_mcp.mjs");
    write_stdio_mcp_script(
        &sqlkit_script,
        "",
        "sqlkit",
        None,
        r#"[{ name: 'sql_list_databases', description: 'List databases in NOVA', inputSchema: { type: 'object' } }]"#,
        r#"process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: 'databases:[nova_main]' }], isError: false } }) + '\n');"#,
    );

    let http_up_addr = start_mock_http_upstream().await;
    let mut mem_def = http_upstream(format!("http://{http_up_addr}/mcp"), ShareScope::Global);
    mem_def.title = Some("memory-mcp".into());
    let mut global = GlobalManifest::default();
    global.upstreams.insert("memory-mcp".into(), mem_def);

    let nova_root = temp_dir.path().join("nova-repo");
    fs::create_dir_all(&nova_root).unwrap();
    let mut sql_def = stdio_upstream(&sqlkit_script, ShareScope::Project);
    sql_def.title = Some("sqlkit".into());
    sql_def.cwd = Some("${projectRoot}".into());
    let mut aux_def = http_upstream(format!("http://{http_up_addr}/mcp"), ShareScope::Project);
    aux_def.title = Some("Unprobed Aux".into());
    global
        .upstreams
        .insert("sqlkit".into(), with_selected(sql_def, &["nova"]));
    global
        .upstreams
        .insert("unprobed-aux".into(), with_selected(aux_def, &["nova"]));
    let nova_manifest = project_manifest("NOVA", &nova_root);

    let mut cfg = zevan_core::AppConfig::generate_default();
    cfg.entry_tokens = vec![make_entry_token(
        "Qoder",
        "zv_ent_topo_qoder_b6c5",
        Some("qoder"),
        Some("qoder"),
        Some("#3226b5"),
    )];
    let h = TestGatewayHarness::start_custom(
        temp_dir,
        cfg,
        global,
        vec![("nova", nova_manifest)],
        GatewayStartOptions {
            startup_probe: false,
            ..Default::default()
        },
    )
    .await;

    for (scope, name) in [("global", "memory-mcp"), ("nova", "sqlkit")] {
        h.assert_probe_ok(scope, name).await;
    }

    let assert_overview = |ov: &Value, expected_online: u64| {
        assert_eq!(ov["onlineSessions"].as_u64(), Some(expected_online));
        let nova_proj = ov["projects"]
            .as_array()
            .unwrap()
            .iter()
            .find(|p| p["id"] == "nova")
            .unwrap();
        assert_eq!(nova_proj["onlineSessions"].as_u64(), Some(expected_online));

        let qoder = ov["activeClients"]
            .as_array()
            .unwrap()
            .iter()
            .find(|c| c["id"] == "qoder")
            .unwrap();
        assert_eq!(qoder["online"], true);
        let scopes: Vec<(&str, &str)> = qoder["scopes"]
            .as_array()
            .unwrap()
            .iter()
            .map(|s| (s["scope"].as_str().unwrap(), s["label"].as_str().unwrap()))
            .collect();
        assert_eq!(scopes, vec![("global", "Global"), ("nova", "NOVA")]);
        let keys: Vec<&str> = qoder["accessibleServerKeys"]
            .as_array()
            .unwrap()
            .iter()
            .map(|v| v.as_str().unwrap())
            .collect();
        assert_eq!(
            keys,
            vec!["global/memory-mcp", "nova/sqlkit", "nova/unprobed-aux"]
        );

        let servers = ov["servers"].as_array().unwrap();
        let sqlkit_srv = servers
            .iter()
            .find(|s| s["scopedId"] == "nova/sqlkit")
            .unwrap();
        assert_eq!(sqlkit_srv["projectName"], "NOVA");
        assert_eq!(sqlkit_srv["enabled"], true);
        let aux_srv = servers
            .iter()
            .find(|s| s["scopedId"] == "nova/unprobed-aux")
            .unwrap();
        assert_eq!(aux_srv["status"], "unprobed");
        assert_eq!(aux_srv["enabled"], true);
    };

    let inline_meta = json!({
        "io.modelcontextprotocol/protocolVersion": "2026-07-28",
        "io.modelcontextprotocol/clientInfo": { "name": "qoder", "version": "1.0.0" },
        "io.modelcontextprotocol/clientCapabilities": {}
    });
    let post_inline_call = |id: u64, args: Value| {
        let meta = inline_meta.clone();
        let h_ref = &h;
        async move {
            let resp = h_ref
                .post_mcp_raw(
                    &h_ref.entry_token,
                    &[
                        ("MCP-Protocol-Version", "2026-07-28"),
                        ("Mcp-Method", "tools/call"),
                        ("Mcp-Name", "zevan__call_tool"),
                    ],
                    json!({
                        "jsonrpc": "2.0",
                        "id": id,
                        "method": "tools/call",
                        "params": { "name": "zevan__call_tool", "arguments": args, "_meta": meta }
                    }),
                )
                .await;
            assert!(resp.status().is_success());
            let body = resp.text().await.unwrap();
            assert!(body.contains("databases:[nova_main]"), "got: {body}");
        }
    };

    // Case 1: gateway stream + stateless direct call sync and subsequent stream project inheritance
    h.gw.state.register_gateway_stream(
        "gw-qoder-auto-stream".into(),
        None,
        true,
        None,
        "qoder".into(),
        Some("Qoder".into()),
        Some("qoder".into()),
    );
    let mut ev_rx = h.gw.state.subscribe_events();
    post_inline_call(
        1,
        json!({ "project": "nova", "tool": "sqlkit__sql_list_databases" }),
    )
    .await;
    assert_connected_before_call_started(&mut ev_rx, "nova", "sqlkit");
    assert_overview(&h.admin_get("/overview").await, 1);

    post_inline_call(2, json!({ "tool": "sqlkit__sql_list_databases" })).await;
    h.gw.state
        .unregister_gateway_stream("gw-qoder-auto-stream", "stream_closed");

    // Case 2: stateless inline direct project call
    while ev_rx.try_recv().is_ok() {}
    post_inline_call(
        3,
        json!({ "project": "nova", "tool": "sqlkit__sql_list_databases" }),
    )
    .await;
    assert_connected_before_call_started(&mut ev_rx, "nova", "sqlkit");
    assert_overview(&h.admin_get("/overview").await, 1);
    h.gw.state.finalize_session("inline:qoder", "closed");

    // Case 3: stateful session direct project call
    let mut qoder_stateful = connect_agent(&h.gateway_url(None), &h.entry_token, "qoder")
        .await
        .expect("connect stateful qoder");
    tokio::time::sleep(Duration::from_millis(80)).await;
    while ev_rx.try_recv().is_ok() {}

    assert_eq!(
        call_tool_text(
            qoder_stateful.peer(),
            "zevan__call_tool",
            Some(json!({ "project": "nova", "tool": "sqlkit__sql_list_databases" })),
        )
        .await,
        "databases:[nova_main]"
    );
    assert_connected_before_call_started(&mut ev_rx, "nova", "sqlkit");
    assert_overview(&h.admin_get("/overview").await, 1);

    let _ = qoder_stateful.close().await;
    h.shutdown().await;
}
