//! Main window first-frame reveal coordination, generation guards, and native theme backdrop sync.

use std::{
    fs,
    path::PathBuf,
    sync::{
        Arc,
        atomic::{AtomicU64, Ordering},
    },
    time::{Duration, Instant},
};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager, Theme, WebviewUrl, WebviewWindowBuilder, window::Color};
use zevan_core::DataPaths;

use crate::{
    DesktopState, MAIN_WIN_LABEL,
    backdrop::{
        apply_window_immersive_dark_mode, apply_window_opaque_chrome, build_backdrop_init_script,
    },
    focus_existing_window,
    icons::load_app_icon,
    is_allowed_main_window_url,
    locale::desktop_strings,
};

pub(crate) const FIRST_FRAME_FALLBACK_TIMEOUT: Duration = Duration::from_millis(1500);
pub(crate) const HIDDEN_DESTROY_GRACE_PERIOD: Duration = Duration::from_secs(120);
const DESKTOP_THEME_FILE: &str = "desktop-theme.json";
static THEME_TMP_SEQ: AtomicU64 = AtomicU64::new(0);

/// Opaque light-mode window backdrop aligned with light `--frame-solid` (`#f8f9fd`)
pub(crate) const LIGHT_WINDOW_BG: Color = Color(0xf8, 0xf9, 0xfd, 0xff);
/// Opaque dark-mode window backdrop aligned with `.dark --frame-solid` (`#23252a`)
pub(crate) const DARK_WINDOW_BG: Color = Color(0x23, 0x25, 0x2a, 0xff);

/// Persisted desktop appearance mode synced from the UI theme setting.
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum DesktopThemeMode {
    #[default]
    System,
    Light,
    Dark,
}

impl DesktopThemeMode {
    /// Parses a frontend theme mode string, falling back to `System` on unknown values.
    pub(crate) fn from_str_tolerant(raw: &str) -> Self {
        match raw.trim().to_ascii_lowercase().as_str() {
            "light" => Self::Light,
            "dark" => Self::Dark,
            _ => Self::System,
        }
    }
}

#[derive(Debug, Default, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct DesktopThemePrefs {
    #[serde(default)]
    theme_mode: DesktopThemeMode,
}

/// Cached desktop theme preference paired with whether disk storage has been initialized.
#[derive(Debug, Default)]
pub(crate) struct DesktopThemeState {
    cached: Option<DesktopThemeMode>,
    persisted_on_disk: bool,
}

impl DesktopThemeState {
    /// Returns the active desktop theme mode, lazily reading disk preferences on first access.
    pub(crate) fn current_mode(&mut self) -> DesktopThemeMode {
        if let Some(mode) = self.cached {
            return mode;
        }
        let (mode, exists) = read_persisted_theme_mode(None);
        self.cached = Some(mode);
        self.persisted_on_disk = exists;
        mode
    }

    /// Updates the in-memory theme mode and returns whether disk persistence is required.
    pub(crate) fn update_mode(&mut self, next: DesktopThemeMode) -> bool {
        let changed = self.cached != Some(next) || !self.persisted_on_disk;
        self.cached = Some(next);
        self.persisted_on_disk = true;
        changed
    }
}

/// Lifecycle phase of the single main WebView window.
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub(crate) enum MainWindowPhase {
    #[default]
    Absent,
    PendingFirstFrame,
    Shown,
    HiddenWarm,
}

/// Action taken when an existing main window receives an activation request.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum ExistingWindowAction {
    FocusNow,
    WaitForFirstFrame,
    RecreateForPortMismatch,
}

/// Coordinates hidden window creation, first-frame reveal, fallback timeout, and generation guards.
#[derive(Debug, Default)]
pub(crate) struct MainWindowCoordinator {
    generation: u64,
    phase: MainWindowPhase,
    pending_created_at: Option<Instant>,
}

impl MainWindowCoordinator {
    /// Returns the current monotonic main-window lifecycle generation.
    pub(crate) fn current_generation(&self) -> u64 {
        self.generation
    }

    /// Resolves how to handle an activation request while a main window instance already exists.
    pub(crate) fn on_existing_window_activate(
        &mut self,
        port_matches: bool,
    ) -> ExistingWindowAction {
        if !port_matches {
            self.generation += 1;
            self.phase = MainWindowPhase::Absent;
            self.pending_created_at = None;
            return ExistingWindowAction::RecreateForPortMismatch;
        }
        if self.phase == MainWindowPhase::PendingFirstFrame {
            return ExistingWindowAction::WaitForFirstFrame;
        }
        self.generation += 1;
        self.phase = MainWindowPhase::Shown;
        self.pending_created_at = None;
        ExistingWindowAction::FocusNow
    }

    /// Marks a new hidden main window as awaiting its first painted frame and returns its generation.
    pub(crate) fn begin_create_pending(&mut self) -> u64 {
        self.generation += 1;
        self.phase = MainWindowPhase::PendingFirstFrame;
        self.pending_created_at = Some(Instant::now());
        self.generation
    }

    /// Rolls back pending state if building the hidden window fails before creation completes.
    pub(crate) fn abort_create(&mut self, generation: u64) {
        if self.generation == generation && self.phase == MainWindowPhase::PendingFirstFrame {
            self.generation += 1;
            self.phase = MainWindowPhase::Absent;
            self.pending_created_at = None;
        }
    }

    /// Consumes the first-frame ready signal idempotently and returns the generation to reveal.
    pub(crate) fn on_first_frame_ready(&mut self, quitting: bool) -> Option<u64> {
        if quitting || self.phase != MainWindowPhase::PendingFirstFrame {
            return None;
        }
        self.phase = MainWindowPhase::Shown;
        Some(self.generation)
    }

    /// Consumes the first-frame ready signal and returns `(generation, pending_elapsed_ms)`.
    pub(crate) fn on_first_frame_ready_timed(&mut self, quitting: bool) -> Option<(u64, u64)> {
        let generation = self.on_first_frame_ready(quitting)?;
        let elapsed_ms = self
            .pending_created_at
            .take()
            .map(|t| t.elapsed().as_millis() as u64)
            .unwrap_or(0);
        Some((generation, elapsed_ms))
    }

    /// Evaluates whether the fallback timeout should reveal a still-hidden window of the same generation.
    pub(crate) fn on_fallback_timeout(
        &mut self,
        expected_generation: u64,
        quitting: bool,
        window_exists: bool,
    ) -> bool {
        if quitting
            || !window_exists
            || self.generation != expected_generation
            || self.phase != MainWindowPhase::PendingFirstFrame
        {
            return false;
        }
        self.phase = MainWindowPhase::Shown;
        self.pending_created_at = None;
        true
    }

    /// Records hiding the main window to the tray and returns `(generation, destroy_immediately)`
    pub(crate) fn on_hidden_to_tray(&mut self) -> (u64, bool) {
        self.generation += 1;
        self.pending_created_at = None;
        if self.phase == MainWindowPhase::PendingFirstFrame {
            self.phase = MainWindowPhase::Absent;
            return (self.generation, true);
        }
        self.phase = MainWindowPhase::HiddenWarm;
        (self.generation, false)
    }

    /// Evaluates whether a deferred idle tray destroy timer should destroy the hidden WebView window
    pub(crate) fn on_deferred_destroy_timeout(
        &mut self,
        expected_generation: u64,
        quitting: bool,
        window_exists: bool,
        window_visible: bool,
    ) -> bool {
        if quitting
            || !window_exists
            || window_visible
            || self.generation != expected_generation
            || self.phase != MainWindowPhase::HiddenWarm
        {
            return false;
        }
        self.generation += 1;
        self.phase = MainWindowPhase::Absent;
        self.pending_created_at = None;
        true
    }

    /// Records main-window destruction and advances lifecycle generation.
    pub(crate) fn on_window_destroyed(&mut self) -> u64 {
        self.generation += 1;
        self.phase = MainWindowPhase::Absent;
        self.pending_created_at = None;
        self.generation
    }
}

/// Reads the persisted desktop theme preference without creating missing directories.
pub(crate) fn read_persisted_theme_mode(data_dir: Option<PathBuf>) -> (DesktopThemeMode, bool) {
    let Ok(paths) = DataPaths::resolve(data_dir) else {
        return (DesktopThemeMode::System, false);
    };
    let file = paths.root.join(DESKTOP_THEME_FILE);
    let Ok(raw) = fs::read_to_string(&file) else {
        return (DesktopThemeMode::System, false);
    };
    let parsed = serde_json::from_str::<DesktopThemePrefs>(&raw)
        .map(|prefs| prefs.theme_mode)
        .unwrap_or(DesktopThemeMode::System);
    (parsed, true)
}

/// Persists the desktop theme preference into the local data directory.
pub(crate) fn write_persisted_theme_mode(
    data_dir: Option<PathBuf>,
    mode: DesktopThemeMode,
) -> std::io::Result<()> {
    let paths = DataPaths::resolve(data_dir).map_err(|e| std::io::Error::other(e.to_string()))?;
    fs::create_dir_all(&paths.root)?;
    let target = paths.root.join(DESKTOP_THEME_FILE);
    let payload = serde_json::to_vec(&DesktopThemePrefs { theme_mode: mode })
        .map_err(std::io::Error::other)?;
    let seq = THEME_TMP_SEQ.fetch_add(1, Ordering::Relaxed);
    let tmp = paths.root.join(format!(
        "{DESKTOP_THEME_FILE}.{}.{seq}.tmp",
        std::process::id()
    ));
    if let Err(err) = fs::write(&tmp, &payload) {
        let _ = fs::remove_file(&tmp);
        return Err(err);
    }
    if fs::rename(&tmp, &target).is_err() {
        let write_res = fs::write(&target, &payload);
        let _ = fs::remove_file(&tmp);
        write_res?;
    }
    Ok(())
}

/// Queries whether the host OS currently prefers dark application surfaces.
pub(crate) fn is_os_dark_mode() -> bool {
    #[cfg(windows)]
    {
        use winreg::{RegKey, enums::HKEY_CURRENT_USER};
        let hkcu = RegKey::predef(HKEY_CURRENT_USER);
        let Ok(key) =
            hkcu.open_subkey(r"Software\Microsoft\Windows\CurrentVersion\Themes\Personalize")
        else {
            return false;
        };
        matches!(key.get_value::<u32, _>("AppsUseLightTheme"), Ok(0))
    }
    #[cfg(not(windows))]
    {
        false
    }
}

/// Resolves the Tauri window polarity (`Light` / `Dark`) used for `DWMWA_USE_IMMERSIVE_DARK_MODE`.
pub(crate) const fn resolve_tauri_theme(mode: DesktopThemeMode, os_dark: bool) -> Theme {
    match mode {
        DesktopThemeMode::Dark => Theme::Dark,
        DesktopThemeMode::Light => Theme::Light,
        DesktopThemeMode::System => {
            if os_dark {
                Theme::Dark
            } else {
                Theme::Light
            }
        }
    }
}

/// Resolves the opaque native window background color matched to the active theme.
pub(crate) const fn resolve_window_background_color(
    mode: DesktopThemeMode,
    os_dark: bool,
) -> Color {
    match resolve_tauri_theme(mode, os_dark) {
        Theme::Dark => DARK_WINDOW_BG,
        Theme::Light | _ => LIGHT_WINDOW_BG,
    }
}

/// Verifies that an IPC caller originates from the main window bound to the active local `/ui/` port.
pub(crate) fn is_authorized_main_window_caller(
    window: &tauri::WebviewWindow,
    state: &DesktopState,
) -> bool {
    if window.label() != MAIN_WIN_LABEL {
        return false;
    }
    let Some(bound_port) = state.current_bound_port() else {
        return false;
    };
    window
        .url()
        .ok()
        .is_some_and(|caller_url| is_allowed_main_window_url(&caller_url, bound_port))
}

/// Reveals the hidden main window once the frontend signals its first painted frame.
pub(crate) fn reveal_main_window_on_ready(app: &AppHandle, state: &Arc<DesktopState>) {
    let Some((reveal_gen, first_frame_ms)) = state
        .main_window
        .lock()
        .on_first_frame_ready_timed(state.is_quitting())
    else {
        return;
    };
    let app_handle = app.clone();
    let state_for_main = Arc::clone(state);
    let _ = app.run_on_main_thread(move || {
        if state_for_main.is_quitting()
            || state_for_main.main_window.lock().current_generation() != reveal_gen
        {
            return;
        }
        if let Some(win) = app_handle.get_webview_window(MAIN_WIN_LABEL) {
            let show_start = Instant::now();
            focus_existing_window(&win);
            let show_ms = show_start.elapsed().as_millis() as u64;
            tracing::info!(
                generation = reveal_gen,
                first_frame_ms,
                show_ms,
                "main window revealed on first frame"
            );
        }
    });
}

/// Schedules a safety reveal if the frontend first-frame ready signal does not arrive in time.
fn schedule_first_frame_fallback(
    app: AppHandle,
    state: Arc<DesktopState>,
    expected_generation: u64,
) {
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(FIRST_FRAME_FALLBACK_TIMEOUT).await;
        if state.is_quitting()
            || state.main_window.lock().current_generation() != expected_generation
        {
            return;
        }
        let app_handle = app.clone();
        let state_for_main = Arc::clone(&state);
        let _ = app.run_on_main_thread(move || {
            let win = app_handle.get_webview_window(MAIN_WIN_LABEL);
            let should_reveal = state_for_main.main_window.lock().on_fallback_timeout(
                expected_generation,
                state_for_main.is_quitting(),
                win.is_some(),
            );
            if should_reveal && let Some(win) = win {
                tracing::warn!(
                    generation = expected_generation,
                    timeout_ms = FIRST_FRAME_FALLBACK_TIMEOUT.as_millis() as u64,
                    "main window first-frame ready timed out; revealing via fallback"
                );
                focus_existing_window(&win);
            }
        });
    });
}

/// Resolves the initial Tauri builder theme without locking Windows WebView2 away from OS polarity
pub(crate) const fn resolve_builder_window_theme(resolved: Theme) -> Option<Theme> {
    #[cfg(windows)]
    {
        let _ = resolved;
        None
    }
    #[cfg(not(windows))]
    {
        Some(resolved)
    }
}

/// Applies native light/dark appearance synchronously without re-applying backdrop type or flashing titlebar state
fn apply_main_window_theme_appearance(
    window: &tauri::WebviewWindow,
    state: &DesktopState,
    dark: bool,
) {
    if !state.update_applied_immersive_dark(dark) {
        return;
    }
    // Avoid tao window.set_theme on Windows: its WM_NCACTIVATE toggle flashes Win11 DWM backdrop inactive
    #[cfg(not(windows))]
    {
        let theme = if dark { Theme::Dark } else { Theme::Light };
        let _ = window.set_theme(Some(theme));
    }
    apply_window_immersive_dark_mode(window, dark);
    let bg = if dark {
        DARK_WINDOW_BG
    } else {
        LIGHT_WINDOW_BG
    };
    let _ = window.set_background_color(Some(bg));
}

/// Syncs persisted desktop theme mode from the UI and updates native DWM dark mode and window backdrop
pub(crate) fn sync_desktop_theme_mode_impl(
    window: &tauri::WebviewWindow,
    state: &DesktopState,
    raw_mode: &str,
) {
    if !is_authorized_main_window_caller(window, state) {
        return;
    }
    let mode = DesktopThemeMode::from_str_tolerant(raw_mode);
    let should_persist = state.desktop_theme.lock().update_mode(mode);
    let os_dark = is_os_dark_mode();
    let resolved = resolve_tauri_theme(mode, os_dark);
    apply_main_window_theme_appearance(window, state, resolved == Theme::Dark);
    if should_persist {
        tauri::async_runtime::spawn_blocking(move || {
            if let Err(err) = write_persisted_theme_mode(None, mode) {
                tracing::warn!("failed to persist desktop theme mode: {err}");
            }
        });
    }
}

/// Applies explicit light or dark native DWM appearance to the main window without rewriting persisted theme mode
pub(crate) fn set_window_theme_appearance_impl(
    window: &tauri::WebviewWindow,
    state: &DesktopState,
    dark: bool,
) {
    if !is_authorized_main_window_caller(window, state) {
        return;
    }
    apply_main_window_theme_appearance(window, state, dark);
}

/// Hides the main window immediately for instant reopen and schedules deferred WebView teardown after idle grace
pub(crate) fn hide_main_window_to_tray_impl(
    app: &AppHandle,
    window: &tauri::Window,
    state: &Arc<DesktopState>,
) {
    let _ = window.hide();
    let (generation, destroy_now) = state.main_window.lock().on_hidden_to_tray();
    if destroy_now {
        let app_handle = app.clone();
        let _ = app.run_on_main_thread(move || {
            if let Some(win) = app_handle.get_webview_window(MAIN_WIN_LABEL)
                && !win.is_visible().unwrap_or(false)
            {
                let _ = win.destroy();
            }
        });
        return;
    }

    let app_handle = app.clone();
    let state_for_timer = Arc::clone(state);
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(HIDDEN_DESTROY_GRACE_PERIOD).await;
        if state_for_timer.is_quitting()
            || state_for_timer.main_window.lock().current_generation() != generation
        {
            return;
        }
        let app_for_main = app_handle.clone();
        let state_for_main = Arc::clone(&state_for_timer);
        let _ = app_handle.run_on_main_thread(move || {
            let win = app_for_main.get_webview_window(MAIN_WIN_LABEL);
            let visible = win
                .as_ref()
                .and_then(|w| w.is_visible().ok())
                .unwrap_or(false);
            let should_destroy = state_for_main
                .main_window
                .lock()
                .on_deferred_destroy_timeout(
                    generation,
                    state_for_main.is_quitting(),
                    win.is_some(),
                    visible,
                );
            if should_destroy && let Some(win) = win {
                tracing::info!(
                    generation,
                    grace_secs = HIDDEN_DESTROY_GRACE_PERIOD.as_secs(),
                    "destroying idle hidden main window to reclaim WebView memory"
                );
                let _ = win.destroy();
            }
        });
    });
}

/// Shows the main window or creates a hidden WebView window that reveals after its first painted frame.
pub(crate) fn show_or_recreate_main_window_impl(app: &AppHandle) {
    let wake_start = Instant::now();
    let Some(state) = app.try_state::<Arc<DesktopState>>() else {
        return;
    };
    if state.is_quitting() || !state.has_running_gateway() {
        return;
    }

    let Some(bound_port) = state.current_bound_port() else {
        return;
    };
    state.ensure_main_window_capability(app, bound_port);

    if let Some(win) = app.get_webview_window(MAIN_WIN_LABEL) {
        let port_matches = win
            .url()
            .ok()
            .is_some_and(|u| is_allowed_main_window_url(&u, bound_port));
        match state
            .main_window
            .lock()
            .on_existing_window_activate(port_matches)
        {
            ExistingWindowAction::WaitForFirstFrame => {
                tracing::info!(
                    mode = "wait_first_frame",
                    total_ms = wake_start.elapsed().as_millis() as u64,
                    "main window activation coalesced while awaiting first frame"
                );
                return;
            }
            ExistingWindowAction::FocusNow => {
                let focus_start = Instant::now();
                let theme_mode = state.desktop_theme.lock().current_mode();
                let resolved = resolve_tauri_theme(theme_mode, is_os_dark_mode());
                apply_main_window_theme_appearance(&win, &state, resolved == Theme::Dark);
                focus_existing_window(&win);
                tracing::info!(
                    mode = "focus_existing",
                    focus_ms = focus_start.elapsed().as_millis() as u64,
                    total_ms = wake_start.elapsed().as_millis() as u64,
                    "main window focus completed"
                );
                return;
            }
            ExistingWindowAction::RecreateForPortMismatch => {
                state
                    .recreate_main_window_on_destroy
                    .store(true, std::sync::atomic::Ordering::SeqCst);
                if win.destroy().is_err() {
                    state
                        .recreate_main_window_on_destroy
                        .store(false, std::sync::atomic::Ordering::SeqCst);
                }
                return;
            }
        }
    }

    let target_url_str = state.current_admin_url();
    let Ok(parsed_url) = url::Url::parse(&target_url_str) else {
        return;
    };

    let generation = state.main_window.lock().begin_create_pending();
    let main_title = desktop_strings(state.resolve_effective_language()).main_window_title;
    let theme_mode = state.desktop_theme.lock().current_mode();
    let os_dark = is_os_dark_mode();
    let resolved_theme = resolve_tauri_theme(theme_mode, os_dark);
    let window_bg = resolve_window_background_color(theme_mode, os_dark);
    let backdrop_init_script = build_backdrop_init_script(false);
    let build_base = || {
        WebviewWindowBuilder::new(
            app,
            MAIN_WIN_LABEL,
            WebviewUrl::External(parsed_url.clone()),
        )
        .title(main_title)
        .visible(false)
        .theme(resolve_builder_window_theme(resolved_theme))
        .transparent(false)
        .background_color(window_bg)
        .initialization_script(&backdrop_init_script)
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
        #[cfg(windows)]
        crate::icons::apply_windows_window_icons(&win);
        let is_dark = resolved_theme == Theme::Dark;
        state.clear_applied_immersive_dark();
        apply_window_opaque_chrome(&win, is_dark);
        state.update_applied_immersive_dark(is_dark);
        let build_ms = build_start.elapsed().as_millis() as u64;
        schedule_first_frame_fallback(app.clone(), Arc::clone(&state), generation);
        tracing::info!(
            mode = "recreate_hidden",
            generation,
            icon_ms,
            build_ms,
            backdrop = "none",
            total_ms = wake_start.elapsed().as_millis() as u64,
            "main window created hidden awaiting first frame"
        );
    } else {
        state.main_window.lock().abort_create(generation);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn coordinator_coalesces_activation_while_pending_and_reveals_once() {
        let mut coord = MainWindowCoordinator::default();
        let gen1 = coord.begin_create_pending();
        assert_eq!(gen1, 1);

        // Repeated tray or single-instance activation while pending must neither recreate nor show early
        assert_eq!(
            coord.on_existing_window_activate(true),
            ExistingWindowAction::WaitForFirstFrame
        );
        assert_eq!(coord.current_generation(), gen1);

        // First-frame ready reveals once with elapsed timing and subsequent signals are no-ops
        let revealed = coord.on_first_frame_ready_timed(false);
        assert!(matches!(revealed, Some((g, _)) if g == gen1));
        assert_eq!(coord.on_first_frame_ready_timed(false), None);
        assert_eq!(coord.on_first_frame_ready(false), None);
        assert_eq!(HIDDEN_DESTROY_GRACE_PERIOD, Duration::from_secs(120));

        // Late fallback timeout for the already-shown generation must be ignored
        assert!(!coord.on_fallback_timeout(gen1, false, true));

        // Activation after reveal focuses immediately
        assert_eq!(
            coord.on_existing_window_activate(true),
            ExistingWindowAction::FocusNow
        );
    }

    #[test]
    fn coordinator_fallback_timeout_and_generation_guards_on_destroy_and_quit() {
        let mut coord = MainWindowCoordinator::default();
        let gen1 = coord.begin_create_pending();

        // Quitting or missing window suppresses fallback reveal without consuming state
        assert!(!coord.on_fallback_timeout(gen1, true, true));
        assert!(!coord.on_fallback_timeout(gen1, false, false));

        // Fallback reveals once when still pending on matching generation
        assert!(coord.on_fallback_timeout(gen1, false, true));
        assert!(!coord.on_fallback_timeout(gen1, false, true));
        assert_eq!(coord.on_first_frame_ready(false), None);

        // Destroying window advances generation and clears pending/shown state
        let gen_after_destroy = coord.on_window_destroyed();
        assert!(gen_after_destroy > gen1);

        // New window destroyed before timeout invalidates stale fallback timer
        let gen2 = coord.begin_create_pending();
        let gen3 = coord.on_window_destroyed();
        assert!(gen3 > gen2);
        assert!(!coord.on_fallback_timeout(gen2, false, true));
        assert_eq!(coord.on_first_frame_ready(false), None);

        // Port mismatch triggers recreate and advances generation
        let gen4 = coord.begin_create_pending();
        assert_eq!(
            coord.on_existing_window_activate(false),
            ExistingWindowAction::RecreateForPortMismatch
        );
        assert!(coord.current_generation() > gen4);
        assert!(!coord.on_fallback_timeout(gen4, false, true));

        // Aborting failed build clears pending state
        let gen5 = coord.begin_create_pending();
        coord.abort_create(gen5);
        assert!(coord.current_generation() > gen5);
        assert_eq!(coord.on_first_frame_ready(false), None);
    }

    #[test]
    fn coordinator_warm_hide_cancels_deferred_destroy_on_reopen_and_destroys_on_idle_timeout() {
        let mut coord = MainWindowCoordinator::default();
        let gen1 = coord.begin_create_pending();
        assert_eq!(coord.on_first_frame_ready(false), Some(gen1));

        // Closing a shown window enters HiddenWarm without immediate teardown
        let (hide_gen, destroy_now) = coord.on_hidden_to_tray();
        assert!(!destroy_now);
        assert!(hide_gen > gen1);

        // Reopening within grace period focuses immediately and invalidates the idle destroy timer
        assert_eq!(
            coord.on_existing_window_activate(true),
            ExistingWindowAction::FocusNow
        );
        assert!(!coord.on_deferred_destroy_timeout(hide_gen, false, true, false));

        // Closing again and letting the idle grace expire authorizes teardown only when hidden
        let (hide_gen2, destroy_now2) = coord.on_hidden_to_tray();
        assert!(!destroy_now2);
        assert!(!coord.on_deferred_destroy_timeout(hide_gen2, true, true, false));
        assert!(!coord.on_deferred_destroy_timeout(hide_gen2, false, false, false));
        assert!(!coord.on_deferred_destroy_timeout(hide_gen2, false, true, true));
        assert!(coord.on_deferred_destroy_timeout(hide_gen2, false, true, false));
        assert!(!coord.on_deferred_destroy_timeout(hide_gen2, false, true, false));

        // Closing before first frame finishes cancels fallback reveal and requests immediate teardown
        let pending_gen = coord.begin_create_pending();
        let (_close_gen, destroy_pending_now) = coord.on_hidden_to_tray();
        assert!(destroy_pending_now);
        assert!(!coord.on_fallback_timeout(pending_gen, false, true));
    }

    #[test]
    fn theme_mode_persistence_and_background_color_resolution() {
        assert_eq!(LIGHT_WINDOW_BG, Color(0xf8, 0xf9, 0xfd, 0xff));
        assert_eq!(DARK_WINDOW_BG, Color(0x23, 0x25, 0x2a, 0xff));
        #[cfg(windows)]
        {
            assert_eq!(resolve_builder_window_theme(Theme::Light), None);
            assert_eq!(resolve_builder_window_theme(Theme::Dark), None);
        }
        #[cfg(not(windows))]
        {
            assert_eq!(
                resolve_builder_window_theme(Theme::Light),
                Some(Theme::Light)
            );
            assert_eq!(resolve_builder_window_theme(Theme::Dark), Some(Theme::Dark));
        }

        // Deduplicates repeated dark-mode polarity writes and resets cleanly after destroy
        let state = crate::DesktopState::new_conflicted("127.0.0.1".into(), 18765);
        assert!(state.update_applied_immersive_dark(false));
        assert!(!state.update_applied_immersive_dark(false));
        assert!(state.update_applied_immersive_dark(true));
        assert!(!state.update_applied_immersive_dark(true));
        state.clear_applied_immersive_dark();
        assert!(state.update_applied_immersive_dark(true));

        assert_eq!(
            resolve_tauri_theme(DesktopThemeMode::Light, true),
            Theme::Light
        );
        assert_eq!(
            resolve_tauri_theme(DesktopThemeMode::Dark, false),
            Theme::Dark
        );
        assert_eq!(
            resolve_tauri_theme(DesktopThemeMode::System, true),
            Theme::Dark
        );
        assert_eq!(
            resolve_window_background_color(DesktopThemeMode::Light, true),
            LIGHT_WINDOW_BG
        );
        assert_eq!(
            resolve_window_background_color(DesktopThemeMode::Dark, false),
            DARK_WINDOW_BG
        );
        assert_eq!(
            resolve_window_background_color(DesktopThemeMode::System, false),
            LIGHT_WINDOW_BG
        );
        assert_eq!(
            resolve_window_background_color(DesktopThemeMode::System, true),
            DARK_WINDOW_BG
        );
        assert_eq!(
            DesktopThemeMode::from_str_tolerant("DARK"),
            DesktopThemeMode::Dark
        );
        assert_eq!(
            DesktopThemeMode::from_str_tolerant("unknown"),
            DesktopThemeMode::System
        );

        let tmp = tempfile::tempdir().unwrap();
        let missing_dir = tmp.path().join("fresh-home");
        assert_eq!(
            read_persisted_theme_mode(Some(missing_dir.clone())),
            (DesktopThemeMode::System, false)
        );
        assert!(!missing_dir.exists());

        write_persisted_theme_mode(Some(tmp.path().to_path_buf()), DesktopThemeMode::Dark).unwrap();
        assert_eq!(
            read_persisted_theme_mode(Some(tmp.path().to_path_buf())),
            (DesktopThemeMode::Dark, true)
        );

        write_persisted_theme_mode(Some(tmp.path().to_path_buf()), DesktopThemeMode::Light)
            .unwrap();
        assert_eq!(
            read_persisted_theme_mode(Some(tmp.path().to_path_buf())),
            (DesktopThemeMode::Light, true)
        );
    }
}
