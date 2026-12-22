//! Rejection detail normalization helpers and bounded in-memory rejection aggregator.

use std::collections::HashMap;

use chrono::Utc;
use parking_lot::Mutex;

use super::{
    REJECTED_AGGREGATOR_MAX_KEYS, REJECTED_DETAIL_MAX_BYTES, REJECTED_OVERFLOW_DETAIL,
    truncate_utf8_bytes,
};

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
