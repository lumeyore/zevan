//! SQLite persistence layer managing `catalog`, `sessions`, `calls`, and `rejected` tables.

use std::{
    collections::HashMap,
    path::Path,
    sync::{
        Arc,
        atomic::{AtomicU64, Ordering},
    },
};

use chrono::Utc;
use parking_lot::{Mutex, RwLock};
use rmcp::model::{Implementation, Tool};
use rusqlite::{
    Connection, OpenFlags, OptionalExtension, params, params_from_iter, types::Value as SqlValue,
};
use rusqlite_migration::{M, Migrations};
use serde::{Deserialize, Serialize};

use crate::error::{ZevanError, ZevanResult};

mod calls;
mod catalog_canon;
use calls::{
    CallAuditQueue, CompiledCallWhere, collect_normalized_terms, map_call_record_row,
    query_status_counts, resolve_total_from_status_counts,
};
pub(crate) use calls::{CallFilter, CallPage, CallStatusCounts, OwnedCallRecord};
pub(crate) use catalog_canon::{canonicalize_tool_in_place, canonicalize_tools};

const MAX_ERROR_BYTES: usize = 1024;
pub(crate) const MAX_CALL_PAYLOAD_BYTES: usize = 32 * 1024;
pub(crate) const DEFAULT_CALL_PAGE_SIZE: usize = 20;
pub(crate) const MAX_CALL_PAGE_SIZE: usize = 100;
/// Maximum total bind parameters permitted in a single call log query.
pub(crate) const MAX_CALL_FILTER_BIND_PARAMS: usize = 500;
pub(crate) const CURRENT_DB_VERSION: usize = 3;
pub(crate) const REJECTED_DETAIL_MAX_BYTES: usize = 128;
pub(crate) const REJECTED_AGGREGATOR_MAX_KEYS: usize = 256;
pub(crate) const REJECTED_OVERFLOW_DETAIL: &str = "other";
const PRUNE_BATCH_SIZE: i64 = 1000;

const MIGRATION_V1: &str = "
CREATE TABLE IF NOT EXISTS calls (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ts INTEGER NOT NULL,
    session_id TEXT NOT NULL,
    project TEXT NOT NULL,
    agent TEXT NOT NULL,
    upstream TEXT NOT NULL,
    tool TEXT NOT NULL,
    duration_ms INTEGER NOT NULL,
    status TEXT NOT NULL,
    error TEXT,
    request_json TEXT,
    response_json TEXT,
    request_bytes INTEGER,
    response_bytes INTEGER,
    request_truncated INTEGER NOT NULL DEFAULT 0,
    response_truncated INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS sessions (
    id TEXT PRIMARY KEY,
    project TEXT NOT NULL,
    agent TEXT NOT NULL,
    client_name TEXT NOT NULL,
    client_version TEXT NOT NULL,
    started_at INTEGER NOT NULL,
    ended_at INTEGER,
    end_reason TEXT
);
CREATE INDEX IF NOT EXISTS idx_sessions_started ON sessions(started_at DESC);
CREATE TABLE IF NOT EXISTS catalog (
    fingerprint TEXT NOT NULL,
    upstream TEXT NOT NULL,
    project TEXT NOT NULL,
    fetched_at INTEGER NOT NULL,
    server_info TEXT,
    instructions TEXT,
    tools TEXT NOT NULL,
    PRIMARY KEY (upstream, project, fingerprint)
);
CREATE TABLE IF NOT EXISTS rejected (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ts INTEGER NOT NULL,
    kind TEXT NOT NULL,
    detail TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_rejected_ts ON rejected(ts DESC);
";

const MIGRATION_V2: &str = "
DROP INDEX IF EXISTS idx_calls_ts;
DROP INDEX IF EXISTS idx_calls_project;
DROP INDEX IF EXISTS idx_calls_upstream;
CREATE INDEX IF NOT EXISTS idx_calls_ts_id ON calls(ts DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_calls_project_nc ON calls(project COLLATE NOCASE, ts DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_calls_upstream_nc ON calls(upstream COLLATE NOCASE, ts DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_calls_agent_nc ON calls(agent COLLATE NOCASE, ts DESC, id DESC);
ALTER TABLE rejected ADD COLUMN count INTEGER NOT NULL DEFAULT 1;
ALTER TABLE rejected ADD COLUMN last_ts INTEGER;
UPDATE rejected SET last_ts = ts WHERE last_ts IS NULL;
";

const MIGRATION_V3: &str = "
CREATE INDEX IF NOT EXISTS idx_calls_agent_project_ts ON calls(agent, project, ts DESC);
CREATE INDEX IF NOT EXISTS idx_calls_ts_proj_up_tool_status ON calls(ts, project, upstream, tool, status);
";

const DB_MIGRATIONS: &[M<'static>] = &[
    M::up(MIGRATION_V1),
    M::up(MIGRATION_V2),
    M::up(MIGRATION_V3),
];

const _: () = assert!(DB_MIGRATIONS.len() == CURRENT_DB_VERSION);

type CatalogCacheKey = (String, String, String);
pub(crate) type SchemaTokenEstimator = fn(&Tool) -> usize;

/// In-memory cached upstream tool catalog with precomputed schema token counts.
#[derive(Debug, Clone)]
pub struct CachedCatalog {
    /// Underlying catalog entry.
    pub entry: CatalogEntry,
    /// Precomputed token count for each tool's `inputSchema`.
    pub schema_tokens: Vec<usize>,
}

impl CachedCatalog {
    /// Constructs a cached catalog from an entry and precomputed schema token counts.
    fn from_entry(entry: CatalogEntry, schema_tokens: Vec<usize>) -> Self {
        Self {
            entry,
            schema_tokens,
        }
    }
}

/// Single in-memory aggregated rejected-request count entry.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct RejectedAggregateEntry {
    pub kind: String,
    pub detail: String,
    pub count: u64,
    pub first_ts: i64,
    pub last_ts: i64,
}

#[derive(Debug, Clone)]
struct RejectedBucket {
    count: u64,
    first_ts: i64,
    last_ts: i64,
}

/// In-memory aggregator for rejected request counts.
#[derive(Default)]
pub(crate) struct RejectedAggregator {
    buckets: Mutex<HashMap<(String, String), RejectedBucket>>,
}

impl RejectedAggregator {
    /// Records a rejected request and aggregates it under the key cap.
    pub(crate) fn record(&self, kind: &str, detail: &str) {
        self.record_at(kind, detail, Utc::now().timestamp());
    }

    /// Records a rejected request at a specific timestamp.
    pub(crate) fn record_at(&self, kind: &str, detail: &str, ts: i64) {
        let norm_detail = normalize_rejected_detail(kind, detail);
        let key = (kind.to_string(), norm_detail);
        let mut map = self.buckets.lock();
        if let Some(b) = map.get_mut(&key) {
            b.count = b.count.saturating_add(1);
            b.first_ts = b.first_ts.min(ts);
            b.last_ts = b.last_ts.max(ts);
            return;
        }
        if map.len() < REJECTED_AGGREGATOR_MAX_KEYS.saturating_sub(1) {
            map.insert(
                key,
                RejectedBucket {
                    count: 1,
                    first_ts: ts,
                    last_ts: ts,
                },
            );
            return;
        }
        let overflow_key = (kind.to_string(), REJECTED_OVERFLOW_DETAIL.to_string());
        if let Some(b) = map.get_mut(&overflow_key) {
            b.count = b.count.saturating_add(1);
            b.first_ts = b.first_ts.min(ts);
            b.last_ts = b.last_ts.max(ts);
            return;
        }
        if map.len() < REJECTED_AGGREGATOR_MAX_KEYS {
            map.insert(
                overflow_key,
                RejectedBucket {
                    count: 1,
                    first_ts: ts,
                    last_ts: ts,
                },
            );
            return;
        }
        let global_other = (
            REJECTED_OVERFLOW_DETAIL.to_string(),
            REJECTED_OVERFLOW_DETAIL.to_string(),
        );
        if let Some(b) = map.get_mut(&global_other) {
            b.count = b.count.saturating_add(1);
            b.first_ts = b.first_ts.min(ts);
            b.last_ts = b.last_ts.max(ts);
            return;
        }
        // Collapse overflow into a single global `other` key to keep unique keys capped at 256
        let existing_other = map
            .keys()
            .find(|(_, d)| d == REJECTED_OVERFLOW_DETAIL)
            .cloned();
        let merged = if let Some(prev_key) = existing_other
            && let Some(prev) = map.remove(&prev_key)
        {
            RejectedBucket {
                count: prev.count.saturating_add(1),
                first_ts: prev.first_ts.min(ts),
                last_ts: prev.last_ts.max(ts),
            }
        } else {
            RejectedBucket {
                count: 1,
                first_ts: ts,
                last_ts: ts,
            }
        };
        map.insert(global_other, merged);
    }

    /// Drains all pending aggregated entries and clears the table.
    pub(crate) fn drain_entries(&self) -> Vec<RejectedAggregateEntry> {
        let mut map = self.buckets.lock();
        map.drain()
            .map(|((kind, detail), b)| RejectedAggregateEntry {
                kind,
                detail,
                count: b.count,
                first_ts: b.first_ts,
                last_ts: b.last_ts,
            })
            .collect()
    }

    /// Returns a snapshot of pending unpersisted aggregated entries.
    pub(crate) fn snapshot_entries(
        &self,
        kind_filter: Option<&str>,
    ) -> Vec<RejectedAggregateEntry> {
        let map = self.buckets.lock();
        map.iter()
            .filter(|((k, _), _)| kind_filter.is_none_or(|f| k == f))
            .map(|((kind, detail), b)| RejectedAggregateEntry {
                kind: kind.clone(),
                detail: detail.clone(),
                count: b.count,
                first_ts: b.first_ts,
                last_ts: b.last_ts,
            })
            .collect()
    }

    /// Clears pending aggregated entries matching kind and optional detail.
    pub(crate) fn clear(&self, kind: &str, detail: Option<&str>) {
        let mut map = self.buckets.lock();
        match detail {
            Some(d) => {
                let norm = normalize_rejected_detail(kind, d);
                map.remove(&(kind.to_string(), norm));
            }
            None => {
                map.retain(|(k, _), _| k != kind);
            }
        }
    }

    /// Returns the current count of in-memory aggregated keys.
    pub(crate) fn len(&self) -> usize {
        self.buckets.lock().len()
    }
}

/// Normalizes rejected detail strings, keeping only scheme and host for Origin/Host up to 128 bytes.
pub(crate) fn normalize_rejected_detail(kind: &str, raw: &str) -> String {
    let trimmed = raw.trim();
    if kind == "origin_or_host" {
        let normalized = normalize_origin_or_host_value(trimmed);
        return truncate_utf8_bytes(&normalized, REJECTED_DETAIL_MAX_BYTES).0;
    }
    truncate_utf8_bytes(trimmed, REJECTED_DETAIL_MAX_BYTES).0
}

fn normalize_origin_or_host_value(raw: &str) -> String {
    const PREFIXES: &[&str] = &[
        "Rejected cross-origin Origin request:",
        "Rejected non-loopback Host header:",
        "Rejected non-loopback Authority:",
        "拒绝跨源 Origin 请求:",
        "拒绝非本机 Host 请求头:",
        "拒绝非本机 Authority:",
    ];
    let Some(val) = PREFIXES
        .iter()
        .find_map(|p| raw.strip_prefix(p))
        .map(str::trim)
    else {
        return extract_scheme_and_host(raw).unwrap_or_else(|| raw.to_string());
    };
    if val.is_empty() {
        return REJECTED_OVERFLOW_DETAIL.to_string();
    }
    extract_scheme_and_host(val).unwrap_or_else(|| extract_host_only(val))
}

fn extract_scheme_and_host(val: &str) -> Option<String> {
    let (scheme, rest) = val.split_once("://")?;
    if scheme.is_empty()
        || !scheme
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'+' | b'-' | b'.'))
    {
        return None;
    }
    let authority = rest.split(['/', '?', '#']).next().unwrap_or("");
    let host_port = authority.rsplit('@').next().unwrap_or("");
    let host = strip_port_from_host(host_port);
    if host.is_empty() {
        return None;
    }
    Some(format!(
        "{}://{}",
        scheme.to_ascii_lowercase(),
        host.to_ascii_lowercase()
    ))
}

fn extract_host_only(val: &str) -> String {
    let authority = val.split(['/', '?', '#']).next().unwrap_or("");
    let host_port = authority.rsplit('@').next().unwrap_or("");
    let host = strip_port_from_host(host_port);
    if host.is_empty() {
        REJECTED_OVERFLOW_DETAIL.to_string()
    } else {
        host.to_ascii_lowercase()
    }
}

fn strip_port_from_host(host_port: &str) -> &str {
    if let Some(after_bracket) = host_port.strip_prefix('[') {
        if let Some(end) = after_bracket.find(']') {
            return &host_port[..=end + 1];
        }
        return host_port;
    }
    host_port.split(':').next().unwrap_or("")
}

pub struct ZevanStore {
    write_conn: Option<Mutex<Connection>>,
    read_conn: Mutex<Connection>,
    db_schema_version: u32,
    read_only_notice: Option<String>,
    rejected_aggregator: RejectedAggregator,
    call_audit_queue: CallAuditQueue,
    catalog_cache: RwLock<HashMap<CatalogCacheKey, Option<Arc<CachedCatalog>>>>,
    catalog_rev: AtomicU64,
    schema_token_estimator: SchemaTokenEstimator,
    #[cfg(test)]
    catalog_upsert_count: AtomicU64,
    #[cfg(test)]
    catalog_db_read_count: AtomicU64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CatalogEntry {
    pub fingerprint: String,
    pub upstream: String,
    pub project: String,
    pub fetched_at: i64,
    pub server_info: Option<Implementation>,
    pub instructions: Option<String>,
    pub tools: Vec<Tool>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CallStatus {
    Ok,
    ToolError,
    Failed,
    Cancelled,
    Blocked,
}

impl CallStatus {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Ok => "ok",
            Self::ToolError => "tool_error",
            Self::Failed => "failed",
            Self::Cancelled => "cancelled",
            Self::Blocked => "blocked",
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CallRecord {
    pub id: i64,
    pub ts: i64,
    pub session_id: String,
    pub project: String,
    pub agent: String,
    pub upstream: String,
    pub tool: String,
    pub duration_ms: i64,
    pub status: String,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CallDetailRecord {
    pub id: i64,
    pub ts: i64,
    pub session_id: String,
    pub project: String,
    pub agent: String,
    pub upstream: String,
    pub tool: String,
    pub duration_ms: i64,
    pub status: String,
    pub error: Option<String>,
    pub request_json: Option<String>,
    pub response_json: Option<String>,
    pub request_bytes: Option<i64>,
    pub response_bytes: Option<i64>,
    pub request_truncated: bool,
    pub response_truncated: bool,
}

#[derive(Debug, Clone)]
pub(crate) struct PreparedPayload {
    pub json: String,
    pub original_bytes: i64,
    pub truncated: bool,
}

#[derive(Debug, Clone)]
pub struct NewCallRecord<'a> {
    pub session_id: &'a str,
    pub project: &'a str,
    pub agent: &'a str,
    pub upstream: &'a str,
    pub tool: &'a str,
    pub duration_ms: i64,
    pub status: CallStatus,
    pub error: Option<&'a str>,
    pub request_json: Option<&'a str>,
    pub response_json: Option<&'a str>,
    pub request_bytes: Option<i64>,
    pub response_bytes: Option<i64>,
    pub request_truncated: bool,
    pub response_truncated: bool,
}

#[derive(Debug, Clone, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct SessionRecord {
    pub id: String,
    pub project: String,
    pub agent: String,
    pub client_name: String,
    pub client_version: String,
    pub started_at: i64,
    pub ended_at: Option<i64>,
    pub end_reason: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct RejectedSummary {
    pub kind: String,
    pub detail: String,
    pub count: i64,
    pub last_ts: i64,
}

#[derive(Debug, Clone, Default, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct CountPair {
    pub total: i64,
    pub failed: i64,
}

#[derive(Debug, Clone, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct UsageGroupRow {
    pub project: String,
    pub agent: String,
    pub upstream: String,
    pub total: i64,
    pub failed: i64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolStatRow {
    pub tool: String,
    pub total: i64,
    pub failed: i64,
}

/// Raw last-seen timestamp row aggregated per client and project.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ClientLastSeenRow {
    /// Client identifier or name.
    pub agent: String,
    /// Project scope identifier.
    pub project: String,
    /// Last-active Unix timestamp in seconds.
    pub last_ts: i64,
}

/// Applies standard SQLite connection pragmas.
fn configure_connection(conn: &Connection, set_wal: bool) -> rusqlite::Result<()> {
    conn.pragma_update(None, "busy_timeout", 5000)?;
    if set_wal {
        conn.pragma_update(None, "journal_mode", "WAL")?;
    }
    conn.pragma_update(None, "synchronous", "NORMAL")?;
    conn.pragma_update(None, "foreign_keys", "ON")?;
    Ok(())
}

impl ZevanStore {
    pub fn open(path: &Path) -> ZevanResult<Self> {
        Self::open_with_estimator(path, |_| 0)
    }

    /// Opens the store with a custom tool schema token estimator.
    pub fn open_with_estimator(
        path: &Path,
        schema_token_estimator: SchemaTokenEstimator,
    ) -> ZevanResult<Self> {
        // Probe existing database user_version read-only first; keep read-only if newer than supported
        if path.exists() {
            let probe_conn = Connection::open_with_flags(
                path,
                OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
            )?;
            let existing_ver: i64 =
                probe_conn.pragma_query_value(None, "user_version", |r| r.get(0))?;
            if existing_ver > CURRENT_DB_VERSION as i64 {
                configure_connection(&probe_conn, false)?;
                let notice = format!(
                    "database version v{existing_ver} is newer than supported v{CURRENT_DB_VERSION}; opened read-only and audit writes paused"
                );
                tracing::warn!("{notice}");
                return Ok(Self {
                    write_conn: None,
                    read_conn: Mutex::new(probe_conn),
                    db_schema_version: existing_ver as u32,
                    read_only_notice: Some(notice),
                    rejected_aggregator: RejectedAggregator::default(),
                    call_audit_queue: CallAuditQueue::default(),
                    catalog_cache: RwLock::new(HashMap::new()),
                    catalog_rev: AtomicU64::new(0),
                    schema_token_estimator,
                    #[cfg(test)]
                    catalog_upsert_count: AtomicU64::new(0),
                    #[cfg(test)]
                    catalog_db_read_count: AtomicU64::new(0),
                });
            }
        }

        let mut write_conn = Connection::open(path)?;
        configure_connection(&write_conn, true)?;
        Migrations::from_slice(DB_MIGRATIONS)
            .to_latest(&mut write_conn)
            .map_err(|err| ZevanError::Storage(format!("database migration failed: {err}")))?;

        let read_conn = Connection::open_with_flags(
            path,
            OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
        )?;
        configure_connection(&read_conn, true)?;
        Ok(Self {
            write_conn: Some(Mutex::new(write_conn)),
            read_conn: Mutex::new(read_conn),
            db_schema_version: CURRENT_DB_VERSION as u32,
            read_only_notice: None,
            rejected_aggregator: RejectedAggregator::default(),
            call_audit_queue: CallAuditQueue::default(),
            catalog_cache: RwLock::new(HashMap::new()),
            catalog_rev: AtomicU64::new(0),
            schema_token_estimator,
            #[cfg(test)]
            catalog_upsert_count: AtomicU64::new(0),
            #[cfg(test)]
            catalog_db_read_count: AtomicU64::new(0),
        })
    }

    /// Returns whether the store opened in read-only mode due to a newer schema version.
    pub fn is_read_only(&self) -> bool {
        self.write_conn.is_none()
    }

    /// Returns the `user_version` of the opened database.
    pub fn db_schema_version(&self) -> u32 {
        self.db_schema_version
    }

    /// Returns the read-only downgrade notice message, if any.
    pub fn read_only_notice(&self) -> Option<&str> {
        self.read_only_notice.as_deref()
    }

    /// Marks dangling open sessions from a prior unclean exit as `server_restart`.
    pub fn close_dangling_sessions(&self) -> ZevanResult<()> {
        let Some(ref lock) = self.write_conn else {
            return Ok(());
        };
        let now = Utc::now().timestamp();
        let conn = lock.lock();
        conn.execute(
            "UPDATE sessions SET ended_at = ?1, end_reason = 'server_restart' WHERE ended_at IS NULL",
            params![now],
        )?;
        Ok(())
    }

    pub fn upsert_catalog(&self, entry: &CatalogEntry) -> ZevanResult<()> {
        let Some(ref lock) = self.write_conn else {
            return Ok(());
        };
        let server_info_json = entry
            .server_info
            .as_ref()
            .map(serde_json::to_string)
            .transpose()?;
        let canonical_tools = canonicalize_tools(&entry.tools);
        let tools_json = serde_json::to_string(&canonical_tools)?;
        {
            let conn = lock.lock();
            conn.execute(
                "INSERT INTO catalog (fingerprint, upstream, project, fetched_at, server_info, instructions, tools)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
                 ON CONFLICT(upstream, project, fingerprint) DO UPDATE SET
                    fetched_at = excluded.fetched_at,
                    server_info = excluded.server_info,
                    instructions = excluded.instructions,
                    tools = excluded.tools",
                params![
                    entry.fingerprint,
                    entry.upstream,
                    entry.project,
                    entry.fetched_at,
                    server_info_json,
                    entry.instructions,
                    tools_json,
                ],
            )?;
            // Invalidate the matching catalog cache entry and bump catalog_rev while holding the DB lock
            let mut cache = self.catalog_cache.write();
            cache.remove(&(
                entry.upstream.clone(),
                entry.project.clone(),
                entry.fingerprint.clone(),
            ));
            self.catalog_rev.fetch_add(1, Ordering::AcqRel);
        }
        #[cfg(test)]
        self.catalog_upsert_count.fetch_add(1, Ordering::Relaxed);
        Ok(())
    }

    /// Returns the monotonically increasing catalog revision counter.
    pub fn catalog_rev(&self) -> u64 {
        self.catalog_rev.load(Ordering::Acquire)
    }

    /// Returns cumulative catalog upsert count for tests.
    #[cfg(test)]
    pub fn catalog_upsert_count(&self) -> u64 {
        self.catalog_upsert_count.load(Ordering::Relaxed)
    }

    /// Returns cumulative SQLite catalog fallback read count for tests.
    #[cfg(test)]
    pub fn catalog_db_read_count(&self) -> u64 {
        self.catalog_db_read_count.load(Ordering::Relaxed)
    }

    /// Queries a single raw upstream catalog entry from SQLite.
    fn query_catalog_entry(
        &self,
        upstream: &str,
        project: &str,
        fingerprint: &str,
    ) -> ZevanResult<Option<CatalogEntry>> {
        let row = {
            let conn = self.read_conn.lock();
            #[cfg(test)]
            self.catalog_db_read_count.fetch_add(1, Ordering::Relaxed);
            conn.query_row(
                "SELECT fingerprint, upstream, project, fetched_at, server_info, instructions, tools
                 FROM catalog
                 WHERE upstream = ?1 AND project = ?2 AND fingerprint = ?3",
                params![upstream, project, fingerprint],
                |r| {
                    Ok((
                        r.get::<_, String>(0)?,
                        r.get::<_, String>(1)?,
                        r.get::<_, String>(2)?,
                        r.get::<_, i64>(3)?,
                        r.get::<_, Option<String>>(4)?,
                        r.get::<_, Option<String>>(5)?,
                        r.get::<_, String>(6)?,
                    ))
                },
            )
            .optional()?
        };

        let Some((fp, up, proj, fetched_at, server_info_str, instructions, tools_str)) = row else {
            return Ok(None);
        };
        let server_info = server_info_str
            .as_deref()
            .map(serde_json::from_str)
            .transpose()?;
        let raw_tools: Vec<Tool> = serde_json::from_str(&tools_str)?;
        let tools = canonicalize_tools(&raw_tools);
        Ok(Some(CatalogEntry {
            fingerprint: fp,
            upstream: up,
            project: proj,
            fetched_at,
            server_info,
            instructions,
            tools,
        }))
    }

    /// Reads an upstream catalog through the in-memory cache with precomputed schema tokens.
    pub fn get_catalog_cached(
        &self,
        upstream: &str,
        project: &str,
        fingerprint: &str,
    ) -> ZevanResult<Option<Arc<CachedCatalog>>> {
        let key = (
            upstream.to_string(),
            project.to_string(),
            fingerprint.to_string(),
        );
        if let Some(hit) = self.catalog_cache.read().get(&key) {
            return Ok(hit.clone());
        }

        let rev_before = self.catalog_rev.load(Ordering::Acquire);
        let entry = self.query_catalog_entry(upstream, project, fingerprint)?;

        // Compute tool schema token estimates after releasing the SQLite lock
        let estimator = self.schema_token_estimator;
        let cached = entry.map(|entry| {
            let schema_tokens = entry.tools.iter().map(estimator).collect();
            Arc::new(CachedCatalog::from_entry(entry, schema_tokens))
        });

        // Populate the in-memory cache only if no concurrent catalog write occurred
        let mut cache = self.catalog_cache.write();
        if self.catalog_rev.load(Ordering::Acquire) == rev_before {
            cache.insert(key, cached.clone());
        }
        Ok(cached)
    }

    pub fn get_catalog(
        &self,
        upstream: &str,
        project: &str,
        fingerprint: &str,
    ) -> ZevanResult<Option<CatalogEntry>> {
        Ok(self
            .get_catalog_cached(upstream, project, fingerprint)?
            .map(|c| c.entry.clone()))
    }

    /// Retains only catalog cache entries matching valid fingerprints, freeing stale entries.
    pub fn retain_catalog_cache<F>(&self, mut keep: F)
    where
        F: FnMut(&str, &str, &str) -> bool,
    {
        self.catalog_cache
            .write()
            .retain(|(upstream, project, fp), _| keep(upstream, project, fp));
    }

    pub fn record_session_start(
        &self,
        id: &str,
        project: &str,
        agent: &str,
        client_name: &str,
        client_version: &str,
    ) -> ZevanResult<()> {
        let Some(ref lock) = self.write_conn else {
            return Ok(());
        };
        let now = Utc::now().timestamp();
        let conn = lock.lock();
        conn.execute(
            "INSERT OR REPLACE INTO sessions (id, project, agent, client_name, client_version, started_at, ended_at, end_reason)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, NULL, NULL)",
            params![id, project, agent, client_name, client_version, now],
        )?;
        Ok(())
    }

    pub fn record_session_end(&self, id: &str, reason: &str) -> ZevanResult<()> {
        let Some(ref lock) = self.write_conn else {
            return Ok(());
        };
        let now = Utc::now().timestamp();
        let conn = lock.lock();
        conn.execute(
            "UPDATE sessions SET ended_at = ?2, end_reason = ?3 WHERE id = ?1 AND ended_at IS NULL",
            params![id, now, reason],
        )?;
        Ok(())
    }

    /// Queries latest activity timestamps per `(agent, project)` across `calls` and `sessions`.
    pub fn latest_client_last_seen(&self) -> ZevanResult<Vec<ClientLastSeenRow>> {
        self.flush_pending_calls_if_any();
        let conn = self.read_conn.lock();
        let mut stmt = conn.prepare(
            "SELECT agent, project, MAX(last_ts) AS max_ts
             FROM (
                 SELECT agent, project, ts AS last_ts FROM calls
                 UNION ALL
                 SELECT agent, project, COALESCE(ended_at, started_at) AS last_ts FROM sessions
             )
             GROUP BY agent, project",
        )?;
        let rows = stmt.query_map([], |r| {
            Ok(ClientLastSeenRow {
                agent: r.get(0)?,
                project: r.get(1)?,
                last_ts: r.get(2)?,
            })
        })?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row?);
        }
        Ok(out)
    }

    pub fn list_recent_sessions(&self, limit: usize) -> ZevanResult<Vec<SessionRecord>> {
        let conn = self.read_conn.lock();
        let mut stmt = conn.prepare(
            "SELECT id, project, agent, client_name, client_version, started_at, ended_at, end_reason
             FROM sessions ORDER BY started_at DESC LIMIT ?1",
        )?;
        let rows = stmt.query_map(params![limit as i64], |r| {
            Ok(SessionRecord {
                id: r.get(0)?,
                project: r.get(1)?,
                agent: r.get(2)?,
                client_name: r.get(3)?,
                client_version: r.get(4)?,
                started_at: r.get(5)?,
                ended_at: r.get(6)?,
                end_reason: r.get(7)?,
            })
        })?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row?);
        }
        Ok(out)
    }

    /// Lists distinct observed raw `clientInfo.name` values.
    pub fn list_distinct_client_names(&self) -> ZevanResult<Vec<String>> {
        let conn = self.read_conn.lock();
        let mut stmt = conn.prepare(
            "SELECT DISTINCT client_name FROM sessions WHERE client_name != '' ORDER BY client_name ASC",
        )?;
        let rows = stmt.query_map([], |r| r.get::<_, String>(0))?;
        let mut out = Vec::new();
        for r in rows {
            out.push(r?);
        }
        Ok(out)
    }

    /// Enqueues a call audit record into the bounded buffer for batched background persistence.
    pub(crate) fn enqueue_call(&self, rec: OwnedCallRecord) -> bool {
        if self.write_conn.is_none() {
            return false;
        }
        self.call_audit_queue.enqueue(rec)
    }

    /// Returns the notification handle signaled when call audit records are enqueued.
    pub(crate) fn call_audit_notifier(&self) -> Arc<tokio::sync::Notify> {
        self.call_audit_queue.notifier()
    }

    /// Flushes all queued call audit records to SQLite in a single transaction.
    pub fn flush_call_audit(&self) -> ZevanResult<usize> {
        let batch = self.call_audit_queue.drain();
        if batch.is_empty() {
            return Ok(0);
        }
        let Some(ref lock) = self.write_conn else {
            return Ok(0);
        };
        let mut conn = lock.lock();
        let tx = conn.transaction()?;
        {
            let mut stmt = tx.prepare(
                "INSERT INTO calls (
                    ts, session_id, project, agent, upstream, tool, duration_ms, status, error,
                    request_json, response_json, request_bytes, response_bytes,
                    request_truncated, response_truncated
                 )
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15)",
            )?;
            for rec in &batch {
                stmt.execute(params![
                    rec.ts,
                    rec.session_id,
                    rec.project,
                    rec.agent,
                    rec.upstream,
                    rec.tool,
                    rec.duration_ms,
                    rec.status.as_str(),
                    rec.error,
                    rec.request_json,
                    rec.response_json,
                    rec.request_bytes,
                    rec.response_bytes,
                    i64::from(rec.request_truncated),
                    i64::from(rec.response_truncated),
                ])?;
            }
        }
        tx.commit()?;
        Ok(batch.len())
    }

    fn flush_pending_calls_if_any(&self) {
        if !self.call_audit_queue.is_empty() {
            let _ = self.flush_call_audit();
        }
    }

    pub fn record_call(&self, rec: &NewCallRecord<'_>) -> ZevanResult<()> {
        let Some(ref lock) = self.write_conn else {
            return Ok(());
        };
        let now = Utc::now().timestamp();
        let truncated_err = rec.error.map(truncate_error_1kb);
        let conn = lock.lock();
        conn.execute(
            "INSERT INTO calls (
                ts, session_id, project, agent, upstream, tool, duration_ms, status, error,
                request_json, response_json, request_bytes, response_bytes,
                request_truncated, response_truncated
             )
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15)",
            params![
                now,
                rec.session_id,
                rec.project,
                rec.agent,
                rec.upstream,
                rec.tool,
                rec.duration_ms,
                rec.status.as_str(),
                truncated_err,
                rec.request_json,
                rec.response_json,
                rec.request_bytes,
                rec.response_bytes,
                i64::from(rec.request_truncated),
                i64::from(rec.response_truncated),
            ],
        )?;
        Ok(())
    }

    pub(crate) fn query_calls(&self, filter: &CallFilter) -> ZevanResult<Vec<CallRecord>> {
        self.flush_pending_calls_if_any();
        let limit = filter.limit.unwrap_or(100).clamp(1, 1000) as i64;
        let compiled = CompiledCallWhere::from_filter(filter)?;
        let limit_idx = compiled.params.len() + 1;
        let mut query_params = compiled.params;
        query_params.push(SqlValue::Integer(limit));

        let conn = self.read_conn.lock();
        let sql = format!(
            "SELECT id, ts, session_id, project, agent, upstream, tool, duration_ms, status, error
             FROM calls
             {}
             ORDER BY ts DESC, id DESC
             LIMIT ?{limit_idx}",
            compiled.sql
        );
        let mut stmt = conn.prepare(&sql)?;
        let rows = stmt.query_map(params_from_iter(query_params.iter()), map_call_record_row)?;
        let mut out = Vec::new();
        for r in rows {
            out.push(r?);
        }
        Ok(out)
    }

    /// Queries total count and OFFSET/LIMIT page of call records matching the filter.
    /// Clamps out-of-range page numbers to the last page or page 1.
    pub(crate) fn query_calls_page(&self, filter: &CallFilter) -> ZevanResult<CallPage> {
        self.flush_pending_calls_if_any();
        let compiled = CompiledCallWhere::from_filter(filter)?;
        let requested_page = filter.page.unwrap_or(1).max(1);
        let page_size = filter
            .page_size
            .unwrap_or(DEFAULT_CALL_PAGE_SIZE)
            .clamp(1, MAX_CALL_PAGE_SIZE);

        let conn = self.read_conn.lock();
        let status_counts = query_status_counts(&conn, filter)?;
        let total = match resolve_total_from_status_counts(&status_counts, filter.status.as_deref())
        {
            Some(derived) => derived,
            None => {
                let count_sql = format!("SELECT COUNT(*) FROM calls {}", compiled.sql);
                let total_i64: i64 =
                    conn.query_row(&count_sql, params_from_iter(compiled.params.iter()), |r| {
                        r.get(0)
                    })?;
                total_i64.max(0) as u64
            }
        };
        if total == 0 {
            return Ok(CallPage {
                items: Vec::new(),
                total: 0,
                page: 1,
                page_size,
                total_pages: 0,
                status_counts,
            });
        }

        let total_pages = total.div_ceil(page_size as u64) as usize;
        let page = requested_page.min(total_pages);
        let offset = ((page - 1) as u64).saturating_mul(page_size as u64) as i64;

        let limit_idx = compiled.params.len() + 1;
        let offset_idx = compiled.params.len() + 2;
        let mut list_params = compiled.params;
        list_params.push(SqlValue::Integer(page_size as i64));
        list_params.push(SqlValue::Integer(offset));

        let list_sql = format!(
            "SELECT id, ts, session_id, project, agent, upstream, tool, duration_ms, status, error
             FROM calls
             {}
             ORDER BY ts DESC, id DESC
             LIMIT ?{limit_idx} OFFSET ?{offset_idx}",
            compiled.sql
        );
        let mut stmt = conn.prepare(&list_sql)?;
        let rows = stmt.query_map(params_from_iter(list_params.iter()), map_call_record_row)?;
        let mut items = Vec::with_capacity(page_size);
        for r in rows {
            items.push(r?);
        }
        Ok(CallPage {
            items,
            total,
            page,
            page_size,
            total_pages,
            status_counts,
        })
    }

    /// Fetches a single call detail record and its redacted truncated payloads by ID.
    pub fn get_call_by_id(&self, id: i64) -> ZevanResult<Option<CallDetailRecord>> {
        self.flush_pending_calls_if_any();
        let conn = self.read_conn.lock();
        let row = conn
            .query_row(
                "SELECT id, ts, session_id, project, agent, upstream, tool, duration_ms, status, error,
                        request_json, response_json, request_bytes, response_bytes,
                        request_truncated, response_truncated
                 FROM calls
                 WHERE id = ?1",
                params![id],
                |r| {
                    Ok(CallDetailRecord {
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
                        request_json: r.get(10)?,
                        response_json: r.get(11)?,
                        request_bytes: r.get(12)?,
                        response_bytes: r.get(13)?,
                        request_truncated: r.get::<_, i64>(14)? != 0,
                        response_truncated: r.get::<_, i64>(15)? != 0,
                    })
                },
            )
            .optional()?;
        Ok(row)
    }

    pub fn count_calls_since(&self, since_ts: i64) -> ZevanResult<CountPair> {
        self.flush_pending_calls_if_any();
        let conn = self.read_conn.lock();
        let pair = conn.query_row(
            "SELECT COUNT(*), COALESCE(SUM(CASE WHEN status IN ('tool_error', 'failed') THEN 1 ELSE 0 END), 0)
             FROM calls
             WHERE ts >= ?1
               AND status != 'blocked'
               AND upstream != ''
               AND upstream != 'zevan'",
            params![since_ts],
            |r| {
                Ok(CountPair {
                    total: r.get(0)?,
                    failed: r.get(1)?,
                })
            },
        )?;
        Ok(pair)
    }

    pub fn usage_breakdown_since(&self, since_ts: i64) -> ZevanResult<Vec<UsageGroupRow>> {
        self.flush_pending_calls_if_any();
        let conn = self.read_conn.lock();
        let mut stmt = conn.prepare(
            "SELECT project, agent, upstream,
                    COUNT(*) AS total,
                    COALESCE(SUM(CASE WHEN status IN ('tool_error', 'failed') THEN 1 ELSE 0 END), 0) AS failed
             FROM calls
             WHERE ts >= ?1
               AND status != 'blocked'
               AND upstream != ''
               AND upstream != 'zevan'
             GROUP BY project, agent, upstream
             ORDER BY total DESC",
        )?;
        let rows = stmt.query_map(params![since_ts], |r| {
            Ok(UsageGroupRow {
                project: r.get(0)?,
                agent: r.get(1)?,
                upstream: r.get(2)?,
                total: r.get(3)?,
                failed: r.get(4)?,
            })
        })?;
        let mut out = Vec::new();
        for r in rows {
            out.push(r?);
        }
        Ok(out)
    }

    /// Aggregates per-tool call counts for an upstream while excluding specified projects.
    pub fn tool_stats_for_upstream_excluding(
        &self,
        upstream: &str,
        project_filter: Option<&str>,
        excluded_projects: &[String],
        since_ts: i64,
    ) -> ZevanResult<Vec<ToolStatRow>> {
        self.flush_pending_calls_if_any();
        let mut sql = String::from(
            "SELECT tool,
                    COUNT(*) AS total,
                    COALESCE(SUM(CASE WHEN status IN ('tool_error', 'failed') THEN 1 ELSE 0 END), 0) AS failed
             FROM calls
             WHERE upstream COLLATE NOCASE = ?1
               AND ts >= ?2
               AND status != 'blocked'
               AND upstream != 'zevan'",
        );
        let mut query_params: Vec<SqlValue> = vec![
            SqlValue::Text(upstream.to_string()),
            SqlValue::Integer(since_ts),
        ];
        if let Some(proj) = project_filter {
            query_params.push(SqlValue::Text(proj.to_string()));
            sql.push_str(&format!(
                " AND project COLLATE NOCASE = ?{}",
                query_params.len()
            ));
        }
        let excluded = collect_normalized_terms(excluded_projects);
        if !excluded.is_empty() {
            let placeholders = CompiledCallWhere::push_text_in(&mut query_params, &excluded);
            sql.push_str(&format!(
                " AND (project IS NULL OR project COLLATE NOCASE NOT IN ({placeholders}))"
            ));
        }
        sql.push_str(" GROUP BY tool ORDER BY total DESC");

        let conn = self.read_conn.lock();
        let mut stmt = conn.prepare(&sql)?;
        let rows = stmt.query_map(params_from_iter(query_params.iter()), |r| {
            Ok(ToolStatRow {
                tool: r.get(0)?,
                total: r.get(1)?,
                failed: r.get(2)?,
            })
        })?;
        let mut out = Vec::new();
        for r in rows {
            out.push(r?);
        }
        Ok(out)
    }

    /// Aggregates recent tool call frequencies per project and upstream.
    pub fn recent_project_tool_call_counts(
        &self,
        since_ts: i64,
    ) -> ZevanResult<HashMap<(String, String), HashMap<String, u64>>> {
        self.flush_pending_calls_if_any();
        let conn = self.read_conn.lock();
        let mut stmt = conn.prepare(
            "SELECT project, upstream, tool, COUNT(*) AS total
             FROM calls
             WHERE project != ''
               AND ts >= ?1
               AND status != 'blocked'
               AND upstream != ''
               AND upstream != 'zevan'
             GROUP BY project, upstream, tool",
        )?;
        let rows = stmt.query_map(params![since_ts], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, i64>(3)?,
            ))
        })?;
        let mut grouped: HashMap<(String, String), HashMap<String, u64>> = HashMap::new();
        for row in rows {
            let (project, upstream, tool, total) = row?;
            if total <= 0 {
                continue;
            }
            grouped
                .entry((project, upstream))
                .or_default()
                .insert(tool, total as u64);
        }
        Ok(grouped)
    }

    /// Records a rejected request into the in-memory aggregator for periodic or shutdown flushing.
    pub fn record_rejected(&self, kind: &str, detail: &str) -> ZevanResult<()> {
        if self.write_conn.is_none() {
            return Ok(());
        }
        self.rejected_aggregator.record(kind, detail);
        Ok(())
    }

    /// Flushes in-memory aggregated rejected request counts to SQLite and clears the buffer.
    pub fn flush_rejected(&self) -> ZevanResult<usize> {
        let entries = self.rejected_aggregator.drain_entries();
        if entries.is_empty() {
            return Ok(0);
        }
        let Some(ref lock) = self.write_conn else {
            return Ok(0);
        };
        let mut conn = lock.lock();
        let tx = conn.transaction()?;
        {
            let mut stmt = tx.prepare(
                "INSERT INTO rejected (ts, kind, detail, count, last_ts) VALUES (?1, ?2, ?3, ?4, ?5)",
            )?;
            for entry in &entries {
                stmt.execute(params![
                    entry.first_ts,
                    entry.kind,
                    entry.detail,
                    entry.count as i64,
                    entry.last_ts,
                ])?;
            }
        }
        tx.commit()?;
        Ok(entries.len())
    }

    /// Returns the count of pending in-memory rejected aggregation keys.
    pub fn pending_rejected_key_count(&self) -> usize {
        self.rejected_aggregator.len()
    }

    pub fn list_rejected_summary(
        &self,
        kind_filter: Option<&str>,
    ) -> ZevanResult<Vec<RejectedSummary>> {
        let mut merged: HashMap<(String, String), (i64, i64)> = HashMap::new();
        {
            let conn = self.read_conn.lock();
            let mut stmt = conn.prepare(
                "SELECT kind, detail, COALESCE(SUM(count), 0) AS cnt, MAX(COALESCE(last_ts, ts)) AS last_ts
                 FROM rejected
                 WHERE (?1 IS NULL OR kind = ?1)
                 GROUP BY kind, detail",
            )?;
            let rows = stmt.query_map(params![kind_filter], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, i64>(2)?,
                    r.get::<_, i64>(3)?,
                ))
            })?;
            for r in rows {
                let (kind, detail, cnt, last_ts) = r?;
                merged.insert((kind, detail), (cnt, last_ts));
            }
        }

        // Merge pending in-memory aggregated counts not yet flushed to SQLite
        for pending in self.rejected_aggregator.snapshot_entries(kind_filter) {
            merged
                .entry((pending.kind, pending.detail))
                .and_modify(|(cnt, ts)| {
                    *cnt = cnt.saturating_add(pending.count as i64);
                    *ts = (*ts).max(pending.last_ts);
                })
                .or_insert((pending.count as i64, pending.last_ts));
        }

        let mut out: Vec<RejectedSummary> = merged
            .into_iter()
            .map(|((kind, detail), (count, last_ts))| RejectedSummary {
                kind,
                detail,
                count,
                last_ts,
            })
            .collect();
        out.sort_by(|a, b| {
            b.last_ts
                .cmp(&a.last_ts)
                .then_with(|| a.kind.cmp(&b.kind))
                .then_with(|| a.detail.cmp(&b.detail))
        });
        out.truncate(50);
        Ok(out)
    }

    fn read_only_err(&self) -> ZevanError {
        ZevanError::ConfigNewerVersion(
            self.read_only_notice
                .clone()
                .unwrap_or_else(|| "database is in read-only mode".into()),
        )
    }

    pub fn clear_rejected(&self, kind: &str, detail: Option<&str>) -> ZevanResult<()> {
        self.rejected_aggregator.clear(kind, detail);
        let Some(ref lock) = self.write_conn else {
            return Err(self.read_only_err());
        };
        let conn = lock.lock();
        if let Some(d) = detail {
            let norm = normalize_rejected_detail(kind, d);
            conn.execute(
                "DELETE FROM rejected WHERE kind = ?1 AND (detail = ?2 OR detail = ?3)",
                params![kind, d, norm],
            )?;
        } else {
            conn.execute("DELETE FROM rejected WHERE kind = ?1", params![kind])?;
        }
        Ok(())
    }

    /// Prunes call audit records and rejected logs older than `retention_days`.
    pub fn prune_expired_records(&self, retention_days: u64) -> ZevanResult<usize> {
        if self.write_conn.is_none() {
            return Ok(0);
        }
        self.flush_pending_calls_if_any();
        let retention_secs = i64::try_from(retention_days.max(1))
            .unwrap_or(i64::MAX)
            .saturating_mul(86_400);
        let cutoff = Utc::now().timestamp().saturating_sub(retention_secs);
        let removed_calls = self.prune_table_in_batches("calls", cutoff)?;
        let _ = self.prune_table_in_batches("rejected", cutoff);
        Ok(removed_calls)
    }

    /// Deletes expired rows from a table in bounded-size per-batch transactions.
    fn prune_table_in_batches(&self, table: &str, cutoff: i64) -> ZevanResult<usize> {
        let Some(ref lock) = self.write_conn else {
            return Ok(0);
        };
        let sql = match table {
            "calls" => {
                "DELETE FROM calls WHERE id IN (SELECT id FROM calls WHERE ts < ?1 LIMIT ?2)"
            }
            "rejected" => {
                "DELETE FROM rejected WHERE id IN (SELECT id FROM rejected WHERE ts < ?1 LIMIT ?2)"
            }
            _ => return Ok(0),
        };
        let mut total_deleted = 0usize;
        loop {
            let mut conn = lock.lock();
            let tx = conn.transaction()?;
            let deleted = tx.execute(sql, params![cutoff, PRUNE_BATCH_SIZE])?;
            tx.commit()?;
            total_deleted += deleted;
            if deleted < PRUNE_BATCH_SIZE as usize {
                break;
            }
        }
        Ok(total_deleted)
    }

    /// Clears all historical call audit records and returns the number of deleted rows.
    /// Leaves configuration, sessions, tool catalogs, and rejected records untouched.
    pub fn clear_all_calls(&self) -> ZevanResult<u64> {
        if self.write_conn.is_none() {
            return Err(self.read_only_err());
        }
        let dropped = self.call_audit_queue.clear() as u64;
        let Some(ref lock) = self.write_conn else {
            unreachable!();
        };
        let conn = lock.lock();
        let deleted = conn.execute("DELETE FROM calls", [])?;
        Ok(deleted as u64 + dropped)
    }

    /// Migrates a renamed project ID atomically in a transaction and clears rejection records for the new ID.
    pub fn rename_project(&self, old_id: &str, new_id: &str) -> ZevanResult<()> {
        if old_id == new_id {
            return Ok(());
        }
        self.flush_pending_calls_if_any();
        self.rejected_aggregator
            .clear("unregistered_project", Some(new_id));
        let Some(ref lock) = self.write_conn else {
            return Err(self.read_only_err());
        };
        let mut conn = lock.lock();
        let tx = conn.transaction()?;
        // Clear any residual catalog rows belonging to the target project ID first
        tx.execute("DELETE FROM catalog WHERE project = ?1", params![new_id])?;
        tx.execute(
            "UPDATE catalog SET project = ?2 WHERE project = ?1",
            params![old_id, new_id],
        )?;
        tx.execute(
            "UPDATE calls SET project = ?2 WHERE project = ?1",
            params![old_id, new_id],
        )?;
        tx.execute(
            "UPDATE sessions SET project = ?2 WHERE project = ?1",
            params![old_id, new_id],
        )?;
        tx.execute(
            "DELETE FROM rejected WHERE kind = 'unregistered_project' AND detail = ?1",
            params![new_id],
        )?;
        tx.commit()?;
        // Invalidate cached catalog entries affected by the project rename and bump catalog_rev
        let mut cache = self.catalog_cache.write();
        cache.retain(|(_, scope, _), _| scope != old_id && scope != new_id);
        self.catalog_rev.fetch_add(1, Ordering::AcqRel);
        Ok(())
    }
}

/// Safely truncates a string to at most `max_bytes` on a UTF-8 character boundary.
pub(crate) fn truncate_utf8_bytes(s: &str, max_bytes: usize) -> (String, bool) {
    if s.len() <= max_bytes {
        return (s.to_string(), false);
    }
    let mut end = max_bytes;
    while end > 0 && !s.is_char_boundary(end) {
        end -= 1;
    }
    (s[..end].to_string(), true)
}

fn truncate_error_1kb(s: &str) -> String {
    truncate_utf8_bytes(s, MAX_ERROR_BYTES).0
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    impl<'a> NewCallRecord<'a> {
        /// Builds a baseline call record fixture for tests.
        pub(crate) fn for_test(status: CallStatus) -> Self {
            Self {
                session_id: "",
                project: "",
                agent: "",
                upstream: "",
                tool: "",
                duration_ms: 0,
                status,
                error: None,
                request_json: None,
                response_json: None,
                request_bytes: None,
                response_bytes: None,
                request_truncated: false,
                response_truncated: false,
            }
        }
    }

    /// Verifies fresh `calls` table schema and payload roundtrip.
    #[test]
    fn fresh_calls_table_has_final_schema_and_roundtrips() {
        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join("zevan.db");
        let store = ZevanStore::open(&db_path).unwrap();

        // Insert records with and without payloads
        store
            .record_call(&NewCallRecord {
                session_id: "s-basic",
                project: "",
                agent: "ZCode",
                upstream: "memory",
                tool: "find",
                duration_ms: 42,
                ..NewCallRecord::for_test(CallStatus::Ok)
            })
            .unwrap();
        store
            .record_call(&NewCallRecord {
                session_id: "s-payload",
                project: "demo-app",
                agent: "Claude Code",
                upstream: "memory",
                tool: "search",
                duration_ms: 15,
                request_json: Some("{\"q\":\"hello\"}"),
                response_json: Some("{\"ok\":true}"),
                request_bytes: Some(13),
                response_bytes: Some(11),
                request_truncated: true,
                response_truncated: false,
                ..NewCallRecord::for_test(CallStatus::Ok)
            })
            .unwrap();

        let page = store.query_calls_page(&CallFilter::default()).unwrap();
        assert_eq!(page.total, 2);

        let payload_detail = store
            .get_call_by_id(page.items[0].id)
            .unwrap()
            .expect("payload detail");
        assert_eq!(payload_detail.tool, "search");
        assert_eq!(
            payload_detail.request_json.as_deref(),
            Some("{\"q\":\"hello\"}")
        );
        assert_eq!(
            payload_detail.response_json.as_deref(),
            Some("{\"ok\":true}")
        );
        assert_eq!(payload_detail.request_bytes, Some(13));
        assert_eq!(payload_detail.response_bytes, Some(11));
        assert!(payload_detail.request_truncated);
        assert!(!payload_detail.response_truncated);

        let basic_detail = store
            .get_call_by_id(page.items[1].id)
            .unwrap()
            .expect("basic detail");
        assert_eq!(basic_detail.tool, "find");
        assert!(basic_detail.request_json.is_none());
        assert!(basic_detail.response_json.is_none());
        assert!(!basic_detail.request_truncated);
        assert!(!basic_detail.response_truncated);
    }

    #[test]
    fn truncate_utf8_bytes_keeps_char_boundary() {
        let big_text = "中文测试🚀".repeat(400);
        let (cut, truncated) = truncate_utf8_bytes(&big_text, MAX_ERROR_BYTES);
        assert!(truncated);
        assert!(cut.len() <= MAX_ERROR_BYTES);
        assert!(std::str::from_utf8(cut.as_bytes()).is_ok());
    }

    #[test]
    fn query_calls_exact_multi_value_and_global_filters_work() {
        let dir = tempfile::tempdir().unwrap();
        let store = ZevanStore::open(&dir.path().join("zevan.db")).unwrap();

        let mk = |project: &'static str,
                  agent: &'static str,
                  upstream: &'static str,
                  status: CallStatus| {
            store
                .record_call(&NewCallRecord {
                    session_id: "s1",
                    project,
                    agent,
                    upstream,
                    tool: "t1",
                    duration_ms: 10,
                    ..NewCallRecord::for_test(status)
                })
                .unwrap();
        };

        mk("", "ZCode", "memory", CallStatus::Ok);
        mk("", "zcode-cli", "context7", CallStatus::ToolError);
        mk(
            "Alpha-App",
            "Claude Code",
            "memory-http",
            CallStatus::Failed,
        );
        mk("beta", "Codex", "github", CallStatus::Cancelled);
        mk("beta", "Team, Inc.", "github", CallStatus::Ok);

        // Explicit global toggle matches only empty project scope
        assert_eq!(
            store
                .query_calls(&CallFilter {
                    include_global: true,
                    ..Default::default()
                })
                .unwrap()
                .len(),
            2
        );
        // Case-insensitive exact project matching and explicit union with global
        assert_eq!(
            store
                .query_calls(&CallFilter {
                    projects: vec!["alpha-app".into()],
                    ..Default::default()
                })
                .unwrap()
                .len(),
            1
        );
        assert_eq!(
            store
                .query_calls(&CallFilter {
                    include_global: true,
                    projects: vec!["alpha-app".into()],
                    ..Default::default()
                })
                .unwrap()
                .len(),
            3
        );
        // Named project `__global__` does not alias the empty global project
        assert_eq!(
            store
                .query_calls(&CallFilter {
                    projects: vec!["__global__".into()],
                    ..Default::default()
                })
                .unwrap()
                .len(),
            0
        );
        // Case-insensitive multi-select client matching preserves comma-containing token names
        assert_eq!(
            store
                .query_calls(&CallFilter {
                    clients: vec!["ZCODE".into(), "zcode-cli".into()],
                    ..Default::default()
                })
                .unwrap()
                .len(),
            2
        );
        assert_eq!(
            store
                .query_calls(&CallFilter {
                    clients: vec!["Team, Inc.".into()],
                    ..Default::default()
                })
                .unwrap()
                .len(),
            1
        );
        // Case-insensitive multi-select upstream name matching
        assert_eq!(
            store
                .query_calls(&CallFilter {
                    upstreams: vec!["Memory".into(), "memory-http".into()],
                    ..Default::default()
                })
                .unwrap()
                .len(),
            2
        );
        // Combined filter: global + zcode + memory + ok
        let combined = store
            .query_calls(&CallFilter {
                include_global: true,
                clients: vec!["zcode".into()],
                upstreams: vec!["memory".into()],
                status: Some("ok".into()),
                ..Default::default()
            })
            .unwrap();
        assert_eq!(combined.len(), 1);
        assert_eq!(combined[0].agent, "ZCode");

        // Exceeding the bind parameter cap returns a Validation error
        let too_many_clients: Vec<String> = (0..=MAX_CALL_FILTER_BIND_PARAMS)
            .map(|idx| format!("client-{idx}"))
            .collect();
        let err = store
            .query_calls(&CallFilter {
                clients: too_many_clients,
                ..Default::default()
            })
            .unwrap_err();
        assert!(matches!(err, ZevanError::Validation(_)));

        // Backdate one record by 48 hours to verify `since` filtering
        let now = Utc::now().timestamp();
        {
            let conn = store.write_conn.as_ref().unwrap().lock();
            conn.execute(
                "UPDATE calls SET ts = ?1 WHERE project = 'beta'",
                params![now - 48 * 3600],
            )
            .unwrap();
        }
        let recent_24h = store
            .query_calls(&CallFilter {
                since: Some(now - 24 * 3600),
                ..Default::default()
            })
            .unwrap();
        assert_eq!(recent_24h.len(), 3);
        assert!(recent_24h.iter().all(|r| r.project != "beta"));
        assert_eq!(
            store
                .query_calls(&CallFilter {
                    status: Some("cancelled".into()),
                    since: Some(now - 24 * 3600),
                    ..Default::default()
                })
                .unwrap()
                .len(),
            0
        );
    }

    #[test]
    fn rename_project_migrates_catalog_calls_sessions_and_clears_rejected() {
        let dir = tempfile::tempdir().unwrap();
        let store = ZevanStore::open(&dir.path().join("zevan.db")).unwrap();

        store
            .upsert_catalog(&CatalogEntry {
                fingerprint: "fp1".into(),
                upstream: "u1".into(),
                project: "nova".into(),
                fetched_at: 100,
                server_info: None,
                instructions: Some("inst".into()),
                tools: vec![],
            })
            .unwrap();
        store
            .record_session_start("sess-1", "nova", "claude-code", "claude-code", "1.0")
            .unwrap();
        store
            .record_call(&NewCallRecord {
                session_id: "sess-1",
                project: "nova",
                agent: "claude-code",
                upstream: "u1",
                tool: "ping",
                duration_ms: 12,
                ..NewCallRecord::for_test(CallStatus::Ok)
            })
            .unwrap();
        store
            .record_rejected("unregistered_project", "NOVA")
            .unwrap();

        store.rename_project("nova", "NOVA").unwrap();

        assert!(store.get_catalog("u1", "nova", "fp1").unwrap().is_none());
        assert!(store.get_catalog("u1", "NOVA", "fp1").unwrap().is_some());
        let calls = store.query_calls(&CallFilter::default()).unwrap();
        assert_eq!(calls.len(), 1);
        assert_eq!(calls[0].project, "NOVA");
        let sessions = store.list_recent_sessions(10).unwrap();
        assert_eq!(sessions[0].project, "NOVA");
        assert!(
            store
                .list_rejected_summary(Some("unregistered_project"))
                .unwrap()
                .is_empty()
        );
    }

    #[test]
    fn query_calls_page_pagination_and_clamping_work() {
        let dir = tempfile::tempdir().unwrap();
        let store = ZevanStore::open(&dir.path().join("zevan.db")).unwrap();

        // Requesting a high page on an empty table clamps to page 1 with total=0
        let empty = store
            .query_calls_page(&CallFilter {
                page: Some(5),
                page_size: Some(20),
                ..Default::default()
            })
            .unwrap();
        assert_eq!(empty.total, 0);
        assert_eq!(empty.page, 1);
        assert_eq!(empty.page_size, 20);
        assert_eq!(empty.total_pages, 0);
        assert!(empty.items.is_empty());

        // Insert 23 records: 15 for alpha and 8 for global
        for idx in 1..=23_usize {
            let (project, status) = if idx <= 15 {
                let st = if idx <= 6 {
                    CallStatus::Ok
                } else {
                    CallStatus::Failed
                };
                ("alpha", st)
            } else {
                ("", CallStatus::Ok)
            };
            let tool = format!("t-{idx:02}");
            store
                .record_call(&NewCallRecord {
                    session_id: "s-page",
                    project,
                    agent: "ZCode",
                    upstream: "memory",
                    tool: &tool,
                    duration_ms: idx as i64,
                    ..NewCallRecord::for_test(status)
                })
                .unwrap();
        }

        // Default page 1 returns 20 rows ordered by ts DESC, id DESC
        let p1 = store.query_calls_page(&CallFilter::default()).unwrap();
        assert_eq!(p1.total, 23);
        assert_eq!(p1.page, 1);
        assert_eq!(p1.page_size, DEFAULT_CALL_PAGE_SIZE);
        assert_eq!(p1.total_pages, 2);
        assert_eq!(p1.items.len(), 20);
        assert_eq!(p1.items[0].tool, "t-23");
        assert_eq!(p1.items[19].tool, "t-04");

        // Page 2 returns the remaining 3 rows with no overlap or gaps
        let p2 = store
            .query_calls_page(&CallFilter {
                page: Some(2),
                page_size: Some(20),
                ..Default::default()
            })
            .unwrap();
        assert_eq!(p2.total, 23);
        assert_eq!(p2.page, 2);
        assert_eq!(p2.total_pages, 2);
        assert_eq!(p2.items.len(), 3);
        assert_eq!(p2.items[0].tool, "t-03");
        assert_eq!(p2.items[2].tool, "t-01");

        // Page numbers beyond total pages clamp to the last page
        let clamped = store
            .query_calls_page(&CallFilter {
                page: Some(10),
                page_size: Some(20),
                ..Default::default()
            })
            .unwrap();
        assert_eq!(clamped.page, 2);
        assert_eq!(clamped.items.len(), 3);

        // Verify failed alpha records paginate as 3 pages of 4 items
        let filtered = store
            .query_calls_page(&CallFilter {
                projects: vec!["alpha".into()],
                status: Some("failed".into()),
                page: Some(3),
                page_size: Some(4),
                ..Default::default()
            })
            .unwrap();
        assert_eq!(filtered.total, 9);
        assert_eq!(filtered.page, 3);
        assert_eq!(filtered.page_size, 4);
        assert_eq!(filtered.total_pages, 3);
        assert_eq!(filtered.items.len(), 1);
        assert_eq!(filtered.items[0].tool, "t-07");

        // Clamp page=0 and oversized page_size=500 into valid bounds
        let bounded = store
            .query_calls_page(&CallFilter {
                page: Some(0),
                page_size: Some(500),
                ..Default::default()
            })
            .unwrap();
        assert_eq!(bounded.page, 1);
        assert_eq!(bounded.page_size, MAX_CALL_PAGE_SIZE);
        assert_eq!(bounded.items.len(), 23);
    }

    /// Verifies blocked and built-in meta-tool calls filter cleanly and stay excluded from upstream metrics.
    #[test]
    fn blocked_and_builtin_calls_filter_and_exclude_from_upstream_metrics() {
        let dir = tempfile::tempdir().unwrap();
        let store = ZevanStore::open(&dir.path().join("zevan.db")).unwrap();

        let mk =
            |project: &str, upstream: &str, tool: &str, status: CallStatus, err: Option<&str>| {
                store
                    .record_call(&NewCallRecord {
                        session_id: "s-1",
                        project,
                        agent: "Claude Code",
                        upstream,
                        tool,
                        duration_ms: 8,
                        error: err,
                        request_json: Some("{\"project\":\"alpha\"}"),
                        request_bytes: Some(19),
                        ..NewCallRecord::for_test(status)
                    })
                    .unwrap();
            };

        mk("alpha", "sqlkit", "query_rows", CallStatus::Ok, None);
        mk(
            "alpha",
            "sqlkit",
            "bad_sql",
            CallStatus::ToolError,
            Some("syntax error"),
        );
        mk(
            "alpha",
            "sqlkit",
            "drop_db",
            CallStatus::Blocked,
            Some("命中黑名单"),
        );
        mk(
            "alpha",
            "",
            "ghost_tool",
            CallStatus::Blocked,
            Some("未找到工具"),
        );
        mk("alpha", "zevan", "zevan__use_project", CallStatus::Ok, None);
        mk(
            "alpha",
            "zevan",
            "zevan__call_tool",
            CallStatus::ToolError,
            Some("缺少参数"),
        );

        // Verify paginated filtering by blocked status
        let blocked_page = store
            .query_calls_page(&CallFilter {
                status: Some("blocked".into()),
                ..Default::default()
            })
            .unwrap();
        assert_eq!(blocked_page.total, 2);
        assert!(blocked_page.items.iter().all(|c| c.status == "blocked"));

        // Verify upstream metrics exclude blocked and built-in call records
        let since = Utc::now().timestamp() - 60;
        let counts = store.count_calls_since(since).unwrap();
        assert_eq!(counts.total, 2);
        assert_eq!(counts.failed, 1);

        let breakdown = store.usage_breakdown_since(since).unwrap();
        assert_eq!(breakdown.len(), 1);
        assert_eq!(breakdown[0].upstream, "sqlkit");
        assert_eq!(breakdown[0].total, 2);
        assert_eq!(breakdown[0].failed, 1);

        let tool_stats = store
            .tool_stats_for_upstream_excluding("sqlkit", Some("alpha"), &[], since)
            .unwrap();
        assert_eq!(tool_stats.len(), 2);
        assert!(!tool_stats.iter().any(|r| r.tool == "drop_db"));

        let freq = store.recent_project_tool_call_counts(since).unwrap();
        let sqlkit_freq = freq.get(&("alpha".into(), "sqlkit".into())).unwrap();
        assert_eq!(sqlkit_freq.get("query_rows"), Some(&1));
        assert_eq!(sqlkit_freq.get("bad_sql"), Some(&1));
        assert!(!sqlkit_freq.contains_key("drop_db"));
        assert!(!freq.contains_key(&("alpha".into(), "zevan".into())));
    }

    /// Verifies persisted call error messages are truncated to 1 KiB.
    #[test]
    fn record_call_truncates_long_error_to_1kb() {
        let dir = tempfile::tempdir().unwrap();
        let store = ZevanStore::open(&dir.path().join("zevan.db")).unwrap();

        let long_err = "错误消息".repeat(400);
        store
            .record_call(&NewCallRecord {
                session_id: "s-trunc",
                project: "",
                agent: "claude-code",
                upstream: "remote",
                tool: "ping",
                duration_ms: 5,
                error: Some(&long_err),
                ..NewCallRecord::for_test(CallStatus::Failed)
            })
            .unwrap();

        let rows = store.query_calls(&CallFilter::default()).unwrap();
        let saved = rows[0].error.as_deref().unwrap_or("");
        assert!(!saved.is_empty());
        assert!(saved.len() <= MAX_ERROR_BYTES);
        assert!(std::str::from_utf8(saved.as_bytes()).is_ok());
    }

    /// Verifies catalog memory cache hits, precomputed schema tokens, and invalidation on writes/renames.
    #[test]
    fn catalog_memory_cache_hits_precomputes_tokens_and_invalidates_on_writes() {
        let dir = tempfile::tempdir().unwrap();
        let estimate: SchemaTokenEstimator = |tool| tool.name.len() * 10 + tool.input_schema.len();
        let store =
            ZevanStore::open_with_estimator(&dir.path().join("zevan.db"), estimate).unwrap();

        let schema_a = Arc::new(
            json!({
                "type": "object",
                "properties": { "path": { "type": "string" } },
                "required": ["path"]
            })
            .as_object()
            .cloned()
            .unwrap_or_default(),
        );
        let schema_b = Arc::new(
            json!({
                "type": "object",
                "properties": {
                    "query": { "type": "string", "description": "搜索关键词" },
                    "limit": { "type": "integer" }
                }
            })
            .as_object()
            .cloned()
            .unwrap_or_default(),
        );

        // Cache misses also populate negative cache so subsequent reads skip SQLite
        assert_eq!(store.catalog_rev(), 0);
        assert!(
            store
                .get_catalog_cached("fs", "old-proj", "fp1")
                .unwrap()
                .is_none()
        );
        assert_eq!(store.catalog_db_read_count(), 1);
        assert!(
            store
                .get_catalog_cached("fs", "old-proj", "fp1")
                .unwrap()
                .is_none()
        );
        assert_eq!(store.catalog_db_read_count(), 1);

        // upsert_catalog invalidates negative cache and bumps catalog_rev
        let tool1 = Tool::new("read_file", "Read a file", schema_a);
        let expected_tok1 = estimate(&tool1);
        store
            .upsert_catalog(&CatalogEntry {
                fingerprint: "fp1".into(),
                upstream: "fs".into(),
                project: "old-proj".into(),
                fetched_at: 100,
                server_info: None,
                instructions: Some("v1".into()),
                tools: vec![tool1],
            })
            .unwrap();
        assert_eq!(store.catalog_rev(), 1);

        let hit1 = store
            .get_catalog_cached("fs", "old-proj", "fp1")
            .unwrap()
            .expect("cached v1");
        assert_eq!(store.catalog_db_read_count(), 2);
        assert_eq!(hit1.schema_tokens, vec![expected_tok1]);

        // Repeated reads hit the memory cache and return the same Arc
        let hit2 = store
            .get_catalog_cached("fs", "old-proj", "fp1")
            .unwrap()
            .expect("cached v1 repeat");
        assert_eq!(store.catalog_db_read_count(), 2);
        assert!(Arc::ptr_eq(&hit1, &hit2));

        // Overwriting invalidates the old entry and updates tools and precomputed tokens
        let tool2 = Tool::new("search_docs", "Search docs", schema_b);
        let expected_tok2 = estimate(&tool2);
        store
            .upsert_catalog(&CatalogEntry {
                fingerprint: "fp1".into(),
                upstream: "fs".into(),
                project: "old-proj".into(),
                fetched_at: 200,
                server_info: None,
                instructions: Some("v2".into()),
                tools: vec![tool2],
            })
            .unwrap();
        assert_eq!(store.catalog_rev(), 2);

        let hit3 = store
            .get_catalog_cached("fs", "old-proj", "fp1")
            .unwrap()
            .expect("cached v2");
        assert_eq!(store.catalog_db_read_count(), 3);
        assert!(!Arc::ptr_eq(&hit1, &hit3));
        assert_eq!(hit3.entry.instructions.as_deref(), Some("v2"));
        assert_eq!(hit3.schema_tokens, vec![expected_tok2]);

        // rename_project invalidates old and new project cache entries and bumps catalog_rev
        assert!(
            store
                .get_catalog_cached("fs", "new-proj", "fp1")
                .unwrap()
                .is_none()
        );
        store.rename_project("old-proj", "new-proj").unwrap();
        assert_eq!(store.catalog_rev(), 3);
        assert!(
            store
                .get_catalog_cached("fs", "old-proj", "fp1")
                .unwrap()
                .is_none()
        );
        let migrated = store
            .get_catalog_cached("fs", "new-proj", "fp1")
            .unwrap()
            .expect("migrated catalog");
        assert_eq!(migrated.entry.project, "new-proj");
        assert_eq!(migrated.schema_tokens, vec![expected_tok2]);
    }

    /// Verifies all four call filter dimensions use NOCASE indexes without full table scans.
    #[test]
    fn d4_calls_queries_use_nocase_indexes_without_table_scan() {
        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join("zevan.db");
        let store = ZevanStore::open(&db_path).unwrap();

        let cases: [(&str, CallFilter, &str); 4] = [
            (
                "time_range",
                CallFilter {
                    since: Some(1_700_000_000),
                    ..Default::default()
                },
                "idx_calls_ts_id",
            ),
            (
                "project",
                CallFilter {
                    projects: vec!["Demo-App".into()],
                    ..Default::default()
                },
                "idx_calls_project_nc",
            ),
            (
                "upstream",
                CallFilter {
                    upstreams: vec!["Memory".into()],
                    ..Default::default()
                },
                "idx_calls_upstream_nc",
            ),
            (
                "agent",
                CallFilter {
                    clients: vec!["Claude Code".into()],
                    ..Default::default()
                },
                "idx_calls_agent_nc",
            ),
        ];

        let inspect_conn = Connection::open(&db_path).unwrap();
        let existing_indexes: Vec<String> = {
            let mut stmt = inspect_conn
                .prepare(
                    "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'calls'",
                )
                .unwrap();
            stmt.query_map([], |r| r.get::<_, String>(0))
                .unwrap()
                .map(|r| r.unwrap())
                .collect()
        };
        for removed in ["idx_calls_ts", "idx_calls_project", "idx_calls_upstream"] {
            assert!(
                !existing_indexes.iter().any(|n| n == removed),
                "legacy index {removed} must be dropped"
            );
        }

        for (conn_name, conn_guard) in [
            ("write_conn", store.write_conn.as_ref().unwrap().lock()),
            ("read_conn", store.read_conn.lock()),
        ] {
            let busy: i64 = conn_guard
                .pragma_query_value(None, "busy_timeout", |r| r.get(0))
                .unwrap();
            let journal: String = conn_guard
                .pragma_query_value(None, "journal_mode", |r| r.get(0))
                .unwrap();
            let sync: i64 = conn_guard
                .pragma_query_value(None, "synchronous", |r| r.get(0))
                .unwrap();
            let fk: i64 = conn_guard
                .pragma_query_value(None, "foreign_keys", |r| r.get(0))
                .unwrap();
            assert_eq!(busy, 5000, "{conn_name} busy_timeout must be 5000");
            assert!(
                journal.eq_ignore_ascii_case("wal"),
                "{conn_name} journal_mode must be WAL, got {journal}"
            );
            assert_eq!(sync, 1, "{conn_name} synchronous must be NORMAL (1)");
            assert_eq!(fk, 1, "{conn_name} foreign_keys must be ON (1)");
        }

        for (label, filter, expected_index) in cases {
            let compiled = CompiledCallWhere::from_filter(&filter).unwrap();
            let limit_idx = compiled.params.len() + 1;
            let mut query_params = compiled.params;
            query_params.push(SqlValue::Integer(20));
            let sql = format!(
                "EXPLAIN QUERY PLAN
                 SELECT id, ts, session_id, project, agent, upstream, tool, duration_ms, status, error
                 FROM calls
                 {}
                 ORDER BY ts DESC, id DESC
                 LIMIT ?{limit_idx}",
                compiled.sql
            );
            let mut stmt = inspect_conn.prepare(&sql).unwrap();
            let details: Vec<String> = stmt
                .query_map(params_from_iter(query_params.iter()), |r| {
                    r.get::<_, String>(3)
                })
                .unwrap()
                .map(|r| r.unwrap())
                .collect();
            let joined = details.join(" | ");
            assert!(
                joined.contains("SEARCH calls USING INDEX") && joined.contains(expected_index),
                "{label} filter must use SEARCH calls USING INDEX {expected_index}, got: {joined}"
            );
            assert!(
                !joined.contains("SCAN calls"),
                "{label} filter must not scan calls table, got: {joined}"
            );
        }
    }

    /// Verifies holding the read connection lock or running stats queries does not block audit writes.
    #[test]
    fn d4_dual_connection_read_lock_does_not_block_call_writes() {
        let dir = tempfile::tempdir().unwrap();
        let store = Arc::new(ZevanStore::open(&dir.path().join("zevan.db")).unwrap());
        let now = Utc::now().timestamp();

        // Seed 3,000 records within 30 days for stats scanning
        {
            let mut conn = store.write_conn.as_ref().unwrap().lock();
            let tx = conn.transaction().unwrap();
            let mut stmt = tx
                .prepare(
                    "INSERT INTO calls (ts, session_id, project, agent, upstream, tool, duration_ms, status)
                     VALUES (?1, 's-seed', ?2, 'ZCode', 'memory', 'find', 10, 'ok')",
                )
                .unwrap();
            for i in 0..3000i64 {
                let proj = if i % 2 == 0 { "alpha" } else { "beta" };
                stmt.execute(params![now - (i % (30 * 86_400)), proj])
                    .unwrap();
            }
            drop(stmt);
            tx.commit().unwrap();
        }

        // Hold the read connection lock on one thread while writing audit records on another
        let (locked_tx, locked_rx) = std::sync::mpsc::channel();
        let (release_tx, release_rx) = std::sync::mpsc::channel();
        let reader_store = Arc::clone(&store);
        let reader_handle = std::thread::spawn(move || {
            let guard = reader_store.read_conn.lock();
            let cnt: i64 = guard
                .query_row("SELECT COUNT(*) FROM calls", [], |r| r.get(0))
                .unwrap();
            assert_eq!(cnt, 3000);
            locked_tx.send(()).unwrap();
            release_rx.recv().unwrap();
            drop(guard);
        });

        locked_rx.recv().unwrap();
        let write_started = std::time::Instant::now();
        for i in 0..20 {
            store
                .record_call(&NewCallRecord {
                    session_id: &format!("s-live-{i}"),
                    project: "alpha",
                    agent: "ZCode",
                    upstream: "memory",
                    tool: "search",
                    duration_ms: 5,
                    ..NewCallRecord::for_test(CallStatus::Ok)
                })
                .unwrap();
        }
        let write_elapsed = write_started.elapsed();
        release_tx.send(()).unwrap();
        reader_handle.join().unwrap();

        assert!(
            write_elapsed < std::time::Duration::from_secs(2),
            "writes must not block on read_conn lock, elapsed: {write_elapsed:?}"
        );
        let total_after = store.count_calls_since(0).unwrap();
        assert_eq!(total_after.total, 3020);
    }

    /// Verifies pruning more than 1,000 expired rows deletes in batches while keeping fresh rows.
    #[test]
    fn d4_prune_expired_records_deletes_in_batches() {
        let dir = tempfile::tempdir().unwrap();
        let store = ZevanStore::open(&dir.path().join("zevan.db")).unwrap();
        let now = Utc::now().timestamp();
        let expired_ts = now - 40 * 86_400;

        {
            let mut conn = store.write_conn.as_ref().unwrap().lock();
            let tx = conn.transaction().unwrap();
            let mut call_stmt = tx
                .prepare(
                    "INSERT INTO calls (ts, session_id, project, agent, upstream, tool, duration_ms, status)
                     VALUES (?1, 's-old', 'demo', 'ZCode', 'memory', 'find', 1, 'ok')",
                )
                .unwrap();
            for _ in 0..2350 {
                call_stmt.execute(params![expired_ts]).unwrap();
            }
            for _ in 0..5 {
                call_stmt.execute(params![now]).unwrap();
            }
            drop(call_stmt);

            let mut rej_stmt = tx
                .prepare(
                    "INSERT INTO rejected (ts, kind, detail) VALUES (?1, 'invalid_token', 'old')",
                )
                .unwrap();
            for _ in 0..1150 {
                rej_stmt.execute(params![expired_ts]).unwrap();
            }
            for _ in 0..5 {
                rej_stmt.execute(params![now]).unwrap();
            }
            drop(rej_stmt);
            tx.commit().unwrap();
        }

        let removed = store.prune_expired_records(30).unwrap();
        assert_eq!(removed, 2350);

        let remaining_calls = store.query_calls(&CallFilter::default()).unwrap();
        assert_eq!(remaining_calls.len(), 5);
        let remaining_rejected = store.list_rejected_summary(None).unwrap();
        assert_eq!(remaining_rejected.len(), 1);
        assert_eq!(remaining_rejected[0].count, 5);
    }

    /// Verifies 10,000 rejected requests aggregate without amplifying database row count.
    #[test]
    fn d3_rejected_burst_10000_aggregates_without_row_amplification() {
        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join("zevan.db");
        let store = ZevanStore::open(&db_path).unwrap();

        let started = std::time::Instant::now();
        for i in 0..10_000usize {
            let origin = format!(
                "拒绝跨源 Origin 请求: https://evil-{}.example:8443/path/{i}?q={i}",
                i % 5
            );
            store.record_rejected("origin_or_host", &origin).unwrap();
        }
        let elapsed = started.elapsed();
        assert!(
            elapsed < std::time::Duration::from_secs(2),
            "10,000 rejected records must finish quickly in memory, elapsed: {elapsed:?}"
        );

        let inspect = Connection::open(&db_path).unwrap();
        let row_count_before_flush: i64 = inspect
            .query_row("SELECT COUNT(*) FROM rejected", [], |r| r.get(0))
            .unwrap();
        assert_eq!(row_count_before_flush, 0);

        let flushed = store.flush_rejected().unwrap();
        assert_eq!(flushed, 5);
        assert_eq!(store.pending_rejected_key_count(), 0);

        let row_count: i64 = inspect
            .query_row("SELECT COUNT(*) FROM rejected", [], |r| r.get(0))
            .unwrap();
        assert_eq!(
            row_count, 5,
            "rejected table rows must match 5 normalized origins, got {row_count}"
        );
        let summary = store.list_rejected_summary(Some("origin_or_host")).unwrap();
        assert_eq!(summary.len(), 5);
        let total_count: i64 = summary.iter().map(|s| s.count).sum();
        assert_eq!(total_count, 10_000);
        assert!(
            summary
                .iter()
                .all(|s| s.detail.starts_with("https://evil-"))
        );
        assert!(summary.iter().all(|s| !s.detail.contains("/path/")));

        // Keys beyond 256 collapse into `other`, keeping row count capped at 256 without losing counts
        for i in 0..400usize {
            store
                .record_rejected(
                    "origin_or_host",
                    &format!("拒绝跨源 Origin 请求: https://spam-{i}.example/a/b"),
                )
                .unwrap();
        }
        assert!(store.pending_rejected_key_count() <= REJECTED_AGGREGATOR_MAX_KEYS);
        let flushed_overflow = store.flush_rejected().unwrap();
        assert!(flushed_overflow <= REJECTED_AGGREGATOR_MAX_KEYS);
        let total_after_overflow: i64 = inspect
            .query_row("SELECT SUM(count) FROM rejected", [], |r| r.get(0))
            .unwrap();
        assert_eq!(total_after_overflow, 10_400);
        let other_count: i64 = inspect
            .query_row(
                "SELECT COALESCE(SUM(count), 0) FROM rejected WHERE detail = 'other'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert!(
            other_count > 0,
            "overflow keys must fold into detail='other'"
        );

        // Verify overly long origins truncate within 128 bytes
        let long_host = format!("https://{}.example/deep/path", "a".repeat(200));
        let norm = normalize_rejected_detail("origin_or_host", &long_host);
        assert!(norm.len() <= REJECTED_DETAIL_MAX_BYTES);
    }

    /// Verifies an unversioned legacy DB fixture upgrades smoothly through migrations without data loss.
    #[test]
    fn t06_db_migrations_validate_and_upgrade_unversioned_fixture_without_data_loss() {
        Migrations::from_slice(DB_MIGRATIONS).validate().unwrap();

        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join("zevan.db");
        let now = Utc::now().timestamp();

        // Build an unversioned legacy SQLite DB fixture simulating v0.2.0-rc0
        {
            let legacy = Connection::open(&db_path).unwrap();
            legacy
                .execute_batch(
                    "
                    CREATE TABLE calls (
                        id INTEGER PRIMARY KEY AUTOINCREMENT,
                        ts INTEGER NOT NULL,
                        session_id TEXT NOT NULL,
                        project TEXT NOT NULL,
                        agent TEXT NOT NULL,
                        upstream TEXT NOT NULL,
                        tool TEXT NOT NULL,
                        duration_ms INTEGER NOT NULL,
                        status TEXT NOT NULL,
                        error TEXT,
                        request_json TEXT,
                        response_json TEXT,
                        request_bytes INTEGER,
                        response_bytes INTEGER,
                        request_truncated INTEGER NOT NULL DEFAULT 0,
                        response_truncated INTEGER NOT NULL DEFAULT 0
                    );
                    CREATE INDEX idx_calls_ts ON calls(ts DESC);
                    CREATE INDEX idx_calls_project ON calls(project, ts DESC);
                    CREATE INDEX idx_calls_upstream ON calls(upstream, ts DESC);
                    CREATE TABLE sessions (
                        id TEXT PRIMARY KEY,
                        project TEXT NOT NULL,
                        agent TEXT NOT NULL,
                        client_name TEXT NOT NULL,
                        client_version TEXT NOT NULL,
                        started_at INTEGER NOT NULL,
                        ended_at INTEGER,
                        end_reason TEXT
                    );
                    CREATE INDEX idx_sessions_started ON sessions(started_at DESC);
                    CREATE TABLE catalog (
                        fingerprint TEXT NOT NULL,
                        upstream TEXT NOT NULL,
                        project TEXT NOT NULL,
                        fetched_at INTEGER NOT NULL,
                        server_info TEXT,
                        instructions TEXT,
                        tools TEXT NOT NULL,
                        PRIMARY KEY (upstream, project, fingerprint)
                    );
                    CREATE TABLE rejected (
                        id INTEGER PRIMARY KEY AUTOINCREMENT,
                        ts INTEGER NOT NULL,
                        kind TEXT NOT NULL,
                        detail TEXT NOT NULL
                    );
                    CREATE INDEX idx_rejected_ts ON rejected(ts DESC);
                    ",
                )
                .unwrap();
            legacy
                .execute(
                    "INSERT INTO calls (ts, session_id, project, agent, upstream, tool, duration_ms, status)
                     VALUES (?1, 's-legacy', 'Alpha', 'ZCode', 'memory', 'find', 12, 'ok')",
                    params![now],
                )
                .unwrap();
            legacy
                .execute(
                    "INSERT INTO sessions (id, project, agent, client_name, client_version, started_at)
                     VALUES ('s-legacy', 'Alpha', 'ZCode', 'zcode', '1.0', ?1)",
                    params![now],
                )
                .unwrap();
            legacy
                .execute(
                    "INSERT INTO catalog (fingerprint, upstream, project, fetched_at, tools)
                     VALUES ('fp-old', 'memory', '', ?1, '[]')",
                    params![now],
                )
                .unwrap();
            legacy
                .execute(
                    "INSERT INTO rejected (ts, kind, detail) VALUES (?1, 'unregistered_project', 'legacy-proj')",
                    params![now - 10],
                )
                .unwrap();
            legacy
                .execute(
                    "INSERT INTO rejected (ts, kind, detail) VALUES (?1, 'unregistered_project', 'legacy-proj')",
                    params![now],
                )
                .unwrap();
        }

        let store = ZevanStore::open(&db_path).unwrap();
        assert!(!store.is_read_only());
        assert_eq!(store.db_schema_version(), CURRENT_DB_VERSION as u32);
        assert!(store.read_only_notice().is_none());

        let calls = store
            .query_calls(&CallFilter {
                projects: vec!["alpha".into()],
                ..Default::default()
            })
            .unwrap();
        assert_eq!(calls.len(), 1);
        assert_eq!(calls[0].tool, "find");

        let sessions = store.list_recent_sessions(10).unwrap();
        assert_eq!(sessions.len(), 1);
        assert_eq!(sessions[0].id, "s-legacy");

        let cat = store.get_catalog("memory", "", "fp-old").unwrap();
        assert!(cat.is_some());

        let rej = store
            .list_rejected_summary(Some("unregistered_project"))
            .unwrap();
        assert_eq!(rej.len(), 1);
        assert_eq!(rej[0].detail, "legacy-proj");
        assert_eq!(rej[0].count, 2);
        assert_eq!(rej[0].last_ts, now);
    }

    /// Verifies a database with a newer `user_version` opens read-only and blocks writes.
    #[test]
    fn t06_db_newer_user_version_opens_read_only_and_stops_writes() {
        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join("zevan.db");
        {
            let init_store = ZevanStore::open(&db_path).unwrap();
            init_store
                .record_call(&NewCallRecord {
                    session_id: "s-future",
                    project: "demo",
                    agent: "ZCode",
                    upstream: "memory",
                    tool: "find",
                    duration_ms: 9,
                    ..NewCallRecord::for_test(CallStatus::Ok)
                })
                .unwrap();
        }
        {
            let bump = Connection::open(&db_path).unwrap();
            bump.pragma_update(None, "user_version", 99).unwrap();
        }

        let store = ZevanStore::open(&db_path).unwrap();
        assert!(store.is_read_only());
        assert_eq!(store.db_schema_version(), 99);
        assert!(store.read_only_notice().is_some());

        // Read-only queries continue returning existing records
        let calls = store.query_calls(&CallFilter::default()).unwrap();
        assert_eq!(calls.len(), 1);
        assert_eq!(calls[0].session_id, "s-future");

        // Background audit writes silently no-op without errors or mutations
        store
            .record_call(&NewCallRecord {
                session_id: "s-ignored",
                project: "demo",
                agent: "ZCode",
                upstream: "memory",
                tool: "find",
                duration_ms: 1,
                ..NewCallRecord::for_test(CallStatus::Ok)
            })
            .unwrap();
        store.record_rejected("entry_token", "bad").unwrap();
        assert_eq!(store.flush_rejected().unwrap(), 0);
        assert_eq!(store.prune_expired_records(1).unwrap(), 0);

        // Explicit clear and rename return schema version guard errors
        assert!(matches!(
            store.clear_all_calls(),
            Err(ZevanError::ConfigNewerVersion(_))
        ));
        assert!(matches!(
            store.clear_rejected("entry_token", None),
            Err(ZevanError::ConfigNewerVersion(_))
        ));

        // Underlying DB user_version and row count remain completely unchanged
        let inspect = Connection::open_with_flags(
            &db_path,
            OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
        )
        .unwrap();
        let ver: i64 = inspect
            .pragma_query_value(None, "user_version", |r| r.get(0))
            .unwrap();
        let cnt: i64 = inspect
            .query_row("SELECT COUNT(*) FROM calls", [], |r| r.get(0))
            .unwrap();
        assert_eq!(ver, 99);
        assert_eq!(cnt, 1);
    }

    #[test]
    fn v2_database_upgrades_to_v3_with_covering_indexes_intact() {
        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join("v2.db");
        {
            let mut conn = Connection::open(&db_path).unwrap();
            configure_connection(&conn, true).unwrap();
            Migrations::from_slice(&[M::up(MIGRATION_V1), M::up(MIGRATION_V2)])
                .to_latest(&mut conn)
                .unwrap();
            let ver: i64 = conn
                .pragma_query_value(None, "user_version", |r| r.get(0))
                .unwrap();
            assert_eq!(ver, 2);
            conn.execute(
                "INSERT INTO calls (ts, session_id, project, agent, upstream, tool, duration_ms, status)
                 VALUES (1000, 's-v2', 'demo', 'ZCode', 'memory', 'find', 12, 'ok')",
                [],
            )
            .unwrap();
        }

        let store = ZevanStore::open(&db_path).unwrap();
        assert_eq!(store.db_schema_version(), 3);
        let calls = store.query_calls(&CallFilter::default()).unwrap();
        assert_eq!(calls.len(), 1);
        assert_eq!(calls[0].session_id, "s-v2");

        let conn = store.read_conn.lock();
        let indexes: Vec<String> = {
            let mut stmt = conn
                .prepare(
                    "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'calls'",
                )
                .unwrap();
            stmt.query_map([], |r| r.get::<_, String>(0))
                .unwrap()
                .map(|r| r.unwrap())
                .collect()
        };
        assert!(indexes.iter().any(|n| n == "idx_calls_agent_project_ts"));
        assert!(
            indexes
                .iter()
                .any(|n| n == "idx_calls_ts_proj_up_tool_status")
        );
    }

    #[test]
    fn call_audit_queue_bounds_overflow_and_flushes_batch_cleanly() {
        let queue = CallAuditQueue::with_capacity(2);
        let make = |tool: &str| OwnedCallRecord {
            ts: 0,
            session_id: "s-q".into(),
            project: "demo".into(),
            agent: "ZCode".into(),
            upstream: "memory".into(),
            tool: tool.into(),
            duration_ms: 5,
            status: CallStatus::Ok,
            error: None,
            request_json: None,
            response_json: None,
            request_bytes: None,
            response_bytes: None,
            request_truncated: false,
            response_truncated: false,
        };
        assert!(queue.enqueue(make("t1")));
        assert!(queue.enqueue(make("t2")));
        assert!(!queue.enqueue(make("t3")));
        assert_eq!(queue.dropped_count(), 1);
        let drained = queue.drain();
        assert_eq!(drained.len(), 2);
        assert!(queue.is_empty());

        let dir = tempfile::tempdir().unwrap();
        let store = ZevanStore::open(&dir.path().join("audit.db")).unwrap();
        assert!(store.enqueue_call(make("queued-a")));
        assert!(store.enqueue_call(make("queued-b")));
        // Read paths automatically flush queued writes to preserve read-your-writes consistency
        let page = store.query_calls_page(&CallFilter::default()).unwrap();
        assert_eq!(page.total, 2);
        assert_eq!(store.flush_call_audit().unwrap(), 0);
    }

    #[test]
    fn published_db_migrations_sql_hashes_are_immutable() {
        use sha2::{Digest, Sha256};

        let sha256_hex = |sql: &str| -> String {
            let mut hasher = Sha256::new();
            hasher.update(sql.as_bytes());
            hasher
                .finalize()
                .iter()
                .map(|b| format!("{b:02x}"))
                .collect()
        };

        assert_eq!(DB_MIGRATIONS.len(), CURRENT_DB_VERSION);
        assert_eq!(
            sha256_hex(MIGRATION_V1),
            "af24d93d50703a33bc11d5a1c1a7eae6a9bb7fa7403357f0b40f3c62b41b09d4",
            "MIGRATION_V1 is already released and must not be modified in place"
        );
        assert_eq!(
            sha256_hex(MIGRATION_V2),
            "33db0836338000bd8622a9886f07732dbcb07f7ebb86fa0af32ff03af1c96141",
            "MIGRATION_V2 is already released and must not be modified in place"
        );
        assert_eq!(
            sha256_hex(MIGRATION_V3),
            "6d9df58029155b860699602040f6e7fe5650e03897ab0d6148107b5c0b310083",
            "MIGRATION_V3 is already released and must not be modified in place"
        );
    }
}
