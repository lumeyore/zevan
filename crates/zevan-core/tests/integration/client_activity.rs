//! Live gateway connection facts across projects.
use crate::harness::{
    TestGatewayHarness, make_entry_token, project_manifest, test_call_record_base,
};
use zevan_core::{GatewayStartOptions, GlobalManifest};

/// Verifies project list and overview count standalone gateway streams consistently.
#[tokio::test]
async fn project_list_counts_gateway_stream_consistent_with_overview() {
    let temp_dir = tempfile::tempdir().unwrap();
    let proj_manifest = project_manifest("Stream Demo", temp_dir.path());
    let h = TestGatewayHarness::start_custom(
        temp_dir,
        zevan_core::AppConfig::generate_default(),
        GlobalManifest::default(),
        vec![("stream-demo", proj_manifest)],
        GatewayStartOptions::default(),
    )
    .await;

    h.gw.state.register_gateway_stream(
        "gw-stream-proj-1".into(),
        Some("stream-demo".into()),
        false,
        None,
        "antigravity".into(),
        Some("Antigravity".into()),
        Some("antigravity".into()),
    );
    assert!(h.gw.state.list_active_sessions().is_empty());

    let active = h.admin_get("/client-activity").await;
    assert_eq!(active["live"][0]["project"], "stream-demo");
    assert_eq!(active["live"][0]["stream"], true);
    assert_eq!(active["live"][0]["subscription"], false);
    assert_eq!(active["live"][0]["stateful"], false);
    assert!(active["live"][0]["source"].is_null());
    let projects_on = h.admin_get("/projects").await;
    let overview_on = h.admin_get("/overview").await;
    assert_eq!(projects_on["items"][0]["id"], "stream-demo");
    assert_eq!(projects_on["items"][0]["onlineSessions"], 1);
    assert_eq!(overview_on["projects"][0]["onlineSessions"], 1);
    assert_eq!(overview_on["onlineSessions"], 1);

    h.gw.state
        .unregister_gateway_stream("gw-stream-proj-1", "stream_closed");
    assert_eq!(
        h.admin_get("/client-activity").await["live"],
        serde_json::json!([])
    );
    let projects_off = h.admin_get("/projects").await;
    let overview_off = h.admin_get("/overview").await;
    assert_eq!(projects_off["items"][0]["onlineSessions"], 0);
    assert_eq!(overview_off["projects"][0]["onlineSessions"], 0);
    assert_eq!(overview_off["onlineSessions"], 0);

    h.shutdown().await;
}

/// Keeps a short-lived caller's outcome distinct from the live session sharing its agent.
#[tokio::test]
async fn shared_agent_history_does_not_identify_a_live_entry() {
    let first = "zv_shared_first_test";
    let second = "zv_shared_second_test";
    let h = TestGatewayHarness::start_with_tokens(
        vec![
            make_entry_token("one", first, Some("shared"), None, None),
            make_entry_token("two", second, Some("shared"), None, None),
        ],
        GlobalManifest::default(),
        vec![],
        GatewayStartOptions::default(),
    )
    .await;
    let (native, hook) = tokio::join!(
        h.init_mcp_session(first, "demo-client", "1", false),
        h.init_mcp_session(first, "demo-OV-Hook", "1", false)
    );
    let other = h.init_mcp_session(second, first, "1", false).await;
    h.gw.state
        .store
        .record_call(&zevan_core::NewCallRecord {
            session_id: &hook,
            agent: "shared",
            upstream: "demo",
            tool: "ping",
            ..test_call_record_base(zevan_core::CallStatus::Failed)
        })
        .unwrap();
    h.gw.state.finalize_session(&hook, "closed");
    let activity = h.admin_get("/client-activity").await;
    let wire = activity.to_string();
    for secret in [first, second, &native, &hook, &other] {
        assert!(!wire.contains(secret));
    }
    let live = activity["live"].as_array().unwrap();
    assert_eq!(live.len(), 2);
    assert!(
        live.iter()
            .any(|s| s["entry"] == "one" && s["source"] == "demo-client")
    );
    assert!(
        live.iter()
            .any(|s| s["entry"] == "two" && s["source"].is_null())
    );
    let history = activity["history"].as_array().unwrap();
    assert_eq!(history.len(), 2);
    for call in history {
        assert_eq!(call["agent"], "shared");
        assert_eq!(call["result"], "failed");
        assert_eq!(call["source"], "demo-OV-Hook");
    }
    h.shutdown().await;
}
