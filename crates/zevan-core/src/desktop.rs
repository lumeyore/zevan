//! Desktop silent launch flags, tray readiness summary, and Windows autostart registration.

use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use crate::{
    api::dto::UpstreamStatus,
    config::TransportKind,
    error::{ZevanError, ZevanResult},
    i18n::ResolvedLanguage,
};

/// Windows current-user Run registry subkey path.
#[cfg(windows)]
pub(crate) const WINDOWS_RUN_SUBKEY: &str = r"Software\Microsoft\Windows\CurrentVersion\Run";

/// Registry value name for Zevan under Windows autostart.
#[cfg(windows)]
pub(crate) const WINDOWS_AUTOSTART_VALUE_NAME: &str = "Zevan";

/// Readiness summary counts for enabled upstream services.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpstreamReadinessSummary {
    pub ready: usize,
    pub total: usize,
}

/// Live OS autostart registration status.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(optional_fields = nullable))]
pub(crate) struct AutostartStatus {
    pub supported: bool,
    pub enabled: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

/// Returns whether launch arguments include `--minimized`, `--silent`, or `--background`.
pub fn should_start_minimized<I, S>(args: I) -> bool
where
    I: IntoIterator<Item = S>,
    S: AsRef<str>,
{
    args.into_iter().any(|arg| {
        matches!(
            arg.as_ref().trim(),
            "--minimized" | "--silent" | "--background"
        )
    })
}

/// Returns whether an enabled upstream counts as ready in the tray summary.
/// Counts `running`, `ready`, `sleeping`, and `Stdio` `standby` as ready.
pub(crate) fn is_upstream_ready_for_tray(transport: TransportKind, status: UpstreamStatus) -> bool {
    match status {
        UpstreamStatus::Running | UpstreamStatus::Ready | UpstreamStatus::Sleeping => true,
        UpstreamStatus::Standby => transport == TransportKind::Stdio,
        UpstreamStatus::Unprobed
        | UpstreamStatus::Failed
        | UpstreamStatus::Exited
        | UpstreamStatus::Disabled
        | UpstreamStatus::Starting
        | UpstreamStatus::Stopping
        | UpstreamStatus::Stopped => false,
    }
}

/// Formats the localized read-only system tray status summary for all 8 supported languages.
pub fn format_tray_status_summary(
    port: u16,
    counts: Option<UpstreamReadinessSummary>,
    lang: ResolvedLanguage,
) -> String {
    match counts {
        Some(c) if c.total > 0 => {
            let ready = c.ready.min(c.total);
            let total = c.total;
            match lang {
                ResolvedLanguage::ZhCn => format!("服务就绪：{ready}/{total} · 端口 {port}"),
                ResolvedLanguage::En => format!("Ready: {ready}/{total} · Port {port}"),
                ResolvedLanguage::ZhTw => format!("服務就緒：{ready}/{total} · 連接埠 {port}"),
                ResolvedLanguage::Ja => format!("準備完了：{ready}/{total} · ポート {port}"),
                ResolvedLanguage::Ko => format!("준비됨: {ready}/{total} · 포트 {port}"),
                ResolvedLanguage::De => format!("Bereit: {ready}/{total} · Port {port}"),
                ResolvedLanguage::Fr => format!("Prêt : {ready}/{total} · Port {port}"),
                ResolvedLanguage::Es => format!("Listo: {ready}/{total} · Puerto {port}"),
            }
        }
        _ => match lang {
            ResolvedLanguage::ZhCn => format!("网关运行中 · 端口 {port}"),
            ResolvedLanguage::En => format!("Gateway running · Port {port}"),
            ResolvedLanguage::ZhTw => format!("閘道執行中 · 連接埠 {port}"),
            ResolvedLanguage::Ja => format!("ゲートウェイ稼働中 · ポート {port}"),
            ResolvedLanguage::Ko => format!("게이트웨이 실행 중 · 포트 {port}"),
            ResolvedLanguage::De => format!("Gateway aktiv · Port {port}"),
            ResolvedLanguage::Fr => format!("Passerelle active · Port {port}"),
            ResolvedLanguage::Es => format!("Pasarela activa · Puerto {port}"),
        },
    }
}

/// Extracts the executable path from a Windows startup command string.
#[cfg(any(windows, test))]
fn extract_command_exe_path(command: &str) -> Option<&str> {
    let trimmed = command.trim();
    if trimmed.is_empty() {
        return None;
    }
    if let Some(rest) = trimmed.strip_prefix('"') {
        let end = rest.find('"')?;
        let path = rest[..end].trim();
        return (!path.is_empty()).then_some(path);
    }
    trimmed.split_whitespace().next()
}

/// Strips extended-length prefixes and normalizes a Windows executable path.
#[cfg(any(windows, test))]
fn normalize_windows_exe_path(exe_path: &Path) -> ZevanResult<String> {
    let raw = exe_path
        .to_str()
        .ok_or_else(|| ZevanError::Validation("desktop executable path is not valid UTF-8".into()))?
        .trim();
    if raw.is_empty() {
        return Err(ZevanError::Validation(
            "desktop executable path cannot be empty".into(),
        ));
    }
    let normalized = match raw.strip_prefix(r"\\?\") {
        Some(rest) if rest.as_bytes().get(1) == Some(&b':') => rest,
        _ => raw,
    };
    if normalized.contains('"') || normalized.contains('\0') {
        return Err(ZevanError::Validation(format!(
            "desktop executable path contains invalid characters: `{normalized}`"
        )));
    }
    Ok(normalized.to_string())
}

/// Computes a healed autostart command when the registered path drifted from the current executable.
#[cfg(any(windows, test))]
pub(crate) fn compute_healed_autostart_command(
    existing_command: &str,
    current_exe: &Path,
) -> ZevanResult<Option<String>> {
    let Some(existing_exe) = extract_command_exe_path(existing_command) else {
        return Ok(None);
    };
    let existing_file_name = existing_exe.rsplit(['\\', '/']).next().unwrap_or("");
    if !existing_file_name.eq_ignore_ascii_case("zevan-desktop.exe") {
        return Ok(None);
    }

    let existing_normalized = match existing_exe.strip_prefix(r"\\?\") {
        Some(rest) if rest.as_bytes().get(1) == Some(&b':') => rest,
        _ => existing_exe,
    };
    let current_normalized = normalize_windows_exe_path(current_exe)?;
    if existing_normalized == current_normalized {
        return Ok(None);
    }

    Ok(Some(format!("\"{current_normalized}\" --minimized")))
}

/// Self-heals the Windows autostart registry path on startup when needed.
pub fn heal_autostart_if_needed(current_exe: &Path) -> ZevanResult<bool> {
    #[cfg(windows)]
    {
        heal_autostart_in_subkey(
            WINDOWS_RUN_SUBKEY,
            WINDOWS_AUTOSTART_VALUE_NAME,
            current_exe,
        )
    }

    #[cfg(not(windows))]
    {
        let _ = current_exe;
        Ok(false)
    }
}

#[cfg(windows)]
fn heal_autostart_in_subkey(
    subkey_path: &str,
    value_name: &str,
    current_exe: &Path,
) -> ZevanResult<bool> {
    let Some(existing) = read_hkcu_run_entry(subkey_path, value_name)? else {
        return Ok(false);
    };
    let Some(next_cmd) = compute_healed_autostart_command(&existing, current_exe)? else {
        return Ok(false);
    };
    write_hkcu_run_entry(subkey_path, value_name, &next_cmd)?;
    Ok(true)
}

/// Formats the Windows Run registry command line for launching minimized.
#[cfg(any(windows, test))]
pub(crate) fn format_windows_autostart_command(exe_path: &Path) -> ZevanResult<String> {
    let normalized = normalize_windows_exe_path(exe_path)?;
    Ok(format!("\"{normalized}\" --minimized"))
}

/// Resolves the desktop executable path.
/// Prefers an explicit override; CLI mode uses a sibling `zevan-desktop` binary when present.
pub(crate) fn resolve_desktop_executable(configured: Option<&Path>) -> Option<PathBuf> {
    if let Some(p) = configured
        && !p.as_os_str().is_empty()
    {
        return Some(p.to_path_buf());
    }

    let cur = std::env::current_exe().ok()?;
    let is_desktop_bin = cur
        .file_stem()
        .and_then(|s| s.to_str())
        .is_some_and(|stem| stem.eq_ignore_ascii_case("zevan-desktop"));
    if is_desktop_bin {
        return Some(cur);
    }

    let sibling_name = if cfg!(windows) {
        "zevan-desktop.exe"
    } else {
        "zevan-desktop"
    };
    let sibling = cur.with_file_name(sibling_name);
    sibling.is_file().then_some(sibling)
}

/// Reads the live OS launch-at-login registration status.
pub(crate) fn query_autostart_status(configured_exe: Option<&Path>) -> AutostartStatus {
    #[cfg(windows)]
    {
        let Some(_exe) = resolve_desktop_executable(configured_exe) else {
            return AutostartStatus {
                supported: false,
                enabled: false,
                reason: Some("Desktop executable zevan-desktop.exe was not found".into()),
            };
        };

        match read_hkcu_run_entry(WINDOWS_RUN_SUBKEY, WINDOWS_AUTOSTART_VALUE_NAME) {
            Ok(Some(val)) if !val.trim().is_empty() => AutostartStatus {
                supported: true,
                enabled: true,
                reason: None,
            },
            Ok(_) => AutostartStatus {
                supported: true,
                enabled: false,
                reason: None,
            },
            Err(err) => AutostartStatus {
                supported: false,
                enabled: false,
                reason: Some(format!("Failed to read startup registry entry: {err}")),
            },
        }
    }

    #[cfg(not(windows))]
    {
        let _ = configured_exe;
        AutostartStatus {
            supported: false,
            enabled: false,
            reason: Some("Autostart on login is currently supported only on Windows".into()),
        }
    }
}

/// Toggles OS launch-at-login registration and returns the updated status.
pub(crate) fn set_autostart_enabled(
    configured_exe: Option<&Path>,
    enabled: bool,
) -> ZevanResult<AutostartStatus> {
    #[cfg(windows)]
    {
        let exe_path = resolve_desktop_executable(configured_exe).ok_or_else(|| {
            ZevanError::Validation("Desktop executable zevan-desktop.exe was not found".into())
        })?;

        if enabled {
            let cmd = format_windows_autostart_command(&exe_path)?;
            write_hkcu_run_entry(WINDOWS_RUN_SUBKEY, WINDOWS_AUTOSTART_VALUE_NAME, &cmd)?;
        } else {
            delete_hkcu_run_entry(WINDOWS_RUN_SUBKEY, WINDOWS_AUTOSTART_VALUE_NAME)?;
        }

        Ok(query_autostart_status(Some(&exe_path)))
    }

    #[cfg(not(windows))]
    {
        let _ = (configured_exe, enabled);
        Err(ZevanError::Validation(
            "Autostart on login is currently supported only on Windows".into(),
        ))
    }
}

#[cfg(windows)]
fn read_hkcu_run_entry(subkey_path: &str, value_name: &str) -> ZevanResult<Option<String>> {
    use std::io::ErrorKind;
    use winreg::{
        RegKey,
        enums::{HKEY_CURRENT_USER, KEY_READ},
    };

    let hkcu = RegKey::predef(HKEY_CURRENT_USER);
    let subkey = match hkcu.open_subkey_with_flags(subkey_path, KEY_READ) {
        Ok(k) => k,
        Err(e) if e.kind() == ErrorKind::NotFound => return Ok(None),
        Err(e) => {
            return Err(ZevanError::Internal(format!(
                "failed to open registry key: {e}"
            )));
        }
    };

    match subkey.get_value::<String, _>(value_name) {
        Ok(val) => Ok(Some(val)),
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(None),
        Err(e) => Err(ZevanError::Internal(format!(
            "failed to read registry value: {e}"
        ))),
    }
}

#[cfg(windows)]
fn write_hkcu_run_entry(subkey_path: &str, value_name: &str, command: &str) -> ZevanResult<()> {
    use winreg::{RegKey, enums::HKEY_CURRENT_USER};

    let hkcu = RegKey::predef(HKEY_CURRENT_USER);
    let (subkey, _) = hkcu.create_subkey(subkey_path).map_err(|e| {
        ZevanError::Internal(format!("failed to create or open Run registry key: {e}"))
    })?;
    subkey.set_value(value_name, &command).map_err(|e| {
        ZevanError::Internal(format!("failed to write autostart registry entry: {e}"))
    })?;
    Ok(())
}

#[cfg(windows)]
fn delete_hkcu_run_entry(subkey_path: &str, value_name: &str) -> ZevanResult<()> {
    use std::io::ErrorKind;
    use winreg::{
        RegKey,
        enums::{HKEY_CURRENT_USER, KEY_SET_VALUE},
    };

    let hkcu = RegKey::predef(HKEY_CURRENT_USER);
    let subkey = match hkcu.open_subkey_with_flags(subkey_path, KEY_SET_VALUE) {
        Ok(k) => k,
        Err(e) if e.kind() == ErrorKind::NotFound => return Ok(()),
        Err(e) => {
            return Err(ZevanError::Internal(format!(
                "failed to open Run registry key: {e}"
            )));
        }
    };

    match subkey.delete_value(value_name) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(()),
        Err(e) => Err(ZevanError::Internal(format!(
            "failed to delete autostart registry entry: {e}"
        ))),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Verifies silent launch flag parsing accepts `--minimized`, `--silent`, and `--background`.
    #[test]
    fn parse_minimized_and_silent_launch_flags() {
        assert!(!should_start_minimized(["C:\\Zevan\\zevan-desktop.exe"]));
        assert!(!should_start_minimized([
            "C:\\Program Files\\Zevan\\zevan-desktop.exe",
            "--port=18765"
        ]));
        assert!(should_start_minimized([
            "C:\\Program Files\\Zevan\\zevan-desktop.exe",
            "--minimized"
        ]));
        assert!(should_start_minimized([
            "C:\\Program Files\\Zevan\\zevan-desktop.exe",
            "--silent"
        ]));
        assert!(should_start_minimized([
            "zevan-desktop",
            "--flag",
            " --minimized "
        ]));
        assert!(should_start_minimized(["zevan-desktop", "--background"]));
    }

    /// Verifies Windows autostart command quoting and rejection of embedded quotes.
    #[test]
    fn format_windows_autostart_command_quotes_paths_with_spaces() {
        let plain = Path::new(r"C:\Zevan\zevan-desktop.exe");
        assert_eq!(
            format_windows_autostart_command(plain).unwrap(),
            r#""C:\Zevan\zevan-desktop.exe" --minimized"#
        );

        let with_spaces = Path::new(r"C:\Program Files\Zevan Gateway\zevan-desktop.exe");
        assert_eq!(
            format_windows_autostart_command(with_spaces).unwrap(),
            r#""C:\Program Files\Zevan Gateway\zevan-desktop.exe" --minimized"#
        );

        let verbatim = Path::new(r"\\?\D:\My Apps\Zevan\zevan-desktop.exe");
        assert_eq!(
            format_windows_autostart_command(verbatim).unwrap(),
            r#""D:\My Apps\Zevan\zevan-desktop.exe" --minimized"#
        );

        assert!(format_windows_autostart_command(Path::new("")).is_err());
        assert!(
            format_windows_autostart_command(Path::new(r#"C:\bad"path\zevan-desktop.exe"#))
                .is_err()
        );
    }

    #[test]
    fn format_tray_status_summary_and_readiness_rules() {
        assert_eq!(
            format_tray_status_summary(18765, None, ResolvedLanguage::ZhCn),
            "网关运行中 · 端口 18765"
        );
        assert_eq!(
            format_tray_status_summary(
                18765,
                Some(UpstreamReadinessSummary { ready: 0, total: 0 }),
                ResolvedLanguage::ZhCn
            ),
            "网关运行中 · 端口 18765"
        );
        assert_eq!(
            format_tray_status_summary(
                18765,
                Some(UpstreamReadinessSummary { ready: 0, total: 4 }),
                ResolvedLanguage::ZhCn
            ),
            "服务就绪：0/4 · 端口 18765"
        );
        assert_eq!(
            format_tray_status_summary(
                18765,
                Some(UpstreamReadinessSummary { ready: 3, total: 4 }),
                ResolvedLanguage::ZhCn
            ),
            "服务就绪：3/4 · 端口 18765"
        );
        assert_eq!(
            format_tray_status_summary(
                19800,
                Some(UpstreamReadinessSummary { ready: 6, total: 4 }),
                ResolvedLanguage::ZhCn
            ),
            "服务就绪：4/4 · 端口 19800"
        );

        let all_cases = [
            (
                ResolvedLanguage::En,
                "Ready: 2/5 · Port 18765",
                "Gateway running · Port 18765",
            ),
            (
                ResolvedLanguage::ZhCn,
                "服务就绪：2/5 · 端口 18765",
                "网关运行中 · 端口 18765",
            ),
            (
                ResolvedLanguage::ZhTw,
                "服務就緒：2/5 · 連接埠 18765",
                "閘道執行中 · 連接埠 18765",
            ),
            (
                ResolvedLanguage::Ja,
                "準備完了：2/5 · ポート 18765",
                "ゲートウェイ稼働中 · ポート 18765",
            ),
            (
                ResolvedLanguage::Ko,
                "준비됨: 2/5 · 포트 18765",
                "게이트웨이 실행 중 · 포트 18765",
            ),
            (
                ResolvedLanguage::De,
                "Bereit: 2/5 · Port 18765",
                "Gateway aktiv · Port 18765",
            ),
            (
                ResolvedLanguage::Fr,
                "Prêt : 2/5 · Port 18765",
                "Passerelle active · Port 18765",
            ),
            (
                ResolvedLanguage::Es,
                "Listo: 2/5 · Puerto 18765",
                "Pasarela activa · Puerto 18765",
            ),
        ];
        for (lang, expected_ready, expected_running) in all_cases {
            assert_eq!(
                format_tray_status_summary(
                    18765,
                    Some(UpstreamReadinessSummary { ready: 2, total: 5 }),
                    lang
                ),
                expected_ready
            );
            assert_eq!(
                format_tray_status_summary(18765, None, lang),
                expected_running
            );
        }

        assert!(is_upstream_ready_for_tray(
            TransportKind::Http,
            UpstreamStatus::Ready
        ));
        assert!(is_upstream_ready_for_tray(
            TransportKind::Stdio,
            UpstreamStatus::Running
        ));
        assert!(is_upstream_ready_for_tray(
            TransportKind::Stdio,
            UpstreamStatus::Standby
        ));
        assert!(!is_upstream_ready_for_tray(
            TransportKind::Http,
            UpstreamStatus::Standby
        ));
        assert!(!is_upstream_ready_for_tray(
            TransportKind::Sse,
            UpstreamStatus::Standby
        ));
        assert!(!is_upstream_ready_for_tray(
            TransportKind::Http,
            UpstreamStatus::Failed
        ));
        assert!(!is_upstream_ready_for_tray(
            TransportKind::Stdio,
            UpstreamStatus::Unprobed
        ));
        assert!(!is_upstream_ready_for_tray(
            TransportKind::Stdio,
            UpstreamStatus::Disabled
        ));
    }

    /// Verifies Windows HKCU Run registry read, write, delete, and heal on a temporary subkey.
    #[cfg(windows)]
    #[test]
    fn windows_hkcu_run_entry_lifecycle_in_isolated_subkey() {
        use winreg::{RegKey, enums::HKEY_CURRENT_USER};

        struct TempRegGuard(String);
        impl Drop for TempRegGuard {
            fn drop(&mut self) {
                let hkcu = RegKey::predef(HKEY_CURRENT_USER);
                let _ = hkcu.delete_subkey_all(&self.0);
            }
        }

        let temp_subkey = format!(r"Software\ZevanAutostartTest_{}", uuid::Uuid::new_v4());
        let _guard = TempRegGuard(temp_subkey.clone());

        assert_eq!(
            read_hkcu_run_entry(&temp_subkey, WINDOWS_AUTOSTART_VALUE_NAME).unwrap(),
            None
        );

        let exe = Path::new(r"C:\Program Files\Zevan\zevan-desktop.exe");
        let cmd = format_windows_autostart_command(exe).unwrap();
        write_hkcu_run_entry(&temp_subkey, WINDOWS_AUTOSTART_VALUE_NAME, &cmd).unwrap();

        assert_eq!(
            read_hkcu_run_entry(&temp_subkey, WINDOWS_AUTOSTART_VALUE_NAME)
                .unwrap()
                .as_deref(),
            Some(r#""C:\Program Files\Zevan\zevan-desktop.exe" --minimized"#)
        );

        delete_hkcu_run_entry(&temp_subkey, WINDOWS_AUTOSTART_VALUE_NAME).unwrap();
        assert_eq!(
            read_hkcu_run_entry(&temp_subkey, WINDOWS_AUTOSTART_VALUE_NAME).unwrap(),
            None
        );
        // Deleting a missing registry value remains idempotent
        delete_hkcu_run_entry(&temp_subkey, WINDOWS_AUTOSTART_VALUE_NAME).unwrap();

        // Verify self-healing on an isolated registry subkey
        let old_cmd = r#""C:\Apps\zevan\zevan-desktop.exe" --minimized"#;
        write_hkcu_run_entry(&temp_subkey, WINDOWS_AUTOSTART_VALUE_NAME, old_cmd).unwrap();
        let new_exe = Path::new(r"C:\Apps\Zevan\zevan-desktop.exe");
        assert!(
            heal_autostart_in_subkey(&temp_subkey, WINDOWS_AUTOSTART_VALUE_NAME, new_exe).unwrap()
        );
        assert_eq!(
            read_hkcu_run_entry(&temp_subkey, WINDOWS_AUTOSTART_VALUE_NAME)
                .unwrap()
                .as_deref(),
            Some(r#""C:\Apps\Zevan\zevan-desktop.exe" --minimized"#)
        );
        assert!(
            !heal_autostart_in_subkey(&temp_subkey, WINDOWS_AUTOSTART_VALUE_NAME, new_exe).unwrap()
        );
    }

    /// Verifies pure autostart path-healing logic across exact match, case diff, move, and foreign apps.
    #[test]
    fn autostart_heal_handles_match_case_move_and_foreign_exe() {
        let cur = Path::new(r"C:\Program Files\Zevan\zevan-desktop.exe");

        // Skip rewrite when executable path matches identically
        assert_eq!(
            compute_healed_autostart_command(
                r#""C:\Program Files\Zevan\zevan-desktop.exe" --minimized"#,
                cur
            )
            .unwrap(),
            None
        );

        // Rewrite on directory case mismatch while preserving silent flags
        assert_eq!(
            compute_healed_autostart_command(
                r#""C:\Program Files\zevan\zevan-desktop.exe" --minimized"#,
                cur
            )
            .unwrap()
            .as_deref(),
            Some(r#""C:\Program Files\Zevan\zevan-desktop.exe" --minimized"#)
        );

        // Rewrite to current executable path after directory relocation
        assert_eq!(
            compute_healed_autostart_command(r#"D:\OldDir\zevan-desktop.exe --minimized"#, cur)
                .unwrap()
                .as_deref(),
            Some(r#""C:\Program Files\Zevan\zevan-desktop.exe" --minimized"#)
        );

        // Never overwrite a foreign application's startup entry
        assert_eq!(
            compute_healed_autostart_command(r#""C:\Tools\other-app.exe" --minimized"#, cur)
                .unwrap(),
            None
        );
        assert_eq!(compute_healed_autostart_command("   ", cur).unwrap(), None);
    }
}
