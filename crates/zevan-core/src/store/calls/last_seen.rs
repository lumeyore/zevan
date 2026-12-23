//! Indexed loose-index-scan lookup for latest client activity timestamps across `calls` and `sessions`.

use std::collections::BTreeMap;

use rusqlite::Connection;

use crate::error::ZevanResult;
use crate::store::{ClientLastSeenRow, ZevanStore};

/// Append-only SQLite migration v11 indexing session last-seen timestamps per `(agent, project)`.
pub(in crate::store) const MIGRATION_V11: &str = "
CREATE INDEX IF NOT EXISTS idx_sessions_agent_project_last_ts
ON sessions(agent, project, COALESCE(ended_at, started_at) DESC);
";

const LATEST_CALLS_LAST_SEEN_SQL: &str = "
WITH RECURSIVE
  agents(agent) AS (
    SELECT MIN(agent) FROM calls
    UNION ALL
    SELECT (SELECT MIN(agent) FROM calls WHERE agent > agents.agent)
    FROM agents
    WHERE agents.agent IS NOT NULL
  ),
  pairs(agent, project) AS (
    SELECT a.agent,
           (SELECT MIN(project) FROM calls WHERE agent = a.agent)
    FROM agents a
    WHERE a.agent IS NOT NULL
    UNION ALL
    SELECT p.agent,
           (SELECT MIN(project) FROM calls WHERE agent = p.agent AND project > p.project)
    FROM pairs p
    WHERE p.project IS NOT NULL
  )
SELECT p.agent,
       p.project,
       (SELECT ts
        FROM calls
        WHERE agent = p.agent AND project = p.project
        ORDER BY ts DESC
        LIMIT 1) AS last_ts
FROM pairs p
WHERE p.project IS NOT NULL
";

const LATEST_SESSIONS_LAST_SEEN_SQL: &str = "
WITH RECURSIVE
  agents(agent) AS (
    SELECT MIN(agent) FROM sessions
    UNION ALL
    SELECT (SELECT MIN(agent) FROM sessions WHERE agent > agents.agent)
    FROM agents
    WHERE agents.agent IS NOT NULL
  ),
  pairs(agent, project) AS (
    SELECT a.agent,
           (SELECT MIN(project) FROM sessions WHERE agent = a.agent)
    FROM agents a
    WHERE a.agent IS NOT NULL
    UNION ALL
    SELECT p.agent,
           (SELECT MIN(project) FROM sessions WHERE agent = p.agent AND project > p.project)
    FROM pairs p
    WHERE p.project IS NOT NULL
  )
SELECT p.agent,
       p.project,
       (SELECT COALESCE(ended_at, started_at)
        FROM sessions
        WHERE agent = p.agent AND project = p.project
        ORDER BY COALESCE(ended_at, started_at) DESC
        LIMIT 1) AS last_ts
FROM pairs p
WHERE p.project IS NOT NULL
";

/// Merges `(agent, project, last_ts)` rows produced by an indexed loose-scan query into `merged`.
fn collect_last_seen_from_query(
    conn: &Connection,
    sql: &str,
    merged: &mut BTreeMap<(String, String), i64>,
) -> ZevanResult<()> {
    let mut stmt = conn.prepare_cached(sql)?;
    let rows = stmt.query_map([], |r| {
        Ok((
            r.get::<_, String>(0)?,
            r.get::<_, String>(1)?,
            r.get::<_, Option<i64>>(2)?,
        ))
    })?;
    for row in rows {
        let (agent, project, last_ts) = row?;
        if let Some(ts) = last_ts {
            merged
                .entry((agent, project))
                .and_modify(|prev| *prev = (*prev).max(ts))
                .or_insert(ts);
        }
    }
    Ok(())
}

impl ZevanStore {
    /// Queries latest activity timestamps per `(agent, project)` across `calls` and `sessions`.
    pub fn latest_client_last_seen(&self) -> ZevanResult<Vec<ClientLastSeenRow>> {
        self.flush_pending_calls_if_any();
        let conn = self.read_conn.lock();
        let mut merged: BTreeMap<(String, String), i64> = BTreeMap::new();
        collect_last_seen_from_query(&conn, LATEST_CALLS_LAST_SEEN_SQL, &mut merged)?;
        collect_last_seen_from_query(&conn, LATEST_SESSIONS_LAST_SEEN_SQL, &mut merged)?;
        Ok(merged
            .into_iter()
            .map(|((agent, project), last_ts)| ClientLastSeenRow {
                agent,
                project,
                last_ts,
            })
            .collect())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use rusqlite::Connection;
    use rusqlite_migration::Migrations;

    use crate::store::{CURRENT_DB_VERSION, DB_MIGRATIONS, configure_connection};

    fn explain_plan(conn: &Connection, sql: &str) -> String {
        let mut stmt = conn.prepare(&format!("EXPLAIN QUERY PLAN {sql}")).unwrap();
        stmt.query_map([], |r| r.get::<_, String>(3))
            .unwrap()
            .collect::<Result<Vec<_>, _>>()
            .unwrap()
            .join(" / ")
    }

    fn legacy_union_last_seen(conn: &Connection) -> BTreeMap<(String, String), i64> {
        let mut stmt = conn
            .prepare(
                "SELECT agent, project, MAX(last_ts) AS max_ts
                 FROM (
                     SELECT agent, project, ts AS last_ts FROM calls
                     UNION ALL
                     SELECT agent, project, COALESCE(ended_at, started_at) AS last_ts FROM sessions
                 )
                 GROUP BY agent, project",
            )
            .unwrap();
        stmt.query_map([], |r| {
            Ok((
                (r.get::<_, String>(0)?, r.get::<_, String>(1)?),
                r.get::<_, i64>(2)?,
            ))
        })
        .unwrap()
        .collect::<Result<BTreeMap<_, _>, _>>()
        .unwrap()
    }

    #[test]
    fn latest_client_last_seen_query_plans_use_covering_indexes_without_table_scans() {
        let dir = tempfile::tempdir().unwrap();
        let store = ZevanStore::open(&dir.path().join("plan.db")).unwrap();
        let conn = store.read_conn.lock();

        let calls_plan = explain_plan(&conn, LATEST_CALLS_LAST_SEEN_SQL);
        println!("calls plan: {calls_plan}");
        assert!(
            calls_plan.contains("SEARCH calls USING COVERING INDEX idx_calls_agent_project_ts"),
            "calls plan must use covering index idx_calls_agent_project_ts: {calls_plan}"
        );
        assert!(
            !calls_plan.contains("SCAN calls"),
            "calls plan must not scan calls table: {calls_plan}"
        );
        assert!(
            !calls_plan.contains("TEMP B-TREE"),
            "calls plan must not build a temp B-tree: {calls_plan}"
        );

        let sessions_plan = explain_plan(&conn, LATEST_SESSIONS_LAST_SEEN_SQL);
        println!("sessions plan: {sessions_plan}");
        assert!(
            sessions_plan.contains(
                "SEARCH sessions USING COVERING INDEX idx_sessions_agent_project_last_ts"
            ),
            "sessions plan must use covering index idx_sessions_agent_project_last_ts: {sessions_plan}"
        );
        assert!(
            !sessions_plan.contains("SCAN sessions"),
            "sessions plan must not scan sessions table: {sessions_plan}"
        );
        assert!(
            !sessions_plan.contains("TEMP B-TREE"),
            "sessions plan must not build a temp B-tree: {sessions_plan}"
        );
    }

    #[test]
    fn latest_client_last_seen_matches_legacy_union_semantics_across_edge_cases() {
        let dir = tempfile::tempdir().unwrap();
        let store = ZevanStore::open(&dir.path().join("equiv.db")).unwrap();

        // Empty database returns empty list
        assert!(store.latest_client_last_seen().unwrap().is_empty());

        {
            let conn = store.write_conn.as_ref().unwrap().lock();
            conn.execute_batch(
                "
                INSERT INTO calls(ts, session_id, project, agent, upstream, tool, duration_ms, status) VALUES
                  (100, 's1', '', 'claude-code', 'srv', 't', 1, 'ok'),
                  (250, 's2', '', 'claude-code', 'srv', 't', 1, 'ok'),
                  (180, 's3', 'alpha', 'claude-code', 'srv', 't', 1, 'ok'),
                  (320, 's4', 'beta', 'claude-code', 'srv', 't', 1, 'failed'),
                  (400, 's5', '', 'ZCode', 'srv', 't', 1, 'ok'),
                  (410, 's6', '', 'zcode', 'srv', 't', 1, 'ok'),
                  (500, 's7', 'custom-proj', 'My Custom Agent', 'srv', 't', 1, 'ok'),
                  (50,  's8', '', '', 'srv', 't', 1, 'ok');
                INSERT INTO sessions(id, project, agent, client_name, client_version, started_at, ended_at, end_reason) VALUES
                  ('sess-call-older', '', 'claude-code', 'claude', '1.0', 200, 220, 'closed'),
                  ('sess-call-newer-ended', 'alpha', 'claude-code', 'claude', '1.0', 150, 290, 'closed'),
                  ('sess-call-newer-open', 'beta', 'claude-code', 'claude', '1.0', 350, NULL, NULL),
                  ('sess-only-open', '', 'session-only-agent', 'so', '1.0', 600, NULL, NULL),
                  ('sess-only-ended-older', '', 'session-only-agent', 'so', '1.0', 500, 550, 'closed'),
                  ('sess-only-proj-ended', 'proj-x', 'session-only-agent', 'so', '1.0', 700, 720, 'closed'),
                  ('sess-only-proj-open-older', 'proj-x', 'session-only-agent', 'so', '1.0', 680, NULL, NULL),
                  ('sess-custom-open', '', 'My Custom Agent', 'mca', '1.0', 510, NULL, NULL),
                  ('sess-empty-agent', '', '', '', '1.0', 90, NULL, NULL);
                ",
            )
            .unwrap();
        }

        let actual: BTreeMap<(String, String), i64> = store
            .latest_client_last_seen()
            .unwrap()
            .into_iter()
            .map(|r| ((r.agent, r.project), r.last_ts))
            .collect();
        let expected = {
            let conn = store.read_conn.lock();
            legacy_union_last_seen(&conn)
        };
        assert_eq!(actual, expected);

        assert_eq!(actual[&("claude-code".into(), "".into())], 250);
        assert_eq!(actual[&("claude-code".into(), "alpha".into())], 290);
        assert_eq!(actual[&("claude-code".into(), "beta".into())], 350);
        assert_eq!(actual[&("ZCode".into(), "".into())], 400);
        assert_eq!(actual[&("zcode".into(), "".into())], 410);
        assert_eq!(actual[&("My Custom Agent".into(), "".into())], 510);
        assert_eq!(
            actual[&("My Custom Agent".into(), "custom-proj".into())],
            500
        );
        assert_eq!(actual[&("session-only-agent".into(), "".into())], 600);
        assert_eq!(actual[&("session-only-agent".into(), "proj-x".into())], 720);
        assert_eq!(actual[&("".into(), "".into())], 90);
    }

    #[test]
    fn migration_v10_to_v11_creates_sessions_last_seen_index_and_preserves_data() {
        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join("v10.db");
        {
            let mut conn = Connection::open(&db_path).unwrap();
            configure_connection(&conn, true).unwrap();
            Migrations::from_slice(&DB_MIGRATIONS[..10])
                .to_latest(&mut conn)
                .unwrap();
            conn.execute(
                "INSERT INTO sessions(id, project, agent, client_name, client_version, started_at, ended_at, end_reason)
                 VALUES ('s-v10', 'demo', 'codex', 'codex', '1.0', 1000, 1050, 'closed')",
                [],
            )
            .unwrap();
        }

        let store = ZevanStore::open(&db_path).unwrap();
        assert_eq!(store.db_schema_version(), CURRENT_DB_VERSION as u32);
        let rows = store.latest_client_last_seen().unwrap();
        assert_eq!(
            rows,
            vec![ClientLastSeenRow {
                agent: "codex".into(),
                project: "demo".into(),
                last_ts: 1050,
            }]
        );
    }
}
