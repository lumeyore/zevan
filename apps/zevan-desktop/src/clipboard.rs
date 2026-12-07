//! 跨平台系统剪贴板写入辅助模块

use std::{
    io::Write,
    process::{Child, Command, ExitStatus, Stdio},
    time::{Duration, Instant},
};

#[cfg(windows)]
use std::os::windows::process::CommandExt;

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;
const CLIPBOARD_CMD_TIMEOUT: Duration = Duration::from_secs(2);
const CLIPBOARD_POLL_INTERVAL: Duration = Duration::from_millis(10);

/// 编码带 UTF-16LE BOM 的剪贴板字节流
#[cfg(any(windows, test))]
pub(crate) fn encode_windows_clipboard_bytes(text: &str) -> Vec<u8> {
    let mut bytes = Vec::with_capacity(2 + text.len() * 2);
    bytes.extend_from_slice(&[0xFF, 0xFE]);
    for unit in text.encode_utf16() {
        bytes.extend_from_slice(&unit.to_le_bytes());
    }
    bytes
}

/// 终止并回收子进程避免僵尸进程残留
fn terminate_and_reap(child: &mut Child) {
    let _ = child.kill();
    let _ = child.wait();
}

/// 在限定时间内等待子进程退出，超时后强制终止并回收
fn wait_child_with_timeout(child: &mut Child, timeout: Duration) -> Result<ExitStatus, String> {
    let deadline = Instant::now() + timeout;
    loop {
        match child.try_wait() {
            Ok(Some(status)) => return Ok(status),
            Ok(None) => {
                if Instant::now() >= deadline {
                    terminate_and_reap(child);
                    return Err("剪贴板命令执行超时".into());
                }
                std::thread::sleep(CLIPBOARD_POLL_INTERVAL);
            }
            Err(e) => {
                terminate_and_reap(child);
                return Err(format!("等待剪贴板命令退出失败：{e}"));
            }
        }
    }
}

/// 通过子进程标准输入写入原始字节并限时回收
fn pipe_bytes_to_command_with_timeout(
    mut cmd: Command,
    bytes: &[u8],
    timeout: Duration,
) -> Result<(), String> {
    cmd.stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    let mut child = cmd
        .spawn()
        .map_err(|e| format!("启动剪贴板命令失败：{e}"))?;
    if let Some(mut stdin) = child.stdin.take()
        && let Err(e) = stdin.write_all(bytes)
    {
        drop(stdin);
        terminate_and_reap(&mut child);
        return Err(format!("写入剪贴板数据失败：{e}"));
    }
    let status = wait_child_with_timeout(&mut child, timeout)?;
    if !status.success() {
        return Err(format!("剪贴板命令异常退出：{status}"));
    }
    Ok(())
}

/// 通过子进程标准输入写入原始字节至剪贴板
fn pipe_bytes_to_command(cmd: Command, bytes: &[u8]) -> Result<(), String> {
    pipe_bytes_to_command_with_timeout(cmd, bytes, CLIPBOARD_CMD_TIMEOUT)
}

#[cfg(any(target_os = "linux", test))]
const LINUX_WAYLAND_CANDIDATES: &[(&str, &[&str])] = &[
    ("wl-copy", &[]),
    ("xclip", &["-selection", "clipboard"]),
    ("xsel", &["--clipboard", "--input"]),
];

#[cfg(any(target_os = "linux", test))]
const LINUX_X11_CANDIDATES: &[(&str, &[&str])] = &[
    ("xclip", &["-selection", "clipboard"]),
    ("xsel", &["--clipboard", "--input"]),
    ("wl-copy", &[]),
];

/// 按会话环境返回 Linux 剪贴板命令候选顺序
#[cfg(any(target_os = "linux", test))]
fn linux_clipboard_candidates(
    wayland_display: Option<&str>,
) -> &'static [(&'static str, &'static [&'static str])] {
    if wayland_display.is_some_and(|v| !v.trim().is_empty()) {
        LINUX_WAYLAND_CANDIDATES
    } else {
        LINUX_X11_CANDIDATES
    }
}

/// 依次尝试候选剪贴板命令并在首个成功后返回
#[cfg(any(target_os = "linux", test))]
fn try_clipboard_commands<F>(candidates: &[(&str, &[&str])], mut runner: F) -> Result<(), String>
where
    F: FnMut(&str, &[&str]) -> Result<(), String>,
{
    let mut last_err = None;
    for &(program, args) in candidates {
        match runner(program, args) {
            Ok(()) => return Ok(()),
            Err(err) => last_err = Some(format!("{program}: {err}")),
        }
    }
    Err(last_err.unwrap_or_else(|| "未找到可用的 Linux 剪贴板工具".into()))
}

/// 复制文本至系统剪贴板
pub(crate) fn copy_to_clipboard(text: &str) -> Result<(), String> {
    #[cfg(windows)]
    {
        let mut cmd = Command::new("clip.exe");
        cmd.creation_flags(CREATE_NO_WINDOW);
        let bytes = encode_windows_clipboard_bytes(text);
        pipe_bytes_to_command(cmd, &bytes)
    }
    #[cfg(target_os = "macos")]
    {
        pipe_bytes_to_command(Command::new("pbcopy"), text.as_bytes())
    }
    #[cfg(target_os = "linux")]
    {
        let wayland = std::env::var("WAYLAND_DISPLAY").ok();
        let candidates = linux_clipboard_candidates(wayland.as_deref());
        try_clipboard_commands(candidates, |program, args| {
            let mut cmd = Command::new(program);
            cmd.args(args);
            pipe_bytes_to_command(cmd, text.as_bytes())
        })
    }
    #[cfg(not(any(windows, target_os = "macos", target_os = "linux")))]
    {
        let _ = text;
        Err("当前平台暂不支持剪贴板写入".into())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 校验 Linux 剪贴板工具选择顺序与失败回退行为
    #[test]
    fn linux_clipboard_prioritizes_wayland_and_falls_back_across_candidates() {
        let wayland_order: Vec<&str> = linux_clipboard_candidates(Some("wayland-0"))
            .iter()
            .map(|(prog, _)| *prog)
            .collect();
        assert_eq!(wayland_order, vec!["wl-copy", "xclip", "xsel"]);

        let x11_order: Vec<&str> = linux_clipboard_candidates(None)
            .iter()
            .map(|(prog, _)| *prog)
            .collect();
        assert_eq!(x11_order, vec!["xclip", "xsel", "wl-copy"]);
        assert_eq!(
            linux_clipboard_candidates(Some("   ")),
            LINUX_X11_CANDIDATES
        );

        let mut tried = Vec::new();
        let ok = try_clipboard_commands(LINUX_X11_CANDIDATES, |prog, _args| {
            tried.push(prog.to_string());
            if prog == "xsel" {
                Ok(())
            } else {
                Err("not found".into())
            }
        });
        assert!(ok.is_ok());
        assert_eq!(tried, vec!["xclip".to_string(), "xsel".to_string()]);

        let err = try_clipboard_commands(LINUX_WAYLAND_CANDIDATES, |prog, _args| {
            Err(format!("missing {prog}"))
        })
        .unwrap_err();
        assert!(err.contains("xsel"));
    }

    /// 校验剪贴板子进程超时后强制终止回收并返回超时错误
    #[test]
    fn pipe_bytes_reaps_timed_out_child_process() {
        #[cfg(windows)]
        let mut cmd = {
            let mut c = Command::new("cmd.exe");
            c.creation_flags(CREATE_NO_WINDOW)
                .args(["/C", "ping -n 6 127.0.0.1 >NUL"]);
            c
        };
        #[cfg(not(windows))]
        let mut cmd = {
            let mut c = Command::new("sleep");
            c.arg("5");
            c
        };
        cmd.stdin(Stdio::piped());
        let err = pipe_bytes_to_command_with_timeout(cmd, b"hello", Duration::from_millis(80))
            .unwrap_err();
        assert!(err.contains("超时"), "unexpected err: {err}");
    }
}
