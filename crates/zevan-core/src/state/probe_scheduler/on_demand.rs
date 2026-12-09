//! On-demand singleflight auto-activation probing and `AlwaysOn` startup catalog population.

use std::{
    collections::{HashMap, HashSet},
    sync::Arc,
    time::{Duration, Instant},
};

use chrono::Utc;
use parking_lot::Mutex;
use tokio::sync::watch;
use tokio_util::sync::CancellationToken;

use crate::{
    config::{ConfigSnapshot, SleepPolicy, UpstreamDef, catalog_scope_key},
    naming::{is_visible_to_agent, resolve_auto_mode_upstreams, resolve_effective_upstreams},
    store::{CatalogEntry, ZevanStore},
    upstream::{ProbeExecution, ProbeOptions, SharedUpstreamPool, TestConnectionResult},
};

use super::{ProbeHost, ProbeScheduler, ScopedUpstreamKey, cancel_tokens};

/// Default bounded wait window for on-demand auto-activation probes on the MCP request path.
pub(crate) const DEFAULT_ON_DEMAND_WAIT_BUDGET: Duration = Duration::from_secs(10);
/// Default negative failure cooldown preventing repeated stalls on broken upstreams.
pub(crate) const DEFAULT_ON_DEMAND_FAILURE_COOLDOWN: Duration = Duration::from_secs(30);

/// Parameters for an on-demand auto-activation probe request.
#[derive(Debug, Clone, Copy)]
pub(crate) struct OnDemandProbeRequest<'a> {
    pub project_id: Option<&'a str>,
    pub auto_mode: bool,
    pub visibility_agent: Option<&'a str>,
    pub upstream_filter: Option<&'a str>,
}

/// Resolved unprobed upstream target eligible for on-demand auto-activation.
#[derive(Debug, Clone)]
struct OnDemandTarget {
    scope: String,
    name: String,
    def: UpstreamDef,
    project_id: Option<String>,
    project_root: Option<String>,
    catalog_fp: String,
}

struct InFlightEntry {
    seq: u64,
    catalog_fp: String,
    rx: watch::Receiver<Option<bool>>,
    cancel: CancellationToken,
}

struct OnDemandInner {
    next_seq: u64,
    in_flight: HashMap<ScopedUpstreamKey, InFlightEntry>,
    failed_cooldowns: HashMap<ScopedUpstreamKey, (Instant, String)>,
    wait_budget: Duration,
    failure_cooldown: Duration,
}

/// Singleflight and negative-cooldown state for on-demand MCP runtime auto-probing.
pub(super) struct OnDemandProbeState {
    inner: Mutex<OnDemandInner>,
}

impl OnDemandProbeState {
    pub(super) fn new() -> Self {
        Self {
            inner: Mutex::new(OnDemandInner {
                next_seq: 0,
                in_flight: HashMap::new(),
                failed_cooldowns: HashMap::new(),
                wait_budget: DEFAULT_ON_DEMAND_WAIT_BUDGET,
                failure_cooldown: DEFAULT_ON_DEMAND_FAILURE_COOLDOWN,
            }),
        }
    }

    pub(super) fn clear_failed_cooldown(&self, scope: &str, name: &str) {
        self.inner
            .lock()
            .failed_cooldowns
            .remove(&(scope.to_string(), name.to_string()));
    }

    pub(super) fn clear_cooldown(&self, scope: &str, name: &str) {
        let key = (scope.to_string(), name.to_string());
        let cancelled = {
            let mut inner = self.inner.lock();
            inner.failed_cooldowns.remove(&key);
            inner.in_flight.remove(&key).map(|entry| entry.cancel)
        };
        if let Some(ct) = cancelled {
            ct.cancel();
        }
    }

    pub(super) fn clear_scope_cooldowns(&self, target_scope: &str) {
        let cancelled: Vec<CancellationToken> = {
            let mut inner = self.inner.lock();
            inner
                .failed_cooldowns
                .retain(|(scope, _), _| scope != target_scope);
            let mut tokens = Vec::new();
            inner.in_flight.retain(|(scope, _), entry| {
                if scope == target_scope {
                    tokens.push(entry.cancel.clone());
                    false
                } else {
                    true
                }
            });
            tokens
        };
        for ct in cancelled {
            ct.cancel();
        }
    }

    fn wait_budget(&self) -> Duration {
        self.inner.lock().wait_budget
    }
}

impl ProbeScheduler {
    /// Configures on-demand wait budget and negative failure cooldown (primarily for tests).
    pub(crate) fn set_on_demand_timing(&self, wait_budget: Duration, failure_cooldown: Duration) {
        let mut guard = self.on_demand.inner.lock();
        guard.wait_budget = wait_budget;
        guard.failure_cooldown = failure_cooldown;
    }

    /// Reconciles on-demand cooldowns, in-flight probes, and per-upstream locks against a fresh config.
    pub(crate) fn reconcile_with_config(
        &self,
        valid_fps: &HashMap<ScopedUpstreamKey, (String, String)>,
    ) {
        let to_cancel: Vec<CancellationToken> = {
            let mut inner = self.on_demand.inner.lock();
            let now = Instant::now();
            inner.failed_cooldowns.retain(|key, (deadline, fp)| {
                now < *deadline && valid_fps.get(key).is_some_and(|(_, cur_fp)| cur_fp == fp)
            });
            let mut cancelled = Vec::new();
            inner.in_flight.retain(|key, entry| {
                let keep = valid_fps
                    .get(key)
                    .is_some_and(|(_, cur_fp)| cur_fp == &entry.catalog_fp);
                if !keep {
                    cancelled.push(entry.cancel.clone());
                }
                keep
            });
            cancelled
        };
        cancel_tokens(to_cancel);
        self.auto_probe_locks
            .lock()
            .retain(|key, lock| valid_fps.contains_key(key) || Arc::strong_count(lock) > 1);
    }
}

/// Persists a successful probe's tool catalog into SQLite on a blocking worker thread.
pub(super) async fn persist_probe_catalog(
    store: &Arc<ZevanStore>,
    scope: &str,
    name: &str,
    catalog_fp: &str,
    result: Box<TestConnectionResult>,
) {
    let entry = CatalogEntry {
        fingerprint: catalog_fp.to_string(),
        upstream: name.to_string(),
        project: catalog_scope_key(scope).to_string(),
        fetched_at: Utc::now().timestamp(),
        server_info: result.server_info,
        instructions: result.instructions,
        tools: result.tools,
    };
    let store = Arc::clone(store);
    if let Ok(Err(err)) = tokio::task::spawn_blocking(move || store.upsert_catalog(&entry)).await {
        tracing::warn!("failed to write upstream catalog cache: {scope}/{name} err={err}");
    }
}

/// RAII guard ensuring an in-flight entry is always removed and waiters unblocked on drop.
struct InFlightProbeGuard<H: ProbeHost> {
    host: Arc<H>,
    key: ScopedUpstreamKey,
    seq: u64,
    tx: Option<watch::Sender<Option<bool>>>,
}

impl<H: ProbeHost> InFlightProbeGuard<H> {
    fn resolve(&mut self, populated: bool) {
        {
            let mut inner = self.host.probe_env().scheduler.on_demand.inner.lock();
            if inner
                .in_flight
                .get(&self.key)
                .is_some_and(|entry| entry.seq == self.seq)
            {
                inner.in_flight.remove(&self.key);
            }
        }
        if let Some(tx) = self.tx.take() {
            let _ = tx.send(Some(populated));
        }
    }
}

impl<H: ProbeHost> Drop for InFlightProbeGuard<H> {
    fn drop(&mut self) {
        if self.tx.is_some() {
            self.resolve(false);
        }
    }
}

struct CandidateCollector<'a> {
    snap: &'a ConfigSnapshot,
    store: &'a ZevanStore,
    upstream_pool: &'a SharedUpstreamPool,
    visibility_agent: Option<&'a str>,
    seen: HashSet<ScopedUpstreamKey>,
    out: Vec<OnDemandTarget>,
}

impl<'a> CandidateCollector<'a> {
    fn new(
        snap: &'a ConfigSnapshot,
        store: &'a ZevanStore,
        upstream_pool: &'a SharedUpstreamPool,
        visibility_agent: Option<&'a str>,
    ) -> Self {
        Self {
            snap,
            store,
            upstream_pool,
            visibility_agent,
            seen: HashSet::new(),
            out: Vec::new(),
        }
    }

    fn push(&mut self, logical_scope: &str, name: &str, def: &UpstreamDef) {
        if !def.enabled || def.project_scope.is_unassigned() {
            return;
        }
        if self
            .visibility_agent
            .is_some_and(|agent| !is_visible_to_agent(&def.agents, agent))
        {
            return;
        }
        let proj_pair = if logical_scope == "global" {
            None
        } else {
            self.snap
                .projects
                .get(logical_scope)
                .map(|p| (logical_scope, p.data.root.as_str()))
        };
        let (rt_scope, rt_root) = def.effective_runtime_scope(proj_pair);
        // Never auto-start a stopped `Manual` managed service on passive discovery probes.
        if def.is_managed()
            && def.sleep_policy == SleepPolicy::Manual
            && !self
                .upstream_pool
                .managed_runtime()
                .is_running(rt_scope, name)
        {
            return;
        }
        let key = (rt_scope.to_string(), name.to_string());
        if !self.seen.insert(key) {
            return;
        }
        let catalog_fp = self
            .snap
            .catalog_fingerprint_for(rt_scope, name, def, rt_root)
            .into_owned();
        if self
            .store
            .get_catalog_cached(name, catalog_scope_key(rt_scope), &catalog_fp)
            .ok()
            .flatten()
            .is_some()
        {
            return;
        }
        self.out.push(OnDemandTarget {
            scope: rt_scope.to_string(),
            name: name.to_string(),
            def: def.clone(),
            project_id: (rt_scope != "global").then(|| rt_scope.to_string()),
            project_root: rt_root.map(String::from),
            catalog_fp,
        });
    }
}

fn collect_unprobed_targets(
    snap: &ConfigSnapshot,
    store: &ZevanStore,
    upstream_pool: &SharedUpstreamPool,
    req: OnDemandProbeRequest<'_>,
) -> Vec<OnDemandTarget> {
    let resolved = if req.auto_mode {
        resolve_auto_mode_upstreams(snap, req.project_id)
    } else {
        resolve_effective_upstreams(snap, req.project_id)
    };
    let mut collector = CandidateCollector::new(snap, store, upstream_pool, req.visibility_agent);

    if let Some(filter) = req.upstream_filter.map(str::trim).filter(|s| !s.is_empty()) {
        for (name, (logical_scope, def)) in &resolved {
            if name.eq_ignore_ascii_case(filter) {
                collector.push(logical_scope, name, def);
            }
        }
        return collector.out;
    }

    for (name, (logical_scope, def)) in &resolved {
        collector.push(logical_scope, name, def);
    }
    collector.out
}

fn spawn_or_join_on_demand_probe<H: ProbeHost>(
    host: &Arc<H>,
    target: OnDemandTarget,
) -> Option<watch::Receiver<Option<bool>>> {
    let key = (target.scope.clone(), target.name.clone());
    let rx_out: watch::Receiver<Option<bool>>;
    let tx_task: watch::Sender<Option<bool>>;
    let probe_ct: CancellationToken;
    let seq: u64;
    let replaced_ct: Option<CancellationToken>;
    {
        let env = host.probe_env();
        let mut inner = env.scheduler.on_demand.inner.lock();
        if let Some(existing) = inner.in_flight.get(&key)
            && existing.catalog_fp == target.catalog_fp
        {
            return Some(existing.rx.clone());
        }
        let now = Instant::now();
        if let Some((deadline, failed_fp)) = inner.failed_cooldowns.get(&key) {
            if failed_fp == &target.catalog_fp && now < *deadline {
                return None;
            }
            inner.failed_cooldowns.remove(&key);
        }
        inner.next_seq = inner.next_seq.wrapping_add(1);
        seq = inner.next_seq;
        probe_ct = env.shutdown_ct.child_token();
        let (tx, rx) = watch::channel(None);
        replaced_ct = inner
            .in_flight
            .insert(
                key.clone(),
                InFlightEntry {
                    seq,
                    catalog_fp: target.catalog_fp.clone(),
                    rx: rx.clone(),
                    cancel: probe_ct.clone(),
                },
            )
            .map(|old| old.cancel);
        tx_task = tx;
        rx_out = rx;
    }
    if let Some(old_ct) = replaced_ct {
        old_ct.cancel();
    }

    let host_bg = Arc::clone(host);
    tokio::spawn(async move {
        let mut guard = InFlightProbeGuard {
            host: Arc::clone(&host_bg),
            key: key.clone(),
            seq,
            tx: Some(tx_task),
        };
        let env = host_bg.probe_env();
        if probe_ct.is_cancelled() {
            guard.resolve(false);
            return;
        }
        let probe_lock = env.scheduler.get_or_create_probe_lock(&key);
        let _lock_guard = tokio::select! {
            biased;
            _ = probe_ct.cancelled() => {
                guard.resolve(false);
                return;
            }
            g = probe_lock.lock() => g,
        };
        if probe_ct.is_cancelled() {
            guard.resolve(false);
            return;
        }
        if env
            .store
            .get_catalog_cached(
                &target.name,
                catalog_scope_key(&target.scope),
                &target.catalog_fp,
            )
            .ok()
            .flatten()
            .is_some()
        {
            guard.resolve(true);
            return;
        }

        let wait_budget = env.scheduler.on_demand.wait_budget();
        let probe_timeout_cap =
            Duration::from_secs(crate::DEFAULT_STARTUP_PROBE_TIMEOUT_SEC).max(wait_budget);
        let probe_start_seq = env.upstream_pool.current_liveness_seq();

        let mut wake_failure: Option<String> = None;
        if target.def.is_managed()
            && !env
                .upstream_pool
                .managed_runtime()
                .is_running(&target.scope, &target.name)
        {
            // Await ensure_running directly so ManagedRuntimeManager owns start_timeout_sec
            // and cooperative start_cancel without drop-cancelling mid-startup.
            let mgr = env.upstream_pool.managed_runtime().clone();
            if let Err(err) = mgr
                .ensure_running(
                    &target.scope,
                    &target.name,
                    &target.def,
                    target.project_id.as_deref(),
                    target.project_root.as_deref(),
                    || {},
                )
                .await
            {
                wake_failure = Some(err);
            }
            if probe_ct.is_cancelled() {
                guard.resolve(false);
                return;
            }
        }

        let exec = if let Some(err_msg) = wake_failure {
            ProbeExecution::Completed(Box::new(TestConnectionResult {
                ok: false,
                duration_ms: 0,
                server_info: None,
                instructions: None,
                tools: Vec::new(),
                stderr_tail: Vec::new(),
                error: Some(err_msg),
            }))
        } else {
            env.upstream_pool
                .probe_connection(
                    &target.name,
                    &target.scope,
                    &target.def,
                    target.project_id.as_deref(),
                    target.project_root.as_deref(),
                    ProbeOptions {
                        timeout_cap: Some(probe_timeout_cap),
                        record_liveness: false,
                        persist_catalog: false,
                        cancel_token: Some(probe_ct.clone()),
                    },
                )
                .await
        };

        let still_current = !probe_ct.is_cancelled()
            && host_bg
                .probe_current_snapshot()
                .find_upstream(&target.scope, &target.name)
                .is_some_and(|(d, root)| {
                    d.enabled
                        && !d.project_scope.is_unassigned()
                        && d.catalog_fingerprint(root) == target.catalog_fp
                });
        if !still_current {
            guard.resolve(false);
            return;
        }

        match exec {
            ProbeExecution::Completed(res) => {
                let applied = env.upstream_pool.apply_startup_probe_outcome(
                    &target.scope,
                    &target.name,
                    &target.catalog_fp,
                    probe_start_seq,
                    &res,
                );
                if !applied {
                    guard.resolve(false);
                    return;
                }
                if res.ok {
                    persist_probe_catalog(
                        env.store,
                        &target.scope,
                        &target.name,
                        &target.catalog_fp,
                        res,
                    )
                    .await;
                    env.scheduler
                        .on_demand
                        .clear_failed_cooldown(&target.scope, &target.name);
                    env.scheduler.mark_recovered(&key);
                    let next_status = host_bg.probe_compute_status(
                        &target.scope,
                        &target.name,
                        target.def.enabled,
                        &target.catalog_fp,
                    );
                    host_bg.probe_emit_status(&target.scope, &target.name, next_status);
                    guard.resolve(true);
                    drop(_lock_guard);
                    host_bg.probe_schedule_reconcile().await;
                } else {
                    {
                        let mut inner = env.scheduler.on_demand.inner.lock();
                        let cooldown = inner.failure_cooldown;
                        inner.failed_cooldowns.insert(
                            key.clone(),
                            (Instant::now() + cooldown, target.catalog_fp.clone()),
                        );
                    }
                    let next_status = host_bg.probe_compute_status(
                        &target.scope,
                        &target.name,
                        target.def.enabled,
                        &target.catalog_fp,
                    );
                    host_bg.probe_emit_status(&target.scope, &target.name, next_status);
                    guard.resolve(false);
                    drop(_lock_guard);
                    env.scheduler.notify_offline_recheck();
                }
            }
            ProbeExecution::Cancelled => {
                guard.resolve(false);
            }
        }
    });

    Some(rx_out)
}

/// Ensures all unprobed enabled upstreams visible in the requested MCP scope are probed on demand.
/// Deduplicates concurrent callers, applies a 30s failure cooldown, and bounds waiting to 10s.
pub(crate) async fn ensure_scope_upstreams_probed<H: ProbeHost>(
    host: &Arc<H>,
    req: OnDemandProbeRequest<'_>,
) -> bool {
    let snap = host.probe_current_snapshot();
    let env = host.probe_env();
    let targets = collect_unprobed_targets(&snap, env.store, env.upstream_pool, req);
    if targets.is_empty() {
        return false;
    }

    let mut receivers: Vec<watch::Receiver<Option<bool>>> = Vec::with_capacity(targets.len());
    for target in targets {
        if let Some(rx) = spawn_or_join_on_demand_probe(host, target) {
            receivers.push(rx);
        }
    }
    if receivers.is_empty() {
        return false;
    }

    let wait_budget = host.probe_env().scheduler.on_demand.wait_budget();
    let mut waiters = tokio::task::JoinSet::new();
    for mut rx in receivers {
        waiters.spawn(async move {
            loop {
                if let Some(populated) = *rx.borrow_and_update() {
                    return populated;
                }
                if rx.changed().await.is_err() {
                    return false;
                }
            }
        });
    }

    let mut any_populated = false;
    let _ = tokio::time::timeout(wait_budget, async {
        while let Some(res) = waiters.join_next().await {
            if matches!(res, Ok(true)) {
                any_populated = true;
            }
        }
    })
    .await;
    any_populated
}

/// Starts all enabled non-unassigned `AlwaysOn` managed services and populates missing tool catalogs.
pub(crate) fn spawn_always_on_managed_with_probe<H: ProbeHost>(host: &Arc<H>) {
    let snap = host.probe_current_snapshot();
    let mut targets: Vec<(String, UpstreamDef)> = Vec::new();
    for (name, def) in &snap.global.data.upstreams {
        if def.enabled
            && !def.project_scope.is_unassigned()
            && def.is_managed()
            && def.sleep_policy == SleepPolicy::AlwaysOn
        {
            targets.push((name.clone(), def.clone()));
        }
    }
    for (name, def) in targets {
        let host_bg = Arc::clone(host);
        tokio::spawn(async move {
            let mgr = host_bg.probe_env().upstream_pool.managed_runtime().clone();
            if mgr
                .ensure_running("global", &name, &def, None, None, || {})
                .await
                .is_err()
            {
                return;
            }
            if host_bg.probe_env().shutdown_ct.is_cancelled() {
                return;
            }
            let latest = host_bg.probe_current_snapshot();
            let Some(latest_def) = latest.global.data.upstreams.get(&name) else {
                return;
            };
            if !latest_def.enabled
                || latest_def.project_scope.is_unassigned()
                || !latest_def.is_managed()
            {
                return;
            }
            let catalog_fp = latest
                .catalog_fingerprint_for("global", &name, latest_def, None)
                .into_owned();
            if host_bg
                .probe_env()
                .store
                .get_catalog_cached(&name, catalog_scope_key("global"), &catalog_fp)
                .ok()
                .flatten()
                .is_some()
            {
                return;
            }
            let _ = spawn_or_join_on_demand_probe(
                &host_bg,
                OnDemandTarget {
                    scope: "global".to_string(),
                    name,
                    def: latest_def.clone(),
                    project_id: None,
                    project_root: None,
                    catalog_fp,
                },
            );
        });
    }
}
