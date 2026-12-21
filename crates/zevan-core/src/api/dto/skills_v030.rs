//! Unified skill catalog, incremental scan stream, selection plan, planned adoption, and multi-target install DTOs.

use serde::{Deserialize, Serialize};
#[cfg(test)]
use ts_rs::TS;

use crate::config::SkillInstallMode;

use super::{
    skills::{
        CommitSkillSelectionDto, SkillFileDiffDto, SkillInstallConflictDto, SkillInstallDto,
        SkillSecurityWarningDto, SkillSummaryDto,
    },
    skills_ops::{ScannedInstalledEntryDto, ScannedSkillGroupDto},
};

/// Client descriptor grouped under the universal skills directory summary.
#[derive(Debug, Clone, Serialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub(in crate::api) struct UniversalClientEntryDto {
    pub id: String,
    pub display_name: String,
    pub icon_id: String,
    pub detected: bool,
    pub is_custom: bool,
    pub has_path_override: bool,
    pub global_dir: String,
    pub status: String,
}

/// Summary of the shared universal directory and per-client read classification.
#[derive(Debug, Clone, Serialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub(in crate::api) struct UniversalDirectorySummaryDto {
    pub shared_dir: String,
    pub default_shared_dir: String,
    pub has_path_override: bool,
    pub directory_exists: bool,
    pub confirmed_readers: Vec<UniversalClientEntryDto>,
    pub dedicated_clients: Vec<UniversalClientEntryDto>,
    pub unknown_clients: Vec<UniversalClientEntryDto>,
}

/// Structured shadowing and load-order precedence diagnostic for one skill location.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub(in crate::api) struct SkillShadowDiagnosticDto {
    pub kind: String,
    pub affected_client_id: String,
    pub affected_client_name: String,
    pub current_path: String,
    pub competing_path: String,
    pub competing_scope: String,
    pub precedence_certainty: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional = nullable))]
    pub preferred_side: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional = nullable))]
    pub scope_precedence: Option<String>,
}

/// Explicit local `.git/info/exclude` protection report for a project skill path.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub(in crate::api) struct ProjectGitExcludeReportDto {
    pub state: String,
    pub show_local_only_hint: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional = nullable))]
    pub exclude_file_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional = nullable))]
    pub exclude_pattern: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional = nullable))]
    pub failure_reason: Option<String>,
}

/// Client or target badge attributed to an aggregated skill row or overwrite preview.
#[derive(Debug, Clone, Serialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub(in crate::api) struct SkillClientAttributionDto {
    pub target_kind: String,
    pub target_id: String,
    pub target_client_id: String,
    pub display_name: String,
    pub icon_id: String,
    pub is_indirect_shared: bool,
}

/// Traceable on-disk location for one discovered skill occurrence.
#[derive(Debug, Clone, Serialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub(in crate::api) struct DiscoveredSkillLocationDto {
    pub entry: ScannedInstalledEntryDto,
    pub physical_path: String,
    pub is_shared_physical_alias: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional = nullable))]
    pub project_origin: Option<String>,
    pub shadow_diagnostics: Vec<SkillShadowDiagnosticDto>,
}

/// Content-grouped variant within an aggregated same-name skill row.
#[derive(Debug, Clone, Serialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub(in crate::api) struct AggregatedSkillVariantDto {
    pub semantic_hash: String,
    pub raw_content_hashes: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional = nullable))]
    pub sample_path: Option<String>,
    pub display_name: String,
    pub description: String,
    pub library_skill_ids: Vec<String>,
    pub physical_location_count: usize,
    pub locations: Vec<DiscoveredSkillLocationDto>,
    pub diffs_from_baseline: Vec<SkillFileDiffDto>,
    pub metadata_only_diffs: Vec<SkillFileDiffDto>,
    pub warnings: Vec<SkillSecurityWarningDto>,
}

/// Single aggregated row merging library skills and local occurrences sharing a `dir_name`.
#[derive(Debug, Clone, Serialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub(in crate::api) struct AggregatedSkillRowDto {
    pub dir_name: String,
    pub display_name: String,
    pub description: String,
    pub management_state: String,
    pub library_skill_ids: Vec<String>,
    pub has_content_conflict: bool,
    pub has_source_metadata_only_diff: bool,
    pub physical_location_count: usize,
    pub total_occurrence_count: usize,
    pub client_badges: Vec<SkillClientAttributionDto>,
    pub variants: Vec<AggregatedSkillVariantDto>,
}

/// Stable descriptor of one root directory scanned during incremental discovery.
#[derive(Debug, Clone, Serialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub(in crate::api) struct DiscoverySourceDescriptorDto {
    pub source_key: String,
    pub target_kind: String,
    pub target_id: String,
    pub target_client_id: String,
    pub display_name: String,
    pub icon_id: String,
    pub root_dir: String,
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

/// Source-level error recorded when a scan root cannot be read.
#[derive(Debug, Clone, Serialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub(in crate::api) struct SourceScanFailureDto {
    pub source: DiscoverySourceDescriptorDto,
    pub error_code: String,
    pub error_message: String,
}

/// Response for `GET /api/v1/skills/catalog`.
#[derive(Debug, Clone, Serialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub(in crate::api) struct UnifiedSkillCatalogResponse {
    pub rows: Vec<AggregatedSkillRowDto>,
    pub universal_summary: UniversalDirectorySummaryDto,
    pub failed_sources: Vec<SourceScanFailureDto>,
}

/// Streamed SSE event emitted by `GET /api/v1/skills/scan/stream`.
#[derive(Debug, Clone, Serialize)]
#[cfg_attr(test, derive(TS))]
#[serde(tag = "type", rename_all = "snake_case")]
pub(in crate::api) enum SkillDiscoveryEventDto {
    #[serde(rename_all = "camelCase")]
    ScanStarted {
        scan_id: String,
        #[cfg_attr(test, ts(type = "number"))]
        generation: u64,
        total_sources: usize,
    },
    #[serde(rename_all = "camelCase")]
    SourceStarted {
        scan_id: String,
        #[cfg_attr(test, ts(type = "number"))]
        generation: u64,
        source_index: usize,
        total_sources: usize,
        source: DiscoverySourceDescriptorDto,
    },
    #[serde(rename_all = "camelCase")]
    SourceBatch {
        scan_id: String,
        #[cfg_attr(test, ts(type = "number"))]
        generation: u64,
        source: DiscoverySourceDescriptorDto,
        entries: Vec<ScannedInstalledEntryDto>,
    },
    #[serde(rename_all = "camelCase")]
    SourceFailed {
        scan_id: String,
        #[cfg_attr(test, ts(type = "number"))]
        generation: u64,
        failure: SourceScanFailureDto,
    },
    #[serde(rename_all = "camelCase")]
    ScanCancelled {
        scan_id: String,
        #[cfg_attr(test, ts(type = "number"))]
        generation: u64,
        completed_sources: usize,
        total_sources: usize,
    },
    #[serde(rename_all = "camelCase")]
    ScanCompleted {
        scan_id: String,
        #[cfg_attr(test, ts(type = "number"))]
        generation: u64,
        completed_sources: usize,
        failed_sources: usize,
    },
    #[serde(rename_all = "camelCase")]
    ScanFailed {
        scan_id: String,
        #[cfg_attr(test, ts(type = "number"))]
        generation: u64,
        error_code: String,
        error_message: String,
    },
}

impl SkillDiscoveryEventDto {
    /// Returns the SSE event name matching the serde `type` tag.
    pub(in crate::api) const fn event_name(&self) -> &'static str {
        match self {
            Self::ScanStarted { .. } => "scan_started",
            Self::SourceStarted { .. } => "source_started",
            Self::SourceBatch { .. } => "source_batch",
            Self::SourceFailed { .. } => "source_failed",
            Self::ScanCancelled { .. } => "scan_cancelled",
            Self::ScanCompleted { .. } => "scan_completed",
            Self::ScanFailed { .. } => "scan_failed",
        }
    }
}

/// Optional target selector payload for `POST /api/v1/skills/scan/cancel`.
#[derive(Debug, Clone, Default, Deserialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub(in crate::api) struct ScanCancelPayload {
    #[serde(default)]
    #[cfg_attr(test, ts(optional = nullable))]
    pub scan_id: Option<String>,
    #[serde(default)]
    #[cfg_attr(test, ts(optional = nullable, type = "number | null"))]
    pub generation: Option<u64>,
}

/// Response for `POST /api/v1/skills/scan/cancel`.
#[derive(Debug, Clone, Serialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub(in crate::api) struct ScanCancelResponse {
    pub ok: bool,
    pub cancelled: bool,
}

/// Request payload for `POST /api/v1/skills/scan/retry-source`.
#[derive(Debug, Clone, Deserialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub(in crate::api) struct RetryDiscoverySourcePayload {
    pub source_key: String,
}

/// Response for `POST /api/v1/skills/scan/retry-source`.
#[derive(Debug, Clone, Serialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub(in crate::api) struct RetryDiscoverySourceResponse {
    pub status: String,
    pub source: DiscoverySourceDescriptorDto,
    pub entries: Vec<ScannedInstalledEntryDto>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional = nullable))]
    pub failure: Option<SourceScanFailureDto>,
}

/// Request payload for `POST /api/v1/skills/scan/selection-plan`.
#[derive(Debug, Clone, Deserialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub(in crate::api) struct SelectionConflictPlanPayload {
    pub selected_dir_names: Vec<String>,
}

/// Selected skill that passed semantic comparison with zero unresolved conflicts.
#[derive(Debug, Clone, Serialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub(in crate::api) struct ReadyAdoptItemDto {
    pub dir_name: String,
    pub sample_path: String,
    pub content_hash: String,
    pub semantic_hash: String,
    pub occurrences: Vec<ScannedInstalledEntryDto>,
    pub metadata_only_diffs: Vec<SkillFileDiffDto>,
}

/// Selected skill whose comparison could not finish and therefore cannot be treated as conflict-free.
#[derive(Debug, Clone, Serialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub(in crate::api) struct IncompleteComparisonItemDto {
    pub dir_name: String,
    pub reason: String,
    pub paths: Vec<String>,
}

/// Response for `POST /api/v1/skills/scan/selection-plan`.
#[derive(Debug, Clone, Serialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub(in crate::api) struct SelectionConflictPlanResponse {
    pub ready_without_conflict: Vec<ReadyAdoptItemDto>,
    pub unresolved_conflicts: Vec<ScannedSkillGroupDto>,
    pub incomplete_comparisons: Vec<IncompleteComparisonItemDto>,
    pub can_confirm_directly: bool,
}

/// Request payload for `POST /api/v1/skills/compare-dirs`.
#[derive(Debug, Clone, Deserialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub(in crate::api) struct CompareSkillDirsPayload {
    pub left_path: String,
    pub right_path: String,
}

/// Response for `POST /api/v1/skills/compare-dirs`.
#[derive(Debug, Clone, Serialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub(in crate::api) struct SkillSemanticCompareResponse {
    pub left_path: String,
    pub right_path: String,
    pub left_raw_hash: String,
    pub right_raw_hash: String,
    pub left_semantic_hash: String,
    pub right_semantic_hash: String,
    pub content_diffs: Vec<SkillFileDiffDto>,
    pub metadata_only_diffs: Vec<SkillFileDiffDto>,
    pub is_semantically_equivalent: bool,
    pub has_folded_metadata_diffs: bool,
}

/// Explicit opt-in sync target inside `AdoptActionPlanDto::ImportSelected`.
#[derive(Debug, Clone, Deserialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub(in crate::api) struct AdoptSyncTargetSpecDto {
    pub target_kind: String,
    pub target_id: String,
    #[serde(default)]
    #[cfg_attr(test, ts(optional = nullable))]
    pub mode: Option<SkillInstallMode>,
}

/// Single variant item inside `AdoptActionPlanDto::KeepVersions`.
#[derive(Debug, Clone, Deserialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub(in crate::api) struct AdoptKeepVersionItemDto {
    pub path: String,
    #[serde(default)]
    #[cfg_attr(test, ts(optional = nullable))]
    pub variant_note: Option<String>,
    #[serde(default)]
    pub replace_original_with_link: bool,
}

/// Per-group planned adoption action supporting explicit sync target opt-in.
#[derive(Debug, Clone, Deserialize)]
#[cfg_attr(test, derive(TS))]
#[serde(tag = "strategy", rename_all = "snake_case")]
pub(in crate::api) enum AdoptActionPlanDto {
    ImportSelected {
        #[serde(rename = "dirName")]
        dir_name: String,
        #[serde(rename = "chosenPath")]
        chosen_path: String,
        #[serde(default, rename = "variantNote")]
        #[cfg_attr(test, ts(optional = nullable))]
        variant_note: Option<String>,
        #[serde(default, rename = "syncTargets")]
        sync_targets: Vec<AdoptSyncTargetSpecDto>,
        #[serde(default, rename = "replaceOriginalWithLink")]
        replace_original_with_link: bool,
    },
    KeepVersions {
        #[serde(rename = "dirName")]
        dir_name: String,
        items: Vec<AdoptKeepVersionItemDto>,
    },
    Skip,
}

/// Request payload for `POST /api/v1/skills/adopt/preview` and `POST /api/v1/skills/adopt/planned`.
#[derive(Debug, Clone, Deserialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub(in crate::api) struct AdoptPlanPayload {
    pub actions: Vec<AdoptActionPlanDto>,
}

/// Pre-write overwrite impact entry inside `AdoptPlanPreviewResponse`.
#[derive(Debug, Clone, Serialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub(in crate::api) struct AdoptOverwritePreviewItemDto {
    pub dir_name: String,
    pub target_kind: String,
    pub target_id: String,
    pub target_name: String,
    pub target_path: String,
    pub affected_clients: Vec<SkillClientAttributionDto>,
    pub will_overwrite_existing: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional = nullable))]
    pub current_content_hash: Option<String>,
    pub content_diffs: Vec<SkillFileDiffDto>,
}

/// Protected or ignored target entry inside `AdoptPlanPreviewResponse`.
#[derive(Debug, Clone, Serialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub(in crate::api) struct AdoptSkippedTargetPreviewDto {
    pub target_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional = nullable))]
    pub target_path: Option<String>,
    pub reason: String,
}

/// Response for `POST /api/v1/skills/adopt/preview`.
#[derive(Debug, Clone, Serialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub(in crate::api) struct AdoptPlanPreviewResponse {
    pub library_copy_count: usize,
    pub original_dirs_untouched: bool,
    pub overwrite_targets: Vec<AdoptOverwritePreviewItemDto>,
    pub skipped_targets: Vec<AdoptSkippedTargetPreviewDto>,
}

/// Request payload for `POST /api/v1/skills/inspect/git/recognize`.
#[derive(Debug, Clone, Deserialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub(in crate::api) struct RecognizeGitSourcePayload {
    pub source: String,
}

/// Response for `POST /api/v1/skills/inspect/git/recognize`.
#[derive(Debug, Clone, Serialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub(in crate::api) struct RecognizeGitSourceResponse {
    pub valid: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional = nullable))]
    pub kind: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional = nullable))]
    pub repo_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional = nullable))]
    pub canonical_ref: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional = nullable))]
    pub owner: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional = nullable))]
    pub repo: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional = nullable))]
    pub branch_hint: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional = nullable))]
    pub subpath_hint: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional = nullable))]
    pub error_code: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional = nullable))]
    pub error_message: Option<String>,
    pub examples: Vec<String>,
}

/// Target specification for multi-target direct installation.
#[derive(Debug, Clone, Deserialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub(in crate::api) struct DirectInstallTargetSpecDto {
    pub target_kind: String,
    pub target_id: String,
    #[serde(default)]
    #[cfg_attr(test, ts(optional = nullable))]
    pub target_client_id: Option<String>,
    #[serde(default)]
    #[cfg_attr(test, ts(optional = nullable))]
    pub mode: Option<SkillInstallMode>,
    #[serde(default)]
    pub force_overwrite: bool,
}

/// Individual per-target result inside `MultiTargetInstallResponse`.
#[derive(Debug, Clone, Serialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub(in crate::api) struct PerTargetInstallResultDto {
    pub target_kind: String,
    pub target_id: String,
    pub target_client_id: String,
    pub target_name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional = nullable))]
    pub target_path: Option<String>,
    pub status: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional = nullable))]
    pub install: Option<SkillInstallDto>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional = nullable))]
    pub fallback_reason: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional = nullable))]
    pub conflict: Option<SkillInstallConflictDto>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional = nullable))]
    pub git_exclude_report: Option<ProjectGitExcludeReportDto>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional = nullable))]
    pub error_code: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional = nullable))]
    pub error_message: Option<String>,
}

/// Response for `POST /api/v1/skills/{id}/install-targets` and `POST /api/v1/skills/adopt-and-install`.
#[derive(Debug, Clone, Serialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub(in crate::api) struct MultiTargetInstallResponse {
    pub skill_id: String,
    pub created_library_copy: bool,
    pub results: Vec<PerTargetInstallResultDto>,
    pub succeeded_count: usize,
    pub conflict_count: usize,
    pub failed_count: usize,
}

/// Request payload for `POST /api/v1/skills/{id}/install-targets`.
#[derive(Debug, Clone, Deserialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub(in crate::api) struct InstallSkillTargetsPayload {
    pub targets: Vec<DirectInstallTargetSpecDto>,
}

/// Request payload for `POST /api/v1/skills/import/commit-and-install`.
#[derive(Debug, Clone, Deserialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub(in crate::api) struct CommitAndInstallPayload {
    pub staging_id: String,
    pub selections: Vec<CommitSkillSelectionDto>,
    #[serde(default)]
    pub targets: Vec<DirectInstallTargetSpecDto>,
}

/// Response for `POST /api/v1/skills/import/commit-and-install`.
#[derive(Debug, Clone, Serialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub(in crate::api) struct CommitAndInstallResponse {
    pub skills: Vec<SkillSummaryDto>,
    pub install_outcomes: Vec<MultiTargetInstallResponse>,
}

/// Request payload for `POST /api/v1/skills/adopt-and-install`.
#[derive(Debug, Clone, Deserialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub(in crate::api) struct AdoptAndInstallPayload {
    pub source_path: String,
    #[serde(default)]
    #[cfg_attr(test, ts(optional = nullable))]
    pub variant_note: Option<String>,
    pub targets: Vec<DirectInstallTargetSpecDto>,
}

/// Request payload for `POST /api/v1/skills/git-exclude/preview`.
#[derive(Debug, Clone, Deserialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub(in crate::api) struct PreviewProjectGitExcludePayload {
    pub project_id: String,
    #[serde(default)]
    #[cfg_attr(test, ts(optional = nullable))]
    pub target_client_id: Option<String>,
    pub dir_name: String,
}
