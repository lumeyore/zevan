//! Call log filter compilation, LIKE escaping, status count aggregation, and bounded async write queue.

use std::{
    collections::VecDeque,
    sync::{
        Arc,
        atomic::{AtomicU64, AtomicUsize, Ordering},
    },
};

use chrono::Utc;
use parking_lot::Mutex;
use rusqlite::{Connection, params_from_iter, types::Value as SqlValue};
use serde::Serialize;
use tokio::sync::Notify;

use crate::error::{ZevanError, ZevanResult};

use super::{CallRecord, CallStatus, MAX_CALL_FILTER_BIND_PARAMS, truncate_error_1kb};

/// Capacity limit of the asynchronous call audit write queue.
pub(crate) const CALL_AUDIT_QUEUE_CAPACITY: usize = 2048;

/// Owned call audit record queued for batched asynchronous persistence.
#[derive(Debug, Clone)]
pub(crate) struct OwnedCallRecord {
    pub ts: i64,
    pub session_id: String,
    pub project: String,
    pub agent: String,
    pub upstream: String,
    pub tool: String,
    pub duration_ms: i64,
    pub status: CallStatus,
    pub error: Option<String>,
    pub request_json: Option<String>,
    pub response_json: Option<String>,
    pub request_bytes: Option<i64>,
    pub response_bytes: Option<i64>,
    pub request_truncated: bool,
    pub response_truncated: bool,
}

impl OwnedCallRecord {
    /// Populates a default timestamp and truncates overly long error messages.
    pub(crate) fn finalized(mut self) -> Self {
        if self.ts == 0 {
            self.ts = Utc::now().timestamp();
        }
        self.error = self.error.map(|e| truncate_error_1kb(&e));
        self
    }
}

/// Bounded asynchronous buffer queue for call audit records.
pub(crate) struct CallAuditQueue {
    capacity: usize,
    pending: Mutex<VecDeque<OwnedCallRecord>>,
    pending_len: AtomicUsize,
    dropped: AtomicU64,
    notify: Arc<Notify>,
}

impl Default for CallAuditQueue {
    fn default() -> Self {
        Self::with_capacity(CALL_AUDIT_QUEUE_CAPACITY)
    }
}

impl CallAuditQueue {
    /// Creates a call audit queue with the given capacity limit.
    pub(crate) fn with_capacity(capacity: usize) -> Self {
        Self {
            capacity: capacity.max(1),
            pending: Mutex::new(VecDeque::new()),
            pending_len: AtomicUsize::new(0),
            dropped: AtomicU64::new(0),
            notify: Arc::new(Notify::new()),
        }
    }

    /// Enqueues a record without blocking, dropping and counting overflow when full.
    pub(crate) fn enqueue(&self, rec: OwnedCallRecord) -> bool {
        let mut guard = self.pending.lock();
        if guard.len() >= self.capacity {
            let dropped = self.dropped.fetch_add(1, Ordering::Relaxed) + 1;
            if dropped == 1 || dropped.is_multiple_of(100) {
                tracing::warn!(
                    "call audit write queue is full ({dropped} dropped total); skipping non-critical audit record"
                );
            }
            return false;
        }
        guard.push_back(rec.finalized());
        self.pending_len.store(guard.len(), Ordering::Release);
        drop(guard);
        self.notify.notify_one();
        true
    }

    /// Drains all currently queued call records at once.
    pub(crate) fn drain(&self) -> Vec<OwnedCallRecord> {
        let mut guard = self.pending.lock();
        if guard.is_empty() {
            return Vec::new();
        }
        let batch: Vec<OwnedCallRecord> = guard.drain(..).collect();
        self.pending_len.store(0, Ordering::Release);
        batch
    }

    /// Discards all unpersisted queued call records and returns the dropped count.
    pub(crate) fn clear(&self) -> usize {
        let mut guard = self.pending.lock();
        let count = guard.len();
        guard.clear();
        self.pending_len.store(0, Ordering::Release);
        count
    }

    /// Returns whether the queue is empty without acquiring the mutex.
    pub(crate) fn is_empty(&self) -> bool {
        self.pending_len.load(Ordering::Acquire) == 0
    }

    /// Returns the notification handle signaled when records are enqueued.
    pub(crate) fn notifier(&self) -> Arc<Notify> {
        self.notify.clone()
    }

    /// Returns the cumulative count of records dropped due to queue overflow.
    #[cfg(test)]
    pub(crate) fn dropped_count(&self) -> u64 {
        self.dropped.load(Ordering::Relaxed)
    }
}

/// Derives total count directly from status counts to avoid an extra COUNT query for known statuses.
pub(super) fn resolve_total_from_status_counts(
    counts: &CallStatusCounts,
    status_filter: Option<&str>,
) -> Option<u64> {
    let trimmed = status_filter.map(str::trim).filter(|s| !s.is_empty());
    match trimmed {
        None => Some(counts.all),
        Some(st) if st.eq_ignore_ascii_case("all") => Some(counts.all),
        Some(st) if st.eq_ignore_ascii_case("ok") => Some(counts.ok),
        Some(st) if st.eq_ignore_ascii_case("tool_error") => Some(counts.tool_error),
        Some(st) if st.eq_ignore_ascii_case("failed") => Some(counts.failed),
        Some(st) if st.eq_ignore_ascii_case("blocked") => Some(counts.blocked),
        Some(st) if st.eq_ignore_ascii_case("cancelled") => Some(counts.cancelled),
        Some(_) => None,
    }
}

#[derive(Debug, Clone, Default)]
pub(crate) struct CallFilter {
    /// Include global-scope call records.
    pub include_global: bool,
    /// Multi-select named project IDs.
    pub projects: Vec<String>,
    /// Multi-select client matching terms.
    pub clients: Vec<String>,
    /// Multi-select upstream service names.
    pub upstreams: Vec<String>,
    pub status: Option<String>,
    /// Keyword matching tool name, upstream, or error message.
    pub keyword: Option<String>,
    pub since: Option<i64>,
    pub until: Option<i64>,
    pub page: Option<usize>,
    pub page_size: Option<usize>,
    pub limit: Option<usize>,
    /// Project IDs to exclude.
    pub excluded_projects: Vec<String>,
}

/// Per-status call count breakdown.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub(crate) struct CallStatusCounts {
    #[cfg_attr(test, ts(type = "number"))]
    pub all: u64,
    #[cfg_attr(test, ts(type = "number"))]
    pub ok: u64,
    #[cfg_attr(test, ts(type = "number"))]
    pub tool_error: u64,
    #[cfg_attr(test, ts(type = "number"))]
    pub failed: u64,
    #[cfg_attr(test, ts(type = "number"))]
    pub blocked: u64,
    #[cfg_attr(test, ts(type = "number"))]
    pub cancelled: u64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CallPage {
    pub items: Vec<CallRecord>,
    pub total: u64,
    pub page: usize,
    pub page_size: usize,
    pub total_pages: usize,
    pub status_counts: CallStatusCounts,
}

/// Collects non-empty deduplicated lowercase filter terms.
pub(super) fn collect_normalized_terms(items: &[String]) -> Vec<String> {
    let mut out = Vec::new();
    for raw in items {
        let trimmed = raw.trim();
        if !trimmed.is_empty() {
            let lower = trimmed.to_lowercase();
            if !out.contains(&lower) {
                out.push(lower);
            }
        }
    }
    out
}

/// Escapes SQL LIKE wildcards and the escape character.
fn escape_like_pattern(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    for ch in raw.chars() {
        if matches!(ch, '\\' | '%' | '_') {
            out.push('\\');
        }
        out.push(ch);
    }
    out
}

/// Compiled parameterized WHERE clause and bind values for querying `calls`.
pub(super) struct CompiledCallWhere {
    pub(super) sql: String,
    pub(super) params: Vec<SqlValue>,
}

impl CompiledCallWhere {
    /// Compiles the full call filter WHERE clause.
    pub(super) fn from_filter(filter: &CallFilter) -> ZevanResult<Self> {
        Self::build(filter, true)
    }

    /// Compiles the call filter WHERE clause omitting the status predicate.
    pub(super) fn from_filter_without_status(filter: &CallFilter) -> ZevanResult<Self> {
        Self::build(filter, false)
    }

    /// Builds parameterized SQL clauses from a filter while enforcing the bind-parameter cap.
    fn build(filter: &CallFilter, include_status: bool) -> ZevanResult<Self> {
        let mut clauses: Vec<String> = Vec::new();
        let mut params: Vec<SqlValue> = Vec::new();

        let named_projects = collect_normalized_terms(&filter.projects);
        match (filter.include_global, named_projects.is_empty()) {
            (true, true) => {
                clauses.push("(project = '' OR project IS NULL)".to_string());
            }
            (false, false) => {
                let placeholders = Self::push_text_in(&mut params, &named_projects);
                clauses.push(format!("project COLLATE NOCASE IN ({placeholders})"));
            }
            (true, false) => {
                let placeholders = Self::push_text_in(&mut params, &named_projects);
                clauses.push(format!(
                    "((project = '' OR project IS NULL) OR project COLLATE NOCASE IN ({placeholders}))"
                ));
            }
            (false, true) => {}
        }

        let excluded_projects = collect_normalized_terms(&filter.excluded_projects);
        if !excluded_projects.is_empty() {
            let placeholders = Self::push_text_in(&mut params, &excluded_projects);
            clauses.push(format!(
                "(project IS NULL OR project COLLATE NOCASE NOT IN ({placeholders}))"
            ));
        }

        let client_terms = collect_normalized_terms(&filter.clients);
        if !client_terms.is_empty() {
            let placeholders = Self::push_text_in(&mut params, &client_terms);
            clauses.push(format!("agent COLLATE NOCASE IN ({placeholders})"));
        }

        let upstream_terms = collect_normalized_terms(&filter.upstreams);
        if !upstream_terms.is_empty() {
            let placeholders = Self::push_text_in(&mut params, &upstream_terms);
            clauses.push(format!("upstream COLLATE NOCASE IN ({placeholders})"));
        }

        if include_status
            && let Some(st) = filter
                .status
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty() && !s.eq_ignore_ascii_case("all"))
        {
            params.push(SqlValue::Text(st.to_ascii_lowercase()));
            clauses.push(format!("status COLLATE NOCASE = ?{}", params.len()));
        }

        if let Some(kw) = filter
            .keyword
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            let pattern = format!("%{}%", escape_like_pattern(&kw.to_lowercase()));
            params.push(SqlValue::Text(pattern));
            let idx = params.len();
            clauses.push(format!(
                "(LOWER(tool) LIKE ?{idx} ESCAPE '\\' OR LOWER(upstream) LIKE ?{idx} ESCAPE '\\' OR LOWER(COALESCE(error, '')) LIKE ?{idx} ESCAPE '\\')"
            ));
        }

        if let Some(since) = filter.since {
            params.push(SqlValue::Integer(since));
            clauses.push(format!("ts >= ?{}", params.len()));
        }

        if let Some(until) = filter.until {
            params.push(SqlValue::Integer(until));
            clauses.push(format!("ts <= ?{}", params.len()));
        }

        if params.len() > MAX_CALL_FILTER_BIND_PARAMS {
            return Err(ZevanError::Validation(format!(
                "too many filter conditions ({MAX_CALL_FILTER_BIND_PARAMS} max per query)"
            )));
        }

        let sql = if clauses.is_empty() {
            String::new()
        } else {
            format!("WHERE {}", clauses.join(" AND "))
        };
        Ok(Self { sql, params })
    }

    /// Binds text values into SQL parameters and returns a positional placeholder list.
    pub(super) fn push_text_in(params: &mut Vec<SqlValue>, values: &[String]) -> String {
        let mut placeholders = Vec::with_capacity(values.len());
        for val in values {
            params.push(SqlValue::Text(val.clone()));
            placeholders.push(format!("?{}", params.len()));
        }
        placeholders.join(", ")
    }
}

/// Maps a SQLite row into a `CallRecord`.
pub(super) fn map_call_record_row(r: &rusqlite::Row<'_>) -> rusqlite::Result<CallRecord> {
    Ok(CallRecord {
        id: r.get(0)?,
        ts: r.get(1)?,
        session_id: r.get(2)?,
        project: r.get(3)?,
        agent: r.get(4)?,
        upstream: r.get(5)?,
        tool: r.get(6)?,
        duration_ms: r.get(7)?,
        status: r.get(8)?,
        error: r.get(9)?,
    })
}

/// Aggregates per-status call counts using all non-status filter predicates.
pub(super) fn query_status_counts(
    conn: &Connection,
    filter: &CallFilter,
) -> ZevanResult<CallStatusCounts> {
    let base = CompiledCallWhere::from_filter_without_status(filter)?;
    let sql = format!(
        "SELECT LOWER(status), COUNT(*) FROM calls {} GROUP BY LOWER(status)",
        base.sql
    );
    let mut stmt = conn.prepare(&sql)?;
    let rows = stmt.query_map(params_from_iter(base.params.iter()), |r| {
        Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?))
    })?;
    let mut counts = CallStatusCounts::default();
    for row in rows {
        let (st, cnt) = row?;
        let n = cnt.max(0) as u64;
        counts.all += n;
        match st.as_str() {
            "ok" => counts.ok += n,
            "tool_error" => counts.tool_error += n,
            "failed" => counts.failed += n,
            "blocked" => counts.blocked += n,
            "cancelled" => counts.cancelled += n,
            _ => {}
        }
    }
    Ok(counts)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::{CallStatus, NewCallRecord, ZevanStore};

    #[test]
    fn keyword_like_escaping_and_status_counts_work_accurately() {
        let dir = tempfile::tempdir().unwrap();
        let store = ZevanStore::open(&dir.path().join("zevan.db")).unwrap();

        let insert = |upstream: &'static str,
                      tool: &'static str,
                      status: CallStatus,
                      error: Option<&'static str>| {
            store
                .record_call(&NewCallRecord {
                    session_id: "s1",
                    project: "",
                    agent: "Claude Code",
                    upstream,
                    tool,
                    duration_ms: 15,
                    error,
                    ..NewCallRecord::for_test(status)
                })
                .unwrap();
        };

        insert("github", "create_issue", CallStatus::Ok, None);
        insert(
            "github",
            "search_100%_code",
            CallStatus::ToolError,
            Some("rate limit"),
        );
        insert(
            "github",
            "search_1000_code",
            CallStatus::Failed,
            Some("connection timeout"),
        );
        insert("feishu", "send_msg", CallStatus::Blocked, Some("denied"));
        insert("feishu", "read_doc", CallStatus::Cancelled, None);

        // Verify literal percent sign escaping does not match unrelated tools
        let pct_page = store
            .query_calls_page(&CallFilter {
                keyword: Some("100%".into()),
                ..Default::default()
            })
            .unwrap();
        assert_eq!(pct_page.items.len(), 1);
        assert_eq!(pct_page.items[0].tool, "search_100%_code");

        // Verify status_counts still reports all statuses under the current scope when filtered by status
        let github_errors = store
            .query_calls_page(&CallFilter {
                upstreams: vec!["github".into()],
                status: Some("tool_error".into()),
                ..Default::default()
            })
            .unwrap();
        assert_eq!(github_errors.items.len(), 1);
        assert_eq!(github_errors.status_counts.all, 3);
        assert_eq!(github_errors.status_counts.ok, 1);
        assert_eq!(github_errors.status_counts.tool_error, 1);
        assert_eq!(github_errors.status_counts.failed, 1);
        assert_eq!(github_errors.status_counts.blocked, 0);
        assert_eq!(github_errors.status_counts.cancelled, 0);

        // Verify keyword search matches error text
        let err_page = store
            .query_calls_page(&CallFilter {
                keyword: Some("timeout".into()),
                ..Default::default()
            })
            .unwrap();
        assert_eq!(err_page.items.len(), 1);
        assert_eq!(err_page.items[0].tool, "search_1000_code");
    }
}
