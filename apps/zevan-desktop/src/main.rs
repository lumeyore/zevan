//! Zevan Tauri 2 桌面壳，管理单实例唤醒、托盘、端口冲突诊断与静默启动

#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::{
    borrow::Cow,
    io::Write,
    path::PathBuf,
    process::{Command, Stdio},
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};

#[cfg(windows)]
use std::os::windows::process::CommandExt;

mod directory_picker;
mod fonts;
mod port_conflict;
mod updater;

use parking_lot::Mutex;
use tauri::{
    AppHandle, Manager, WebviewUrl, WebviewWindowBuilder, WindowEvent,
    http::{
        Response as HttpResponse, StatusCode,
        header::{CONTENT_SECURITY_POLICY, CONTENT_TYPE, X_CONTENT_TYPE_OPTIONS},
    },
    image::Image,
    menu::{Menu, MenuItem, PredefinedMenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
};
use tracing_subscriber::{EnvFilter, fmt, layer::SubscriberExt, util::SubscriberInitExt};
use zevan_core::{
    CancellationToken, RunningGateway,
    config::DataPaths,
    desktop::{format_tray_status_summary, heal_autostart_if_needed, should_start_minimized},
    start_gateway,
};

use crate::{
    directory_picker::pick_project_directory,
    fonts::{SystemFontOption, list_system_fonts_cached, warmup_system_fonts},
    port_conflict::{
        PortConflictInfo, RetryPortResult, apply_new_port_and_start_gateway,
        build_port_conflict_info, format_conflict_clipboard_text, is_addr_in_use_error,
        read_configured_listen_target,
    },
    updater::{
        PendingUpdate, UpdateCheckResult, check_app_update_impl, compile_time_updater_pubkey,
        download_app_update_impl, install_downloaded_update_impl, open_whitelisted_url,
    },
};

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

const TRAY_ID: &str = "zevan-tray";
const MAIN_WIN_LABEL: &str = "main";
const PORT_CONFLICT_WIN_LABEL: &str = "port-conflict";
const DIAG_URI_SCHEME: &str = "zevan-diag";
const TRAY_SYNC_INTERVAL: Duration = Duration::from_secs(3);

const PORT_CONFLICT_HTML: &[u8] = include_bytes!("port_conflict.html");
const DIAG_PAGE_CSP: &str = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src 'self' data:; connect-src ipc: http://ipc.localhost https://ipc.localhost; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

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
    status_menu_item: Mutex<Option<MenuItem<tauri::Wry>>>,
    last_status_text: Mutex<String>,
    // 待下载或已就绪更新缓存
    pending_update: tokio::sync::Mutex<Option<PendingUpdate>>,
}

impl DesktopState {
    fn new_running(
        gw: RunningGateway,
    ) -> (
        Self,
        tokio::sync::broadcast::Receiver<zevan_core::state::GatewayEvent>,
        CancellationToken,
    ) {
        let listen_port = gw.listen_addr.port();
        let admin_ui_url = gw.admin_ui_url.clone();
        let mcp_entry_url = gw.mcp_entry_url.clone();
        let host = gw.listen_addr.ip().to_string();
        let event_rx = gw.state.subscribe_events();
        let shutdown_ct = gw.shutdown_token();

        let state = Self {
            gateway: Mutex::new(Some(gw)),
            fallback: Mutex::new(FallbackEndpoints {
                admin_ui_url,
                mcp_entry_url,
                listen_port,
            }),
            port_conflict: Mutex::new(None),
            conflict_target: Mutex::new((host, listen_port)),
            port_conflict_probe_lock: tokio::sync::Mutex::new(()),
            startup_lock: tokio::sync::Mutex::new(()),
            tray_initialized: AtomicBool::new(false),
            quitting: AtomicBool::new(false),
            status_menu_item: Mutex::new(None),
            last_status_text: Mutex::new(String::new()),
            pending_update: tokio::sync::Mutex::new(None),
        };
        (state, event_rx, shutdown_ct)
    }

    fn new_conflicted(host: String, port: u16) -> Self {
        Self {
            gateway: Mutex::new(None),
            fallback: Mutex::new(FallbackEndpoints {
                admin_ui_url: String::new(),
                mcp_entry_url: format_gateway_entry_url(port),
                listen_port: port,
            }),
            port_conflict: Mutex::new(None),
            conflict_target: Mutex::new((host, port)),
            port_conflict_probe_lock: tokio::sync::Mutex::new(()),
            startup_lock: tokio::sync::Mutex::new(()),
            tray_initialized: AtomicBool::new(false),
            quitting: AtomicBool::new(false),
            status_menu_item: Mutex::new(None),
            last_status_text: Mutex::new(String::new()),
            pending_update: tokio::sync::Mutex::new(None),
        }
    }

    fn is_quitting(&self) -> bool {
        self.quitting.load(Ordering::SeqCst)
    }

    fn has_running_gateway(&self) -> bool {
        self.gateway.lock().is_some()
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

    fn current_mcp_entry_url(&self) -> String {
        self.with_gateway(|gw| format_gateway_entry_url(gw.listen_addr.port()))
            .unwrap_or_else(|| self.fallback.lock().mcp_entry_url.clone())
    }

    fn compute_tray_status_text(&self) -> String {
        self.with_gateway(|gw| {
            let summary = gw.state.upstream_readiness_summary();
            format_tray_status_summary(gw.listen_addr.port(), Some(summary))
        })
        .unwrap_or_else(|| format_tray_status_summary(self.fallback.lock().listen_port, None))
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
            tokio::sync::broadcast::Receiver<zevan_core::state::GatewayEvent>,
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
            tokio::sync::broadcast::Receiver<zevan_core::state::GatewayEvent>,
            CancellationToken,
        ),
        RunningGateway,
    > {
        self.install_running_gateway(gw, false)
    }

    /// 刷新托盘状态行与悬停提示，未变化时跳过
    fn sync_tray_status(&self, app: &AppHandle) {
        if self.is_quitting() {
            return;
        }
        let next_text = self.compute_tray_status_text();
        {
            let mut prev = self.last_status_text.lock();
            if *prev == next_text {
                return;
            }
            *prev = next_text.clone();
        }
        if let Some(ref item) = *self.status_menu_item.lock() {
            let _ = item.set_text(&next_text);
        }
        if let Some(tray) = app.tray_by_id(TRAY_ID) {
            let _ = tray.set_tooltip(Some(format!("Zevan · {next_text}")));
        }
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
fn get_desktop_admin_token(state: tauri::State<'_, Arc<DesktopState>>) -> Option<String> {
    state.with_gateway(|gw| gw.state.current_snapshot().config.data.admin_token.clone())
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

/// 打开系统文件夹选择器
#[tauri::command]
async fn pick_directory(
    window: tauri::WebviewWindow,
    initial_dir: Option<String>,
) -> Result<Option<String>, String> {
    pick_project_directory(&window, initial_dir).await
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
    let (event_rx, shutdown_ct) = match state.try_install_running_gateway(gw) {
        Ok(handles) => handles,
        Err(gw) => {
            gw.shutdown().await;
            return Err("应用正在退出".into());
        }
    };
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
        show_or_create_main_window(&app_for_ui);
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
    warmup_system_fonts();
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
            let _ = app.run_on_main_thread(move || {
                if let Some(state) = handle.try_state::<Arc<DesktopState>>()
                    && !state.has_running_gateway()
                {
                    show_or_create_port_conflict_window(&handle);
                    return;
                }
                show_or_create_main_window(&handle);
            });
        }))
        .invoke_handler(tauri::generate_handler![
            get_desktop_admin_token,
            check_app_update,
            download_app_update,
            install_downloaded_update,
            open_external_url,
            list_system_fonts,
            pick_directory,
            get_port_conflict_info,
            retry_gateway_port,
            save_new_gateway_port,
            copy_conflict_process_info,
            quit_port_conflict_app,
        ])
        .setup(|app| {
            let desktop_exe = std::env::current_exe().ok();
            if let Some(ref exe) = desktop_exe
                && let Err(err) = heal_autostart_if_needed(exe)
            {
                tracing::warn!("开机自启路径自愈失败: {err}");
            }

            match tauri::async_runtime::block_on(async { start_gateway(None).await }) {
                Ok(gw) => {
                    let (raw_state, event_rx, shutdown_ct) = DesktopState::new_running(gw);
                    let desktop_state = Arc::new(raw_state);
                    desktop_state.tray_initialized.store(true, Ordering::SeqCst);
                    app.manage(desktop_state.clone());

                    setup_tray(app.handle(), &desktop_state)?;
                    spawn_tray_status_watcher(
                        app.handle().clone(),
                        desktop_state,
                        event_rx,
                        shutdown_ct,
                    );

                    // 带静默标记启动时仅驻留托盘，不创建主窗口
                    if !should_start_minimized(std::env::args()) {
                        show_or_create_main_window(app.handle());
                    }
                    warmup_system_fonts();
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
        .on_window_event(|window, event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                let Some(state) = window.try_state::<Arc<DesktopState>>() else {
                    return;
                };
                if state.is_quitting() {
                    return;
                }
                if window.label() == PORT_CONFLICT_WIN_LABEL {
                    // 网关未启动时关闭冲突诊断窗即安全退出应用
                    if !state.has_running_gateway() {
                        graceful_quit_app(window.app_handle());
                    }
                    return;
                }
                api.prevent_close();
                let _ = window.hide();
                // 仅在关闭最小化到托盘选项后才退出进程
                if !state.should_close_to_tray() {
                    graceful_quit_app(window.app_handle());
                }
            }
        })
        .build(tauri::generate_context!())
        .expect("构建 zevan 桌面应用失败");

    app.run(|_app_handle, _event| {});
}

/// 加载桌面窗口应用图标
fn load_app_icon() -> tauri::Result<Image<'static>> {
    Image::from_bytes(include_bytes!("../icons/icon.png"))
}

/// 加载小尺寸高对比系统托盘图标
fn load_tray_icon() -> tauri::Result<Image<'static>> {
    Image::from_bytes(include_bytes!("../icons/tray.png"))
}

fn setup_tray(app: &AppHandle, state: &Arc<DesktopState>) -> tauri::Result<()> {
    let initial_status = state.compute_tray_status_text();
    let item_open = MenuItem::with_id(app, "open_ui", "打开主界面", true, None::<&str>)?;
    let item_status =
        MenuItem::with_id(app, "status_summary", &initial_status, false, None::<&str>)?;
    let item_copy = MenuItem::with_id(app, "copy_gateway_url", "复制网关地址", true, None::<&str>)?;
    let sep = PredefinedMenuItem::separator(app)?;
    let item_quit = MenuItem::with_id(app, "quit", "退出 Zevan", true, None::<&str>)?;

    state.status_menu_item.lock().replace(item_status.clone());
    state.last_status_text.lock().clone_from(&initial_status);

    let menu = Menu::with_items(
        app,
        &[&item_open, &item_status, &item_copy, &sep, &item_quit],
    )?;

    let icon = load_tray_icon()?;

    TrayIconBuilder::with_id(TRAY_ID)
        .icon(icon)
        .tooltip(format!("Zevan · {initial_status}"))
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| {
            let Some(state) = app.try_state::<Arc<DesktopState>>() else {
                return;
            };
            match event.id().as_ref() {
                "open_ui" => show_or_create_main_window(app),
                "copy_gateway_url" => {
                    let url = state.current_mcp_entry_url();
                    tauri::async_runtime::spawn_blocking(move || {
                        if let Err(err) = copy_to_clipboard(&url) {
                            tracing::warn!("复制网关地址失败: {err}");
                        }
                    });
                }
                "quit" => graceful_quit_app(app),
                _ => {}
            }
        })
        .on_tray_icon_event(|tray, event| match event {
            TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            }
            | TrayIconEvent::DoubleClick {
                button: MouseButton::Left,
                ..
            } => {
                show_or_create_main_window(tray.app_handle());
            }
            TrayIconEvent::Enter { .. }
            | TrayIconEvent::Click {
                button: MouseButton::Right,
                button_state: MouseButtonState::Down,
                ..
            } => {
                if let Some(state) = tray.app_handle().try_state::<Arc<DesktopState>>() {
                    state.sync_tray_status(tray.app_handle());
                }
            }
            _ => {}
        })
        .build(app)?;

    Ok(())
}

/// 订阅网关事件并低频轮询以保持托盘状态同步
fn spawn_tray_status_watcher(
    app: AppHandle,
    state: Arc<DesktopState>,
    mut event_rx: tokio::sync::broadcast::Receiver<zevan_core::state::GatewayEvent>,
    shutdown_ct: CancellationToken,
) {
    tauri::async_runtime::spawn(async move {
        let mut ticker = tokio::time::interval(TRAY_SYNC_INTERVAL);
        ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);

        loop {
            tokio::select! {
                _ = shutdown_ct.cancelled() => break,
                recv_res = event_rx.recv() => {
                    match recv_res {
                        Ok(_) | Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {
                            state.sync_tray_status(&app);
                        }
                        Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
                    }
                }
                _ = ticker.tick() => {
                    state.sync_tray_status(&app);
                }
            }
        }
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
        tokio::sync::broadcast::Receiver<zevan_core::state::GatewayEvent>,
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
fn graceful_quit_app(app: &AppHandle) {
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

    let mut builder = WebviewWindowBuilder::new(
        app,
        PORT_CONFLICT_WIN_LABEL,
        WebviewUrl::CustomProtocol(diag_url),
    )
    .title("Zevan · 端口冲突诊断")
    .resizable(false)
    .maximizable(false)
    .minimizable(true)
    .inner_size(460.0, 326.0)
    .center();
    if let Ok(win_icon) = load_app_icon()
        && let Ok(with_icon) = builder.icon(win_icon)
    {
        builder = with_icon;
    } else {
        // 重新创建构建器以回退默认图标
        let Some(fallback_url) = diagnostic_window_url() else {
            return;
        };
        builder = WebviewWindowBuilder::new(
            app,
            PORT_CONFLICT_WIN_LABEL,
            WebviewUrl::CustomProtocol(fallback_url),
        )
        .title("Zevan · 端口冲突诊断")
        .resizable(false)
        .maximizable(false)
        .minimizable(true)
        .inner_size(460.0, 326.0)
        .center();
    }
    if let Ok(win) = builder.build() {
        let _ = win.set_focus();
    }
}

fn show_or_create_main_window(app: &AppHandle) {
    let Some(state) = app.try_state::<Arc<DesktopState>>() else {
        return;
    };
    if state.is_quitting() || !state.has_running_gateway() {
        return;
    }

    let target_url_str = state.current_admin_url();
    let Ok(parsed_url) = url::Url::parse(&target_url_str) else {
        return;
    };

    if let Some(win) = app.get_webview_window(MAIN_WIN_LABEL) {
        focus_existing_window(&win);
        return;
    }

    let mut builder =
        WebviewWindowBuilder::new(app, MAIN_WIN_LABEL, WebviewUrl::External(parsed_url))
            .title("Zevan · 本机 MCP 网关")
            .decorations(false)
            .shadow(true)
            .resizable(true)
            .inner_size(1260.0, 820.0)
            .min_inner_size(920.0, 600.0)
            .center();
    if let Ok(win_icon) = load_app_icon() {
        builder = builder.icon(win_icon).expect("设置主窗口图标失败");
    }
    if let Ok(win) = builder.build() {
        let _ = win.set_focus();
    }
}

/// 编码带 UTF-16LE BOM 的剪贴板字节流
#[cfg(any(windows, test))]
fn encode_windows_clipboard_bytes(text: &str) -> Vec<u8> {
    let mut bytes = Vec::with_capacity(2 + text.len() * 2);
    bytes.extend_from_slice(&[0xFF, 0xFE]);
    for unit in text.encode_utf16() {
        bytes.extend_from_slice(&unit.to_le_bytes());
    }
    bytes
}

/// 通过子进程标准输入写入原始字节至剪贴板
fn pipe_bytes_to_command(mut cmd: Command, bytes: &[u8]) -> Result<(), String> {
    cmd.stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    let mut child = cmd
        .spawn()
        .map_err(|e| format!("启动剪贴板命令失败：{e}"))?;
    if let Some(mut stdin) = child.stdin.take() {
        stdin
            .write_all(bytes)
            .map_err(|e| format!("写入剪贴板数据失败：{e}"))?;
    }
    let status = child
        .wait()
        .map_err(|e| format!("等待剪贴板命令退出失败：{e}"))?;
    if !status.success() {
        return Err(format!("剪贴板命令异常退出：{status}"));
    }
    Ok(())
}

/// 复制文本至系统剪贴板
fn copy_to_clipboard(text: &str) -> Result<(), String> {
    #[cfg(windows)]
    {
        let mut cmd = Command::new("clip.exe");
        cmd.creation_flags(CREATE_NO_WINDOW);
        let bytes = encode_windows_clipboard_bytes(text);
        pipe_bytes_to_command(cmd, &bytes)
    }
    #[cfg(target_os = "macos")]
    {
        pipe_bytes_to_command(Command::new("pbcopy"), text.as_bytes())
    }
    #[cfg(target_os = "linux")]
    {
        let mut cmd = Command::new("xclip");
        cmd.args(["-selection", "clipboard"]);
        pipe_bytes_to_command(cmd, text.as_bytes())
    }
    #[cfg(not(any(windows, target_os = "macos", target_os = "linux")))]
    {
        let _ = text;
        Err("当前平台暂不支持剪贴板写入".into())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use zevan_core::desktop::UpstreamReadinessSummary;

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
        let snap = zevan_core::config::ConfigSnapshot::load_or_init(&paths).unwrap();
        let mut cfg = snap.config.data.clone();
        cfg.listen = "127.0.0.1:0".into();
        zevan_core::config::save_versioned_json(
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
        let remote_urls: Vec<&str> = cap["remote"]["urls"]
            .as_array()
            .expect("remote.urls array")
            .iter()
            .filter_map(serde_json::Value::as_str)
            .collect();
        assert_eq!(remote_urls, vec!["http://127.0.0.1:*/*"]);

        let perms: Vec<&str> = cap["permissions"]
            .as_array()
            .expect("permissions array")
            .iter()
            .filter_map(serde_json::Value::as_str)
            .collect();
        for required in [
            "core:default",
            "allow-get-desktop-admin-token",
            "allow-check-app-update",
            "allow-download-app-update",
            "allow-install-downloaded-update",
            "allow-open-external-url",
            "allow-list-system-fonts",
            "allow-pick-directory",
        ] {
            assert!(
                perms.contains(&required),
                "missing ACL permission in default.json: {required}"
            );
        }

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
        let bytes = encode_windows_clipboard_bytes(&sample);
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
        let snap = zevan_core::config::ConfigSnapshot::load_or_init(&paths).unwrap();
        let mut cfg = snap.config.data.clone();
        cfg.listen = "127.0.0.1:0".into();
        zevan_core::config::save_versioned_json(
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
}
