//! 网关全局共享状态、在线会话、热更新与后台巡检

use std::{
    collections::{HashMap, HashSet},
    sync::{
        Arc,
        atomic::{AtomicBool, AtomicU16, AtomicU64, Ordering},
    },
    time::{Duration, Instant},
};

use chrono::Utc;
use notify::{Event, RecommendedWatcher, RecursiveMode, Watcher};
use parking_lot::{Mutex, RwLock};
use rmcp::{
    Peer, RoleServer,
    service::SubscriptionSink,
    transport::streamable_http_server::session::{
        SessionId, SessionManager, local::LocalSessionManager,
    },
};
use serde::{Deserialize, Serialize};
use tokio::sync::{Mutex as AsyncMutex, Notify, broadcast, mpsc};
use tokio_util::sync::CancellationToken;

use crate::{
    config::{ConfigSnapshot, DataPaths, UpstreamDef, catalog_scope_key},
    error::{ZevanError, ZevanResult},
    naming::{
        SessionView, SessionViewBuilderCache, build_session_view_for_mode, is_visible_to_agent,
    },
    store::{CatalogEntry, ZevanStore},
    upstream::{
        ProbeExecution, ProbeOptions, SharedUpstreamPool, UpstreamChangedEvent,
        resolve_upstream_status,
    },
};

const STREAM_DISCONNECT_GRACE: Duration = Duration::from_secs(15);
const INLINE_SESSION_IDLE: Duration = Duration::from_secs(5 * 60);
const RECENT_ACTIVITY_RETENTION_SECS: i64 = 15 * 60;
const GATEWAY_EVENT_CAPACITY: usize = 256;
const STARTUP_PROBE_CONCURRENCY: usize = 5;

/// 离线远程上游默认退避间隔秒数，按 `30s -> 60s -> 120s` 封顶
pub const DEFAULT_OFFLINE_RECHECK_INTERVALS_SEC: [u64; 3] = [30, 60, 120];

/// 离线 HTTP/SSE 上游后台复检退避参数
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OfflineRecheckBackoff {
    /// 退避间隔序列，超长后封顶于末尾项
    pub intervals: Vec<Duration>,
    /// 单次复检探测超时上限，默认 `5s`
    pub probe_timeout_cap: Duration,
}

impl Default for OfflineRecheckBackoff {
    fn default() -> Self {
        Self {
            intervals: DEFAULT_OFFLINE_RECHECK_INTERVALS_SEC
                .into_iter()
                .map(Duration::from_secs)
                .collect(),
            probe_timeout_cap: Duration::from_secs(crate::DEFAULT_STARTUP_PROBE_TIMEOUT_SEC),
        }
    }
}

impl OfflineRecheckBackoff {
    /// 按给定间隔序列与默认 5s 超时构造退避策略
    pub fn with_intervals<I>(intervals: I) -> Self
    where
        I: IntoIterator<Item = Duration>,
    {
        Self {
            intervals: intervals.into_iter().collect(),
            probe_timeout_cap: Duration::from_secs(crate::DEFAULT_STARTUP_PROBE_TIMEOUT_SEC),
        }
    }

    /// 计算 `step` 步退避时长，从 0 起算，空序列取 30s
    pub fn interval_for_step(&self, step: usize) -> Duration {
        let raw = match self.intervals.len() {
            0 => Duration::from_secs(DEFAULT_OFFLINE_RECHECK_INTERVALS_SEC[0]),
            len => self.intervals[step.min(len - 1)],
        };
        raw.max(Duration::from_millis(5))
    }

    /// 空闲巡检周期，上限 1s，短间隔下匹配首档间隔
    pub(crate) fn idle_poll_interval(&self) -> Duration {
        self.interval_for_step(0).min(Duration::from_secs(1))
    }
}

/// 手动一键重检离线服务的汇总结果
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RecheckOfflineStats {
    pub checked: usize,
    pub recovered: usize,
    pub still_failed: usize,
}

/// 网关实时路由事件，经 `GET /api/v1/events` SSE 广播
#[derive(Debug, Clone, Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum GatewayEvent {
    #[serde(rename_all = "camelCase")]
    SessionConnected {
        session_id: String,
        client_id: String,
        client_name: String,
        token_id: Option<String>,
        project_id: Option<String>,
        ts: i64,
    },
    #[serde(rename_all = "camelCase")]
    SessionDisconnected {
        session_id: String,
        client_id: String,
        client_name: String,
        token_id: Option<String>,
        project_id: Option<String>,
        reason: String,
        ts: i64,
    },
    #[serde(rename_all = "camelCase")]
    CallStarted {
        call_id: String,
        client_id: String,
        client_name: String,
        token_id: Option<String>,
        server_id: String,
        tool_name: String,
        project_id: Option<String>,
        ts: i64,
    },
    #[serde(rename_all = "camelCase")]
    CallFinished {
        call_id: String,
        client_id: String,
        client_name: String,
        server_id: String,
        tool_name: String,
        ok: bool,
        duration_ms: i64,
        ts: i64,
    },
    #[serde(rename_all = "camelCase")]
    CallBlocked {
        client_id: String,
        client_name: String,
        token_id: Option<String>,
        server_id: Option<String>,
        tool_name: String,
        reason: String,
        ts: i64,
    },
    #[serde(rename_all = "camelCase")]
    UpstreamStatusChanged {
        scope: String,
        name: String,
        status: String,
        ts: i64,
    },
}

impl GatewayEvent {
    pub fn event_name(&self) -> &'static str {
        match self {
            Self::SessionConnected { .. } => "session_connected",
            Self::SessionDisconnected { .. } => "session_disconnected",
            Self::CallStarted { .. } => "call_started",
            Self::CallFinished { .. } => "call_finished",
            Self::CallBlocked { .. } => "call_blocked",
            Self::UpstreamStatusChanged { .. } => "upstream_status_changed",
        }
    }
}

/// 解析客户端规范标识，优先非 `default` 令牌名
pub fn canonical_client_identity<'a>(token_name: Option<&'a str>, agent: &'a str) -> &'a str {
    if let Some(t) = token_name
        .map(str::trim)
        .filter(|s| !s.is_empty() && !s.eq_ignore_ascii_case("default"))
    {
        return t;
    }
    agent
}

/// 按客户端名与项目维度生成稳定客户端标识
pub fn build_client_id(name: &str, project: Option<&str>) -> String {
    let base = name.trim().to_ascii_lowercase();
    let base = if base.is_empty() {
        "default".to_string()
    } else {
        base
    };
    match project.map(str::trim).filter(|p| !p.is_empty()) {
        Some(pid) => format!("{base}@{pid}"),
        None => base,
    }
}

pub struct ActiveSession {
    pub id: String,
    pub project: Option<String>,
    /// 是否为默认 `/gateway` 自动项目路由会话
    pub auto_mode: bool,
    pub agent: String,
    pub token_name: Option<String>,
    pub client_kind: Option<String>,
    pub client_name: String,
    pub client_version: String,
    pub started_at: i64,
    pub last_active_ts: i64,
    pub last_active_instant: Instant,
    pub has_opened_stream: bool,
    pub active_streams: usize,
    pub stream_disconnected_at: Option<Instant>,
    pub is_inline_stateless: bool,
    pub peer: Option<Peer<RoleServer>>,
    pub subscription_sink: Option<SubscriptionSink>,
    pub view: Arc<SessionView>,
    /// 最近一次写入会话视图的因果代数序号
    pub view_epoch: u64,
}

/// 自动路由切项后的通知句柄集合
#[derive(Default)]
pub struct AutoSessionNotifyHandles {
    pub peers: Vec<Peer<RoleServer>>,
    pub subscription_sinks: Vec<SubscriptionSink>,
}

/// 自动项目路由切项调用上下文
pub struct AutoProjectSwitchParams<'a> {
    pub session_id: &'a str,
    pub agent: &'a str,
    pub token_name: Option<&'a str>,
    pub client_kind: Option<&'a str>,
    pub target_project: Option<String>,
    pub new_view: Arc<SessionView>,
}

impl ActiveSession {
    /// 获取客户端规范名称
    fn canonical_name(&self) -> &str {
        canonical_client_identity(self.token_name.as_deref(), &self.agent)
    }

    /// 生成客户端稳定标识
    fn client_id(&self) -> String {
        build_client_id(self.canonical_name(), self.project.as_deref())
    }

    /// 生成不含项目后缀的基础客户端标识
    fn base_client_id(&self) -> String {
        build_client_id(self.canonical_name(), None)
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ActiveSessionDto {
    pub id: String,
    pub project: Option<String>,
    pub auto_mode: bool,
    pub agent: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub token_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub client_kind: Option<String>,
    pub client_name: String,
    pub client_version: String,
    pub started_at: i64,
    pub last_active_ts: i64,
    pub has_opened_stream: bool,
    pub active_streams: usize,
    pub visible_tools: usize,
    pub owned_instances: Vec<String>,
}

#[derive(Debug, Clone)]
pub struct GatewayStreamRecord {
    pub id: String,
    pub client_id: String,
    pub project: Option<String>,
    /// 是否为默认 `/gateway` 自动项目路由长流
    pub auto_mode: bool,
    /// 请求携带 `Mcp-Session-Id` 时记录关联会话 ID
    pub session_id: Option<String>,
    pub agent: String,
    pub token_name: Option<String>,
    pub client_kind: Option<String>,
    pub started_at: i64,
    pub last_active_ts: i64,
}

impl GatewayStreamRecord {
    /// 生成不含项目后缀的基础客户端标识
    fn base_client_id(&self) -> String {
        let canonical = canonical_client_identity(self.token_name.as_deref(), &self.agent);
        build_client_id(canonical, None)
    }
}

#[derive(Debug, Clone)]
pub struct GatewayActivityRecord {
    pub client_id: String,
    pub project: Option<String>,
    pub agent: String,
    pub token_name: Option<String>,
    pub client_kind: Option<String>,
    pub last_seen_at: i64,
}

type ScopedUpstreamKey = (String, String);
type AutoProbeLockMap = HashMap<ScopedUpstreamKey, Arc<AsyncMutex<()>>>;
type AutoProbeTokenMap = HashMap<ScopedUpstreamKey, (u64, CancellationToken)>;

/// 推送工具列表变更通知
pub(crate) fn notify_tool_list_changed(peers: Vec<Peer<RoleServer>>, sinks: Vec<SubscriptionSink>) {
    for peer in peers {
        tokio::spawn(async move {
            let _ = peer.notify_tool_list_changed().await;
        });
    }
    for sink in sinks {
        tokio::spawn(async move {
            let _ = sink.notify_tool_list_changed().await;
        });
    }
}

/// 单个离线或待检测远程上游的退避调度记录
#[derive(Debug, Clone)]
pub(crate) struct BackoffScheduleEntry {
    pub step: usize,
    pub next_due: Instant,
    pub in_flight: Option<(u64, CancellationToken)>,
    pub catalog_fp: String,
}

/// 远程探测目标快照
#[derive(Debug, Clone)]
struct RemoteProbeTarget {
    // 定义作用域
    scope: String,
    // 上游名称
    name: String,
    // 上游定义
    def: UpstreamDef,
    // 所属项目ID
    project_id: Option<String>,
    // 项目根目录
    project_root: Option<String>,
    // 目录连接指纹
    catalog_fp: String,
    // 探测前状态文本
    prev_status: String,
}

/// 远程探测执行结果
enum RemoteProbeOutcome {
    // 探测已取消
    Cancelled,
    // 配置已变化
    StaleConfig(bool),
    // 已有更新态覆盖
    Superseded(bool),
    // 结果已写回状态
    Applied {
        // 探测成功标记
        ok: bool,
        // 最新状态文本
        next_status: String,
    },
}

/// 自动探测令牌清理守卫
struct AutoProbeTokenGuard {
    // 网关共享状态
    state: Arc<GatewayState>,
    // 上游作用域键
    key: ScopedUpstreamKey,
    // 探测递增序号
    token_id: u64,
}

impl Drop for AutoProbeTokenGuard {
    fn drop(&mut self) {
        self.state
            .cleanup_auto_probe_token(&self.key, self.token_id);
    }
}

/// 离线或待检测 HTTP/SSE 上游退避状态跟踪器
/// 维护 `(scope, name)` 退避步数、复检时间与在途代数令牌
#[derive(Debug)]
pub(crate) struct OfflineRecheckTracker {
    backoff: OfflineRecheckBackoff,
    entries: HashMap<ScopedUpstreamKey, BackoffScheduleEntry>,
    next_gen: u64,
}

impl OfflineRecheckTracker {
    pub(crate) fn new(backoff: OfflineRecheckBackoff) -> Self {
        Self {
            backoff,
            entries: HashMap::new(),
            next_gen: 0,
        }
    }

    pub(crate) fn set_backoff(&mut self, backoff: OfflineRecheckBackoff) {
        self.backoff = backoff;
    }

    pub(crate) fn backoff(&self) -> &OfflineRecheckBackoff {
        &self.backoff
    }

    #[cfg(test)]
    pub(crate) fn entry_step(&self, scope: &str, name: &str) -> Option<usize> {
        self.entries
            .get(&(scope.to_string(), name.to_string()))
            .map(|e| e.step)
    }

    /// 同步离线远程上游，返回到期任务与唤醒时间
    pub(crate) fn sync_and_collect_due(
        &mut self,
        active_offline: &HashMap<ScopedUpstreamKey, String>,
        parent_ct: &CancellationToken,
        now: Instant,
    ) -> (
        Vec<(ScopedUpstreamKey, u64, CancellationToken)>,
        Option<Instant>,
    ) {
        // 移除已恢复、停用或删除的上游并取消在途复检
        self.entries.retain(|key, entry| {
            let keep = active_offline.contains_key(key);
            if !keep && let Some((_, ref ct)) = entry.in_flight {
                ct.cancel();
            }
            keep
        });

        let first_wait = self.backoff.interval_for_step(0);
        let mut due = Vec::new();

        for (key, catalog_fp) in active_offline {
            let replace_entry = match self.entries.get(key) {
                None => true,
                Some(existing) => existing.catalog_fp != *catalog_fp,
            };
            if replace_entry {
                if let Some(prev) = self.entries.remove(key)
                    && let Some((_, ct)) = prev.in_flight
                {
                    ct.cancel();
                }
                self.entries.insert(
                    key.clone(),
                    BackoffScheduleEntry {
                        step: 0,
                        next_due: now + first_wait,
                        in_flight: None,
                        catalog_fp: catalog_fp.clone(),
                    },
                );
            }

            if let Some(entry) = self.entries.get_mut(key)
                && entry.in_flight.is_none()
                && now >= entry.next_due
            {
                self.next_gen = self.next_gen.saturating_add(1);
                let epoch = self.next_gen;
                let task_ct = parent_ct.child_token();
                entry.in_flight = Some((epoch, task_ct.clone()));
                due.push((key.clone(), epoch, task_ct));
            }
        }

        let earliest_due = self
            .entries
            .values()
            .filter(|e| e.in_flight.is_none())
            .map(|e| e.next_due)
            .min();

        (due, earliest_due)
    }

    /// 探通恢复后清除退避记录，下次从第 0 档起步
    pub(crate) fn on_recheck_recovered(&mut self, key: &ScopedUpstreamKey) {
        if let Some(prev) = self.entries.remove(key)
            && let Some((_, ct)) = prev.in_flight
        {
            ct.cancel();
        }
    }

    /// 复检失败且在途代数匹配时推进退避步数
    pub(crate) fn on_recheck_still_failed(
        &mut self,
        key: &ScopedUpstreamKey,
        epoch: u64,
        now: Instant,
    ) {
        let Some(entry) = self.entries.get_mut(key) else {
            return;
        };
        if entry.in_flight.as_ref().map(|(g, _)| *g) != Some(epoch) {
            return;
        }
        entry.in_flight = None;
        entry.step = entry.step.saturating_add(1);
        entry.next_due = now + self.backoff.interval_for_step(entry.step);
    }

    /// 跳过写回时释放 `in_flight` 标记，不递增退避步数
    pub(crate) fn on_recheck_skipped(&mut self, key: &ScopedUpstreamKey, epoch: u64, now: Instant) {
        let Some(entry) = self.entries.get_mut(key) else {
            return;
        };
        if entry.in_flight.as_ref().map(|(g, _)| *g) != Some(epoch) {
            return;
        }
        entry.in_flight = None;
        let retry_floor = now + self.backoff.interval_for_step(entry.step);
        if entry.next_due < retry_floor {
            entry.next_due = retry_floor;
        }
    }

    /// 重置指定上游退避步数并取消旧在途复检
    /// 仍离线则归零重计，否则直接移除
    pub(crate) fn reset_key(
        &mut self,
        scope: &str,
        name: &str,
        current_offline_fp: Option<String>,
        now: Instant,
    ) {
        let key = (scope.to_string(), name.to_string());
        if let Some(prev) = self.entries.remove(&key)
            && let Some((_, ct)) = prev.in_flight
        {
            ct.cancel();
        }
        if let Some(catalog_fp) = current_offline_fp {
            let next_due = now + self.backoff.interval_for_step(0);
            self.entries.insert(
                key,
                BackoffScheduleEntry {
                    step: 0,
                    next_due,
                    in_flight: None,
                    catalog_fp,
                },
            );
        }
    }

    /// 项目改名时清理旧退避记录并取消在途复检
    pub(crate) fn remove_scope(&mut self, target_scope: &str) {
        self.entries.retain(|(scope, _), entry| {
            if scope == target_scope {
                if let Some((_, ref ct)) = entry.in_flight {
                    ct.cancel();
                }
                false
            } else {
                true
            }
        });
    }
}

pub struct GatewayState {
    pub paths: DataPaths,
    pub desktop_executable: Option<std::path::PathBuf>,
    pub store: Arc<ZevanStore>,
    pub snapshot: RwLock<Arc<ConfigSnapshot>>,
    pub sessions: RwLock<HashMap<String, ActiveSession>>,
    pub gateway_streams: RwLock<HashMap<String, GatewayStreamRecord>>,
    pub recent_gateway_activity: RwLock<HashMap<String, GatewayActivityRecord>>,
    pub upstream_pool: Arc<SharedUpstreamPool>,
    pub local_session_mgr: Arc<LocalSessionManager>,
    pub event_tx: broadcast::Sender<GatewayEvent>,
    pub shutdown_ct: CancellationToken,
    bound_port: AtomicU16,
    project_activation_probe_enabled: AtomicBool,
    auto_probe_locks: Mutex<AutoProbeLockMap>,
    auto_probe_tokens: Mutex<AutoProbeTokenMap>,
    auto_probe_seq: AtomicU64,
    view_epoch: AtomicU64,
    #[cfg(test)]
    view_recompute_count: AtomicU64,
    // 远程探测并发信号量
    remote_probe_sem: Arc<tokio::sync::Semaphore>,
    offline_recheck_tracker: Mutex<OfflineRecheckTracker>,
    offline_recheck_notify: Notify,
}

impl GatewayState {
    pub fn initialize(paths: DataPaths) -> ZevanResult<Arc<Self>> {
        Self::initialize_with_executable(paths, None)
    }

    pub fn initialize_with_executable(
        paths: DataPaths,
        desktop_executable: Option<std::path::PathBuf>,
    ) -> ZevanResult<Arc<Self>> {
        let initial_snapshot = ConfigSnapshot::load_or_init(&paths)?;
        Self::initialize_with_snapshot(paths, initial_snapshot, desktop_executable)
    }

    /// 使用已加载的配置快照初始化网关状态与后台监听
    pub(crate) fn initialize_with_snapshot(
        paths: DataPaths,
        initial_snapshot: ConfigSnapshot,
        desktop_executable: Option<std::path::PathBuf>,
    ) -> ZevanResult<Arc<Self>> {
        let store = Arc::new(ZevanStore::open(&paths.db_file)?);
        let _ = store.close_dangling_sessions();

        let (changed_tx, mut changed_rx) = mpsc::unbounded_channel::<UpstreamChangedEvent>();
        let upstream_pool = Arc::new(SharedUpstreamPool::new(
            paths.clone(),
            store.clone(),
            changed_tx,
        ));

        let (event_tx, _) = broadcast::channel::<GatewayEvent>(GATEWAY_EVENT_CAPACITY);

        let state = Arc::new(Self {
            paths,
            desktop_executable,
            store,
            snapshot: RwLock::new(Arc::new(initial_snapshot)),
            sessions: RwLock::new(HashMap::new()),
            gateway_streams: RwLock::new(HashMap::new()),
            recent_gateway_activity: RwLock::new(HashMap::new()),
            upstream_pool,
            local_session_mgr: Arc::new(LocalSessionManager::default()),
            event_tx,
            shutdown_ct: CancellationToken::new(),
            bound_port: AtomicU16::new(0),
            project_activation_probe_enabled: AtomicBool::new(true),
            auto_probe_locks: Mutex::new(HashMap::new()),
            auto_probe_tokens: Mutex::new(HashMap::new()),
            auto_probe_seq: AtomicU64::new(0),
            view_epoch: AtomicU64::new(0),
            #[cfg(test)]
            view_recompute_count: AtomicU64::new(0),
            remote_probe_sem: Arc::new(tokio::sync::Semaphore::new(STARTUP_PROBE_CONCURRENCY)),
            offline_recheck_tracker: Mutex::new(OfflineRecheckTracker::new(
                OfflineRecheckBackoff::default(),
            )),
            offline_recheck_notify: Notify::new(),
        });

        // 监听上游目录变更事件并重算视图
        let state_for_events = state.clone();
        let events_ct = state.shutdown_ct.clone();
        tokio::spawn(async move {
            loop {
                tokio::select! {
                    _ = events_ct.cancelled() => break,
                    maybe_ev = changed_rx.recv() => match maybe_ev {
                        Some(_) => {
                            // 合并队列中突发变更通知
                            while changed_rx.try_recv().is_ok() {}
                        }
                        None => break,
                    },
                }
                state_for_events.recompute_all_session_views().await;
            }
        });

        Ok(state)
    }

    /// 记录网关实际绑定的监听端口
    pub fn set_bound_port(&self, port: u16) {
        self.bound_port.store(port, Ordering::Relaxed);
    }

    /// 设置项目激活探测开关
    pub fn set_project_activation_probe_enabled(&self, enabled: bool) {
        self.project_activation_probe_enabled
            .store(enabled, Ordering::Relaxed);
    }

    /// 唤醒离线复检调度循环
    pub fn notify_offline_recheck(&self) {
        self.offline_recheck_notify.notify_one();
    }

    /// 返回生效监听端口，优先绑定端口次选配置端口
    pub fn effective_listen_port(&self, snap: &ConfigSnapshot) -> u16 {
        let bound = self.bound_port.load(Ordering::Relaxed);
        if bound != 0 {
            bound
        } else {
            crate::mcp_server::parse_listen_port(&snap.config.data.listen)
        }
    }

    /// 返回运行期实际生效的统一 MCP 入口基础地址
    pub fn effective_mcp_base_url(&self, snap: &ConfigSnapshot) -> String {
        let port = self.effective_listen_port(snap);
        if port != 0 {
            format!("http://127.0.0.1:{port}/gateway")
        } else {
            format!("http://{}/gateway", snap.config.data.listen.trim())
        }
    }

    /// 递增并返回会话视图因果代数序号
    fn next_view_epoch(&self) -> u64 {
        self.view_epoch.fetch_add(1, Ordering::AcqRel) + 1
    }

    /// 返回测试期内全量会话视图重算累计次数
    #[cfg(test)]
    pub fn view_recompute_count(&self) -> u64 {
        self.view_recompute_count.load(Ordering::Relaxed)
    }

    pub fn current_snapshot(&self) -> Arc<ConfigSnapshot> {
        self.snapshot.read().clone()
    }

    /// 计算单个上游当前展示状态
    pub(crate) fn compute_upstream_status(
        &self,
        scope: &str,
        name: &str,
        enabled: bool,
        catalog_fp: &str,
    ) -> String {
        let catalog_scope = catalog_scope_key(scope);
        let has_catalog = self
            .store
            .get_catalog(name, catalog_scope, catalog_fp)
            .ok()
            .flatten()
            .is_some();
        let running_count = usize::from(self.upstream_pool.has_running_instance(scope, name));
        let liveness = self.upstream_pool.get_liveness(scope, name);
        resolve_upstream_status(enabled, running_count, liveness.as_ref(), has_catalog).to_string()
    }

    /// 广播上游展示状态变更事件
    pub(crate) fn emit_upstream_status_changed(
        &self,
        scope: &str,
        name: &str,
        enabled: bool,
        catalog_fp: &str,
    ) {
        let status = self.compute_upstream_status(scope, name, enabled, catalog_fp);
        self.emit_event(GatewayEvent::UpstreamStatusChanged {
            scope: scope.to_string(),
            name: name.to_string(),
            status,
            ts: Utc::now().timestamp_millis(),
        });
    }

    /// 汇总全局与各项目已启用上游的就绪数量
    pub fn upstream_readiness_summary(&self) -> crate::desktop::UpstreamReadinessSummary {
        let snap = self.current_snapshot();
        let mut ready = 0usize;
        let mut total = 0usize;

        let mut tally = |scope: &str, project_root: Option<&str>, name: &str, def: &UpstreamDef| {
            if !def.enabled {
                return;
            }
            total += 1;
            let fp = def.catalog_fingerprint(project_root);
            let status = self.compute_upstream_status(scope, name, def.enabled, &fp);
            if crate::desktop::is_upstream_ready_for_tray(def.transport, &status) {
                ready += 1;
            }
        };

        for (name, def) in &snap.global.data.upstreams {
            tally("global", None, name, def);
        }
        for (pid, pdoc) in &snap.projects {
            for (name, def) in &pdoc.data.upstreams {
                tally(pid, Some(&pdoc.data.root), name, def);
            }
        }

        crate::desktop::UpstreamReadinessSummary { ready, total }
    }

    pub fn emit_event(&self, event: GatewayEvent) {
        let _ = self.event_tx.send(event);
    }

    pub fn subscribe_events(&self) -> broadcast::Receiver<GatewayEvent> {
        self.event_tx.subscribe()
    }

    /// 重载磁盘配置，停止失效实例、重算视图并推送 `list_changed`
    pub async fn reload_from_disk(&self) -> ZevanResult<()> {
        self.reload_from_disk_with_recovered(&[]).await
    }

    /// 重载磁盘配置并附带恢复目标集合执行单次会话视图重算
    pub async fn reload_from_disk_with_recovered(
        &self,
        recovered_targets: &[ScopedUpstreamKey],
    ) -> ZevanResult<()> {
        match ConfigSnapshot::load_strict(&self.paths) {
            Ok(fresh) => {
                self.apply_new_snapshot_with_recovered(fresh, recovered_targets)
                    .await;
                Ok(())
            }
            Err(err) => {
                // 配置损坏时保留有效内存快照，仅记录错误
                let mut guard = self.snapshot.write();
                let mut cloned = (**guard).clone();
                cloned.reload_errors = vec![err.to_string()];
                *guard = Arc::new(cloned);
                Err(err)
            }
        }
    }

    pub async fn apply_new_snapshot(&self, fresh: ConfigSnapshot) {
        self.apply_new_snapshot_with_recovered(fresh, &[]).await;
    }

    /// 应用最新配置快照并按给定恢复列表执行单次视图重算
    pub async fn apply_new_snapshot_with_recovered(
        &self,
        fresh: ConfigSnapshot,
        recovered_targets: &[ScopedUpstreamKey],
    ) {
        let mut valid_fps = HashMap::new();
        for (name, def) in &fresh.global.data.upstreams {
            if def.enabled {
                valid_fps.insert(
                    ("global".to_string(), name.clone()),
                    (def.runtime_fingerprint(), def.catalog_fingerprint(None)),
                );
            }
        }
        for (pid, pdoc) in &fresh.projects {
            for (name, def) in &pdoc.data.upstreams {
                if def.enabled {
                    valid_fps.insert(
                        (pid.clone(), name.clone()),
                        (
                            def.runtime_fingerprint(),
                            def.catalog_fingerprint(Some(&pdoc.data.root)),
                        ),
                    );
                }
            }
        }

        {
            let mut guard = self.snapshot.write();
            *guard = Arc::new(fresh);
        }

        self.upstream_pool.reconcile_with_config(&valid_fps);
        self.offline_recheck_notify.notify_one();
        self.recompute_session_views_with_recovered(recovered_targets)
            .await;
    }

    /// 重算在线会话视图并推送 `notifications/tools/list_changed`
    pub async fn recompute_all_session_views(&self) {
        self.recompute_session_views_with_recovered(&[]).await;
    }

    /// 三段式重算在线会话视图并按变更或上游恢复推送 `list_changed`
    pub async fn recompute_session_views_with_recovered(
        &self,
        recovered_targets: &[ScopedUpstreamKey],
    ) {
        #[cfg(test)]
        self.view_recompute_count.fetch_add(1, Ordering::Relaxed);

        let (snap, recompute_epoch) = {
            let guard = self.snapshot.read();
            let epoch = self.next_view_epoch();
            (guard.clone(), epoch)
        };

        struct SessionInputSnapshot {
            session_id: String,
            raw_project: Option<String>,
            effective_project: Option<String>,
            project_fell_back: bool,
            auto_mode: bool,
            agent: String,
            token_name: Option<String>,
            client_kind: Option<String>,
            client_name: String,
            visibility_agent: String,
            prev_view: Arc<SessionView>,
        }

        struct PreparedSessionUpdate {
            input: SessionInputSnapshot,
            new_view: Arc<SessionView>,
            changed: bool,
        }

        // 读锁采集在线会话计算入参快照并立即释放读锁
        let session_inputs: Vec<SessionInputSnapshot> = {
            let sessions = self.sessions.read();
            let mut list = Vec::with_capacity(sessions.len());
            for sess in sessions.values() {
                let project_fell_back = sess.auto_mode
                    && sess
                        .project
                        .as_deref()
                        .is_some_and(|pid| !snap.projects.contains_key(pid));
                let effective_project = if project_fell_back {
                    None
                } else {
                    sess.project.clone()
                };
                let client_hint = if sess.client_name.trim().is_empty() {
                    sess.agent.as_str()
                } else {
                    sess.client_name.as_str()
                };
                let visibility_agent = snap.config.data.resolve_client_visibility_id(
                    sess.client_kind.as_deref(),
                    None,
                    sess.token_name.as_deref(),
                    Some(client_hint),
                );
                list.push(SessionInputSnapshot {
                    session_id: sess.id.clone(),
                    raw_project: sess.project.clone(),
                    effective_project,
                    project_fell_back,
                    auto_mode: sess.auto_mode,
                    agent: sess.agent.clone(),
                    token_name: sess.token_name.clone(),
                    client_kind: sess.client_kind.clone(),
                    client_name: sess.client_name.clone(),
                    visibility_agent,
                    prev_view: sess.view.clone(),
                });
            }
            list
        };

        // 锁外按唯一入参组合去重查询 SQLite 并构建目标视图
        let mut prepared_updates: Vec<PreparedSessionUpdate> =
            Vec::with_capacity(session_inputs.len());
        if !session_inputs.is_empty() {
            type ViewKey = (Option<String>, String, bool);
            let mut built_views: HashMap<ViewKey, (Arc<SessionView>, Vec<u8>)> = HashMap::new();
            let mut sql_cache = SessionViewBuilderCache::new(&snap, &self.store);

            for input in session_inputs {
                let key = (
                    input.effective_project.clone(),
                    input.visibility_agent.clone(),
                    input.auto_mode,
                );
                let (new_view, new_tools_bytes) = built_views.entry(key).or_insert_with(|| {
                    let built = sql_cache.build_for_mode(
                        input.effective_project.as_deref(),
                        &input.visibility_agent,
                        input.auto_mode,
                    );
                    let bytes = serde_json::to_vec(&built.tools).unwrap_or_default();
                    (Arc::new(built), bytes)
                });
                let old_tools_bytes =
                    serde_json::to_vec(&input.prev_view.tools).unwrap_or_default();
                let affected_by_recovery = recovered_targets.iter().any(|(scope, uname)| {
                    Self::session_affected_by_upstream(
                        &snap,
                        input.effective_project.as_deref(),
                        input.auto_mode,
                        &input.visibility_agent,
                        scope,
                        uname,
                    )
                });
                let changed = &old_tools_bytes != new_tools_bytes || affected_by_recovery;
                prepared_updates.push(PreparedSessionUpdate {
                    input,
                    new_view: new_view.clone(),
                    changed,
                });
            }
        }

        let mut notify_peers = Vec::new();
        let mut notify_sinks = Vec::new();
        let mut fallback_events = Vec::new();

        // 短写锁复检会话存活与入参未漂移后写回新视图
        if !prepared_updates.is_empty() {
            let mut sessions = self.sessions.write();
            for upd in prepared_updates {
                let inp = &upd.input;
                let Some(sess) = sessions.get_mut(&inp.session_id) else {
                    continue;
                };
                let params_unchanged = sess.view_epoch <= recompute_epoch
                    && sess.project == inp.raw_project
                    && sess.auto_mode == inp.auto_mode
                    && sess.agent == inp.agent
                    && sess.token_name == inp.token_name
                    && sess.client_kind == inp.client_kind
                    && sess.client_name == inp.client_name;
                if !params_unchanged {
                    continue;
                }
                if inp.project_fell_back {
                    sess.project = None;
                    fallback_events.push(GatewayEvent::SessionConnected {
                        session_id: sess.id.clone(),
                        client_id: sess.client_id(),
                        client_name: sess.canonical_name().to_string(),
                        token_id: sess.token_name.clone(),
                        project_id: None,
                        ts: Utc::now().timestamp_millis(),
                    });
                }
                sess.view = upd.new_view;
                sess.view_epoch = recompute_epoch;
                if upd.changed {
                    if let Some(ref peer) = sess.peer {
                        notify_peers.push(peer.clone());
                    }
                    if let Some(ref sink) = sess.subscription_sink {
                        notify_sinks.push(sink.clone());
                    }
                }
            }
        }

        // auto 入口长流绑定项目已删除时回退全局态
        {
            let latest_snap = self.current_snapshot();
            let mut streams = self.gateway_streams.write();
            for st in streams.values_mut() {
                if st.auto_mode
                    && let Some(ref pid) = st.project
                    && !latest_snap.projects.contains_key(pid)
                {
                    st.project = None;
                    st.client_id = st.base_client_id();
                    let canonical =
                        canonical_client_identity(st.token_name.as_deref(), &st.agent).to_string();
                    fallback_events.push(GatewayEvent::SessionConnected {
                        session_id: st.id.clone(),
                        client_id: st.client_id.clone(),
                        client_name: canonical,
                        token_id: st.token_name.clone(),
                        project_id: None,
                        ts: Utc::now().timestamp_millis(),
                    });
                }
            }
        }

        for ev in fallback_events {
            self.emit_event(ev);
        }

        notify_tool_list_changed(notify_peers, notify_sinks);
    }

    fn record_recent_activity(
        &self,
        client_id: &str,
        project: Option<&str>,
        agent: &str,
        token_name: Option<&str>,
        client_kind: Option<&str>,
        ts: i64,
    ) {
        let mut recent = self.recent_gateway_activity.write();
        let entry = recent
            .entry(client_id.to_string())
            .or_insert_with(|| GatewayActivityRecord {
                client_id: client_id.to_string(),
                project: project.map(String::from),
                agent: agent.to_string(),
                token_name: token_name.map(String::from),
                client_kind: client_kind.map(String::from),
                last_seen_at: ts,
            });
        entry.last_seen_at = entry.last_seen_at.max(ts);
        if entry.token_name.is_none() && token_name.is_some() {
            entry.token_name = token_name.map(String::from);
        }
        if entry.client_kind.is_none() && client_kind.is_some() {
            entry.client_kind = client_kind.map(String::from);
        }
    }

    pub fn clear_recent_activity(&self, client_id: &str) {
        self.recent_gateway_activity.write().remove(client_id);
    }

    /// 项目改名时清理旧实例并迁移内存会话与索引
    pub fn on_project_renamed(&self, old_id: &str, new_id: &str) {
        if old_id == new_id {
            return;
        }
        self.upstream_pool.on_project_renamed(old_id);
        self.cancel_auto_probes_for_scope(old_id);
        self.offline_recheck_tracker.lock().remove_scope(old_id);
        self.offline_recheck_notify.notify_one();

        // 迁移活跃会话归属，inline 会话同步更新键名与 ID
        {
            let rename_epoch = self.next_view_epoch();
            let mut sessions = self.sessions.write();
            let mut rekeyed = Vec::new();
            for (key, sess) in sessions.iter_mut() {
                if sess.project.as_deref() == Some(old_id) {
                    sess.project = Some(new_id.to_string());
                    sess.view_epoch = rename_epoch;
                    if sess.is_inline_stateless && !sess.auto_mode {
                        let new_inline_id = format!("inline:{}", sess.client_id());
                        if key != &new_inline_id {
                            rekeyed.push((key.clone(), new_inline_id));
                        }
                    }
                }
            }
            for (old_key, new_key) in rekeyed {
                if let Some(mut sess) = sessions.remove(&old_key) {
                    sess.id = new_key.clone();
                    sessions.insert(new_key, sess);
                }
            }
        }

        // 迁移入口层活跃长流的项目归属与客户端标识
        {
            let mut streams = self.gateway_streams.write();
            for st in streams.values_mut() {
                if st.project.as_deref() == Some(old_id) {
                    st.project = Some(new_id.to_string());
                    let canonical = canonical_client_identity(st.token_name.as_deref(), &st.agent);
                    st.client_id = build_client_id(canonical, Some(new_id));
                }
            }
        }

        // 迁移近期活跃客户端记录索引
        {
            let mut recent = self.recent_gateway_activity.write();
            let old_keys: Vec<String> = recent
                .iter()
                .filter_map(|(k, rec)| {
                    (rec.project.as_deref() == Some(old_id)).then_some(k.clone())
                })
                .collect();
            for old_key in old_keys {
                if let Some(mut rec) = recent.remove(&old_key) {
                    rec.project = Some(new_id.to_string());
                    let canonical =
                        canonical_client_identity(rec.token_name.as_deref(), &rec.agent);
                    let new_cid = build_client_id(canonical, Some(new_id));
                    rec.client_id = new_cid.clone();
                    recent
                        .entry(new_cid)
                        .and_modify(|existing| {
                            existing.last_seen_at = existing.last_seen_at.max(rec.last_seen_at);
                        })
                        .or_insert(rec);
                }
            }
        }
    }

    /// 移除同名内联会话
    fn remove_inline_session_locked(
        sessions: &mut HashMap<String, ActiveSession>,
        client_id: &str,
    ) -> Option<ActiveSession> {
        let inline_id = format!("inline:{client_id}");
        sessions
            .get(&inline_id)
            .is_some_and(|s| s.is_inline_stateless)
            .then(|| sessions.remove(&inline_id))
            .flatten()
    }

    /// 续期同客户端网关长流，`auto_mode` 按基础标识匹配
    fn touch_gateway_streams_for_mode(
        &self,
        base_client_id: &str,
        client_id: &str,
        auto_mode: bool,
        now_ts: i64,
    ) -> bool {
        let mut touched = false;
        let mut streams = self.gateway_streams.write();
        for st in streams.values_mut() {
            let matched = if auto_mode {
                st.auto_mode && st.base_client_id() == base_client_id
            } else {
                !st.auto_mode && st.client_id == client_id
            };
            if matched {
                st.last_active_ts = now_ts;
                touched = true;
            }
        }
        touched
    }

    /// 检查客户端是否在线
    fn has_online_client(&self, client_id: &str) -> bool {
        let in_sessions = self
            .sessions
            .read()
            .values()
            .any(|s| s.client_id() == client_id);
        if in_sessions {
            return true;
        }
        self.gateway_streams
            .read()
            .values()
            .any(|s| s.client_id == client_id)
    }

    /// 查找客户端活跃自动路由会话，持久优先于内联
    pub fn find_active_auto_session(
        &self,
        canonical_name: &str,
    ) -> Option<(String, Option<String>, Arc<SessionView>)> {
        let base_client_id = build_client_id(canonical_name, None);
        let sessions = self.sessions.read();
        sessions
            .values()
            .filter(|s| s.auto_mode && s.base_client_id() == base_client_id)
            .max_by_key(|s| {
                (
                    !s.is_inline_stateless,
                    s.subscription_sink.is_some() || s.peer.is_some(),
                    s.project.is_some(),
                    s.last_active_ts,
                )
            })
            .map(|s| (s.id.clone(), s.project.clone(), s.view.clone()))
    }

    /// 查询客户端自动路由长流当前绑定的项目 ID
    pub fn find_auto_stream_project(&self, canonical_name: &str) -> Option<String> {
        let base_client_id = build_client_id(canonical_name, None);
        let streams = self.gateway_streams.read();
        streams
            .values()
            .filter(|st| st.auto_mode && st.base_client_id() == base_client_id)
            .filter_map(|st| st.project.as_ref().map(|p| (st.last_active_ts, p.clone())))
            .max_by_key(|(ts, _)| *ts)
            .map(|(_, p)| p)
    }

    /// 登记网关入口层长流，未传 `project` 启用自动路由
    pub fn register_gateway_stream(
        &self,
        stream_id: String,
        project: Option<String>,
        agent: String,
        token_name: Option<String>,
        client_kind: Option<String>,
    ) -> bool {
        let auto_mode = project.is_none();
        self.register_gateway_stream_with_mode(
            stream_id,
            project,
            auto_mode,
            None,
            agent,
            token_name,
            client_kind,
        )
    }

    /// 登记入口层长流，指定自动路由与关联会话 ID
    #[allow(clippy::too_many_arguments)]
    pub fn register_gateway_stream_with_mode(
        &self,
        stream_id: String,
        project: Option<String>,
        auto_mode: bool,
        session_id: Option<String>,
        agent: String,
        token_name: Option<String>,
        client_kind: Option<String>,
    ) -> bool {
        let now_ts = Utc::now().timestamp();
        let canonical_name = canonical_client_identity(token_name.as_deref(), &agent).to_string();
        let base_client_id = build_client_id(&canonical_name, None);

        // 升级同名内联会话，auto 模式继承已激活项目
        let (superseded_inline, inherited_project) = {
            let mut sessions = self.sessions.write();
            let inline_key = if auto_mode {
                base_client_id.as_str()
            } else {
                ""
            };
            let removed = if auto_mode {
                Self::remove_inline_session_locked(&mut sessions, inline_key)
            } else {
                let scoped_cid = build_client_id(&canonical_name, project.as_deref());
                Self::remove_inline_session_locked(&mut sessions, &scoped_cid)
            };
            let inherited = if auto_mode && project.is_none() {
                removed
                    .as_ref()
                    .and_then(|s| s.project.clone())
                    .or_else(|| {
                        session_id.as_deref().and_then(|sid| {
                            sessions
                                .get(sid)
                                .filter(|s| s.auto_mode)
                                .and_then(|s| s.project.clone())
                        })
                    })
                    .or_else(|| {
                        sessions
                            .values()
                            .filter(|s| s.auto_mode && s.base_client_id() == base_client_id)
                            .filter_map(|s| {
                                s.project.as_ref().map(|p| (s.last_active_ts, p.clone()))
                            })
                            .max_by_key(|(ts, _)| *ts)
                            .map(|(_, p)| p)
                    })
            } else {
                None
            };
            (removed, inherited)
        };
        let had_superseded_inline = superseded_inline.is_some();
        if let Some(old) = superseded_inline {
            let _ = self.store.record_session_end(&old.id, "upgraded");
        }

        let effective_project = project.or(inherited_project);
        let client_id = build_client_id(&canonical_name, effective_project.as_deref());
        let was_online = had_superseded_inline
            || self.has_online_client(&client_id)
            || (auto_mode && self.has_online_client(&base_client_id));

        // 写入活跃长流记录
        {
            let mut streams = self.gateway_streams.write();
            streams.insert(
                stream_id.clone(),
                GatewayStreamRecord {
                    id: stream_id.clone(),
                    client_id: client_id.clone(),
                    project: effective_project.clone(),
                    auto_mode,
                    session_id,
                    agent: agent.clone(),
                    token_name: token_name.clone(),
                    client_kind: client_kind.clone(),
                    started_at: now_ts,
                    last_active_ts: now_ts,
                },
            );
        }

        // 记录近期活跃时间
        self.record_recent_activity(
            &client_id,
            effective_project.as_deref(),
            &agent,
            token_name.as_deref(),
            client_kind.as_deref(),
            now_ts,
        );

        // 离线切在线时广播事件
        if !was_online {
            self.emit_event(GatewayEvent::SessionConnected {
                session_id: stream_id,
                client_id,
                client_name: canonical_name,
                token_id: token_name,
                project_id: effective_project,
                ts: Utc::now().timestamp_millis(),
            });
            return true;
        }
        false
    }

    /// 释放 `/gateway` 入口层长流，由响应体 Drop Guard 触发
    /// 当该客户端已无其他活跃会话或长流时广播 `session_disconnected`
    pub fn unregister_gateway_stream(&self, stream_id: &str, reason: &str) {
        let removed = self.gateway_streams.write().remove(stream_id);
        let Some(rec) = removed else {
            return;
        };

        let now_ts = Utc::now().timestamp();
        self.record_recent_activity(
            &rec.client_id,
            rec.project.as_deref(),
            &rec.agent,
            rec.token_name.as_deref(),
            rec.client_kind.as_deref(),
            now_ts,
        );

        let had_project = rec.project.is_some();
        if !self.has_online_client(&rec.client_id) {
            let canonical_name =
                canonical_client_identity(rec.token_name.as_deref(), &rec.agent).to_string();
            self.emit_event(GatewayEvent::SessionDisconnected {
                session_id: rec.id,
                client_id: rec.client_id,
                client_name: canonical_name,
                token_id: rec.token_name,
                project_id: rec.project,
                reason: reason.to_string(),
                ts: Utc::now().timestamp_millis(),
            });
        }
        if had_project {
            self.offline_recheck_notify.notify_one();
        }
    }

    /// 在 `/gateway` 入口层追踪已鉴权的成功 HTTP 请求
    /// 涵盖 `ping`、`resources/list`、`prompts/list`、`server/discover`、`tools/list` 与 `tools/call`
    pub fn record_gateway_http_request(
        self: &Arc<Self>,
        project: Option<String>,
        auto_mode: bool,
        agent: String,
        token_name: Option<String>,
        client_kind: Option<String>,
        session_id: Option<&str>,
    ) {
        let snap = self.current_snapshot();
        if let Some(ref pid) = project
            && !snap.projects.contains_key(pid)
        {
            return;
        }

        let now_ts = Utc::now().timestamp();
        let canonical_name = canonical_client_identity(token_name.as_deref(), &agent).to_string();
        let client_id = build_client_id(&canonical_name, project.as_deref());

        self.record_recent_activity(
            &client_id,
            project.as_deref(),
            &agent,
            token_name.as_deref(),
            client_kind.as_deref(),
            now_ts,
        );

        // 属于已有 MCP 会话时仅刷新活跃时间
        if let Some(sid) = session_id {
            self.touch_session(sid);
            return;
        }

        // 续期入口层活跃长流
        let base_client_id = build_client_id(&canonical_name, None);
        if self.touch_gateway_streams_for_mode(&base_client_id, &client_id, auto_mode, now_ts) {
            return;
        }

        // 登记无会话内联在线态
        let visibility_agent = snap.config.data.resolve_client_visibility_id(
            client_kind.as_deref(),
            None,
            token_name.as_deref(),
            Some(agent.as_str()),
        );
        let view = Arc::new(build_session_view_for_mode(
            &snap,
            &self.store,
            project.as_deref(),
            &visibility_agent,
            auto_mode,
        ));
        let probe_project = project.clone();
        let created_new = self.touch_or_register_inline_session_with_mode(
            project,
            auto_mode,
            agent,
            token_name,
            client_kind,
            String::new(),
            String::new(),
            view,
        );
        if created_new && let Some(ref pid) = probe_project {
            self.spawn_project_http_probes_if_needed(pid);
        }
    }

    pub fn list_active_gateway_streams(&self) -> Vec<GatewayStreamRecord> {
        let mut out: Vec<GatewayStreamRecord> =
            self.gateway_streams.read().values().cloned().collect();
        out.sort_by_key(|a| std::cmp::Reverse(a.started_at));
        out
    }

    pub fn list_recent_gateway_activities(&self, since_ts: i64) -> Vec<GatewayActivityRecord> {
        let mut out: Vec<GatewayActivityRecord> = self
            .recent_gateway_activity
            .read()
            .values()
            .filter(|r| r.last_seen_at >= since_ts)
            .cloned()
            .collect();
        out.sort_by_key(|a| std::cmp::Reverse(a.last_seen_at));
        out
    }

    /// 收集当前全部已开流会话覆盖的客户端标识集合
    fn covered_stream_clients_from_sessions(
        sessions: &HashMap<String, ActiveSession>,
    ) -> std::collections::HashSet<String> {
        let mut covered = std::collections::HashSet::new();
        for sess in sessions.values() {
            if sess.has_opened_stream {
                covered.insert(sess.client_id());
                // auto 模式 SSE 长流激活项目后覆盖其全局键
                if sess.auto_mode {
                    covered.insert(build_client_id(sess.canonical_name(), None));
                }
            }
        }
        covered
    }

    /// 判断独立网关长流是否已被同客户端活跃会话覆盖
    fn is_stream_covered(
        st: &GatewayStreamRecord,
        covered_stream_clients: &std::collections::HashSet<String>,
    ) -> bool {
        covered_stream_clients.contains(&st.client_id)
            || (st.auto_mode && covered_stream_clients.contains(&st.base_client_id()))
    }

    /// 汇总全局与分项目在线连接数
    pub(crate) fn count_online_summary(&self) -> (usize, HashMap<String, usize>) {
        // 全局在线连接总数
        let mut total = 0usize;
        // 分项目在线连接数
        let mut by_project: HashMap<String, usize> = HashMap::new();

        // 统计活跃会话并记录已开流客户端
        let covered_stream_clients = {
            let sessions = self.sessions.read();
            total += sessions.len();
            for sess in sessions.values() {
                if let Some(ref pid) = sess.project {
                    *by_project.entry(pid.clone()).or_insert(0) += 1;
                }
            }
            Self::covered_stream_clients_from_sessions(&sessions)
        };

        // 合并未覆盖的独立网关长流
        {
            let streams = self.gateway_streams.read();
            for st in streams.values() {
                if !Self::is_stream_covered(st, &covered_stream_clients) {
                    total += 1;
                    if let Some(ref pid) = st.project {
                        *by_project.entry(pid.clone()).or_insert(0) += 1;
                    }
                }
            }
        }

        (total, by_project)
    }

    /// 列出指定项目的在线会话与未覆盖独立网关长流
    pub fn list_project_online_sessions(&self, project_id: &str) -> Vec<ActiveSessionDto> {
        let instances = self.upstream_pool.list_instances();
        let (mut active_sessions, covered_stream_clients) = {
            let sessions = self.sessions.read();
            let covered = Self::covered_stream_clients_from_sessions(&sessions);
            let mut list = Vec::new();
            for s in sessions.values() {
                if s.project.as_deref() != Some(project_id) {
                    continue;
                }
                let owned = instances
                    .iter()
                    .filter(|i| i.owner_session.as_deref() == Some(s.id.as_str()))
                    .map(|i| i.key.clone())
                    .collect();
                list.push(ActiveSessionDto {
                    id: s.id.clone(),
                    project: s.project.clone(),
                    auto_mode: s.auto_mode,
                    agent: s.agent.clone(),
                    token_name: s.token_name.clone(),
                    client_kind: s.client_kind.clone(),
                    client_name: s.client_name.clone(),
                    client_version: s.client_version.clone(),
                    started_at: s.started_at,
                    last_active_ts: s.last_active_ts,
                    has_opened_stream: s.has_opened_stream,
                    active_streams: s.active_streams,
                    visible_tools: s.view.tools.len(),
                    owned_instances: owned,
                });
            }
            (list, covered)
        };

        {
            let streams = self.gateway_streams.read();
            for st in streams.values() {
                if st.project.as_deref() != Some(project_id) {
                    continue;
                }
                if Self::is_stream_covered(st, &covered_stream_clients) {
                    continue;
                }
                active_sessions.push(ActiveSessionDto {
                    id: st.id.clone(),
                    project: st.project.clone(),
                    auto_mode: st.auto_mode,
                    agent: st.agent.clone(),
                    token_name: st.token_name.clone(),
                    client_kind: st.client_kind.clone(),
                    client_name: st.agent.clone(),
                    client_version: String::new(),
                    started_at: st.started_at,
                    last_active_ts: st.last_active_ts,
                    has_opened_stream: true,
                    active_streams: 1,
                    visible_tools: 0,
                    owned_instances: Vec::new(),
                });
            }
        }

        active_sessions.sort_by_key(|a| std::cmp::Reverse(a.started_at));
        active_sessions
    }

    /// 统计当前在线连接数
    pub fn count_online_connections(&self) -> usize {
        self.count_online_summary().0
    }

    /// 统计各项目在线连接数
    pub fn count_online_connections_by_project(&self) -> HashMap<String, usize> {
        self.count_online_summary().1
    }

    /// 判断会话是否已过期
    fn is_session_expired(
        sess: &ActiveSession,
        session_idle: Duration,
        inline_idle: Duration,
    ) -> bool {
        if sess.has_opened_stream {
            sess.active_streams == 0
                && sess
                    .stream_disconnected_at
                    .is_some_and(|disc_at| disc_at.elapsed() >= STREAM_DISCONNECT_GRACE)
                && sess.last_active_instant.elapsed() >= STREAM_DISCONNECT_GRACE
        } else {
            let effective_idle = if sess.is_inline_stateless {
                inline_idle
            } else {
                session_idle
            };
            sess.last_active_instant.elapsed() >= effective_idle
        }
    }

    /// 收集当前活跃项目集合
    pub fn active_project_ids(&self) -> HashSet<String> {
        let snap = self.current_snapshot();
        let session_idle = Duration::from_secs(
            snap.config
                .data
                .session_idle_minutes
                .max(1)
                .saturating_mul(60),
        );
        let inline_idle = session_idle.min(INLINE_SESSION_IDLE);
        let mut active = HashSet::new();

        {
            let sessions = self.sessions.read();
            for sess in sessions.values() {
                if Self::is_session_expired(sess, session_idle, inline_idle) {
                    continue;
                }
                if let Some(ref pid) = sess.project
                    && !pid.trim().is_empty()
                {
                    active.insert(pid.clone());
                }
            }
        }

        {
            let streams = self.gateway_streams.read();
            for st in streams.values() {
                if let Some(ref pid) = st.project
                    && !pid.trim().is_empty()
                {
                    active.insert(pid.clone());
                }
            }
        }

        active
    }

    /// 返回排序后的活跃项目
    pub fn active_project_ids_sorted(&self) -> Vec<String> {
        let mut ids: Vec<String> = self.active_project_ids().into_iter().collect();
        ids.sort();
        ids
    }

    /// 判断指定项目是否活跃
    fn is_project_active(&self, project_id: &str) -> bool {
        self.active_project_ids()
            .iter()
            .any(|pid| pid.eq_ignore_ascii_case(project_id))
    }

    /// 写入持久会话并广播状态
    fn insert_persistent_session(&self, session: ActiveSession) {
        let now_ts = session.started_at;
        let session_id = session.id.clone();
        let project = session.project.clone();
        let agent = session.agent.clone();
        let token_name = session.token_name.clone();
        let client_kind = session.client_kind.clone();
        let canonical_name = session.canonical_name().to_string();
        let client_id = session.client_id();

        // 写入会话起始记录
        let proj_str = project.as_deref().unwrap_or("");
        let _ = self.store.record_session_start(
            &session_id,
            proj_str,
            &agent,
            &session.client_name,
            &session.client_version,
        );

        let was_online = self.has_online_client(&client_id);

        // 升级内联会话并插入持久会话
        let superseded_inline = {
            let mut sessions = self.sessions.write();
            let removed_inline = Self::remove_inline_session_locked(&mut sessions, &client_id);
            sessions.insert(session_id.clone(), session);
            removed_inline
        };
        if let Some(old) = superseded_inline {
            let _ = self.store.record_session_end(&old.id, "upgraded");
        }

        // 记录近期活跃时间
        self.record_recent_activity(
            &client_id,
            project.as_deref(),
            &agent,
            token_name.as_deref(),
            client_kind.as_deref(),
            now_ts,
        );

        // 离线切在线时广播事件
        if !was_online {
            self.emit_event(GatewayEvent::SessionConnected {
                session_id,
                client_id,
                client_name: canonical_name,
                token_id: token_name,
                project_id: project,
                ts: Utc::now().timestamp_millis(),
            });
        }
    }

    /// 登记传统初始化会话
    #[allow(clippy::too_many_arguments)]
    pub fn register_session(
        &self,
        id: String,
        project: Option<String>,
        auto_mode: bool,
        agent: String,
        token_name: Option<String>,
        client_kind: Option<String>,
        client_name: String,
        client_version: String,
        view: SessionView,
    ) {
        let now_ts = Utc::now().timestamp();
        self.insert_persistent_session(ActiveSession {
            id,
            project,
            auto_mode,
            agent,
            token_name,
            client_kind,
            client_name,
            client_version,
            started_at: now_ts,
            last_active_ts: now_ts,
            last_active_instant: Instant::now(),
            has_opened_stream: false,
            active_streams: 0,
            stream_disconnected_at: None,
            is_inline_stateless: false,
            peer: None,
            subscription_sink: None,
            view: Arc::new(view),
            view_epoch: self.next_view_epoch(),
        });
    }

    /// 登记持久订阅流会话
    #[allow(clippy::too_many_arguments)]
    pub fn register_subscription_session(
        &self,
        id: String,
        project: Option<String>,
        auto_mode: bool,
        agent: String,
        token_name: Option<String>,
        client_kind: Option<String>,
        client_name: String,
        client_version: String,
        sink: SubscriptionSink,
        view: SessionView,
    ) {
        let now_ts = Utc::now().timestamp();
        self.insert_persistent_session(ActiveSession {
            id,
            project,
            auto_mode,
            agent,
            token_name,
            client_kind,
            client_name,
            client_version,
            started_at: now_ts,
            last_active_ts: now_ts,
            last_active_instant: Instant::now(),
            has_opened_stream: true,
            active_streams: 1,
            stream_disconnected_at: None,
            is_inline_stateless: false,
            peer: None,
            subscription_sink: Some(sink),
            view: Arc::new(view),
            view_epoch: self.next_view_epoch(),
        });
    }

    /// 登记或续期内联连接，未传 `project` 启用自动路由
    #[allow(clippy::too_many_arguments)]
    pub fn touch_or_register_inline_session(
        &self,
        project: Option<String>,
        agent: String,
        token_name: Option<String>,
        client_kind: Option<String>,
        client_name: String,
        client_version: String,
        view: Arc<SessionView>,
    ) {
        let auto_mode = project.is_none();
        self.touch_or_register_inline_session_with_mode(
            project,
            auto_mode,
            agent,
            token_name,
            client_kind,
            client_name,
            client_version,
            view,
        );
    }

    /// 登记或续期内联连接并指定自动路由标记
    #[allow(clippy::too_many_arguments)]
    pub fn touch_or_register_inline_session_with_mode(
        &self,
        project: Option<String>,
        auto_mode: bool,
        agent: String,
        token_name: Option<String>,
        client_kind: Option<String>,
        client_name: String,
        client_version: String,
        view: Arc<SessionView>,
    ) -> bool {
        let now_ts = Utc::now().timestamp();
        let now_inst = Instant::now();
        let canonical_name = canonical_client_identity(token_name.as_deref(), &agent).to_string();
        let base_client_id = build_client_id(&canonical_name, None);
        let client_id = build_client_id(&canonical_name, project.as_deref());
        // auto 模式内联会话键固定为不含后缀的基础标识
        let inline_id = if auto_mode {
            format!("inline:{base_client_id}")
        } else {
            format!("inline:{client_id}")
        };

        self.record_recent_activity(
            &client_id,
            project.as_deref(),
            &agent,
            token_name.as_deref(),
            client_kind.as_deref(),
            now_ts,
        );

        // 续期同客户端入口长流
        if self.touch_gateway_streams_for_mode(&base_client_id, &client_id, auto_mode, now_ts) {
            return false;
        }

        let created_new = {
            let mut sessions = self.sessions.write();

            // 续期已有持久会话，auto 模式按基础标识匹配
            let mut touched_persistent = false;
            for sess in sessions.values_mut() {
                let matched_persistent = if auto_mode {
                    !sess.is_inline_stateless
                        && sess.auto_mode
                        && sess.base_client_id() == base_client_id
                } else {
                    !sess.is_inline_stateless && !sess.auto_mode && sess.client_id() == client_id
                };
                if matched_persistent {
                    sess.last_active_ts = now_ts;
                    sess.last_active_instant = now_inst;
                    if sess.client_name.is_empty() && !client_name.is_empty() {
                        sess.client_name = client_name.clone();
                    }
                    if sess.client_version.is_empty() && !client_version.is_empty() {
                        sess.client_version = client_version.clone();
                    }
                    touched_persistent = true;
                }
            }
            if touched_persistent {
                return false;
            }

            if let Some(existing) = sessions.get_mut(&inline_id) {
                existing.last_active_ts = now_ts;
                existing.last_active_instant = now_inst;
                // auto 内联会话已激活项目时忽略无项目心跳覆写
                if !(auto_mode
                    && existing.auto_mode
                    && existing.project.is_some()
                    && project.is_none())
                {
                    existing.project = project;
                    existing.auto_mode = auto_mode;
                    existing.view = view;
                    existing.view_epoch = self.next_view_epoch();
                }
                if existing.client_kind.is_none() && client_kind.is_some() {
                    existing.client_kind = client_kind;
                }
                if existing.client_name.is_empty() && !client_name.is_empty() {
                    existing.client_name = client_name;
                }
                if existing.client_version.is_empty() && !client_version.is_empty() {
                    existing.client_version = client_version;
                }
                return false;
            }
            sessions.insert(
                inline_id.clone(),
                ActiveSession {
                    id: inline_id.clone(),
                    project: project.clone(),
                    auto_mode,
                    agent: agent.clone(),
                    token_name: token_name.clone(),
                    client_kind,
                    client_name: client_name.clone(),
                    client_version: client_version.clone(),
                    started_at: now_ts,
                    last_active_ts: now_ts,
                    last_active_instant: now_inst,
                    has_opened_stream: false,
                    active_streams: 0,
                    stream_disconnected_at: None,
                    is_inline_stateless: true,
                    peer: None,
                    subscription_sink: None,
                    view,
                    view_epoch: self.next_view_epoch(),
                },
            );
            true
        };

        if created_new {
            let proj_str = project.as_deref().unwrap_or("");
            let _ = self.store.record_session_start(
                &inline_id,
                proj_str,
                &agent,
                &client_name,
                &client_version,
            );
            self.emit_event(GatewayEvent::SessionConnected {
                session_id: inline_id,
                client_id,
                client_name: canonical_name,
                token_id: token_name,
                project_id: project,
                ts: Utc::now().timestamp_millis(),
            });
        }
        created_new
    }

    /// 切换自动路由会话与长流项目并广播拓扑刷新
    /// 覆盖有状态会话、独立 SSE 长流与无状态 inline 模式
    pub fn set_auto_session_project(
        &self,
        params: AutoProjectSwitchParams<'_>,
    ) -> AutoSessionNotifyHandles {
        let now_ts = Utc::now().timestamp();
        let now_inst = Instant::now();
        let canonical_name = canonical_client_identity(params.token_name, params.agent).to_string();
        let base_client_id = build_client_id(&canonical_name, None);
        let next_client_id = build_client_id(&canonical_name, params.target_project.as_deref());

        let mut handles = AutoSessionNotifyHandles::default();
        let mut any_changed = false;
        let mut matched_session = false;
        let mut matched_stream = false;
        let mut effective_session_id = params.session_id.to_string();
        let switch_epoch = self.next_view_epoch();

        // 更新单个会话的项目绑定与视图
        let mut apply_to_session = |sess: &mut ActiveSession| {
            matched_session = true;
            effective_session_id = sess.id.clone();
            if sess.project != params.target_project {
                any_changed = true;
            }
            sess.project = params.target_project.clone();
            sess.view = params.new_view.clone();
            sess.view_epoch = switch_epoch;
            sess.last_active_ts = now_ts;
            sess.last_active_instant = now_inst;
            if let Some(ref peer) = sess.peer {
                handles.peers.push(peer.clone());
            }
            if let Some(ref sink) = sess.subscription_sink {
                handles.subscription_sinks.push(sink.clone());
            }
        };

        // 优先更新命中的 auto 会话，分离请求同步全部会话
        {
            let mut sessions = self.sessions.write();
            if let Some(sess) = sessions.get_mut(params.session_id).filter(|s| s.auto_mode) {
                apply_to_session(sess);
            } else {
                for sess in sessions.values_mut() {
                    if sess.auto_mode && sess.base_client_id() == base_client_id {
                        apply_to_session(sess);
                    }
                }
            }
        }

        // 同步同客户端关联的自动项目路由入口长流
        {
            let mut streams = self.gateway_streams.write();
            for st in streams.values_mut() {
                if !st.auto_mode || st.base_client_id() != base_client_id {
                    continue;
                }
                // 长流绑定了其他显式 session_id 时跳过修改
                if matched_session
                    && let Some(ref st_sid) = st.session_id
                    && st_sid != &effective_session_id
                {
                    continue;
                }
                matched_stream = true;
                if st.project != params.target_project {
                    any_changed = true;
                }
                st.project = params.target_project.clone();
                st.client_id = next_client_id.clone();
                st.last_active_ts = now_ts;
                if !matched_session {
                    effective_session_id = st.id.clone();
                }
            }
        }

        // 无在线会话与长流时落盘为 inline auto 会话
        if !matched_session && !matched_stream {
            let inline_id = format!("inline:{base_client_id}");
            effective_session_id = inline_id.clone();
            any_changed = true;
            {
                let mut sessions = self.sessions.write();
                sessions.insert(
                    inline_id.clone(),
                    ActiveSession {
                        id: inline_id.clone(),
                        project: params.target_project.clone(),
                        auto_mode: true,
                        agent: params.agent.to_string(),
                        token_name: params.token_name.map(String::from),
                        client_kind: params.client_kind.map(String::from),
                        client_name: String::new(),
                        client_version: String::new(),
                        started_at: now_ts,
                        last_active_ts: now_ts,
                        last_active_instant: now_inst,
                        has_opened_stream: false,
                        active_streams: 0,
                        stream_disconnected_at: None,
                        is_inline_stateless: true,
                        peer: None,
                        subscription_sink: None,
                        view: params.new_view,
                        view_epoch: switch_epoch,
                    },
                );
            }
            let proj_str = params.target_project.as_deref().unwrap_or("");
            let _ = self
                .store
                .record_session_start(&inline_id, proj_str, params.agent, "", "");
        }

        if any_changed {
            self.record_recent_activity(
                &next_client_id,
                params.target_project.as_deref(),
                params.agent,
                params.token_name,
                params.client_kind,
                now_ts,
            );
            self.emit_event(GatewayEvent::SessionConnected {
                session_id: effective_session_id,
                client_id: next_client_id,
                client_name: canonical_name,
                token_id: params.token_name.map(String::from),
                project_id: params.target_project,
                ts: Utc::now().timestamp_millis(),
            });
        }

        handles
    }

    pub fn attach_session_peer(&self, id: &str, peer: Peer<RoleServer>) {
        if let Some(sess) = self.sessions.write().get_mut(id) {
            sess.peer = Some(peer);
            sess.last_active_ts = Utc::now().timestamp();
            sess.last_active_instant = Instant::now();
        }
    }

    pub fn touch_session(&self, id: &str) {
        if let Some(sess) = self.sessions.write().get_mut(id) {
            sess.last_active_ts = Utc::now().timestamp();
            sess.last_active_instant = Instant::now();
        }
    }

    pub fn on_stream_opened(&self, id: &str) {
        if let Some(sess) = self.sessions.write().get_mut(id) {
            sess.has_opened_stream = true;
            sess.active_streams = sess.active_streams.saturating_add(1);
            sess.stream_disconnected_at = None;
            sess.last_active_ts = Utc::now().timestamp();
            sess.last_active_instant = Instant::now();
        }
    }

    pub fn on_stream_closed(&self, id: &str) {
        if let Some(sess) = self.sessions.write().get_mut(id) {
            sess.active_streams = sess.active_streams.saturating_sub(1);
            if sess.active_streams == 0 {
                sess.stream_disconnected_at = Some(Instant::now());
            }
        }
    }

    pub fn finalize_session(&self, id: &str, reason: &str) {
        let removed = self.sessions.write().remove(id);
        if let Some(sess) = removed {
            let _ = self.store.record_session_end(id, reason);
            self.upstream_pool.stop_session_instances(id);
            let canonical_name = sess.canonical_name().to_string();
            let client_id = sess.client_id();
            // DELETE 清空短期活跃缓存，非显式断流保留活跃时间
            if reason == "closed" {
                self.clear_recent_activity(&client_id);
                if sess.auto_mode {
                    self.clear_recent_activity(&build_client_id(&canonical_name, None));
                }
            } else {
                self.record_recent_activity(
                    &client_id,
                    sess.project.as_deref(),
                    &sess.agent,
                    sess.token_name.as_deref(),
                    sess.client_kind.as_deref(),
                    Utc::now().timestamp(),
                );
            }
            let had_project = sess.project.is_some();
            if !self.has_online_client(&client_id) {
                self.emit_event(GatewayEvent::SessionDisconnected {
                    session_id: sess.id,
                    client_id,
                    client_name: canonical_name,
                    token_id: sess.token_name,
                    project_id: sess.project,
                    reason: reason.to_string(),
                    ts: Utc::now().timestamp_millis(),
                });
            }
            if had_project {
                self.offline_recheck_notify.notify_one();
            }
        }
    }

    pub fn list_active_sessions(&self) -> Vec<ActiveSessionDto> {
        let instances = self.upstream_pool.list_instances();
        let sessions = self.sessions.read();
        let mut out = Vec::with_capacity(sessions.len());
        for s in sessions.values() {
            let owned = instances
                .iter()
                .filter(|i| i.owner_session.as_deref() == Some(s.id.as_str()))
                .map(|i| i.key.clone())
                .collect();
            out.push(ActiveSessionDto {
                id: s.id.clone(),
                project: s.project.clone(),
                auto_mode: s.auto_mode,
                agent: s.agent.clone(),
                token_name: s.token_name.clone(),
                client_kind: s.client_kind.clone(),
                client_name: s.client_name.clone(),
                client_version: s.client_version.clone(),
                started_at: s.started_at,
                last_active_ts: s.last_active_ts,
                has_opened_stream: s.has_opened_stream,
                active_streams: s.active_streams,
                visible_tools: s.view.tools.len(),
                owned_instances: owned,
            });
        }
        out.sort_by_key(|a| std::cmp::Reverse(a.started_at));
        out
    }

    /// 启动后台巡检、实例回收、记录清理与配置监听
    pub fn spawn_background_tasks(
        self: &Arc<Self>,
        shutdown_ct: tokio_util::sync::CancellationToken,
    ) {
        // 每 5 秒执行后台定时巡检
        let st = self.clone();
        let ct = shutdown_ct.clone();
        tokio::spawn(async move {
            let mut tick = tokio::time::interval(Duration::from_secs(5));
            let mut last_prune = Instant::now() - Duration::from_secs(86_400);
            loop {
                tokio::select! {
                    _ = ct.cancelled() => break,
                    _ = tick.tick() => {
                        st.maintenance_tick(&mut last_prune).await;
                    }
                }
            }
        });

        // 监听配置文件变更并按 350ms 防抖热加载
        let st_watch = self.clone();
        let ct_watch = shutdown_ct;
        tokio::spawn(async move {
            let (fs_tx, mut fs_rx) = mpsc::unbounded_channel::<()>();
            let watcher_res: notify::Result<RecommendedWatcher> =
                notify::recommended_watcher(move |res: notify::Result<Event>| {
                    if let Ok(ev) = res {
                        // 忽略 backups、logs、sqlite wal 写入事件，仅响应顶层与 projects 下的 .json
                        let relevant = ev.paths.iter().any(|p| {
                            let ext_ok = p.extension().and_then(|s| s.to_str()) == Some("json");
                            let in_backups = p.components().any(|c| c.as_os_str() == "backups");
                            let is_tmp = p
                                .file_name()
                                .and_then(|s| s.to_str())
                                .is_some_and(|n| n.contains(".tmp."));
                            ext_ok && !in_backups && !is_tmp
                        });
                        if relevant {
                            let _ = fs_tx.send(());
                        }
                    }
                });

            let Ok(mut watcher) = watcher_res else {
                tracing::warn!("初始化配置文件监听器失败");
                return;
            };
            let _ = watcher.watch(&st_watch.paths.root, RecursiveMode::Recursive);

            loop {
                tokio::select! {
                    _ = ct_watch.cancelled() => break,
                    maybe_ev = fs_rx.recv() => {
                        if maybe_ev.is_none() {
                            break;
                        }
                        // 合并短时间内的连续写入事件
                        tokio::time::sleep(Duration::from_millis(350)).await;
                        while fs_rx.try_recv().is_ok() {}
                        let _ = st_watch.reload_from_disk().await;
                    }
                }
            }
        });
    }

    /// 构造单个远程探测目标
    fn build_remote_probe_target(
        scope: &str,
        name: &str,
        def: &UpstreamDef,
        project_root: Option<&str>,
        prev_status: String,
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

    /// 执行远程探测并安全写回状态
    async fn execute_remote_probe_and_apply(
        &self,
        target: &RemoteProbeTarget,
        timeout_cap: Duration,
        cancel_token: CancellationToken,
    ) -> RemoteProbeOutcome {
        // 记录探测起始因果序号
        let probe_start_seq = self.upstream_pool.current_liveness_seq();
        let exec = self
            .upstream_pool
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

        let ProbeExecution::Completed(result) = exec else {
            return RemoteProbeOutcome::Cancelled;
        };
        if cancel_token.is_cancelled() {
            return RemoteProbeOutcome::Cancelled;
        }

        // 核对最新快照连接指纹
        let fresh_snap = self.current_snapshot();
        let current_fp = fresh_snap
            .find_upstream(&target.scope, &target.name)
            .filter(|(d, _)| d.enabled && d.transport.is_remote())
            .map(|(d, root)| d.catalog_fingerprint(root));
        if current_fp.as_deref() != Some(target.catalog_fp.as_str()) {
            return RemoteProbeOutcome::StaleConfig(result.ok);
        }
        if cancel_token.is_cancelled() {
            return RemoteProbeOutcome::Cancelled;
        }

        // 按序号原子写回探测结果
        let applied = self.upstream_pool.apply_startup_probe_outcome(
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
            if let Err(err) = self.store.upsert_catalog(&entry) {
                tracing::warn!(
                    "写入上游目录缓存失败: scope={}, upstream={}, err={err}",
                    target.scope,
                    target.name
                );
            }
        }

        let next_status = self
            .compute_upstream_status(&target.scope, &target.name, true, &target.catalog_fp)
            .to_string();
        RemoteProbeOutcome::Applied {
            ok: result.ok,
            next_status,
        }
    }

    /// 启动后异步轻量探测已启用的远程 HTTP/SSE 上游
    /// 跳过 STDIO 与停用项，经指纹与序号校验写回
    pub fn spawn_startup_http_probes(
        self: &Arc<Self>,
        shutdown_ct: tokio_util::sync::CancellationToken,
        timeout_cap: Duration,
    ) -> tokio::task::JoinHandle<()> {
        let state = self.clone();
        tokio::spawn(async move {
            // 收集全局启用远程上游
            let snap = state.current_snapshot();
            let mut targets = Vec::new();
            for (name, def) in &snap.global.data.upstreams {
                if def.enabled && def.transport.is_remote() {
                    targets.push(Self::build_remote_probe_target(
                        "global",
                        name,
                        def,
                        None,
                        String::new(),
                    ));
                }
            }

            if targets.is_empty() {
                return;
            }

            let sem = state.remote_probe_sem.clone();
            let mut join_set = tokio::task::JoinSet::new();

            for target in targets {
                let st = state.clone();
                let ct = shutdown_ct.clone();
                let sem = sem.clone();
                join_set.spawn(async move {
                    let _permit = tokio::select! {
                        biased;
                        _ = ct.cancelled() => return,
                        res = sem.acquire_owned() => match res {
                            Ok(p) => p,
                            Err(_) => return,
                        }
                    };
                    let RemoteProbeOutcome::Applied { ok, next_status } = st
                        .execute_remote_probe_and_apply(&target, timeout_cap, ct)
                        .await
                    else {
                        return;
                    };
                    if ok {
                        let recovered_pair = [(target.scope.clone(), target.name.clone())];
                        st.recompute_session_views_with_recovered(&recovered_pair)
                            .await;
                    }

                    st.emit_event(GatewayEvent::UpstreamStatusChanged {
                        scope: target.scope,
                        name: target.name,
                        status: next_status,
                        ts: Utc::now().timestamp_millis(),
                    });
                    st.offline_recheck_notify.notify_one();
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
                        if next.is_none() {
                            break;
                        }
                    }
                }
            }
        })
    }

    /// 按需异步探测活跃项目远程上游
    pub fn spawn_project_http_probes_if_needed(self: &Arc<Self>, project_id: &str) -> usize {
        if self.shutdown_ct.is_cancelled()
            || !self
                .project_activation_probe_enabled
                .load(Ordering::Relaxed)
        {
            return 0;
        }

        let snap = self.current_snapshot();
        let Some((canonical_pid, pdoc)) = snap.find_project_case_insensitive(project_id) else {
            return 0;
        };

        let timeout_cap = self
            .offline_recheck_tracker
            .lock()
            .backoff()
            .probe_timeout_cap
            .max(Duration::from_millis(200));

        // 筛选非在线远程上游并去重
        let mut launch_list = Vec::new();
        for (name, def) in &pdoc.data.upstreams {
            let Some(target) = self.resolve_eligible_offline_target(
                canonical_pid,
                name,
                def,
                Some(&pdoc.data.root),
            ) else {
                continue;
            };
            let key = (target.scope.clone(), target.name.clone());
            let serial_lock = self.get_or_create_probe_lock(&key);
            let Ok(guard) = serial_lock.try_lock_owned() else {
                continue;
            };
            let token_id = self.auto_probe_seq.fetch_add(1, Ordering::AcqRel) + 1;
            let child_ct = self.shutdown_ct.child_token();
            if let Some((_, prev_ct)) = self
                .auto_probe_tokens
                .lock()
                .insert(key.clone(), (token_id, child_ct.clone()))
            {
                prev_ct.cancel();
            }
            launch_list.push((target, key, guard, token_id, child_ct));
        }

        let spawned = launch_list.len();
        if spawned > 0 {
            let sem = self.remote_probe_sem.clone();
            for (target, key, guard, token_id, ct) in launch_list {
                let st = self.clone();
                let sem = sem.clone();
                tokio::spawn(async move {
                    let _token_guard = AutoProbeTokenGuard {
                        state: st.clone(),
                        key: key.clone(),
                        token_id,
                    };
                    let _guard = guard;
                    let _permit = tokio::select! {
                        biased;
                        _ = ct.cancelled() => return,
                        res = sem.acquire_owned() => match res {
                            Ok(p) => p,
                            Err(_) => return,
                        }
                    };
                    if ct.is_cancelled() {
                        return;
                    }

                    // 执行远程探测并同步状态
                    let outcome = st
                        .execute_remote_probe_and_apply(&target, timeout_cap, ct)
                        .await;
                    if let RemoteProbeOutcome::Applied { ok, next_status } = outcome {
                        if ok {
                            st.offline_recheck_tracker.lock().on_recheck_recovered(&key);
                            let recovered_pair = [(target.scope.clone(), target.name.clone())];
                            st.recompute_session_views_with_recovered(&recovered_pair)
                                .await;
                            st.emit_event(GatewayEvent::UpstreamStatusChanged {
                                scope: target.scope,
                                name: target.name,
                                status: next_status,
                                ts: Utc::now().timestamp_millis(),
                            });
                        } else {
                            st.offline_recheck_tracker.lock().reset_key(
                                &target.scope,
                                &target.name,
                                Some(target.catalog_fp.clone()),
                                Instant::now(),
                            );
                            if next_status != target.prev_status {
                                st.emit_event(GatewayEvent::UpstreamStatusChanged {
                                    scope: target.scope,
                                    name: target.name,
                                    status: next_status,
                                    ts: Utc::now().timestamp_millis(),
                                });
                            }
                        }
                    }

                    drop(_guard);
                    st.offline_recheck_notify.notify_one();
                });
            }
        }

        self.offline_recheck_notify.notify_one();
        spawned
    }

    /// 保存单个远程上游后后台探测连通性与目录
    /// 跳过 `Stdio` 与停用项，失败不清空历史目录缓存
    pub fn spawn_upstream_auto_probe(self: &Arc<Self>, scope: String, name: String) -> bool {
        if self.shutdown_ct.is_cancelled() {
            return false;
        }
        let snap = self.current_snapshot();
        let eligible = snap
            .find_upstream(&scope, &name)
            .is_some_and(|(d, _)| d.enabled && d.transport.is_remote());
        if !eligible {
            self.cancel_upstream_probes(&scope, &name);
            return false;
        }

        let key = (scope.clone(), name.clone());
        let token_id = self.auto_probe_seq.fetch_add(1, Ordering::AcqRel) + 1;
        let child_ct = self.shutdown_ct.child_token();
        if let Some((_, prev_ct)) = self
            .auto_probe_tokens
            .lock()
            .insert(key.clone(), (token_id, child_ct.clone()))
        {
            prev_ct.cancel();
        }

        let serial_lock = self.get_or_create_probe_lock(&key);
        let st = self.clone();
        let timeout_cap = Duration::from_secs(crate::DEFAULT_STARTUP_PROBE_TIMEOUT_SEC);
        tokio::spawn(async move {
            let _token_guard = AutoProbeTokenGuard {
                state: st.clone(),
                key: key.clone(),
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

            // 重新读取最新生效定义
            let fresh_before = st.current_snapshot();
            let Some((def, root)) = fresh_before
                .find_upstream(&scope, &name)
                .filter(|(d, _)| d.enabled && d.transport.is_remote())
            else {
                return;
            };
            let target = Self::build_remote_probe_target(&scope, &name, def, root, String::new());

            let RemoteProbeOutcome::Applied { ok, next_status } = st
                .execute_remote_probe_and_apply(&target, timeout_cap, child_ct)
                .await
            else {
                return;
            };
            if ok {
                let recovered_pair = [(scope.clone(), name.clone())];
                st.recompute_session_views_with_recovered(&recovered_pair)
                    .await;
            }

            st.emit_event(GatewayEvent::UpstreamStatusChanged {
                scope,
                name,
                status: next_status,
                ts: Utc::now().timestamp_millis(),
            });
            st.offline_recheck_notify.notify_one();
        });

        true
    }

    fn cleanup_auto_probe_token(&self, key: &(String, String), token_id: u64) {
        let mut guard = self.auto_probe_tokens.lock();
        if guard.get(key).is_some_and(|(id, _)| *id == token_id) {
            guard.remove(key);
        }
    }

    /// 取消单个上游在途探测并清理退避项
    pub fn cancel_upstream_probes(&self, scope: &str, name: &str) {
        let key = (scope.to_string(), name.to_string());
        if let Some((_, ct)) = self.auto_probe_tokens.lock().remove(&key) {
            ct.cancel();
        }
        self.auto_probe_locks
            .lock()
            .retain(|k, lock| !(k == &key && Arc::strong_count(lock) == 1));
        self.offline_recheck_tracker
            .lock()
            .reset_key(scope, name, None, Instant::now());
        self.offline_recheck_notify.notify_one();
    }

    /// 项目删除时取消该项目在途探测并清理退避调度表
    pub fn on_project_deleted(&self, project_id: &str) {
        self.cancel_auto_probes_for_scope(project_id);
        self.offline_recheck_tracker.lock().remove_scope(project_id);
        self.offline_recheck_notify.notify_one();
    }

    /// 取消并清理指定作用域自动探测
    fn cancel_auto_probes_for_scope(&self, target_scope: &str) {
        self.auto_probe_tokens.lock().retain(|(scope, _), (_, ct)| {
            if scope == target_scope {
                ct.cancel();
                false
            } else {
                true
            }
        });
        self.auto_probe_locks
            .lock()
            .retain(|(scope, _), lock| !(scope == target_scope && Arc::strong_count(lock) == 1));
    }

    /// 判断在线会话是否受指定 `(scope, upstream)` 上游状态恢复影响
    fn session_affected_by_upstream(
        snap: &ConfigSnapshot,
        session_project: Option<&str>,
        auto_mode: bool,
        visibility_agent: &str,
        scope: &str,
        upstream_name: &str,
    ) -> bool {
        let Some((def, _)) = snap.find_upstream(scope, upstream_name) else {
            return false;
        };
        if !def.enabled || !is_visible_to_agent(&def.agents, visibility_agent) {
            return false;
        }
        if scope == "global" {
            auto_mode || session_project.is_none()
        } else {
            auto_mode || session_project == Some(scope)
        }
    }

    /// 获取单个 `(scope, name)` 的探测串行锁
    fn get_or_create_probe_lock(&self, key: &ScopedUpstreamKey) -> Arc<AsyncMutex<()>> {
        let mut locks = self.auto_probe_locks.lock();
        locks
            .entry(key.clone())
            .or_insert_with(|| Arc::new(AsyncMutex::new(())))
            .clone()
    }

    /// 筛选离线待检的远程上游
    fn resolve_eligible_offline_target(
        &self,
        scope: &str,
        name: &str,
        def: &UpstreamDef,
        project_root: Option<&str>,
    ) -> Option<RemoteProbeTarget> {
        if !def.enabled || !def.transport.is_remote() {
            return None;
        }
        let catalog_fp = def.catalog_fingerprint(project_root);
        let status = self.compute_upstream_status(scope, name, def.enabled, &catalog_fp);
        if !matches!(
            status.as_str(),
            "failed" | "exited" | "standby" | "unprobed"
        ) {
            return None;
        }
        Some(Self::build_remote_probe_target(
            scope,
            name,
            def,
            project_root,
            status,
        ))
    }

    /// 收集离线待检远程上游目标
    fn collect_eligible_offline_targets(
        &self,
        snap: &ConfigSnapshot,
        scope_filter: Option<&str>,
        active_only: bool,
    ) -> ZevanResult<Vec<RemoteProbeTarget>> {
        let mut out = Vec::new();
        match scope_filter {
            None => {
                let active_projects = active_only.then(|| self.active_project_ids());
                for (name, def) in &snap.global.data.upstreams {
                    if let Some(t) = self.resolve_eligible_offline_target("global", name, def, None)
                    {
                        out.push(t);
                    }
                }
                for (pid, pdoc) in &snap.projects {
                    if let Some(ref active) = active_projects
                        && !active.iter().any(|ap| ap.eq_ignore_ascii_case(pid))
                    {
                        continue;
                    }
                    for (name, def) in &pdoc.data.upstreams {
                        if let Some(t) = self.resolve_eligible_offline_target(
                            pid,
                            name,
                            def,
                            Some(&pdoc.data.root),
                        ) {
                            out.push(t);
                        }
                    }
                }
            }
            Some(raw_scope) if raw_scope.eq_ignore_ascii_case("global") => {
                for (name, def) in &snap.global.data.upstreams {
                    if let Some(t) = self.resolve_eligible_offline_target("global", name, def, None)
                    {
                        out.push(t);
                    }
                }
            }
            Some(raw_scope) => {
                let (canonical_pid, pdoc) = snap
                    .find_project_case_insensitive(raw_scope)
                    .ok_or_else(|| ZevanError::NotFound(format!("项目 `{raw_scope}` 不存在")))?;
                for (name, def) in &pdoc.data.upstreams {
                    if let Some(t) = self.resolve_eligible_offline_target(
                        canonical_pid,
                        name,
                        def,
                        Some(&pdoc.data.root),
                    ) {
                        out.push(t);
                    }
                }
            }
        }
        Ok(out)
    }

    /// 重置单个上游在离线复检调度器中的退避步数
    pub fn reset_offline_recheck_backoff(&self, scope: &str, name: &str) {
        let snap = self.current_snapshot();
        let current_offline_fp = snap
            .find_upstream(scope, name)
            .and_then(|(def, root)| self.resolve_eligible_offline_target(scope, name, def, root))
            .map(|t| t.catalog_fp);

        self.offline_recheck_tracker.lock().reset_key(
            scope,
            name,
            current_offline_fp,
            Instant::now(),
        );
        self.offline_recheck_notify.notify_one();
    }

    /// 启动离线远程 HTTP/SSE 上游的后台退避复检循环
    /// 跳过 `Stdio` 与健康项，探通后刷新缓存并广播 `tools/list_changed`
    pub fn spawn_offline_http_recheck(
        self: &Arc<Self>,
        shutdown_ct: CancellationToken,
        backoff: OfflineRecheckBackoff,
    ) -> tokio::task::JoinHandle<()> {
        let timeout_cap = backoff.probe_timeout_cap.max(Duration::from_millis(200));
        let idle_poll = backoff.idle_poll_interval();
        {
            let mut tracker = self.offline_recheck_tracker.lock();
            tracker.set_backoff(backoff);
        }

        let state = self.clone();
        let sem = self.remote_probe_sem.clone();
        tokio::spawn(async move {
            let mut join_set = tokio::task::JoinSet::new();

            loop {
                if shutdown_ct.is_cancelled() {
                    break;
                }

                let snap = state.current_snapshot();
                let eligible = state
                    .collect_eligible_offline_targets(&snap, None, true)
                    .unwrap_or_default();
                let active_map: HashMap<ScopedUpstreamKey, String> = eligible
                    .iter()
                    .map(|t| ((t.scope.clone(), t.name.clone()), t.catalog_fp.clone()))
                    .collect();

                let now = Instant::now();
                let (due_tasks, earliest_due) = {
                    let mut tracker = state.offline_recheck_tracker.lock();
                    tracker.sync_and_collect_due(&active_map, &shutdown_ct, now)
                };

                for (key, epoch, task_ct) in due_tasks {
                    let st = state.clone();
                    let sem = sem.clone();
                    join_set.spawn(async move {
                        st.run_single_background_recheck(key, epoch, task_ct, sem, timeout_cap)
                            .await;
                    });
                }

                let wake_at = match earliest_due {
                    Some(due) => due.min(Instant::now() + idle_poll),
                    None => Instant::now() + idle_poll,
                };
                let sleep_fut = tokio::time::sleep_until(tokio::time::Instant::from_std(wake_at));

                if join_set.is_empty() {
                    tokio::select! {
                        biased;
                        _ = shutdown_ct.cancelled() => break,
                        _ = state.offline_recheck_notify.notified() => {},
                        _ = sleep_fut => {},
                    }
                } else {
                    tokio::select! {
                        biased;
                        _ = shutdown_ct.cancelled() => break,
                        _ = join_set.join_next() => {},
                        _ = state.offline_recheck_notify.notified() => {},
                        _ = sleep_fut => {},
                    }
                }
            }

            join_set.abort_all();
            while join_set.join_next().await.is_some() {}
        })
    }

    /// 执行单个离线服务的后台复检
    async fn run_single_background_recheck(
        self: &Arc<Self>,
        key: ScopedUpstreamKey,
        epoch: u64,
        task_ct: CancellationToken,
        sem: Arc<tokio::sync::Semaphore>,
        timeout_cap: Duration,
    ) {
        let mark_skipped = || {
            self.offline_recheck_tracker
                .lock()
                .on_recheck_skipped(&key, epoch, Instant::now());
        };

        let _permit = tokio::select! {
            biased;
            _ = task_ct.cancelled() => {
                mark_skipped();
                return;
            }
            res = sem.acquire_owned() => match res {
                Ok(p) => p,
                Err(_) => return,
            }
        };

        let serial_lock = self.get_or_create_probe_lock(&key);
        let Ok(_guard) = serial_lock.try_lock_owned() else {
            mark_skipped();
            return;
        };
        if task_ct.is_cancelled() {
            mark_skipped();
            return;
        }

        // 读取最新离线目标快照
        let (scope, name) = (&key.0, &key.1);
        if scope != "global" && !self.is_project_active(scope) {
            self.offline_recheck_tracker
                .lock()
                .on_recheck_recovered(&key);
            return;
        }
        let snap_before = self.current_snapshot();
        let Some(target) = snap_before
            .find_upstream(scope, name)
            .and_then(|(d, root)| self.resolve_eligible_offline_target(scope, name, d, root))
        else {
            self.offline_recheck_tracker
                .lock()
                .on_recheck_recovered(&key);
            return;
        };

        // 执行探测并按结果更新退避
        match self
            .execute_remote_probe_and_apply(&target, timeout_cap, task_ct)
            .await
        {
            RemoteProbeOutcome::Cancelled
            | RemoteProbeOutcome::StaleConfig(_)
            | RemoteProbeOutcome::Superseded(_) => {
                mark_skipped();
                return;
            }
            RemoteProbeOutcome::Applied { ok, next_status } => {
                if ok {
                    self.offline_recheck_tracker
                        .lock()
                        .on_recheck_recovered(&key);
                    let recovered_pair = [(target.scope.clone(), target.name.clone())];
                    self.recompute_session_views_with_recovered(&recovered_pair)
                        .await;
                    self.emit_event(GatewayEvent::UpstreamStatusChanged {
                        scope: target.scope,
                        name: target.name,
                        status: next_status,
                        ts: Utc::now().timestamp_millis(),
                    });
                } else {
                    self.offline_recheck_tracker.lock().on_recheck_still_failed(
                        &key,
                        epoch,
                        Instant::now(),
                    );
                    if next_status != target.prev_status {
                        self.emit_event(GatewayEvent::UpstreamStatusChanged {
                            scope: target.scope,
                            name: target.name,
                            status: next_status,
                            ts: Utc::now().timestamp_millis(),
                        });
                    }
                }
            }
        }
        self.offline_recheck_notify.notify_one();
    }

    /// 手动并发重检离线远程上游
    pub async fn recheck_offline_upstreams(
        self: &Arc<Self>,
        scope_filter: Option<&str>,
        active_only: bool,
    ) -> ZevanResult<RecheckOfflineStats> {
        let snap = self.current_snapshot();
        let targets = self.collect_eligible_offline_targets(&snap, scope_filter, active_only)?;
        if targets.is_empty() {
            return Ok(RecheckOfflineStats::default());
        }

        let timeout_cap = {
            let mut tracker = self.offline_recheck_tracker.lock();
            let now = Instant::now();
            for t in &targets {
                tracker.reset_key(&t.scope, &t.name, Some(t.catalog_fp.clone()), now);
            }
            tracker
                .backoff()
                .probe_timeout_cap
                .max(Duration::from_millis(200))
        };

        let sem = self.remote_probe_sem.clone();
        let mut join_set = tokio::task::JoinSet::new();

        for target in targets {
            let st = self.clone();
            let sem = sem.clone();
            let ct = self.shutdown_ct.clone();
            join_set.spawn(async move {
                let key = (target.scope.clone(), target.name.clone());
                let serial_lock = st.get_or_create_probe_lock(&key);
                let _guard = tokio::select! {
                    biased;
                    _ = ct.cancelled() => return None,
                    g = serial_lock.lock() => g,
                };
                let _permit = tokio::select! {
                    biased;
                    _ = ct.cancelled() => return None,
                    res = sem.acquire_owned() => match res {
                        Ok(p) => p,
                        Err(_) => return None,
                    }
                };
                if ct.is_cancelled() {
                    return None;
                }

                // 执行探测并同步退避与事件
                let result_ok = match st
                    .execute_remote_probe_and_apply(&target, timeout_cap, ct)
                    .await
                {
                    RemoteProbeOutcome::Cancelled => return None,
                    RemoteProbeOutcome::StaleConfig(ok) | RemoteProbeOutcome::Superseded(ok) => ok,
                    RemoteProbeOutcome::Applied { ok, next_status } => {
                        if ok {
                            st.offline_recheck_tracker.lock().on_recheck_recovered(&key);
                        } else {
                            st.offline_recheck_tracker.lock().reset_key(
                                &target.scope,
                                &target.name,
                                Some(target.catalog_fp.clone()),
                                Instant::now(),
                            );
                        }
                        if ok || next_status != target.prev_status {
                            st.emit_event(GatewayEvent::UpstreamStatusChanged {
                                scope: target.scope.clone(),
                                name: target.name.clone(),
                                status: next_status,
                                ts: Utc::now().timestamp_millis(),
                            });
                        }
                        ok
                    }
                };

                let is_now_healthy = result_ok
                    || matches!(
                        st.compute_upstream_status(
                            &target.scope,
                            &target.name,
                            true,
                            &target.catalog_fp,
                        )
                        .as_str(),
                        "ready" | "running"
                    );
                Some((key, is_now_healthy))
            });
        }

        let mut stats = RecheckOfflineStats::default();
        let mut recovered_keys = Vec::new();
        while let Some(joined) = join_set.join_next().await {
            if let Ok(Some((key, ok))) = joined {
                stats.checked += 1;
                if ok {
                    stats.recovered += 1;
                    recovered_keys.push(key);
                } else {
                    stats.still_failed += 1;
                }
            }
        }

        if !recovered_keys.is_empty() {
            self.recompute_session_views_with_recovered(&recovered_keys)
                .await;
        }
        self.offline_recheck_notify.notify_one();

        Ok(stats)
    }

    async fn maintenance_tick(&self, last_prune: &mut Instant) {
        let snap = self.current_snapshot();
        let session_idle = Duration::from_secs(
            snap.config
                .data
                .session_idle_minutes
                .max(1)
                .saturating_mul(60),
        );
        let inline_idle = session_idle.min(INLINE_SESSION_IDLE);
        let instance_idle =
            Duration::from_secs(snap.config.data.idle_stop_minutes.max(1).saturating_mul(60));

        // 检查过期会话
        let mut expired_sessions: Vec<(String, &'static str)> = Vec::new();
        let mut total_online = 0usize;
        let mut by_project: HashMap<String, usize> = HashMap::new();

        {
            let sessions = self.sessions.read();
            for (id, sess) in sessions.iter() {
                if Self::is_session_expired(sess, session_idle, inline_idle) {
                    let reason = if sess.has_opened_stream {
                        "stream_disconnected"
                    } else {
                        "idle_timeout"
                    };
                    expired_sessions.push((id.clone(), reason));
                    continue;
                }

                total_online += 1;
                if let Some(ref proj) = sess.project {
                    *by_project.entry(proj.clone()).or_insert(0) += 1;
                }
            }
        }

        // 将独立入口层长流计入在线统计
        {
            let streams = self.gateway_streams.read();
            for st in streams.values() {
                total_online += 1;
                if let Some(ref proj) = st.project {
                    *by_project.entry(proj.clone()).or_insert(0) += 1;
                }
            }
        }

        // 清理超过 15 分钟窗口的近期 HTTP 活跃记录
        {
            let cutoff = Utc::now().timestamp() - RECENT_ACTIVITY_RETENTION_SECS;
            self.recent_gateway_activity
                .write()
                .retain(|_, rec| rec.last_seen_at >= cutoff);
        }

        for (sid, reason) in expired_sessions {
            self.finalize_session(&sid, reason);
            let rmcp_sid: SessionId = sid.into();
            let _ = self.local_session_mgr.close_session(&rmcp_sid).await;
        }

        // 空闲回收 project / global 实例
        self.upstream_pool
            .reap_idle_instances(total_online, &by_project, instance_idle);

        // 每天清理一次超过保留天数的调用记录
        if last_prune.elapsed() >= Duration::from_secs(86_400) {
            let _ = self
                .store
                .prune_expired_records(snap.config.data.call_log_retention_days);
            *last_prune = Instant::now();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use indexmap::IndexMap;

    /// 构造空会话视图
    fn empty_session_view() -> SessionView {
        SessionView {
            tools: Vec::new(),
            mapping: IndexMap::new(),
            instructions: None,
        }
    }

    /// 校验客户端标识归并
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

    /// 校验内联会话升级长流与计数去重
    #[tokio::test]
    async fn inline_session_upgrades_to_gateway_stream_and_deduplicates_count() {
        // 初始化临时状态目录
        let dir = tempfile::tempdir().unwrap();
        let paths = DataPaths::from_root(dir.path().to_path_buf());
        let state = GatewayState::initialize(paths).expect("init state");

        // 登记内联无状态会话
        state.touch_or_register_inline_session(
            Some("demo".into()),
            "ZCode".into(),
            Some("ZCode".into()),
            Some("zcode".into()),
            "zcode".into(),
            "1.0".into(),
            Arc::new(empty_session_view()),
        );
        assert_eq!(state.count_online_connections(), 1);
        assert_eq!(
            state.count_online_connections_by_project().get("demo"),
            Some(&1)
        );
        assert_eq!(state.list_active_sessions().len(), 1);

        // 升级为网关长流
        let became_online = state.register_gateway_stream(
            "gw-1".into(),
            Some("demo".into()),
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

        // 释放长流回落离线
        state.unregister_gateway_stream("gw-1", "stream_closed");
        assert_eq!(state.count_online_connections(), 0);
        assert!(state.count_online_connections_by_project().is_empty());
        assert_eq!(state.list_recent_gateway_activities(0).len(), 1);
    }

    /// 校验 `/gateway` 自动路由长流切项同步且不重复计数
    /// 校验内联会话激活项目后升级长流时继承绑定
    #[tokio::test]
    async fn auto_mode_gateway_stream_syncs_project_and_inherits_inline_binding() {
        let dir = tempfile::tempdir().unwrap();
        let paths = DataPaths::from_root(dir.path().to_path_buf());
        let state = GatewayState::initialize(paths).expect("init state");
        let mut rx = state.subscribe_events();

        // 建立默认 `/gateway` 自动路由独立长流，初始仅全局
        let became_online = state.register_gateway_stream_with_mode(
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

        // 验证无会话调用同步更新长流项目
        state.set_auto_session_project(AutoProjectSwitchParams {
            session_id: "inline:qoder",
            agent: "qoder",
            token_name: Some("Qoder"),
            client_kind: Some("qoder"),
            target_project: Some("nova".into()),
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

        // 验证释放长流后新建流继承绑定
        state.unregister_gateway_stream("gw-auto-1", "stream_closed");
        state.set_auto_session_project(AutoProjectSwitchParams {
            session_id: "inline:qoder",
            agent: "qoder",
            token_name: Some("Qoder"),
            client_kind: Some("qoder"),
            target_project: Some("nova".into()),
            new_view: Arc::new(empty_session_view()),
        });
        assert_eq!(state.list_active_sessions().len(), 1);
        assert_eq!(
            state.list_active_sessions()[0].project.as_deref(),
            Some("nova")
        );

        state.register_gateway_stream_with_mode(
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

    /// 校验离线远程上游退避序列遵循 `30s -> 60s -> 120s` 封顶
    /// 恢复、重置或指纹变更后立即归零并取消旧复检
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
        // 首次登记离线态：等待首档 30s，立即扫描时未到期
        let (due_init, earliest_0) = tracker.sync_and_collect_due(&active, &parent_ct, t0);
        assert!(due_init.is_empty());
        assert_eq!(tracker.entry_step("global", "remote-mcp"), Some(0));
        assert_eq!(earliest_0, Some(t0 + Duration::from_secs(30)));

        // 29s 时仍未到期；30s 到期派发第 1 次复检
        let (due_29s, _) =
            tracker.sync_and_collect_due(&active, &parent_ct, t0 + Duration::from_secs(29));
        assert!(due_29s.is_empty());
        let t1 = t0 + Duration::from_secs(30);
        let (due_1, _) = tracker.sync_and_collect_due(&active, &parent_ct, t1);
        assert_eq!(due_1.len(), 1);
        let gen1 = due_1[0].1;

        // 第 1 次复检失败推进至 step=1，下次等待 60s
        tracker.on_recheck_still_failed(&key, gen1, t1);
        assert_eq!(tracker.entry_step("global", "remote-mcp"), Some(1));
        assert!(
            tracker
                .sync_and_collect_due(&active, &parent_ct, t1 + Duration::from_secs(59))
                .0
                .is_empty()
        );
        let t2 = t1 + Duration::from_secs(60);
        let (due_2, _) = tracker.sync_and_collect_due(&active, &parent_ct, t2);
        assert_eq!(due_2.len(), 1);
        let gen2 = due_2[0].1;

        // 第 2 次复检失败推进至 step=2，下次等待 120s
        tracker.on_recheck_still_failed(&key, gen2, t2);
        assert_eq!(tracker.entry_step("global", "remote-mcp"), Some(2));
        assert!(
            tracker
                .sync_and_collect_due(&active, &parent_ct, t2 + Duration::from_secs(119))
                .0
                .is_empty()
        );
        let t3 = t2 + Duration::from_secs(120);
        let (due_3, _) = tracker.sync_and_collect_due(&active, &parent_ct, t3);
        assert_eq!(due_3.len(), 1);
        let gen3 = due_3[0].1;

        // 第 3 次失败推进至 step=3，间隔封顶在 120s
        tracker.on_recheck_still_failed(&key, gen3, t3);
        assert_eq!(tracker.entry_step("global", "remote-mcp"), Some(3));
        let (_, earliest_capped) = tracker.sync_and_collect_due(&active, &parent_ct, t3);
        assert_eq!(earliest_capped, Some(t3 + Duration::from_secs(120)));

        // 在途重置取消旧令牌并归零 step=0，旧代数不污染
        let t4 = t3 + Duration::from_secs(120);
        let (due_4, _) = tracker.sync_and_collect_due(&active, &parent_ct, t4);
        assert_eq!(due_4.len(), 1);
        let (_, stale_gen, ref stale_ct) = due_4[0];
        let t_reset = t4 + Duration::from_secs(2);
        tracker.reset_key("global", "remote-mcp", Some("fp_v1".to_string()), t_reset);
        assert!(stale_ct.is_cancelled());
        assert_eq!(tracker.entry_step("global", "remote-mcp"), Some(0));
        tracker.on_recheck_still_failed(&key, stale_gen, t_reset + Duration::from_secs(1));
        assert_eq!(tracker.entry_step("global", "remote-mcp"), Some(0));

        // 探通恢复后清除记录，下次断连从 step=0 起步
        tracker.on_recheck_recovered(&key);
        assert_eq!(tracker.entry_step("global", "remote-mcp"), None);
        let t_reoffline = t_reset + Duration::from_secs(500);
        active.insert(key.clone(), "fp_v2".to_string());
        let (_, earliest_re) = tracker.sync_and_collect_due(&active, &parent_ct, t_reoffline);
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

    /// 启动带命中计数的本地 HTTP 上游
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

    /// 构造测试用远程 HTTP 上游定义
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

    /// 校验启动探测仅探测全局远程上游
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
        std::fs::write(
            &paths.global_file,
            serde_json::to_vec_pretty(&global_manifest).expect("ser global"),
        )
        .expect("write global");

        let idle_root = dir.join("proj-idle");
        std::fs::create_dir_all(&idle_root).expect("create idle root");
        let mut proj_upstreams = IndexMap::new();
        proj_upstreams.insert("idle-http".into(), mock_http_upstream(idle_addr, true));
        let proj_manifest = crate::config::ProjectManifest {
            name: "Idle".into(),
            root: idle_root.to_string_lossy().replace('\\', "/"),
            upstreams: proj_upstreams,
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

    /// 校验后台离线复检跳过闲置项目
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
        std::fs::write(
            &paths.global_file,
            serde_json::to_vec_pretty(&global_manifest).expect("ser global"),
        )
        .expect("write global");

        for (pid, addr) in [("proj-active", act_addr), ("proj-idle", idle_addr)] {
            let root = dir.join(pid);
            std::fs::create_dir_all(&root).expect("create root");
            let mut ups = IndexMap::new();
            ups.insert(format!("{pid}-http"), mock_http_upstream(addr, true));
            let manifest = crate::config::ProjectManifest {
                name: pid.into(),
                root: root.to_string_lossy().replace('\\', "/"),
                upstreams: ups,
                ..Default::default()
            };
            std::fs::write(
                paths.project_file(pid),
                serde_json::to_vec_pretty(&manifest).expect("ser project"),
            )
            .expect("write project");
        }

        let state = GatewayState::initialize(paths).expect("init state");
        state.register_session(
            "sess-active".into(),
            Some("proj-active".into()),
            false,
            "codex".into(),
            None,
            None,
            "codex".into(),
            "1.0".into(),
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

    /// 校验项目激活按需探测行为边界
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

        let rdy_def = mock_http_upstream(rdy_addr, true);
        let mut ups = IndexMap::new();
        ups.insert("remote-offline".into(), mock_http_upstream(off_addr, true));
        ups.insert("remote-ready".into(), rdy_def.clone());
        ups.insert(
            "remote-disabled".into(),
            mock_http_upstream(dis_addr, false),
        );
        ups.insert(
            "lazy-stdio".into(),
            UpstreamDef {
                command: Some("node".into()),
                args: vec![stdio_script.to_string_lossy().to_string()],
                cwd: Some("${projectRoot}".into()),
                share: Some(crate::config::ShareScope::Session),
                startup_timeout_sec: Some(5),
                ..Default::default()
            },
        );
        let manifest = crate::config::ProjectManifest {
            name: "Demo".into(),
            root: proj_root_str.clone(),
            upstreams: ups,
            ..Default::default()
        };
        std::fs::write(
            paths.project_file("proj-demo"),
            serde_json::to_vec_pretty(&manifest).expect("ser project"),
        )
        .expect("write project");

        let state = GatewayState::initialize(paths).expect("init state");
        // 预置远程就绪状态
        let rdy_fp = rdy_def.catalog_fingerprint(Some(&proj_root_str));
        state
            .store
            .upsert_catalog(&CatalogEntry {
                fingerprint: rdy_fp.clone(),
                upstream: "remote-ready".into(),
                project: "proj-demo".into(),
                fetched_at: Utc::now().timestamp(),
                server_info: None,
                instructions: None,
                tools: Vec::new(),
            })
            .expect("seed catalog");
        let probe_seq = state.upstream_pool.current_liveness_seq();
        state.upstream_pool.apply_startup_probe_outcome(
            "proj-demo",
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
        let off_fp = mock_http_upstream(off_addr, true).catalog_fingerprint(Some(&proj_root_str));
        let ready_deadline = tokio::time::Instant::now() + Duration::from_secs(3);
        while state.compute_upstream_status("proj-demo", "remote-offline", true, &off_fp) != "ready"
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

    /// 校验活跃项目集合与按需离线重检过滤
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
        std::fs::write(
            &paths.global_file,
            serde_json::to_vec_pretty(&global_manifest).expect("ser global"),
        )
        .expect("write global");

        for (pid, up_name, addr) in [
            ("proj-explicit", "exp-http", exp_addr),
            ("proj-auto", "auto-http", auto_addr),
            ("proj-idle", "idle-http", idle_addr),
        ] {
            let root = dir.join(pid);
            std::fs::create_dir_all(&root).expect("create root");
            let mut ups = IndexMap::new();
            ups.insert(up_name.into(), mock_http_upstream(addr, true));
            let manifest = crate::config::ProjectManifest {
                name: pid.into(),
                root: root.to_string_lossy().replace('\\', "/"),
                upstreams: ups,
                ..Default::default()
            };
            std::fs::write(
                paths.project_file(pid),
                serde_json::to_vec_pretty(&manifest).expect("ser project"),
            )
            .expect("write project");
        }

        let state = GatewayState::initialize(paths).expect("init state");
        state.register_session(
            "sess-explicit".into(),
            Some("proj-explicit".into()),
            false,
            "codex".into(),
            None,
            None,
            "codex".into(),
            "1.0".into(),
            empty_session_view(),
        );
        state.set_auto_session_project(AutoProjectSwitchParams {
            session_id: "inline:cursor",
            agent: "cursor",
            token_name: Some("Cursor"),
            client_kind: Some("cursor"),
            target_project: Some("proj-auto".into()),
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

        // 指定闲置项目作用域时仍可显式重检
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

    /// 校验跨项目探测共享并发信号量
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

        for pid in ["proj-a", "proj-b"] {
            let mut ups = indexmap::IndexMap::new();
            for idx in 0..4usize {
                ups.insert(format!("up-{idx}"), mock_http_upstream(addr, true));
            }
            let manifest = crate::config::ProjectManifest {
                name: pid.into(),
                root: dir.join(pid).to_string_lossy().into_owned(),
                upstreams: ups,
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

        let state = GatewayState::initialize(paths).expect("init state");
        let spawned_a = state.spawn_project_http_probes_if_needed("proj-a");
        let spawned_b = state.spawn_project_http_probes_if_needed("proj-b");
        assert_eq!(spawned_a, 4);
        assert_eq!(spawned_b, 4);

        // 等待跨项目探测全部完成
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

    /// 校验运行期绑定端口优先于磁盘未重启配置地址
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

    /// 校验并发会话视图重算按唯一键去重共享 Arc 且保护并发切项不回退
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
        crate::config::save_versioned_json(
            &paths.global_file,
            &paths.backups_dir,
            "global",
            None,
            &global,
        )
        .unwrap();

        let proj_root = dir.join("alpha").to_string_lossy().replace('\\', "/");
        let p_def = UpstreamDef {
            command: Some("node".into()),
            args: vec!["-v".into()],
            ..Default::default()
        };
        let p_fp = p_def.catalog_fingerprint(Some(&proj_root));
        let mut p_ups = IndexMap::new();
        p_ups.insert("proj-svc".into(), p_def);
        let proj_manifest = crate::config::ProjectManifest {
            name: "Alpha".into(),
            root: proj_root,
            upstreams: p_ups,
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
                project: "alpha".into(),
                fetched_at: 100,
                server_info: None,
                instructions: None,
                tools: vec![rmcp::model::Tool::new("p_tool", "proj tool", schema)],
            })
            .unwrap();

        // 注册两个同参自动路由会话验证去重共享同一 Arc<SessionView>
        for sid in ["sess-1", "sess-2"] {
            state.register_session(
                sid.into(),
                None,
                true,
                "claude-code".into(),
                Some("default".into()),
                Some("claude-code".into()),
                "claude-code".into(),
                "1.0".into(),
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
            let sessions = state.sessions.read();
            let s1 = sessions.get("sess-1").unwrap();
            let s2 = sessions.get("sess-2").unwrap();
            assert!(Arc::ptr_eq(&s1.view, &s2.view));
            assert!(
                s1.view
                    .tools
                    .iter()
                    .any(|t| t.name.as_ref() == "glob-svc__g_tool")
            );
        }

        // 验证切项更新更高的 view_epoch 后不会被旧代数写回覆盖
        let snap = state.current_snapshot();
        let alpha_view = Arc::new(build_session_view_for_mode(
            &snap,
            &state.store,
            Some("alpha"),
            "claude-code",
            true,
        ));
        state.set_auto_session_project(AutoProjectSwitchParams {
            session_id: "sess-1",
            agent: "claude-code",
            token_name: Some("default"),
            client_kind: Some("claude-code"),
            target_project: Some("alpha".into()),
            new_view: alpha_view,
        });
        assert!(
            state
                .sessions
                .read()
                .get("sess-1")
                .unwrap()
                .view
                .tools
                .iter()
                .any(|t| t.name.as_ref() == "proj-svc__p_tool")
        );

        state.shutdown_ct.cancel();
    }

    /// 校验单次远程探测仅写一次目录、取消探测零落库且备份重载仅重算一次视图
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

        // 自动探测成功后 catalog 写入次数必须严格为 1
        assert!(state.spawn_upstream_auto_probe("global".into(), "once-http".into()));
        let fp = mock_http_upstream(ok_addr, true).catalog_fingerprint(None);
        let deadline = Instant::now() + Duration::from_secs(5);
        while state.compute_upstream_status("global", "once-http", true, &fp) != "ready"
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

        // 构造慢响应 HTTP 服务并在探测中途取消，验证零落库与零验活污染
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
        let slow_target = GatewayState::build_remote_probe_target(
            "global",
            "cancelled-http",
            &slow_def,
            None,
            String::new(),
        );
        let probe_ct = CancellationToken::new();
        let probe_ct_task = probe_ct.clone();
        let st_probe = state.clone();
        let probe_task = tokio::spawn(async move {
            st_probe
                .execute_remote_probe_and_apply(&slow_target, Duration::from_secs(5), probe_ct_task)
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

        // 校验 reload_from_disk_with_recovered 仅触发 1 次全量会话视图重算
        let before_recompute = state.view_recompute_count();
        state
            .reload_from_disk_with_recovered(&[("global".into(), "once-http".into())])
            .await
            .unwrap();
        assert_eq!(state.view_recompute_count() - before_recompute, 1);

        state.shutdown_ct.cancel();
        ok_ct.cancel();
        slow_ct.cancel();
        let _ = ok_h.await;
        let _ = slow_h.await;
    }

    /// 校验新建会话代数递增、项目激活探测可即时取消且在线汇总与详情去重一致
    #[tokio::test]
    async fn new_session_epochs_project_probe_cancellation_and_online_dedup_align() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path();
        let paths = DataPaths::from_root(dir.to_path_buf());
        paths.ensure_dirs().expect("ensure dirs");

        // 构造慢响应项目远程上游以验证激活探测受 auto_probe_tokens 管控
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

        let mut pdoc = crate::config::ProjectManifest {
            name: "alpha".into(),
            root: dir.to_string_lossy().into_owned(),
            ..Default::default()
        };
        pdoc.upstreams
            .insert("slow-http".into(), mock_http_upstream(slow_addr, true));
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
        let empty_view =
            build_session_view_for_mode(&snap, &state.store, Some("alpha"), "claude-code", false);

        // 验证新建会话均分配正递增 view_epoch
        state.register_session(
            "sess-a".into(),
            Some("alpha".into()),
            false,
            "claude-code".into(),
            None,
            Some("claude-code".into()),
            "Claude".into(),
            "1.0".into(),
            empty_view.clone(),
        );
        state.touch_or_register_inline_session_with_mode(
            Some("alpha".into()),
            false,
            "cursor".into(),
            None,
            Some("cursor".into()),
            "Cursor".into(),
            "1.0".into(),
            Arc::new(empty_view),
        );
        {
            let sessions = state.sessions.read();
            let e1 = sessions.get("sess-a").unwrap().view_epoch;
            let e2 = sessions.get("inline:cursor@alpha").unwrap().view_epoch;
            assert!(
                e1 > 0 && e2 > e1,
                "epochs must strictly increase: {e1}, {e2}"
            );
        }

        // 验证未开流会话与同 ID 独立网关长流共存时汇总数与详情列表严格一致
        state.register_gateway_stream_with_mode(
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

        // 验证项目激活探测登记 auto_probe_tokens 且删除项目时立即释放串行锁
        let spawned = state.spawn_project_http_probes_if_needed("alpha");
        assert_eq!(spawned, 1);
        slow_entered.notified().await;
        assert!(
            state
                .auto_probe_tokens
                .lock()
                .contains_key(&("alpha".into(), "slow-http".into()))
        );

        state.on_project_deleted("alpha");
        let serial_lock = state.get_or_create_probe_lock(&("alpha".into(), "slow-http".into()));
        let acquired = tokio::time::timeout(Duration::from_secs(1), serial_lock.lock()).await;
        assert!(
            acquired.is_ok(),
            "project activation probe must release serial_lock immediately on project deletion"
        );

        state.shutdown_ct.cancel();
        slow_ct.cancel();
        let _ = slow_h.await;
    }
}
