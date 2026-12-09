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
        let client_hint = if sess.client_name.trim().is_empty() {
            sess.agent.as_str()
        } else {
            sess.client_name.as_str()
        };
        let visibility_agent = snap.config.data.resolve_client_visibility_id(
            sess.client_kind.as_deref(),
            None,
            sess.token_name.as_deref(),
            Some(client_hint),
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
            continue;
        }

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
            SessionRegistration {
                id: "sess-frozen-1".into(),
                ctx: SessionContext {
                    project: Some("alpha".into()),
                    auto_mode: true,
                    agent: "claude-code".into(),
                    token_name: None,
                    client_kind: Some("claude-code".into()),
                    tools_override: crate::config::ToolsModeOverride::Auto,
                },
                client_name: "claude-code".into(),
                client_version: "1.0".into(),
            },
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
}
