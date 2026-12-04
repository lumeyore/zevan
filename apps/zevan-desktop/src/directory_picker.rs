//! 原生系统文件夹选择器与目录路径规范化模块

use std::path::{Path, PathBuf};

const PICK_DIRECTORY_TITLE: &str = "选择项目根目录";

/// 解析原生目录选择器的有效起始目录
pub(crate) fn resolve_initial_directory(raw: Option<&str>) -> Option<PathBuf> {
    let trimmed = raw?.trim();
    if trimmed.is_empty() {
        return None;
    }

    let cleaned = if let Some(unc) = trimmed.strip_prefix(r"\\?\UNC\") {
        format!(r"\\{unc}")
    } else if let Some(verbatim) = trimmed.strip_prefix(r"\\?\") {
        verbatim.to_string()
    } else {
        trimmed.to_string()
    };

    #[cfg(windows)]
    let normalized = cleaned.replace('/', r"\");
    #[cfg(not(windows))]
    let normalized = cleaned;

    let candidate = PathBuf::from(normalized);
    if candidate.is_dir() {
        return Some(candidate);
    }

    let parent = candidate.parent()?;
    if !parent.as_os_str().is_empty() && parent.is_dir() {
        return Some(parent.to_path_buf());
    }

    None
}

/// 去除非根路径末尾斜杠
fn trim_trailing_slashes(path: &str) -> &str {
    let bytes = path.as_bytes();
    if bytes.len() >= 3 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' {
        let trimmed = path.trim_end_matches('/');
        if trimmed.len() == 2 {
            return &path[..3];
        }
        return trimmed;
    }

    let trimmed = path.trim_end_matches('/');
    if trimmed.is_empty() && path.starts_with('/') {
        return "/";
    }
    trimmed
}

/// 规范化所选目录路径为项目清单统一格式
pub(crate) fn format_picked_directory(path: &Path) -> String {
    let raw = path.to_string_lossy();
    let unified = if let Some(unc) = raw.strip_prefix(r"\\?\UNC\") {
        format!("//{}", unc.replace('\\', "/"))
    } else if let Some(verbatim) = raw.strip_prefix(r"\\?\") {
        verbatim.replace('\\', "/")
    } else {
        raw.replace('\\', "/")
    };
    trim_trailing_slashes(&unified).to_string()
}

/// 打开系统文件夹选择器并返回规范化目录路径
pub(crate) async fn pick_project_directory(
    window: &tauri::WebviewWindow,
    initial_dir: Option<String>,
) -> Result<Option<String>, String> {
    let mut dialog = rfd::AsyncFileDialog::new()
        .set_title(PICK_DIRECTORY_TITLE)
        .set_parent(window);
    if let Some(dir) = resolve_initial_directory(initial_dir.as_deref()) {
        dialog = dialog.set_directory(dir);
    }
    let picked = dialog.pick_folder().await;
    Ok(picked.map(|handle| format_picked_directory(handle.path())))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 校验起始目录解析命中目录、父目录回退与无效路径忽略
    #[test]
    fn resolve_initial_directory_handles_existing_parent_and_missing_paths() {
        assert_eq!(resolve_initial_directory(None), None);
        assert_eq!(resolve_initial_directory(Some("")), None);
        assert_eq!(resolve_initial_directory(Some("   ")), None);

        let tmp = tempfile::tempdir().expect("create tempdir");
        let existing_dir = tmp.path().join("workspace");
        std::fs::create_dir_all(&existing_dir).expect("create workspace dir");

        let direct = resolve_initial_directory(existing_dir.to_str());
        assert_eq!(direct.as_deref(), Some(existing_dir.as_path()));

        let slash_input = existing_dir.to_string_lossy().replace('\\', "/");
        let from_slash = resolve_initial_directory(Some(&slash_input));
        assert_eq!(from_slash.as_deref(), Some(existing_dir.as_path()));

        let child_file = existing_dir.join("README.md");
        std::fs::write(&child_file, b"demo").expect("write child file");
        let from_file = resolve_initial_directory(child_file.to_str());
        assert_eq!(from_file.as_deref(), Some(existing_dir.as_path()));

        let missing_child = existing_dir.join("not-created-yet");
        let from_missing_child = resolve_initial_directory(missing_child.to_str());
        assert_eq!(from_missing_child.as_deref(), Some(existing_dir.as_path()));

        let deeply_missing = tmp.path().join("no-such-parent").join("no-such-child");
        assert_eq!(resolve_initial_directory(deeply_missing.to_str()), None);
    }

    /// 校验所选目录路径统一斜杠、去尾斜杠与根路径保留
    #[test]
    fn format_picked_directory_normalizes_separators_prefixes_and_roots() {
        assert_eq!(
            format_picked_directory(Path::new(r"D:\Projects\my-app")),
            "D:/Projects/my-app"
        );
        assert_eq!(
            format_picked_directory(Path::new(r"D:\Projects\my-app\")),
            "D:/Projects/my-app"
        );
        assert_eq!(format_picked_directory(Path::new(r"D:\")), "D:/");
        assert_eq!(format_picked_directory(Path::new("D:///")), "D:/");
        assert_eq!(
            format_picked_directory(Path::new(r"\\?\D:\Projects\my-app")),
            "D:/Projects/my-app"
        );
        assert_eq!(
            format_picked_directory(Path::new(r"\\?\UNC\fileserver\share\repo\")),
            "//fileserver/share/repo"
        );
        assert_eq!(
            format_picked_directory(Path::new("/srv/projects/my-app/")),
            "/srv/projects/my-app"
        );
        assert_eq!(format_picked_directory(Path::new("/")), "/");
    }
}
