//! Probe scheduler facade and singleflight concurrency coordinator without sibling state dependencies.

mod on_demand;
mod runner;
mod targets;
mod tracker;

use std::{
    collections::HashMap,
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    time::{Duration, Instant},
};

use parking_lot::Mutex;
use tokio::sync::{Mutex as AsyncMutex, Notify, Semaphore};
use tokio_util::sync::CancellationToken;

pub(crate) use on_demand::{
    OnDemandProbeRequest, ensure_scope_upstreams_probed, spawn_always_on_managed_with_probe,
};
pub(crate) use runner::{
    ProbeEnv, ProbeHost, recheck_offline_upstreams, spawn_offline_http_recheck,
    spawn_project_http_probes_if_needed, spawn_startup_http_probes, spawn_upstream_auto_probe,
};
#[cfg(test)]
pub(crate) use runner::{RemoteProbeOutcome, execute_remote_probe_and_apply};
#[cfg(test)]
pub(crate) use targets::build_remote_probe_target;
pub(crate) use targets::reset_offline_recheck_backoff;
#[cfg(test)]
pub(crate) use tracker::OfflineRecheckTracker;
pub(crate) use tracker::ScopedUpstreamKey;
pub use tracker::{
    DEFAULT_OFFLINE_RECHECK_INTERVALS_SEC, OfflineRecheckBackoff, RecheckOfflineStats,
};

use tracker::AutoProbeTokenTable;

pub(crate) const STARTUP_PROBE_CONCURRENCY: usize = 5;

fn cancel_tokens(tokens: Vec<CancellationToken>) {
    for ct in tokens {
        ct.cancel();
    }
}

/// Remote probe scheduler holding at most one sync lock per method and cancelling tokens lock-free.
pub(crate) struct ProbeScheduler {
    project_activation_probe_enabled: AtomicBool,
    auto_probe_locks: Mutex<HashMap<ScopedUpstreamKey, Arc<AsyncMutex<()>>>>,
    auto_probe_tokens: Mutex<AutoProbeTokenTable>,
    remote_probe_sem: Arc<Semaphore>,
    offline_recheck_tracker: Mutex<tracker::OfflineRecheckTracker>,
    offline_recheck_notify: Notify,
    on_demand: on_demand::OnDemandProbeState,
}

impl ProbeScheduler {
    /// Constructs a default remote probe scheduler.
    pub(crate) fn new() -> Self {
        Self {
            project_activation_probe_enabled: AtomicBool::new(true),
            auto_probe_locks: Mutex::new(HashMap::new()),
            auto_probe_tokens: Mutex::new(AutoProbeTokenTable::new()),
            remote_probe_sem: Arc::new(Semaphore::new(STARTUP_PROBE_CONCURRENCY)),
            offline_recheck_tracker: Mutex::new(tracker::OfflineRecheckTracker::new(
                OfflineRecheckBackoff::default(),
            )),
            offline_recheck_notify: Notify::new(),
            on_demand: on_demand::OnDemandProbeState::new(),
        }
    }

    /// Enables or disables automatic probing upon project activation.
    pub(crate) fn set_project_activation_probe_enabled(&self, enabled: bool) {
        self.project_activation_probe_enabled
            .store(enabled, Ordering::Relaxed);
    }

    /// Returns whether automatic project activation probing is enabled.
    pub(crate) fn is_project_activation_probe_enabled(&self) -> bool {
        self.project_activation_probe_enabled
            .load(Ordering::Relaxed)
    }

    /// Returns a handle to the global remote probe concurrency semaphore.
    pub(crate) fn semaphore(&self) -> Arc<Semaphore> {
        self.remote_probe_sem.clone()
    }

    /// Wakes the background offline recheck loop.
    pub(crate) fn notify_offline_recheck(&self) {
        self.offline_recheck_notify.notify_one();
    }

    /// Waits for an offline recheck wakeup notification.
    pub(crate) async fn wait_offline_recheck_notify(&self) {
        self.offline_recheck_notify.notified().await;
    }

    /// Gets or creates the per-upstream async serialization lock.
    pub(crate) fn get_or_create_probe_lock(&self, key: &ScopedUpstreamKey) -> Arc<AsyncMutex<()>> {
        let mut locks = self.auto_probe_locks.lock();
        locks
            .entry(key.clone())
            .or_insert_with(|| Arc::new(AsyncMutex::new(())))
            .clone()
    }

    /// Issues a new auto-probe cancellation token and cancels any replaced token outside the lock.
    pub(crate) fn issue_auto_probe_token(
        &self,
        key: ScopedUpstreamKey,
        parent_ct: &CancellationToken,
    ) -> (u64, CancellationToken) {
        let child_ct = parent_ct.child_token();
        let (token_id, prev_ct) = self.auto_probe_tokens.lock().issue(key, child_ct.clone());
        if let Some(old) = prev_ct {
            old.cancel();
        }
        (token_id, child_ct)
    }

    /// Releases an auto-probe token only if its sequence ID still matches.
    pub(crate) fn release_auto_probe_token(&self, key: &ScopedUpstreamKey, token_id: u64) {
        self.auto_probe_tokens
            .lock()
            .release_if_current(key, token_id);
    }

    /// Cancels auto-probes and clears offline backoff state for a single upstream.
    pub(crate) fn cancel_upstream_probes(&self, scope: &str, name: &str) {
        let key = (scope.to_string(), name.to_string());
        let auto_ct = self.auto_probe_tokens.lock().remove_key(&key);
        if let Some(ct) = auto_ct {
            ct.cancel();
        }
        self.auto_probe_locks
            .lock()
            .retain(|k, lock| !(k == &key && Arc::strong_count(lock) == 1));
        let recheck_ct =
            self.offline_recheck_tracker
                .lock()
                .reset_key(scope, name, None, Instant::now());
        if let Some(ct) = recheck_ct {
            ct.cancel();
        }
        self.on_demand.clear_cooldown(scope, name);
        self.notify_offline_recheck();
    }

    /// Cancels all auto-probes and clears offline backoff state for a scope.
    pub(crate) fn cancel_scope_probes(&self, target_scope: &str) {
        cancel_tokens(self.auto_probe_tokens.lock().remove_scope(target_scope));
        self.auto_probe_locks
            .lock()
            .retain(|(scope, _), lock| !(scope == target_scope && Arc::strong_count(lock) == 1));
        cancel_tokens(
            self.offline_recheck_tracker
                .lock()
                .remove_scope(target_scope),
        );
        self.on_demand.clear_scope_cooldowns(target_scope);
        self.notify_offline_recheck();
    }

    /// Returns the per-probe timeout cap for offline rechecks.
    pub(crate) fn probe_timeout_cap(&self) -> Duration {
        self.offline_recheck_tracker
            .lock()
            .backoff()
            .probe_timeout_cap
            .max(Duration::from_millis(200))
    }

    /// Updates the offline recheck backoff policy.
    pub(crate) fn set_backoff(&self, backoff: OfflineRecheckBackoff) {
        self.offline_recheck_tracker.lock().set_backoff(backoff);
    }

    /// Syncs the active offline upstream set and collects due recheck tasks.
    pub(crate) fn sync_and_collect_due(
        &self,
        active_offline: &HashMap<ScopedUpstreamKey, String>,
        parent_ct: &CancellationToken,
        now: Instant,
    ) -> (
        Vec<(ScopedUpstreamKey, u64, CancellationToken)>,
        Option<Instant>,
    ) {
        let (due, earliest, to_cancel) = self.offline_recheck_tracker.lock().sync_and_collect_due(
            active_offline,
            parent_ct,
            now,
        );
        cancel_tokens(to_cancel);
        (due, earliest)
    }

    /// Marks an upstream as recovered and clears its backoff entry.
    pub(crate) fn mark_recovered(&self, key: &ScopedUpstreamKey) {
        let prev_ct = self
            .offline_recheck_tracker
            .lock()
            .on_recheck_recovered(key);
        if let Some(ct) = prev_ct {
            ct.cancel();
        }
    }

    /// Advances backoff for an upstream whose recheck still failed.
    pub(crate) fn mark_still_failed(&self, key: &ScopedUpstreamKey, epoch: u64) {
        self.offline_recheck_tracker
            .lock()
            .on_recheck_still_failed(key, epoch, Instant::now());
    }

    /// Releases the in-flight flag for a skipped recheck without advancing backoff.
    pub(crate) fn mark_skipped(&self, key: &ScopedUpstreamKey, epoch: u64) {
        self.offline_recheck_tracker
            .lock()
            .on_recheck_skipped(key, epoch, Instant::now());
    }

    /// Resets the backoff entry and on-demand failure cooldown for a single upstream.
    pub(crate) fn reset_key(&self, scope: &str, name: &str, current_offline_fp: Option<String>) {
        self.on_demand.clear_cooldown(scope, name);
        let prev_ct = self.offline_recheck_tracker.lock().reset_key(
            scope,
            name,
            current_offline_fp,
            Instant::now(),
        );
        if let Some(ct) = prev_ct {
            ct.cancel();
        }
    }

    #[cfg(test)]
    pub(crate) fn has_auto_probe_token(&self, scope: &str, name: &str) -> bool {
        self.auto_probe_tokens
            .lock()
            .contains_key(&(scope.to_string(), name.to_string()))
    }
}
