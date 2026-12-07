//! Zevan Tauri 2 桌面壳，管理单实例唤醒、托盘、端口冲突诊断与静默启动

#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::{
    borrow::Cow,
    path::PathBuf,
    sync::{
        Arc,
        atomic::{AtomicBool, AtomicU64, Ordering},
    },
    time::{Duration, Instant},
};

mod clipboard;
mod directory_picker;
mod fonts;
mod icons;
mod port_conflict;
mod tray;
mod updater;

use parking_lot::Mutex;
use tauri::{
    AppHandle, Manager, WebviewUrl, WebviewWindowBuilder, WindowEvent,
    http::{
        Response as HttpResponse, StatusCode,
        header::{CONTENT_SECURITY_POLICY, CONTENT_TYPE, X_CONTENT_TYPE_OPTIONS},
    },
    menu::MenuItem,
};
use tracing_subscriber::{EnvFilter, fmt, layer::SubscriberExt, util::SubscriberInitExt};
use zevan_core::{
    CancellationToken, DataPaths, GatewayEvent, RunningGateway, format_tray_status_summary,
    heal_autostart_if_needed, should_start_minimized, start_gateway,
    trim_current_process_working_set,
};

use crate::{
    clipboard::copy_to_clipboard,
    directory_picker::{pick_compose_files, pick_directory},
    fonts::{SystemFontOption, list_system_fonts_cached},
    icons::load_app_icon,
    port_conflict::{
        PortConflictInfo, RetryPortResult, apply_new_port_and_start_gateway,
        build_port_conflict_info, format_conflict_clipboard_text, is_addr_in_use_error,
        read_configured_listen_target,
    },
    tray::{TRAY_ID, setup_tray, spawn_tray_status_watcher},
    updater::{
        PendingUpdate, UpdateCheckResult, check_app_update_impl, compile_time_updater_pubkey,
        download_app_update_impl, install_downloaded_update_impl, open_whitelisted_url,
    },
};

const MAIN_WIN_LABEL: &str = "main";
const PORT_CONFLICT_WIN_LABEL: &str = "port-conflict";
const DIAG_URI_SCHEME: &str = "zevan-diag";
const IDLE_TRIM_DELAY: Duration = Duration::from_millis(500);

const PORT_CONFLICT_HTML: &[u8] = include_bytes!("port_conflict.html");
const DIAG_PAGE_CSP: &str = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src 'self' data:; connect-src ipc: http://ipc.localhost https://ipc.localhost; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
const MAIN_WINDOW_RUNTIME_PERMISSIONS: &[&str] = &[
    "core:default",
    "core:window:allow-start-dragging",
    "core:window:allow-start-resize-dragging",
    "core:window:allow-minimize",
    "core:window:allow-maximize",
    "core:window:allow-unmaximize",
    "core:window:allow-toggle-maximize",
    "core:window:allow-internal-toggle-maximize",
    "core:window:allow-is-maximized",
    "core:window:allow-close",
    "core:window:allow-hide",
    "core:window:allow-show",
    "core:window:allow-set-focus",
    "allow-get-desktop-admin-token",
    "allow-check-app-update",
    "allow-download-app-update",
    "allow-install-downloaded-update",
    "allow-open-external-url",
    "allow-list-system-fonts",
    "allow-pick-directory",
    "allow-pick-compose-files",
];

/// 构造仅放行当前绑定端口的主窗口运行时 Capability
fn build_main_window_runtime_capability(port: u16) -> tauri::ipc::CapabilityBuilder {
    let mut builder = tauri::ipc::CapabilityBuilder::new(format!("main-origin-{port}"))
        .local(false)
        .remote(format!("http://127.0.0.1:{port}/*"))
        .window(MAIN_WIN_LABEL);
    for perm in MAIN_WINDOW_RUNTIME_PERMISSIONS {
        builder = builder.permission(*perm);
    }
    builder
}

/// 在网关绑定端口后为主窗口注册精确来源权限
fn register_main_window_capability(app: &AppHandle, port: u16) -> bool {
    match app.add_capability(build_main_window_runtime_capability(port)) {
        Ok(()) => true,
        Err(err) => {
            tracing::error!("注册主窗口运行时精确端口权限失败 (port={port}): {err}");
            false
        }
    }
}

/// 主窗口关闭请求决策
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum MainWindowCloseAction {
    AllowClose,
    DestroyToTray,
    HideFallback,
    QuitApp,
}

/// 按退出标记、托盘开关与托盘就绪态决策主窗口关闭动作
fn resolve_main_window_close_action(
    quitting: bool,
    close_to_tray: bool,
    tray_ready: bool,
) -> MainWindowCloseAction {
    if quitting {
        return MainWindowCloseAction::AllowClose;
    }
    if !close_to_tray {
        return MainWindowCloseAction::QuitApp;
    }
    if tray_ready {
        MainWindowCloseAction::DestroyToTray
    } else {
        MainWindowCloseAction::HideFallback
    }
}

/// 判定应用收到退出请求时是否应阻止退出以保持托盘常驻
fn should_prevent_app_exit(
    quitting: bool,
    has_running_gateway: bool,
    tray_ready: bool,
    exit_code: Option<i32>,
) -> bool {
    if quitting || exit_code.is_some() {
        return false;
    }
    has_running_gateway && tray_ready
}

/// 判定延迟到达时是否应修剪当前进程工作集
fn should_trim_idle_working_set(
    quitting: bool,
    main_window_exists: bool,
    expected_generation: u64,
    current_generation: u64,
) -> bool {
    !quitting && !main_window_exists && expected_generation == current_generation
}

/// 校验主窗口导航或调用来源是否属于本机当前绑定端口的 `/ui/` 页面
fn is_allowed_main_window_url(url: &url::Url, bound_port: u16) -> bool {
    url.scheme() == "http"
        && url.username().is_empty()
        && url.password().is_none()
        && url.host_str() == Some("127.0.0.1")
        && url.port() == Some(bound_port)
        && url.path().starts_with("/ui/")
}

/// 校验管理令牌请求来源窗口与页面地址，非法来源一律返回 `None`
fn resolve_admin_token_for_caller(
    window_label: &str,
    caller_url: &url::Url,
    bound_port: u16,
    token: String,
) -> Option<String> {
    if window_label == MAIN_WIN_LABEL && is_allowed_main_window_url(caller_url, bound_port) {
        Some(token)
    } else {
        None
    }
}

struct FallbackEndpoints {
    admin_ui_url: String,
    mcp_entry_url: String,
    listen_port: u16,
}

pub(crate) struct DesktopState {
    gateway: Mutex<Option<RunningGateway>>,
    fallback: Mutex<FallbackEndpoints>,
    port_conflict: Mutex<Option<PortConflictInfo>>,
    conflict_target: Mutex<(String, u16)>,
    port_conflict_probe_lock: tokio::sync::Mutex<()>,
    startup_lock: tokio::sync::Mutex<()>,
    tray_initialized: AtomicBool,
    pub(crate) quitting: AtomicBool,
    registered_capability_port: Mutex<Option<u16>>,
    main_window_generation: AtomicU64,
    recreate_main_window_on_destroy: AtomicBool,
    status_menu_item: Mutex<Option<MenuItem<tauri::Wry>>>,
    last_status_text: Mutex<String>,
    // 待下载或已就绪更新缓存
    pending_update: tokio::sync::Mutex<Option<PendingUpdate>>,
}

impl DesktopState {
    fn from_parts(
        gateway: Option<RunningGateway>,
        fallback: FallbackEndpoints,
        conflict_target: (String, u16),
    ) -> Self {
        Self {
            gateway: Mutex::new(gateway),
            fallback: Mutex::new(fallback),
            port_conflict: Mutex::new(None),
            conflict_target: Mutex::new(conflict_target),
            port_conflict_probe_lock: tokio::sync::Mutex::new(()),
            startup_lock: tokio::sync::Mutex::new(()),
            tray_initialized: AtomicBool::new(false),
            quitting: AtomicBool::new(false),
            registered_capability_port: Mutex::new(None),
            main_window_generation: AtomicU64::new(0),
            recreate_main_window_on_destroy: AtomicBool::new(false),
            status_menu_item: Mutex::new(None),
            last_status_text: Mutex::new(String::new()),
            pending_update: tokio::sync::Mutex::new(None),
        }
    }

    fn new_running(
        gw: RunningGateway,
    ) -> (
        Self,
        tokio::sync::broadcast::Receiver<GatewayEvent>,
        CancellationToken,
    ) {
        let listen_port = gw.listen_addr.port();
        let fallback = FallbackEndpoints {
            admin_ui_url: gw.admin_ui_url.clone(),
            mcp_entry_url: gw.mcp_entry_url.clone(),
            listen_port,
        };
        let host = gw.listen_addr.ip().to_string();
        let event_rx = gw.state.subscribe_events();
        let shutdown_ct = gw.shutdown_token();
        (
            Self::from_parts(Some(gw), fallback, (host, listen_port)),
            event_rx,
            shutdown_ct,
        )
    }

    fn new_conflicted(host: String, port: u16) -> Self {
        let fallback = FallbackEndpoints {
            admin_ui_url: String::new(),
            mcp_entry_url: format_gateway_entry_url(port),
            listen_port: port,
        };
        Self::from_parts(None, fallback, (host, port))
    }

    fn is_quitting(&self) -> bool {
        self.quitting.load(Ordering::SeqCst)
    }

    fn has_running_gateway(&self) -> bool {
        self.gateway.lock().is_some()
    }

    /// 检查系统托盘是否已创建就绪
    fn is_tray_ready(&self, app: &AppHandle) -> bool {
        self.tray_initialized.load(Ordering::SeqCst) && app.tray_by_id(TRAY_ID).is_some()
    }

    /// 按当前绑定端口幂等注册主窗口运行时 Capability
    fn ensure_main_window_capability(&self, app: &AppHandle, port: u16) {
        let mut guard = self.registered_capability_port.lock();
        if *guard == Some(port) {
            return;
        }
        if register_main_window_capability(app, port) {
            *guard = Some(port);
        }
    }

    /// 借用内嵌网关句柄执行闭包
    fn with_gateway<T>(&self, f: impl FnOnce(&RunningGateway) -> T) -> Option<T> {
        let guard = self.gateway.lock();
        guard.as_ref().map(f)
    }

    /// 读取关闭最小化到托盘开关
    fn should_close_to_tray(&self) -> bool {
        self.with_gateway(|gw| gw.state.current_snapshot().config.data.close_to_tray)
            .unwrap_or(true)
    }

    fn current_admin_url(&self) -> String {
        self.with_gateway(|gw| {
            let snap = gw.state.current_snapshot();
            format_admin_ui_url(gw.listen_addr.port(), &snap.config.data.admin_token)
        })
        .unwrap_or_else(|| self.fallback.lock().admin_ui_url.clone())
    }

    pub(crate) fn current_mcp_entry_url(&self) -> String {
        self.with_gateway(|gw| format_gateway_entry_url(gw.listen_addr.port()))
            .unwrap_or_else(|| self.fallback.lock().mcp_entry_url.clone())
    }

    fn current_bound_port(&self) -> Option<u16> {
        self.with_gateway(|gw| gw.listen_addr.port())
    }

    pub(crate) fn compute_tray_status_text(&self) -> String {
        self.with_gateway(|gw| {
            let summary = gw.state.upstream_readiness_summary();
            format_tray_status_summary(gw.listen_addr.port(), Some(summary))
        })
        .unwrap_or_else(|| format_tray_status_summary(self.fallback.lock().listen_port, None))
    }

    pub(crate) fn replace_status_menu_item(
        &self,
        item: MenuItem<tauri::Wry>,
        initial_status: &str,
    ) {
        self.status_menu_item.lock().replace(item);
        *self.last_status_text.lock() = initial_status.to_string();
    }

    /// 单飞获取或按需刷新端口冲突诊断快照
    async fn resolve_port_conflict_info(
        &self,
        force_refresh: bool,
    ) -> Result<PortConflictInfo, String> {
        if !force_refresh && let Some(cached) = self.port_conflict.lock().clone() {
            return Ok(cached);
        }
        let _probe_guard = self.port_conflict_probe_lock.lock().await;
        if !force_refresh && let Some(cached) = self.port_conflict.lock().clone() {
            return Ok(cached);
        }
        let (host, port) = self.conflict_target.lock().clone();
        let info =
            tauri::async_runtime::spawn_blocking(move || build_port_conflict_info(host, port))
                .await
                .map_err(|e| format!("探测占用进程失败：{e}"))?;
        // 晚到探测结果仅在仍未运行网关时写回，防止覆写已恢复状态
        {
            let gw_guard = self.gateway.lock();
            if gw_guard.is_none() {
                *self.port_conflict.lock() = Some(info.clone());
            }
        }
        Ok(info)
    }

    /// 写入新启动的网关实例并同步刷新回退地址与冲突状态
    fn install_running_gateway(
        &self,
        gw: RunningGateway,
        allow_recover_from_quitting: bool,
    ) -> Result<
        (
            tokio::sync::broadcast::Receiver<GatewayEvent>,
            CancellationToken,
        ),
        RunningGateway,
    > {
        let mut gateway_guard = self.gateway.lock();
        if allow_recover_from_quitting {
            self.quitting.store(false, Ordering::SeqCst);
        } else if self.is_quitting() {
            return Err(gw);
        }
        let listen_port = gw.listen_addr.port();
        let host = gw.listen_addr.ip().to_string();
        let admin_ui_url = gw.admin_ui_url.clone();
        let mcp_entry_url = gw.mcp_entry_url.clone();
        let event_rx = gw.state.subscribe_events();
        let shutdown_ct = gw.shutdown_token();

        {
            let mut fb = self.fallback.lock();
            fb.listen_port = listen_port;
            fb.admin_ui_url = admin_ui_url;
            fb.mcp_entry_url = mcp_entry_url;
        }
        *self.conflict_target.lock() = (host, listen_port);
        *self.port_conflict.lock() = None;
        *gateway_guard = Some(gw);
        Ok((event_rx, shutdown_ct))
    }

    /// 在未退出时写入新启动的网关实例并返回事件与取消令牌
    fn try_install_running_gateway(
        &self,
        gw: RunningGateway,
    ) -> Result<
        (
            tokio::sync::broadcast::Receiver<GatewayEvent>,
            CancellationToken,
        ),
        RunningGateway,
    > {
        self.install_running_gateway(gw, false)
    }

    /// 刷新托盘状态行与悬停提示，未变化时跳过
    pub(crate) fn sync_tray_status(&self, app: &AppHandle) {
        if self.is_quitting() {
            return;
        }
        let next_text = self.compute_tray_status_text();
        let text_changed = {
            let mut prev = self.last_status_text.lock();
            if *prev == next_text {
                false
            } else {
                *prev = next_text.clone();
                true
            }
        };
        if !text_changed {
            return;
        }
        let item = self.status_menu_item.lock().clone();
        let app_handle = app.clone();
        let _ = app.run_on_main_thread(move || {
            if let Some(item) = item {
                let _ = item.set_text(&next_text);
            }
            if let Some(tray) = app_handle.tray_by_id(TRAY_ID) {
                let _ = tray.set_tooltip(Some(format!("Zevan · {next_text}")));
            }
        });
    }
}

fn format_admin_ui_url(port: u16, admin_token: &str) -> String {
    format!("http://127.0.0.1:{port}/ui/#token={admin_token}")
}

fn format_gateway_entry_url(port: u16) -> String {
    format!("http://127.0.0.1:{port}/gateway")
}

fn main() {
    if let Ok(paths) = DataPaths::resolve(None) {
        let _ = paths.ensure_dirs();
        let file_appender = tracing_appender::rolling::daily(&paths.logs_dir, "zevan-desktop.log");
        let (non_blocking, _guard) = tracing_appender::non_blocking(file_appender);
        tracing_subscriber::registry()
            .with(EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new("info")))
            .with(fmt::layer().with_ansi(false).with_writer(non_blocking))
            .init();
        run_tauri_app();
    } else {
        run_tauri_app();
    }
}

#[tauri::command]
fn get_desktop_admin_token(
    window: tauri::WebviewWindow,
    state: tauri::State<'_, Arc<DesktopState>>,
) -> Option<String> {
    let caller_url = window.url().ok()?;
    let (bound_port, token) = state.with_gateway(|gw| {
        (
            gw.listen_addr.port(),
            gw.state
                .current_snapshot()
                .config
                .data
                .admin_token
                .expose()
                .to_string(),
        )
    })?;
    resolve_admin_token_for_caller(window.label(), &caller_url, bound_port, token)
}

/// 检查桌面端应用更新
#[tauri::command]
async fn check_app_update(
    app: AppHandle,
    state: tauri::State<'_, Arc<DesktopState>>,
) -> Result<UpdateCheckResult, String> {
    check_app_update_impl(&app, &state).await
}

/// 下载并验签待安装更新包
#[tauri::command]
async fn download_app_update(
    app: AppHandle,
    state: tauri::State<'_, Arc<DesktopState>>,
) -> Result<u64, String> {
    download_app_update_impl(&app, &state).await
}

/// 优雅停机后安装已下载更新
#[tauri::command]
async fn install_downloaded_update(
    app: AppHandle,
    state: tauri::State<'_, Arc<DesktopState>>,
) -> Result<(), String> {
    install_downloaded_update_impl(&app, &state).await
}

/// 使用白名单校验并打开外链
#[tauri::command]
fn open_external_url(url: String) -> Result<(), String> {
    open_whitelisted_url(&url)
}

/// 读取本机已安装的系统字体列表
#[tauri::command]
async fn list_system_fonts() -> Result<Vec<SystemFontOption>, String> {
    list_system_fonts_cached().await
}

/// 获取当前启动端口冲突诊断快照
#[tauri::command]
async fn get_port_conflict_info(
    state: tauri::State<'_, Arc<DesktopState>>,
) -> Result<PortConflictInfo, String> {
    state.resolve_port_conflict_info(false).await
}

/// 重新尝试绑定原配置端口并启动网关
#[tauri::command]
async fn retry_gateway_port(
    app: AppHandle,
    state: tauri::State<'_, Arc<DesktopState>>,
) -> Result<RetryPortResult, String> {
    let _guard = state.startup_lock.lock().await;
    if state.is_quitting() {
        return Err("应用正在退出".into());
    }
    if state.has_running_gateway() {
        return Ok(RetryPortResult {
            started: true,
            info: None,
            error: None,
        });
    }

    match start_gateway(None).await {
        Ok(gw) => {
            finalize_gateway_activation_from_dialog(&app, &state, gw).await?;
            Ok(RetryPortResult {
                started: true,
                info: None,
                error: None,
            })
        }
        Err(err) if is_addr_in_use_error(&err) => {
            let (host, port) = read_configured_listen_target(None);
            *state.conflict_target.lock() = (host, port);
            let info = state.resolve_port_conflict_info(true).await?;
            let err_msg = match info.process.pid {
                Some(pid) => format!(
                    "端口 {} 仍被占用（PID {pid}），请释放后重试或改用新端口",
                    info.port
                ),
                None => format!("端口 {} 仍被占用，请释放后重试或改用新端口", info.port),
            };
            Ok(RetryPortResult {
                started: false,
                info: Some(info),
                error: Some(err_msg),
            })
        }
        Err(err) => Err(format!("启动网关失败：{err}")),
    }
}

/// 校验并持久化新端口，随即启动主网关、托盘与主窗口
#[tauri::command]
async fn save_new_gateway_port(
    app: AppHandle,
    state: tauri::State<'_, Arc<DesktopState>>,
    raw_port: String,
) -> Result<(), String> {
    let _guard = state.startup_lock.lock().await;
    if state.is_quitting() {
        return Err("应用正在退出".into());
    }
    if state.has_running_gateway() {
        return Ok(());
    }
    let conflict_port = state.conflict_target.lock().1;
    let gw = apply_new_port_and_start_gateway(None, conflict_port, &raw_port).await?;
    finalize_gateway_activation_from_dialog(&app, &state, gw).await
}

/// 复制冲突占用进程信息至系统剪贴板
#[tauri::command]
async fn copy_conflict_process_info(
    state: tauri::State<'_, Arc<DesktopState>>,
) -> Result<(), String> {
    let info = state
        .port_conflict
        .lock()
        .clone()
        .ok_or_else(|| "占用进程信息尚未就绪，请稍候重试".to_string())?;
    let text = format_conflict_clipboard_text(&info);
    tauri::async_runtime::spawn_blocking(move || copy_to_clipboard(&text))
        .await
        .map_err(|e| format!("写入剪贴板任务失败：{e}"))??;
    Ok(())
}

/// 从端口冲突诊断窗安全退出应用
#[tauri::command]
fn quit_port_conflict_app(app: AppHandle) {
    graceful_quit_app(&app);
}

/// 在诊断窗恢复网关后切回主线程挂载托盘、拉起主窗口并关闭诊断窗
async fn finalize_gateway_activation_from_dialog(
    app: &AppHandle,
    state: &Arc<DesktopState>,
    gw: RunningGateway,
) -> Result<(), String> {
    let bound_port = gw.listen_addr.port();
    let (event_rx, shutdown_ct) = match state.try_install_running_gateway(gw) {
        Ok(handles) => handles,
        Err(gw) => {
            gw.shutdown().await;
            return Err("应用正在退出".into());
        }
    };
    state.ensure_main_window_capability(app, bound_port);
    let app_for_ui = app.clone();
    let state_for_ui = Arc::clone(state);

    if let Err(e) = app.run_on_main_thread(move || {
        if !state_for_ui.tray_initialized.swap(true, Ordering::SeqCst)
            && let Err(err) = setup_tray(&app_for_ui, &state_for_ui)
        {
            state_for_ui.tray_initialized.store(false, Ordering::SeqCst);
            tracing::error!("初始化系统托盘失败: {err}");
        }
        state_for_ui.sync_tray_status(&app_for_ui);
        show_or_recreate_main_window(&app_for_ui);
        if let Some(diag_win) = app_for_ui.get_webview_window(PORT_CONFLICT_WIN_LABEL) {
            let _ = diag_win.close();
        }
    }) {
        // 主线程切回失败时回滚已安装网关，避免无界面驻留
        let installed_gw = state.gateway.lock().take();
        if let Some(installed_gw) = installed_gw {
            installed_gw.shutdown().await;
        }
        return Err(format!("切换主线程初始化界面失败：{e}"));
    }

    spawn_tray_status_watcher(app.clone(), Arc::clone(state), event_rx, shutdown_ct);
    Ok(())
}

fn serve_diagnostic_page() -> HttpResponse<Cow<'static, [u8]>> {
    HttpResponse::builder()
        .status(StatusCode::OK)
        .header(CONTENT_TYPE, "text/html; charset=utf-8")
        .header(CONTENT_SECURITY_POLICY, DIAG_PAGE_CSP)
        .header(X_CONTENT_TYPE_OPTIONS, "nosniff")
        .body(Cow::Borrowed(PORT_CONFLICT_HTML))
        .unwrap_or_else(|_| HttpResponse::new(Cow::Borrowed(PORT_CONFLICT_HTML)))
}

fn run_tauri_app() {
    let mut updater_builder = tauri_plugin_updater::Builder::new();
    if let Some(pubkey) = compile_time_updater_pubkey() {
        updater_builder = updater_builder.pubkey(pubkey);
    }

    let app = tauri::Builder::default()
        .register_uri_scheme_protocol(DIAG_URI_SCHEME, |_ctx, _req| serve_diagnostic_page())
        .plugin(updater_builder.build())
        .plugin(tauri_plugin_single_instance::init(|app, args, _cwd| {
            // 静默标记保持驻留，常规二次启动唤醒主窗口或冲突诊断窗
            if should_start_minimized(&args) {
                return;
            }
            let handle = app.clone();
            let _ = app.run_on_main_thread(move || activate_active_window(&handle));
        }))
        .invoke_handler(tauri::generate_handler![
            get_desktop_admin_token,
            check_app_update,
            download_app_update,
            install_downloaded_update,
            open_external_url,
            list_system_fonts,
            pick_directory,
            pick_compose_files,
            get_port_conflict_info,
            retry_gateway_port,
            save_new_gateway_port,
            copy_conflict_process_info,
            quit_port_conflict_app,
        ])
        .setup(|app| {
            let setup_start = Instant::now();
            let autostart_start = Instant::now();
            let desktop_exe = std::env::current_exe().ok();
            if let Some(ref exe) = desktop_exe
                && let Err(err) = heal_autostart_if_needed(exe)
            {
                tracing::warn!("开机自启路径自愈失败: {err}");
            }
            let heal_autostart_ms = autostart_start.elapsed().as_millis() as u64;

            let gateway_start = Instant::now();
            match tauri::async_runtime::block_on(async { start_gateway(None).await }) {
                Ok(gw) => {
                    let start_gateway_ms = gateway_start.elapsed().as_millis() as u64;
                    let bound_port = gw.listen_addr.port();
                    let (raw_state, event_rx, shutdown_ct) = DesktopState::new_running(gw);
                    let desktop_state = Arc::new(raw_state);
                    app.manage(desktop_state.clone());
                    desktop_state.ensure_main_window_capability(app.handle(), bound_port);

                    let tray_start = Instant::now();
                    setup_tray(app.handle(), &desktop_state)?;
                    let setup_tray_ms = tray_start.elapsed().as_millis() as u64;
                    desktop_state.tray_initialized.store(true, Ordering::SeqCst);
                    spawn_tray_status_watcher(
                        app.handle().clone(),
                        desktop_state,
                        event_rx,
                        shutdown_ct,
                    );

                    // 带静默标记启动时仅驻留托盘，不创建主窗口
                    let minimized = should_start_minimized(std::env::args());
                    let first_window_ms = if !minimized {
                        let win_start = Instant::now();
                        show_or_recreate_main_window(app.handle());
                        win_start.elapsed().as_millis() as u64
                    } else {
                        0
                    };
                    let total_ms = setup_start.elapsed().as_millis() as u64;
                    tracing::debug!(
                        heal_autostart_ms,
                        start_gateway_ms,
                        setup_tray_ms,
                        first_window_ms,
                        total_ms,
                        minimized,
                        "桌面端冷启动分阶段耗时"
                    );
                    Ok(())
                }
                Err(err) if is_addr_in_use_error(&err) => {
                    let (host, port) = read_configured_listen_target(None);
                    tracing::warn!("启动端口 {host}:{port} 已被占用，打开端口冲突诊断窗");
                    let desktop_state = Arc::new(DesktopState::new_conflicted(host.clone(), port));
                    app.manage(desktop_state.clone());

                    // 后台单飞预探测占用进程，避免阻塞诊断窗首帧显示
                    let bg_state = Arc::clone(&desktop_state);
                    tauri::async_runtime::spawn(async move {
                        let _ = bg_state.resolve_port_conflict_info(false).await;
                    });

                    show_or_create_port_conflict_window(app.handle());
                    Ok(())
                }
                Err(err) => Err(Box::new(std::io::Error::other(err.to_string()))),
            }
        })
        .on_window_event(|window, event| match event {
            WindowEvent::CloseRequested { api, .. } => {
                let Some(state) = window.try_state::<Arc<DesktopState>>() else {
                    return;
                };
                if window.label() == PORT_CONFLICT_WIN_LABEL {
                    if !state.is_quitting() && !state.has_running_gateway() {
                        graceful_quit_app(window.app_handle());
                    }
                    return;
                }
                match resolve_main_window_close_action(
                    state.is_quitting(),
                    state.should_close_to_tray(),
                    state.is_tray_ready(window.app_handle()),
                ) {
                    MainWindowCloseAction::AllowClose => {}
                    MainWindowCloseAction::QuitApp => {
                        api.prevent_close();
                        let _ = window.hide();
                        graceful_quit_app(window.app_handle());
                    }
                    MainWindowCloseAction::HideFallback => {
                        api.prevent_close();
                        let _ = window.hide();
                    }
                    MainWindowCloseAction::DestroyToTray => {
                        api.prevent_close();
                        let _ = window.hide();
                        let app_handle = window.app_handle().clone();
                        let _ = window.app_handle().run_on_main_thread(move || {
                            if let Some(win) = app_handle.get_webview_window(MAIN_WIN_LABEL)
                                && !win.is_visible().unwrap_or(false)
                            {
                                let _ = win.destroy();
                            }
                        });
                    }
                }
            }
            WindowEvent::Destroyed => {
                if window.label() != MAIN_WIN_LABEL {
                    return;
                }
                let Some(state) = window.try_state::<Arc<DesktopState>>() else {
                    return;
                };
                if state.is_quitting() {
                    return;
                }
                if state
                    .recreate_main_window_on_destroy
                    .swap(false, Ordering::SeqCst)
                {
                    let app_handle = window.app_handle().clone();
                    let _ = window
                        .app_handle()
                        .run_on_main_thread(move || show_or_recreate_main_window(&app_handle));
                    return;
                }
                let generation = state.main_window_generation.fetch_add(1, Ordering::SeqCst) + 1;
                schedule_idle_working_set_trim(
                    window.app_handle().clone(),
                    Arc::clone(&state),
                    generation,
                );
            }
            _ => {}
        })
        .build(tauri::generate_context!());
    let app = match app {
        Ok(app) => app,
        Err(err) => {
            tracing::error!("构建 zevan 桌面应用失败: {err}");
            eprintln!("构建 zevan 桌面应用失败: {err}");
            std::process::exit(1);
        }
    };

    app.run(|app_handle, event| match event {
        tauri::RunEvent::ExitRequested { code, api, .. } => {
            if let Some(state) = app_handle.try_state::<Arc<DesktopState>>()
                && should_prevent_app_exit(
                    state.is_quitting(),
                    state.has_running_gateway(),
                    state.is_tray_ready(app_handle),
                    code,
                )
            {
                api.prevent_exit();
            }
        }
        #[cfg(target_os = "macos")]
        tauri::RunEvent::Reopen {
            has_visible_windows: false,
            ..
        } => activate_active_window(app_handle),
        _ => {}
    });
}

/// 停止内嵌网关与全部托管子进程
pub(crate) async fn shutdown_gateway_for_exit(app: &AppHandle, state: &DesktopState) -> bool {
    if state
        .quitting
        .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
        .is_err()
    {
        return false;
    }

    if let Some(win) = app.get_webview_window(MAIN_WIN_LABEL) {
        let _ = win.hide();
    }
    if let Some(diag_win) = app.get_webview_window(PORT_CONFLICT_WIN_LABEL) {
        let _ = diag_win.hide();
    }

    let maybe_gw = state.gateway.lock().take();
    if let Some(gw) = maybe_gw {
        gw.shutdown().await;
    }
    true
}

/// 重启内嵌网关并同步刷新回退地址、冲突目标与退出标志
async fn restart_gateway_state(
    state: &DesktopState,
    data_dir: Option<PathBuf>,
) -> Result<
    (
        tokio::sync::broadcast::Receiver<GatewayEvent>,
        CancellationToken,
    ),
    String,
> {
    let gw = start_gateway(data_dir)
        .await
        .map_err(|e| format!("重启内嵌网关失败: {e}"))?;
    match state.install_running_gateway(gw, true) {
        Ok(handles) => Ok(handles),
        Err(gw) => {
            gw.shutdown().await;
            Err("重启内嵌网关失败: 安装网关状态失败".into())
        }
    }
}

/// 恢复已中止退出的内嵌网关与托盘
pub(crate) async fn recover_gateway_after_aborted_exit(
    app: &AppHandle,
    state: &Arc<DesktopState>,
) -> Result<(), String> {
    match restart_gateway_state(state, None).await {
        Ok((event_rx, shutdown_ct)) => {
            if let Some(bound_port) = state.current_bound_port() {
                state.ensure_main_window_capability(app, bound_port);
            }
            spawn_tray_status_watcher(app.clone(), Arc::clone(state), event_rx, shutdown_ct);
            state.sync_tray_status(app);
            Ok(())
        }
        Err(err) => {
            state.quitting.store(false, Ordering::SeqCst);
            Err(err)
        }
    }
}

/// 幂等安全停止网关并退出进程
pub(crate) fn graceful_quit_app(app: &AppHandle) {
    let Some(state) = app.try_state::<Arc<DesktopState>>() else {
        app.exit(0);
        return;
    };
    let state_clone = Arc::clone(&state);
    let app_clone = app.clone();
    tauri::async_runtime::spawn(async move {
        if shutdown_gateway_for_exit(&app_clone, &state_clone).await {
            app_clone.exit(0);
        }
    });
}

fn focus_existing_window(win: &tauri::WebviewWindow) {
    if win.is_minimized().unwrap_or(false) {
        let _ = win.unminimize();
    }
    let _ = win.show();
    // 短暂切换置顶再还原，突破 Windows 前台激活锁
    let was_always_on_top = win.is_always_on_top().unwrap_or(false);
    if !was_always_on_top {
        let _ = win.set_always_on_top(true);
        let _ = win.set_always_on_top(false);
    }
    let _ = win.set_focus();
}

fn diagnostic_window_url() -> Option<url::Url> {
    #[cfg(windows)]
    let raw = format!("http://{DIAG_URI_SCHEME}.localhost/index.html");
    #[cfg(not(windows))]
    let raw = format!("{DIAG_URI_SCHEME}://localhost/index.html");
    url::Url::parse(&raw).ok()
}

/// 显示或创建本地端口冲突极简诊断窗
fn show_or_create_port_conflict_window(app: &AppHandle) {
    let Some(state) = app.try_state::<Arc<DesktopState>>() else {
        return;
    };
    if state.is_quitting() {
        return;
    }

    if let Some(win) = app.get_webview_window(PORT_CONFLICT_WIN_LABEL) {
        focus_existing_window(&win);
        return;
    }

    let Some(diag_url) = diagnostic_window_url() else {
        return;
    };

    let build_base = || {
        WebviewWindowBuilder::new(
            app,
            PORT_CONFLICT_WIN_LABEL,
            WebviewUrl::CustomProtocol(diag_url.clone()),
        )
        .title("Zevan · 端口冲突诊断")
        .resizable(false)
        .maximizable(false)
        .minimizable(true)
        .inner_size(460.0, 326.0)
        .center()
    };

    let mut builder = build_base();
    if let Ok(win_icon) = load_app_icon() {
        builder = match builder.icon(win_icon) {
            Ok(with_icon) => with_icon,
            Err(_) => build_base(),
        };
    }
    if let Ok(win) = builder.build() {
        let _ = win.set_focus();
    }
}

/// 主窗口销毁后延迟提示系统回收闲置物理页
fn schedule_idle_working_set_trim(
    app: AppHandle,
    state: Arc<DesktopState>,
    expected_generation: u64,
) {
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(IDLE_TRIM_DELAY).await;
        let current_generation = state.main_window_generation.load(Ordering::SeqCst);
        let main_exists = app.get_webview_window(MAIN_WIN_LABEL).is_some();
        if should_trim_idle_working_set(
            state.is_quitting(),
            main_exists,
            expected_generation,
            current_generation,
        ) {
            let _ = trim_current_process_working_set();
        }
    });
}

/// 唤醒当前激活窗口
fn activate_active_window(app: &AppHandle) {
    if let Some(state) = app.try_state::<Arc<DesktopState>>()
        && !state.has_running_gateway()
    {
        show_or_create_port_conflict_window(app);
        return;
    }
    show_or_recreate_main_window(app);
}

/// 展示已有主窗口或在销毁及端口变更后按最新网关端口与令牌无感重建
pub(crate) fn show_or_recreate_main_window(app: &AppHandle) {
    let wake_start = Instant::now();
    let Some(state) = app.try_state::<Arc<DesktopState>>() else {
        return;
    };
    if state.is_quitting() || !state.has_running_gateway() {
        return;
    }

    state.main_window_generation.fetch_add(1, Ordering::SeqCst);

    let Some(bound_port) = state.current_bound_port() else {
        return;
    };
    state.ensure_main_window_capability(app, bound_port);

    if let Some(win) = app.get_webview_window(MAIN_WIN_LABEL) {
        let port_matches = win
            .url()
            .ok()
            .is_some_and(|u| is_allowed_main_window_url(&u, bound_port));
        if port_matches {
            let focus_start = Instant::now();
            focus_existing_window(&win);
            tracing::debug!(
                mode = "focus_existing",
                focus_ms = focus_start.elapsed().as_millis() as u64,
                total_ms = wake_start.elapsed().as_millis() as u64,
                "主窗口唤醒完成"
            );
            return;
        }
        state
            .recreate_main_window_on_destroy
            .store(true, Ordering::SeqCst);
        if win.destroy().is_err() {
            state
                .recreate_main_window_on_destroy
                .store(false, Ordering::SeqCst);
        }
        return;
    }

    let target_url_str = state.current_admin_url();
    let Ok(parsed_url) = url::Url::parse(&target_url_str) else {
        return;
    };

    let build_base = || {
        WebviewWindowBuilder::new(
            app,
            MAIN_WIN_LABEL,
            WebviewUrl::External(parsed_url.clone()),
        )
        .title("Zevan · 本机 MCP 网关")
        .decorations(false)
        .shadow(true)
        .resizable(true)
        .inner_size(1260.0, 820.0)
        .min_inner_size(920.0, 600.0)
        .center()
        .on_navigation(move |url| is_allowed_main_window_url(url, bound_port))
    };

    let mut builder = build_base();
    let icon_start = Instant::now();
    if let Ok(win_icon) = load_app_icon() {
        builder = match builder.icon(win_icon) {
            Ok(with_icon) => with_icon,
            Err(_) => build_base(),
        };
    }
    let icon_ms = icon_start.elapsed().as_millis() as u64;

    let build_start = Instant::now();
    if let Ok(win) = builder.build() {
        let build_ms = build_start.elapsed().as_millis() as u64;
        let focus_start = Instant::now();
        focus_existing_window(&win);
        tracing::debug!(
            mode = "recreate",
            icon_ms,
            build_ms,
            focus_ms = focus_start.elapsed().as_millis() as u64,
            total_ms = wake_start.elapsed().as_millis() as u64,
            "主窗口重建完成"
        );
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::icons::load_tray_icon;
    use zevan_core::{ConfigSnapshot, UpstreamReadinessSummary, save_versioned_json};

    /// 校验桌面端地址、托盘图标下采样与无网关状态文案格式化
    #[test]
    fn desktop_urls_tray_icon_and_fallback_status_formatting() {
        assert_eq!(
            format_gateway_entry_url(18765),
            "http://127.0.0.1:18765/gateway"
        );
        assert_eq!(
            format_admin_ui_url(18765, "zv_adm_test"),
            "http://127.0.0.1:18765/ui/#token=zv_adm_test"
        );

        let app_img = load_app_icon().expect("load desktop app icon");
        assert_eq!(app_img.width(), 512);
        assert_eq!(app_img.height(), 512);
        let app_img_cached = load_app_icon().expect("load cached desktop app icon");
        assert_eq!(app_img_cached.width(), 512);
        assert_eq!(app_img_cached.height(), 512);
        assert_eq!(icons::app_icon_decode_count(), 1);

        let tray_img = load_tray_icon().expect("load tray icon");
        assert_eq!(tray_img.width(), 32);
        assert_eq!(tray_img.height(), 32);

        let disconnected_state = DesktopState::new_conflicted("127.0.0.1".into(), 18765);
        assert!(disconnected_state.should_close_to_tray());
        assert_eq!(
            disconnected_state.compute_tray_status_text(),
            "网关运行中 · 端口 18765"
        );
        assert_eq!(
            format_tray_status_summary(
                18765,
                Some(UpstreamReadinessSummary { ready: 2, total: 5 })
            ),
            "服务就绪：2/5 · 端口 18765"
        );
    }

    /// 校验停机后重启网关并同步刷新回退地址、冲突目标与退出标志
    #[tokio::test]
    async fn restart_gateway_state_recovers_gateway_and_refreshes_endpoints() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path();
        let paths = DataPaths::from_root(dir.to_path_buf());
        let snap = ConfigSnapshot::load_or_init(&paths).unwrap();
        let mut cfg = snap.config.data.clone();
        cfg.listen = "127.0.0.1:0".into();
        save_versioned_json(
            &paths.config_file,
            &paths.backups_dir,
            "config",
            Some(&snap.config.revision),
            &cfg,
        )
        .unwrap();

        let gw = start_gateway(Some(dir.to_path_buf())).await.unwrap();
        let (state, _rx0, _ct0) = DesktopState::new_running(gw);
        state.quitting.store(true, Ordering::SeqCst);

        // 模拟更新安装前停机
        let old_gw = state.gateway.lock().take();
        if let Some(old_gw) = old_gw {
            old_gw.shutdown().await;
        }
        assert!(!state.has_running_gateway());

        // 模拟安装失败后原地恢复网关，并同步刷新 fallback 与 conflict_target
        let (_rx, ct) = restart_gateway_state(&state, Some(dir.to_path_buf()))
            .await
            .unwrap();
        assert!(!state.is_quitting());
        assert!(!ct.is_cancelled());

        let port = state
            .with_gateway(|g| g.listen_addr.port())
            .expect("gateway restored");
        assert_eq!(state.fallback.lock().listen_port, port);
        assert_eq!(state.conflict_target.lock().1, port);
        assert!(state.port_conflict.lock().is_none());

        // 已运行网关后，晚到的端口冲突探测结果不得写回污染 port_conflict
        let _ = state.resolve_port_conflict_info(true).await.unwrap();
        assert!(state.port_conflict.lock().is_none());

        let resp = reqwest::get(format!("http://127.0.0.1:{port}/health"))
            .await
            .unwrap();
        assert!(resp.status().is_success());

        let recovered = state.gateway.lock().take();
        if let Some(recovered) = recovered {
            recovered.shutdown().await;
        }
    }

    /// 校验端口冲突诊断页附带收紧的 CSP 与 nosniff 响应头
    #[test]
    fn diagnostic_page_includes_strict_csp_and_nosniff_headers() {
        let resp = serve_diagnostic_page();
        assert_eq!(resp.status(), StatusCode::OK);
        let csp = resp
            .headers()
            .get(CONTENT_SECURITY_POLICY)
            .and_then(|v| v.to_str().ok())
            .unwrap_or("");
        assert!(csp.contains("default-src 'none'"));
        assert!(csp.contains("frame-ancestors 'none'"));
        assert_eq!(
            resp.headers()
                .get(X_CONTENT_TYPE_OPTIONS)
                .and_then(|v| v.to_str().ok()),
            Some("nosniff")
        );
    }

    /// 校验主窗口与端口冲突诊断窗的最小权限配置
    #[test]
    fn capabilities_grant_scoped_custom_commands() {
        let cap: serde_json::Value =
            serde_json::from_str(include_str!("../capabilities/default.json"))
                .expect("parse capabilities/default.json");
        assert!(
            cap.get("remote").is_none(),
            "default.json must not statically grant remote URLs"
        );

        let perms: Vec<&str> = cap["permissions"]
            .as_array()
            .expect("permissions array")
            .iter()
            .filter_map(serde_json::Value::as_str)
            .collect();
        let actual_set: std::collections::BTreeSet<&str> = perms.iter().copied().collect();
        let expected_set: std::collections::BTreeSet<&str> =
            MAIN_WINDOW_RUNTIME_PERMISSIONS.iter().copied().collect();
        assert_eq!(
            perms.len(),
            actual_set.len(),
            "duplicate permissions in default.json"
        );
        assert_eq!(
            actual_set, expected_set,
            "default.json permissions must strictly match MAIN_WINDOW_RUNTIME_PERMISSIONS"
        );

        let diag_cap: serde_json::Value =
            serde_json::from_str(include_str!("../capabilities/port-conflict.json"))
                .expect("parse capabilities/port-conflict.json");
        assert!(
            diag_cap.get("remote").is_none(),
            "port-conflict capability must not grant remote URLs"
        );
        let diag_windows: Vec<&str> = diag_cap["windows"]
            .as_array()
            .expect("windows array")
            .iter()
            .filter_map(serde_json::Value::as_str)
            .collect();
        assert_eq!(diag_windows, vec![PORT_CONFLICT_WIN_LABEL]);

        let diag_perms: Vec<&str> = diag_cap["permissions"]
            .as_array()
            .expect("permissions array")
            .iter()
            .filter_map(serde_json::Value::as_str)
            .collect();
        for required in [
            "core:default",
            "allow-get-port-conflict-info",
            "allow-retry-gateway-port",
            "allow-save-new-gateway-port",
            "allow-copy-conflict-process-info",
            "allow-quit-port-conflict-app",
        ] {
            assert!(
                diag_perms.contains(&required),
                "missing ACL permission in port-conflict.json: {required}"
            );
        }
    }

    /// 校验 Windows 剪贴板 UTF-16LE BOM 中文编码与退出中拒绝安装网关
    #[tokio::test]
    async fn clipboard_utf16le_encoding_and_quitting_install_guard() {
        let sample = format!(
            "{}\nD:\\项目目录\\服务.exe",
            port_conflict::RESTRICTED_PROCESS_LABEL
        );
        let bytes = clipboard::encode_windows_clipboard_bytes(&sample);
        assert_eq!(&bytes[..2], &[0xFF, 0xFE]);
        let units: Vec<u16> = bytes[2..]
            .as_chunks::<2>()
            .0
            .iter()
            .map(|c| u16::from_le_bytes(*c))
            .collect();
        assert_eq!(String::from_utf16(&units).unwrap(), sample);

        // 退出态下 try_install_running_gateway 必须拒绝并返回句柄供调用方停机
        let tmp = tempfile::tempdir().unwrap();
        let paths = DataPaths::from_root(tmp.path().to_path_buf());
        let snap = ConfigSnapshot::load_or_init(&paths).unwrap();
        let mut cfg = snap.config.data.clone();
        cfg.listen = "127.0.0.1:0".into();
        save_versioned_json(
            &paths.config_file,
            &paths.backups_dir,
            "config",
            Some(&snap.config.revision),
            &cfg,
        )
        .unwrap();

        let gw = start_gateway(Some(tmp.path().to_path_buf())).await.unwrap();
        let state = DesktopState::new_conflicted("127.0.0.1".into(), 18765);
        state.quitting.store(true, Ordering::SeqCst);
        let rejected = match state.try_install_running_gateway(gw) {
            Ok(_) => panic!("quitting state must reject installing new gateway"),
            Err(rejected) => rejected,
        };
        assert!(!state.has_running_gateway());
        rejected.shutdown().await;
    }

    /// D2 回归测试：静态 default capability 禁止包含端口通配 remote origin
    #[test]
    fn d2_capability_manifest_has_no_wildcard_port_origin() {
        let raw = include_str!("../capabilities/default.json");
        assert!(
            !raw.contains("127.0.0.1:*"),
            "default.json must not grant wildcard localhost port remote capability"
        );
        let parsed: serde_json::Value = serde_json::from_str(raw).unwrap();
        assert!(
            parsed.get("remote").is_none(),
            "default.json must not declare static remote urls"
        );
    }

    /// D2 回归测试：导航守卫与管理令牌来源校验仅放行当前绑定端口的 `/ui/` 页面
    #[test]
    fn d2_navigation_guard_and_admin_token_origin_reject_other_ports() {
        let bound_port = 18765;
        let allowed = url::Url::parse("http://127.0.0.1:18765/ui/projects#token=abc").unwrap();
        assert!(is_allowed_main_window_url(&allowed, bound_port));
        assert_eq!(
            resolve_admin_token_for_caller(
                MAIN_WIN_LABEL,
                &allowed,
                bound_port,
                "zv_adm_ok".into()
            ),
            Some("zv_adm_ok".to_string())
        );

        let rejected_cases = [
            "http://127.0.0.1:19999/ui/",
            "http://127.0.0.1:18765/gateway",
            "http://127.0.0.1:18765/ui",
            "https://127.0.0.1:18765/ui/",
            "http://localhost:18765/ui/",
            "http://user:pass@127.0.0.1:18765/ui/",
            "https://example.com/ui/",
            "file:///tmp/index.html",
        ];
        for raw in rejected_cases {
            let url = url::Url::parse(raw).unwrap();
            assert!(
                !is_allowed_main_window_url(&url, bound_port),
                "navigation guard must reject {raw}"
            );
            assert_eq!(
                resolve_admin_token_for_caller(
                    MAIN_WIN_LABEL,
                    &url,
                    bound_port,
                    "zv_adm_secret".into()
                ),
                None,
                "admin token command must reject {raw}"
            );
        }

        assert_eq!(
            resolve_admin_token_for_caller(
                PORT_CONFLICT_WIN_LABEL,
                &allowed,
                bound_port,
                "zv_adm_secret".into()
            ),
            None
        );

        // 验证运行时 Capability 精确锁定到当前绑定端口且不开启 local 宽泛放行
        use tauri::ipc::RuntimeCapability;
        use tauri::utils::acl::capability::CapabilityFile;
        let CapabilityFile::Capability(cap) =
            build_main_window_runtime_capability(bound_port).build()
        else {
            panic!("expected single runtime capability");
        };
        assert!(!cap.local);
        assert_eq!(cap.windows, vec!["main".to_string()]);
        assert_eq!(
            cap.remote.as_ref().map(|r| r.urls.clone()),
            Some(vec!["http://127.0.0.1:18765/*".to_string()])
        );
        assert_eq!(cap.permissions.len(), MAIN_WINDOW_RUNTIME_PERMISSIONS.len());
    }

    /// 校验托盘销毁决策、应用防误退出守卫与闲置工作集修剪代次防竞态
    #[test]
    fn tray_destroy_exit_guard_and_idle_trim_decisions() {
        assert_eq!(
            resolve_main_window_close_action(false, true, true),
            MainWindowCloseAction::DestroyToTray
        );
        assert_eq!(
            resolve_main_window_close_action(false, true, false),
            MainWindowCloseAction::HideFallback
        );
        assert_eq!(
            resolve_main_window_close_action(false, false, true),
            MainWindowCloseAction::QuitApp
        );
        assert_eq!(
            resolve_main_window_close_action(true, true, true),
            MainWindowCloseAction::AllowClose
        );

        assert!(should_prevent_app_exit(false, true, true, None));
        assert!(!should_prevent_app_exit(true, true, true, None));
        assert!(!should_prevent_app_exit(false, false, true, None));
        assert!(!should_prevent_app_exit(false, true, false, None));
        assert!(!should_prevent_app_exit(false, true, true, Some(0)));

        assert!(should_trim_idle_working_set(false, false, 3, 3));
        assert!(!should_trim_idle_working_set(true, false, 3, 3));
        assert!(!should_trim_idle_working_set(false, true, 3, 3));
        assert!(!should_trim_idle_working_set(false, false, 3, 4));
    }
}
