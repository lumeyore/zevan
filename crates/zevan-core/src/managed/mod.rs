//! 上游生命周期托管引擎、四路命令装配预检与服务运行日志环形缓冲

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

/// 统一服务生命周期状态机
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
    /// 返回对外状态文本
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

/// 服务级生命周期状态快照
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

/// 判断指定托管运行时是否允许直接采样宿主机 PID 内存（Docker 仅走 Engine API）
pub(crate) fn can_sample_host_pid_for_runtime(runtime: ManagedRuntimeKind) -> bool {
    runtime != ManagedRuntimeKind::Docker
}

/// 按托管运行时边界采集进程树内存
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

/// 计算未登记运行记录时的默认生命周期状态
fn default_lifecycle_state(def: &UpstreamDef, has_catalog: bool) -> LifecycleState {
    if !def.enabled {
        LifecycleState::Stopped
    } else if def.is_managed() && has_catalog && def.sleep_policy == SleepPolicy::OnDemand {
        LifecycleState::Sleeping
    } else {
        LifecycleState::Stopped
    }
}

/// 托管状态变更通知回调类型
pub(crate) type LifecycleStatusCallback = Arc<dyn Fn(&str, &str, LifecycleState) + Send + Sync>;

/// 最新配置快照读取回调类型
pub(crate) type ConfigSnapshotProvider = Arc<dyn Fn() -> Arc<ConfigSnapshot> + Send + Sync>;

/// 当前运行中的托管实例摘要（用于运行中实例页签展示）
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

/// 托管进程或容器停止控制句柄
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

/// 单个受托管服务的运行状态记录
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

/// 托管实例启动阶段传递上下文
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

/// 托管实例异常退出回调上下文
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

/// 单服务并发唤醒单飞锁映射表
pub(super) type FlightLockMap = HashMap<(String, String), Arc<AsyncMutex<()>>>;

/// 单服务启动/退避取消令牌映射表
pub(super) type StartCancelMap = HashMap<(String, String), (u64, CancellationToken)>;

/// 单服务取消令牌清理守卫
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

/// 受托管 HTTP/SSE 进程与容器统一生命周期管理器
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
    /// 创建托管生命周期管理器
    pub fn new(
        paths: DataPaths,
        logs: Arc<ServiceLogStore>,
        shutdown_ct: CancellationToken,
    ) -> Self {
        Self::new_with_docker_client(paths, logs, shutdown_ct, DockerClient::default_local())
    }

    /// 使用自定义 Docker Engine 客户端创建托管生命周期管理器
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

    /// 绑定状态变更广播回调
    pub fn set_status_callback(&self, cb: LifecycleStatusCallback) {
        *self.status_cb.lock() = Some(cb);
    }

    /// 绑定最新配置快照读取回调，供自动重启退避复检使用
    pub fn set_snapshot_provider(&self, provider: ConfigSnapshotProvider) {
        *self.snapshot_provider.lock() = Some(provider);
    }

    /// 设置稳定运行后重置自动重启计数的时间窗口
    pub fn set_restart_reset_window(&self, window: Duration) {
        *self.restart_reset_window.lock() = window;
    }

    /// 返回关联的服务日志存储引用
    pub fn log_store(&self) -> &Arc<ServiceLogStore> {
        &self.logs
    }

    /// 仅读取托管服务生命周期状态而不触发内存采样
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

    /// 读取指定托管服务的运行状态快照（支持复用预采样内存映射避免重复系统调用）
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

    /// 读取指定托管服务的运行状态快照
    pub fn snapshot_for(
        &self,
        scope: &str,
        name: &str,
        def: &UpstreamDef,
        has_catalog: bool,
    ) -> ServiceLifecycleSnapshot {
        self.snapshot_for_with_memory(scope, name, def, has_catalog, None)
    }

    /// 读取单个运行中托管服务的当前内存字节数（Docker 仅走 Engine API 缓存）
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

    /// 收集当前运行中托管服务的 Docker 缓存读数与本地进程树采样目标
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

    /// 列出所有当前处于运行态的托管服务实例信息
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

    /// 判断托管服务是否处于运行态
    pub fn is_running(&self, scope: &str, name: &str) -> bool {
        self.records
            .lock()
            .get(&(scope.to_string(), name.to_string()))
            .is_some_and(|r| {
                r.state == LifecycleState::Running && !r.exited_flag.load(Ordering::Acquire)
            })
    }

    /// 读取托管服务记录状态枚举
    pub fn current_state(&self, scope: &str, name: &str) -> Option<LifecycleState> {
        self.records
            .lock()
            .get(&(scope.to_string(), name.to_string()))
            .map(|r| r.state)
    }

    /// 刷新服务最近活跃时间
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
    fn docker_runtime_never_samples_host_pid_on_non_linux() {
        let current_pid = std::process::id();
        #[cfg(not(target_os = "linux"))]
        {
            assert!(!can_sample_host_pid_for_runtime(ManagedRuntimeKind::Docker));
            assert_eq!(
                sample_managed_runtime_memory_bytes(
                    ManagedRuntimeKind::Docker,
                    Some(current_pid),
                    None,
                ),
                None
            );
        }
        #[cfg(target_os = "linux")]
        {
            assert!(can_sample_host_pid_for_runtime(ManagedRuntimeKind::Docker));
            assert!(
                sample_managed_runtime_memory_bytes(
                    ManagedRuntimeKind::Docker,
                    Some(current_pid),
                    None,
                )
                .is_some()
            );
        }
        assert!(can_sample_host_pid_for_runtime(ManagedRuntimeKind::Binary));
        assert!(can_sample_host_pid_for_runtime(ManagedRuntimeKind::Node));
        assert!(can_sample_host_pid_for_runtime(ManagedRuntimeKind::Python));
    }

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
        // P0-06 灌入 1 MiB 无换行字节流后再跟一行正常日志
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

        // 验证 ServiceLogStore::push 截断并附加 [truncated]
        let store = Arc::new(ServiceLogStore::new(2000));
        let giant = "x".repeat(MAX_LOG_LINE_BYTES + 4096);
        store.push("global", "trunc-svc", LogStreamKind::Stdout, &giant);
        let (entries, _) = store.query("global", "trunc-svc", None, None, 10);
        assert_eq!(entries.len(), 1);
        assert!(entries[0].line.ends_with(LOG_TRUNCATED_SUFFIX));
        assert!(entries[0].line.len() <= MAX_LOG_LINE_BYTES + LOG_TRUNCATED_SUFFIX.len());

        // 多线程并发写 stdout/stderr 验证 seq 严格单调递增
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

    /// 校验 P-05 逆序日志截断保持时间升序、总数准确及 ASCII/Unicode 大小写不敏感筛选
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

        // 无筛选截断仅取最后 3 条且按 seq 升序输出，total 保持全量缓冲长度
        let (tail3, total) = store.query("global", "svc", None, None, 3);
        assert_eq!(total, 20);
        let tail_lines: Vec<&str> = tail3.iter().map(|e| e.line.as_str()).collect();
        assert_eq!(
            tail_lines,
            vec!["ERROR: 服务重启 timeout", "info line 19", "info line 20"]
        );
        assert!(tail3.windows(2).all(|w| w[0].seq < w[1].seq));

        // 通道过滤 + 截断取最后 2 条 stderr
        let (stderr2, total_err) =
            store.query("global", "svc", Some(LogStreamKind::Stderr), None, 2);
        assert_eq!(total_err, 20);
        let stderr_lines: Vec<&str> = stderr2.iter().map(|e| e.line.as_str()).collect();
        assert_eq!(
            stderr_lines,
            vec!["ERROR: 服务重启 timeout", "info line 20"]
        );

        // ASCII 关键词大小写不敏感匹配并截取最近 2 条
        let (warn2, _) = store.query("global", "svc", None, Some("  WARN "), 2);
        let warn_lines: Vec<&str> = warn2.iter().map(|e| e.line.as_str()).collect();
        assert_eq!(
            warn_lines,
            vec!["WARN: retry connection", "服务重启 wArN 完成"]
        );

        // Unicode 关键词匹配与超限 limit 不越界
        let (uni, _) = store.query("global", "svc", None, Some("服务重启"), 10);
        let uni_lines: Vec<&str> = uni.iter().map(|e| e.line.as_str()).collect();
        assert_eq!(
            uni_lines,
            vec!["服务重启 wArN 完成", "ERROR: 服务重启 timeout"]
        );
    }

    #[test]
    fn docker_runtime_never_samples_host_pid_on_any_platform() {
        assert!(!can_sample_host_pid_for_runtime(ManagedRuntimeKind::Docker));
        assert!(can_sample_host_pid_for_runtime(ManagedRuntimeKind::Binary));
        assert!(can_sample_host_pid_for_runtime(ManagedRuntimeKind::Node));
        assert!(can_sample_host_pid_for_runtime(ManagedRuntimeKind::Python));
    }
}
