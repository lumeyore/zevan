//! Gateway session, stream and activity operations.
use super::*;
impl GatewayState {
    pub fn find_auto_stream_project(&self, canonical_name: &str) -> Option<String> {
        self.sessions.find_auto_stream_project(canonical_name)
    }

    #[allow(clippy::too_many_arguments)]
    pub fn register_gateway_stream(
        &self,
        stream_id: String,
        project: Option<String>,
        auto_mode: bool,
        session_id: Option<String>,
        agent: String,
        token_name: Option<String>,
        client_kind: Option<String>,
    ) -> bool {
        let ctx = SessionContext::new(project, auto_mode, agent, token_name, client_kind);
        let outcome = self.sessions.register_gateway_stream(StreamRegistration {
            stream_id,
            session_id,
            ctx,
        });
        if let Some(old_id) = outcome.superseded_inline_id {
            let _ = self.store.record_session_end(&old_id, "upgraded");
        }
        if let Some(ev) = outcome.connected_event {
            self.emit_event(ev);
            return true;
        }
        self.emit_event(GatewayEvent::ClientActivityChanged);
        false
    }

    pub fn unregister_gateway_stream(&self, stream_id: &str, reason: &str) {
        let outcome = self.sessions.unregister_gateway_stream(stream_id, reason);
        if let Some(ev) = outcome.disconnected {
            self.emit_event(ev);
        } else {
            self.emit_event(GatewayEvent::ClientActivityChanged);
        }
        if outcome.had_project {
            self.probes.notify_offline_recheck();
        }
    }

    pub(crate) fn record_gateway_http_request(
        self: &Arc<Self>,
        ctx: SessionContext,
        session_id: Option<&str>,
    ) {
        let snap = self.current_snapshot();
        let outcome =
            self.sessions
                .record_gateway_http_request(&snap, &self.store, ctx, session_id);
        if let Some(ev) = outcome.connected_event {
            self.emit_event(ev);
        }
        if let Some(ref pid) = outcome.probe_project {
            self.spawn_project_http_probes_if_needed(pid);
        }
    }

    pub fn list_active_gateway_streams(&self) -> Vec<GatewayStreamRecord> {
        self.sessions.list_active_gateway_streams()
    }

    pub fn list_recent_gateway_activities(&self, since_ts: i64) -> Vec<GatewayActivityRecord> {
        self.sessions.list_recent_gateway_activities(since_ts)
    }

    pub(crate) fn count_online_summary(&self) -> (usize, HashMap<String, usize>) {
        self.sessions.count_online_summary()
    }

    pub fn list_project_online_sessions(&self, project_id: &str) -> Vec<ActiveSessionDto> {
        let instances = self.upstream_pool.list_instances();
        self.sessions
            .list_project_online_sessions(project_id, &instances)
    }

    pub fn count_online_connections(&self) -> usize {
        self.sessions.count_online_summary().0
    }

    pub fn count_online_connections_by_project(&self) -> HashMap<String, usize> {
        self.sessions.count_online_summary().1
    }

    pub fn active_project_ids(&self) -> HashSet<String> {
        self.sessions
            .active_project_ids(self.current_snapshot().config.data.session_idle_minutes)
    }

    pub fn active_project_ids_sorted(&self) -> Vec<String> {
        let mut ids: Vec<String> = self.active_project_ids().into_iter().collect();
        ids.sort();
        ids
    }

    pub(crate) fn register_persistent(
        &self,
        reg: SessionRegistration,
        sink: Option<SubscriptionSink>,
        view: SessionView,
    ) {
        if let Some(ev) = self
            .sessions
            .register_persistent_with_store(&self.store, reg, sink, view)
        {
            self.emit_event(ev);
        } else {
            self.emit_event(GatewayEvent::ClientActivityChanged);
        }
    }

    pub fn set_auto_session_project(
        &self,
        params: AutoProjectSwitchParams<'_>,
    ) -> AutoSessionNotifyHandles {
        let (agent, client) = (params.agent, params.raw_client_name);
        let pid = params.target_project.clone().unwrap_or_default();
        let outcome = self.sessions.set_auto_session_project(params);
        if let Some(id) = outcome.created_inline_id {
            let _ = ZevanStore::record_session_start(&self.store, &id, &pid, agent, client, "");
        }
        if let Some(ev) = outcome.connected_event {
            self.emit_event(ev);
        } else {
            self.emit_event(GatewayEvent::ClientActivityChanged);
        }
        if outcome.cleared_pending {
            self.emit_sessions_sync_changed();
        }
        outcome.handles
    }

    pub fn attach_session_peer(&self, id: &str, peer: Peer<RoleServer>) {
        self.sessions.attach_session_peer(id, peer);
    }

    pub fn touch_session(&self, id: &str) {
        self.sessions.touch_session(id);
    }

    /// Refreshes session activity and projects session fields under a single read lock.
    pub(crate) fn with_session_touched<R>(
        &self,
        id: &str,
        f: impl FnOnce(&ActiveSession) -> R,
    ) -> Option<R> {
        self.sessions.with_session_touched(id, f)
    }

    pub fn on_stream_opened(&self, id: &str) {
        self.sessions.on_stream_opened(id);
        self.emit_event(GatewayEvent::ClientActivityChanged);
    }

    pub fn on_stream_closed(&self, id: &str) {
        self.sessions.on_stream_closed(id);
        self.emit_event(GatewayEvent::ClientActivityChanged);
    }

    pub fn finalize_session(&self, id: &str, reason: &str) {
        let Some(outcome) = self.sessions.remove_session(id, reason) else {
            return;
        };
        let _ = self.store.record_session_end(id, reason);
        self.upstream_pool.stop_session_instances(id);
        if let Some(ev) = outcome.disconnected {
            self.emit_event(ev);
        } else {
            self.emit_event(GatewayEvent::ClientActivityChanged);
        }
        if outcome.had_pending {
            self.emit_sessions_sync_changed();
        }
        if outcome.had_project {
            self.probes.notify_offline_recheck();
        }
    }

    /// Reads confirmed sessions and their stream records together.
    pub(crate) fn confirmed_activity(
        &self,
    ) -> (
        Vec<(ActiveSessionDto, SessionKind)>,
        Vec<GatewayStreamRecord>,
    ) {
        let confirmed = self
            .sessions
            .sessions
            .read()
            .values()
            .filter(|s| s.kind != SessionKind::Inline)
            .map(|s| {
                let mut dto = s.to_dto(&[]);
                if !s.reported_at_registration {
                    dto.client_name.clear();
                }
                (dto, s.kind)
            })
            .collect();
        (confirmed, self.list_active_gateway_streams())
    }

    pub fn list_active_sessions(&self) -> Vec<ActiveSessionDto> {
        let instances = self.upstream_pool.list_instances();
        self.sessions.list_active_sessions(&instances)
    }
}
