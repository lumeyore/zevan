use std::{
    fs,
    path::{Path, PathBuf},
};

fn emit_rerun_recursive(path: &Path) {
    println!("cargo:rerun-if-changed={}", path.display());
    let Ok(entries) = fs::read_dir(path) else {
        return;
    };
    let mut children: Vec<PathBuf> = entries
        .filter_map(|e| e.ok().map(|entry| entry.path()))
        .collect();
    children.sort();
    for child in children {
        if child.is_dir() {
            emit_rerun_recursive(&child);
        } else {
            println!("cargo:rerun-if-changed={}", child.display());
        }
    }
}

fn main() {
    let manifest_dir = PathBuf::from(std::env::var("CARGO_MANIFEST_DIR").unwrap_or_default());
    let ui_dist = manifest_dir.join("../../ui/dist");
    if ui_dist.exists() {
        emit_rerun_recursive(&ui_dist);
    } else {
        println!("cargo:rerun-if-changed={}", ui_dist.display());
    }
}
