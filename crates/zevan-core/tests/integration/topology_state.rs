//! Integration tests for online state, SSE subscription lifecycle, gateway stream counts, and overview topology.

use std::{sync::Arc, time::Duration};

use futures::StreamExt;
use indexmap::IndexMap;
use serde_json::{Value, json};
use zevan_core::{GatewayStartOptions, GlobalManifest, ShareScope, UpstreamDef};

use crate::harness::{
    TestGatewayHarness, http_upstream, make_entry_token, parse_mcp_http_response, project_manifest,
    test_call_record_base, wait_until, with_selected,
};

#[tokio::test]
async fn overview_recent_call_links_to_its_saved_audit_row() {
    let h = TestGatewayHarness::start_with_tokens(
        vec![],
        GlobalManifest::default(),
        vec![],
        GatewayStartOptions::default(),
    )
    .await;
    for duration_ms in [11, 22] {
        h.gw.state
            .store
            .record_call(&zevan_core::NewCallRecord {
                agent: "audit-client",
                upstream: "audit-service",
                tool: "same_tool",
                duration_ms,
                ..test_call_record_base(zevan_core::CallStatus::Ok)
            })
            .unwrap();
    }

    let recent = &h.admin_get("/overview").await["recentCall"];
    let id = recent["logId"].as_i64().expect("saved call has a log ID");
    let detail = h.admin_get(&format!("/calls/{id}")).await;
    assert_eq!(detail["id"], id);
    assert_eq!(detail["tool"], "same_tool");
    assert_eq!(detail["durationMs"], 22);
    assert_eq!(recent["durationMs"], detail["durationMs"]);
}

fn find_client<'a>(overview: &'a Value, field: &str, expected: &str) -> &'a Value {
    let found = overview["activeClients"]
        .as_array()
        .unwrap()
        .iter()
        .find(|c| c[field] == expected);
    assert!(
        found.is_some(),
        "missing client where {field}={expected}: {overview}"
    );
    found.unwrap()
}

fn str_list(val: &Value) -> Vec<&str> {
    val.as_array()
        .unwrap()
        .iter()
        .map(|v| v.as_str().unwrap())
        .collect()
}

#[tokio::test]
async fn topology_online_state_and_subscription_lifecycle_verification() {
    let zcode_token = "zv_ent_zcode_online_9905";
    let ag_token = "zv_ent_antigravity_online_fa41";
    let h = TestGatewayHarness::start_with_tokens(
        vec![
            make_entry_token(
                "Zcode",
                zcode_token,
                Some("zcode"),
                Some("zcode"),
                Some("#16a8c5"),
            ),
            make_entry_token(
                "Antigravity",
                ag_token,
                None,
                Some("antigravity"),
                Some("#2ead94"),
            ),
        ],
        GlobalManifest::default(),
        vec![],
        GatewayStartOptions::default(),
    )
    .await;

    // Subscribe to admin SSE stream to verify real-time session_connected / session_disconnected broadcasts
    let sse_resp = h
        .http
        .get(format!("{}/api/v1/events", h.base_url))
        .bearer_auth(&h.admin_token)
        .send()
        .await
        .unwrap();
    assert_eq!(sse_resp.status().as_u16(), 200);

    let collected = Arc::new(tokio::sync::Mutex::new(Vec::<Value>::new()));
    let collected_bg = collected.clone();
    let sse_reader = tokio::spawn(async move {
        let mut stream = sse_resp.bytes_stream();
        let mut buf = String::new();
        while let Some(chunk) = stream.next().await {
            let Ok(bytes) = chunk else { break };
            buf.push_str(&String::from_utf8_lossy(&bytes));
            while let Some(pos) = buf.find("\n\n") {
                let frame = buf[..pos].to_string();
                buf = buf[pos + 2..].to_string();
                for line in frame.lines() {
                    if let Some(payload) = line.strip_prefix("data:")
                        && let Ok(val) = serde_json::from_str::<Value>(payload.trim())
                    {
                        collected_bg.lock().await.push(val);
                    }
                }
            }
        }
    });
    tokio::time::sleep(Duration::from_millis(80)).await;

    // Case 1: named token Zcode completes initialize only
    let zcode_sid = h
        .init_mcp_session(zcode_token, "zcode", "1.0.0", false)
        .await;
    let init = h.admin_get("/client-activity").await;
    assert_eq!(init["live"][0]["stateful"], true);
    assert_eq!(init["live"][0]["source"], "zcode");
    assert!(init["history"][0]["lastCallAt"].is_null());
    assert!(!init.to_string().contains(&zcode_sid));
    assert!(!init.to_string().contains(zcode_token));
    let ov_init = h.admin_get("/overview").await;
    let zcode_cards: Vec<&Value> = ov_init["activeClients"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|c| c["tokenId"] == "Zcode")
        .collect();
    assert_eq!(zcode_cards.len(), 1);
    assert_eq!(zcode_cards[0]["name"], "Zcode");
    assert_eq!(zcode_cards[0]["online"], true);
    assert_eq!(zcode_cards[0]["status"], "online");
    assert_eq!(ov_init["onlineSessions"], 1);

    // Case 2: DELETE /gateway disconnects session and broadcasts session_disconnected
    let del_resp = h
        .http
        .delete(format!("{}/gateway", h.base_url))
        .bearer_auth(zcode_token)
        .header("Mcp-Session-Id", &zcode_sid)
        .send()
        .await
        .unwrap();
    assert!(del_resp.status().is_success());
    let ov_del = wait_until(
        Duration::from_secs(3),
        Duration::from_millis(25),
        "Zcode marked offline after DELETE /gateway",
        || async {
            let ov = h.admin_get("/overview").await;
            (ov["onlineSessions"] == 0 && find_client(&ov, "tokenId", "Zcode")["online"] == false)
                .then_some(ov)
        },
    )
    .await;
    let zc_off = find_client(&ov_del, "tokenId", "Zcode");
    assert_eq!(zc_off["status"], "idle");
    assert!(zc_off["lastSeenAt"].as_i64().is_some());
    let ag_never = find_client(&ov_del, "tokenId", "Antigravity");
    assert_eq!(ag_never["online"], false);
    assert!(ag_never["lastSeenAt"].is_null());

    // Case 3: 2026-07-28 inline discover, subscriptions/listen stream upgrade, and disconnect
    let inline_meta = json!({
        "io.modelcontextprotocol/protocolVersion": "2026-07-28",
        "io.modelcontextprotocol/clientInfo": { "name": "antigravity", "version": "2.0.0" },
        "io.modelcontextprotocol/clientCapabilities": {}
    });
    let _ = parse_mcp_http_response(
        h.post_mcp_raw(
            ag_token,
            &[
                ("MCP-Protocol-Version", "2026-07-28"),
                ("Mcp-Method", "server/discover"),
            ],
            json!({ "jsonrpc": "2.0", "id": 10, "method": "server/discover", "params": { "_meta": inline_meta } }),
        )
        .await,
    )
    .await;
    let inline = h.admin_get("/client-activity").await;
    assert_eq!(inline["live"], json!([]));
    assert_eq!(inline["clients"], json!([]));
    let ov_disc = h.admin_get("/overview").await;
    let ag_disc = find_client(&ov_disc, "tokenId", "Antigravity");
    assert_eq!(ag_disc["online"], true);
    assert_eq!(ag_disc["status"], "online");

    let listen_resp = h
        .post_mcp_raw(
            ag_token,
            &[
                ("MCP-Protocol-Version", "2026-07-28"),
                ("Mcp-Method", "subscriptions/listen"),
            ],
            json!({
                "jsonrpc": "2.0",
                "id": 11,
                "method": "subscriptions/listen",
                "params": { "notifications": { "toolsListChanged": true }, "_meta": inline_meta }
            }),
        )
        .await;
    assert_eq!(listen_resp.status().as_u16(), 200);
    let mut listen_stream = listen_resp.bytes_stream();
    let first_chunk = tokio::time::timeout(Duration::from_secs(3), listen_stream.next())
        .await
        .expect("subscriptions/listen ack timeout")
        .expect("stream ended early")
        .expect("chunk err");
    assert!(
        String::from_utf8_lossy(&first_chunk).contains("notifications/subscriptions/acknowledged")
    );

    let activity = h.admin_get("/client-activity").await;
    assert_eq!(activity["clients"].as_array().unwrap().len(), 1);
    assert!(
        activity["live"]
            .as_array()
            .unwrap()
            .iter()
            .any(|row| row["entry"] == "Antigravity"
                && row["subscription"] == true
                && row["source"] == "antigravity")
    );
    let ov_listen = h.admin_get("/overview").await;
    assert_eq!(ov_listen["onlineSessions"], 1);
    assert_eq!(
        find_client(&ov_listen, "tokenId", "Antigravity")["online"],
        true
    );

    // Dropping subscriptions/listen stream broadcasts disconnect and retains recent state
    drop(listen_stream);
    wait_until(
        Duration::from_secs(2),
        Duration::from_millis(50),
        "Antigravity marked offline after dropping listen stream",
        || async {
            let ov = h.admin_get("/overview").await;
            if ov["onlineSessions"] == 0 {
                let ag_off = find_client(&ov, "tokenId", "Antigravity");
                assert_eq!(ag_off["online"], false);
                assert_eq!(ag_off["status"], "recent");
                Some(())
            } else {
                None
            }
        },
    )
    .await;

    // Case 4: 2026-07-28 notification tracking and GET /gateway SSE drop guard
    let notif_resp = h
        .post_mcp_raw(
            zcode_token,
            &[
                ("MCP-Protocol-Version", "2026-07-28"),
                ("Mcp-Method", "notifications/roots/list_changed"),
            ],
            json!({ "jsonrpc": "2.0", "method": "notifications/roots/list_changed" }),
        )
        .await;
    assert!(notif_resp.status().is_success());
    let ov_ping = h.admin_get("/overview").await;
    let zc_ping = find_client(&ov_ping, "tokenId", "Zcode");
    assert_eq!(zc_ping["online"], true);
    assert_eq!(zc_ping["status"], "online");

    let ag_sid = h
        .init_mcp_session(ag_token, "antigravity-sse", "1.0.0", false)
        .await;
    let get_sse = h
        .http
        .get(format!("{}/gateway", h.base_url))
        .bearer_auth(ag_token)
        .header("Accept", "text/event-stream")
        .header("Mcp-Session-Id", &ag_sid)
        .send()
        .await
        .unwrap();
    assert_eq!(get_sse.status().as_u16(), 200);
    assert!(
        get_sse
            .headers()
            .get("content-type")
            .and_then(|v| v.to_str().ok())
            .is_some_and(|ct| ct.contains("text/event-stream"))
    );
    let get_sse_stream = get_sse.bytes_stream();
    let ov_sse = wait_until(
        Duration::from_secs(3),
        Duration::from_millis(25),
        "GET /gateway SSE stream registered",
        || async {
            let ov = h.admin_get("/overview").await;
            (ov["onlineSessions"] == 2 && h.gw.state.list_active_gateway_streams().len() == 1)
                .then_some(ov)
        },
    )
    .await;
    assert_eq!(
        find_client(&ov_sse, "tokenId", "Antigravity")["online"],
        true
    );

    drop(get_sse_stream);
    let del_ag = h
        .http
        .delete(format!("{}/gateway", h.base_url))
        .bearer_auth(ag_token)
        .header("Mcp-Session-Id", &ag_sid)
        .send()
        .await
        .unwrap();
    assert!(del_ag.status().is_success());
    wait_until(
        Duration::from_secs(2),
        Duration::from_millis(50),
        "GET /gateway SSE stream cleaned up",
        || async {
            h.gw.state
                .list_active_gateway_streams()
                .is_empty()
                .then_some(())
        },
    )
    .await;

    sse_reader.abort();
    let events = collected.lock().await;
    for (ev_type, token_id) in [
        ("session_connected", "Zcode"),
        ("session_disconnected", "Zcode"),
        ("session_disconnected", "Antigravity"),
    ] {
        assert!(
            events
                .iter()
                .any(|e| e["type"] == ev_type && e["tokenId"] == token_id),
            "missing {token_id} {ev_type} in {events:?}"
        );
    }

    h.shutdown().await;
}

/// Verifies overview scope isolation, reachability, and cross-scope client aggregation.
#[tokio::test]
async fn overview_topology_scope_reachability_and_metadata() {
    let temp_dir = tempfile::tempdir().unwrap();
    let mk_http = |title: &str, url: &str, enabled: bool| -> UpstreamDef {
        let mut def = http_upstream(url, ShareScope::Global);
        def.title = Some(title.into());
        def.startup_timeout_sec = Some(10);
        def.enabled = enabled;
        def
    };

    let global = GlobalManifest {
        upstreams: IndexMap::from([
            (
                "glob-keep".into(),
                mk_http("Global Keep", "http://127.0.0.1:19901/mcp", true),
            ),
            (
                "glob-excluded".into(),
                mk_http("Global Excluded", "http://127.0.0.1:19902/mcp", true),
            ),
            (
                "shared-srv".into(),
                mk_http("Shared Global", "http://127.0.0.1:19903/mcp", true),
            ),
            (
                "glob-disabled".into(),
                mk_http("Global Disabled", "http://127.0.0.1:19904/mcp", false),
            ),
            (
                "nova-only".into(),
                with_selected(
                    mk_http("NOVA Only", "http://127.0.0.1:19905/mcp", true),
                    &["nova"],
                ),
            ),
            (
                "nova-shared".into(),
                with_selected(
                    mk_http("Shared NOVA", "http://127.0.0.1:19906/mcp", true),
                    &["nova"],
                ),
            ),
            (
                "other-only".into(),
                with_selected(
                    mk_http("Other Only", "http://127.0.0.1:19907/mcp", true),
                    &["other"],
                ),
            ),
        ]),
        ..GlobalManifest::default()
    };
    let nova_manifest = project_manifest("NOVA", temp_dir.path());
    let other_manifest = project_manifest("Other Proj", temp_dir.path());

    let mut cfg = zevan_core::AppConfig::generate_default();
    cfg.entry_tokens.push(make_entry_token(
        "ZCode",
        "zv_ent_zcode_multi_9905",
        Some("zcode"),
        Some("zcode"),
        Some("#2563eb"),
    ));
    let h = TestGatewayHarness::start_custom(
        temp_dir,
        cfg,
        global,
        vec![("nova", nova_manifest), ("other", other_manifest)],
        GatewayStartOptions::default(),
    )
    .await;

    let streams = [
        ("gw-stream-global", None, true, "codex", "Codex", "codex"),
        (
            "gw-stream-nova",
            Some("nova"),
            false,
            "claude-code",
            "Claude Code",
            "claude-code",
        ),
        (
            "gw-stream-zcode-global",
            None,
            true,
            "zcode",
            "ZCode",
            "zcode",
        ),
        (
            "gw-stream-zcode-nova",
            Some("nova"),
            false,
            "zcode",
            "ZCode",
            "zcode",
        ),
    ];
    for (sid, proj, auto, agent, token_name, kind) in streams {
        h.gw.state.register_gateway_stream(
            sid.into(),
            proj.map(Into::into),
            auto,
            None,
            agent.into(),
            Some(token_name.into()),
            Some(kind.into()),
        );
    }

    for (sid, proj, up, tool, ms) in [
        ("sess-zc-global", "", "glob-keep", "old_global_tool", 25),
        ("sess-zc-nova", "nova", "nova-only", "latest_nova_tool", 63),
    ] {
        h.gw.state
            .store
            .record_call(&zevan_core::NewCallRecord {
                session_id: sid,
                project: proj,
                agent: "zcode",
                upstream: up,
                tool,
                duration_ms: ms,
                ..test_call_record_base(zevan_core::CallStatus::Ok)
            })
            .unwrap();
    }

    let ov = h.admin_get("/overview").await;
    assert_eq!(ov["onlineSessions"], 4);
    let online_clients: Vec<&Value> = ov["activeClients"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|c| c["online"] == true)
        .collect();
    assert_eq!(online_clients.len(), 3);

    let find_proj = |id: &str| {
        ov["projects"]
            .as_array()
            .unwrap()
            .iter()
            .find(|p| p["id"] == id)
            .unwrap()
    };
    assert_eq!(find_proj("nova")["name"], "NOVA");
    assert_eq!(find_proj("nova")["upstreamCount"], 2);
    assert_eq!(find_proj("other")["upstreamCount"], 1);

    let servers = ov["servers"].as_array().unwrap();
    let scoped_ids: Vec<&str> = servers
        .iter()
        .map(|s| s["scopedId"].as_str().unwrap())
        .collect();
    for expected in [
        "global/shared-srv",
        "nova/nova-shared",
        "nova/nova-only",
        "other/other-only",
    ] {
        assert!(scoped_ids.contains(&expected));
    }
    let first_proj_idx = servers.iter().position(|s| s["scope"] != "global").unwrap();
    let last_global_idx = servers
        .iter()
        .rposition(|s| s["scope"] == "global")
        .unwrap();
    assert!(last_global_idx < first_proj_idx);

    let global_shared = servers
        .iter()
        .find(|s| s["scopedId"] == "global/shared-srv")
        .unwrap();
    assert!(global_shared["projectId"].is_null());
    assert!(global_shared["projectName"].is_null());
    let nova_srv = servers
        .iter()
        .find(|s| s["scopedId"] == "nova/nova-only")
        .unwrap();
    assert_eq!(nova_srv["projectId"], "nova");
    assert_eq!(nova_srv["projectName"], "NOVA");

    let global_cli = find_client(&ov, "id", "codex");
    assert_eq!(
        str_list(&global_cli["accessibleServerKeys"]),
        vec![
            "global/glob-keep",
            "global/glob-excluded",
            "global/shared-srv",
        ]
    );

    let nova_cli = find_client(&ov, "id", "claude code");
    assert!(nova_cli.get("projectId").is_none());
    assert_eq!(nova_cli["scopes"][0]["scope"], "nova");
    assert_eq!(nova_cli["scopes"][0]["projectId"], "nova");
    assert_eq!(
        str_list(&nova_cli["accessibleServerKeys"]),
        vec!["nova/nova-only", "nova/nova-shared"]
    );

    let zcode_cli = find_client(&ov, "id", "zcode");
    assert_eq!(zcode_cli["name"], "ZCode");
    assert_eq!(zcode_cli["tokenSuffix"], "···9905");
    assert!(zcode_cli.get("projectId").is_none());
    assert!(zcode_cli.get("scopeLabel").is_none());
    assert!(zcode_cli.get("accessibleServerIds").is_none());
    let zcode_scopes: Vec<(&str, &str)> = zcode_cli["scopes"]
        .as_array()
        .unwrap()
        .iter()
        .map(|s| (s["scope"].as_str().unwrap(), s["label"].as_str().unwrap()))
        .collect();
    assert_eq!(zcode_scopes, vec![("global", "Global"), ("nova", "NOVA")]);
    assert_eq!(
        str_list(&zcode_cli["accessibleServerKeys"]),
        vec![
            "global/glob-keep",
            "global/glob-excluded",
            "global/shared-srv",
            "nova/nova-only",
            "nova/nova-shared",
        ]
    );
    assert_eq!(zcode_cli["lastTool"], "latest_nova_tool");
    assert_eq!(zcode_cli["lastLatencyMs"], 63);

    for (sid, _, _, _, _, _) in streams {
        h.gw.state.unregister_gateway_stream(sid, "done");
    }
    h.shutdown().await;
}
