//! Service runtime ring-buffer log store and bounded async line reader.

use std::collections::{HashMap, VecDeque};

use chrono::Utc;
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use tokio::io::{AsyncBufRead, AsyncBufReadExt};

use crate::redact::redact_error_text;

/// Default maximum line count per service log ring buffer.
pub(crate) const DEFAULT_SERVICE_LOG_CAPACITY: usize = 2000;
/// Default maximum byte budget per service log ring buffer (2 MiB).
pub(crate) const MAX_SERVICE_LOG_RING_BYTES: usize = 2 * 1024 * 1024;
/// Maximum byte length for a single service log line (16 KiB).
pub(crate) const MAX_LOG_LINE_BYTES: usize = 16 * 1024;
pub(crate) const LOG_TRUNCATED_SUFFIX: &str = " [truncated]";

/// Stream channel for a service log entry.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "lowercase")]
pub enum LogStreamKind {
    Stdout,
    Stderr,
}

impl LogStreamKind {
    /// Parses an optional query parameter into a log stream filter.
    pub fn parse_filter(raw: Option<&str>) -> Option<Self> {
        let trimmed = raw?.trim();
        if trimmed.eq_ignore_ascii_case("stdout") {
            Some(Self::Stdout)
        } else if trimmed.eq_ignore_ascii_case("stderr") {
            Some(Self::Stderr)
        } else {
            None
        }
    }
}

/// Single service runtime log record.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct ServiceLogEntry {
    pub seq: u64,
    pub ts: i64,
    pub stream: LogStreamKind,
    pub line: String,
}

/// Truncates an oversized log line on a UTF-8 boundary and appends a truncation marker.
pub(crate) fn truncate_utf8_log_line(raw: &str, max_bytes: usize) -> String {
    if raw.len() <= max_bytes {
        return raw.to_string();
    }
    let mut end = max_bytes;
    while end > 0 && !raw.is_char_boundary(end) {
        end -= 1;
    }
    let mut out = String::with_capacity(end + LOG_TRUNCATED_SUFFIX.len());
    out.push_str(&raw[..end]);
    out.push_str(LOG_TRUNCATED_SUFFIX);
    out
}

/// Reads a single bounded line asynchronously, truncating overflow and draining to newline or EOF.
pub(crate) async fn read_bounded_line<R>(
    reader: &mut R,
    out: &mut Vec<u8>,
    max_bytes: usize,
) -> std::io::Result<Option<bool>>
where
    R: AsyncBufRead + Unpin,
{
    out.clear();
    let mut read_any = false;
    let mut truncated = false;
    loop {
        let buf = reader.fill_buf().await?;
        if buf.is_empty() {
            if !read_any {
                return Ok(None);
            }
            if !truncated && out.ends_with(b"\r") {
                out.pop();
            }
            return Ok(Some(truncated));
        }
        read_any = true;
        let newline_pos = buf.iter().position(|&b| b == b'\n');
        let content_len = newline_pos.unwrap_or(buf.len());
        if !truncated {
            let remaining = max_bytes.saturating_sub(out.len());
            if content_len <= remaining {
                out.extend_from_slice(&buf[..content_len]);
            } else {
                out.extend_from_slice(&buf[..remaining]);
                truncated = true;
            }
        }
        let consume_len = newline_pos.map_or(buf.len(), |idx| idx + 1);
        reader.consume(consume_len);
        if newline_pos.is_some() {
            if !truncated && out.ends_with(b"\r") {
                out.pop();
            }
            return Ok(Some(truncated));
        }
    }
}

struct ServiceLogBuffer {
    entries: VecDeque<ServiceLogEntry>,
    total_bytes: usize,
}

impl ServiceLogBuffer {
    fn with_capacity(cap: usize) -> Self {
        Self {
            entries: VecDeque::with_capacity(cap),
            total_bytes: 0,
        }
    }

    fn pop_front(&mut self) {
        if let Some(removed) = self.entries.pop_front() {
            self.total_bytes = self.total_bytes.saturating_sub(removed.line.len());
        }
    }

    fn push_back(&mut self, entry: ServiceLogEntry) {
        self.total_bytes = self.total_bytes.saturating_add(entry.line.len());
        self.entries.push_back(entry);
    }
}

struct ServiceLogStoreInner {
    next_seq: u64,
    buffers: HashMap<(String, String), ServiceLogBuffer>,
}

/// In-memory per-service ring-buffer log store.
pub struct ServiceLogStore {
    capacity: usize,
    max_bytes: usize,
    inner: Mutex<ServiceLogStoreInner>,
}

/// Performs case-insensitive substring matching with a zero-allocation ASCII fast path.
fn contains_case_insensitive(haystack: &str, needle_lower: &str) -> bool {
    if needle_lower.is_empty() {
        return true;
    }
    if haystack.is_ascii() && needle_lower.is_ascii() {
        let needle = needle_lower.as_bytes();
        return haystack
            .as_bytes()
            .windows(needle.len())
            .any(|win| win.eq_ignore_ascii_case(needle));
    }
    haystack.to_lowercase().contains(needle_lower)
}

impl ServiceLogStore {
    /// Creates a log store with the given per-service line capacity.
    pub fn new(capacity: usize) -> Self {
        Self::with_limits(capacity, MAX_SERVICE_LOG_RING_BYTES)
    }

    /// Creates a log store with explicit per-service line and byte limits.
    pub fn with_limits(capacity: usize, max_bytes: usize) -> Self {
        Self {
            capacity: capacity.max(1),
            max_bytes: max_bytes.max(1),
            inner: Mutex::new(ServiceLogStoreInner {
                next_seq: 0,
                buffers: HashMap::new(),
            }),
        }
    }

    /// Returns the maximum retained line count per service.
    pub fn capacity(&self) -> usize {
        self.capacity
    }

    /// Truncates, redacts, and appends a log line with a strictly monotonic sequence number.
    pub fn push(&self, scope: &str, name: &str, stream: LogStreamKind, raw_line: &str) {
        let bounded = truncate_utf8_log_line(raw_line, MAX_LOG_LINE_BYTES);
        let safe_line = redact_error_text(&bounded);
        self.push_redacted_owned(scope, name, stream, safe_line);
    }

    /// Appends an already-redacted log line enforcing line and byte eviction bounds.
    pub(crate) fn push_redacted(
        &self,
        scope: &str,
        name: &str,
        stream: LogStreamKind,
        safe_line: &str,
    ) {
        let bounded = truncate_utf8_log_line(safe_line, MAX_LOG_LINE_BYTES);
        self.push_redacted_owned(scope, name, stream, bounded);
    }

    fn push_redacted_owned(
        &self,
        scope: &str,
        name: &str,
        stream: LogStreamKind,
        safe_line: String,
    ) {
        let ts = Utc::now().timestamp_millis();
        let line_len = safe_line.len();
        let mut inner = self.inner.lock();
        inner.next_seq += 1;
        let seq = inner.next_seq;
        let cap = self.capacity;
        let max_bytes = self.max_bytes;
        let buf = inner
            .buffers
            .entry((scope.to_string(), name.to_string()))
            .or_insert_with(|| ServiceLogBuffer::with_capacity(cap.min(256)));
        while buf.entries.len() >= cap {
            buf.pop_front();
        }
        while !buf.entries.is_empty() && buf.total_bytes.saturating_add(line_len) > max_bytes {
            buf.pop_front();
        }
        buf.push_back(ServiceLogEntry {
            seq,
            ts,
            stream,
            line: safe_line,
        });
    }

    /// Queries recent log entries in reverse by stream and keyword, stopping once the limit is reached.
    pub fn query(
        &self,
        scope: &str,
        name: &str,
        stream_filter: Option<LogStreamKind>,
        keyword: Option<&str>,
        limit: usize,
    ) -> (Vec<ServiceLogEntry>, usize) {
        let inner = self.inner.lock();
        let Some(buf) = inner.buffers.get(&(scope.to_string(), name.to_string())) else {
            return (Vec::new(), 0);
        };
        let total = buf.entries.len();
        let kw_lower = keyword
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_lowercase);
        let cap = limit.clamp(1, self.capacity);
        let mut matched = Vec::with_capacity(cap.min(total));
        for entry in buf.entries.iter().rev() {
            if stream_filter.is_some_and(|f| entry.stream != f) {
                continue;
            }
            if kw_lower
                .as_deref()
                .is_some_and(|kw| !contains_case_insensitive(&entry.line, kw))
            {
                continue;
            }
            matched.push(entry.clone());
            if matched.len() >= cap {
                break;
            }
        }
        matched.reverse();
        (matched, total)
    }

    /// Clears the in-memory ring buffer for a single service.
    pub fn clear(&self, scope: &str, name: &str) {
        self.inner
            .lock()
            .buffers
            .remove(&(scope.to_string(), name.to_string()));
    }

    /// Retains only log buffers matching the predicate, reclaiming memory for removed upstreams.
    pub fn retain_keys<F>(&self, mut keep: F)
    where
        F: FnMut(&str, &str) -> bool,
    {
        self.inner
            .lock()
            .buffers
            .retain(|(scope, name), _| keep(scope, name));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn service_log_store_enforces_byte_limit_and_retains_keys() {
        let store = ServiceLogStore::with_limits(100, 30);
        store.push_redacted("global", "a", LogStreamKind::Stderr, "0123456789");
        store.push_redacted("global", "a", LogStreamKind::Stderr, "abcdefghij");
        store.push_redacted("global", "a", LogStreamKind::Stderr, "klmnopqrst");
        store.push_redacted("global", "a", LogStreamKind::Stderr, "uvwxyz0123");
        store.push_redacted("proj-1", "b", LogStreamKind::Stdout, "keep-or-drop");

        let (entries, total) = store.query("global", "a", None, None, 50);
        assert_eq!(total, 3);
        assert_eq!(entries[0].line, "abcdefghij");
        assert_eq!(entries[2].line, "uvwxyz0123");

        store.retain_keys(|scope, name| scope == "global" && name == "a");
        let (dropped, dropped_total) = store.query("proj-1", "b", None, None, 50);
        assert_eq!(dropped_total, 0);
        assert!(dropped.is_empty());
        assert_eq!(store.query("global", "a", None, None, 50).1, 3);
    }
}
