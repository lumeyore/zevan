//! Global shared gateway state facade orchestrating config, session, and probe subsystems.

mod background;
mod config_coord;
mod probe_scheduler;
mod reconcile_debounce;
mod session_registry;

#[cfg(test)]
use std::sync::atomic::{AtomicU64, Ordering};
use std::{
    collections::{HashMap, HashSet},
    future::Future,
    path::PathBuf,
    pin::Pin,
    sync::Arc,
    time::{Duration, Instant},
};

use rmcp::{
    Peer, RoleServer,
    service::SubscriptionSink,
    transport::streamable_http_server::session::{
        SessionId, SessionManager, local::LocalSessionManager,
    },
};
use tokio::sync::{broadcast, mpsc};
use tokio_util::sync::CancellationToken;

use crate::{
    api::dto::UpstreamStatus,
    config::{ConfigSnapshot, DataPaths},
    error::ZevanResult,
    managed::{DEFAULT_SERVICE_LOG_CAPACITY, ManagedRuntimeManager, ServiceLogStore},
    naming::SessionView,
    store::ZevanStore,
    tool_overrides::estimate_tool_schema_tokens,
    upstream::{SharedUpstreamPool, UpstreamChangedEvent},
};

pub use crate::api::dto::GatewayEvent;
pub(crate) use config_coord::{
    AdminStaticAgg, load_catalog_by_keys, resolve_effective_lifecycle_and_status,
};
pub(crate) use probe_scheduler::OnDemandProbeRequest;
pub use probe_scheduler::{
    DEFAULT_OFFLINE_RECHECK_INTERVALS_SEC, OfflineRecheckBackoff, RecheckOfflineStats,
};
pub use reconcile_debounce::DEFAULT_RECONCILE_DEBOUNCE;
pub use session_registry::AutoProjectSwitchParams;
pub(crate) use session_registry::{
    ActiveSession, ActiveSessionDto, AutoSessionNotifyHandles, GatewayActivityRecord,
    GatewayStreamRecord, InlineViewActivation, InlineViewRequest, SessionContext, SessionKind,
    SessionRegistration, build_client_id, canonical_client_identity, notify_tool_list_changed,
};

use config_coord::ConfigCoord;
#[cfg(test)]
use probe_scheduler::OfflineRecheckTracker;
use probe_scheduler::{ProbeEnv, ProbeHost, ProbeScheduler};
use reconcile_debounce::ReconcileDebouncer;
use session_registry::{SessionRegistry, StreamRegistration};

/// Broadcast channel capacity for real-time routing events.
const GATEWAY_EVENT_CAPACITY: usize = 256;

/// Global gateway state facade owning three independent subsystem coordinators.
pub struct GatewayState {
    pub paths: DataPaths,
    pub desktop_executable: Option<PathBuf>,
    pub store: Arc<ZevanStore>,
    pub upstream_pool: Arc<SharedUpstreamPool>,
    pub local_session_mgr: Arc<LocalSessionManager>,
    pub event_tx: broadcast::Sender<GatewayEvent>,
    pub shutdown_ct: CancellationToken,
    config: ConfigCoord,
    sessions: SessionRegistry,
    probes: ProbeScheduler,
    reconcile_debouncer: ReconcileDebouncer,
    #[cfg(test)]
    view_recompute_count: AtomicU64,
}

impl ProbeHost for GatewayState {
    fn probe_env(&self) -> ProbeEnv<'_> {
        ProbeEnv {
            scheduler: &self.probes,
            shutdown_ct: &self.shutdown_ct,
            upstream_pool: &self.upstream_pool,
            store: &self.store,
        }
    }
    fn probe_current_snapshot(&self) -> Arc<ConfigSnapshot> {
        self.current_snapshot()
    }
    fn probe_active_project_ids(&self) -> HashSet<String> {
        self.active_project_ids()
    }
    fn probe_compute_status(
        &self,
        scope: &str,
        name: &str,
        enabled: bool,
        fp: &str,
    ) -> UpstreamStatus {
        self.config.compute_upstream_status(
            &self.store,
            &self.upstream_pool,
            scope,
            name,
            enabled,
            fp,
        )
    }
    fn probe_emit_status(&self, scope: &str, name: &str, status: UpstreamStatus) {
        self.emit_event(GatewayEvent::upstream_status(scope, name, status));
    }
    fn probe_schedule_reconcile<'a>(&'a self) -> Pin<Box<dyn Future<Output = ()> + Send + 'a>> {
        Box::pin(self.schedule_reconcile_sessions())
    }
}

impl GatewayState {
    /// Initializes gateway state and background watchers from a preloaded config snapshot.
    pub(crate) fn initialize_with_snapshot(
        paths: DataPaths,
        initial_snapshot: ConfigSnapshot,
        desktop_executable: Option<PathBuf>,
    ) -> ZevanResult<Arc<Self>> {
        let store = Arc::new(ZevanStore::open_with_estimator(
            &paths.db_file,
            estimate_tool_schema_tokens,
        )?);
        let _ = store.close_dangling_sessions();
        crate::config::backfill_migrated_catalogs(&store, &initial_snapshot);

        let shutdown_ct = CancellationToken::new();
        let (changed_tx, changed_rx) = mpsc::unbounded_channel::<UpstreamChangedEvent>();
        let service_logs = Arc::new(ServiceLogStore::new(DEFAULT_SERVICE_LOG_CAPACITY));
        let managed_runtime = Arc::new(ManagedRuntimeManager::new(
            paths.clone(),
            service_logs.clone(),
            shutdown_ct.clone(),
        ));
        let upstream_pool = Arc::new(SharedUpstreamPool::new_with_runtime(
            paths.clone(),
            store.clone(),
            changed_tx,
            service_logs,
            managed_runtime.clone(),
        ));
        let (event_tx, _) = broadcast::channel::<GatewayEvent>(GATEWAY_EVENT_CAPACITY);

        let state = Arc::new_cyclic(|weak_self: &std::sync::Weak<Self>| {
            let weak_reconcile = weak_self.clone();
            let reconcile_debouncer = ReconcileDebouncer::new_with_source(
                shutdown_ct.clone(),
                DEFAULT_RECONCILE_DEBOUNCE,
                changed_rx,
                move || {
                    let weak = weak_reconcile.clone();
                    async move {
                        if let Some(st) = weak.upgrade() {
                            st.recompute_views_inner(false).await;
                        }
                    }
                },
            );
            Self {
                paths,
                desktop_executable,
                store,
                upstream_pool,
                local_session_mgr: Arc::new(LocalSessionManager::default()),
                event_tx,
                shutdown_ct,
                config: ConfigCoord::new(initial_snapshot),
                sessions: SessionRegistry::new(),
                probes: ProbeScheduler::new(),
                reconcile_debouncer,
                #[cfg(test)]
                view_recompute_count: AtomicU64::new(0),
            }
        });

        let (weak_state, weak_fail) = (Arc::downgrade(&state), Arc::downgrade(&state));
        let (tx_life, tx_wake) = (state.event_tx.clone(), state.event_tx.clone());
        managed_runtime.set_snapshot_provider(Arc::new(move || {
            weak_state
                .upgrade()
                .map(|st| st.current_snapshot())
                .unwrap_or_else(ConfigCoord::empty_fallback_snapshot)
        }));
        managed_runtime.set_status_callback(Arc::new(move |s, n, ls| {
            let _ = tx_life.send(GatewayEvent::upstream_status(
                s,
                n,
                UpstreamStatus::from(ls),
            ));
        }));
        state
            .upstream_pool
            .set_waking_callback(Arc::new(move |s, n| {
                let _ = tx_wake.send(GatewayEvent::upstream_waking(s, n));
                let _ = tx_wake.send(GatewayEvent::upstream_status(
                    s,
                    n,
                    UpstreamStatus::Starting,
                ));
            }));
        state.upstream_pool.set_failure_callback(Arc::new(move || {
            if let Some(st) = weak_fail.upgrade() {
                st.notify_offline_recheck();
            }
        }));
        Ok(state)
    }

    pub fn set_reconcile_debounce(&self, delay: Duration) {
        self.reconcile_debouncer.set_delay(delay);
    }
    pub async fn flush_reconcile_sessions(&self) {
        self.reconcile_debouncer.flush().await;
    }
    pub fn count_frozen_pending_sessions(&self) -> usize {
        self.sessions.count_frozen_pending_sessions()
    }
    pub fn set_bound_port(&self, port: u16) {
        self.config.set_bound_port(port);
    }
    pub fn set_project_activation_probe_enabled(&self, enabled: bool) {
        self.probes.set_project_activation_probe_enabled(enabled);
    }
    pub fn notify_offline_recheck(&self) {
        self.probes.notify_offline_recheck();
    }
    pub fn set_call_idle_timeout_override(&self, timeout: Option<Duration>) {
        self.config.set_call_idle_timeout_override(timeout);
    }
    pub fn effective_call_idle_timeout(&self, snap: &ConfigSnapshot) -> Duration {
        self.config.effective_call_idle_timeout(snap)
    }
    pub fn effective_listen_port(&self, snap: &ConfigSnapshot) -> u16 {
        self.config.effective_listen_port(snap)
    }
    pub fn effective_mcp_base_url(&self, snap: &ConfigSnapshot) -> String {
        self.config.effective_mcp_base_url(snap)
    }
    pub fn current_snapshot(&self) -> Arc<ConfigSnapshot> {
        self.config.current_snapshot()
    }

    pub(crate) fn admin_static_agg(
        &self,
        snap: &ConfigSnapshot,
    ) -> ZevanResult<Arc<AdminStaticAgg>> {
        self.config.admin_static_agg(snap, &self.store)
    }

    pub(crate) fn emit_upstream_status_changed(
        &self,
        scope: &str,
        name: &str,
        enabled: bool,
        catalog_fp: &str,
    ) {
        let status = self.probe_compute_status(scope, name, enabled, catalog_fp);
        self.emit_event(GatewayEvent::upstream_status(scope, name, status));
    }

    pub fn upstream_readiness_summary(&self) -> crate::desktop::UpstreamReadinessSummary {
        self.config
            .upstream_readiness_summary(&self.store, &self.upstream_pool)
    }

    pub fn emit_event(&self, event: GatewayEvent) {
        let _ = self.event_tx.send(event);
    }

    pub fn subscribe_events(&self) -> broadcast::Receiver<GatewayEvent> {
        self.event_tx.subscribe()
    }

    pub async fn reload_from_disk(&self) -> ZevanResult<()> {
        let _guard = self.config.reload_lock.lock().await;
        let fresh = self.config.load_strict_or_record(&self.paths)?;
        self.apply_new_snapshot_locked(fresh).await;
        Ok(())
    }

    pub async fn reload_from_disk_if_changed(&self) -> ZevanResult<bool> {
        let _guard = self.config.reload_lock.lock().await;
        let fresh = self.config.load_strict_or_record(&self.paths)?;
        if self.config.is_unchanged(&fresh) {
            return Ok(false);
        }
        self.apply_new_snapshot_locked(fresh).await;
        Ok(true)
    }

    /// Applies the new config snapshot and reconciles upstreams, runtimes, probes, and sessions.
    pub async fn apply_new_snapshot(&self, fresh: ConfigSnapshot) {
        let _guard = self.config.reload_lock.lock().await;
        self.apply_new_snapshot_locked(fresh).await;
    }

    async fn apply_new_snapshot_locked(&self, fresh: ConfigSnapshot) {
        let valid_fps = config_coord::build_valid_fingerprints(&fresh);
        let fresh_arc = Arc::new(fresh);
        let prev = self.config.replace_snapshot(fresh_arc.clone());
        if prev.config.data.language != fresh_arc.config.data.language {
            self.emit_event(GatewayEvent::locale_changed(fresh_arc.config.data.language));
        }
        self.upstream_pool.reconcile_with_config(&valid_fps);
        self.probes.reconcile_with_config(&valid_fps);
        self.upstream_pool.retain_configured_resources(&fresh_arc);
        self.store
            .retain_catalog_cache(|u, s, fp| fresh_arc.is_catalog_entry_valid(u, s, fp));
        self.upstream_pool
            .managed_runtime()
            .reconcile_with_config(&fresh_arc)
            .await;
        self.probes.notify_offline_recheck();
        if prev.config.data.freeze_session_tools && !fresh_arc.config.data.freeze_session_tools {
            self.reconcile_debouncer.cancel();
            self.recompute_views_inner(false).await;
        } else {
            self.schedule_reconcile_sessions().await;
        }
    }

    /// Asynchronously starts all enabled managed services configured with `always_on` policy and probes missing catalogs.
    pub fn spawn_always_on_managed_services(self: &Arc<Self>) {
        probe_scheduler::spawn_always_on_managed_with_probe(self);
    }

    /// Schedules a debounced session view reconciliation, running inline when debounce delay is zero.
    pub async fn schedule_reconcile_sessions(&self) {
        if self.reconcile_debouncer.delay_ms() == 0 {
            self.reconcile_debouncer.cancel();
            self.recompute_views_inner(false).await;
        } else {
            self.reconcile_debouncer.schedule();
        }
    }

    /// Immediately syncs tool views across all active sessions and clears the frozen pending counter.
    pub async fn sync_session_tools(&self) -> usize {
        self.reconcile_debouncer.cancel();
        self.recompute_views_inner(true).await
    }

    fn emit_sessions_sync_changed(&self) {
        self.emit_event(GatewayEvent::sessions_sync_changed(
            self.count_frozen_pending_sessions(),
        ));
    }

    async fn recompute_views_inner(&self, force_sync: bool) -> usize {
        #[cfg(test)]
        self.view_recompute_count.fetch_add(1, Ordering::Relaxed);
        let outcome = self
            .sessions
            .recompute_views(|| self.current_snapshot(), self.store.clone(), force_sync)
            .await;
        for ev in outcome.fallbacks {
            self.emit_event(ev);
        }
        if outcome.pending_changed || (force_sync && outcome.synced_count > 0) {
            self.emit_sessions_sync_changed();
        }
        notify_tool_list_changed(outcome.peers, outcome.sinks);
        outcome.synced_count
    }

    #[cfg(test)]
    pub(crate) fn with_session<R>(
        &self,
        id: &str,
        f: impl FnOnce(&ActiveSession) -> R,
    ) -> Option<R> {
        self.sessions.with_session(id, f)
    }

    pub fn clear_recent_activity(&self, client_id: &str) {
        self.sessions.clear_recent_activity(client_id);
    }

    pub fn on_project_renamed(&self, old_id: &str, new_id: &str) {
        if old_id == new_id {
            return;
        }
        self.upstream_pool.on_project_renamed(old_id);
        self.probes.cancel_scope_probes(old_id);
        self.sessions.migrate_renamed_project(old_id, new_id);
    }

    pub fn on_project_deleted(&self, project_id: &str) {
        self.probes.cancel_scope_probes(project_id);
    }

    pub(crate) fn resolve_inline_view(
        self: &Arc<Self>,
        snap: &ConfigSnapshot,
        req: InlineViewRequest<'_>,
    ) -> InlineViewActivation {
        let mut act = self.sessions.resolve_inline_view(snap, &self.store, req);
        if let Some(ev) = act.created_event.take() {
            self.emit_event(ev);
        }
        if act.created_new
            && let Some(ref pid) = act.project
        {
            self.spawn_project_http_probes_if_needed(pid);
        }
        act
    }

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
        false
    }

    pub fn unregister_gateway_stream(&self, stream_id: &str, reason: &str) {
        let outcome = self.sessions.unregister_gateway_stream(stream_id, reason);
        if let Some(ev) = outcome.disconnected {
            self.emit_event(ev);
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
    }

    pub fn on_stream_closed(&self, id: &str) {
        self.sessions.on_stream_closed(id);
    }

    pub fn finalize_session(&self, id: &str, reason: &str) {
        let Some(outcome) = self.sessions.remove_session(id, reason) else {
            return;
        };
        let _ = self.store.record_session_end(id, reason);
        self.upstream_pool.stop_session_instances(id);
        if let Some(ev) = outcome.disconnected {
            self.emit_event(ev);
        }
        if outcome.had_pending {
            self.emit_sessions_sync_changed();
        }
        if outcome.had_project {
            self.probes.notify_offline_recheck();
        }
    }

    pub fn list_active_sessions(&self) -> Vec<ActiveSessionDto> {
        let instances = self.upstream_pool.list_instances();
        self.sessions.list_active_sessions(&instances)
    }

    pub fn spawn_background_tasks(self: &Arc<Self>, shutdown_ct: CancellationToken) {
        let (st, ct) = (self.clone(), shutdown_ct.clone());
        tokio::spawn(async move {
            let mut tick = tokio::time::interval(Duration::from_secs(5));
            let mut last_prune = Instant::now() - Duration::from_secs(86_400);
            loop {
                tokio::select! {
                    _ = ct.cancelled() => break,
                    _ = tick.tick() => { st.maintenance_tick(&mut last_prune).await; }
                }
            }
        });
        background::spawn_store_flush_tasks(self.store.clone(), shutdown_ct.clone());
        let st_watch = self.clone();
        background::spawn_config_watcher(self.paths.root.clone(), shutdown_ct, move || {
            let st = st_watch.clone();
            async move {
                let _ = st.reload_from_disk_if_changed().await;
            }
        });
    }

    pub fn spawn_startup_http_probes(
        self: &Arc<Self>,
        shutdown_ct: CancellationToken,
        timeout_cap: Duration,
    ) -> tokio::task::JoinHandle<()> {
        probe_scheduler::spawn_startup_http_probes(self, shutdown_ct, timeout_cap)
    }

    pub fn spawn_project_http_probes_if_needed(self: &Arc<Self>, project_id: &str) -> usize {
        probe_scheduler::spawn_project_http_probes_if_needed(self, project_id)
    }

    pub fn spawn_upstream_auto_probe(self: &Arc<Self>, scope: String, name: String) -> bool {
        probe_scheduler::spawn_upstream_auto_probe(self, scope, name)
    }

    pub fn cancel_upstream_probes(&self, scope: &str, name: &str) {
        self.probes.cancel_upstream_probes(scope, name);
    }

    pub(crate) fn replace_session_view(&self, id: &str, view: Arc<SessionView>) {
        self.sessions.replace_session_view(id, view);
    }

    pub fn set_on_demand_probe_timing(&self, wait_budget: Duration, failure_cooldown: Duration) {
        self.probes
            .set_on_demand_timing(wait_budget, failure_cooldown);
    }

    pub(crate) async fn ensure_scope_upstreams_probed(
        self: &Arc<Self>,
        req: OnDemandProbeRequest<'_>,
    ) -> bool {
        probe_scheduler::ensure_scope_upstreams_probed(self, req).await
    }

    pub fn reset_offline_recheck_backoff(&self, scope: &str, name: &str) {
        probe_scheduler::reset_offline_recheck_backoff(self, scope, name);
    }

    pub fn spawn_offline_http_recheck(
        self: &Arc<Self>,
        shutdown_ct: CancellationToken,
        backoff: OfflineRecheckBackoff,
    ) -> tokio::task::JoinHandle<()> {
        probe_scheduler::spawn_offline_http_recheck(self, shutdown_ct, backoff)
    }

    pub async fn recheck_offline_upstreams(
        self: &Arc<Self>,
        scope_filter: Option<&str>,
        active_only: bool,
    ) -> ZevanResult<RecheckOfflineStats> {
        probe_scheduler::recheck_offline_upstreams(self, scope_filter, active_only).await
    }

    async fn maintenance_tick(self: &Arc<Self>, last_prune: &mut Instant) {
        let snap = self.current_snapshot();
        let instance_idle =
            Duration::from_secs(snap.config.data.idle_stop_minutes.max(1).saturating_mul(60));
        let (expired_sessions, total_online, by_project) = self
            .sessions
            .collect_maintenance_snapshot(snap.config.data.session_idle_minutes);
        self.sessions.prune_recent_activity();
        for (sid, reason) in expired_sessions {
            self.finalize_session(&sid, reason);
            let rmcp_sid: SessionId = sid.into();
            let _ = self.local_session_mgr.close_session(&rmcp_sid).await;
        }
        self.upstream_pool
            .reap_idle_with_policy(&snap, total_online, &by_project, instance_idle)
            .await;

        if last_prune.elapsed() >= Duration::from_secs(86_400) {
            let store = self.store.clone();
            let retention_days = snap.config.data.call_log_retention_days;
            let _ =
                tokio::task::spawn_blocking(move || store.prune_expired_records(retention_days))
                    .await;
            *last_prune = Instant::now();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::probe_scheduler::{
        RemoteProbeOutcome, STARTUP_PROBE_CONCURRENCY, build_remote_probe_target,
        execute_remote_probe_and_apply,
    };
    use super::*;
    use crate::naming::build_session_view_for_context;
    use crate::{CatalogEntry, UpstreamDef};
    use chrono::Utc;
    use indexmap::IndexMap;
    use tokio::sync::Notify;

    impl GatewayState {
        pub(crate) fn initialize(paths: DataPaths) -> ZevanResult<Arc<Self>> {
            Self::initialize_with_executable(paths, None)
        }

        pub(crate) fn initialize_with_executable(
            paths: DataPaths,
            desktop_executable: Option<std::path::PathBuf>,
        ) -> ZevanResult<Arc<Self>> {
            let initial_snapshot = ConfigSnapshot::load_or_init(&paths)?;
            let state =
                Self::initialize_with_snapshot(paths, initial_snapshot, desktop_executable)?;
            state.set_reconcile_debounce(Duration::ZERO);
            Ok(state)
        }

        pub(crate) fn view_recompute_count(&self) -> u64 {
            self.view_recompute_count.load(Ordering::Relaxed)
        }

        pub(crate) async fn recompute_all_session_views(&self) {
            self.recompute_views_inner(false).await;
        }

        pub(crate) fn register_session(&self, reg: SessionRegistration, mut view: SessionView) {
            if view.source_stamp.is_none() {
                view.source_stamp = Some(crate::naming::ViewSourceStamp::capture(
                    &self.current_snapshot(),
                    &self.store,
                ));
            }
            self.register_persistent(reg, None, view);
        }

        pub(crate) fn touch_or_register_inline_session<F>(
            &self,
            reg: SessionRegistration,
            build_view: F,
        ) -> (bool, Option<Arc<SessionView>>)
        where
            F: FnOnce() -> Arc<SessionView>,
        {
            let snap = self.current_snapshot();
            let stamp = crate::naming::ViewSourceStamp::capture(&snap, &self.store);
            let outcome = self.sessions.touch_or_register_inline_session_with_store(
                &self.store,
                reg,
                session_registry::InlineTouchOptions {
                    stamp: Some(&stamp),
                    freeze_tools: snap.config.data.freeze_session_tools,
                    view_need: session_registry::ViewNeed::Required,
                    check_gateway_streams: true,
                },
                build_view,
            );
            if let Some(ev) = outcome.connected_event {
                self.emit_event(ev);
            }
            (outcome.created_id.is_some(), outcome.view)
        }

        pub(crate) fn admin_agg_compute_count(&self) -> u64 {
            self.config.admin_agg_compute_count()
        }

        fn compute_upstream_status(
            &self,
            scope: &str,
            name: &str,
            enabled: bool,
            catalog_fp: &str,
        ) -> UpstreamStatus {
            self.config.compute_upstream_status(
                &self.store,
                &self.upstream_pool,
                scope,
                name,
                enabled,
                catalog_fp,
            )
        }
    }

    /// Builds an empty session view.
    fn empty_session_view() -> SessionView {
        SessionView {
            tools: Vec::new(),
            searchable_tools: None,
            proxy_upstreams: HashSet::new(),
            on_demand: false,
            mapping: IndexMap::new(),
            instructions: None,
            auto_project_index: None,
            source_stamp: None,
        }
    }

    /// Verifies client identity and client ID normalization.
    #[test]
    fn client_identity_and_id_normalization() {
        assert_eq!(canonical_client_identity(Some("ZCode"), "codex"), "ZCode");
        assert_eq!(canonical_client_identity(Some("default"), "codex"), "codex");
        assert_eq!(
            canonical_client_identity(Some("  "), "claude-code"),
            "claude-code"
        );
        assert_eq!(build_client_id("ZCode", None), "zcode");
        assert_eq!(build_client_id("ZCode", Some("proj-a")), "zcode@proj-a");
        assert_eq!(build_client_id("  ", None), "default");
    }

    /// Verifies inline sessions upgrade to gateway streams with deduplicated online counts.
    #[tokio::test]
    async fn inline_session_upgrades_to_gateway_stream_and_deduplicates_count() {
        // Initialize temporary state directory
        let dir = tempfile::tempdir().unwrap();
        let paths = DataPaths::from_root(dir.path().to_path_buf());
        let state = GatewayState::initialize(paths).expect("init state");

        // Register a stateless inline session
        state.touch_or_register_inline_session(
            SessionRegistration::new(
                String::new(),
                SessionContext::new(
                    Some("demo".into()),
                    false,
                    "ZCode".into(),
                    Some("ZCode".into()),
                    Some("zcode".into()),
                ),
                "zcode".into(),
                "1.0".into(),
            ),
            || Arc::new(empty_session_view()),
        );
        assert_eq!(state.count_online_connections(), 1);
        assert_eq!(
            state.count_online_connections_by_project().get("demo"),
            Some(&1)
        );
        assert_eq!(state.list_active_sessions().len(), 1);

        // Upgrade to a gateway stream
        let became_online = state.register_gateway_stream(
            "gw-1".into(),
            Some("demo".into()),
            false,
            None,
            "ZCode".into(),
            Some("ZCode".into()),
            Some("zcode".into()),
        );
        assert!(!became_online);
        assert_eq!(state.list_active_sessions().len(), 0);
        assert_eq!(state.list_active_gateway_streams().len(), 1);
        assert_eq!(state.count_online_connections(), 1);
        assert_eq!(
            state.count_online_connections_by_project().get("demo"),
            Some(&1)
        );

        // Unregister stream and fall back to offline
        state.unregister_gateway_stream("gw-1", "stream_closed");
        assert_eq!(state.count_online_connections(), 0);
        assert!(state.count_online_connections_by_project().is_empty());
        assert_eq!(state.list_recent_gateway_activities(0).len(), 1);
    }

    /// Verifies `/gateway` auto-routing streams sync project changes without duplicate counting.
    /// Verifies inline project activation transfers to newly upgraded gateway streams.
    #[tokio::test]
    async fn auto_mode_gateway_stream_syncs_project_and_inherits_inline_binding() {
        let dir = tempfile::tempdir().unwrap();
        let paths = DataPaths::from_root(dir.path().to_path_buf());
        let state = GatewayState::initialize(paths).expect("init state");
        let mut rx = state.subscribe_events();

        // Establish a standalone `/gateway` auto-routing stream starting in global scope
        let became_online = state.register_gateway_stream(
            "gw-auto-1".into(),
            None,
            true,
            None,
            "qoder".into(),
            Some("Qoder".into()),
            Some("qoder".into()),
        );
        assert!(became_online);
        let first_ev = rx.try_recv().expect("initial session_connected");
        assert!(matches!(
            first_ev,
            GatewayEvent::SessionConnected {
                project_id: None,
                ..
            }
        ));

        // Verify stateless project switch updates the active stream's bound project
        state.set_auto_session_project(AutoProjectSwitchParams {
            session_id: "inline:qoder",
            agent: "qoder",
            raw_client_name: "qoder",
            token_name: Some("Qoder"),
            client_kind: Some("qoder"),
            target_project: Some("nova".into()),
            tools_override: crate::config::ToolsModeOverride::Auto,
            new_view: Arc::new(empty_session_view()),
        });
        let switch_ev = rx.try_recv().expect("project activation session_connected");
        match switch_ev {
            GatewayEvent::SessionConnected {
                client_id,
                project_id,
                ..
            } => {
                assert_eq!(client_id, "qoder@nova");
                assert_eq!(project_id.as_deref(), Some("nova"));
            }
            other => panic!("expected SessionConnected, got {other:?}"),
        }
        let streams = state.list_active_gateway_streams();
        assert_eq!(streams.len(), 1);
        assert!(streams[0].auto_mode);
        assert_eq!(streams[0].project.as_deref(), Some("nova"));
        assert_eq!(
            state.find_auto_stream_project("Qoder").as_deref(),
            Some("nova")
        );
        assert_eq!(state.count_online_connections(), 1);
        assert_eq!(
            state.count_online_connections_by_project().get("nova"),
            Some(&1)
        );

        // Verify a newly opened stream inherits the inline session's active project after disconnect
        state.unregister_gateway_stream("gw-auto-1", "stream_closed");
        state.set_auto_session_project(AutoProjectSwitchParams {
            session_id: "inline:qoder",
            agent: "qoder",
            raw_client_name: "qoder",
            token_name: Some("Qoder"),
            client_kind: Some("qoder"),
            target_project: Some("nova".into()),
            tools_override: crate::config::ToolsModeOverride::Auto,
            new_view: Arc::new(empty_session_view()),
        });
        assert_eq!(state.list_active_sessions().len(), 1);
        assert_eq!(
            state.list_active_sessions()[0].project.as_deref(),
            Some("nova")
        );

        state.register_gateway_stream(
            "gw-auto-2".into(),
            None,
            true,
            None,
            "qoder".into(),
            Some("Qoder".into()),
            Some("qoder".into()),
        );
        assert_eq!(state.list_active_sessions().len(), 0);
        let upgraded = state.list_active_gateway_streams();
        assert_eq!(upgraded.len(), 1);
        assert_eq!(upgraded[0].project.as_deref(), Some("nova"));
        assert_eq!(state.count_online_connections(), 1);

        state.unregister_gateway_stream("gw-auto-2", "stream_closed");
    }

    /// Verifies offline remote upstream backoff follows `30s -> 60s -> 120s` capped schedule.
    /// Resets cleanly and cancels stale probes on recovery, reset, or fingerprint change.
    #[test]
    fn offline_recheck_backoff_caps_at_120s_and_resets_cleanly() {
        let backoff = OfflineRecheckBackoff::default();
        assert_eq!(backoff.interval_for_step(0), Duration::from_secs(30));
        assert_eq!(backoff.interval_for_step(1), Duration::from_secs(60));
        assert_eq!(backoff.interval_for_step(2), Duration::from_secs(120));
        assert_eq!(backoff.interval_for_step(3), Duration::from_secs(120));
        assert_eq!(backoff.interval_for_step(99), Duration::from_secs(120));

        let parent_ct = CancellationToken::new();
        let mut tracker = OfflineRecheckTracker::new(backoff);
        let key = ("global".to_string(), "remote-mcp".to_string());
        let mut active = HashMap::from([(key.clone(), "fp_v1".to_string())]);

        let t0 = Instant::now();
        // Initial offline registration waits for the first 30s tier and is not immediately due
        let (due_init, earliest_0, _) = tracker.sync_and_collect_due(&active, &parent_ct, t0);
        assert!(due_init.is_empty());
        assert_eq!(tracker.entry_step("global", "remote-mcp"), Some(0));
        assert_eq!(earliest_0, Some(t0 + Duration::from_secs(30)));

        // Not due at 29s; becomes due at 30s and dispatches first recheck
        let (due_29s, _, _) =
            tracker.sync_and_collect_due(&active, &parent_ct, t0 + Duration::from_secs(29));
        assert!(due_29s.is_empty());
        let t1 = t0 + Duration::from_secs(30);
        let (due_1, _, _) = tracker.sync_and_collect_due(&active, &parent_ct, t1);
        assert_eq!(due_1.len(), 1);
        let gen1 = due_1[0].1;

        // First recheck failure advances to step=1 with a 60s next interval
        tracker.on_recheck_still_failed(&key, gen1, t1);
        assert_eq!(tracker.entry_step("global", "remote-mcp"), Some(1));
        assert!(
            tracker
                .sync_and_collect_due(&active, &parent_ct, t1 + Duration::from_secs(59))
                .0
                .is_empty()
        );
        let t2 = t1 + Duration::from_secs(60);
        let (due_2, _, _) = tracker.sync_and_collect_due(&active, &parent_ct, t2);
        assert_eq!(due_2.len(), 1);
        let gen2 = due_2[0].1;

        // Second recheck failure advances to step=2 with a 120s next interval
        tracker.on_recheck_still_failed(&key, gen2, t2);
        assert_eq!(tracker.entry_step("global", "remote-mcp"), Some(2));
        assert!(
            tracker
                .sync_and_collect_due(&active, &parent_ct, t2 + Duration::from_secs(119))
                .0
                .is_empty()
        );
        let t3 = t2 + Duration::from_secs(120);
        let (due_3, _, _) = tracker.sync_and_collect_due(&active, &parent_ct, t3);
        assert_eq!(due_3.len(), 1);
        let gen3 = due_3[0].1;

        // Third failure advances to step=3 with interval capped at 120s
        tracker.on_recheck_still_failed(&key, gen3, t3);
        assert_eq!(tracker.entry_step("global", "remote-mcp"), Some(3));
        let (_, earliest_capped, _) = tracker.sync_and_collect_due(&active, &parent_ct, t3);
        assert_eq!(earliest_capped, Some(t3 + Duration::from_secs(120)));

        // Mid-flight reset cancels old token, resets step=0, and ignores stale epoch results
        let t4 = t3 + Duration::from_secs(120);
        let (due_4, _, _) = tracker.sync_and_collect_due(&active, &parent_ct, t4);
        assert_eq!(due_4.len(), 1);
        let (_, stale_gen, ref stale_ct) = due_4[0];
        let t_reset = t4 + Duration::from_secs(2);
        let cancelled =
            tracker.reset_key("global", "remote-mcp", Some("fp_v1".to_string()), t_reset);
        if let Some(ct) = cancelled {
            ct.cancel();
        }
        assert!(stale_ct.is_cancelled());
        assert_eq!(tracker.entry_step("global", "remote-mcp"), Some(0));
        tracker.on_recheck_still_failed(&key, stale_gen, t_reset + Duration::from_secs(1));
        assert_eq!(tracker.entry_step("global", "remote-mcp"), Some(0));

        // Recovery clears backoff state so the next disconnect starts again at step=0
        tracker.on_recheck_recovered(&key);
        assert_eq!(tracker.entry_step("global", "remote-mcp"), None);
        let t_reoffline = t_reset + Duration::from_secs(500);
        active.insert(key.clone(), "fp_v2".to_string());
        let (_, earliest_re, _) = tracker.sync_and_collect_due(&active, &parent_ct, t_reoffline);
        assert_eq!(tracker.entry_step("global", "remote-mcp"), Some(0));
        assert_eq!(earliest_re, Some(t_reoffline + Duration::from_secs(30)));
    }

    #[derive(Clone)]
    struct CountingProbeMockServer {
        name: &'static str,
        tool_name: &'static str,
        hits: Arc<std::sync::atomic::AtomicUsize>,
    }

    impl rmcp::ServerHandler for CountingProbeMockServer {
        fn get_info(&self) -> rmcp::model::ServerConfig {
            rmcp::model::ServerConfig::new(
                rmcp::model::ServerCapabilities::builder()
                    .enable_tools()
                    .build(),
            )
            .with_server_info(rmcp::model::Implementation::new(self.name, "1.0.0"))
        }

        async fn list_tools(
            &self,
            _request: Option<rmcp::model::PaginatedRequestParams>,
            _context: rmcp::service::RequestContext<RoleServer>,
        ) -> Result<rmcp::model::ListToolsResult, rmcp::ErrorData> {
            self.hits.fetch_add(1, Ordering::SeqCst);
            let mut schema = serde_json::Map::new();
            schema.insert("type".into(), serde_json::json!("object"));
            Ok(rmcp::model::ListToolsResult::with_all_items(vec![
                rmcp::model::Tool::new(self.tool_name, "mock probe tool", Arc::new(schema)),
            ]))
        }
    }

    /// Spawns a local mock HTTP upstream that counts probe hits.
    async fn spawn_counting_mock_http(
        name: &'static str,
        tool_name: &'static str,
    ) -> (
        std::net::SocketAddr,
        Arc<std::sync::atomic::AtomicUsize>,
        CancellationToken,
        tokio::task::JoinHandle<()>,
    ) {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind mock http");
        let addr = listener.local_addr().expect("mock addr");
        let hits = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let ct = CancellationToken::new();
        let ct_srv = ct.clone();
        let hits_srv = hits.clone();
        let cfg = rmcp::transport::streamable_http_server::StreamableHttpServerConfig::default()
            .disable_allowed_hosts();
        let svc = rmcp::transport::streamable_http_server::StreamableHttpService::new(
            move || {
                Ok(CountingProbeMockServer {
                    name,
                    tool_name,
                    hits: hits_srv.clone(),
                })
            },
            Arc::new(LocalSessionManager::default()),
            cfg,
        );
        let app = axum::Router::new().route_service("/mcp", svc);
        let handle = tokio::spawn(async move {
            let _ = axum::serve(listener, app)
                .with_graceful_shutdown(async move {
                    ct_srv.cancelled().await;
                })
                .await;
        });
        (addr, hits, ct, handle)
    }

    /// Builds a remote HTTP upstream definition for tests.
    fn mock_http_upstream(addr: std::net::SocketAddr, enabled: bool) -> UpstreamDef {
        UpstreamDef {
            transport: crate::config::TransportKind::Http,
            url: Some(format!("http://{addr}/mcp")),
            share: Some(crate::config::ShareScope::Project),
            startup_timeout_sec: Some(5),
            enabled,
            ..Default::default()
        }
    }

    /// Verifies startup probes touch only global remote upstreams.
    #[tokio::test]
    async fn startup_http_probes_only_touch_global_remote_upstreams() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path();
        let paths = DataPaths::from_root(dir.to_path_buf());
        paths.ensure_dirs().expect("ensure dirs");

        let (glob_addr, glob_hits, glob_ct, glob_h) =
            spawn_counting_mock_http("glob-srv", "glob_ping").await;
        let (idle_addr, idle_hits, idle_ct, idle_h) =
            spawn_counting_mock_http("idle-srv", "idle_ping").await;
        let (dis_addr, dis_hits, dis_ct, dis_h) =
            spawn_counting_mock_http("dis-srv", "dis_ping").await;

        let mut global_manifest = crate::config::GlobalManifest::default();
        global_manifest
            .upstreams
            .insert("glob-http".into(), mock_http_upstream(glob_addr, true));
        global_manifest
            .upstreams
            .insert("glob-disabled".into(), mock_http_upstream(dis_addr, false));
        let mut idle_up = mock_http_upstream(idle_addr, true);
        idle_up.project_scope = crate::config::ProjectScope::selected(["proj-idle"]);
        global_manifest
            .upstreams
            .insert("idle-http".into(), idle_up);
        std::fs::write(
            &paths.global_file,
            serde_json::to_vec_pretty(&global_manifest).expect("ser global"),
        )
        .expect("write global");

        let idle_root = dir.join("proj-idle");
        std::fs::create_dir_all(&idle_root).expect("create idle root");
        let proj_manifest = crate::config::ProjectManifest {
            name: "Idle".into(),
            root: idle_root.to_string_lossy().replace('\\', "/"),
            ..Default::default()
        };
        std::fs::write(
            paths.project_file("proj-idle"),
            serde_json::to_vec_pretty(&proj_manifest).expect("ser project"),
        )
        .expect("write project");

        let state = GatewayState::initialize(paths).expect("init state");
        let handle =
            state.spawn_startup_http_probes(state.shutdown_ct.clone(), Duration::from_secs(3));
        handle.await.expect("join startup probes");

        assert!(glob_hits.load(Ordering::SeqCst) >= 1);
        assert_eq!(idle_hits.load(Ordering::SeqCst), 0);
        assert_eq!(dis_hits.load(Ordering::SeqCst), 0);

        state.shutdown_ct.cancel();
        glob_ct.cancel();
        idle_ct.cancel();
        dis_ct.cancel();
        let _ = glob_h.await;
        let _ = idle_h.await;
        let _ = dis_h.await;
    }

    /// Verifies background offline recheck skips idle projects and probes active ones.
    #[tokio::test]
    async fn background_offline_recheck_skips_idle_projects_and_checks_active_projects() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path();
        let paths = DataPaths::from_root(dir.to_path_buf());
        paths.ensure_dirs().expect("ensure dirs");

        let (glob_addr, glob_hits, glob_ct, glob_h) =
            spawn_counting_mock_http("glob-bg", "glob_bg_tool").await;
        let (act_addr, act_hits, act_ct, act_h) =
            spawn_counting_mock_http("act-bg", "act_bg_tool").await;
        let (idle_addr, idle_hits, idle_ct, idle_h) =
            spawn_counting_mock_http("idle-bg", "idle_bg_tool").await;

        let mut global_manifest = crate::config::GlobalManifest::default();
        global_manifest
            .upstreams
            .insert("glob-http".into(), mock_http_upstream(glob_addr, true));

        for (pid, addr) in [("proj-active", act_addr), ("proj-idle", idle_addr)] {
            let root = dir.join(pid);
            std::fs::create_dir_all(&root).expect("create root");
            let mut up = mock_http_upstream(addr, true);
            up.project_scope = crate::config::ProjectScope::selected([pid]);
            global_manifest.upstreams.insert(format!("{pid}-http"), up);
            let manifest = crate::config::ProjectManifest {
                name: pid.into(),
                root: root.to_string_lossy().replace('\\', "/"),
                ..Default::default()
            };
            std::fs::write(
                paths.project_file(pid),
                serde_json::to_vec_pretty(&manifest).expect("ser project"),
            )
            .expect("write project");
        }
        std::fs::write(
            &paths.global_file,
            serde_json::to_vec_pretty(&global_manifest).expect("ser global"),
        )
        .expect("write global");

        let state = GatewayState::initialize(paths).expect("init state");
        state.register_session(
            SessionRegistration::new(
                "sess-active".into(),
                SessionContext::new(
                    Some("proj-active".into()),
                    false,
                    "codex".into(),
                    None,
                    None,
                ),
                "codex".into(),
                "1.0".into(),
            ),
            empty_session_view(),
        );

        let backoff = OfflineRecheckBackoff::with_intervals([
            Duration::from_millis(40),
            Duration::from_millis(80),
            Duration::from_millis(160),
        ]);
        let recheck_handle = state.spawn_offline_http_recheck(state.shutdown_ct.clone(), backoff);

        let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
        while glob_hits.load(Ordering::SeqCst) == 0 || act_hits.load(Ordering::SeqCst) == 0 {
            assert!(
                tokio::time::Instant::now() < deadline,
                "active background recheck did not run in time"
            );
            tokio::time::sleep(Duration::from_millis(40)).await;
        }
        tokio::time::sleep(Duration::from_millis(120)).await;
        assert_eq!(idle_hits.load(Ordering::SeqCst), 0);

        state.shutdown_ct.cancel();
        let _ = recheck_handle.await;
        glob_ct.cancel();
        act_ct.cancel();
        idle_ct.cancel();
        let _ = glob_h.await;
        let _ = act_h.await;
        let _ = idle_h.await;
    }

    /// Verifies project activation probes check only non-online remote upstreams.
    #[tokio::test]
    async fn project_activation_probe_checks_only_non_online_remote_upstreams() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path();
        let paths = DataPaths::from_root(dir.to_path_buf());
        paths.ensure_dirs().expect("ensure dirs");

        let (off_addr, off_hits, off_ct, off_h) =
            spawn_counting_mock_http("off-srv", "off_tool").await;
        let (rdy_addr, rdy_hits, rdy_ct, rdy_h) =
            spawn_counting_mock_http("rdy-srv", "rdy_tool").await;
        let (dis_addr, dis_hits, dis_ct, dis_h) =
            spawn_counting_mock_http("dis-srv", "dis_tool").await;

        let stdio_flag = dir.join("stdio_should_not_spawn.flag");
        let stdio_script = dir.join("sentinel_stdio.mjs");
        std::fs::write(
            &stdio_script,
            format!(
                "import fs from 'node:fs';\nfs.writeFileSync({}, 'spawned');\n",
                serde_json::to_string(&stdio_flag.to_string_lossy().to_string()).expect("flag")
            ),
        )
        .expect("write stdio script");

        let proj_root = dir.join("proj-demo");
        std::fs::create_dir_all(&proj_root).expect("create proj root");
        let proj_root_str = proj_root.to_string_lossy().replace('\\', "/");

        let mut rdy_def = mock_http_upstream(rdy_addr, true);
        rdy_def.project_scope = crate::config::ProjectScope::selected(["proj-demo"]);
        let mut off_def = mock_http_upstream(off_addr, true);
        off_def.project_scope = crate::config::ProjectScope::selected(["proj-demo"]);
        let mut dis_def = mock_http_upstream(dis_addr, false);
        dis_def.project_scope = crate::config::ProjectScope::selected(["proj-demo"]);
        let mut global_manifest = crate::config::GlobalManifest::default();
        global_manifest
            .upstreams
            .insert("remote-offline".into(), off_def);
        global_manifest
            .upstreams
            .insert("remote-ready".into(), rdy_def.clone());
        global_manifest
            .upstreams
            .insert("remote-disabled".into(), dis_def);
        global_manifest.upstreams.insert(
            "lazy-stdio".into(),
            UpstreamDef {
                command: Some("node".into()),
                args: vec![stdio_script.to_string_lossy().to_string()],
                cwd: Some("${projectRoot}".into()),
                share: Some(crate::config::ShareScope::Session),
                project_scope: crate::config::ProjectScope::selected(["proj-demo"]),
                startup_timeout_sec: Some(5),
                ..Default::default()
            },
        );
        std::fs::write(
            &paths.global_file,
            serde_json::to_vec_pretty(&global_manifest).expect("ser global"),
        )
        .expect("write global");
        let manifest = crate::config::ProjectManifest {
            name: "Demo".into(),
            root: proj_root_str.clone(),
            ..Default::default()
        };
        std::fs::write(
            paths.project_file("proj-demo"),
            serde_json::to_vec_pretty(&manifest).expect("ser project"),
        )
        .expect("write project");

        let state = GatewayState::initialize(paths).expect("init state");
        // Seed a ready remote upstream liveness entry
        let rdy_fp = rdy_def.catalog_fingerprint(None);
        state
            .store
            .upsert_catalog(&CatalogEntry {
                fingerprint: rdy_fp.clone(),
                upstream: "remote-ready".into(),
                project: String::new(),
                fetched_at: Utc::now().timestamp(),
                server_info: None,
                instructions: None,
                tools: Vec::new(),
            })
            .expect("seed catalog");
        let probe_seq = state.upstream_pool.current_liveness_seq();
        state.upstream_pool.apply_startup_probe_outcome(
            "global",
            "remote-ready",
            &rdy_fp,
            probe_seq,
            &crate::upstream::TestConnectionResult {
                ok: true,
                duration_ms: 1,
                server_info: None,
                instructions: None,
                tools: Vec::new(),
                error: None,
                stderr_tail: Vec::new(),
            },
        );

        let spawned = state.spawn_project_http_probes_if_needed("proj-demo");
        assert_eq!(spawned, 1);

        let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
        while off_hits.load(Ordering::SeqCst) == 0 {
            assert!(
                tokio::time::Instant::now() < deadline,
                "on-demand probe did not hit remote-offline"
            );
            tokio::time::sleep(Duration::from_millis(30)).await;
        }
        let off_fp = mock_http_upstream(off_addr, true).catalog_fingerprint(None);
        let ready_deadline = tokio::time::Instant::now() + Duration::from_secs(3);
        while state.compute_upstream_status("global", "remote-offline", true, &off_fp)
            != UpstreamStatus::Ready
        {
            assert!(
                tokio::time::Instant::now() < ready_deadline,
                "remote-offline did not settle to ready"
            );
            tokio::time::sleep(Duration::from_millis(30)).await;
        }

        assert_eq!(rdy_hits.load(Ordering::SeqCst), 0);
        assert_eq!(dis_hits.load(Ordering::SeqCst), 0);
        assert!(!stdio_flag.exists());
        assert_eq!(state.spawn_project_http_probes_if_needed("proj-demo"), 0);

        state.shutdown_ct.cancel();
        off_ct.cancel();
        rdy_ct.cancel();
        dis_ct.cancel();
        let _ = off_h.await;
        let _ = rdy_h.await;
        let _ = dis_h.await;
    }

    /// Verifies active project collection and active-only offline recheck filtering.
    #[tokio::test]
    async fn active_project_ids_and_active_only_recheck_filter_correctly() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path();
        let paths = DataPaths::from_root(dir.to_path_buf());
        paths.ensure_dirs().expect("ensure dirs");

        let (glob_addr, glob_hits, glob_ct, glob_h) =
            spawn_counting_mock_http("glob-f", "glob_f_tool").await;
        let (exp_addr, exp_hits, exp_ct, exp_h) =
            spawn_counting_mock_http("exp-f", "exp_f_tool").await;
        let (auto_addr, auto_hits, auto_ct, auto_h) =
            spawn_counting_mock_http("auto-f", "auto_f_tool").await;
        let (idle_addr, idle_hits, idle_ct, idle_h) =
            spawn_counting_mock_http("idle-f", "idle_f_tool").await;

        let mut global_manifest = crate::config::GlobalManifest::default();
        global_manifest
            .upstreams
            .insert("glob-http".into(), mock_http_upstream(glob_addr, true));

        for (pid, up_name, addr) in [
            ("proj-explicit", "exp-http", exp_addr),
            ("proj-auto", "auto-http", auto_addr),
            ("proj-idle", "idle-http", idle_addr),
        ] {
            let root = dir.join(pid);
            std::fs::create_dir_all(&root).expect("create root");
            let mut up = mock_http_upstream(addr, true);
            up.project_scope = crate::config::ProjectScope::selected([pid]);
            global_manifest.upstreams.insert(up_name.into(), up);
            let manifest = crate::config::ProjectManifest {
                name: pid.into(),
                root: root.to_string_lossy().replace('\\', "/"),
                ..Default::default()
            };
            std::fs::write(
                paths.project_file(pid),
                serde_json::to_vec_pretty(&manifest).expect("ser project"),
            )
            .expect("write project");
        }
        std::fs::write(
            &paths.global_file,
            serde_json::to_vec_pretty(&global_manifest).expect("ser global"),
        )
        .expect("write global");

        let state = GatewayState::initialize(paths).expect("init state");
        state.register_session(
            SessionRegistration::new(
                "sess-explicit".into(),
                SessionContext::new(
                    Some("proj-explicit".into()),
                    false,
                    "codex".into(),
                    None,
                    None,
                ),
                "codex".into(),
                "1.0".into(),
            ),
            empty_session_view(),
        );
        state.set_auto_session_project(AutoProjectSwitchParams {
            session_id: "inline:cursor",
            agent: "cursor",
            raw_client_name: "cursor",
            token_name: Some("Cursor"),
            client_kind: Some("cursor"),
            target_project: Some("proj-auto".into()),
            tools_override: crate::config::ToolsModeOverride::Auto,
            new_view: Arc::new(empty_session_view()),
        });

        assert_eq!(
            state.active_project_ids_sorted(),
            vec!["proj-auto".to_string(), "proj-explicit".to_string()]
        );

        let active_stats = state
            .recheck_offline_upstreams(None, true)
            .await
            .expect("active-only recheck");
        assert_eq!(active_stats.checked, 3);
        assert_eq!(active_stats.recovered, 3);
        assert!(glob_hits.load(Ordering::SeqCst) >= 1);
        assert!(exp_hits.load(Ordering::SeqCst) >= 1);
        assert!(auto_hits.load(Ordering::SeqCst) >= 1);
        assert_eq!(idle_hits.load(Ordering::SeqCst), 0);

        // Explicitly specifying an idle project scope still triggers recheck
        let idle_stats = state
            .recheck_offline_upstreams(Some("proj-idle"), true)
            .await
            .expect("explicit idle scope recheck");
        assert_eq!(idle_stats.checked, 1);
        assert_eq!(idle_stats.recovered, 1);
        assert!(idle_hits.load(Ordering::SeqCst) >= 1);

        state.finalize_session("sess-explicit", "closed");
        state.finalize_session("inline:cursor", "closed");
        assert!(state.active_project_ids().is_empty());

        state.shutdown_ct.cancel();
        glob_ct.cancel();
        exp_ct.cancel();
        auto_ct.cancel();
        idle_ct.cancel();
        let _ = glob_h.await;
        let _ = exp_h.await;
        let _ = auto_h.await;
        let _ = idle_h.await;
    }

    /// Verifies cross-project activation probes share the global concurrency semaphore.
    #[tokio::test]
    async fn project_activation_probes_share_global_concurrency_semaphore() {
        use std::sync::atomic::AtomicUsize;
        use tokio::io::AsyncWriteExt;

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let in_flight = Arc::new(AtomicUsize::new(0));
        let max_in_flight = Arc::new(AtomicUsize::new(0));
        let total_hits = Arc::new(AtomicUsize::new(0));
        let server_ct = CancellationToken::new();

        let srv_in_flight = in_flight.clone();
        let srv_max = max_in_flight.clone();
        let srv_total = total_hits.clone();
        let srv_ct = server_ct.clone();
        let server_handle = tokio::spawn(async move {
            loop {
                tokio::select! {
                    _ = srv_ct.cancelled() => break,
                    accepted = listener.accept() => {
                        let Ok((mut sock, _)) = accepted else { break };
                        let cur_ref = srv_in_flight.clone();
                        let max_ref = srv_max.clone();
                        let tot_ref = srv_total.clone();
                        tokio::spawn(async move {
                            let cur = cur_ref.fetch_add(1, Ordering::SeqCst) + 1;
                            max_ref.fetch_max(cur, Ordering::SeqCst);
                            tot_ref.fetch_add(1, Ordering::SeqCst);
                            tokio::time::sleep(Duration::from_millis(80)).await;
                            let _ = sock
                                .write_all(b"HTTP/1.1 503 Service Unavailable\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
                                .await;
                            cur_ref.fetch_sub(1, Ordering::SeqCst);
                        });
                    }
                }
            }
        });

        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path();
        let paths = DataPaths::from_root(dir.to_path_buf());
        let _ = ConfigSnapshot::load_or_init(&paths).unwrap();

        let mut global_manifest = crate::config::GlobalManifest::default();
        for pid in ["proj-a", "proj-b"] {
            for idx in 0..4usize {
                let mut up = mock_http_upstream(addr, true);
                up.project_scope = crate::config::ProjectScope::selected([pid]);
                global_manifest
                    .upstreams
                    .insert(format!("{pid}-up-{idx}"), up);
            }
            let manifest = crate::config::ProjectManifest {
                name: pid.into(),
                root: dir.join(pid).to_string_lossy().into_owned(),
                ..Default::default()
            };
            crate::config::save_versioned_json(
                &paths.project_file(pid),
                &paths.backups_dir,
                pid,
                None,
                &manifest,
            )
            .unwrap();
        }
        crate::config::save_versioned_json(
            &paths.global_file,
            &paths.backups_dir,
            "global",
            None,
            &global_manifest,
        )
        .unwrap();

        let state = GatewayState::initialize(paths).expect("init state");
        let spawned_a = state.spawn_project_http_probes_if_needed("proj-a");
        let spawned_b = state.spawn_project_http_probes_if_needed("proj-b");
        assert_eq!(spawned_a, 4);
        assert_eq!(spawned_b, 4);

        // Wait for all cross-project probes to complete
        let deadline = Instant::now() + Duration::from_secs(5);
        while total_hits.load(Ordering::SeqCst) < 8 && Instant::now() < deadline {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        assert!(total_hits.load(Ordering::SeqCst) >= 8);
        assert!(
            max_in_flight.load(Ordering::SeqCst) <= STARTUP_PROBE_CONCURRENCY,
            "concurrent probes exceeded cap: {}",
            max_in_flight.load(Ordering::SeqCst)
        );

        state.shutdown_ct.cancel();
        server_ct.cancel();
        let _ = server_handle.await;
    }

    /// Verifies the active bound port takes precedence over unapplied disk listen config.
    #[tokio::test]
    async fn effective_mcp_base_url_prefers_bound_port_over_unapplied_config_listen() {
        let tmp = tempfile::tempdir().unwrap();
        let paths = DataPaths::from_root(tmp.path().to_path_buf());
        let state = GatewayState::initialize(paths).expect("init state");

        let mut snap = (*state.current_snapshot()).clone();
        snap.config.data.listen = "127.0.0.1:18765".into();
        assert_eq!(
            state.effective_mcp_base_url(&snap),
            "http://127.0.0.1:18765/gateway"
        );

        state.set_bound_port(29111);
        snap.config.data.listen = "127.0.0.1:39222".into();
        assert_eq!(
            state.effective_mcp_base_url(&snap),
            "http://127.0.0.1:29111/gateway"
        );
        state.shutdown_ct.cancel();
    }

    /// Verifies concurrent view recomputation deduplicates shared Arcs and guards against session drift.
    #[tokio::test]
    async fn concurrent_recompute_deduplicates_views_and_guards_session_drift() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path();
        let paths = DataPaths::from_root(dir.to_path_buf());
        paths.ensure_dirs().expect("ensure dirs");

        let mut global = crate::config::GlobalManifest::default();
        let g_def = UpstreamDef {
            command: Some("node".into()),
            args: vec!["-v".into()],
            ..Default::default()
        };
        let g_fp = g_def.catalog_fingerprint(None);
        global.upstreams.insert("glob-svc".into(), g_def);
        let proj_root = dir.join("alpha").to_string_lossy().replace('\\', "/");
        let p_def = UpstreamDef {
            command: Some("node".into()),
            args: vec!["-v".into()],
            project_scope: crate::config::ProjectScope::selected(["alpha"]),
            ..Default::default()
        };
        let p_fp = p_def.catalog_fingerprint(None);
        global.upstreams.insert("proj-svc".into(), p_def);
        crate::config::save_versioned_json(
            &paths.global_file,
            &paths.backups_dir,
            "global",
            None,
            &global,
        )
        .unwrap();

        let proj_manifest = crate::config::ProjectManifest {
            name: "Alpha".into(),
            root: proj_root,
            ..Default::default()
        };
        crate::config::save_versioned_json(
            &paths.project_file("alpha"),
            &paths.backups_dir,
            "alpha",
            None,
            &proj_manifest,
        )
        .unwrap();

        let state = GatewayState::initialize(paths).expect("init state");
        let schema = Arc::new(serde_json::Map::new());
        state
            .store
            .upsert_catalog(&CatalogEntry {
                fingerprint: g_fp,
                upstream: "glob-svc".into(),
                project: String::new(),
                fetched_at: 100,
                server_info: None,
                instructions: None,
                tools: vec![rmcp::model::Tool::new(
                    "g_tool",
                    "global tool",
                    schema.clone(),
                )],
            })
            .unwrap();
        state
            .store
            .upsert_catalog(&CatalogEntry {
                fingerprint: p_fp,
                upstream: "proj-svc".into(),
                project: String::new(),
                fetched_at: 100,
                server_info: None,
                instructions: None,
                tools: vec![rmcp::model::Tool::new("p_tool", "proj tool", schema)],
            })
            .unwrap();

        // Register two identical auto-routing sessions to verify they share one Arc<SessionView>
        for sid in ["sess-1", "sess-2"] {
            state.register_session(
                SessionRegistration::new(
                    sid.into(),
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
                empty_session_view(),
            );
        }

        let mut join_set = tokio::task::JoinSet::new();
        for _ in 0..6 {
            let st = state.clone();
            join_set.spawn(async move {
                st.recompute_all_session_views().await;
            });
        }
        while join_set.join_next().await.is_some() {}

        {
            let v1 = state.with_session("sess-1", |s| s.view.clone()).unwrap();
            let v2 = state.with_session("sess-2", |s| s.view.clone()).unwrap();
            assert!(Arc::ptr_eq(&v1, &v2));
            assert!(
                v1.tools
                    .iter()
                    .any(|t| t.name.as_ref() == "glob-svc__g_tool")
            );
        }

        // Verify a newer view_epoch from project switching cannot be overwritten by stale recomputation
        let snap = state.current_snapshot();
        let alpha_view = Arc::new(build_session_view_for_context(
            &snap,
            &state.store,
            Some("alpha"),
            "claude-code",
            true,
        ));
        state.set_auto_session_project(AutoProjectSwitchParams {
            session_id: "sess-1",
            agent: "claude-code",
            raw_client_name: "claude-code",
            token_name: Some("default"),
            client_kind: Some("claude-code"),
            target_project: Some("alpha".into()),
            tools_override: crate::config::ToolsModeOverride::Auto,
            new_view: alpha_view,
        });
        assert!(
            state
                .with_session("sess-1", |s| {
                    s.view
                        .tools
                        .iter()
                        .any(|t| t.name.as_ref() == "proj-svc__p_tool")
                })
                .unwrap_or(false)
        );

        state.shutdown_ct.cancel();
    }

    /// Verifies remote probes persist catalogs once, cancelled probes skip writes, and reload recomputes once.
    #[tokio::test]
    async fn remote_probe_persists_catalog_once_skips_cancelled_and_backup_reloads_once() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path();
        let paths = DataPaths::from_root(dir.to_path_buf());
        paths.ensure_dirs().expect("ensure dirs");

        let (ok_addr, _ok_hits, ok_ct, ok_h) =
            spawn_counting_mock_http("once-srv", "once_tool").await;
        let mut global = crate::config::GlobalManifest::default();
        global
            .upstreams
            .insert("once-http".into(), mock_http_upstream(ok_addr, true));
        crate::config::save_versioned_json(
            &paths.global_file,
            &paths.backups_dir,
            "global",
            None,
            &global,
        )
        .unwrap();

        let state = GatewayState::initialize(paths).expect("init state");
        assert_eq!(state.store.catalog_upsert_count(), 0);

        // Successful auto-probe must persist catalog exactly once
        assert!(state.spawn_upstream_auto_probe("global".into(), "once-http".into()));
        let fp = mock_http_upstream(ok_addr, true).catalog_fingerprint(None);
        let deadline = Instant::now() + Duration::from_secs(5);
        while state.compute_upstream_status("global", "once-http", true, &fp)
            != UpstreamStatus::Ready
            && Instant::now() < deadline
        {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        tokio::time::sleep(Duration::from_millis(80)).await;
        assert_eq!(
            state.store.catalog_upsert_count(),
            1,
            "single remote probe must write catalog exactly once"
        );

        // Build a slow HTTP server and cancel mid-probe to verify zero catalog or liveness writes
        let slow_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let slow_addr = slow_listener.local_addr().unwrap();
        let slow_entered = Arc::new(Notify::new());
        let slow_entered_srv = slow_entered.clone();
        let slow_ct = CancellationToken::new();
        let slow_ct_srv = slow_ct.clone();
        let slow_h = tokio::spawn(async move {
            loop {
                tokio::select! {
                    _ = slow_ct_srv.cancelled() => break,
                    acc = slow_listener.accept() => {
                        let Ok((_sock, _)) = acc else { break; };
                        slow_entered_srv.notify_waiters();
                        tokio::time::sleep(Duration::from_secs(10)).await;
                    }
                }
            }
        });

        let slow_def = mock_http_upstream(slow_addr, true);
        let slow_target =
            build_remote_probe_target("global", "cancelled-http", &slow_def, None, None);
        let probe_ct = CancellationToken::new();
        let probe_ct_task = probe_ct.clone();
        let st_probe = state.clone();
        let probe_task = tokio::spawn(async move {
            execute_remote_probe_and_apply(
                st_probe.as_ref(),
                &slow_target,
                Duration::from_secs(5),
                probe_ct_task,
            )
            .await
        });
        slow_entered.notified().await;
        probe_ct.cancel();
        let outcome = probe_task.await.unwrap();
        assert!(matches!(outcome, RemoteProbeOutcome::Cancelled));
        assert_eq!(state.store.catalog_upsert_count(), 1);
        assert!(
            state
                .upstream_pool
                .get_liveness("global", "cancelled-http")
                .is_none()
        );

        // Verify reload_from_disk triggers exactly one full session view recomputation
        let before_recompute = state.view_recompute_count();
        state.reload_from_disk().await.unwrap();
        assert_eq!(state.view_recompute_count() - before_recompute, 1);

        state.shutdown_ct.cancel();
        ok_ct.cancel();
        slow_ct.cancel();
        let _ = ok_h.await;
        let _ = slow_h.await;
    }

    /// Verifies increasing session epochs, cancellable project probes, and aligned online deduplication.
    #[tokio::test]
    async fn new_session_epochs_project_probe_cancellation_and_online_dedup_align() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path();
        let paths = DataPaths::from_root(dir.to_path_buf());
        paths.ensure_dirs().expect("ensure dirs");

        // Build a slow project remote upstream to verify activation probes register in auto_probe_tokens
        let slow_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let slow_addr = slow_listener.local_addr().unwrap();
        let slow_entered = Arc::new(Notify::new());
        let slow_entered_srv = slow_entered.clone();
        let slow_ct = CancellationToken::new();
        let slow_ct_srv = slow_ct.clone();
        let slow_h = tokio::spawn(async move {
            loop {
                tokio::select! {
                    _ = slow_ct_srv.cancelled() => break,
                    acc = slow_listener.accept() => {
                        let Ok((_sock, _)) = acc else { break; };
                        slow_entered_srv.notify_waiters();
                        tokio::time::sleep(Duration::from_secs(10)).await;
                    }
                }
            }
        });

        let mut slow_up = mock_http_upstream(slow_addr, true);
        slow_up.share = Some(crate::config::ShareScope::Project);
        slow_up
            .headers
            .insert("X-Project".into(), "${project}".into());
        slow_up.project_scope = crate::config::ProjectScope::selected(["alpha"]);
        let mut global = crate::config::GlobalManifest::default();
        global.upstreams.insert("slow-http".into(), slow_up);
        crate::config::save_versioned_json(
            &paths.global_file,
            &paths.backups_dir,
            "global",
            None,
            &global,
        )
        .unwrap();
        let pdoc = crate::config::ProjectManifest {
            name: "alpha".into(),
            root: dir.to_string_lossy().into_owned(),
            ..Default::default()
        };
        crate::config::save_versioned_json(
            &paths.project_file("alpha"),
            &paths.backups_dir,
            "project-alpha",
            None,
            &pdoc,
        )
        .unwrap();

        let state = GatewayState::initialize(paths).expect("init state");
        let snap = state.current_snapshot();
        let empty_view = build_session_view_for_context(
            &snap,
            &state.store,
            Some("alpha"),
            "claude-code",
            false,
        );

        // Verify newly registered sessions receive strictly increasing positive view_epoch values
        state.register_session(
            SessionRegistration::new(
                "sess-a".into(),
                SessionContext::new(
                    Some("alpha".into()),
                    false,
                    "claude-code".into(),
                    None,
                    Some("claude-code".into()),
                ),
                "Claude".into(),
                "1.0".into(),
            ),
            empty_view.clone(),
        );
        state.touch_or_register_inline_session(
            SessionRegistration::new(
                String::new(),
                SessionContext::new(
                    Some("alpha".into()),
                    false,
                    "cursor".into(),
                    None,
                    Some("cursor".into()),
                ),
                "Cursor".into(),
                "1.0".into(),
            ),
            || Arc::new(empty_view),
        );
        {
            let e1 = state.with_session("sess-a", |s| s.view_epoch).unwrap();
            let e2 = state
                .with_session("inline:cursor@alpha", |s| s.view_epoch)
                .unwrap();
            assert!(
                e1 > 0 && e2 > e1,
                "epochs must strictly increase: {e1}, {e2}"
            );
        }

        // Verify streamless session and standalone gateway stream with the same ID deduplicate consistently
        state.register_gateway_stream(
            "stream-a".into(),
            Some("alpha".into()),
            false,
            Some("sess-a".into()),
            "claude-code".into(),
            None,
            Some("claude-code".into()),
        );
        let (_, by_project) = state.count_online_summary();
        let detail_list = state.list_project_online_sessions("alpha");
        assert_eq!(
            by_project.get("alpha").copied().unwrap_or(0),
            detail_list.len(),
            "summary count and project detail list must agree"
        );
        assert_eq!(detail_list.len(), 3);

        // Verify project activation probe registers in auto_probe_tokens and project deletion cancels it promptly
        let spawned = state.spawn_project_http_probes_if_needed("alpha");
        assert_eq!(spawned, 1);
        slow_entered.notified().await;
        assert!(state.probes.has_auto_probe_token("alpha", "slow-http"));

        state.on_project_deleted("alpha");
        let serial_lock = state
            .probes
            .get_or_create_probe_lock(&("alpha".into(), "slow-http".into()));
        let acquired = tokio::time::timeout(Duration::from_secs(1), serial_lock.lock()).await;
        assert!(
            acquired.is_ok(),
            "project activation probe must release serial_lock immediately on project deletion"
        );

        state.shutdown_ct.cancel();
        slow_ct.cancel();
        let _ = slow_h.await;
    }

    /// Verifies admin static aggregation cache hits and invalidation on catalog or config updates.
    #[tokio::test]
    async fn admin_static_agg_caches_by_revisions_and_invalidates_on_catalog_or_config_change() {
        let dir = tempfile::tempdir().unwrap();
        let paths = DataPaths::from_root(dir.path().to_path_buf());
        paths.ensure_dirs().unwrap();

        let glob_up = UpstreamDef {
            transport: crate::config::TransportKind::Http,
            url: Some("http://127.0.0.1:19981/mcp".into()),
            enabled: true,
            ..Default::default()
        };
        let glob_fp = glob_up.catalog_fingerprint(None);
        let mut gman = crate::config::GlobalManifest::default();
        gman.upstreams.insert("docs".into(), glob_up);
        crate::config::save_versioned_json(
            &paths.global_file,
            &paths.backups_dir,
            "global",
            None,
            &gman,
        )
        .unwrap();

        let state = GatewayState::initialize(paths.clone()).expect("init state");
        let snap1 = state.current_snapshot();

        // First aggregation computes; second reuses the cached Arc
        let agg1 = state.admin_static_agg(&snap1).unwrap();
        assert_eq!(state.admin_agg_compute_count(), 1);
        assert_eq!(agg1.global_default_tool_count, 0);
        let agg1_repeat = state.admin_static_agg(&snap1).unwrap();
        assert_eq!(state.admin_agg_compute_count(), 1);
        assert!(Arc::ptr_eq(&agg1, &agg1_repeat));

        // Writing a catalog bumps catalog_rev, invalidating the cache with updated tool and token counts
        let schema = Arc::new(
            serde_json::json!({ "type": "object", "properties": { "q": { "type": "string" } } })
                .as_object()
                .cloned()
                .unwrap_or_default(),
        );
        state
            .store
            .upsert_catalog(&CatalogEntry {
                fingerprint: glob_fp,
                upstream: "docs".into(),
                project: String::new(),
                fetched_at: 100,
                server_info: None,
                instructions: None,
                tools: vec![rmcp::model::Tool::new("search_docs", "Search docs", schema)],
            })
            .unwrap();
        let agg2 = state.admin_static_agg(&snap1).unwrap();
        assert_eq!(state.admin_agg_compute_count(), 2);
        assert_eq!(agg2.global_default_tool_count, 1);
        assert!(
            agg2.services
                .get(&("global".into(), "docs".into()))
                .is_some_and(|s| s.has_catalog && s.token_totals.estimated_tokens > 0)
        );

        // Updating and reloading config recomputes the cache under the new revision
        let mut cfg = snap1.config.data.clone();
        cfg.tool_name_budget = 40;
        crate::config::save_versioned_json(
            &paths.config_file,
            &paths.backups_dir,
            "config",
            Some(&snap1.config.revision),
            &cfg,
        )
        .unwrap();
        state.reload_from_disk().await.unwrap();

        let snap2 = state.current_snapshot();
        let agg3 = state.admin_static_agg(&snap2).unwrap();
        assert_eq!(state.admin_agg_compute_count(), 3);
        assert_eq!(agg3.global_default_tool_count, 1);
        let agg3_repeat = state.admin_static_agg(&snap2).unwrap();
        assert_eq!(state.admin_agg_compute_count(), 3);
        assert!(Arc::ptr_eq(&agg3, &agg3_repeat));
    }

    /// Verifies lazy inline session renewal skips view building unless created or context changes.
    #[tokio::test]
    async fn inline_session_renewal_skips_lazy_view_builder_until_context_changes() {
        let dir = tempfile::tempdir().unwrap();
        let paths = DataPaths::from_root(dir.path().to_path_buf());
        let state = GatewayState::initialize(paths).expect("init state");
        let build_calls = Arc::new(AtomicU64::new(0));

        let call_inline = |project: Option<String>, auto_mode: bool| {
            let counter = build_calls.clone();
            let (created, view) = state.touch_or_register_inline_session(
                SessionRegistration::new(
                    String::new(),
                    SessionContext::new(
                        project,
                        auto_mode,
                        "cursor".into(),
                        Some("Cursor".into()),
                        Some("cursor".into()),
                    ),
                    "Cursor".into(),
                    "1.0".into(),
                ),
                move || {
                    counter.fetch_add(1, Ordering::SeqCst);
                    Arc::new(empty_session_view())
                },
            );
            assert!(view.is_some());
            created
        };

        // Initial registration builds the session view once
        assert!(call_inline(None, true));
        assert_eq!(build_calls.load(Ordering::SeqCst), 1);

        // Repeated renewals with the same context skip view building
        assert!(!call_inline(None, true));
        assert!(!call_inline(None, true));
        assert_eq!(build_calls.load(Ordering::SeqCst), 1);

        // Switching to an active project context builds a new view once
        assert!(!call_inline(Some("alpha".into()), true));
        assert_eq!(build_calls.load(Ordering::SeqCst), 2);
        assert_eq!(
            state
                .with_session("inline:cursor", |s| s.project.clone())
                .flatten()
                .as_deref(),
            Some("alpha")
        );

        // Project-less heartbeat while a project is active preserves the project without rebuilding
        assert!(!call_inline(None, true));
        assert_eq!(build_calls.load(Ordering::SeqCst), 2);
        assert_eq!(
            state
                .with_session("inline:cursor", |s| s.project.clone())
                .flatten()
                .as_deref(),
            Some("alpha")
        );

        // Existing persistent session for the same client renews without building an inline view
        state.register_session(
            SessionRegistration::new(
                "sess-persist".into(),
                SessionContext::new(
                    Some("beta".into()),
                    false,
                    "codex".into(),
                    Some("Codex".into()),
                    Some("codex".into()),
                ),
                "Codex".into(),
                "1.0".into(),
            ),
            empty_session_view(),
        );
        let persist_calls = Arc::new(AtomicU64::new(0));
        let pc = persist_calls.clone();
        let (persist_created, persist_view) = state.touch_or_register_inline_session(
            SessionRegistration::new(
                String::new(),
                SessionContext::new(
                    Some("beta".into()),
                    false,
                    "codex".into(),
                    Some("Codex".into()),
                    Some("codex".into()),
                ),
                "Codex".into(),
                "1.0".into(),
            ),
            move || {
                pc.fetch_add(1, Ordering::SeqCst);
                Arc::new(empty_session_view())
            },
        );
        assert!(!persist_created);
        assert!(persist_view.is_some());
        assert_eq!(persist_calls.load(Ordering::SeqCst), 0);
    }

    #[tokio::test]
    async fn concurrent_disk_reloads_emit_single_locale_changed_event() {
        let dir = tempfile::tempdir().unwrap();
        let paths = DataPaths::from_root(dir.path().to_path_buf());
        let state = GatewayState::initialize(paths.clone()).unwrap();
        let mut ev_rx = state.subscribe_events();

        let snap = state.current_snapshot();
        let mut next_cfg = snap.config.data.clone();
        next_cfg.language = crate::i18n::UiLanguage::De;
        crate::config::save_versioned_json(
            &paths.config_file,
            &paths.backups_dir,
            "config",
            Some(&snap.config.revision),
            &next_cfg,
        )
        .unwrap();

        let (r1, r2) = tokio::join!(
            state.reload_from_disk(),
            state.reload_from_disk_if_changed()
        );
        r1.unwrap();
        r2.unwrap();

        let mut locale_events = 0usize;
        while let Ok(ev) = ev_rx.try_recv() {
            if ev.event_name() == "locale_changed" {
                locale_events += 1;
            }
        }
        assert_eq!(locale_events, 1);
        assert_eq!(
            state.current_snapshot().config.data.language,
            crate::i18n::UiLanguage::De
        );
    }

    #[tokio::test]
    async fn on_demand_probe_failure_wakes_offline_recheck_notifier() {
        let dir = tempfile::tempdir().unwrap();
        let paths = DataPaths::from_root(dir.path().to_path_buf());
        paths.ensure_dirs().unwrap();

        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let dead_port = listener.local_addr().unwrap().port();
        drop(listener);

        let mut global = crate::config::GlobalManifest::default();
        global.upstreams.insert(
            "dead-remote".into(),
            crate::config::UpstreamDef::test_http(&format!("http://127.0.0.1:{dead_port}/mcp")),
        );
        std::fs::write(
            &paths.config_file,
            serde_json::to_vec_pretty(&crate::config::AppConfig::generate_default()).unwrap(),
        )
        .unwrap();
        std::fs::write(
            &paths.global_file,
            serde_json::to_vec_pretty(&global).unwrap(),
        )
        .unwrap();

        let state = GatewayState::initialize(paths).unwrap();
        // Drain any pre-existing notification permit before running the on-demand probe.
        let _ = tokio::time::timeout(
            Duration::from_millis(20),
            state.probes.wait_offline_recheck_notify(),
        )
        .await;

        let populated = state
            .ensure_scope_upstreams_probed(OnDemandProbeRequest {
                project_id: None,
                auto_mode: true,
                visibility_agent: None,
                upstream_filter: Some("dead-remote"),
            })
            .await;
        assert!(!populated);
        tokio::time::timeout(
            Duration::from_secs(2),
            state.probes.wait_offline_recheck_notify(),
        )
        .await
        .expect("on-demand probe failure must wake offline recheck notifier");
    }
}
