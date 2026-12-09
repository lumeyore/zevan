//! HTTP/TypeScript response DTO projections for storage-layer query records.

use serde::Serialize;
#[cfg(test)]
use ts_rs::TS;

use crate::store::{CallStatusCounts, CountPair, RejectedSummary, SessionRecord, UsageGroupRow};

// Wire projection for stored session history records
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(TS), ts(rename = "SessionRecord"))]
pub(crate) struct SessionRecordDto {
    pub id: String,
    pub project: String,
    pub agent: String,
    pub client_name: String,
    pub client_version: String,
    pub started_at: i64,
    pub ended_at: Option<i64>,
    pub end_reason: Option<String>,
}

impl From<SessionRecord> for SessionRecordDto {
    fn from(rec: SessionRecord) -> Self {
        Self {
            id: rec.id,
            project: rec.project,
            agent: rec.agent,
            client_name: rec.client_name,
            client_version: rec.client_version,
            started_at: rec.started_at,
            ended_at: rec.ended_at,
            end_reason: rec.end_reason,
        }
    }
}

// Wire projection for aggregated rejected-call summaries
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(TS), ts(rename = "RejectedSummary"))]
pub(crate) struct RejectedSummaryDto {
    pub kind: String,
    pub detail: String,
    pub count: i64,
    pub last_ts: i64,
}

impl From<RejectedSummary> for RejectedSummaryDto {
    fn from(rec: RejectedSummary) -> Self {
        Self {
            kind: rec.kind,
            detail: rec.detail,
            count: rec.count,
            last_ts: rec.last_ts,
        }
    }
}

// Wire projection for total/failed call count pairs
#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(TS), ts(rename = "CountPair"))]
pub(crate) struct CountPairDto {
    pub total: i64,
    pub failed: i64,
}

impl From<CountPair> for CountPairDto {
    fn from(rec: CountPair) -> Self {
        Self {
            total: rec.total,
            failed: rec.failed,
        }
    }
}

// Wire projection for grouped usage breakdown rows
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(TS), ts(rename = "UsageGroupRow"))]
pub(crate) struct UsageGroupRowDto {
    pub project: String,
    pub agent: String,
    pub upstream: String,
    pub total: i64,
    pub failed: i64,
}

impl From<UsageGroupRow> for UsageGroupRowDto {
    fn from(rec: UsageGroupRow) -> Self {
        Self {
            project: rec.project,
            agent: rec.agent,
            upstream: rec.upstream,
            total: rec.total,
            failed: rec.failed,
        }
    }
}

/// Per-status call count breakdown.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(TS), ts(rename = "CallStatusCounts"))]
pub(crate) struct CallStatusCountsDto {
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

impl From<CallStatusCounts> for CallStatusCountsDto {
    fn from(rec: CallStatusCounts) -> Self {
        Self {
            all: rec.all,
            ok: rec.ok,
            tool_error: rec.tool_error,
            failed: rec.failed,
            blocked: rec.blocked,
            cancelled: rec.cancelled,
        }
    }
}
