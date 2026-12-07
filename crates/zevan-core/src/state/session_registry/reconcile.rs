//! 三段式会话视图重算、冻结标记同步与流项目回退，不依赖同级状态子模块

use std::{collections::HashMap, sync::Arc};

use rmcp::{Peer, RoleServer, service::SubscriptionSink};

use crate::{
    api::dto::GatewayEvent,
    config::ConfigSnapshot,
    naming::{FrozenProjectIndex, SessionView, SessionViewBuilderCache},
    store::ZevanStore,
};

use super::{SessionRegistry, canonical_client_identity};

/// 会话视图重算与冻结同步结果
#[derive(Default)]
pub(crate) struct ReconcileOutcome {
    pub peers: Vec<Peer<RoleServer>>,
    pub sinks: Vec<SubscriptionSink>,
    pub fallbacks: Vec<GatewayEvent>,
    pub synced_count: usize,
    pub pending_changed: bool,
}

/// 会话重算入参快照
pub(crate) struct SessionRecomputeInput {
    pub session_id: String,
    pub raw_project: Option<String>,
    pub effective_project: Option<String>,
    pub project_fell_back: bool,
    pub auto_mode: bool,
    pub agent: String,
    pub token_name: Option<String>,
    pub client_kind: Option<String>,
    pub client_name: String,
    pub visibility_agent: String,
    pub prev_view: Arc<SessionView>,
}

/// 会话重算预构建更新项
pub(crate) struct PreparedSessionUpdate {
    pub input: SessionRecomputeInput,
    pub new_view: Arc<SessionView>,
    pub changed: bool,
}

/// 读锁采集全部在线会话视图重算入参快照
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

/// 锁外计算全部在线会话的新视图与真实变更标记
pub(super) fn prepare_recompute_updates(
    session_inputs: Vec<SessionRecomputeInput>,
    snap: &ConfigSnapshot,
    store: &ZevanStore,
) -> Vec<PreparedSessionUpdate> {
    let mut prepared_updates = Vec::with_capacity(session_inputs.len());
    if session_inputs.is_empty() {
        return prepared_updates;
    }
    type ViewKey = (Option<String>, String, bool, Option<FrozenProjectIndex>);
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
            prev_frozen,
        );
        let new_view = built_views
            .entry(key)
            .or_insert_with(|| {
                Arc::new(sql_cache.build_for_context_preserving_index(
                    input.effective_project.as_deref(),
                    &input.visibility_agent,
                    input.auto_mode,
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

/// 短写锁复检会话存活与入参未漂移后写回新视图或更新冻结差异标记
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

/// 三段式重算全部在线会话视图，冻结模式下仅更新待同步标记，强制同步时全部刷新
pub(super) async fn recompute_views(
    reg: &SessionRegistry,
    snap: Arc<ConfigSnapshot>,
    latest_snap_fn: impl FnOnce() -> Arc<ConfigSnapshot>,
    store: Arc<ZevanStore>,
    force_sync: bool,
) -> ReconcileOutcome {
    let recompute_epoch = reg.next_view_epoch();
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
    let latest_snap = latest_snap_fn();
    outcome
        .fallbacks
        .extend(fallback_deleted_stream_projects(reg, &latest_snap));
    outcome
}

/// 自动长流绑定项目已删除时回退全局态并返回需广播事件列表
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

/// 统计当前存在待同步工具变更的在线会话数量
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

        // 删除项目 alpha 后在冻结模式下重算视图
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
        let latest = snap_deleted.clone();
        let outcome = recompute_views(&reg, snap_deleted, move || latest, store, false).await;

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
}
