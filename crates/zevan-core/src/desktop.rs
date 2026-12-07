//! 桌面端静默参数、托盘摘要与 Windows 自启注册

use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use crate::{
    api::dto::UpstreamStatus,
    config::TransportKind,
    error::{ZevanError, ZevanResult},
};

/// Windows 当前用户开机自启注册表路径
#[cfg(windows)]
pub(crate) const WINDOWS_RUN_SUBKEY: &str = r"Software\Microsoft\Windows\CurrentVersion\Run";

/// Zevan 在 Windows 启动项中的键名
#[cfg(windows)]
pub(crate) const WINDOWS_AUTOSTART_VALUE_NAME: &str = "Zevan";

/// 已启用上游服务的就绪统计摘要
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpstreamReadinessSummary {
    pub ready: usize,
    pub total: usize,
}

/// 系统真实的开机自启注册状态回执
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(optional_fields = nullable))]
pub(crate) struct AutostartStatus {
    pub supported: bool,
    pub enabled: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

/// 判断启动参数是否含 `--minimized`、`--silent` 或 `--background`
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

/// 判定单个已启用上游是否计入托盘就绪数
/// `running`、`ready`、`sleeping` 及 `Stdio` 的 `standby` 计入就绪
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

/// 格式化系统托盘只读状态摘要文案
/// - 存在已启用服务时展示 `服务就绪：X/Y · 端口 <port>`
/// - 未加载或无启用服务时回退为 `网关运行中 · 端口 <port>`
pub fn format_tray_status_summary(port: u16, counts: Option<UpstreamReadinessSummary>) -> String {
    match counts {
        Some(c) if c.total > 0 => {
            format!(
                "服务就绪：{}/{} · 端口 {port}",
                c.ready.min(c.total),
                c.total
            )
        }
        _ => format!("网关运行中 · 端口 {port}"),
    }
}

/// 提取启动命令中的可执行路径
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

/// 剥离扩展盘符前缀并规整路径文本
#[cfg(any(windows, test))]
fn normalize_windows_exe_path(exe_path: &Path) -> ZevanResult<String> {
    let raw = exe_path
        .to_str()
        .ok_or_else(|| ZevanError::Validation("桌面端可执行文件路径不是有效 UTF-8".into()))?
        .trim();
    if raw.is_empty() {
        return Err(ZevanError::Validation(
            "桌面端可执行文件路径不能为空".into(),
        ));
    }
    let normalized = match raw.strip_prefix(r"\\?\") {
        Some(rest) if rest.as_bytes().get(1) == Some(&b':') => rest,
        _ => raw,
    };
    if normalized.contains('"') || normalized.contains('\0') {
        return Err(ZevanError::Validation(format!(
            "桌面端可执行文件路径包含非法字符: `{normalized}`"
        )));
    }
    Ok(normalized.to_string())
}

/// 计算需自愈重写的开机自启命令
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

/// 启动时按需自愈开机自启路径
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

/// 生成 Windows 开机自启命令
#[cfg(any(windows, test))]
pub(crate) fn format_windows_autostart_command(exe_path: &Path) -> ZevanResult<String> {
    let normalized = normalize_windows_exe_path(exe_path)?;
    Ok(format!("\"{normalized}\" --minimized"))
}

/// 解析桌面端可执行文件路径
/// 优先用注入路径，CLI 仅在同目录存在 `zevan-desktop` 时启用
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

/// 读取当前系统真实的开机自启状态
pub(crate) fn query_autostart_status(configured_exe: Option<&Path>) -> AutostartStatus {
    #[cfg(windows)]
    {
        let Some(_exe) = resolve_desktop_executable(configured_exe) else {
            return AutostartStatus {
                supported: false,
                enabled: false,
                reason: Some("当前未检测到桌面端可执行程序 zevan-desktop.exe".into()),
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
                reason: Some(format!("读取注册表启动项失败: {err}")),
            },
        }
    }

    #[cfg(not(windows))]
    {
        let _ = configured_exe;
        AutostartStatus {
            supported: false,
            enabled: false,
            reason: Some("当前操作系统暂不支持开机自动启动（仅支持 Windows）".into()),
        }
    }
}

/// 切换开机自启开关并返回更新后的真实状态
pub(crate) fn set_autostart_enabled(
    configured_exe: Option<&Path>,
    enabled: bool,
) -> ZevanResult<AutostartStatus> {
    #[cfg(windows)]
    {
        let exe_path = resolve_desktop_executable(configured_exe).ok_or_else(|| {
            ZevanError::Validation("当前未检测到桌面端可执行程序 zevan-desktop.exe".into())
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
            "当前操作系统暂不支持开机自动启动（仅支持 Windows）".into(),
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
        Err(e) => return Err(ZevanError::Internal(format!("打开注册表键失败: {e}"))),
    };

    match subkey.get_value::<String, _>(value_name) {
        Ok(val) => Ok(Some(val)),
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(None),
        Err(e) => Err(ZevanError::Internal(format!("读取注册表键值失败: {e}"))),
    }
}

#[cfg(windows)]
fn write_hkcu_run_entry(subkey_path: &str, value_name: &str, command: &str) -> ZevanResult<()> {
    use winreg::{RegKey, enums::HKEY_CURRENT_USER};

    let hkcu = RegKey::predef(HKEY_CURRENT_USER);
    let (subkey, _) = hkcu
        .create_subkey(subkey_path)
        .map_err(|e| ZevanError::Internal(format!("创建或打开注册表 Run 键失败: {e}")))?;
    subkey
        .set_value(value_name, &command)
        .map_err(|e| ZevanError::Internal(format!("写入开机自启注册表项失败: {e}")))?;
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
        Err(e) => return Err(ZevanError::Internal(format!("打开注册表 Run 键失败: {e}"))),
    };

    match subkey.delete_value(value_name) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(()),
        Err(e) => Err(ZevanError::Internal(format!(
            "删除开机自启注册表项失败: {e}"
        ))),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 校验静默启动参数解析兼容 `--minimized`、`--silent` 与 `--background`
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

    /// 校验 Windows 自启命令格式化与非法引号拦截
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

    /// 校验托盘状态摘要格式化与上游就绪判定
    #[test]
    fn format_tray_status_summary_and_readiness_rules() {
        assert_eq!(
            format_tray_status_summary(18765, None),
            "网关运行中 · 端口 18765"
        );
        assert_eq!(
            format_tray_status_summary(
                18765,
                Some(UpstreamReadinessSummary { ready: 0, total: 0 })
            ),
            "网关运行中 · 端口 18765"
        );
        assert_eq!(
            format_tray_status_summary(
                18765,
                Some(UpstreamReadinessSummary { ready: 0, total: 4 })
            ),
            "服务就绪：0/4 · 端口 18765"
        );
        assert_eq!(
            format_tray_status_summary(
                18765,
                Some(UpstreamReadinessSummary { ready: 3, total: 4 })
            ),
            "服务就绪：3/4 · 端口 18765"
        );
        assert_eq!(
            format_tray_status_summary(
                19800,
                Some(UpstreamReadinessSummary { ready: 6, total: 4 })
            ),
            "服务就绪：4/4 · 端口 19800"
        );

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

    /// 在临时注册表子键校验 Windows HKCU 启动项读写删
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
        // 重复删除不存在的键值应保持幂等成功
        delete_hkcu_run_entry(&temp_subkey, WINDOWS_AUTOSTART_VALUE_NAME).unwrap();

        // 校验隔离注册表子键自愈流程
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

    /// 校验开机自启路径自愈纯逻辑
    #[test]
    fn autostart_heal_handles_match_case_move_and_foreign_exe() {
        let cur = Path::new(r"C:\Program Files\Zevan\zevan-desktop.exe");

        // 路径完全一致时跳过重写
        assert_eq!(
            compute_healed_autostart_command(
                r#""C:\Program Files\Zevan\zevan-desktop.exe" --minimized"#,
                cur
            )
            .unwrap(),
            None
        );

        // 目录大小写差异时重写并保留静默参数
        assert_eq!(
            compute_healed_autostart_command(
                r#""C:\Program Files\zevan\zevan-desktop.exe" --minimized"#,
                cur
            )
            .unwrap()
            .as_deref(),
            Some(r#""C:\Program Files\Zevan\zevan-desktop.exe" --minimized"#)
        );

        // 目录迁移差异时重写为当前路径
        assert_eq!(
            compute_healed_autostart_command(r#"D:\OldDir\zevan-desktop.exe --minimized"#, cur)
                .unwrap()
                .as_deref(),
            Some(r#""C:\Program Files\Zevan\zevan-desktop.exe" --minimized"#)
        );

        // 非本程序启动项绝不覆盖
        assert_eq!(
            compute_healed_autostart_command(r#""C:\Tools\other-app.exe" --minimized"#, cur)
                .unwrap(),
            None
        );
        assert_eq!(compute_healed_autostart_command("   ", cur).unwrap(), None);
    }
}
