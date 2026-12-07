//! 项目、令牌、客户端接入、设置与导入接口响应 DTO

use indexmap::IndexMap;
use serde::Serialize;
#[cfg(test)]
use ts_rs::TS;

use crate::{
    client_setup::{ClientConfigSnapshot, ClientSetupStatus, ClientSnapshotListItem},
    config::{AppConfig, UpstreamDef},
    desktop::AutostartStatus,
    secret::SecretToken,
    state::ActiveSessionDto,
    store::UsageGroupRow,
};

use super::RecentCallSummary;

/// 项目列表摘要条目
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(TS), ts(optional_fields = nullable))]
pub(crate) struct ProjectSummary {
    pub id: String,
    pub name: String,
    pub raw_name: String,
    pub root: String,
    pub root_exists: bool,
    pub description: Option<String>,
    pub note: Option<String>,
    pub color: Option<String>,
    pub revision: String,
    pub upstream_count: usize,
    pub project_upstream_count: usize,
    pub online_sessions: usize,
    pub entry_url: String,
}

/// 项目列表响应
#[derive(Debug, Clone, Serialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub(crate) struct ProjectsListResponse {
    pub items: Vec<ProjectSummary>,
}

/// 创建或更新项目响应
#[derive(Debug, Clone, Serialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub(crate) struct ProjectMutationResponse {
    pub ok: bool,
    pub id: String,
    pub revision: String,
}

/// 项目详情中的清单视图
#[derive(Debug, Clone, Serialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub(crate) struct ProjectManifestView {
    pub name: String,
    pub root: String,
    pub description: Option<String>,
    pub note: Option<String>,
    pub color: Option<String>,
    pub disabled_tools: Vec<String>,
    pub upstreams: IndexMap<String, UpstreamDef>,
}

/// 单个项目详情响应
#[derive(Debug, Clone, Serialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub(crate) struct ProjectDetail {
    pub id: String,
    pub revision: String,
    pub entry_url: String,
    pub root_exists: bool,
    pub manifest: ProjectManifestView,
    pub online_sessions: Vec<ActiveSessionDto>,
    pub recent_call: Option<RecentCallSummary>,
    pub call_stats_7d: Vec<UsageGroupRow>,
    pub known_agents: Vec<String>,
}

/// 令牌管理列表中的入口令牌条目
#[derive(Debug, Clone, Serialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub(crate) struct EntryTokenDetail {
    pub id: String,
    pub name: String,
    #[cfg_attr(test, ts(type = "string"))]
    pub token: SecretToken,
    pub suffix: String,
    pub agent: Option<String>,
    pub client_kind: Option<String>,
    pub color: String,
}

/// 访问令牌管理查询响应
#[derive(Debug, Clone, Serialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub(crate) struct TokensResponse {
    pub revision: String,
    pub listen: String,
    pub mcp_base_url: String,
    #[cfg_attr(test, ts(type = "string"))]
    pub admin_token: SecretToken,
    pub entry_tokens: Vec<EntryTokenDetail>,
}

/// 创建入口令牌响应
#[derive(Debug, Clone, Serialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub(crate) struct CreateEntryTokenResponse {
    pub ok: bool,
    pub revision: String,
    pub item: EntryTokenDetail,
}

/// 更新后的入口令牌摘要
#[derive(Debug, Clone, Serialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub(crate) struct UpdatedEntryTokenItem {
    pub id: String,
    pub name: String,
    pub suffix: String,
    pub agent: Option<String>,
    pub client_kind: Option<String>,
    pub color: String,
}

/// 更新入口令牌响应
#[derive(Debug, Clone, Serialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub(crate) struct UpdateEntryTokenResponse {
    pub ok: bool,
    pub revision: String,
    pub item: UpdatedEntryTokenItem,
}

/// 删除入口令牌响应
#[derive(Debug, Clone, Serialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub(crate) struct DeleteEntryTokenResponse {
    pub ok: bool,
    pub revision: String,
}

/// 客户端一键接入探测状态响应
#[derive(Debug, Clone, Serialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub(crate) struct ClientsStatusResponse {
    pub mcp_base_url: String,
    pub items: Vec<ClientSetupStatus>,
}

/// 客户端一键接入只读预检响应
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(TS), ts(rename = "PreviewClientResult"))]
pub(crate) struct PreviewClientResponse {
    pub ok: bool,
    pub client: String,
    pub target_path: String,
    pub file_exists: bool,
    pub zevan_configured: bool,
    pub up_to_date: bool,
    pub reusable_old_mcps: Vec<String>,
}

/// 客户端一键接入写入响应
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(TS), ts(rename = "ApplyClientResult"))]
pub(crate) struct ApplyClientResponse {
    pub ok: bool,
    pub client: String,
    pub target_path: String,
    pub snapshot: Option<ClientConfigSnapshot>,
    pub zevan_configured: bool,
    pub archived_upstreams: Vec<String>,
    pub unchanged: bool,
}

/// 客户端配置快照列表响应
#[derive(Debug, Clone, Serialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub(crate) struct ClientSnapshotsListResponse {
    pub items: Vec<ClientSnapshotListItem>,
}

/// 删除或清空客户端快照响应
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(TS), ts(rename = "DeleteSnapshotsResult"))]
pub(crate) struct DeleteSnapshotsResponse {
    pub ok: bool,
    pub deleted_count: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional = nullable))]
    pub id: Option<String>,
}

/// 恢复客户端配置快照响应
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(TS), ts(rename = "RestoreSnapshotResult"))]
pub(crate) struct RestoreSnapshotResponse {
    pub ok: bool,
    pub restored_id: String,
    pub client: String,
    pub target_path: String,
    pub removed_file: bool,
    pub pre_restore_snapshot_id: Option<String>,
    pub already_matched: bool,
    pub reused_existing_backup: bool,
    pub backup_created: bool,
}

/// 全局运行设置查询响应
#[derive(Debug, Clone, Serialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub(crate) struct SettingsResponse {
    pub revision: String,
    pub data_dir: String,
    pub version: &'static str,
    pub repository_url: &'static str,
    pub config: AppConfig,
    pub freeze_session_tools: bool,
    pub frozen_pending_sessions: usize,
    pub seen_client_names: Vec<String>,
    pub autostart: AutostartStatus,
}

/// 更新开机自启响应
#[derive(Debug, Clone, Serialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub(crate) struct UpdateAutostartResponse {
    pub ok: bool,
    pub supported: bool,
    pub enabled: bool,
    pub reason: Option<String>,
}

/// 更新全局设置响应
#[derive(Debug, Clone, Serialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub(crate) struct UpdateSettingsResult {
    pub ok: bool,
    pub revision: String,
    pub restart_required: bool,
}

/// 令牌轮换响应
#[derive(Debug, Clone, Serialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub(crate) struct RotateTokenResponse {
    pub ok: bool,
    #[cfg_attr(test, ts(type = "string"))]
    pub token: SecretToken,
    pub revision: String,
}

/// 应用本地配置导入响应
#[derive(Debug, Clone, Serialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub(crate) struct ImportApplyResponse {
    pub ok: bool,
    pub imported: usize,
    pub created: usize,
    pub updated: usize,
}
