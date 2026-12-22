//! Native system folder/file picker and directory path normalization.

use std::{
    path::{Component, Path, PathBuf},
    sync::Arc,
};

use crate::{DesktopState, locale::desktop_strings};

fn desktop_home_dir() -> Option<PathBuf> {
    #[cfg(windows)]
    {
        if let Some(profile) = std::env::var_os("USERPROFILE").filter(|v| !v.is_empty()) {
            return Some(PathBuf::from(profile));
        }
        let drive = std::env::var_os("HOMEDRIVE")?;
        let home_path = std::env::var_os("HOMEPATH")?;
        let mut combined = PathBuf::from(drive);
        combined.push(home_path);
        Some(combined)
    }
    #[cfg(not(windows))]
    {
        std::env::var_os("HOME")
            .filter(|v| !v.is_empty())
            .map(PathBuf::from)
    }
}

fn expand_tilde_picker_path(trimmed: &str, home_dir: Option<&Path>) -> Option<PathBuf> {
    if trimmed == "~" {
        return home_dir.map(Path::to_path_buf);
    }
    let rest = trimmed
        .strip_prefix("~/")
        .or_else(|| trimmed.strip_prefix(r"~\"))?;
    let home = home_dir?;
    let b = rest.as_bytes();
    if rest.starts_with('/')
        || rest.starts_with('\\')
        || (b.len() >= 2 && b[0].is_ascii_alphabetic() && b[1] == b':')
    {
        return None;
    }
    let mut joined = home.to_path_buf();
    for comp in Path::new(rest).components() {
        match comp {
            Component::Normal(seg) => joined.push(seg),
            Component::CurDir => {}
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => return None,
        }
    }
    Some(joined)
}

/// Resolves a valid starting directory for the native folder picker.
pub(crate) fn resolve_initial_directory(raw: Option<&str>) -> Option<PathBuf> {
    resolve_initial_directory_with_home(raw, desktop_home_dir().as_deref())
}

fn resolve_initial_directory_with_home(
    raw: Option<&str>,
    home_dir: Option<&Path>,
) -> Option<PathBuf> {
    let trimmed = raw?.trim();
    if trimmed.is_empty() {
        return None;
    }

    let candidate = if trimmed == "~" || trimmed.starts_with("~/") || trimmed.starts_with(r"~\") {
        expand_tilde_picker_path(trimmed, home_dir)?
    } else {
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

        PathBuf::from(normalized)
    };
    if candidate.is_dir() {
        return Some(candidate);
    }

    let parent = candidate.parent()?;
    if !parent.as_os_str().is_empty() && parent.is_dir() {
        return Some(parent.to_path_buf());
    }

    None
}

/// Trims trailing slashes from non-root paths.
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

/// Normalizes a picked directory path into the unified project manifest format.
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

/// Builds and launches the native async file dialog on the main thread on non-Linux platforms.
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
        .map_err(|e| format!("failed to dispatch file dialog to main thread: {e}"))?;
    let fut = rx
        .await
        .map_err(|_| "file dialog main-thread callback was cancelled".to_string())?;
    Ok(fut.await)
}

/// Launches the native GTK file chooser on the Tauri main thread on Linux.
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
        .map_err(|e| format!("failed to dispatch file dialog to main thread: {e}"))?;

    rx.await
        .map_err(|_| "file dialog main-thread callback was cancelled".to_string())
}

/// Resolves the initial directory on a blocking worker thread.
async fn resolve_initial_directory_async(initial_dir: Option<String>) -> Option<PathBuf> {
    tauri::async_runtime::spawn_blocking(move || resolve_initial_directory(initial_dir.as_deref()))
        .await
        .unwrap_or(None)
}

/// Opens the native folder picker with a localized dialog title and returns the normalized path.
pub(crate) async fn pick_project_directory(
    window: &tauri::WebviewWindow,
    title: &'static str,
    initial_dir: Option<String>,
) -> Result<Option<String>, String> {
    let dir = resolve_initial_directory_async(initial_dir).await;
    #[cfg(not(target_os = "linux"))]
    {
        let picked = run_rfd_dialog(window, title, None, dir, |d| d.pick_folder()).await?;
        Ok(picked.map(|handle| format_picked_directory(handle.path())))
    }
    #[cfg(target_os = "linux")]
    {
        let paths = pick_with_gtk_dialog(
            window,
            title,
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

/// Tauri command: opens the native folder picker for selecting a project root directory.
#[tauri::command]
pub(crate) async fn pick_directory(
    window: tauri::WebviewWindow,
    state: tauri::State<'_, Arc<DesktopState>>,
    initial_dir: Option<String>,
) -> Result<Option<String>, String> {
    let title = desktop_strings(state.resolve_effective_language()).pick_directory_title;
    pick_project_directory(&window, title, initial_dir).await
}

/// Tauri command: opens the native file picker for selecting Docker Compose YAML files.
#[tauri::command]
pub(crate) async fn pick_compose_files(
    window: tauri::WebviewWindow,
    state: tauri::State<'_, Arc<DesktopState>>,
    initial_dir: Option<String>,
) -> Result<Vec<String>, String> {
    let title = desktop_strings(state.resolve_effective_language()).pick_compose_files_title;
    let dir = resolve_initial_directory_async(initial_dir).await;
    let filter = ("Docker Compose (*.yml, *.yaml)", &["yml", "yaml"][..]);
    #[cfg(not(target_os = "linux"))]
    {
        let picked = run_rfd_dialog(&window, title, Some(filter), dir, |d| d.pick_files())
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
            title,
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

/// Tauri command: opens a single `.zip` / `.skill` archive file picker dialog.
#[tauri::command]
pub(crate) async fn pick_skill_archive(
    window: tauri::WebviewWindow,
    state: tauri::State<'_, Arc<DesktopState>>,
    initial_dir: Option<String>,
) -> Result<Option<String>, String> {
    let title = desktop_strings(state.resolve_effective_language()).pick_skill_archive_title;
    let dir = resolve_initial_directory_async(initial_dir).await;
    let filter = ("Skill Archive (*.zip, *.skill)", &["zip", "skill"][..]);
    #[cfg(not(target_os = "linux"))]
    {
        Ok(
            run_rfd_dialog(&window, title, Some(filter), dir, |d| d.pick_file())
                .await?
                .map(|handle| format_picked_directory(handle.path())),
        )
    }
    #[cfg(target_os = "linux")]
    {
        let mut paths = pick_with_gtk_dialog(
            &window,
            title,
            gtk::FileChooserAction::Open,
            false,
            Some(filter),
            dir,
        )
        .await?;
        Ok(paths.pop().map(|p| format_picked_directory(&p)))
    }
}

/// Tauri command: opens a skill or client directory directly in the OS file manager.
#[tauri::command]
pub(crate) async fn open_skill_path(path: String) -> Result<String, String> {
    tokio::task::spawn_blocking(move || zevan_core::open_directory_in_file_manager(&path))
        .await
        .map_err(|e| format!("failed to launch file manager worker: {e}"))?
        .map_err(|e| e.to_string())
}

/// Tauri command alias: reveals any existing directory or its parent in the OS file manager.
#[tauri::command]
pub(crate) async fn reveal_directory(path: String) -> Result<String, String> {
    tokio::task::spawn_blocking(move || zevan_core::open_directory_in_file_manager(&path))
        .await
        .map_err(|e| format!("failed to launch file manager worker: {e}"))?
        .map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Verifies initial directory resolution for existing paths, parent fallbacks, and invalid paths.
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

        let home = tmp.path().join("fake-home");
        let docs = home.join("docs");
        std::fs::create_dir_all(&docs).unwrap();
        assert_eq!(
            resolve_initial_directory_with_home(Some("~"), Some(&home)).as_deref(),
            Some(home.as_path())
        );
        assert_eq!(
            resolve_initial_directory_with_home(Some("~/docs"), Some(&home)).as_deref(),
            Some(docs.as_path())
        );
        assert_eq!(
            resolve_initial_directory_with_home(Some(r"~/C:\Windows"), Some(&home)),
            None
        );
    }

    /// Verifies picked directory normalization for separators, trailing slashes, and root preservation.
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
