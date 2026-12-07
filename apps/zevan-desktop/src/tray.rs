//! 系统托盘菜单构建、事件响应与状态同步模块

use std::{sync::Arc, time::Duration};

use tauri::{
    AppHandle, Manager,
    menu::{Menu, MenuItem, PredefinedMenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
};
use zevan_core::{CancellationToken, GatewayEvent};

use crate::{
    DesktopState, clipboard::copy_to_clipboard, graceful_quit_app, icons::load_tray_icon,
    show_or_recreate_main_window,
};

pub(crate) const TRAY_ID: &str = "zevan-tray";
const TRAY_SYNC_INTERVAL: Duration = Duration::from_secs(20);

/// 构建系统托盘菜单
fn build_tray_menu(
    app: &AppHandle,
    status_text: &str,
) -> tauri::Result<(Menu<tauri::Wry>, MenuItem<tauri::Wry>)> {
    let item_open = MenuItem::with_id(app, "open_ui", "打开主界面", true, None::<&str>)?;
    let item_status = MenuItem::with_id(app, "status_summary", status_text, false, None::<&str>)?;
    let item_copy = MenuItem::with_id(app, "copy_gateway_url", "复制网关地址", true, None::<&str>)?;
    let sep = PredefinedMenuItem::separator(app)?;
    let item_quit = MenuItem::with_id(app, "quit", "退出 Zevan", true, None::<&str>)?;

    let menu = Menu::with_items(
        app,
        &[&item_open, &item_status, &item_copy, &sep, &item_quit],
    )?;
    Ok((menu, item_status))
}

/// 初始化系统托盘图标与交互事件
pub(crate) fn setup_tray(app: &AppHandle, state: &Arc<DesktopState>) -> tauri::Result<()> {
    let initial_status = state.compute_tray_status_text();
    let (menu, item_status) = build_tray_menu(app, &initial_status)?;

    state.replace_status_menu_item(item_status, &initial_status);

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
                "open_ui" => show_or_recreate_main_window(app),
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
                show_or_recreate_main_window(tray.app_handle());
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
pub(crate) fn spawn_tray_status_watcher(
    app: AppHandle,
    state: Arc<DesktopState>,
    mut event_rx: tokio::sync::broadcast::Receiver<GatewayEvent>,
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
                        Ok(
                            GatewayEvent::CallStarted { .. }
                            | GatewayEvent::CallFinished { .. }
                            | GatewayEvent::CallBlocked { .. },
                        ) => {}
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
