//! Installation rows shared only within a serialized mutation. Recheck live slot identities.
use super::*;
use std::collections::HashMap;

#[derive(Default)]
pub(crate) struct InstallBatch {
    rows: Vec<SkillInstallRecord>,
    parents: HashMap<PathBuf, Vec<usize>>,
    loaded: bool,
}

impl InstallBatch {
    fn load(&mut self, store: &ZevanStore) -> ZevanResult<()> {
        if !self.loaded {
            self.rows = store.list_all_skill_installs()?;
            self.index();
            self.loaded = true;
        }
        Ok(())
    }
    fn index(&mut self) {
        self.parents.clear();
        for (i, row) in self.rows.iter().enumerate() {
            let parent = Path::new(&row.target_path)
                .parent()
                .unwrap_or(Path::new(""));
            self.parents.entry(parent.into()).or_default().push(i);
        }
    }
    fn candidates(&self, target: &Path, inspected: &Path) -> Vec<&SkillInstallRecord> {
        let a = resolve_slot_path(target);
        let b = resolve_slot_path(inspected);
        // No on-disk aliases can point at an absent leaf. For occupied slots,
        // retain the identity checks even for different spellings.
        let absent = target == inspected
            && fs::symlink_metadata(target)
                .is_err_and(|e| e.kind() == std::io::ErrorKind::NotFound);
        let mut indices = Vec::new();
        for (parent, rows) in &self.parents {
            let resolved = crate::skills::fs_links::resolve_parent_symlinks(parent);
            // Unix hard links can alias a slot across parents. Preserve the full identity check.
            if cfg!(not(any(windows, target_os = "macos")))
                || !parent.is_absolute()
                || Some(resolved.as_path()) == a.parent()
                || Some(resolved.as_path()) == b.parent()
                || parent.as_os_str().is_empty()
            {
                if absent {
                    indices.extend(rows.iter().copied().filter(|&i| {
                        Path::new(&self.rows[i].target_path).file_name() == target.file_name()
                    }));
                } else {
                    indices.extend_from_slice(rows);
                }
            }
        }
        indices.sort_unstable();
        indices.into_iter().map(|i| &self.rows[i]).collect()
    }
    fn committed(&mut self, rec: &SkillInstallRecord, superseded: &[String]) {
        if superseded.is_empty() && !self.rows.iter().any(|row| row.id == rec.id) {
            let parent = Path::new(&rec.target_path)
                .parent()
                .unwrap_or(Path::new(""));
            self.parents
                .entry(parent.into())
                .or_default()
                .push(self.rows.len());
            self.rows.push(rec.clone());
        } else {
            self.rows
                .retain(|row| !superseded.contains(&row.id) && row.id != rec.id);
            self.rows.push(rec.clone());
            self.index();
        }
    }
    pub(crate) fn install(
        &mut self,
        ctx: SkillOpsContext<'_>,
        input: InstallSkillTargetInput,
    ) -> ZevanResult<SkillInstallOutcome> {
        let out = self.apply(ctx, input, |_, _, _| Ok(()));
        if out.is_err() {
            self.loaded = false;
        }
        out
    }
}

impl InstallBatch {
    pub(super) fn apply(
        &mut self,
        ctx: SkillOpsContext<'_>,
        input: InstallSkillTargetInput,
        prepare: impl FnOnce(&mut InstallChanges, &Path, &mut Vec<String>) -> ZevanResult<()>,
    ) -> ZevanResult<SkillInstallOutcome> {
        let SkillOpsContext {
            store,
            snapshot,
            store_dir,
            skills_cfg,
            home_dir,
        } = ctx;
        store.ensure_writable()?;
        let skill = store
            .get_skill(&input.skill_id)?
            .ok_or_else(|| ZevanError::NotFound(format!("skill `{}` not found", input.skill_id)))?;
        let library_dir = resolve_skill_payload_dir(store_dir, &skill.id, &skill.dir_name);
        if !library_dir.is_dir() {
            return Err(ZevanError::NotFound(format!(
                "library directory for skill `{}` is missing on disk",
                skill.id
            )));
        }

        let ResolvedInstallDestination {
            norm_target_id,
            norm_client_id,
            target_path,
            project_root: project_root_opt,
            junction_compatible,
        } = resolve_install_destination(
            store,
            snapshot,
            home_dir,
            input.target_kind,
            &input.target_id,
            input.target_client_id.as_deref(),
            &skill.dir_name,
        )?;
        let collision_on_disk = find_install_collision(&target_path)?;
        let inspected_path = collision_on_disk.as_deref().unwrap_or(&target_path);
        let project_root = project_root_opt.as_deref();
        let is_git_tracked = is_install_target_git_tracked(project_root, &target_path)?
            || (inspected_path != target_path
                && is_install_target_git_tracked(project_root, inspected_path)?);

        self.load(store)?;
        let all_installs = &self.rows;
        let exact_existing = all_installs.iter().find(|r| {
            r.skill_id == skill.id
                && r.target_kind == input.target_kind.as_str()
                && r.target_id == norm_target_id
                && canonical_target_id(&r.target_client_id) == canonical_target_id(&norm_client_id)
        });
        let slot_installs: Vec<_> = self
            .candidates(&target_path, inspected_path)
            .into_iter()
            .filter(|r| {
                let path = Path::new(&r.target_path);
                same_install_slot(path, &target_path) || same_install_slot(path, inspected_path)
            })
            .collect();
        let occupying_same_skill = slot_installs.iter().find(|r| {
            r.skill_id == skill.id
                && match input.target_kind {
                    SkillTargetKind::Client => {
                        r.target_kind == SkillTargetKind::Shared.as_str()
                            || exact_existing.is_some_and(|existing| existing.id == r.id)
                    }
                    SkillTargetKind::Project => {
                        r.target_kind == SkillTargetKind::Project.as_str()
                            && r.target_id == norm_target_id
                    }
                    SkillTargetKind::Shared => r.target_kind == SkillTargetKind::Shared.as_str(),
                }
        });
        let exact_occupied = fs::symlink_metadata(&target_path).is_ok();
        let disk_occupied = exact_occupied || collision_on_disk.is_some();
        let owned_by_other_skill = slot_installs.iter().any(|r| r.skill_id != skill.id);
        let promoting_client_to_shared = exact_existing.is_none()
            && input.target_kind == SkillTargetKind::Shared
            && !slot_installs.is_empty()
            && slot_installs.iter().all(|r| {
                r.skill_id == skill.id && r.target_kind == SkillTargetKind::Client.as_str()
            });
        if !input.force_overwrite
            && (is_git_tracked
                || (disk_occupied && occupying_same_skill.is_none() && !promoting_client_to_shared)
                || owned_by_other_skill)
        {
            let (existing_hash, existing_file_count) = collect_skill_tree_sanitized(inspected_path)
                .map(|t| (Some(t.content_hash), t.file_count))
                .unwrap_or((None, 0));
            return Ok(SkillInstallOutcome {
                ok: false,
                install: None,
                fallback_reason: None,
                backup_snapshot_id: None,
                conflict: Some(SkillInstallConflict {
                    skill_id: skill.id,
                    target_kind: input.target_kind.as_str().to_string(),
                    target_id: norm_target_id,
                    target_client_id: norm_client_id,
                    target_path: format_posix_path(inspected_path),
                    dir_name: skill.dir_name,
                    existing_hash,
                    existing_file_count,
                    git_tracked: is_git_tracked,
                }),
            });
        }

        if is_git_tracked {
            return Err(ZevanError::Conflict(format!(
                "target path `{}` is tracked by Git and cannot be overwritten",
                inspected_path.display()
            )));
        }

        let existing = exact_existing.or(occupying_same_skill.copied());
        let mut superseded: Vec<String> = slot_installs
            .into_iter()
            .filter(|other| {
                other.skill_id != skill.id
                    || match input.target_kind {
                        SkillTargetKind::Shared | SkillTargetKind::Client => {
                            matches!(other.target_kind.as_str(), "shared" | "client")
                        }
                        SkillTargetKind::Project => {
                            other.target_kind == "project" && other.target_id == norm_target_id
                        }
                    }
            })
            .filter(|other| !existing.is_some_and(|existing| existing.id == other.id))
            .map(|other| other.id.clone())
            .collect();
        let mut rec = existing.cloned().unwrap_or_else(|| SkillInstallRecord {
            id: format!("inst-{}", generate_uuid_v4()),
            skill_id: skill.id.clone(),
            target_kind: input.target_kind.as_str().to_string(),
            target_id: norm_target_id,
            target_client_id: norm_client_id,
            target_path: String::new(),
            mode: String::new(),
            fallback_reason: None,
            content_hash: String::new(),
            installed_at: 0,
        });
        // Keep the installed identity when another client aliases the same directory
        rec.target_path = format_posix_path(&target_path);
        let previous_path = existing
            .map(|r| Path::new(&r.target_path))
            .filter(|old| *old != target_path);
        let old_path = previous_path.filter(|old| {
            !same_install_slot(old, &target_path) && !same_install_slot(old, inspected_path)
        });
        if let Some(old) = old_path {
            let old_resolved = resolve_slot_path(old);
            let new_resolved = resolve_slot_path(&target_path);
            if old_resolved.starts_with(&new_resolved) || new_resolved.starts_with(&old_resolved) {
                return Err(ZevanError::Conflict(
                    "old and new skill install directories overlap".into(),
                ));
            }
        }

        let lib_hash = collect_skill_tree(&library_dir)
            .map(|t| t.content_hash)
            .unwrap_or_else(|_| skill.content_hash.clone());
        let backup_snapshot_id = if input.force_overwrite
            && let Some(collision) = collision_on_disk.as_deref()
        {
            capture_overwrite_snapshot_if_needed(
                store,
                store_dir,
                &OverwriteSnapshotTarget {
                    skill_id: &skill.id,
                    library_dir: &library_dir,
                    lib_hash: &lib_hash,
                    collision_path: collision,
                    target_kind: input.target_kind,
                    norm_target_id: &rec.target_id,
                    norm_client_id: &rec.target_client_id,
                },
            )?
        } else {
            None
        };
        let mut changes = InstallChanges::default();
        let result = (|| {
            if let Some(root) = project_root {
                if let Some(old) = previous_path {
                    let mut skipped = superseded.clone();
                    skipped.push(rec.id.clone());
                    changes
                        .excludes
                        .extend(apply_unreferenced_git_exclude_removal(
                            store, snapshot, root, old, &skipped,
                        )?);
                }
                if skills_cfg.git_exclude {
                    changes
                        .excludes
                        .extend(apply_git_info_exclude(root, &target_path, true)?.1);
                }
            }
            if let Some(old) = old_path
                && !all_installs
                    .iter()
                    .any(|r| r.id != rec.id && same_install_slot(Path::new(&r.target_path), old))
                && !is_existing_install_git_tracked(project_root, old)?
                && !same_install_slot(&library_dir, old)
            {
                changes.move_aside(old)?;
            }
            if !same_install_slot(&library_dir, &target_path) {
                if let Some(collision) = collision_on_disk.as_deref() {
                    if same_install_slot(&library_dir, collision) {
                        return Err(ZevanError::Conflict(
                            "install would replace its library directory".into(),
                        ));
                    }
                    changes.move_aside(collision)?;
                }
                changes.created = Some(target_path.clone());
            }
            let (actual_mode, fallback) = install_skill_target(
                &library_dir,
                &target_path,
                input.mode.unwrap_or(skills_cfg.default_install_mode),
                junction_compatible,
            )?;
            rec.mode = mode_as_str(actual_mode).to_string();
            rec.fallback_reason = fallback.map(|r| r.as_str().to_string());
            rec.content_hash = lib_hash.clone();
            rec.installed_at = now_unix_secs();
            prepare(&mut changes, &target_path, &mut superseded)?;
            rec.id = store.replace_skill_install(&rec, &superseded)?;
            Ok(())
        })();
        changes.finish(result)?;
        self.committed(&rec, &superseded);
        let fallback_reason = rec.fallback_reason.clone();
        crate::skills::catalog::invalidate_external_skill_stat_cache(&target_path);
        if let Some(collision) = collision_on_disk.as_deref() {
            crate::skills::catalog::invalidate_external_skill_stat_cache(collision);
        }

        Ok(SkillInstallOutcome {
            ok: true,
            install: Some(resolve_install_view(
                store,
                snapshot,
                home_dir,
                rec,
                &skill.dir_name,
                &lib_hash,
                &library_dir,
            )),
            fallback_reason,
            conflict: None,
            backup_snapshot_id,
        })
    }
}
