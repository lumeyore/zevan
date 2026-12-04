//! 上游传输启动、连接探测、实例池与生命周期控制

use std::{
    collections::{HashMap, VecDeque},
    fs::{self, OpenOptions},
    io::{Read, Seek, SeekFrom, Write},
    path::{Path, PathBuf},
    process::Stdio,
    sync::{
        Arc, OnceLock, Weak,
        atomic::{AtomicU64, Ordering},
    },
    time::{Duration, Instant},
};

use chrono::Utc;
use http::{HeaderMap, HeaderName, HeaderValue};
use parking_lot::Mutex;
#[cfg(windows)]
use process_wrap::tokio::JobObject;
use process_wrap::tokio::{CommandWrap, KillOnDrop};
#[expect(deprecated, reason = "兼容 MCP 2025-03-26 协议 roots 能力")]
use rmcp::model::{ListRootsResult, Root};
use rmcp::{
    ClientHandler, ErrorData as McpError, Peer, RoleClient, RoleServer,
    model::{
        CallToolRequestParams, CallToolResult, ClientCapabilities, ClientConfig,
        ElicitRequestParams, ElicitResult, ErrorCode, Implementation, ProgressNotificationParam,
        ProgressToken, RequestParamsMeta, Tool,
    },
    service::{
        ClientLifecycleMode, ClientServiceExt, NotificationContext, RequestContext, RunningService,
    },
    transport::{
        StreamableHttpClientTransport, TokioChildProcess,
        streamable_http_client::StreamableHttpClientTransportConfig,
    },
};
use serde::Serialize;
use tokio::{
    io::{AsyncBufReadExt, BufReader},
    process::ChildStderr,
    sync::{Mutex as AsyncMutex, mpsc},
};
use tokio_util::sync::CancellationToken;
use url::Url;

use crate::{
    config::{
        DataPaths, ExpandContext, ExpandedUpstream, ShareScope, TransportKind, UpstreamDef,
        catalog_scope_key,
    },
    error::{ZevanError, ZevanResult},
    redact::redact_error_text,
    sse_client::LegacySseClientTransport,
    store::{CatalogEntry, ZevanStore},
};

const MAX_STDERR_TAIL_LINES: usize = 300;
/// 单个上游标准错误日志文件大小上限 4 MiB
pub(crate) const MAX_UPSTREAM_LOG_BYTES: u64 = 4 * 1024 * 1024;
/// 读取上游日志尾部的固定窗口大小 64 KiB
pub(crate) const LOG_TAIL_WINDOW_BYTES: u64 = 64 * 1024;

/// 实例池唯一键
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub enum InstanceKey {
    Global {
        upstream: String,
    },
    Project {
        project: String,
        upstream: String,
    },
    Session {
        session_id: String,
        upstream: String,
    },
}

impl InstanceKey {
    pub fn display_key(&self) -> String {
        match self {
            Self::Global { upstream } => format!("global:{upstream}"),
            Self::Project { project, upstream } => format!("project:{project}:{upstream}"),
            Self::Session {
                session_id,
                upstream,
            } => format!("session:{session_id}:{upstream}"),
        }
    }

    pub fn upstream_name(&self) -> &str {
        match self {
            Self::Global { upstream }
            | Self::Project { upstream, .. }
            | Self::Session { upstream, .. } => upstream,
        }
    }

    pub fn session_id(&self) -> Option<&str> {
        match self {
            Self::Session { session_id, .. } => Some(session_id),
            _ => None,
        }
    }

    pub fn project_id(&self) -> Option<&str> {
        match self {
            Self::Project { project, .. } => Some(project),
            _ => None,
        }
    }
}

/// 上游目录变更事件，通知网关重算视图并推送 `list_changed`
#[derive(Debug, Clone, Copy)]
pub struct UpstreamChangedEvent;

/// 上游侧 `ClientHandler` 实现
#[derive(Clone)]
pub struct UpstreamClientHandler {
    upstream_name: String,
    defined_in: String,
    project_root: Option<String>,
    catalog_fingerprint: String,
    store: Arc<ZevanStore>,
    progress_routes: Arc<Mutex<HashMap<ProgressToken, Peer<RoleServer>>>>,
    changed_tx: mpsc::UnboundedSender<UpstreamChangedEvent>,
}

#[expect(deprecated, reason = "兼容 MCP 2025-03-26 协议 roots 能力")]
impl ClientHandler for UpstreamClientHandler {
    fn get_info(&self) -> ClientConfig {
        let caps = if self.project_root.is_some() {
            ClientCapabilities::builder().enable_roots().build()
        } else {
            ClientCapabilities::builder().build()
        };
        let mut cfg = ClientConfig::new(
            caps,
            Implementation::new("zevan", env!("CARGO_PKG_VERSION")),
        );
        cfg.protocol_version = rmcp::model::ProtocolVersion::V_2025_03_26;
        cfg
    }

    async fn list_roots(
        &self,
        _context: RequestContext<RoleClient>,
    ) -> Result<ListRootsResult, McpError> {
        let mut roots = Vec::new();
        if let Some(ref root_path) = self.project_root
            && let Ok(file_url) = Url::from_file_path(root_path)
        {
            let mut root = Root::new(file_url.as_str());
            root.name = Some(self.defined_in.clone());
            roots.push(root);
        }
        let mut res = ListRootsResult::default();
        res.roots = roots;
        Ok(res)
    }

    async fn create_elicitation(
        &self,
        _request: ElicitRequestParams,
        _context: RequestContext<RoleClient>,
    ) -> Result<ElicitResult, McpError> {
        Err(McpError::new(
            ErrorCode::METHOD_NOT_FOUND,
            "elicitation/create",
            None,
        ))
    }

    async fn on_progress(
        &self,
        params: ProgressNotificationParam,
        _context: NotificationContext<RoleClient>,
    ) {
        let target_peer = {
            let routes = self.progress_routes.lock();
            routes.get(&params.progress_token).cloned()
        };
        if let Some(peer) = target_peer {
            let _ = peer.notify_progress(params).await;
        }
    }

    async fn on_tool_list_changed(&self, context: NotificationContext<RoleClient>) {
        let peer = context.peer.clone();
        let store = self.store.clone();
        let tx = self.changed_tx.clone();
        let upstream = self.upstream_name.clone();
        let defined_in = self.defined_in.clone();
        let fp = self.catalog_fingerprint.clone();

        tokio::spawn(async move {
            if let Ok(tools) = peer.list_all_tools().await {
                let (server_info, instructions) = peer
                    .peer_info()
                    .map(|info| (info.server_info.clone(), info.instructions.clone()))
                    .unwrap_or((None, None));
                let entry = CatalogEntry {
                    fingerprint: fp,
                    upstream: upstream.clone(),
                    project: catalog_scope_key(&defined_in).to_string(),
                    fetched_at: Utc::now().timestamp(),
                    server_info,
                    instructions,
                    tools,
                };
                if let Err(err) = store.upsert_catalog(&entry) {
                    tracing::warn!(
                        "写入上游目录缓存失败: scope={}, upstream={}, err={err}",
                        defined_in,
                        upstream
                    );
                }
                let _ = tx.send(UpstreamChangedEvent);
            }
        });
    }
}

pub struct ManagedInstance {
    // 进程内唯一实例编号
    pub instance_id: u64,
    pub key: InstanceKey,
    pub defined_in: String,
    pub runtime_fingerprint: String,
    pub catalog_fingerprint: String,
    pub transport: TransportKind,
    pub pid: Option<u32>,
    pub started_at: i64,
    pub last_used_at: Mutex<i64>,
    pub last_used_instant: Mutex<Instant>,
    pub owner_session: Option<String>,
    pub peer: Peer<RoleClient>,
    pub progress_routes: Arc<Mutex<HashMap<ProgressToken, Peer<RoleServer>>>>,
    pub stderr_tail: Arc<Mutex<VecDeque<String>>>,
    shutdown_tx: Mutex<Option<tokio::sync::oneshot::Sender<()>>>,
}

impl ManagedInstance {
    pub fn touch(&self) {
        *self.last_used_at.lock() = Utc::now().timestamp();
        *self.last_used_instant.lock() = Instant::now();
    }

    pub fn is_closed(&self) -> bool {
        self.peer.is_transport_closed()
    }

    pub fn stop(&self) {
        if let Some(tx) = self.shutdown_tx.lock().take() {
            let _ = tx.send(());
        }
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InstanceInfoDto {
    pub key: String,
    pub upstream: String,
    pub share: String,
    pub defined_in: String,
    pub transport: TransportKind,
    pub pid: Option<u32>,
    pub started_at: i64,
    pub last_used_at: i64,
    pub owner_session: Option<String>,
    pub running: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpstreamRuntimeStatus {
    /// `"failed"` | `"exited"`
    pub kind: String,
    pub ts: i64,
    pub message: String,
    pub stderr_tail: Vec<String>,
}

/// 单个上游在本次进程周期内的连通性状态
///
/// 仅驻留内存，重启后自动清空
#[derive(Debug, Clone)]
pub enum UpstreamLiveness {
    /// 本轮已通过测试、探测或实际调用验证连通
    Verified {
        /// 最近一次验活通过的 Unix 秒级时间戳
        ts: i64,
        /// 验活时连接特征指纹，配置变更时失效
        fingerprint: String,
        /// 进程内单调递增写入序号
        seq: u64,
    },
    /// 本轮最近一次连接、探测或实例异常失败
    Failed {
        status: UpstreamRuntimeStatus,
        /// 失败时连接特征指纹，配置变更时重置
        fingerprint: Option<String>,
        /// 进程内单调递增写入序号
        seq: u64,
    },
}

impl UpstreamLiveness {
    pub fn ts(&self) -> i64 {
        match self {
            Self::Verified { ts, .. } => *ts,
            Self::Failed { status, .. } => status.ts,
        }
    }

    pub fn seq(&self) -> u64 {
        match self {
            Self::Verified { seq, .. } | Self::Failed { seq, .. } => *seq,
        }
    }

    pub fn fingerprint(&self) -> Option<&str> {
        match self {
            Self::Verified { fingerprint, .. } => Some(fingerprint.as_str()),
            Self::Failed { fingerprint, .. } => fingerprint.as_deref(),
        }
    }

    pub fn failure_status(&self) -> Option<&UpstreamRuntimeStatus> {
        match self {
            Self::Failed { status, .. } => Some(status),
            Self::Verified { .. } => None,
        }
    }
}

/// 判定上游运行展示状态
pub(crate) fn resolve_upstream_status(
    enabled: bool,
    running_count: usize,
    liveness: Option<&UpstreamLiveness>,
    has_catalog: bool,
) -> &str {
    if !enabled {
        "disabled"
    } else if running_count > 0 {
        "running"
    } else if let Some(status) = liveness.and_then(|lv| lv.failure_status()) {
        status.kind.as_str()
    } else if matches!(liveness, Some(UpstreamLiveness::Verified { .. })) && has_catalog {
        "ready"
    } else if has_catalog {
        "standby"
    } else {
        "unprobed"
    }
}

/// 构造探测失败结果
fn failed_probe_execution(
    start: Instant,
    server_info: Option<Implementation>,
    instructions: Option<String>,
    stderr_tail: Vec<String>,
    error: String,
) -> ProbeExecution {
    ProbeExecution::Completed(Box::new(TestConnectionResult {
        ok: false,
        duration_ms: start.elapsed().as_millis() as i64,
        server_info,
        instructions,
        tools: vec![],
        stderr_tail,
        error: Some(error),
    }))
}

/// 连接探测行为控制参数
#[derive(Debug, Clone, Default)]
pub struct ProbeOptions {
    /// 可选单次探测总超时上限，`None` 沿用上游配置
    pub timeout_cap: Option<Duration>,
    /// 是否将结果直接写入运行时 `liveness` 表
    pub record_liveness: bool,
    /// 是否在探测函数内直接写入目录缓存并广播变更
    pub persist_catalog: bool,
    /// 可选取消令牌，支持停机或过期时中止探测
    pub cancel_token: Option<CancellationToken>,
}

/// 后台单次探测结果，区分正常结束与取消
pub enum ProbeExecution {
    Completed(Box<TestConnectionResult>),
    Cancelled,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TestConnectionResult {
    pub ok: bool,
    pub duration_ms: i64,
    pub server_info: Option<Implementation>,
    pub instructions: Option<String>,
    pub tools: Vec<Tool>,
    pub stderr_tail: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

pub struct CallUpstreamParams<'a> {
    pub key: InstanceKey,
    pub defined_in: &'a str,
    pub def: &'a UpstreamDef,
    pub project: Option<&'a str>,
    pub project_root: Option<&'a str>,
    pub agent: &'a str,
    pub tool_name: &'a str,
    pub arguments: Option<rmcp::model::JsonObject>,
    pub progress_token: Option<ProgressToken>,
    pub downstream_peer: Option<Peer<RoleServer>>,
    pub cancel_token: CancellationToken,
}

pub enum UpstreamCallOutcome {
    Result(CallToolResult),
    Failed(String),
    Cancelled,
}

/// `SharedUpstreamPool` 内部共享状态引用
#[derive(Clone)]
struct PoolSharedRefs {
    instances: Arc<Mutex<HashMap<InstanceKey, Arc<ManagedInstance>>>>,
    liveness: Arc<Mutex<HashMap<(String, String), UpstreamLiveness>>>,
    liveness_seq: Arc<AtomicU64>,
}

/// 监视实例退出上下文
struct WatchExitContext {
    // 实例池唯一键
    key: InstanceKey,
    // 监视目标实例编号
    instance_id: u64,
    // 定义作用域
    defined_in: String,
    // 上游名称
    upstream: String,
    // 目录连接指纹
    catalog_fp: String,
    // 标准错误尾部缓存
    stderr_tail: Arc<Mutex<VecDeque<String>>>,
}

/// 按键与实例编号条件移除实例
fn remove_instance_if_id(
    instances: &Mutex<HashMap<InstanceKey, Arc<ManagedInstance>>>,
    key: &InstanceKey,
    instance_id: u64,
) -> Option<Arc<ManagedInstance>> {
    let mut map = instances.lock();
    if map
        .get(key)
        .is_some_and(|inst| inst.instance_id == instance_id)
    {
        map.remove(key)
    } else {
        None
    }
}

/// 处理受监视实例退出事件
fn handle_watched_instance_exit(
    shared_refs: &PoolSharedRefs,
    ctx: WatchExitContext,
    manual_stop: bool,
    detail: String,
) {
    let was_present =
        remove_instance_if_id(&shared_refs.instances, &ctx.key, ctx.instance_id).is_some();
    if was_present && !manual_stop {
        let tail = snapshot_tail(&ctx.stderr_tail);
        let seq = shared_refs.liveness_seq.fetch_add(1, Ordering::AcqRel) + 1;
        shared_refs.liveness.lock().insert(
            (ctx.defined_in, ctx.upstream),
            UpstreamLiveness::Failed {
                status: UpstreamRuntimeStatus {
                    kind: "exited".into(),
                    ts: Utc::now().timestamp(),
                    message: redact_error_text(&detail),
                    stderr_tail: tail,
                },
                fingerprint: Some(ctx.catalog_fp),
                seq,
            },
        );
    }
}

/// 包装内部可变字典以支持后台监控协程回收
pub struct SharedUpstreamPool {
    paths: DataPaths,
    store: Arc<ZevanStore>,
    shared: PoolSharedRefs,
    // 单调递增实例编号器
    next_instance_id: AtomicU64,
    flight_locks: Mutex<HashMap<InstanceKey, Arc<AsyncMutex<()>>>>,
    changed_tx: mpsc::UnboundedSender<UpstreamChangedEvent>,
}

impl SharedUpstreamPool {
    pub fn new(
        paths: DataPaths,
        store: Arc<ZevanStore>,
        changed_tx: mpsc::UnboundedSender<UpstreamChangedEvent>,
    ) -> Self {
        Self {
            paths,
            store,
            shared: PoolSharedRefs {
                instances: Arc::new(Mutex::new(HashMap::new())),
                liveness: Arc::new(Mutex::new(HashMap::new())),
                liveness_seq: Arc::new(AtomicU64::new(0)),
            },
            next_instance_id: AtomicU64::new(0),
            flight_locks: Mutex::new(HashMap::new()),
            changed_tx,
        }
    }

    /// 读取当前验活状态表的单调序号快照
    pub fn current_liveness_seq(&self) -> u64 {
        self.shared.liveness_seq.load(Ordering::Acquire)
    }

    fn next_liveness_seq(&self) -> u64 {
        self.shared.liveness_seq.fetch_add(1, Ordering::AcqRel) + 1
    }

    /// 按指定选项执行一次性连接探测，探完即释放
    /// 失败时不清除 SQLite 历史工具目录缓存
    pub async fn probe_connection(
        &self,
        upstream_name: &str,
        defined_in: &str,
        def: &UpstreamDef,
        project_id: Option<&str>,
        project_root: Option<&str>,
        options: ProbeOptions,
    ) -> ProbeExecution {
        if options
            .cancel_token
            .as_ref()
            .is_some_and(CancellationToken::is_cancelled)
        {
            return ProbeExecution::Cancelled;
        }

        let start = Instant::now();
        let catalog_fp = def.catalog_fingerprint(if defined_in == "global" {
            None
        } else {
            project_root
        });
        let ctx = ExpandContext {
            project: project_id,
            project_root,
            agent: Some("test"),
        };
        let expanded = match def.expand(&ctx) {
            Ok(ex) => ex,
            Err(e) => {
                let err_msg = redact_error_text(&e.to_string());
                if options.record_liveness {
                    self.record_failure(
                        defined_in,
                        upstream_name,
                        "failed",
                        &err_msg,
                        vec![],
                        Some(&catalog_fp),
                    );
                }
                return failed_probe_execution(start, None, None, vec![], err_msg);
            }
        };

        let base_timeout = Duration::from_secs(expanded.startup_timeout_sec);
        let effective_timeout = match options.timeout_cap {
            Some(cap) => base_timeout.min(cap).max(Duration::from_secs(1)),
            None => base_timeout,
        };
        let connect_timeout = effective_timeout.min(Duration::from_secs(15));

        let handler = UpstreamClientHandler {
            upstream_name: upstream_name.to_string(),
            defined_in: defined_in.to_string(),
            project_root: project_root.map(String::from),
            catalog_fingerprint: catalog_fp.clone(),
            store: self.store.clone(),
            progress_routes: Arc::new(Mutex::new(HashMap::new())),
            changed_tx: self.changed_tx.clone(),
        };

        let stderr_tail = Arc::new(Mutex::new(VecDeque::new()));
        let log_path = self.paths.upstream_log_file(upstream_name);

        let spawn_fut = tokio::time::timeout(
            effective_timeout,
            spawn_and_handshake(
                &expanded,
                handler,
                stderr_tail.clone(),
                log_path,
                connect_timeout,
            ),
        );
        let spawned = match options.cancel_token.as_ref() {
            Some(ct) => {
                tokio::select! {
                    biased;
                    _ = ct.cancelled() => return ProbeExecution::Cancelled,
                    res = spawn_fut => res,
                }
            }
            None => spawn_fut.await,
        };

        let (service, _pid) = match spawned {
            Ok(Ok(pair)) => pair,
            Ok(Err(err_msg)) => {
                let err_msg = redact_error_text(&err_msg);
                let tail = snapshot_tail(&stderr_tail);
                if options.record_liveness {
                    self.record_failure(
                        defined_in,
                        upstream_name,
                        "failed",
                        &err_msg,
                        tail.clone(),
                        Some(&catalog_fp),
                    );
                }
                return failed_probe_execution(start, None, None, tail, err_msg);
            }
            Err(_) => {
                let timeout_secs = effective_timeout.as_secs();
                let msg = match expanded.transport {
                    TransportKind::Stdio => format!("启动与握手超时（>{timeout_secs}s）"),
                    TransportKind::Http | TransportKind::Sse => {
                        format!("连接与握手超时（>{timeout_secs}s）")
                    }
                };
                let tail = snapshot_tail(&stderr_tail);
                if options.record_liveness {
                    self.record_failure(
                        defined_in,
                        upstream_name,
                        "failed",
                        &msg,
                        tail.clone(),
                        Some(&catalog_fp),
                    );
                }
                return failed_probe_execution(start, None, None, tail, msg);
            }
        };

        let (server_info, instructions) = service
            .peer()
            .peer_info()
            .map(|info| (info.server_info.clone(), info.instructions.clone()))
            .unwrap_or((None, None));

        // 后台轻量探测共享单次总超时预算
        let tools_timeout = if options.timeout_cap.is_some() {
            effective_timeout
                .saturating_sub(start.elapsed())
                .max(Duration::from_millis(500))
        } else {
            Duration::from_secs(30)
        };
        let tools_fut = tokio::time::timeout(tools_timeout, service.peer().list_all_tools());
        let tools_outcome = match options.cancel_token.as_ref() {
            Some(ct) => {
                tokio::select! {
                    biased;
                    _ = ct.cancelled() => {
                        let mut service = service;
                        let _ = service.close().await;
                        return ProbeExecution::Cancelled;
                    }
                    res = tools_fut => res,
                }
            }
            None => tools_fut.await,
        };

        let mut service = service;
        let _ = service.close().await;

        // 落库与写回状态前二次核对取消令牌
        if options
            .cancel_token
            .as_ref()
            .is_some_and(CancellationToken::is_cancelled)
        {
            return ProbeExecution::Cancelled;
        }

        match tools_outcome {
            Ok(Ok(tools)) => {
                if options.record_liveness {
                    self.record_verified(defined_in, upstream_name, &catalog_fp);
                }
                if options.persist_catalog {
                    let catalog_scope = catalog_scope_key(defined_in);
                    let entry = CatalogEntry {
                        fingerprint: catalog_fp,
                        upstream: upstream_name.to_string(),
                        project: catalog_scope.to_string(),
                        fetched_at: Utc::now().timestamp(),
                        server_info: server_info.clone(),
                        instructions: instructions.clone(),
                        tools: tools.clone(),
                    };
                    if let Err(err) = self.store.upsert_catalog(&entry) {
                        tracing::warn!(
                            "写入上游目录缓存失败: scope={}, upstream={}, err={err}",
                            defined_in,
                            upstream_name
                        );
                    }
                    let _ = self.changed_tx.send(UpstreamChangedEvent);
                }

                ProbeExecution::Completed(Box::new(TestConnectionResult {
                    ok: true,
                    duration_ms: start.elapsed().as_millis() as i64,
                    server_info,
                    instructions,
                    tools,
                    stderr_tail: snapshot_tail(&stderr_tail),
                    error: None,
                }))
            }
            Ok(Err(e)) => {
                let msg = redact_error_text(&format!("拉取 tools/list 失败: {e}"));
                let tail = snapshot_tail(&stderr_tail);
                if options.record_liveness {
                    self.record_failure(
                        defined_in,
                        upstream_name,
                        "failed",
                        &msg,
                        tail.clone(),
                        Some(&catalog_fp),
                    );
                }
                failed_probe_execution(start, server_info, instructions, tail, msg)
            }
            Err(_) => {
                let msg = format!(
                    "拉取 tools/list 超时（>{}s）",
                    tools_timeout.as_secs().max(1)
                );
                let tail = snapshot_tail(&stderr_tail);
                if options.record_liveness {
                    self.record_failure(
                        defined_in,
                        upstream_name,
                        "failed",
                        &msg,
                        tail.clone(),
                        Some(&catalog_fp),
                    );
                }
                failed_probe_execution(start, server_info, instructions, tail, msg)
            }
        }
    }

    pub async fn call_tool(&self, params: CallUpstreamParams<'_>) -> UpstreamCallOutcome {
        let instance = match self
            .get_or_spawn_instance(
                &params.key,
                params.defined_in,
                params.def,
                params.project,
                params.project_root,
                params.agent,
            )
            .await
        {
            Ok(inst) => inst,
            Err(err_msg) => return UpstreamCallOutcome::Failed(redact_error_text(&err_msg)),
        };

        instance.touch();

        let mut req_params = CallToolRequestParams::new(params.tool_name.to_string());
        if let Some(args) = params.arguments {
            req_params.arguments = Some(args);
        }

        let registered_token = if let (Some(tok), Some(peer)) =
            (params.progress_token.clone(), params.downstream_peer)
        {
            instance.progress_routes.lock().insert(tok.clone(), peer);
            req_params.set_progress_token(tok.clone());
            Some(tok)
        } else {
            None
        };

        let call_fut = instance.peer.call_tool(req_params);
        let outcome = tokio::select! {
            biased;
            _ = params.cancel_token.cancelled() => {
                UpstreamCallOutcome::Cancelled
            }
            res = call_fut => {
                match res {
                    Ok(result) => {
                        self.record_verified(
                            params.defined_in,
                            params.key.upstream_name(),
                            &instance.catalog_fingerprint,
                        );
                        UpstreamCallOutcome::Result(result)
                    }
                    Err(err) => {
                        let err_text = redact_error_text(&err.to_string());
                        if instance.is_closed() {
                            self.evict_instance(
                                &params.key,
                                instance.instance_id,
                                "exited",
                                "上游连接或进程在调用期间断开",
                            );
                        } else if matches!(
                            err,
                            rmcp::service::ServiceError::TransportSend(_)
                                | rmcp::service::ServiceError::TransportClosed
                        ) {
                            self.evict_instance(
                                &params.key,
                                instance.instance_id,
                                "failed",
                                &err_text,
                            );
                        }
                        UpstreamCallOutcome::Failed(err_text)
                    }
                }
            }
        };

        if let Some(tok) = registered_token {
            instance.progress_routes.lock().remove(&tok);
        }

        instance.touch();
        outcome
    }

    async fn get_or_spawn_instance(
        &self,
        key: &InstanceKey,
        defined_in: &str,
        def: &UpstreamDef,
        project: Option<&str>,
        project_root: Option<&str>,
        agent: &str,
    ) -> Result<Arc<ManagedInstance>, String> {
        let runtime_fp = def.runtime_fingerprint();

        if let Some(existing) = self.get_live_instance(key, &runtime_fp) {
            return Ok(existing);
        }

        let lock = {
            let mut locks = self.flight_locks.lock();
            locks
                .entry(key.clone())
                .or_insert_with(|| Arc::new(AsyncMutex::new(())))
                .clone()
        };
        let _guard = lock.lock().await;

        if let Some(existing) = self.get_live_instance(key, &runtime_fp) {
            return Ok(existing);
        }

        let ctx = ExpandContext {
            project,
            project_root,
            agent: Some(agent),
        };
        let expanded = def
            .expand(&ctx)
            .map_err(|e| redact_error_text(&e.to_string()))?;
        let catalog_fp = def.catalog_fingerprint(if defined_in == "global" {
            None
        } else {
            project_root
        });

        let progress_routes = Arc::new(Mutex::new(HashMap::new()));
        let stderr_tail = Arc::new(Mutex::new(VecDeque::new()));
        let upstream_name = key.upstream_name().to_string();
        let handler = UpstreamClientHandler {
            upstream_name: upstream_name.clone(),
            defined_in: defined_in.to_string(),
            project_root: project_root.map(String::from),
            catalog_fingerprint: catalog_fp.clone(),
            store: self.store.clone(),
            progress_routes: progress_routes.clone(),
            changed_tx: self.changed_tx.clone(),
        };

        let log_path = self.paths.upstream_log_file(&upstream_name);
        let connect_timeout =
            Duration::from_secs(expanded.startup_timeout_sec).min(Duration::from_secs(15));
        let spawned = tokio::time::timeout(
            Duration::from_secs(expanded.startup_timeout_sec),
            spawn_and_handshake(
                &expanded,
                handler,
                stderr_tail.clone(),
                log_path,
                connect_timeout,
            ),
        )
        .await;

        let (service, pid) = match spawned {
            Ok(Ok(pair)) => pair,
            Ok(Err(err_msg)) => {
                let err_msg = redact_error_text(&err_msg);
                let tail = snapshot_tail(&stderr_tail);
                self.record_failure(
                    defined_in,
                    &upstream_name,
                    "failed",
                    &err_msg,
                    tail,
                    Some(&catalog_fp),
                );
                return Err(err_msg);
            }
            Err(_) => {
                let msg = match expanded.transport {
                    TransportKind::Stdio => format!(
                        "上游 `{upstream_name}` 启动超时（>{}s）",
                        expanded.startup_timeout_sec
                    ),
                    TransportKind::Http | TransportKind::Sse => format!(
                        "上游 `{upstream_name}` 连接超时（>{}s）",
                        expanded.startup_timeout_sec
                    ),
                };
                let tail = snapshot_tail(&stderr_tail);
                self.record_failure(
                    defined_in,
                    &upstream_name,
                    "failed",
                    &msg,
                    tail,
                    Some(&catalog_fp),
                );
                return Err(msg);
            }
        };

        self.record_verified(defined_in, &upstream_name, &catalog_fp);

        let peer = service.peer().clone();
        self.verify_catalog_on_startup(&peer, &upstream_name, defined_in, &catalog_fp)
            .await;

        let (shutdown_tx, shutdown_rx) = tokio::sync::oneshot::channel::<()>();
        let now_ts = Utc::now().timestamp();
        let instance_id = self.next_instance_id.fetch_add(1, Ordering::Relaxed) + 1;
        let watch_catalog_fp = catalog_fp.clone();
        let managed = Arc::new(ManagedInstance {
            instance_id,
            key: key.clone(),
            defined_in: defined_in.to_string(),
            runtime_fingerprint: runtime_fp,
            catalog_fingerprint: catalog_fp,
            transport: def.transport,
            pid,
            started_at: now_ts,
            last_used_at: Mutex::new(now_ts),
            last_used_instant: Mutex::new(Instant::now()),
            owner_session: key.session_id().map(String::from),
            peer,
            progress_routes,
            stderr_tail: stderr_tail.clone(),
            shutdown_tx: Mutex::new(Some(shutdown_tx)),
        });

        {
            let mut map = self.shared.instances.lock();
            map.insert(key.clone(), managed.clone());
        }

        let watch_ctx = WatchExitContext {
            key: key.clone(),
            instance_id,
            defined_in: defined_in.to_string(),
            upstream: upstream_name,
            catalog_fp: watch_catalog_fp,
            stderr_tail,
        };
        let shared_refs = self.shared.clone();

        let cancel_tok = service.cancellation_token();
        let manual_stop = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let manual_stop_flag = manual_stop.clone();
        tokio::spawn(async move {
            if shutdown_rx.await.is_ok() {
                manual_stop_flag.store(true, std::sync::atomic::Ordering::SeqCst);
                cancel_tok.cancel();
            }
        });

        tokio::spawn(async move {
            let quit = service.waiting().await;
            let detail = match quit {
                Ok(reason) => format!("上游连接退出: {reason:?}"),
                Err(join_err) => format!("上游任务异常终止: {join_err}"),
            };
            handle_watched_instance_exit(
                &shared_refs,
                watch_ctx,
                manual_stop.load(std::sync::atomic::Ordering::SeqCst),
                detail,
            );
        });

        Ok(managed)
    }

    async fn verify_catalog_on_startup(
        &self,
        peer: &Peer<RoleClient>,
        upstream_name: &str,
        defined_in: &str,
        catalog_fp: &str,
    ) {
        let Ok(Ok(fresh_tools)) =
            tokio::time::timeout(Duration::from_secs(15), peer.list_all_tools()).await
        else {
            return;
        };
        let (server_info, instructions) = peer
            .peer_info()
            .map(|info| (info.server_info.clone(), info.instructions.clone()))
            .unwrap_or((None, None));
        let catalog_scope = catalog_scope_key(defined_in);

        let needs_update = match self
            .store
            .get_catalog(upstream_name, catalog_scope, catalog_fp)
        {
            Ok(Some(existing)) => {
                let old_json = serde_json::to_vec(&existing.tools).unwrap_or_default();
                let new_json = serde_json::to_vec(&fresh_tools).unwrap_or_default();
                old_json != new_json || existing.instructions != instructions
            }
            _ => true,
        };

        if needs_update {
            let entry = CatalogEntry {
                fingerprint: catalog_fp.to_string(),
                upstream: upstream_name.to_string(),
                project: catalog_scope.to_string(),
                fetched_at: Utc::now().timestamp(),
                server_info,
                instructions,
                tools: fresh_tools,
            };
            if let Err(err) = self.store.upsert_catalog(&entry) {
                tracing::warn!(
                    "写入上游目录缓存失败: scope={}, upstream={}, err={err}",
                    defined_in,
                    upstream_name
                );
            }
            let _ = self.changed_tx.send(UpstreamChangedEvent);
        }
    }

    fn get_live_instance(
        &self,
        key: &InstanceKey,
        expected_runtime_fp: &str,
    ) -> Option<Arc<ManagedInstance>> {
        let mut map = self.shared.instances.lock();
        let inst = map.get(key)?.clone();
        if inst.is_closed() || inst.runtime_fingerprint != expected_runtime_fp {
            if let Some(removed) = map.remove(key) {
                removed.stop();
            }
            return None;
        }
        Some(inst)
    }

    /// 剔除异常实例并记录状态
    fn evict_instance(&self, key: &InstanceKey, instance_id: u64, kind: &str, reason: &str) {
        let removed = remove_instance_if_id(&self.shared.instances, key, instance_id);
        if let Some(inst) = removed {
            let tail = snapshot_tail(&inst.stderr_tail);
            self.record_failure(
                &inst.defined_in,
                key.upstream_name(),
                kind,
                reason,
                tail,
                Some(&inst.catalog_fingerprint),
            );
            inst.stop();
        }
    }

    /// 清理未持有的串行启动锁
    fn prune_idle_flight_locks<F>(&self, should_remove: F)
    where
        F: Fn(&InstanceKey) -> bool,
    {
        self.flight_locks
            .lock()
            .retain(|k, lock| !(should_remove(k) && Arc::strong_count(lock) == 1));
    }

    pub fn stop_session_instances(&self, session_id: &str) {
        let mut to_stop = Vec::new();
        {
            let mut map = self.shared.instances.lock();
            map.retain(|k, v| {
                if k.session_id() == Some(session_id) {
                    to_stop.push(v.clone());
                    false
                } else {
                    true
                }
            });
        }
        for inst in to_stop {
            inst.stop();
        }
        self.prune_idle_flight_locks(|k| k.session_id() == Some(session_id));
    }

    pub fn stop_by_display_key(&self, display_key: &str) -> ZevanResult<()> {
        let removed = {
            let mut map = self.shared.instances.lock();
            let found_key = map.keys().find(|k| k.display_key() == display_key).cloned();
            found_key.and_then(|k| map.remove(&k))
        };
        let Some(inst) = removed else {
            return Err(ZevanError::NotFound(format!(
                "实例 `{display_key}` 不在运行中"
            )));
        };
        inst.stop();
        Ok(())
    }

    /// 同步最新配置快照到运行实例池与本轮验活态
    /// - 停止已删除、已停用或 `runtime_fingerprint` 变更的运行中实例
    /// - 清理已删除、已停用或 `catalog_fingerprint` 变更的上游验活态
    ///   仅改工具过滤或显示名时保留既有验活态
    pub fn reconcile_with_config(&self, valid_fps: &HashMap<(String, String), (String, String)>) {
        let mut to_stop = Vec::new();
        {
            let mut map = self.shared.instances.lock();
            map.retain(|k, inst| {
                let lookup = (inst.defined_in.clone(), k.upstream_name().to_string());
                match valid_fps.get(&lookup) {
                    Some((runtime_fp, _))
                        if runtime_fp == &inst.runtime_fingerprint && !inst.is_closed() =>
                    {
                        true
                    }
                    _ => {
                        to_stop.push(inst.clone());
                        false
                    }
                }
            });
        }
        for inst in to_stop {
            inst.stop();
        }

        self.shared
            .liveness
            .lock()
            .retain(|lookup, lv| match valid_fps.get(lookup) {
                Some((_, catalog_fp)) => lv.fingerprint() == Some(catalog_fp.as_str()),
                None => false,
            });
    }

    /// 项目改名时停止旧实例并清理旧验活记录
    pub fn on_project_renamed(&self, old_project_id: &str) {
        let mut to_stop = Vec::new();
        {
            let mut map = self.shared.instances.lock();
            map.retain(|k, inst| {
                let belongs_to_old =
                    k.project_id() == Some(old_project_id) || inst.defined_in == old_project_id;
                if belongs_to_old {
                    to_stop.push(inst.clone());
                    false
                } else {
                    true
                }
            });
        }
        for inst in to_stop {
            inst.stop();
        }
        self.shared
            .liveness
            .lock()
            .retain(|(scope, _), _| scope != old_project_id);
        self.prune_idle_flight_locks(|k| k.project_id() == Some(old_project_id));
    }

    pub fn reap_idle_instances(
        &self,
        total_online_sessions: usize,
        online_sessions_by_project: &HashMap<String, usize>,
        idle_duration: Duration,
    ) {
        let mut to_stop = Vec::new();
        {
            let mut map = self.shared.instances.lock();
            map.retain(|k, inst| {
                if inst.is_closed() {
                    to_stop.push(inst.clone());
                    return false;
                }
                let idle_elapsed = inst.last_used_instant.lock().elapsed();
                if idle_elapsed < idle_duration {
                    return true;
                }
                match k {
                    InstanceKey::Global { .. } if total_online_sessions == 0 => {
                        to_stop.push(inst.clone());
                        false
                    }
                    InstanceKey::Project { project, .. } => {
                        let proj_sessions = online_sessions_by_project
                            .get(project)
                            .copied()
                            .unwrap_or(0);
                        if proj_sessions == 0 {
                            to_stop.push(inst.clone());
                            false
                        } else {
                            true
                        }
                    }
                    _ => true,
                }
            });
        }
        for inst in to_stop {
            inst.stop();
        }
    }

    pub fn stop_all(&self) {
        let all: Vec<Arc<ManagedInstance>> = self
            .shared
            .instances
            .lock()
            .drain()
            .map(|(_, v)| v)
            .collect();
        for inst in all {
            inst.stop();
        }
    }

    pub fn list_instances(&self) -> Vec<InstanceInfoDto> {
        let map = self.shared.instances.lock();
        let mut out = Vec::with_capacity(map.len());
        for (k, inst) in map.iter() {
            if inst.is_closed() {
                continue;
            }
            let share = match k {
                InstanceKey::Global { .. } => "global",
                InstanceKey::Project { .. } => "project",
                InstanceKey::Session { .. } => "session",
            };
            out.push(InstanceInfoDto {
                key: k.display_key(),
                upstream: k.upstream_name().to_string(),
                share: share.into(),
                defined_in: inst.defined_in.clone(),
                transport: inst.transport,
                pid: inst.pid,
                started_at: inst.started_at,
                last_used_at: *inst.last_used_at.lock(),
                owner_session: inst.owner_session.clone(),
                running: true,
            });
        }
        out.sort_by(|a, b| a.key.cmp(&b.key));
        out
    }

    pub fn count_running_instances(&self) -> usize {
        self.shared
            .instances
            .lock()
            .values()
            .filter(|i| !i.is_closed())
            .count()
    }

    pub fn has_running_instance(&self, defined_in: &str, upstream: &str) -> bool {
        self.shared.instances.lock().iter().any(|(k, i)| {
            !i.is_closed() && i.defined_in == defined_in && k.upstream_name() == upstream
        })
    }

    pub fn get_liveness(&self, defined_in: &str, upstream: &str) -> Option<UpstreamLiveness> {
        self.shared
            .liveness
            .lock()
            .get(&(defined_in.to_string(), upstream.to_string()))
            .cloned()
    }

    pub fn get_failure_status(
        &self,
        defined_in: &str,
        upstream: &str,
    ) -> Option<UpstreamRuntimeStatus> {
        self.get_liveness(defined_in, upstream)
            .and_then(|lv| lv.failure_status().cloned())
    }

    pub fn list_all_failures(&self) -> Vec<(String, String, UpstreamRuntimeStatus)> {
        self.shared
            .liveness
            .lock()
            .iter()
            .filter_map(|((scope, up), lv)| {
                lv.failure_status()
                    .map(|st| (scope.clone(), up.clone(), st.clone()))
            })
            .collect()
    }

    /// 校验序号与运行实例后写回后台异步探测结果
    /// 探测期间已有新状态或运行实例时跳过写回
    pub fn apply_startup_probe_outcome(
        &self,
        defined_in: &str,
        upstream: &str,
        catalog_fp: &str,
        probe_start_seq: u64,
        result: &TestConnectionResult,
    ) -> bool {
        let key = (defined_in.to_string(), upstream.to_string());
        if !result.ok && self.has_running_instance(defined_in, upstream) {
            return false;
        }
        let mut map = self.shared.liveness.lock();
        if let Some(existing) = map.get(&key)
            && existing.fingerprint() == Some(catalog_fp)
            && existing.seq() > probe_start_seq
        {
            return false;
        }
        let now_ts = Utc::now().timestamp();
        let next_seq = self.next_liveness_seq();
        if result.ok {
            map.insert(
                key,
                UpstreamLiveness::Verified {
                    ts: now_ts,
                    fingerprint: catalog_fp.to_string(),
                    seq: next_seq,
                },
            );
        } else {
            map.insert(
                key,
                UpstreamLiveness::Failed {
                    status: UpstreamRuntimeStatus {
                        kind: "failed".to_string(),
                        ts: now_ts,
                        message: result
                            .error
                            .as_deref()
                            .map(redact_error_text)
                            .unwrap_or_else(|| "连接探测失败".to_string()),
                        stderr_tail: result.stderr_tail.clone(),
                    },
                    fingerprint: Some(catalog_fp.to_string()),
                    seq: next_seq,
                },
            );
        }
        true
    }

    fn record_verified(&self, defined_in: &str, upstream: &str, catalog_fp: &str) {
        let seq = self.next_liveness_seq();
        self.shared.liveness.lock().insert(
            (defined_in.to_string(), upstream.to_string()),
            UpstreamLiveness::Verified {
                ts: Utc::now().timestamp(),
                fingerprint: catalog_fp.to_string(),
                seq,
            },
        );
    }

    fn record_failure(
        &self,
        defined_in: &str,
        upstream: &str,
        kind: &str,
        message: &str,
        stderr_tail: Vec<String>,
        catalog_fp: Option<&str>,
    ) {
        let seq = self.next_liveness_seq();
        self.shared.liveness.lock().insert(
            (defined_in.to_string(), upstream.to_string()),
            UpstreamLiveness::Failed {
                status: UpstreamRuntimeStatus {
                    kind: kind.to_string(),
                    ts: Utc::now().timestamp(),
                    message: redact_error_text(message),
                    stderr_tail,
                },
                fingerprint: catalog_fp.map(String::from),
                seq,
            },
        );
    }
}

pub fn build_instance_key(
    share: ShareScope,
    upstream: &str,
    project_id: Option<&str>,
    session_id: &str,
) -> InstanceKey {
    match share {
        ShareScope::Global => InstanceKey::Global {
            upstream: upstream.to_string(),
        },
        ShareScope::Project => InstanceKey::Project {
            project: project_id.unwrap_or("_global").to_string(),
            upstream: upstream.to_string(),
        },
        ShareScope::Session => InstanceKey::Session {
            session_id: session_id.to_string(),
            upstream: upstream.to_string(),
        },
    }
}

async fn spawn_and_handshake(
    expanded: &ExpandedUpstream,
    handler: UpstreamClientHandler,
    stderr_tail: Arc<Mutex<VecDeque<String>>>,
    log_path: PathBuf,
    connect_timeout: Duration,
) -> Result<
    (
        RunningService<RoleClient, UpstreamClientHandler>,
        Option<u32>,
    ),
    String,
> {
    match expanded.transport {
        TransportKind::Stdio => {
            let resolved_bin = which::which(&expanded.command)
                .map_err(|e| format!("未找到可执行命令 `{}`: {e}", expanded.command))?;

            // Windows 下 `.cmd`/`.bat` 交由 `cmd.exe /d /c` 启动
            let ext_lower = resolved_bin
                .extension()
                .and_then(|s| s.to_str())
                .map(str::to_ascii_lowercase)
                .unwrap_or_default();

            let mut cmd = if cfg!(windows) && (ext_lower == "cmd" || ext_lower == "bat") {
                let mut c = tokio::process::Command::new("cmd.exe");
                c.arg("/d").arg("/c").arg(&resolved_bin);
                c.args(&expanded.args);
                c
            } else {
                let mut c = tokio::process::Command::new(&resolved_bin);
                c.args(&expanded.args);
                c
            };

            if expanded.cwd.is_dir() {
                cmd.current_dir(&expanded.cwd);
            }
            for (k, v) in &expanded.env {
                cmd.env(k, v);
            }

            let mut wrap = CommandWrap::from(cmd);
            #[cfg(windows)]
            {
                use process_wrap::tokio::CreationFlags;
                use windows::Win32::System::Threading::CREATE_NO_WINDOW;
                wrap.wrap(CreationFlags(CREATE_NO_WINDOW));
                wrap.wrap(JobObject);
            }
            #[cfg(unix)]
            {
                use process_wrap::tokio::ProcessGroup;
                wrap.wrap(ProcessGroup::leader());
            }
            wrap.wrap(KillOnDrop);

            let (proc_transport, stderr_opt) = TokioChildProcess::builder(wrap)
                .stderr(Stdio::piped())
                .spawn()
                .map_err(|e| format!("启动进程 `{}` 失败: {e}", expanded.command))?;

            let pid = proc_transport.id();
            if let Some(stderr) = stderr_opt {
                spawn_stderr_collector(stderr, stderr_tail, log_path);
            }

            let service = handler
                .serve_with_lifecycle(proc_transport, ClientLifecycleMode::Initialize)
                .await
                .map_err(|e| redact_error_text(&format!("stdio MCP 握手失败: {e}")))?;
            Ok((service, pid))
        }
        TransportKind::Http => {
            let mut default_headers = HeaderMap::new();
            let mut custom_headers = HashMap::new();
            for (k, v) in &expanded.headers {
                let key = k.trim();
                if key.is_empty() {
                    continue;
                }
                let val = v.trim();
                let hname = HeaderName::from_bytes(key.as_bytes())
                    .map_err(|e| format!("请求头名称非法 `{key}`: {e}"))?;
                let hval =
                    HeaderValue::from_str(val).map_err(|e| format!("请求头值非法 `{key}`: {e}"))?;
                default_headers.insert(hname.clone(), hval.clone());
                custom_headers.insert(hname, hval);
            }

            let client = reqwest::Client::builder()
                .connect_timeout(connect_timeout)
                .default_headers(default_headers)
                .build()
                .map_err(|e| redact_error_text(&format!("构建 HTTP 客户端失败: {e}")))?;

            let cfg = StreamableHttpClientTransportConfig::with_uri(expanded.url.clone())
                .custom_headers(custom_headers)
                .reinit_on_expired_session(true);
            let transport = StreamableHttpClientTransport::with_client(client, cfg);

            let service = handler
                .serve_with_lifecycle(transport, ClientLifecycleMode::Initialize)
                .await
                .map_err(|e| redact_error_text(&format!("Streamable HTTP MCP 握手失败: {e}")))?;
            Ok((service, None))
        }
        TransportKind::Sse => {
            let transport = LegacySseClientTransport::connect_with_timeout(
                &expanded.url,
                &expanded.headers,
                connect_timeout,
            )
            .map_err(|e| redact_error_text(&e.to_string()))?;
            let service = handler
                .serve_with_lifecycle(transport, ClientLifecycleMode::Initialize)
                .await
                .map_err(|e| redact_error_text(&format!("SSE MCP 握手失败: {e}")))?;
            Ok((service, None))
        }
    }
}

/// 单个上游日志路径共享的文件句柄与已写入字节数
#[derive(Default)]
struct UpstreamLogState {
    file: Option<fs::File>,
    current_size: u64,
}

static UPSTREAM_LOG_REGISTRY: OnceLock<Mutex<HashMap<PathBuf, Weak<Mutex<UpstreamLogState>>>>> =
    OnceLock::new();

/// 获取指定日志路径对应的进程内共享写入锁
fn acquire_upstream_log_state(log_path: &Path) -> Arc<Mutex<UpstreamLogState>> {
    let registry = UPSTREAM_LOG_REGISTRY.get_or_init(|| Mutex::new(HashMap::new()));
    let mut map = registry.lock();
    map.retain(|_, weak| weak.strong_count() > 0);
    if let Some(existing) = map.get(log_path).and_then(Weak::upgrade) {
        return existing;
    }
    let state = Arc::new(Mutex::new(UpstreamLogState::default()));
    map.insert(log_path.to_path_buf(), Arc::downgrade(&state));
    state
}

/// 生成单个上游日志轮转历史文件路径
fn rotated_upstream_log_path(log_path: &Path) -> PathBuf {
    let mut os = log_path.as_os_str().to_os_string();
    os.push(".1");
    PathBuf::from(os)
}

/// 写入单行已脱敏日志并在达到大小上限时轮转为单份历史文件
fn append_stderr_log_line(
    log_state: &Mutex<UpstreamLogState>,
    log_path: &Path,
    max_bytes: u64,
    formatted_line: &str,
) {
    let mut state = log_state.lock();
    if state.file.is_none() {
        if let Some(parent) = log_path.parent() {
            let _ = fs::create_dir_all(parent);
        }
        state.file = OpenOptions::new()
            .create(true)
            .append(true)
            .open(log_path)
            .ok();
        state.current_size = state
            .file
            .as_ref()
            .and_then(|f| f.metadata().ok())
            .map(|m| m.len())
            .unwrap_or(0);
    }
    let line_bytes = formatted_line.as_bytes();
    let line_len = line_bytes.len() as u64;
    if state.current_size >= max_bytes
        || (state.current_size > 0 && state.current_size.saturating_add(line_len) > max_bytes)
    {
        if let Some(mut f) = state.file.take() {
            let _ = f.flush();
        }
        let rotated_path = rotated_upstream_log_path(log_path);
        if let Err(err) = fs::remove_file(&rotated_path)
            && err.kind() != std::io::ErrorKind::NotFound
        {
            tracing::warn!(
                "清理旧上游轮转日志失败: file={}, err={err}",
                rotated_path
                    .file_name()
                    .and_then(|n| n.to_str())
                    .unwrap_or("<unknown>")
            );
        }
        match fs::rename(log_path, &rotated_path) {
            Ok(()) => {
                state.file = OpenOptions::new()
                    .create(true)
                    .append(true)
                    .open(log_path)
                    .ok();
            }
            Err(err) => {
                tracing::warn!(
                    "轮转上游日志失败，回退截断原文件: file={}, err={err}",
                    log_path
                        .file_name()
                        .and_then(|n| n.to_str())
                        .unwrap_or("<unknown>")
                );
                state.file = OpenOptions::new()
                    .create(true)
                    .write(true)
                    .truncate(true)
                    .open(log_path)
                    .ok();
            }
        }
        state.current_size = state
            .file
            .as_ref()
            .and_then(|f| f.metadata().ok())
            .map(|m| m.len())
            .unwrap_or(0);
    }
    if let Some(f) = state.file.as_mut()
        && f.write_all(line_bytes).is_ok()
    {
        state.current_size = state.current_size.saturating_add(line_len);
    }
}

/// 收集子进程标准错误并脱敏写入内存尾部与轮转日志文件
fn spawn_stderr_collector(
    stderr: ChildStderr,
    tail: Arc<Mutex<VecDeque<String>>>,
    log_path: PathBuf,
) {
    let log_state = acquire_upstream_log_state(&log_path);
    tokio::spawn(async move {
        let mut reader = BufReader::new(stderr);
        let mut raw_line = Vec::new();
        loop {
            raw_line.clear();
            match reader.read_until(b'\n', &mut raw_line).await {
                Ok(0) => break,
                Ok(_) => {
                    if raw_line.ends_with(b"\n") {
                        raw_line.pop();
                    }
                    if raw_line.ends_with(b"\r") {
                        raw_line.pop();
                    }
                    let line = String::from_utf8_lossy(&raw_line);
                    let safe_line = redact_error_text(&line);
                    let ts = Utc::now().format("%Y-%m-%d %H:%M:%S");
                    let formatted = format!("[{ts}] {safe_line}\n");
                    append_stderr_log_line(
                        &log_state,
                        &log_path,
                        MAX_UPSTREAM_LOG_BYTES,
                        &formatted,
                    );
                    let mut buf = tail.lock();
                    if buf.len() >= MAX_STDERR_TAIL_LINES {
                        buf.pop_front();
                    }
                    buf.push_back(safe_line);
                }
                Err(_) => break,
            }
        }
    });
}

fn snapshot_tail(tail: &Arc<Mutex<VecDeque<String>>>) -> Vec<String> {
    tail.lock().iter().cloned().collect()
}

/// 对齐 UTF-8 字符边界并解码字节窗口，跳过截断续字节
fn decode_utf8_aligned(bytes: &[u8], skip_leading_continuations: bool) -> String {
    let mut slice = bytes;
    if skip_leading_continuations {
        let skip = slice
            .iter()
            .take_while(|&&b| (b & 0b1100_0000) == 0b1000_0000)
            .count();
        slice = &slice[skip..];
    }
    if let Ok(valid) = std::str::from_utf8(slice) {
        return valid.to_string();
    }
    let mut out = String::with_capacity(slice.len());
    let mut rest = slice;
    while !rest.is_empty() {
        match std::str::from_utf8(rest) {
            Ok(valid) => {
                out.push_str(valid);
                break;
            }
            Err(err) => {
                let valid_up_to = err.valid_up_to();
                if valid_up_to > 0
                    && let Ok(valid_prefix) = std::str::from_utf8(&rest[..valid_up_to])
                {
                    out.push_str(valid_prefix);
                }
                match err.error_len() {
                    Some(bad_len) => {
                        rest = &rest[valid_up_to + bad_len..];
                    }
                    None => break,
                }
            }
        }
    }
    out
}

/// 按固定尾部字节窗口读取单个日志文件的末尾行
fn read_file_tail_lines(path: &Path, max_lines: usize, window_bytes: u64) -> Vec<String> {
    if max_lines == 0 || window_bytes == 0 {
        return Vec::new();
    }
    let Ok(mut file) = fs::File::open(path) else {
        return Vec::new();
    };
    let Ok(meta) = file.metadata() else {
        return Vec::new();
    };
    let file_len = meta.len();
    if file_len == 0 {
        return Vec::new();
    }
    let truncated_head = if file_len > window_bytes {
        let offset = -(window_bytes as i64);
        if file.seek(SeekFrom::End(offset)).is_err() {
            return Vec::new();
        }
        true
    } else {
        false
    };
    let mut buf = Vec::with_capacity(file_len.min(window_bytes) as usize);
    if file.read_to_end(&mut buf).is_err() {
        return Vec::new();
    }
    let content = decode_utf8_aligned(&buf, truncated_head);
    let slice = if truncated_head {
        content.split_once('\n').map_or("", |(_, rest)| rest)
    } else {
        content.as_str()
    };
    let all: Vec<&str> = slice.lines().collect();
    let start = all.len().saturating_sub(max_lines);
    all[start..].iter().map(|s| (*s).to_string()).collect()
}

/// 读取指定上游日志文件的末尾 N 行
pub fn read_upstream_log_tail(paths: &DataPaths, upstream: &str, max_lines: usize) -> Vec<String> {
    if max_lines == 0 {
        return Vec::new();
    }
    let log_path = paths.upstream_log_file(upstream);
    let mut current_lines = read_file_tail_lines(&log_path, max_lines, LOG_TAIL_WINDOW_BYTES);
    if current_lines.len() < max_lines {
        let rotated_path = rotated_upstream_log_path(&log_path);
        if rotated_path.exists() {
            let need = max_lines - current_lines.len();
            let mut older = read_file_tail_lines(&rotated_path, need, LOG_TAIL_WINDOW_BYTES);
            older.append(&mut current_lines);
            return older;
        }
    }
    current_lines
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reconcile_resets_liveness_on_endpoint_change_and_keeps_same_fingerprint() {
        let dir = tempfile::tempdir().unwrap();
        let paths = DataPaths::from_root(dir.path().to_path_buf());
        paths.ensure_dirs().expect("ensure dirs");
        let store = Arc::new(ZevanStore::open(&paths.db_file).expect("open store"));
        let (tx, _rx) = mpsc::unbounded_channel();
        let pool = SharedUpstreamPool::new(paths, store, tx);

        pool.record_verified("global", "svc-a", "cat_fp_1");
        pool.record_failure(
            "global",
            "svc-b",
            "failed",
            "connection refused",
            vec![],
            Some("cat_fp_b"),
        );
        pool.record_verified("proj-x", "svc-c", "cat_fp_c");

        // 构造指纹不变、URL 变更及停用三类上游样例
        let mut valid_fps = HashMap::new();
        valid_fps.insert(
            ("global".to_string(), "svc-a".to_string()),
            ("rt_fp_a2".to_string(), "cat_fp_1".to_string()),
        );
        valid_fps.insert(
            ("global".to_string(), "svc-b".to_string()),
            ("rt_fp_b2".to_string(), "cat_fp_b_new".to_string()),
        );
        pool.reconcile_with_config(&valid_fps);

        assert!(matches!(
            pool.get_liveness("global", "svc-a"),
            Some(UpstreamLiveness::Verified { ref fingerprint, .. }) if fingerprint == "cat_fp_1"
        ));
        assert!(pool.get_liveness("global", "svc-b").is_none());
        assert!(pool.get_liveness("proj-x", "svc-c").is_none());

        // 过期失败不覆盖新手动验活，同秒后发探测生效
        let stale_seq = 0;
        let failed_res = TestConnectionResult {
            ok: false,
            duration_ms: 12,
            server_info: None,
            instructions: None,
            tools: vec![],
            stderr_tail: vec![],
            error: Some("stale timeout".into()),
        };
        let applied =
            pool.apply_startup_probe_outcome("global", "svc-a", "cat_fp_1", stale_seq, &failed_res);
        assert!(!applied);
        assert!(matches!(
            pool.get_liveness("global", "svc-a"),
            Some(UpstreamLiveness::Verified { .. })
        ));

        let fresh_seq = pool.current_liveness_seq();
        let fresh_applied =
            pool.apply_startup_probe_outcome("global", "svc-a", "cat_fp_1", fresh_seq, &failed_res);
        assert!(fresh_applied);
        assert!(matches!(
            pool.get_liveness("global", "svc-a"),
            Some(UpstreamLiveness::Failed { .. })
        ));
    }

    /// 校验旧实例退出不误删同键新实例
    #[tokio::test]
    async fn watcher_exit_of_stale_instance_preserves_newer_instance_for_same_key() {
        use rmcp::{ServerHandler, ServiceExt, model::ServerCapabilities};

        #[derive(Clone)]
        struct DummyServer;
        impl ServerHandler for DummyServer {
            fn get_info(&self) -> rmcp::model::ServerConfig {
                rmcp::model::ServerConfig::new(ServerCapabilities::builder().enable_tools().build())
            }
        }

        let dir = tempfile::tempdir().unwrap();
        let paths = DataPaths::from_root(dir.path().to_path_buf());
        paths.ensure_dirs().expect("ensure dirs");
        let store = Arc::new(ZevanStore::open(&paths.db_file).expect("open store"));
        let (tx, _rx) = mpsc::unbounded_channel();
        let pool = SharedUpstreamPool::new(paths, store, tx);

        // 构造内存模拟上游实例
        let mut servers = Vec::new();
        let mut clients = Vec::new();
        let mut managed_pair = Vec::new();
        let key = InstanceKey::Global {
            upstream: "slow-stdio".into(),
        };

        for id in [1u64, 2u64] {
            let (c_io, s_io) = tokio::io::duplex(4096);
            let srv_task = tokio::spawn(async move { DummyServer.serve(s_io).await.unwrap() });
            let cli_svc = ().serve(c_io).await.unwrap();
            let srv_svc = srv_task.await.unwrap();
            let peer = cli_svc.peer().clone();
            let (stx, _srx) = tokio::sync::oneshot::channel();
            let inst = Arc::new(ManagedInstance {
                instance_id: id,
                key: key.clone(),
                defined_in: "global".into(),
                runtime_fingerprint: format!("rt_{id}"),
                catalog_fingerprint: "cat_fp".into(),
                transport: TransportKind::Stdio,
                pid: Some(1000 + id as u32),
                started_at: Utc::now().timestamp(),
                last_used_at: Mutex::new(Utc::now().timestamp()),
                last_used_instant: Mutex::new(Instant::now()),
                owner_session: None,
                peer,
                progress_routes: Arc::new(Mutex::new(HashMap::new())),
                stderr_tail: Arc::new(Mutex::new(VecDeque::new())),
                shutdown_tx: Mutex::new(Some(stx)),
            });
            servers.push(srv_svc);
            clients.push(cli_svc);
            managed_pair.push(inst);
        }

        // 依次写入同键新旧实例
        {
            let mut map = pool.shared.instances.lock();
            map.insert(key.clone(), managed_pair[0].clone());
            map.insert(key.clone(), managed_pair[1].clone());
        }
        pool.record_verified("global", "slow-stdio", "cat_fp");

        // 模拟旧实例监视器滞后退出
        handle_watched_instance_exit(
            &pool.shared,
            WatchExitContext {
                key: key.clone(),
                instance_id: 1,
                defined_in: "global".into(),
                upstream: "slow-stdio".into(),
                catalog_fp: "cat_fp".into(),
                stderr_tail: managed_pair[0].stderr_tail.clone(),
            },
            false,
            "旧实例退出".into(),
        );
        pool.evict_instance(&key, 1, "exited", "旧实例调用失败");

        // 校验新实例与健康态保留
        {
            let map = pool.shared.instances.lock();
            let current = map.get(&key).expect("new instance must remain");
            assert_eq!(current.instance_id, 2);
        }
        assert!(matches!(
            pool.get_liveness("global", "slow-stdio"),
            Some(UpstreamLiveness::Verified { .. })
        ));

        // 触发当前实例退出并校验清理
        handle_watched_instance_exit(
            &pool.shared,
            WatchExitContext {
                key: key.clone(),
                instance_id: 2,
                defined_in: "global".into(),
                upstream: "slow-stdio".into(),
                catalog_fp: "cat_fp".into(),
                stderr_tail: managed_pair[1].stderr_tail.clone(),
            },
            false,
            "新实例异常退出".into(),
        );
        assert!(pool.shared.instances.lock().get(&key).is_none());
        assert!(matches!(
            pool.get_liveness("global", "slow-stdio"),
            Some(UpstreamLiveness::Failed { ref status, .. }) if status.kind == "exited"
        ));

        for mut c in clients {
            let _ = c.close().await;
        }
        for mut s in servers {
            let _ = s.close().await;
        }
    }

    /// 校验上游失败回传与状态记录脱敏网址凭据
    #[tokio::test]
    async fn call_tool_and_probe_redacts_url_credentials_in_errors_and_liveness() {
        let dir = tempfile::tempdir().unwrap();
        let paths = DataPaths::from_root(dir.path().to_path_buf());
        paths.ensure_dirs().expect("ensure dirs");
        let store = Arc::new(ZevanStore::open(&paths.db_file).expect("open store"));
        let (tx, _rx) = mpsc::unbounded_channel();
        let pool = SharedUpstreamPool::new(paths, store, tx);

        // 启动立即断连测试监听
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let drop_port = listener.local_addr().unwrap().port();
        let drop_ct = CancellationToken::new();
        let drop_ct_srv = drop_ct.clone();
        let drop_srv = tokio::spawn(async move {
            loop {
                tokio::select! {
                    _ = drop_ct_srv.cancelled() => break,
                    accepted = listener.accept() => {
                        let Ok((sock, _)) = accepted else { break };
                        drop(sock);
                    }
                }
            }
        });

        let secret_url = format!(
            "http://demo_user:test-secret-pass@127.0.0.1:{drop_port}/mcp?api_key=test-secret-url&k=demo_qval"
        );
        let def = UpstreamDef {
            startup_timeout_sec: Some(5),
            ..UpstreamDef::test_http(&secret_url)
        };

        let outcome = pool
            .call_tool(CallUpstreamParams {
                key: InstanceKey::Global {
                    upstream: "dead-http".into(),
                },
                defined_in: "global",
                def: &def,
                project: None,
                project_root: None,
                agent: "claude-code",
                tool_name: "ping",
                arguments: None,
                progress_token: None,
                downstream_peer: None,
                cancel_token: CancellationToken::new(),
            })
            .await;

        let UpstreamCallOutcome::Failed(err_msg) = outcome else {
            panic!("expected unreachable upstream to fail");
        };
        for secret in ["test-secret-pass", "test-secret-url", "demo_qval"] {
            assert!(
                !err_msg.contains(secret),
                "error leaked secret `{secret}`: {err_msg}"
            );
        }
        assert!(
            err_msg.contains("<REDACTED>"),
            "expected redacted placeholder in error: {err_msg}"
        );

        let status = pool
            .get_failure_status("global", "dead-http")
            .expect("failure status recorded");
        for secret in ["test-secret-pass", "test-secret-url", "demo_qval"] {
            assert!(
                !status.message.contains(secret),
                "liveness leaked secret `{secret}`: {}",
                status.message
            );
        }

        // 同步校验 SSE 传输失败脱敏
        let mut sse_def = def.clone();
        sse_def.transport = TransportKind::Sse;
        let sse_exec = pool
            .probe_connection(
                "dead-sse",
                "global",
                &sse_def,
                None,
                None,
                ProbeOptions {
                    timeout_cap: Some(Duration::from_secs(2)),
                    record_liveness: true,
                    persist_catalog: false,
                    cancel_token: None,
                },
            )
            .await;
        let ProbeExecution::Completed(res) = sse_exec else {
            panic!("expected completed probe");
        };
        let sse_err = res.error.unwrap_or_default();
        for secret in ["test-secret-pass", "test-secret-url", "demo_qval"] {
            assert!(
                !sse_err.contains(secret),
                "sse error leaked secret `{secret}`: {sse_err}"
            );
        }
        assert!(
            sse_err.contains("<REDACTED>"),
            "expected redacted placeholder in sse error: {sse_err}"
        );

        drop_ct.cancel();
        let _ = drop_srv.await;
    }

    /// 校验子进程标准错误写盘与内存尾部均已脱敏
    #[tokio::test]
    async fn stderr_collector_redacts_secrets_before_writing_disk_and_tail() {
        let dir = tempfile::tempdir().unwrap();
        let paths = DataPaths::from_root(dir.path().to_path_buf());
        paths.ensure_dirs().expect("ensure dirs");

        let log_path = paths.upstream_log_file("sec-cli");
        let stderr_tail = Arc::new(Mutex::new(VecDeque::new()));
        let mut child = tokio::process::Command::new("node")
            .arg("-e")
            .arg(
                "console.error('Authorization: Bearer sk-test-stderr-key-9988');\n\
                 console.error('connecting to postgres://app:test-stderr-pgpw@127.0.0.1:5432/db');\n\
                 console.error('normal ready message');",
            )
            .stderr(Stdio::piped())
            .spawn()
            .expect("spawn node");
        let stderr = child.stderr.take().expect("stderr pipe");
        spawn_stderr_collector(stderr, stderr_tail.clone(), log_path.clone());
        let _ = child.wait().await;

        let deadline = Instant::now() + Duration::from_secs(3);
        while snapshot_tail(&stderr_tail).len() < 3 && Instant::now() < deadline {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }

        let disk = fs::read_to_string(&log_path).expect("read log file");
        let mem = snapshot_tail(&stderr_tail).join("\n");
        assert!(disk.contains("<REDACTED>"));
        assert!(mem.contains("<REDACTED>"));
        assert!(disk.contains("normal ready message"));
        for secret in ["sk-test-stderr-key-9988", "test-stderr-pgpw"] {
            assert!(!disk.contains(secret), "disk leaked `{secret}`: {disk}");
            assert!(!mem.contains(secret), "tail leaked `{secret}`: {mem}");
        }
    }

    /// 校验上游日志文件达到 4 MiB 时轮转为 `.log.1` 且最多保留 1 份历史
    #[test]
    fn stderr_log_rotates_at_4mib_and_keeps_single_backup() {
        let dir = tempfile::tempdir().unwrap();
        let paths = DataPaths::from_root(dir.path().to_path_buf());
        paths.ensure_dirs().expect("ensure dirs");

        let log_path = paths.upstream_log_file("rot-cli");
        let rotated_path = rotated_upstream_log_path(&log_path);
        let second_rotated = PathBuf::from(format!("{}.2", log_path.to_string_lossy()));

        let log_state = acquire_upstream_log_state(&log_path);

        let chunk = format!("[2026-01-01 00:00:00] batch-1-{}\n", "a".repeat(4000));
        let lines_for_4mib = (MAX_UPSTREAM_LOG_BYTES as usize / chunk.len()) + 2;
        for _ in 0..lines_for_4mib {
            append_stderr_log_line(&log_state, &log_path, MAX_UPSTREAM_LOG_BYTES, &chunk);
        }
        drop(log_state);

        assert!(
            rotated_path.exists(),
            "expected .log.1 after crossing 4 MiB"
        );
        let active_len = fs::metadata(&log_path).unwrap().len();
        assert!(active_len <= MAX_UPSTREAM_LOG_BYTES);

        // 刚轮转后读取末尾多行应自动从 .log.1 补齐历史行
        let stitched = read_upstream_log_tail(&paths, "rot-cli", 5);
        assert_eq!(stitched.len(), 5);

        // 再次写满超过 4 MiB 时覆盖 .log.1 且不生成 .log.2
        let log_state2 = acquire_upstream_log_state(&log_path);
        let chunk2 = format!("[2026-01-01 00:01:00] batch-2-{}\n", "b".repeat(4000));
        for _ in 0..lines_for_4mib {
            append_stderr_log_line(&log_state2, &log_path, MAX_UPSTREAM_LOG_BYTES, &chunk2);
        }
        drop(log_state2);

        assert!(rotated_path.exists());
        assert!(!second_rotated.exists());
        let rotated_tail = read_file_tail_lines(&rotated_path, 3, LOG_TAIL_WINDOW_BYTES);
        assert!(rotated_tail.iter().all(|l| l.contains("batch-2-")));
    }

    /// 校验 64 KiB 尾部窗口读取大文件并安全对齐多字节 UTF-8 字符边界
    #[test]
    fn read_upstream_log_tail_uses_fixed_window_and_aligns_multibyte_utf8() {
        // 逐字节偏移切割含 2/3/4 字节 UTF-8 字符与不完整尾字节，验证零 panic 零乱码
        let sample = "中文🚀é尾行\n第二行正常".as_bytes();
        for offset in 0..sample.len() {
            let decoded = decode_utf8_aligned(&sample[offset..], offset > 0);
            assert!(
                !decoded.contains('\u{FFFD}'),
                "offset {offset} produced replacement char: {decoded}"
            );
        }
        let incomplete_tail = [b'o', b'k', 0xE4, 0xB8];
        assert_eq!(decode_utf8_aligned(&incomplete_tail, false), "ok");

        // 构造超过 64 KiB 且切点落在多字节中文与 emoji 中间的大日志文件
        let dir = tempfile::tempdir().unwrap();
        let paths = DataPaths::from_root(dir.path().to_path_buf());
        paths.ensure_dirs().expect("ensure dirs");
        let log_path = paths.upstream_log_file("big-utf8");

        let mut content = String::with_capacity(200 * 1024);
        for idx in 0..1600usize {
            content.push_str(&format!(
                "[2026-01-01 12:00:00] 行号={idx:04} 多字节载荷=数据库🚀连接正常中文校验段落\n"
            ));
        }
        assert!(content.len() as u64 > LOG_TAIL_WINDOW_BYTES * 2);
        fs::write(&log_path, content.as_bytes()).unwrap();

        let tail = read_upstream_log_tail(&paths, "big-utf8", 10);
        assert_eq!(tail.len(), 10);
        assert!(tail[0].contains("行号=1590"));
        assert!(tail[9].contains("行号=1599"));
        assert!(tail.iter().all(|l| !l.contains('\u{FFFD}')));

        // 截断头部读取全部窗口内行时，首行必须完整无腰斩残行
        let full_window = read_file_tail_lines(&log_path, 5000, LOG_TAIL_WINDOW_BYTES);
        assert!(!full_window.is_empty());
        assert!(
            full_window[0].starts_with("[2026-01-01 12:00:00] 行号="),
            "truncated head leaked partial line: {}",
            full_window[0]
        );
    }

    /// 校验并发写同路径日志轮转与 rename 失败回退截断
    #[test]
    fn stderr_log_concurrent_writers_and_rename_failure_truncate_fallback() {
        let dir = tempfile::tempdir().unwrap();
        let paths = DataPaths::from_root(dir.path().to_path_buf());
        paths.ensure_dirs().expect("ensure dirs");

        // 多线程并发写入同一路径共享锁协调轮转
        let log_path = paths.upstream_log_file("conc-cli");
        let max_bytes = 2048u64;
        let handles: Vec<_> = (0..4)
            .map(|worker| {
                let p = log_path.clone();
                std::thread::spawn(move || {
                    let state = acquire_upstream_log_state(&p);
                    for seq in 0..40 {
                        let line = format!("[w{worker}] seq={seq:02} {}\n", "x".repeat(48));
                        append_stderr_log_line(&state, &p, max_bytes, &line);
                    }
                })
            })
            .collect();
        for h in handles {
            h.join().unwrap();
        }
        assert!(fs::metadata(&log_path).unwrap().len() <= max_bytes);
        assert!(rotated_upstream_log_path(&log_path).exists());

        // 构造 rename 目标为非空目录模拟 Windows 改名失败，验证回退截断防止无界膨胀
        let blocked_log = paths.upstream_log_file("blocked-rot");
        let blocked_rot = rotated_upstream_log_path(&blocked_log);
        fs::create_dir_all(&blocked_rot).unwrap();
        fs::write(blocked_rot.join("keep"), b"busy").unwrap();

        let state = acquire_upstream_log_state(&blocked_log);
        for seq in 0..20 {
            let line = format!("fallback-line-{seq:02}-{}\n", "y".repeat(64));
            append_stderr_log_line(&state, &blocked_log, 256, &line);
        }
        drop(state);

        let final_len = fs::metadata(&blocked_log).unwrap().len();
        assert!(
            final_len <= 256,
            "rename failure fallback must cap file size, got {final_len}"
        );
        let content = fs::read_to_string(&blocked_log).unwrap();
        assert!(content.contains("fallback-line-19-"));
    }
}
