//! Hidden internal PATH registration helpers invoked by the Windows NSIS installer.

use std::path::Path;

use serde_json::json;

use crate::{
    client::{CliError, CliResult},
    cmd_mcp::format_json,
};

/// Normalizes a single Windows PATH entry for case-insensitive comparison.
#[cfg_attr(not(windows), allow(dead_code))]
pub(crate) fn normalize_path_entry(raw: &str) -> String {
    let trimmed = raw.trim().trim_matches('"');
    let without_trailing = trimmed.trim_end_matches(['\\', '/']);
    without_trailing.to_ascii_lowercase()
}

/// Returns whether `dir` is present in a `;`-delimited Windows PATH string.
#[cfg_attr(not(windows), allow(dead_code))]
pub(crate) fn path_contains_dir(path_env: &str, dir: &str) -> bool {
    let target = normalize_path_entry(dir);
    if target.is_empty() {
        return false;
    }
    path_env
        .split(';')
        .any(|entry| normalize_path_entry(entry) == target)
}

/// Appends `dir` to a `;`-delimited Windows PATH string if not already present.
#[cfg_attr(not(windows), allow(dead_code))]
pub(crate) fn append_dir_to_path(path_env: &str, dir: &str) -> String {
    if path_contains_dir(path_env, dir) {
        return path_env.to_string();
    }
    let clean_dir = clean_dir_value(dir);
    if normalize_path_entry(&clean_dir).is_empty() {
        return path_env.to_string();
    }
    let mut entries: Vec<&str> = path_env
        .split(';')
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .collect();
    entries.push(&clean_dir);
    entries.join(";")
}

#[cfg(test)]
/// Removes all occurrences matching `dir` from a `;`-delimited Windows PATH string.
#[cfg_attr(not(windows), allow(dead_code))]
pub(crate) fn remove_dir_from_path(path_env: &str, dir: &str) -> String {
    let target = normalize_path_entry(dir);
    if target.is_empty() {
        return path_env.to_string();
    }
    let entries: Vec<&str> = path_env
        .split(';')
        .map(str::trim)
        .filter(|s| !s.is_empty() && normalize_path_entry(s) != target)
        .collect();
    entries.join(";")
}

/// Returns whether the registry value should be written as `REG_EXPAND_SZ`.
#[cfg_attr(not(windows), allow(dead_code))]
pub(crate) fn should_use_expand_sz(existing_is_expand_sz: bool, value: &str) -> bool {
    existing_is_expand_sz || value.contains('%')
}

/// Encodes a string as null-terminated UTF-16LE bytes for Windows registry storage.
#[cfg_attr(not(windows), allow(dead_code))]
pub(crate) fn encode_utf16_null_terminated(value: &str) -> Vec<u8> {
    let mut wide: Vec<u16> = value.encode_utf16().collect();
    wide.push(0);
    wide.iter().flat_map(|w| w.to_le_bytes()).collect()
}

/// Trims surrounding whitespace, quotes, and non-root trailing separators from a directory string.
fn clean_dir_value(raw: &str) -> String {
    let trimmed = raw.trim().trim_matches('"');
    let bytes = trimmed.as_bytes();
    let is_drive_root = bytes.len() == 3
        && bytes[0].is_ascii_alphabetic()
        && bytes[1] == b':'
        && (bytes[2] == b'\\' || bytes[2] == b'/');
    if is_drive_root {
        return trimmed.to_string();
    }
    trimmed.trim_end_matches(['\\', '/']).to_string()
}

/// Resolves the target directory from optional CLI arguments or the current executable parent directory.
pub(crate) fn resolve_target_dir(args: &[String]) -> CliResult<String> {
    match args {
        [] => {
            let exe = std::env::current_exe().map_err(|e| {
                CliError::usage(format!("failed to resolve current executable path: {e}"))
            })?;
            let dir = exe
                .parent()
                .and_then(Path::to_str)
                .ok_or_else(|| CliError::usage("invalid executable parent directory"))?;
            let cleaned = clean_dir_value(dir);
            if cleaned.is_empty() {
                return Err(CliError::usage("resolved executable directory is empty"));
            }
            Ok(cleaned)
        }
        [raw_dir] => {
            let cleaned = clean_dir_value(raw_dir);
            if normalize_path_entry(&cleaned).is_empty() {
                return Err(CliError::usage("directory path must not be empty"));
            }
            Ok(cleaned)
        }
        _ => Err(CliError::usage("expected at most one directory argument")),
    }
}

/// Handles hidden internal `zevan __path-install [dir]`.
pub(crate) fn handle_path_install(args: &[String], json_mode: bool) -> CliResult<String> {
    let dir = resolve_target_dir(args)?;
    #[cfg(windows)]
    {
        let changed = install_dir_to_user_path(&dir).map_err(CliError::usage)?;
        if json_mode {
            return format_json(&json!({
                "ok": true,
                "action": "install",
                "dir": dir,
                "changed": changed,
            }));
        }
        if changed {
            Ok(format!("Added `{dir}` to user PATH."))
        } else {
            Ok(format!("`{dir}` is already present in user PATH."))
        }
    }
    #[cfg(not(windows))]
    {
        if json_mode {
            return format_json(&json!({
                "ok": true,
                "action": "install",
                "dir": dir,
                "changed": false,
                "unsupported": true,
            }));
        }
        Ok("Windows PATH helper is a no-op on non-Windows platforms.".to_string())
    }
}

/// Handles hidden internal `zevan __path-uninstall [dir]`.
pub(crate) fn handle_path_uninstall(args: &[String], json_mode: bool) -> CliResult<String> {
    let dir = resolve_target_dir(args)?;
    #[cfg(windows)]
    {
        let changed = uninstall_dir_from_user_path(&dir).map_err(CliError::usage)?;
        if json_mode {
            return format_json(&json!({
                "ok": true,
                "action": "uninstall",
                "dir": dir,
                "changed": changed,
            }));
        }
        if changed {
            Ok(format!("Removed `{dir}` from user PATH."))
        } else {
            Ok(format!("`{dir}` was not present in user PATH."))
        }
    }
    #[cfg(not(windows))]
    {
        if json_mode {
            return format_json(&json!({
                "ok": true,
                "action": "uninstall",
                "dir": dir,
                "changed": false,
                "unsupported": true,
            }));
        }
        Ok("Windows PATH helper is a no-op on non-Windows platforms.".to_string())
    }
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
fn write_hkcu_user_path(value: &str, use_expand_sz: bool) -> Result<(), String> {
    use winreg::{
        RegKey, RegValue,
        enums::{HKEY_CURRENT_USER, RegType},
    };

    let hkcu = RegKey::predef(HKEY_CURRENT_USER);
    let (env, _) = hkcu
        .create_subkey("Environment")
        .map_err(|e| format!("failed to open HKCU\\Environment for write: {e}"))?;
    if should_use_expand_sz(use_expand_sz, value) {
        let bytes = encode_utf16_null_terminated(value);
        let reg_val = RegValue {
            bytes: bytes.into(),
            vtype: RegType::REG_EXPAND_SZ,
        };
        env.set_raw_value("Path", &reg_val)
            .map_err(|e| format!("failed to write HKCU\\Environment\\Path: {e}"))?;
    } else {
        env.set_value("Path", &value)
            .map_err(|e| format!("failed to write HKCU\\Environment\\Path: {e}"))?;
    }
    win_env::broadcast_environment_change();
    Ok(())
}

#[cfg(any(test, windows))]
fn remove_owned_entry(current: &str, dir: &str, owned: Option<&str>) -> String {
    let Some(owned) = owned.filter(|p| normalize_path_entry(p) == normalize_path_entry(dir)) else {
        return current.to_owned();
    };
    let mut entries: Vec<_> = current.split(';').collect();
    if let Some(pos) = entries.iter().rposition(|p| *p == owned) {
        entries.remove(pos);
    }
    entries.join(";")
}

#[cfg(windows)]
const OWNER_KEY: &str = r"Software\Zevan\Installer";

#[cfg(windows)]
fn install_dir_to_user_path(dir: &str) -> Result<bool, String> {
    let (current, expand) = read_hkcu_user_path()?;
    let updated = append_dir_to_path(&current, dir);
    if updated == current {
        return Ok(false);
    }
    let (owner, _) = winreg::RegKey::predef(winreg::enums::HKEY_CURRENT_USER)
        .create_subkey(OWNER_KEY)
        .map_err(|e| e.to_string())?;
    write_hkcu_user_path(&updated, expand)?;
    owner
        .set_value("AddedPath", &clean_dir_value(dir))
        .map_err(|e| e.to_string())?;
    Ok(true)
}

#[cfg(windows)]
fn uninstall_dir_from_user_path(dir: &str) -> Result<bool, String> {
    let (current, expand) = read_hkcu_user_path()?;
    use winreg::{
        RegKey,
        enums::{HKEY_CURRENT_USER, KEY_READ, KEY_WRITE},
    };
    let owner = match RegKey::predef(HKEY_CURRENT_USER)
        .open_subkey_with_flags(OWNER_KEY, KEY_READ | KEY_WRITE)
    {
        Ok(key) => key,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(false),
        Err(e) => return Err(e.to_string()),
    };
    let owned: String = match owner.get_value("AddedPath") {
        Ok(s) => s,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(false),
        Err(e) => return Err(e.to_string()),
    };
    if normalize_path_entry(&owned) != normalize_path_entry(dir) {
        return Ok(false);
    }
    let updated = remove_owned_entry(&current, dir, Some(&owned));
    if updated != current {
        write_hkcu_user_path(&updated, expand)?;
    }
    owner.delete_value("AddedPath").map_err(|e| e.to_string())?;
    Ok(updated != current)
}

#[cfg(windows)]
#[expect(
    unsafe_code,
    reason = "SendMessageTimeoutW broadcasts WM_SETTINGCHANGE for user PATH updates"
)]
mod win_env {
    use windows::{
        Win32::{
            Foundation::{LPARAM, WPARAM},
            UI::WindowsAndMessaging::{
                HWND_BROADCAST, SMTO_ABORTIFHUNG, SendMessageTimeoutW, WM_SETTINGCHANGE,
            },
        },
        core::w,
    };

    /// Broadcasts `WM_SETTINGCHANGE` for `"Environment"` so new shells pick up user PATH edits.
    pub(super) fn broadcast_environment_change() {
        let mut result: usize = 0;
        let param = w!("Environment");
        // SAFETY: `HWND_BROADCAST` with static wide string `"Environment"` and valid output pointer
        let _ = unsafe {
            SendMessageTimeoutW(
                HWND_BROADCAST,
                WM_SETTINGCHANGE,
                WPARAM(0),
                LPARAM(param.as_ptr() as isize),
                SMTO_ABORTIFHUNG,
                2000,
                Some(&mut result),
            )
        };
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn uninstall_preserves_preexisting_and_duplicate_entries() {
        let path = r"C:\A;C:\Z;C:\Z";
        assert_eq!(remove_owned_entry(path, r"C:\Z", None), path);
        assert_eq!(remove_owned_entry(path, r"C:\Z", Some(r"C:\B")), path);
        assert_eq!(
            remove_owned_entry(path, r"C:\Z", Some(r"C:\Z")),
            r"C:\A;C:\Z"
        );
    }

    #[test]
    fn normalize_and_match_handles_quotes_slashes_and_case() {
        assert_eq!(
            normalize_path_entry(r#"  "C:\Apps\Zevan\"  "#),
            r"c:\apps\zevan"
        );
        assert_eq!(normalize_path_entry("C:/Apps/Zevan///"), "c:/apps/zevan");

        let path_env = r#"C:\Tools;"C:\Apps\Zevan\";%LOCALAPPDATA%\Programs"#;
        assert!(path_contains_dir(path_env, r"c:\apps\zevan"));
        assert!(path_contains_dir(path_env, r"C:\Apps\Zevan\"));
        assert!(!path_contains_dir(path_env, r"C:\Other"));
        assert!(!path_contains_dir(path_env, "   "));
    }

    #[test]
    fn append_is_idempotent_and_remove_strips_all_matches() {
        let base = r"C:\Tools;C:\Apps\Zevan\";
        assert_eq!(append_dir_to_path(base, r"c:\apps\zevan"), base);

        let appended = append_dir_to_path(r"C:\Tools", r"C:\Apps\Zevan\");
        assert_eq!(appended, r"C:\Tools;C:\Apps\Zevan");

        let duplicated = r#"C:\Tools;C:\Apps\Zevan;"c:\apps\zevan\";C:\Bin"#;
        let removed = remove_dir_from_path(duplicated, r"C:\APPS\ZEVAN");
        assert_eq!(removed, r"C:\Tools;C:\Bin");
    }

    #[test]
    fn long_path_over_2048_chars_round_trips_without_truncation() {
        let existing_entries: Vec<String> = (0..80)
            .map(|idx| format!(r"C:\ProgramFiles\LongToolchainDirectory_{idx:03}\bin"))
            .collect();
        let long_base = existing_entries.join(";");
        assert!(
            long_base.len() > 2048,
            "fixture PATH should exceed 2048 chars (got {})",
            long_base.len()
        );

        let zevan_dir = r"C:\Apps\Zevan";
        let installed = append_dir_to_path(&long_base, zevan_dir);
        assert!(installed.len() > long_base.len());
        assert!(path_contains_dir(&installed, zevan_dir));
        assert!(path_contains_dir(&installed, &existing_entries[0]));
        assert!(path_contains_dir(&installed, &existing_entries[79]));

        // Re-installing must be idempotent without truncation
        assert_eq!(append_dir_to_path(&installed, r"c:\apps\zevan\"), installed);

        // Uninstalling must restore the exact >2048-char PATH intact
        let uninstalled = remove_dir_from_path(&installed, zevan_dir);
        assert_eq!(uninstalled, long_base);
        assert!(!path_contains_dir(&uninstalled, zevan_dir));
    }

    #[test]
    fn utf16_encoding_and_expand_sz_detection_preserve_long_paths() {
        assert!(should_use_expand_sz(true, r"C:\Tools"));
        assert!(should_use_expand_sz(false, r"%USERPROFILE%\bin;C:\Tools"));
        assert!(!should_use_expand_sz(false, r"C:\Tools;C:\Apps\Zevan"));

        let long_expand = (0..70)
            .map(|idx| format!(r"%LOCALAPPDATA%\Programs\Tool_{idx:03}\bin"))
            .collect::<Vec<_>>()
            .join(";");
        assert!(long_expand.len() > 2048);

        let bytes = encode_utf16_null_terminated(&long_expand);
        assert_eq!(bytes.len() % 2, 0);
        let (pairs, remainder) = bytes.as_chunks::<2>();
        assert!(remainder.is_empty());
        let units: Vec<u16> = pairs
            .iter()
            .map(|&chunk| u16::from_le_bytes(chunk))
            .collect();
        assert_eq!(units.last(), Some(&0));
        let decoded = String::from_utf16(&units[..units.len() - 1]).unwrap();
        assert_eq!(decoded, long_expand);
    }

    #[test]
    fn resolve_target_dir_validates_and_normalizes_args() {
        let default_dir = resolve_target_dir(&[]).unwrap();
        assert!(!default_dir.is_empty());

        let explicit = resolve_target_dir(&[r#" "C:\Apps\Zevan\" "#.to_string()]).unwrap();
        assert_eq!(explicit, r"C:\Apps\Zevan");

        assert!(resolve_target_dir(&["   ".to_string()]).is_err());
        assert!(resolve_target_dir(&["a".to_string(), "b".to_string()]).is_err());
    }
}
