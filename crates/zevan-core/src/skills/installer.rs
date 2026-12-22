//! Cross-client and project skill installation engine, conflict guard, and health checks.

mod batch;
use super::direct_install::SkillOpsContext;
pub(crate) use batch::InstallBatch;
mod changes;
mod cleanup;

pub(crate) use changes::InstallChanges;
pub(crate) use cleanup::{cleanup_project_skill_installs, prepare_project_skill_cleanup};
pub(super) use cleanup::{cleanup_skill_install_paths, stage_install_cleanup};

use std::{
    fs,
    path::{Path, PathBuf},
};

use crate::{
    config::{ConfigSnapshot, SkillInstallMode, SkillsConfig},
    error::{ZevanError, ZevanResult},
    secret::generate_uuid_v4,
    skills::{
        fs_links::{install_skill_target, paths_overlap, resolve_slot_path},
        fs_util::{
            collect_skill_tree, collect_skill_tree_sanitized, format_posix_path,
            resolve_skill_payload_dir, validate_skill_dir_name,
        },
        git_exclude::{
            apply_git_info_exclude, apply_unreferenced_git_exclude_removal, find_install_collision,
            is_existing_install_git_tracked, is_install_target_git_tracked, same_install_slot,
        },
        install_health::{
            ResolvedSkillInstall, mode_as_str, parse_install_mode, resolve_install_view,
        },
        presets::SHARED_TARGET_ID,
        registry::{
            ResolvedSkillTarget, SkillTargetKind, canonical_target_id, find_skill_target,
            resolve_skill_targets,
        },
        versions::{OverwriteSnapshotTarget, capture_overwrite_snapshot_if_needed},
    },
    store::{SkillInstallRecord, ZevanStore, now_unix_secs},
};

/// Target collision details returned when an unmanaged directory blocks installation.
#[derive(Debug, Clone)]
pub(crate) struct SkillInstallConflict {
    pub skill_id: String,
    pub target_kind: String,
    pub target_id: String,
    pub target_client_id: String,
    pub target_path: String,
    pub dir_name: String,
    pub existing_hash: Option<String>,
    pub existing_file_count: usize,
    pub git_tracked: bool,
}

/// Outcome of a single target install call (non-destructive on conflict).
#[derive(Debug, Clone)]
pub(crate) struct SkillInstallOutcome {
    pub ok: bool,
    pub install: Option<ResolvedSkillInstall>,
    pub fallback_reason: Option<String>,
    pub conflict: Option<SkillInstallConflict>,
    pub backup_snapshot_id: Option<String>,
}

/// Input specification for installing one library skill to a target.
#[derive(Debug, Clone)]
pub(crate) struct InstallSkillTargetInput {
    pub skill_id: String,
    pub target_kind: SkillTargetKind,
    pub target_id: String,
    pub target_client_id: Option<String>,
    pub mode: Option<SkillInstallMode>,
    pub force_overwrite: bool,
}

/// Summary outcome for smart batch installation across shared + non-shared clients.
#[derive(Debug, Clone)]
pub(crate) struct ToggleAllClientsOutcome {
    pub enabled: bool,
    pub installed_targets: Vec<String>,
    pub removed_targets: Vec<String>,
    pub skipped_shared_readers: Vec<String>,
    pub conflicts: Vec<SkillInstallConflict>,
    pub fallback_reasons: Vec<String>,
}

/// Summary outcome for batch stale-copy synchronization.
#[derive(Debug, Clone)]
pub(crate) struct SyncStaleOutcome {
    pub synced_count: usize,
    pub synced_install_ids: Vec<String>,
    pub errors: Vec<String>,
}

/// Normalized filesystem destination and capability metadata for installing one skill.
#[derive(Debug, Clone)]
pub(crate) struct ResolvedInstallDestination {
    pub norm_target_id: String,
    pub norm_client_id: String,
    pub target_path: PathBuf,
    pub project_root: Option<PathBuf>,
    pub junction_compatible: bool,
}

/// Resolves target metadata, destination path, and optional project root for an install request.
pub(crate) fn resolve_install_destination(
    store: &ZevanStore,
    snapshot: &ConfigSnapshot,
    home_dir: &Path,
    target_kind: SkillTargetKind,
    target_id: &str,
    target_client_id: Option<&str>,
    dir_name: &str,
) -> ZevanResult<ResolvedInstallDestination> {
    let dir_name = validate_skill_dir_name(dir_name)?;
    match target_kind {
        SkillTargetKind::Shared => {
            let target = find_skill_target(store, home_dir, SHARED_TARGET_ID)?;
            Ok(ResolvedInstallDestination {
                norm_target_id: SHARED_TARGET_ID.to_string(),
                norm_client_id: String::new(),
                target_path: target.global_dir.join(&dir_name),
                project_root: None,
                junction_compatible: target.junction_compatible,
            })
        }
        SkillTargetKind::Client => {
            let trimmed_id = target_id.trim();
            if trimmed_id == SHARED_TARGET_ID {
                return Err(ZevanError::Validation(
                    "use targetKind `shared` for the shared directory".into(),
                ));
            }
            let target = find_skill_target(store, home_dir, trimmed_id)?;
            Ok(ResolvedInstallDestination {
                norm_target_id: target.id,
                norm_client_id: String::new(),
                target_path: target.global_dir.join(&dir_name),
                project_root: None,
                junction_compatible: target.junction_compatible,
            })
        }
        SkillTargetKind::Project => {
            let project_id = target_id.trim();
            let project_doc = snapshot.projects.get(project_id).ok_or_else(|| {
                ZevanError::NotFound(format!("registered project `{project_id}` not found"))
            })?;
            let project_root = PathBuf::from(&project_doc.data.root);
            if project_doc.data.root.trim().is_empty() || !project_root.is_dir() {
                return Err(ZevanError::Validation(format!(
                    "project `{project_id}` root directory does not exist"
                )));
            }
            let client_key = target_client_id
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or(SHARED_TARGET_ID);
            let target = find_skill_target(store, home_dir, client_key)?;
            let mut skill_parent = project_root.clone();
            for seg in target.project_rel_dir.split('/').filter(|s| !s.is_empty()) {
                skill_parent.push(seg);
            }
            Ok(ResolvedInstallDestination {
                norm_target_id: project_id.to_string(),
                norm_client_id: target.id,
                target_path: skill_parent.join(&dir_name),
                project_root: Some(project_root),
                junction_compatible: target.junction_compatible,
            })
        }
    }
}

/// Installs a skill into a global, client, or registered project target with conflict protection.
pub(crate) fn install_skill_to_target(
    store: &ZevanStore,
    snapshot: &ConfigSnapshot,
    store_dir: &Path,
    skills_cfg: &SkillsConfig,
    home_dir: &Path,
    input: InstallSkillTargetInput,
) -> ZevanResult<SkillInstallOutcome> {
    install_with_cleanup(
        store,
        snapshot,
        store_dir,
        skills_cfg,
        home_dir,
        input,
        |_, _, _| Ok(()),
    )
}

/// Runs migration verification and source staging before committing installation rows.
pub(crate) fn install_with_cleanup(
    store: &ZevanStore,
    snapshot: &ConfigSnapshot,
    store_dir: &Path,
    skills_cfg: &SkillsConfig,
    home_dir: &Path,
    input: InstallSkillTargetInput,
    prepare: impl FnOnce(&mut InstallChanges, &Path, &mut Vec<String>) -> ZevanResult<()>,
) -> ZevanResult<SkillInstallOutcome> {
    InstallBatch::default().apply(
        SkillOpsContext {
            store,
            snapshot,
            store_dir,
            skills_cfg,
            home_dir,
        },
        input,
        prepare,
    )
}

/// Removes a tracked installation link/copy and project `.git/info/exclude` rule without modifying library files.
pub(crate) fn uninstall_skill_from_target(
    store: &ZevanStore,
    snapshot: &ConfigSnapshot,
    skill_id: &str,
    target_kind: SkillTargetKind,
    target_id: &str,
    target_client_id: Option<&str>,
) -> ZevanResult<bool> {
    store.ensure_writable()?;
    let client_key = if target_kind == SkillTargetKind::Project {
        let raw = target_client_id
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(SHARED_TARGET_ID);
        canonical_target_id(raw)
    } else {
        ""
    };
    let canon_target_id = if target_kind == SkillTargetKind::Client {
        canonical_target_id(target_id)
    } else {
        target_id
    };
    let Some(rec) = store
        .list_skill_installs_for_skill(skill_id)?
        .into_iter()
        .find(|r| {
            r.target_kind == target_kind.as_str()
                && (r.target_id == canon_target_id || r.target_id == target_id)
                && (r.target_client_id == client_key
                    || canonical_target_id(&r.target_client_id) == client_key)
        })
    else {
        return Ok(false);
    };

    let target_path = PathBuf::from(&rec.target_path);
    let remaining_same_slot = store.list_all_skill_installs()?.into_iter().any(|other| {
        other.id != rec.id && same_install_slot(Path::new(&other.target_path), &target_path)
    });
    let project_root = (target_kind == SkillTargetKind::Project)
        .then(|| snapshot.projects.get(&rec.target_id))
        .flatten()
        .map(|p| Path::new(&p.data.root));
    let mut changes = InstallChanges::default();
    let result = (|| {
        if let Some(root) = project_root {
            changes
                .excludes
                .extend(apply_unreferenced_git_exclude_removal(
                    store,
                    snapshot,
                    root,
                    &target_path,
                    std::slice::from_ref(&rec.id),
                )?);
        }
        if !remaining_same_slot && !is_existing_install_git_tracked(project_root, &target_path)? {
            changes.move_aside(&target_path)?;
        }
        store.delete_skill_install(&rec.id)
    })();
    changes.finish(result)
}

/// Parameters for toggling installation across shared and non-shared-reading client targets.
pub(crate) struct ToggleAllClientsInput {
    pub skill_id: String,
    pub enable: bool,
    pub client_ids: Option<Vec<String>>,
    pub mode: Option<SkillInstallMode>,
}

/// Smart toggle for installing/removing across the shared directory + detected clients not reading shared.
pub(crate) fn toggle_all_clients_install(
    store: &ZevanStore,
    snapshot: &ConfigSnapshot,
    store_dir: &Path,
    skills_cfg: &SkillsConfig,
    home_dir: &Path,
    input: ToggleAllClientsInput,
) -> ZevanResult<ToggleAllClientsOutcome> {
    store.ensure_writable()?;
    let ToggleAllClientsInput {
        skill_id,
        enable,
        client_ids,
        mode,
    } = input;
    let skill_id = skill_id.as_str();
    if store.get_skill(skill_id)?.is_none() {
        return Err(ZevanError::NotFound(format!(
            "skill `{skill_id}` not found"
        )));
    }
    let targets = resolve_skill_targets(store, home_dir)?;
    let requested_set: Option<Vec<String>> =
        client_ids.map(|v| v.into_iter().map(|s| s.trim().to_string()).collect());

    let mut installed_targets = Vec::new();
    let mut removed_targets = Vec::new();
    let mut skipped_shared_readers = Vec::new();
    let mut conflicts = Vec::new();
    let mut fallback_reasons = Vec::new();

    if !enable {
        let installs: Vec<SkillInstallRecord> = store
            .list_skill_installs_for_skill(skill_id)?
            .into_iter()
            .filter(|rec| matches!(rec.target_kind.as_str(), "shared" | "client"))
            .collect();
        let all_installs = store.list_all_skill_installs()?;
        let mut changes = InstallChanges::default();
        let result = stage_install_cleanup(
            store,
            snapshot,
            &installs.iter().collect::<Vec<_>>(),
            &all_installs,
            None,
            &mut changes,
        )
        .and_then(|()| {
            store.delete_install_rows(&installs.iter().map(|r| r.id.clone()).collect::<Vec<_>>())
        });
        changes.finish(result)?;
        removed_targets.extend(installs.into_iter().map(|r| r.target_id));
        return Ok(ToggleAllClientsOutcome {
            enabled: false,
            installed_targets,
            removed_targets,
            skipped_shared_readers,
            conflicts,
            fallback_reasons,
        });
    }

    let shared_global_dir = targets
        .iter()
        .find(|t| t.target_kind == SkillTargetKind::Shared)
        .map(|t| t.global_dir.clone());
    let selected_targets: Vec<&ResolvedSkillTarget> = targets
        .iter()
        .filter(|t| {
            if t.target_kind == SkillTargetKind::Shared {
                return true;
            }
            if let Some(filter) = &requested_set {
                return filter.iter().any(|id| id == &t.id);
            }
            t.detected || t.is_custom || t.has_path_override
        })
        .collect();

    let mut batch = InstallBatch::default();
    for target in selected_targets {
        let aliases_shared = shared_global_dir
            .as_ref()
            .is_some_and(|shared| paths_overlap(&target.global_dir, shared));
        if target.target_kind == SkillTargetKind::Client
            && (target.reads_global_universal || aliases_shared)
        {
            skipped_shared_readers.push(target.id.clone());
            continue;
        }
        let outcome = batch.install(
            SkillOpsContext {
                store,
                snapshot,
                store_dir,
                skills_cfg,
                home_dir,
            },
            InstallSkillTargetInput {
                skill_id: skill_id.to_string(),
                target_kind: target.target_kind,
                target_id: target.id.clone(),
                target_client_id: None,
                mode,
                force_overwrite: false,
            },
        )?;
        if let Some(reason) = outcome.fallback_reason {
            fallback_reasons.push(format!("{}: {reason}", target.id));
        }
        if let Some(conflict) = outcome.conflict {
            conflicts.push(conflict);
        } else if outcome.ok {
            installed_targets.push(target.id.clone());
        }
    }

    Ok(ToggleAllClientsOutcome {
        enabled: true,
        installed_targets,
        removed_targets,
        skipped_shared_readers,
        conflicts,
        fallback_reasons,
    })
}

/// Repairs a broken link installation or re-syncs a stale copy installation from the library source.
pub(crate) fn repair_or_sync_install(
    store: &ZevanStore,
    snapshot: &ConfigSnapshot,
    store_dir: &Path,
    home_dir: &Path,
    install_id: &str,
    force_copy_sync: bool,
) -> ZevanResult<(ResolvedSkillInstall, Option<String>)> {
    store.ensure_writable()?;
    let rec = store
        .list_all_skill_installs()?
        .into_iter()
        .find(|r| r.id == install_id)
        .ok_or_else(|| ZevanError::NotFound(format!("skill install `{install_id}` not found")))?;
    let skill = store
        .get_skill(&rec.skill_id)?
        .ok_or_else(|| ZevanError::NotFound(format!("skill `{}` not found", rec.skill_id)))?;

    let library_dir = resolve_skill_payload_dir(store_dir, &skill.id, &skill.dir_name);
    if !library_dir.is_dir() {
        return Err(ZevanError::NotFound(format!(
            "library directory for skill `{}` is missing",
            skill.id
        )));
    }
    let requested_mode = if force_copy_sync {
        SkillInstallMode::Copy
    } else {
        parse_install_mode(&rec.mode)
    };
    let junction_compatible = find_skill_target(
        store,
        home_dir,
        if rec.target_client_id.is_empty() {
            &rec.target_id
        } else {
            &rec.target_client_id
        },
    )
    .map(|t| t.junction_compatible)
    .unwrap_or(true);
    let target_path = PathBuf::from(&rec.target_path);
    let project_root = if rec.target_kind == SkillTargetKind::Project.as_str() {
        snapshot
            .projects
            .get(&rec.target_id)
            .map(|p| PathBuf::from(&p.data.root))
            .filter(|root| !root.as_os_str().is_empty() && root.is_dir())
    } else {
        None
    };
    if is_existing_install_git_tracked(project_root.as_deref(), &target_path)? {
        return Err(ZevanError::Conflict(format!(
            "target path `{}` is tracked by Git and cannot be overwritten during repair/sync",
            rec.target_path
        )));
    }
    let lib_hash = collect_skill_tree(&library_dir)
        .map(|t| t.content_hash)
        .unwrap_or_else(|_| skill.content_hash.clone());
    let mut updated = rec;
    let mut changes = InstallChanges::default();
    let result = (|| {
        if let Some(root) = project_root.as_deref() {
            let change = if snapshot.config.data.skills.git_exclude {
                apply_git_info_exclude(root, &target_path, true)?.1
            } else {
                apply_unreferenced_git_exclude_removal(
                    store,
                    snapshot,
                    root,
                    &target_path,
                    std::slice::from_ref(&updated.id),
                )?
            };
            changes.excludes.extend(change);
        }
        if !same_install_slot(&library_dir, &target_path) {
            changes.move_aside(&target_path)?;
            changes.created = Some(target_path.clone());
        }
        let (actual_mode, fallback) = install_skill_target(
            &library_dir,
            &target_path,
            requested_mode,
            junction_compatible,
        )?;
        updated.mode = mode_as_str(actual_mode).to_string();
        updated.fallback_reason = fallback.map(|r| r.as_str().to_string());
        updated.content_hash = lib_hash.clone();
        updated.installed_at = now_unix_secs();
        store.update_skill_install_state(
            &updated.id,
            &updated.mode,
            updated.fallback_reason.as_deref(),
            &lib_hash,
            updated.installed_at,
        )
    })();
    changes.finish(result)?;
    let fallback_reason = updated.fallback_reason.clone();
    Ok((
        resolve_install_view(
            store,
            snapshot,
            home_dir,
            updated,
            &skill.dir_name,
            &lib_hash,
            &library_dir,
        ),
        fallback_reason,
    ))
}

#[cfg(test)]
mod tests;
