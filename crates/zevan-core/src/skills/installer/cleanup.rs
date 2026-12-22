//! Compensates filesystem and Git exclude changes during installation cleanup.

use std::{collections::HashSet, path::Path};

use super::InstallChanges;
use crate::{
    config::ConfigSnapshot,
    error::{ZevanError, ZevanResult},
    skills::git_exclude::{
        apply_unreferenced_git_exclude_removal, is_existing_install_git_tracked, same_install_slot,
    },
    store::{SkillInstallRecord, ZevanStore},
};

/// Applies cleanup to a project's tracked installations and commits their row removal.
pub(crate) fn cleanup_project_skill_installs(
    store: &ZevanStore,
    snapshot: &ConfigSnapshot,
    project_id: &str,
    project_root: Option<&Path>,
) -> ZevanResult<usize> {
    let cleanup = prepare_project_skill_cleanup(store, snapshot, project_id, project_root)?;
    let count = cleanup.installs.len();
    cleanup.finish(store, project_id, || Ok(count))
}

/// Holds reversible project installation changes until the caller persists the manifest.
pub(crate) struct StagedProjectSkillCleanup {
    changes: InstallChanges,
    installs: Vec<SkillInstallRecord>,
}

impl StagedProjectSkillCleanup {
    /// Removes installation rows before persisting the manifest and compensates failed writes.
    pub(crate) fn finish<T>(
        self,
        store: &ZevanStore,
        project_id: &str,
        persist_manifest: impl FnOnce() -> ZevanResult<T>,
    ) -> ZevanResult<T> {
        if let Err(err) = store.delete_skill_installs_for_project(project_id) {
            return self.changes.finish(Err(err));
        }
        let result = persist_manifest().map_err(|err| {
            let mut failures = Vec::new();
            for install in &self.installs {
                if let Err(restore_err) = store.upsert_skill_install(install) {
                    failures.push(format!("restore install `{}`: {restore_err}", install.id));
                }
            }
            if failures.is_empty() {
                err
            } else {
                ZevanError::Internal(format!(
                    "{err}; installation metadata rollback failed: {}",
                    failures.join("; ")
                ))
            }
        });
        self.changes.finish(result)
    }
}

/// Stages only installations registered for the project before its manifest changes.
pub(crate) fn prepare_project_skill_cleanup(
    store: &ZevanStore,
    snapshot: &ConfigSnapshot,
    project_id: &str,
    project_root: Option<&Path>,
) -> ZevanResult<StagedProjectSkillCleanup> {
    store.ensure_writable()?;
    let installs = store.list_skill_installs_for_target("project", project_id)?;
    let all_installs = store.list_all_skill_installs()?;
    let mut changes = InstallChanges::default();
    let result = stage_install_cleanup(
        store,
        snapshot,
        &installs.iter().collect::<Vec<_>>(),
        &all_installs,
        project_root,
        &mut changes,
    );
    if let Err(err) = result {
        return changes.finish(Err(err));
    }
    Ok(StagedProjectSkillCleanup { changes, installs })
}

/// Cleans paths and exclude rules for an installation batch, compensating any failed cleanup.
pub(in crate::skills) fn cleanup_skill_install_paths(
    store: &ZevanStore,
    snapshot: &ConfigSnapshot,
    installs: &[&SkillInstallRecord],
    all_installs: &[SkillInstallRecord],
    previous_project_root: Option<&Path>,
) -> ZevanResult<()> {
    let mut changes = InstallChanges::default();
    let result = stage_install_cleanup(
        store,
        snapshot,
        installs,
        all_installs,
        previous_project_root,
        &mut changes,
    );
    changes.finish(result)
}

/// Records reversible changes for all unshared installation paths and their managed exclude rules.
pub(in crate::skills) fn stage_install_cleanup(
    store: &ZevanStore,
    snapshot: &ConfigSnapshot,
    installs: &[&SkillInstallRecord],
    all_installs: &[SkillInstallRecord],
    previous_project_root: Option<&Path>,
    changes: &mut InstallChanges,
) -> ZevanResult<()> {
    let skip_ids: Vec<_> = installs.iter().map(|i| i.id.clone()).collect();
    let skip_set: HashSet<_> = skip_ids.iter().map(String::as_str).collect();
    let mut unshared_paths = Vec::new();
    for inst in installs {
        let path = Path::new(&inst.target_path);
        let root = if inst.target_kind == "project" {
            previous_project_root.or_else(|| {
                snapshot
                    .projects
                    .get(&inst.target_id)
                    .filter(|proj| !proj.data.root.trim().is_empty())
                    .map(|proj| Path::new(&proj.data.root))
            })
        } else {
            None
        };
        if let Some(root) = root {
            changes
                .excludes
                .extend(apply_unreferenced_git_exclude_removal(
                    store, snapshot, root, path, &skip_ids,
                )?);
        }
        let shared = all_installs.iter().any(|other| {
            !skip_set.contains(other.id.as_str())
                && same_install_slot(Path::new(&other.target_path), path)
        });
        if !shared && !is_existing_install_git_tracked(root, path)? {
            unshared_paths.push(path);
        }
    }
    for path in unshared_paths {
        changes.move_aside(path)?;
    }
    Ok(())
}
