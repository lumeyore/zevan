//! Response and request DTOs for upstream services and tool overrides.

use serde::Serialize;
#[cfg(test)]
use ts_rs::TS;

use crate::{
    config::{
        AgentVisibilityRules, OverrideScopeType, ProjectScope, ShareScope, SleepPolicy,
        ToolOverrideRecord, TransportKind, UpstreamDef,
    },
    managed::{ServiceLifecycleSnapshot, ServiceLogEntry},
    naming::ToolAnnotationsView,
    tool_overrides::{OverrideSource, ResolvedToolOverride},
    upstream::{InstanceInfoDto, UpstreamRuntimeStatus},
};

use super::{CallRecordDto, UpstreamHealth, UpstreamStatus, UsageGroupRowDto};

/// Summary item in the upstream services list.
#[derive(Debug, Clone, Serialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub(crate) struct UpstreamSummary {
    pub service_id: String,
    pub scope: String,
    pub name: String,
    pub title: Option<String>,
    pub description: Option<String>,
    pub icon: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional = nullable))]
    pub note: Option<String>,
    pub transport: TransportKind,
    pub share: ShareScope,
    pub enabled: bool,
    pub managed: bool,
    pub sleep_policy: SleepPolicy,
    #[cfg_attr(test, ts(type = "number"))]
    pub idle_sleep_sec: u64,
    pub status: UpstreamStatus,
    pub health: UpstreamHealth,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional = nullable))]
    pub last_error: Option<String>,
    pub lifecycle: ServiceLifecycleSnapshot,
    pub exposed_tools: usize,
    pub total_tools: usize,
    pub estimated_tokens: usize,
    pub original_estimated_tokens: usize,
    pub running_instances: usize,
    #[cfg_attr(test, ts(type = "number"))]
    pub calls_7d: i64,
    #[cfg_attr(test, ts(type = "number"))]
    pub failed_7d: i64,
    pub agents: AgentVisibilityRules,
    pub project_scope: ProjectScope,
    pub definition: UpstreamDef,
}

/// Response for listing upstream services.
#[derive(Debug, Clone, Serialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub(crate) struct UpstreamsListResponse {
    pub global_revision: String,
    pub items: Vec<UpstreamSummary>,
}

/// Single tool entry in upstream detail responses.
#[derive(Debug, Clone, Serialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub(crate) struct UpstreamToolItem {
    pub original_name: String,
    pub exposed_name: String,
    pub effective_name: String,
    pub alias_suffix: Option<String>,
    pub description: Option<String>,
    pub effective_description: Option<String>,
    pub override_source: OverrideSource,
    pub alias_source: OverrideSource,
    pub description_source: OverrideSource,
    pub estimated_tokens: usize,
    pub original_estimated_tokens: usize,
    #[cfg_attr(test, ts(type = "Record<string, unknown> | null"))]
    pub input_schema: serde_json::Value,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional = nullable))]
    pub annotations: Option<ToolAnnotationsView>,
    pub allowed: bool,
    pub project_disabled: bool,
    #[cfg_attr(test, ts(type = "number"))]
    pub calls_7d: i64,
    #[cfg_attr(test, ts(type = "number"))]
    pub failed_7d: i64,
    #[serde(default)]
    #[cfg_attr(test, ts(as = "Option<bool>", optional))]
    pub pinned: bool,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    #[cfg_attr(test, ts(as = "Option<bool>", optional))]
    pub always_load: bool,
}

/// Upstream usage locations and 7-day call breakdown.
#[derive(Debug, Clone, Serialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub(crate) struct UpstreamWhereUsed {
    pub scope: String,
    pub configured_projects: Vec<String>,
    pub visible_agents: Vec<String>,
    pub actual_calls_7d: Vec<UsageGroupRowDto>,
}

/// Response for fetching a single upstream's details.
#[derive(Debug, Clone, Serialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub(crate) struct UpstreamDetail {
    pub service_id: String,
    pub scope: String,
    pub name: String,
    pub icon: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional = nullable))]
    pub note: Option<String>,
    pub revision: String,
    pub status: UpstreamStatus,
    pub health: UpstreamHealth,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional = nullable))]
    pub last_error: Option<String>,
    pub lifecycle: ServiceLifecycleSnapshot,
    pub estimated_tokens: usize,
    pub original_estimated_tokens: usize,
    pub failure: Option<UpstreamRuntimeStatus>,
    pub project_scope: ProjectScope,
    pub definition: UpstreamDef,
    pub redacted_definition: UpstreamDef,
    #[cfg_attr(test, ts(type = "number | null"))]
    pub catalog_fetched_at: Option<i64>,
    pub instructions: Option<String>,
    pub instances: Vec<InstanceInfoDto>,
    pub tools: Vec<UpstreamToolItem>,
    pub where_used: UpstreamWhereUsed,
    pub recent_errors: Vec<CallRecordDto>,
}

/// Response for creating or updating an upstream.
#[derive(Debug, Clone, Serialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub(crate) struct SaveUpstreamResponse {
    pub ok: bool,
    pub revision: String,
    pub auto_probing: bool,
}

/// Request body for updating an upstream's UI-only display note.
#[derive(Debug, Clone, serde::Deserialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub(crate) struct UpdateUpstreamNotePayload {
    #[serde(default)]
    #[cfg_attr(test, ts(optional = nullable))]
    pub note: Option<String>,
}

/// Response for updating an upstream's UI-only display note.
#[derive(Debug, Clone, Serialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub(crate) struct UpdateUpstreamNoteResponse {
    pub ok: bool,
    pub revision: String,
    pub note: Option<String>,
}

/// Response for deleting an upstream.
#[derive(Debug, Clone, Serialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub(crate) struct DeleteUpstreamResponse {
    pub ok: bool,
    pub revision: String,
}

/// Response for querying upstream runtime logs.
#[derive(Debug, Clone, Serialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub(crate) struct UpstreamLogsResponse {
    pub scope: String,
    pub name: String,
    pub lines: Vec<String>,
    pub entries: Vec<ServiceLogEntry>,
    pub total: usize,
    pub capacity: usize,
}

/// Response for clearing upstream runtime logs.
#[derive(Debug, Clone, Serialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub(crate) struct ClearUpstreamLogsResponse {
    pub ok: bool,
    pub scope: String,
    pub name: String,
}

/// Response for upstream lifecycle start, stop, or sleep actions.
#[derive(Debug, Clone, Serialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub(crate) struct UpstreamLifecycleActionResponse {
    pub ok: bool,
    pub scope: String,
    pub name: String,
    pub status: UpstreamStatus,
    pub health: UpstreamHealth,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional = nullable))]
    pub last_error: Option<String>,
    pub lifecycle: ServiceLifecycleSnapshot,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub was_running: Option<bool>,
}

/// Response for putting all running upstreams to sleep.
#[derive(Debug, Clone, Serialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub(crate) struct SleepAllUpstreamsResponse {
    pub ok: bool,
    pub slept_count: usize,
}

/// Response for admin single-tool playground execution.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(TS), ts(rename = "CallUpstreamToolResult"))]
pub(crate) struct PlaygroundToolCallResponse {
    pub ok: bool,
    pub is_error: bool,
    #[cfg_attr(test, ts(type = "number"))]
    pub duration_ms: i64,
    #[cfg_attr(
        test,
        ts(
            type = "Array<{ type: string; text?: string; data?: string; mimeType?: string; uri?: string; name?: string; description?: string; resource?: { uri?: string; mimeType?: string; text?: string; blob?: string }; [key: string]: unknown }>"
        )
    )]
    pub content: Vec<rmcp::model::ContentBlock>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional = nullable, type = "unknown"))]
    pub structured_content: Option<serde_json::Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional = nullable))]
    pub error: Option<String>,
}

/// Response for listing running upstream instances.
#[derive(Debug, Clone, Serialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub(crate) struct InstancesListResponse {
    pub items: Vec<InstanceInfoDto>,
}

/// Resolution context view for a single tool override.
#[derive(Debug, Clone, Serialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub(crate) struct ToolOverrideContextView {
    pub client_id: Option<String>,
}

/// Raw upstream tool definition view for a tool override.
#[derive(Debug, Clone, Serialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub(crate) struct ToolOverrideUpstreamView {
    pub exposed_name: String,
    pub description: Option<String>,
    pub estimated_tokens: usize,
}

/// Scoped override group view for a single tool.
#[derive(Debug, Clone, Serialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub(crate) struct ToolOverrideScopesView {
    pub default: Option<ToolOverrideRecord>,
    pub clients: Vec<ToolOverrideRecord>,
}

/// Response for fetching override details of a single tool.
#[derive(Debug, Clone, Serialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub(crate) struct ToolOverridesDetailResponse {
    pub revision: String,
    pub service_id: String,
    pub scope: String,
    pub name: String,
    pub original_tool_name: String,
    pub orphaned: bool,
    pub context: ToolOverrideContextView,
    pub upstream: ToolOverrideUpstreamView,
    pub scopes: ToolOverrideScopesView,
    pub effective: ResolvedToolOverride,
}

/// Response for saving a tool override.
#[derive(Debug, Clone, Serialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub(crate) struct UpsertToolOverrideResponse {
    pub ok: bool,
    pub revision: String,
    pub service_id: String,
    pub record: Option<ToolOverrideRecord>,
    pub effective: ResolvedToolOverride,
}

/// Response for deleting or cleaning tool overrides.
#[derive(Debug, Clone, Serialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub(crate) struct RemovedOverridesResponse {
    pub ok: bool,
    pub removed: usize,
    pub revision: String,
}

/// Response for real-time tool override preview.
#[derive(Debug, Clone, Serialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub(crate) struct PreviewToolOverrideResponse {
    pub valid: bool,
    pub conflict: bool,
    pub error: Option<String>,
    pub effective: ResolvedToolOverride,
    pub delta_tokens: isize,
    pub delta_from_upstream: isize,
}

/// Service-level tool override list item.
#[derive(Debug, Clone, Serialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub(crate) struct ServiceOverrideItem {
    pub service_id: String,
    pub original_tool_name: String,
    pub scope_type: OverrideScopeType,
    pub scope_id: Option<String>,
    pub alias_suffix: Option<String>,
    pub description: Option<String>,
    #[cfg_attr(test, ts(type = "number"))]
    pub updated_at: i64,
    pub orphaned: bool,
}

/// Response for listing all tool overrides under a service.
#[derive(Debug, Clone, Serialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub(crate) struct ServiceOverridesListResponse {
    pub revision: String,
    pub service_id: String,
    pub orphaned_count: usize,
    pub items: Vec<ServiceOverrideItem>,
}

/// Request body for putting all running upstreams to sleep.
#[derive(Default, serde::Deserialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub(crate) struct SleepAllPayload {
    #[cfg_attr(test, ts(optional = nullable))]
    pub include_always_on: Option<bool>,
}

/// Request body for stopping a specific running instance.
#[derive(serde::Deserialize)]
#[cfg_attr(test, derive(TS))]
pub(crate) struct StopInstancePayload {
    pub key: String,
}

/// Request body for previewing a redacted upstream config draft.
#[derive(Debug, Clone, serde::Deserialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub(crate) struct RedactUpstreamPreviewPayload {
    pub definition: UpstreamDef,
}

/// Response for previewing a redacted upstream config draft.
#[derive(Debug, Clone, Serialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub(crate) struct RedactUpstreamPreviewResponse {
    pub redacted_definition: UpstreamDef,
}
