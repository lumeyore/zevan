//! Hourly pure-numeric MCP call statistics (`call_stats_hourly`), migration v9, and overview queries.

use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicI64, Ordering};

use chrono::{DateTime, Duration, NaiveDate, Utc};
use rusqlite::{Connection, params};

use crate::error::{ZevanError, ZevanResult};

use super::{CallStatus, ZevanStore};

/// Retention window in UTC days for `call_stats_hourly` rows.
pub(crate) const HOURLY_STATS_RETENTION_DAYS: i64 = 30;
const HOURLY_PRUNE_INTERVAL_SECS: i64 = 3600;

/// Append-only SQLite migration v9 creating `call_stats_hourly` and backfilling the last 30 days.
pub(super) const MIGRATION_V9: &str = "
CREATE TABLE IF NOT EXISTS call_stats_hourly (
    hour_bucket TEXT NOT NULL,
    server_id TEXT NOT NULL,
    tool_name TEXT NOT NULL,
    client_id TEXT NOT NULL,
    ok_count INTEGER NOT NULL DEFAULT 0,
    error_count INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (hour_bucket, server_id, tool_name, client_id)
);
CREATE INDEX IF NOT EXISTS idx_call_stats_hourly_bucket ON call_stats_hourly(hour_bucket);
INSERT INTO call_stats_hourly (hour_bucket, server_id, tool_name, client_id, ok_count, error_count)
SELECT
    strftime('%Y-%m-%dT%H', ts, 'unixepoch') AS hour_bucket,
    upstream AS server_id,
    tool AS tool_name,
    COALESCE(NULLIF(TRIM(agent), ''), 'unknown') AS client_id,
    SUM(CASE WHEN status = 'ok' THEN 1 ELSE 0 END) AS ok_count,
    SUM(CASE WHEN status != 'ok' THEN 1 ELSE 0 END) AS error_count
FROM calls
WHERE ts >= CAST(strftime('%s', 'now', '-30 days') AS INTEGER)
  AND status != 'blocked'
  AND upstream != ''
  AND upstream != 'zevan'
  AND tool != ''
GROUP BY
    strftime('%Y-%m-%dT%H', ts, 'unixepoch'),
    upstream,
    tool,
    COALESCE(NULLIF(TRIM(agent), ''), 'unknown')
ON CONFLICT(hour_bucket, server_id, tool_name, client_id) DO UPDATE SET
    ok_count = MAX(call_stats_hourly.ok_count, excluded.ok_count),
    error_count = MAX(call_stats_hourly.error_count, excluded.error_count);
";

/// Upsert SQL incrementing one hourly call stats bucket atomically.
pub(super) const UPSERT_CALL_STATS_HOURLY_SQL: &str = "
INSERT INTO call_stats_hourly (hour_bucket, server_id, tool_name, client_id, ok_count, error_count)
VALUES (?1, ?2, ?3, ?4, ?5, ?6)
ON CONFLICT(hour_bucket, server_id, tool_name, client_id) DO UPDATE SET
    ok_count = call_stats_hourly.ok_count + excluded.ok_count,
    error_count = call_stats_hourly.error_count + excluded.error_count
";

/// Aggregated call totals per server.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct HourlyServerAggregate {
    pub server_id: String,
    pub calls: u64,
    pub error: u64,
}

/// Aggregated call totals per `(server_id, tool_name)`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct HourlyToolAggregate {
    pub server_id: String,
    pub tool_name: String,
    pub calls: u64,
    pub error: u64,
}

/// Aggregated call totals per client.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct HourlyClientAggregate {
    pub client_id: String,
    pub calls: u64,
    pub error: u64,
}

/// Aggregated hourly statistics read result for a requested range.
#[derive(Debug, Clone)]
pub(crate) struct HourlyStatsQueryResult {
    pub buckets_map: HashMap<String, (u64, u64)>,
    pub total_ok: u64,
    pub total_error: u64,
    pub today_calls: u64,
    pub top_servers: Vec<HourlyServerAggregate>,
    pub top_tools: Vec<HourlyToolAggregate>,
    pub top_clients: Vec<HourlyClientAggregate>,
    pub active_servers_30d: HashSet<String>,
}

/// Returns whether a call should be counted in `call_stats_hourly`.
pub(super) fn is_countable_hourly_stat(status: CallStatus, upstream: &str, tool: &str) -> bool {
    status != CallStatus::Blocked && !upstream.is_empty() && upstream != "zevan" && !tool.is_empty()
}

/// Splits a countable call status into `(ok_delta, error_delta)`.
pub(super) fn hourly_counts_for_status(status: CallStatus) -> (i64, i64) {
    if status == CallStatus::Ok {
        (1, 0)
    } else {
        (0, 1)
    }
}

/// Normalizes a raw agent string into a non-empty client identifier.
pub(super) fn normalize_hourly_client_id(agent: &str) -> &str {
    let trimmed = agent.trim();
    if trimmed.is_empty() {
        "unknown"
    } else {
        trimmed
    }
}

/// Formats a Unix timestamp in seconds as a UTC `YYYY-MM-DDTHH` hour bucket.
pub(crate) fn utc_hour_bucket(ts: i64) -> String {
    DateTime::from_timestamp(ts, 0)
        .unwrap_or_else(Utc::now)
        .format("%Y-%m-%dT%H")
        .to_string()
}

/// Computes the inclusive UTC `YYYY-MM-DDTHH` cutoff for a rolling `days` retention window.
pub(crate) fn utc_hour_cutoff(days: i64) -> String {
    (Utc::now() - Duration::days(days.max(1)))
        .format("%Y-%m-%dT%H")
        .to_string()
}

/// Increments a single `call_stats_hourly` counter on an open write connection.
pub(super) fn record_hourly_stat_on_conn(
    conn: &Connection,
    last_prune_ts: &AtomicI64,
    upstream: &str,
    tool_name: &str,
    agent: &str,
    status: CallStatus,
    ts: i64,
) -> rusqlite::Result<()> {
    if !is_countable_hourly_stat(status, upstream, tool_name) {
        return Ok(());
    }
    let hour = utc_hour_bucket(ts);
    let client_id = normalize_hourly_client_id(agent);
    let (ok_delta, err_delta) = hourly_counts_for_status(status);
    conn.execute(
        UPSERT_CALL_STATS_HOURLY_SQL,
        params![hour, upstream, tool_name, client_id, ok_delta, err_delta],
    )?;
    maybe_prune_hourly_on_conn(conn, last_prune_ts, ts);
    Ok(())
}

/// Increments `call_stats_hourly` counters for a batch of call records inside a transaction.
pub(super) fn record_hourly_batch_in_tx(
    tx: &rusqlite::Transaction<'_>,
    batch: &[super::OwnedCallRecord],
) -> rusqlite::Result<()> {
    let mut stmt = tx.prepare(UPSERT_CALL_STATS_HOURLY_SQL)?;
    for rec in batch {
        if is_countable_hourly_stat(rec.status, &rec.upstream, &rec.tool) {
            let hour = utc_hour_bucket(rec.ts);
            let client_id = normalize_hourly_client_id(&rec.agent);
            let (ok_delta, err_delta) = hourly_counts_for_status(rec.status);
            stmt.execute(params![
                hour,
                rec.upstream,
                rec.tool,
                client_id,
                ok_delta,
                err_delta
            ])?;
        }
    }
    Ok(())
}

/// Throttles pruning of expired `call_stats_hourly` rows per store instance to once per hour.
pub(super) fn maybe_prune_hourly_on_conn(
    conn: &Connection,
    last_prune_ts: &AtomicI64,
    now_ts: i64,
) {
    let prev = last_prune_ts.load(Ordering::Acquire);
    if now_ts.saturating_sub(prev) < HOURLY_PRUNE_INTERVAL_SECS {
        return;
    }
    let cutoff = utc_hour_cutoff(HOURLY_STATS_RETENTION_DAYS);
    match conn.execute(
        "DELETE FROM call_stats_hourly WHERE hour_bucket < ?1",
        params![cutoff],
    ) {
        Ok(_) => last_prune_ts.store(now_ts, Ordering::Release),
        Err(err) => {
            tracing::warn!(%err, "failed to prune expired hourly call stats");
        }
    }
}

/// Computes the half-open UTC hour bucket range `[dayT00, next_dayT00)` for index-friendly queries.
fn day_hour_bucket_bounds(day: &str) -> ZevanResult<(String, String)> {
    let parsed = NaiveDate::parse_from_str(day, "%Y-%m-%d")
        .map_err(|e| ZevanError::Validation(format!("invalid UTC day `{day}`: {e}")))?;
    let next = parsed
        .succ_opt()
        .ok_or_else(|| ZevanError::Validation(format!("UTC day `{day}` out of range")))?;
    Ok((
        format!("{}T00", parsed.format("%Y-%m-%d")),
        format!("{}T00", next.format("%Y-%m-%d")),
    ))
}

impl ZevanStore {
    /// Prunes `call_stats_hourly` rows older than `retention_days` UTC days.
    pub fn prune_old_hourly_stats(&self, retention_days: i64) -> ZevanResult<usize> {
        let Some(ref lock) = self.write_conn else {
            return Ok(0);
        };
        let cutoff = utc_hour_cutoff(retention_days);
        let conn = lock.lock();
        let deleted = conn.execute(
            "DELETE FROM call_stats_hourly WHERE hour_bucket < ?1",
            params![cutoff],
        )?;
        Ok(deleted)
    }

    /// Queries aggregated hourly or daily call statistics from `call_stats_hourly`.
    pub(crate) fn query_hourly_stats_overview(
        &self,
        since_hour_bucket: &str,
        group_by_day: bool,
        today_utc_day: &str,
        cutoff_30d_hour: &str,
    ) -> ZevanResult<HourlyStatsQueryResult> {
        self.flush_pending_calls_if_any();
        let conn = self.read_conn.lock();

        let bucket_expr = if group_by_day {
            "substr(hour_bucket, 1, 10)"
        } else {
            "hour_bucket"
        };
        let bucket_sql = format!(
            "SELECT {bucket_expr} AS bkey, COALESCE(SUM(ok_count), 0), COALESCE(SUM(error_count), 0)
             FROM call_stats_hourly
             WHERE hour_bucket >= ?1
             GROUP BY bkey"
        );
        let mut buckets_map = HashMap::new();
        let mut total_ok = 0u64;
        let mut total_error = 0u64;
        {
            let mut stmt = conn.prepare(&bucket_sql)?;
            let rows = stmt.query_map(params![since_hour_bucket], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, i64>(1)?,
                    r.get::<_, i64>(2)?,
                ))
            })?;
            for row in rows {
                let (key, ok, err) = row?;
                let ok_u = ok.max(0) as u64;
                let err_u = err.max(0) as u64;
                total_ok = total_ok.saturating_add(ok_u);
                total_error = total_error.saturating_add(err_u);
                buckets_map.insert(key, (ok_u, err_u));
            }
        }

        let (today_start, next_day_start) = day_hour_bucket_bounds(today_utc_day)?;
        let today_calls: u64 = conn
            .query_row(
                "SELECT COALESCE(SUM(ok_count + error_count), 0)
                 FROM call_stats_hourly
                 WHERE hour_bucket >= ?1 AND hour_bucket < ?2",
                params![today_start, next_day_start],
                |r| r.get::<_, i64>(0),
            )?
            .max(0) as u64;

        let mut top_servers = Vec::new();
        {
            let mut stmt = conn.prepare(
                "SELECT server_id, COALESCE(SUM(ok_count + error_count), 0) AS calls, COALESCE(SUM(error_count), 0) AS errs
                 FROM call_stats_hourly
                 WHERE hour_bucket >= ?1
                 GROUP BY server_id
                 ORDER BY calls DESC, server_id ASC
                 LIMIT 5",
            )?;
            let rows = stmt.query_map(params![since_hour_bucket], |r| {
                Ok(HourlyServerAggregate {
                    server_id: r.get(0)?,
                    calls: r.get::<_, i64>(1)?.max(0) as u64,
                    error: r.get::<_, i64>(2)?.max(0) as u64,
                })
            })?;
            for row in rows {
                top_servers.push(row?);
            }
        }

        let mut top_tools = Vec::new();
        {
            let mut stmt = conn.prepare(
                "SELECT server_id, tool_name, COALESCE(SUM(ok_count + error_count), 0) AS calls, COALESCE(SUM(error_count), 0) AS errs
                 FROM call_stats_hourly
                 WHERE hour_bucket >= ?1
                 GROUP BY server_id, tool_name
                 ORDER BY calls DESC, server_id ASC, tool_name ASC
                 LIMIT 5",
            )?;
            let rows = stmt.query_map(params![since_hour_bucket], |r| {
                Ok(HourlyToolAggregate {
                    server_id: r.get(0)?,
                    tool_name: r.get(1)?,
                    calls: r.get::<_, i64>(2)?.max(0) as u64,
                    error: r.get::<_, i64>(3)?.max(0) as u64,
                })
            })?;
            for row in rows {
                top_tools.push(row?);
            }
        }

        let mut top_clients = Vec::new();
        {
            let mut stmt = conn.prepare(
                "SELECT client_id, COALESCE(SUM(ok_count + error_count), 0) AS calls, COALESCE(SUM(error_count), 0) AS errs
                 FROM call_stats_hourly
                 WHERE hour_bucket >= ?1
                 GROUP BY client_id
                 ORDER BY calls DESC, client_id ASC
                 LIMIT 5",
            )?;
            let rows = stmt.query_map(params![since_hour_bucket], |r| {
                Ok(HourlyClientAggregate {
                    client_id: r.get(0)?,
                    calls: r.get::<_, i64>(1)?.max(0) as u64,
                    error: r.get::<_, i64>(2)?.max(0) as u64,
                })
            })?;
            for row in rows {
                top_clients.push(row?);
            }
        }

        let mut active_servers_30d = HashSet::new();
        {
            let mut stmt = conn.prepare(
                "SELECT DISTINCT server_id
                 FROM call_stats_hourly
                 WHERE hour_bucket >= ?1 AND (ok_count + error_count) > 0",
            )?;
            let rows = stmt.query_map(params![cutoff_30d_hour], |r| r.get::<_, String>(0))?;
            for row in rows {
                active_servers_30d.insert(row?);
            }
        }

        Ok(HourlyStatsQueryResult {
            buckets_map,
            total_ok,
            total_error,
            today_calls,
            top_servers,
            top_tools,
            top_clients,
            active_servers_30d,
        })
    }
}

#[cfg(test)]
mod tests {
    use rusqlite_migration::{M, Migrations};

    use super::*;
    use crate::store::{
        CURRENT_DB_VERSION, CallFilter, MIGRATION_V1, MIGRATION_V2, MIGRATION_V3, MIGRATION_V4,
        MIGRATION_V5, MIGRATION_V6, MIGRATION_V7, MIGRATION_V8, NewCallRecord, OwnedCallRecord,
        configure_connection,
    };

    #[test]
    fn migration_v9_backfills_last_30d_calls_and_excludes_old_blocked_and_meta() {
        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join("v8.db");
        let now = Utc::now().timestamp();
        let two_hours_ago = now - 7200;
        let forty_days_ago = now - 40 * 86_400;

        {
            let mut conn = Connection::open(&db_path).unwrap();
            configure_connection(&conn, true).unwrap();
            Migrations::from_slice(&[
                M::up(MIGRATION_V1),
                M::up(MIGRATION_V2),
                M::up(MIGRATION_V3),
                M::up(MIGRATION_V4),
                M::up(MIGRATION_V5),
                M::up(MIGRATION_V6),
                M::up(MIGRATION_V7),
                M::up(MIGRATION_V8),
            ])
            .to_latest(&mut conn)
            .unwrap();

            let rows = [
                (now, "Claude Code", "github", "search_code", "ok"),
                (now, "Claude Code", "github", "search_code", "tool_error"),
                (two_hours_ago, "Cursor", "github", "create_issue", "failed"),
                (now, "", "memory", "read_graph", "ok"),
                (now, "Claude Code", "github", "search_code", "blocked"),
                (now, "Claude Code", "zevan", "zevan__use_project", "ok"),
                (forty_days_ago, "Claude Code", "old_srv", "old_tool", "ok"),
            ];
            for (ts, agent, upstream, tool, status) in rows {
                conn.execute(
                    "INSERT INTO calls (ts, session_id, project, agent, upstream, tool, duration_ms, status)
                     VALUES (?1, 's1', '', ?2, ?3, ?4, 10, ?5)",
                    params![ts, agent, upstream, tool, status],
                )
                .unwrap();
            }
        }

        let store = ZevanStore::open(&db_path).unwrap();
        assert_eq!(store.db_schema_version(), CURRENT_DB_VERSION as u32);

        let cutoff = utc_hour_cutoff(30);
        let today = Utc::now().format("%Y-%m-%d").to_string();
        let stats = store
            .query_hourly_stats_overview(&cutoff, false, &today, &cutoff)
            .unwrap();
        assert_eq!(stats.total_ok, 2);
        assert_eq!(stats.total_error, 2);
        assert!(stats.active_servers_30d.contains("github"));
        assert!(stats.active_servers_30d.contains("memory"));
        assert!(!stats.active_servers_30d.contains("old_srv"));
        assert!(!stats.active_servers_30d.contains("zevan"));
        assert!(
            stats
                .top_clients
                .iter()
                .any(|c| c.client_id == "unknown" && c.calls == 1)
        );
    }

    #[test]
    fn clear_calls_preserves_hourly_stats_by_default_and_resets_when_requested() {
        let dir = tempfile::tempdir().unwrap();
        let store = ZevanStore::open(&dir.path().join("zevan.db")).unwrap();

        store
            .record_call(&NewCallRecord {
                session_id: "s1",
                project: "",
                agent: "Claude Code",
                upstream: "github",
                tool: "list_prs",
                duration_ms: 20,
                ..NewCallRecord::for_test(CallStatus::Ok)
            })
            .unwrap();
        store.enqueue_call(OwnedCallRecord {
            ts: 0,
            session_id: "s1".into(),
            project: "".into(),
            agent: "Cursor".into(),
            upstream: "github".into(),
            tool: "list_prs".into(),
            duration_ms: 15,
            status: CallStatus::Failed,
            error: Some("timeout".into()),
            request_json: None,
            response_json: None,
            request_bytes: None,
            response_bytes: None,
            request_truncated: false,
            response_truncated: false,
        });

        let deleted = store.clear_all_calls_with_options(false).unwrap();
        assert_eq!(deleted, 2);
        assert!(
            store
                .query_calls(&CallFilter::default())
                .unwrap()
                .is_empty()
        );

        let cutoff = utc_hour_cutoff(30);
        let today = Utc::now().format("%Y-%m-%d").to_string();
        let preserved = store
            .query_hourly_stats_overview(&cutoff, false, &today, &cutoff)
            .unwrap();
        assert_eq!(preserved.total_ok, 1);
        assert_eq!(preserved.total_error, 1);

        // Pruning removes buckets older than 30 days
        {
            let conn = store.write_conn.as_ref().unwrap().lock();
            let old_bucket = utc_hour_cutoff(45);
            conn.execute(
                "INSERT INTO call_stats_hourly (hour_bucket, server_id, tool_name, client_id, ok_count, error_count)
                 VALUES (?1, 'legacy', 'old_op', 'codex', 5, 1)",
                params![old_bucket],
            )
            .unwrap();
        }
        assert_eq!(
            store
                .prune_old_hourly_stats(HOURLY_STATS_RETENTION_DAYS)
                .unwrap(),
            1
        );

        // Explicit reset wipes call_stats_hourly too
        store.clear_all_calls_with_options(true).unwrap();
        let wiped = store
            .query_hourly_stats_overview(&cutoff, false, &today, &cutoff)
            .unwrap();
        assert_eq!(wiped.total_ok, 0);
        assert_eq!(wiped.total_error, 0);
    }

    #[test]
    fn today_calls_query_uses_index_and_prune_ts_is_per_store_and_sticky_on_error() {
        let dir = tempfile::tempdir().unwrap();
        let store_a = ZevanStore::open(&dir.path().join("a.db")).unwrap();
        let store_b = ZevanStore::open(&dir.path().join("b.db")).unwrap();

        let (start, end) = day_hour_bucket_bounds("2026-12-21").unwrap();
        assert_eq!(start, "2026-12-21T00");
        assert_eq!(end, "2026-12-22T00");

        let plan: String = {
            let conn = store_a.read_conn.lock();
            conn.query_row(
                "EXPLAIN QUERY PLAN
                 SELECT COALESCE(SUM(ok_count + error_count), 0)
                 FROM call_stats_hourly
                 WHERE hour_bucket >= ?1 AND hour_bucket < ?2",
                params![start, end],
                |r| r.get(3),
            )
            .unwrap()
        };
        assert!(
            plan.contains("USING INDEX") || plan.contains("USING COVERING INDEX"),
            "expected index range scan in query plan, got: {plan}"
        );

        let now = Utc::now().timestamp();
        {
            let conn = store_a.write_conn.as_ref().unwrap().lock();
            maybe_prune_hourly_on_conn(&conn, &store_a.last_hourly_prune_ts, now);
        }
        assert_eq!(store_a.last_hourly_prune_ts.load(Ordering::Acquire), now);
        assert_eq!(store_b.last_hourly_prune_ts.load(Ordering::Acquire), 0);

        // Failing delete must not advance the prune timestamp
        {
            let conn = store_b.write_conn.as_ref().unwrap().lock();
            conn.execute_batch("DROP TABLE call_stats_hourly;").unwrap();
            maybe_prune_hourly_on_conn(&conn, &store_b.last_hourly_prune_ts, now);
        }
        assert_eq!(store_b.last_hourly_prune_ts.load(Ordering::Acquire), 0);
    }
}
