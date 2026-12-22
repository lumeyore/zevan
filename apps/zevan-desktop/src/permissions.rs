//! Runtime window capability builders isolating bound local gateway origins.

use tauri::{AppHandle, Manager};

use crate::MAIN_WIN_LABEL;

pub(crate) const MAIN_WINDOW_RUNTIME_PERMISSIONS: &[&str] = &[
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
    "allow-open-web-url",
    "allow-list-system-fonts",
    "allow-pick-directory",
    "allow-pick-compose-files",
    "allow-pick-skill-archive",
    "allow-open-skill-path",
    "allow-reveal-directory",
    "allow-refresh-desktop-locale",
    "allow-get-cli-path-status",
    "allow-install-cli-to-path",
    "allow-uninstall-cli-from-path",
    "allow-notify-main-window-ready",
    "allow-set-desktop-theme-mode",
    "allow-set-window-theme-appearance",
    "allow-get-window-backdrop-support",
];

/// Builds a runtime Capability allowing only the currently bound port for the main window.
pub(crate) fn build_main_window_runtime_capability(port: u16) -> tauri::ipc::CapabilityBuilder {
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
pub(crate) fn register_main_window_capability(app: &AppHandle, port: u16) -> bool {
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
