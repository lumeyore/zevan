//! Managed upstream lifecycle engine, four-runtime command assembly, and runtime log buffers.

mod compose_runtime;
mod docker_runtime;
mod lifecycle;
mod local_process;
mod preflight;

use std::{
    collections::HashMap,
    sync::{
        Arc,
        atomic::{AtomicBool, AtomicU64, Ordering},
    },
    time::{Duration, Instant},
};

use chrono::Utc;
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use tokio::sync::{Mutex as AsyncMutex, oneshot};
use tokio_util::sync::CancellationToken;

#[cfg(test)]
pub(crate) use self::preflight::ManagedPreflightResult;
use self::{
    compose_runtime::ComposeCommandSpec,
    docker_runtime::{DOCKER_MEMORY_CACHE_TTL, DOCKER_MEMORY_STALE_EVICT_AGE, DockerMemoryCache},
};
pub(crate) use self::{
    local_process::build_platform_tokio_command,
    preflight::{
        AssembledManagedPlan, assemble_managed_command, check_local_port_available,
        default_docker_container_name, preflight_managed_upstream,
    },
};
pub use crate::service_log::ServiceLogStore;
pub(crate) use crate::service_log::{
    DEFAULT_SERVICE_LOG_CAPACITY, LOG_TRUNCATED_SUFFIX, LogStreamKind, MAX_LOG_LINE_BYTES,
    ServiceLogEntry, read_bounded_line,
};
use crate::{
    config::{
        ConfigSnapshot, DataPaths, DockerManagedMode, ManagedRuntimeKind, ManagedUpstreamConfig,
        ShareScope, SleepPolicy, TransportKind, UpstreamDef,
    },
    docker::DockerClient,
    process_memory::{
        ManagedLocalMemoryTarget, ProcessTreeHandle, ServiceMemoryMap,
        sample_process_tree_memory_bytes,
    },
};

const DEFAULT_RESTART_RESET_WINDOW: Duration = Duration::from_secs(300);
pub(super) const APP_EXIT_FLIGHT_DRAIN_TIMEOUT: Duration = Duration::from_secs(2);
pub(super) const APP_EXIT_MAX_STOP_GRACE_SEC: u64 = 5;
pub(super) const APP_EXIT_STOP_TIMEOUT_CAP: Duration = Duration::from_secs(10);

/// Stop timeout policy distinguishing normal sleep/reconcile from bounded app-exit shutdown.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum StopBudget {
    Normal,
    AppExit,
}

impl StopBudget {
    /// Computes effective stop grace seconds under this budget.
    pub(super) fn effective_grace_sec(self, configured_sec: u64) -> u64 {
        match self {
            Self::Normal => configured_sec.clamp(1, 120),
            Self::AppExit => configured_sec.clamp(1, APP_EXIT_MAX_STOP_GRACE_SEC),
        }
    }

    /// Computes wait timeout for stopping a local managed process.
    pub(super) fn local_wait_timeout(self, effective_grace_sec: u64) -> Duration {
        match self {
            Self::Normal => Duration::from_secs(effective_grace_sec.saturating_add(5)),
            Self::AppExit => Duration::from_secs(effective_grace_sec.saturating_add(2))
                .min(APP_EXIT_STOP_TIMEOUT_CAP),
        }
    }

    /// Computes Docker Engine wait timeout for stopping a single container.
    pub(super) fn container_stop_timeout(self, effective_grace_sec: u64) -> Duration {
        match self {
            Self::Normal => Duration::from_secs(effective_grace_sec.saturating_add(10)),
            Self::AppExit => Duration::from_secs(effective_grace_sec.saturating_add(4))
                .min(APP_EXIT_STOP_TIMEOUT_CAP),
        }
    }

    /// Computes CLI wait timeout for stopping a Docker Compose stack.
    pub(super) fn compose_stop_timeout(self, effective_grace_sec: u64) -> Duration {
        match self {
            Self::Normal => Duration::from_secs(effective_grace_sec.saturating_add(15)),
            Self::AppExit => Duration::from_secs(effective_grace_sec.saturating_add(5))
                .min(APP_EXIT_STOP_TIMEOUT_CAP),
        }
    }
}

/// Unified service lifecycle state machine.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "lowercase")]
pub enum LifecycleState {
    #[default]
    Stopped,
    Starting,
    Running,
    Sleeping,
    Stopping,
    Failed,
}

impl LifecycleState {
    /// Returns the serialized state string.
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Stopped => "stopped",
            Self::Starting => "starting",
            Self::Running => "running",
            Self::Sleeping => "sleeping",
            Self::Stopping => "stopping",
            Self::Failed => "failed",
        }
    }
}

/// Service-level lifecycle status snapshot.
#[derive(Debug, Clone, Default, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct ServiceLifecycleSnapshot {
    pub state: LifecycleState,
    pub managed: bool,
    pub sleep_policy: SleepPolicy,
    pub idle_sleep_sec: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pid: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub container_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional = nullable))]
    pub compose_project: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional = nullable))]
    pub compose_container_count: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub memory_bytes: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_active_at: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub started_at: Option<i64>,
    pub restart_count: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_error: Option<String>,
}

/// Returns whether host PID memory sampling is permitted for a runtime (Docker uses Engine API only).
pub(crate) fn can_sample_host_pid_for_runtime(runtime: ManagedRuntimeKind) -> bool {
    runtime != ManagedRuntimeKind::Docker
}

/// Samples process tree memory respecting runtime boundaries.
fn sample_managed_runtime_memory_bytes(
    runtime: ManagedRuntimeKind,
    pid: Option<u32>,
    process_tree: Option<&ProcessTreeHandle>,
) -> Option<u64> {
    if !can_sample_host_pid_for_runtime(runtime) {
        return None;
    }
    sample_process_tree_memory_bytes(pid, process_tree)
}

/// Computes the default lifecycle state when no runtime record exists.
fn default_lifecycle_state(def: &UpstreamDef, has_catalog: bool) -> LifecycleState {
    if !def.enabled {
        LifecycleState::Stopped
    } else if def.is_managed() && has_catalog && def.sleep_policy == SleepPolicy::OnDemand {
        LifecycleState::Sleeping
    } else {
        LifecycleState::Stopped
    }
}

/// Callback invoked when a managed service's lifecycle state changes.
pub(crate) type LifecycleStatusCallback = Arc<dyn Fn(&str, &str, LifecycleState) + Send + Sync>;

/// Callback providing the latest configuration snapshot.
pub(crate) type ConfigSnapshotProvider = Arc<dyn Fn() -> Arc<ConfigSnapshot> + Send + Sync>;

/// Summary of a running managed instance for the active instances view.
#[derive(Debug, Clone)]
pub struct ManagedRunningEntry {
    pub scope: String,
    pub name: String,
    pub runtime: ManagedRuntimeKind,
    pub transport: TransportKind,
    pub share: ShareScope,
    pub pid: Option<u32>,
    pub container_name: Option<String>,
    pub started_at: i64,
    pub last_active_at: i64,
}

/// Stop handle for a managed process or container.
pub(super) enum ManagedStopHandle {
    LocalProcess {
        stop_tx: oneshot::Sender<(u64, oneshot::Sender<()>)>,
        stop_grace_sec: u64,
    },
    DockerContainer {
        client: DockerClient,
        container_name: String,
        stop_grace_sec: u64,
        monitor_ct: CancellationToken,
    },
    DockerCompose {
        spec: ComposeCommandSpec,
        stop_grace_sec: u64,
        monitor_ct: CancellationToken,
        logs: Arc<ServiceLogStore>,
        scope: String,
        name: String,
    },
}

/// Runtime state record for a single managed service.
pub(super) struct ManagedRuntimeRecord {
    pub(super) generation: u64,
    pub(super) state: LifecycleState,
    pub(super) runtime_fp: String,
    pub(super) runtime: ManagedRuntimeKind,
    pub(super) transport: TransportKind,
    pub(super) share: ShareScope,
    pub(super) pid: Option<u32>,
    pub(super) process_tree: Option<Arc<ProcessTreeHandle>>,
    pub(super) container_name: Option<String>,
    pub(super) docker_mode: Option<DockerManagedMode>,
    pub(super) compose_project: Option<String>,
    pub(super) compose_services: Vec<String>,
    pub(super) compose_container_count: Option<usize>,
    pub(super) started_at: Option<i64>,
    pub(super) started_instant: Option<Instant>,
    pub(super) last_active_at: Option<i64>,
    pub(super) last_active_instant: Option<Instant>,
    pub(super) restart_count: u32,
    pub(super) last_error: Option<String>,
    pub(super) stop_handle: Option<ManagedStopHandle>,
    pub(super) exited_flag: Arc<AtomicBool>,
}

impl Default for ManagedRuntimeRecord {
    fn default() -> Self {
        Self {
            generation: 0,
            state: LifecycleState::Stopped,
            runtime_fp: String::new(),
            runtime: ManagedRuntimeKind::Binary,
            transport: TransportKind::Http,
            share: ShareScope::Global,
            pid: None,
            process_tree: None,
            container_name: None,
            docker_mode: None,
            compose_project: None,
            compose_services: Vec::new(),
            compose_container_count: None,
            started_at: None,
            started_instant: None,
            last_active_at: None,
            last_active_instant: None,
            restart_count: 0,
            last_error: None,
            stop_handle: None,
            exited_flag: Arc::new(AtomicBool::new(false)),
        }
    }
}

/// Context passed during managed instance launch.
pub(super) struct LaunchContext<'a> {
    pub(super) scope: &'a str,
    pub(super) name: &'a str,
    pub(super) def: &'a UpstreamDef,
    pub(super) managed: &'a ManagedUpstreamConfig,
    pub(super) plan: AssembledManagedPlan,
    pub(super) project_id: Option<String>,
    pub(super) project_root: Option<String>,
    pub(super) generation: u64,
    pub(super) runtime_fp: String,
    pub(super) restart_count: u32,
    pub(super) start_cancel: CancellationToken,
}

/// Context passed when handling an unexpected managed instance exit.
pub(super) struct UnexpectedExitContext {
    pub(super) scope: String,
    pub(super) name: String,
    pub(super) def: UpstreamDef,
    pub(super) managed: ManagedUpstreamConfig,
    pub(super) project_id: Option<String>,
    pub(super) project_root: Option<String>,
    pub(super) generation: u64,
    pub(super) expected_fp: String,
    pub(super) detail: String,
}

/// Map of per-service singleflight wake locks.
pub(super) type FlightLockMap = HashMap<(String, String), Arc<AsyncMutex<()>>>;

/// Map of per-service startup and backoff cancellation tokens.
pub(super) type StartCancelMap = HashMap<(String, String), (u64, CancellationToken)>;

/// RAII guard that removes a service's startup cancellation token on drop.
pub(super) struct StartCancelGuard<'a> {
    pub(super) cancels: &'a Mutex<StartCancelMap>,
    pub(super) key: (String, String),
    pub(super) generation: u64,
}

impl Drop for StartCancelGuard<'_> {
    fn drop(&mut self) {
        let mut map = self.cancels.lock();
        if map
            .get(&self.key)
            .is_some_and(|(g, _)| *g == self.generation)
        {
            map.remove(&self.key);
        }
    }
}

/// Unified lifecycle manager for managed HTTP/SSE local processes and Docker containers.
pub struct ManagedRuntimeManager {
    pub(super) paths: DataPaths,
    pub(super) logs: Arc<ServiceLogStore>,
    pub(super) docker_client: DockerClient,
    docker_memory_cache: Arc<DockerMemoryCache>,
    pub(super) records: Arc<Mutex<HashMap<(String, String), ManagedRuntimeRecord>>>,
    pub(super) flight_locks: Mutex<FlightLockMap>,
    pub(super) start_cancels: Mutex<StartCancelMap>,
    pub(super) next_gen: AtomicU64,
    pub(super) status_cb: Mutex<Option<LifecycleStatusCallback>>,
    pub(super) snapshot_provider: Mutex<Option<ConfigSnapshotProvider>>,
    pub(super) restart_reset_window: Mutex<Duration>,
    pub(super) shutdown_ct: CancellationToken,
}

impl ManagedRuntimeManager {
    /// Creates a new managed runtime manager.
    pub fn new(
        paths: DataPaths,
        logs: Arc<ServiceLogStore>,
        shutdown_ct: CancellationToken,
    ) -> Self {
        Self::new_with_docker_client(paths, logs, shutdown_ct, DockerClient::default_local())
    }

    /// Creates a managed runtime manager with a custom Docker Engine client.
    pub fn new_with_docker_client(
        paths: DataPaths,
        logs: Arc<ServiceLogStore>,
        shutdown_ct: CancellationToken,
        docker_client: DockerClient,
    ) -> Self {
        Self {
            paths,
            logs,
            docker_client,
            docker_memory_cache: Arc::new(DockerMemoryCache::new(
                DOCKER_MEMORY_CACHE_TTL,
                DOCKER_MEMORY_STALE_EVICT_AGE,
            )),
            records: Arc::new(Mutex::new(HashMap::new())),
            flight_locks: Mutex::new(HashMap::new()),
            start_cancels: Mutex::new(HashMap::new()),
            next_gen: AtomicU64::new(0),
            status_cb: Mutex::new(None),
            snapshot_provider: Mutex::new(None),
            restart_reset_window: Mutex::new(DEFAULT_RESTART_RESET_WINDOW),
            shutdown_ct,
        }
    }

    /// Registers the lifecycle status broadcast callback.
    pub fn set_status_callback(&self, cb: LifecycleStatusCallback) {
        *self.status_cb.lock() = Some(cb);
    }

    /// Registers the snapshot provider used for post-backoff restart verification.
    pub fn set_snapshot_provider(&self, provider: ConfigSnapshotProvider) {
        *self.snapshot_provider.lock() = Some(provider);
    }

    /// Configures the stability window after which consecutive restart counts reset.
    pub fn set_restart_reset_window(&self, window: Duration) {
        *self.restart_reset_window.lock() = window;
    }

    /// Returns a reference to the backing service log store.
    pub fn log_store(&self) -> &Arc<ServiceLogStore> {
        &self.logs
    }

    /// Reads the lifecycle state of a managed service without triggering memory sampling.
    pub fn state_for(
        &self,
        scope: &str,
        name: &str,
        def: &UpstreamDef,
        has_catalog: bool,
    ) -> LifecycleState {
        if let Some(rec) = self
            .records
            .lock()
            .get(&(scope.to_string(), name.to_string()))
        {
            return rec.state;
        }
        default_lifecycle_state(def, has_catalog)
    }

    /// Builds a lifecycle status snapshot, optionally reusing pre-sampled memory measurements.
    pub(crate) fn snapshot_for_with_memory(
        &self,
        scope: &str,
        name: &str,
        def: &UpstreamDef,
        has_catalog: bool,
        precomputed_memory: Option<&HashMap<(String, String), Option<u64>>>,
    ) -> ServiceLifecycleSnapshot {
        let key = (scope.to_string(), name.to_string());
        let extracted = {
            let mut map = self.records.lock();
            map.get_mut(&key).map(|rec| {
                let restart_count = self.effective_restart_count(rec);
                (
                    rec.state,
                    rec.runtime,
                    rec.pid,
                    rec.process_tree.clone(),
                    rec.container_name.clone(),
                    rec.compose_project.clone(),
                    rec.compose_container_count,
                    rec.last_active_at,
                    rec.started_at,
                    restart_count,
                    rec.last_error.clone(),
                )
            })
        };
        if let Some((
            state,
            runtime,
            pid,
            process_tree,
            container_name,
            compose_project,
            compose_container_count,
            last_active_at,
            started_at,
            restart_count,
            last_error,
        )) = extracted
        {
            let memory_bytes = if state == LifecycleState::Running {
                match precomputed_memory {
                    Some(map) => map.get(&key).copied().flatten(),
                    None => {
                        self.read_running_memory_bytes(&key, runtime, pid, process_tree.as_deref())
                    }
                }
            } else {
                None
            };
            return ServiceLifecycleSnapshot {
                state,
                managed: def.is_managed(),
                sleep_policy: def.sleep_policy,
                idle_sleep_sec: def.idle_sleep_sec,
                pid,
                container_name,
                compose_project,
                compose_container_count: (state == LifecycleState::Running)
                    .then_some(compose_container_count)
                    .flatten(),
                memory_bytes,
                last_active_at,
                started_at,
                restart_count,
                last_error,
            };
        }
        ServiceLifecycleSnapshot {
            state: default_lifecycle_state(def, has_catalog),
            managed: def.is_managed(),
            sleep_policy: def.sleep_policy,
            idle_sleep_sec: def.idle_sleep_sec,
            ..Default::default()
        }
    }

    /// Builds a lifecycle status snapshot for a managed service.
    pub fn snapshot_for(
        &self,
        scope: &str,
        name: &str,
        def: &UpstreamDef,
        has_catalog: bool,
    ) -> ServiceLifecycleSnapshot {
        self.snapshot_for_with_memory(scope, name, def, has_catalog, None)
    }

    /// Reads current memory bytes for a single running managed service (Docker via Engine API cache).
    fn read_running_memory_bytes(
        &self,
        key: &(String, String),
        runtime: ManagedRuntimeKind,
        pid: Option<u32>,
        process_tree: Option<&ProcessTreeHandle>,
    ) -> Option<u64> {
        if runtime == ManagedRuntimeKind::Docker {
            return self
                .docker_memory_cache
                .get_fresh(key, Instant::now())
                .flatten();
        }
        sample_managed_runtime_memory_bytes(runtime, pid, process_tree)
    }

    /// Collects cached Docker readings and local process tree targets for running managed services.
    pub(crate) fn collect_running_memory_targets(
        &self,
    ) -> (ServiceMemoryMap, Vec<ManagedLocalMemoryTarget>) {
        let now = Instant::now();
        let mut docker_mem = HashMap::new();
        let mut local_targets = Vec::new();
        let map = self.records.lock();
        for ((scope, name), rec) in map.iter() {
            if rec.state != LifecycleState::Running || rec.exited_flag.load(Ordering::Acquire) {
                continue;
            }
            if rec.runtime == ManagedRuntimeKind::Docker {
                let key = (scope.clone(), name.clone());
                let cached = self.docker_memory_cache.get_fresh(&key, now).flatten();
                docker_mem.insert(key, cached);
            } else {
                local_targets.push((
                    scope.clone(),
                    name.clone(),
                    rec.pid,
                    rec.process_tree.clone(),
                ));
            }
        }
        (docker_mem, local_targets)
    }

    /// Lists all currently running managed service entries.
    pub fn list_running_entries(&self) -> Vec<ManagedRunningEntry> {
        let map = self.records.lock();
        let mut out = Vec::new();
        for ((scope, name), rec) in map.iter() {
            if rec.state == LifecycleState::Running && !rec.exited_flag.load(Ordering::Acquire) {
                let started_at = rec.started_at.unwrap_or(0);
                out.push(ManagedRunningEntry {
                    scope: scope.clone(),
                    name: name.clone(),
                    runtime: rec.runtime,
                    transport: rec.transport,
                    share: rec.share,
                    pid: rec.pid,
                    container_name: rec
                        .container_name
                        .clone()
                        .or_else(|| rec.compose_project.clone()),
                    started_at,
                    last_active_at: rec.last_active_at.unwrap_or(started_at),
                });
            }
        }
        out.sort_by(|a, b| (&a.scope, &a.name).cmp(&(&b.scope, &b.name)));
        out
    }

    /// Returns whether the managed service is currently running.
    pub fn is_running(&self, scope: &str, name: &str) -> bool {
        self.records
            .lock()
            .get(&(scope.to_string(), name.to_string()))
            .is_some_and(|r| {
                r.state == LifecycleState::Running && !r.exited_flag.load(Ordering::Acquire)
            })
    }

    /// Returns the recorded lifecycle state for a managed service, if any.
    pub fn current_state(&self, scope: &str, name: &str) -> Option<LifecycleState> {
        self.records
            .lock()
            .get(&(scope.to_string(), name.to_string()))
            .map(|r| r.state)
    }

    /// Updates the last-active timestamp for a managed service.
    pub fn touch(&self, scope: &str, name: &str) {
        let window = *self.restart_reset_window.lock();
        if let Some(rec) = self
            .records
            .lock()
            .get_mut(&(scope.to_string(), name.to_string()))
        {
            rec.last_active_at = Some(Utc::now().timestamp());
            rec.last_active_instant = Some(Instant::now());
            if rec.state == LifecycleState::Running {
                Self::maybe_reset_restarts(rec, window);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use tokio::io::BufReader;

    use super::*;

    #[test]
    fn service_log_ring_buffer_caps_redacts_and_filters() {
        let store = ServiceLogStore::new(5);
        for i in 0..8 {
            let stream = if i % 2 == 0 {
                LogStreamKind::Stdout
            } else {
                LogStreamKind::Stderr
            };
            store.push(
                "global",
                "demo",
                stream,
                &format!("line-{i} Authorization: Bearer sk-test-ring-{i}"),
            );
        }

        let (all, total) = store.query("global", "demo", None, None, 100);
        assert_eq!(total, 5);
        assert_eq!(all.len(), 5);
        assert!(all[0].line.contains("line-3"));
        assert!(all[4].line.contains("line-7"));
        assert!(all.iter().all(|e| !e.line.contains("sk-test-ring-")));
        assert!(all.iter().all(|e| e.line.contains("<REDACTED>")));

        let (stderr_only, _) = store.query(
            "global",
            "demo",
            Some(LogStreamKind::Stderr),
            Some("LINE-5"),
            100,
        );
        assert_eq!(stderr_only.len(), 1);
        assert!(stderr_only[0].line.contains("line-5"));

        store.clear("global", "demo");
        let (after_clear, total_after) = store.query("global", "demo", None, None, 100);
        assert_eq!(total_after, 0);
        assert!(after_clear.is_empty());
    }

    #[tokio::test]
    async fn bounded_log_reader_truncates_1mib_and_concurrent_seq_strictly_increases() {
        // Feed a 1 MiB newline-less byte stream followed by a normal log line
        let mut payload = vec![b'A'; 1024 * 1024 + 128];
        payload.push(b'\n');
        payload.extend_from_slice(b"second-normal-line\n");

        let mut reader = BufReader::new(std::io::Cursor::new(payload));
        let mut buf = Vec::new();
        let truncated = read_bounded_line(&mut reader, &mut buf, MAX_LOG_LINE_BYTES)
            .await
            .unwrap();
        assert_eq!(truncated, Some(true));
        assert_eq!(buf.len(), MAX_LOG_LINE_BYTES);

        let truncated2 = read_bounded_line(&mut reader, &mut buf, MAX_LOG_LINE_BYTES)
            .await
            .unwrap();
        assert_eq!(truncated2, Some(false));
        assert_eq!(String::from_utf8_lossy(&buf), "second-normal-line");

        // Verify ServiceLogStore::push truncates oversized lines and appends [truncated]
        let store = Arc::new(ServiceLogStore::new(2000));
        let giant = "x".repeat(MAX_LOG_LINE_BYTES + 4096);
        store.push("global", "trunc-svc", LogStreamKind::Stdout, &giant);
        let (entries, _) = store.query("global", "trunc-svc", None, None, 10);
        assert_eq!(entries.len(), 1);
        assert!(entries[0].line.ends_with(LOG_TRUNCATED_SUFFIX));
        assert!(entries[0].line.len() <= MAX_LOG_LINE_BYTES + LOG_TRUNCATED_SUFFIX.len());

        // Concurrent stdout/stderr writes across threads maintain strictly monotonic seq numbers
        let mut handles = Vec::new();
        for tid in 0..8usize {
            let st = store.clone();
            handles.push(std::thread::spawn(move || {
                for i in 0..100usize {
                    let stream = if (tid + i).is_multiple_of(2) {
                        LogStreamKind::Stdout
                    } else {
                        LogStreamKind::Stderr
                    };
                    st.push("global", "concurrent-svc", stream, &format!("t{tid}-{i}"));
                }
            }));
        }
        for h in handles {
            h.join().unwrap();
        }
        let (all, total) = store.query("global", "concurrent-svc", None, None, 2000);
        assert_eq!(total, 800);
        assert_eq!(all.len(), 800);
        for pair in all.windows(2) {
            assert!(
                pair[0].seq < pair[1].seq,
                "seq must strictly increase: {} vs {}",
                pair[0].seq,
                pair[1].seq
            );
        }
    }

    /// Verifies reverse log truncation preserves ascending order, accurate totals, and case-insensitive search.
    #[test]
    fn service_log_query_reverse_truncates_and_matches_case_insensitively() {
        let store = ServiceLogStore::new(100);
        for i in 1..=20 {
            let stream = if i % 2 == 0 {
                LogStreamKind::Stderr
            } else {
                LogStreamKind::Stdout
            };
            let line = match i {
                3 => "Warn: disk warm-up".to_string(),
                8 => "WARN: retry connection".to_string(),
                14 => "服务重启 wArN 完成".to_string(),
                18 => "ERROR: 服务重启 timeout".to_string(),
                _ => format!("info line {i}"),
            };
            store.push("global", "svc", stream, &line);
        }

        // Unfiltered truncation returns the last 3 entries in ascending seq order with full buffer total
        let (tail3, total) = store.query("global", "svc", None, None, 3);
        assert_eq!(total, 20);
        let tail_lines: Vec<&str> = tail3.iter().map(|e| e.line.as_str()).collect();
        assert_eq!(
            tail_lines,
            vec!["ERROR: 服务重启 timeout", "info line 19", "info line 20"]
        );
        assert!(tail3.windows(2).all(|w| w[0].seq < w[1].seq));

        // Stream filter + truncation returns the last 2 stderr entries
        let (stderr2, total_err) =
            store.query("global", "svc", Some(LogStreamKind::Stderr), None, 2);
        assert_eq!(total_err, 20);
        let stderr_lines: Vec<&str> = stderr2.iter().map(|e| e.line.as_str()).collect();
        assert_eq!(
            stderr_lines,
            vec!["ERROR: 服务重启 timeout", "info line 20"]
        );

        // ASCII keyword matches case-insensitively and returns the latest 2 entries
        let (warn2, _) = store.query("global", "svc", None, Some("  WARN "), 2);
        let warn_lines: Vec<&str> = warn2.iter().map(|e| e.line.as_str()).collect();
        assert_eq!(
            warn_lines,
            vec!["WARN: retry connection", "服务重启 wArN 完成"]
        );

        // Unicode keyword matches cleanly and oversized limits do not go out of bounds
        let (uni, _) = store.query("global", "svc", None, Some("服务重启"), 10);
        let uni_lines: Vec<&str> = uni.iter().map(|e| e.line.as_str()).collect();
        assert_eq!(
            uni_lines,
            vec!["服务重启 wArN 完成", "ERROR: 服务重启 timeout"]
        );
    }

    #[test]
    fn docker_runtime_never_samples_host_pid_on_any_platform() {
        let current_pid = std::process::id();
        assert!(!can_sample_host_pid_for_runtime(ManagedRuntimeKind::Docker));
        assert_eq!(
            sample_managed_runtime_memory_bytes(
                ManagedRuntimeKind::Docker,
                Some(current_pid),
                None,
            ),
            None
        );
        assert!(can_sample_host_pid_for_runtime(ManagedRuntimeKind::Binary));
        assert!(can_sample_host_pid_for_runtime(ManagedRuntimeKind::Node));
        assert!(can_sample_host_pid_for_runtime(ManagedRuntimeKind::Python));
    }

    #[test]
    fn stop_budget_caps_app_exit_while_preserving_normal_grace() {
        assert_eq!(StopBudget::Normal.effective_grace_sec(0), 1);
        assert_eq!(StopBudget::Normal.effective_grace_sec(30), 30);
        assert_eq!(StopBudget::Normal.effective_grace_sec(999), 120);
        assert_eq!(
            StopBudget::Normal.local_wait_timeout(30),
            Duration::from_secs(35)
        );
        assert_eq!(
            StopBudget::Normal.container_stop_timeout(30),
            Duration::from_secs(40)
        );
        assert_eq!(
            StopBudget::Normal.compose_stop_timeout(30),
            Duration::from_secs(45)
        );

        assert_eq!(StopBudget::AppExit.effective_grace_sec(0), 1);
        assert_eq!(StopBudget::AppExit.effective_grace_sec(2), 2);
        assert_eq!(
            StopBudget::AppExit.effective_grace_sec(30),
            APP_EXIT_MAX_STOP_GRACE_SEC
        );
        assert!(
            StopBudget::AppExit.local_wait_timeout(APP_EXIT_MAX_STOP_GRACE_SEC)
                <= APP_EXIT_STOP_TIMEOUT_CAP
        );
        assert!(
            StopBudget::AppExit.container_stop_timeout(APP_EXIT_MAX_STOP_GRACE_SEC)
                <= APP_EXIT_STOP_TIMEOUT_CAP
        );
        assert!(
            StopBudget::AppExit.compose_stop_timeout(APP_EXIT_MAX_STOP_GRACE_SEC)
                <= APP_EXIT_STOP_TIMEOUT_CAP
        );
    }

    #[tokio::test]
    async fn stop_all_async_caps_grace_and_stops_handles_concurrently_while_sleep_preserves_full_grace()
     {
        let dir = tempfile::tempdir().unwrap();
        let paths = DataPaths::from_root(dir.path().to_path_buf());
        let logs = Arc::new(ServiceLogStore::new(50));
        let mgr = ManagedRuntimeManager::new(paths, logs, CancellationToken::new());

        // Daily sleep_service preserves full configured stop_grace_sec
        let (sleep_tx, sleep_rx) = oneshot::channel::<(u64, oneshot::Sender<()>)>();
        {
            let mut records = mgr.records.lock();
            records.insert(
                ("global".into(), "daily-sleep".into()),
                ManagedRuntimeRecord {
                    state: LifecycleState::Running,
                    stop_handle: Some(ManagedStopHandle::LocalProcess {
                        stop_tx: sleep_tx,
                        stop_grace_sec: 30,
                    }),
                    ..Default::default()
                },
            );
        }
        let sleep_observer = tokio::spawn(async move {
            let (grace, done_tx) = sleep_rx.await.unwrap();
            let _ = done_tx.send(());
            grace
        });
        assert!(mgr.sleep_service("global", "daily-sleep", false).await);
        assert_eq!(sleep_observer.await.unwrap(), 30);

        // App-exit stop_all_async caps stop_grace_sec and runs stops concurrently
        let (tx1, rx1) = oneshot::channel::<(u64, oneshot::Sender<()>)>();
        let (tx2, rx2) = oneshot::channel::<(u64, oneshot::Sender<()>)>();
        {
            let mut records = mgr.records.lock();
            for (name, tx) in [("svc-a", tx1), ("svc-b", tx2)] {
                records.insert(
                    ("global".into(), name.into()),
                    ManagedRuntimeRecord {
                        state: LifecycleState::Running,
                        stop_handle: Some(ManagedStopHandle::LocalProcess {
                            stop_tx: tx,
                            stop_grace_sec: 30,
                        }),
                        ..Default::default()
                    },
                );
            }
        }
        let h1 = tokio::spawn(async move {
            let (grace, done_tx) = rx1.await.unwrap();
            tokio::time::sleep(Duration::from_millis(120)).await;
            let _ = done_tx.send(());
            grace
        });
        let h2 = tokio::spawn(async move {
            let (grace, done_tx) = rx2.await.unwrap();
            tokio::time::sleep(Duration::from_millis(120)).await;
            let _ = done_tx.send(());
            grace
        });
        let t0 = Instant::now();
        mgr.stop_all_async().await;
        let elapsed = t0.elapsed();
        assert_eq!(h1.await.unwrap(), APP_EXIT_MAX_STOP_GRACE_SEC);
        assert_eq!(h2.await.unwrap(), APP_EXIT_MAX_STOP_GRACE_SEC);
        assert!(
            elapsed < Duration::from_millis(220),
            "expected concurrent stop_all_async, took {elapsed:?}"
        );
    }
}
