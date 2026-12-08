//! Active session structs, lifecycle transitions, project switching, and online counts.

use std::{
    collections::{HashMap, HashSet},
    sync::{
        Arc,
        atomic::{AtomicI64, AtomicU64, Ordering},
    },
    time::{Duration, Instant},
};

use chrono::Utc;
use rmcp::{Peer, RoleServer, service::SubscriptionSink};

use crate::{api::dto::GatewayEvent, naming::SessionView, upstream::InstanceInfoDto};

use super::{
    ActiveSessionDto, SessionContext, SessionRegistration, SessionRegistry, build_client_id,
    build_inline_session_id, canonical_client_identity, view::make_inline_session,
};

/// Result of inserting a persistent session.
pub(crate) struct InsertPersistentOutcome {
    pub superseded_inline_id: Option<String>,
    pub connected_event: Option<GatewayEvent>,
}

/// Result of touching or registering an inline session.
#[derive(Default)]
pub(crate) struct InlineTouchOutcome {
    pub created_id: Option<String>,
    pub connected_event: Option<GatewayEvent>,
    pub view: Option<Arc<SessionView>>,
}

/// Result of finalizing and removing a session.
pub(crate) struct FinalizeSessionOutcome {
    pub had_project: bool,
    pub had_pending: bool,
    pub disconnected: Option<GatewayEvent>,
}

/// Grace window before expiring a session after its stream disconnects.
const STREAM_DISCONNECT_GRACE: Duration = Duration::from_secs(15);

/// Default idle timeout for stateless inline sessions.
const INLINE_SESSION_IDLE: Duration = Duration::from_secs(5 * 60);

/// Runtime state record for an active MCP session.
pub(crate) struct ActiveSession {
    pub id: String,
    pub project: Option<String>,
    pub auto_mode: bool,
    pub agent: String,
    pub token_name: Option<String>,
    pub client_kind: Option<String>,
    pub client_name: String,
    pub client_version: String,
    pub started_at: i64,
    pub started_instant: Instant,
    pub last_active_ts: AtomicI64,
    pub last_active_offset_ms: AtomicU64,
    pub has_opened_stream: bool,
    pub active_streams: usize,
    pub stream_disconnected_at: Option<Instant>,
    pub is_inline_stateless: bool,
    pub peer: Option<Peer<RoleServer>>,
    pub subscription_sink: Option<SubscriptionSink>,
    pub view: Arc<SessionView>,
    pub view_epoch: u64,
    pub has_pending_tool_update: bool,
}

impl ActiveSession {
    /// Updates the session's last-active timestamp and monotonic offset.
    pub(crate) fn touch_at(&self, now_ts: i64, now_inst: Instant) {
        self.last_active_ts.store(now_ts, Ordering::Relaxed);
        let offset_ms = now_inst
            .saturating_duration_since(self.started_instant)
            .as_millis()
            .min(u64::MAX as u128) as u64;
        self.last_active_offset_ms
            .store(offset_ms, Ordering::Relaxed);
    }

    /// Refreshes the session's last-active timestamp using the current clock.
    pub(crate) fn touch(&self) {
        self.touch_at(Utc::now().timestamp(), Instant::now());
    }

    /// Returns the last-active Unix timestamp in seconds.
    pub(crate) fn last_active_ts(&self) -> i64 {
        self.last_active_ts.load(Ordering::Relaxed)
    }

    /// Computes elapsed idle duration since the last activity.
    pub(crate) fn idle_elapsed(&self) -> Duration {
        let now_offset = Instant::now().saturating_duration_since(self.started_instant);
        let last_offset = Duration::from_millis(self.last_active_offset_ms.load(Ordering::Relaxed));
        now_offset.saturating_sub(last_offset)
    }

    /// Returns the canonical client display name.
    pub(crate) fn canonical_name(&self) -> &str {
        canonical_client_identity(self.token_name.as_deref(), &self.agent)
    }

    /// Builds the project-scoped stable client identifier.
    pub(crate) fn client_id(&self) -> String {
        build_client_id(self.canonical_name(), self.project.as_deref())
    }

    /// Builds the base client identifier without a project suffix.
    pub(crate) fn base_client_id(&self) -> String {
        build_client_id(self.canonical_name(), None)
    }

    /// Projects this active session into an admin API DTO.
    fn to_dto(&self, instances: &[InstanceInfoDto]) -> ActiveSessionDto {
        let owned = instances
            .iter()
            .filter(|i| i.owner_session.as_deref() == Some(self.id.as_str()))
            .map(|i| i.key.clone())
            .collect();
        ActiveSessionDto {
            id: self.id.clone(),
            project: self.project.clone(),
            auto_mode: self.auto_mode,
            agent: self.agent.clone(),
            token_name: self.token_name.clone(),
            client_kind: self.client_kind.clone(),
            client_name: self.client_name.clone(),
            client_version: self.client_version.clone(),
            started_at: self.started_at,
            last_active_ts: self.last_active_ts(),
            has_opened_stream: self.has_opened_stream,
            active_streams: self.active_streams,
            visible_tools: self.view.tools.len(),
            has_pending_tool_update: self.has_pending_tool_update,
            owned_instances: owned,
        }
    }
}

/// Removes a matching inline placeholder session while holding the sessions write lock.
fn remove_inline_session_locked(
    sessions: &mut HashMap<String, ActiveSession>,
    client_id: &str,
) -> Option<ActiveSession> {
    let inline_id = build_inline_session_id(client_id);
    sessions
        .get(&inline_id)
        .is_some_and(|s| s.is_inline_stateless)
        .then(|| sessions.remove(&inline_id))
        .flatten()
}

/// Fills missing client metadata fields on an existing session.
fn fill_client_meta(
    sess: &mut ActiveSession,
    client_kind: Option<&str>,
    client_name: &str,
    client_version: &str,
) {
    if sess.client_kind.is_none()
        && let Some(kind) = client_kind
    {
        sess.client_kind = Some(kind.to_string());
    }
    if sess.client_name.is_empty() && !client_name.is_empty() {
        sess.client_name = client_name.to_string();
    }
    if sess.client_version.is_empty() && !client_version.is_empty() {
        sess.client_version = client_version.to_string();
    }
}

/// Collects the set of client IDs covered by active stream-backed sessions.
fn covered_stream_clients_from_sessions(
    sessions: &HashMap<String, ActiveSession>,
) -> HashSet<String> {
    let mut covered = HashSet::new();
    for sess in sessions.values() {
        if sess.has_opened_stream {
            covered.insert(sess.client_id());
            if sess.auto_mode {
                covered.insert(build_client_id(sess.canonical_name(), None));
            }
        }
    }
    covered
}

/// Returns whether a session has exceeded its applicable idle or disconnect grace timeout.
fn is_session_expired(sess: &ActiveSession, session_idle: Duration, inline_idle: Duration) -> bool {
    if sess.has_opened_stream {
        sess.active_streams == 0
            && sess
                .stream_disconnected_at
                .is_some_and(|disc_at| disc_at.elapsed() >= STREAM_DISCONNECT_GRACE)
            && sess.idle_elapsed() >= STREAM_DISCONNECT_GRACE
    } else {
        let effective_idle = if sess.is_inline_stateless {
            inline_idle
        } else {
            session_idle
        };
        sess.idle_elapsed() >= effective_idle
    }
}

impl SessionRegistry {
    /// Removes a matching inline session during stream upgrade and extracts any inherited auto-mode project.
    pub(super) fn take_superseded_inline_for_stream(
        &self,
        canonical_name: &str,
        base_client_id: &str,
        project: Option<&str>,
        auto_mode: bool,
        session_id: Option<&str>,
    ) -> (Option<String>, Option<String>) {
        let mut sessions = self.sessions.write();
        let removed = if auto_mode {
            remove_inline_session_locked(&mut sessions, base_client_id)
        } else {
            remove_inline_session_locked(&mut sessions, &build_client_id(canonical_name, project))
        };
        let inherited = if auto_mode && project.is_none() {
            removed
                .as_ref()
                .and_then(|s| s.project.clone())
                .or_else(|| {
                    session_id.and_then(|sid| {
                        sessions
                            .get(sid)
                            .filter(|s| s.auto_mode)
                            .and_then(|s| s.project.clone())
                    })
                })
                .or_else(|| {
                    sessions
                        .values()
                        .filter(|s| s.auto_mode && s.base_client_id() == base_client_id)
                        .filter_map(|s| s.project.as_ref().map(|p| (s.last_active_ts(), p.clone())))
                        .max_by_key(|(ts, _)| *ts)
                        .map(|(_, p)| p)
                })
        } else {
            None
        };
        (removed.map(|s| s.id), inherited)
    }

    /// Finds an active auto-routing session for a client, preferring persistent over inline.
    pub(crate) fn find_active_auto_session(
        &self,
        canonical_name: &str,
    ) -> Option<(String, Option<String>, Arc<SessionView>)> {
        let base_client_id = build_client_id(canonical_name, None);
        let sessions = self.sessions.read();
        sessions
            .values()
            .filter(|s| s.auto_mode && s.base_client_id() == base_client_id)
            .max_by_key(|s| {
                (
                    !s.is_inline_stateless,
                    s.subscription_sink.is_some() || s.peer.is_some(),
                    s.project.is_some(),
                    s.last_active_ts(),
                )
            })
            .map(|s| {
                s.touch();
                (s.id.clone(), s.project.clone(), s.view.clone())
            })
    }

    /// Constructs a persistent session record and inserts it into the registry.
    pub(crate) fn register_persistent(
        &self,
        reg: SessionRegistration,
        subscription_sink: Option<SubscriptionSink>,
        view: SessionView,
    ) -> InsertPersistentOutcome {
        let now_ts = Utc::now().timestamp();
        let has_stream = subscription_sink.is_some();
        self.insert_persistent_session(ActiveSession {
            id: reg.id,
            project: reg.ctx.project,
            auto_mode: reg.ctx.auto_mode,
            agent: reg.ctx.agent,
            token_name: reg.ctx.token_name,
            client_kind: reg.ctx.client_kind,
            client_name: reg.client_name,
            client_version: reg.client_version,
            started_at: now_ts,
            started_instant: Instant::now(),
            last_active_ts: AtomicI64::new(now_ts),
            last_active_offset_ms: AtomicU64::new(0),
            has_opened_stream: has_stream,
            active_streams: usize::from(has_stream),
            stream_disconnected_at: None,
            is_inline_stateless: false,
            peer: None,
            subscription_sink,
            view: Arc::new(view),
            view_epoch: self.next_view_epoch(),
            has_pending_tool_update: false,
        })
    }

    /// Inserts a persistent session and upgrades any matching inline session.
    pub(crate) fn insert_persistent_session(
        &self,
        session: ActiveSession,
    ) -> InsertPersistentOutcome {
        let now_ts = session.started_at;
        let session_id = session.id.clone();
        let project = session.project.clone();
        let agent = session.agent.clone();
        let token_name = session.token_name.clone();
        let client_kind = session.client_kind.clone();
        let canonical_name = session.canonical_name().to_string();
        let client_id = session.client_id();

        let was_online = self.has_online_client(&client_id);

        let superseded_inline = {
            let mut sessions = self.sessions.write();
            let removed_inline = if session.auto_mode {
                remove_inline_session_locked(&mut sessions, &session.base_client_id())
            } else {
                remove_inline_session_locked(&mut sessions, &client_id)
            };
            sessions.insert(session_id.clone(), session);
            removed_inline
        };

        self.record_recent_activity(
            &client_id,
            project.as_deref(),
            &agent,
            token_name.as_deref(),
            client_kind.as_deref(),
            now_ts,
        );

        let connected_event = (!was_online).then(|| {
            GatewayEvent::session_connected(
                session_id,
                client_id,
                canonical_name,
                token_name,
                project,
            )
        });

        InsertPersistentOutcome {
            superseded_inline_id: superseded_inline.map(|s| s.id),
            connected_event,
        }
    }

    /// Registers or renews an inline session, skipping lazy view construction when unchanged.
    pub(crate) fn touch_or_register_inline_session<F>(
        &self,
        reg: SessionRegistration,
        build_view: F,
    ) -> InlineTouchOutcome
    where
        F: FnOnce() -> Arc<SessionView>,
    {
        let SessionRegistration {
            ctx,
            client_name,
            client_version,
            ..
        } = reg;
        let SessionContext {
            project,
            auto_mode,
            agent,
            token_name,
            client_kind,
        } = ctx;
        let now_ts = Utc::now().timestamp();
        let now_inst = Instant::now();
        let canonical_name = canonical_client_identity(token_name.as_deref(), &agent).to_string();
        let base_client_id = build_client_id(&canonical_name, None);
        let client_id = build_client_id(&canonical_name, project.as_deref());
        let inline_id = if auto_mode {
            build_inline_session_id(&base_client_id)
        } else {
            build_inline_session_id(&client_id)
        };

        self.record_recent_activity(
            &client_id,
            project.as_deref(),
            &agent,
            token_name.as_deref(),
            client_kind.as_deref(),
            now_ts,
        );

        let touch_persistent_locked =
            |sessions: &mut HashMap<String, ActiveSession>| -> Option<Arc<SessionView>> {
                let mut matched_view = None;
                for sess in sessions.values_mut() {
                    let matched = if auto_mode {
                        !sess.is_inline_stateless
                            && sess.auto_mode
                            && sess.base_client_id() == base_client_id
                    } else {
                        !sess.is_inline_stateless
                            && !sess.auto_mode
                            && sess.client_id() == client_id
                    };
                    if matched {
                        sess.touch_at(now_ts, now_inst);
                        fill_client_meta(sess, None, &client_name, &client_version);
                        if matched_view.is_none() {
                            matched_view = Some(sess.view.clone());
                        }
                    }
                }
                matched_view
            };

        if self.touch_gateway_streams_for_mode(&base_client_id, &client_id, auto_mode, now_ts) {
            let mut sessions = self.sessions.write();
            let cached_view = touch_persistent_locked(&mut sessions);
            return InlineTouchOutcome {
                view: cached_view,
                ..InlineTouchOutcome::default()
            };
        }

        let touch_existing = |existing: &mut ActiveSession,
                              new_view: Option<Arc<SessionView>>|
         -> Option<Arc<SessionView>> {
            existing.touch_at(now_ts, now_inst);
            fill_client_meta(
                existing,
                client_kind.as_deref(),
                &client_name,
                &client_version,
            );
            let keep_view = (existing.project == project && existing.auto_mode == auto_mode)
                || (auto_mode
                    && existing.auto_mode
                    && existing.project.is_some()
                    && project.is_none());
            if keep_view {
                return Some(existing.view.clone());
            }
            if let Some(view) = new_view {
                existing.project = project.clone();
                existing.auto_mode = auto_mode;
                existing.view = view.clone();
                existing.view_epoch = self.next_view_epoch();
                existing.has_pending_tool_update = false;
                return Some(view);
            }
            None
        };

        {
            let mut sessions = self.sessions.write();
            if let Some(cached_view) = touch_persistent_locked(&mut sessions).or_else(|| {
                sessions
                    .get_mut(&inline_id)
                    .and_then(|existing| touch_existing(existing, None))
            }) {
                return InlineTouchOutcome {
                    view: Some(cached_view),
                    ..InlineTouchOutcome::default()
                };
            }
        }

        let view = build_view();

        let (created, resolved_view) = {
            let mut sessions = self.sessions.write();
            if let Some(existing_view) = touch_persistent_locked(&mut sessions).or_else(|| {
                sessions
                    .get_mut(&inline_id)
                    .and_then(|existing| touch_existing(existing, Some(view.clone())))
            }) {
                (false, existing_view)
            } else {
                sessions.insert(
                    inline_id.clone(),
                    make_inline_session(
                        SessionRegistration {
                            id: inline_id.clone(),
                            ctx: SessionContext {
                                project: project.clone(),
                                auto_mode,
                                agent,
                                token_name: token_name.clone(),
                                client_kind,
                            },
                            client_name,
                            client_version,
                        },
                        now_ts,
                        now_inst,
                        view.clone(),
                        self.next_view_epoch(),
                    ),
                );
                (true, view)
            }
        };

        if !created {
            return InlineTouchOutcome {
                view: Some(resolved_view),
                ..InlineTouchOutcome::default()
            };
        }
        InlineTouchOutcome {
            created_id: Some(inline_id.clone()),
            connected_event: Some(GatewayEvent::session_connected(
                inline_id,
                client_id,
                canonical_name,
                token_name,
                project,
            )),
            view: Some(resolved_view),
        }
    }

    /// Attaches a downstream MCP peer handle to an active session.
    pub(crate) fn attach_session_peer(&self, id: &str, peer: Peer<RoleServer>) {
        if let Some(sess) = self.sessions.write().get_mut(id) {
            sess.peer = Some(peer);
            sess.touch();
        }
    }

    /// Refreshes the last-active timestamp for a session by ID.
    pub(crate) fn touch_session(&self, id: &str) {
        if let Some(sess) = self.sessions.read().get(id) {
            sess.touch();
        }
    }

    /// Marks that a session has opened a streaming connection.
    pub(crate) fn on_stream_opened(&self, id: &str) {
        if let Some(sess) = self.sessions.write().get_mut(id) {
            sess.has_opened_stream = true;
            sess.active_streams = sess.active_streams.saturating_add(1);
            sess.stream_disconnected_at = None;
            sess.touch();
        }
    }

    /// Marks that a session's streaming connection has closed.
    pub(crate) fn on_stream_closed(&self, id: &str) {
        if let Some(sess) = self.sessions.write().get_mut(id) {
            sess.active_streams = sess.active_streams.saturating_sub(1);
            if sess.active_streams == 0 {
                sess.stream_disconnected_at = Some(Instant::now());
            }
        }
    }

    /// Removes a session and prepares recent activity and disconnect event payloads.
    pub(crate) fn remove_session(&self, id: &str, reason: &str) -> Option<FinalizeSessionOutcome> {
        let sess = self.sessions.write().remove(id)?;
        let canonical_name = sess.canonical_name().to_string();
        let client_id = sess.client_id();
        if reason == "closed" {
            self.clear_recent_activity(&client_id);
            if sess.auto_mode {
                self.clear_recent_activity(&build_client_id(&canonical_name, None));
            }
        } else {
            self.record_recent_activity(
                &client_id,
                sess.project.as_deref(),
                &sess.agent,
                sess.token_name.as_deref(),
                sess.client_kind.as_deref(),
                Utc::now().timestamp(),
            );
        }
        let had_project = sess.project.is_some();
        let had_pending = sess.has_pending_tool_update;
        let disconnected = (!self.has_online_client(&client_id)).then(|| {
            GatewayEvent::session_disconnected(
                sess.id,
                client_id,
                canonical_name,
                sess.token_name,
                sess.project,
                reason,
            )
        });
        Some(FinalizeSessionOutcome {
            had_project,
            had_pending,
            disconnected,
        })
    }

    /// Lists DTOs for all active sessions.
    pub(crate) fn list_active_sessions(
        &self,
        instances: &[InstanceInfoDto],
    ) -> Vec<ActiveSessionDto> {
        let sessions = self.sessions.read();
        let mut out: Vec<ActiveSessionDto> =
            sessions.values().map(|s| s.to_dto(instances)).collect();
        out.sort_by_key(|a| std::cmp::Reverse(a.started_at));
        out
    }

    /// Counts total and per-project active sessions plus the set of stream-covered clients.
    pub(super) fn count_sessions_online_summary(
        &self,
    ) -> (usize, HashMap<String, usize>, HashSet<String>) {
        let sessions = self.sessions.read();
        let total = sessions.len();
        let mut by_project: HashMap<String, usize> = HashMap::new();
        for sess in sessions.values() {
            if let Some(ref pid) = sess.project {
                *by_project.entry(pid.clone()).or_insert(0) += 1;
            }
        }
        let covered = covered_stream_clients_from_sessions(&sessions);
        (total, by_project, covered)
    }

    /// Collects active session DTOs for a project along with stream-covered clients.
    pub(super) fn collect_project_sessions_with_covered(
        &self,
        project_id: &str,
        instances: &[InstanceInfoDto],
    ) -> (Vec<ActiveSessionDto>, HashSet<String>) {
        let sessions = self.sessions.read();
        let covered = covered_stream_clients_from_sessions(&sessions);
        let list = sessions
            .values()
            .filter(|s| s.project.as_deref() == Some(project_id))
            .map(|s| s.to_dto(instances))
            .collect();
        (list, covered)
    }

    /// Collects project IDs bound to unexpired active sessions.
    pub(super) fn active_session_project_ids(&self, session_idle_minutes: u64) -> HashSet<String> {
        let session_idle = Duration::from_secs(session_idle_minutes.max(1).saturating_mul(60));
        let inline_idle = session_idle.min(INLINE_SESSION_IDLE);
        let mut active = HashSet::new();
        let sessions = self.sessions.read();
        for sess in sessions.values() {
            if is_session_expired(sess, session_idle, inline_idle) {
                continue;
            }
            if let Some(ref pid) = sess.project
                && !pid.trim().is_empty()
            {
                active.insert(pid.clone());
            }
        }
        active
    }

    /// Scans sessions to partition expired ones and count remaining active connections.
    pub(super) fn scan_sessions_for_maintenance(
        &self,
        session_idle_minutes: u64,
    ) -> (Vec<(String, &'static str)>, usize, HashMap<String, usize>) {
        let session_idle = Duration::from_secs(session_idle_minutes.max(1).saturating_mul(60));
        let inline_idle = session_idle.min(INLINE_SESSION_IDLE);
        let mut expired = Vec::new();
        let mut total_online = 0usize;
        let mut by_project: HashMap<String, usize> = HashMap::new();
        let sessions = self.sessions.read();
        for (id, sess) in sessions.iter() {
            if is_session_expired(sess, session_idle, inline_idle) {
                let reason = if sess.has_opened_stream {
                    "stream_disconnected"
                } else {
                    "idle_timeout"
                };
                expired.push((id.clone(), reason));
                continue;
            }
            total_online += 1;
            if let Some(ref proj) = sess.project {
                *by_project.entry(proj.clone()).or_insert(0) += 1;
            }
        }
        (expired, total_online, by_project)
    }
}
