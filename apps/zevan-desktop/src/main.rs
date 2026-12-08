//! Zevan Tauri 2 desktop shell managing single-instance focus, tray, port conflicts, and silent startup.

#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::{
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
mod locale;
mod port_conflict;
mod tray;
mod updater;
mod updater_policy;

use parking_lot::Mutex;
use tauri::{AppHandle, Manager, WebviewUrl, WebviewWindowBuilder, WindowEvent};
use tracing_subscriber::{EnvFilter, fmt, layer::SubscriberExt, util::SubscriberInitExt};
use zevan_core::{
    CancellationToken, DataPaths, GatewayEvent, GatewayState, ResolvedLanguage, RunningGateway,
    heal_autostart_if_needed, should_start_minimized, start_gateway,
    trim_current_process_working_set,
};

use crate::{
    clipboard::copy_to_clipboard,
    directory_picker::{pick_compose_files, pick_directory},
    fonts::{SystemFontOption, list_system_fonts_cached},
    icons::load_app_icon,
    locale::{desktop_strings, read_configured_resolved_language},
    port_conflict::{
        DIAG_URI_SCHEME, PortConflictInfo, RetryPortResult, apply_new_port_and_start_gateway,
        build_port_conflict_info, format_conflict_clipboard_text,
        format_gateway_start_failed_error, is_addr_in_use_error, read_configured_listen_target,
        serve_diagnostic_page, show_or_create_port_conflict_window,
    },
    tray::{
        TRAY_ID, TrayMenuHandles, TrayRenderedState, setup_tray, spawn_sync_desktop_shell,
        spawn_tray_status_watcher,
    },
    updater::{
        PendingUpdate, UpdateCheckResult, check_app_update_impl, compile_time_updater_pubkey,
        download_app_update_impl, install_downloaded_update_impl, open_whitelisted_url,
    },
};

pub(crate) const MAIN_WIN_LABEL: &str = "main";
pub(crate) const PORT_CONFLICT_WIN_LABEL: &str = "port-conflict";
const IDLE_TRIM_DELAY: Duration = Duration::from_millis(500);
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
    "allow-refresh-desktop-locale",
];

/// Builds a runtime Capability allowing only the currently bound port for the main window.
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

/// Registers exact origin permissions for the main window after the gateway binds its port.
fn register_main_window_capability(app: &AppHandle, port: u16) -> bool {
    match app.add_capability(build_main_window_runtime_capability(port)) {
        Ok(()) => true,
        Err(err) => {
            tracing::error!(
                "failed to register main window runtime capability (port={port}): {err}"
            );
            false
        }
    }
}

/// Close-action decision for the main window.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum MainWindowCloseAction {
    AllowClose,
    DestroyToTray,
    HideFallback,
    QuitApp,
}

/// Decides the main window close action from quitting flag, tray setting, and tray readiness.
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

/// Determines whether an app exit request should be prevented to keep running in the tray.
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

/// Determines whether to trim the process working set when the idle delay elapses.
fn should_trim_idle_working_set(
    quitting: bool,
    main_window_exists: bool,
    expected_generation: u64,
    current_generation: u64,
) -> bool {
    !quitting && !main_window_exists && expected_generation == current_generation
}

/// Verifies a main-window navigation or caller URL targets the bound local `/ui/` page.
fn is_allowed_main_window_url(url: &url::Url, bound_port: u16) -> bool {
    url.scheme() == "http"
        && url.username().is_empty()
        && url.password().is_none()
        && url.host_str() == Some("127.0.0.1")
        && url.port() == Some(bound_port)
        && url.path().starts_with("/ui/")
}

/// Verifies caller window and page origin for admin token requests, returning `None` on mismatch.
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
    pub(crate) tray_handles: Mutex<Option<TrayMenuHandles>>,
    pub(crate) tray_rendered: Mutex<TrayRenderedState>,
    pub(crate) tray_sync_seq: AtomicU64,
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
            tray_handles: Mutex::new(None),
            tray_rendered: Mutex::new(TrayRenderedState::default()),
            tray_sync_seq: AtomicU64::new(0),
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

    pub(crate) fn is_quitting(&self) -> bool {
        self.quitting.load(Ordering::SeqCst)
    }

    fn has_running_gateway(&self) -> bool {
        self.gateway.lock().is_some()
    }

    /// Checks whether the system tray icon is initialized and ready.
    fn is_tray_ready(&self, app: &AppHandle) -> bool {
        self.tray_initialized.load(Ordering::SeqCst) && app.tray_by_id(TRAY_ID).is_some()
    }

    /// Idempotently registers the main-window runtime Capability for the current bound port.
    fn ensure_main_window_capability(&self, app: &AppHandle, port: u16) {
        let mut guard = self.registered_capability_port.lock();
        if *guard == Some(port) {
            return;
        }
        if register_main_window_capability(app, port) {
            *guard = Some(port);
        }
    }

    /// Borrows the embedded gateway handle and runs a closure.
    fn with_gateway<T>(&self, f: impl FnOnce(&RunningGateway) -> T) -> Option<T> {
        let guard = self.gateway.lock();
        guard.as_ref().map(f)
    }

    /// Reads the close-to-tray preference.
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

    pub(crate) fn resolve_effective_language(&self) -> ResolvedLanguage {
        match self.with_gateway(|gw| gw.state.current_snapshot().config.data.language) {
            Some(pref) => pref.resolve(),
            None => read_configured_resolved_language(None),
        }
    }

    /// Snapshots the active gateway handle and listen port without holding locks during I/O.
    pub(crate) fn tray_status_target(&self) -> (Option<Arc<GatewayState>>, u16) {
        self.with_gateway(|gw| (Some(Arc::clone(&gw.state)), gw.listen_addr.port()))
            .unwrap_or_else(|| (None, self.fallback.lock().listen_port))
    }

    /// Single-flight fetch or refresh of port conflict diagnostic details.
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
                .map_err(|e| format!("failed to probe occupying process: {e}"))?;
        // Only cache results while gateway is still stopped so recovery state is never overwritten.
        {
            let gw_guard = self.gateway.lock();
            if gw_guard.is_none() {
                *self.port_conflict.lock() = Some(info.clone());
            }
        }
        Ok(info)
    }

    /// Stores a newly started gateway instance and refreshes fallback URL and conflict state.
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

    /// Installs a newly started gateway while not quitting.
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

/// Checks for desktop app updates.
#[tauri::command]
async fn check_app_update(
    app: AppHandle,
    state: tauri::State<'_, Arc<DesktopState>>,
) -> Result<UpdateCheckResult, String> {
    check_app_update_impl(&app, &state).await
}

/// Downloads and verifies the pending update package.
#[tauri::command]
async fn download_app_update(
    app: AppHandle,
    state: tauri::State<'_, Arc<DesktopState>>,
) -> Result<u64, String> {
    download_app_update_impl(&app, &state).await
}

/// Stops the gateway gracefully and installs the downloaded update.
#[tauri::command]
async fn install_downloaded_update(
    app: AppHandle,
    state: tauri::State<'_, Arc<DesktopState>>,
) -> Result<(), String> {
    install_downloaded_update_impl(&app, &state).await
}

/// Validates an external URL against the allowlist and opens it.
#[tauri::command]
fn open_external_url(url: String) -> Result<(), String> {
    open_whitelisted_url(&url)
}

/// Lists locally installed system fonts.
#[tauri::command]
async fn list_system_fonts() -> Result<Vec<SystemFontOption>, String> {
    list_system_fonts_cached().await
}

/// Refreshes all tray menu items, tray tooltip, and window titles without blocking the main thread.
#[tauri::command]
async fn refresh_desktop_locale(
    app: AppHandle,
    state: tauri::State<'_, Arc<DesktopState>>,
) -> Result<ResolvedLanguage, String> {
    spawn_sync_desktop_shell(app, Arc::clone(&state), true)
        .await
        .map_err(|e| format!("failed to refresh desktop locale: {e}"))?
        .ok_or_else(|| "[APP_QUITTING] Application is quitting".into())
}

/// Returns the current startup port conflict diagnostic snapshot.
#[tauri::command]
async fn get_port_conflict_info(
    state: tauri::State<'_, Arc<DesktopState>>,
) -> Result<PortConflictInfo, String> {
    state.resolve_port_conflict_info(false).await
}

/// Retries binding the originally configured listen port and starting the gateway.
#[tauri::command]
async fn retry_gateway_port(
    app: AppHandle,
    state: tauri::State<'_, Arc<DesktopState>>,
) -> Result<RetryPortResult, String> {
    let _guard = state.startup_lock.lock().await;
    if state.is_quitting() {
        return Err("[APP_QUITTING] Application is quitting".into());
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
                    "[PORT_STILL_IN_USE:{}:{pid}] Port {} is still in use (PID {pid})",
                    info.port, info.port
                ),
                None => format!(
                    "[PORT_STILL_IN_USE:{}] Port {} is still in use",
                    info.port, info.port
                ),
            };
            Ok(RetryPortResult {
                started: false,
                info: Some(info),
                error: Some(err_msg),
            })
        }
        Err(err) => Err(format_gateway_start_failed_error(err)),
    }
}

/// Validates and persists a new port, then starts the gateway, tray, and main window.
#[tauri::command]
async fn save_new_gateway_port(
    app: AppHandle,
    state: tauri::State<'_, Arc<DesktopState>>,
    raw_port: String,
) -> Result<(), String> {
    let _guard = state.startup_lock.lock().await;
    if state.is_quitting() {
        return Err("[APP_QUITTING] Application is quitting".into());
    }
    if state.has_running_gateway() {
        return Ok(());
    }
    let conflict_port = state.conflict_target.lock().1;
    let gw = apply_new_port_and_start_gateway(None, conflict_port, &raw_port).await?;
    finalize_gateway_activation_from_dialog(&app, &state, gw).await
}

/// Copies the occupying process details to the system clipboard.
#[tauri::command]
async fn copy_conflict_process_info(
    state: tauri::State<'_, Arc<DesktopState>>,
) -> Result<(), String> {
    let info = state
        .port_conflict
        .lock()
        .clone()
        .ok_or_else(|| "occupying process details are not ready yet".to_string())?;
    let text = format_conflict_clipboard_text(&info);
    tauri::async_runtime::spawn_blocking(move || copy_to_clipboard(&text))
        .await
        .map_err(|e| format!("clipboard write task failed: {e}"))??;
    Ok(())
}

/// Gracefully quits the application from the port conflict diagnostic window.
#[tauri::command]
fn quit_port_conflict_app(app: AppHandle) {
    graceful_quit_app(&app);
}

/// Finalizes gateway recovery on the main thread by setting up tray, main window, and closing dialog.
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
            return Err("[APP_QUITTING] Application is quitting".into());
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
            tracing::error!("failed to initialize system tray: {err}");
        }
        spawn_sync_desktop_shell(app_for_ui.clone(), Arc::clone(&state_for_ui), true);
        show_or_recreate_main_window(&app_for_ui);
        if let Some(diag_win) = app_for_ui.get_webview_window(PORT_CONFLICT_WIN_LABEL) {
            let _ = diag_win.close();
        }
    }) {
        // Roll back the installed gateway if switching to main thread fails.
        let installed_gw = state.gateway.lock().take();
        if let Some(installed_gw) = installed_gw {
            installed_gw.shutdown().await;
        }
        return Err(format!("failed to initialize UI on main thread: {e}"));
    }

    spawn_tray_status_watcher(app.clone(), Arc::clone(state), event_rx, shutdown_ct);
    Ok(())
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
            // Keep resident on silent flag; focus main or port-conflict window on normal relaunch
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
            refresh_desktop_locale,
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
                tracing::warn!("failed to heal autostart registry path: {err}");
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

                    // Stay in the tray without creating the main window when launched silently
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
                        "desktop cold start timings"
                    );
                    Ok(())
                }
                Err(err) if is_addr_in_use_error(&err) => {
                    let (host, port) = read_configured_listen_target(None);
                    tracing::warn!("listen port {host}:{port} is already in use; opening port conflict diagnostic window");
                    let desktop_state = Arc::new(DesktopState::new_conflicted(host.clone(), port));
                    app.manage(desktop_state.clone());

                    // Pre-probe occupying process in background single-flight to avoid blocking first frame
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
            tracing::error!("failed to build zevan desktop application: {err}");
            eprintln!("failed to build zevan desktop application: {err}");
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

/// Stops the embedded gateway and all managed child processes.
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

/// Restarts the embedded gateway and refreshes fallback URL, conflict target, and quitting flag.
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
        .map_err(|e| format!("failed to restart embedded gateway: {e}"))?;
    match state.install_running_gateway(gw, true) {
        Ok(handles) => Ok(handles),
        Err(gw) => {
            gw.shutdown().await;
            Err("failed to restart embedded gateway: unable to install gateway state".into())
        }
    }
}

/// Recovers the embedded gateway and tray watcher after an aborted exit.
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
            spawn_sync_desktop_shell(app.clone(), Arc::clone(state), true);
            Ok(())
        }
        Err(err) => {
            state.quitting.store(false, Ordering::SeqCst);
            Err(err)
        }
    }
}

/// Idempotently stops the gateway and exits the desktop process.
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

pub(crate) fn focus_existing_window(win: &tauri::WebviewWindow) {
    if win.is_minimized().unwrap_or(false) {
        let _ = win.unminimize();
    }
    let _ = win.show();
    // Temporarily toggle always-on-top to bypass Windows foreground activation lock.
    let was_always_on_top = win.is_always_on_top().unwrap_or(false);
    if !was_always_on_top {
        let _ = win.set_always_on_top(true);
        let _ = win.set_always_on_top(false);
    }
    let _ = win.set_focus();
}

/// Schedules a delayed hint to reclaim idle physical pages after main window destruction.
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

/// Focuses the currently active desktop window.
fn activate_active_window(app: &AppHandle) {
    if let Some(state) = app.try_state::<Arc<DesktopState>>()
        && !state.has_running_gateway()
    {
        show_or_create_port_conflict_window(app);
        return;
    }
    show_or_recreate_main_window(app);
}

/// Shows the main window or recreates it with the latest gateway port and token if destroyed or moved.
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
                "main window focus completed"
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

    let main_title = desktop_strings(state.resolve_effective_language()).main_window_title;
    let build_base = || {
        WebviewWindowBuilder::new(
            app,
            MAIN_WIN_LABEL,
            WebviewUrl::External(parsed_url.clone()),
        )
        .title(main_title)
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
            "main window recreate completed"
        );
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{icons::load_tray_icon, tray::compute_tray_status_text_for_target};
    use zevan_core::{
        ConfigSnapshot, UpstreamReadinessSummary, format_tray_status_summary, save_versioned_json,
    };

    /// Verifies desktop URLs, tray icon loading, and gateway-stopped status text formatting.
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
        let (gw_state, port) = disconnected_state.tray_status_target();
        assert!(gw_state.is_none());
        assert_eq!(
            compute_tray_status_text_for_target(gw_state.as_deref(), port, ResolvedLanguage::ZhCn),
            "网关运行中 · 端口 18765"
        );
        assert_eq!(
            compute_tray_status_text_for_target(gw_state.as_deref(), port, ResolvedLanguage::En),
            "Gateway running · Port 18765"
        );
        assert_eq!(
            format_tray_status_summary(
                18765,
                Some(UpstreamReadinessSummary { ready: 2, total: 5 }),
                ResolvedLanguage::En
            ),
            "Ready: 2/5 · Port 18765"
        );
    }

    /// Verifies restarting the gateway after stop refreshes fallback URL, conflict target, and quitting flag.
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

        // Simulate gateway stop before installing an update
        let old_gw = state.gateway.lock().take();
        if let Some(old_gw) = old_gw {
            old_gw.shutdown().await;
        }
        assert!(!state.has_running_gateway());

        // Simulate in-place gateway recovery after install failure and refresh fallback and conflict_target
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

        // Late port-conflict probe results must not overwrite port_conflict once gateway is running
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

    /// Verifies the port-conflict page carries strict CSP and nosniff headers.
    #[test]
    fn diagnostic_page_includes_strict_csp_and_nosniff_headers() {
        use tauri::http::{
            StatusCode,
            header::{CONTENT_SECURITY_POLICY, X_CONTENT_TYPE_OPTIONS},
        };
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

    /// Verifies least-privilege capability config for main and port-conflict windows.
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

    /// Verifies Windows UTF-16LE BOM Chinese clipboard encoding and gateway install rejection while quitting.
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

        // Reject try_install_running_gateway while quitting and return the handle for caller shutdown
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

    /// Regression test: static default capability must not allow wildcard-port remote origins.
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

    /// Regression test: navigation guard and admin token checks allow only the bound port `/ui/` page.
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

        // Verify runtime Capability locks to the exact bound port without broad local access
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

    /// Verifies tray close decisions, app exit prevention, and working-set trim generation races.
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
