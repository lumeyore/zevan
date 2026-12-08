//! Non-blocking disk logging, 4 MiB rotation, and UTF-8 aligned tail reading for upstream stderr.

use std::{
    collections::{HashMap, VecDeque},
    fs::{self, OpenOptions},
    io::{Read, Seek, SeekFrom, Write},
    path::{Path, PathBuf},
    sync::{Arc, OnceLock, Weak},
};

use chrono::Utc;
use parking_lot::Mutex;
use tokio::{io::BufReader, process::ChildStderr, sync::mpsc};

use crate::{
    config::DataPaths,
    managed::{LogStreamKind, MAX_LOG_LINE_BYTES, ServiceLogStore, read_bounded_line},
    redact::redact_error_text,
};

const MAX_STDERR_TAIL_LINES: usize = 300;
const STDERR_WRITER_QUEUE_CAPACITY: usize = 256;
/// Maximum file size in bytes for a single upstream stderr log file (4 MiB).
pub(crate) const MAX_UPSTREAM_LOG_BYTES: u64 = 4 * 1024 * 1024;
/// Fixed tail-read window size in bytes for upstream log files (64 KiB).
pub(crate) const LOG_TAIL_WINDOW_BYTES: u64 = 64 * 1024;

/// Shared file handle and written byte count for a single upstream log path.
#[derive(Default)]
struct UpstreamLogState {
    file: Option<fs::File>,
    current_size: u64,
}

type UpstreamLogKey = (String, String, PathBuf);

static UPSTREAM_LOG_REGISTRY: OnceLock<
    Mutex<HashMap<UpstreamLogKey, Weak<Mutex<UpstreamLogState>>>>,
> = OnceLock::new();

/// Returns the process-wide mutex guarding writes to `(scope, name, log_path)`.
fn acquire_upstream_log_state(
    scope: &str,
    name: &str,
    log_path: &Path,
) -> Arc<Mutex<UpstreamLogState>> {
    let registry = UPSTREAM_LOG_REGISTRY.get_or_init(|| Mutex::new(HashMap::new()));
    let mut map = registry.lock();
    map.retain(|_, weak| weak.strong_count() > 0);
    let key = (scope.to_string(), name.to_string(), log_path.to_path_buf());
    if let Some(existing) = map.get(&key).and_then(Weak::upgrade) {
        return existing;
    }
    let state = Arc::new(Mutex::new(UpstreamLogState::default()));
    map.insert(key, Arc::downgrade(&state));
    state
}

/// Truncates the active disk log and rotated backup file for an upstream under lock.
pub(crate) fn truncate_upstream_log(
    paths: &DataPaths,
    scope: &str,
    upstream: &str,
) -> std::io::Result<()> {
    let log_path = paths.upstream_log_file(scope, upstream);
    let rotated_path = rotated_upstream_log_path(&log_path);
    let log_state = acquire_upstream_log_state(scope, upstream, &log_path);
    let mut state = log_state.lock();
    if let Some(ref mut f) = state.file {
        let _ = f.flush();
        f.set_len(0)?;
        f.seek(SeekFrom::Start(0))?;
    } else if log_path.exists() {
        let f = OpenOptions::new()
            .write(true)
            .truncate(true)
            .open(&log_path)?;
        drop(f);
    }
    state.current_size = 0;
    if let Err(err) = fs::remove_file(&rotated_path)
        && err.kind() != std::io::ErrorKind::NotFound
    {
        return Err(err);
    }
    Ok(())
}

/// Returns the path of the single rotated backup log file (`.log.1`).
fn rotated_upstream_log_path(log_path: &Path) -> PathBuf {
    let mut os = log_path.as_os_str().to_os_string();
    os.push(".1");
    PathBuf::from(os)
}

/// Appends a redacted log line and rotates to a single backup file upon reaching the size cap.
fn append_stderr_log_line(
    log_state: &Mutex<UpstreamLogState>,
    log_path: &Path,
    max_bytes: u64,
    formatted_line: &str,
) {
    let mut state = log_state.lock();
    if state.file.is_none() {
        if let Some(parent) = log_path.parent() {
            let _ = fs::create_dir_all(parent);
        }
        state.file = OpenOptions::new()
            .create(true)
            .write(true)
            .truncate(false)
            .open(log_path)
            .ok();
        state.current_size = state
            .file
            .as_ref()
            .and_then(|f| f.metadata().ok())
            .map(|m| m.len())
            .unwrap_or(0);
    }
    let line_bytes = formatted_line.as_bytes();
    let line_len = line_bytes.len() as u64;
    if state.current_size >= max_bytes
        || (state.current_size > 0 && state.current_size.saturating_add(line_len) > max_bytes)
    {
        if let Some(mut f) = state.file.take() {
            let _ = f.flush();
        }
        let rotated_path = rotated_upstream_log_path(log_path);
        if let Err(err) = fs::remove_file(&rotated_path)
            && err.kind() != std::io::ErrorKind::NotFound
        {
            tracing::warn!(
                "failed to remove old rotated upstream log: file={}, err={err}",
                rotated_path
                    .file_name()
                    .and_then(|n| n.to_str())
                    .unwrap_or("<unknown>")
            );
        }
        match fs::rename(log_path, &rotated_path) {
            Ok(()) => {
                state.file = OpenOptions::new()
                    .create(true)
                    .write(true)
                    .truncate(false)
                    .open(log_path)
                    .ok();
            }
            Err(err) => {
                tracing::warn!(
                    "failed to rotate upstream log; falling back to truncating file: file={}, err={err}",
                    log_path
                        .file_name()
                        .and_then(|n| n.to_str())
                        .unwrap_or("<unknown>")
                );
                state.file = OpenOptions::new()
                    .create(true)
                    .write(true)
                    .truncate(true)
                    .open(log_path)
                    .ok();
            }
        }
        state.current_size = state
            .file
            .as_ref()
            .and_then(|f| f.metadata().ok())
            .map(|m| m.len())
            .unwrap_or(0);
    }
    if let Some(f) = state.file.as_mut()
        && f.seek(SeekFrom::End(0)).is_ok()
        && f.write_all(line_bytes).is_ok()
    {
        state.current_size = state.current_size.saturating_add(line_len);
    }
}

/// Pushes a single line into the in-memory stderr tail ring buffer.
fn push_stderr_tail(tail: &Mutex<VecDeque<String>>, line: String) {
    let mut buf = tail.lock();
    if buf.len() >= MAX_STDERR_TAIL_LINES {
        buf.pop_front();
    }
    buf.push_back(line);
}

/// Collects child stderr and writes redacted lines to the tail buffer and rotating disk log.
#[cfg(test)]
fn spawn_stderr_collector(
    stderr: ChildStderr,
    tail: Arc<Mutex<VecDeque<String>>>,
    log_path: PathBuf,
) {
    spawn_stderr_collector_with_ring(stderr, tail, log_path, None);
}

/// Collects child stderr through a blocking writer thread into the rotating log, ring store, and tail buffer.
pub(crate) fn spawn_stderr_collector_with_ring(
    stderr: ChildStderr,
    tail: Arc<Mutex<VecDeque<String>>>,
    log_path: PathBuf,
    ring_log_target: Option<(Arc<ServiceLogStore>, String, String)>,
) {
    let (scope_key, name_key) = ring_log_target
        .as_ref()
        .map(|(_, s, n)| (s.as_str(), n.as_str()))
        .unwrap_or(("global", ""));
    let log_state = acquire_upstream_log_state(scope_key, name_key, &log_path);
    let (writer_tx, mut writer_rx) =
        mpsc::channel::<(String, String)>(STDERR_WRITER_QUEUE_CAPACITY);
    let writer_tail = tail.clone();
    tokio::task::spawn_blocking(move || {
        while let Some((safe_line, formatted)) = writer_rx.blocking_recv() {
            append_stderr_log_line(&log_state, &log_path, MAX_UPSTREAM_LOG_BYTES, &formatted);
            push_stderr_tail(&writer_tail, safe_line);
        }
    });

    tokio::spawn(async move {
        let mut reader = BufReader::new(stderr);
        let mut raw_line = Vec::new();
        loop {
            match read_bounded_line(&mut reader, &mut raw_line, MAX_LOG_LINE_BYTES).await {
                Ok(None) | Err(_) => break,
                Ok(Some(truncated)) => {
                    let mut line = String::from_utf8_lossy(&raw_line).into_owned();
                    if truncated {
                        line.push_str(" [truncated]");
                    }
                    let safe_line = redact_error_text(&line);
                    if let Some((ref ring, ref scope, ref name)) = ring_log_target {
                        ring.push_redacted(scope, name, LogStreamKind::Stderr, &safe_line);
                    }
                    let ts = Utc::now().format("%Y-%m-%d %H:%M:%S");
                    let formatted = format!("[{ts}] {safe_line}\n");
                    if let Err(mpsc::error::TrySendError::Full((dropped_line, _))) =
                        writer_tx.try_send((safe_line, formatted))
                    {
                        push_stderr_tail(&tail, dropped_line);
                    }
                }
            }
        }
    });
}

/// Returns a cloned snapshot of the in-memory stderr tail buffer.
pub(crate) fn snapshot_tail(tail: &Arc<Mutex<VecDeque<String>>>) -> Vec<String> {
    tail.lock().iter().cloned().collect()
}

/// Aligns a byte slice to UTF-8 character boundaries, skipping truncated continuation bytes.
fn decode_utf8_aligned(bytes: &[u8], skip_leading_continuations: bool) -> String {
    let mut slice = bytes;
    if skip_leading_continuations {
        let skip = slice
            .iter()
            .take_while(|&&b| (b & 0b1100_0000) == 0b1000_0000)
            .count();
        slice = &slice[skip..];
    }
    if let Ok(valid) = std::str::from_utf8(slice) {
        return valid.to_string();
    }
    let mut out = String::with_capacity(slice.len());
    let mut rest = slice;
    while !rest.is_empty() {
        match std::str::from_utf8(rest) {
            Ok(valid) => {
                out.push_str(valid);
                break;
            }
            Err(err) => {
                let valid_up_to = err.valid_up_to();
                if valid_up_to > 0
                    && let Ok(valid_prefix) = std::str::from_utf8(&rest[..valid_up_to])
                {
                    out.push_str(valid_prefix);
                }
                match err.error_len() {
                    Some(bad_len) => {
                        rest = &rest[valid_up_to + bad_len..];
                    }
                    None => break,
                }
            }
        }
    }
    out
}

/// Reads trailing lines from a log file using a fixed tail byte window.
fn read_file_tail_lines(path: &Path, max_lines: usize, window_bytes: u64) -> Vec<String> {
    if max_lines == 0 || window_bytes == 0 {
        return Vec::new();
    }
    let Ok(mut file) = fs::File::open(path) else {
        return Vec::new();
    };
    let Ok(meta) = file.metadata() else {
        return Vec::new();
    };
    let file_len = meta.len();
    if file_len == 0 {
        return Vec::new();
    }
    let truncated_head = if file_len > window_bytes {
        let offset = -(window_bytes as i64);
        if file.seek(SeekFrom::End(offset)).is_err() {
            return Vec::new();
        }
        true
    } else {
        false
    };
    let mut buf = Vec::with_capacity(file_len.min(window_bytes) as usize);
    if file.read_to_end(&mut buf).is_err() {
        return Vec::new();
    }
    let content = decode_utf8_aligned(&buf, truncated_head);
    let slice = if truncated_head {
        content.split_once('\n').map_or("", |(_, rest)| rest)
    } else {
        content.as_str()
    };
    let all: Vec<&str> = slice.lines().collect();
    let start = all.len().saturating_sub(max_lines);
    all[start..].iter().map(|s| (*s).to_string()).collect()
}

/// Reads the last `N` lines of the scoped upstream stderr log file.
pub(crate) fn read_upstream_log_tail(
    paths: &DataPaths,
    scope: &str,
    upstream: &str,
    max_lines: usize,
) -> Vec<String> {
    if max_lines == 0 {
        return Vec::new();
    }
    let log_path = paths.upstream_log_file(scope, upstream);
    let mut current_lines = read_file_tail_lines(&log_path, max_lines, LOG_TAIL_WINDOW_BYTES);
    if current_lines.len() < max_lines {
        let rotated_path = rotated_upstream_log_path(&log_path);
        if rotated_path.exists() {
            let need = max_lines - current_lines.len();
            let mut older = read_file_tail_lines(&rotated_path, need, LOG_TAIL_WINDOW_BYTES);
            older.append(&mut current_lines);
            return older;
        }
    }
    current_lines
}

#[cfg(test)]
mod tests {
    use std::{
        process::Stdio,
        time::{Duration, Instant},
    };

    use super::*;

    /// Verifies child stderr collector redacts secrets before writing to disk and memory tail.
    #[tokio::test]
    async fn stderr_collector_redacts_secrets_before_writing_disk_and_tail() {
        let dir = tempfile::tempdir().unwrap();
        let paths = DataPaths::from_root(dir.path().to_path_buf());
        paths.ensure_dirs().expect("ensure dirs");

        let log_path = paths.upstream_log_file("global", "sec-cli");
        let stderr_tail = Arc::new(Mutex::new(VecDeque::new()));
        let mut child = tokio::process::Command::new("node")
            .arg("-e")
            .arg(
                "console.error('Authorization: Bearer sk-test-stderr-key-9988');\n\
                 console.error('connecting to postgres://app:test-stderr-pgpw@127.0.0.1:5432/db');\n\
                 console.error('normal ready message');",
            )
            .stderr(Stdio::piped())
            .spawn()
            .expect("spawn node");
        let stderr = child.stderr.take().expect("stderr pipe");
        spawn_stderr_collector(stderr, stderr_tail.clone(), log_path.clone());
        let _ = child.wait().await;

        let deadline = Instant::now() + Duration::from_secs(3);
        while snapshot_tail(&stderr_tail).len() < 3 && Instant::now() < deadline {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }

        let disk = fs::read_to_string(&log_path).expect("read log file");
        let mem = snapshot_tail(&stderr_tail).join("\n");
        assert!(disk.contains("<REDACTED>"));
        assert!(mem.contains("<REDACTED>"));
        assert!(disk.contains("normal ready message"));
        for secret in ["sk-test-stderr-key-9988", "test-stderr-pgpw"] {
            assert!(!disk.contains(secret), "disk leaked `{secret}`: {disk}");
            assert!(!mem.contains(secret), "tail leaked `{secret}`: {mem}");
        }
    }

    /// Verifies upstream log files rotate to `.log.1` at 4 MiB and keep at most one backup.
    #[test]
    fn stderr_log_rotates_at_4mib_and_keeps_single_backup() {
        let dir = tempfile::tempdir().unwrap();
        let paths = DataPaths::from_root(dir.path().to_path_buf());
        paths.ensure_dirs().expect("ensure dirs");

        let log_path = paths.upstream_log_file("global", "rot-cli");
        let rotated_path = rotated_upstream_log_path(&log_path);
        let second_rotated = PathBuf::from(format!("{}.2", log_path.to_string_lossy()));

        let log_state = acquire_upstream_log_state("global", "rot-cli", &log_path);

        let chunk = format!("[2026-01-01 00:00:00] batch-1-{}\n", "a".repeat(4000));
        let lines_for_4mib = (MAX_UPSTREAM_LOG_BYTES as usize / chunk.len()) + 2;
        for _ in 0..lines_for_4mib {
            append_stderr_log_line(&log_state, &log_path, MAX_UPSTREAM_LOG_BYTES, &chunk);
        }
        drop(log_state);

        assert!(
            rotated_path.exists(),
            "expected .log.1 after crossing 4 MiB"
        );
        let active_len = fs::metadata(&log_path).unwrap().len();
        assert!(active_len <= MAX_UPSTREAM_LOG_BYTES);

        let stitched = read_upstream_log_tail(&paths, "global", "rot-cli", 5);
        assert_eq!(stitched.len(), 5);

        let log_state2 = acquire_upstream_log_state("global", "rot-cli", &log_path);
        let chunk2 = format!("[2026-01-01 00:01:00] batch-2-{}\n", "b".repeat(4000));
        for _ in 0..lines_for_4mib {
            append_stderr_log_line(&log_state2, &log_path, MAX_UPSTREAM_LOG_BYTES, &chunk2);
        }
        drop(log_state2);

        assert!(rotated_path.exists());
        assert!(!second_rotated.exists());
        let rotated_tail = read_file_tail_lines(&rotated_path, 3, LOG_TAIL_WINDOW_BYTES);
        assert!(rotated_tail.iter().all(|l| l.contains("batch-2-")));
    }

    /// Verifies 64 KiB tail window reads large files while aligning multi-byte UTF-8 boundaries safely.
    #[test]
    fn read_upstream_log_tail_uses_fixed_window_and_aligns_multibyte_utf8() {
        let sample = "中文🚀é尾行\n第二行正常".as_bytes();
        for offset in 0..sample.len() {
            let decoded = decode_utf8_aligned(&sample[offset..], offset > 0);
            assert!(
                !decoded.contains('\u{FFFD}'),
                "offset {offset} produced replacement char: {decoded}"
            );
        }
        let incomplete_tail = [b'o', b'k', 0xE4, 0xB8];
        assert_eq!(decode_utf8_aligned(&incomplete_tail, false), "ok");

        let dir = tempfile::tempdir().unwrap();
        let paths = DataPaths::from_root(dir.path().to_path_buf());
        paths.ensure_dirs().expect("ensure dirs");
        let log_path = paths.upstream_log_file("global", "big-utf8");

        let mut content = String::with_capacity(200 * 1024);
        for idx in 0..1600usize {
            content.push_str(&format!(
                "[2026-01-01 12:00:00] 行号={idx:04} 多字节载荷=数据库🚀连接正常中文校验段落\n"
            ));
        }
        assert!(content.len() as u64 > LOG_TAIL_WINDOW_BYTES * 2);
        fs::write(&log_path, content.as_bytes()).unwrap();

        let tail = read_upstream_log_tail(&paths, "global", "big-utf8", 10);
        assert_eq!(tail.len(), 10);
        assert!(tail[0].contains("行号=1590"));
        assert!(tail[9].contains("行号=1599"));
        assert!(tail.iter().all(|l| !l.contains('\u{FFFD}')));

        let full_window = read_file_tail_lines(&log_path, 5000, LOG_TAIL_WINDOW_BYTES);
        assert!(!full_window.is_empty());
        assert!(
            full_window[0].starts_with("[2026-01-01 12:00:00] 行号="),
            "truncated head leaked partial line: {}",
            full_window[0]
        );
    }

    /// Verifies concurrent writers handle log rotation and truncate cleanly when rename fails.
    #[test]
    fn stderr_log_concurrent_writers_and_rename_failure_truncate_fallback() {
        let dir = tempfile::tempdir().unwrap();
        let paths = DataPaths::from_root(dir.path().to_path_buf());
        paths.ensure_dirs().expect("ensure dirs");

        let log_path = paths.upstream_log_file("global", "conc-cli");
        let max_bytes = 2048u64;
        let handles: Vec<_> = (0..4)
            .map(|worker| {
                let p = log_path.clone();
                std::thread::spawn(move || {
                    let state = acquire_upstream_log_state("global", "conc-cli", &p);
                    for seq in 0..40 {
                        let line = format!("[w{worker}] seq={seq:02} {}\n", "x".repeat(48));
                        append_stderr_log_line(&state, &p, max_bytes, &line);
                    }
                })
            })
            .collect();
        for h in handles {
            h.join().unwrap();
        }
        assert!(fs::metadata(&log_path).unwrap().len() <= max_bytes);
        assert!(rotated_upstream_log_path(&log_path).exists());

        let blocked_log = paths.upstream_log_file("global", "blocked-rot");
        let blocked_rot = rotated_upstream_log_path(&blocked_log);
        fs::create_dir_all(&blocked_rot).unwrap();
        fs::write(blocked_rot.join("keep"), b"busy").unwrap();

        let state = acquire_upstream_log_state("global", "blocked-rot", &blocked_log);
        for seq in 0..20 {
            let line = format!("fallback-line-{seq:02}-{}\n", "y".repeat(64));
            append_stderr_log_line(&state, &blocked_log, 256, &line);
        }
        drop(state);

        let final_len = fs::metadata(&blocked_log).unwrap().len();
        assert!(
            final_len <= 256,
            "rename failure fallback must cap file size, got {final_len}"
        );
        let content = fs::read_to_string(&blocked_log).unwrap();
        assert!(content.contains("fallback-line-19-"));
    }
}
