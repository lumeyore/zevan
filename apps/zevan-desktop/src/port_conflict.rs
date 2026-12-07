//! 启动端口冲突探测、新端口校验与配置写回

use std::{
    io::Read,
    net::SocketAddr,
    path::PathBuf,
    process::{Command, Stdio},
    time::{Duration, Instant},
};

#[cfg(windows)]
use std::os::windows::process::CommandExt;

use serde::Serialize;
use zevan_core::{
    ConfigSnapshot, DataPaths, RunningGateway, ZevanError, redact_error_text, save_versioned_json,
    start_gateway,
};

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

/// 权限不足或探测失败时的降级进程展示名
pub(crate) const RESTRICTED_PROCESS_LABEL: &str = "系统或其他权限受限进程";

const PROBE_COMMAND_TIMEOUT: Duration = Duration::from_millis(1200);
#[cfg(windows)]
const WINDOWS_CIM_TIMEOUT: Duration = Duration::from_millis(3000);

/// 占用端口的进程诊断快照
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ConflictProcessInfo {
    // 占用进程 PID
    pub pid: Option<u32>,
    // 占用进程可执行文件名或降级提示
    pub process_name: String,
    // 完整启动命令行
    pub command_line: Option<String>,
    // 权限受限或未能识别进程标记
    pub restricted: bool,
}

impl ConflictProcessInfo {
    /// 构造权限受限降级进程信息
    pub(crate) fn restricted_fallback(pid: Option<u32>) -> Self {
        Self {
            pid,
            process_name: RESTRICTED_PROCESS_LABEL.into(),
            command_line: None,
            restricted: true,
        }
    }
}

/// 端口冲突诊断窗视图数据
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PortConflictInfo {
    // 监听主机地址
    pub host: String,
    // 当前冲突端口号
    pub port: u16,
    // 占用进程诊断快照
    pub process: ConflictProcessInfo,
}

/// 重试原端口的返回结果
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RetryPortResult {
    // 网关是否已成功拉起
    pub started: bool,
    // 仍冲突时的最新诊断快照
    pub info: Option<PortConflictInfo>,
    // 失败提示文案
    pub error: Option<String>,
}

/// 判断网关启动错误是否为端口已被占用
pub(crate) fn is_addr_in_use_error(err: &ZevanError) -> bool {
    matches!(
        err,
        ZevanError::Io(io_err) if io_err.kind() == std::io::ErrorKind::AddrInUse
    )
}

/// 拆分监听地址为主机文本与端口号
pub(crate) fn split_listen_host_port(listen: &str) -> (String, u16) {
    let trimmed = listen.trim();
    if let Ok(addr) = trimmed.parse::<SocketAddr>() {
        let host = match addr {
            SocketAddr::V4(v4) => v4.ip().to_string(),
            SocketAddr::V6(v6) => format!("[{}]", v6.ip()),
        };
        return (host, addr.port());
    }
    if let Some((raw_host, raw_port)) = trimmed.rsplit_once(':')
        && let Ok(port) = raw_port.trim().parse::<u16>()
    {
        let host = raw_host.trim();
        if !host.is_empty() {
            return (host.to_string(), port);
        }
    }
    ("127.0.0.1".into(), 18765)
}

/// 保留原监听主机并替换端口号
pub(crate) fn replace_listen_port(listen: &str, new_port: u16) -> Result<String, String> {
    let (host, _) = split_listen_host_port(listen);
    let candidate = format!("{host}:{new_port}");
    let parsed: SocketAddr = candidate
        .parse()
        .map_err(|e| format!("监听地址格式非法 `{candidate}`: {e}"))?;
    Ok(parsed.to_string())
}

/// 校验用户输入的新端口号
pub(crate) fn validate_new_port(raw_input: &str, conflict_port: u16) -> Result<u16, String> {
    let trimmed = raw_input.trim();
    if trimmed.is_empty() || !trimmed.bytes().all(|b| b.is_ascii_digit()) {
        return Err("请输入 1024–65535 之间的有效端口号".into());
    }
    let port: u16 = trimmed
        .parse()
        .map_err(|_| "请输入 1024–65535 之间的有效端口号".to_string())?;
    if port < 1024 {
        return Err("请输入 1024–65535 之间的有效端口号".into());
    }
    if port == conflict_port {
        return Err(format!(
            "端口 {conflict_port} 当前已被占用，请输入其他有效端口"
        ));
    }
    Ok(port)
}

/// 脱敏冲突占用进程命令行中的敏感凭据
pub(crate) fn redact_conflict_command_line(raw: Option<String>) -> Option<String> {
    raw.map(|cmd| redact_error_text(cmd.trim()))
        .filter(|cmd| !cmd.is_empty())
}

/// 格式化用于剪贴板复制的占用进程摘要
pub(crate) fn format_conflict_clipboard_text(info: &PortConflictInfo) -> String {
    let proc = &info.process;
    let head = match proc.pid {
        Some(pid) => format!("{} (PID {pid})", proc.process_name),
        None => proc.process_name.clone(),
    };
    match proc.command_line.as_deref().map(str::trim) {
        Some(cmd) if !cmd.is_empty() => format!("{head}\n{}", redact_error_text(cmd)),
        _ => head,
    }
}

/// 读取当前数据目录配置的监听主机与端口
pub(crate) fn read_configured_listen_target(data_dir: Option<PathBuf>) -> (String, u16) {
    let Ok(paths) = DataPaths::resolve(data_dir) else {
        return ("127.0.0.1".into(), 18765);
    };
    let Ok(snap) = ConfigSnapshot::load_or_init(&paths) else {
        return ("127.0.0.1".into(), 18765);
    };
    split_listen_host_port(&snap.config.data.listen)
}

/// 构建指定监听目标的冲突诊断信息
pub(crate) fn build_port_conflict_info(host: String, port: u16) -> PortConflictInfo {
    let process = detect_port_owner(port);
    PortConflictInfo {
        host,
        port,
        process,
    }
}

/// 校验新端口可用性后原子写回配置并启动网关
pub(crate) async fn apply_new_port_and_start_gateway(
    data_dir: Option<PathBuf>,
    conflict_port: u16,
    raw_port: &str,
) -> Result<RunningGateway, String> {
    let new_port = validate_new_port(raw_port, conflict_port)?;
    let paths = DataPaths::resolve(data_dir.clone()).map_err(|e| e.to_string())?;
    let snap = ConfigSnapshot::load_or_init(&paths).map_err(|e| e.to_string())?;

    let new_listen = replace_listen_port(&snap.config.data.listen, new_port)?;
    let mut updated_cfg = snap.config.data.clone();
    updated_cfg.listen = new_listen.clone();
    updated_cfg.validate().map_err(|e| e.to_string())?;

    // 写盘前预检端口可用，避免把冲突端口写入配置文件
    match tokio::net::TcpListener::bind(&new_listen).await {
        Ok(probe_listener) => drop(probe_listener),
        Err(io_err) if io_err.kind() == std::io::ErrorKind::AddrInUse => {
            return Err(format!(
                "端口 {new_port} 已被其他进程占用，请输入其他有效端口"
            ));
        }
        Err(io_err) => {
            return Err(format!("无法绑定端口 {new_port}：{io_err}"));
        }
    }

    let new_rev = save_versioned_json(
        &paths.config_file,
        &paths.backups_dir,
        "config",
        Some(&snap.config.revision),
        &updated_cfg,
    )
    .map_err(|e| format!("写入配置文件失败：{e}"))?;

    match start_gateway(data_dir).await {
        Ok(gw) => Ok(gw),
        Err(err) => {
            // 启动瞬时失败时回滚原配置监听字段
            if let Err(rollback_err) = save_versioned_json(
                &paths.config_file,
                &paths.backups_dir,
                "config",
                Some(&new_rev),
                &snap.config.data,
            ) {
                tracing::warn!(
                    "回滚端口配置失败: file={}, err={rollback_err}",
                    paths
                        .config_file
                        .file_name()
                        .and_then(|n| n.to_str())
                        .unwrap_or("config.json")
                );
            }
            if is_addr_in_use_error(&err) {
                Err(format!(
                    "端口 {new_port} 已被其他进程占用，请输入其他有效端口"
                ))
            } else {
                Err(format!("启动网关失败：{err}"))
            }
        }
    }
}

/// 探测占用指定 TCP 监听端口的本机进程
pub(crate) fn detect_port_owner(port: u16) -> ConflictProcessInfo {
    #[cfg(windows)]
    {
        detect_port_owner_windows(port)
    }
    #[cfg(unix)]
    {
        detect_port_owner_unix(port)
    }
    #[cfg(not(any(windows, unix)))]
    {
        let _ = port;
        ConflictProcessInfo::restricted_fallback(None)
    }
}

#[cfg(windows)]
fn detect_port_owner_windows(port: u16) -> ConflictProcessInfo {
    let mut netstat = Command::new("netstat");
    netstat
        .args(["-ano", "-p", "tcp"])
        .creation_flags(CREATE_NO_WINDOW);
    let Some(netstat_out) = run_command_capture(netstat, PROBE_COMMAND_TIMEOUT) else {
        return ConflictProcessInfo::restricted_fallback(None);
    };
    let Some(pid) = parse_windows_netstat_pid(&netstat_out, port) else {
        return ConflictProcessInfo::restricted_fallback(None);
    };
    if pid == 0 || pid == 4 {
        return ConflictProcessInfo::restricted_fallback(Some(pid));
    }

    let ps_script = format!(
        "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; \
         $p = Get-CimInstance Win32_Process -Filter 'ProcessId={pid}' -ErrorAction SilentlyContinue; \
         if ($p) {{ Write-Output $p.Name; Write-Output $p.CommandLine }}"
    );
    let mut cim = Command::new("powershell");
    cim.args(["-NoProfile", "-NonInteractive", "-Command", &ps_script])
        .creation_flags(CREATE_NO_WINDOW);
    let (cim_name, cim_cmd) = run_command_capture(cim, WINDOWS_CIM_TIMEOUT)
        .map(|out| parse_windows_cim_output(&out))
        .unwrap_or((None, None));

    let resolved_name = cim_name.or_else(|| {
        let mut tasklist = Command::new("tasklist");
        tasklist
            .args(["/FI", &format!("PID eq {pid}"), "/FO", "CSV", "/NH"])
            .creation_flags(CREATE_NO_WINDOW);
        run_command_capture(tasklist, PROBE_COMMAND_TIMEOUT)
            .and_then(|out| parse_windows_tasklist_csv_name(&out, pid))
    });
    let safe_cmd = redact_conflict_command_line(cim_cmd);
    match resolved_name {
        Some(process_name) => ConflictProcessInfo {
            pid: Some(pid),
            process_name,
            command_line: safe_cmd,
            restricted: false,
        },
        None => ConflictProcessInfo::restricted_fallback(Some(pid)),
    }
}

#[cfg(unix)]
fn detect_port_owner_unix(port: u16) -> ConflictProcessInfo {
    let mut lsof = Command::new("lsof");
    lsof.args(["-nP", &format!("-iTCP:{port}"), "-sTCP:LISTEN", "-Fpc"]);
    let found = run_command_capture(lsof, PROBE_COMMAND_TIMEOUT)
        .and_then(|out| parse_lsof_field_output(&out))
        .or_else(|| {
            let mut ss = Command::new("ss");
            ss.args(["-lptn", &format!("sport = :{port}")]);
            run_command_capture(ss, PROBE_COMMAND_TIMEOUT)
                .and_then(|out| parse_linux_ss_output(&out, port))
        });

    let Some((pid, initial_name)) = found else {
        return ConflictProcessInfo::restricted_fallback(None);
    };

    let proc_cmdline = read_linux_proc_cmdline(pid);
    let ps_comm = if initial_name.is_none() {
        let mut ps = Command::new("ps");
        ps.args(["-p", &pid.to_string(), "-o", "comm="]);
        run_command_capture(ps, PROBE_COMMAND_TIMEOUT)
            .and_then(|s| non_empty_single_line(&s))
            .map(|s| basename_of_command(&s).to_string())
    } else {
        None
    };
    let ps_args = if proc_cmdline.is_none() {
        let mut ps = Command::new("ps");
        ps.args(["-p", &pid.to_string(), "-o", "args="]);
        run_command_capture(ps, PROBE_COMMAND_TIMEOUT).and_then(|s| non_empty_single_line(&s))
    } else {
        None
    };

    let raw_command_line = proc_cmdline.or(ps_args);
    let process_name = initial_name.or(ps_comm).or_else(|| {
        raw_command_line
            .as_deref()
            .and_then(|cmd| cmd.split_whitespace().next())
            .map(|first| basename_of_command(first).to_string())
    });
    let command_line = redact_conflict_command_line(raw_command_line);

    match process_name {
        Some(name) if !name.is_empty() => ConflictProcessInfo {
            pid: Some(pid),
            process_name: name,
            command_line,
            restricted: false,
        },
        _ => ConflictProcessInfo::restricted_fallback(Some(pid)),
    }
}

#[cfg(unix)]
fn read_linux_proc_cmdline(pid: u32) -> Option<String> {
    let bytes = std::fs::read(format!("/proc/{pid}/cmdline")).ok()?;
    parse_proc_cmdline_bytes(&bytes)
}

/// 运行探测命令并在超时内收集标准输出
fn run_command_capture(mut cmd: Command, timeout: Duration) -> Option<String> {
    cmd.stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    let mut child = cmd.spawn().ok()?;
    let mut stdout = child.stdout.take()?;

    let reader_handle = std::thread::spawn(move || {
        let mut buf = Vec::new();
        let _ = stdout.read_to_end(&mut buf);
        buf
    });

    let deadline = Instant::now() + timeout;
    loop {
        match child.try_wait() {
            Ok(Some(_)) => break,
            Ok(None) => {
                if Instant::now() >= deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    return None;
                }
                std::thread::sleep(Duration::from_millis(15));
            }
            Err(_) => {
                let _ = child.kill();
                let _ = child.wait();
                return None;
            }
        }
    }

    let bytes = reader_handle.join().ok()?;
    Some(String::from_utf8_lossy(&bytes).into_owned())
}

/// 提取地址末尾的端口号与主机部分
fn parse_endpoint_host_and_port(endpoint: &str) -> Option<(&str, u16)> {
    let trimmed = endpoint.trim();
    let (host, raw_port) = trimmed.rsplit_once(':')?;
    let port = raw_port.parse::<u16>().ok()?;
    Some((host, port))
}

/// 判断外部地址是否为监听态零端口占位
#[cfg_attr(not(windows), allow(dead_code))]
fn is_listening_foreign_addr(foreign: &str) -> bool {
    let trimmed = foreign.trim();
    if trimmed.ends_with(":*") {
        return true;
    }
    matches!(parse_endpoint_host_and_port(trimmed), Some((_, 0)))
}

/// 从 Windows `netstat -ano -p tcp` 输出解析监听指定端口的 PID
#[cfg_attr(not(windows), allow(dead_code))]
pub(crate) fn parse_windows_netstat_pid(output: &str, target_port: u16) -> Option<u32> {
    let mut wildcard_match: Option<u32> = None;
    for line in output.lines() {
        let cols: Vec<&str> = line.split_whitespace().collect();
        if cols.len() < 4 || !cols[0].eq_ignore_ascii_case("TCP") {
            continue;
        }
        let Some((local_host, local_port)) = parse_endpoint_host_and_port(cols[1]) else {
            continue;
        };
        if local_port != target_port || !is_listening_foreign_addr(cols[2]) {
            continue;
        }
        let Some(pid) = cols.last().and_then(|s| s.parse::<u32>().ok()) else {
            continue;
        };
        if local_host == "127.0.0.1" {
            return Some(pid);
        }
        if wildcard_match.is_none() && matches!(local_host, "0.0.0.0" | "[::]" | "[::1]" | "*") {
            wildcard_match = Some(pid);
        }
    }
    wildcard_match
}

/// 从 Windows `tasklist /FO CSV /NH` 输出解析匹配 PID 的进程名
#[cfg_attr(not(windows), allow(dead_code))]
pub(crate) fn parse_windows_tasklist_csv_name(output: &str, expected_pid: u32) -> Option<String> {
    for line in output.lines() {
        let trimmed = line.trim();
        if !trimmed.starts_with('"') {
            continue;
        }
        let fields = parse_simple_csv_line(trimmed);
        if fields.len() < 2 {
            continue;
        }
        if fields[1].trim().parse::<u32>().ok() == Some(expected_pid) {
            let name = fields[0].trim();
            if !name.is_empty() {
                return Some(name.to_string());
            }
        }
    }
    None
}

#[cfg_attr(not(windows), allow(dead_code))]
fn parse_simple_csv_line(line: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut cur = String::new();
    let mut in_quotes = false;
    let mut chars = line.chars().peekable();

    while let Some(ch) = chars.next() {
        match ch {
            '"' if in_quotes && chars.peek() == Some(&'"') => {
                cur.push('"');
                let _ = chars.next();
            }
            '"' => {
                in_quotes = !in_quotes;
            }
            ',' if !in_quotes => {
                out.push(std::mem::take(&mut cur));
            }
            _ => cur.push(ch),
        }
    }
    out.push(cur);
    out
}

/// 解析 PowerShell CIM 查询输出的进程名与命令行
#[cfg_attr(not(windows), allow(dead_code))]
pub(crate) fn parse_windows_cim_output(output: &str) -> (Option<String>, Option<String>) {
    let mut lines = output.lines();
    let name = lines
        .next()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from);
    let rest = lines.collect::<Vec<_>>().join(" ");
    let cmd = Some(rest.trim())
        .filter(|s| !s.is_empty())
        .map(String::from);
    (name, cmd)
}

/// 解析 Unix `lsof -Fpc` 输出的 PID 与进程名
#[cfg_attr(windows, allow(dead_code))]
pub(crate) fn parse_lsof_field_output(output: &str) -> Option<(u32, Option<String>)> {
    let mut found_pid: Option<u32> = None;
    let mut found_name: Option<String> = None;

    for line in output.lines() {
        let trimmed = line.trim();
        if let Some(raw_pid) = trimmed.strip_prefix('p') {
            if found_pid.is_some() {
                break;
            }
            if let Ok(pid) = raw_pid.parse::<u32>() {
                found_pid = Some(pid);
            }
        } else if let Some(raw_cmd) = trimmed.strip_prefix('c')
            && found_pid.is_some()
            && found_name.is_none()
        {
            let clean = raw_cmd.replace("\\x20", " ").trim().to_string();
            if !clean.is_empty() {
                found_name = Some(clean);
            }
        }
    }

    found_pid.map(|pid| (pid, found_name))
}

/// 解析 Linux `ss -lptn` 输出中监听指定端口的 PID 与进程名
#[cfg_attr(windows, allow(dead_code))]
pub(crate) fn parse_linux_ss_output(
    output: &str,
    target_port: u16,
) -> Option<(u32, Option<String>)> {
    for line in output.lines() {
        let cols: Vec<&str> = line.split_whitespace().collect();
        if cols.len() < 4 {
            continue;
        }
        let port_matched = cols
            .iter()
            .take(5)
            .filter_map(|col| parse_endpoint_host_and_port(col))
            .any(|(_, p)| p == target_port);
        if !port_matched {
            continue;
        }
        if let Some(users_idx) = line.find("users:((") {
            let tail = &line[users_idx + "users:((".len()..];
            let proc_name = if let Some(stripped) = tail.strip_prefix('"') {
                stripped
                    .split_once('"')
                    .map(|(name, _)| name.trim().to_string())
                    .filter(|s| !s.is_empty())
            } else {
                None
            };
            if let Some(pid_pos) = tail.find("pid=") {
                let after_pid = &tail[pid_pos + 4..];
                let digits: String = after_pid.chars().take_while(char::is_ascii_digit).collect();
                if let Ok(pid) = digits.parse::<u32>() {
                    return Some((pid, proc_name));
                }
            }
        }
    }
    None
}

/// 将 `/proc/<pid>/cmdline` 零分隔字节转换为可读命令行
#[cfg_attr(windows, allow(dead_code))]
pub(crate) fn parse_proc_cmdline_bytes(bytes: &[u8]) -> Option<String> {
    if bytes.is_empty() {
        return None;
    }
    let parts: Vec<String> = bytes
        .split(|&b| b == 0)
        .filter(|seg| !seg.is_empty())
        .map(|seg| String::from_utf8_lossy(seg).into_owned())
        .collect();
    if parts.is_empty() {
        None
    } else {
        Some(parts.join(" "))
    }
}

#[cfg_attr(windows, allow(dead_code))]
fn non_empty_single_line(raw: &str) -> Option<String> {
    raw.lines()
        .map(str::trim)
        .find(|s| !s.is_empty())
        .map(String::from)
}

#[cfg_attr(windows, allow(dead_code))]
fn basename_of_command(cmd: &str) -> &str {
    cmd.rsplit(['/', '\\']).next().unwrap_or(cmd)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 校验新端口范围、非数字与冲突端口拦截
    #[test]
    fn validate_new_port_enforces_range_and_conflict_exclusion() {
        assert_eq!(validate_new_port("18790", 18765), Ok(18790));
        assert_eq!(validate_new_port(" 1024 ", 18765), Ok(1024));
        assert_eq!(validate_new_port("65535", 18765), Ok(65535));

        assert!(validate_new_port("", 18765).is_err());
        assert!(validate_new_port("1023", 18765).is_err());
        assert!(validate_new_port("0", 18765).is_err());
        assert!(validate_new_port("65536", 18765).is_err());
        assert!(validate_new_port("+18790", 18765).is_err());
        assert!(validate_new_port("1879a", 18765).is_err());

        let same_err = validate_new_port("18765", 18765).unwrap_err();
        assert!(same_err.contains("18765"));
    }

    /// 校验监听地址主机保留与端口替换
    #[test]
    fn listen_host_preservation_and_port_replacement() {
        assert_eq!(
            split_listen_host_port("127.0.0.1:18765"),
            ("127.0.0.1".to_string(), 18765)
        );
        assert_eq!(
            split_listen_host_port("[::1]:18765"),
            ("[::1]".to_string(), 18765)
        );
        assert_eq!(
            replace_listen_port("127.0.0.1:18765", 19800).unwrap(),
            "127.0.0.1:19800"
        );
        assert_eq!(
            replace_listen_port("[::1]:18765", 19800).unwrap(),
            "[::1]:19800"
        );
    }

    /// 校验 Windows netstat、tasklist 与 CIM 输出解析
    #[test]
    fn parse_windows_probe_outputs() {
        let netstat_sample = "\
Active Connections

  Proto  Local Address          Foreign Address        State           PID
  TCP    127.0.0.1:18765        127.0.0.1:54120        ESTABLISHED     9999
  TCP    0.0.0.0:18765          0.0.0.0:0              LISTENING       12000
  TCP    127.0.0.1:18765        0.0.0.0:0              LISTENING       18432
  TCP    127.0.0.1:19000        0.0.0.0:0              ABHOREN         24680
";
        // 优先命中精确回环监听行，忽略 ESTABLISHED 连接行
        assert_eq!(
            parse_windows_netstat_pid(netstat_sample, 18765),
            Some(18432)
        );
        // 本地化状态文本下仍凭零端口外部地址识别监听行
        assert_eq!(
            parse_windows_netstat_pid(netstat_sample, 19000),
            Some(24680)
        );
        assert_eq!(parse_windows_netstat_pid(netstat_sample, 29999), None);

        let wildcard_only = "  TCP    0.0.0.0:18765    0.0.0.0:0    LISTENING    12000\r\n";
        assert_eq!(parse_windows_netstat_pid(wildcard_only, 18765), Some(12000));

        let tasklist_sample = "\"node.exe\",\"18432\",\"Console\",\"1\",\"45,120 K\"\r\n";
        assert_eq!(
            parse_windows_tasklist_csv_name(tasklist_sample, 18432),
            Some("node.exe".into())
        );
        assert_eq!(parse_windows_tasklist_csv_name(tasklist_sample, 9999), None);

        let cim_sample = "node.exe\r\n\"C:\\Program Files\\nodejs\\node.exe\" D:\\srv\\mock\\server.js --port 18765\r\n";
        let (name, cmd) = parse_windows_cim_output(cim_sample);
        assert_eq!(name.as_deref(), Some("node.exe"));
        assert_eq!(
            cmd.as_deref(),
            Some("\"C:\\Program Files\\nodejs\\node.exe\" D:\\srv\\mock\\server.js --port 18765")
        );
    }

    /// 校验 Unix lsof、Linux ss 与 procfs cmdline 解析
    #[test]
    fn parse_unix_probe_outputs() {
        let lsof_sample = "p18432\ncnode\np18499\ncpython3\n";
        assert_eq!(
            parse_lsof_field_output(lsof_sample),
            Some((18432, Some("node".into())))
        );

        let ss_sample = "\
State   Recv-Q  Send-Q  Local Address:Port   Peer Address:Port  Process
LISTEN  0       511     127.0.0.1:18765      0.0.0.0:*          users:((\"node\",pid=18432,fd=19))
LISTEN  0       128     0.0.0.0:22           0.0.0.0:*
";
        assert_eq!(
            parse_linux_ss_output(ss_sample, 18765),
            Some((18432, Some("node".into())))
        );
        // 权限不足未输出 users 段时返回 None 交由上层降级展示
        assert_eq!(parse_linux_ss_output(ss_sample, 22), None);

        let cmdline_bytes =
            b"/usr/local/bin/node\x00/opt/mock-mcp/server.js\x00--port\x0018765\x00";
        assert_eq!(
            parse_proc_cmdline_bytes(cmdline_bytes).as_deref(),
            Some("/usr/local/bin/node /opt/mock-mcp/server.js --port 18765")
        );
    }

    /// 校验复制摘要与受限进程降级文本
    #[test]
    fn format_clipboard_and_restricted_fallback() {
        let restricted = PortConflictInfo {
            host: "127.0.0.1".into(),
            port: 18765,
            process: ConflictProcessInfo::restricted_fallback(None),
        };
        assert_eq!(
            format_conflict_clipboard_text(&restricted),
            RESTRICTED_PROCESS_LABEL
        );

        let normal = PortConflictInfo {
            host: "127.0.0.1".into(),
            port: 18765,
            process: ConflictProcessInfo {
                pid: Some(18432),
                process_name: "node.exe".into(),
                command_line: Some("node server.js --port 18765".into()),
                restricted: false,
            },
        };
        assert_eq!(
            format_conflict_clipboard_text(&normal),
            "node.exe (PID 18432)\nnode server.js --port 18765"
        );

        // 含命令行密钥、连接串与高特征令牌时默认脱敏，防止展示与复制泄露
        let raw_secret_cmd = "node server.js --token raw_cli_tok --dsn postgres://admin:raw_pg_pw@127.0.0.1:5432/app --header \"Authorization: Bearer sk-proj-rawsecret9988\" zv_adm_rawadmin1";
        let redacted_cmd = redact_conflict_command_line(Some(raw_secret_cmd.into())).unwrap();
        let secret_info = PortConflictInfo {
            host: "127.0.0.1".into(),
            port: 18765,
            process: ConflictProcessInfo {
                pid: Some(18432),
                process_name: "node.exe".into(),
                command_line: Some(raw_secret_cmd.into()),
                restricted: false,
            },
        };
        let copied = format_conflict_clipboard_text(&secret_info);
        for secret in [
            "raw_cli_tok",
            "raw_pg_pw",
            "sk-proj-rawsecret9988",
            "zv_adm_rawadmin1",
        ] {
            assert!(
                !redacted_cmd.contains(secret),
                "display command_line leaked `{secret}`: {redacted_cmd}"
            );
            assert!(
                !copied.contains(secret),
                "clipboard text leaked `{secret}`: {copied}"
            );
        }
        assert!(redacted_cmd.contains("<REDACTED>"));
        assert!(copied.contains("<REDACTED>"));
    }

    /// 校验端口冲突识别、占用拦截与新端口持久化拉起网关
    #[tokio::test]
    async fn apply_new_port_persists_listen_and_starts_gateway() {
        let blocker_a = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let occupied_port_a = blocker_a.local_addr().unwrap().port();
        let blocker_b = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let occupied_port_b = blocker_b.local_addr().unwrap().port();

        let free_probe = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let free_port = free_probe.local_addr().unwrap().port();
        drop(free_probe);

        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().to_path_buf();
        let paths = DataPaths::from_root(root.clone());
        let snap = ConfigSnapshot::load_or_init(&paths).unwrap();
        let mut cfg = snap.config.data.clone();
        cfg.listen = format!("127.0.0.1:{occupied_port_a}");
        save_versioned_json(
            &paths.config_file,
            &paths.backups_dir,
            "config",
            Some(&snap.config.revision),
            &cfg,
        )
        .unwrap();

        let err = match start_gateway(Some(root.clone())).await {
            Ok(gw) => {
                gw.shutdown().await;
                panic!("occupied port should fail to start");
            }
            Err(err) => err,
        };
        assert!(is_addr_in_use_error(&err));

        // 切换到另一个同样被占用的端口时报错且不污染原配置
        let second_conflict = apply_new_port_and_start_gateway(
            Some(root.clone()),
            occupied_port_a,
            &occupied_port_b.to_string(),
        )
        .await;
        assert!(second_conflict.is_err());
        let unchanged = ConfigSnapshot::load_strict(&paths).unwrap();
        assert_eq!(
            unchanged.config.data.listen,
            format!("127.0.0.1:{occupied_port_a}")
        );

        // 切换到可用新端口后原子写回配置并成功拉起网关
        let gw = apply_new_port_and_start_gateway(
            Some(root.clone()),
            occupied_port_a,
            &free_port.to_string(),
        )
        .await
        .unwrap();
        assert_eq!(gw.listen_addr.port(), free_port);

        let persisted = ConfigSnapshot::load_strict(&paths).unwrap();
        assert_eq!(
            persisted.config.data.listen,
            format!("127.0.0.1:{free_port}")
        );

        let resp = reqwest::get(format!("http://127.0.0.1:{free_port}/health"))
            .await
            .unwrap();
        assert!(resp.status().is_success());

        gw.shutdown().await;
        drop(blocker_a);
        drop(blocker_b);
    }

    /// 校验含中文路径的剪贴板摘要及端口冲突启动失败不误关已有活跃会话
    #[tokio::test]
    async fn chinese_clipboard_summary_and_port_conflict_keeps_peer_sessions_open() {
        let info = PortConflictInfo {
            host: "127.0.0.1".into(),
            port: 18765,
            process: ConflictProcessInfo {
                pid: Some(4321),
                process_name: "node.exe".into(),
                command_line: Some("node D:\\中文项目\\服务入口.js --port 18765".into()),
                restricted: false,
            },
        };
        assert_eq!(
            format_conflict_clipboard_text(&info),
            "node.exe (PID 4321)\nnode D:\\中文项目\\服务入口.js --port 18765"
        );

        let blocker = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let occupied_port = blocker.local_addr().unwrap().port();
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().to_path_buf();
        let paths = DataPaths::from_root(root.clone());
        let snap = ConfigSnapshot::load_or_init(&paths).unwrap();
        let mut cfg = snap.config.data.clone();
        cfg.listen = format!("127.0.0.1:{occupied_port}");
        save_versioned_json(
            &paths.config_file,
            &paths.backups_dir,
            "config",
            Some(&snap.config.revision),
            &cfg,
        )
        .unwrap();

        let store = zevan_core::ZevanStore::open(&paths.db_file).unwrap();
        store
            .record_session_start("peer-live-sess", "", "cursor", "cursor", "1.0")
            .unwrap();
        drop(store);

        let err = match start_gateway(Some(root)).await {
            Ok(gw) => {
                gw.shutdown().await;
                panic!("occupied port must fail");
            }
            Err(err) => err,
        };
        assert!(is_addr_in_use_error(&err));

        let verify_store = zevan_core::ZevanStore::open(&paths.db_file).unwrap();
        let sessions = verify_store.list_recent_sessions(5).unwrap();
        assert_eq!(sessions.len(), 1);
        assert_eq!(sessions[0].id, "peer-live-sess");
        assert!(sessions[0].ended_at.is_none());
        drop(verify_store);
        drop(blocker);
    }
}
