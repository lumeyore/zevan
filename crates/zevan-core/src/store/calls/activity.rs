//! Indexed business call lookup for configured agents.

use crate::error::ZevanResult;
use crate::store::ZevanStore;
use std::collections::HashMap;

// Explicit project and subscription views can be borrowed by stateless calls
const LATEST: &str = "
SELECT a.value, c.ts, c.status, s.client_name
FROM json_each(?1) a
CROSS JOIN calls c ON c.id = (
 SELECT id FROM calls
 WHERE agent COLLATE NOCASE = a.value AND status != 'blocked'
 AND upstream != '' AND upstream != 'zevan'
 ORDER BY ts DESC, id DESC LIMIT 1
)
LEFT JOIN sessions s ON s.id=c.session_id AND c.session_id NOT LIKE 'inline:%'
 AND c.session_id NOT LIKE 'sub-%' AND s.project=''
 AND s.agent=c.agent AND s.started_at<=c.ts AND (s.ended_at IS NULL OR s.ended_at>=c.ts)";

/// Retained audit outcome with optional session provenance.
pub(crate) struct AgentCall {
    pub ts: i64,
    pub status: String,
    pub source: Option<String>,
}

impl ZevanStore {
    /// Reads one retained outcome per distinct configured agent in a single statement.
    pub(crate) fn latest_agent_calls(
        &self,
        agents: &[String],
    ) -> ZevanResult<HashMap<String, AgentCall>> {
        self.flush_call_audit()?;
        let conn = self.read_conn.lock();
        let mut stmt = conn.prepare_cached(LATEST)?;
        let rows = stmt.query_map([serde_json::to_string(agents)?], |r| {
            Ok((
                r.get(0)?,
                AgentCall {
                    ts: r.get(1)?,
                    status: r.get(2)?,
                    source: r.get(3)?,
                },
            ))
        })?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn activity_plan_and_retained_outcomes() {
        let dir = tempfile::tempdir().unwrap();
        let store = ZevanStore::open(&dir.path().join("test.db")).unwrap();
        {
            let db = store.write_conn.as_ref().unwrap().lock();
            let mut stmt = db.prepare(&format!("EXPLAIN QUERY PLAN {LATEST}")).unwrap();
            let plan = stmt
                .query_map(["[]"], |r| r.get::<_, String>(3))
                .unwrap()
                .collect::<Result<Vec<_>, _>>()
                .unwrap()
                .join(" / ");
            println!("{plan}");
            assert!(
                plan.contains("SEARCH calls USING INDEX idx_calls_agent_nc")
                    && plan.contains("SEARCH c USING INTEGER PRIMARY KEY")
                    && !plan.contains("TEMP B-TREE")
                    && !plan.contains("SCAN calls"),
                "{plan}"
            );
            db.execute_batch("
 INSERT INTO sessions VALUES ('s','','Demo','demo-OV-Hook','',1,NULL,NULL),('inline:x','','x','reused','',1,NULL,NULL),('sub-y','','y','borrowed','',1,NULL,NULL),('z','p','z','borrowed','',1,NULL,NULL);
 INSERT INTO calls(ts,session_id,project,agent,upstream,tool,duration_ms,status) VALUES
 (3,'s','old','Demo','srv','a',1,'ok'),(3,'s','new','Demo','srv','a',1,'failed'),
 (4,'s','','Demo','srv','a',1,'blocked'),(5,'s','','Demo','','a',1,'ok'),
 (6,'s','','Demo','zevan','a',1,'ok'),(7,'sub-y','','y','srv','a',1,'ok'),(7,'z','p','z','srv','a',1,'ok'),(7,'inline:x','','x','srv','a',1,'cancelled');
 WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<220)
 INSERT INTO calls(ts,session_id,project,agent,upstream,tool,duration_ms,status)
 SELECT i+10,'busy','','busy','srv','a',1,'ok' FROM n;").unwrap();
        }
        store.close_dangling_sessions().unwrap();
        let found = store
            .latest_agent_calls(&[
                "demo".into(),
                "x".into(),
                "none".into(),
                "y".into(),
                "z".into(),
            ])
            .unwrap();
        assert_eq!(found.len(), 4);
        assert!(found["y"].source.is_none() && found["z"].source.is_none());
        assert_eq!(found["demo"].ts, 3);
        assert_eq!(found["demo"].status, "failed");
        assert_eq!(found["demo"].source.as_deref(), Some("demo-OV-Hook"));
        assert_eq!(found["x"].status, "cancelled");
        assert!(found["x"].source.is_none());
    }
}
