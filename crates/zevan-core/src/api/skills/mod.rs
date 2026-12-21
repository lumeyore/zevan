//! HTTP admin handlers and DTO mapping helpers for central skill management.

mod installs;
mod library;
mod migrate;
mod sources;
mod v030;
mod v030_mappers;
mod versions;

pub(super) use self::{
    installs::{
        batch_install_shared, delete_custom_skill_client, get_project_skill_counts,
        get_project_skills, install_skill, list_installed_clients, list_skill_clients,
        repair_install, sync_all_stale, sync_install, toggle_all_clients, uninstall_skill,
        upsert_skill_client_override,
    },
    library::{
        batch_delete_skills, batch_update_tags, count_skills, create_blank_skill, delete_skill,
        delete_skill_file, delete_skill_tag, delete_skill_version, diff_skill_version,
        get_skill_detail, list_skill_tags, list_skills, read_skill_file, rename_skill_tag,
        restore_skill_version, save_skill_file, set_skill_group_note, set_skill_tags,
        update_skill_meta,
    },
    migrate::migrate_skill_to_shared,
    sources::{
        adopt_skills, cancel_staged_skill_import, check_git_updates, commit_skill_import,
        compare_skill_drift, inspect_archive_skills, inspect_git_skills, inspect_local_skills,
        list_staged_skill_files, list_unmanaged_files, pull_git_update, read_staged_skill_file,
        read_unmanaged_file, remove_unmanaged_skill, resolve_skill_drift, scan_installed_skills,
        write_unmanaged_file,
    },
    v030::skill_v030_routes,
};

use std::{path::PathBuf, sync::Arc};

use crate::{
    config::{ConfigSnapshot, SkillsConfig},
    error::{ZevanError, ZevanResult},
    skills::{
        diff::SkillFileDiff,
        frontmatter::SkillSecurityWarning,
        fs_util::{CollectedSkillFile, format_posix_path},
        git_source::StagedImportEntry,
        install_health::{ResolvedSkillInstall, SkillInstallHealth, SkillScopeConflict},
        installer::SkillInstallConflict,
        presets::SHARED_TARGET_ID,
        registry::{ResolvedSkillTarget, resolve_user_home_dir},
        scanner::{ScannedInstalledEntry, ScannedSkillGroup, UnmanagedSkillLocation},
        versions::WorkbenchFileContent,
        workbench::LibrarySkillSummary,
    },
    state::GatewayState,
    store::{SkillTagRecord, SkillVersionRecord, now_unix_secs},
};

use super::dto;

/// Snapshot of runtime paths and configuration required by skill endpoints.
pub(super) struct SkillRuntimeCtx {
    pub snapshot: Arc<ConfigSnapshot>,
    pub store_dir: PathBuf,
    pub staging_dir: PathBuf,
    pub skills_cfg: SkillsConfig,
    pub home_dir: PathBuf,
}

pub(super) fn build_skill_ctx(state: &GatewayState) -> SkillRuntimeCtx {
    let snapshot = state.current_snapshot();
    let skills_cfg = snapshot.config.data.skills.clone();
    let store_dir = state.paths.effective_skills_dir(&skills_cfg);
    let staging_dir = state.paths.root.join("tmp").join("skill-staging");
    let home_dir = state
        .skill_staging
        .home_override()
        .unwrap_or_else(|| resolve_user_home_dir(&state.paths.root));
    SkillRuntimeCtx {
        snapshot,
        store_dir,
        staging_dir,
        skills_cfg,
        home_dir,
    }
}

/// Keeps the lock through commit and notification even if the requester disconnects.
async fn complete_write<T: Send + 'static>(
    work: impl Future<Output = ZevanResult<T>> + Send + 'static,
) -> ZevanResult<T> {
    tokio::spawn(work)
        .await
        .map_err(|e| ZevanError::Internal(format!("skill write failed: {e}")))?
}

pub(super) async fn run_blocking<T, F>(f: F) -> ZevanResult<T>
where
    T: Send + 'static,
    F: FnOnce() -> ZevanResult<T> + Send + 'static,
{
    tokio::task::spawn_blocking(f)
        .await
        .map_err(|e| ZevanError::Internal(format!("skills worker task failed: {e}")))?
}

/// Emits once for committed items and reports failures without exposing storage diagnostics.
fn finish_skill_batch(
    state: &GatewayState,
    committed: usize,
    mut failures: Vec<(String, ZevanError)>,
) -> ZevanResult<()> {
    if committed > 0 {
        emit_skills_changed(state);
    }
    if failures.is_empty() {
        return Ok(());
    }
    if committed == 0
        && failures.len() == 1
        && let Some((_, err)) = failures.pop()
    {
        return Err(err);
    }
    let details = failures
        .into_iter()
        .map(|(id, err)| match err {
            ZevanError::Storage(_) | ZevanError::Io(_) | ZevanError::Internal(_) => {
                tracing::error!(%err,"skill batch item failed");
                format!("{id}: storage operation failed")
            }
            _ => format!("{id}: {err}"),
        })
        .collect::<Vec<_>>()
        .join("; ");
    Err(ZevanError::Conflict(format!(
        "{committed} succeeded; {details}"
    )))
}

pub(super) fn emit_skills_changed(state: &GatewayState) {
    let _ = state.event_tx.send(dto::GatewayEvent::SkillsChanged {
        ts: now_unix_secs(),
    });
    state.notify_remote_backup_change();
}

pub(super) fn map_tag(tag: SkillTagRecord) -> dto::SkillTagDto {
    dto::SkillTagDto {
        id: tag.id,
        name: tag.name,
        created_at: tag.created_at,
    }
}

pub(super) fn map_warning(w: SkillSecurityWarning) -> dto::SkillSecurityWarningDto {
    dto::SkillSecurityWarningDto {
        severity: w.severity,
        category: w.category,
        code: Some(w.code),
        file_path: w.file_path,
        line: w.line,
        message: w.message,
        excerpt: w.excerpt,
    }
}

pub(super) fn map_scope_conflict(c: SkillScopeConflict) -> dto::SkillScopeConflictDto {
    dto::SkillScopeConflictDto {
        scope_precedence: c.scope_precedence.as_str().to_string(),
        conflicting_scope: c.conflicting_scope.to_string(),
    }
}

pub(super) fn map_install(inst: ResolvedSkillInstall) -> dto::SkillInstallDto {
    dto::SkillInstallDto {
        id: inst.record.id,
        skill_id: inst.record.skill_id,
        target_kind: inst.record.target_kind,
        target_id: inst.record.target_id,
        target_client_id: inst.record.target_client_id,
        target_name: inst.target_name,
        icon_id: inst.icon_id,
        target_path: inst.record.target_path,
        mode: inst.record.mode,
        fallback_reason: inst.record.fallback_reason,
        health: inst.health.as_str().to_string(),
        reads_shared: inst.reads_shared,
        git_excluded: inst.git_excluded,
        git_tracked: inst.git_tracked,
        git_exclude_report: None,
        scope_conflict: inst.scope_conflict.map(map_scope_conflict),
        shadow_warning: inst.shadow_warning,
        content_hash: inst.record.content_hash,
        installed_at: inst.record.installed_at,
    }
}

pub(super) fn map_conflict(c: SkillInstallConflict) -> dto::SkillInstallConflictDto {
    dto::SkillInstallConflictDto {
        skill_id: c.skill_id,
        target_kind: c.target_kind,
        target_id: c.target_id,
        target_client_id: c.target_client_id,
        target_path: c.target_path,
        dir_name: c.dir_name,
        existing_hash: c.existing_hash,
        existing_file_count: c.existing_file_count,
        git_tracked: c.git_tracked,
    }
}

pub(super) fn map_unmanaged_location(
    loc: UnmanagedSkillLocation,
) -> dto::UnmanagedSkillLocationDto {
    dto::UnmanagedSkillLocationDto {
        target_kind: loc.target_kind.as_str().to_string(),
        target_id: loc.target_id,
        target_label: loc.target_label,
        icon_id: loc.icon_id,
        path: loc.path,
        same_content: loc.same_content,
        is_symlink: loc.is_symlink,
    }
}

pub(super) fn map_client_target(t: ResolvedSkillTarget) -> dto::SkillClientDto {
    dto::SkillClientDto {
        id: t.id,
        target_kind: t.target_kind.as_str().to_string(),
        display_name: t.display_name,
        icon_id: t.icon_id,
        is_custom: t.is_custom,
        reads_shared: t.reads_shared,
        reads_global_universal: t.reads_global_universal,
        reads_project_universal: t.reads_project_universal,
        universal_read_status: t.universal_read_status.as_str().to_string(),
        junction_compatible: t.junction_compatible,
        scope_precedence: Some(t.scope_precedence.as_str().to_string()),
        detected: t.detected,
        global_dir: format_posix_path(&t.global_dir),
        default_global_dir: format_posix_path(&t.default_global_dir),
        project_rel_dir: t.project_rel_dir,
        has_path_override: t.has_path_override,
    }
}

pub(super) fn map_skill_summary(
    summary: LibrarySkillSummary,
    targets: &[ResolvedSkillTarget],
) -> dto::SkillSummaryDto {
    let shared_active = summary.installs.iter().any(|i| {
        i.record.target_kind == crate::skills::registry::SkillTargetKind::Shared.as_str()
            && i.record.target_id == SHARED_TARGET_ID
            && i.health != SkillInstallHealth::Broken
    });
    let indirect_clients = if shared_active {
        targets
            .iter()
            .filter(|t| t.reads_global_universal)
            .map(|t| t.id.clone())
            .collect()
    } else {
        Vec::new()
    };

    dto::SkillSummaryDto {
        id: summary.record.id,
        logo_id: summary.logo_id,
        dir_name: summary.record.dir_name,
        display_name: summary.record.display_name,
        variant_note: summary.record.variant_note,
        description: summary.record.description,
        source_type: summary.record.source_type,
        source_ref: summary.record.source_ref,
        source_subpath: summary.record.source_subpath,
        source_commit: summary.record.source_commit,
        has_upstream_update: summary.record.has_upstream_update,
        content_hash: summary.record.content_hash,
        library_dir: summary.library_dir,
        created_at: summary.record.created_at,
        updated_at: summary.record.updated_at,
        tags: summary.tags.into_iter().map(map_tag).collect(),
        installs: summary.installs.into_iter().map(map_install).collect(),
        indirect_clients,
        has_stale_copy: summary.has_stale_copy,
        has_broken_link: summary.has_broken_link,
    }
}

pub(super) fn map_file_node(f: CollectedSkillFile) -> dto::SkillFileNodeDto {
    dto::SkillFileNodeDto {
        rel_path: f.rel_path,
        is_binary: f.is_binary,
        is_too_large: f.is_too_large,
        size_bytes: f.size_bytes,
        content_hash: f.content_hash,
    }
}

pub(super) fn map_file_content(c: WorkbenchFileContent) -> dto::SkillFileContentDto {
    dto::SkillFileContentDto {
        rel_path: c.rel_path,
        is_binary: c.is_binary,
        is_too_large: c.is_too_large,
        size_bytes: c.size_bytes,
        content_hash: c.content_hash,
        text: c.text,
    }
}

pub(super) fn map_version(v: SkillVersionRecord) -> dto::SkillVersionDto {
    dto::SkillVersionDto {
        id: v.id,
        skill_id: v.skill_id,
        version_num: v.version_num,
        trigger: v.trigger,
        note: v.note,
        content_hash: v.content_hash,
        file_count: v.file_count,
        total_bytes: v.total_bytes,
        created_at: v.created_at,
    }
}

pub(super) fn map_diff(d: SkillFileDiff) -> dto::SkillFileDiffDto {
    dto::SkillFileDiffDto {
        rel_path: d.rel_path,
        status: d.status.as_str().to_string(),
        is_binary: d.is_binary,
        added_lines: d.additions,
        removed_lines: d.deletions,
        unified_diff: d.unified_diff,
    }
}

pub(super) fn map_staged_entry(entry: StagedImportEntry) -> dto::SkillImportInspectionDto {
    dto::SkillImportInspectionDto {
        staging_id: entry.staging_id,
        source_type: entry.source_type,
        source_ref: entry.source_ref,
        source_commit: entry.source_commit,
        fallback_reason: entry.fallback_reason,
        candidates: entry
            .candidates
            .into_iter()
            .map(|c| dto::SkillImportCandidateDto {
                subpath: c.subpath,
                dir_name: c.dir_name,
                display_name: c.display_name,
                description: c.description,
                tags: c.tags,
                content_hash: c.content_hash,
                file_count: c.file_count,
                total_bytes: c.total_bytes,
                warnings: c.warnings.into_iter().map(map_warning).collect(),
            })
            .collect(),
    }
}

pub(super) fn map_scanned_entry(e: ScannedInstalledEntry) -> dto::ScannedInstalledEntryDto {
    dto::ScannedInstalledEntryDto {
        dir_name: e.dir_name,
        display_name: e.display_name,
        description: e.description,
        target_kind: e.target_kind.as_str().to_string(),
        target_id: e.target_id,
        target_client_id: e.target_client_id,
        target_name: e.target_name,
        icon_id: e.icon_id,
        path: e.path,
        is_link: e.is_link,
        is_dangling_link: e.is_dangling_link,
        link_target: e.link_target,
        canonical_path: e.canonical_path,
        content_hash: e.content_hash,
        semantic_hash: e.semantic_hash,
        file_count: e.file_count,
        total_bytes: e.total_bytes,
        mtime_secs: e.mtime_secs,
        updated_at: e.updated_at,
        is_managed: e.is_managed,
        install_id: e.install_id,
        install_mode: e.install_mode,
        library_skill_id: e.library_skill_id,
        library_skill_note: e.library_skill_note,
        library_matches_content: e.library_matches_content,
        status: e.status,
        has_library_conflict: e.has_library_conflict,
        git_excluded: e.git_excluded,
        git_tracked: e.git_tracked,
        scope_conflict: e.scope_conflict.map(map_scope_conflict),
        shadow_warning: e.shadow_warning,
        project_origin: None,
        shadow_diagnostics: e
            .shadow_diagnostics
            .into_iter()
            .map(self::v030_mappers::map_shadow_diagnostic)
            .collect(),
        git_exclude_report: None,
        warnings: e.warnings.into_iter().map(map_warning).collect(),
    }
}

pub(super) fn map_scan_group(g: ScannedSkillGroup) -> dto::ScannedSkillGroupDto {
    dto::ScannedSkillGroupDto {
        dir_name: g.dir_name,
        has_conflict: g.has_conflict,
        existing_library_skill_ids: g.existing_library_skill_ids,
        variants: g
            .variants
            .into_iter()
            .map(|v| dto::ScanConflictVariantDto {
                content_hash: v.content_hash,
                sample_path: v.sample_path,
                display_name: v.display_name,
                description: v.description,
                occurrences: v.occurrences.into_iter().map(map_scanned_entry).collect(),
                diffs_from_baseline: v.diffs_from_baseline.into_iter().map(map_diff).collect(),
                warnings: v.warnings.into_iter().map(map_warning).collect(),
            })
            .collect(),
    }
}

pub(super) fn load_single_skill_summary(
    store: &Arc<crate::store::ZevanStore>,
    ctx: &SkillRuntimeCtx,
    skill_id: &str,
) -> ZevanResult<dto::SkillSummaryDto> {
    let targets = crate::skills::registry::resolve_skill_targets(store, &ctx.home_dir)?;
    let detail = crate::skills::workbench::get_library_skill_detail_with_targets(
        store,
        &ctx.snapshot,
        &ctx.store_dir,
        &targets,
        skill_id,
    )?;
    Ok(map_skill_summary(detail.summary, &targets))
}
