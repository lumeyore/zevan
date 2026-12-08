//! Remote probe target selection, single-probe execution, and async scheduling without sibling state dependencies.

use std::{
    collections::{HashMap, HashSet},
    future::Future,
    pin::Pin,
    sync::Arc,
    time::{Duration, Instant},
};

use chrono::Utc;
use tokio_util::sync::CancellationToken;

use crate::{
    api::dto::UpstreamStatus,
    config::{ConfigSnapshot, UpstreamDef, catalog_scope_key},
    error::{ZevanError, ZevanResult},
    store::{CatalogEntry, ZevanStore},
    upstream::{ProbeExecution, ProbeOptions, SharedUpstreamPool},
};

use super::{OfflineRecheckBackoff, ProbeScheduler, RecheckOfflineStats, ScopedUpstreamKey};

/// Immutable snapshot of a remote upstream probe target.
#[derive(Debug, Clone)]
pub(crate) struct RemoteProbeTarget {
    pub scope: String,
    pub name: String,
    pub def: UpstreamDef,
    pub project_id: Option<String>,
    pub project_root: Option<String>,
    pub catalog_fp: String,
    pub prev_status: Option<UpstreamStatus>,
}

/// Outcome of executing a remote probe.
pub(crate) enum RemoteProbeOutcome {
    Cancelled,
    StaleConfig(bool),
    Superseded(bool),
    Applied {
        ok: bool,
        next_status: UpstreamStatus,
    },
}

/// Shared runtime environment borrowed from the probe host.
pub(crate) struct ProbeEnv<'a> {
    pub scheduler: &'a ProbeScheduler,
    pub shutdown_ct: &'a CancellationToken,
    pub upstream_pool: &'a SharedUpstreamPool,
    pub store: &'a Arc<ZevanStore>,
}

/// Host abstraction implemented by `GatewayState` in `state/mod.rs` to isolate subsystem dependencies.
pub(crate) trait ProbeHost: Send + Sync + 'static {
    fn probe_env(&self) -> ProbeEnv<'_>;
    fn probe_current_snapshot(&self) -> Arc<ConfigSnapshot>;
    fn probe_active_project_ids(&self) -> HashSet<String>;
    fn probe_compute_status(
        &self,
        scope: &str,
        name: &str,
        enabled: bool,
        fp: &str,
    ) -> UpstreamStatus;
    fn probe_emit_status(&self, scope: &str, name: &str, status: UpstreamStatus);
    fn probe_schedule_reconcile<'a>(&'a self) -> Pin<Box<dyn Future<Output = ()> + Send + 'a>>;
}

/// Returns whether an upstream definition is eligible for external automated probing.
fn is_externally_probable_upstream(def: &UpstreamDef) -> bool {
    def.enabled && def.transport.is_remote() && !def.is_managed()
}

/// RAII guard that releases an auto-probe token on drop.
struct AutoProbeTokenGuard<H: ProbeHost> {
    host: Arc<H>,
    key: ScopedUpstreamKey,
    token_id: u64,
}

impl<H: ProbeHost> Drop for AutoProbeTokenGuard<H> {
    fn drop(&mut self) {
        self.host
            .probe_env()
            .scheduler
            .release_auto_probe_token(&self.key, self.token_id);
    }
}

/// Constructs a single remote probe target snapshot.
pub(crate) fn build_remote_probe_target(
    scope: &str,
    name: &str,
    def: &UpstreamDef,
    project_root: Option<&str>,
    prev_status: Option<UpstreamStatus>,
) -> RemoteProbeTarget {
    RemoteProbeTarget {
        scope: scope.to_string(),
        name: name.to_string(),
        def: def.clone(),
        project_id: (scope != "global").then(|| scope.to_string()),
        project_root: project_root.map(String::from),
        catalog_fp: def.catalog_fingerprint(project_root),
        prev_status,
    }
}

/// Collects all enabled unmanaged global remote upstreams for startup probing.
fn collect_startup_targets(snap: &ConfigSnapshot) -> Vec<RemoteProbeTarget> {
    snap.global
        .data
        .upstreams
        .iter()
        .filter(|(_, def)| is_externally_probable_upstream(def))
        .map(|(name, def)| build_remote_probe_target("global", name, def, None, None))
        .collect()
}

/// Resolves whether a single upstream is an eligible unmanaged remote offline target.
pub(crate) fn resolve_eligible_offline_target<H: ProbeHost>(
    host: &H,
    scope: &str,
    name: &str,
    def: &UpstreamDef,
    project_root: Option<&str>,
) -> Option<RemoteProbeTarget> {
    if !is_externally_probable_upstream(def) {
        return None;
    }
    let catalog_fp = def.catalog_fingerprint(project_root);
    let status = host.probe_compute_status(scope, name, def.enabled, &catalog_fp);
    use UpstreamStatus as S;
    matches!(status, S::Failed | S::Exited | S::Standby | S::Unprobed)
        .then(|| build_remote_probe_target(scope, name, def, project_root, Some(status)))
}

/// Collects eligible offline remote probe targets filtered by scope and active projects.
fn collect_eligible_offline_targets<H: ProbeHost>(
    host: &H,
    snap: &ConfigSnapshot,
    scope_filter: Option<&str>,
    active_projects: Option<&HashSet<String>>,
) -> ZevanResult<Vec<RemoteProbeTarget>> {
    let mut out = Vec::new();
    let mut push_map =
        |scope: &str, root: Option<&str>, upstreams: &indexmap::IndexMap<String, UpstreamDef>| {
            for (name, def) in upstreams {
                if let Some(t) = resolve_eligible_offline_target(host, scope, name, def, root) {
                    out.push(t);
                }
            }
        };
    match scope_filter {
        None => {
            push_map("global", None, &snap.global.data.upstreams);
            for (pid, pdoc) in &snap.projects {
                if let Some(active) = active_projects
                    && !active.iter().any(|ap| ap.eq_ignore_ascii_case(pid))
                {
                    continue;
                }
                push_map(pid, Some(&pdoc.data.root), &pdoc.data.upstreams);
            }
        }
        Some(raw_scope) if raw_scope.eq_ignore_ascii_case("global") => {
            push_map("global", None, &snap.global.data.upstreams);
        }
        Some(raw_scope) => {
            let (canonical_pid, pdoc) = snap
                .find_project_case_insensitive(raw_scope)
                .ok_or_else(|| ZevanError::NotFound(format!("project `{raw_scope}` not found")))?;
            push_map(canonical_pid, Some(&pdoc.data.root), &pdoc.data.upstreams);
        }
    }
    Ok(out)
}

/// Executes a remote probe, verifies fingerprint and causal sequence, and applies pool/catalog updates.
pub(crate) async fn execute_remote_probe_and_apply<H: ProbeHost>(
    host: &H,
    target: &RemoteProbeTarget,
    timeout_cap: Duration,
    cancel_token: CancellationToken,
) -> RemoteProbeOutcome {
    let pool = host.probe_env().upstream_pool;
    let probe_start_seq = pool.current_liveness_seq();
    let exec = pool
        .probe_connection(
            &target.name,
            &target.scope,
            &target.def,
            target.project_id.as_deref(),
            target.project_root.as_deref(),
            ProbeOptions {
                timeout_cap: Some(timeout_cap),
                record_liveness: false,
                persist_catalog: false,
                cancel_token: Some(cancel_token.clone()),
            },
        )
        .await;

    let (ProbeExecution::Completed(result), false) = (exec, cancel_token.is_cancelled()) else {
        return RemoteProbeOutcome::Cancelled;
    };

    let fresh_snap = host.probe_current_snapshot();
    let current_fp = fresh_snap
        .find_upstream(&target.scope, &target.name)
        .filter(|(d, _)| is_externally_probable_upstream(d))
        .map(|(d, root)| d.catalog_fingerprint(root));
    if current_fp.as_deref() != Some(target.catalog_fp.as_str()) {
        return RemoteProbeOutcome::StaleConfig(result.ok);
    }
    if cancel_token.is_cancelled() {
        return RemoteProbeOutcome::Cancelled;
    }

    let applied = pool.apply_startup_probe_outcome(
        &target.scope,
        &target.name,
        &target.catalog_fp,
        probe_start_seq,
        &result,
    );
    if !applied {
        return RemoteProbeOutcome::Superseded(result.ok);
    }

    if result.ok {
        let entry = CatalogEntry {
            fingerprint: target.catalog_fp.clone(),
            upstream: target.name.clone(),
            project: catalog_scope_key(&target.scope).to_string(),
            fetched_at: Utc::now().timestamp(),
            server_info: result.server_info,
            instructions: result.instructions,
            tools: result.tools,
        };
        let store = Arc::clone(host.probe_env().store);
        if let Ok(Err(err)) =
            tokio::task::spawn_blocking(move || store.upsert_catalog(&entry)).await
        {
            tracing::warn!(
                "failed to write upstream catalog cache: {}/{} err={err}",
                target.scope,
                target.name
            );
        }
    }

    let next_status =
        host.probe_compute_status(&target.scope, &target.name, true, &target.catalog_fp);
    RemoteProbeOutcome::Applied {
        ok: result.ok,
        next_status,
    }
}

/// Spawns lightweight startup probes for enabled unmanaged global remote upstreams.
pub(crate) fn spawn_startup_http_probes<H: ProbeHost>(
    host: &Arc<H>,
    shutdown_ct: CancellationToken,
    timeout_cap: Duration,
) -> tokio::task::JoinHandle<()> {
    let host = host.clone();
    tokio::spawn(async move {
        let targets = collect_startup_targets(&host.probe_current_snapshot());
        if targets.is_empty() {
            return;
        }
        let sem = host.probe_env().scheduler.semaphore();
        let mut join_set = tokio::task::JoinSet::new();
        for target in targets {
            let h = host.clone();
            let ct = shutdown_ct.clone();
            let sem = sem.clone();
            join_set.spawn(async move {
                let _permit = tokio::select! {
                    biased;
                    _ = ct.cancelled() => return,
                    res = sem.acquire_owned() => match res { Ok(p) => p, Err(_) => return }
                };
                let RemoteProbeOutcome::Applied { ok, next_status } =
                    execute_remote_probe_and_apply(h.as_ref(), &target, timeout_cap, ct).await
                else {
                    return;
                };
                if ok {
                    h.probe_schedule_reconcile().await;
                }
                h.probe_emit_status(&target.scope, &target.name, next_status);
                h.probe_env().scheduler.notify_offline_recheck();
            });
        }
        loop {
            tokio::select! {
                biased;
                _ = shutdown_ct.cancelled() => {
                    join_set.abort_all();
                    while join_set.join_next().await.is_some() {}
                    break;
                }
                next = join_set.join_next() => {
                    if next.is_none() { break; }
                }
            }
        }
    })
}

/// Spawns on-demand probes for non-online remote upstreams in an activated project.
pub(crate) fn spawn_project_http_probes_if_needed<H: ProbeHost>(
    host: &Arc<H>,
    project_id: &str,
) -> usize {
    let sched = host.probe_env().scheduler;
    if host.probe_env().shutdown_ct.is_cancelled() || !sched.is_project_activation_probe_enabled() {
        return 0;
    }
    let snap = host.probe_current_snapshot();
    let Some((canonical_pid, pdoc)) = snap.find_project_case_insensitive(project_id) else {
        return 0;
    };
    let timeout_cap = sched.probe_timeout_cap();

    let mut launch_list = Vec::new();
    for (name, def) in &pdoc.data.upstreams {
        let Some(target) = resolve_eligible_offline_target(
            host.as_ref(),
            canonical_pid,
            name,
            def,
            Some(&pdoc.data.root),
        ) else {
            continue;
        };
        let key = (target.scope.clone(), target.name.clone());
        let serial_lock = sched.get_or_create_probe_lock(&key);
        let Ok(guard) = serial_lock.try_lock_owned() else {
            continue;
        };
        let (token_id, child_ct) =
            sched.issue_auto_probe_token(key.clone(), host.probe_env().shutdown_ct);
        launch_list.push((target, key, guard, token_id, child_ct));
    }

    let spawned = launch_list.len();
    let sem = sched.semaphore();
    for (target, key, guard, token_id, ct) in launch_list {
        let h = host.clone();
        let sem = sem.clone();
        tokio::spawn(async move {
            let _token_guard = AutoProbeTokenGuard {
                host: h.clone(),
                key: key.clone(),
                token_id,
            };
            let _guard = guard;
            let _permit = tokio::select! {
                biased;
                _ = ct.cancelled() => return,
                res = sem.acquire_owned() => match res { Ok(p) => p, Err(_) => return }
            };
            if ct.is_cancelled() {
                return;
            }
            if let RemoteProbeOutcome::Applied { ok, next_status } =
                execute_remote_probe_and_apply(h.as_ref(), &target, timeout_cap, ct).await
            {
                if ok {
                    h.probe_env().scheduler.mark_recovered(&key);
                    h.probe_schedule_reconcile().await;
                    h.probe_emit_status(&target.scope, &target.name, next_status);
                } else {
                    h.probe_env().scheduler.reset_key(
                        &target.scope,
                        &target.name,
                        Some(target.catalog_fp.clone()),
                    );
                    if Some(next_status) != target.prev_status {
                        h.probe_emit_status(&target.scope, &target.name, next_status);
                    }
                }
            }
            drop(_guard);
            h.probe_env().scheduler.notify_offline_recheck();
        });
    }
    sched.notify_offline_recheck();
    spawned
}

/// Spawns a background probe for a newly saved remote upstream.
pub(crate) fn spawn_upstream_auto_probe<H: ProbeHost>(
    host: &Arc<H>,
    scope: String,
    name: String,
) -> bool {
    if host.probe_env().shutdown_ct.is_cancelled() {
        return false;
    }
    let sched = host.probe_env().scheduler;
    let snap = host.probe_current_snapshot();
    let eligible = snap
        .find_upstream(&scope, &name)
        .is_some_and(|(d, _)| d.enabled && d.transport.is_remote() && !d.is_managed());
    if !eligible {
        sched.cancel_upstream_probes(&scope, &name);
        return false;
    }

    let key = (scope.clone(), name.clone());
    let (token_id, child_ct) =
        sched.issue_auto_probe_token(key.clone(), host.probe_env().shutdown_ct);
    let serial_lock = sched.get_or_create_probe_lock(&key);
    let h = host.clone();
    let timeout_cap = Duration::from_secs(crate::DEFAULT_STARTUP_PROBE_TIMEOUT_SEC);
    tokio::spawn(async move {
        let _token_guard = AutoProbeTokenGuard {
            host: h.clone(),
            key,
            token_id,
        };
        let _guard = tokio::select! {
            biased;
            _ = child_ct.cancelled() => return,
            guard = serial_lock.lock() => guard,
        };
        if child_ct.is_cancelled() {
            return;
        }
        let fresh_before = h.probe_current_snapshot();
        let Some((def, root)) = fresh_before
            .find_upstream(&scope, &name)
            .filter(|(d, _)| is_externally_probable_upstream(d))
        else {
            return;
        };
        let target = build_remote_probe_target(&scope, &name, def, root, None);
        let RemoteProbeOutcome::Applied { ok, next_status } =
            execute_remote_probe_and_apply(h.as_ref(), &target, timeout_cap, child_ct).await
        else {
            return;
        };
        if ok {
            h.probe_schedule_reconcile().await;
        }
        h.probe_emit_status(&scope, &name, next_status);
        h.probe_env().scheduler.notify_offline_recheck();
    });
    true
}

/// Spawns the background exponential-backoff recheck loop for offline remote HTTP/SSE upstreams.
pub(crate) fn spawn_offline_http_recheck<H: ProbeHost>(
    host: &Arc<H>,
    shutdown_ct: CancellationToken,
    backoff: OfflineRecheckBackoff,
) -> tokio::task::JoinHandle<()> {
    let timeout_cap = backoff.probe_timeout_cap.max(Duration::from_millis(200));
    let idle_poll = backoff.idle_poll_interval();
    host.probe_env().scheduler.set_backoff(backoff);

    let host = host.clone();
    let sem = host.probe_env().scheduler.semaphore();
    tokio::spawn(async move {
        let mut join_set = tokio::task::JoinSet::new();
        loop {
            if shutdown_ct.is_cancelled() {
                break;
            }
            let snap = host.probe_current_snapshot();
            let active_projects = host.probe_active_project_ids();
            let eligible = collect_eligible_offline_targets(
                host.as_ref(),
                &snap,
                None,
                Some(&active_projects),
            )
            .unwrap_or_default();
            let active_map: HashMap<ScopedUpstreamKey, String> = eligible
                .iter()
                .map(|t| ((t.scope.clone(), t.name.clone()), t.catalog_fp.clone()))
                .collect();

            let (due_tasks, earliest_due) = host.probe_env().scheduler.sync_and_collect_due(
                &active_map,
                &shutdown_ct,
                Instant::now(),
            );
            for (key, epoch, task_ct) in due_tasks {
                let h = host.clone();
                let sem = sem.clone();
                join_set.spawn(async move {
                    run_single_background_recheck(&h, key, epoch, task_ct, sem, timeout_cap).await;
                });
            }

            if active_map.is_empty() && join_set.is_empty() {
                tokio::select! {
                    biased;
                    _ = shutdown_ct.cancelled() => break,
                    _ = host.probe_env().scheduler.wait_offline_recheck_notify() => {},
                }
                continue;
            }

            let wake_at = earliest_due.map_or_else(
                || Instant::now() + idle_poll,
                |d| d.min(Instant::now() + idle_poll),
            );
            let sleep_fut = tokio::time::sleep_until(tokio::time::Instant::from_std(wake_at));
            tokio::select! {
                biased;
                _ = shutdown_ct.cancelled() => break,
                Some(_) = join_set.join_next(), if !join_set.is_empty() => {},
                _ = host.probe_env().scheduler.wait_offline_recheck_notify() => {},
                _ = sleep_fut => {},
            }
        }
        join_set.abort_all();
        while join_set.join_next().await.is_some() {}
    })
}

/// Runs a single background offline recheck task.
async fn run_single_background_recheck<H: ProbeHost>(
    host: &Arc<H>,
    key: ScopedUpstreamKey,
    epoch: u64,
    task_ct: CancellationToken,
    sem: Arc<tokio::sync::Semaphore>,
    timeout_cap: Duration,
) {
    let sched = host.probe_env().scheduler;
    let _permit = tokio::select! {
        biased;
        _ = task_ct.cancelled() => { sched.mark_skipped(&key, epoch); return; }
        res = sem.acquire_owned() => match res { Ok(p) => p, Err(_) => return }
    };
    let serial_lock = sched.get_or_create_probe_lock(&key);
    let Ok(_guard) = serial_lock.try_lock_owned() else {
        sched.mark_skipped(&key, epoch);
        return;
    };
    if task_ct.is_cancelled() {
        sched.mark_skipped(&key, epoch);
        return;
    }
    let (scope, name) = (&key.0, &key.1);
    let is_active = scope == "global"
        || host
            .probe_active_project_ids()
            .iter()
            .any(|pid| pid.eq_ignore_ascii_case(scope));
    let snap_before = host.probe_current_snapshot();
    let Some(target) = is_active
        .then(|| snap_before.find_upstream(scope, name))
        .flatten()
        .and_then(|(d, root)| resolve_eligible_offline_target(host.as_ref(), scope, name, d, root))
    else {
        sched.mark_recovered(&key);
        return;
    };

    match execute_remote_probe_and_apply(host.as_ref(), &target, timeout_cap, task_ct).await {
        RemoteProbeOutcome::Applied {
            ok: true,
            next_status,
        } => {
            sched.mark_recovered(&key);
            host.probe_schedule_reconcile().await;
            host.probe_emit_status(&target.scope, &target.name, next_status);
        }
        RemoteProbeOutcome::Applied {
            ok: false,
            next_status,
        } => {
            sched.mark_still_failed(&key, epoch);
            if Some(next_status) != target.prev_status {
                host.probe_emit_status(&target.scope, &target.name, next_status);
            }
        }
        _ => {
            sched.mark_skipped(&key, epoch);
            return;
        }
    }
    sched.notify_offline_recheck();
}

/// Manually rechecks eligible offline remote upstreams concurrently.
pub(crate) async fn recheck_offline_upstreams<H: ProbeHost>(
    host: &Arc<H>,
    scope_filter: Option<&str>,
    active_only: bool,
) -> ZevanResult<RecheckOfflineStats> {
    let snap = host.probe_current_snapshot();
    let active_set = active_only.then(|| host.probe_active_project_ids());
    let targets =
        collect_eligible_offline_targets(host.as_ref(), &snap, scope_filter, active_set.as_ref())?;
    if targets.is_empty() {
        return Ok(RecheckOfflineStats::default());
    }

    let sched = host.probe_env().scheduler;
    let timeout_cap = sched.reset_targets_and_timeout(&targets);
    let sem = sched.semaphore();
    let mut join_set = tokio::task::JoinSet::new();
    for target in targets {
        let h = host.clone();
        let sem = sem.clone();
        let ct = host.probe_env().shutdown_ct.clone();
        join_set.spawn(async move {
            let key = (target.scope.clone(), target.name.clone());
            let serial_lock = h.probe_env().scheduler.get_or_create_probe_lock(&key);
            let _guard = tokio::select! {
                biased;
                _ = ct.cancelled() => return None,
                g = serial_lock.lock() => g,
            };
            let _permit = tokio::select! {
                biased;
                _ = ct.cancelled() => return None,
                res = sem.acquire_owned() => match res { Ok(p) => p, Err(_) => return None }
            };
            if ct.is_cancelled() {
                return None;
            }
            let result_ok =
                match execute_remote_probe_and_apply(h.as_ref(), &target, timeout_cap, ct).await {
                    RemoteProbeOutcome::Cancelled => return None,
                    RemoteProbeOutcome::StaleConfig(ok) | RemoteProbeOutcome::Superseded(ok) => ok,
                    RemoteProbeOutcome::Applied { ok, next_status } => {
                        let s = h.probe_env().scheduler;
                        if ok {
                            s.mark_recovered(&key);
                        } else {
                            s.reset_key(
                                &target.scope,
                                &target.name,
                                Some(target.catalog_fp.clone()),
                            );
                        }
                        if ok || Some(next_status) != target.prev_status {
                            h.probe_emit_status(&target.scope, &target.name, next_status);
                        }
                        ok
                    }
                };
            let is_now_healthy = result_ok
                || matches!(
                    h.probe_compute_status(&target.scope, &target.name, true, &target.catalog_fp),
                    UpstreamStatus::Ready | UpstreamStatus::Running
                );
            Some((key, is_now_healthy))
        });
    }

    let mut stats = RecheckOfflineStats::default();
    let mut recovered_any = false;
    while let Some(joined) = join_set.join_next().await {
        if let Ok(Some((_key, ok))) = joined {
            stats.checked += 1;
            if ok {
                stats.recovered += 1;
                recovered_any = true;
            } else {
                stats.still_failed += 1;
            }
        }
    }
    if recovered_any {
        host.probe_schedule_reconcile().await;
    }
    sched.notify_offline_recheck();
    Ok(stats)
}

#[cfg(test)]
mod tests {
    use super::is_externally_probable_upstream;
    use crate::config::{ManagedRuntimeKind, ManagedUpstreamConfig, TransportKind, UpstreamDef};

    #[test]
    fn externally_probable_filter_excludes_managed_disabled_and_stdio_upstreams() {
        let remote = UpstreamDef::test_http("http://127.0.0.1:19101/mcp");
        assert!(is_externally_probable_upstream(&remote));

        let mut disabled = remote.clone();
        disabled.enabled = false;
        assert!(!is_externally_probable_upstream(&disabled));

        let mut managed = remote.clone();
        managed.managed = Some(ManagedUpstreamConfig {
            enabled: true,
            runtime: ManagedRuntimeKind::Binary,
            command: Some("node".into()),
            ..Default::default()
        });
        assert!(!is_externally_probable_upstream(&managed));

        let stdio = UpstreamDef {
            transport: TransportKind::Stdio,
            command: Some("node".into()),
            ..Default::default()
        };
        assert!(!is_externally_probable_upstream(&stdio));
    }
}
