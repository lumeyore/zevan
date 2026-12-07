//! 网关长流与近期活跃客户端记录管理，不依赖同级状态子模块

use std::collections::{HashMap, HashSet};

use chrono::Utc;

use super::{ActiveSessionDto, SessionRegistry, build_client_id, canonical_client_identity};

/// 近期 HTTP 活跃记录保留窗口秒数
const RECENT_ACTIVITY_RETENTION_SECS: i64 = 15 * 60;

/// 入口层活跃长流记录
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
    /// 生成不含项目后缀的基础客户端标识
    pub(crate) fn base_client_id(&self) -> String {
        let canonical = canonical_client_identity(self.token_name.as_deref(), &self.agent);
        build_client_id(canonical, None)
    }
}

/// 入口层近期活跃客户端记录
#[derive(Debug, Clone)]
pub struct GatewayActivityRecord {
    pub client_id: String,
    pub project: Option<String>,
    pub agent: String,
    pub token_name: Option<String>,
    pub client_kind: Option<String>,
    pub last_seen_at: i64,
}

/// 判断独立网关长流是否已被同客户端活跃会话覆盖
fn is_stream_covered(st: &GatewayStreamRecord, covered_stream_clients: &HashSet<String>) -> bool {
    covered_stream_clients.contains(&st.client_id)
        || (st.auto_mode && covered_stream_clients.contains(&st.base_client_id()))
}

impl SessionRegistry {
    /// 写入网关长流记录
    pub(super) fn insert_gateway_stream_record(&self, rec: GatewayStreamRecord) {
        self.gateway_streams.write().insert(rec.id.clone(), rec);
    }

    /// 移除并返回指定网关长流记录
    pub(super) fn remove_gateway_stream_record(
        &self,
        stream_id: &str,
    ) -> Option<GatewayStreamRecord> {
        self.gateway_streams.write().remove(stream_id)
    }

    /// 记录或刷新近期活跃客户端条目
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

    /// 移除指定客户端的近期活跃缓存
    pub(crate) fn clear_recent_activity(&self, client_id: &str) {
        self.recent_gateway_activity.write().remove(client_id);
    }

    /// 清理超过保留窗口的近期活跃记录
    pub(crate) fn prune_recent_activity(&self) {
        let cutoff = Utc::now().timestamp() - RECENT_ACTIVITY_RETENTION_SECS;
        self.recent_gateway_activity
            .write()
            .retain(|_, rec| rec.last_seen_at >= cutoff);
    }

    /// 续期同客户端网关长流，`auto_mode` 按基础标识匹配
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

    /// 同步同客户端自动长流的项目绑定，返回 `(是否命中, 是否变更, 备选会话 ID)`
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

    /// 查询客户端自动路由长流当前绑定的项目 ID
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

    /// 列出全部活跃网关长流，按启动时间倒序
    pub(crate) fn list_active_gateway_streams(&self) -> Vec<GatewayStreamRecord> {
        let mut out: Vec<GatewayStreamRecord> =
            self.gateway_streams.read().values().cloned().collect();
        out.sort_by_key(|a| std::cmp::Reverse(a.started_at));
        out
    }

    /// 列出指定时间之后的近期活跃客户端记录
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

    /// 累加未被已开流会话覆盖的独立网关长流在线计数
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

    /// 累加全部入口层长流到巡检在线统计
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

    /// 追加指定项目下未被活跃会话覆盖的独立网关长流 DTO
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
    /// 收集当前活跃长流绑定的项目 ID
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
