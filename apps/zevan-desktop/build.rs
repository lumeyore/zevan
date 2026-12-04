fn main() {
    println!("cargo:rerun-if-changed=icons");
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
            "get_port_conflict_info",
            "retry_gateway_port",
            "save_new_gateway_port",
            "copy_conflict_process_info",
            "quit_port_conflict_app",
        ]));
    tauri_build::try_build(attributes).expect("failed to run tauri-build");
}
