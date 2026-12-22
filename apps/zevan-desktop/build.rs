fn main() {
    println!("cargo:rerun-if-changed=icons");
    println!("cargo:rerun-if-changed=icons/32x32.png");
    println!("cargo:rerun-if-changed=icons/128x128.png");
    println!("cargo:rerun-if-changed=icons/128x128@2x.png");
    println!("cargo:rerun-if-changed=icons/icon.icns");
    println!("cargo:rerun-if-changed=icons/icon.ico");
    println!("cargo:rerun-if-changed=icons/icon.png");
    println!("cargo:rerun-if-changed=icons/tray.png");
    println!("cargo:rerun-if-changed=icons/tray-win-light.png");
    println!("cargo:rerun-if-changed=icons/tray-win-dark.png");
    println!("cargo:rerun-if-changed=tauri.conf.json");
    println!("cargo:rerun-if-changed=tauri.windows.conf.json");
    println!("cargo:rerun-if-changed=nsis/hooks.nsh");
    println!("cargo:rerun-if-changed=src/port_conflict.html");
    let attributes =
        tauri_build::Attributes::new().app_manifest(tauri_build::AppManifest::new().commands(&[
            "get_desktop_admin_token",
            "check_app_update",
            "download_app_update",
            "install_downloaded_update",
            "open_external_url",
            "open_web_url",
            "list_system_fonts",
            "pick_directory",
            "pick_compose_files",
            "pick_skill_archive",
            "open_skill_path",
            "reveal_directory",
            "refresh_desktop_locale",
            "get_cli_path_status",
            "install_cli_to_path",
            "uninstall_cli_from_path",
            "notify_main_window_ready",
            "set_desktop_theme_mode",
            "set_window_theme_appearance",
            "get_window_backdrop_support",
            "get_port_conflict_info",
            "retry_gateway_port",
            "save_new_gateway_port",
            "copy_conflict_process_info",
            "quit_port_conflict_app",
        ]));
    if let Err(err) = tauri_build::try_build(attributes) {
        eprintln!("failed to run tauri-build: {err}");
        std::process::exit(1);
    }
}
