//! 上游服务与工具覆写接口响应 DTO

use serde::Serialize;
#[cfg(test)]
use ts_rs::TS;

use crate::{
    config::{
        AgentVisibilityRules, OverrideScopeType, ShareScope, SleepPolicy, ToolOverrideRecord,
        TransportKind, UpstreamDef,
    },
    managed::{ServiceLifecycleSnapshot, ServiceLogEntry},
    naming::ToolAnnotationsView,
    store::UsageGroupRow,
    tool_overrides::{OverrideSource, ResolvedToolOverride},
    upstream::{InstanceInfoDto, UpstreamRuntimeStatus},
};

use super::{CallRecordDto, UpstreamHealth, UpstreamStatus};

/// 上游服务列表摘要条目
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
    pub transport: TransportKind,
    pub share: ShareScope,
    pub enabled: bool,
    pub managed: bool,
    pub sleep_policy: SleepPolicy,
    #[cfg_attr(test, ts(type = "number"))]
    pub idle_sleep_sec: u64,
    pub status: UpstreamStatus,
    pub health: UpstreamHealth,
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
    pub definition: UpstreamDef,
}

/// 上游列表接口响应
#[derive(Debug, Clone, Serialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub(crate) struct UpstreamsListResponse {
    pub global_revision: String,
    pub items: Vec<UpstreamSummary>,
}

/// 上游详情单工具条目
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
}

/// 上游使用位置与近七天调用分布
#[derive(Debug, Clone, Serialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub(crate) struct UpstreamWhereUsed {
    pub scope: String,
    pub configured_projects: Vec<String>,
    pub visible_agents: Vec<String>,
    pub actual_calls_7d: Vec<UsageGroupRow>,
}

/// 单个上游详情接口响应
#[derive(Debug, Clone, Serialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub(crate) struct UpstreamDetail {
    pub service_id: String,
    pub scope: String,
    pub name: String,
    pub icon: Option<String>,
    pub revision: String,
    pub status: UpstreamStatus,
    pub health: UpstreamHealth,
    pub lifecycle: ServiceLifecycleSnapshot,
    pub estimated_tokens: usize,
    pub original_estimated_tokens: usize,
    pub failure: Option<UpstreamRuntimeStatus>,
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

/// 创建或更新上游响应
#[derive(Debug, Clone, Serialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub(crate) struct SaveUpstreamResponse {
    pub ok: bool,
    pub revision: String,
    pub auto_probing: bool,
}

/// 删除上游响应
#[derive(Debug, Clone, Serialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub(crate) struct DeleteUpstreamResponse {
    pub ok: bool,
    pub revision: String,
}

/// 上游运行日志查询响应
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

/// 清空上游运行日志响应
#[derive(Debug, Clone, Serialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub(crate) struct ClearUpstreamLogsResponse {
    pub ok: bool,
    pub scope: String,
    pub name: String,
}

/// 上游生命周期启停休眠操作响应
#[derive(Debug, Clone, Serialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub(crate) struct UpstreamLifecycleActionResponse {
    pub ok: bool,
    pub scope: String,
    pub name: String,
    pub status: UpstreamStatus,
    pub health: UpstreamHealth,
    pub lifecycle: ServiceLifecycleSnapshot,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub was_running: Option<bool>,
}

/// 一键休眠全部上游响应
#[derive(Debug, Clone, Serialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub(crate) struct SleepAllUpstreamsResponse {
    pub ok: bool,
    pub slept_count: usize,
}

/// 管理端单工具试运行响应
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

/// 运行中上游实例列表响应
#[derive(Debug, Clone, Serialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub(crate) struct InstancesListResponse {
    pub items: Vec<InstanceInfoDto>,
}

/// 单工具覆写解析上下文视图
#[derive(Debug, Clone, Serialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub(crate) struct ToolOverrideContextView {
    pub client_id: Option<String>,
}

/// 单工具覆写对应的上游原始定义视图
#[derive(Debug, Clone, Serialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub(crate) struct ToolOverrideUpstreamView {
    pub exposed_name: String,
    pub description: Option<String>,
    pub estimated_tokens: usize,
}

/// 单工具作用域覆写分组视图
#[derive(Debug, Clone, Serialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub(crate) struct ToolOverrideScopesView {
    pub default: Option<ToolOverrideRecord>,
    pub clients: Vec<ToolOverrideRecord>,
}

/// 单工具覆写详情接口响应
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

/// 保存单条工具覆写响应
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

/// 删除或清理工具覆写响应
#[derive(Debug, Clone, Serialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub(crate) struct RemovedOverridesResponse {
    pub ok: bool,
    pub removed: usize,
    pub revision: String,
}

/// 工具覆写实时预览响应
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

/// 服务级工具覆写列表条目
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

/// 服务下全部工具覆写列表响应
#[derive(Debug, Clone, Serialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub(crate) struct ServiceOverridesListResponse {
    pub revision: String,
    pub service_id: String,
    pub orphaned_count: usize,
    pub items: Vec<ServiceOverrideItem>,
}

/// 一键休眠全部上游请求体
#[derive(Default, serde::Deserialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub(crate) struct SleepAllPayload {
    #[cfg_attr(test, ts(optional = nullable))]
    pub include_always_on: Option<bool>,
}

/// 停止指定运行实例请求体
#[derive(serde::Deserialize)]
#[cfg_attr(test, derive(TS))]
pub(crate) struct StopInstancePayload {
    pub key: String,
}

/// 上游配置草稿脱敏预览请求体
#[derive(Debug, Clone, serde::Deserialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub(crate) struct RedactUpstreamPreviewPayload {
    pub definition: UpstreamDef,
}

/// 上游配置草稿脱敏预览响应
#[derive(Debug, Clone, Serialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub(crate) struct RedactUpstreamPreviewResponse {
    pub redacted_definition: UpstreamDef,
}
