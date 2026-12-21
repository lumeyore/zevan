//! Shared, overview, and call audit response DTOs plus TypeScript contract exports.

mod config;
mod skills;
mod skills_ops;
mod skills_v030;
mod store;
mod upstreams;

use indexmap::IndexMap;
use serde::Serialize;
#[cfg(test)]
use ts_rs::TS;

use crate::{
    config::{ProjectScope, SleepPolicy, TransportKind},
    i18n::{ResolvedLanguage, UiLanguage},
    managed::{LifecycleState, ServiceLifecycleSnapshot},
    state::ActiveSessionDto,
    store::{CallDetailRecord, CallRecord},
};

pub(super) use config::*;
pub(super) use skills::*;
pub(super) use skills_ops::*;
pub(super) use skills_v030::*;
pub(super) use store::*;
pub(super) use upstreams::*;

/// Live topology and retained business calls for the admin console.
#[derive(Debug, Clone, Serialize)]
#[cfg_attr(test, derive(TS), ts(optional_fields = nullable))]
#[serde(rename_all = "camelCase")]
pub(super) struct ClientActivityResponse {
    pub clients: Vec<OverviewClientDto>,
    pub live: Vec<ClientPresence>,
    pub history: Vec<AgentActivity>,
}

/// One confirmed session or an independently observed stream.
#[derive(Debug, Clone, Serialize)]
#[cfg_attr(test, derive(TS), ts(optional_fields = nullable))]
#[serde(rename_all = "camelCase")]
pub(super) struct ClientPresence {
    pub entry: Option<String>,
    pub project: Option<String>,
    pub source: Option<String>,
    pub stateful: bool,
    pub subscription: bool,
    pub stream: bool,
    #[cfg_attr(test, ts(type = "number"))]
    pub last_active_ts: i64,
}

/// Agent-wide audit result associated with a configured entry.
#[derive(Debug, Clone, Serialize)]
#[cfg_attr(test, derive(TS), ts(optional_fields = nullable))]
#[serde(rename_all = "camelCase")]
pub(super) struct AgentActivity {
    pub entry: String,
    pub agent: String,
    #[cfg_attr(test, ts(optional = nullable, type = "number | null"))]
    pub last_call_at: Option<i64>,
    pub result: Option<String>,
    pub source: Option<String>,
}
/// Generic success response.
#[derive(Debug, Clone, Serialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub(super) struct OkResponse {
    pub ok: bool,
}

/// Gateway health check response.
#[derive(Debug, Clone, Serialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub(super) struct HealthResponse {
    pub status: &'static str,
    pub version: &'static str,
    pub listen: String,
    pub online_sessions: usize,
    pub running_instances: usize,
}

/// Display status enum for an upstream service.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "lowercase")]
pub enum UpstreamStatus {
    Running,
    Ready,
    Standby,
    Unprobed,
    Failed,
    Exited,
    Disabled,
    Starting,
    Sleeping,
    Stopping,
    Stopped,
}

/// Mutually exclusive five-state upstream health model.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "lowercase")]
pub(crate) enum UpstreamHealth {
    Running,
    Ready,
    Unprobed,
    Offline,
    Disabled,
}

impl From<LifecycleState> for UpstreamStatus {
    fn from(state: LifecycleState) -> Self {
        match state {
            LifecycleState::Stopped => Self::Stopped,
            LifecycleState::Starting => Self::Starting,
            LifecycleState::Running => Self::Running,
            LifecycleState::Sleeping => Self::Sleeping,
            LifecycleState::Stopping => Self::Stopping,
            LifecycleState::Failed => Self::Failed,
        }
    }
}

impl UpstreamStatus {
    /// Maps display status into the mutually exclusive five-state health model.
    pub(crate) fn health(self) -> UpstreamHealth {
        match self {
            Self::Disabled => UpstreamHealth::Disabled,
            Self::Running => UpstreamHealth::Running,
            Self::Failed | Self::Exited => UpstreamHealth::Offline,
            Self::Unprobed => UpstreamHealth::Unprobed,
            Self::Ready
            | Self::Standby
            | Self::Starting
            | Self::Sleeping
            | Self::Stopping
            | Self::Stopped => UpstreamHealth::Ready,
        }
    }

    /// Returns whether the status represents a real offline failure state.
    pub(super) fn is_offline(self) -> bool {
        self.health() == UpstreamHealth::Offline
    }
}

/// Client activity status enum used in the overview.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "lowercase")]
pub(super) enum OverviewClientStatus {
    Online,
    Recent,
    Idle,
}

/// Recent business call summary for topology display.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(TS), ts(optional_fields = nullable))]
pub(super) struct RecentCallSummary {
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(type = "number", optional))]
    pub log_id: Option<i64>,
    pub client_id: String,
    pub client_name: String,
    pub client_kind: Option<String>,
    pub server_id: String,
    pub tool_name: String,
    #[cfg_attr(test, ts(type = "number"))]
    pub duration_ms: i64,
    pub ok: bool,
    #[cfg_attr(test, ts(type = "number"))]
    pub ts: i64,
    pub project_id: Option<String>,
}

/// Project summary item in the overview.
#[derive(Debug, Clone, Serialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub(super) struct ProjectOverviewItem {
    pub id: String,
    pub name: String,
    pub root: String,
    pub root_exists: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional = nullable))]
    pub description: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional = nullable))]
    pub note: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional = nullable))]
    pub color: Option<String>,
    pub upstream_count: usize,
    pub tool_count: usize,
    pub tools_by_agent: IndexMap<String, usize>,
    pub online_sessions: usize,
}

/// Scope entry currently associated with a client.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(TS), ts(rename = "OverviewClientScope", optional_fields = nullable))]
pub(super) struct OverviewClientScopeDto {
    pub scope: String,
    pub label: String,
    pub project_id: Option<String>,
}

/// Aggregated client record in the overview.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(TS), ts(rename = "OverviewClientItem", optional_fields = nullable))]
pub(super) struct OverviewClientDto {
    pub id: String,
    pub name: String,
    pub client_kind: Option<String>,
    pub token_id: Option<String>,
    pub token_suffix: Option<String>,
    pub color: String,
    pub scopes: Vec<OverviewClientScopeDto>,
    pub status: OverviewClientStatus,
    pub online: bool,
    #[cfg_attr(test, ts(optional = nullable, type = "number | null"))]
    pub last_seen_at: Option<i64>,
    pub last_tool: Option<String>,
    #[cfg_attr(test, ts(optional = nullable, type = "number | null"))]
    pub last_latency_ms: Option<i64>,
    pub accessible_server_keys: Vec<String>,
}

/// Right-side service topology entry in the overview.
#[derive(Debug, Clone, Serialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub(super) struct OverviewServerItem {
    pub id: String,
    pub scoped_id: String,
    pub scope: String,
    pub project_id: Option<String>,
    pub project_name: Option<String>,
    pub project_color: Option<String>,
    pub name: String,
    pub raw_name: String,
    pub icon: Option<String>,
    pub transport: TransportKind,
    pub enabled: bool,
    pub managed: bool,
    pub sleep_policy: SleepPolicy,
    pub project_scope: ProjectScope,
    pub tool_count: usize,
    pub estimated_tokens: usize,
    pub last_tool: Option<String>,
    #[cfg_attr(test, ts(type = "number | null"))]
    pub last_latency_ms: Option<i64>,
    pub status: UpstreamStatus,
    pub health: UpstreamHealth,
    pub lifecycle: ServiceLifecycleSnapshot,
}

/// Entry token summary item in the overview.
#[derive(Debug, Clone, Serialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub(super) struct OverviewEntryTokenSummary {
    pub id: String,
    pub name: String,
    pub suffix: String,
    pub color: String,
    pub agent: Option<String>,
    pub client_kind: Option<String>,
    pub is_default: bool,
    pub online: bool,
}

/// Estimated token totals for enabled services in the overview.
#[derive(Debug, Clone, Serialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub(super) struct OverviewTokenSummary {
    #[cfg_attr(test, ts(type = "number"))]
    pub global_enabled_tokens: u64,
    #[cfg_attr(test, ts(type = "number"))]
    pub project_enabled_tokens: u64,
    #[cfg_attr(test, ts(type = "number"))]
    pub total_enabled_tokens: u64,
}

/// Global service and tool counts in the overview.
#[derive(Debug, Clone, Serialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub(super) struct OverviewGlobalStats {
    pub upstream_count: usize,
    pub default_tool_count: usize,
    pub tools_by_agent: IndexMap<String, usize>,
}

/// Reference to an unprobed upstream service.
#[derive(Debug, Clone, Serialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub(super) struct UnprobedUpstreamItem {
    pub scope: String,
    pub name: String,
}

/// Summary of a failed upstream instance.
#[derive(Debug, Clone, Serialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub(super) struct FailedInstanceItem {
    pub scope: String,
    pub name: String,
    pub transport: TransportKind,
    pub kind: String,
    #[cfg_attr(test, ts(type = "number"))]
    pub ts: i64,
    pub message: String,
}

/// Aggregated pending attention items in the overview.
#[derive(Debug, Clone, Serialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub(super) struct OverviewPending {
    pub unprobed_upstreams: Vec<UnprobedUpstreamItem>,
    pub failed_instances: Vec<FailedInstanceItem>,
    pub unregistered_projects: Vec<RejectedSummaryDto>,
    pub unmapped_client_infos: Vec<String>,
    pub reload_errors: Vec<String>,
    pub compatibility_notices: Vec<String>,
}

/// Complete response payload for the gateway overview endpoint.
#[derive(Debug, Clone, Serialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub(super) struct OverviewResponse {
    pub listen: String,
    pub mcp_base_url: String,
    pub close_to_tray: bool,
    pub freeze_session_tools: bool,
    pub frozen_pending_sessions: usize,
    pub on_demand_tool_discovery: bool,
    #[cfg_attr(test, ts(type = "number | null"))]
    pub self_memory_bytes: Option<u64>,
    pub entry_token_count: usize,
    pub entry_tokens: Vec<OverviewEntryTokenSummary>,
    pub active_clients: Vec<OverviewClientDto>,
    pub active_project_ids: Vec<String>,
    pub servers: Vec<OverviewServerItem>,
    pub token_summary: OverviewTokenSummary,
    pub recent_call: Option<RecentCallSummary>,
    pub global: OverviewGlobalStats,
    pub projects: Vec<ProjectOverviewItem>,
    pub online_sessions: usize,
    pub running_instances: usize,
    pub calls_today: CountPairDto,
    pub calls_last_7_days: CountPairDto,
    pub pending: OverviewPending,
}

/// Lightweight memory snapshot item for a running service.
#[derive(Debug, Clone, Serialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub(super) struct RuntimeServiceMemoryItem {
    pub scope: String,
    pub name: String,
    #[cfg_attr(test, ts(type = "number | null"))]
    pub memory_bytes: Option<u64>,
}

/// Lightweight runtime memory sampling response.
#[derive(Debug, Clone, Serialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub(super) struct RuntimeMemoryResponse {
    #[cfg_attr(test, ts(type = "number | null"))]
    pub self_memory_bytes: Option<u64>,
    pub services: Vec<RuntimeServiceMemoryItem>,
}

/// Response for listing active and recent sessions.
#[derive(Debug, Clone, Serialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub(super) struct SessionsListResponse {
    pub online: Vec<ActiveSessionDto>,
    pub recent: Vec<SessionRecordDto>,
}

/// Response for manually syncing tool lists of frozen sessions.
#[derive(Debug, Clone, Serialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub(super) struct SyncSessionToolsResponse {
    pub synced: usize,
}

/// Admin API summary item for a call audit log.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(TS), ts(rename = "CallRecord"))]
pub(super) struct CallRecordDto {
    #[cfg_attr(test, ts(type = "number"))]
    pub id: i64,
    #[cfg_attr(test, ts(type = "number"))]
    pub ts: i64,
    pub session_id: String,
    pub project: String,
    pub agent: String,
    pub client_kind: Option<String>,
    pub upstream: String,
    pub tool: String,
    #[cfg_attr(test, ts(type = "number"))]
    pub duration_ms: i64,
    pub status: String,
    pub error: Option<String>,
}

impl CallRecordDto {
    /// Builds a response DTO from a stored call record and resolved client kind.
    pub(super) fn from_record(rec: CallRecord, client_kind: Option<String>) -> Self {
        Self {
            id: rec.id,
            ts: rec.ts,
            session_id: rec.session_id,
            project: rec.project,
            agent: rec.agent,
            client_kind,
            upstream: rec.upstream,
            tool: rec.tool,
            duration_ms: rec.duration_ms,
            status: rec.status,
            error: rec.error,
        }
    }
}

/// Admin API response for a single call detail record.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(TS), ts(rename = "CallDetailRecord"))]
pub(super) struct CallDetailRecordDto {
    #[cfg_attr(test, ts(type = "number"))]
    pub id: i64,
    #[cfg_attr(test, ts(type = "number"))]
    pub ts: i64,
    pub session_id: String,
    pub project: String,
    pub agent: String,
    pub client_kind: Option<String>,
    pub upstream: String,
    pub tool: String,
    #[cfg_attr(test, ts(type = "number"))]
    pub duration_ms: i64,
    pub status: String,
    pub error: Option<String>,
    pub request_json: Option<String>,
    pub response_json: Option<String>,
    #[cfg_attr(test, ts(type = "number | null"))]
    pub request_bytes: Option<i64>,
    #[cfg_attr(test, ts(type = "number | null"))]
    pub response_bytes: Option<i64>,
    pub request_truncated: bool,
    pub response_truncated: bool,
}

impl CallDetailRecordDto {
    /// Builds a response DTO from a stored call detail record and resolved client kind.
    pub(super) fn from_detail(rec: CallDetailRecord, client_kind: Option<String>) -> Self {
        Self {
            id: rec.id,
            ts: rec.ts,
            session_id: rec.session_id,
            project: rec.project,
            agent: rec.agent,
            client_kind,
            upstream: rec.upstream,
            tool: rec.tool,
            duration_ms: rec.duration_ms,
            status: rec.status,
            error: rec.error,
            request_json: rec.request_json,
            response_json: rec.response_json,
            request_bytes: rec.request_bytes,
            response_bytes: rec.response_bytes,
            request_truncated: rec.request_truncated,
            response_truncated: rec.response_truncated,
        }
    }
}

/// Paginated call audit log response.
#[derive(Debug, Clone, Serialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub(super) struct CallListResponse {
    pub items: Vec<CallRecordDto>,
    #[cfg_attr(test, ts(type = "number"))]
    pub total: u64,
    pub page: usize,
    pub page_size: usize,
    pub total_pages: usize,
    pub status_counts: CallStatusCountsDto,
}

/// Response for clearing call audit logs.
#[derive(Debug, Clone, Serialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub(super) struct ClearCallsResult {
    pub ok: bool,
    #[cfg_attr(test, ts(type = "number"))]
    pub deleted: u64,
}

/// Real-time gateway routing event broadcast over `GET /api/v1/events` SSE.
#[derive(Debug, Clone, Serialize)]
#[cfg_attr(test, derive(TS))]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum GatewayEvent {
    #[serde(rename_all = "camelCase")]
    SessionConnected {
        session_id: String,
        client_id: String,
        client_name: String,
        token_id: Option<String>,
        project_id: Option<String>,
        ts: i64,
    },
    #[serde(rename_all = "camelCase")]
    SessionDisconnected {
        session_id: String,
        client_id: String,
        client_name: String,
        token_id: Option<String>,
        project_id: Option<String>,
        reason: String,
        ts: i64,
    },
    #[serde(rename_all = "camelCase")]
    CallStarted {
        call_id: String,
        client_id: String,
        client_name: String,
        token_id: Option<String>,
        server_id: String,
        tool_name: String,
        project_id: Option<String>,
        ts: i64,
    },
    #[serde(rename_all = "camelCase")]
    CallFinished {
        call_id: String,
        client_id: String,
        client_name: String,
        server_id: String,
        tool_name: String,
        ok: bool,
        duration_ms: i64,
        ts: i64,
    },
    #[serde(rename_all = "camelCase")]
    CallBlocked {
        client_id: String,
        client_name: String,
        token_id: Option<String>,
        server_id: Option<String>,
        tool_name: String,
        reason: String,
        ts: i64,
    },
    #[serde(rename_all = "camelCase")]
    UpstreamStatusChanged {
        scope: String,
        name: String,
        status: UpstreamStatus,
        ts: i64,
    },
    #[serde(rename_all = "camelCase")]
    UpstreamWaking {
        scope: String,
        name: String,
        ts: i64,
    },
    #[serde(rename_all = "camelCase")]
    ToolOverridesChanged {
        service_id: String,
        original_tool_name: String,
        ts: i64,
    },
    #[serde(rename_all = "camelCase")]
    SessionsSyncChanged {
        frozen_pending_sessions: usize,
        ts: i64,
    },
    #[serde(rename_all = "camelCase")]
    LocaleChanged {
        language: UiLanguage,
        resolved_language: ResolvedLanguage,
        ts: i64,
    },
    #[serde(rename_all = "camelCase")]
    SkillsChanged {
        ts: i64,
    },
    ClientActivityChanged,
    #[serde(rename_all = "camelCase")]
    ResyncRequired {
        skipped: u64,
    },
}

impl GatewayEvent {
    /// Returns the SSE event type name.
    pub fn event_name(&self) -> &'static str {
        match self {
            Self::SessionConnected { .. } => "session_connected",
            Self::SessionDisconnected { .. } => "session_disconnected",
            Self::CallStarted { .. } => "call_started",
            Self::CallFinished { .. } => "call_finished",
            Self::CallBlocked { .. } => "call_blocked",
            Self::UpstreamStatusChanged { .. } => "upstream_status_changed",
            Self::UpstreamWaking { .. } => "upstream_waking",
            Self::ToolOverridesChanged { .. } => "tool_overrides_changed",
            Self::SessionsSyncChanged { .. } => "sessions_sync_changed",
            Self::LocaleChanged { .. } => "locale_changed",
            Self::SkillsChanged { .. } => "skills_changed",
            Self::ClientActivityChanged => "client_activity_changed",
            Self::ResyncRequired { .. } => "resync_required",
        }
    }

    /// Constructs an upstream status changed event.
    pub(crate) fn upstream_status(scope: &str, name: &str, status: UpstreamStatus) -> Self {
        Self::UpstreamStatusChanged {
            scope: scope.to_string(),
            name: name.to_string(),
            status,
            ts: chrono::Utc::now().timestamp_millis(),
        }
    }

    /// Constructs an upstream waking event.
    pub(crate) fn upstream_waking(scope: &str, name: &str) -> Self {
        Self::UpstreamWaking {
            scope: scope.to_string(),
            name: name.to_string(),
            ts: chrono::Utc::now().timestamp_millis(),
        }
    }

    /// Constructs a session connected event.
    pub(crate) fn session_connected(
        session_id: String,
        client_id: String,
        client_name: String,
        token_id: Option<String>,
        project_id: Option<String>,
    ) -> Self {
        Self::SessionConnected {
            session_id,
            client_id,
            client_name,
            token_id,
            project_id,
            ts: chrono::Utc::now().timestamp_millis(),
        }
    }

    /// Constructs a frozen-sessions sync state changed event.
    pub(crate) fn sessions_sync_changed(frozen_pending_sessions: usize) -> Self {
        Self::SessionsSyncChanged {
            frozen_pending_sessions,
            ts: chrono::Utc::now().timestamp_millis(),
        }
    }

    /// Builds a locale changed notification event
    pub(crate) fn locale_changed(language: UiLanguage) -> Self {
        Self::LocaleChanged {
            language,
            resolved_language: language.resolve(),
            ts: chrono::Utc::now().timestamp_millis(),
        }
    }

    /// Constructs a session disconnected event.
    pub(crate) fn session_disconnected(
        session_id: String,
        client_id: String,
        client_name: String,
        token_id: Option<String>,
        project_id: Option<String>,
        reason: &str,
    ) -> Self {
        Self::SessionDisconnected {
            session_id,
            client_id,
            client_name,
            token_id,
            project_id,
            reason: reason.to_string(),
            ts: chrono::Utc::now().timestamp_millis(),
        }
    }
}

#[cfg(test)]
mod tests {
    use std::{
        collections::BTreeSet,
        fs,
        path::{Path, PathBuf},
    };

    use ts_rs::{Config, TS};

    use super::*;
    use crate::{
        api::{
            backup::{ImportApplyPayload, ImportScanPayload},
            calls::ClearRejectedPayload,
            clients::ApplyClientPayload,
            overrides::{PreviewToolOverridePayload, UpsertToolOverridePayload},
            pinned_tools::{
                PinRecommendationsResponse, UpdatePinnedToolsRequest, UpdatePinnedToolsResponse,
            },
            projects::{CreateProjectPayload, UpdateProjectPayload, UpdateProjectServicesPayload},
            settings::{RotateTokenPayload, UpdateAutostartPayload, UpdateSettingsPayload},
            tokens::{CreateEntryTokenPayload, UpdateEntryTokenPayload},
            upstreams::{
                CallUpstreamToolAdminPayload, ManagedPreflightPayload, RecheckOfflineParams,
                UpsertUpstreamPayload,
            },
            upstreams_lifecycle::TestUpstreamPayload,
        },
        backup::{BackupActionPayload, BackupBundle, BackupImportResponse, BackupPreviewResponse},
        client_setup::SnapshotContentView,
        error::{ApiErrorBody, ErrorCode},
        managed::ManagedPreflightResult,
        naming::ViewPreview,
        state::RecheckOfflineStats,
        upstream::TestConnectionResult,
    };
    use zevan_import::ScanResult;

    fn sync_dir_lf(src: &Path, dst: &Path) {
        fs::create_dir_all(dst).expect("create generated dir");
        let mut expected_files = BTreeSet::new();
        let mut exported_names = Vec::new();

        for entry in fs::read_dir(src).expect("read temp ts dir") {
            let entry = entry.expect("dir entry");
            let path = entry.path();
            if path.extension().and_then(|e| e.to_str()) != Some("ts") {
                continue;
            }
            let file_name = entry.file_name().to_string_lossy().to_string();
            let stem = path
                .file_stem()
                .and_then(|s| s.to_str())
                .expect("ts file stem")
                .to_string();
            let raw = fs::read_to_string(&path).expect("read generated ts");
            let normalized = raw.replace("\r\n", "\n");
            assert!(
                !normalized
                    .split(|c: char| !c.is_ascii_alphanumeric() && c != '_')
                    .any(|tok| tok == "bigint"),
                "generated TypeScript binding `{file_name}` must not contain `bigint`:\n{normalized}"
            );
            let target = dst.join(&file_name);
            let needs_write =
                fs::read_to_string(&target).ok().as_deref() != Some(normalized.as_str());
            if needs_write {
                fs::write(&target, normalized.as_bytes()).expect("write generated ts");
            }
            expected_files.insert(file_name);
            exported_names.push(stem);
        }

        exported_names.sort();
        let mut barrel = String::from(
            "// This file was generated by export_ts_bindings. Do not edit manually.\n",
        );
        for name in &exported_names {
            barrel.push_str(&format!("export type {{ {name} }} from './{name}';\n"));
        }
        let barrel_path = dst.join("index.ts");
        if fs::read_to_string(&barrel_path).ok().as_deref() != Some(barrel.as_str()) {
            fs::write(&barrel_path, barrel.as_bytes()).expect("write generated index.ts");
        }
        expected_files.insert("index.ts".to_string());

        for entry in fs::read_dir(dst).expect("read generated dir") {
            let entry = entry.expect("dst entry");
            let file_name = entry.file_name().to_string_lossy().to_string();
            if !expected_files.contains(&file_name) {
                let path = entry.path();
                if path.is_file() {
                    fs::remove_file(path).expect("remove stale generated file");
                }
            }
        }
    }

    #[test]
    fn export_ts_bindings() {
        let tmp = tempfile::tempdir().expect("temp dir for ts export");
        let cfg = Config::new()
            .with_large_int("number")
            .with_out_dir(tmp.path());

        ErrorCode::export_all(&cfg).unwrap();
        ApiErrorBody::export_all(&cfg).unwrap();
        GatewayEvent::export_all(&cfg).unwrap();
        OkResponse::export_all(&cfg).unwrap();
        HealthResponse::export_all(&cfg).unwrap();
        OverviewResponse::export_all(&cfg).unwrap();
        ClientActivityResponse::export_all(&cfg).unwrap();
        RuntimeMemoryResponse::export_all(&cfg).unwrap();
        UpstreamsListResponse::export_all(&cfg).unwrap();
        UpstreamDetail::export_all(&cfg).unwrap();
        SaveUpstreamResponse::export_all(&cfg).unwrap();
        UpdateUpstreamNotePayload::export_all(&cfg).unwrap();
        UpdateUpstreamNoteResponse::export_all(&cfg).unwrap();
        DeleteUpstreamResponse::export_all(&cfg).unwrap();
        RedactUpstreamPreviewResponse::export_all(&cfg).unwrap();
        UpstreamLogsResponse::export_all(&cfg).unwrap();
        ClearUpstreamLogsResponse::export_all(&cfg).unwrap();
        UpstreamLifecycleActionResponse::export_all(&cfg).unwrap();
        SleepAllUpstreamsResponse::export_all(&cfg).unwrap();
        PlaygroundToolCallResponse::export_all(&cfg).unwrap();
        InstancesListResponse::export_all(&cfg).unwrap();
        ManagedPreflightResult::export_all(&cfg).unwrap();
        TestConnectionResult::export_all(&cfg).unwrap();
        RecheckOfflineStats::export_all(&cfg).unwrap();
        ToolOverridesDetailResponse::export_all(&cfg).unwrap();
        UpsertToolOverrideResponse::export_all(&cfg).unwrap();
        RemovedOverridesResponse::export_all(&cfg).unwrap();
        PreviewToolOverrideResponse::export_all(&cfg).unwrap();
        ServiceOverridesListResponse::export_all(&cfg).unwrap();
        SessionsListResponse::export_all(&cfg).unwrap();
        SyncSessionToolsResponse::export_all(&cfg).unwrap();
        CallListResponse::export_all(&cfg).unwrap();
        CallDetailRecordDto::export_all(&cfg).unwrap();
        ClearCallsResult::export_all(&cfg).unwrap();
        ProjectsListResponse::export_all(&cfg).unwrap();
        ProjectMutationResponse::export_all(&cfg).unwrap();
        ProjectDetail::export_all(&cfg).unwrap();
        UpdateProjectServicesResponse::export_all(&cfg).unwrap();
        ViewPreview::export_all(&cfg).unwrap();
        PinRecommendationsResponse::export_all(&cfg).unwrap();
        UpdatePinnedToolsResponse::export_all(&cfg).unwrap();
        TokensResponse::export_all(&cfg).unwrap();
        CreateEntryTokenResponse::export_all(&cfg).unwrap();
        UpdateEntryTokenResponse::export_all(&cfg).unwrap();
        DeleteEntryTokenResponse::export_all(&cfg).unwrap();
        ClientsStatusResponse::export_all(&cfg).unwrap();
        PreviewClientResponse::export_all(&cfg).unwrap();
        ApplyClientResponse::export_all(&cfg).unwrap();
        ClientSnapshotsListResponse::export_all(&cfg).unwrap();
        SnapshotContentView::export_all(&cfg).unwrap();
        DeleteSnapshotsResponse::export_all(&cfg).unwrap();
        RestoreSnapshotResponse::export_all(&cfg).unwrap();
        SettingsResponse::export_all(&cfg).unwrap();
        UpdateAutostartResponse::export_all(&cfg).unwrap();
        UpdateSettingsResult::export_all(&cfg).unwrap();
        RotateTokenResponse::export_all(&cfg).unwrap();
        BackupBundle::export_all(&cfg).unwrap();
        BackupPreviewResponse::export_all(&cfg).unwrap();
        BackupImportResponse::export_all(&cfg).unwrap();
        ScanResult::export_all(&cfg).unwrap();
        ImportApplyResponse::export_all(&cfg).unwrap();

        // Admin request payload DTOs
        BackupActionPayload::export_all(&cfg).unwrap();
        ImportScanPayload::export_all(&cfg).unwrap();
        ImportApplyPayload::export_all(&cfg).unwrap();
        ClearRejectedPayload::export_all(&cfg).unwrap();
        ApplyClientPayload::export_all(&cfg).unwrap();
        PreviewToolOverridePayload::export_all(&cfg).unwrap();
        UpsertToolOverridePayload::export_all(&cfg).unwrap();
        CreateProjectPayload::export_all(&cfg).unwrap();
        UpdateProjectPayload::export_all(&cfg).unwrap();
        UpdateProjectServicesPayload::export_all(&cfg).unwrap();
        UpdateAutostartPayload::export_all(&cfg).unwrap();
        UpdateSettingsPayload::export_all(&cfg).unwrap();
        RotateTokenPayload::export_all(&cfg).unwrap();
        CreateEntryTokenPayload::export_all(&cfg).unwrap();
        UpdateEntryTokenPayload::export_all(&cfg).unwrap();
        UpsertUpstreamPayload::export_all(&cfg).unwrap();
        TestUpstreamPayload::export_all(&cfg).unwrap();
        RecheckOfflineParams::export_all(&cfg).unwrap();
        ManagedPreflightPayload::export_all(&cfg).unwrap();
        CallUpstreamToolAdminPayload::export_all(&cfg).unwrap();
        SleepAllPayload::export_all(&cfg).unwrap();
        StopInstancePayload::export_all(&cfg).unwrap();
        RedactUpstreamPreviewPayload::export_all(&cfg).unwrap();
        UpdatePinnedToolsRequest::export_all(&cfg).unwrap();

        // Skill management config and API DTOs
        crate::config::SkillInstallMode::export_all(&cfg).unwrap();
        crate::config::SkillsConfig::export_all(&cfg).unwrap();
        crate::skills::backup::SkillBackupRecord::export_all(&cfg).unwrap();
        crate::skills::backup::SkillsBackupBundle::export_all(&cfg).unwrap();
        crate::skills::backup::SkippedBackupSkill::export_all(&cfg).unwrap();
        crate::remote_backup::types::RemoteBackupConfigView::export_all(&cfg).unwrap();
        crate::remote_backup::types::UpdateRemoteBackupConfigPayload::export_all(&cfg).unwrap();
        crate::remote_backup::types::RemoteBackupUploadResult::export_all(&cfg).unwrap();
        SkillVersionStatsResponse::export_all(&cfg).unwrap();
        ClearSkillVersionsResponse::export_all(&cfg).unwrap();
        SkillsListResponse::export_all(&cfg).unwrap();
        SetSkillGroupNotePayload::export_all(&cfg).unwrap();
        SetSkillGroupNoteResponse::export_all(&cfg).unwrap();
        SkillDetailResponse::export_all(&cfg).unwrap();
        UnmanagedSkillLocationDto::export_all(&cfg).unwrap();
        CreateBlankSkillPayload::export_all(&cfg).unwrap();
        UpdateSkillMetaPayload::export_all(&cfg).unwrap();
        InspectGitSkillPayload::export_all(&cfg).unwrap();
        InspectLocalSkillPayload::export_all(&cfg).unwrap();
        InspectArchiveSkillPayload::export_all(&cfg).unwrap();
        SkillImportInspectionDto::export_all(&cfg).unwrap();
        CommitSkillImportPayload::export_all(&cfg).unwrap();
        CommitSkillImportResponse::export_all(&cfg).unwrap();
        CheckSkillUpdatesResponse::export_all(&cfg).unwrap();
        PullSkillUpdateResponse::export_all(&cfg).unwrap();
        SkillTagsListResponse::export_all(&cfg).unwrap();
        SetSkillTagsPayload::export_all(&cfg).unwrap();
        BatchUpdateSkillTagsPayload::export_all(&cfg).unwrap();
        RenameSkillTagPayload::export_all(&cfg).unwrap();
        SkillFileContentDto::export_all(&cfg).unwrap();
        SaveSkillFilePayload::export_all(&cfg).unwrap();
        SaveSkillFileResponse::export_all(&cfg).unwrap();
        DeleteSkillFileResponse::export_all(&cfg).unwrap();
        SkillVersionDiffResponse::export_all(&cfg).unwrap();
        RestoreSkillVersionResponse::export_all(&cfg).unwrap();
        InstallSkillPayload::export_all(&cfg).unwrap();
        InstallSkillResponse::export_all(&cfg).unwrap();
        UninstallSkillPayload::export_all(&cfg).unwrap();
        ToggleAllClientsPayload::export_all(&cfg).unwrap();
        ToggleAllClientsResponse::export_all(&cfg).unwrap();
        BatchInstallSharedPayload::export_all(&cfg).unwrap();
        BatchInstallSharedResponse::export_all(&cfg).unwrap();
        BatchDeleteSkillsPayload::export_all(&cfg).unwrap();
        SyncAllStalePayload::export_all(&cfg).unwrap();
        SyncStaleSkillsResponse::export_all(&cfg).unwrap();
        SkillClientsResponse::export_all(&cfg).unwrap();
        SkillScopeConflictDto::export_all(&cfg).unwrap();
        UpsertSkillClientOverridePayload::export_all(&cfg).unwrap();
        InstalledClientsOverviewResponse::export_all(&cfg).unwrap();
        ProjectSkillsResponse::export_all(&cfg).unwrap();
        ScanSkillsResponse::export_all(&cfg).unwrap();
        AdoptSkillsPayload::export_all(&cfg).unwrap();
        AdoptSkillsResponse::export_all(&cfg).unwrap();
        CompareSkillDriftPayload::export_all(&cfg).unwrap();
        SkillDriftDiffResponse::export_all(&cfg).unwrap();
        ResolveSkillDriftPayload::export_all(&cfg).unwrap();
        ResolveSkillDriftResponse::export_all(&cfg).unwrap();
        UnmanagedFilesResponse::export_all(&cfg).unwrap();
        RemoveUnmanagedSkillPayload::export_all(&cfg).unwrap();
        MigrateSkillToSharedPayload::export_all(&cfg).unwrap();
        MigrateToSharedOutcome::export_all(&cfg).unwrap();
        MigrateSkillToSharedResponse::export_all(&cfg).unwrap();
        UnifiedSkillCatalogResponse::export_all(&cfg).unwrap();
        SkillDiscoveryEventDto::export_all(&cfg).unwrap();
        ScanCancelPayload::export_all(&cfg).unwrap();
        ScanCancelResponse::export_all(&cfg).unwrap();
        RetryDiscoverySourcePayload::export_all(&cfg).unwrap();
        RetryDiscoverySourceResponse::export_all(&cfg).unwrap();
        SelectionConflictPlanPayload::export_all(&cfg).unwrap();
        SelectionConflictPlanResponse::export_all(&cfg).unwrap();
        CompareSkillDirsPayload::export_all(&cfg).unwrap();
        SkillSemanticCompareResponse::export_all(&cfg).unwrap();
        AdoptPlanPayload::export_all(&cfg).unwrap();
        AdoptPlanPreviewResponse::export_all(&cfg).unwrap();
        RecognizeGitSourcePayload::export_all(&cfg).unwrap();
        RecognizeGitSourceResponse::export_all(&cfg).unwrap();
        InstallSkillTargetsPayload::export_all(&cfg).unwrap();
        MultiTargetInstallResponse::export_all(&cfg).unwrap();
        CommitAndInstallPayload::export_all(&cfg).unwrap();
        CommitAndInstallResponse::export_all(&cfg).unwrap();
        AdoptAndInstallPayload::export_all(&cfg).unwrap();
        PreviewProjectGitExcludePayload::export_all(&cfg).unwrap();
        ProjectGitExcludeReportDto::export_all(&cfg).unwrap();

        let out_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../ui/src/lib/generated");
        sync_dir_lf(tmp.path(), &out_dir);
    }

    #[test]
    fn upstream_status_maps_to_five_state_health_and_strict_offline() {
        assert_eq!(UpstreamStatus::Running.health(), UpstreamHealth::Running);
        assert_eq!(UpstreamStatus::Ready.health(), UpstreamHealth::Ready);
        assert_eq!(UpstreamStatus::Standby.health(), UpstreamHealth::Ready);
        assert_eq!(UpstreamStatus::Starting.health(), UpstreamHealth::Ready);
        assert_eq!(UpstreamStatus::Sleeping.health(), UpstreamHealth::Ready);
        assert_eq!(UpstreamStatus::Stopping.health(), UpstreamHealth::Ready);
        assert_eq!(UpstreamStatus::Stopped.health(), UpstreamHealth::Ready);
        assert_eq!(UpstreamStatus::Unprobed.health(), UpstreamHealth::Unprobed);
        assert_eq!(UpstreamStatus::Failed.health(), UpstreamHealth::Offline);
        assert_eq!(UpstreamStatus::Exited.health(), UpstreamHealth::Offline);
        assert_eq!(UpstreamStatus::Disabled.health(), UpstreamHealth::Disabled);

        assert!(UpstreamStatus::Failed.is_offline());
        assert!(UpstreamStatus::Exited.is_offline());
        assert!(!UpstreamStatus::Standby.is_offline());
        assert!(!UpstreamStatus::Unprobed.is_offline());
        assert!(!UpstreamStatus::Disabled.is_offline());
    }

    #[test]
    fn gateway_event_names_match_serialized_type_tags() {
        let samples = [
            GatewayEvent::SessionConnected {
                session_id: "s1".into(),
                client_id: "c1".into(),
                client_name: "demo".into(),
                token_id: None,
                project_id: None,
                ts: 1,
            },
            GatewayEvent::SessionDisconnected {
                session_id: "s1".into(),
                client_id: "c1".into(),
                client_name: "demo".into(),
                token_id: None,
                project_id: None,
                reason: "closed".into(),
                ts: 2,
            },
            GatewayEvent::CallStarted {
                call_id: "call-1".into(),
                client_id: "c1".into(),
                client_name: "demo".into(),
                token_id: None,
                server_id: "global:demo".into(),
                tool_name: "ping".into(),
                project_id: None,
                ts: 3,
            },
            GatewayEvent::CallFinished {
                call_id: "call-1".into(),
                client_id: "c1".into(),
                client_name: "demo".into(),
                server_id: "global:demo".into(),
                tool_name: "ping".into(),
                ok: true,
                duration_ms: 5,
                ts: 4,
            },
            GatewayEvent::CallBlocked {
                client_id: "c1".into(),
                client_name: "demo".into(),
                token_id: None,
                server_id: None,
                tool_name: "ping".into(),
                reason: "denied".into(),
                ts: 5,
            },
            GatewayEvent::UpstreamStatusChanged {
                scope: "global".into(),
                name: "demo".into(),
                status: UpstreamStatus::Ready,
                ts: 6,
            },
            GatewayEvent::UpstreamWaking {
                scope: "global".into(),
                name: "demo".into(),
                ts: 7,
            },
            GatewayEvent::ToolOverridesChanged {
                service_id: "global:demo".into(),
                original_tool_name: "ping".into(),
                ts: 8,
            },
            GatewayEvent::SessionsSyncChanged {
                frozen_pending_sessions: 1,
                ts: 9,
            },
            GatewayEvent::LocaleChanged {
                language: UiLanguage::En,
                resolved_language: ResolvedLanguage::En,
                ts: 10,
            },
            GatewayEvent::SkillsChanged { ts: 11 },
            GatewayEvent::ClientActivityChanged,
            GatewayEvent::ResyncRequired { skipped: 3 },
        ];

        let mut names = BTreeSet::new();
        for ev in &samples {
            // Exhaustive match forces adding any new GatewayEvent variant to this contract test.
            let variant_idx = match ev {
                GatewayEvent::SessionConnected { .. } => 0,
                GatewayEvent::SessionDisconnected { .. } => 1,
                GatewayEvent::CallStarted { .. } => 2,
                GatewayEvent::CallFinished { .. } => 3,
                GatewayEvent::CallBlocked { .. } => 4,
                GatewayEvent::UpstreamStatusChanged { .. } => 5,
                GatewayEvent::UpstreamWaking { .. } => 6,
                GatewayEvent::ToolOverridesChanged { .. } => 7,
                GatewayEvent::SessionsSyncChanged { .. } => 8,
                GatewayEvent::LocaleChanged { .. } => 9,
                GatewayEvent::SkillsChanged { .. } => 10,
                GatewayEvent::ClientActivityChanged => 12,
                GatewayEvent::ResyncRequired { .. } => 11,
            };
            let json = serde_json::to_value(ev).expect("serialize GatewayEvent");
            let tag = json.get("type").and_then(serde_json::Value::as_str);
            assert_eq!(
                tag,
                Some(ev.event_name()),
                "variant #{variant_idx} SSE event_name must match serde type tag"
            );
            assert!(
                names.insert(ev.event_name()),
                "duplicate GatewayEvent::event_name: {}",
                ev.event_name()
            );
        }
        assert_eq!(names.len(), samples.len());
    }
}
