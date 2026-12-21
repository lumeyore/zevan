//! Stateless inline session renewal, active auto-session selection, and stream upgrade helpers.

use std::{
    collections::HashMap,
    sync::{
        Arc,
        atomic::{AtomicI64, AtomicU64, Ordering},
    },
    time::Instant,
};

use chrono::Utc;

use crate::{
    api::dto::GatewayEvent,
    config::{ConfigSnapshot, ToolsModeOverride},
    naming::{FrozenProjectIndex, SessionView, ViewSourceStamp, build_session_view_with_options},
    store::ZevanStore,
};

use super::{
    ActiveSession, HttpRequestTrackOutcome, SessionContext, SessionKind, SessionRegistration,
    SessionRegistry, build_client_id, build_inline_session_id, canonical_client_identity,
    sessions::{alloc_activity_seq, remove_inline_session_locked},
};

/// Fills missing client metadata fields on an existing session.
fn fill_client_meta(
    sess: &mut ActiveSession,
    client_kind: Option<&str>,
    client_name: &str,
    client_version: &str,
) {
    if sess.client_kind.is_none() {
        sess.client_kind = client_kind.map(String::from);
    }
    if sess.client_name.is_empty() && !client_name.is_empty() {
        sess.client_name = client_name.to_string();
    }
    if sess.client_version.is_empty() && !client_version.is_empty() {
        sess.client_version = client_version.to_string();
    }
}

/// Constructs a stateless inline session record.
pub(super) fn make_inline_session(
    reg: SessionRegistration,
    now_ts: i64,
    now_inst: Instant,
    view: Arc<SessionView>,
    view_epoch: u64,
    fallback_stamp: Option<ViewSourceStamp>,
) -> ActiveSession {
    let view_stamp = view.source_stamp.clone().or(fallback_stamp);
    ActiveSession {
        id: reg.id,
        project: reg.ctx.project,
        auto_mode: reg.ctx.auto_mode,
        tools_override: reg.ctx.tools_override,
        agent: reg.ctx.agent,
        token_name: reg.ctx.token_name,
        client_kind: reg.ctx.client_kind,
        reported_at_registration: false,
        client_name: reg.client_name,
        client_version: reg.client_version,
        started_at: now_ts,
        started_instant: now_inst,
        last_active_ts: AtomicI64::new(now_ts),
        last_active_offset_ms: AtomicU64::new(0),
        has_opened_stream: false,
        active_streams: 0,
        stream_disconnected_at: None,
        kind: SessionKind::Inline,
        activity_seq: AtomicU64::new(alloc_activity_seq()),
        view_stamp,
        peer: None,
        subscription_sink: None,
        view,
        view_epoch,
        has_pending_tool_update: false,
    }
}

/// Result of touching or registering an inline session.
#[derive(Default)]
pub(crate) struct InlineTouchOutcome {
    pub session_id: Option<String>,
    pub created_id: Option<String>,
    pub connected_event: Option<GatewayEvent>,
    pub view: Option<Arc<SessionView>>,
    pub reused_project: Option<Option<String>>,
    pub preserved_frozen: bool,
}

/// Controls whether touching an inline session needs a freshly constructed view on miss or drift.
#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum ViewNeed {
    Required,
    InsertOnly,
}

/// Options controlling inline session renewal, freeze preservation, and stream checks.
#[derive(Clone, Copy)]
pub(crate) struct InlineTouchOptions<'a> {
    pub stamp: Option<&'a ViewSourceStamp>,
    pub freeze_tools: bool,
    pub view_need: ViewNeed,
    pub check_gateway_streams: bool,
}

/// Request descriptor for resolving or refreshing a stateless auto-routing view.
pub(crate) struct InlineViewRequest<'a> {
    pub project: Option<&'a str>,
    pub auto_mode: bool,
    pub tools_override: ToolsModeOverride,
    pub client_identity: &'a str,
    pub token_name: Option<&'a str>,
    pub client_kind: Option<&'a str>,
    pub bound_agent: Option<&'a str>,
    pub raw_client_name: &'a str,
}

/// Resolved stateless or auto-routing session view with freeze and creation metadata.
pub(crate) struct InlineViewActivation {
    pub session_id: String,
    pub project: Option<String>,
    pub view: Arc<SessionView>,
    pub allow_view_writeback: bool,
    pub created_event: Option<GatewayEvent>,
    pub created_new: bool,
}

struct ActiveAutoSession {
    session_id: String,
    project: Option<String>,
    tools_override: ToolsModeOverride,
    view: Arc<SessionView>,
    is_view_current: bool,
}

enum PersistentMatch {
    ReuseView {
        session_id: String,
        project: Option<String>,
        view: Arc<SessionView>,
    },
    KeepFrozen {
        session_id: String,
    },
}

/// Converts a matched persistent session into an authoritative `InlineTouchOutcome`.
fn resolve_persistent_outcome<F>(
    matched: PersistentMatch,
    view_need: ViewNeed,
    preloaded_view: Option<Arc<SessionView>>,
    build_view: F,
) -> InlineTouchOutcome
where
    F: FnOnce() -> Arc<SessionView>,
{
    match matched {
        PersistentMatch::ReuseView {
            session_id,
            project,
            view,
        } => InlineTouchOutcome {
            session_id: Some(session_id),
            reused_project: Some(project),
            view: Some(view),
            ..Default::default()
        },
        PersistentMatch::KeepFrozen { session_id } => InlineTouchOutcome {
            session_id: Some(session_id),
            view: preloaded_view.or_else(|| (view_need == ViewNeed::Required).then(build_view)),
            preserved_frozen: true,
            ..Default::default()
        },
    }
}

/// Extracts a valid auto-mode project ID if it still exists in `snap`.
fn valid_project_in_snapshot(snap: &ConfigSnapshot, project: Option<&str>) -> Option<String> {
    project
        .filter(|pid| snap.projects.contains_key(*pid))
        .map(String::from)
}

impl SessionRegistry {
    /// Removes a matching inline session during stream upgrade and returns its inherited project if fresh.
    pub(super) fn take_superseded_inline_for_stream(
        &self,
        canonical_name: &str,
        base_client_id: &str,
        project: Option<&str>,
        auto_mode: bool,
        session_id: Option<&str>,
    ) -> (Option<String>, Option<String>) {
        let mut sessions = self.sessions.write();
        if let Some(sid) = session_id {
            let inherited = (auto_mode && project.is_none())
                .then(|| {
                    sessions
                        .get(sid)
                        .filter(|s| s.auto_mode)
                        .and_then(|s| s.project.clone())
                })
                .flatten();
            return (None, inherited);
        }

        let target_id = if auto_mode {
            base_client_id.to_string()
        } else {
            build_client_id(canonical_name, project)
        };
        let removed = remove_inline_session_locked(&mut sessions, &target_id);
        let inherited = (auto_mode && project.is_none())
            .then(|| {
                removed
                    .as_ref()
                    .filter(|s| !s.has_pending_tool_update)
                    .and_then(|s| s.project.clone())
            })
            .flatten();
        (removed.map(|s| s.id), inherited)
    }

    /// Tracks an authenticated `/gateway` HTTP request and lazily creates an inline session if needed.
    pub(crate) fn record_gateway_http_request(
        &self,
        snap: &ConfigSnapshot,
        store: &ZevanStore,
        mut ctx: SessionContext,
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
        let record_activity = |cid: &str, context: &SessionContext| {
            self.record_recent_activity(
                cid,
                context.project.as_deref(),
                &context.agent,
                context.token_name.as_deref(),
                context.client_kind.as_deref(),
                now_ts,
            );
        };
        if let Some(sid) = session_id {
            record_activity(&client_id, &ctx);
            self.touch_session(sid);
            return HttpRequestTrackOutcome::default();
        }
        let base_client_id = build_client_id(&canonical_name, None);
        if self.touch_gateway_streams_for_mode(&base_client_id, &client_id, ctx.auto_mode, now_ts) {
            record_activity(&client_id, &ctx);
            return HttpRequestTrackOutcome::default();
        }
        let stamp = ViewSourceStamp::capture(snap, store);
        let probe_project = ctx.project.clone();
        if ctx.auto_mode
            && ctx.project.is_none()
            && let Some(active_proj) = self.find_active_auto_project(&canonical_name, snap, &stamp)
        {
            ctx.project = Some(active_proj);
        }
        let view_ctx = ctx.clone();
        let outcome = self.touch_or_register_inline_session_with_store(
            store,
            SessionRegistration::new(String::new(), ctx, String::new(), String::new())
                .with_kind(SessionKind::Inline),
            InlineTouchOptions {
                stamp: Some(&stamp),
                freeze_tools: snap.config.data.freeze_session_tools,
                view_need: ViewNeed::InsertOnly,
                check_gateway_streams: false,
            },
            || {
                let visibility_agent = snap.config.data.resolve_client_visibility_id(
                    view_ctx.client_kind.as_deref(),
                    None,
                    view_ctx.token_name.as_deref(),
                    Some(view_ctx.agent.as_str()),
                );
                Arc::new(build_session_view_with_options(
                    snap,
                    store,
                    view_ctx.project.as_deref(),
                    &visibility_agent,
                    view_ctx.auto_mode,
                    view_ctx.tools_override,
                    None,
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
        opts: InlineTouchOptions<'_>,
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
        let outcome = self.touch_or_register_inline_session_checked(reg, opts, build_view);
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

    /// Selects the highest-priority non-stateful auto-routing session, preferring fresh views.
    fn find_active_auto_session(
        &self,
        canonical_name: &str,
        stamp: &ViewSourceStamp,
    ) -> Option<ActiveAutoSession> {
        let base_client_id = build_client_id(canonical_name, None);
        let sessions = self.sessions.read();
        sessions
            .values()
            .filter(|s| {
                s.kind != SessionKind::Stateful
                    && s.auto_mode
                    && s.base_client_id() == base_client_id
            })
            .max_by_key(|s| {
                (
                    s.is_view_current(stamp),
                    s.kind == SessionKind::Subscription,
                    s.activity_seq.load(Ordering::Relaxed),
                )
            })
            .map(|s| {
                s.touch();
                ActiveAutoSession {
                    session_id: s.id.clone(),
                    project: s.project.clone(),
                    tools_override: s.tools_override,
                    view: s.view.clone(),
                    is_view_current: s.is_view_current(stamp),
                }
            })
    }

    /// Returns the inherited auto-mode project for a stateless HTTP tracker without stealing stale views.
    pub(super) fn find_active_auto_project(
        &self,
        canonical_name: &str,
        snap: &ConfigSnapshot,
        stamp: &ViewSourceStamp,
    ) -> Option<String> {
        let candidate = self.find_active_auto_session(canonical_name, stamp)?;
        valid_project_in_snapshot(snap, candidate.project.as_deref())
    }

    /// Resolves a fresh stateless or auto-routing view, rebuilding from `snap` rather than leaking frozen snapshots.
    pub(crate) fn resolve_inline_view(
        &self,
        snap: &ConfigSnapshot,
        store: &ZevanStore,
        req: InlineViewRequest<'_>,
    ) -> InlineViewActivation {
        let stamp = ViewSourceStamp::capture(snap, store);
        let canonical_name = canonical_client_identity(req.token_name, req.client_identity);

        let mut inherited_project: Option<String> = None;
        let mut inherited_frozen: Option<FrozenProjectIndex> = None;

        if req.auto_mode
            && let Some(cand) = self.find_active_auto_session(canonical_name, &stamp)
        {
            let valid_proj = valid_project_in_snapshot(snap, cand.project.as_deref());
            let scope_matches = req.project.is_none() || req.project == valid_proj.as_deref();
            if cand.is_view_current && cand.tools_override == req.tools_override && scope_matches {
                return InlineViewActivation {
                    session_id: cand.session_id,
                    project: valid_proj,
                    view: cand.view,
                    allow_view_writeback: true,
                    created_event: None,
                    created_new: false,
                };
            }
            inherited_project = valid_proj;
            if cand.is_view_current {
                inherited_frozen = cand.view.auto_project_index.clone();
            }
        }

        let effective_project = if req.auto_mode {
            req.project
                .map(String::from)
                .or(inherited_project)
                .or_else(|| {
                    valid_project_in_snapshot(
                        snap,
                        self.find_auto_stream_project(canonical_name).as_deref(),
                    )
                })
        } else {
            req.project.map(String::from)
        };

        let inline_id = build_inline_session_id(&build_client_id(
            canonical_name,
            if req.auto_mode {
                None
            } else {
                effective_project.as_deref()
            },
        ));

        let visibility_agent = snap.config.data.resolve_client_visibility_id(
            req.client_kind,
            req.bound_agent,
            req.token_name,
            (!req.raw_client_name.trim().is_empty()).then_some(req.raw_client_name),
        );
        let eff_proj_ref = effective_project.as_deref();
        let make_view = || {
            Arc::new(build_session_view_with_options(
                snap,
                store,
                eff_proj_ref,
                &visibility_agent,
                req.auto_mode,
                req.tools_override,
                inherited_frozen.as_ref(),
            ))
        };

        let ctx = SessionContext::new(
            effective_project.clone(),
            req.auto_mode,
            req.client_identity.to_string(),
            req.token_name.map(String::from),
            req.client_kind.map(String::from),
        )
        .with_tools_override(req.tools_override);
        let reg = SessionRegistration::new(
            String::new(),
            ctx,
            req.raw_client_name.to_string(),
            String::new(),
        )
        .with_kind(SessionKind::Inline);

        let outcome = self.touch_or_register_inline_session_with_store(
            store,
            reg,
            InlineTouchOptions {
                stamp: Some(&stamp),
                freeze_tools: snap.config.data.freeze_session_tools,
                view_need: ViewNeed::Required,
                check_gateway_streams: true,
            },
            make_view,
        );
        let created_new = outcome.created_id.is_some();
        let allow_view_writeback = created_new || !outcome.preserved_frozen;
        let resolved_sid = outcome.session_id.unwrap_or(inline_id);
        let view = outcome.view.unwrap_or_else(make_view);
        let project = outcome
            .reused_project
            .map(|p| valid_project_in_snapshot(snap, p.as_deref()))
            .unwrap_or(effective_project);

        InlineViewActivation {
            session_id: resolved_sid,
            project,
            view,
            allow_view_writeback,
            created_event: outcome.connected_event,
            created_new,
        }
    }

    /// Registers or renews an inline session, never returning a stale frozen persistent or inline view.
    pub(crate) fn touch_or_register_inline_session_checked<F>(
        &self,
        reg: SessionRegistration,
        opts: InlineTouchOptions<'_>,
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
        let now_ts = Utc::now().timestamp();
        let now_inst = Instant::now();
        let canonical_name =
            canonical_client_identity(ctx.token_name.as_deref(), &ctx.agent).to_string();
        let base_client_id = build_client_id(&canonical_name, None);
        let client_id = build_client_id(&canonical_name, ctx.project.as_deref());
        let inline_id = build_inline_session_id(if ctx.auto_mode {
            &base_client_id
        } else {
            &client_id
        });

        self.record_recent_activity(
            &client_id,
            ctx.project.as_deref(),
            &ctx.agent,
            ctx.token_name.as_deref(),
            ctx.client_kind.as_deref(),
            now_ts,
        );

        let touch_persistent_locked =
            |sessions: &mut HashMap<String, ActiveSession>| -> Option<PersistentMatch> {
                let picked_id = sessions
                    .values()
                    .filter(|sess| {
                        sess.kind != SessionKind::Inline
                            && sess.auto_mode == ctx.auto_mode
                            && (!ctx.auto_mode || sess.kind != SessionKind::Stateful)
                            && if ctx.auto_mode {
                                sess.base_client_id() == base_client_id
                            } else {
                                sess.client_id() == client_id
                            }
                    })
                    .max_by_key(|s| {
                        (
                            opts.stamp.is_none_or(|st| s.is_view_current(st)),
                            s.kind == SessionKind::Subscription,
                            s.activity_seq.load(Ordering::Relaxed),
                        )
                    })
                    .map(|s| s.id.clone())?;
                let sess = sessions.get_mut(&picked_id)?;
                sess.touch_at(now_ts, now_inst);
                fill_client_meta(sess, None, &client_name, &client_version);
                let fresh = opts.stamp.is_none_or(|st| sess.is_view_current(st));
                let scope_matches = !ctx.auto_mode
                    || ctx
                        .project
                        .as_deref()
                        .is_none_or(|p| sess.project.as_deref() == Some(p));
                if fresh
                    && !sess.has_pending_tool_update
                    && sess.tools_override == ctx.tools_override
                    && scope_matches
                {
                    Some(PersistentMatch::ReuseView {
                        session_id: picked_id,
                        project: sess.project.clone(),
                        view: sess.view.clone(),
                    })
                } else {
                    Some(PersistentMatch::KeepFrozen {
                        session_id: picked_id,
                    })
                }
            };

        if opts.check_gateway_streams
            && self.touch_gateway_streams_for_mode(
                &base_client_id,
                &client_id,
                ctx.auto_mode,
                now_ts,
            )
        {
            let matched = {
                let mut sessions = self.sessions.write();
                touch_persistent_locked(&mut sessions)
            };
            return match matched {
                Some(m) => resolve_persistent_outcome(m, opts.view_need, None, build_view),
                None => InlineTouchOutcome::default(),
            };
        }

        let is_view_fresh = |sess: &ActiveSession| -> bool {
            !sess.has_pending_tool_update && opts.stamp.is_none_or(|st| sess.is_view_current(st))
        };
        let should_preserve_frozen = |sess: &ActiveSession| -> bool {
            sess.has_pending_tool_update
                || (opts.freeze_tools
                    && (!is_view_fresh(sess) || sess.tools_override != ctx.tools_override))
        };

        let touch_existing = |existing: &mut ActiveSession,
                              new_view: Option<Arc<SessionView>>|
         -> Option<(Arc<SessionView>, Option<Option<String>>, bool)> {
            existing.touch_at(now_ts, now_inst);
            fill_client_meta(
                existing,
                ctx.client_kind.as_deref(),
                &client_name,
                &client_version,
            );
            let preserve_auto = ctx.auto_mode
                && existing.auto_mode
                && existing.project.is_some()
                && ctx.project.is_none();
            let context_matches = existing.tools_override == ctx.tools_override
                && ((existing.project == ctx.project && existing.auto_mode == ctx.auto_mode)
                    || preserve_auto);
            if context_matches && is_view_fresh(existing) {
                return Some((existing.view.clone(), Some(existing.project.clone()), false));
            }
            if should_preserve_frozen(existing) {
                // Keep frozen or debounce-drifted inline sessions intact while serving rebuilt views when required.
                return new_view.map(|v| (v, None, true));
            }
            if let Some(view) = new_view {
                if !preserve_auto {
                    existing.project = ctx.project.clone();
                }
                existing.auto_mode = ctx.auto_mode;
                existing.tools_override = ctx.tools_override;
                existing.view = view.clone();
                existing.view_epoch = self.next_view_epoch();
                existing.view_stamp = view.source_stamp.clone().or_else(|| opts.stamp.cloned());
                existing.has_pending_tool_update = false;
                return Some((view, Some(existing.project.clone()), false));
            }
            None
        };

        enum FirstPassResult {
            Persistent(PersistentMatch),
            Outcome(Box<InlineTouchOutcome>),
            NeedBuild,
        }

        let first_pass = {
            let mut sessions = self.sessions.write();
            if let Some(m) = touch_persistent_locked(&mut sessions) {
                FirstPassResult::Persistent(m)
            } else if let Some(existing) = sessions.get_mut(&inline_id) {
                if let Some((view, reused_project, preserved_frozen)) =
                    touch_existing(existing, None)
                {
                    FirstPassResult::Outcome(Box::new(InlineTouchOutcome {
                        session_id: Some(inline_id.clone()),
                        reused_project,
                        view: Some(view),
                        preserved_frozen,
                        ..Default::default()
                    }))
                } else if opts.view_need == ViewNeed::InsertOnly && should_preserve_frozen(existing)
                {
                    FirstPassResult::Outcome(Box::new(InlineTouchOutcome {
                        session_id: Some(inline_id.clone()),
                        preserved_frozen: true,
                        ..Default::default()
                    }))
                } else {
                    FirstPassResult::NeedBuild
                }
            } else {
                FirstPassResult::NeedBuild
            }
        };
        match first_pass {
            FirstPassResult::Persistent(m) => {
                return resolve_persistent_outcome(m, opts.view_need, None, build_view);
            }
            FirstPassResult::Outcome(outcome) => return *outcome,
            FirstPassResult::NeedBuild => {}
        }

        let view = build_view();
        let (token_name, project) = (ctx.token_name.clone(), ctx.project.clone());
        enum SecondPassResult {
            Persistent(PersistentMatch),
            Outcome(Box<InlineTouchOutcome>),
        }

        let second_pass = {
            let mut sessions = self.sessions.write();
            if let Some(m) = touch_persistent_locked(&mut sessions) {
                SecondPassResult::Persistent(m)
            } else if let Some((existing_view, reused_project, preserved_frozen)) = sessions
                .get_mut(&inline_id)
                .and_then(|e| touch_existing(e, Some(view.clone())))
            {
                SecondPassResult::Outcome(Box::new(InlineTouchOutcome {
                    session_id: Some(inline_id),
                    reused_project,
                    view: Some(existing_view),
                    preserved_frozen,
                    ..Default::default()
                }))
            } else {
                let reg =
                    SessionRegistration::new(inline_id.clone(), ctx, client_name, client_version)
                        .with_kind(SessionKind::Inline);
                sessions.insert(
                    inline_id.clone(),
                    make_inline_session(
                        reg,
                        now_ts,
                        now_inst,
                        view.clone(),
                        self.next_view_epoch(),
                        opts.stamp.cloned(),
                    ),
                );
                SecondPassResult::Outcome(Box::new(InlineTouchOutcome {
                    session_id: Some(inline_id.clone()),
                    created_id: Some(inline_id.clone()),
                    connected_event: Some(GatewayEvent::session_connected(
                        inline_id,
                        client_id,
                        canonical_name,
                        token_name,
                        project,
                    )),
                    view: Some(view.clone()),
                    reused_project: None,
                    preserved_frozen: false,
                }))
            }
        };

        let view_fallback = view.clone();
        match second_pass {
            SecondPassResult::Persistent(m) => {
                resolve_persistent_outcome(m, opts.view_need, Some(view), move || view_fallback)
            }
            SecondPassResult::Outcome(outcome) => *outcome,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        config::{
            AppConfig, GlobalManifest, ProjectManifest, ProjectScope, TransportKind, UpstreamDef,
            VersionedDoc,
        },
        state::session_registry::{AutoProjectSwitchParams, reconcile},
        store::CatalogEntry,
    };
    use indexmap::IndexMap;
    use rmcp::model::Tool;
    use serde_json::Map;

    fn make_test_snap(freeze_tools: bool, deny: &[&str]) -> ConfigSnapshot {
        let mut cfg = AppConfig::generate_default();
        cfg.freeze_session_tools = freeze_tools;
        let mut glob_up = UpstreamDef {
            transport: TransportKind::Http,
            url: Some("http://127.0.0.1:18999/mcp".into()),
            enabled: true,
            ..Default::default()
        };
        glob_up.tools.deny = deny.iter().map(|s| (*s).to_string()).collect();
        let mut ups = IndexMap::new();
        ups.insert("glob-svc".into(), glob_up);
        ups.insert(
            "alpha-svc".into(),
            UpstreamDef {
                transport: TransportKind::Http,
                url: Some("http://127.0.0.1:18998/mcp".into()),
                enabled: true,
                project_scope: ProjectScope::selected(["alpha"]),
                ..Default::default()
            },
        );
        let mut projects = IndexMap::new();
        projects.insert(
            "alpha".into(),
            VersionedDoc {
                data: ProjectManifest {
                    name: "Alpha".into(),
                    root: "/tmp/alpha".into(),
                    ..Default::default()
                },
                revision: "rp-1".into(),
            },
        );
        ConfigSnapshot {
            config: VersionedDoc {
                data: cfg,
                revision: "rc-1".into(),
            },
            global: VersionedDoc {
                data: GlobalManifest {
                    upstreams: ups,
                    ..Default::default()
                },
                revision: "rg-1".into(),
            },
            projects,
            reload_errors: vec![],
            derived_cache: Default::default(),
        }
    }

    fn seed_catalog(store: &ZevanStore, snap: &ConfigSnapshot) {
        let empty = Arc::new(Map::new());
        let glob_def = snap.global.data.upstreams.get("glob-svc").unwrap();
        let glob_fp = snap
            .catalog_fingerprint_for("global", "glob-svc", glob_def, None)
            .into_owned();
        store
            .upsert_catalog(&CatalogEntry {
                fingerprint: glob_fp,
                upstream: "glob-svc".into(),
                project: String::new(),
                fetched_at: 100,
                server_info: None,
                instructions: None,
                tools: vec![
                    Tool::new("ping", "Ping", empty.clone()),
                    Tool::new("pong", "Pong", empty.clone()),
                ],
            })
            .unwrap();
        let alpha_def = snap.global.data.upstreams.get("alpha-svc").unwrap();
        let alpha_fp = snap
            .catalog_fingerprint_for("global", "alpha-svc", alpha_def, None)
            .into_owned();
        store
            .upsert_catalog(&CatalogEntry {
                fingerprint: alpha_fp,
                upstream: "alpha-svc".into(),
                project: String::new(),
                fetched_at: 100,
                server_info: None,
                instructions: None,
                tools: vec![Tool::new("status", "Status", empty)],
            })
            .unwrap();
    }

    #[test]
    fn resolve_inline_view_targets_unfrozen_sub_on_tools_override_mismatch() {
        let tmp = tempfile::tempdir().unwrap();
        let store = ZevanStore::open(&tmp.path().join("zevan.db")).unwrap();
        let snap = make_test_snap(false, &[]);
        seed_catalog(&store, &snap);
        let reg = SessionRegistry::new();

        let sub_view = Arc::new(build_session_view_with_options(
            &snap,
            &store,
            None,
            "Cursor",
            true,
            ToolsModeOverride::Auto,
            None,
        ));
        let ctx = SessionContext::new(None, true, "Cursor".into(), Some("Cursor".into()), None);
        reg.register_persistent(
            SessionRegistration::new("sub-1".into(), ctx, "Cursor".into(), "1.0".into())
                .with_kind(SessionKind::Subscription),
            None,
            sub_view.as_ref().clone(),
        );

        let act = reg.resolve_inline_view(
            &snap,
            &store,
            InlineViewRequest {
                client_identity: "Cursor",
                token_name: Some("Cursor"),
                client_kind: None,
                bound_agent: None,
                raw_client_name: "Cursor",
                auto_mode: true,
                project: None,
                tools_override: ToolsModeOverride::All,
            },
        );
        assert_eq!(act.session_id, "sub-1");
        assert!(!act.allow_view_writeback);
        assert!(!act.created_new);

        let next_view = Arc::new(build_session_view_with_options(
            &snap,
            &store,
            Some("alpha"),
            "Cursor",
            true,
            ToolsModeOverride::Auto,
            None,
        ));
        let out = reg.set_auto_session_project(AutoProjectSwitchParams {
            target_project: Some("alpha".into()),
            agent: "Cursor",
            token_name: Some("Cursor"),
            client_kind: None,
            raw_client_name: "Cursor",
            session_id: &act.session_id,
            tools_override: ToolsModeOverride::Auto,
            new_view: next_view,
        });
        assert!(out.connected_event.is_some());
        assert_eq!(
            reg.with_session("sub-1", |s| (s.project.clone(), s.tools_override)),
            Some((Some("alpha".into()), ToolsModeOverride::Auto))
        );
    }

    #[test]
    fn resolve_inline_view_creates_writable_inline_when_no_persistent_session() {
        let tmp = tempfile::tempdir().unwrap();
        let store = ZevanStore::open(&tmp.path().join("zevan.db")).unwrap();
        let snap = make_test_snap(true, &[]);
        seed_catalog(&store, &snap);
        let reg = SessionRegistry::new();

        let act = reg.resolve_inline_view(
            &snap,
            &store,
            InlineViewRequest {
                client_identity: "Codex",
                token_name: Some("Codex"),
                client_kind: None,
                bound_agent: None,
                raw_client_name: "Codex",
                auto_mode: true,
                project: None,
                tools_override: ToolsModeOverride::Auto,
            },
        );
        assert!(act.session_id.starts_with("inline:"));
        assert!(act.created_new);
        assert!(act.allow_view_writeback);
    }

    #[test]
    fn debounce_window_preserves_drifted_inline_until_reconcile() {
        let tmp = tempfile::tempdir().unwrap();
        let store = ZevanStore::open(&tmp.path().join("zevan.db")).unwrap();
        let snap_initial = make_test_snap(true, &[]);
        let snap_denied = make_test_snap(true, &["pong"]);
        seed_catalog(&store, &snap_initial);
        let reg = SessionRegistry::new();

        let first = reg.resolve_inline_view(
            &snap_initial,
            &store,
            InlineViewRequest {
                client_identity: "Codex",
                token_name: Some("Codex"),
                client_kind: None,
                bound_agent: None,
                raw_client_name: "Codex",
                auto_mode: true,
                project: None,
                tools_override: ToolsModeOverride::Auto,
            },
        );
        let inline_id = first.session_id.clone();
        let initial_stamp = reg
            .with_session(&inline_id, |s| s.view_stamp.clone())
            .flatten();

        let stamp_denied = ViewSourceStamp::capture(&snap_denied, &store);
        let mk_reg = || {
            let ctx = SessionContext::new(None, true, "Codex".into(), Some("Codex".into()), None);
            SessionRegistration::new(String::new(), ctx, "Codex".into(), String::new())
                .with_kind(SessionKind::Inline)
        };

        let touch_required = reg.touch_or_register_inline_session_with_store(
            &store,
            mk_reg(),
            InlineTouchOptions {
                stamp: Some(&stamp_denied),
                freeze_tools: true,
                view_need: ViewNeed::Required,
                check_gateway_streams: false,
            },
            || {
                Arc::new(build_session_view_with_options(
                    &snap_denied,
                    &store,
                    None,
                    "Codex",
                    true,
                    ToolsModeOverride::Auto,
                    None,
                ))
            },
        );
        assert!(touch_required.preserved_frozen);
        assert!(
            touch_required
                .view
                .as_ref()
                .unwrap()
                .mapping
                .contains_key("glob-svc__ping")
        );
        assert!(
            !touch_required
                .view
                .as_ref()
                .unwrap()
                .mapping
                .contains_key("glob-svc__pong")
        );

        let touch_insert_only = reg.touch_or_register_inline_session_with_store(
            &store,
            mk_reg(),
            InlineTouchOptions {
                stamp: Some(&stamp_denied),
                freeze_tools: true,
                view_need: ViewNeed::InsertOnly,
                check_gateway_streams: false,
            },
            || unreachable!("InsertOnly should not rebuild preserved inline view"),
        );
        assert!(touch_insert_only.preserved_frozen);
        assert!(touch_insert_only.view.is_none());

        assert_eq!(
            reg.with_session(&inline_id, |s| (
                s.view.mapping.contains_key("glob-svc__pong"),
                s.view_stamp.clone()
            )),
            Some((true, initial_stamp))
        );

        let epoch = reg.next_view_epoch();
        let updates = reconcile::prepare_recompute_updates(
            reconcile::collect_recompute_inputs(&reg, &snap_denied),
            &snap_denied,
            &store,
        );
        assert!(
            updates
                .iter()
                .any(|u| u.input.session_id == inline_id && u.changed)
        );
        reconcile::apply_recompute_updates(&reg, epoch, updates, true);
        assert_eq!(
            reg.with_session(&inline_id, |s| s.has_pending_tool_update),
            Some(true)
        );
    }

    #[test]
    fn take_superseded_inline_retains_project_when_session_id_explicit() {
        let tmp = tempfile::tempdir().unwrap();
        let store = ZevanStore::open(&tmp.path().join("zevan.db")).unwrap();
        let snap = make_test_snap(true, &[]);
        seed_catalog(&store, &snap);
        let reg = SessionRegistry::new();

        let view = Arc::new(build_session_view_with_options(
            &snap,
            &store,
            Some("alpha"),
            "Cursor",
            true,
            ToolsModeOverride::Auto,
            None,
        ));
        let ctx = SessionContext::new(
            Some("alpha".into()),
            true,
            "Cursor".into(),
            Some("Cursor".into()),
            None,
        );
        reg.register_persistent(
            SessionRegistration::new("sub-pending".into(), ctx, "Cursor".into(), "1.0".into())
                .with_kind(SessionKind::Subscription),
            None,
            view.as_ref().clone(),
        );
        {
            let mut sessions = reg.sessions.write();
            sessions
                .get_mut("sub-pending")
                .unwrap()
                .has_pending_tool_update = true;
            let base = build_client_id("Cursor", None);
            let inline_id = build_inline_session_id(&base);
            let mut inline_sess = make_inline_session(
                SessionRegistration::new(
                    inline_id.clone(),
                    SessionContext::new(
                        Some("alpha".into()),
                        true,
                        "Cursor".into(),
                        Some("Cursor".into()),
                        None,
                    ),
                    "Cursor".into(),
                    String::new(),
                )
                .with_kind(SessionKind::Inline),
                100,
                Instant::now(),
                view,
                1,
                None,
            );
            inline_sess.has_pending_tool_update = true;
            sessions.insert(inline_id, inline_sess);
        }

        let base = build_client_id("Cursor", None);
        let (superseded, inherited_explicit) =
            reg.take_superseded_inline_for_stream("Cursor", &base, None, true, Some("sub-pending"));
        assert!(superseded.is_none());
        assert_eq!(inherited_explicit, Some("alpha".into()));

        let (removed_inline, inherited_inline) =
            reg.take_superseded_inline_for_stream("Cursor", &base, None, true, None);
        assert!(
            removed_inline
                .as_deref()
                .is_some_and(|id| id.starts_with("inline:"))
        );
        assert_eq!(inherited_inline, None);
    }
}
