//! Integration tests for core gateway routing, three-transport forwarding, custom headers, and project disabled tools.

use std::{collections::BTreeMap, fs, net::SocketAddr, sync::Arc, time::Duration};

use axum::{
    Router,
    extract::Request,
    http::StatusCode,
    middleware::{self, Next},
    response::{IntoResponse, Response},
};
use rmcp::{
    model::CallToolRequestParams,
    transport::streamable_http_server::{
        StreamableHttpServerConfig, StreamableHttpService, session::local::LocalSessionManager,
    },
};
use serde_json::{Value, json};
use zevan_core::{
    AgentVisibilityRules, GatewayStartOptions, GlobalManifest, ShareScope, ToolFilterRules,
};

use crate::harness::{
    MockHttpUpstream, TestGatewayHarness, bind_ephemeral_listener, call_tool_text, connect_agent,
    http_upstream, list_tool_names, project_manifest, sse_upstream, start_mock_http_upstream,
    start_mock_legacy_sse_upstream, stdio_upstream, with_selected, write_stdio_mcp_script,
};

#[tokio::test]
async fn core_gateway_end_to_end_verification() {
    let temp_dir = tempfile::tempdir().unwrap();
    let stdio_script = temp_dir.path().join("mock_stdio_mcp.mjs");
    write_stdio_mcp_script(
        &stdio_script,
        "",
        "mock-stdio",
        None,
        r#"[{ name: 'whoami', description: 'Return worker PID', inputSchema: { type: 'object' } }]"#,
        r#"process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: `pid:${process.pid}` }], isError: false } }) + '\n');"#,
    );

    let http_up_addr = start_mock_http_upstream().await;
    let sse_up_addr = start_mock_legacy_sse_upstream().await;

    let mut glob_def = http_upstream(format!("http://{http_up_addr}/mcp"), ShareScope::Global);
    glob_def.title = Some("Global HTTP".into());
    glob_def.tools = ToolFilterRules {
        allow: vec![],
        deny: vec!["hidden_*".into()],
    };
    glob_def.agents = AgentVisibilityRules {
        only: vec!["claude-code".into()],
    };
    let mut global_manifest = GlobalManifest::default();
    global_manifest
        .upstreams
        .insert("glob-http".into(), glob_def);

    let demo_root = temp_dir.path().join("demo-repo");
    fs::create_dir_all(&demo_root).unwrap();
    let mut stdio_def = stdio_upstream(&stdio_script, ShareScope::Session);
    stdio_def.cwd = Some("${projectRoot}".into());
    global_manifest.upstreams.insert(
        "ij-sse".into(),
        with_selected(
            sse_upstream(format!("http://{sse_up_addr}/sse"), ShareScope::Project),
            &["demo"],
        ),
    );
    global_manifest
        .upstreams
        .insert("echo-cli".into(), with_selected(stdio_def, &["demo"]));
    let demo_manifest = project_manifest("Demo App", &demo_root);

    let h = TestGatewayHarness::start_custom(
        temp_dir,
        zevan_core::AppConfig::generate_default(),
        global_manifest,
        vec![("demo", demo_manifest)],
        GatewayStartOptions {
            startup_probe: false,
            ..Default::default()
        },
    )
    .await;

    // Verify 404 on /mcp, 401 without token, 403 on cross-origin, and token boundary isolation
    let base = &h.base_url;
    let guard_cases = [
        (
            h.http
                .post(format!("{base}/mcp"))
                .bearer_auth(&h.entry_token),
            404,
            "removed /mcp",
        ),
        (h.http.post(format!("{base}/gateway")), 401, "no auth"),
        (
            h.http
                .get(format!("{base}/health"))
                .header("Origin", "http://evil.example.com"),
            403,
            "bad origin",
        ),
        (
            h.http
                .get(format!("{base}/api/v1/overview"))
                .bearer_auth(&h.entry_token),
            401,
            "entry token on admin",
        ),
    ];
    for (req, expected_status, label) in guard_cases {
        assert_eq!(
            req.send().await.unwrap().status().as_u16(),
            expected_status,
            "guard case failed: {label}"
        );
    }

    // Unregistered project rejects handshake without polluting active sessions or projects
    assert!(
        connect_agent(
            &h.gateway_url(Some("not-registered")),
            &h.entry_token,
            "claude-code",
        )
        .await
        .is_err(),
        "unregistered project must fail initialize"
    );
    let ov_bad = h.admin_get("/overview").await;
    assert_eq!(ov_bad["onlineSessions"], 0);
    assert!(
        !ov_bad["activeProjectIds"]
            .as_array()
            .unwrap()
            .iter()
            .any(|v| v == "not-registered")
    );

    // Probing all three upstreams leaves no lingering pooled instances
    for (scope, name) in [
        ("global", "glob-http"),
        ("demo", "ij-sse"),
        ("demo", "echo-cli"),
    ] {
        h.assert_probe_ok(scope, name).await;
    }
    let health_before: Value = h
        .http
        .get(format!("{base}/health"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(health_before["runningInstances"], 0);

    // Global entry auto-routes claude-code and exposes meta-tools plus global tools
    let mut claude_global = connect_agent(&h.gateway_url(None), &h.entry_token, "claude-code")
        .await
        .expect("connect claude global");
    assert_eq!(
        list_tool_names(claude_global.peer()).await,
        vec![
            "zevan__use_project",
            "zevan__call_tool",
            "glob-http__ping_global",
        ]
    );

    // Explicit project session strictly isolates away global upstreams
    let mut claude_demo =
        connect_agent(&h.gateway_url(Some("demo")), &h.entry_token, "claude-code")
            .await
            .expect("connect claude demo");
    let demo_instr = claude_demo
        .peer()
        .peer_info()
        .and_then(|i| i.instructions.clone())
        .unwrap_or_default();
    assert!(!demo_instr.contains("## glob-http") && demo_instr.contains("## ij-sse"));
    assert_eq!(
        list_tool_names(claude_demo.peer()).await,
        vec!["echo-cli__whoami", "ij-sse__open_file"]
    );
    assert!(
        claude_demo
            .peer()
            .call_tool(CallToolRequestParams::new("glob-http__ping_global"))
            .await
            .is_err(),
        "project session must reject global-only tool calls"
    );

    let mut codex_demo = connect_agent(
        &h.gateway_url(Some("demo")),
        &h.entry_token,
        "codex-mcp-client",
    )
    .await
    .expect("connect codex demo");
    assert_eq!(
        list_tool_names(codex_demo.peer()).await,
        vec!["echo-cli__whoami", "ij-sse__open_file"]
    );

    // Verify forwarding across all three transports and session-level STDIO process isolation
    assert_eq!(
        call_tool_text(claude_global.peer(), "glob-http__ping_global", None).await,
        "pong:ping_global"
    );
    assert_eq!(
        call_tool_text(
            claude_demo.peer(),
            "ij-sse__open_file",
            Some(json!({ "path": "src/main.rs" })),
        )
        .await,
        "opened:src/main.rs"
    );

    let pid_claude_1 = call_tool_text(claude_demo.peer(), "echo-cli__whoami", None).await;
    let pid_claude_2 = call_tool_text(claude_demo.peer(), "echo-cli__whoami", None).await;
    assert_eq!(pid_claude_1, pid_claude_2, "same session must reuse PID");
    let pid_codex = call_tool_text(codex_demo.peer(), "echo-cli__whoami", None).await;
    assert_ne!(
        pid_claude_1, pid_codex,
        "different sessions must isolate share=session stdio processes"
    );

    let _ = codex_demo.close().await;
    tokio::time::sleep(Duration::from_millis(200)).await;

    // Verify call audit stats and unregistered-project rejection records
    let demo_calls = h.admin_get("/calls?project=demo").await;
    let recorded = demo_calls["items"].as_array().unwrap();
    assert_eq!(recorded.len(), 5);
    assert_eq!(recorded.iter().filter(|c| c["status"] == "ok").count(), 4);
    assert_eq!(
        recorded.iter().filter(|c| c["status"] == "blocked").count(),
        1
    );
    assert_eq!(
        h.admin_get("/calls?project=global").await["items"]
            .as_array()
            .unwrap()
            .len(),
        1
    );

    let overview = h.admin_get("/overview").await;
    assert!(
        overview["pending"]["unregisteredProjects"]
            .as_array()
            .unwrap()
            .iter()
            .any(|item| item["detail"] == "not-registered")
    );

    // Verify .mcp.json and .codex/config.toml config scanning and conflict detection
    fs::write(
        demo_root.join(".mcp.json"),
        r#"{ "mcpServers": { "docs-mcp": { "type": "http", "url": "http://127.0.0.1:19101/mcp" } } }"#,
    )
    .unwrap();
    fs::create_dir_all(demo_root.join(".codex")).unwrap();
    fs::write(
        demo_root.join(".codex").join("config.toml"),
        "[mcp_servers.docs-mcp]\nurl = \"http://localhost:19102/mcp\"\n",
    )
    .unwrap();

    let scan_resp = h
        .admin_post(
            "/import/scan",
            Some(json!({
                "includeUserFiles": false,
                "projectRoots": [demo_root.to_string_lossy()]
            })),
        )
        .await;
    assert_eq!(scan_resp["candidates"].as_array().unwrap().len(), 2);
    assert_eq!(scan_resp["conflicts"][0]["hasDifference"], true);

    let _ = claude_global.close().await;
    let _ = claude_demo.close().await;
    h.shutdown().await;
}

async fn start_mock_apikey_http_upstream(expected_key: &'static str) -> SocketAddr {
    let (listener, addr) = bind_ephemeral_listener().await;
    let svc = StreamableHttpService::new(
        || Ok(MockHttpUpstream),
        Arc::new(LocalSessionManager::default()),
        StreamableHttpServerConfig::default().disable_allowed_hosts(),
    );

    let require_api_key = move |req: Request, next: Next| async move {
        let values: Vec<&str> = req
            .headers()
            .get_all("x-api-key")
            .iter()
            .filter_map(|v| v.to_str().ok())
            .collect();
        if values.len() != 1 || values[0] != expected_key {
            return (
                StatusCode::UNAUTHORIZED,
                format!("missing or invalid X-API-Key (got {} values)", values.len()),
            )
                .into_response();
        }
        let resp: Response = next.run(req).await;
        resp
    };

    let app = Router::new()
        .route_service("/mcp", svc)
        .layer(middleware::from_fn(require_api_key));
    tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    addr
}

#[tokio::test]
async fn streamable_http_custom_api_key_header_verification() {
    let expected_key = "ov_secret_key_xyz";
    let http_up_addr = start_mock_apikey_http_upstream(expected_key).await;

    let mut up_def = http_upstream(format!("http://{http_up_addr}/mcp"), ShareScope::Global);
    up_def.title = Some("Memory HTTP".into());
    up_def.headers = BTreeMap::from([("X-API-Key".into(), expected_key.into())]);

    let mut global = GlobalManifest::default();
    global.upstreams.insert("ov-http".into(), up_def);
    let h = TestGatewayHarness::start_with_options(global, vec![], GatewayStartOptions::default())
        .await;

    // Probe missing X-API-Key must fail with 401
    let unauth_resp = h
        .admin_post(
            "/upstreams/test",
            Some(json!({
                "scope": "global",
                "name": "ov-http",
                "definition": {
                    "transport": "http",
                    "url": format!("http://{http_up_addr}/mcp"),
                    "headers": {}
                }
            })),
        )
        .await;
    assert_eq!(unauth_resp["ok"], false, "missing X-API-Key must fail");
    let err_msg = unauth_resp["error"].as_str().unwrap_or("");
    assert!(
        err_msg.contains("401") || err_msg.to_lowercase().contains("auth"),
        "expected 401/auth error, got: {err_msg}"
    );

    // Probe carrying valid X-API-Key succeeds and discovers tools
    let ok_resp = h.assert_probe_ok("global", "ov-http").await;
    assert!(
        ok_resp["tools"]
            .as_array()
            .unwrap()
            .iter()
            .any(|t| t["name"] == "ping_global")
    );

    // Live session tools/call forwards X-API-Key exactly once without duplication
    let mut client = connect_agent(&h.gateway_url(None), &h.entry_token, "claude-code")
        .await
        .expect("connect agent");
    assert_eq!(
        call_tool_text(client.peer(), "ov-http__ping_global", None).await,
        "pong:ping_global"
    );

    let _ = client.close().await;
    h.shutdown().await;
}

#[tokio::test]
async fn project_disabled_tools_isolation_verification() {
    let http_up_addr = start_mock_http_upstream().await;
    let temp_dir = tempfile::tempdir().unwrap();

    let mut global = GlobalManifest::default();
    let mut glob_def = http_upstream(format!("http://{http_up_addr}/mcp"), ShareScope::Global);
    glob_def.title = Some("Global HTTP".into());
    global.upstreams.insert("glob-http".into(), glob_def);

    let mut pdef = http_upstream(format!("http://{http_up_addr}/mcp"), ShareScope::Project);
    pdef.title = Some("Project HTTP".into());
    global
        .upstreams
        .insert("proj-http".into(), with_selected(pdef, &["alpha", "beta"]));

    let mut projects = Vec::new();
    for (pid, pname) in [("alpha", "Alpha"), ("beta", "Beta")] {
        let root = temp_dir.path().join(pid);
        fs::create_dir_all(&root).unwrap();
        projects.push((pid, project_manifest(pname, &root)));
    }

    let h = TestGatewayHarness::start_custom(
        temp_dir,
        zevan_core::AppConfig::generate_default(),
        global,
        projects,
        GatewayStartOptions::default(),
    )
    .await;

    for (scope, name) in [
        ("global", "glob-http"),
        ("alpha", "proj-http"),
        ("beta", "proj-http"),
    ] {
        h.assert_probe_ok(scope, name).await;
    }

    let detail_alpha = h.admin_get("/projects/alpha").await;
    let put_res = h
        .admin_put(
            "/projects/alpha",
            json!({
                "revision": detail_alpha["revision"],
                "name": "Alpha",
                "root": detail_alpha["manifest"]["root"],
                "disabledTools": ["proj-http::hidden_secret"]
            }),
        )
        .await;
    assert_eq!(put_res["ok"], true);

    let preview_alpha = h.admin_get("/projects/alpha/preview?agent=unknown").await;
    assert_eq!(preview_alpha["totalTools"], 1);
    let ptools = preview_alpha["tools"].as_array().unwrap();
    assert_eq!(ptools.len(), 2);
    let hidden_item = ptools
        .iter()
        .find(|t| t["originalName"] == "hidden_secret")
        .unwrap();
    assert_eq!(hidden_item["enabled"], false);
    assert_eq!(hidden_item["toolKey"], "proj-http::hidden_secret");

    let mut alpha_cli = connect_agent(&h.gateway_url(Some("alpha")), &h.entry_token, "claude-code")
        .await
        .unwrap();
    assert_eq!(
        list_tool_names(alpha_cli.peer()).await,
        vec!["proj-http__ping_global"]
    );

    let mut global_cli = connect_agent(&h.gateway_url(None), &h.entry_token, "claude-code")
        .await
        .unwrap();
    assert_eq!(
        list_tool_names(global_cli.peer()).await,
        vec![
            "zevan__use_project",
            "zevan__call_tool",
            "glob-http__hidden_secret",
            "glob-http__ping_global",
        ]
    );

    let mut beta_cli = connect_agent(&h.gateway_url(Some("beta")), &h.entry_token, "claude-code")
        .await
        .unwrap();
    assert_eq!(list_tool_names(beta_cli.peer()).await.len(), 2);

    let put_re_enable = h
        .admin_put(
            "/projects/alpha",
            json!({
                "revision": put_res["revision"],
                "name": "Alpha",
                "root": detail_alpha["manifest"]["root"],
                "disabledTools": []
            }),
        )
        .await;
    assert_eq!(put_re_enable["ok"], true);
    assert_eq!(list_tool_names(alpha_cli.peer()).await.len(), 2);

    let _ = alpha_cli.close().await;
    let _ = global_cli.close().await;
    let _ = beta_cli.close().await;
    h.shutdown().await;
}
