//! Response DTOs for projects, tokens, client setup, settings, and config import endpoints.

use indexmap::IndexMap;
use serde::Serialize;
#[cfg(test)]
use ts_rs::TS;

use crate::{
    client_setup::{ClientConfigSnapshot, ClientSetupStatus, ClientSnapshotListItem},
    config::{AppConfig, ProjectScope, TransportKind, UpstreamDef},
    desktop::AutostartStatus,
    i18n::ResolvedLanguage,
    secret::SecretToken,
    state::ActiveSessionDto,
};

use super::{RecentCallSummary, UpstreamHealth, UpstreamStatus, UsageGroupRowDto};

/// Summary item in the projects list.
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
    pub service_names: Vec<String>,
    pub online_sessions: usize,
    pub entry_url: String,
}

/// Summary of a unified MCP service bound to a project.
#[derive(Debug, Clone, Serialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub(crate) struct ProjectServiceSummary {
    pub name: String,
    pub title: Option<String>,
    pub description: Option<String>,
    pub icon: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional = nullable))]
    pub note: Option<String>,
    pub transport: TransportKind,
    pub enabled: bool,
    pub project_scope: ProjectScope,
    pub exposed_tools: usize,
    pub total_tools: usize,
    pub status: UpstreamStatus,
    pub health: UpstreamHealth,
}

/// Response for atomically updating the non-global services bound to a project.
#[derive(Debug, Clone, Serialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub(crate) struct UpdateProjectServicesResponse {
    pub ok: bool,
    pub project_id: String,
    pub global_revision: String,
    pub service_names: Vec<String>,
    pub added: Vec<String>,
    pub removed: Vec<String>,
    pub transitioned_to_unassigned: Vec<String>,
}

/// Response for listing projects.
#[derive(Debug, Clone, Serialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub(crate) struct ProjectsListResponse {
    pub items: Vec<ProjectSummary>,
}

/// Response for creating or updating a project.
#[derive(Debug, Clone, Serialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub(crate) struct ProjectMutationResponse {
    pub ok: bool,
    pub id: String,
    pub revision: String,
}

/// Manifest view embedded in project detail responses.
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
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub pinned_tools: Vec<String>,
    pub upstreams: IndexMap<String, UpstreamDef>,
}

/// Response for fetching a single project's details.
#[derive(Debug, Clone, Serialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub(crate) struct ProjectDetail {
    pub id: String,
    pub revision: String,
    pub entry_url: String,
    pub root_exists: bool,
    pub manifest: ProjectManifestView,
    pub services: Vec<ProjectServiceSummary>,
    pub online_sessions: Vec<ActiveSessionDto>,
    pub recent_call: Option<RecentCallSummary>,
    pub call_stats_7d: Vec<UsageGroupRowDto>,
    pub known_agents: Vec<String>,
}

/// Entry token item in the access token list.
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

/// Response for listing access tokens.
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

/// Response for creating an entry token.
#[derive(Debug, Clone, Serialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub(crate) struct CreateEntryTokenResponse {
    pub ok: bool,
    pub revision: String,
    pub item: EntryTokenDetail,
}

/// Summary of an updated entry token.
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

/// Response for updating an entry token.
#[derive(Debug, Clone, Serialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub(crate) struct UpdateEntryTokenResponse {
    pub ok: bool,
    pub revision: String,
    pub item: UpdatedEntryTokenItem,
}

/// Response for deleting an entry token.
#[derive(Debug, Clone, Serialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub(crate) struct DeleteEntryTokenResponse {
    pub ok: bool,
    pub revision: String,
}

/// Response for probing one-click client setup status.
#[derive(Debug, Clone, Serialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub(crate) struct ClientsStatusResponse {
    pub mcp_base_url: String,
    pub items: Vec<ClientSetupStatus>,
}

/// Response for read-only preview of one-click client setup.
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

/// Response for applying one-click client setup.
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

/// Response for listing client configuration snapshots.
#[derive(Debug, Clone, Serialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub(crate) struct ClientSnapshotsListResponse {
    pub items: Vec<ClientSnapshotListItem>,
}

/// Response for deleting or clearing client snapshots.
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

/// Response for restoring a client configuration snapshot.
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

/// Response for querying global runtime settings.
#[derive(Debug, Clone, Serialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub(crate) struct SettingsResponse {
    pub revision: String,
    pub data_dir: String,
    pub version: &'static str,
    pub repository_url: &'static str,
    pub config: AppConfig,
    /// Read-only effective locale resolved from `config.language` and native OS locale
    pub resolved_language: ResolvedLanguage,
    pub freeze_session_tools: bool,
    pub frozen_pending_sessions: usize,
    pub seen_client_names: Vec<String>,
    pub autostart: AutostartStatus,
}

/// Response for updating launch-at-login state.
#[derive(Debug, Clone, Serialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub(crate) struct UpdateAutostartResponse {
    pub ok: bool,
    pub supported: bool,
    pub enabled: bool,
    pub reason: Option<String>,
}

/// Response for updating global settings.
#[derive(Debug, Clone, Serialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub(crate) struct UpdateSettingsResult {
    pub ok: bool,
    pub revision: String,
    pub restart_required: bool,
    /// Effective locale resolved after persisting settings
    pub resolved_language: ResolvedLanguage,
}

/// Response for rotating an access token.
#[derive(Debug, Clone, Serialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub(crate) struct RotateTokenResponse {
    pub ok: bool,
    #[cfg_attr(test, ts(type = "string"))]
    pub token: SecretToken,
    pub revision: String,
}

/// Response for applying local configuration imports.
#[derive(Debug, Clone, Serialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub(crate) struct ImportApplyResponse {
    pub ok: bool,
    pub imported: usize,
    pub created: usize,
    pub updated: usize,
}
