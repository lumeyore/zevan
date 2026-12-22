//! DTO mappers and request parsers for v0.3.0 skill catalog, discovery, planned adopt, and install endpoints.

use std::path::Path;

use crate::{
    config::ConfigSnapshot,
    error::ZevanResult,
    skills::{
        adopt_plan::{AdoptActionPlan, AdoptKeepVersionItem, AdoptSyncTargetSpec},
        catalog::{
            AggregatedSkillRow, AggregatedSkillVariant, DiscoveredSkillLocation,
            SkillClientAttribution,
        },
        diagnostics::{
            ProjectGitExcludeReport, SkillShadowDiagnostic, UniversalClientEntry,
            UniversalDirectorySummary, probe_project_git_exclude_state,
        },
        direct_install::{
            DirectInstallTargetSpec, MultiTargetInstallOutcome, PerTargetInstallResult,
        },
        incremental_scan::{DiscoverySourceDescriptor, SkillDiscoveryEvent, SourceScanFailure},
        registry::SkillTargetKind,
    },
};

use super::super::dto;
use super::{map_conflict, map_diff, map_install, map_scanned_entry, map_warning};

/// Maps the shared universal directory summary into its transport DTO.
pub(super) fn map_universal_summary(
    s: UniversalDirectorySummary,
) -> dto::UniversalDirectorySummaryDto {
    let map_entry = |e: UniversalClientEntry| dto::UniversalClientEntryDto {
        id: e.id,
        display_name: e.display_name,
        icon_id: e.icon_id,
        detected: e.detected,
        is_custom: e.is_custom,
        has_path_override: e.has_path_override,
        global_dir: e.global_dir,
        status: e.status.as_str().to_string(),
    };
    dto::UniversalDirectorySummaryDto {
        shared_dir: s.shared_dir,
        default_shared_dir: s.default_shared_dir,
        has_path_override: s.has_path_override,
        directory_exists: s.directory_exists,
        confirmed_readers: s.confirmed_readers.into_iter().map(map_entry).collect(),
        dedicated_clients: s.dedicated_clients.into_iter().map(map_entry).collect(),
        unknown_clients: s.unknown_clients.into_iter().map(map_entry).collect(),
    }
}

/// Maps a client/project skill shadowing diagnostic into its transport DTO.
pub(super) fn map_shadow_diagnostic(d: SkillShadowDiagnostic) -> dto::SkillShadowDiagnosticDto {
    dto::SkillShadowDiagnosticDto {
        kind: d.kind.as_str().to_string(),
        affected_client_id: d.affected_client_id,
        affected_client_name: d.affected_client_name,
        current_path: d.current_path,
        competing_path: d.competing_path,
        competing_scope: d.competing_scope,
        precedence_certainty: d.precedence_certainty.as_str().to_string(),
        preferred_side: d.preferred_side.map(|s| s.as_str().to_string()),
        scope_precedence: d.scope_precedence.map(|p| p.as_str().to_string()),
    }
}

/// Maps a project `.git/info/exclude` state report into its transport DTO.
pub(super) fn map_git_exclude_report(
    r: ProjectGitExcludeReport,
) -> dto::ProjectGitExcludeReportDto {
    dto::ProjectGitExcludeReportDto {
        state: r.state.as_str().to_string(),
        show_local_only_hint: r.show_local_only_hint,
        exclude_file_path: r.exclude_file_path,
        exclude_pattern: r.exclude_pattern,
        failure_reason: r.failure_reason,
    }
}

/// Maps a client attribution badge into its transport DTO.
pub(super) fn map_attribution(a: SkillClientAttribution) -> dto::SkillClientAttributionDto {
    dto::SkillClientAttributionDto {
        target_kind: a.target_kind.as_str().to_string(),
        target_id: a.target_id,
        target_client_id: a.target_client_id,
        display_name: a.display_name,
        icon_id: a.icon_id,
        is_indirect_shared: a.is_indirect_shared,
    }
}

/// Maps a discovery source descriptor into its transport DTO.
pub(super) fn map_source_descriptor(
    d: DiscoverySourceDescriptor,
) -> dto::DiscoverySourceDescriptorDto {
    dto::DiscoverySourceDescriptorDto {
        source_key: d.source_key,
        target_kind: d.target_kind.as_str().to_string(),
        target_id: d.target_id,
        target_client_id: d.target_client_id,
        display_name: d.display_name,
        icon_id: d.icon_id,
        root_dir: d.root_dir,
        is_dir_link: d.is_dir_link,
        aliased_to_target_id: d.aliased_to_target_id,
        dir_link_status: Some(d.dir_link_status),
    }
}

/// Maps a per-source discovery failure into its transport DTO.
pub(super) fn map_source_failure(f: SourceScanFailure) -> dto::SourceScanFailureDto {
    dto::SourceScanFailureDto {
        source: map_source_descriptor(f.source),
        error_code: f.error_code,
        error_message: f.error_message,
    }
}

fn map_location(loc: DiscoveredSkillLocation) -> dto::DiscoveredSkillLocationDto {
    let origin = loc.project_origin.map(|o| o.as_str().to_string());
    let mut entry = map_scanned_entry(loc.entry);
    entry.project_origin = origin.clone();
    let shadows = if entry.shadow_diagnostics.is_empty() && !loc.shadow_diagnostics.is_empty() {
        let mapped: Vec<dto::SkillShadowDiagnosticDto> = loc
            .shadow_diagnostics
            .into_iter()
            .map(map_shadow_diagnostic)
            .collect();
        entry.shadow_diagnostics = mapped.clone();
        mapped
    } else {
        entry.shadow_diagnostics.clone()
    };
    dto::DiscoveredSkillLocationDto {
        entry,
        physical_path: loc.physical_path,
        is_shared_physical_alias: loc.is_shared_physical_alias,
        project_origin: origin,
        shadow_diagnostics: shadows,
    }
}

fn map_variant(v: AggregatedSkillVariant) -> dto::AggregatedSkillVariantDto {
    dto::AggregatedSkillVariantDto {
        semantic_hash: v.semantic_hash,
        raw_content_hashes: v.raw_content_hashes,
        sample_path: v.sample_path,
        display_name: v.display_name,
        description: v.description,
        library_skill_ids: v.library_skill_ids,
        physical_location_count: v.physical_location_count,
        locations: v.locations.into_iter().map(map_location).collect(),
        diffs_from_baseline: v.diffs_from_baseline.into_iter().map(map_diff).collect(),
        metadata_only_diffs: v.metadata_only_diffs.into_iter().map(map_diff).collect(),
        warnings: v.warnings.into_iter().map(map_warning).collect(),
    }
}

/// Maps an aggregated catalog row into its transport DTO.
pub(super) fn map_catalog_row(r: AggregatedSkillRow) -> dto::AggregatedSkillRowDto {
    dto::AggregatedSkillRowDto {
        dir_name: r.dir_name,
        display_name: r.display_name,
        description: r.description,
        management_state: r.management_state.as_str().to_string(),
        library_skill_ids: r.library_skill_ids,
        has_content_conflict: r.has_content_conflict,
        has_source_metadata_only_diff: r.has_source_metadata_only_diff,
        physical_location_count: r.physical_location_count,
        total_occurrence_count: r.total_occurrence_count,
        client_badges: r.client_badges.into_iter().map(map_attribution).collect(),
        variants: r.variants.into_iter().map(map_variant).collect(),
    }
}

/// Maps an internal discovery stream event and monotonic generation into its SSE payload DTO.
pub(super) fn map_discovery_event(
    ev: SkillDiscoveryEvent,
    generation: u64,
) -> dto::SkillDiscoveryEventDto {
    match ev {
        SkillDiscoveryEvent::ScanStarted {
            scan_id,
            total_sources,
        } => dto::SkillDiscoveryEventDto::ScanStarted {
            scan_id,
            generation,
            total_sources,
        },
        SkillDiscoveryEvent::SourceStarted {
            scan_id,
            source_index,
            total_sources,
            source,
        } => dto::SkillDiscoveryEventDto::SourceStarted {
            scan_id,
            generation,
            source_index,
            total_sources,
            source: map_source_descriptor(source),
        },
        SkillDiscoveryEvent::SourceBatch {
            scan_id,
            source,
            entries,
        } => dto::SkillDiscoveryEventDto::SourceBatch {
            scan_id,
            generation,
            source: map_source_descriptor(source),
            entries: entries.into_iter().map(map_scanned_entry).collect(),
        },
        SkillDiscoveryEvent::SourceFailed { scan_id, failure } => {
            dto::SkillDiscoveryEventDto::SourceFailed {
                scan_id,
                generation,
                failure: map_source_failure(failure),
            }
        }
        SkillDiscoveryEvent::ScanCancelled {
            scan_id,
            completed_sources,
            total_sources,
        } => dto::SkillDiscoveryEventDto::ScanCancelled {
            scan_id,
            generation,
            completed_sources,
            total_sources,
        },
        SkillDiscoveryEvent::ScanCompleted {
            scan_id,
            completed_sources,
            failed_sources,
        } => dto::SkillDiscoveryEventDto::ScanCompleted {
            scan_id,
            generation,
            completed_sources,
            failed_sources,
        },
    }
}

/// Parses planned adopt action DTOs into validated domain actions.
pub(super) fn parse_adopt_actions(
    actions: Vec<dto::AdoptActionPlanDto>,
) -> ZevanResult<Vec<AdoptActionPlan>> {
    let mut out = Vec::with_capacity(actions.len());
    for action in actions {
        match action {
            dto::AdoptActionPlanDto::Skip => out.push(AdoptActionPlan::Skip),
            dto::AdoptActionPlanDto::ImportSelected {
                dir_name,
                chosen_path,
                variant_note,
                sync_targets,
                replace_original_with_link,
            } => {
                let mut parsed_targets = Vec::with_capacity(sync_targets.len());
                for t in sync_targets {
                    parsed_targets.push(AdoptSyncTargetSpec {
                        target_kind: SkillTargetKind::parse(&t.target_kind)?,
                        target_id: t.target_id,
                        mode: t.mode,
                    });
                }
                out.push(AdoptActionPlan::ImportSelected {
                    dir_name,
                    chosen_path,
                    variant_note,
                    sync_targets: parsed_targets,
                    replace_original_with_link,
                });
            }
            dto::AdoptActionPlanDto::KeepVersions { dir_name, items } => {
                out.push(AdoptActionPlan::KeepVersions {
                    dir_name,
                    items: items
                        .into_iter()
                        .map(|i| AdoptKeepVersionItem {
                            path: i.path,
                            variant_note: i.variant_note,
                            replace_original_with_link: i.replace_original_with_link,
                        })
                        .collect(),
                });
            }
        }
    }
    Ok(out)
}

/// Parses direct multi-target install specifications into validated domain specs.
pub(super) fn parse_direct_targets(
    raw: Vec<dto::DirectInstallTargetSpecDto>,
) -> ZevanResult<Vec<DirectInstallTargetSpec>> {
    let mut out = Vec::with_capacity(raw.len());
    for t in raw {
        out.push(DirectInstallTargetSpec {
            target_kind: SkillTargetKind::parse(&t.target_kind)?,
            target_id: t.target_id,
            target_client_id: t.target_client_id,
            mode: t.mode,
            force_overwrite: t.force_overwrite,
        });
    }
    Ok(out)
}

fn map_per_target_result(r: PerTargetInstallResult) -> dto::PerTargetInstallResultDto {
    let git_report = r.git_exclude_report.map(map_git_exclude_report);
    let mut install = r.install.map(map_install);
    if let Some(inst) = install.as_mut() {
        inst.git_exclude_report = git_report.clone();
    }
    dto::PerTargetInstallResultDto {
        target_kind: r.target_kind.as_str().to_string(),
        target_id: r.target_id,
        target_client_id: r.target_client_id,
        target_name: r.target_name,
        target_path: r.target_path,
        status: r.status.as_str().to_string(),
        install,
        fallback_reason: r.fallback_reason,
        conflict: r.conflict.map(map_conflict),
        git_exclude_report: git_report,
        error_code: r.error_code,
        error_message: r.error_message,
    }
}

/// Maps a multi-target direct installation outcome into its HTTP response DTO.
pub(super) fn map_multi_install_outcome(
    o: MultiTargetInstallOutcome,
) -> dto::MultiTargetInstallResponse {
    dto::MultiTargetInstallResponse {
        skill_id: o.skill_id,
        created_library_copy: o.created_library_copy,
        results: o.results.into_iter().map(map_per_target_result).collect(),
        succeeded_count: o.succeeded_count,
        conflict_count: o.conflict_count,
        failed_count: o.failed_count,
    }
}

/// Probes the live Git exclude report for a resolved project installation record.
pub(super) fn probe_install_git_exclude_report(
    snapshot: &ConfigSnapshot,
    git_exclude_enabled: bool,
    target_kind: &str,
    target_id: &str,
    target_path: &str,
) -> Option<dto::ProjectGitExcludeReportDto> {
    if target_kind != SkillTargetKind::Project.as_str() {
        return None;
    }
    let proj = snapshot.projects.get(target_id)?;
    let root = Path::new(&proj.data.root);
    if proj.data.root.trim().is_empty() || !root.is_dir() {
        return None;
    }
    let report = probe_project_git_exclude_state(root, Path::new(target_path), git_exclude_enabled);
    Some(map_git_exclude_report(report))
}
