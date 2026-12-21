//! Filesystem exchange and database commit for a staged skill import.

use std::{
    collections::BTreeMap,
    fs,
    path::{Path, PathBuf},
};

use crate::{
    backup::DiffBucket,
    config::SkillInstallMode,
    error::{ZevanError, ZevanResult},
    secret::generate_uuid_v4,
    skills::{
        fs_links::install_skill_target,
        fs_util::{DirectorySwap, remove_dir_all_force, report_swap_failure},
        git_exclude::same_install_slot,
        install_health::mode_as_str,
    },
    store::{SkillBackupDbOp, SkillInstallRecord, ZevanStore, now_unix_secs},
};

pub(super) struct StagedDirSwap {
    pub(super) container_dir: PathBuf,
    pub(super) staged_container: PathBuf,
    pub(super) backup_container: PathBuf,
    pub(super) replace_existing: bool,
}

pub(super) struct PlannedInstallRebuild {
    pub(super) previous_record: SkillInstallRecord,
    pub(super) aliases: Vec<SkillInstallRecord>,
    pub(super) old_link_target: PathBuf,
    pub(super) new_lib_dir: PathBuf,
    pub(super) new_content_hash: String,
    pub(super) junction_compatible: bool,
}

/// Staged directories and database operations for a skill import.
pub(crate) struct StagedSkillsCommit {
    pub(super) store_dir: PathBuf,
    pub(super) created_store_dir: bool,
    pub(super) stage_root: Option<PathBuf>,
    pub(super) rollback_root: Option<PathBuf>,
    pub(super) swaps: Vec<StagedDirSwap>,
    pub(super) db_ops: Vec<SkillBackupDbOp>,
    pub(super) install_rebuilds: Vec<PlannedInstallRebuild>,
    pub(super) group_notes: BTreeMap<String, String>,
    pub(super) overwrite_group_notes: bool,
    pub(super) bucket: DiffBucket,
}

impl Drop for StagedSkillsCommit {
    fn drop(&mut self) {
        if let Some(dir) = &self.stage_root {
            let _ = remove_dir_all_force(dir);
        }
        if let Some(dir) = &self.rollback_root {
            let _ = fs::remove_dir(dir);
        }
        if self.created_store_dir {
            let _ = fs::remove_dir(&self.store_dir);
        }
    }
}

pub(super) fn changed_install_target(target: &Path) -> ZevanError {
    ZevanError::Conflict(format!(
        "installed skill link changed at `{}`; cannot overwrite its target slot",
        target.display()
    ))
}

impl PlannedInstallRebuild {
    /// Stages the replacement and preserves the original link for rollback.
    fn rebuild(
        &self,
        swaps: &mut Vec<DirectorySwap>,
        rename: &mut impl FnMut(&Path, &Path) -> std::io::Result<()>,
    ) -> ZevanResult<Vec<SkillInstallRecord>> {
        let target = Path::new(&self.previous_record.target_path);
        if fs::read_link(target).ok().as_ref() != Some(&self.old_link_target) {
            return Err(changed_install_target(target));
        }
        for alias in &self.aliases {
            let path = Path::new(&alias.target_path);
            if !same_install_slot(target, path) {
                return Err(changed_install_target(path));
            }
        }
        let id = generate_uuid_v4();
        let stage = target.with_file_name(format!(".backup-link-stage-{id}"));
        let backup = target.with_file_name(format!(".backup-link-old-{id}"));
        let mut swap = DirectorySwap::new(target.to_path_buf(), stage.clone(), backup);
        let (mode, fallback) = install_skill_target(
            &self.new_lib_dir,
            &stage,
            SkillInstallMode::Link,
            self.junction_compatible,
        )?;
        let result = swap.apply(rename, |old| {
            if old.and_then(|path| fs::read_link(path).ok()).as_ref() != Some(&self.old_link_target)
            {
                return Err(changed_install_target(target));
            }
            Ok(())
        });
        swaps.push(swap);
        result?;

        let installed_at = now_unix_secs();
        let fallback_reason = fallback.map(|r| r.as_str().to_string());
        Ok(std::iter::once(&self.previous_record)
            .chain(&self.aliases)
            .cloned()
            .map(|mut record| {
                record.mode = mode_as_str(mode).to_string();
                record.fallback_reason = fallback_reason.clone();
                record.content_hash = self.new_content_hash.clone();
                record.installed_at = installed_at;
                record
            })
            .collect())
    }
}

impl StagedSkillsCommit {
    /// Commits staged directories, managed links, and metadata together.
    pub(crate) fn commit(self, store: &ZevanStore) -> ZevanResult<DiffBucket> {
        self.commit_with_rename(store, |from, to| fs::rename(from, to))
    }

    /// Applies exchanges through the supplied filesystem rename operation.
    pub(super) fn commit_with_rename(
        mut self,
        store: &ZevanStore,
        mut rename: impl FnMut(&Path, &Path) -> std::io::Result<()>,
    ) -> ZevanResult<DiffBucket> {
        if self.db_ops.is_empty() && self.group_notes.is_empty() {
            return Ok(std::mem::take(&mut self.bucket));
        }
        if let Some(root) = &self.rollback_root {
            fs::create_dir(root)?;
        }

        let mut applied = Vec::with_capacity(self.swaps.len() + self.install_rebuilds.len());
        let result = (|| -> ZevanResult<()> {
            for swap in &self.swaps {
                let mut exchange = DirectorySwap::new(
                    swap.container_dir.clone(),
                    swap.staged_container.clone(),
                    swap.backup_container.clone(),
                );
                let result = exchange.apply(&mut rename, |old| {
                    if old.is_some() && !swap.replace_existing {
                        return Err(ZevanError::Conflict(format!(
                            "backup import destination `{}` became occupied",
                            swap.container_dir.display()
                        )));
                    }
                    Ok(())
                });
                applied.push(exchange);
                result?;
            }
            let mut installs = Vec::new();
            for rebuild in &self.install_rebuilds {
                installs.extend(rebuild.rebuild(&mut applied, &mut rename)?);
            }
            store.apply_skills_backup_with_installs(
                &self.db_ops,
                &installs,
                &self.group_notes,
                self.overwrite_group_notes,
            )?;
            Ok(())
        })();

        if let Err(err) = result {
            let failures = applied
                .iter_mut()
                .rev()
                .filter_map(|swap| swap.rollback(&mut rename).err())
                .collect();
            return Err(report_swap_failure(err, failures));
        }
        for swap in applied {
            swap.finish();
        }
        self.created_store_dir = false;
        Ok(std::mem::take(&mut self.bucket))
    }
}
