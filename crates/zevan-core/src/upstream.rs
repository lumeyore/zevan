//! Upstream transport launching, connectivity probing, instance pooling, and lifecycle control.

use std::{
    collections::{HashMap, HashSet, VecDeque},
    fs,
    sync::{
        Arc,
        atomic::{AtomicU64, Ordering},
    },
    time::{Duration, Instant},
};

use chrono::Utc;
use parking_lot::Mutex;
#[expect(deprecated, reason = "compatible with MCP 2025-03-26 roots capability")]
use rmcp::model::{ListRootsResult, Root};
use rmcp::{
    ClientHandler, ErrorData as McpError, Peer, RoleClient, RoleServer,
    model::{
        CallToolRequest, CallToolRequestParams, CallToolResult, ClientCapabilities, ClientConfig,
        ClientRequest, ElicitRequestParams, ElicitResult, ErrorCode, GetPromptRequest,
        GetPromptRequestParams, GetPromptResult, Implementation, ProgressNotificationParam,
        ProgressToken, ReadResourceRequest, ReadResourceRequestParams, ReadResourceResult,
        ServerResult, Tool,
    },
    service::{NotificationContext, PeerRequestOptions, RequestContext},
};
use serde::Serialize;
use tokio::sync::{Mutex as AsyncMutex, Notify, mpsc};
use tokio_util::sync::CancellationToken;
use url::Url;

use crate::{
    api::dto::UpstreamStatus,
    config::{
        ConfigSnapshot, DEFAULT_IDLE_SLEEP_SEC, DataPaths, ExpandContext, ManagedRuntimeKind,
        ShareScope, SleepPolicy, TransportKind, UpstreamDef, catalog_scope_key,
    },
    error::{ZevanError, ZevanResult},
    managed::{
        DEFAULT_SERVICE_LOG_CAPACITY, LifecycleState, ManagedRuntimeManager,
        ServiceLifecycleSnapshot, ServiceLogStore,
    },
    process_memory::{
        ProcessTreeHandle, ProcessTreeTarget, sample_memory_batch,
        sample_process_trees_memory_bytes,
    },
    redact::redact_error_text,
    store::{CatalogEntry, ZevanStore},
    upstream_log::snapshot_tail,
    upstream_transport::{list_upstream_tools_bounded, spawn_and_handshake},
};

pub(crate) use crate::upstream_log::{read_upstream_log_tail, truncate_upstream_log};

/// Unique key identifying a pooled upstream instance.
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

/// Event signaling upstream catalog changes to trigger view recomputation and `list_changed`.
#[derive(Debug, Clone, Copy)]
pub struct UpstreamChangedEvent;

/// Progress routing and idle-timer reset handle for an in-flight upstream request.
#[derive(Clone)]
pub(crate) struct ProgressRoute {
    pub downstream_peer: Option<Peer<RoleServer>>,
    pub downstream_token: Option<ProgressToken>,
    pub idle_reset: Arc<Notify>,
}

/// RAII guard that removes a progress route entry on any exit path.
struct ProgressRouteGuard {
    routes: Arc<Mutex<HashMap<ProgressToken, ProgressRoute>>>,
    token: ProgressToken,
}

impl Drop for ProgressRouteGuard {
    fn drop(&mut self) {
        self.routes.lock().remove(&self.token);
    }
}

/// Upstream-side MCP `ClientHandler` implementation.
#[derive(Clone)]
pub(crate) struct UpstreamClientHandler {
    upstream_name: String,
    defined_in: String,
    project_root: Option<String>,
    catalog_fingerprint: String,
    store: Arc<ZevanStore>,
    progress_routes: Arc<Mutex<HashMap<ProgressToken, ProgressRoute>>>,
    changed_tx: mpsc::UnboundedSender<UpstreamChangedEvent>,
}

#[expect(deprecated, reason = "compatible with MCP 2025-03-26 roots capability")]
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
        mut params: ProgressNotificationParam,
        _context: NotificationContext<RoleClient>,
    ) {
        let route = {
            let routes = self.progress_routes.lock();
            routes.get(&params.progress_token).cloned()
        };
        if let Some(route) = route {
            route.idle_reset.notify_one();
            if let (Some(peer), Some(downstream_token)) =
                (route.downstream_peer, route.downstream_token)
            {
                params.progress_token = downstream_token;
                let _ = peer.notify_progress(params).await;
            }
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
            if let Ok(tools) = list_upstream_tools_bounded(&peer, &upstream).await {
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
                        "failed to write upstream catalog cache: scope={}, upstream={}, err={err}",
                        defined_in,
                        upstream
                    );
                }
                let _ = tx.send(UpstreamChangedEvent);
            }
        });
    }
}

pub(crate) struct ManagedInstance {
    // Process-unique instance sequence ID
    pub instance_id: u64,
    pub defined_in: String,
    pub runtime_fingerprint: String,
    pub catalog_fingerprint: String,
    pub transport: TransportKind,
    pub pid: Option<u32>,
    pub process_tree: Option<Arc<ProcessTreeHandle>>,
    pub started_at: i64,
    pub last_used_at: Mutex<i64>,
    pub last_used_instant: Mutex<Instant>,
    pub owner_session: Option<String>,
    pub peer: Peer<RoleClient>,
    pub progress_routes: Arc<Mutex<HashMap<ProgressToken, ProgressRoute>>>,
    pub stderr_tail: Arc<Mutex<VecDeque<String>>>,
    shutdown_tx: Mutex<Option<tokio::sync::oneshot::Sender<()>>>,
}

impl ManagedInstance {
    pub(crate) fn touch(&self) {
        *self.last_used_at.lock() = Utc::now().timestamp();
        *self.last_used_instant.lock() = Instant::now();
    }

    pub(crate) fn is_closed(&self) -> bool {
        self.peer.is_transport_closed()
    }

    pub(crate) fn stop(&self) {
        if let Some(tx) = self.shutdown_tx.lock().take() {
            let _ = tx.send(());
        }
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(rename = "InstanceInfo"))]
pub struct InstanceInfoDto {
    pub key: String,
    pub upstream: String,
    #[cfg_attr(test, ts(as = "ShareScope"))]
    pub share: String,
    pub defined_in: String,
    pub transport: TransportKind,
    pub pid: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub container_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub runtime: Option<ManagedRuntimeKind>,
    pub managed: bool,
    pub started_at: i64,
    pub last_used_at: i64,
    pub owner_session: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional = nullable))]
    pub client_name: Option<String>,
    pub running: bool,
}

#[derive(Debug, Clone, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct UpstreamRuntimeStatus {
    /// `"failed"` | `"exited"`
    pub kind: String,
    pub ts: i64,
    pub message: String,
    pub stderr_tail: Vec<String>,
}

/// In-memory connectivity state of an upstream for the current process lifecycle.
///
/// Stored only in memory and cleared automatically on restart.
#[derive(Debug, Clone)]
pub enum UpstreamLiveness {
    /// Connectivity verified during this run via test, probe, or live call.
    Verified {
        /// Unix timestamp in seconds of the latest successful verification.
        ts: i64,
        /// Connection fingerprint at verification time; invalidated on config change.
        fingerprint: String,
        /// Process-local monotonically increasing write sequence number.
        seq: u64,
    },
    /// Latest connection, probe, or runtime failure during this run.
    Failed {
        status: UpstreamRuntimeStatus,
        /// Connection fingerprint at failure time; reset on config change.
        fingerprint: Option<String>,
        /// Process-local monotonically increasing write sequence number.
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

/// Resolves the display status of an upstream service.
pub(crate) fn resolve_upstream_status(
    enabled: bool,
    running_count: usize,
    liveness: Option<&UpstreamLiveness>,
    has_catalog: bool,
) -> UpstreamStatus {
    if !enabled {
        UpstreamStatus::Disabled
    } else if running_count > 0 {
        UpstreamStatus::Running
    } else if let Some(status) = liveness.and_then(|lv| lv.failure_status()) {
        if status.kind == "exited" {
            UpstreamStatus::Exited
        } else {
            UpstreamStatus::Failed
        }
    } else if matches!(liveness, Some(UpstreamLiveness::Verified { .. })) && has_catalog {
        UpstreamStatus::Ready
    } else if has_catalog {
        UpstreamStatus::Standby
    } else {
        UpstreamStatus::Unprobed
    }
}

/// Constructs a failed probe execution result.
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

/// Options controlling connectivity probe behavior.
#[derive(Debug, Clone, Default)]
pub struct ProbeOptions {
    /// Optional overall timeout cap for a single probe (`None` uses upstream timeout).
    pub timeout_cap: Option<Duration>,
    /// Whether to record the probe outcome directly in the runtime `liveness` table.
    pub record_liveness: bool,
    /// Whether to persist discovered tool catalogs and emit change events directly.
    pub persist_catalog: bool,
    /// Optional cancellation token to abort the probe on shutdown or staleness.
    pub cancel_token: Option<CancellationToken>,
}

/// Outcome of a background probe execution distinguishing completion from cancellation.
pub enum ProbeExecution {
    Completed(Box<TestConnectionResult>),
    Cancelled,
}

#[derive(Debug, Clone, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct TestConnectionResult {
    pub ok: bool,
    pub duration_ms: i64,
    #[cfg_attr(test, ts(type = "{ name: string; version: string } | null"))]
    pub server_info: Option<Implementation>,
    pub instructions: Option<String>,
    #[cfg_attr(test, ts(type = "Array<{ name: string; description?: string }>"))]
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
    pub idle_timeout: Duration,
}

/// Target instance and call context for forwarding a single upstream RPC request.
pub struct PeerForwardTarget<'a> {
    pub key: InstanceKey,
    pub defined_in: &'a str,
    pub def: &'a UpstreamDef,
    pub project: Option<&'a str>,
    pub project_root: Option<&'a str>,
    pub agent: &'a str,
    pub progress_token: Option<ProgressToken>,
    pub downstream_peer: Option<Peer<RoleServer>>,
    pub cancel_token: CancellationToken,
    pub idle_timeout: Duration,
}

pub enum UpstreamCallOutcome {
    Result(CallToolResult),
    Failed(String),
    Cancelled,
    TimedOut(Duration),
}

enum UpstreamRawOutcome {
    Response(Box<ServerResult>, Arc<ManagedInstance>),
    Failed(String),
    Cancelled,
    TimedOut(Duration),
}

/// Callback invoked when an upstream begins waking up.
pub(crate) type UpstreamWakingCallback = Arc<dyn Fn(&str, &str) + Send + Sync>;

/// Callback invoked when an upstream transitions to a failed state.
pub(crate) type UpstreamFailureCallback = Arc<dyn Fn() + Send + Sync>;

/// Shared internal state references of `SharedUpstreamPool`.
#[derive(Clone)]
struct PoolSharedRefs {
    instances: Arc<Mutex<HashMap<InstanceKey, Arc<ManagedInstance>>>>,
    liveness: Arc<Mutex<HashMap<(String, String), UpstreamLiveness>>>,
    liveness_seq: Arc<AtomicU64>,
    failure_cb: Arc<Mutex<Option<UpstreamFailureCallback>>>,
}

impl PoolSharedRefs {
    fn notify_failure(&self) {
        if let Some(cb) = self.failure_cb.lock().clone() {
            cb();
        }
    }
}

/// Context passed to an instance exit watcher.
struct WatchExitContext {
    // Unique instance pool key
    key: InstanceKey,
    // Watched instance sequence ID
    instance_id: u64,
    // Defining upstream scope
    defined_in: String,
    // Upstream name
    upstream: String,
    // Catalog connection fingerprint
    catalog_fp: String,
    // Stderr tail ring buffer
    stderr_tail: Arc<Mutex<VecDeque<String>>>,
}

/// Conditionally removes an instance from the pool only if its instance ID matches.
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

/// Handles an exit notification from a watched upstream instance.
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
        shared_refs.notify_failure();
    }
}

type MemorySampleSnapshot = (Option<u64>, HashMap<(String, String), Option<u64>>);

const MEMORY_SAMPLE_CACHE_TTL: Duration = Duration::from_millis(1500);

/// Coalesces concurrent running-memory samples and reuses snapshots within a short TTL.
struct MemorySampleCache {
    ttl: Duration,
    flight: AsyncMutex<()>,
    state: Mutex<(u64, Option<(Instant, MemorySampleSnapshot)>)>,
}

impl MemorySampleCache {
    fn new(ttl: Duration) -> Self {
        Self {
            ttl,
            flight: AsyncMutex::new(()),
            state: Mutex::new((0, None)),
        }
    }

    fn get_fresh(&self) -> Option<MemorySampleSnapshot> {
        let guard = self.state.lock();
        guard
            .1
            .as_ref()
            .filter(|(ts, _)| ts.elapsed() < self.ttl)
            .map(|(_, snap)| snap.clone())
    }

    fn invalidate(&self) {
        let mut guard = self.state.lock();
        guard.0 = guard.0.wrapping_add(1);
        guard.1 = None;
    }

    async fn get_or_sample<F, Fut>(&self, sample_fn: F) -> MemorySampleSnapshot
    where
        F: FnOnce() -> Fut,
        Fut: std::future::Future<Output = MemorySampleSnapshot>,
    {
        if let Some(snap) = self.get_fresh() {
            return snap;
        }
        let _flight = self.flight.lock().await;
        if let Some(snap) = self.get_fresh() {
            return snap;
        }
        let gen_before = self.state.lock().0;
        let snap = sample_fn().await;
        let mut guard = self.state.lock();
        if guard.0 == gen_before {
            guard.1 = Some((Instant::now(), snap.clone()));
        }
        snap
    }
}

/// Shared upstream instance pool supporting background watcher eviction and lifecycle control.
pub struct SharedUpstreamPool {
    paths: DataPaths,
    store: Arc<ZevanStore>,
    shared: PoolSharedRefs,
    // Monotonic instance ID generator
    next_instance_id: AtomicU64,
    flight_locks: Mutex<HashMap<InstanceKey, Arc<AsyncMutex<()>>>>,
    changed_tx: mpsc::UnboundedSender<UpstreamChangedEvent>,
    /// Per-service in-memory log ring buffer.
    service_logs: Arc<ServiceLogStore>,
    /// Managed HTTP/SSE local process and container runtime manager.
    managed_runtime: Arc<ManagedRuntimeManager>,
    /// Set of STDIO services currently in explicit or idle sleep state.
    sleeping_stdio: Mutex<HashSet<(String, String)>>,
    /// Callback broadcast when a service starts waking.
    waking_cb: Mutex<Option<UpstreamWakingCallback>>,
    /// Short-TTL coalescing cache for running process and container memory snapshots.
    memory_cache: MemorySampleCache,
}

impl SharedUpstreamPool {
    pub fn new(
        paths: DataPaths,
        store: Arc<ZevanStore>,
        changed_tx: mpsc::UnboundedSender<UpstreamChangedEvent>,
    ) -> Self {
        let service_logs = Arc::new(ServiceLogStore::new(DEFAULT_SERVICE_LOG_CAPACITY));
        let managed_runtime = Arc::new(ManagedRuntimeManager::new(
            paths.clone(),
            service_logs.clone(),
            CancellationToken::new(),
        ));
        Self::new_with_runtime(paths, store, changed_tx, service_logs, managed_runtime)
    }

    /// Constructs an upstream pool with injected shared log store and managed runtime manager.
    pub fn new_with_runtime(
        paths: DataPaths,
        store: Arc<ZevanStore>,
        changed_tx: mpsc::UnboundedSender<UpstreamChangedEvent>,
        service_logs: Arc<ServiceLogStore>,
        managed_runtime: Arc<ManagedRuntimeManager>,
    ) -> Self {
        Self {
            paths,
            store,
            shared: PoolSharedRefs {
                instances: Arc::new(Mutex::new(HashMap::new())),
                liveness: Arc::new(Mutex::new(HashMap::new())),
                liveness_seq: Arc::new(AtomicU64::new(0)),
                failure_cb: Arc::new(Mutex::new(None)),
            },
            next_instance_id: AtomicU64::new(0),
            flight_locks: Mutex::new(HashMap::new()),
            changed_tx,
            service_logs,
            managed_runtime,
            sleeping_stdio: Mutex::new(HashSet::new()),
            waking_cb: Mutex::new(None),
            memory_cache: MemorySampleCache::new(MEMORY_SAMPLE_CACHE_TTL),
        }
    }

    /// Registers the upstream waking broadcast callback.
    pub fn set_waking_callback(&self, cb: UpstreamWakingCallback) {
        *self.waking_cb.lock() = Some(cb);
    }

    /// Registers the upstream failure notification callback.
    pub fn set_failure_callback(&self, cb: UpstreamFailureCallback) {
        *self.shared.failure_cb.lock() = Some(cb);
    }

    /// Emits the waking callback for the given upstream.
    fn emit_waking(&self, scope: &str, name: &str) {
        if let Some(cb) = self.waking_cb.lock().clone() {
            cb(scope, name);
        }
    }

    /// Returns a reference to the service log store.
    pub fn service_logs(&self) -> &Arc<ServiceLogStore> {
        &self.service_logs
    }

    /// Returns a reference to the managed runtime manager.
    pub fn managed_runtime(&self) -> &Arc<ManagedRuntimeManager> {
        &self.managed_runtime
    }

    /// Returns the current monotonic sequence number of the liveness table.
    pub fn current_liveness_seq(&self) -> u64 {
        self.shared.liveness_seq.load(Ordering::Acquire)
    }

    fn next_liveness_seq(&self) -> u64 {
        self.shared.liveness_seq.fetch_add(1, Ordering::AcqRel) + 1
    }

    /// Performs a one-shot connectivity probe and tears down the temporary connection afterward.
    /// Failures preserve any existing cached tool catalog in SQLite.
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
        let fail = |info, inst, tail: Vec<String>, err: String| -> ProbeExecution {
            if options.record_liveness {
                self.record_failure(
                    defined_in,
                    upstream_name,
                    "failed",
                    &err,
                    tail.clone(),
                    Some(&catalog_fp),
                );
            }
            failed_probe_execution(start, info, inst, tail, err)
        };
        let service_data_dir_path = self.paths.service_data_dir(defined_in, upstream_name);
        if def.transport == TransportKind::Stdio
            && def.uses_service_data_dir()
            && let Err(err) = fs::create_dir_all(&service_data_dir_path)
        {
            let err_msg = redact_error_text(&format!(
                "failed to create service data directory `{}`: {err}",
                service_data_dir_path.display()
            ));
            return fail(None, None, vec![], err_msg);
        }
        let service_data_dir = service_data_dir_path.to_string_lossy().replace('\\', "/");
        if def.is_managed() && options.timeout_cap.is_none() {
            let scope_cb = defined_in.to_string();
            let name_cb = upstream_name.to_string();
            if let Err(err_msg) = self
                .managed_runtime
                .ensure_running(
                    defined_in,
                    upstream_name,
                    def,
                    project_id,
                    project_root,
                    || {
                        self.emit_waking(&scope_cb, &name_cb);
                    },
                )
                .await
            {
                return fail(None, None, vec![], redact_error_text(&err_msg));
            }
        }
        let ctx = ExpandContext {
            project: project_id,
            project_root,
            agent: Some("test"),
            service_data_dir: Some(&service_data_dir),
        };
        let expanded = match def.expand(&ctx) {
            Ok(ex) => ex,
            Err(e) => return fail(None, None, vec![], redact_error_text(&e.to_string())),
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
        let log_path = self.paths.upstream_log_file(defined_in, upstream_name);

        let spawn_fut = tokio::time::timeout(
            effective_timeout,
            spawn_and_handshake(
                &expanded,
                handler,
                stderr_tail.clone(),
                log_path,
                Some((
                    self.service_logs.clone(),
                    defined_in.to_string(),
                    upstream_name.to_string(),
                )),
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

        let (service, _pid, _process_tree) = match spawned {
            Ok(Ok(pair)) => pair,
            Ok(Err(err_msg)) => {
                return fail(
                    None,
                    None,
                    snapshot_tail(&stderr_tail),
                    redact_error_text(&err_msg),
                );
            }
            Err(_) => {
                let timeout_secs = effective_timeout.as_secs();
                let kind = match expanded.transport {
                    TransportKind::Stdio => "startup",
                    TransportKind::Http | TransportKind::Sse => "connection",
                };
                let msg = format!("{kind} and handshake timed out (>{timeout_secs}s)");
                return fail(None, None, snapshot_tail(&stderr_tail), msg);
            }
        };

        let (server_info, instructions) = service
            .peer()
            .peer_info()
            .map(|info| (info.server_info.clone(), info.instructions.clone()))
            .unwrap_or((None, None));

        // Share a single overall timeout budget during lightweight background probes
        let tools_timeout = if options.timeout_cap.is_some() {
            effective_timeout
                .saturating_sub(start.elapsed())
                .max(Duration::from_millis(500))
        } else {
            Duration::from_secs(30)
        };
        let tools_fut = tokio::time::timeout(
            tools_timeout,
            list_upstream_tools_bounded(service.peer(), upstream_name),
        );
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

        // Re-check cancellation token before persisting catalog or updating liveness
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
                            "failed to write upstream catalog cache: scope={}, upstream={}, err={err}",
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
                let msg = redact_error_text(&format!("failed to fetch tools/list: {e}"));
                fail(server_info, instructions, snapshot_tail(&stderr_tail), msg)
            }
            Err(_) => {
                let msg = format!(
                    "fetching tools/list timed out (>{}s)",
                    tools_timeout.as_secs().max(1)
                );
                fail(server_info, instructions, snapshot_tail(&stderr_tail), msg)
            }
        }
    }

    /// Returns the total count of active progress routes across all running instances.
    pub fn active_progress_route_count(&self) -> usize {
        let instances: Vec<Arc<ManagedInstance>> =
            self.shared.instances.lock().values().cloned().collect();
        instances
            .iter()
            .map(|inst| inst.progress_routes.lock().len())
            .sum()
    }

    /// Sends a cancellable upstream RPC request with progress routing and idle timeout tracking.
    async fn send_upstream_request(
        &self,
        target: PeerForwardTarget<'_>,
        request: ClientRequest,
    ) -> UpstreamRawOutcome {
        let instance = match self
            .get_or_spawn_instance(
                &target.key,
                target.defined_in,
                target.def,
                target.project,
                target.project_root,
                target.agent,
            )
            .await
        {
            Ok(inst) => inst,
            Err(err_msg) => return UpstreamRawOutcome::Failed(redact_error_text(&err_msg)),
        };

        instance.touch();

        let mut handle = match instance
            .peer
            .send_cancellable_request(request, PeerRequestOptions::no_options())
            .await
        {
            Ok(h) => h,
            Err(err) => {
                let err_text = self.handle_request_service_error(&target.key, &instance, err);
                return UpstreamRawOutcome::Failed(err_text);
            }
        };

        let idle_reset = Arc::new(Notify::new());
        let route_token = handle.progress_token.clone();
        instance.progress_routes.lock().insert(
            route_token.clone(),
            ProgressRoute {
                downstream_peer: target.downstream_peer,
                downstream_token: target.progress_token,
                idle_reset: idle_reset.clone(),
            },
        );
        let _route_guard = ProgressRouteGuard {
            routes: instance.progress_routes.clone(),
            token: route_token,
        };

        enum WaitOutcome {
            Response(Box<Result<ServerResult, rmcp::ServiceError>>),
            Cancelled,
            TimedOut,
        }

        let idle_timeout = target.idle_timeout;
        let idle_sleep = tokio::time::sleep(idle_timeout);
        tokio::pin!(idle_sleep);

        let wait_outcome = loop {
            tokio::select! {
                biased;
                _ = target.cancel_token.cancelled() => {
                    break WaitOutcome::Cancelled;
                }
                res = &mut handle.rx => {
                    let unwrapped = match res {
                        Ok(inner) => inner,
                        Err(_) => Err(rmcp::ServiceError::TransportClosed),
                    };
                    break WaitOutcome::Response(Box::new(unwrapped));
                }
                _ = idle_reset.notified() => {
                    idle_sleep
                        .as_mut()
                        .reset(tokio::time::Instant::now() + idle_timeout);
                }
                _ = &mut idle_sleep => {
                    break WaitOutcome::TimedOut;
                }
            }
        };

        let outcome = match wait_outcome {
            WaitOutcome::Cancelled => {
                let _ = handle
                    .cancel(Some("cancelled by downstream".to_string()))
                    .await;
                UpstreamRawOutcome::Cancelled
            }
            WaitOutcome::TimedOut => {
                let _ = handle
                    .cancel(Some("upstream idle timeout".to_string()))
                    .await;
                UpstreamRawOutcome::TimedOut(idle_timeout)
            }
            WaitOutcome::Response(resp_box) => match *resp_box {
                Ok(resp) => UpstreamRawOutcome::Response(Box::new(resp), instance.clone()),
                Err(err) => {
                    let err_text = self.handle_request_service_error(&target.key, &instance, err);
                    UpstreamRawOutcome::Failed(err_text)
                }
            },
        };

        instance.touch();
        if target.def.is_managed() {
            self.managed_runtime
                .touch(target.defined_in, target.key.upstream_name());
        }
        outcome
    }

    /// Redacts an upstream service error and evicts the instance on transport disconnect.
    fn handle_request_service_error(
        &self,
        key: &InstanceKey,
        instance: &ManagedInstance,
        err: rmcp::ServiceError,
    ) -> String {
        let err_text = redact_error_text(&err.to_string());
        if instance.is_closed() {
            self.evict_instance(
                key,
                instance.instance_id,
                "exited",
                "upstream connection or process disconnected during call",
            );
        } else if matches!(
            err,
            rmcp::service::ServiceError::TransportSend(_)
                | rmcp::service::ServiceError::TransportClosed
        ) {
            self.evict_instance(key, instance.instance_id, "failed", &err_text);
        }
        err_text
    }

    pub async fn call_tool(&self, params: CallUpstreamParams<'_>) -> UpstreamCallOutcome {
        let mut req_params = CallToolRequestParams::new(params.tool_name.to_string());
        if let Some(args) = params.arguments {
            req_params.arguments = Some(args);
        }
        let target = PeerForwardTarget {
            key: params.key.clone(),
            defined_in: params.defined_in,
            def: params.def,
            project: params.project,
            project_root: params.project_root,
            agent: params.agent,
            progress_token: params.progress_token,
            downstream_peer: params.downstream_peer,
            cancel_token: params.cancel_token,
            idle_timeout: params.idle_timeout,
        };
        let req = ClientRequest::CallToolRequest(CallToolRequest::new(req_params));
        match self.send_upstream_request(target, req).await {
            UpstreamRawOutcome::Response(resp, instance) => match *resp {
                ServerResult::CallToolResult(result) => {
                    self.record_verified(
                        params.defined_in,
                        params.key.upstream_name(),
                        &instance.catalog_fingerprint,
                    );
                    UpstreamCallOutcome::Result(result)
                }
                _ => UpstreamCallOutcome::Failed("unexpected tool call response type".into()),
            },
            UpstreamRawOutcome::Failed(err_text) => UpstreamCallOutcome::Failed(err_text),
            UpstreamRawOutcome::Cancelled => UpstreamCallOutcome::Cancelled,
            UpstreamRawOutcome::TimedOut(timeout) => UpstreamCallOutcome::TimedOut(timeout),
        }
    }

    /// Forwards a resource read request sharing progress routing, cancellation, and idle timeout.
    pub async fn read_resource(
        &self,
        target: PeerForwardTarget<'_>,
        params: ReadResourceRequestParams,
    ) -> Result<ReadResourceResult, String> {
        let req = ClientRequest::ReadResourceRequest(ReadResourceRequest::new(params));
        match self.send_upstream_request(target, req).await {
            UpstreamRawOutcome::Response(resp, _) => match *resp {
                ServerResult::ReadResourceResult(res) => Ok(res),
                _ => Err("upstream returned unexpected resource response type".into()),
            },
            UpstreamRawOutcome::Failed(err_text) => Err(err_text),
            UpstreamRawOutcome::Cancelled => Err("request cancelled".into()),
            UpstreamRawOutcome::TimedOut(timeout) => Err(format!(
                "UPSTREAM_TIMEOUT: upstream returned no result or progress within {}ms",
                timeout.as_millis()
            )),
        }
    }

    /// Forwards a prompt get request sharing progress routing, cancellation, and idle timeout.
    pub async fn get_prompt(
        &self,
        target: PeerForwardTarget<'_>,
        params: GetPromptRequestParams,
    ) -> Result<GetPromptResult, String> {
        let req = ClientRequest::GetPromptRequest(GetPromptRequest::new(params));
        match self.send_upstream_request(target, req).await {
            UpstreamRawOutcome::Response(resp, _) => match *resp {
                ServerResult::GetPromptResult(res) => Ok(res),
                _ => Err("upstream returned unexpected prompt response type".into()),
            },
            UpstreamRawOutcome::Failed(err_text) => Err(err_text),
            UpstreamRawOutcome::Cancelled => Err("request cancelled".into()),
            UpstreamRawOutcome::TimedOut(timeout) => Err(format!(
                "UPSTREAM_TIMEOUT: upstream returned no result or progress within {}ms",
                timeout.as_millis()
            )),
        }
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
        let fp_root = if defined_in == "global" {
            None
        } else {
            project_root
        };
        let runtime_fp = def.runtime_fingerprint(fp_root);

        if let Some(existing) = self.get_live_instance(key, &runtime_fp) {
            if !def.is_managed()
                || self
                    .managed_runtime
                    .is_running(defined_in, key.upstream_name())
            {
                return Ok(existing);
            }
            // Drop stale client connection when the managed host slept or restarted
            let _ = self.shared.instances.lock().remove(key);
            existing.stop();
        }

        let lock = {
            let mut locks = self.flight_locks.lock();
            locks
                .entry(key.clone())
                .or_insert_with(|| Arc::new(AsyncMutex::new(())))
                .clone()
        };
        let _guard = lock.lock().await;

        if let Some(existing) = self.get_live_instance(key, &runtime_fp)
            && (!def.is_managed()
                || self
                    .managed_runtime
                    .is_running(defined_in, key.upstream_name()))
        {
            return Ok(existing);
        }

        let upstream_name = key.upstream_name().to_string();
        if def.is_managed() {
            let scope_cb = defined_in.to_string();
            let name_cb = upstream_name.clone();
            self.managed_runtime
                .ensure_running(
                    defined_in,
                    &upstream_name,
                    def,
                    project,
                    project_root,
                    || {
                        self.emit_waking(&scope_cb, &name_cb);
                    },
                )
                .await?;
        } else if def.transport == TransportKind::Stdio {
            let was_sleeping = self
                .sleeping_stdio
                .lock()
                .remove(&(defined_in.to_string(), upstream_name.clone()));
            if was_sleeping || !self.has_running_instance(defined_in, &upstream_name) {
                self.emit_waking(defined_in, &upstream_name);
            }
        }

        let service_data_dir_path = self.paths.service_data_dir(defined_in, &upstream_name);
        if def.transport == TransportKind::Stdio
            && def.uses_service_data_dir()
            && let Err(err) = fs::create_dir_all(&service_data_dir_path)
        {
            let err_msg = redact_error_text(&format!(
                "failed to create service data directory `{}`: {err}",
                service_data_dir_path.display()
            ));
            let catalog_fp = def.catalog_fingerprint(fp_root);
            self.record_failure(
                defined_in,
                &upstream_name,
                "failed",
                &err_msg,
                vec![],
                Some(&catalog_fp),
            );
            return Err(err_msg);
        }
        let service_data_dir = service_data_dir_path.to_string_lossy().replace('\\', "/");
        let ctx = ExpandContext {
            project,
            project_root,
            agent: Some(agent),
            service_data_dir: Some(&service_data_dir),
        };
        let expanded = def
            .expand(&ctx)
            .map_err(|e| redact_error_text(&e.to_string()))?;
        let catalog_fp = def.catalog_fingerprint(fp_root);

        let progress_routes = Arc::new(Mutex::new(HashMap::new()));
        let stderr_tail = Arc::new(Mutex::new(VecDeque::new()));
        let handler = UpstreamClientHandler {
            upstream_name: upstream_name.clone(),
            defined_in: defined_in.to_string(),
            project_root: project_root.map(String::from),
            catalog_fingerprint: catalog_fp.clone(),
            store: self.store.clone(),
            progress_routes: progress_routes.clone(),
            changed_tx: self.changed_tx.clone(),
        };

        let log_path = self.paths.upstream_log_file(defined_in, &upstream_name);
        let connect_timeout =
            Duration::from_secs(expanded.startup_timeout_sec).min(Duration::from_secs(15));
        let spawned = tokio::time::timeout(
            Duration::from_secs(expanded.startup_timeout_sec),
            spawn_and_handshake(
                &expanded,
                handler,
                stderr_tail.clone(),
                log_path,
                Some((
                    self.service_logs.clone(),
                    defined_in.to_string(),
                    upstream_name.clone(),
                )),
                connect_timeout,
            ),
        )
        .await;

        let (service, pid, process_tree) = match spawned {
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
                        "upstream `{upstream_name}` startup timed out (>{}s)",
                        expanded.startup_timeout_sec
                    ),
                    TransportKind::Http | TransportKind::Sse => format!(
                        "upstream `{upstream_name}` connection timed out (>{}s)",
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
            defined_in: defined_in.to_string(),
            runtime_fingerprint: runtime_fp,
            catalog_fingerprint: catalog_fp,
            transport: def.transport,
            pid,
            process_tree,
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
        self.memory_cache.invalidate();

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
                Ok(reason) => format!("upstream connection exited: {reason:?}"),
                Err(join_err) => format!("upstream task aborted: {join_err}"),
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
        let Ok(Ok(fresh_tools)) = tokio::time::timeout(
            Duration::from_secs(15),
            list_upstream_tools_bounded(peer, upstream_name),
        )
        .await
        else {
            return;
        };
        let (server_info, instructions) = peer
            .peer_info()
            .map(|i| (i.server_info.clone(), i.instructions.clone()))
            .unwrap_or((None, None));
        let canonical_tools = crate::store::canonicalize_tools(&fresh_tools);
        let store = self.store.clone();
        let (up_name, def_in, cat_scope, cat_fp) = (
            upstream_name.to_string(),
            defined_in.to_string(),
            catalog_scope_key(defined_in).to_string(),
            catalog_fp.to_string(),
        );
        let updated = tokio::task::spawn_blocking(move || {
            let needs_update = match store.get_catalog(&up_name, &cat_scope, &cat_fp) {
                Ok(Some(existing)) => {
                    catalog_entry_differs(&existing, &canonical_tools, &instructions)
                }
                _ => true,
            };
            if needs_update {
                let entry = CatalogEntry {
                    fingerprint: cat_fp,
                    upstream: up_name.clone(),
                    project: cat_scope,
                    fetched_at: Utc::now().timestamp(),
                    server_info,
                    instructions,
                    tools: canonical_tools,
                };
                if let Err(err) = store.upsert_catalog(&entry) {
                    tracing::warn!("failed to write upstream catalog cache: scope={def_in}, upstream={up_name}, err={err}");
                }
            }
            needs_update
        })
        .await
        .unwrap_or(false);
        if updated {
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

    /// Evicts an unhealthy instance and records its failure state.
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
            self.memory_cache.invalidate();
        }
    }

    /// Prunes unheld singleflight startup locks matching the predicate.
    fn prune_idle_flight_locks<F>(&self, should_remove: F)
    where
        F: Fn(&InstanceKey) -> bool,
    {
        self.flight_locks
            .lock()
            .retain(|k, lock| !(should_remove(k) && Arc::strong_count(lock) == 1));
    }

    /// Removes and stops pooled instances matching `should_stop`, invalidating the memory cache if any stopped.
    fn drain_instances<F>(&self, mut should_stop: F) -> usize
    where
        F: FnMut(&InstanceKey, &Arc<ManagedInstance>) -> bool,
    {
        let mut to_stop = Vec::new();
        self.shared.instances.lock().retain(|k, inst| {
            if should_stop(k, inst) {
                to_stop.push(inst.clone());
                false
            } else {
                true
            }
        });
        let stopped = to_stop.len();
        for inst in to_stop {
            inst.stop();
        }
        if stopped > 0 {
            self.memory_cache.invalidate();
        }
        stopped
    }

    pub fn stop_session_instances(&self, session_id: &str) {
        self.drain_instances(|k, _| k.session_id() == Some(session_id));
        self.prune_idle_flight_locks(|k| k.session_id() == Some(session_id));
    }

    /// Stops a running client instance or managed host process/container by display key.
    pub async fn stop_by_display_key_async(&self, display_key: &str) -> ZevanResult<()> {
        if let Some(rest) = display_key.strip_prefix("managed:")
            && let Some((scope, name)) = rest.split_once(':')
        {
            let stopped_clients = self.stop_upstream_instances(scope, name);
            let stopped_managed = self.managed_runtime.sleep_service(scope, name, false).await;
            if stopped_managed || stopped_clients > 0 {
                self.memory_cache.invalidate();
                return Ok(());
            }
            return Err(ZevanError::NotFound(format!(
                "managed instance `{display_key}` is not running"
            )));
        }
        self.stop_by_display_key(display_key)
    }

    pub fn stop_by_display_key(&self, display_key: &str) -> ZevanResult<()> {
        let removed = {
            let mut map = self.shared.instances.lock();
            let found_key = map.keys().find(|k| k.display_key() == display_key).cloned();
            found_key.and_then(|k| map.remove(&k))
        };
        let Some(inst) = removed else {
            return Err(ZevanError::NotFound(format!(
                "instance `{display_key}` is not running"
            )));
        };
        inst.stop();
        self.memory_cache.invalidate();
        Ok(())
    }

    /// Reconciles running instances and in-memory liveness against the latest config snapshot.
    /// - Stops instances that were removed, disabled, or changed `runtime_fingerprint`.
    /// - Clears liveness for upstreams removed, disabled, or with changed `catalog_fingerprint`.
    ///   Preserves existing liveness when only tool filters or display names changed.
    pub fn reconcile_with_config(&self, valid_fps: &HashMap<(String, String), (String, String)>) {
        self.drain_instances(|k, inst| {
            let lookup = (inst.defined_in.clone(), k.upstream_name().to_string());
            !matches!(
                valid_fps.get(&lookup),
                Some((runtime_fp, _))
                    if runtime_fp == &inst.runtime_fingerprint && !inst.is_closed()
            )
        });

        self.shared
            .liveness
            .lock()
            .retain(|lookup, lv| match valid_fps.get(lookup) {
                Some((_, catalog_fp)) => lv.fingerprint() == Some(catalog_fp.as_str()),
                None => false,
            });
    }

    /// Drops logs, sleep markers, and idle startup locks for removed upstreams.
    pub fn retain_configured_resources(&self, snap: &ConfigSnapshot) {
        self.service_logs
            .retain_keys(|scope, name| snap.find_upstream(scope, name).is_some());
        self.sleeping_stdio
            .lock()
            .retain(|(scope, name)| snap.find_upstream(scope, name).is_some());
        self.prune_idle_flight_locks(|k| {
            !snap.global.data.upstreams.contains_key(k.upstream_name())
        });
    }

    /// Stops instances and clears liveness entries belonging to a renamed project ID.
    pub fn on_project_renamed(&self, old_project_id: &str) {
        self.drain_instances(|k, inst| {
            k.project_id() == Some(old_project_id) || inst.defined_in == old_project_id
        });
        self.shared
            .liveness
            .lock()
            .retain(|(scope, _), _| scope != old_project_id);
        self.sleeping_stdio
            .lock()
            .retain(|(scope, _)| scope != old_project_id);
        self.service_logs
            .retain_keys(|scope, _| scope != old_project_id);
        self.prune_idle_flight_locks(|k| k.project_id() == Some(old_project_id));
    }

    /// Stops all running client connection instances for `(defined_in, upstream)`.
    pub fn stop_upstream_instances(&self, defined_in: &str, upstream: &str) -> usize {
        let stopped = self.drain_instances(|k, inst| {
            inst.defined_in == defined_in && k.upstream_name() == upstream
        });
        self.prune_idle_flight_locks(|k| k.upstream_name() == upstream);
        stopped
    }

    /// Starts or wakes a single upstream service (managed HTTP/SSE or STDIO).
    /// For `share: session` STDIO services, performs a one-shot probe to refresh the catalog without leaving an unshared process.
    pub async fn start_upstream(
        &self,
        scope: &str,
        name: &str,
        def: &UpstreamDef,
        project_id: Option<&str>,
        project_root: Option<&str>,
    ) -> Result<(), String> {
        self.sleeping_stdio
            .lock()
            .remove(&(scope.to_string(), name.to_string()));
        if def.is_managed() {
            let scope_cb = scope.to_string();
            let name_cb = name.to_string();
            self.managed_runtime
                .ensure_running(scope, name, def, project_id, project_root, || {
                    self.emit_waking(&scope_cb, &name_cb);
                })
                .await?;
            self.memory_cache.invalidate();
        }
        if def.effective_share() == ShareScope::Session
            && (def.is_managed() || def.transport == TransportKind::Stdio)
        {
            return match self
                .probe_connection(
                    name,
                    scope,
                    def,
                    project_id,
                    project_root,
                    ProbeOptions {
                        timeout_cap: None,
                        record_liveness: true,
                        persist_catalog: true,
                        cancel_token: None,
                    },
                )
                .await
            {
                ProbeExecution::Completed(res) if res.ok => Ok(()),
                ProbeExecution::Completed(res) => Err(res.error.unwrap_or_else(|| {
                    if def.is_managed() {
                        "upstream connection probe failed".into()
                    } else {
                        "stdio session service probe failed".into()
                    }
                })),
                ProbeExecution::Cancelled => Err("startup probe cancelled".into()),
            };
        }
        let key = build_instance_key(def.effective_share(), name, project_id, "manual");
        let _ = self
            .get_or_spawn_instance(&key, scope, def, project_id, project_root, "admin")
            .await?;
        Ok(())
    }

    /// Gracefully puts a single upstream service to sleep or stops it.
    pub async fn sleep_upstream(
        &self,
        scope: &str,
        name: &str,
        def: &UpstreamDef,
        mark_stopped: bool,
    ) -> bool {
        let stopped_clients = self.stop_upstream_instances(scope, name);
        if def.is_managed() {
            let was_running = self
                .managed_runtime
                .sleep_service(scope, name, mark_stopped)
                .await;
            if was_running {
                self.memory_cache.invalidate();
            }
            return was_running || stopped_clients > 0;
        }
        if def.transport == TransportKind::Stdio {
            if mark_stopped {
                self.sleeping_stdio
                    .lock()
                    .remove(&(scope.to_string(), name.to_string()));
            } else {
                self.sleeping_stdio
                    .lock()
                    .insert((scope.to_string(), name.to_string()));
            }
        }
        stopped_clients > 0
    }

    /// Restarts a single upstream service.
    pub async fn restart_upstream(
        &self,
        scope: &str,
        name: &str,
        def: &UpstreamDef,
        project_id: Option<&str>,
        project_root: Option<&str>,
    ) -> Result<(), String> {
        self.sleep_upstream(scope, name, def, true).await;
        self.start_upstream(scope, name, def, project_id, project_root)
            .await
    }

    /// Puts all running STDIO and managed HTTP/SSE services to sleep.
    pub async fn sleep_all_upstreams(
        &self,
        snap: &ConfigSnapshot,
        include_always_on: bool,
    ) -> usize {
        let mut slept = self
            .managed_runtime
            .sleep_all_running(snap, include_always_on)
            .await;

        let mut stdio_to_stop = Vec::new();
        {
            let mut map = self.shared.instances.lock();
            map.retain(|k, inst| {
                let Some((def, _)) = snap.find_upstream(&inst.defined_in, k.upstream_name()) else {
                    return true;
                };
                if def.transport != TransportKind::Stdio && !def.is_managed() {
                    return true;
                }
                if !include_always_on && def.sleep_policy == SleepPolicy::AlwaysOn {
                    return true;
                }
                stdio_to_stop.push((
                    inst.defined_in.clone(),
                    k.upstream_name().to_string(),
                    inst.clone(),
                ));
                false
            });
        }
        let mut unique_stdio = HashSet::new();
        for (scope, name, inst) in stdio_to_stop {
            inst.stop();
            if snap
                .find_upstream(&scope, &name)
                .is_some_and(|(d, _)| d.transport == TransportKind::Stdio)
            {
                self.sleeping_stdio
                    .lock()
                    .insert((scope.clone(), name.clone()));
                if unique_stdio.insert((scope, name)) {
                    slept += 1;
                }
            }
        }
        if slept > 0 {
            self.memory_cache.invalidate();
        }
        slept
    }

    /// Reaps idle pooled instances and managed hosts according to per-service sleep policies.
    pub async fn reap_idle_with_policy(
        &self,
        snap: &ConfigSnapshot,
        total_online_sessions: usize,
        online_sessions_by_project: &HashMap<String, usize>,
        default_idle_duration: Duration,
    ) {
        let mut to_stop = Vec::new();
        {
            let mut queue_stop =
                |k: &InstanceKey, inst: &Arc<ManagedInstance>, mark_sleep: bool| {
                    to_stop.push((
                        inst.defined_in.clone(),
                        k.upstream_name().to_string(),
                        inst.clone(),
                        mark_sleep,
                    ));
                    false
                };
            let mut map = self.shared.instances.lock();
            map.retain(|k, inst| {
                if inst.is_closed() {
                    return queue_stop(k, inst, false);
                }
                let def_opt = snap
                    .find_upstream(&inst.defined_in, k.upstream_name())
                    .map(|(d, _)| d);
                if let Some(def) = def_opt {
                    match def.sleep_policy {
                        SleepPolicy::AlwaysOn | SleepPolicy::Manual => return true,
                        SleepPolicy::OnDemand => {
                            if def.idle_sleep_sec == 0 {
                                return true;
                            }
                            let eff_idle = if def.idle_sleep_sec == DEFAULT_IDLE_SLEEP_SEC {
                                default_idle_duration
                            } else {
                                Duration::from_secs(def.idle_sleep_sec)
                            };
                            if inst.last_used_instant.lock().elapsed() < eff_idle {
                                return true;
                            }
                            if def.transport == TransportKind::Stdio || def.is_managed() {
                                return queue_stop(k, inst, def.transport == TransportKind::Stdio);
                            }
                        }
                    }
                }
                if inst.last_used_instant.lock().elapsed() < default_idle_duration {
                    return true;
                }
                match k {
                    InstanceKey::Global { .. } if total_online_sessions == 0 => {
                        queue_stop(k, inst, false)
                    }
                    InstanceKey::Project { project, .. }
                        if online_sessions_by_project
                            .get(project)
                            .copied()
                            .unwrap_or(0)
                            == 0 =>
                    {
                        queue_stop(k, inst, false)
                    }
                    _ => true,
                }
            });
        }
        let stopped_local = !to_stop.is_empty();
        for (scope, name, inst, mark_stdio_sleep) in to_stop {
            inst.stop();
            if mark_stdio_sleep {
                self.sleeping_stdio.lock().insert((scope, name));
            }
        }
        let reaped_managed = self
            .managed_runtime
            .reap_idle_services(snap, default_idle_duration)
            .await;
        if stopped_local || reaped_managed > 0 {
            self.memory_cache.invalidate();
        }
    }

    /// Captures the unified lifecycle snapshot for a single service.
    #[cfg(test)]
    pub fn lifecycle_snapshot(
        &self,
        scope: &str,
        name: &str,
        def: &UpstreamDef,
        has_catalog: bool,
    ) -> ServiceLifecycleSnapshot {
        self.lifecycle_snapshot_with_memory(scope, name, def, has_catalog, None)
    }

    fn lifecycle_snapshot_with_memory(
        &self,
        scope: &str,
        name: &str,
        def: &UpstreamDef,
        has_catalog: bool,
        precomputed_memory: Option<&HashMap<(String, String), Option<u64>>>,
    ) -> ServiceLifecycleSnapshot {
        if def.is_managed() {
            return self.managed_runtime.snapshot_for_with_memory(
                scope,
                name,
                def,
                has_catalog,
                precomputed_memory,
            );
        }
        type MatchingInstanceMeta = (Option<u32>, Option<Arc<ProcessTreeHandle>>, i64, i64);
        let matching_instances: Vec<MatchingInstanceMeta> = {
            let map = self.shared.instances.lock();
            map.iter()
                .filter(|(k, i)| {
                    !i.is_closed() && i.defined_in == scope && k.upstream_name() == name
                })
                .map(|(_, i)| {
                    (
                        i.pid,
                        i.process_tree.clone(),
                        i.started_at,
                        *i.last_used_at.lock(),
                    )
                })
                .collect()
        };
        let latest_inst = matching_instances
            .iter()
            .max_by_key(|(_, _, _, last_used)| *last_used);
        let is_sleeping_stdio = self
            .sleeping_stdio
            .lock()
            .contains(&(scope.to_string(), name.to_string()));
        let failure = self.get_failure_status(scope, name);

        let (state, pid, started_at, last_active_at, last_error) = if !def.enabled {
            (LifecycleState::Stopped, None, None, None, None)
        } else if let Some(&(pid, _, started, last_used)) = latest_inst {
            (
                LifecycleState::Running,
                pid,
                Some(started),
                Some(last_used),
                None,
            )
        } else if let Some(fail) = failure {
            (
                LifecycleState::Failed,
                None,
                None,
                Some(fail.ts),
                Some(fail.message),
            )
        } else if is_sleeping_stdio
            || (def.transport == TransportKind::Stdio
                && has_catalog
                && def.sleep_policy == SleepPolicy::OnDemand)
        {
            (LifecycleState::Sleeping, None, None, None, None)
        } else {
            (LifecycleState::Stopped, None, None, None, None)
        };

        let memory_bytes = if state == LifecycleState::Running {
            match precomputed_memory {
                Some(map) => map
                    .get(&(scope.to_string(), name.to_string()))
                    .copied()
                    .flatten(),
                None => {
                    let targets: Vec<_> = matching_instances
                        .iter()
                        .map(|(p, t, _, _)| ProcessTreeTarget {
                            root_pid: *p,
                            job: t.as_deref(),
                        })
                        .collect();
                    sample_process_trees_memory_bytes(&targets)
                }
            }
        } else {
            None
        };

        ServiceLifecycleSnapshot {
            state,
            managed: false,
            sleep_policy: def.sleep_policy,
            idle_sleep_sec: def.idle_sleep_sec,
            pid,
            memory_bytes,
            last_active_at,
            started_at,
            last_error,
            ..Default::default()
        }
    }

    /// Asynchronously samples gateway self memory and all running managed/STDIO services in one snapshot.
    pub(crate) async fn sample_running_memory_with_self(&self) -> MemorySampleSnapshot {
        self.memory_cache
            .get_or_sample(|| self.sample_running_memory_uncached())
            .await
    }

    /// Executes an uncached memory sample across Docker containers, managed local services, and STDIO instances.
    async fn sample_running_memory_uncached(&self) -> MemorySampleSnapshot {
        self.managed_runtime.refresh_docker_memory().await;
        let (docker_mem, managed_local) = self.managed_runtime.collect_running_memory_targets();
        let managed_keys: HashSet<(String, String)> = docker_mem
            .keys()
            .cloned()
            .chain(
                managed_local
                    .iter()
                    .map(|(s, n, _, _)| (s.clone(), n.clone())),
            )
            .collect();
        let grouped_stdio = {
            let map = self.shared.instances.lock();
            let mut grouped: HashMap<(String, String), Vec<_>> = HashMap::new();
            for (k, inst) in map.iter() {
                if inst.is_closed() || inst.transport != TransportKind::Stdio {
                    continue;
                }
                let svc_key = (inst.defined_in.clone(), k.upstream_name().to_string());
                if !managed_keys.contains(&svc_key) {
                    grouped
                        .entry(svc_key)
                        .or_default()
                        .push((inst.pid, inst.process_tree.clone()));
                }
            }
            grouped
        };
        let self_pid = std::process::id();
        tokio::task::spawn_blocking(move || {
            sample_memory_batch(self_pid, docker_mem, managed_local, grouped_stdio)
        })
        .await
        .unwrap_or((None, HashMap::new()))
    }

    /// Captures the lifecycle snapshot and derives the display status for a single service.
    pub fn lifecycle_snapshot_and_status(
        &self,
        scope: &str,
        name: &str,
        def: &UpstreamDef,
        has_catalog: bool,
        precomputed_memory: Option<&HashMap<(String, String), Option<u64>>>,
    ) -> (ServiceLifecycleSnapshot, UpstreamStatus) {
        if def.is_managed() {
            let snap = self.managed_runtime.snapshot_for_with_memory(
                scope,
                name,
                def,
                has_catalog,
                precomputed_memory,
            );
            let status = if !def.enabled {
                UpstreamStatus::Disabled
            } else {
                UpstreamStatus::from(snap.state)
            };
            return (snap, status);
        }
        let lifecycle =
            self.lifecycle_snapshot_with_memory(scope, name, def, has_catalog, precomputed_memory);
        let status = if !def.enabled {
            UpstreamStatus::Disabled
        } else if lifecycle.state == LifecycleState::Running {
            UpstreamStatus::Running
        } else if self
            .sleeping_stdio
            .lock()
            .contains(&(scope.to_string(), name.to_string()))
        {
            UpstreamStatus::Sleeping
        } else {
            let liveness = self.get_liveness(scope, name);
            resolve_upstream_status(def.enabled, 0, liveness.as_ref(), has_catalog)
        };
        (lifecycle, status)
    }

    /// Derives the external display status combining lifecycle state and legacy liveness semantics.
    pub fn resolve_display_status(
        &self,
        scope: &str,
        name: &str,
        def: &UpstreamDef,
        has_catalog: bool,
    ) -> UpstreamStatus {
        if !def.enabled {
            return UpstreamStatus::Disabled;
        }
        if def.is_managed() {
            return UpstreamStatus::from(self.managed_runtime.state_for(
                scope,
                name,
                def,
                has_catalog,
            ));
        }
        let running_count = usize::from(self.has_running_instance(scope, name));
        if running_count == 0
            && self
                .sleeping_stdio
                .lock()
                .contains(&(scope.to_string(), name.to_string()))
        {
            return UpstreamStatus::Sleeping;
        }
        let liveness = self.get_liveness(scope, name);
        resolve_upstream_status(def.enabled, running_count, liveness.as_ref(), has_catalog)
    }

    /// Gracefully stops all pooled upstream instances and managed processes/containers.
    pub async fn stop_all_graceful(&self) {
        self.stop_all();
        self.managed_runtime.stop_all_async().await;
    }

    pub fn stop_all(&self) {
        self.drain_instances(|_, _| true);
    }

    pub fn list_instances(&self) -> Vec<InstanceInfoDto> {
        let managed_entries = self.managed_runtime.list_running_entries();
        let managed_keys: HashSet<(String, String)> = managed_entries
            .iter()
            .map(|e| (e.scope.clone(), e.name.clone()))
            .collect();

        let map = self.shared.instances.lock();
        let mut out = Vec::with_capacity(map.len() + managed_entries.len());
        for (k, inst) in map.iter() {
            if inst.is_closed() {
                continue;
            }
            if managed_keys.contains(&(inst.defined_in.clone(), k.upstream_name().to_string())) {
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
                container_name: None,
                runtime: None,
                managed: false,
                started_at: inst.started_at,
                last_used_at: *inst.last_used_at.lock(),
                owner_session: inst.owner_session.clone(),
                client_name: None,
                running: true,
            });
        }
        drop(map);
        for entry in managed_entries {
            out.push(InstanceInfoDto {
                key: format!("managed:{}:{}", entry.scope, entry.name),
                upstream: entry.name,
                share: format!("{:?}", entry.share).to_ascii_lowercase(),
                defined_in: entry.scope,
                transport: entry.transport,
                pid: entry.pid,
                container_name: entry.container_name,
                runtime: Some(entry.runtime),
                managed: true,
                started_at: entry.started_at,
                last_used_at: entry.last_active_at,
                owner_session: None,
                client_name: None,
                running: true,
            });
        }

        out.sort_by(|a, b| a.key.cmp(&b.key));
        out
    }

    pub fn count_running_instances(&self) -> usize {
        let managed_entries = self.managed_runtime.list_running_entries();
        let managed_keys: HashSet<(String, String)> = managed_entries
            .iter()
            .map(|e| (e.scope.clone(), e.name.clone()))
            .collect();
        let non_managed_running = self
            .shared
            .instances
            .lock()
            .iter()
            .filter(|(k, i)| {
                !i.is_closed()
                    && !managed_keys
                        .contains(&(i.defined_in.clone(), k.upstream_name().to_string()))
            })
            .count();
        non_managed_running + managed_entries.len()
    }

    pub fn has_running_instance(&self, defined_in: &str, upstream: &str) -> bool {
        self.managed_runtime.is_running(defined_in, upstream)
            || self.shared.instances.lock().iter().any(|(k, i)| {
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

    /// Writes back a background probe result after checking sequence numbers and live instances.
    /// Skips writing if newer liveness state or a running instance appeared during the probe.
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
                            .unwrap_or_else(|| "connection probe failed".to_string()),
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
        self.shared.notify_failure();
    }
}

pub(crate) fn build_instance_key(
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

/// Checks whether normalized tool definitions or instructions actually differ from the cached catalog.
fn catalog_entry_differs(
    existing: &CatalogEntry,
    canonical_tools: &[Tool],
    instructions: &Option<String>,
) -> bool {
    let old_json = serde_json::to_vec(&existing.tools).unwrap_or_default();
    let new_json = serde_json::to_vec(canonical_tools).unwrap_or_default();
    old_json != new_json || existing.instructions != *instructions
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

        // Build three upstream samples: unchanged fingerprint, changed URL, and disabled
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

        // Stale failure must not overwrite newer manual verification while later probes in the same second apply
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

    /// Verifies a lagging exit watcher for an old instance does not evict a newer instance under the same key.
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

        // Build in-memory mock upstream instances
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
                defined_in: "global".into(),
                runtime_fingerprint: format!("rt_{id}"),
                catalog_fingerprint: "cat_fp".into(),
                transport: TransportKind::Stdio,
                pid: Some(1000 + id as u32),
                process_tree: None,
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

        // Insert old then newer instance under the same key
        {
            let mut map = pool.shared.instances.lock();
            map.insert(key.clone(), managed_pair[0].clone());
            map.insert(key.clone(), managed_pair[1].clone());
        }
        pool.record_verified("global", "slow-stdio", "cat_fp");

        // Simulate lagging exit watcher firing for the old instance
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

        // Verify newer instance and healthy state remain intact
        {
            let map = pool.shared.instances.lock();
            let current = map.get(&key).expect("new instance must remain");
            assert_eq!(current.instance_id, 2);
        }
        assert!(matches!(
            pool.get_liveness("global", "slow-stdio"),
            Some(UpstreamLiveness::Verified { .. })
        ));

        // Trigger exit for the current instance and verify eviction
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

    /// Verifies upstream call and probe failures redact URL credentials in errors and liveness records.
    #[tokio::test]
    async fn call_tool_and_probe_redacts_url_credentials_in_errors_and_liveness() {
        let dir = tempfile::tempdir().unwrap();
        let paths = DataPaths::from_root(dir.path().to_path_buf());
        paths.ensure_dirs().expect("ensure dirs");
        let store = Arc::new(ZevanStore::open(&paths.db_file).expect("open store"));
        let (tx, _rx) = mpsc::unbounded_channel();
        let pool = SharedUpstreamPool::new(paths, store, tx);

        // Bind a test listener that closes connections immediately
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
                idle_timeout: Duration::from_secs(30),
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

        // Also verify credential redaction on SSE transport failures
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

    /// Verifies cold-start catalog comparison ignores non-lexicographic `inputSchema` key ordering.
    #[test]
    fn catalog_entry_differs_ignores_non_lexicographic_input_schema_key_order() {
        let mut raw_schema = serde_json::Map::new();
        raw_schema.insert("z_flag".into(), serde_json::json!(true));
        raw_schema.insert(
            "properties".into(),
            serde_json::json!({ "zeta": { "type": "string" }, "alpha": { "type": "number" } }),
        );
        raw_schema.insert("type".into(), serde_json::json!("object"));
        let raw_tool = Tool::new("demo_tool", "demo", Arc::new(raw_schema));

        let stored_entry = CatalogEntry {
            fingerprint: "fp-demo".into(),
            upstream: "demo".into(),
            project: String::new(),
            fetched_at: 1,
            server_info: None,
            instructions: Some("ok".into()),
            tools: crate::store::canonicalize_tools(std::slice::from_ref(&raw_tool)),
        };
        let fresh_canonical = crate::store::canonicalize_tools(&[raw_tool]);
        assert!(!catalog_entry_differs(
            &stored_entry,
            &fresh_canonical,
            &Some("ok".into())
        ));
        assert!(catalog_entry_differs(
            &stored_entry,
            &fresh_canonical,
            &Some("changed".into())
        ));
    }

    #[tokio::test]
    async fn memory_sample_cache_coalesces_concurrent_callers_and_reuses_within_ttl() {
        let cache = Arc::new(MemorySampleCache::new(Duration::from_millis(120)));
        let calls = Arc::new(AtomicU64::new(0));

        let mut tasks = Vec::new();
        for _ in 0..5 {
            let cache_c = Arc::clone(&cache);
            let calls_c = Arc::clone(&calls);
            tasks.push(tokio::spawn(async move {
                cache_c
                    .get_or_sample(|| async move {
                        let seq = calls_c.fetch_add(1, Ordering::SeqCst) + 1;
                        tokio::time::sleep(Duration::from_millis(40)).await;
                        let mut map = HashMap::new();
                        map.insert(("global".into(), "svc".into()), Some(seq * 1024));
                        (Some(seq * 2048), map)
                    })
                    .await
            }));
        }
        let mut results = Vec::new();
        for task in tasks {
            results.push(task.await.unwrap());
        }
        assert_eq!(calls.load(Ordering::SeqCst), 1);
        for (self_mem, map) in &results {
            assert_eq!(*self_mem, Some(2048));
            assert_eq!(
                map.get(&("global".into(), "svc".into())).copied().flatten(),
                Some(1024)
            );
        }

        // Immediate follow-up reuses the cached snapshot without resampling
        let cached = cache
            .get_or_sample(|| async {
                calls.fetch_add(1, Ordering::SeqCst);
                (Some(9999), HashMap::new())
            })
            .await;
        assert_eq!(cached.0, Some(2048));
        assert_eq!(calls.load(Ordering::SeqCst), 1);

        // After TTL expires, next caller performs a fresh sample
        tokio::time::sleep(Duration::from_millis(150)).await;
        let refreshed = cache
            .get_or_sample(|| async {
                let seq = calls.fetch_add(1, Ordering::SeqCst) + 1;
                (Some(seq * 2048), HashMap::new())
            })
            .await;
        assert_eq!(calls.load(Ordering::SeqCst), 2);
        assert_eq!(refreshed.0, Some(4096));
    }

    #[tokio::test]
    async fn memory_sample_cache_invalidate_prevents_stale_in_flight_overwrite() {
        let cache = Arc::new(MemorySampleCache::new(Duration::from_secs(10)));
        let started = Arc::new(Notify::new());
        let proceed = Arc::new(Notify::new());

        let cache_in_flight = Arc::clone(&cache);
        let started_in_flight = Arc::clone(&started);
        let proceed_in_flight = Arc::clone(&proceed);
        let leader = tokio::spawn(async move {
            cache_in_flight
                .get_or_sample(|| async move {
                    started_in_flight.notify_one();
                    proceed_in_flight.notified().await;
                    (Some(1111), HashMap::new())
                })
                .await
        });

        started.notified().await;
        cache.invalidate();
        proceed.notify_one();

        let stale_snap = leader.await.unwrap();
        assert_eq!(stale_snap.0, Some(1111));

        // Cache remains empty after in-flight invalidation so the next caller resamples
        let calls = Arc::new(AtomicU64::new(0));
        let fresh = cache
            .get_or_sample(|| {
                let calls_c = Arc::clone(&calls);
                async move {
                    calls_c.fetch_add(1, Ordering::SeqCst);
                    (Some(2222), HashMap::new())
                }
            })
            .await;
        assert_eq!(calls.load(Ordering::SeqCst), 1);
        assert_eq!(fresh.0, Some(2222));
    }

    #[tokio::test]
    async fn memory_sample_cache_recovers_when_leader_is_cancelled() {
        let cache = Arc::new(MemorySampleCache::new(Duration::from_secs(5)));
        let leader_started = Arc::new(Notify::new());
        let cache_leader = Arc::clone(&cache);
        let started_c = Arc::clone(&leader_started);
        let leader = tokio::spawn(async move {
            cache_leader
                .get_or_sample(|| async move {
                    started_c.notify_one();
                    std::future::pending::<MemorySampleSnapshot>().await
                })
                .await
        });

        leader_started.notified().await;
        let cache_follower = Arc::clone(&cache);
        let follower = tokio::spawn(async move {
            cache_follower
                .get_or_sample(|| async { (Some(7777), HashMap::new()) })
                .await
        });

        tokio::time::sleep(Duration::from_millis(20)).await;
        leader.abort();

        let res = tokio::time::timeout(Duration::from_secs(2), follower)
            .await
            .expect("follower must not hang after leader cancellation")
            .unwrap();
        assert_eq!(res.0, Some(7777));
    }

    #[tokio::test]
    async fn sample_running_memory_with_self_coalesces_concurrent_pool_calls() {
        let dir = tempfile::tempdir().unwrap();
        let paths = DataPaths::from_root(dir.path().to_path_buf());
        paths.ensure_dirs().expect("ensure dirs");
        let store = Arc::new(ZevanStore::open(&paths.db_file).expect("open store"));
        let (tx, _rx) = mpsc::unbounded_channel();
        let pool = Arc::new(SharedUpstreamPool::new(paths, store, tx));

        let (a, b) = tokio::join!(
            pool.sample_running_memory_with_self(),
            pool.sample_running_memory_with_self()
        );
        assert_eq!(a, b);
    }
}
