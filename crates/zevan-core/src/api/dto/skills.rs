//! Skill library, client install, scan/adopt, and file workbench API DTOs.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
#[cfg(test)]
use ts_rs::TS;

use crate::config::SkillInstallMode;

use super::skills_v030::ProjectGitExcludeReportDto;

/// Security check warning produced during static pre-import inspection.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub(in crate::api) struct SkillSecurityWarningDto {
    pub severity: String,
    pub category: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional = nullable))]
    pub code: Option<String>,
    pub file_path: String,
    pub line: usize,
    pub message: String,
    pub excerpt: String,
}

/// Scope precedence conflict details when the same skill slug is active globally and in a project.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub(in crate::api) struct SkillScopeConflictDto {
    pub scope_precedence: String,
    pub conflicting_scope: String,
}

/// Tag record attached to library skills.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub(in crate::api) struct SkillTagDto {
    pub id: String,
    pub name: String,
    #[cfg_attr(test, ts(type = "number"))]
    pub created_at: i64,
}

/// Tag summary including how many library skills carry it.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub(in crate::api) struct SkillTagWithCountDto {
    pub id: String,
    pub name: String,
    #[cfg_attr(test, ts(type = "number"))]
    pub created_at: i64,
    pub skill_count: usize,
}

/// Client or shared directory skill target configuration and detection status.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub(in crate::api) struct SkillClientDto {
    pub id: String,
    pub target_kind: String,
    pub display_name: String,
    pub icon_id: String,
    pub is_custom: bool,
    pub reads_shared: bool,
    #[serde(default)]
    #[cfg_attr(test, ts(as = "Option<bool>", optional))]
    pub reads_global_universal: bool,
    #[serde(default)]
    #[cfg_attr(test, ts(as = "Option<bool>", optional))]
    pub reads_project_universal: bool,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    #[cfg_attr(test, ts(as = "Option<String>", optional))]
    pub universal_read_status: String,
    #[serde(default)]
    #[cfg_attr(test, ts(as = "Option<bool>", optional))]
    pub junction_compatible: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional = nullable))]
    pub scope_precedence: Option<String>,
    pub detected: bool,
    pub global_dir: String,
    pub default_global_dir: String,
    pub project_rel_dir: String,
    pub has_path_override: bool,
}

/// Resolved live installation status of a skill in a client, shared, or project directory.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub(in crate::api) struct SkillInstallDto {
    pub id: String,
    pub skill_id: String,
    pub target_kind: String,
    pub target_id: String,
    pub target_client_id: String,
    pub target_name: String,
    pub icon_id: String,
    pub target_path: String,
    pub mode: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional = nullable))]
    pub fallback_reason: Option<String>,
    pub health: String,
    pub reads_shared: bool,
    pub git_excluded: bool,
    #[serde(default)]
    #[cfg_attr(test, ts(as = "Option<bool>", optional))]
    pub git_tracked: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional = nullable))]
    pub git_exclude_report: Option<ProjectGitExcludeReportDto>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional = nullable))]
    pub scope_conflict: Option<SkillScopeConflictDto>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional = nullable))]
    pub shadow_warning: Option<String>,
    pub content_hash: String,
    #[cfg_attr(test, ts(type = "number"))]
    pub installed_at: i64,
}

/// Central library skill summary.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub(in crate::api) struct SkillSummaryDto {
    pub id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional = nullable))]
    pub logo_id: Option<String>,
    pub dir_name: String,
    pub display_name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional = nullable))]
    pub variant_note: Option<String>,
    pub description: String,
    pub source_type: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional = nullable))]
    pub source_ref: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional = nullable))]
    pub source_subpath: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional = nullable))]
    pub source_commit: Option<String>,
    pub has_upstream_update: bool,
    pub content_hash: String,
    pub library_dir: String,
    #[cfg_attr(test, ts(type = "number"))]
    pub created_at: i64,
    #[cfg_attr(test, ts(type = "number"))]
    pub updated_at: i64,
    pub tags: Vec<SkillTagDto>,
    pub installs: Vec<SkillInstallDto>,
    pub indirect_clients: Vec<String>,
    pub has_stale_copy: bool,
    pub has_broken_link: bool,
}

/// Response for `GET /api/v1/skills`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub(in crate::api) struct SkillsListResponse {
    pub store_dir: String,
    pub default_install_mode: SkillInstallMode,
    pub git_exclude: bool,
    pub shared_dir: String,
    pub skills: Vec<SkillSummaryDto>,
    pub tags: Vec<SkillTagWithCountDto>,
    pub targets: Vec<SkillClientDto>,
    #[serde(default)]
    pub group_notes: BTreeMap<String, String>,
}

/// Request payload for `PUT /api/v1/skills/group-notes`.
#[derive(Debug, Clone, Deserialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub(in crate::api) struct SetSkillGroupNotePayload {
    pub group_key: String,
    #[serde(default)]
    #[cfg_attr(test, ts(optional = nullable))]
    pub note: Option<String>,
}

/// Response for `PUT /api/v1/skills/group-notes`.
#[derive(Debug, Clone, Serialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub(in crate::api) struct SetSkillGroupNoteResponse {
    pub group_key: String,
    pub note: Option<String>,
    #[serde(default)]
    pub group_notes: BTreeMap<String, String>,
}

/// File entry descriptor inside a skill directory.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub(in crate::api) struct SkillFileNodeDto {
    pub rel_path: String,
    pub is_binary: bool,
    #[serde(default)]
    #[cfg_attr(test, ts(as = "Option<bool>", optional))]
    pub is_too_large: bool,
    #[cfg_attr(test, ts(type = "number"))]
    pub size_bytes: u64,
    pub content_hash: String,
}

/// Historical version metadata record.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub(in crate::api) struct SkillVersionDto {
    pub id: String,
    pub skill_id: String,
    #[cfg_attr(test, ts(type = "number"))]
    pub version_num: i64,
    pub trigger: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional = nullable))]
    pub note: Option<String>,
    pub content_hash: String,
    #[cfg_attr(test, ts(type = "number"))]
    pub file_count: i64,
    #[cfg_attr(test, ts(type = "number"))]
    pub total_bytes: i64,
    #[cfg_attr(test, ts(type = "number"))]
    pub created_at: i64,
}

/// Unmanaged on-disk skill folder discovered at a known shared or client location.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub(in crate::api) struct UnmanagedSkillLocationDto {
    pub target_kind: String,
    pub target_id: String,
    pub target_label: String,
    pub icon_id: String,
    pub path: String,
    pub same_content: bool,
    pub is_symlink: bool,
}

/// Response for `GET /api/v1/skills/{id}`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub(in crate::api) struct SkillDetailResponse {
    pub skill: SkillSummaryDto,
    pub files: Vec<SkillFileNodeDto>,
    #[serde(default)]
    #[cfg_attr(test, ts(as = "Option<u64>", optional))]
    pub total_size_bytes: u64,
    pub versions: Vec<SkillVersionDto>,
    #[serde(default)]
    #[cfg_attr(test, ts(as = "Option<Vec<UnmanagedSkillLocationDto>>", optional))]
    pub unmanaged_locations: Vec<UnmanagedSkillLocationDto>,
}

/// Request payload for `POST /api/v1/skills/blank`.
#[derive(Debug, Clone, Deserialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub(in crate::api) struct CreateBlankSkillPayload {
    pub dir_name: String,
    #[serde(default)]
    #[cfg_attr(test, ts(optional = nullable))]
    pub display_name: Option<String>,
    #[serde(default)]
    #[cfg_attr(test, ts(optional = nullable))]
    pub variant_note: Option<String>,
    #[serde(default)]
    pub description: String,
    #[serde(default)]
    pub tags: Vec<String>,
}

/// Request payload for `PUT /api/v1/skills/{id}`.
#[derive(Debug, Clone, Deserialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub(in crate::api) struct UpdateSkillMetaPayload {
    #[serde(default)]
    #[cfg_attr(test, ts(optional = nullable))]
    pub display_name: Option<String>,
    #[serde(default)]
    #[cfg_attr(test, ts(optional = nullable))]
    pub variant_note: Option<String>,
    #[serde(default)]
    #[cfg_attr(test, ts(optional = nullable))]
    pub description: Option<String>,
}

/// Request payload for `POST /api/v1/skills/inspect/git`.
#[derive(Debug, Clone, Deserialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub(in crate::api) struct InspectGitSkillPayload {
    pub source: String,
}

/// Request payload for `POST /api/v1/skills/inspect/local`.
#[derive(Debug, Clone, Deserialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub(in crate::api) struct InspectLocalSkillPayload {
    pub path: String,
}

/// Request payload for `POST /api/v1/skills/inspect/archive`.
#[derive(Debug, Clone, Deserialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub(in crate::api) struct InspectArchiveSkillPayload {
    #[serde(default)]
    #[cfg_attr(test, ts(optional = nullable))]
    pub file_name: Option<String>,
    #[serde(default)]
    #[cfg_attr(test, ts(optional = nullable))]
    pub content_base64: Option<String>,
    #[serde(default)]
    #[cfg_attr(test, ts(optional = nullable))]
    pub path: Option<String>,
}

/// Discoverable skill candidate returned during two-stage inspection.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub(in crate::api) struct SkillImportCandidateDto {
    pub subpath: String,
    pub dir_name: String,
    pub display_name: String,
    pub description: String,
    pub tags: Vec<String>,
    pub content_hash: String,
    pub file_count: usize,
    #[cfg_attr(test, ts(type = "number"))]
    pub total_bytes: u64,
    pub warnings: Vec<SkillSecurityWarningDto>,
}

/// Two-stage inspection result cached for selection and confirmation.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub(in crate::api) struct SkillImportInspectionDto {
    pub staging_id: String,
    pub source_type: String,
    pub source_ref: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional = nullable))]
    pub source_commit: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional = nullable))]
    pub fallback_reason: Option<String>,
    pub candidates: Vec<SkillImportCandidateDto>,
}

/// Candidate choice inside `CommitSkillImportPayload`.
#[derive(Debug, Clone, Deserialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub(in crate::api) struct CommitSkillSelectionDto {
    pub subpath: String,
    #[serde(default)]
    #[cfg_attr(test, ts(optional = nullable))]
    pub dir_name_override: Option<String>,
    #[serde(default)]
    #[cfg_attr(test, ts(optional = nullable))]
    pub variant_note: Option<String>,
    #[serde(default)]
    pub extra_tags: Vec<String>,
}

/// Request payload for `POST /api/v1/skills/import/commit`.
#[derive(Debug, Clone, Deserialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub(in crate::api) struct CommitSkillImportPayload {
    pub staging_id: String,
    pub selections: Vec<CommitSkillSelectionDto>,
}

/// Response for `POST /api/v1/skills/import/commit`.
#[derive(Debug, Clone, Serialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub(in crate::api) struct CommitSkillImportResponse {
    pub skills: Vec<SkillSummaryDto>,
}

/// Single skill update check status.
#[derive(Debug, Clone, Serialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub(in crate::api) struct SkillUpdateStatusDto {
    pub skill_id: String,
    pub has_upstream_update: bool,
    pub content_hash: String,
    #[serde(default)]
    #[cfg_attr(test, ts(as = "Option<bool>", optional))]
    pub has_local_edits: bool,
}

/// Response for `POST /api/v1/skills/updates/check`.
#[derive(Debug, Clone, Serialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub(in crate::api) struct CheckSkillUpdatesResponse {
    pub checked_count: usize,
    pub updates: Vec<SkillUpdateStatusDto>,
}

/// Response for `POST /api/v1/skills/{id}/update`.
#[derive(Debug, Clone, Serialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub(in crate::api) struct PullSkillUpdateResponse {
    pub skill: SkillSummaryDto,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional = nullable))]
    pub fallback_reason: Option<String>,
    #[serde(default)]
    #[cfg_attr(test, ts(as = "Option<bool>", optional))]
    pub has_local_edits: bool,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    #[cfg_attr(test, ts(as = "Option<Vec<SkillSecurityWarningDto>>", optional))]
    pub warnings: Vec<SkillSecurityWarningDto>,
}

/// Response for `GET /api/v1/skills/tags`.
#[derive(Debug, Clone, Serialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub(in crate::api) struct SkillTagsListResponse {
    pub tags: Vec<SkillTagWithCountDto>,
}

/// Request payload for `PUT /api/v1/skills/{id}/tags`.
#[derive(Debug, Clone, Deserialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub(in crate::api) struct SetSkillTagsPayload {
    pub tags: Vec<String>,
}

/// Request payload for `PUT /api/v1/skills/tags/batch`.
#[derive(Debug, Clone, Deserialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub(in crate::api) struct BatchUpdateSkillTagsPayload {
    pub skill_ids: Vec<String>,
    #[serde(default)]
    pub add_tags: Vec<String>,
    #[serde(default)]
    pub remove_tags: Vec<String>,
}

/// Request payload for `PUT /api/v1/skills/tags/{tagId}`.
#[derive(Debug, Clone, Deserialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub(in crate::api) struct RenameSkillTagPayload {
    pub name: String,
}

/// Single file content view in the library or unmanaged preview workbench.
#[derive(Debug, Clone, Serialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub(in crate::api) struct SkillFileContentDto {
    pub rel_path: String,
    pub is_binary: bool,
    #[serde(default)]
    #[cfg_attr(test, ts(as = "Option<bool>", optional))]
    pub is_too_large: bool,
    #[cfg_attr(test, ts(type = "number"))]
    pub size_bytes: u64,
    pub content_hash: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional = nullable))]
    pub text: Option<String>,
}

/// Library file content with an exact-byte digest for conditional edits.
#[derive(Debug, Clone, Serialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub(in crate::api) struct LibrarySkillFileContentDto {
    #[serde(flatten)]
    pub file: SkillFileContentDto,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional = nullable))]
    pub edit_hash: Option<String>,
}

/// Request payload for `PUT /api/v1/skills/{id}/files`.
#[derive(Debug, Clone, Deserialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub(in crate::api) struct SaveSkillFilePayload {
    pub path: String,
    pub content: String,
    #[serde(default)]
    pub create_only: bool,
    #[serde(default)]
    #[cfg_attr(test, ts(optional = nullable))]
    pub expected_edit_hash: Option<String>,
}

/// Response for `PUT /api/v1/skills/{id}/files`.
#[derive(Debug, Clone, Serialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub(in crate::api) struct SaveSkillFileResponse {
    pub file: LibrarySkillFileContentDto,
    pub version: SkillVersionDto,
    pub stale_install_count: usize,
}

/// Response for `DELETE /api/v1/skills/{id}/files`.
#[derive(Debug, Clone, Serialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub(in crate::api) struct DeleteSkillFileResponse {
    pub version: SkillVersionDto,
}

/// Per-file diff entry for version comparison or conflict preview.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub(in crate::api) struct SkillFileDiffDto {
    pub rel_path: String,
    pub status: String,
    pub is_binary: bool,
    pub added_lines: usize,
    pub removed_lines: usize,
    pub unified_diff: String,
}

/// Response for `GET /api/v1/skills/{id}/versions/{versionId}/diff`.
#[derive(Debug, Clone, Serialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub(in crate::api) struct SkillVersionDiffResponse {
    pub version: SkillVersionDto,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional = nullable))]
    pub against_version_id: Option<String>,
    pub diffs: Vec<SkillFileDiffDto>,
}

/// Response for `POST /api/v1/skills/{id}/versions/{versionId}/restore`.
#[derive(Debug, Clone, Serialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub(in crate::api) struct RestoreSkillVersionResponse {
    pub backup_version: SkillVersionDto,
    pub restored_version: SkillVersionDto,
    pub skill: SkillSummaryDto,
}

fn deserialize_optional_install_mode<'de, D>(
    deserializer: D,
) -> Result<Option<SkillInstallMode>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    let raw = Option::<String>::deserialize(deserializer)?;
    let Some(text) = raw else {
        return Ok(None);
    };
    match text.trim().to_ascii_lowercase().as_str() {
        "link" | "symlink" => Ok(Some(SkillInstallMode::Link)),
        "copy" => Ok(Some(SkillInstallMode::Copy)),
        other => Err(serde::de::Error::unknown_variant(other, &["link", "copy"])),
    }
}

/// Request payload for `POST /api/v1/skills/{id}/install`.
#[derive(Debug, Clone, Deserialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub(in crate::api) struct InstallSkillPayload {
    pub target_kind: String,
    pub target_id: String,
    #[serde(default)]
    #[cfg_attr(test, ts(optional = nullable))]
    pub target_client_id: Option<String>,
    #[serde(default, deserialize_with = "deserialize_optional_install_mode")]
    #[cfg_attr(test, ts(optional = nullable))]
    pub mode: Option<SkillInstallMode>,
    #[serde(default)]
    pub force_overwrite: bool,
}

/// Conflict details returned when a non-managed directory exists at an installation destination.
#[derive(Debug, Clone, Serialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub(in crate::api) struct SkillInstallConflictDto {
    pub skill_id: String,
    pub target_kind: String,
    pub target_id: String,
    pub target_client_id: String,
    pub target_path: String,
    pub dir_name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional = nullable))]
    pub existing_hash: Option<String>,
    pub existing_file_count: usize,
    #[serde(default)]
    #[cfg_attr(test, ts(as = "Option<bool>", optional))]
    pub git_tracked: bool,
}

/// Response for `POST /api/v1/skills/{id}/install`, `/repair`, and `/sync`.
#[derive(Debug, Clone, Serialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub(in crate::api) struct InstallSkillResponse {
    pub ok: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional = nullable))]
    pub install: Option<SkillInstallDto>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional = nullable))]
    pub fallback_reason: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional = nullable))]
    pub conflict: Option<SkillInstallConflictDto>,
    #[serde(default)]
    #[cfg_attr(test, ts(as = "Option<bool>", optional))]
    pub snapshot_created: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional = nullable))]
    pub backup_snapshot_id: Option<String>,
}

/// Request payload for `POST /api/v1/skills/{id}/uninstall`.
#[derive(Debug, Clone, Deserialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub(in crate::api) struct UninstallSkillPayload {
    pub target_kind: String,
    pub target_id: String,
    #[serde(default)]
    #[cfg_attr(test, ts(optional = nullable))]
    pub target_client_id: Option<String>,
}

/// Request payload for `POST /api/v1/skills/{id}/install-all`.
#[derive(Debug, Clone, Deserialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub(in crate::api) struct ToggleAllClientsPayload {
    pub enable: bool,
    #[serde(default)]
    #[cfg_attr(test, ts(optional = nullable))]
    pub client_ids: Option<Vec<String>>,
    #[serde(default)]
    #[cfg_attr(test, ts(optional = nullable))]
    pub mode: Option<SkillInstallMode>,
}

/// Response for `POST /api/v1/skills/{id}/install-all`.
#[derive(Debug, Clone, Serialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub(in crate::api) struct ToggleAllClientsResponse {
    pub enabled: bool,
    pub installed_targets: Vec<String>,
    pub removed_targets: Vec<String>,
    pub skipped_shared_readers: Vec<String>,
    pub conflicts: Vec<SkillInstallConflictDto>,
    pub fallback_reasons: Vec<String>,
}

/// Request payload for `POST /api/v1/skills/batch-install-shared`.
#[derive(Debug, Clone, Deserialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub(in crate::api) struct BatchInstallSharedPayload {
    pub skill_ids: Vec<String>,
    #[serde(default)]
    #[cfg_attr(test, ts(optional = nullable))]
    pub mode: Option<SkillInstallMode>,
    #[serde(default)]
    pub force_overwrite: bool,
}

/// Response for `POST /api/v1/skills/batch-install-shared`.
#[derive(Debug, Clone, Serialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub(in crate::api) struct BatchInstallSharedResponse {
    pub installed_skill_ids: Vec<String>,
    pub conflicts: Vec<SkillInstallConflictDto>,
    pub fallback_reasons: Vec<String>,
}

/// Request payload for `POST /api/v1/skills/batch-delete`.
#[derive(Debug, Clone, Deserialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub(in crate::api) struct BatchDeleteSkillsPayload {
    pub skill_ids: Vec<String>,
}

/// Request payload for `POST /api/v1/skills/sync-stale`.
#[derive(Debug, Clone, Deserialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub(in crate::api) struct SyncAllStalePayload {
    #[serde(default)]
    #[cfg_attr(test, ts(optional = nullable))]
    pub skill_id: Option<String>,
}

/// Response for `POST /api/v1/skills/sync-stale`.
#[derive(Debug, Clone, Serialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub(in crate::api) struct SyncStaleSkillsResponse {
    pub synced_count: usize,
    pub synced_install_ids: Vec<String>,
    pub errors: Vec<String>,
}
