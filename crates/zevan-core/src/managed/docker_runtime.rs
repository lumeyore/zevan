//! Managed Docker container creation, attachment, cursor-based log collection, and exit monitoring.

use std::{
    collections::HashMap,
    future::Future,
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    time::{Duration, Instant},
};

use chrono::Utc;
use parking_lot::Mutex;
use tokio::sync::Mutex as AsyncMutex;

use super::{
    LaunchContext, LifecycleState, LogStreamKind, ManagedRuntimeManager, ManagedStopHandle,
    ServiceLogStore, StopBudget, UnexpectedExitContext, can_sample_host_pid_for_runtime,
    check_local_port_available, compose_runtime::filter_compose_containers,
    default_docker_container_name, local_process::wait_for_service_ready,
};
use crate::{
    config::{DockerManagedMode, ManagedRuntimeKind},
    docker::{
        DockerClient, DockerContainerSummary, DockerCreateSpec, DockerLogStream,
        DockerTimestampedLogLine,
    },
};

pub(super) const DOCKER_MEMORY_CACHE_TTL: Duration = Duration::from_secs(5);
pub(super) const DOCKER_MEMORY_STALE_EVICT_AGE: Duration = Duration::from_secs(60);

/// Target container or Compose stack for Docker memory sampling.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) enum DockerMemoryTarget {
    Container(String),
    Compose {
        project: String,
        services: Vec<String>,
    },
}

struct CachedDockerMemory {
    sampled_at: Instant,
    bytes: Option<u64>,
}

type ServiceKey = (String, String);
type InFlightLocks = HashMap<ServiceKey, Arc<AsyncMutex<()>>>;

/// TTL-backed Docker container memory cache with per-service singleflight deduplication.
pub(super) struct DockerMemoryCache {
    ttl: Duration,
    evict_after: Duration,
    entries: Mutex<HashMap<ServiceKey, CachedDockerMemory>>,
    in_flight: Mutex<InFlightLocks>,
}

impl DockerMemoryCache {
    pub(super) fn new(ttl: Duration, evict_after: Duration) -> Self {
        Self {
            ttl,
            evict_after,
            entries: Mutex::new(HashMap::new()),
            in_flight: Mutex::new(HashMap::new()),
        }
    }

    /// Returns a fresh cached memory reading without issuing a network call.
    pub(super) fn get_fresh(&self, key: &(String, String), now: Instant) -> Option<Option<u64>> {
        let map = self.entries.lock();
        let entry = map.get(key)?;
        (now.saturating_duration_since(entry.sampled_at) < self.ttl).then_some(entry.bytes)
    }

    /// Immediately invalidates the cached memory reading for a single service.
    pub(super) fn invalidate(&self, key: &(String, String)) {
        self.entries.lock().remove(key);
    }

    /// Clears all cached memory entries.
    pub(super) fn clear(&self) {
        self.entries.lock().clear();
    }

    /// Evicts cache entries and singleflight locks for removed services.
    pub(super) fn retain_keys(&self, keep: impl Fn(&str, &str) -> bool) {
        self.entries.lock().retain(|(s, n), _| keep(s, n));
        self.in_flight
            .lock()
            .retain(|(s, n), lock| Arc::strong_count(lock) > 1 || keep(s, n));
    }

    /// Samples memory asynchronously using TTL caching and singleflight deduplication.
    pub(super) async fn sample_or_fetch<F, Fut>(
        &self,
        key: &(String, String),
        now_fn: impl Fn() -> Instant,
        should_store: impl Fn() -> bool,
        fetcher: F,
    ) -> Option<u64>
    where
        F: FnOnce() -> Fut,
        Fut: Future<Output = Option<u64>>,
    {
        if let Some(cached) = self.get_fresh(key, now_fn()) {
            return cached;
        }
        let lock = {
            let mut map = self.in_flight.lock();
            map.entry(key.clone())
                .or_insert_with(|| Arc::new(AsyncMutex::new(())))
                .clone()
        };
        let _guard = lock.lock().await;
        if let Some(cached) = self.get_fresh(key, now_fn()) {
            return cached;
        }
        let sampled = fetcher().await;
        if !should_store() {
            self.invalidate(key);
            return None;
        }
        let finished_at = now_fn();
        {
            let mut map = self.entries.lock();
            let evict_after = self.evict_after;
            map.retain(|_, e| finished_at.saturating_duration_since(e.sampled_at) < evict_after);
            map.insert(
                key.clone(),
                CachedDockerMemory {
                    sampled_at: finished_at,
                    bytes: sampled,
                },
            );
        }
        sampled
    }
}

/// Samples total working-set memory bytes for a single container or Compose stack.
async fn sample_docker_target_memory(
    client: &DockerClient,
    target: &DockerMemoryTarget,
) -> (Option<u64>, Option<usize>) {
    match target {
        DockerMemoryTarget::Container(cname) => {
            let mem = client.container_memory_bytes(cname).await.ok().flatten();
            (mem, None)
        }
        DockerMemoryTarget::Compose { project, services } => {
            let Ok(all_containers) = client.list_compose_containers(project).await else {
                return (None, None);
            };
            let running: Vec<DockerContainerSummary> =
                filter_compose_containers(all_containers, services)
                    .into_iter()
                    .filter(|c| c.running)
                    .collect();
            let count = running.len();
            if running.is_empty() {
                return (None, Some(0));
            }
            let mut join_set = tokio::task::JoinSet::new();
            for container in running {
                let c = client.clone();
                join_set.spawn(async move {
                    c.container_memory_bytes(&container.id).await.ok().flatten()
                });
            }
            let mut total = 0u64;
            let mut sampled_any = false;
            while let Some(res) = join_set.join_next().await {
                if let Ok(Some(bytes)) = res {
                    total = total.saturating_add(bytes);
                    sampled_any = true;
                }
            }
            (sampled_any.then_some(total), Some(count))
        }
    }
}

/// Timestamp cursor deduplicator for Docker container log polling.
pub(super) struct DockerLogCursor {
    pub(super) since_sec: i64,
    last_ts: Option<(i64, u32)>,
    seen_at_last_ts: Vec<(DockerLogStream, String)>,
}

impl DockerLogCursor {
    pub(super) fn new(start_sec: i64) -> Self {
        Self {
            since_sec: start_sec.saturating_sub(1).max(0),
            last_ts: None,
            seen_at_last_ts: Vec::new(),
        }
    }

    pub(super) fn ingest(
        &mut self,
        lines: Vec<DockerTimestampedLogLine>,
        logs: &ServiceLogStore,
        scope: &str,
        name: &str,
    ) {
        self.ingest_with_prefix(lines, logs, scope, name, None);
    }

    pub(super) fn ingest_with_prefix(
        &mut self,
        lines: Vec<DockerTimestampedLogLine>,
        logs: &ServiceLogStore,
        scope: &str,
        name: &str,
        prefix: Option<&str>,
    ) {
        for item in lines {
            let kind = match item.stream {
                DockerLogStream::Stdout => LogStreamKind::Stdout,
                DockerLogStream::Stderr => LogStreamKind::Stderr,
            };
            if let Some(ts) = item.timestamp {
                match self.last_ts {
                    Some(prev) if ts < prev => continue,
                    Some(prev) if ts == prev => {
                        let sig = (item.stream, item.line.clone());
                        if self.seen_at_last_ts.contains(&sig) {
                            continue;
                        }
                        self.seen_at_last_ts.push(sig);
                    }
                    _ => {
                        self.last_ts = Some(ts);
                        self.since_sec = ts.0.max(0);
                        self.seen_at_last_ts.clear();
                        self.seen_at_last_ts.push((item.stream, item.line.clone()));
                    }
                }
            }
            if let Some(tag) = prefix {
                logs.push(scope, name, kind, &format!("[{tag}] {}", item.line));
            } else {
                logs.push(scope, name, kind, &item.line);
            }
        }
    }
}

impl ManagedRuntimeManager {
    /// Concurrently refreshes the 5-second TTL memory cache for all running Docker containers and Compose stacks.
    pub async fn refresh_docker_memory(&self) {
        let targets: Vec<((String, String), u64, DockerMemoryTarget)> = {
            let map = self.records.lock();
            map.iter()
                .filter(|(_, rec)| {
                    rec.runtime == ManagedRuntimeKind::Docker
                        && rec.state == LifecycleState::Running
                        && !rec.exited_flag.load(Ordering::Acquire)
                })
                .filter_map(|(key, rec)| {
                    let target = match rec.docker_mode {
                        Some(DockerManagedMode::Compose) => {
                            let project = rec.compose_project.clone()?;
                            DockerMemoryTarget::Compose {
                                project,
                                services: rec.compose_services.clone(),
                            }
                        }
                        _ => DockerMemoryTarget::Container(rec.container_name.clone()?),
                    };
                    Some((key.clone(), rec.generation, target))
                })
                .collect()
        };
        if targets.is_empty() {
            return;
        }
        let mut join_set = tokio::task::JoinSet::new();
        for (key, generation, target) in targets {
            let cache = self.docker_memory_cache.clone();
            let client = self.docker_client.clone();
            let records = self.records.clone();
            join_set.spawn(async move {
                let is_still_running = || {
                    records.lock().get(&key).is_some_and(|rec| {
                        rec.generation == generation
                            && rec.state == LifecycleState::Running
                            && !rec.exited_flag.load(Ordering::Acquire)
                    })
                };
                let _ = cache
                    .sample_or_fetch(&key, Instant::now, is_still_running, || async {
                        let (mem, compose_count) =
                            sample_docker_target_memory(&client, &target).await;
                        if let Some(count) = compose_count {
                            let mut map = records.lock();
                            if let Some(rec) = map.get_mut(&key)
                                && rec.generation == generation
                                && rec.state == LifecycleState::Running
                                && !rec.exited_flag.load(Ordering::Acquire)
                            {
                                rec.compose_container_count = Some(count);
                            }
                        }
                        mem
                    })
                    .await;
            });
        }
        while join_set.join_next().await.is_some() {}
    }

    /// Starts or attaches a managed Docker container via the local Engine API and waits for readiness.
    pub(super) async fn start_docker_container_locked(
        self: &Arc<Self>,
        ctx: LaunchContext<'_>,
    ) -> Result<(), String> {
        let LaunchContext {
            scope,
            name,
            def,
            managed,
            plan,
            project_id,
            project_root,
            generation,
            runtime_fp,
            restart_count,
            start_cancel,
        } = ctx;

        if start_cancel.is_cancelled() {
            return Err("cancelled while waiting for managed service readiness".into());
        }
        let client = self.docker_client.clone();
        let container_name = plan
            .container_name
            .clone()
            .unwrap_or_else(|| default_docker_container_name(scope, name));
        let docker_mode = plan.docker_mode.unwrap_or(DockerManagedMode::Managed);

        if let Err(err) = client.ping().await {
            self.mark_failed(scope, name, &err);
            return Err(err);
        }

        let existing = match client.inspect_container(&container_name).await {
            Ok(info) => info,
            Err(err) => {
                self.mark_failed(scope, name, &err);
                return Err(err);
            }
        };

        let needs_start = match (docker_mode, existing) {
            (DockerManagedMode::Compose, _) => {
                let msg = "Docker compose mode must start via the Compose runtime".to_string();
                self.mark_failed(scope, name, &msg);
                return Err(msg);
            }
            (DockerManagedMode::Attach, None) => {
                let msg = format!("Docker attach container `{container_name}` not found");
                self.mark_failed(scope, name, &msg);
                return Err(msg);
            }
            (DockerManagedMode::Attach, Some(info)) => !info.running,
            (DockerManagedMode::Managed, existing_opt) => {
                let image = plan.docker_image.clone().ok_or_else(|| {
                    let msg = format!("Docker managed service `{name}` is missing `image` config");
                    self.mark_failed(scope, name, &msg);
                    msg
                })?;
                let spec_hash = DockerCreateSpec::compute_spec_hash(
                    &image,
                    &plan.env,
                    &plan.docker_ports,
                    &plan.docker_volumes,
                    plan.docker_network_mode.as_deref(),
                    &plan.docker_cmd,
                );
                let spec = DockerCreateSpec {
                    container_name: container_name.clone(),
                    image,
                    env: plan.env.clone(),
                    ports: plan.docker_ports.clone(),
                    volumes: plan.docker_volumes.clone(),
                    network_mode: plan.docker_network_mode.clone(),
                    cmd: plan.docker_cmd.clone(),
                    service_label: format!("{scope}/{name}"),
                    spec_hash: spec_hash.clone(),
                };
                match existing_opt {
                    Some(info) => {
                        let is_zevan_managed = info
                            .labels
                            .get("zevan.managed")
                            .is_some_and(|v| v == "true");
                        if !is_zevan_managed {
                            let msg = format!(
                                "container `{container_name}` already exists but is not managed by Zevan; use attach mode or a different containerName"
                            );
                            self.mark_failed(scope, name, &msg);
                            return Err(msg);
                        }
                        let hash_matches = info
                            .labels
                            .get("zevan.spec_hash")
                            .is_some_and(|h| h == &spec_hash);
                        if hash_matches {
                            !info.running
                        } else {
                            // Only managed mode stops, removes, and recreates the container when spec hash changes
                            if info.running
                                && let Err(err) = client
                                    .stop_container(&container_name, managed.stop_grace_sec)
                                    .await
                            {
                                self.mark_failed(scope, name, &err);
                                return Err(err);
                            }
                            if let Err(err) = client.remove_container(&container_name, false).await
                            {
                                self.mark_failed(scope, name, &err);
                                return Err(err);
                            }
                            if let Some(port) = plan.target_port
                                && !check_local_port_available(port).await
                            {
                                let msg = format!(
                                    "port {port} is occupied by an external process; cannot recreate Docker managed service `{name}`"
                                );
                                self.mark_failed(scope, name, &msg);
                                return Err(msg);
                            }
                            if let Err(err) = client.create_container(&spec).await {
                                self.mark_failed(scope, name, &err);
                                return Err(err);
                            }
                            true
                        }
                    }
                    None => {
                        if let Some(port) = plan.target_port
                            && !check_local_port_available(port).await
                        {
                            let msg = format!(
                                "port {port} is occupied by an external process; cannot start Docker managed service `{name}`"
                            );
                            self.mark_failed(scope, name, &msg);
                            return Err(msg);
                        }
                        if let Err(err) = client.create_container(&spec).await {
                            self.mark_failed(scope, name, &err);
                            return Err(err);
                        }
                        true
                    }
                }
            }
        };

        let started_by_zevan = needs_start;
        let log_start_ts = Utc::now().timestamp();
        if needs_start {
            if let Some(port) = plan.target_port
                && !check_local_port_available(port).await
            {
                let msg = format!(
                    "port {port} is occupied by an external process; cannot start Docker container `{container_name}`"
                );
                self.mark_failed(scope, name, &msg);
                return Err(msg);
            }
            if let Err(err) = client.start_container(&container_name).await {
                self.mark_failed(scope, name, &err);
                return Err(err);
            }
        }

        let pid = if can_sample_host_pid_for_runtime(plan.runtime) {
            client
                .inspect_container(&container_name)
                .await
                .ok()
                .flatten()
                .and_then(|i| i.pid)
        } else {
            None
        };

        let exited_flag = Arc::new(AtomicBool::new(false));
        let ready_reached = Arc::new(AtomicBool::new(false));
        let monitor_ct = self.shutdown_ct.child_token();
        let key = (scope.to_string(), name.to_string());
        let now_ts = Utc::now().timestamp();

        {
            let mut map = self.records.lock();
            let rec = map.entry(key.clone()).or_default();
            rec.generation = generation;
            rec.runtime_fp = runtime_fp.clone();
            rec.runtime = plan.runtime;
            rec.transport = def.transport;
            rec.share = def.effective_share();
            rec.pid = pid;
            rec.process_tree = None;
            rec.container_name = Some(container_name.clone());
            rec.docker_mode = Some(docker_mode);
            rec.compose_project = None;
            rec.compose_services.clear();
            rec.compose_container_count = None;
            rec.started_at = Some(now_ts);
            rec.started_instant = None;
            rec.last_active_at = Some(now_ts);
            rec.last_active_instant = Some(Instant::now());
            rec.restart_count = restart_count;
            rec.exited_flag = exited_flag.clone();
            rec.stop_handle = Some(ManagedStopHandle::DockerContainer {
                client: client.clone(),
                container_name: container_name.clone(),
                stop_grace_sec: managed.stop_grace_sec,
                monitor_ct: monitor_ct.clone(),
            });
        }

        // Attach exit watcher and nanosecond log poller before readiness polling to capture fast crashes
        let mgr = Arc::clone(self);
        let logs = self.logs.clone();
        let watch_client = client.clone();
        let watch_container = container_name.clone();
        let watch_monitor_ct = monitor_ct.clone();
        let watch_scope = scope.to_string();
        let watch_name = name.to_string();
        let watch_def = def.clone();
        let watch_managed = managed.clone();
        let watch_fp = runtime_fp;
        let watch_exited = exited_flag.clone();
        let watch_ready = ready_reached.clone();
        tokio::spawn(async move {
            let mut cursor = DockerLogCursor::new(log_start_ts);
            loop {
                let poll_interval = if watch_ready.load(Ordering::Acquire) {
                    Duration::from_secs(2)
                } else {
                    Duration::from_millis(250)
                };
                tokio::select! {
                    _ = watch_monitor_ct.cancelled() => break,
                    _ = tokio::time::sleep(poll_interval) => {
                        if let Ok(lines) = watch_client
                            .fetch_logs_since(&watch_container, cursor.since_sec, 200)
                            .await
                        {
                            cursor.ingest(lines, &logs, &watch_scope, &watch_name);
                        }
                        match watch_client.inspect_container(&watch_container).await {
                            Ok(Some(info)) if !info.running => {
                                if let Ok(lines) = watch_client
                                    .fetch_logs_since(&watch_container, cursor.since_sec, 200)
                                    .await
                                {
                                    cursor.ingest(lines, &logs, &watch_scope, &watch_name);
                                }
                                watch_exited.store(true, Ordering::Release);
                                if watch_ready.load(Ordering::Acquire) {
                                    let detail = format!(
                                        "Docker container `{watch_container}` exited ({})",
                                        info.status
                                    );
                                    mgr.handle_unexpected_exit(UnexpectedExitContext {
                                        scope: watch_scope,
                                        name: watch_name,
                                        def: watch_def,
                                        managed: watch_managed,
                                        project_id,
                                        project_root,
                                        generation,
                                        expected_fp: watch_fp,
                                        detail,
                                    })
                                    .await;
                                }
                                break;
                            }
                            Ok(None) => {
                                watch_exited.store(true, Ordering::Release);
                                if watch_ready.load(Ordering::Acquire) {
                                    let detail =
                                        format!("Docker container `{watch_container}` was removed");
                                    mgr.handle_unexpected_exit(UnexpectedExitContext {
                                        scope: watch_scope,
                                        name: watch_name,
                                        def: watch_def,
                                        managed: watch_managed,
                                        project_id,
                                        project_root,
                                        generation,
                                        expected_fp: watch_fp,
                                        detail,
                                    })
                                    .await;
                                }
                                break;
                            }
                            _ => {}
                        }
                    }
                }
            }
        });

        let start_timeout = Duration::from_secs(managed.start_timeout_sec.clamp(1, 600));
        if let Err(err_msg) = wait_for_service_ready(
            &plan.upstream_url,
            plan.ready_url.as_deref(),
            start_timeout,
            &exited_flag,
            &start_cancel,
        )
        .await
        {
            if let Ok(lines) = client
                .fetch_logs_since(&container_name, log_start_ts.saturating_sub(1), 200)
                .await
            {
                let mut tmp_cursor = DockerLogCursor::new(log_start_ts);
                tmp_cursor.ingest(lines, &self.logs, scope, name);
            }
            monitor_ct.cancel();
            let _ = self.take_generation_stop_handle(&key, generation);
            // Never stop an external container adopted via attach mode if readiness probing fails
            let should_stop = docker_mode == DockerManagedMode::Managed || started_by_zevan;
            if should_stop {
                let budget = if self.shutdown_ct.is_cancelled() {
                    StopBudget::AppExit
                } else {
                    StopBudget::Normal
                };
                let grace = budget.effective_grace_sec(managed.stop_grace_sec);
                let stop_res = match budget {
                    StopBudget::Normal => client.stop_container(&container_name, grace).await,
                    StopBudget::AppExit => {
                        let limit = budget.container_stop_timeout(grace);
                        tokio::time::timeout(limit, client.stop_container(&container_name, grace))
                            .await
                            .unwrap_or_else(|_| {
                                Err(format!(
                                    "app-exit stop timeout exceeded (>{}s)",
                                    limit.as_secs().max(1)
                                ))
                            })
                    }
                };
                if let Err(stop_err) = stop_res {
                    tracing::warn!(
                        "failed to stop Docker container `{container_name}` after startup failure: {stop_err}"
                    );
                }
            }
            if !start_cancel.is_cancelled() {
                self.mark_failed(scope, name, &err_msg);
            }
            return Err(err_msg);
        }

        if start_cancel.is_cancelled() {
            monitor_ct.cancel();
            let _ = self.take_generation_stop_handle(&key, generation);
            if docker_mode == DockerManagedMode::Managed || started_by_zevan {
                let budget = if self.shutdown_ct.is_cancelled() {
                    StopBudget::AppExit
                } else {
                    StopBudget::Normal
                };
                let grace = budget.effective_grace_sec(managed.stop_grace_sec);
                let _ = tokio::time::timeout(
                    budget.container_stop_timeout(grace),
                    client.stop_container(&container_name, grace),
                )
                .await;
            }
            return Err("cancelled while waiting for managed service readiness".into());
        }

        ready_reached.store(true, Ordering::Release);
        self.mark_running_if_current(&key, generation);
        self.emit_status(scope, name, LifecycleState::Running);
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn docker_log_cursor_deduplicates_nanosecond_timestamps() {
        let store = ServiceLogStore::new(50);
        let mut cursor = DockerLogCursor::new(1_700_000_000);
        let batch1 = vec![
            DockerTimestampedLogLine {
                stream: DockerLogStream::Stdout,
                timestamp: Some((1_700_000_005, 100)),
                line: "first".into(),
            },
            DockerTimestampedLogLine {
                stream: DockerLogStream::Stdout,
                timestamp: Some((1_700_000_005, 250)),
                line: "second".into(),
            },
        ];
        cursor.ingest(batch1, &store, "global", "dk");
        // Re-polling the same second returns seen lines plus newly emitted nanosecond lines
        let batch2 = vec![
            DockerTimestampedLogLine {
                stream: DockerLogStream::Stdout,
                timestamp: Some((1_700_000_005, 250)),
                line: "second".into(),
            },
            DockerTimestampedLogLine {
                stream: DockerLogStream::Stderr,
                timestamp: Some((1_700_000_005, 500)),
                line: "third".into(),
            },
        ];
        cursor.ingest(batch2, &store, "global", "dk");

        let (entries, total) = store.query("global", "dk", None, None, 50);
        assert_eq!(total, 3);
        let lines: Vec<&str> = entries.iter().map(|e| e.line.as_str()).collect();
        assert_eq!(lines, vec!["first", "second", "third"]);
    }

    #[tokio::test]
    async fn docker_memory_cache_hits_ttl_expires_dedups_and_respects_stopped_guard() {
        use std::sync::atomic::AtomicUsize;

        let cache = Arc::new(DockerMemoryCache::new(
            Duration::from_secs(5),
            Duration::from_secs(60),
        ));
        let key = ("global".to_string(), "compose-svc".to_string());
        let calls = Arc::new(AtomicUsize::new(0));
        let clock = Arc::new(Mutex::new(Instant::now()));

        // Concurrent requests for the same expired key coalesce via singleflight into one underlying fetch
        let mut set = tokio::task::JoinSet::new();
        for _ in 0..4 {
            let c = cache.clone();
            let k = key.clone();
            let cnt = calls.clone();
            let clk = clock.clone();
            set.spawn(async move {
                c.sample_or_fetch(
                    &k,
                    || *clk.lock(),
                    || true,
                    || async move {
                        cnt.fetch_add(1, Ordering::SeqCst);
                        tokio::time::sleep(Duration::from_millis(20)).await;
                        Some(128 * 1024 * 1024)
                    },
                )
                .await
            });
        }
        while let Some(res) = set.join_next().await {
            assert_eq!(res.unwrap(), Some(128 * 1024 * 1024));
        }
        assert_eq!(calls.load(Ordering::SeqCst), 1);

        // Requests within the 5s TTL return the cached value without re-fetching
        *clock.lock() += Duration::from_secs(4);
        let hit = cache
            .sample_or_fetch(
                &key,
                || *clock.lock(),
                || true,
                || async {
                    calls.fetch_add(1, Ordering::SeqCst);
                    Some(256 * 1024 * 1024)
                },
            )
            .await;
        assert_eq!(hit, Some(128 * 1024 * 1024));
        assert_eq!(calls.load(Ordering::SeqCst), 1);

        // Requests past the 5s TTL trigger a fresh fetch
        *clock.lock() += Duration::from_secs(2);
        let refreshed = cache
            .sample_or_fetch(
                &key,
                || *clock.lock(),
                || true,
                || async {
                    calls.fetch_add(1, Ordering::SeqCst);
                    Some(256 * 1024 * 1024)
                },
            )
            .await;
        assert_eq!(refreshed, Some(256 * 1024 * 1024));
        assert_eq!(calls.load(Ordering::SeqCst), 2);

        // Invalidate clears cache immediately and in-flight fetches do not write back stale values after sleep
        cache.invalidate(&key);
        assert_eq!(cache.get_fresh(&key, *clock.lock()), None);
        let stopped_res = cache
            .sample_or_fetch(&key, || *clock.lock(), || false, || async { Some(999) })
            .await;
        assert_eq!(stopped_res, None);
        assert_eq!(cache.get_fresh(&key, *clock.lock()), None);
    }
}
