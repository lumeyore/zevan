//! Desktop exit shutdown, tray teardown, single-instance lock release, and relaunch handoff.

use std::{
    path::PathBuf,
    sync::{Arc, atomic::Ordering},
    time::{Duration, Instant},
};

use tauri::{AppHandle, Manager};
use zevan_core::{CancellationToken, GatewayEvent, should_start_minimized, start_gateway};

use crate::{
    DesktopState, MAIN_WIN_LABEL, PORT_CONFLICT_WIN_LABEL,
    tray::{
        ensure_tray_initialized, remove_tray_icon, spawn_sync_desktop_shell,
        spawn_tray_status_watcher,
    },
};

const SINGLE_INSTANCE_DESTROY_TIMEOUT: Duration = Duration::from_millis(500);

/// Decision for handling an incoming single-instance activation callback.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum SingleInstanceAction {
    IgnoreSilent,
    CaptureRelaunch,
    ActivateWindow,
}

/// Resolves how a single-instance callback should behave given quitting state and launch args.
pub(crate) fn resolve_single_instance_action(
    quitting: bool,
    args: &[String],
) -> SingleInstanceAction {
    if should_start_minimized(args) {
        return SingleInstanceAction::IgnoreSilent;
    }
    if quitting {
        SingleInstanceAction::CaptureRelaunch
    } else {
        SingleInstanceAction::ActivateWindow
    }
}

/// Stops the embedded gateway and all managed child processes, hiding UI and removing tray first.
pub(crate) async fn shutdown_gateway_for_exit(app: &AppHandle, state: &DesktopState) -> bool {
    if state
        .quitting
        .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
        .is_err()
    {
        return false;
    }

    let exit_start = Instant::now();
    if let Some(win) = app.get_webview_window(MAIN_WIN_LABEL) {
        let _ = win.hide();
    }
    if let Some(diag_win) = app.get_webview_window(PORT_CONFLICT_WIN_LABEL) {
        let _ = diag_win.hide();
    }
    remove_tray_icon(app, state);
    let ui_hide_ms = exit_start.elapsed().as_millis() as u64;

    let gw_start = Instant::now();
    let maybe_gw = state.take_gateway();
    if let Some(gw) = maybe_gw {
        gw.shutdown().await;
    }
    let gateway_shutdown_ms = gw_start.elapsed().as_millis() as u64;
    let total_ms = exit_start.elapsed().as_millis() as u64;
    tracing::info!(
        ui_hide_ms,
        gateway_shutdown_ms,
        total_ms,
        "desktop exit gateway shutdown timings"
    );
    true
}

/// Releases the OS single-instance lock on the main thread before spawning a relaunched process.
async fn release_single_instance_lock(app: &AppHandle) {
    let (done_tx, done_rx) = tokio::sync::oneshot::channel();
    let app_for_main = app.clone();
    if app
        .run_on_main_thread(move || {
            tauri_plugin_single_instance::destroy(&app_for_main);
            let _ = done_tx.send(());
        })
        .is_ok()
    {
        let _ = tokio::time::timeout(SINGLE_INSTANCE_DESTROY_TIMEOUT, done_rx).await;
    } else {
        tauri_plugin_single_instance::destroy(app);
    }
}

/// Spawns a fresh visible desktop process without passing silent startup arguments.
fn relaunch_current_executable() {
    match std::env::current_exe() {
        Ok(exe) => {
            let mut cmd = std::process::Command::new(exe);
            cmd.stdin(std::process::Stdio::null())
                .stdout(std::process::Stdio::null())
                .stderr(std::process::Stdio::null());
            match cmd.spawn() {
                Ok(_) => tracing::info!("spawned relaunched desktop instance after shutdown"),
                Err(err) => tracing::warn!("failed to relaunch desktop executable: {err}"),
            }
        }
        Err(err) => tracing::warn!("failed to resolve current executable for relaunch: {err}"),
    }
}

/// Restarts the embedded gateway and refreshes fallback URL, conflict target, and quitting flags.
pub(crate) async fn restart_gateway_state(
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

/// Recovers the embedded gateway, tray icon, and status watcher after an aborted exit.
pub(crate) async fn recover_gateway_after_aborted_exit(
    app: &AppHandle,
    state: &Arc<DesktopState>,
) -> Result<(), String> {
    match restart_gateway_state(state, None).await {
        Ok((event_rx, shutdown_ct)) => {
            if let Some(bound_port) = state.current_bound_port() {
                state.ensure_main_window_capability(app, bound_port);
            }
            let app_for_tray = app.clone();
            let state_for_tray = Arc::clone(state);
            let _ = app.run_on_main_thread(move || {
                ensure_tray_initialized(&app_for_tray, &state_for_tray);
            });
            spawn_tray_status_watcher(app.clone(), Arc::clone(state), event_rx, shutdown_ct);
            spawn_sync_desktop_shell(app.clone(), Arc::clone(state), true);
            Ok(())
        }
        Err(err) => {
            state.relaunch_requested.store(false, Ordering::SeqCst);
            state.quitting.store(false, Ordering::SeqCst);
            Err(err)
        }
    }
}

/// Idempotently stops the gateway, releases the single-instance lock, relaunches if requested, and exits.
pub(crate) fn graceful_quit_app(app: &AppHandle) {
    let Some(state) = app.try_state::<Arc<DesktopState>>() else {
        app.exit(0);
        return;
    };
    let state_clone = Arc::clone(&state);
    let app_clone = app.clone();
    tauri::async_runtime::spawn(async move {
        if shutdown_gateway_for_exit(&app_clone, &state_clone).await {
            release_single_instance_lock(&app_clone).await;
            if state_clone.take_relaunch_requested() {
                relaunch_current_executable();
            }
            app_clone.exit(0);
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn single_instance_action_handles_silent_flags_and_quitting_handoff() {
        let normal_args = vec!["zevan-desktop".to_string()];
        let silent_args = vec!["zevan-desktop".to_string(), "--minimized".to_string()];

        assert_eq!(
            resolve_single_instance_action(false, &normal_args),
            SingleInstanceAction::ActivateWindow
        );
        assert_eq!(
            resolve_single_instance_action(true, &normal_args),
            SingleInstanceAction::CaptureRelaunch
        );
        assert_eq!(
            resolve_single_instance_action(false, &silent_args),
            SingleInstanceAction::IgnoreSilent
        );
        assert_eq!(
            resolve_single_instance_action(true, &silent_args),
            SingleInstanceAction::IgnoreSilent
        );
    }

    #[test]
    fn relaunch_requested_state_transitions_only_capture_while_quitting() {
        let state = DesktopState::new_conflicted("127.0.0.1".into(), 18765);

        // Normal running state never captures deferred relaunch
        assert!(!state.is_quitting());
        assert!(!state.request_relaunch_if_quitting());
        assert!(!state.take_relaunch_requested());

        // Quitting state captures deferred relaunch idempotently and consumes once
        state.quitting.store(true, Ordering::SeqCst);
        assert!(state.request_relaunch_if_quitting());
        assert!(state.request_relaunch_if_quitting());
        assert!(state.take_relaunch_requested());
        assert!(!state.take_relaunch_requested());
    }
}
