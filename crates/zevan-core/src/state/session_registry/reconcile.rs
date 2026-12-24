//! Three-phase session view recomputation, freeze-flag syncing, and deleted-project stream fallback.

use std::{collections::HashMap, sync::Arc};

use rmcp::{Peer, RoleServer, service::SubscriptionSink};

use crate::{
    api::dto::GatewayEvent,
    config::{ConfigSnapshot, ToolsModeOverride},
    naming::{FrozenProjectIndex, SessionView, SessionViewBuilderCache},
    store::ZevanStore,
};

use super::{SessionRegistry, canonical_client_identity};

impl SessionRegistry {
    /// Replaces a single session's cached tool view after on-demand auto-activation probing.
    pub(crate) fn replace_session_view(&self, session_id: &str, new_view: Arc<SessionView>) {
        let epoch = self.next_view_epoch();
        let mut sessions = self.sessions.write();
        if let Some(sess) = sessions.get_mut(session_id) {
            sess.view_stamp = new_view.source_stamp.clone();
            sess.view = new_view;
            sess.view_epoch = epoch;
        }
    }
}

/// Result of session view recomputation and freeze synchronization.
#[derive(Default)]
pub(crate) struct ReconcileOutcome {
    pub peers: Vec<Peer<RoleServer>>,
    pub sinks: Vec<SubscriptionSink>,
    pub fallbacks: Vec<GatewayEvent>,
    pub synced_count: usize,
    pub pending_changed: bool,
}

/// Snapshot of inputs needed to recompute one session's view.
pub(crate) struct SessionRecomputeInput {
    pub session_id: String,
    pub raw_project: Option<String>,
    pub effective_project: Option<String>,
    pub project_fell_back: bool,
    pub auto_mode: bool,
    pub tools_override: ToolsModeOverride,
    pub agent: String,
    pub token_name: Option<String>,
    pub client_kind: Option<String>,
    pub client_name: String,
    pub visibility_agent: String,
    pub prev_view: Arc<SessionView>,
}

/// Prebuilt view update ready to apply to a session.
pub(crate) struct PreparedSessionUpdate {
    pub input: SessionRecomputeInput,
    pub new_view: Arc<SessionView>,
    pub changed: bool,
}

/// Captures recomputation inputs for all active sessions under a short read lock.
pub(super) fn collect_recompute_inputs(
    reg: &SessionRegistry,
    snap: &ConfigSnapshot,
) -> Vec<SessionRecomputeInput> {
    let sessions = reg.sessions.read();
    let mut list = Vec::with_capacity(sessions.len());
    for sess in sessions.values() {
        let project_fell_back = sess.auto_mode
            && sess
                .project
                .as_deref()
                .is_some_and(|pid| !snap.projects.contains_key(pid));
        let effective_project = if project_fell_back {
            None
        } else {
            sess.project.clone()
        };
        let visibility_agent = snap.config.data.resolve_session_visibility_id(
            sess.client_kind.as_deref(),
            sess.token_name.as_deref(),
            &sess.client_name,
            &sess.agent,
        );
        list.push(SessionRecomputeInput {
            session_id: sess.id.clone(),
            raw_project: sess.project.clone(),
            effective_project,
            project_fell_back,
            auto_mode: sess.auto_mode,
            tools_override: sess.tools_override,
            agent: sess.agent.clone(),
            token_name: sess.token_name.clone(),
            client_kind: sess.client_kind.clone(),
            client_name: sess.client_name.clone(),
            visibility_agent,
            prev_view: sess.view.clone(),
        });
    }
    list
}

/// Computes updated session views and change flags outside any lock.
pub(super) fn prepare_recompute_updates(
    session_inputs: Vec<SessionRecomputeInput>,
    snap: &ConfigSnapshot,
    store: &ZevanStore,
) -> Vec<PreparedSessionUpdate> {
    let mut prepared_updates = Vec::with_capacity(session_inputs.len());
    if session_inputs.is_empty() {
        return prepared_updates;
    }
    type ViewKey = (
        Option<String>,
        String,
        bool,
        ToolsModeOverride,
        Option<FrozenProjectIndex>,
    );
    let mut built_views: HashMap<ViewKey, Arc<SessionView>> = HashMap::new();
    let mut sql_cache = SessionViewBuilderCache::new(snap, store);

    for input in session_inputs {
        let prev_frozen = if input.auto_mode {
            input.prev_view.auto_project_index.clone()
        } else {
            None
        };
        let key = (
            input.effective_project.clone(),
            input.visibility_agent.clone(),
            input.auto_mode,
            input.tools_override,
            prev_frozen,
        );
        let new_view = built_views
            .entry(key)
            .or_insert_with(|| {
                Arc::new(sql_cache.build_for_context_preserving_index(
                    input.effective_project.as_deref(),
                    &input.visibility_agent,
                    input.auto_mode,
                    input.tools_override,
                    input.prev_view.auto_project_index.as_ref(),
                ))
            })
            .clone();
        let changed = input.prev_view.tools != new_view.tools;
        prepared_updates.push(PreparedSessionUpdate {
            input,
            new_view,
            changed,
        });
    }
    prepared_updates
}

/// Applies recomputed views or updates pending freeze flags under a short write lock after verifying no drift.
pub(super) fn apply_recompute_updates(
    reg: &SessionRegistry,
    recompute_epoch: u64,
    updates: Vec<PreparedSessionUpdate>,
    freeze_tools: bool,
) -> ReconcileOutcome {
    let mut outcome = ReconcileOutcome::default();
    if updates.is_empty() {
        return outcome;
    }

    let mut sessions = reg.sessions.write();
    for upd in updates {
        let inp = &upd.input;
        let Some(sess) = sessions.get_mut(&inp.session_id) else {
            continue;
        };
        let params_unchanged = sess.view_epoch <= recompute_epoch
            && sess.project == inp.raw_project
            && sess.auto_mode == inp.auto_mode
            && sess.tools_override == inp.tools_override
            && sess.agent == inp.agent
            && sess.token_name == inp.token_name
            && sess.client_kind == inp.client_kind
            && sess.client_name == inp.client_name;
        if !params_unchanged {
            continue;
        }
        if inp.project_fell_back {
            sess.project = None;
            outcome.fallbacks.push(GatewayEvent::session_connected(
                sess.id.clone(),
                sess.client_id(),
                sess.canonical_name().to_string(),
                sess.token_name.clone(),
                None,
            ));
        }
        if freeze_tools {
            let next_pending = upd.changed || inp.project_fell_back;
            sess.view_epoch = recompute_epoch;
            if sess.has_pending_tool_update != next_pending {
                sess.has_pending_tool_update = next_pending;
                outcome.pending_changed = true;
            }
            if !next_pending {
                sess.view_stamp = upd.new_view.source_stamp.clone();
                sess.view = upd.new_view;
            }
            continue;
        }

        sess.view_stamp = upd.new_view.source_stamp.clone();
        sess.view = upd.new_view;
        sess.view_epoch = recompute_epoch;
        if sess.has_pending_tool_update {
            sess.has_pending_tool_update = false;
            outcome.pending_changed = true;
        }
        if upd.changed {
            outcome.synced_count += 1;
            if let Some(ref peer) = sess.peer {
                outcome.peers.push(peer.clone());
            }
            if let Some(ref sink) = sess.subscription_sink {
                outcome.sinks.push(sink.clone());
            }
        }
    }
    outcome
}

/// Runs three-phase view recomputation, marking pending changes under freeze mode unless forced.
pub(super) async fn recompute_views(
    reg: &SessionRegistry,
    snap_fn: impl Fn() -> Arc<ConfigSnapshot>,
    store: Arc<ZevanStore>,
    force_sync: bool,
) -> ReconcileOutcome {
    // A cycle reads each session's previous view and later writes the diff against it. Overlapping cycles
    // would diff against views the other cycle already replaced and re-flag synced sessions as pending
    // (or make a forced sync skip a session), so cycles run one at a time.
    let _gate = reg.recompute_gate.lock().await;
    // Allocate the causal epoch before reading the snapshot so newer reloads always receive higher epochs
    let recompute_epoch = reg.next_view_epoch();
    let snap = snap_fn();
    let session_inputs = collect_recompute_inputs(reg, &snap);
    let freeze_tools = !force_sync && snap.config.data.freeze_session_tools;
    let prepared_updates = if session_inputs.is_empty() {
        Vec::new()
    } else {
        let snap_bg = Arc::clone(&snap);
        tokio::task::spawn_blocking(move || {
            prepare_recompute_updates(session_inputs, &snap_bg, &store)
        })
        .await
        .unwrap_or_default()
    };

    let mut outcome = apply_recompute_updates(reg, recompute_epoch, prepared_updates, freeze_tools);
    let latest_snap = snap_fn();
    outcome
        .fallbacks
        .extend(fallback_deleted_stream_projects(reg, &latest_snap));
    outcome
}

/// Resets auto-routing streams bound to deleted projects back to global scope and emits switch events.
pub(super) fn fallback_deleted_stream_projects(
    reg: &SessionRegistry,
    latest_snap: &ConfigSnapshot,
) -> Vec<GatewayEvent> {
    let mut fallbacks = Vec::new();
    let mut streams = reg.gateway_streams.write();
    for st in streams.values_mut() {
        if st.auto_mode
            && let Some(ref pid) = st.project
            && !latest_snap.projects.contains_key(pid)
        {
            st.project = None;
            st.client_id = st.base_client_id();
            let canonical =
                canonical_client_identity(st.token_name.as_deref(), &st.agent).to_string();
            fallbacks.push(GatewayEvent::session_connected(
                st.id.clone(),
                st.client_id.clone(),
                canonical,
                st.token_name.clone(),
                None,
            ));
        }
    }
    fallbacks
}

/// Counts active sessions currently holding pending tool updates under freeze mode.
pub(super) fn count_frozen_pending_sessions(reg: &SessionRegistry) -> usize {
    reg.sessions
        .read()
        .values()
        .filter(|s| s.has_pending_tool_update)
        .count()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        config::{AppConfig, GlobalManifest, ProjectManifest, VersionedDoc},
        naming::ViewSourceStamp,
        state::session_registry::{SessionContext, SessionRegistration},
    };
    use indexmap::IndexMap;

    #[tokio::test]
    async fn frozen_mode_falls_back_deleted_project_on_session_without_list_changed() {
        let tmp = tempfile::tempdir().unwrap();
        let store = Arc::new(ZevanStore::open(&tmp.path().join("zevan.db")).unwrap());
        let reg = SessionRegistry::new();

        let mut cfg = AppConfig::generate_default();
        cfg.freeze_session_tools = true;
        let mut projects = IndexMap::new();
        projects.insert(
            "alpha".into(),
            VersionedDoc {
                data: ProjectManifest {
                    name: "Alpha".into(),
                    root: "D:/Projects/alpha".into(),
                    ..Default::default()
                },
                revision: "r1".into(),
            },
        );
        let snap_with_alpha = Arc::new(ConfigSnapshot {
            config: VersionedDoc {
                data: cfg.clone(),
                revision: "rc".into(),
            },
            global: VersionedDoc {
                data: GlobalManifest::default(),
                revision: "rg".into(),
            },
            projects,
            reload_errors: vec![],
            derived_cache: Default::default(),
        });

        let view_before = crate::naming::build_session_view_for_context(
            &snap_with_alpha,
            &store,
            Some("alpha"),
            "claude-code",
            true,
        );
        reg.register_persistent(
            SessionRegistration::new(
                "sess-frozen-1".into(),
                SessionContext {
                    project: Some("alpha".into()),
                    auto_mode: true,
                    agent: "claude-code".into(),
                    token_name: None,
                    client_kind: Some("claude-code".into()),
                    tools_override: crate::config::ToolsModeOverride::Auto,
                },
                "claude-code".into(),
                "1.0".into(),
            ),
            None,
            view_before,
        );
        let view_ptr_before = reg
            .with_session("sess-frozen-1", |s| s.view.clone())
            .expect("session present");

        // Recompute session views in freeze mode after deleting project alpha
        let snap_deleted = Arc::new(ConfigSnapshot {
            config: VersionedDoc {
                data: cfg,
                revision: "rc".into(),
            },
            global: VersionedDoc {
                data: GlobalManifest::default(),
                revision: "rg".into(),
            },
            projects: IndexMap::new(),
            reload_errors: vec![],
            derived_cache: Default::default(),
        });
        let outcome = recompute_views(&reg, move || Arc::clone(&snap_deleted), store, false).await;

        assert!(outcome.peers.is_empty());
        assert!(outcome.sinks.is_empty());
        assert!(outcome.pending_changed);
        assert!(
            outcome.fallbacks.iter().any(|ev| matches!(
                ev,
                GatewayEvent::SessionConnected {
                    session_id,
                    project_id: None,
                    ..
                } if session_id == "sess-frozen-1"
            )),
            "expected SessionConnected(project_id: None) fallback event"
        );
        let (project_after, pending_after, view_same) = reg
            .with_session("sess-frozen-1", |s| {
                (
                    s.project.clone(),
                    s.has_pending_tool_update,
                    Arc::ptr_eq(&s.view, &view_ptr_before),
                )
            })
            .expect("session present");
        assert_eq!(project_after, None);
        assert!(pending_after);
        assert!(view_same, "frozen session view must stay untouched");
    }

    #[test]
    fn frozen_mode_late_lower_epoch_recompute_does_not_overwrite_pending_flag() {
        use crate::{
            config::{TransportKind, UpstreamDef},
            store::CatalogEntry,
        };
        use rmcp::model::Tool;
        use serde_json::Map;

        let tmp = tempfile::tempdir().unwrap();
        let store = ZevanStore::open(&tmp.path().join("zevan.db")).unwrap();
        let reg = SessionRegistry::new();

        let mut cfg = AppConfig::generate_default();
        cfg.freeze_session_tools = true;

        let make_snap = |deny: Vec<&str>| {
            let mut up = UpstreamDef {
                transport: TransportKind::Http,
                url: Some("http://127.0.0.1:18999/mcp".into()),
                enabled: true,
                ..Default::default()
            };
            up.tools.deny = deny.into_iter().map(String::from).collect();
            let mut ups = IndexMap::new();
            ups.insert("glob-svc".into(), up);
            ConfigSnapshot {
                config: VersionedDoc {
                    data: cfg.clone(),
                    revision: "rc".into(),
                },
                global: VersionedDoc {
                    data: GlobalManifest {
                        upstreams: ups,
                        ..Default::default()
                    },
                    revision: "rg".into(),
                },
                projects: IndexMap::new(),
                reload_errors: vec![],
                derived_cache: Default::default(),
            }
        };

        let snap_initial = make_snap(vec![]);
        let snap_denied = make_snap(vec!["pong"]);
        let def = snap_initial.global.data.upstreams.get("glob-svc").unwrap();
        let fp = snap_initial
            .catalog_fingerprint_for("global", "glob-svc", def, None)
            .into_owned();
        let empty_schema = Arc::new(Map::new());
        store
            .upsert_catalog(&CatalogEntry {
                fingerprint: fp,
                upstream: "glob-svc".into(),
                project: String::new(),
                fetched_at: 100,
                server_info: None,
                instructions: None,
                tools: vec![
                    Tool::new("ping", "Ping", empty_schema.clone()),
                    Tool::new("pong", "Pong", empty_schema),
                ],
            })
            .unwrap();

        let view_before = crate::naming::build_session_view_for_context(
            &snap_initial,
            &store,
            None,
            "claude-code",
            true,
        );
        reg.register_persistent(
            SessionRegistration::new(
                "sess-frozen-race".into(),
                SessionContext::new(
                    None,
                    true,
                    "claude-code".into(),
                    None,
                    Some("claude-code".into()),
                ),
                "claude-code".into(),
                "1.0".into(),
            ),
            None,
            view_before,
        );

        // Stale unchanged recompute starts before fresh changed recompute, then arrives late
        let stale_epoch = reg.next_view_epoch();
        let stale_updates = prepare_recompute_updates(
            collect_recompute_inputs(&reg, &snap_initial),
            &snap_initial,
            &store,
        );
        assert!(!stale_updates[0].changed);

        let fresh_epoch = reg.next_view_epoch();
        let fresh_updates = prepare_recompute_updates(
            collect_recompute_inputs(&reg, &snap_denied),
            &snap_denied,
            &store,
        );
        assert!(fresh_updates[0].changed);

        let fresh_out = apply_recompute_updates(&reg, fresh_epoch, fresh_updates, true);
        assert!(fresh_out.pending_changed);
        assert_eq!(
            reg.with_session("sess-frozen-race", |s| (
                s.has_pending_tool_update,
                s.view_epoch
            )),
            Some((true, fresh_epoch))
        );

        let stale_out = apply_recompute_updates(&reg, stale_epoch, stale_updates, true);
        assert!(!stale_out.pending_changed);
        assert_eq!(
            reg.with_session("sess-frozen-race", |s| (
                s.has_pending_tool_update,
                s.view_epoch
            )),
            Some((true, fresh_epoch))
        );

        // Reverse direction: a late changed recompute must not re-set pending after a newer revert cleared it
        let late_changed_epoch = reg.next_view_epoch();
        let late_changed_updates = prepare_recompute_updates(
            collect_recompute_inputs(&reg, &snap_denied),
            &snap_denied,
            &store,
        );
        let revert_epoch = reg.next_view_epoch();
        let revert_updates = prepare_recompute_updates(
            collect_recompute_inputs(&reg, &snap_initial),
            &snap_initial,
            &store,
        );

        let revert_out = apply_recompute_updates(&reg, revert_epoch, revert_updates, true);
        assert!(revert_out.pending_changed);
        assert_eq!(
            reg.with_session("sess-frozen-race", |s| (
                s.has_pending_tool_update,
                s.view_epoch
            )),
            Some((false, revert_epoch))
        );

        let late_out =
            apply_recompute_updates(&reg, late_changed_epoch, late_changed_updates, true);
        assert!(!late_out.pending_changed);
        assert_eq!(
            reg.with_session("sess-frozen-race", |s| (
                s.has_pending_tool_update,
                s.view_epoch
            )),
            Some((false, revert_epoch))
        );
    }

    #[test]
    fn frozen_mode_keeps_view_stamp_current_when_tools_and_instructions_unchanged() {
        use crate::{
            config::{TransportKind, UpstreamDef},
            store::CatalogEntry,
        };
        use rmcp::model::Tool;
        use serde_json::Map;

        let tmp = tempfile::tempdir().unwrap();
        let store = ZevanStore::open(&tmp.path().join("zevan.db")).unwrap();
        let reg = SessionRegistry::new();

        let make_snap = |icon: Option<&str>, deny: Vec<&str>| {
            let mut cfg = AppConfig::generate_default();
            cfg.freeze_session_tools = true;
            let mut up = UpstreamDef {
                transport: TransportKind::Http,
                url: Some("http://127.0.0.1:18999/mcp".into()),
                icon: icon.map(String::from),
                enabled: true,
                ..Default::default()
            };
            up.tools.deny = deny.into_iter().map(String::from).collect();
            let mut ups = IndexMap::new();
            ups.insert("glob-svc".into(), up);
            ConfigSnapshot {
                config: VersionedDoc {
                    data: cfg,
                    revision: "rc".into(),
                },
                global: VersionedDoc {
                    data: GlobalManifest {
                        upstreams: ups,
                        ..Default::default()
                    },
                    revision: format!("rg-{}", icon.unwrap_or("none")),
                },
                projects: IndexMap::new(),
                reload_errors: vec![],
                derived_cache: Default::default(),
            }
        };

        let snap_initial = make_snap(None, vec![]);
        let snap_icon_only = make_snap(Some("terminal"), vec![]);
        let snap_denied = make_snap(Some("terminal"), vec!["pong"]);
        let def = snap_initial.global.data.upstreams.get("glob-svc").unwrap();
        let fp = snap_initial
            .catalog_fingerprint_for("global", "glob-svc", def, None)
            .into_owned();
        let empty_schema = Arc::new(Map::new());
        store
            .upsert_catalog(&CatalogEntry {
                fingerprint: fp,
                upstream: "glob-svc".into(),
                project: String::new(),
                fetched_at: 100,
                server_info: None,
                instructions: None,
                tools: vec![
                    Tool::new("ping", "Ping", empty_schema.clone()),
                    Tool::new("pong", "Pong", empty_schema),
                ],
            })
            .unwrap();

        let view_before = crate::naming::build_session_view_for_context(
            &snap_initial,
            &store,
            None,
            "claude-code",
            true,
        );
        reg.register_persistent(
            SessionRegistration::new(
                "sess-stamp-sync".into(),
                SessionContext::new(
                    None,
                    true,
                    "claude-code".into(),
                    None,
                    Some("claude-code".into()),
                ),
                "claude-code".into(),
                "1.0".into(),
            ),
            None,
            view_before,
        );

        let stamp_icon = ViewSourceStamp::capture(&snap_icon_only, &store);
        let e1 = reg.next_view_epoch();
        let u1 = prepare_recompute_updates(
            collect_recompute_inputs(&reg, &snap_icon_only),
            &snap_icon_only,
            &store,
        );
        assert!(!u1[0].changed);
        let out1 = apply_recompute_updates(&reg, e1, u1, true);
        assert!(out1.peers.is_empty() && out1.sinks.is_empty() && !out1.pending_changed);
        assert_eq!(
            reg.with_session("sess-stamp-sync", |s| (
                s.has_pending_tool_update,
                s.view_stamp.clone()
            )),
            Some((false, Some(stamp_icon.clone())))
        );

        let e2 = reg.next_view_epoch();
        let u2 = prepare_recompute_updates(
            collect_recompute_inputs(&reg, &snap_denied),
            &snap_denied,
            &store,
        );
        assert!(u2[0].changed);
        let out2 = apply_recompute_updates(&reg, e2, u2, true);
        assert!(out2.pending_changed);
        assert_eq!(
            reg.with_session("sess-stamp-sync", |s| (
                s.has_pending_tool_update,
                s.view_stamp.clone()
            )),
            Some((true, Some(stamp_icon)))
        );

        let stamp_reverted = ViewSourceStamp::capture(&snap_initial, &store);
        let e3 = reg.next_view_epoch();
        let u3 = prepare_recompute_updates(
            collect_recompute_inputs(&reg, &snap_initial),
            &snap_initial,
            &store,
        );
        assert!(!u3[0].changed);
        let out3 = apply_recompute_updates(&reg, e3, u3, true);
        assert!(out3.pending_changed);
        assert_eq!(
            reg.with_session("sess-stamp-sync", |s| (
                s.has_pending_tool_update,
                s.view_stamp.clone()
            )),
            Some((false, Some(stamp_reverted)))
        );
    }

    #[test]
    fn frozen_mode_syncs_view_stamp_when_only_instructions_change() {
        use crate::{
            config::{TransportKind, UpstreamDef},
            state::session_registry::SessionKind,
            store::CatalogEntry,
        };
        use rmcp::model::Tool;
        use serde_json::Map;

        let tmp = tempfile::tempdir().unwrap();
        let store = ZevanStore::open(&tmp.path().join("zevan.db")).unwrap();
        let reg = SessionRegistry::new();

        let mut cfg = AppConfig::generate_default();
        cfg.freeze_session_tools = true;
        let up = UpstreamDef {
            transport: TransportKind::Http,
            url: Some("http://127.0.0.1:18998/mcp".into()),
            enabled: true,
            ..Default::default()
        };
        let fp = up.catalog_fingerprint(None);
        let mut ups = IndexMap::new();
        ups.insert("glob-svc".into(), up);
        let snap = ConfigSnapshot {
            config: VersionedDoc {
                data: cfg,
                revision: "rc".into(),
            },
            global: VersionedDoc {
                data: GlobalManifest {
                    upstreams: ups,
                    ..Default::default()
                },
                revision: "rg".into(),
            },
            projects: IndexMap::new(),
            reload_errors: vec![],
            derived_cache: Default::default(),
        };

        let tools = vec![Tool::new("ping", "Ping", Arc::new(Map::new()))];
        store
            .upsert_catalog(&CatalogEntry {
                fingerprint: fp.clone(),
                upstream: "glob-svc".into(),
                project: String::new(),
                fetched_at: 100,
                server_info: None,
                instructions: Some("Initial upstream instructions".into()),
                tools: tools.clone(),
            })
            .unwrap();

        let initial_view =
            crate::naming::build_session_view_for_context(&snap, &store, None, "claude-code", true);
        for (sid, kind) in [
            ("sess-stateful", SessionKind::Stateful),
            ("sub-1", SessionKind::Subscription),
            ("inline:claude-code", SessionKind::Inline),
        ] {
            reg.register_persistent(
                SessionRegistration::new(
                    sid.into(),
                    SessionContext::new(
                        None,
                        true,
                        "claude-code".into(),
                        None,
                        Some("claude-code".into()),
                    ),
                    "claude-code".into(),
                    "1.0".into(),
                )
                .with_kind(kind),
                None,
                initial_view.clone(),
            );
        }

        // Update only upstream instructions (tools stay identical) -> bumps catalog_rev.
        store
            .upsert_catalog(&CatalogEntry {
                fingerprint: fp,
                upstream: "glob-svc".into(),
                project: String::new(),
                fetched_at: 200,
                server_info: None,
                instructions: Some("Updated upstream instructions".into()),
                tools,
            })
            .unwrap();

        let new_stamp = ViewSourceStamp::capture(&snap, &store);
        let epoch = reg.next_view_epoch();
        let updates =
            prepare_recompute_updates(collect_recompute_inputs(&reg, &snap), &snap, &store);
        assert_eq!(updates.len(), 3);
        assert!(updates.iter().all(|u| !u.changed));

        let out = apply_recompute_updates(&reg, epoch, updates, true);
        assert!(out.peers.is_empty() && out.sinks.is_empty() && !out.pending_changed);
        assert_eq!(count_frozen_pending_sessions(&reg), 0);

        for sid in ["sess-stateful", "sub-1", "inline:claude-code"] {
            let state = reg
                .with_session(sid, |s| {
                    (
                        s.has_pending_tool_update,
                        s.is_view_current(&new_stamp),
                        s.view.instructions.clone(),
                    )
                })
                .expect("session present");
            assert!(!state.0, "{sid} must not mark pending tool update");
            assert!(state.1, "{sid} view_stamp must stay current");
            assert!(
                state
                    .2
                    .as_deref()
                    .is_some_and(|ins| ins.contains("Updated upstream instructions")),
                "{sid} instructions must sync when tools are unchanged"
            );
        }
    }

    #[tokio::test]
    async fn overlapping_forced_sync_and_frozen_recompute_leave_session_synced_and_not_pending() {
        use crate::{
            config::{TransportKind, UpstreamDef},
            store::CatalogEntry,
        };
        use rmcp::model::Tool;
        use serde_json::Map;

        let tmp = tempfile::tempdir().unwrap();
        let store = Arc::new(ZevanStore::open(&tmp.path().join("zevan.db")).unwrap());
        let reg = SessionRegistry::new();

        let make_snap = |deny: Vec<&str>| {
            let mut cfg = AppConfig::generate_default();
            cfg.freeze_session_tools = true;
            let mut up = UpstreamDef {
                transport: TransportKind::Http,
                url: Some("http://127.0.0.1:18999/mcp".into()),
                enabled: true,
                ..Default::default()
            };
            up.tools.deny = deny.into_iter().map(String::from).collect();
            let mut ups = IndexMap::new();
            ups.insert("glob-svc".into(), up);
            Arc::new(ConfigSnapshot {
                config: VersionedDoc {
                    data: cfg,
                    revision: "rc".into(),
                },
                global: VersionedDoc {
                    data: GlobalManifest {
                        upstreams: ups,
                        ..Default::default()
                    },
                    revision: "rg".into(),
                },
                projects: IndexMap::new(),
                reload_errors: vec![],
                derived_cache: Default::default(),
            })
        };

        let snap_initial = make_snap(vec![]);
        let snap_denied = make_snap(vec!["pong"]);
        let def = snap_initial.global.data.upstreams.get("glob-svc").unwrap();
        let fp = snap_initial
            .catalog_fingerprint_for("global", "glob-svc", def, None)
            .into_owned();
        let empty_schema = Arc::new(Map::new());
        store
            .upsert_catalog(&CatalogEntry {
                fingerprint: fp,
                upstream: "glob-svc".into(),
                project: String::new(),
                fetched_at: 100,
                server_info: None,
                instructions: None,
                tools: vec![
                    Tool::new("ping", "Ping", empty_schema.clone()),
                    Tool::new("pong", "Pong", empty_schema),
                ],
            })
            .unwrap();

        let view_before = crate::naming::build_session_view_for_context(
            &snap_initial,
            &store,
            None,
            "claude-code",
            true,
        );
        reg.register_persistent(
            SessionRegistration::new(
                "sess-overlap".into(),
                SessionContext::new(
                    None,
                    true,
                    "claude-code".into(),
                    None,
                    Some("claude-code".into()),
                ),
                "claude-code".into(),
                "1.0".into(),
            ),
            None,
            view_before,
        );

        // Drift under freeze mode: the session turns pending and keeps its frozen view
        let drift =
            recompute_views(&reg, || Arc::clone(&snap_denied), Arc::clone(&store), false).await;
        assert!(drift.pending_changed);

        // `join!` polls the first future up to its blocking view build, then the second one. Without
        // serialization the frozen recompute would collect its inputs before the manual sync applied
        // and then either overwrite the cleared pending flag or make the sync skip the session.
        let (sync, _frozen) = tokio::join!(
            recompute_views(&reg, || Arc::clone(&snap_denied), Arc::clone(&store), true),
            recompute_views(&reg, || Arc::clone(&snap_denied), Arc::clone(&store), false),
        );
        assert_eq!(sync.synced_count, 1);
        let (pending, has_pong) = reg
            .with_session("sess-overlap", |s| {
                (
                    s.has_pending_tool_update,
                    s.view.tools.iter().any(|t| t.name.ends_with("pong")),
                )
            })
            .expect("session present");
        assert!(!pending, "a synced session must not be left pending");
        assert!(!has_pong, "the synced view must drop the denied tool");
    }
}
