//! Integration tests for MCP protocol version compatibility, client identity priority, progress routing, and idle-timeout cancellation.

use std::{
    net::SocketAddr,
    sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    },
    time::Duration,
};

use axum::{Json, Router, http::StatusCode, response::IntoResponse, routing::post};
use rmcp::{
    ServerHandler,
    model::{
        CallToolRequest, CallToolRequestParams, CallToolResponse, CallToolResult, ClientRequest,
        ContentBlock, Implementation, ListToolsResult, PaginatedRequestParams,
        ProgressNotificationParam, ProtocolVersion, ServerCapabilities, ServerConfig, Tool,
    },
    service::{PeerRequestOptions, RequestContext},
    transport::streamable_http_server::{
        StreamableHttpServerConfig, StreamableHttpService, session::local::LocalSessionManager,
    },
};
use serde_json::{Value, json};
use zevan_core::{GatewayStartOptions, GlobalManifest, ShareScope};

use crate::harness::{
    TestGatewayHarness, bind_ephemeral_listener, connect_agent_with_recorder, http_upstream,
    make_entry_token, parse_mcp_http_response,
};

async fn start_raw_legacy_mcp_http_upstream() -> SocketAddr {
    let (listener, addr) = bind_ephemeral_listener().await;
    let app = Router::new().route(
        "/mcp",
        post(|Json(msg): Json<Value>| async move {
            let method = msg.get("method").and_then(Value::as_str).unwrap_or("");
            let id = msg.get("id").cloned();
            if id.is_none() {
                return StatusCode::ACCEPTED.into_response();
            }
            let body = match method {
                "initialize" => json!({
                    "jsonrpc": "2.0",
                    "id": id,
                    "result": {
                        "protocolVersion": "2025-03-26",
                        "capabilities": { "tools": {} },
                        "serverInfo": { "name": "legacy-ov", "version": "1.0.0" }
                    }
                }),
                "tools/list" => json!({
                    "jsonrpc": "2.0",
                    "id": id,
                    "result": {
                        "tools": [{
                            "name": "find",
                            "description": "Legacy find tool without resultType",
                            "inputSchema": { "type": "object" }
                        }]
                    }
                }),
                "tools/call" => {
                    let tool_name = msg
                        .pointer("/params/name")
                        .and_then(Value::as_str)
                        .unwrap_or("unknown");
                    json!({
                        "jsonrpc": "2.0",
                        "id": id,
                        "result": {
                            "content": [{ "type": "text", "text": format!("legacy-ok:{tool_name}") }],
                            "isError": false
                        }
                    })
                }
                _ => json!({ "jsonrpc": "2.0", "id": id, "result": {} }),
            };
            Json(body).into_response()
        }),
    );

    tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    addr
}

#[tokio::test]
async fn protocol_result_type_and_client_identity_verification() {
    let legacy_up_addr = start_raw_legacy_mcp_http_upstream().await;
    let default_token = "zv_ent_default_secret_123456";
    let named_token = "zv_ent_antigravity_secret_123456";

    let mut global = GlobalManifest::default();
    let mut def = http_upstream(format!("http://{legacy_up_addr}/mcp"), ShareScope::Global);
    def.title = Some("Legacy Memory".into());
    global.upstreams.insert("legacy-ov".into(), def);

    let h = TestGatewayHarness::start_with_tokens(
        vec![
            make_entry_token("default", default_token, None, None, None),
            make_entry_token("antigravity", named_token, None, None, None),
        ],
        global,
        vec![],
        GatewayStartOptions::default(),
    )
    .await;
    h.assert_probe_ok("global", "legacy-ov").await;

    // Case A: 2026-07-28 inline client with named token antigravity fills resultType=complete
    let inline_meta = json!({
        "io.modelcontextprotocol/protocolVersion": "2026-07-28",
        "io.modelcontextprotocol/clientInfo": { "name": "antigravity-agent", "version": "1.0.0" },
        "io.modelcontextprotocol/clientCapabilities": {}
    });
    let call_2026_json = parse_mcp_http_response(
        h.post_mcp_raw(
            named_token,
            &[
                ("MCP-Protocol-Version", "2026-07-28"),
                ("Mcp-Method", "tools/call"),
                ("Mcp-Name", "legacy-ov__find"),
            ],
            json!({
                "jsonrpc": "2.0",
                "id": 101,
                "method": "tools/call",
                "params": { "name": "legacy-ov__find", "arguments": {}, "_meta": inline_meta }
            }),
        )
        .await,
    )
    .await;
    assert_eq!(call_2026_json["result"]["resultType"], "complete");
    assert_eq!(
        call_2026_json["result"]["content"][0]["text"],
        "legacy-ok:find"
    );

    // Cases B & C: 2025-03-26 client omits resultType and falls back across clientInfo and token name
    for (client_name, version, req_id, check_strip) in [
        ("MyCustomIDE", "2.1.0", 202, true),
        ("", "0.0.1", 302, false),
    ] {
        let sid = h
            .init_mcp_session(default_token, client_name, version, true)
            .await;
        let call_json = parse_mcp_http_response(
            h.post_mcp_raw(
                default_token,
                &[("Mcp-Session-Id", &sid)],
                json!({
                    "jsonrpc": "2.0",
                    "id": req_id,
                    "method": "tools/call",
                    "params": { "name": "legacy-ov__find", "arguments": {} }
                }),
            )
            .await,
        )
        .await;
        if check_strip {
            assert!(
                call_json["result"].get("resultType").is_none(),
                "legacy 2025-03-26 peer should have resultType stripped, got: {call_json}"
            );
        }
        assert_eq!(call_json["result"]["content"][0]["text"], "legacy-ok:find");
    }

    // Verify call audit logs filter and attribute accurately per client
    for expected_client in ["antigravity", "MyCustomIDE", "default"] {
        let calls = h
            .admin_get(&format!("/calls?agent={expected_client}"))
            .await;
        let arr = calls["items"].as_array().unwrap();
        assert_eq!(
            arr.len(),
            1,
            "expected 1 call for {expected_client}: {calls}"
        );
        assert_eq!(arr[0]["agent"], expected_client);
    }

    // Verify DELETE /api/v1/calls token isolation, deleted count, and overview reset
    let clear_unauth = h
        .http
        .delete(format!("{}/api/v1/calls", h.base_url))
        .bearer_auth(default_token)
        .send()
        .await
        .unwrap();
    assert_eq!(clear_unauth.status().as_u16(), 401);

    assert_eq!(h.admin_delete("/calls").await["deleted"], 3);
    assert!(
        h.admin_get("/calls").await["items"]
            .as_array()
            .unwrap()
            .is_empty()
    );

    let ov_after_clear = h.admin_get("/overview").await;
    assert_eq!(ov_after_clear["callsToday"]["total"], 0);
    assert!(ov_after_clear["recentCall"].is_null());
    assert_eq!(ov_after_clear["entryTokenCount"], 2);

    h.shutdown().await;
}

/// Verifies concurrent clients sharing a `progressToken` each receive only their own progress with restored tokens.
#[tokio::test]
async fn d1_progress_routing_isolates_concurrent_clients_with_same_token() {
    #[derive(Clone)]
    struct ConcurrentProgressUpstream {
        barrier: Arc<tokio::sync::Barrier>,
    }

    impl ServerHandler for ConcurrentProgressUpstream {
        fn get_info(&self) -> ServerConfig {
            ServerConfig::new(ServerCapabilities::builder().enable_tools().build())
                .with_server_info(Implementation::new("mock-progress", "1.0.0"))
                .with_protocol_version(ProtocolVersion::V_2025_03_26)
        }

        async fn list_tools(
            &self,
            _req: Option<PaginatedRequestParams>,
            _ctx: RequestContext<rmcp::RoleServer>,
        ) -> Result<ListToolsResult, rmcp::ErrorData> {
            let schema = Arc::new(
                json!({ "type": "object", "properties": { "tag": { "type": "string" } } })
                    .as_object()
                    .cloned()
                    .unwrap(),
            );
            Ok(ListToolsResult::with_all_items(vec![Tool::new(
                "progress_job",
                "Emit progress updates",
                schema,
            )]))
        }

        async fn call_tool(
            &self,
            req: CallToolRequestParams,
            ctx: RequestContext<rmcp::RoleServer>,
        ) -> Result<CallToolResponse, rmcp::ErrorData> {
            let tag = req
                .arguments
                .as_ref()
                .and_then(|m| m.get("tag"))
                .and_then(Value::as_str)
                .unwrap_or("unknown")
                .to_string();
            let token = ctx.meta.get_progress_token();
            self.barrier.wait().await;
            if let Some(tok) = token {
                for step in 1..=2u32 {
                    let mut p = ProgressNotificationParam::new(tok.clone(), f64::from(step));
                    p.total = Some(2.0);
                    p.message = Some(format!("{tag}:step-{step}"));
                    let _ = ctx.peer.notify_progress(p).await;
                }
            }
            tokio::time::sleep(Duration::from_millis(40)).await;
            Ok(CallToolResponse::Complete(CallToolResult::success(vec![
                ContentBlock::text(format!("done:{tag}")),
            ])))
        }
    }

    let barrier = Arc::new(tokio::sync::Barrier::new(2));
    let (listener, up_addr) = bind_ephemeral_listener().await;
    let svc = StreamableHttpService::new(
        move || {
            Ok(ConcurrentProgressUpstream {
                barrier: barrier.clone(),
            })
        },
        Arc::new(LocalSessionManager::default()),
        StreamableHttpServerConfig::default().disable_allowed_hosts(),
    );
    let up_handle = tokio::spawn(async move {
        let _ = axum::serve(listener, Router::new().route_service("/mcp", svc)).await;
    });

    let mut global = GlobalManifest::default();
    global.upstreams.insert(
        "prog".into(),
        http_upstream(format!("http://{up_addr}/mcp"), ShareScope::Global),
    );
    let h = TestGatewayHarness::start(global, vec![]).await;
    h.assert_probe_ok("global", "prog").await;

    let (mut cli_a, rec_a) =
        connect_agent_with_recorder(&h.gateway_url(None), &h.entry_token, "alpha")
            .await
            .unwrap();
    let (mut cli_b, rec_b) =
        connect_agent_with_recorder(&h.gateway_url(None), &h.entry_token, "beta")
            .await
            .unwrap();

    let tools_a = cli_a.peer().list_all_tools().await.unwrap();
    let _ = cli_b.peer().list_all_tools().await.unwrap();
    let tool_name = tools_a
        .iter()
        .find(|t| t.name.ends_with("progress_job"))
        .map(|t| t.name.to_string())
        .expect("progress_job tool must exist");

    let mk_req = |tag: &str| {
        ClientRequest::CallToolRequest(CallToolRequest::new(
            CallToolRequestParams::new(tool_name.clone())
                .with_arguments(json!({ "tag": tag }).as_object().cloned().unwrap()),
        ))
    };
    let (handle_a, handle_b) = tokio::join!(
        cli_a
            .peer()
            .send_cancellable_request(mk_req("alpha"), PeerRequestOptions::no_options()),
        cli_b
            .peer()
            .send_cancellable_request(mk_req("beta"), PeerRequestOptions::no_options()),
    );
    let (handle_a, handle_b) = (handle_a.unwrap(), handle_b.unwrap());
    let (tok_a, tok_b) = (
        handle_a.progress_token.clone(),
        handle_b.progress_token.clone(),
    );
    assert_eq!(tok_a, tok_b);

    let (res_a, res_b) = tokio::join!(handle_a.await_response(), handle_b.await_response());
    res_a.unwrap();
    res_b.unwrap();
    tokio::time::sleep(Duration::from_millis(80)).await;

    for (rec, tok, expected) in [
        (&rec_a, &tok_a, ["alpha:step-1", "alpha:step-2"]),
        (&rec_b, &tok_b, ["beta:step-1", "beta:step-2"]),
    ] {
        let evs = rec.progress_events.lock().clone();
        let msgs: Vec<String> = evs.iter().filter_map(|e| e.message.clone()).collect();
        assert_eq!(msgs, expected);
        assert!(evs.iter().all(|e| e.progress_token == *tok));
    }

    let _ = cli_a.close().await;
    let _ = cli_b.close().await;
    up_handle.abort();
    h.shutdown().await;
}

/// Verifies idle-timeout cancellation on stalled upstreams, progress timer resets, and downstream cancel cleanup.
#[tokio::test]
async fn d5_idle_timeout_cancels_stalled_upstream_resets_on_progress_and_cleans_on_cancel() {
    #[derive(Clone)]
    struct SlowAndProgressUpstream {
        cancelled_count: Arc<AtomicUsize>,
        entered_stall_tx: tokio::sync::mpsc::UnboundedSender<()>,
    }

    impl ServerHandler for SlowAndProgressUpstream {
        fn get_info(&self) -> ServerConfig {
            ServerConfig::new(ServerCapabilities::builder().enable_tools().build())
                .with_server_info(Implementation::new("mock-slow", "1.0.0"))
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
            Ok(ListToolsResult::with_all_items(vec![
                Tool::new("stall", "Never finishes unless cancelled", schema.clone()),
                Tool::new("steady_progress", "Sends periodic progress", schema),
            ]))
        }

        async fn call_tool(
            &self,
            req: CallToolRequestParams,
            ctx: RequestContext<rmcp::RoleServer>,
        ) -> Result<CallToolResponse, rmcp::ErrorData> {
            if req.name == "stall" {
                let _ = self.entered_stall_tx.send(());
                tokio::select! {
                    _ = ctx.ct.cancelled() => {
                        self.cancelled_count.fetch_add(1, Ordering::SeqCst);
                        return Err(rmcp::ErrorData::internal_error("upstream observed cancel", None));
                    }
                    _ = tokio::time::sleep(Duration::from_secs(10)) => {}
                }
                return Ok(CallToolResponse::Complete(CallToolResult::success(vec![
                    ContentBlock::text("late"),
                ])));
            }
            let tok = ctx.meta.get_progress_token();
            for step in 1..=5u32 {
                tokio::time::sleep(Duration::from_millis(110)).await;
                if let Some(ref token) = tok {
                    let mut p = ProgressNotificationParam::new(token.clone(), f64::from(step));
                    p.total = Some(5.0);
                    p.message = Some(format!("tick-{step}"));
                    let _ = ctx.peer.notify_progress(p).await;
                }
            }
            Ok(CallToolResponse::Complete(CallToolResult::success(vec![
                ContentBlock::text("steady_ok"),
            ])))
        }
    }

    let cancelled_count = Arc::new(AtomicUsize::new(0));
    let (entered_stall_tx, mut entered_stall_rx) = tokio::sync::mpsc::unbounded_channel();
    let (listener, up_addr) = bind_ephemeral_listener().await;
    let c_clone = cancelled_count.clone();
    let e_clone = entered_stall_tx.clone();
    let svc = StreamableHttpService::new(
        move || {
            Ok(SlowAndProgressUpstream {
                cancelled_count: c_clone.clone(),
                entered_stall_tx: e_clone.clone(),
            })
        },
        Arc::new(LocalSessionManager::default()),
        StreamableHttpServerConfig::default().disable_allowed_hosts(),
    );
    let up_handle = tokio::spawn(async move {
        let _ = axum::serve(listener, Router::new().route_service("/mcp", svc)).await;
    });

    let mut global = GlobalManifest::default();
    global.upstreams.insert(
        "slow".into(),
        http_upstream(format!("http://{up_addr}/mcp"), ShareScope::Global),
    );
    let h = TestGatewayHarness::start(global, vec![]).await;
    h.gw.state
        .set_call_idle_timeout_override(Some(Duration::from_millis(280)));
    h.assert_probe_ok("global", "slow").await;

    let (mut cli, rec) =
        connect_agent_with_recorder(&h.gateway_url(None), &h.entry_token, "tester")
            .await
            .unwrap();
    let tools = cli.peer().list_all_tools().await.unwrap();
    let find_tool = |suffix: &str| {
        tools
            .iter()
            .find(|t| t.name.ends_with(suffix))
            .unwrap()
            .name
            .to_string()
    };
    let stall_tool = find_tool("stall");
    let steady_tool = find_tool("steady_progress");

    // Case 1: stalled upstream without progress triggers idle timeout and sends upstream cancel
    let timeout_err = cli
        .peer()
        .call_tool(CallToolRequestParams::new(stall_tool.clone()))
        .await
        .expect_err("stalled tool must fail with UPSTREAM_TIMEOUT");
    assert!(timeout_err.to_string().contains("UPSTREAM_TIMEOUT"));
    tokio::time::sleep(Duration::from_millis(80)).await;
    assert_eq!(cancelled_count.load(Ordering::SeqCst), 1);
    assert_eq!(h.gw.state.upstream_pool.active_progress_route_count(), 0);
    assert!(entered_stall_rx.try_recv().is_ok());

    // Case 2: steady progress notifications reset the idle timer so total duration can exceed a single timeout
    let steady_res = cli
        .peer()
        .call_tool(CallToolRequestParams::new(steady_tool))
        .await
        .expect("steady progress call must succeed");
    assert_eq!(steady_res.is_error, Some(false));
    assert!(rec.progress_events.lock().len() >= 5);
    assert_eq!(h.gw.state.upstream_pool.active_progress_route_count(), 0);

    // Case 3: downstream cancellation propagates upstream and cleans up progress routes
    h.gw.state
        .set_call_idle_timeout_override(Some(Duration::from_secs(10)));
    let req = ClientRequest::CallToolRequest(CallToolRequest::new(CallToolRequestParams::new(
        stall_tool,
    )));
    let handle = cli
        .peer()
        .send_cancellable_request(req, PeerRequestOptions::no_options())
        .await
        .unwrap();
    tokio::time::timeout(Duration::from_secs(3), entered_stall_rx.recv())
        .await
        .expect("stall handler must be reached")
        .expect("entered_stall channel closed");
    handle
        .cancel(Some("downstream cancel test".into()))
        .await
        .unwrap();
    tokio::time::sleep(Duration::from_millis(120)).await;
    assert_eq!(cancelled_count.load(Ordering::SeqCst), 2);
    assert_eq!(h.gw.state.upstream_pool.active_progress_route_count(), 0);

    let _ = cli.close().await;
    up_handle.abort();
    h.shutdown().await;
}
