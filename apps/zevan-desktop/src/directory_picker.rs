//! 原生系统文件夹选择器与目录路径规范化模块

use std::path::{Path, PathBuf};

const PICK_DIRECTORY_TITLE: &str = "选择项目根目录";
const PICK_COMPOSE_FILES_TITLE: &str = "选择 Docker Compose 文件";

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

/// 在非 Linux 平台通过主线程构造并拉起原生异步选择器
#[cfg(not(target_os = "linux"))]
async fn run_rfd_dialog<T, F, Fut>(
    window: &tauri::WebviewWindow,
    title: &'static str,
    filter: Option<(&'static str, &'static [&'static str])>,
    initial_dir: Option<PathBuf>,
    start: F,
) -> Result<T, String>
where
    T: Send + 'static,
    Fut: std::future::Future<Output = T> + Send + 'static,
    F: FnOnce(rfd::AsyncFileDialog) -> Fut + Send + 'static,
{
    let (tx, rx) = tokio::sync::oneshot::channel();
    let win = window.clone();
    window
        .run_on_main_thread(move || {
            let mut dialog = rfd::AsyncFileDialog::new()
                .set_title(title)
                .set_parent(&win);
            if let Some((name, exts)) = filter {
                dialog = dialog.add_filter(name, exts);
            }
            if let Some(dir) = initial_dir {
                dialog = dialog.set_directory(dir);
            }
            let _ = tx.send(start(dialog));
        })
        .map_err(|e| format!("派发文件选择器至主线程失败：{e}"))?;
    let fut = rx
        .await
        .map_err(|_| "文件选择器主线程回调已取消".to_string())?;
    Ok(fut.await)
}

/// 在 Linux 平台复用 Tauri GTK 主线程拉起原生文件选择器
#[cfg(target_os = "linux")]
async fn pick_with_gtk_dialog(
    window: &tauri::WebviewWindow,
    title: &'static str,
    action: gtk::FileChooserAction,
    select_multiple: bool,
    filter: Option<(&'static str, &'static [&'static str])>,
    initial_dir: Option<PathBuf>,
) -> Result<Vec<PathBuf>, String> {
    use std::cell::RefCell;
    use std::rc::Rc;

    use gtk::prelude::{FileChooserExt, NativeDialogExt};

    let (tx, rx) = tokio::sync::oneshot::channel();
    let win = window.clone();
    window
        .run_on_main_thread(move || {
            let parent = win.gtk_window().ok();
            let dialog =
                gtk::FileChooserNative::new(Some(title), parent.as_ref(), action, None, None);
            dialog.set_modal(true);
            dialog.set_select_multiple(select_multiple);
            if let Some((name, exts)) = filter {
                let gtk_filter = gtk::FileFilter::new();
                gtk_filter.set_name(Some(name));
                for ext in exts {
                    gtk_filter.add_pattern(&format!("*.{ext}"));
                }
                dialog.add_filter(gtk_filter);
            }
            if let Some(dir) = initial_dir {
                let _ = dialog.set_current_folder(&dir);
            }

            let holder = Rc::new(RefCell::new(Some(dialog.clone())));
            let tx_cell = RefCell::new(Some(tx));
            dialog.connect_response(move |d, resp| {
                let paths = if resp == gtk::ResponseType::Accept {
                    if select_multiple {
                        d.filenames()
                    } else {
                        d.filename().into_iter().collect()
                    }
                } else {
                    Vec::new()
                };
                if let Some(sender) = tx_cell.borrow_mut().take() {
                    let _ = sender.send(paths);
                }
                if let Some(owned) = holder.borrow_mut().take() {
                    owned.destroy();
                }
            });
            dialog.show();
        })
        .map_err(|e| format!("派发文件选择器至主线程失败：{e}"))?;

    rx.await
        .map_err(|_| "文件选择器主线程回调已取消".to_string())
}

/// 在阻塞线程池解析起始目录
async fn resolve_initial_directory_async(initial_dir: Option<String>) -> Option<PathBuf> {
    tauri::async_runtime::spawn_blocking(move || resolve_initial_directory(initial_dir.as_deref()))
        .await
        .unwrap_or(None)
}

/// 打开系统文件夹选择器并返回规范化目录路径
pub(crate) async fn pick_project_directory(
    window: &tauri::WebviewWindow,
    initial_dir: Option<String>,
) -> Result<Option<String>, String> {
    let dir = resolve_initial_directory_async(initial_dir).await;
    #[cfg(not(target_os = "linux"))]
    {
        let picked =
            run_rfd_dialog(window, PICK_DIRECTORY_TITLE, None, dir, |d| d.pick_folder()).await?;
        Ok(picked.map(|handle| format_picked_directory(handle.path())))
    }
    #[cfg(target_os = "linux")]
    {
        let paths = pick_with_gtk_dialog(
            window,
            PICK_DIRECTORY_TITLE,
            gtk::FileChooserAction::SelectFolder,
            false,
            None,
            dir,
        )
        .await?;
        Ok(paths
            .into_iter()
            .next()
            .map(|p| format_picked_directory(&p)))
    }
}

/// 打开系统文件夹选择器命令
#[tauri::command]
pub(crate) async fn pick_directory(
    window: tauri::WebviewWindow,
    initial_dir: Option<String>,
) -> Result<Option<String>, String> {
    pick_project_directory(&window, initial_dir).await
}

/// 打开系统文件选择器多选 Docker Compose 编排文件并返回规范化路径列表
#[tauri::command]
pub(crate) async fn pick_compose_files(
    window: tauri::WebviewWindow,
    initial_dir: Option<String>,
) -> Result<Vec<String>, String> {
    let dir = resolve_initial_directory_async(initial_dir).await;
    let filter = ("Docker Compose (*.yml, *.yaml)", &["yml", "yaml"][..]);
    #[cfg(not(target_os = "linux"))]
    {
        let picked = run_rfd_dialog(&window, PICK_COMPOSE_FILES_TITLE, Some(filter), dir, |d| {
            d.pick_files()
        })
        .await?
        .unwrap_or_default();
        Ok(picked
            .into_iter()
            .map(|handle| format_picked_directory(handle.path()))
            .collect())
    }
    #[cfg(target_os = "linux")]
    {
        let paths = pick_with_gtk_dialog(
            &window,
            PICK_COMPOSE_FILES_TITLE,
            gtk::FileChooserAction::Open,
            true,
            Some(filter),
            dir,
        )
        .await?;
        Ok(paths
            .into_iter()
            .map(|p| format_picked_directory(&p))
            .collect())
    }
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
