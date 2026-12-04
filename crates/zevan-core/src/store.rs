//! SQLite 持久化层，管理 `catalog`、`sessions`、`calls` 与 `rejected` 表

use std::{collections::HashMap, path::Path};

use chrono::Utc;
use parking_lot::Mutex;
use rmcp::model::{Implementation, Tool};
use rusqlite::{Connection, OptionalExtension, params, params_from_iter, types::Value as SqlValue};
use serde::{Deserialize, Serialize};

use crate::error::{ZevanError, ZevanResult};

const MAX_ERROR_BYTES: usize = 1024;
pub const MAX_CALL_PAYLOAD_BYTES: usize = 32 * 1024;
pub const PAYLOAD_REDACTED_VALUE: &str = "[REDACTED]";
pub const DEFAULT_CALL_PAGE_SIZE: usize = 20;
pub const MAX_CALL_PAGE_SIZE: usize = 100;
/// 调用记录查询单次允许的最大绑定变量总数
pub const MAX_CALL_FILTER_BIND_PARAMS: usize = 500;

pub struct ZevanStore {
    conn: Mutex<Connection>,
    #[cfg(test)]
    catalog_upsert_count: std::sync::atomic::AtomicU64,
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
pub struct CallRecord {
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
pub struct PreparedPayload {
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

#[cfg(test)]
impl<'a> NewCallRecord<'a> {
    /// 构造测试用调用记录基线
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

#[derive(Debug, Clone, Default)]
pub struct CallFilter {
    /// 是否包含全局作用域调用记录
    pub include_global: bool,
    /// 多选具名项目 ID 列表
    pub projects: Vec<String>,
    /// 多选客户端匹配值列表
    pub clients: Vec<String>,
    /// 多选上游服务名列表，支持 `zevan`
    pub upstreams: Vec<String>,
    pub status: Option<String>,
    pub since: Option<i64>,
    pub until: Option<i64>,
    pub page: Option<usize>,
    pub page_size: Option<usize>,
    pub limit: Option<usize>,
    /// 排除的项目 ID 列表
    pub excluded_projects: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CallPage {
    pub items: Vec<CallRecord>,
    pub total: u64,
    pub page: usize,
    pub page_size: usize,
    pub total_pages: usize,
}

/// 收集非空去重小写筛选词
fn collect_normalized_terms(items: &[String]) -> Vec<String> {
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

/// 编译后的参数化 `calls` 查询条件与绑定值
struct CompiledCallWhere {
    sql: String,
    params: Vec<SqlValue>,
}

impl CompiledCallWhere {
    /// 从多选筛选器编译参数化 SQL 子句并校验绑定变量上限
    fn from_filter(filter: &CallFilter) -> ZevanResult<Self> {
        let mut clauses: Vec<String> = Vec::new();
        let mut params: Vec<SqlValue> = Vec::new();

        let named_projects = collect_normalized_terms(&filter.projects);
        match (filter.include_global, named_projects.is_empty()) {
            (true, true) => {
                clauses.push("(project = '' OR project IS NULL)".to_string());
            }
            (false, false) => {
                let placeholders = Self::push_text_in(&mut params, &named_projects);
                clauses.push(format!("LOWER(project) IN ({placeholders})"));
            }
            (true, false) => {
                let placeholders = Self::push_text_in(&mut params, &named_projects);
                clauses.push(format!(
                    "((project = '' OR project IS NULL) OR LOWER(project) IN ({placeholders}))"
                ));
            }
            (false, true) => {}
        }

        let excluded_projects = collect_normalized_terms(&filter.excluded_projects);
        if !excluded_projects.is_empty() {
            let placeholders = Self::push_text_in(&mut params, &excluded_projects);
            clauses.push(format!(
                "(project IS NULL OR LOWER(project) NOT IN ({placeholders}))"
            ));
        }

        let client_terms = collect_normalized_terms(&filter.clients);
        if !client_terms.is_empty() {
            let placeholders = Self::push_text_in(&mut params, &client_terms);
            clauses.push(format!("LOWER(agent) IN ({placeholders})"));
        }

        let upstream_terms = collect_normalized_terms(&filter.upstreams);
        if !upstream_terms.is_empty() {
            let placeholders = Self::push_text_in(&mut params, &upstream_terms);
            clauses.push(format!("LOWER(upstream) IN ({placeholders})"));
        }

        if let Some(st) = filter
            .status
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty() && !s.eq_ignore_ascii_case("all"))
        {
            params.push(SqlValue::Text(st.to_ascii_lowercase()));
            clauses.push(format!("LOWER(status) = ?{}", params.len()));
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
                "筛选条件过多，单次最多支持 {MAX_CALL_FILTER_BIND_PARAMS} 项"
            )));
        }

        let sql = if clauses.is_empty() {
            String::new()
        } else {
            format!("WHERE {}", clauses.join(" AND "))
        };
        Ok(Self { sql, params })
    }

    /// 绑定文本列表并返回位置占位符串
    fn push_text_in(params: &mut Vec<SqlValue>, values: &[String]) -> String {
        let mut placeholders = Vec::with_capacity(values.len());
        for val in values {
            params.push(SqlValue::Text(val.clone()));
            placeholders.push(format!("?{}", params.len()));
        }
        placeholders.join(", ")
    }
}

fn map_call_record_row(r: &rusqlite::Row<'_>) -> rusqlite::Result<CallRecord> {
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

#[derive(Debug, Clone, Serialize)]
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
#[serde(rename_all = "camelCase")]
pub struct RejectedSummary {
    pub kind: String,
    pub detail: String,
    pub count: i64,
    pub last_ts: i64,
}

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CountPair {
    pub total: i64,
    pub failed: i64,
}

#[derive(Debug, Clone, Serialize)]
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

/// 客户端最后活跃原始统计行
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ClientLastSeenRow {
    /// 客户端标识或名称
    pub agent: String,
    /// 项目作用域标识
    pub project: String,
    /// 最后活跃秒级时间戳
    pub last_ts: i64,
}

impl ZevanStore {
    pub fn open(path: &Path) -> ZevanResult<Self> {
        let conn = Connection::open(path)?;
        conn.pragma_update(None, "journal_mode", "WAL")?;
        conn.pragma_update(None, "synchronous", "NORMAL")?;
        conn.execute_batch(
            "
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
            CREATE INDEX IF NOT EXISTS idx_calls_ts ON calls(ts DESC);
            CREATE INDEX IF NOT EXISTS idx_calls_project ON calls(project, ts DESC);
            CREATE INDEX IF NOT EXISTS idx_calls_upstream ON calls(upstream, ts DESC);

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
            ",
        )?;
        Ok(Self {
            conn: Mutex::new(conn),
            #[cfg(test)]
            catalog_upsert_count: std::sync::atomic::AtomicU64::new(0),
        })
    }

    /// 将启动前异常残留的未闭合会话标为 `server_restart`
    pub fn close_dangling_sessions(&self) -> ZevanResult<()> {
        let now = Utc::now().timestamp();
        let conn = self.conn.lock();
        conn.execute(
            "UPDATE sessions SET ended_at = ?1, end_reason = 'server_restart' WHERE ended_at IS NULL",
            params![now],
        )?;
        Ok(())
    }

    pub fn upsert_catalog(&self, entry: &CatalogEntry) -> ZevanResult<()> {
        let server_info_json = entry
            .server_info
            .as_ref()
            .map(serde_json::to_string)
            .transpose()?;
        let tools_json = serde_json::to_string(&entry.tools)?;
        let conn = self.conn.lock();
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
        #[cfg(test)]
        self.catalog_upsert_count
            .fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        Ok(())
    }

    /// 返回测试期内目录缓存累计写入次数
    #[cfg(test)]
    pub fn catalog_upsert_count(&self) -> u64 {
        self.catalog_upsert_count
            .load(std::sync::atomic::Ordering::Relaxed)
    }

    pub fn get_catalog(
        &self,
        upstream: &str,
        project: &str,
        fingerprint: &str,
    ) -> ZevanResult<Option<CatalogEntry>> {
        let conn = self.conn.lock();
        let row = conn
            .query_row(
                "SELECT fingerprint, upstream, project, fetched_at, server_info, instructions, tools
                 FROM catalog
                 WHERE upstream = ?1 AND project = ?2 AND fingerprint = ?3",
                params![upstream, project, fingerprint],
                |r| {
                    let server_info_str: Option<String> = r.get(4)?;
                    let tools_str: String = r.get(6)?;
                    Ok((
                        r.get::<_, String>(0)?,
                        r.get::<_, String>(1)?,
                        r.get::<_, String>(2)?,
                        r.get::<_, i64>(3)?,
                        server_info_str,
                        r.get::<_, Option<String>>(5)?,
                        tools_str,
                    ))
                },
            )
            .optional()?;

        let Some((fp, up, proj, fetched_at, server_info_str, instructions, tools_str)) = row else {
            return Ok(None);
        };
        let server_info = server_info_str
            .as_deref()
            .map(serde_json::from_str)
            .transpose()?;
        let tools: Vec<Tool> = serde_json::from_str(&tools_str)?;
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

    pub fn record_session_start(
        &self,
        id: &str,
        project: &str,
        agent: &str,
        client_name: &str,
        client_version: &str,
    ) -> ZevanResult<()> {
        let now = Utc::now().timestamp();
        let conn = self.conn.lock();
        conn.execute(
            "INSERT OR REPLACE INTO sessions (id, project, agent, client_name, client_version, started_at, ended_at, end_reason)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, NULL, NULL)",
            params![id, project, agent, client_name, client_version, now],
        )?;
        Ok(())
    }

    pub fn record_session_end(&self, id: &str, reason: &str) -> ZevanResult<()> {
        let now = Utc::now().timestamp();
        let conn = self.conn.lock();
        conn.execute(
            "UPDATE sessions SET ended_at = ?2, end_reason = ?3 WHERE id = ?1 AND ended_at IS NULL",
            params![id, now, reason],
        )?;
        Ok(())
    }

    /// 查询各客户端与项目组合在 `calls` 与 `sessions` 的最后活跃时间
    pub fn latest_client_last_seen(&self) -> ZevanResult<Vec<ClientLastSeenRow>> {
        let conn = self.conn.lock();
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
        let conn = self.conn.lock();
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

    /// 列出见过的原始 `clientInfo.name`
    pub fn list_distinct_client_names(&self) -> ZevanResult<Vec<String>> {
        let conn = self.conn.lock();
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

    pub fn record_call(&self, rec: &NewCallRecord<'_>) -> ZevanResult<()> {
        let now = Utc::now().timestamp();
        let truncated_err = rec
            .error
            .map(crate::redact::redact_error_text)
            .map(|msg| truncate_error_1kb(&msg));
        let conn = self.conn.lock();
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

    pub fn query_calls(&self, filter: &CallFilter) -> ZevanResult<Vec<CallRecord>> {
        let limit = filter.limit.unwrap_or(100).clamp(1, 1000) as i64;
        let compiled = CompiledCallWhere::from_filter(filter)?;
        let limit_idx = compiled.params.len() + 1;
        let mut query_params = compiled.params;
        query_params.push(SqlValue::Integer(limit));

        let conn = self.conn.lock();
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

    /// 按筛选条件统计总数并执行 OFFSET/LIMIT 分页
    /// 页码越界时自动收敛至末页或第 1 页
    pub fn query_calls_page(&self, filter: &CallFilter) -> ZevanResult<CallPage> {
        let compiled = CompiledCallWhere::from_filter(filter)?;
        let requested_page = filter.page.unwrap_or(1).max(1);
        let page_size = filter
            .page_size
            .unwrap_or(DEFAULT_CALL_PAGE_SIZE)
            .clamp(1, MAX_CALL_PAGE_SIZE);

        let conn = self.conn.lock();
        let count_sql = format!("SELECT COUNT(*) FROM calls {}", compiled.sql);
        let total_i64: i64 =
            conn.query_row(&count_sql, params_from_iter(compiled.params.iter()), |r| {
                r.get(0)
            })?;
        let total = total_i64.max(0) as u64;
        if total == 0 {
            return Ok(CallPage {
                items: Vec::new(),
                total: 0,
                page: 1,
                page_size,
                total_pages: 0,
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
        })
    }

    /// 按主键读取单条调用详情及脱敏截断载荷
    pub fn get_call_by_id(&self, id: i64) -> ZevanResult<Option<CallDetailRecord>> {
        let conn = self.conn.lock();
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
        let conn = self.conn.lock();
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
        let conn = self.conn.lock();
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

    /// 统计上游各工具调用次数并排除指定项目
    pub fn tool_stats_for_upstream_excluding(
        &self,
        upstream: &str,
        project_filter: Option<&str>,
        excluded_projects: &[String],
        since_ts: i64,
    ) -> ZevanResult<Vec<ToolStatRow>> {
        let mut sql = String::from(
            "SELECT tool,
                    COUNT(*) AS total,
                    COALESCE(SUM(CASE WHEN status IN ('tool_error', 'failed') THEN 1 ELSE 0 END), 0) AS failed
             FROM calls
             WHERE upstream = ?1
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
            sql.push_str(&format!(" AND project = ?{}", query_params.len()));
        }
        let excluded = collect_normalized_terms(excluded_projects);
        if !excluded.is_empty() {
            let placeholders = CompiledCallWhere::push_text_in(&mut query_params, &excluded);
            sql.push_str(&format!(
                " AND (project IS NULL OR LOWER(project) NOT IN ({placeholders}))"
            ));
        }
        sql.push_str(" GROUP BY tool ORDER BY total DESC");

        let conn = self.conn.lock();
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

    /// 统计近期各项目上游工具调用频次
    pub fn recent_project_tool_call_counts(
        &self,
        since_ts: i64,
    ) -> ZevanResult<HashMap<(String, String), HashMap<String, u64>>> {
        let conn = self.conn.lock();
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

    pub fn record_rejected(&self, kind: &str, detail: &str) -> ZevanResult<()> {
        let now = Utc::now().timestamp();
        let detail = truncate_error_1kb(detail);
        let conn = self.conn.lock();
        conn.execute(
            "INSERT INTO rejected (ts, kind, detail) VALUES (?1, ?2, ?3)",
            params![now, kind, detail],
        )?;
        Ok(())
    }

    pub fn list_rejected_summary(
        &self,
        kind_filter: Option<&str>,
    ) -> ZevanResult<Vec<RejectedSummary>> {
        let conn = self.conn.lock();
        let mut stmt = conn.prepare(
            "SELECT kind, detail, COUNT(*) AS cnt, MAX(ts) AS last_ts
             FROM rejected
             WHERE (?1 IS NULL OR kind = ?1)
             GROUP BY kind, detail
             ORDER BY last_ts DESC
             LIMIT 50",
        )?;
        let rows = stmt.query_map(params![kind_filter], |r| {
            Ok(RejectedSummary {
                kind: r.get(0)?,
                detail: r.get(1)?,
                count: r.get(2)?,
                last_ts: r.get(3)?,
            })
        })?;
        let mut out = Vec::new();
        for r in rows {
            out.push(r?);
        }
        Ok(out)
    }

    pub fn clear_rejected(&self, kind: &str, detail: Option<&str>) -> ZevanResult<()> {
        let conn = self.conn.lock();
        if let Some(d) = detail {
            conn.execute(
                "DELETE FROM rejected WHERE kind = ?1 AND detail = ?2",
                params![kind, d],
            )?;
        } else {
            conn.execute("DELETE FROM rejected WHERE kind = ?1", params![kind])?;
        }
        Ok(())
    }

    /// 清理超过保留天数的调用记录与拦截日志
    pub fn prune_expired_records(&self, retention_days: u64) -> ZevanResult<usize> {
        let retention_secs = i64::try_from(retention_days.max(1))
            .unwrap_or(i64::MAX)
            .saturating_mul(86_400);
        let cutoff = Utc::now().timestamp().saturating_sub(retention_secs);
        let conn = self.conn.lock();
        let removed_calls = conn.execute("DELETE FROM calls WHERE ts < ?1", params![cutoff])?;
        let _ = conn.execute("DELETE FROM rejected WHERE ts < ?1", params![cutoff]);
        Ok(removed_calls)
    }

    /// 清空全部历史调用日志并返回删除条数
    /// 不影响配置、会话、目录及拦截记录
    pub fn clear_all_calls(&self) -> ZevanResult<u64> {
        let conn = self.conn.lock();
        let deleted = conn.execute("DELETE FROM calls", [])?;
        Ok(deleted as u64)
    }

    /// 事务内迁移改名项目标识并清理新 ID 拦截记录
    pub fn rename_project(&self, old_id: &str, new_id: &str) -> ZevanResult<()> {
        if old_id == new_id {
            return Ok(());
        }
        let mut conn = self.conn.lock();
        let tx = conn.transaction()?;
        // 先删除目标 ID 残留历史目录缓存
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
        Ok(())
    }
}

/// 递归脱敏 JSON 载荷中的敏感键与字符串内嵌凭据
pub fn redact_json_value(value: &mut serde_json::Value) {
    match value {
        serde_json::Value::Object(map) => {
            for (k, v) in map.iter_mut() {
                if crate::redact::is_sensitive_payload_key(k) {
                    *v = serde_json::Value::String(PAYLOAD_REDACTED_VALUE.to_string());
                } else {
                    redact_json_value(v);
                }
            }
        }
        serde_json::Value::Array(items) => {
            for item in items.iter_mut() {
                redact_json_value(item);
            }
        }
        serde_json::Value::String(s) => {
            *s = crate::redact::redact_error_text(s);
        }
        _ => {}
    }
}

/// 按 UTF-8 字符边界安全截断字符串到 `max_bytes` 以内
pub fn truncate_utf8_bytes(s: &str, max_bytes: usize) -> (String, bool) {
    if s.len() <= max_bytes {
        return (s.to_string(), false);
    }
    let mut end = max_bytes;
    while end > 0 && !s.is_char_boundary(end) {
        end -= 1;
    }
    (s[..end].to_string(), true)
}

/// 落库前脱敏调用载荷并按 32 KB UTF-8 安全截断
pub fn prepare_payload_for_storage(value: &serde_json::Value) -> Option<PreparedPayload> {
    let mut cloned = value.clone();
    redact_json_value(&mut cloned);
    let serialized = serde_json::to_string(&cloned).ok()?;
    let original_bytes = serialized.len() as i64;
    let (json, truncated) = truncate_utf8_bytes(&serialized, MAX_CALL_PAYLOAD_BYTES);
    Some(PreparedPayload {
        json,
        original_bytes,
        truncated,
    })
}

fn truncate_error_1kb(s: &str) -> String {
    truncate_utf8_bytes(s, MAX_ERROR_BYTES).0
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    /// 校验新建 calls 表结构与载荷读写
    #[test]
    fn fresh_calls_table_has_final_schema_and_roundtrips() {
        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join("zevan.db");
        let store = ZevanStore::open(&db_path).unwrap();

        // 写入无载荷与含载荷记录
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
    fn redact_and_truncate_utf8_payload_safely() {
        let raw = json!({
            "query": "你好世界",
            "apiKey": "test-secret-123",
            "nested": {
                "Authorization": "Bearer abc",
                "x-api-key": "k-999",
                "password": "p1",
                "passwd": "p2",
                "clientSecret": "sec",
                "Cookie": "sid=1",
                "credentials": { "private_key": "pem" },
                "access_token": "tok-1",
                "max_tokens": 2048,
                "progress_token": "prog-42",
                "pwd": "p3",
                "pat": "ghp_pat_val",
                "jwt": "eyJ.jwt.val",
                "auth.jwt": "eyJ.dot.jwt",
                "db.pwd": "dot-pwd"
            },
            "items": [{ "token": "t-in-arr", "label": "keep" }]
        });
        let prepared = prepare_payload_for_storage(&raw).unwrap();
        assert!(!prepared.truncated);
        let parsed: serde_json::Value = serde_json::from_str(&prepared.json).unwrap();
        assert_eq!(parsed["query"], "你好世界");
        assert_eq!(parsed["apiKey"], PAYLOAD_REDACTED_VALUE);
        assert_eq!(parsed["nested"]["Authorization"], PAYLOAD_REDACTED_VALUE);
        assert_eq!(parsed["nested"]["x-api-key"], PAYLOAD_REDACTED_VALUE);
        assert_eq!(parsed["nested"]["password"], PAYLOAD_REDACTED_VALUE);
        assert_eq!(parsed["nested"]["passwd"], PAYLOAD_REDACTED_VALUE);
        assert_eq!(parsed["nested"]["clientSecret"], PAYLOAD_REDACTED_VALUE);
        assert_eq!(parsed["nested"]["Cookie"], PAYLOAD_REDACTED_VALUE);
        assert_eq!(parsed["nested"]["credentials"], PAYLOAD_REDACTED_VALUE);
        assert_eq!(parsed["nested"]["access_token"], PAYLOAD_REDACTED_VALUE);
        assert_eq!(parsed["nested"]["max_tokens"], 2048);
        assert_eq!(parsed["nested"]["progress_token"], "prog-42");
        assert_eq!(parsed["nested"]["pwd"], PAYLOAD_REDACTED_VALUE);
        assert_eq!(parsed["nested"]["pat"], PAYLOAD_REDACTED_VALUE);
        assert_eq!(parsed["nested"]["jwt"], PAYLOAD_REDACTED_VALUE);
        assert_eq!(parsed["nested"]["auth.jwt"], PAYLOAD_REDACTED_VALUE);
        assert_eq!(parsed["nested"]["db.pwd"], PAYLOAD_REDACTED_VALUE);
        assert_eq!(parsed["items"][0]["token"], PAYLOAD_REDACTED_VALUE);
        assert_eq!(parsed["items"][0]["label"], "keep");

        // 非敏感键 url/dsn 与 CallToolResult.content[].text 内的凭据同样脱敏
        let embedded = json!({
            "url": "https://user:raw_url_pw@api.example.com/v1?api_key=raw_q_key",
            "dsn": "jdbc:sqlserver://host:1433;databaseName=db;password=raw_dsn_pw",
            "content": [
                {
                    "type": "text",
                    "text": "Upstream failed: Authorization: Bearer raw_bearer_tok, sk-proj-rawkey123456, Cookie: theme=dark; JSESSIONID=raw_sid_88"
                }
            ]
        });
        let prep_embedded = prepare_payload_for_storage(&embedded).unwrap();
        for secret in [
            "raw_url_pw",
            "raw_q_key",
            "raw_dsn_pw",
            "raw_bearer_tok",
            "sk-proj-rawkey123456",
            "raw_sid_88",
        ] {
            assert!(
                !prep_embedded.json.contains(secret),
                "payload leaked `{secret}`: {}",
                prep_embedded.json
            );
        }
        let parsed_embedded: serde_json::Value = serde_json::from_str(&prep_embedded.json).unwrap();
        assert_eq!(
            parsed_embedded["url"],
            "https://<REDACTED>@api.example.com/v1?api_key=<REDACTED>"
        );
        assert_eq!(
            parsed_embedded["dsn"],
            "jdbc:sqlserver://host:1433;databaseName=db;password=<REDACTED>"
        );

        // 超 32 KB 多字节中文与 emoji 截断后保持合法 UTF-8
        let big_text = "中文测试🚀".repeat(4000);
        let big_payload = json!({ "content": big_text });
        let trunc = prepare_payload_for_storage(&big_payload).unwrap();
        assert!(trunc.truncated);
        assert!(trunc.original_bytes as usize > MAX_CALL_PAYLOAD_BYTES);
        assert!(trunc.json.len() <= MAX_CALL_PAYLOAD_BYTES);
        assert!(std::str::from_utf8(trunc.json.as_bytes()).is_ok());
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

        // 全局显式开关精确匹配空项目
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
        // 项目大小写不敏感精确匹配及与全局的显式并集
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
        // 具名项目 `__global__` 不会误映射为全局空项目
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
        // 客户端多选大小写不敏感精确匹配（含逗号令牌名不被二次拆词）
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
        // 服务名称多选大小写不敏感精确匹配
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
        // 组合筛选：全局 + zcode + memory + ok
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

        // 超出绑定变量上限返回 Validation 错误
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

        // 将一条记录回拨至 48 小时前，验证 `since` 过滤
        let now = Utc::now().timestamp();
        {
            let conn = store.conn.lock();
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

        // 空表请求高页码时自动收敛到第 1 页且 total=0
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

        // 写入 23 条记录：15 条属 alpha，8 条属全局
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

        // 第 1 页默认 20 条，按 ts DESC, id DESC 排序
        let p1 = store.query_calls_page(&CallFilter::default()).unwrap();
        assert_eq!(p1.total, 23);
        assert_eq!(p1.page, 1);
        assert_eq!(p1.page_size, DEFAULT_CALL_PAGE_SIZE);
        assert_eq!(p1.total_pages, 2);
        assert_eq!(p1.items.len(), 20);
        assert_eq!(p1.items[0].tool, "t-23");
        assert_eq!(p1.items[19].tool, "t-04");

        // 第 2 页剩余 3 条，无重叠无漏条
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

        // 超出总页数时自动回落至末页
        let clamped = store
            .query_calls_page(&CallFilter {
                page: Some(10),
                page_size: Some(20),
                ..Default::default()
            })
            .unwrap();
        assert_eq!(clamped.page, 2);
        assert_eq!(clamped.items.len(), 3);

        // 校验 alpha 失败记录按每页 4 条分 3 页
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

        // page=0 与超限 page_size=500 均被钳制在合法区间内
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

    /// 校验拦截与内置元工具落库筛选及统计隔离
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

        // 校验拦截状态分页筛选
        let blocked_page = store
            .query_calls_page(&CallFilter {
                status: Some("blocked".into()),
                ..Default::default()
            })
            .unwrap();
        assert_eq!(blocked_page.total, 2);
        assert!(blocked_page.items.iter().all(|c| c.status == "blocked"));

        // 校验统计排除拦截与内置记录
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

    /// 校验落库调用错误自动脱敏网址密钥
    #[test]
    fn record_call_redacts_url_credentials_in_error_column() {
        let dir = tempfile::tempdir().unwrap();
        let store = ZevanStore::open(&dir.path().join("zevan.db")).unwrap();

        let raw_err = "error sending request for url (https://usr:test-secret-pwd@mcp.example.com/mcp?key=test-secret-key&x=demo_x)";
        store
            .record_call(&NewCallRecord {
                session_id: "s-red",
                project: "",
                agent: "claude-code",
                upstream: "remote",
                tool: "ping",
                duration_ms: 5,
                error: Some(raw_err),
                ..NewCallRecord::for_test(CallStatus::Failed)
            })
            .unwrap();

        let rows = store.query_calls(&CallFilter::default()).unwrap();
        let saved = rows[0].error.as_deref().unwrap_or("");
        assert!(saved.contains("<REDACTED>"));
        for secret in ["test-secret-pwd", "test-secret-key", "demo_x"] {
            assert!(
                !saved.contains(secret),
                "db error leaked `{secret}`: {saved}"
            );
        }
    }
}
