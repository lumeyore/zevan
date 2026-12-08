//! Cross-platform system clipboard write helpers.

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

/// Encodes text as a UTF-16LE byte stream with BOM for Windows clipboard.
#[cfg(any(windows, test))]
pub(crate) fn encode_windows_clipboard_bytes(text: &str) -> Vec<u8> {
    let mut bytes = Vec::with_capacity(2 + text.len() * 2);
    bytes.extend_from_slice(&[0xFF, 0xFE]);
    for unit in text.encode_utf16() {
        bytes.extend_from_slice(&unit.to_le_bytes());
    }
    bytes
}

/// Kills and reaps a child process to avoid leaving zombies.
fn terminate_and_reap(child: &mut Child) {
    let _ = child.kill();
    let _ = child.wait();
}

/// Waits for a child process within a timeout, killing and reaping it if exceeded.
fn wait_child_with_timeout(child: &mut Child, timeout: Duration) -> Result<ExitStatus, String> {
    let deadline = Instant::now() + timeout;
    loop {
        match child.try_wait() {
            Ok(Some(status)) => return Ok(status),
            Ok(None) => {
                if Instant::now() >= deadline {
                    terminate_and_reap(child);
                    return Err("clipboard command timed out".into());
                }
                std::thread::sleep(CLIPBOARD_POLL_INTERVAL);
            }
            Err(e) => {
                terminate_and_reap(child);
                return Err(format!("failed to wait for clipboard command: {e}"));
            }
        }
    }
}

/// Writes raw bytes to a child process stdin and reaps it within a timeout.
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
        .map_err(|e| format!("failed to start clipboard command: {e}"))?;
    if let Some(mut stdin) = child.stdin.take()
        && let Err(e) = stdin.write_all(bytes)
    {
        drop(stdin);
        terminate_and_reap(&mut child);
        return Err(format!("failed to write clipboard input: {e}"));
    }
    let status = wait_child_with_timeout(&mut child, timeout)?;
    if !status.success() {
        return Err(format!("clipboard command exited with error: {status}"));
    }
    Ok(())
}

/// Writes raw bytes to the clipboard through a child process stdin.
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

/// Returns the Linux clipboard command candidate order for the active display session.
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

/// Tries candidate clipboard commands in order and returns on the first success.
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
    Err(last_err.unwrap_or_else(|| "no available Linux clipboard utility found".into()))
}

/// Copies text to the system clipboard.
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
        Err("clipboard writing is not supported on this platform".into())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Verifies Linux clipboard tool priority order and fallback on failure.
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

    /// Verifies timed-out clipboard child processes are reaped and return a timeout error.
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
        assert!(err.contains("timed out"), "unexpected err: {err}");
    }
}
