//! System tray menu builder, event handlers, and live locale/status synchronization.

use std::{
    sync::{Arc, atomic::Ordering},
    time::{Duration, Instant},
};

use parking_lot::Mutex;

use tauri::{
    AppHandle, Manager,
    menu::{Menu, MenuItem, PredefinedMenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
};
use zevan_core::{
    CancellationToken, GatewayEvent, GatewayState, ResolvedLanguage, format_tray_status_summary,
};

use crate::{
    DesktopState, MAIN_WIN_LABEL, PORT_CONFLICT_WIN_LABEL,
    clipboard::copy_to_clipboard,
    graceful_quit_app,
    icons::load_tray_icon,
    locale::{desktop_strings, read_configured_resolved_language},
    show_or_recreate_main_window,
};

pub(crate) const TRAY_ID: &str = "zevan-tray";
const TRAY_SYNC_INTERVAL: Duration = Duration::from_secs(20);
const TRAY_ENTER_COOLDOWN: Duration = Duration::from_millis(300);

/// Returns whether a tray hover-enter event is outside the cooldown window and updates `last_enter`.
fn should_trigger_enter_sync(
    last_enter: &mut Option<Instant>,
    now: Instant,
    cooldown: Duration,
) -> bool {
    if last_enter.is_some_and(|prev| now.saturating_duration_since(prev) < cooldown) {
        return false;
    }
    *last_enter = Some(now);
    true
}

/// Holds all 4 system tray menu item handles so language switches refresh in place.
#[derive(Clone)]
pub(crate) struct TrayMenuHandles {
    pub open_ui: MenuItem<tauri::Wry>,
    pub status_summary: MenuItem<tauri::Wry>,
    pub copy_gateway_url: MenuItem<tauri::Wry>,
    pub quit: MenuItem<tauri::Wry>,
}

/// Snapshot of the latest desired shell labels ready to apply on the main thread.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct TrayRenderPlan {
    pub lang: ResolvedLanguage,
    pub status_text: String,
    pub refresh_labels: bool,
}

/// Tracks both the latest desired shell state and the last state applied on the main thread.
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub(crate) struct TrayRenderedState {
    desired_seq: u64,
    desired_lang: Option<ResolvedLanguage>,
    desired_status: String,
    applied_lang: Option<ResolvedLanguage>,
    applied_status: String,
    force_pending: bool,
    dispatch_scheduled: bool,
}

impl TrayRenderedState {
    /// Records the initial tray menu labels built synchronously during tray setup.
    /// Returns `true` when a newer desired state is already queued and needs immediate apply.
    pub(crate) fn record_initial_handles(
        &mut self,
        init_seq: u64,
        initial_lang: ResolvedLanguage,
        initial_status: &str,
    ) -> bool {
        self.applied_lang = Some(initial_lang);
        self.applied_status = initial_status.to_string();
        if init_seq >= self.desired_seq {
            self.desired_seq = init_seq;
            self.desired_lang = Some(initial_lang);
            self.desired_status = initial_status.to_string();
            self.force_pending = false;
            return false;
        }
        self.force_pending
            || self.desired_lang != self.applied_lang
            || self.desired_status != self.applied_status
    }

    /// Records a sampled shell snapshot and returns whether a main-thread refresh must be scheduled.
    pub(crate) fn record_desired(
        &mut self,
        read_seq: u64,
        next_lang: ResolvedLanguage,
        next_status: String,
        force: bool,
    ) -> bool {
        if read_seq < self.desired_seq {
            if !force {
                return false;
            }
            self.force_pending = true;
        } else {
            self.desired_seq = read_seq;
            self.desired_lang = Some(next_lang);
            self.desired_status = next_status;
            if force {
                self.force_pending = true;
            }
        }

        let Some(desired_lang) = self.desired_lang else {
            return false;
        };
        let has_diff = self.force_pending
            || self.applied_lang != Some(desired_lang)
            || self.applied_status != self.desired_status;
        if !has_diff || self.dispatch_scheduled {
            return false;
        }
        self.dispatch_scheduled = true;
        true
    }

    /// Clears the scheduled flag when a main-thread dispatch cannot run.
    pub(crate) fn clear_dispatch_scheduled(&mut self) {
        self.dispatch_scheduled = false;
    }

    /// Consumes the latest desired state for rendering on the main thread.
    pub(crate) fn take_pending_render(&mut self) -> Option<TrayRenderPlan> {
        self.dispatch_scheduled = false;
        let desired_lang = self.desired_lang?;
        let lang_changed = self.applied_lang != Some(desired_lang);
        let status_changed = self.applied_status != self.desired_status;
        let force = std::mem::take(&mut self.force_pending);
        if !force && !lang_changed && !status_changed {
            return None;
        }
        self.applied_lang = Some(desired_lang);
        self.applied_status = self.desired_status.clone();
        Some(TrayRenderPlan {
            lang: desired_lang,
            status_text: self.desired_status.clone(),
            refresh_labels: force || lang_changed,
        })
    }
}

/// Builds the localized system tray menu and returns the menu alongside all 4 item handles.
fn build_tray_menu(
    app: &AppHandle,
    lang: ResolvedLanguage,
    status_text: &str,
) -> tauri::Result<(Menu<tauri::Wry>, TrayMenuHandles)> {
    let s = desktop_strings(lang);
    let item_open = MenuItem::with_id(app, "open_ui", s.tray_open_ui, true, None::<&str>)?;
    let item_status = MenuItem::with_id(app, "status_summary", status_text, false, None::<&str>)?;
    let item_copy = MenuItem::with_id(
        app,
        "copy_gateway_url",
        s.tray_copy_gateway_url,
        true,
        None::<&str>,
    )?;
    let sep = PredefinedMenuItem::separator(app)?;
    let item_quit = MenuItem::with_id(app, "quit", s.tray_quit, true, None::<&str>)?;

    let menu = Menu::with_items(
        app,
        &[&item_open, &item_status, &item_copy, &sep, &item_quit],
    )?;
    let handles = TrayMenuHandles {
        open_ui: item_open,
        status_summary: item_status,
        copy_gateway_url: item_copy,
        quit: item_quit,
    };
    Ok((menu, handles))
}

/// Applies the latest pending tray menu, tooltip, and window title updates on the main thread.
fn apply_pending_tray_render(app: &AppHandle, state: &DesktopState) {
    if state.is_quitting() {
        state.tray_rendered.lock().clear_dispatch_scheduled();
        return;
    }
    let Some(plan) = state.tray_rendered.lock().take_pending_render() else {
        return;
    };
    let handles = state.tray_handles.lock().clone();
    let s = desktop_strings(plan.lang);
    if let Some(handles) = handles {
        let _ = handles.status_summary.set_text(&plan.status_text);
        if plan.refresh_labels {
            let _ = handles.open_ui.set_text(s.tray_open_ui);
            let _ = handles.copy_gateway_url.set_text(s.tray_copy_gateway_url);
            let _ = handles.quit.set_text(s.tray_quit);
        }
    }
    if let Some(tray) = app.tray_by_id(TRAY_ID) {
        let _ = tray.set_tooltip(Some(format!("Zevan · {}", plan.status_text)));
    }
    if plan.refresh_labels {
        if let Some(win) = app.get_webview_window(MAIN_WIN_LABEL) {
            let _ = win.set_title(s.main_window_title);
        }
        if let Some(diag_win) = app.get_webview_window(PORT_CONFLICT_WIN_LABEL) {
            let _ = diag_win.set_title(s.port_conflict_window_title);
        }
    }
}

/// Tray refresh action triggered by a broadcast gateway event.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum TrayEventSyncAction {
    Ignore,
    RefreshStatus,
    ForceRefreshLabels,
}

/// Exhaustively decides whether a gateway event should trigger a tray refresh.
fn resolve_tray_event_sync_action(ev: &GatewayEvent) -> TrayEventSyncAction {
    match ev {
        GatewayEvent::LocaleChanged { .. } => TrayEventSyncAction::ForceRefreshLabels,
        GatewayEvent::UpstreamStatusChanged { .. }
        | GatewayEvent::UpstreamWaking { .. }
        | GatewayEvent::ResyncRequired { .. } => TrayEventSyncAction::RefreshStatus,
        GatewayEvent::CallStarted { .. }
        | GatewayEvent::CallFinished { .. }
        | GatewayEvent::CallBlocked { .. }
        | GatewayEvent::SessionConnected { .. }
        | GatewayEvent::SessionDisconnected { .. }
        | GatewayEvent::ToolOverridesChanged { .. }
        | GatewayEvent::SessionsSyncChanged { .. }
        | GatewayEvent::ClientActivityChanged
        | GatewayEvent::SkillsChanged { .. } => TrayEventSyncAction::Ignore,
    }
}

/// Computes localized tray status text from a pre-snapshotted gateway handle and port.
pub(crate) fn compute_tray_status_text_for_target(
    gw_state: Option<&GatewayState>,
    port: u16,
    lang: ResolvedLanguage,
) -> String {
    let summary = gw_state.map(GatewayState::upstream_readiness_summary);
    format_tray_status_summary(port, summary, lang)
}

/// Samples effective language and localized tray status text without holding `DesktopState` locks during I/O.
fn sample_tray_snapshot(state: &DesktopState) -> (ResolvedLanguage, String) {
    let (gw_state, port) = state.tray_status_target();
    let lang = match &gw_state {
        Some(gw) => gw.current_snapshot().config.data.language.resolve(),
        None => read_configured_resolved_language(None),
    };
    let status = compute_tray_status_text_for_target(gw_state.as_deref(), port, lang);
    (lang, status)
}

/// Records a pre-sequenced snapshot and schedules a main-thread shell update if needed.
fn dispatch_tray_render(
    app: &AppHandle,
    state: &Arc<DesktopState>,
    read_seq: u64,
    next_lang: ResolvedLanguage,
    next_status: String,
    force: bool,
) {
    let should_dispatch =
        state
            .tray_rendered
            .lock()
            .record_desired(read_seq, next_lang, next_status, force);
    if !should_dispatch {
        return;
    }

    let app_handle = app.clone();
    let state_for_main = Arc::clone(state);
    if app
        .run_on_main_thread(move || apply_pending_tray_render(&app_handle, &state_for_main))
        .is_err()
    {
        state.tray_rendered.lock().clear_dispatch_scheduled();
    }
}

/// Sequences a tray sync synchronously and runs language/status sampling off the caller thread.
pub(crate) fn spawn_sync_desktop_shell(
    app: AppHandle,
    state: Arc<DesktopState>,
    force: bool,
) -> tauri::async_runtime::JoinHandle<Option<ResolvedLanguage>> {
    if state.is_quitting() {
        return tauri::async_runtime::spawn(async { None });
    }
    // Allocate sequence synchronously before spawning so slower samples cannot overwrite newer switches.
    let read_seq = state.tray_sync_seq.fetch_add(1, Ordering::SeqCst) + 1;
    tauri::async_runtime::spawn_blocking(move || {
        if state.is_quitting() {
            return None;
        }
        #[cfg(windows)]
        crate::icons::refresh_windows_tray_icon_if_theme_changed(&app);
        let (next_lang, next_status) = sample_tray_snapshot(&state);
        if state.is_quitting() {
            return None;
        }
        dispatch_tray_render(&app, &state, read_seq, next_lang, next_status, force);
        Some(next_lang)
    })
}

/// Initializes the system tray icon, localized menu items, and interaction handlers.
pub(crate) fn setup_tray(app: &AppHandle, state: &Arc<DesktopState>) -> tauri::Result<()> {
    let init_seq = state.tray_sync_seq.fetch_add(1, Ordering::SeqCst) + 1;
    let (initial_lang, initial_status) = sample_tray_snapshot(state);
    let (menu, handles) = build_tray_menu(app, initial_lang, &initial_status)?;

    state.tray_handles.lock().replace(handles);
    let need_resync =
        state
            .tray_rendered
            .lock()
            .record_initial_handles(init_seq, initial_lang, &initial_status);

    let icon = load_tray_icon()?;

    let tray_builder = TrayIconBuilder::with_id(TRAY_ID)
        .icon(icon)
        .tooltip(format!("Zevan · {initial_status}"))
        .menu(&menu)
        .show_menu_on_left_click(false);
    #[cfg(target_os = "macos")]
    let tray_builder = tray_builder.icon_as_template(true);
    let last_enter = Mutex::new(None::<Instant>);
    tray_builder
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
                            tracing::warn!("failed to copy gateway URL: {err}");
                        }
                    });
                }
                "quit" => graceful_quit_app(app),
                _ => {}
            }
        })
        .on_tray_icon_event(move |tray, event| match event {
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
            TrayIconEvent::Enter { .. } => {
                if !should_trigger_enter_sync(
                    &mut last_enter.lock(),
                    Instant::now(),
                    TRAY_ENTER_COOLDOWN,
                ) {
                    return;
                }
                if let Some(state) = tray.app_handle().try_state::<Arc<DesktopState>>() {
                    spawn_sync_desktop_shell(tray.app_handle().clone(), Arc::clone(&state), false);
                }
            }
            TrayIconEvent::Click {
                button: MouseButton::Right,
                button_state: MouseButtonState::Down,
                ..
            } => {
                if let Some(state) = tray.app_handle().try_state::<Arc<DesktopState>>() {
                    spawn_sync_desktop_shell(tray.app_handle().clone(), Arc::clone(&state), false);
                }
            }
            _ => {}
        })
        .build(app)?;

    if need_resync {
        apply_pending_tray_render(app, state);
    }

    Ok(())
}

/// Removes the system tray icon immediately and clears cached tray handles.
pub(crate) fn remove_tray_icon(app: &AppHandle, state: &DesktopState) {
    state.tray_initialized.store(false, Ordering::SeqCst);
    state.tray_handles.lock().take();
    let _ = app.remove_tray_by_id(TRAY_ID);
}

/// Idempotently initializes the system tray icon on the main thread when not already active.
pub(crate) fn ensure_tray_initialized(app: &AppHandle, state: &Arc<DesktopState>) {
    if !state.tray_initialized.swap(true, Ordering::SeqCst)
        && let Err(err) = setup_tray(app, state)
    {
        state.tray_initialized.store(false, Ordering::SeqCst);
        tracing::error!("failed to initialize system tray: {err}");
    }
}

/// Subscribes to gateway events and polls periodically to keep tray status and locale in sync.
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
                        Ok(ev) => match resolve_tray_event_sync_action(&ev) {
                            TrayEventSyncAction::Ignore => {}
                            TrayEventSyncAction::RefreshStatus => {
                                spawn_sync_desktop_shell(app.clone(), Arc::clone(&state), false);
                            }
                            TrayEventSyncAction::ForceRefreshLabels => {
                                spawn_sync_desktop_shell(app.clone(), Arc::clone(&state), true);
                            }
                        },
                        Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {
                            spawn_sync_desktop_shell(app.clone(), Arc::clone(&state), false);
                        }
                        Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
                    }
                }
                _ = ticker.tick() => {
                    spawn_sync_desktop_shell(app.clone(), Arc::clone(&state), false);
                }
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stale_sample_cannot_overwrite_newer_locale_or_status() {
        let mut state = TrayRenderedState::default();
        assert!(!state.record_initial_handles(1, ResolvedLanguage::En, "Ready: 1/2 · Port 18765"));

        // Newer locale change (seq=3) lands before a slower background poll (seq=2)
        assert!(state.record_desired(
            3,
            ResolvedLanguage::ZhCn,
            "就绪：1/2 · 端口 18765".into(),
            true,
        ));
        assert_eq!(
            state.take_pending_render(),
            Some(TrayRenderPlan {
                lang: ResolvedLanguage::ZhCn,
                status_text: "就绪：1/2 · 端口 18765".into(),
                refresh_labels: true,
            })
        );

        // Stale non-force poll sampled before the locale switch must be dropped
        assert!(!state.record_desired(
            2,
            ResolvedLanguage::En,
            "Ready: 1/2 · Port 18765".into(),
            false,
        ));
        assert_eq!(state.take_pending_render(), None);

        // Stale force refresh preserves newer desired state while still triggering label re-apply
        assert!(state.record_desired(
            2,
            ResolvedLanguage::En,
            "Ready: 1/2 · Port 18765".into(),
            true,
        ));
        assert_eq!(
            state.take_pending_render(),
            Some(TrayRenderPlan {
                lang: ResolvedLanguage::ZhCn,
                status_text: "就绪：1/2 · 端口 18765".into(),
                refresh_labels: true,
            })
        );
    }

    #[test]
    fn concurrent_updates_coalesce_to_latest_desired_state_and_recover_from_failed_dispatch() {
        let mut state = TrayRenderedState::default();
        assert!(!state.record_initial_handles(1, ResolvedLanguage::En, "Ready: 0/2 · Port 18765"));

        // First status change schedules a main-thread dispatch
        assert!(state.record_desired(
            2,
            ResolvedLanguage::En,
            "Ready: 1/2 · Port 18765".into(),
            false,
        ));
        // Second update arrives before main thread drains: coalesced into the in-flight dispatch
        assert!(!state.record_desired(
            3,
            ResolvedLanguage::Ja,
            "準備完了: 2/2 · ポート 18765".into(),
            true,
        ));

        // Main thread always observes the latest desired snapshot
        assert_eq!(
            state.take_pending_render(),
            Some(TrayRenderPlan {
                lang: ResolvedLanguage::Ja,
                status_text: "準備完了: 2/2 · ポート 18765".into(),
                refresh_labels: true,
            })
        );

        // Identical non-force sample skips redundant main-thread dispatch
        assert!(!state.record_desired(
            4,
            ResolvedLanguage::Ja,
            "準備完了: 2/2 · ポート 18765".into(),
            false,
        ));

        // Status-only update keeps refresh_labels false
        assert!(state.record_desired(
            5,
            ResolvedLanguage::Ja,
            "準備完了: 1/2 · ポート 18765".into(),
            false,
        ));
        // Simulate run_on_main_thread failure clearing the dispatch flag
        state.clear_dispatch_scheduled();
        assert!(state.record_desired(
            6,
            ResolvedLanguage::Ja,
            "準備完了: 1/2 · ポート 18765".into(),
            false,
        ));
        assert_eq!(
            state.take_pending_render(),
            Some(TrayRenderPlan {
                lang: ResolvedLanguage::Ja,
                status_text: "準備完了: 1/2 · ポート 18765".into(),
                refresh_labels: false,
            })
        );
    }

    #[test]
    fn initial_handle_setup_preserves_newer_desired_state() {
        let mut state = TrayRenderedState::default();
        assert!(state.record_desired(
            5,
            ResolvedLanguage::De,
            "Bereit: 2/2 · Port 18765".into(),
            true,
        ));
        // Initial setup captured seq=3 before seq=5 arrived; newer desired state must trigger resync
        assert!(state.record_initial_handles(3, ResolvedLanguage::En, "Ready: 0/2 · Port 18765"));
        assert_eq!(
            state.take_pending_render(),
            Some(TrayRenderPlan {
                lang: ResolvedLanguage::De,
                status_text: "Bereit: 2/2 · Port 18765".into(),
                refresh_labels: true,
            })
        );
    }

    #[test]
    fn resolve_tray_event_sync_action_classifies_all_gateway_events() {
        use zevan_core::{UiLanguage, UpstreamStatus};

        let cases = [
            (
                GatewayEvent::LocaleChanged {
                    language: UiLanguage::Ja,
                    resolved_language: ResolvedLanguage::Ja,
                    ts: 1,
                },
                TrayEventSyncAction::ForceRefreshLabels,
            ),
            (
                GatewayEvent::UpstreamStatusChanged {
                    scope: "global".into(),
                    name: "demo".into(),
                    status: UpstreamStatus::Running,
                    ts: 2,
                },
                TrayEventSyncAction::RefreshStatus,
            ),
            (
                GatewayEvent::UpstreamWaking {
                    scope: "global".into(),
                    name: "demo".into(),
                    ts: 3,
                },
                TrayEventSyncAction::RefreshStatus,
            ),
            (
                GatewayEvent::ResyncRequired { skipped: 4 },
                TrayEventSyncAction::RefreshStatus,
            ),
            (
                GatewayEvent::CallStarted {
                    call_id: "call-1".into(),
                    client_id: "client-1".into(),
                    client_name: "demo-client".into(),
                    token_id: None,
                    server_id: "demo".into(),
                    tool_name: "ping".into(),
                    project_id: None,
                    ts: 5,
                },
                TrayEventSyncAction::Ignore,
            ),
            (
                GatewayEvent::CallFinished {
                    call_id: "call-1".into(),
                    client_id: "client-1".into(),
                    client_name: "demo-client".into(),
                    server_id: "demo".into(),
                    tool_name: "ping".into(),
                    ok: true,
                    duration_ms: 12,
                    ts: 6,
                },
                TrayEventSyncAction::Ignore,
            ),
            (
                GatewayEvent::CallBlocked {
                    client_id: "client-1".into(),
                    client_name: "demo-client".into(),
                    token_id: None,
                    server_id: Some("demo".into()),
                    tool_name: "ping".into(),
                    reason: "denied".into(),
                    ts: 7,
                },
                TrayEventSyncAction::Ignore,
            ),
            (
                GatewayEvent::SessionConnected {
                    session_id: "sess-1".into(),
                    client_id: "client-1".into(),
                    client_name: "demo-client".into(),
                    token_id: None,
                    project_id: None,
                    ts: 8,
                },
                TrayEventSyncAction::Ignore,
            ),
            (
                GatewayEvent::SessionDisconnected {
                    session_id: "sess-1".into(),
                    client_id: "client-1".into(),
                    client_name: "demo-client".into(),
                    token_id: None,
                    project_id: None,
                    reason: "closed".into(),
                    ts: 9,
                },
                TrayEventSyncAction::Ignore,
            ),
            (
                GatewayEvent::ToolOverridesChanged {
                    service_id: "global:demo".into(),
                    original_tool_name: "ping".into(),
                    ts: 10,
                },
                TrayEventSyncAction::Ignore,
            ),
            (
                GatewayEvent::SessionsSyncChanged {
                    frozen_pending_sessions: 1,
                    ts: 11,
                },
                TrayEventSyncAction::Ignore,
            ),
            (
                GatewayEvent::ClientActivityChanged,
                TrayEventSyncAction::Ignore,
            ),
            (
                GatewayEvent::SkillsChanged { ts: 12 },
                TrayEventSyncAction::Ignore,
            ),
        ];

        for (event, expected) in cases {
            assert_eq!(
                resolve_tray_event_sync_action(&event),
                expected,
                "unexpected tray sync action for event {}",
                event.event_name()
            );
        }
    }

    #[tokio::test]
    async fn pre_sequenced_blocking_sync_drops_stale_slow_sample() {
        let state = Arc::new(DesktopState::new_conflicted("127.0.0.1".into(), 18765));
        let (release_tx, release_rx) = std::sync::mpsc::channel::<()>();

        // Allocate sequence numbers synchronously before offloading sampling to blocking threads
        let slow_seq = state.tray_sync_seq.fetch_add(1, Ordering::SeqCst) + 1;
        let fast_seq = state.tray_sync_seq.fetch_add(1, Ordering::SeqCst) + 1;
        assert!(slow_seq < fast_seq);

        let slow_state = Arc::clone(&state);
        let slow_task = tokio::task::spawn_blocking(move || {
            let (gw_state, port) = slow_state.tray_status_target();
            let status = compute_tray_status_text_for_target(
                gw_state.as_deref(),
                port,
                ResolvedLanguage::En,
            );
            release_rx.recv().unwrap();
            slow_state.tray_rendered.lock().record_desired(
                slow_seq,
                ResolvedLanguage::En,
                status,
                false,
            )
        });

        let fast_state = Arc::clone(&state);
        let fast_scheduled = tokio::task::spawn_blocking(move || {
            let (gw_state, port) = fast_state.tray_status_target();
            let status = compute_tray_status_text_for_target(
                gw_state.as_deref(),
                port,
                ResolvedLanguage::Ja,
            );
            fast_state.tray_rendered.lock().record_desired(
                fast_seq,
                ResolvedLanguage::Ja,
                status,
                true,
            )
        })
        .await
        .unwrap();
        assert!(fast_scheduled);

        // Allow the older slower sample to finish after the newer locale switch
        release_tx.send(()).unwrap();
        let slow_scheduled = slow_task.await.unwrap();
        assert!(!slow_scheduled);

        assert_eq!(
            state.tray_rendered.lock().take_pending_render(),
            Some(TrayRenderPlan {
                lang: ResolvedLanguage::Ja,
                status_text: "ゲートウェイ稼働中 · ポート 18765".into(),
                refresh_labels: true,
            })
        );
    }

    #[test]
    fn tray_enter_cooldown_throttles_rapid_hovers() {
        let mut last = None;
        let t0 = Instant::now();
        assert!(should_trigger_enter_sync(
            &mut last,
            t0,
            TRAY_ENTER_COOLDOWN
        ));
        assert!(!should_trigger_enter_sync(
            &mut last,
            t0 + Duration::from_millis(100),
            TRAY_ENTER_COOLDOWN
        ));
        assert!(should_trigger_enter_sync(
            &mut last,
            t0 + TRAY_ENTER_COOLDOWN,
            TRAY_ENTER_COOLDOWN
        ));
    }
}
