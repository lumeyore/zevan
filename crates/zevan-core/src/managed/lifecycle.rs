//! Managed instance singleflight wake, crash backoff restart, idle reaping, and shutdown cleanup.

use std::{
    fs,
    pin::Pin,
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    time::{Duration, Instant},
};

use chrono::Utc;
use tokio::sync::Mutex as AsyncMutex;

use super::{
    LaunchContext, LifecycleState, LogStreamKind, ManagedRuntimeManager, ManagedRuntimeRecord,
    ManagedStopHandle, StartCancelGuard, UnexpectedExitContext, assemble_managed_command,
    local_process::execute_stop_handle,
};
use crate::{
    config::{
        ConfigSnapshot, DEFAULT_IDLE_SLEEP_SEC, DockerManagedMode, ManagedRuntimeKind, SleepPolicy,
        UpstreamDef,
    },
    redact::redact_error_text,
};

impl ManagedRuntimeManager {
    /// Invokes the registered lifecycle status callback.
    pub(super) fn emit_status(&self, scope: &str, name: &str, state: LifecycleState) {
        if let Some(cb) = self.status_cb.lock().clone() {
            cb(scope, name, state);
        }
    }

    /// Returns the per-service singleflight lock.
    pub(super) fn flight_lock(&self, key: &(String, String)) -> Arc<AsyncMutex<()>> {
        let mut map = self.flight_locks.lock();
        map.entry(key.clone())
            .or_insert_with(|| Arc::new(AsyncMutex::new(())))
            .clone()
    }

    /// Cancels any in-flight startup or restart backoff wait for the service.
    pub(super) fn cancel_in_flight_start(&self, key: &(String, String)) {
        if let Some((_, ct)) = self.start_cancels.lock().get(key) {
            ct.cancel();
        }
    }

    /// Resets the restart counter if the service has stayed running past the stability window.
    pub(super) fn maybe_reset_restarts(rec: &mut ManagedRuntimeRecord, window: Duration) {
        if rec.restart_count > 0
            && rec
                .started_instant
                .is_some_and(|inst| inst.elapsed() >= window)
        {
            rec.restart_count = 0;
        }
    }

    /// Applies stability-window reset if eligible and returns the effective restart count.
    pub(super) fn effective_restart_count(&self, rec: &mut ManagedRuntimeRecord) -> u32 {
        let window = *self.restart_reset_window.lock();
        if rec.state == LifecycleState::Running {
            Self::maybe_reset_restarts(rec, window);
        }
        rec.restart_count
    }

    /// Extracts and clears the stop handle if the current generation matches.
    pub(super) fn take_generation_stop_handle(
        &self,
        key: &(String, String),
        generation: u64,
    ) -> Option<ManagedStopHandle> {
        let mut map = self.records.lock();
        map.get_mut(key)
            .filter(|r| r.generation == generation)
            .and_then(|r| r.stop_handle.take())
    }

    /// Transitions the service record to `Running` if its generation still matches.
    pub(super) fn mark_running_if_current(&self, key: &(String, String), generation: u64) {
        let mut map = self.records.lock();
        if let Some(rec) = map.get_mut(key)
            && rec.generation == generation
        {
            rec.state = LifecycleState::Running;
            rec.started_instant = Some(Instant::now());
            rec.last_active_at = Some(Utc::now().timestamp());
            rec.last_active_instant = Some(Instant::now());
            rec.last_error = None;
        }
    }

    /// Ensures a managed service is running and ready, coalescing concurrent wake requests.
    #[allow(clippy::too_many_arguments)]
    pub async fn ensure_running<F>(
        self: &Arc<Self>,
        scope: &str,
        name: &str,
        def: &UpstreamDef,
        project_id: Option<&str>,
        project_root: Option<&str>,
        on_waking: F,
    ) -> Result<(), String>
    where
        F: FnOnce(),
    {
        if !def.is_managed() {
            return Ok(());
        }
        if self.shutdown_ct.is_cancelled() {
            return Err("gateway is shutting down; cannot start managed service".into());
        }
        let fp_root = if scope == "global" {
            None
        } else {
            project_root
        };
        let runtime_fp = def.runtime_fingerprint(fp_root);
        let key = (scope.to_string(), name.to_string());

        // Fast path: already running with matching config fingerprint
        {
            let mut map = self.records.lock();
            if let Some(rec) = map.get_mut(&key)
                && rec.state == LifecycleState::Running
                && rec.runtime_fp == runtime_fp
                && !rec.exited_flag.load(Ordering::Acquire)
            {
                rec.last_active_at = Some(Utc::now().timestamp());
                rec.last_active_instant = Some(Instant::now());
                return Ok(());
            }
        }

        // Coalesce concurrent wake requests behind the singleflight lock
        let lock = self.flight_lock(&key);
        let _guard = lock.lock().await;

        if self.shutdown_ct.is_cancelled() {
            return Err("gateway is shutting down; cannot start managed service".into());
        }

        // Double-check under lock in case a concurrent caller already woke the service
        {
            let mut map = self.records.lock();
            if let Some(rec) = map.get_mut(&key)
                && rec.state == LifecycleState::Running
                && rec.runtime_fp == runtime_fp
                && !rec.exited_flag.load(Ordering::Acquire)
            {
                rec.last_active_at = Some(Utc::now().timestamp());
                rec.last_active_instant = Some(Instant::now());
                return Ok(());
            }
        }

        // Gracefully stop the previous instance if its config fingerprint changed
        let prev_handle = {
            let mut map = self.records.lock();
            map.get_mut(&key).and_then(|r| r.stop_handle.take())
        };
        if let Some(handle) = prev_handle {
            execute_stop_handle(handle).await;
        }

        on_waking();
        self.start_locked(scope, name, def, project_id, project_root, 0)
            .await
    }

    /// Starts a managed process or container under the singleflight lock and waits for readiness.
    async fn start_locked(
        self: &Arc<Self>,
        scope: &str,
        name: &str,
        def: &UpstreamDef,
        project_id: Option<&str>,
        project_root: Option<&str>,
        restart_count: u32,
    ) -> Result<(), String> {
        if self.shutdown_ct.is_cancelled() {
            return Err("gateway is shutting down; cancelled starting managed service".into());
        }
        let managed = def
            .managed_config()
            .ok_or_else(|| format!("upstream `{name}` does not have managed mode enabled"))?
            .clone();
        let plan =
            assemble_managed_command(&self.paths, scope, name, def, project_id, project_root)?;
        if let Err(err) = fs::create_dir_all(&plan.service_data_dir) {
            let msg = format!(
                "failed to create service data directory `{}`: {err}",
                plan.service_data_dir.display()
            );
            self.mark_failed(scope, name, &msg);
            return Err(msg);
        }

        let key = (scope.to_string(), name.to_string());
        let generation = self.next_gen.fetch_add(1, Ordering::AcqRel) + 1;
        let fp_root = if scope == "global" {
            None
        } else {
            project_root
        };
        let runtime_fp = def.runtime_fingerprint(fp_root);
        let start_cancel = self.shutdown_ct.child_token();

        {
            let mut cancels = self.start_cancels.lock();
            if let Some((_, old_ct)) =
                cancels.insert(key.clone(), (generation, start_cancel.clone()))
            {
                old_ct.cancel();
            }
        }
        let _cancel_guard = StartCancelGuard {
            cancels: &self.start_cancels,
            key: key.clone(),
            generation,
        };

        {
            let mut map = self.records.lock();
            let rec = map.entry(key.clone()).or_default();
            rec.generation = generation;
            rec.state = LifecycleState::Starting;
            rec.runtime_fp = runtime_fp.clone();
            rec.runtime = plan.runtime;
            rec.transport = def.transport;
            rec.share = def.effective_share();
            rec.last_error = None;
            rec.restart_count = restart_count;
            rec.started_instant = None;
            rec.exited_flag = Arc::new(AtomicBool::new(false));
        }
        self.emit_status(scope, name, LifecycleState::Starting);

        let runtime = plan.runtime;
        let launch_ctx = LaunchContext {
            scope,
            name,
            def,
            managed: &managed,
            plan,
            project_id: project_id.map(String::from),
            project_root: project_root.map(String::from),
            generation,
            runtime_fp,
            restart_count,
            start_cancel,
        };
        match runtime {
            ManagedRuntimeKind::Binary | ManagedRuntimeKind::Python | ManagedRuntimeKind::Node => {
                self.start_local_process_locked(launch_ctx).await
            }
            ManagedRuntimeKind::Docker => match launch_ctx.plan.docker_mode {
                Some(DockerManagedMode::Compose) => {
                    self.start_compose_stack_locked(launch_ctx).await
                }
                _ => self.start_docker_container_locked(launch_ctx).await,
            },
        }
    }

    /// Handles unexpected process or container exit with backoff auto-restart or failure marking.
    pub(super) fn handle_unexpected_exit(
        self: Arc<Self>,
        ctx: UnexpectedExitContext,
    ) -> Pin<Box<dyn std::future::Future<Output = ()> + Send>> {
        Box::pin(async move {
            let UnexpectedExitContext {
                scope,
                name,
                def,
                managed,
                project_id,
                project_root,
                generation,
                expected_fp,
                detail,
            } = ctx;

            if self.shutdown_ct.is_cancelled() {
                return;
            }
            let key = (scope.clone(), name.clone());
            let reset_window = *self.restart_reset_window.lock();
            let next_attempt = {
                let mut map = self.records.lock();
                let Some(rec) = map.get_mut(&key) else {
                    return;
                };
                if rec.generation != generation
                    || matches!(
                        rec.state,
                        LifecycleState::Starting
                            | LifecycleState::Stopping
                            | LifecycleState::Sleeping
                            | LifecycleState::Stopped
                    )
                {
                    return;
                }
                Self::maybe_reset_restarts(rec, reset_window);
                rec.pid = None;
                rec.process_tree = None;
                rec.compose_container_count = None;
                rec.stop_handle = None;
                rec.started_instant = None;
                let safe_detail = redact_error_text(&detail);
                if managed.auto_restart && rec.restart_count < managed.max_restarts {
                    rec.restart_count += 1;
                    rec.state = LifecycleState::Starting;
                    rec.last_error = Some(safe_detail);
                    Some(rec.restart_count)
                } else {
                    rec.state = LifecycleState::Failed;
                    rec.last_error = Some(safe_detail);
                    None
                }
            };

            let Some(attempt) = next_attempt else {
                self.docker_memory_cache.invalidate(&key);
                self.emit_status(&scope, &name, LifecycleState::Failed);
                return;
            };
            self.docker_memory_cache.invalidate(&key);

            // Set state to Starting during backoff and broadcast status change immediately
            self.emit_status(&scope, &name, LifecycleState::Starting);
            self.logs.push(
                &scope,
                &name,
                LogStreamKind::Stderr,
                &format!(
                    "{detail}; scheduling automatic restart {attempt}/{} after backoff",
                    managed.max_restarts
                ),
            );

            let backoff_ct = self.shutdown_ct.child_token();
            {
                let mut cancels = self.start_cancels.lock();
                if let Some((_, old_ct)) =
                    cancels.insert(key.clone(), (generation, backoff_ct.clone()))
                {
                    old_ct.cancel();
                }
            }
            let _backoff_guard = StartCancelGuard {
                cancels: &self.start_cancels,
                key: key.clone(),
                generation,
            };

            let backoff_secs = (1u64 << attempt.saturating_sub(1).min(4)).min(30);
            let backoff = Duration::from_secs(backoff_secs);
            tokio::select! {
                _ = backoff_ct.cancelled() => return,
                _ = tokio::time::sleep(backoff) => {}
            }

            let lock = self.flight_lock(&key);
            let _guard = lock.lock().await;
            if backoff_ct.is_cancelled() || self.shutdown_ct.is_cancelled() {
                return;
            }
            // Verify no manual sleep or generation change occurred during backoff
            let still_same_gen =
                self.records.lock().get(&key).is_some_and(|r| {
                    r.generation == generation && r.state == LifecycleState::Starting
                });
            if !still_same_gen {
                return;
            }

            // Re-verify existence, enabled state, and fingerprint against the latest snapshot after backoff
            let (restart_def, restart_root) =
                if let Some(provider) = self.snapshot_provider.lock().clone() {
                    let latest = provider();
                    match latest.find_upstream(&scope, &name) {
                        Some((latest_def, latest_root))
                            if latest_def.enabled
                                && latest_def.is_managed()
                                && latest_def.runtime_fingerprint(latest_root) == expected_fp =>
                        {
                            (latest_def.clone(), latest_root.map(String::from))
                        }
                        _ => {
                            {
                                let mut map = self.records.lock();
                                if let Some(rec) = map.get_mut(&key)
                                    && rec.generation == generation
                                {
                                    rec.state = LifecycleState::Stopped;
                                    rec.last_error = None;
                                }
                            }
                            self.emit_status(&scope, &name, LifecycleState::Stopped);
                            return;
                        }
                    }
                } else {
                    (def, project_root)
                };

            let _ = self
                .start_locked(
                    &scope,
                    &name,
                    &restart_def,
                    project_id.as_deref(),
                    restart_root.as_deref(),
                    attempt,
                )
                .await;
        })
    }

    /// Marks a managed service as failed with a redacted error message and broadcasts the change.
    pub(super) fn mark_failed(&self, scope: &str, name: &str, error_msg: &str) {
        let safe = redact_error_text(error_msg);
        let key = (scope.to_string(), name.to_string());
        self.docker_memory_cache.invalidate(&key);
        {
            let mut map = self.records.lock();
            let rec = map.entry(key).or_default();
            rec.state = LifecycleState::Failed;
            rec.pid = None;
            rec.process_tree = None;
            rec.compose_container_count = None;
            rec.started_instant = None;
            rec.stop_handle = None;
            rec.last_error = Some(safe);
        }
        self.emit_status(scope, name, LifecycleState::Failed);
    }

    /// Gracefully sleeps or stops a managed service, cancelling in-flight probes immediately.
    pub async fn sleep_service(&self, scope: &str, name: &str, mark_stopped: bool) -> bool {
        let key = (scope.to_string(), name.to_string());
        self.cancel_in_flight_start(&key);
        let lock = self.flight_lock(&key);
        let _guard = lock.lock().await;

        let target_state = if mark_stopped {
            LifecycleState::Stopped
        } else {
            LifecycleState::Sleeping
        };

        let (handle_opt, was_active) = {
            let mut map = self.records.lock();
            let rec = map.entry(key.clone()).or_default();
            let was_active = matches!(
                rec.state,
                LifecycleState::Running | LifecycleState::Starting
            );
            let handle = rec.stop_handle.take();
            if was_active || handle.is_some() {
                rec.state = LifecycleState::Stopping;
            }
            (handle, was_active)
        };

        if was_active || handle_opt.is_some() {
            self.emit_status(scope, name, LifecycleState::Stopping);
        }
        if let Some(handle) = handle_opt {
            execute_stop_handle(handle).await;
        }

        let next_gen = self.next_gen.fetch_add(1, Ordering::AcqRel) + 1;
        self.docker_memory_cache.invalidate(&key);
        {
            let mut map = self.records.lock();
            let rec = map.entry(key).or_default();
            rec.generation = next_gen;
            rec.state = target_state;
            rec.pid = None;
            rec.process_tree = None;
            rec.compose_container_count = None;
            rec.started_instant = None;
            rec.stop_handle = None;
            rec.last_error = None;
            rec.restart_count = 0;
        }
        self.emit_status(scope, name, target_state);
        was_active
    }

    /// Puts all currently running managed services to sleep.
    pub async fn sleep_all_running(&self, snap: &ConfigSnapshot, include_always_on: bool) -> usize {
        let candidates: Vec<(String, String)> = {
            let map = self.records.lock();
            map.iter()
                .filter(|(_, r)| {
                    matches!(r.state, LifecycleState::Running | LifecycleState::Starting)
                })
                .filter(|((scope, name), _)| {
                    if include_always_on {
                        return true;
                    }
                    snap.find_upstream(scope, name)
                        .is_none_or(|(def, _)| def.sleep_policy != SleepPolicy::AlwaysOn)
                })
                .map(|(k, _)| k.clone())
                .collect()
        };
        let mut count = 0usize;
        for (scope, name) in candidates {
            if self.sleep_service(&scope, &name, false).await {
                count += 1;
            }
        }
        count
    }

    /// Reaps managed services exceeding their idle threshold, falling back to global `idleStopMinutes`.
    pub async fn reap_idle_services(
        &self,
        snap: &ConfigSnapshot,
        default_idle_duration: Duration,
    ) -> usize {
        let reset_window = *self.restart_reset_window.lock();
        let due: Vec<(String, String)> = {
            let mut map = self.records.lock();
            let mut out = Vec::new();
            for ((scope, name), rec) in map.iter_mut() {
                if rec.state != LifecycleState::Running {
                    continue;
                }
                Self::maybe_reset_restarts(rec, reset_window);
                let Some((def, _)) = snap.find_upstream(scope, name) else {
                    continue;
                };
                if def.sleep_policy != SleepPolicy::OnDemand || def.idle_sleep_sec == 0 {
                    continue;
                }
                let idle_limit = if def.idle_sleep_sec == DEFAULT_IDLE_SLEEP_SEC {
                    default_idle_duration
                } else {
                    Duration::from_secs(def.idle_sleep_sec)
                };
                if rec
                    .last_active_instant
                    .is_some_and(|inst| inst.elapsed() >= idle_limit)
                {
                    out.push((scope.clone(), name.clone()));
                }
            }
            out
        };
        let mut slept = 0usize;
        for (scope, name) in due {
            if self.sleep_service(&scope, &name, false).await {
                slept += 1;
            }
        }
        slept
    }

    /// Reconciles running managed services against a new config snapshot, stopping removed, disabled, or changed ones.
    pub async fn reconcile_with_config(&self, snap: &ConfigSnapshot) {
        let to_stop: Vec<(String, String)> = {
            let map = self.records.lock();
            let mut out = Vec::new();
            for ((scope, name), rec) in map.iter() {
                if !matches!(
                    rec.state,
                    LifecycleState::Running | LifecycleState::Starting
                ) {
                    continue;
                }
                match snap.find_upstream(scope, name) {
                    Some((def, project_root)) if def.is_managed() => {
                        let keep =
                            def.enabled && def.runtime_fingerprint(project_root) == rec.runtime_fp;
                        if !keep {
                            out.push((scope.clone(), name.clone()));
                        }
                    }
                    _ => out.push((scope.clone(), name.clone())),
                }
            }
            out
        };
        for (scope, name) in to_stop {
            self.sleep_service(&scope, &name, true).await;
        }
        if !self.shutdown_ct.is_cancelled() {
            self.records.lock().retain(|(scope, name), rec| {
                matches!(
                    rec.state,
                    LifecycleState::Running | LifecycleState::Starting
                ) || snap.find_upstream(scope, name).is_some()
            });
            self.flight_locks.lock().retain(|(scope, name), lock| {
                Arc::strong_count(lock) > 1 || snap.find_upstream(scope, name).is_some()
            });
            self.logs
                .retain_keys(|scope, name| snap.find_upstream(scope, name).is_some());
            self.docker_memory_cache
                .retain_keys(|scope, name| snap.find_upstream(scope, name).is_some());
        }
    }

    /// Cancels global shutdown token, drains in-flight locks within a timeout, and stops all managed runtimes.
    pub async fn stop_all_async(&self) {
        self.shutdown_ct.cancel();
        {
            let cancels = self.start_cancels.lock();
            for (_, ct) in cancels.values() {
                ct.cancel();
            }
        }

        // Concurrently drain all in-flight singleflight locks to prevent spawn/record races leaving orphan processes
        let locks: Vec<Arc<AsyncMutex<()>>> = self.flight_locks.lock().values().cloned().collect();
        if !locks.is_empty() {
            let mut drain_set = tokio::task::JoinSet::new();
            for lock in locks {
                drain_set.spawn(async move {
                    let _ = tokio::time::timeout(Duration::from_secs(5), lock.lock()).await;
                });
            }
            while drain_set.join_next().await.is_some() {}
        }

        let handles: Vec<ManagedStopHandle> = {
            let mut map = self.records.lock();
            let mut out = Vec::new();
            for rec in map.values_mut() {
                if let Some(h) = rec.stop_handle.take() {
                    out.push(h);
                }
                rec.state = LifecycleState::Stopped;
                rec.pid = None;
                rec.process_tree = None;
                rec.compose_container_count = None;
                rec.started_instant = None;
            }
            out
        };
        self.docker_memory_cache.clear();
        let mut join_set = tokio::task::JoinSet::new();
        for handle in handles {
            join_set.spawn(execute_stop_handle(handle));
        }
        while join_set.join_next().await.is_some() {}
    }

    /// Asynchronously starts all enabled managed services configured with `always_on` policy.
    pub fn spawn_always_on_services(self: &Arc<Self>, snap: &ConfigSnapshot) {
        let mut targets = Vec::new();
        for (name, def) in &snap.global.data.upstreams {
            if def.enabled && def.is_managed() && def.sleep_policy == SleepPolicy::AlwaysOn {
                targets.push(("global".to_string(), name.clone(), def.clone(), None, None));
            }
        }
        for (pid, pdoc) in &snap.projects {
            for (name, def) in &pdoc.data.upstreams {
                if def.enabled && def.is_managed() && def.sleep_policy == SleepPolicy::AlwaysOn {
                    targets.push((
                        pid.clone(),
                        name.clone(),
                        def.clone(),
                        Some(pid.clone()),
                        Some(pdoc.data.root.clone()),
                    ));
                }
            }
        }
        for (scope, name, def, project_id, project_root) in targets {
            let mgr = Arc::clone(self);
            tokio::spawn(async move {
                let _ = mgr
                    .ensure_running(
                        &scope,
                        &name,
                        &def,
                        project_id.as_deref(),
                        project_root.as_deref(),
                        || {},
                    )
                    .await;
            });
        }
    }
}
