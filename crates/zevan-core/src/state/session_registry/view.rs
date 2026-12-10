//! Project rename migration and auto-routing project switch write-back primitives.

use std::{
    sync::{
        Arc,
        atomic::{AtomicI64, AtomicU64},
    },
    time::Instant,
};

use chrono::Utc;
use rmcp::{Peer, RoleServer, service::SubscriptionSink};

use crate::{api::dto::GatewayEvent, config::ToolsModeOverride, naming::SessionView};

use super::{
    ActiveSession, SessionContext, SessionRegistration, SessionRegistry, build_client_id,
    build_inline_session_id, canonical_client_identity,
};

/// Result of an auto-routing project switch.
pub(crate) struct AutoSwitchOutcome {
    pub handles: AutoSessionNotifyHandles,
    pub created_inline_id: Option<String>,
    pub connected_event: Option<GatewayEvent>,
    pub cleared_pending: bool,
}

/// Constructs a stateless inline session record.
pub(super) fn make_inline_session(
    reg: SessionRegistration,
    now_ts: i64,
    now_inst: Instant,
    view: Arc<SessionView>,
    view_epoch: u64,
) -> ActiveSession {
    ActiveSession {
        id: reg.id,
        project: reg.ctx.project,
        auto_mode: reg.ctx.auto_mode,
        tools_override: reg.ctx.tools_override,
        agent: reg.ctx.agent,
        token_name: reg.ctx.token_name,
        client_kind: reg.ctx.client_kind,
        client_name: reg.client_name,
        client_version: reg.client_version,
        started_at: now_ts,
        started_instant: now_inst,
        last_active_ts: AtomicI64::new(now_ts),
        last_active_offset_ms: AtomicU64::new(0),
        has_opened_stream: false,
        active_streams: 0,
        stream_disconnected_at: None,
        is_inline_stateless: true,
        peer: None,
        subscription_sink: None,
        view,
        view_epoch,
        has_pending_tool_update: false,
    }
}

/// Notification handles collected after an auto-routing project switch.
#[derive(Default)]
pub struct AutoSessionNotifyHandles {
    pub peers: Vec<Peer<RoleServer>>,
    pub subscription_sinks: Vec<SubscriptionSink>,
}

/// Parameters for switching the active project of an auto-routing session.
pub struct AutoProjectSwitchParams<'a> {
    pub session_id: &'a str,
    pub agent: &'a str,
    pub raw_client_name: &'a str,
    pub token_name: Option<&'a str>,
    pub client_kind: Option<&'a str>,
    pub target_project: Option<String>,
    pub tools_override: ToolsModeOverride,
    pub new_view: Arc<SessionView>,
}

/// Switches the active project binding of an auto-routing session and its streams.
pub(super) fn set_auto_session_project(
    reg: &SessionRegistry,
    params: AutoProjectSwitchParams<'_>,
) -> AutoSwitchOutcome {
    let now_ts = Utc::now().timestamp();
    let now_inst = Instant::now();
    let canonical_name = canonical_client_identity(params.token_name, params.agent).to_string();
    let base_client_id = build_client_id(&canonical_name, None);
    let next_client_id = build_client_id(&canonical_name, params.target_project.as_deref());

    let mut handles = AutoSessionNotifyHandles::default();
    let mut any_changed = false;
    let mut cleared_pending = false;
    let mut matched_session = false;
    let mut effective_session_id = params.session_id.to_string();
    let switch_epoch = reg.next_view_epoch();

    let mut apply_to_session = |sess: &mut ActiveSession| {
        matched_session = true;
        effective_session_id = sess.id.clone();
        any_changed |= sess.project != params.target_project;
        cleared_pending |= std::mem::take(&mut sess.has_pending_tool_update);
        sess.project = params.target_project.clone();
        sess.tools_override = params.tools_override;
        sess.view = params.new_view.clone();
        sess.view_epoch = switch_epoch;
        sess.touch_at(now_ts, now_inst);
        if let Some(ref peer) = sess.peer {
            handles.peers.push(peer.clone());
        }
        if let Some(ref sink) = sess.subscription_sink {
            handles.subscription_sinks.push(sink.clone());
        }
    };

    {
        let mut sessions = reg.sessions.write();
        if let Some(sess) = sessions.get_mut(params.session_id).filter(|s| s.auto_mode) {
            apply_to_session(sess);
        } else {
            for sess in sessions.values_mut() {
                if sess.auto_mode && sess.base_client_id() == base_client_id {
                    apply_to_session(sess);
                }
            }
        }
    }

    let (matched_stream, stream_changed, stream_sid) = reg.sync_auto_streams_project(
        &base_client_id,
        &next_client_id,
        &params.target_project,
        matched_session.then_some(effective_session_id.as_str()),
        now_ts,
    );
    any_changed |= stream_changed;
    if !matched_session && let Some(sid) = stream_sid {
        effective_session_id = sid;
    }

    let mut created_inline_id = None;
    if !matched_session && !matched_stream {
        let inline_id = build_inline_session_id(&base_client_id);
        effective_session_id = inline_id.clone();
        any_changed = true;
        reg.sessions.write().insert(
            inline_id.clone(),
            make_inline_session(
                SessionRegistration {
                    id: inline_id.clone(),
                    ctx: SessionContext {
                        project: params.target_project.clone(),
                        auto_mode: true,
                        agent: params.agent.to_string(),
                        token_name: params.token_name.map(String::from),
                        client_kind: params.client_kind.map(String::from),
                        tools_override: params.tools_override,
                    },
                    client_name: params.raw_client_name.to_string(),
                    client_version: String::new(),
                },
                now_ts,
                now_inst,
                params.new_view,
                switch_epoch,
            ),
        );
        created_inline_id = Some(inline_id);
    }

    let connected_event = if any_changed {
        reg.record_recent_activity(
            &next_client_id,
            params.target_project.as_deref(),
            params.agent,
            params.token_name,
            params.client_kind,
            now_ts,
        );
        Some(GatewayEvent::session_connected(
            effective_session_id,
            next_client_id,
            canonical_name,
            params.token_name.map(String::from),
            params.target_project,
        ))
    } else {
        None
    };

    AutoSwitchOutcome {
        handles,
        created_inline_id,
        connected_event,
        cleared_pending,
    }
}

/// Migrates project IDs across sessions, streams, and recent activity after a project rename.
pub(super) fn migrate_renamed_project(reg: &SessionRegistry, old_id: &str, new_id: &str) {
    {
        let rename_epoch = reg.next_view_epoch();
        let mut sessions = reg.sessions.write();
        let mut rekeyed = Vec::new();
        for (key, sess) in sessions.iter_mut() {
            if sess.project.as_deref() == Some(old_id) {
                sess.project = Some(new_id.to_string());
                sess.view_epoch = rename_epoch;
                if sess.is_inline_stateless && !sess.auto_mode {
                    let new_inline_id = format!("inline:{}", sess.client_id());
                    if key != &new_inline_id {
                        rekeyed.push((key.clone(), new_inline_id));
                    }
                }
            }
        }
        for (old_key, new_key) in rekeyed {
            if let Some(mut sess) = sessions.remove(&old_key) {
                sess.id = new_key.clone();
                sessions.insert(new_key, sess);
            }
        }
    }

    {
        let mut streams = reg.gateway_streams.write();
        for st in streams.values_mut() {
            if st.project.as_deref() == Some(old_id) {
                st.project = Some(new_id.to_string());
                let canonical = canonical_client_identity(st.token_name.as_deref(), &st.agent);
                st.client_id = build_client_id(canonical, Some(new_id));
            }
        }
    }

    {
        let mut recent = reg.recent_gateway_activity.write();
        let old_keys: Vec<String> = recent
            .iter()
            .filter_map(|(k, rec)| (rec.project.as_deref() == Some(old_id)).then_some(k.clone()))
            .collect();
        for old_key in old_keys {
            if let Some(mut rec) = recent.remove(&old_key) {
                rec.project = Some(new_id.to_string());
                let canonical = canonical_client_identity(rec.token_name.as_deref(), &rec.agent);
                let new_cid = build_client_id(canonical, Some(new_id));
                rec.client_id = new_cid.clone();
                recent
                    .entry(new_cid)
                    .and_modify(|e| e.last_seen_at = e.last_seen_at.max(rec.last_seen_at))
                    .or_insert(rec);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::super::reconcile::{collect_recompute_inputs, prepare_recompute_updates};
    use super::*;
    use crate::{
        config::{
            ConfigSnapshot, DataPaths, GlobalManifest, ProjectManifest, TransportKind, UpstreamDef,
            save_versioned_json,
        },
        naming::{AUTO_USE_PROJECT_TOOL, build_session_view_for_context},
        store::{CallStatus, CatalogEntry, NewCallRecord, ZevanStore},
    };
    use indexmap::IndexMap;
    use rmcp::model::Tool;
    use serde_json::{Map, Value, json};

    fn make_object_schema(keys_in_order: &[(&str, Value)]) -> Arc<Map<String, Value>> {
        let mut props = Map::new();
        for (k, v) in keys_in_order {
            props.insert((*k).to_string(), v.clone());
        }
        let mut root = Map::new();
        root.insert("properties".into(), Value::Object(props));
        root.insert("type".into(), json!("object"));
        Arc::new(root)
    }

    fn http_upstream(port: u16) -> UpstreamDef {
        UpstreamDef {
            transport: TransportKind::Http,
            url: Some(format!("http://127.0.0.1:{port}/mcp")),
            enabled: true,
            ..Default::default()
        }
    }

    fn setup_fixture() -> (tempfile::TempDir, DataPaths, ConfigSnapshot, ZevanStore) {
        let tmp = tempfile::tempdir().unwrap();
        let paths = DataPaths::from_root(tmp.path().to_path_buf());
        paths.ensure_dirs().unwrap();
        let _ = ConfigSnapshot::load_or_init(&paths).unwrap();

        let mut g_ups = IndexMap::new();
        g_ups.insert("glob-svc".into(), http_upstream(18911));
        let mut p_def = http_upstream(18912);
        p_def.project_scope = crate::config::ProjectScope::selected(["alpha"]);
        g_ups.insert("proj-svc".into(), p_def);
        save_versioned_json(
            &paths.global_file,
            &paths.backups_dir,
            "global",
            None,
            &GlobalManifest {
                upstreams: g_ups,
                ..Default::default()
            },
        )
        .unwrap();

        save_versioned_json(
            &paths.project_file("alpha"),
            &paths.backups_dir,
            "alpha",
            None,
            &ProjectManifest {
                name: "Alpha".into(),
                root: tmp.path().to_string_lossy().to_string(),
                description: Some("数据检索".into()),
                ..Default::default()
            },
        )
        .unwrap();

        let snap = ConfigSnapshot::load_strict(&paths).unwrap();
        let store = ZevanStore::open(&paths.db_file).unwrap();
        (tmp, paths, snap, store)
    }

    #[test]
    fn catalog_and_session_view_canonicalize_tool_order_and_schema_keys() {
        let (_tmp, _paths, snap, store) = setup_fixture();
        let def = snap.global.data.upstreams.get("glob-svc").unwrap();
        let fp = snap
            .catalog_fingerprint_for("global", "glob-svc", def, None)
            .into_owned();

        let t_a_1 = Tool::new(
            "alpha_get",
            "get alpha",
            make_object_schema(&[
                ("z_key", json!({"type": "string"})),
                ("a_key", json!({"type": "number"})),
            ]),
        );
        let t_b_1 = Tool::new(
            "zeta_list",
            "list zeta",
            make_object_schema(&[
                ("b_key", json!({"type": "boolean"})),
                ("a_key", json!({"type": "string"})),
            ]),
        );
        store
            .upsert_catalog(&CatalogEntry {
                fingerprint: fp.clone(),
                upstream: "glob-svc".into(),
                project: String::new(),
                fetched_at: 100,
                server_info: None,
                instructions: None,
                tools: vec![t_b_1, t_a_1],
            })
            .unwrap();

        let view_1 = build_session_view_for_context(&snap, &store, None, "claude-code", true);
        let json_1 = serde_json::to_string(&view_1.tools).unwrap();

        // Simulate a third-party upstream returning reversed tool and schema key order after waking
        let t_a_2 = Tool::new(
            "alpha_get",
            "get alpha",
            make_object_schema(&[
                ("a_key", json!({"type": "number"})),
                ("z_key", json!({"type": "string"})),
            ]),
        );
        let t_b_2 = Tool::new(
            "zeta_list",
            "list zeta",
            make_object_schema(&[
                ("a_key", json!({"type": "string"})),
                ("b_key", json!({"type": "boolean"})),
            ]),
        );
        store
            .upsert_catalog(&CatalogEntry {
                fingerprint: fp,
                upstream: "glob-svc".into(),
                project: String::new(),
                fetched_at: 200,
                server_info: None,
                instructions: None,
                tools: vec![t_a_2, t_b_2],
            })
            .unwrap();

        let view_2 = build_session_view_for_context(&snap, &store, None, "claude-code", true);
        let json_2 = serde_json::to_string(&view_2.tools).unwrap();
        assert_eq!(view_1.tools, view_2.tools);
        assert_eq!(json_1, json_2);

        let names: Vec<&str> = view_2.tools.iter().map(|t| t.name.as_ref()).collect();
        assert_eq!(
            names,
            vec![
                "zevan__use_project",
                "zevan__call_tool",
                "glob-svc__alpha_get",
                "glob-svc__zeta_list"
            ]
        );
        // Verify nested properties keys are sorted alphabetically
        let alpha_tool = &view_2.tools[2];
        let props = alpha_tool
            .input_schema
            .get("properties")
            .unwrap()
            .as_object()
            .unwrap();
        let prop_keys: Vec<&str> = props.keys().map(String::as_str).collect();
        assert_eq!(prop_keys, vec!["a_key", "z_key"]);
    }

    #[test]
    fn online_session_freezes_project_index_across_call_frequency_drift() {
        let (_tmp, paths, snap, store) = setup_fixture();
        let pdef = snap.global.data.upstreams.get("proj-svc").unwrap();
        let pfp = snap
            .catalog_fingerprint_for("global", "proj-svc", pdef, None)
            .into_owned();
        let empty_schema = Arc::new(Map::new());

        // Create more than 6 tools so sample truncation applies and frequency shifts fresh session order
        let tools: Vec<Tool> = [
            "query_a",
            "search_b",
            "list_c",
            "get_d",
            "read_e",
            "view_f",
            "drop_legacy",
        ]
        .into_iter()
        .map(|name| Tool::new(name, name, empty_schema.clone()))
        .collect();
        store
            .upsert_catalog(&CatalogEntry {
                fingerprint: pfp,
                upstream: "proj-svc".into(),
                project: String::new(),
                fetched_at: 100,
                server_info: None,
                instructions: None,
                tools,
            })
            .unwrap();

        let reg = SessionRegistry::new();
        let initial_view = build_session_view_for_context(&snap, &store, None, "claude-code", true);
        let initial_desc = initial_view
            .tools
            .iter()
            .find(|t| t.name.as_ref() == AUTO_USE_PROJECT_TOOL)
            .and_then(|t| t.description.as_deref())
            .unwrap()
            .to_string();
        assert!(!initial_desc.contains("drop_legacy"));

        reg.register_persistent(
            SessionRegistration::new(
                "sess-online".into(),
                SessionContext::new(
                    None,
                    true,
                    "claude-code".into(),
                    Some("default".into()),
                    Some("claude-code".into()),
                ),
                "claude-code".into(),
                "1.0".into(),
            ),
            None,
            initial_view,
        );

        // Record many recent drop_legacy calls to shift the 30-day frequency ranking
        for _ in 0..8 {
            store
                .record_call(&NewCallRecord {
                    session_id: "sess-online",
                    project: "alpha",
                    agent: "claude-code",
                    upstream: "proj-svc",
                    tool: "drop_legacy",
                    duration_ms: 12,
                    status: CallStatus::Ok,
                    error: None,
                    request_json: None,
                    response_json: None,
                    request_bytes: None,
                    response_bytes: None,
                    request_truncated: false,
                    response_truncated: false,
                })
                .unwrap();
        }

        // Active session recomputation must freeze the original project_index without triggering list_changed
        let updates =
            prepare_recompute_updates(collect_recompute_inputs(&reg, &snap), &snap, &store);
        assert_eq!(updates.len(), 1);
        assert!(!updates[0].changed);
        let recomputed_desc = updates[0]
            .new_view
            .tools
            .iter()
            .find(|t| t.name.as_ref() == AUTO_USE_PROJECT_TOOL)
            .and_then(|t| t.description.as_deref())
            .unwrap();
        assert_eq!(recomputed_desc, initial_desc);

        // Fresh sessions observe the updated 30-day call frequencies and include drop_legacy
        let fresh_view = build_session_view_for_context(&snap, &store, None, "claude-code", true);
        let fresh_desc = fresh_view
            .tools
            .iter()
            .find(|t| t.name.as_ref() == AUTO_USE_PROJECT_TOOL)
            .and_then(|t| t.description.as_deref())
            .unwrap();
        assert!(fresh_desc.contains("drop_legacy"));

        // Genuine project description edits unfreeze and refresh project_index with changed=true
        let pdoc = snap.projects.get("alpha").unwrap();
        let mut updated_proj = pdoc.data.clone();
        updated_proj.description = Some("核心风控与数据检索".into());
        save_versioned_json(
            &paths.project_file("alpha"),
            &paths.backups_dir,
            "alpha",
            Some(&pdoc.revision),
            &updated_proj,
        )
        .unwrap();
        let next_snap = ConfigSnapshot::load_strict(&paths).unwrap();
        let next_updates = prepare_recompute_updates(
            collect_recompute_inputs(&reg, &next_snap),
            &next_snap,
            &store,
        );
        assert_eq!(next_updates.len(), 1);
        assert!(next_updates[0].changed);
        let next_desc = next_updates[0]
            .new_view
            .tools
            .iter()
            .find(|t| t.name.as_ref() == AUTO_USE_PROJECT_TOOL)
            .and_then(|t| t.description.as_deref())
            .unwrap();
        assert!(next_desc.contains("核心风控与数据检索"));
        assert!(next_desc.contains("drop_legacy"));
    }

    #[test]
    fn offline_recovery_pushes_list_changed_only_when_tools_change() {
        let (_tmp, _paths, snap, store) = setup_fixture();
        let def = snap.global.data.upstreams.get("glob-svc").unwrap();
        let fp = snap
            .catalog_fingerprint_for("global", "glob-svc", def, None)
            .into_owned();
        let empty_schema = Arc::new(Map::new());

        store
            .upsert_catalog(&CatalogEntry {
                fingerprint: fp.clone(),
                upstream: "glob-svc".into(),
                project: String::new(),
                fetched_at: 100,
                server_info: None,
                instructions: None,
                tools: vec![Tool::new("ping", "ping tool", empty_schema.clone())],
            })
            .unwrap();

        let reg = SessionRegistry::new();
        let initial_view = build_session_view_for_context(&snap, &store, None, "claude-code", true);
        reg.register_persistent(
            SessionRegistration::new(
                "sess-recover".into(),
                SessionContext::new(
                    None,
                    true,
                    "claude-code".into(),
                    Some("default".into()),
                    Some("claude-code".into()),
                ),
                "claude-code".into(),
                "1.0".into(),
            ),
            None,
            initial_view,
        );

        // Simulate an offline service recovering with identical tools: must not emit list_changed
        store
            .upsert_catalog(&CatalogEntry {
                fingerprint: fp.clone(),
                upstream: "glob-svc".into(),
                project: String::new(),
                fetched_at: 200,
                server_info: None,
                instructions: None,
                tools: vec![Tool::new("ping", "ping tool", empty_schema.clone())],
            })
            .unwrap();
        let unchanged =
            prepare_recompute_updates(collect_recompute_inputs(&reg, &snap), &snap, &store);
        assert_eq!(unchanged.len(), 1);
        assert!(!unchanged[0].changed);

        // When recovery genuinely adds a new tool: must mark changed and emit list_changed
        store
            .upsert_catalog(&CatalogEntry {
                fingerprint: fp,
                upstream: "glob-svc".into(),
                project: String::new(),
                fetched_at: 300,
                server_info: None,
                instructions: None,
                tools: vec![
                    Tool::new("ping", "ping tool", empty_schema.clone()),
                    Tool::new("pong", "pong tool", empty_schema),
                ],
            })
            .unwrap();
        let changed =
            prepare_recompute_updates(collect_recompute_inputs(&reg, &snap), &snap, &store);
        assert_eq!(changed.len(), 1);
        assert!(changed[0].changed);
    }

    #[test]
    fn auto_switch_preserves_raw_client_name_identity_parity() {
        let (_tmp, paths, _snap, store) = setup_fixture();
        let mut cfg = crate::config::AppConfig::generate_default();
        cfg.on_demand_tool_discovery = true;
        cfg.on_demand_tool_threshold = 1;
        save_versioned_json(&paths.config_file, &paths.backups_dir, "config", None, &cfg).unwrap();

        let mut global = GlobalManifest::default();
        let mut restricted = http_upstream(19105);
        restricted.project_scope = crate::config::ProjectScope::selected(["alpha"]);
        restricted.agents.only = vec!["custom-bot".into()];
        global
            .upstreams
            .insert("alpha-only".into(), restricted.clone());
        save_versioned_json(
            &paths.global_file,
            &paths.backups_dir,
            "global",
            None,
            &global,
        )
        .unwrap();

        let snap = ConfigSnapshot::load_strict(&paths).unwrap();
        let alpha_root = snap.projects["alpha"].data.root.as_str();
        let (rt_scope, rt_root) = restricted.effective_runtime_scope(Some(("alpha", alpha_root)));
        let fp = snap
            .catalog_fingerprint_for(rt_scope, "alpha-only", &restricted, rt_root)
            .into_owned();
        let empty_schema = Arc::new(Map::new());
        store
            .upsert_catalog(&CatalogEntry {
                fingerprint: fp,
                upstream: "alpha-only".into(),
                project: crate::config::catalog_scope_key(rt_scope).to_string(),
                fetched_at: 100,
                server_info: None,
                instructions: None,
                tools: vec![
                    Tool::new("t1", "tool 1", empty_schema.clone()),
                    Tool::new("t2", "tool 2", empty_schema),
                ],
            })
            .unwrap();

        // Simulate a session where `agent` ("unknown") differs from `raw_client_name` ("custom-bot")
        let visibility_agent =
            snap.config
                .data
                .resolve_session_visibility_id(None, None, "custom-bot", "unknown");
        assert_eq!(visibility_agent, "custom-bot");

        let switched_view = Arc::new(build_session_view_for_context(
            &snap,
            &store,
            Some("alpha"),
            &visibility_agent,
            true,
        ));
        assert!(switched_view.mapping.contains_key("alpha-only__t1"));

        let reg = SessionRegistry::new();
        let outcome = set_auto_session_project(
            &reg,
            AutoProjectSwitchParams {
                session_id: "inline:unknown",
                agent: "unknown",
                raw_client_name: "custom-bot",
                token_name: None,
                client_kind: None,
                target_project: Some("alpha".into()),
                tools_override: ToolsModeOverride::Auto,
                new_view: switched_view,
            },
        );
        assert!(outcome.created_inline_id.is_some());

        let inputs = collect_recompute_inputs(&reg, &snap);
        assert_eq!(inputs.len(), 1);
        assert_eq!(inputs[0].client_name, "custom-bot");
        assert_eq!(inputs[0].visibility_agent, "custom-bot");

        let updates = prepare_recompute_updates(inputs, &snap, &store);
        assert_eq!(updates.len(), 1);
        assert!(
            !updates[0].changed,
            "recompute must match switch_auto_session_project view identically"
        );
        assert!(updates[0].new_view.mapping.contains_key("alpha-only__t1"));
    }
}
