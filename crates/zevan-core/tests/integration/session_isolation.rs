//! Integration tests for freeze-mode stale-snapshot prevention, multi-session isolation,
//! and auto-routing prompt rule semantics / prefix-cache invariance.

use std::{
    fs,
    net::SocketAddr,
    pin::Pin,
    sync::atomic::{AtomicU64, Ordering},
    time::Duration,
};

use futures::{Stream, StreamExt};
use reqwest::StatusCode;
use serde_json::{Value, json};
use zevan_core::{AppConfig, GatewayStartOptions, GlobalManifest, ShareScope};

use crate::harness::{
    TestGatewayHarness, call_tool_result, call_tool_text, connect_agent, http_upstream,
    list_tool_names, make_entry_token, make_tool, parse_mcp_http_response, project_manifest,
    start_dynamic_http_upstream, wait_until, with_selected,
};

type ListenStream = Pin<Box<dyn Stream<Item = Vec<u8>> + Send>>;

struct Client<'a> {
    gw: &'a TestGatewayHarness,
    tok: &'a str,
    name: &'a str,
    seq: AtomicU64,
}

impl<'a> Client<'a> {
    fn next_id(&self) -> u64 {
        self.seq.fetch_add(1, Ordering::Relaxed)
    }

    fn meta(&self) -> Value {
        json!({
            "io.modelcontextprotocol/protocolVersion": "2026-07-28",
            "io.modelcontextprotocol/clientInfo": { "name": self.name, "version": "1.0.0" },
            "io.modelcontextprotocol/clientCapabilities": {}
        })
    }

    async fn send(&self, proj: &str, hdrs: &[(&str, &str)], body: Value) -> reqwest::Response {
        let p = (!proj.is_empty()).then_some(proj);
        let mut req = self
            .gw
            .http
            .post(self.gw.gateway_url(p))
            .bearer_auth(self.tok);
        req = req.header("Accept", "application/json, text/event-stream");
        for (k, v) in hdrs {
            req = req.header(*k, *v);
        }
        req.json(&body).send().await.unwrap()
    }

    async fn rpc(&self, proj: &str, m: &str, mut p: Value) -> Value {
        if let Some(obj) = p.as_object_mut() {
            obj.insert("_meta".into(), self.meta());
        }
        let mut hdrs = vec![("MCP-Protocol-Version", "2026-07-28"), ("Mcp-Method", m)];
        let owned = (m == "tools/call")
            .then(|| p["name"].as_str().map(String::from))
            .flatten();
        if let Some(ref n) = owned {
            hdrs.push(("Mcp-Name", n.as_str()));
        }
        let body = json!({ "jsonrpc": "2.0", "id": self.next_id(), "method": m, "params": p });
        parse_mcp_http_response(self.send(proj, &hdrs, body).await).await
    }

    async fn listen(&self, proj: &str) -> ListenStream {
        let hdrs = [
            ("MCP-Protocol-Version", "2026-07-28"),
            ("Mcp-Method", "subscriptions/listen"),
        ];
        let p = json!({ "notifications": { "toolsListChanged": true }, "_meta": self.meta() });
        let body = json!({
            "jsonrpc": "2.0", "id": self.next_id(), "method": "subscriptions/listen", "params": p
        });
        let resp = self.send(proj, &hdrs, body).await;
        assert_eq!(resp.status(), StatusCode::OK);
        let mut s: ListenStream = Box::pin(resp.bytes_stream().map(|r| r.unwrap().to_vec()));
        assert!(next_frame(&mut s).await.contains("acknowledged"));
        s
    }

    async fn call(&self, name: &str, args: Value) -> Value {
        self.rpc("", "tools/call", json!({ "name": name, "arguments": args }))
            .await
    }

    async fn use_proj(&self, proj: Option<&str>) {
        let r = self
            .call("zevan__use_project", json!({ "project": proj }))
            .await;
        assert_ne!(r["result"]["isError"], true, "mount failed: {r}");
    }

    async fn sess_rpc(&self, sid: &str, m: &str, p: Value) -> Value {
        let b = json!({ "jsonrpc": "2.0", "id": self.next_id(), "method": m, "params": p });
        parse_mcp_http_response(
            self.gw
                .post_mcp_raw(self.tok, &[("Mcp-Session-Id", sid)], b)
                .await,
        )
        .await
    }
}

async fn chk(c: &Client<'_>, proj: &str, specs: &str) {
    has(
        &tool_names(&c.rpc(proj, "tools/list", json!({})).await),
        specs,
    );
}

async fn chk_sess(c: &Client<'_>, sid: &str, specs: &str) {
    has(
        &tool_names(&c.sess_rpc(sid, "tools/list", json!({})).await),
        specs,
    );
}

async fn call_ok(c: &Client<'_>, name: &str, expected: &str) {
    assert_eq!(
        c.call(name, json!({})).await["result"]["content"][0]["text"],
        expected
    );
}

async fn call_err(c: &Client<'_>, name: &str) {
    let r = c.call(name, json!({})).await;
    assert!(r["error"]["message"].as_str().unwrap_or("").contains(name));
}

async fn next_frame(s: &mut ListenStream) -> String {
    let f = tokio::time::timeout(Duration::from_secs(3), s.next()).await;
    String::from_utf8_lossy(&f.unwrap().unwrap()).into_owned()
}

fn tool_names(r: &Value) -> Vec<String> {
    r["result"]["tools"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|t| t["name"].as_str().map(String::from))
        .collect()
}

fn has(tools: &[String], specs: &str) {
    for s in specs.split_whitespace() {
        if let Some(n) = s.strip_prefix('+') {
            assert!(tools.iter().any(|t| t == n), "missing `{n}` in {tools:?}");
        } else if let Some(n) = s.strip_prefix('-') {
            assert!(
                !tools.iter().any(|t| t == n),
                "unexpected `{n}` in {tools:?}"
            );
        }
    }
}

fn instr_of(r: &Value) -> &str {
    r["result"]["instructions"]
        .as_str()
        .or_else(|| r["result"]["serverInfo"]["instructions"].as_str())
        .unwrap_or("")
}

async fn mock_up(tool: &str, desc: &str) -> SocketAddr {
    start_dynamic_http_upstream(vec![make_tool(tool, desc)]).await
}

async fn pending(gw: &TestGatewayHarness) -> Value {
    gw.admin_get("/settings").await["frozenPendingSessions"].clone()
}

async fn wait_count(gw: &TestGatewayHarness, path: &str, key: &str, min: u64, exact: bool) {
    wait_until(
        Duration::from_secs(5),
        Duration::from_millis(25),
        key,
        || async {
            let v = gw.admin_get(path).await[key].as_u64();
            ((exact && v == Some(min)) || (!exact && v >= Some(min))).then_some(())
        },
    )
    .await;
}

async fn put_up(gw: &TestGatewayHarness, name: &str, addr: SocketAddr, projs: &[&str], en: bool) {
    let mut def = with_selected(
        http_upstream(format!("http://{addr}/mcp"), ShareScope::Project),
        projs,
    );
    def.enabled = en;
    let body = json!({ "definition": def });
    let (st, r) = gw
        .admin_json(
            reqwest::Method::PUT,
            &format!("/upstreams/global/{name}"),
            Some(body),
        )
        .await;
    assert_eq!(st, StatusCode::OK, "put {name} failed: {r}");
    if en {
        gw.assert_probe_ok("global", name).await;
    }
}

fn freeze_cfg(specs: &[(&str, &str, &str)]) -> AppConfig {
    let mut cfg = AppConfig::generate_default();
    cfg.freeze_session_tools = true;
    cfg.entry_tokens = specs
        .iter()
        .map(|(l, t, k)| make_entry_token(l, t, Some(k), Some(k), None))
        .collect();
    cfg
}

fn cli<'a>(gw: &'a TestGatewayHarness, tok: &'a str, name: &'a str) -> Client<'a> {
    Client {
        gw,
        tok,
        name,
        seq: AtomicU64::new(1),
    }
}

async fn boot_gw(
    cfg: AppConfig,
    projs: &[(&str, &str)],
    ups: &[(&str, SocketAddr, ShareScope, &[&str])],
) -> TestGatewayHarness {
    let tmp = tempfile::tempdir().unwrap();
    let manifests = projs
        .iter()
        .map(|(p, l)| {
            let dir = tmp.path().join(p);
            fs::create_dir_all(&dir).unwrap();
            (*p, project_manifest(l, &dir))
        })
        .collect();
    let mut global = GlobalManifest::default();
    for (n, a, s, sel) in ups {
        let u = http_upstream(format!("http://{a}/mcp"), *s);
        global.upstreams.insert(
            (*n).into(),
            if sel.is_empty() {
                u
            } else {
                with_selected(u, sel)
            },
        );
    }
    let opts = GatewayStartOptions {
        startup_probe: false,
        offline_recheck: false,
        reconcile_debounce: Some(Duration::from_millis(200)),
        ..Default::default()
    };
    let gw = TestGatewayHarness::start_custom(tmp, cfg, global, manifests, opts).await;
    for (n, _, _, _) in ups {
        gw.assert_probe_ok("global", n).await;
    }
    gw
}

async fn blocked(peer: &rmcp::service::Peer<rmcp::RoleClient>, tool: &str, args: Value) {
    let res = call_tool_result(peer, tool, Some(args)).await;
    assert_eq!(res.is_error, Some(true));
    assert!(
        res.content[0]
            .as_text()
            .unwrap()
            .text
            .contains("is disabled")
    );
}

#[tokio::test]
async fn freeze_mode_stale_views_never_leak_to_new_windows_or_stateless_discover() {
    let glob_addr = mock_up("glob_ping", "Global ping").await;
    let openidea_addr = mock_up("inspect_openidea", "Legacy").await;
    let idea_addr = mock_up("inspect_idea", "New IDEA").await;

    let ag_tok = "zv_ent_isolation_ag_0001";
    let cfg = freeze_cfg(&[("Antigravity", ag_tok, "antigravity")]);
    let ups = [
        ("glob-svc", glob_addr, ShareScope::Global, &[][..]),
        ("openidea", openidea_addr, ShareScope::Project, &["sds"][..]),
    ];
    let gw = boot_gw(cfg, &[("sds", "SDS")], &ups).await;
    let ag = cli(&gw, ag_tok, "antigravity");

    // Window A: 2026-07-28 subscriptions/listen + mount SDS without Mcp-Session-Id.
    let listen_a = ag.listen("").await;
    wait_count(&gw, "/overview", "onlineSessions", 1, true).await;
    ag.use_proj(Some("sds")).await;

    // Window S1: concurrent stateful Mcp-Session-Id session on the same token also mounted on SDS.
    let mut s1 = connect_agent(&gw.gateway_url(None), ag_tok, "antigravity")
        .await
        .unwrap();
    let _ = call_tool_text(
        s1.peer(),
        "zevan__use_project",
        Some(json!({ "project": "sds" })),
    )
    .await;
    let frozen_tools = list_tool_names(s1.peer()).await;
    has(&frozen_tools, "+openidea__inspect_openidea");
    assert_eq!(gw.admin_get("/overview").await["onlineSessions"], 2);

    put_up(&gw, "openidea", openidea_addr, &["sds"], false).await;
    put_up(&gw, "idea", idea_addr, &["sds"], true).await;
    wait_count(&gw, "/settings", "frozenPendingSessions", 2, false).await;
    assert_eq!(pending(&gw).await, 2);

    // 1. Existing stateful session preserves its frozen view, while disabled `openidea` calls fail.
    assert_eq!(list_tool_names(s1.peer()).await, frozen_tools);
    blocked(s1.peer(), "openidea__inspect_openidea", json!({})).await;
    let dis_a = json!({ "tool": "openidea__inspect_openidea", "arguments": {} });
    blocked(s1.peer(), "zevan__call_tool", dis_a).await;
    let meta_ok = json!({ "tool": "idea__inspect_idea", "arguments": {} });
    let meta_txt = call_tool_text(s1.peer(), "zevan__call_tool", Some(meta_ok)).await;
    assert_eq!(meta_txt, "called:inspect_idea");

    // 2. Single-window stateless discovery, listing, and direct tools/call rebuild cleanly under freeze.
    let d1 = ag.rpc("", "server/discover", json!({})).await;
    let i1 = instr_of(&d1);
    assert!(!i1.is_empty() && !i1.contains("openidea") && i1.contains("idea"));
    chk(&ag, "", "+idea__inspect_idea -openidea__inspect_openidea").await;
    call_ok(&ag, "idea__inspect_idea", "called:inspect_idea").await;
    call_err(&ag, "openidea__inspect_openidea").await;
    assert_eq!(pending(&gw).await, 2);

    // 3. New Window B opening subscriptions/listen starts fresh in global scope, never leaking frozen SDS.
    let listen_b = ag.listen("").await;
    wait_count(&gw, "/overview", "onlineSessions", 3, true).await;
    let d2 = ag.rpc("", "server/discover", json!({})).await;
    let i2 = instr_of(&d2);
    assert!(!i2.contains("openidea") && i2.contains("idea"));
    let win_b_spec = "+glob-svc__glob_ping -openidea__inspect_openidea -idea__inspect_idea";
    chk(&ag, "", win_b_spec).await;

    drop((listen_a, listen_b));
    let _ = s1.close().await;
    gw.shutdown().await;
}

async fn start_alpha_beta_harness(cfg: AppConfig) -> (TestGatewayHarness, SocketAddr, SocketAddr) {
    let (g, a, b) = (
        mock_up("glob_op", "G").await,
        mock_up("alpha_op", "A").await,
        mock_up("beta_op", "B").await,
    );
    let ups = [
        ("glob-svc", g, ShareScope::Global, &[][..]),
        ("alpha-svc", a, ShareScope::Project, &["alpha"][..]),
        ("beta-svc", b, ShareScope::Project, &["beta"][..]),
    ];
    (
        boot_gw(cfg, &[("alpha", "Alpha"), ("beta", "Beta")], &ups).await,
        a,
        b,
    )
}

#[tokio::test]
async fn concurrent_stateful_sessions_and_listen_windows_stay_isolated() {
    let tok = "zv_ent_isolation_cursor_0001";
    let (gw, alpha_addr, _) =
        start_alpha_beta_harness(freeze_cfg(&[("Cursor", tok, "cursor")])).await;
    let cur = cli(&gw, tok, "cursor");

    let sid_1 = gw.init_mcp_session(tok, "cursor", "1.0.0", true).await;
    let sid_2 = gw.init_mcp_session(tok, "cursor", "1.0.0", true).await;
    let listen_1 = cur.listen("").await;

    let mount = |p: Value| json!({ "name": "zevan__use_project", "arguments": { "project": p } });
    let r1 = cur
        .sess_rpc(&sid_1, "tools/call", mount(json!("alpha")))
        .await;
    let r2 = cur
        .sess_rpc(&sid_2, "tools/call", mount(json!("beta")))
        .await;
    assert!(r1["result"]["isError"] != true && r2["result"]["isError"] != true);

    chk_sess(&cur, &sid_1, "+alpha-svc__alpha_op -beta-svc__beta_op").await;
    chk_sess(&cur, &sid_2, "+beta-svc__beta_op -alpha-svc__alpha_op").await;
    chk(&cur, "", "-alpha-svc__alpha_op -beta-svc__beta_op").await;

    // Resetting session 1 to global must leave session 2's beta binding untouched.
    let _ = cur.sess_rpc(&sid_1, "tools/call", mount(Value::Null)).await;
    chk_sess(&cur, &sid_1, "-alpha-svc__alpha_op").await;
    chk_sess(&cur, &sid_2, "+beta-svc__beta_op").await;

    // Mount listen_1 on alpha, freeze via config edit, then open listen_2 -> starts clean at global.
    cur.use_proj(Some("alpha")).await;
    put_up(&gw, "alpha-svc", alpha_addr, &["alpha"], false).await;
    wait_count(&gw, "/settings", "frozenPendingSessions", 1, false).await;

    let listen_2 = cur.listen("").await;
    chk(
        &cur,
        "",
        "+glob-svc__glob_op -alpha-svc__alpha_op -beta-svc__beta_op",
    )
    .await;

    drop((listen_1, listen_2));
    gw.shutdown().await;
}

#[tokio::test]
async fn naming_prompt_auto_mount_rules_and_cross_project_prefix_invariance() {
    let (gw, _, _) = start_alpha_beta_harness(AppConfig::generate_default()).await;
    let instr = |c: &rmcp::service::RunningService<rmcp::RoleClient, _>| {
        c.peer()
            .peer_info()
            .and_then(|i| i.instructions.clone())
            .unwrap_or_default()
    };
    let mut cli_a = connect_agent(&gw.gateway_url(None), &gw.entry_token, "codex")
        .await
        .unwrap();
    let instr_a = instr(&cli_a);

    for e in [
        "[Required Project Mount]",
        "immediately call `zevan__use_project` once at the start of the session",
        "without waiting for a reminder or asking the user first",
        "search for or load and call `zevan__use_project` directly",
        "[Pre-Workaround Check]",
        "[Avoid Unrelated Mounting]",
        "outside every registered project root in `<project_index>`",
        "[Direct Invocation & Fallback-Only `zevan__call_tool`]",
    ] {
        assert!(instr_a.contains(e), "missing `{e}` in: {instr_a}");
    }
    for f in ["Do not pre-mount", "ordinary file edits", "casual chat"] {
        assert!(!instr_a.contains(f), "unexpected `{f}` in: {instr_a}");
    }

    let use_desc = |ts: &[rmcp::model::Tool]| -> String {
        ts.iter()
            .find(|t| t.name.as_ref() == "zevan__use_project")
            .and_then(|t| t.description.as_deref())
            .unwrap()
            .into()
    };
    let desc_global = use_desc(&cli_a.peer().list_all_tools().await.unwrap());
    assert!(
        desc_global.contains("[Required Project Mount]")
            && !desc_global.contains("Do not pre-mount")
    );

    for proj in ["alpha", "beta"] {
        let _ = call_tool_text(
            cli_a.peer(),
            "zevan__use_project",
            Some(json!({ "project": proj })),
        )
        .await;
        assert_eq!(
            use_desc(&cli_a.peer().list_all_tools().await.unwrap()),
            desc_global
        );
    }

    let mut cli_b = connect_agent(&gw.gateway_url(None), &gw.entry_token, "codex")
        .await
        .unwrap();
    assert_eq!(instr(&cli_b), instr_a);
    let _ = cli_a.close().await;
    let _ = cli_b.close().await;
    gw.shutdown().await;
}

#[tokio::test]
async fn frozen_unmount_continuity_and_pure_inline_isolation() {
    let (sub_tok, inl_tok) = ("zv_ent_unmount_sub_0001", "zv_ent_pure_inline_0001");
    let cfg = freeze_cfg(&[
        ("Antigravity", sub_tok, "antigravity"),
        ("Cursor", inl_tok, "cursor"),
    ]);
    let (gw, alpha_addr, beta_addr) = start_alpha_beta_harness(cfg).await;
    let alpha_new = mock_up("alpha_new_op", "New Alpha").await;
    let (sub, inl) = (
        cli(&gw, sub_tok, "antigravity"),
        cli(&gw, inl_tok, "cursor"),
    );

    // Part A: frozen Subscription + stateless direct tools/call followed by zevan__use_project(null).
    let mut listen_sub = sub.listen("").await;
    sub.use_proj(Some("alpha")).await;
    put_up(&gw, "alpha-svc", alpha_addr, &["alpha"], false).await;
    put_up(&gw, "alpha-new", alpha_new, &["alpha"], true).await;
    wait_count(&gw, "/settings", "frozenPendingSessions", 1, false).await;

    call_ok(&sub, "alpha-new__alpha_new_op", "called:alpha_new_op").await;
    call_err(&sub, "alpha-svc__alpha_op").await;
    assert_eq!(pending(&gw).await, 1);

    sub.use_proj(None).await;
    let frame = next_frame(&mut listen_sub).await;
    assert!(frame.contains("notifications/tools/list_changed"));
    assert_eq!(pending(&gw).await, 0);
    let post_spec = "+glob-svc__glob_op -alpha-new__alpha_new_op -alpha-svc__alpha_op";
    chk(&sub, "", post_spec).await;
    drop(listen_sub);

    // Part B: pure stateless Inline (no subscriptions/listen) project switching & freeze isolation.
    inl.use_proj(Some("beta")).await;
    chk(&inl, "", "+beta-svc__beta_op").await;
    put_up(&gw, "beta-svc", beta_addr, &["beta"], false).await;
    wait_count(&gw, "/settings", "frozenPendingSessions", 1, false).await;

    chk(&inl, "", "+glob-svc__glob_op -beta-svc__beta_op").await;
    assert_eq!(pending(&gw).await, 1);

    inl.use_proj(Some("alpha")).await;
    assert_eq!(pending(&gw).await, 0);
    chk(&inl, "", "+alpha-new__alpha_new_op -beta-svc__beta_op").await;

    inl.use_proj(None).await;
    chk(&inl, "", "+glob-svc__glob_op -alpha-new__alpha_new_op").await;
    gw.shutdown().await;
}

#[tokio::test]
async fn explicit_project_gateway_isolates_frozen_persistent_and_stateless_tools_list() {
    let (sub_tok, sf_tok) = ("zv_ent_proj_sub_0001", "zv_ent_proj_stateful_0001");
    let cfg = freeze_cfg(&[("Cursor", sub_tok, "cursor"), ("Codex", sf_tok, "codex")]);
    let (gw, alpha_addr, _) = start_alpha_beta_harness(cfg).await;
    let extra_addr = mock_up("extra_op", "Extra alpha").await;
    let sub = cli(&gw, sub_tok, "cursor");

    let listen_alpha = sub.listen("alpha").await;
    let mut sf_alpha = connect_agent(&gw.gateway_url(Some("alpha")), sf_tok, "codex")
        .await
        .unwrap();
    wait_count(&gw, "/overview", "onlineSessions", 2, true).await;

    let init = list_tool_names(sf_alpha.peer()).await;
    has(
        &init,
        "+alpha-svc__alpha_op -glob-svc__glob_op -zevan__use_project -beta-svc__beta_op",
    );

    put_up(&gw, "alpha-extra", extra_addr, &["alpha"], true).await;
    put_up(&gw, "alpha-svc", alpha_addr, &["alpha"], false).await;
    wait_count(&gw, "/settings", "frozenPendingSessions", 2, false).await;
    assert_eq!(list_tool_names(sf_alpha.peer()).await, init);

    // Concurrent stateless 2026-07-28 tools/list across /gateway?project=alpha, /gateway, and /gateway?project=beta.
    let cases = [
        (
            "alpha",
            "+alpha-extra__extra_op -glob-svc__glob_op -alpha-svc__alpha_op -zevan__use_project",
        ),
        (
            "",
            "+glob-svc__glob_op +zevan__use_project -alpha-extra__extra_op -beta-svc__beta_op",
        ),
        (
            "beta",
            "+beta-svc__beta_op -glob-svc__glob_op -alpha-extra__extra_op -zevan__use_project",
        ),
    ];
    for (p, spec) in cases {
        chk(&sub, p, spec).await;
    }
    assert_eq!(pending(&gw).await, 2);

    drop(listen_alpha);
    let _ = sf_alpha.close().await;
    gw.shutdown().await;
}
