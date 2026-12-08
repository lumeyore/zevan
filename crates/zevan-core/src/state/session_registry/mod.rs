//! Session registry facade and public API without sibling state dependencies.

mod reconcile;
mod sessions;
mod streams;
mod view;

use std::{
    collections::{HashMap, HashSet},
    sync::{
        Arc,
        atomic::{AtomicU64, Ordering},
    },
};

use chrono::Utc;
use parking_lot::RwLock;
use rmcp::{Peer, RoleServer, service::SubscriptionSink};
use serde::Serialize;

use crate::{
    api::dto::GatewayEvent,
    config::ConfigSnapshot,
    naming::{SessionView, build_session_view_for_context},
    store::ZevanStore,
    upstream::InstanceInfoDto,
};

pub(crate) use reconcile::ReconcileOutcome;
pub(crate) use sessions::{ActiveSession, InlineTouchOutcome};
pub(crate) use streams::{GatewayActivityRecord, GatewayStreamRecord};
pub use view::AutoProjectSwitchParams;
pub(crate) use view::{AutoSessionNotifyHandles, AutoSwitchOutcome};

/// Active session DTO exposed to the admin API.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(rename = "ActiveSession"))]
pub struct ActiveSessionDto {
    pub id: String,
    pub project: Option<String>,
    pub auto_mode: bool,
    pub agent: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub token_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub client_kind: Option<String>,
    pub client_name: String,
    pub client_version: String,
    pub started_at: i64,
    pub last_active_ts: i64,
    pub has_opened_stream: bool,
    pub active_streams: usize,
    pub visible_tools: usize,
    pub has_pending_tool_update: bool,
    pub owned_instances: Vec<String>,
}

/// Resolves canonical client identity, preferring a non-`default` token name.
pub(crate) fn canonical_client_identity<'a>(
    token_name: Option<&'a str>,
    agent: &'a str,
) -> &'a str {
    if let Some(t) = token_name
        .map(str::trim)
        .filter(|s| !s.is_empty() && !s.eq_ignore_ascii_case("default"))
    {
        return t;
    }
    agent
}

/// Builds a stable client identifier scoped by client name and optional project.
pub(crate) fn build_client_id(name: &str, project: Option<&str>) -> String {
    let base = name.trim().to_ascii_lowercase();
    let base = if base.is_empty() {
        "default".to_string()
    } else {
        base
    };
    match project.map(str::trim).filter(|p| !p.is_empty()) {
        Some(pid) => format!("{base}@{pid}"),
        None => base,
    }
}

/// Formats the synthetic session ID for an inline stateless session.
pub(super) fn build_inline_session_id(client_id: &str) -> String {
    format!("inline:{client_id}")
}

/// Sends `notifications/tools/list_changed` to peers and subscription sinks.
pub(crate) fn notify_tool_list_changed(peers: Vec<Peer<RoleServer>>, sinks: Vec<SubscriptionSink>) {
    for peer in peers {
        tokio::spawn(async move {
            let _ = peer.notify_tool_list_changed().await;
        });
    }
    for sink in sinks {
        tokio::spawn(async move {
            let _ = sink.notify_tool_list_changed().await;
        });
    }
}

/// Shared client routing context for sessions and gateway streams.
pub(crate) struct SessionContext {
    pub project: Option<String>,
    pub auto_mode: bool,
    pub agent: String,
    pub token_name: Option<String>,
    pub client_kind: Option<String>,
}

impl SessionContext {
    /// Constructs a client routing context.
    pub(crate) fn new(
        project: Option<String>,
        auto_mode: bool,
        agent: String,
        token_name: Option<String>,
        client_kind: Option<String>,
    ) -> Self {
        Self {
            project,
            auto_mode,
            agent,
            token_name,
            client_kind,
        }
    }
}

/// Registration parameters for a gateway-level stream.
pub(crate) struct StreamRegistration {
    pub stream_id: String,
    pub session_id: Option<String>,
    pub ctx: SessionContext,
}

/// Registration parameters for a persistent or inline session.
pub(crate) struct SessionRegistration {
    pub id: String,
    pub ctx: SessionContext,
    pub client_name: String,
    pub client_version: String,
}

impl SessionRegistration {
    /// Constructs a session registration payload.
    pub(crate) fn new(
        id: String,
        ctx: SessionContext,
        client_name: String,
        client_version: String,
    ) -> Self {
        Self {
            id,
            ctx,
            client_name,
            client_version,
        }
    }
}

/// Result of registering a gateway stream.
pub(crate) struct RegisterStreamOutcome {
    pub superseded_inline_id: Option<String>,
    pub connected_event: Option<GatewayEvent>,
}

/// Result of unregistering a gateway stream.
pub(crate) struct UnregisterStreamOutcome {
    pub had_project: bool,
    pub disconnected: Option<GatewayEvent>,
}

/// Result of tracking an authenticated `/gateway` HTTP request.
#[derive(Default)]
pub(crate) struct HttpRequestTrackOutcome {
    pub connected_event: Option<GatewayEvent>,
    pub probe_project: Option<String>,
}

/// Gateway stream, HTTP request tracking, and store-synchronized session helpers.
impl SessionRegistry {
    /// Tracks an authenticated `/gateway` HTTP request and lazily creates an inline session if needed.
    pub(crate) fn record_gateway_http_request(
        &self,
        snap: &ConfigSnapshot,
        store: &ZevanStore,
        ctx: SessionContext,
        session_id: Option<&str>,
    ) -> HttpRequestTrackOutcome {
        if let Some(ref pid) = ctx.project
            && !snap.projects.contains_key(pid)
        {
            return HttpRequestTrackOutcome::default();
        }
        let now_ts = Utc::now().timestamp();
        let canonical_name =
            canonical_client_identity(ctx.token_name.as_deref(), &ctx.agent).to_string();
        let client_id = build_client_id(&canonical_name, ctx.project.as_deref());
        self.record_recent_activity(
            &client_id,
            ctx.project.as_deref(),
            &ctx.agent,
            ctx.token_name.as_deref(),
            ctx.client_kind.as_deref(),
            now_ts,
        );
        if let Some(sid) = session_id {
            self.touch_session(sid);
            return HttpRequestTrackOutcome::default();
        }
        let base_client_id = build_client_id(&canonical_name, None);
        if self.touch_gateway_streams_for_mode(&base_client_id, &client_id, ctx.auto_mode, now_ts) {
            return HttpRequestTrackOutcome::default();
        }
        let probe_project = ctx.project.clone();
        let (vp, va, vt, vk, vauto) = (
            ctx.project.clone(),
            ctx.agent.clone(),
            ctx.token_name.clone(),
            ctx.client_kind.clone(),
            ctx.auto_mode,
        );
        let outcome = self.touch_or_register_inline_session_with_store(
            store,
            SessionRegistration {
                id: String::new(),
                ctx,
                client_name: String::new(),
                client_version: String::new(),
            },
            || {
                let visibility_agent = snap.config.data.resolve_client_visibility_id(
                    vk.as_deref(),
                    None,
                    vt.as_deref(),
                    Some(va.as_str()),
                );
                Arc::new(build_session_view_for_context(
                    snap,
                    store,
                    vp.as_deref(),
                    &visibility_agent,
                    vauto,
                ))
            },
        );
        if outcome.created_id.is_some() {
            HttpRequestTrackOutcome {
                connected_event: outcome.connected_event,
                probe_project,
            }
        } else {
            HttpRequestTrackOutcome::default()
        }
    }

    /// Registers or renews an inline session and records new sessions in SQLite.
    pub(crate) fn touch_or_register_inline_session_with_store<F>(
        &self,
        store: &ZevanStore,
        reg: SessionRegistration,
        build_view: F,
    ) -> InlineTouchOutcome
    where
        F: FnOnce() -> Arc<SessionView>,
    {
        let (proj_db, agent_db, cname_db, cver_db) = (
            reg.ctx.project.clone(),
            reg.ctx.agent.clone(),
            reg.client_name.clone(),
            reg.client_version.clone(),
        );
        let outcome = self.touch_or_register_inline_session(reg, build_view);
        if let Some(ref inline_id) = outcome.created_id {
            let _ = store.record_session_start(
                inline_id,
                proj_db.as_deref().unwrap_or(""),
                &agent_db,
                &cname_db,
                &cver_db,
            );
        }
        outcome
    }

    /// Registers a persistent session and syncs start/end records in SQLite.
    pub(crate) fn register_persistent_with_store(
        &self,
        store: &ZevanStore,
        reg: SessionRegistration,
        sink: Option<SubscriptionSink>,
        view: SessionView,
    ) -> Option<GatewayEvent> {
        let _ = store.record_session_start(
            &reg.id,
            reg.ctx.project.as_deref().unwrap_or(""),
            &reg.ctx.agent,
            &reg.client_name,
            &reg.client_version,
        );
        let outcome = self.register_persistent(reg, sink, view);
        if let Some(old_id) = outcome.superseded_inline_id {
            let _ = store.record_session_end(&old_id, "upgraded");
        }
        outcome.connected_event
    }
}

/// Registry of active sessions, gateway streams, and recent activity holding at most one lock per method.
pub(crate) struct SessionRegistry {
    pub(super) sessions: RwLock<HashMap<String, ActiveSession>>,
    pub(super) gateway_streams: RwLock<HashMap<String, GatewayStreamRecord>>,
    pub(super) recent_gateway_activity: RwLock<HashMap<String, GatewayActivityRecord>>,
    view_epoch: AtomicU64,
}

impl SessionRegistry {
    /// Constructs an empty session registry.
    pub(crate) fn new() -> Self {
        Self {
            sessions: RwLock::new(HashMap::new()),
            gateway_streams: RwLock::new(HashMap::new()),
            recent_gateway_activity: RwLock::new(HashMap::new()),
            view_epoch: AtomicU64::new(0),
        }
    }

    /// Increments and returns the next causal session view epoch.
    pub(crate) fn next_view_epoch(&self) -> u64 {
        self.view_epoch.fetch_add(1, Ordering::AcqRel) + 1
    }

    /// Reads a session under a short read lock and projects a value.
    #[cfg(test)]
    pub(crate) fn with_session<R>(
        &self,
        id: &str,
        f: impl FnOnce(&ActiveSession) -> R,
    ) -> Option<R> {
        self.sessions.read().get(id).map(f)
    }

    /// Refreshes session activity and projects fields under a single read lock.
    pub(crate) fn with_session_touched<R>(
        &self,
        id: &str,
        f: impl FnOnce(&ActiveSession) -> R,
    ) -> Option<R> {
        self.sessions.read().get(id).map(|sess| {
            sess.touch();
            f(sess)
        })
    }

    /// Returns whether the client currently has any active session or gateway stream.
    pub(crate) fn has_online_client(&self, client_id: &str) -> bool {
        let in_sessions = self
            .sessions
            .read()
            .values()
            .any(|s| s.client_id() == client_id);
        if in_sessions {
            return true;
        }
        self.gateway_streams
            .read()
            .values()
            .any(|s| s.client_id == client_id)
    }

    /// Registers a gateway stream and upgrades any matching inline session.
    pub(crate) fn register_gateway_stream(&self, reg: StreamRegistration) -> RegisterStreamOutcome {
        let StreamRegistration {
            stream_id,
            session_id,
            ctx,
        } = reg;
        let SessionContext {
            project,
            auto_mode,
            agent,
            token_name,
            client_kind,
        } = ctx;
        let now_ts = Utc::now().timestamp();
        let canonical_name = canonical_client_identity(token_name.as_deref(), &agent).to_string();
        let base_client_id = build_client_id(&canonical_name, None);

        let (superseded_inline_id, inherited_project) = self.take_superseded_inline_for_stream(
            &canonical_name,
            &base_client_id,
            project.as_deref(),
            auto_mode,
            session_id.as_deref(),
        );
        let had_superseded_inline = superseded_inline_id.is_some();

        let effective_project = project.or(inherited_project);
        let client_id = build_client_id(&canonical_name, effective_project.as_deref());
        let was_online = had_superseded_inline
            || self.has_online_client(&client_id)
            || (auto_mode && self.has_online_client(&base_client_id));

        self.insert_gateway_stream_record(GatewayStreamRecord {
            id: stream_id.clone(),
            client_id: client_id.clone(),
            project: effective_project.clone(),
            auto_mode,
            session_id,
            agent: agent.clone(),
            token_name: token_name.clone(),
            client_kind: client_kind.clone(),
            started_at: now_ts,
            last_active_ts: now_ts,
        });

        self.record_recent_activity(
            &client_id,
            effective_project.as_deref(),
            &agent,
            token_name.as_deref(),
            client_kind.as_deref(),
            now_ts,
        );

        let connected_event = (!was_online).then(|| {
            GatewayEvent::session_connected(
                stream_id,
                client_id,
                canonical_name,
                token_name,
                effective_project,
            )
        });

        RegisterStreamOutcome {
            superseded_inline_id,
            connected_event,
        }
    }

    /// Unregisters a gateway stream and returns any disconnection broadcast event.
    pub(crate) fn unregister_gateway_stream(
        &self,
        stream_id: &str,
        reason: &str,
    ) -> UnregisterStreamOutcome {
        let Some(rec) = self.remove_gateway_stream_record(stream_id) else {
            return UnregisterStreamOutcome {
                had_project: false,
                disconnected: None,
            };
        };

        let now_ts = Utc::now().timestamp();
        self.record_recent_activity(
            &rec.client_id,
            rec.project.as_deref(),
            &rec.agent,
            rec.token_name.as_deref(),
            rec.client_kind.as_deref(),
            now_ts,
        );

        let had_project = rec.project.is_some();
        let disconnected = (!self.has_online_client(&rec.client_id)).then(|| {
            GatewayEvent::session_disconnected(
                rec.id,
                rec.client_id,
                canonical_client_identity(rec.token_name.as_deref(), &rec.agent).to_string(),
                rec.token_name,
                rec.project,
                reason,
            )
        });

        UnregisterStreamOutcome {
            had_project,
            disconnected,
        }
    }

    /// Computes global and per-project online connection counts.
    pub(crate) fn count_online_summary(&self) -> (usize, HashMap<String, usize>) {
        let (mut total, mut by_project, covered) = self.count_sessions_online_summary();
        self.accumulate_uncovered_streams(&covered, &mut total, &mut by_project);
        (total, by_project)
    }

    /// Lists active sessions and uncovered standalone gateway streams for a project.
    pub(crate) fn list_project_online_sessions(
        &self,
        project_id: &str,
        instances: &[InstanceInfoDto],
    ) -> Vec<ActiveSessionDto> {
        let (mut active_sessions, covered) =
            self.collect_project_sessions_with_covered(project_id, instances);
        self.append_uncovered_project_streams(project_id, &covered, &mut active_sessions);
        active_sessions.sort_by_key(|a| std::cmp::Reverse(a.started_at));
        active_sessions
    }

    /// Collects the set of currently active project IDs.
    pub(crate) fn active_project_ids(&self, session_idle_minutes: u64) -> HashSet<String> {
        let mut active = self.active_session_project_ids(session_idle_minutes);
        self.collect_stream_project_ids(&mut active);
        active
    }

    /// Scans for expired sessions and collects an online connection snapshot for maintenance.
    pub(crate) fn collect_maintenance_snapshot(
        &self,
        session_idle_minutes: u64,
    ) -> (Vec<(String, &'static str)>, usize, HashMap<String, usize>) {
        let (expired, mut total_online, mut by_project) =
            self.scan_sessions_for_maintenance(session_idle_minutes);
        self.accumulate_all_streams(&mut total_online, &mut by_project);
        (expired, total_online, by_project)
    }

    /// Switches the active project binding for an auto-routing session and its streams.
    pub(crate) fn set_auto_session_project(
        &self,
        params: AutoProjectSwitchParams<'_>,
    ) -> AutoSwitchOutcome {
        view::set_auto_session_project(self, params)
    }

    /// Migrates project IDs across sessions, streams, and recent activity when a project is renamed.
    pub(crate) fn migrate_renamed_project(&self, old_id: &str, new_id: &str) {
        view::migrate_renamed_project(self, old_id, new_id);
    }

    /// Counts active sessions currently holding pending tool updates under freeze mode.
    pub(crate) fn count_frozen_pending_sessions(&self) -> usize {
        reconcile::count_frozen_pending_sessions(self)
    }

    /// Runs three-phase recomputation of all active session views and returns notify handles and events.
    pub(crate) async fn recompute_views(
        &self,
        snap_fn: impl Fn() -> Arc<ConfigSnapshot>,
        store: Arc<ZevanStore>,
        force_sync: bool,
    ) -> ReconcileOutcome {
        reconcile::recompute_views(self, snap_fn, store, force_sync).await
    }
}
