//! Daily pure-numeric tool usage counters (`tool_usage_daily`), migration v4, and clear-logs decoupling.

use std::collections::HashMap;

use chrono::{DateTime, Duration, Utc};
use rusqlite::{Connection, Transaction, params};

use crate::error::ZevanResult;

use super::{CallStatus, ZevanStore, stats_hourly::record_hourly_batch_in_tx};

/// Retention window in UTC days for `tool_usage_daily` rows.
pub(crate) const USAGE_DAILY_RETENTION_DAYS: i64 = 90;

/// Rolling lookback window in UTC days for frequency-based pin recommendations.
pub(crate) const USAGE_RECOMMENDATION_WINDOW_DAYS: i64 = 30;

/// Append-only SQLite migration v4 creating `tool_usage_daily` and backfilling the last 30 days.
pub(super) const MIGRATION_V4: &str = "
CREATE TABLE IF NOT EXISTS tool_usage_daily (
    scope_project TEXT NOT NULL,
    upstream TEXT NOT NULL,
    tool_name TEXT NOT NULL,
    day_utc TEXT NOT NULL,
    call_count INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (scope_project, upstream, tool_name, day_utc)
);
CREATE INDEX IF NOT EXISTS idx_tool_usage_daily_day ON tool_usage_daily(day_utc);
INSERT INTO tool_usage_daily (scope_project, upstream, tool_name, day_utc, call_count)
SELECT
    COALESCE(project, '') AS scope_project,
    upstream,
    tool AS tool_name,
    date(ts, 'unixepoch') AS day_utc,
    COUNT(*) AS call_count
FROM calls
WHERE ts >= CAST(strftime('%s', 'now', '-30 days') AS INTEGER)
  AND status IN ('ok', 'tool_error')
  AND upstream != ''
  AND upstream != 'zevan'
  AND tool != ''
GROUP BY COALESCE(project, ''), upstream, tool, date(ts, 'unixepoch')
ON CONFLICT(scope_project, upstream, tool_name, day_utc) DO UPDATE SET
    call_count = MAX(tool_usage_daily.call_count, excluded.call_count);
";

/// Upsert SQL incrementing one daily tool usage counter atomically.
pub(super) const UPSERT_USAGE_DAILY_SQL: &str = "
INSERT INTO tool_usage_daily (scope_project, upstream, tool_name, day_utc, call_count)
VALUES (?1, ?2, ?3, ?4, 1)
ON CONFLICT(scope_project, upstream, tool_name, day_utc) DO UPDATE SET
    call_count = tool_usage_daily.call_count + 1
";

/// Returns whether a completed call represents a real upstream tool execution to count in `tool_usage_daily`.
pub(super) fn is_countable_tool_usage(status: CallStatus, upstream: &str, tool: &str) -> bool {
    matches!(status, CallStatus::Ok | CallStatus::ToolError)
        && !upstream.is_empty()
        && upstream != "zevan"
        && !tool.is_empty()
}

/// Formats a Unix timestamp in seconds as a UTC `YYYY-MM-DD` date string.
pub(super) fn utc_day_string(ts: i64) -> String {
    DateTime::from_timestamp(ts, 0)
        .unwrap_or_else(Utc::now)
        .format("%Y-%m-%d")
        .to_string()
}

/// Computes the inclusive UTC `YYYY-MM-DD` lower bound for a rolling `days` window.
pub(crate) fn utc_day_cutoff(days: i64) -> String {
    (Utc::now() - Duration::days(days.max(1)))
        .format("%Y-%m-%d")
        .to_string()
}

/// Increments a single `tool_usage_daily` counter on an open write connection.
pub(super) fn record_usage_daily_on_conn(
    conn: &Connection,
    scope_project: &str,
    upstream: &str,
    tool_name: &str,
    ts: i64,
) -> rusqlite::Result<()> {
    let day = utc_day_string(ts);
    conn.execute(
        UPSERT_USAGE_DAILY_SQL,
        params![scope_project, upstream, tool_name, day],
    )?;
    Ok(())
}

/// Migrates `tool_usage_daily` rows when a project ID is renamed inside an active transaction.
pub(super) fn rename_project_usage_daily_in_tx(
    tx: &Transaction<'_>,
    old_id: &str,
    new_id: &str,
) -> rusqlite::Result<()> {
    tx.execute(
        "INSERT INTO tool_usage_daily (scope_project, upstream, tool_name, day_utc, call_count)
         SELECT ?2, upstream, tool_name, day_utc, call_count
         FROM tool_usage_daily
         WHERE scope_project = ?1
         ON CONFLICT(scope_project, upstream, tool_name, day_utc) DO UPDATE SET
             call_count = tool_usage_daily.call_count + excluded.call_count",
        params![old_id, new_id],
    )?;
    tx.execute(
        "DELETE FROM tool_usage_daily WHERE scope_project = ?1",
        params![old_id],
    )?;
    Ok(())
}

impl ZevanStore {
    /// Clears all historical call audit records while preserving `tool_usage_daily` counters.
    pub fn clear_all_calls(&self) -> ZevanResult<u64> {
        self.clear_all_calls_with_options(false)
    }

    /// Clears all historical call audit records and optionally resets `tool_usage_daily` counters.
    pub fn clear_all_calls_with_options(&self, reset_usage_stats: bool) -> ZevanResult<u64> {
        let Some(ref lock) = self.write_conn else {
            return Err(self.read_only_err());
        };
        if reset_usage_stats {
            let dropped = self.call_audit_queue.clear() as u64;
            let mut conn = lock.lock();
            let tx = conn.transaction()?;
            let deleted = tx.execute("DELETE FROM calls", [])?;
            tx.execute("DELETE FROM tool_usage_daily", [])?;
            tx.execute("DELETE FROM call_stats_hourly", [])?;
            tx.commit()?;
            return Ok(deleted as u64 + dropped);
        }

        // Preserve countable queued usage increments before clearing `calls`
        let queued = self.call_audit_queue.drain();
        let mut conn = lock.lock();
        let tx = conn.transaction()?;
        {
            let mut usage_stmt = tx.prepare(UPSERT_USAGE_DAILY_SQL)?;
            for rec in &queued {
                if is_countable_tool_usage(rec.status, &rec.upstream, &rec.tool) {
                    let day = utc_day_string(rec.ts);
                    usage_stmt.execute(params![rec.project, rec.upstream, rec.tool, day])?;
                }
            }
            record_hourly_batch_in_tx(&tx, &queued)?;
        }
        let deleted = tx.execute("DELETE FROM calls", [])?;
        tx.commit()?;
        Ok(deleted as u64 + queued.len() as u64)
    }

    /// Prunes `tool_usage_daily` rows older than `retention_days` UTC days.
    pub fn prune_old_usage_daily(&self, retention_days: i64) -> ZevanResult<usize> {
        let Some(ref lock) = self.write_conn else {
            return Ok(0);
        };
        let cutoff = utc_day_cutoff(retention_days);
        let conn = lock.lock();
        let deleted = conn.execute(
            "DELETE FROM tool_usage_daily WHERE day_utc < ?1",
            params![cutoff],
        )?;
        Ok(deleted)
    }

    /// Aggregates 30-day tool call counts from `tool_usage_daily`, optionally filtered to one project scope.
    pub fn query_tool_usage_30d(
        &self,
        scope_project: Option<&str>,
    ) -> ZevanResult<HashMap<(String, String), u64>> {
        self.flush_pending_calls_if_any();
        let cutoff = utc_day_cutoff(USAGE_RECOMMENDATION_WINDOW_DAYS);
        let conn = self.read_conn.lock();
        let mut out: HashMap<(String, String), u64> = HashMap::new();
        match scope_project {
            Some(pid) => {
                let mut stmt = conn.prepare(
                    "SELECT upstream, tool_name, COALESCE(SUM(call_count), 0)
                     FROM tool_usage_daily
                     WHERE scope_project = ?1 AND day_utc >= ?2
                     GROUP BY upstream, tool_name",
                )?;
                let rows = stmt.query_map(params![pid, cutoff], |r| {
                    Ok((
                        r.get::<_, String>(0)?,
                        r.get::<_, String>(1)?,
                        r.get::<_, i64>(2)?,
                    ))
                })?;
                for row in rows {
                    let (upstream, tool, total) = row?;
                    if total > 0 {
                        out.insert((upstream, tool), total as u64);
                    }
                }
            }
            None => {
                let mut stmt = conn.prepare(
                    "SELECT upstream, tool_name, COALESCE(SUM(call_count), 0)
                     FROM tool_usage_daily
                     WHERE day_utc >= ?1
                     GROUP BY upstream, tool_name",
                )?;
                let rows = stmt.query_map(params![cutoff], |r| {
                    Ok((
                        r.get::<_, String>(0)?,
                        r.get::<_, String>(1)?,
                        r.get::<_, i64>(2)?,
                    ))
                })?;
                for row in rows {
                    let (upstream, tool, total) = row?;
                    if total > 0 {
                        out.insert((upstream, tool), total as u64);
                    }
                }
            }
        }
        Ok(out)
    }
}

#[cfg(test)]
mod tests {
    use rusqlite_migration::{M, Migrations};

    use super::*;
    use crate::store::{
        CURRENT_DB_VERSION, CallFilter, MIGRATION_V1, MIGRATION_V2, MIGRATION_V3, NewCallRecord,
        OwnedCallRecord, configure_connection,
    };

    #[test]
    fn migration_v4_backfills_valid_30d_calls_and_excludes_blocked_meta_old() {
        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join("v3.db");
        let now = Utc::now().timestamp();
        let five_days_ago = now - 5 * 86_400;
        let forty_five_days_ago = now - 45 * 86_400;

        {
            let mut conn = Connection::open(&db_path).unwrap();
            configure_connection(&conn, true).unwrap();
            Migrations::from_slice(&[
                M::up(MIGRATION_V1),
                M::up(MIGRATION_V2),
                M::up(MIGRATION_V3),
            ])
            .to_latest(&mut conn)
            .unwrap();

            let rows = [
                (now, "", "github", "create_issue", "ok"),
                (now, "", "github", "create_issue", "ok"),
                (now, "", "github", "create_issue", "tool_error"),
                (now, "", "github", "create_issue", "blocked"),
                (now, "", "github", "create_issue", "failed"),
                (now, "", "zevan", "zevan__use_project", "ok"),
                (five_days_ago, "proj1", "jira", "get_issue", "ok"),
                (five_days_ago, "proj1", "jira", "get_issue", "tool_error"),
                (forty_five_days_ago, "", "github", "old_tool", "ok"),
            ];
            for (ts, project, upstream, tool, status) in rows {
                conn.execute(
                    "INSERT INTO calls (ts, session_id, project, agent, upstream, tool, duration_ms, status)
                     VALUES (?1, 's1', ?2, 'codex', ?3, ?4, 10, ?5)",
                    params![ts, project, upstream, tool, status],
                )
                .unwrap();
            }
        }

        let store = ZevanStore::open(&db_path).unwrap();
        assert_eq!(store.db_schema_version(), CURRENT_DB_VERSION as u32);

        let all_usage = store.query_tool_usage_30d(None).unwrap();
        assert_eq!(
            all_usage.get(&("github".into(), "create_issue".into())),
            Some(&3)
        );
        assert_eq!(
            all_usage.get(&("jira".into(), "get_issue".into())),
            Some(&2)
        );
        assert!(!all_usage.contains_key(&("zevan".into(), "zevan__use_project".into())));
        assert!(!all_usage.contains_key(&("github".into(), "old_tool".into())));

        let proj_usage = store.query_tool_usage_30d(Some("proj1")).unwrap();
        assert_eq!(proj_usage.len(), 1);
        assert_eq!(
            proj_usage.get(&("jira".into(), "get_issue".into())),
            Some(&2)
        );
    }

    #[test]
    fn clear_calls_decouples_usage_daily_and_respects_reset_and_prune_and_rename() {
        let dir = tempfile::tempdir().unwrap();
        let store = ZevanStore::open(&dir.path().join("zevan.db")).unwrap();

        // Direct record + queued flushed + queued unflushed before clear
        store
            .record_call(&NewCallRecord {
                session_id: "s1",
                project: "",
                agent: "codex",
                upstream: "github",
                tool: "search_code",
                duration_ms: 12,
                ..NewCallRecord::for_test(CallStatus::Ok)
            })
            .unwrap();
        store.enqueue_call(OwnedCallRecord {
            ts: 0,
            session_id: "s1".into(),
            project: "alpha".into(),
            agent: "codex".into(),
            upstream: "jira".into(),
            tool: "list_issues".into(),
            duration_ms: 15,
            status: CallStatus::ToolError,
            error: Some("upstream err".into()),
            request_json: None,
            response_json: None,
            request_bytes: None,
            response_bytes: None,
            request_truncated: false,
            response_truncated: false,
        });
        store.flush_call_audit().unwrap();

        // Blocked and built-in calls must not increment tool_usage_daily
        store
            .record_call(&NewCallRecord {
                session_id: "s1",
                project: "",
                agent: "codex",
                upstream: "github",
                tool: "search_code",
                duration_ms: 2,
                ..NewCallRecord::for_test(CallStatus::Blocked)
            })
            .unwrap();
        store
            .record_call(&NewCallRecord {
                session_id: "s1",
                project: "",
                agent: "codex",
                upstream: "zevan",
                tool: "zevan__call_tool",
                duration_ms: 1,
                ..NewCallRecord::for_test(CallStatus::Ok)
            })
            .unwrap();

        // Queued un-flushed call should still be preserved in usage stats on clear(false)
        store.enqueue_call(OwnedCallRecord {
            ts: 0,
            session_id: "s1".into(),
            project: "".into(),
            agent: "codex".into(),
            upstream: "github".into(),
            tool: "search_code".into(),
            duration_ms: 9,
            status: CallStatus::Ok,
            error: None,
            request_json: None,
            response_json: None,
            request_bytes: None,
            response_bytes: None,
            request_truncated: false,
            response_truncated: false,
        });

        let deleted = store.clear_all_calls_with_options(false).unwrap();
        assert_eq!(deleted, 5);
        assert!(
            store
                .query_calls(&CallFilter::default())
                .unwrap()
                .is_empty()
        );

        let usage = store.query_tool_usage_30d(None).unwrap();
        assert_eq!(
            usage.get(&("github".into(), "search_code".into())),
            Some(&2)
        );
        assert_eq!(usage.get(&("jira".into(), "list_issues".into())), Some(&1));

        // Project rename migrates tool_usage_daily scope_project
        store.rename_project("alpha", "beta").unwrap();
        assert!(
            store
                .query_tool_usage_30d(Some("alpha"))
                .unwrap()
                .is_empty()
        );
        assert_eq!(
            store
                .query_tool_usage_30d(Some("beta"))
                .unwrap()
                .get(&("jira".into(), "list_issues".into())),
            Some(&1)
        );

        // Pruning drops rows older than 90 UTC days while retaining recent rows
        {
            let conn = store.write_conn.as_ref().unwrap().lock();
            let old_day = utc_day_cutoff(120);
            conn.execute(
                "INSERT INTO tool_usage_daily (scope_project, upstream, tool_name, day_utc, call_count)
                 VALUES ('', 'github', 'ancient', ?1, 7)",
                params![old_day],
            )
            .unwrap();
        }
        assert_eq!(
            store
                .prune_old_usage_daily(USAGE_DAILY_RETENTION_DAYS)
                .unwrap(),
            1
        );
        assert_eq!(
            store
                .query_tool_usage_30d(None)
                .unwrap()
                .get(&("github".into(), "search_code".into())),
            Some(&2)
        );

        // Clearing with reset_usage_stats=true wipes tool_usage_daily too
        store.clear_all_calls_with_options(true).unwrap();
        assert!(store.query_tool_usage_30d(None).unwrap().is_empty());
    }
}
