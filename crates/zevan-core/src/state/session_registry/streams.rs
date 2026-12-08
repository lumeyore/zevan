//! Gateway stream tracking and recent client activity records without sibling state dependencies.

use std::collections::{HashMap, HashSet};

use chrono::Utc;

use super::{ActiveSessionDto, SessionRegistry, build_client_id, canonical_client_identity};

/// Retention window in seconds for recent HTTP gateway activity records.
const RECENT_ACTIVITY_RETENTION_SECS: i64 = 15 * 60;

/// Active gateway-level stream connection record.
#[derive(Debug, Clone)]
pub struct GatewayStreamRecord {
    pub id: String,
    pub client_id: String,
    pub project: Option<String>,
    pub auto_mode: bool,
    pub session_id: Option<String>,
    pub agent: String,
    pub token_name: Option<String>,
    pub client_kind: Option<String>,
    pub started_at: i64,
    pub last_active_ts: i64,
}

impl GatewayStreamRecord {
    /// Builds the base client identifier without a project suffix.
    pub(crate) fn base_client_id(&self) -> String {
        let canonical = canonical_client_identity(self.token_name.as_deref(), &self.agent);
        build_client_id(canonical, None)
    }
}

/// Recent authenticated HTTP gateway activity record.
#[derive(Debug, Clone)]
pub struct GatewayActivityRecord {
    pub client_id: String,
    pub project: Option<String>,
    pub agent: String,
    pub token_name: Option<String>,
    pub client_kind: Option<String>,
    pub last_seen_at: i64,
}

/// Returns whether a standalone gateway stream is already covered by an active stream-backed session.
fn is_stream_covered(st: &GatewayStreamRecord, covered_stream_clients: &HashSet<String>) -> bool {
    covered_stream_clients.contains(&st.client_id)
        || (st.auto_mode && covered_stream_clients.contains(&st.base_client_id()))
}

impl SessionRegistry {
    /// Inserts a gateway stream record.
    pub(super) fn insert_gateway_stream_record(&self, rec: GatewayStreamRecord) {
        self.gateway_streams.write().insert(rec.id.clone(), rec);
    }

    /// Removes and returns a gateway stream record by ID.
    pub(super) fn remove_gateway_stream_record(
        &self,
        stream_id: &str,
    ) -> Option<GatewayStreamRecord> {
        self.gateway_streams.write().remove(stream_id)
    }

    /// Inserts or refreshes a recent client activity record.
    pub(crate) fn record_recent_activity(
        &self,
        client_id: &str,
        project: Option<&str>,
        agent: &str,
        token_name: Option<&str>,
        client_kind: Option<&str>,
        ts: i64,
    ) {
        let mut recent = self.recent_gateway_activity.write();
        let entry = recent
            .entry(client_id.to_string())
            .or_insert_with(|| GatewayActivityRecord {
                client_id: client_id.to_string(),
                project: project.map(String::from),
                agent: agent.to_string(),
                token_name: token_name.map(String::from),
                client_kind: client_kind.map(String::from),
                last_seen_at: ts,
            });
        entry.last_seen_at = entry.last_seen_at.max(ts);
        if entry.token_name.is_none() && token_name.is_some() {
            entry.token_name = token_name.map(String::from);
        }
        if entry.client_kind.is_none() && client_kind.is_some() {
            entry.client_kind = client_kind.map(String::from);
        }
    }

    /// Removes the recent activity entry for a client ID.
    pub(crate) fn clear_recent_activity(&self, client_id: &str) {
        self.recent_gateway_activity.write().remove(client_id);
    }

    /// Prunes recent activity records older than the retention window.
    pub(crate) fn prune_recent_activity(&self) {
        let cutoff = Utc::now().timestamp() - RECENT_ACTIVITY_RETENTION_SECS;
        self.recent_gateway_activity
            .write()
            .retain(|_, rec| rec.last_seen_at >= cutoff);
    }

    /// Refreshes activity timestamps on matching gateway streams (`auto_mode` matches by base client ID).
    pub(crate) fn touch_gateway_streams_for_mode(
        &self,
        base_client_id: &str,
        client_id: &str,
        auto_mode: bool,
        now_ts: i64,
    ) -> bool {
        let mut touched = false;
        let mut streams = self.gateway_streams.write();
        for st in streams.values_mut() {
            let matched = if auto_mode {
                st.auto_mode && st.base_client_id() == base_client_id
            } else {
                !st.auto_mode && st.client_id == client_id
            };
            if matched {
                st.last_active_ts = now_ts;
                touched = true;
            }
        }
        touched
    }

    /// Syncs project binding on matching auto-routing streams, returning `(matched, changed, fallback_sid)`.
    pub(super) fn sync_auto_streams_project(
        &self,
        base_client_id: &str,
        next_client_id: &str,
        target_project: &Option<String>,
        matched_session_id: Option<&str>,
        now_ts: i64,
    ) -> (bool, bool, Option<String>) {
        let mut matched_stream = false;
        let mut any_changed = false;
        let mut fallback_stream_id = None;
        let mut streams = self.gateway_streams.write();
        for st in streams.values_mut() {
            if !st.auto_mode || st.base_client_id() != base_client_id {
                continue;
            }
            if let Some(eff_sid) = matched_session_id
                && let Some(ref st_sid) = st.session_id
                && st_sid != eff_sid
            {
                continue;
            }
            matched_stream = true;
            if &st.project != target_project {
                any_changed = true;
            }
            st.project = target_project.clone();
            st.client_id = next_client_id.to_string();
            st.last_active_ts = now_ts;
            if matched_session_id.is_none() {
                fallback_stream_id = Some(st.id.clone());
            }
        }
        (matched_stream, any_changed, fallback_stream_id)
    }

    /// Returns the currently bound project ID of a client's active auto-routing stream.
    pub(crate) fn find_auto_stream_project(&self, canonical_name: &str) -> Option<String> {
        let base_client_id = build_client_id(canonical_name, None);
        let streams = self.gateway_streams.read();
        streams
            .values()
            .filter(|st| st.auto_mode && st.base_client_id() == base_client_id)
            .filter_map(|st| st.project.as_ref().map(|p| (st.last_active_ts, p.clone())))
            .max_by_key(|(ts, _)| *ts)
            .map(|(_, p)| p)
    }

    /// Lists all active gateway streams sorted newest-first by start time.
    pub(crate) fn list_active_gateway_streams(&self) -> Vec<GatewayStreamRecord> {
        let mut out: Vec<GatewayStreamRecord> =
            self.gateway_streams.read().values().cloned().collect();
        out.sort_by_key(|a| std::cmp::Reverse(a.started_at));
        out
    }

    /// Lists recent gateway activity records at or after `since_ts`.
    pub(crate) fn list_recent_gateway_activities(
        &self,
        since_ts: i64,
    ) -> Vec<GatewayActivityRecord> {
        let mut out: Vec<GatewayActivityRecord> = self
            .recent_gateway_activity
            .read()
            .values()
            .filter(|r| r.last_seen_at >= since_ts)
            .cloned()
            .collect();
        out.sort_by_key(|a| std::cmp::Reverse(a.last_seen_at));
        out
    }

    /// Adds uncovered standalone gateway streams into online connection counts.
    pub(super) fn accumulate_uncovered_streams(
        &self,
        covered: &HashSet<String>,
        total: &mut usize,
        by_project: &mut HashMap<String, usize>,
    ) {
        let streams = self.gateway_streams.read();
        for st in streams.values() {
            if !is_stream_covered(st, covered) {
                *total += 1;
                if let Some(ref pid) = st.project {
                    *by_project.entry(pid.clone()).or_insert(0) += 1;
                }
            }
        }
    }

    /// Adds all gateway streams into maintenance online counts.
    pub(super) fn accumulate_all_streams(
        &self,
        total: &mut usize,
        by_project: &mut HashMap<String, usize>,
    ) {
        let streams = self.gateway_streams.read();
        for st in streams.values() {
            *total += 1;
            if let Some(ref pid) = st.project {
                *by_project.entry(pid.clone()).or_insert(0) += 1;
            }
        }
    }

    /// Appends uncovered standalone gateway streams for a project as session DTOs.
    pub(super) fn append_uncovered_project_streams(
        &self,
        project_id: &str,
        covered: &HashSet<String>,
        out: &mut Vec<ActiveSessionDto>,
    ) {
        let streams = self.gateway_streams.read();
        for st in streams.values() {
            if st.project.as_deref() != Some(project_id) || is_stream_covered(st, covered) {
                continue;
            }
            out.push(ActiveSessionDto {
                id: st.id.clone(),
                project: st.project.clone(),
                auto_mode: st.auto_mode,
                agent: st.agent.clone(),
                token_name: st.token_name.clone(),
                client_kind: st.client_kind.clone(),
                client_name: st.agent.clone(),
                client_version: String::new(),
                started_at: st.started_at,
                last_active_ts: st.last_active_ts,
                has_opened_stream: true,
                active_streams: 1,
                visible_tools: 0,
                has_pending_tool_update: false,
                owned_instances: Vec::new(),
            });
        }
    }
    /// Collects project IDs bound to active gateway streams.
    pub(super) fn collect_stream_project_ids(&self, active: &mut HashSet<String>) {
        let streams = self.gateway_streams.read();
        for st in streams.values() {
            if let Some(ref pid) = st.project
                && !pid.trim().is_empty()
            {
                active.insert(pid.clone());
            }
        }
    }
}
