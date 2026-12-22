//! Skill client overrides, cross-client scans, adoption, drift resolution, and unmanaged preview DTOs.

use serde::{Deserialize, Serialize};
#[cfg(test)]
use ts_rs::TS;

use super::{
    skills::{
        SkillClientDto, SkillFileDiffDto, SkillFileNodeDto, SkillScopeConflictDto,
        SkillSecurityWarningDto, SkillSummaryDto,
    },
    skills_v030::{
        ProjectGitExcludeReportDto, SkillShadowDiagnosticDto, UniversalDirectorySummaryDto,
    },
};

/// Response for `GET /api/v1/skills/clients`.
#[derive(Debug, Clone, Serialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub(in crate::api) struct SkillClientsResponse {
    pub targets: Vec<SkillClientDto>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional = nullable))]
    pub universal_summary: Option<UniversalDirectorySummaryDto>,
}

/// Request payload for `PUT /api/v1/skills/clients/override`.
#[derive(Debug, Clone, Deserialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub(in crate::api) struct UpsertSkillClientOverridePayload {
    #[serde(default)]
    #[cfg_attr(test, ts(optional = nullable))]
    pub id: Option<String>,
    #[serde(default)]
    #[cfg_attr(test, ts(optional = nullable))]
    pub display_name: Option<String>,
    #[serde(default)]
    #[cfg_attr(test, ts(optional = nullable))]
    pub global_dir: Option<String>,
    #[serde(default)]
    #[cfg_attr(test, ts(optional = nullable))]
    pub project_rel_dir: Option<String>,
    #[serde(default)]
    #[cfg_attr(test, ts(optional = nullable))]
    pub reads_shared: Option<bool>,
    #[serde(default)]
    pub reset_to_default: bool,
}

/// Scanned installed entry inside a shared, client, or project root.
#[derive(Debug, Clone, Serialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub(in crate::api) struct ScannedInstalledEntryDto {
    pub dir_name: String,
    pub display_name: String,
    pub description: String,
    pub target_kind: String,
    pub target_id: String,
    pub target_client_id: String,
    pub target_name: String,
    pub icon_id: String,
    pub path: String,
    pub is_link: bool,
    #[serde(default)]
    #[cfg_attr(test, ts(as = "Option<bool>", optional))]
    pub is_dangling_link: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional = nullable))]
    pub link_target: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional = nullable))]
    pub canonical_path: Option<String>,
    pub content_hash: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional = nullable))]
    pub semantic_hash: Option<String>,
    pub file_count: usize,
    #[cfg_attr(test, ts(type = "number"))]
    pub total_bytes: u64,
    #[cfg_attr(test, ts(type = "number"))]
    pub mtime_secs: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional = nullable))]
    pub updated_at: Option<String>,
    pub is_managed: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional = nullable))]
    pub install_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional = nullable))]
    pub install_mode: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional = nullable))]
    pub library_skill_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional = nullable))]
    pub library_skill_note: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional = nullable))]
    pub library_matches_content: Option<bool>,
    pub status: String,
    pub has_library_conflict: bool,
    pub git_excluded: bool,
    #[serde(default)]
    #[cfg_attr(test, ts(as = "Option<bool>", optional))]
    pub git_tracked: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional = nullable))]
    pub scope_conflict: Option<SkillScopeConflictDto>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional = nullable))]
    pub shadow_warning: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional = nullable))]
    pub project_origin: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    #[cfg_attr(test, ts(as = "Option<Vec<SkillShadowDiagnosticDto>>", optional))]
    pub shadow_diagnostics: Vec<SkillShadowDiagnosticDto>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional = nullable))]
    pub git_exclude_report: Option<ProjectGitExcludeReportDto>,
    pub warnings: Vec<SkillSecurityWarningDto>,
}

/// Per-client directory snapshot for the installed skills cross-client explorer.
#[derive(Debug, Clone, Serialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub(in crate::api) struct ClientInstalledViewDto {
    pub target_id: String,
    pub target_kind: String,
    pub display_name: String,
    pub icon_id: String,
    pub root_dir: String,
    pub entries: Vec<ScannedInstalledEntryDto>,
    #[serde(default)]
    #[cfg_attr(test, ts(as = "Option<usize>", optional))]
    pub description_char_total: usize,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional = nullable))]
    pub description_budget_soft_limit: Option<usize>,
    #[serde(default)]
    #[cfg_attr(test, ts(as = "Option<bool>", optional))]
    pub description_budget_exceeded: bool,
    #[serde(default)]
    #[cfg_attr(test, ts(as = "Option<bool>", optional))]
    pub is_dir_link: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional = nullable))]
    pub aliased_to_target_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional = nullable))]
    pub dir_link_status: Option<String>,
}

/// Response for `GET /api/v1/skills/installed`.
#[derive(Debug, Clone, Serialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub(in crate::api) struct InstalledClientsOverviewResponse {
    pub clients: Vec<ClientInstalledViewDto>,
}

/// Response for `GET /api/v1/projects/{id}/skills`.
#[derive(Debug, Clone, Serialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub(in crate::api) struct ProjectSkillsResponse {
    pub project_id: String,
    pub project_name: String,
    pub project_root: String,
    pub primary_skills_dir: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional = nullable))]
    pub junction_redirection: Option<String>,
    pub entries: Vec<ScannedInstalledEntryDto>,
}

/// Deduplicated variant cluster for conflict-aware full-machine scan.
#[derive(Debug, Clone, Serialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub(in crate::api) struct ScanConflictVariantDto {
    pub content_hash: String,
    pub sample_path: String,
    pub display_name: String,
    pub description: String,
    pub occurrences: Vec<ScannedInstalledEntryDto>,
    pub diffs_from_baseline: Vec<SkillFileDiffDto>,
    pub warnings: Vec<SkillSecurityWarningDto>,
}

/// Deduplicated group of discovered skills sharing a `dir_name`.
#[derive(Debug, Clone, Serialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub(in crate::api) struct ScannedSkillGroupDto {
    pub dir_name: String,
    pub has_conflict: bool,
    pub existing_library_skill_ids: Vec<String>,
    pub variants: Vec<ScanConflictVariantDto>,
}

/// Response for `POST /api/v1/skills/scan`.
#[derive(Debug, Clone, Serialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub(in crate::api) struct ScanSkillsResponse {
    pub groups: Vec<ScannedSkillGroupDto>,
}

/// Variant item choice inside `AdoptGroupActionDto` when keeping versions separate.
#[derive(Debug, Clone, Deserialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub(in crate::api) struct AdoptSeparateItemDto {
    pub path: String,
    #[serde(default)]
    #[cfg_attr(test, ts(optional = nullable))]
    pub variant_note: Option<String>,
    #[serde(default, alias = "replaceSourceWithLink")]
    pub replace_original_with_link: bool,
}

/// Per-group resolution action inside `AdoptSkillsPayload`.
#[derive(Debug, Clone, Deserialize)]
#[cfg_attr(test, derive(TS))]
#[serde(tag = "strategy", rename_all = "snake_case")]
pub(in crate::api) enum AdoptGroupActionDto {
    PickSource {
        #[serde(rename = "dirName")]
        dir_name: String,
        #[serde(rename = "chosenPath")]
        chosen_path: String,
        #[serde(default, rename = "variantNote")]
        #[cfg_attr(test, ts(optional = nullable))]
        variant_note: Option<String>,
        #[serde(default, rename = "syncOthers")]
        sync_others: bool,
        #[serde(
            default,
            rename = "replaceOriginalWithLink",
            alias = "replaceSourceWithLink"
        )]
        replace_original_with_link: bool,
    },
    KeepSeparate {
        #[serde(rename = "dirName")]
        dir_name: String,
        items: Vec<AdoptSeparateItemDto>,
    },
    Skip,
}

/// Request payload for `POST /api/v1/skills/adopt`.
#[derive(Debug, Clone, Deserialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub(in crate::api) struct AdoptSkillsPayload {
    pub actions: Vec<AdoptGroupActionDto>,
}

/// Response for `POST /api/v1/skills/adopt`.
#[derive(Debug, Clone, Serialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub(in crate::api) struct AdoptSkillsResponse {
    pub adopted: Vec<SkillSummaryDto>,
}

/// Request payload for `POST /api/v1/skills/drift/compare`.
#[derive(Debug, Clone, Deserialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub(in crate::api) struct CompareSkillDriftPayload {
    pub target_path: String,
    pub library_skill_id: String,
}

/// Response for `POST /api/v1/skills/drift/compare`.
#[derive(Debug, Clone, Serialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub(in crate::api) struct SkillDriftDiffResponse {
    pub library_skill_id: String,
    pub target_path: String,
    pub library_hash: String,
    pub target_hash: String,
    pub diffs: Vec<SkillFileDiffDto>,
}

/// Drift resolution mode between library and target folder.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "snake_case")]
pub(in crate::api) enum DriftResolutionDto {
    LibraryWins,
    TargetWinsWriteback,
    KeepSeparate,
}

/// Request payload for `POST /api/v1/skills/drift/resolve`.
#[derive(Debug, Clone, Deserialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub(in crate::api) struct ResolveSkillDriftPayload {
    pub target_path: String,
    pub library_skill_id: String,
    pub resolution: DriftResolutionDto,
    #[serde(default)]
    #[cfg_attr(test, ts(optional = nullable))]
    pub variant_note: Option<String>,
}

/// Response for `POST /api/v1/skills/drift/resolve`.
#[derive(Debug, Clone, Serialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub(in crate::api) struct ResolveSkillDriftResponse {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional = nullable))]
    pub skill: Option<SkillSummaryDto>,
}

/// Response for `GET /api/v1/skills/unmanaged/files`.
#[derive(Debug, Clone, Serialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub(in crate::api) struct UnmanagedFilesResponse {
    pub dir: String,
    pub files: Vec<SkillFileNodeDto>,
    #[serde(default)]
    #[cfg_attr(test, ts(as = "Option<u64>", optional))]
    pub total_size_bytes: u64,
}

/// Request payload for `POST /api/v1/skills/unmanaged/remove`.
#[derive(Debug, Clone, Deserialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub(in crate::api) struct RemoveUnmanagedSkillPayload {
    pub dir: String,
}

/// Request payload for `POST /api/v1/skills/migrate-to-shared`.
#[derive(Debug, Clone, Deserialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub(in crate::api) struct MigrateSkillToSharedPayload {
    pub source_target_id: String,
    pub dir_path: String,
    #[serde(default)]
    #[cfg_attr(test, ts(optional = nullable))]
    pub cleanup_only: Option<bool>,
    #[serde(default)]
    #[cfg_attr(test, ts(optional = nullable))]
    pub skill_id: Option<String>,
    pub remove_source: bool,
    #[serde(default)]
    pub force_overwrite: bool,
}

/// Outcome of migrating a client skill folder to the shared universal directory.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "snake_case")]
pub(in crate::api) enum MigrateToSharedOutcome {
    Migrated,
    Conflict,
}

/// Response for `POST /api/v1/skills/migrate-to-shared`.
#[derive(Debug, Clone, Serialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub(in crate::api) struct MigrateSkillToSharedResponse {
    pub outcome: MigrateToSharedOutcome,
    pub shared_path: String,
    pub removed_source: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional = nullable))]
    pub conflict_same_content: Option<bool>,
    #[serde(default)]
    #[cfg_attr(test, ts(as = "Option<Vec<String>>", optional))]
    pub shadowing_clients: Vec<String>,
}

/// Response for `GET /api/v1/skills/versions/stats`.
#[derive(Debug, Clone, Serialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub(in crate::api) struct SkillVersionStatsResponse {
    #[cfg_attr(test, ts(type = "number"))]
    pub total_versions: u64,
    #[cfg_attr(test, ts(type = "number"))]
    pub skill_count: u64,
    #[cfg_attr(test, ts(type = "number"))]
    pub total_bytes: u64,
    #[cfg_attr(test, ts(type = "number"))]
    pub blobs_bytes: u64,
    #[cfg_attr(test, ts(type = "number"))]
    pub db_bytes: u64,
}

/// Response for `DELETE /api/v1/skills/versions`.
#[derive(Debug, Clone, Serialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub(in crate::api) struct ClearSkillVersionsResponse {
    pub ok: bool,
    #[cfg_attr(test, ts(type = "number"))]
    pub deleted_versions: u64,
    #[cfg_attr(test, ts(type = "number"))]
    pub removed_blobs: u64,
    #[cfg_attr(test, ts(type = "number"))]
    pub freed_bytes: u64,
}
