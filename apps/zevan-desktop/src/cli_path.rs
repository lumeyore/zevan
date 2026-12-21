//! Desktop shell helpers for locating `zevan` CLI and managing user PATH installation.

use std::path::{Path, PathBuf};

use serde::Serialize;
use tauri::{AppHandle, Manager};

/// Status returned by CLI PATH management Tauri commands.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CliPathStatus {
    pub binary_found: bool,
    pub binary_path: Option<String>,
    pub in_path: bool,
}

/// Returns ordered candidate paths for the bundled `zevan` CLI binary.
fn cli_binary_candidates(
    exe_dir: Option<&Path>,
    resource_dir: Option<&Path>,
    bin_name: &str,
) -> Vec<PathBuf> {
    let mut candidates = Vec::with_capacity(6);
    if let Some(dir) = exe_dir {
        candidates.push(dir.join(bin_name));
    }
    if let Some(res_dir) = resource_dir {
        candidates.push(res_dir.join(bin_name));
    }
    #[cfg(target_os = "macos")]
    if let Some(dir) = exe_dir {
        candidates.push(dir.join("../Resources").join(bin_name));
    }
    #[cfg(target_os = "linux")]
    {
        if let Some(dir) = exe_dir {
            candidates.push(dir.join("../lib/Zevan").join(bin_name));
            candidates.push(dir.join("../lib/zevan").join(bin_name));
        }
        candidates.push(PathBuf::from("/usr/lib/Zevan").join(bin_name));
        candidates.push(PathBuf::from("/usr/lib/zevan").join(bin_name));
    }
    candidates
}

fn resolve_cli_binary_from(exe_dir: Option<&Path>, resource_dir: Option<&Path>) -> Option<PathBuf> {
    #[cfg(windows)]
    let bin_name = "zevan.exe";
    #[cfg(not(windows))]
    let bin_name = "zevan";
    cli_binary_candidates(exe_dir, resource_dir, bin_name)
        .into_iter()
        .find(|candidate| candidate.is_file())
}

/// Locates the bundled `zevan` CLI binary next to the executable or inside the Tauri resource dir.
pub(crate) fn resolve_cli_binary_path(app: &AppHandle) -> Option<PathBuf> {
    let exe = std::env::current_exe().ok();
    let exe_dir = exe.as_deref().and_then(Path::parent);
    let resource_dir = app.path().resource_dir().ok();
    resolve_cli_binary_from(exe_dir, resource_dir.as_deref())
}

/// Normalizes a single PATH segment for case-insensitive comparison on Windows.
#[cfg(any(test, windows))]
fn normalize_path_entry(raw: &str) -> String {
    let trimmed = raw.trim().trim_matches('"');
    let without_trailing = trimmed.trim_end_matches(['\\', '/']);
    #[cfg(windows)]
    {
        without_trailing.to_ascii_lowercase()
    }
    #[cfg(not(windows))]
    {
        without_trailing.to_string()
    }
}

/// Returns whether `dir` is present in a platform PATH string separated by `sep`.
#[cfg(any(test, windows))]
pub(crate) fn path_contains_dir(path_env: &str, dir: &str, sep: char) -> bool {
    let target = normalize_path_entry(dir);
    if target.is_empty() {
        return false;
    }
    path_env
        .split(sep)
        .any(|entry| normalize_path_entry(entry) == target)
}

/// Builds the hidden CLI helper arguments for Windows user PATH installation or removal.
#[cfg(any(test, windows))]
fn path_helper_args<'a>(action: &'a str, dir: &'a str) -> [&'a str; 2] {
    [action, dir]
}

/// Tauri command reporting whether the `zevan` CLI binary is bundled and available on user PATH.
#[tauri::command]
pub(crate) fn get_cli_path_status(app: AppHandle) -> Result<CliPathStatus, String> {
    let Some(bin) = resolve_cli_binary_path(&app) else {
        return Ok(CliPathStatus {
            binary_found: false,
            binary_path: None,
            in_path: false,
        });
    };
    let in_path = check_binary_in_user_path(&bin);
    Ok(CliPathStatus {
        binary_found: true,
        binary_path: Some(bin.to_string_lossy().into_owned()),
        in_path,
    })
}

/// Tauri command installing the `zevan` CLI onto the current user's PATH without admin privileges.
#[tauri::command]
pub(crate) fn install_cli_to_path(app: AppHandle) -> Result<CliPathStatus, String> {
    let bin = resolve_cli_binary_path(&app)
        .ok_or_else(|| "zevan CLI binary was not found alongside the desktop app".to_string())?;
    install_binary_to_user_path(&bin)?;
    get_cli_path_status(app)
}

/// Tauri command removing the `zevan` CLI entry from the current user's PATH.
#[tauri::command]
pub(crate) fn uninstall_cli_from_path(app: AppHandle) -> Result<CliPathStatus, String> {
    let Some(bin) = resolve_cli_binary_path(&app) else {
        return Ok(CliPathStatus {
            binary_found: false,
            binary_path: None,
            in_path: false,
        });
    };
    uninstall_binary_from_user_path(&bin)?;
    get_cli_path_status(app)
}

#[cfg(windows)]
fn read_hkcu_user_path() -> Result<(String, bool), String> {
    use winreg::{RegKey, enums::HKEY_CURRENT_USER};

    let hkcu = RegKey::predef(HKEY_CURRENT_USER);
    let env = hkcu
        .open_subkey("Environment")
        .map_err(|e| format!("failed to open HKCU\\Environment: {e}"))?;
    match env.get_raw_value("Path") {
        Ok(raw) => {
            let expand = raw.vtype == winreg::enums::RegType::REG_EXPAND_SZ;
            let text: String = env
                .get_value("Path")
                .map_err(|e| format!("failed to read user Path: {e}"))?;
            Ok((text, expand))
        }
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok((String::new(), true)),
        Err(err) => Err(format!("failed to read HKCU\\Environment\\Path: {err}")),
    }
}

#[cfg(windows)]
fn check_binary_in_user_path(bin: &Path) -> bool {
    let Some(dir) = bin.parent().and_then(Path::to_str) else {
        return false;
    };
    read_hkcu_user_path()
        .map(|(path_val, _)| path_contains_dir(&path_val, dir, ';'))
        .unwrap_or(false)
}

#[cfg(windows)]
fn run_path_helper(bin: &Path, action: &str) -> Result<(), String> {
    use std::os::windows::process::CommandExt;

    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    let dir = bin
        .parent()
        .and_then(Path::to_str)
        .ok_or_else(|| "invalid CLI binary parent directory".to_string())?;
    let output = std::process::Command::new(bin)
        .args(path_helper_args(action, dir))
        .creation_flags(CREATE_NO_WINDOW)
        .output()
        .map_err(|e| format!("failed to run {}: {e}", bin.display()))?;
    if output.status.success() {
        return Ok(());
    }
    let stderr = String::from_utf8_lossy(&output.stderr);
    let stdout = String::from_utf8_lossy(&output.stdout);
    let detail = if !stderr.trim().is_empty() {
        stderr.trim()
    } else if !stdout.trim().is_empty() {
        stdout.trim()
    } else {
        "no output"
    };
    Err(format!(
        "zevan {action} failed ({}): {detail}",
        output.status
    ))
}

#[cfg(windows)]
fn install_binary_to_user_path(bin: &Path) -> Result<(), String> {
    run_path_helper(bin, "__path-install")
}

#[cfg(windows)]
fn uninstall_binary_from_user_path(bin: &Path) -> Result<(), String> {
    run_path_helper(bin, "__path-uninstall")
}

#[cfg(not(windows))]
fn unix_local_bin_link() -> Result<PathBuf, String> {
    let home = std::env::var_os("HOME")
        .map(PathBuf::from)
        .ok_or_else(|| "unable to resolve HOME directory".to_string())?;
    Ok(home.join(".local").join("bin").join("zevan"))
}

#[cfg(not(windows))]
fn check_binary_in_user_path(bin: &Path) -> bool {
    let Ok(link) = unix_local_bin_link() else {
        return false;
    };
    std::fs::read_link(&link).is_ok_and(|target| target == bin)
}

#[cfg(not(windows))]
fn install_binary_to_user_path(bin: &Path) -> Result<(), String> {
    let link = unix_local_bin_link()?;
    if let Some(parent) = link.parent() {
        std::fs::create_dir_all(parent)
            .map_err(|e| format!("failed to create {}: {e}", parent.display()))?;
    }
    if link.symlink_metadata().is_ok() {
        std::fs::remove_file(&link)
            .map_err(|e| format!("failed to replace existing {}: {e}", link.display()))?;
    }
    std::os::unix::fs::symlink(bin, &link)
        .map_err(|e| format!("failed to create symlink {}: {e}", link.display()))?;
    Ok(())
}

#[cfg(not(windows))]
fn uninstall_binary_from_user_path(bin: &Path) -> Result<(), String> {
    let link = unix_local_bin_link()?;
    if std::fs::read_link(&link).is_ok_and(|target| target == bin) {
        std::fs::remove_file(&link)
            .map_err(|e| format!("failed to remove symlink {}: {e}", link.display()))?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn path_contains_and_helper_args_match_cli_contract() {
        let base = r"C:\Tools;C:\Apps\Zevan\";
        assert!(path_contains_dir(base, r"C:\Apps\Zevan", ';'));
        assert!(!path_contains_dir(base, r"C:\Other", ';'));
        assert_eq!(
            path_helper_args("__path-install", r"C:\Apps\Zevan"),
            ["__path-install", r"C:\Apps\Zevan"]
        );
        assert_eq!(
            path_helper_args("__path-uninstall", r"C:\Apps\Zevan"),
            ["__path-uninstall", r"C:\Apps\Zevan"]
        );
    }

    #[test]
    fn resolve_cli_binary_prefers_exe_dir_and_falls_back_to_resource_dir() {
        let dir = tempfile::tempdir().unwrap();
        let exe_dir = dir.path().join("bin");
        let res_dir = dir.path().join("resources");
        std::fs::create_dir_all(&exe_dir).unwrap();
        std::fs::create_dir_all(&res_dir).unwrap();

        #[cfg(windows)]
        let bin_name = "zevan.exe";
        #[cfg(not(windows))]
        let bin_name = "zevan";

        let res_bin = res_dir.join(bin_name);
        std::fs::write(&res_bin, b"res").unwrap();
        assert_eq!(
            resolve_cli_binary_from(Some(&exe_dir), Some(&res_dir)),
            Some(res_bin)
        );

        let exe_bin = exe_dir.join(bin_name);
        std::fs::write(&exe_bin, b"exe").unwrap();
        assert_eq!(
            resolve_cli_binary_from(Some(&exe_dir), Some(&res_dir)),
            Some(exe_bin)
        );
    }
}
