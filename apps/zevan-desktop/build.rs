fn main() {
    println!("cargo:rerun-if-changed=icons");
    println!("cargo:rerun-if-changed=icons/32x32.png");
    println!("cargo:rerun-if-changed=icons/128x128.png");
    println!("cargo:rerun-if-changed=icons/128x128@2x.png");
    println!("cargo:rerun-if-changed=icons/icon.icns");
    println!("cargo:rerun-if-changed=icons/icon.ico");
    println!("cargo:rerun-if-changed=icons/icon.png");
    println!("cargo:rerun-if-changed=icons/tray.png");
    println!("cargo:rerun-if-changed=src/port_conflict.html");
    let attributes =
        tauri_build::Attributes::new().app_manifest(tauri_build::AppManifest::new().commands(&[
            "get_desktop_admin_token",
            "check_app_update",
            "download_app_update",
            "install_downloaded_update",
            "open_external_url",
            "list_system_fonts",
            "pick_directory",
            "pick_compose_files",
            "refresh_desktop_locale",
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
