pub(crate) mod api;
pub(crate) mod backup;
pub(crate) mod client_setup;
pub(crate) mod client_setup_dto;
pub(crate) mod config;
pub(crate) mod config_io;
pub(crate) mod desktop;
pub(crate) mod docker;
pub(crate) mod error;
pub(crate) mod managed;
pub(crate) mod mcp_routing;
pub(crate) mod mcp_server;
pub(crate) mod naming;
pub(crate) mod naming_prompt;
pub(crate) mod process_memory;
pub(crate) mod redact;
pub(crate) mod secret;
pub(crate) mod service_log;
pub(crate) mod sse_client;
pub(crate) mod state;
pub(crate) mod store;
pub(crate) mod tool_overrides;
pub(crate) mod upstream;
pub(crate) mod upstream_log;
pub(crate) mod upstream_transport;

use std::{net::SocketAddr, path::PathBuf, sync::Arc, time::Duration};

use tokio::net::TcpListener;
pub use tokio_util::sync::CancellationToken;

pub use crate::api::dto::UpstreamStatus;
pub use crate::config::{
    AgentVisibilityRules, AppConfig, ConfigSnapshot, DataPaths, DockerManagedMode, EntryToken,
    GlobalManifest, ManagedDockerConfig, ManagedRuntimeKind, ManagedUpstreamConfig,
    OverrideScopeType, ProjectManifest, ShareScope, SleepPolicy, ToolFilterRules,
    ToolOverrideRecord, TransportKind, UpstreamDef, save_versioned_json, token_suffix,
};
pub use crate::desktop::{
    UpstreamReadinessSummary, format_tray_status_summary, heal_autostart_if_needed,
    should_start_minimized,
};
pub use crate::docker::{DockerClient, DockerCreateSpec};
pub use crate::error::{ErrorCode, ZevanError, ZevanResult};
pub use crate::managed::{LifecycleState, ManagedRuntimeManager, ServiceLogStore};
pub use crate::naming::{SessionView, build_session_view_for_context};
pub use crate::process_memory::trim_current_process_working_set;
pub use crate::secret::SecretToken;
pub use crate::state::{
    AutoProjectSwitchParams, DEFAULT_OFFLINE_RECHECK_INTERVALS_SEC, DEFAULT_RECONCILE_DEBOUNCE,
    GatewayEvent, GatewayState, OfflineRecheckBackoff, RecheckOfflineStats,
};
pub use crate::store::{CallStatus, CatalogEntry, NewCallRecord, ZevanStore};
pub use crate::tool_overrides::{estimate_schema_value_tokens, validate_tool_override_conflicts};
pub use crate::upstream::SharedUpstreamPool;
pub use zevan_import::redact::redact_error_text;

/// 启动异步探测 HTTP/SSE 上游的默认超时秒数
pub const DEFAULT_STARTUP_PROBE_TIMEOUT_SEC: u64 = 5;

/// 网关启动探测与离线复检配置项
#[derive(Debug, Clone)]
pub struct GatewayStartOptions {
    /// 启动后异步探测已启用 HTTP/SSE 上游开关
    pub startup_probe: bool,
    /// 启动轻量探测单次超时秒数，受上游超时约束
    pub startup_probe_timeout_sec: u64,
    /// 离线远程 HTTP/SSE 上游后台退避复检开关
    pub offline_recheck: bool,
    /// 后台静默复检的退避调度配置
    pub offline_recheck_backoff: OfflineRecheckBackoff,
    /// 配置与目录变更会话重算防抖时长，None 使用默认 3 秒
    pub reconcile_debounce: Option<Duration>,
}

impl Default for GatewayStartOptions {
    fn default() -> Self {
        Self {
            startup_probe: true,
            startup_probe_timeout_sec: DEFAULT_STARTUP_PROBE_TIMEOUT_SEC,
            offline_recheck: true,
            offline_recheck_backoff: OfflineRecheckBackoff::default(),
            reconcile_debounce: None,
        }
    }
}

/// 已启动的网关生命周期控制句柄
pub struct RunningGateway {
    pub state: Arc<GatewayState>,
    pub listen_addr: SocketAddr,
    pub admin_ui_url: String,
    pub mcp_entry_url: String,
    shutdown_ct: CancellationToken,
    join_handle: tokio::task::JoinHandle<()>,
    startup_probe_handle: Option<tokio::task::JoinHandle<()>>,
    offline_recheck_handle: Option<tokio::task::JoinHandle<()>>,
}

/// 优雅关闭等待上限
const GRACEFUL_SHUTDOWN_TIMEOUT: Duration = Duration::from_secs(3);

impl RunningGateway {
    pub async fn shutdown(self) {
        self.shutdown_ct.cancel();
        self.state.upstream_pool.stop_all_graceful().await;
        if let Some(probe_handle) = self.startup_probe_handle {
            let _ = probe_handle.await;
        }
        if let Some(recheck_handle) = self.offline_recheck_handle {
            let _ = recheck_handle.await;
        }
        let mut join_handle = self.join_handle;
        if tokio::time::timeout(GRACEFUL_SHUTDOWN_TIMEOUT, &mut join_handle)
            .await
            .is_err()
        {
            tracing::warn!("HTTP 服务优雅关闭超时，中止监听任务");
            join_handle.abort();
            let _ = join_handle.await;
        }
        if let Err(err) = self.state.store.flush_call_audit() {
            tracing::warn!("关停时刷写调用审计队列失败: {err}");
        }
        if let Err(err) = self.state.store.flush_rejected() {
            tracing::warn!("关停时刷写被拒请求聚合计数失败: {err}");
        }
    }

    pub fn shutdown_token(&self) -> CancellationToken {
        self.shutdown_ct.clone()
    }
}

/// 使用默认选项在指定数据目录启动网关
pub async fn start_gateway(data_dir: Option<PathBuf>) -> ZevanResult<RunningGateway> {
    start_gateway_with_options(data_dir, GatewayStartOptions::default()).await
}

/// 按给定选项在指定数据目录启动 zevan HTTP 网关
pub async fn start_gateway_with_options(
    data_dir: Option<PathBuf>,
    options: GatewayStartOptions,
) -> ZevanResult<RunningGateway> {
    let paths = DataPaths::resolve(data_dir)?;
    let initial_snapshot = config::ConfigSnapshot::load_or_init(&paths)?;

    let listener = TcpListener::bind(&initial_snapshot.config.data.listen).await?;
    let local_addr = listener.local_addr()?;

    let desktop_exe = desktop::resolve_desktop_executable(None);
    let state = GatewayState::initialize_with_snapshot(paths, initial_snapshot, desktop_exe)?;
    let snap = state.current_snapshot();
    state.set_bound_port(local_addr.port());
    state.set_project_activation_probe_enabled(options.startup_probe);
    state.set_reconcile_debounce(
        options
            .reconcile_debounce
            .unwrap_or(DEFAULT_RECONCILE_DEBOUNCE),
    );

    let shutdown_ct = state.shutdown_ct.clone();
    state.spawn_background_tasks(shutdown_ct.clone());
    state.spawn_always_on_managed_services();

    let app = api::build_full_router(state.clone(), shutdown_ct.clone());
    let server_ct = shutdown_ct.clone();

    let join_handle = tokio::spawn(async move {
        let serve_fut = axum::serve(listener, app).with_graceful_shutdown(async move {
            server_ct.cancelled().await;
        });
        if let Err(err) = serve_fut.await {
            tracing::error!("zevan HTTP 服务异常退出: {err}");
        }
    });

    // 开始监听后派发启动探测与离线复检任务
    let startup_probe_handle = if options.startup_probe {
        let timeout_cap = Duration::from_secs(options.startup_probe_timeout_sec.max(1));
        Some(state.spawn_startup_http_probes(shutdown_ct.clone(), timeout_cap))
    } else {
        None
    };
    let offline_recheck_handle = if options.offline_recheck {
        Some(state.spawn_offline_http_recheck(shutdown_ct.clone(), options.offline_recheck_backoff))
    } else {
        None
    };

    let admin_ui_url = format!(
        "http://127.0.0.1:{}/ui/#token={}",
        local_addr.port(),
        snap.config.data.admin_token.expose()
    );
    let mcp_entry_url = format!("http://127.0.0.1:{}/gateway", local_addr.port());

    Ok(RunningGateway {
        state,
        listen_addr: local_addr,
        admin_ui_url,
        mcp_entry_url,
        shutdown_ct,
        join_handle,
        startup_probe_handle,
        offline_recheck_handle,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 校验端口冲突启动失败时不误关其他实例活跃会话
    #[tokio::test]
    async fn start_gateway_port_conflict_preserves_active_sessions_and_cleans_up() {
        let dir = tempfile::tempdir().unwrap();
        let paths = DataPaths::from_root(dir.path().to_path_buf());
        let snap = config::ConfigSnapshot::load_or_init(&paths).unwrap();

        let occupied = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let busy_port = occupied.local_addr().unwrap().port();
        let mut cfg = snap.config.data.clone();
        cfg.listen = format!("127.0.0.1:{busy_port}");
        config::save_versioned_json(
            &paths.config_file,
            &paths.backups_dir,
            "config",
            Some(&snap.config.revision),
            &cfg,
        )
        .unwrap();

        // 模拟另一本机实例写入的活跃会话
        let store = store::ZevanStore::open(&paths.db_file).unwrap();
        store
            .record_session_start("active-peer-sess", "", "claude-code", "claude-code", "1.0")
            .unwrap();
        drop(store);

        let opts = GatewayStartOptions {
            startup_probe: false,
            offline_recheck: false,
            ..GatewayStartOptions::default()
        };
        let err = match start_gateway_with_options(Some(dir.path().to_path_buf()), opts).await {
            Ok(gw) => {
                gw.shutdown().await;
                panic!("expected AddrInUse error when port is occupied");
            }
            Err(err) => err,
        };
        assert!(matches!(
            err,
            error::ZevanError::Io(ref io_err) if io_err.kind() == std::io::ErrorKind::AddrInUse
        ));

        // 端口冲突失败后绝不将既有实例活跃会话标为 server_restart
        let check_store = store::ZevanStore::open(&paths.db_file).unwrap();
        let sessions = check_store.list_recent_sessions(10).unwrap();
        assert_eq!(sessions.len(), 1);
        assert_eq!(sessions[0].id, "active-peer-sess");
        assert!(sessions[0].ended_at.is_none());
        assert!(sessions[0].end_reason.is_none());
        drop(check_store);
        drop(occupied);
    }
}
