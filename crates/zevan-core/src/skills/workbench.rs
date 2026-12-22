//! Central skill library lifecycle, listing, metadata refresh, tag resolution, and deletion.

mod admission;

use std::{
    collections::{HashMap, HashSet},
    path::{Path, PathBuf},
};

#[cfg(test)]
pub(crate) use self::admission::allocate_internal_skill_id;
pub(crate) use self::admission::{
    AdmitLibrarySkillSpec, CommitImportSelection, admit_dir_into_library,
    commit_staged_skill_imports, create_blank_library_skill, inspect_local_skills_dir,
    inspect_skill_archive_bytes,
};

#[cfg(test)]
pub(crate) use super::git_sync::pull_git_skill_upstream_update;

use crate::{
    config::{ConfigSnapshot, SkillInstallMode},
    error::{ZevanError, ZevanResult},
    skills::{
        frontmatter::extract_frontmatter_from_files,
        fs_util::{
            CollectedSkillFile, collect_skill_tree, collect_skill_tree_sanitized,
            format_posix_path, resolve_skill_payload_dir,
        },
        install_health::{
            GitProbeScope, ResolvedSkillInstall, SkillInstallHealth, SkillScopeIndex,
            evaluate_install_health, parse_install_mode, resolve_install_view_with_context,
        },
        installer::{InstallChanges, stage_install_cleanup},
        installer::{SyncStaleOutcome, repair_or_sync_install},
        registry::{ResolvedSkillTarget, SkillTargetKind},
        versions::{is_skill_disk_stat_cached, record_skill_disk_stat_cache},
    },
    store::{
        SkillContentUpdate, SkillRecord, SkillTagRecord, SkillVersionRecord, ZevanStore,
        now_unix_secs,
    },
};

/// Enriched library skill summary for cards, list rows, and client cross-referencing.
#[derive(Debug, Clone)]
pub(crate) struct LibrarySkillSummary {
    pub logo_id: Option<String>,
    pub record: SkillRecord,
    pub library_dir: String,
    pub tags: Vec<SkillTagRecord>,
    pub installs: Vec<ResolvedSkillInstall>,
    pub has_stale_copy: bool,
    pub has_broken_link: bool,
}

/// Complete library skill detail view including files tree and version history.
#[derive(Debug, Clone)]
pub(crate) struct LibrarySkillDetail {
    pub summary: LibrarySkillSummary,
    pub files: Vec<CollectedSkillFile>,
    pub total_size_bytes: u64,
    pub versions: Vec<SkillVersionRecord>,
}

/// Recomputes live library hash on disk only when file metadata changed and syncs DB metadata.
pub(crate) fn refresh_library_skill_from_disk(
    store: &ZevanStore,
    store_dir: &Path,
    record: &mut SkillRecord,
) -> ZevanResult<PathBuf> {
    Ok(refresh_library_skill_from_disk_inner(store, store_dir, record)?.0)
}

fn refresh_library_skill_from_disk_inner(
    store: &ZevanStore,
    store_dir: &Path,
    record: &mut SkillRecord,
) -> ZevanResult<(PathBuf, bool)> {
    let payload_dir = resolve_skill_payload_dir(store_dir, &record.id, &record.dir_name);
    if !payload_dir.is_dir() {
        return Ok((payload_dir, false));
    }
    if is_skill_disk_stat_cached(&payload_dir, &record.id, &record.content_hash) {
        return Ok((payload_dir, false));
    }
    let Ok(tree) = collect_skill_tree(&payload_dir) else {
        return Ok((payload_dir, false));
    };
    if tree.content_hash != record.content_hash {
        let fm = extract_frontmatter_from_files(&tree.files);
        let next_display = match fm.name.filter(|s| !s.trim().is_empty()) {
            Some(name) if name == record.dir_name && !record.display_name.is_empty() => {
                record.display_name.clone()
            }
            Some(name) => name,
            None => record.display_name.clone(),
        };
        let next_desc = fm.description.unwrap_or_default();
        let now = now_unix_secs();
        if !store.is_read_only() {
            let changed = store.update_skill_disk_sync(&SkillContentUpdate {
                id: &record.id,
                display_name: &next_display,
                description: &next_desc,
                content_hash: &tree.content_hash,
                updated_at: now,
            })?;
            if !changed {
                let persisted = store
                    .get_skill(&record.id)?
                    .filter(|r| r.content_hash == tree.content_hash)
                    .ok_or(ZevanError::RevisionConflict)?;
                *record = persisted;
                record_skill_disk_stat_cache(&payload_dir, &record.id, &record.content_hash);
                return Ok((payload_dir, true));
            }
        }
        record.display_name = next_display;
        record.description = next_desc;
        record.content_hash = tree.content_hash;
        record.updated_at = now;
    }
    record_skill_disk_stat_cache(&payload_dir, &record.id, &record.content_hash);
    Ok((payload_dir, true))
}

/// Lists all library skills using pre-resolved targets and a single shared scope directory index.
pub(crate) fn list_library_skills_with_targets(
    store: &ZevanStore,
    snapshot: &ConfigSnapshot,
    store_dir: &Path,
    targets: &[ResolvedSkillTarget],
) -> ZevanResult<Vec<LibrarySkillSummary>> {
    let mut skills = store.list_skills()?;
    let logos = store.skill_logo_index();
    let tag_links = store.list_all_skill_tag_links()?;
    let installs = store.list_all_skill_installs()?;
    let referenced_projects: HashSet<String> = installs
        .iter()
        .filter(|inst| inst.target_kind == SkillTargetKind::Project.as_str())
        .map(|inst| inst.target_id.clone())
        .collect();
    let git_scope = if referenced_projects.is_empty() {
        GitProbeScope::None
    } else {
        GitProbeScope::Projects(&referenced_projects)
    };
    let scope_index = SkillScopeIndex::build(targets, snapshot, git_scope);

    let mut payload_dirs: HashMap<String, PathBuf> = HashMap::with_capacity(skills.len());
    for skill in &mut skills {
        let payload = refresh_library_skill_from_disk(store, store_dir, skill)?;
        payload_dirs.insert(skill.id.clone(), payload);
    }

    let mut tags_by_skill: HashMap<String, Vec<SkillTagRecord>> = HashMap::new();
    for (skill_id, tag) in tag_links {
        tags_by_skill.entry(skill_id).or_default().push(tag);
    }

    let mut installs_by_skill: HashMap<String, Vec<ResolvedSkillInstall>> = HashMap::new();
    let skill_map: HashMap<&str, &SkillRecord> =
        skills.iter().map(|s| (s.id.as_str(), s)).collect();
    for inst in installs {
        if let Some(skill) = skill_map.get(inst.skill_id.as_str()) {
            let lib_dir = payload_dirs.get(&skill.id).cloned().unwrap_or_else(|| {
                resolve_skill_payload_dir(store_dir, &skill.id, &skill.dir_name)
            });
            let resolved = resolve_install_view_with_context(
                targets,
                &scope_index,
                snapshot,
                inst,
                &skill.dir_name,
                &skill.content_hash,
                &lib_dir,
            );
            installs_by_skill
                .entry(skill.id.clone())
                .or_default()
                .push(resolved);
        }
    }

    Ok(skills
        .into_iter()
        .map(|record| {
            let library_dir = format_posix_path(
                payload_dirs
                    .get(&record.id)
                    .map(PathBuf::as_path)
                    .unwrap_or(store_dir),
            );
            let tags = tags_by_skill.remove(&record.id).unwrap_or_default();
            let resolved_installs = installs_by_skill.remove(&record.id).unwrap_or_default();
            let has_stale_copy = resolved_installs
                .iter()
                .any(|i| i.health == SkillInstallHealth::Stale);
            let has_broken_link = resolved_installs
                .iter()
                .any(|i| i.health == SkillInstallHealth::Broken);
            LibrarySkillSummary {
                logo_id: logos.get(&record),
                record,
                library_dir,
                tags,
                installs: resolved_installs,
                has_stale_copy,
                has_broken_link,
            }
        })
        .collect())
}

/// Returns complete detail for a single library skill using pre-resolved targets.
pub(crate) fn get_library_skill_detail_with_targets(
    store: &ZevanStore,
    snapshot: &ConfigSnapshot,
    store_dir: &Path,
    targets: &[ResolvedSkillTarget],
    skill_id: &str,
) -> ZevanResult<LibrarySkillDetail> {
    let mut record = store
        .get_skill(skill_id)?
        .ok_or_else(|| ZevanError::NotFound(format!("skill `{skill_id}` not found")))?;
    let library_path = refresh_library_skill_from_disk(store, store_dir, &mut record)?;
    if !library_path.is_dir() {
        return Err(ZevanError::NotFound(format!(
            "skill directory `{}` is missing on disk",
            library_path.display()
        )));
    }
    let installs = store.list_skill_installs_for_skill(&record.id)?;
    let referenced_projects: HashSet<String> = installs
        .iter()
        .filter(|inst| inst.target_kind == SkillTargetKind::Project.as_str())
        .map(|inst| inst.target_id.clone())
        .collect();
    let git_scope = if referenced_projects.is_empty() {
        GitProbeScope::None
    } else {
        GitProbeScope::Projects(&referenced_projects)
    };
    let scope_index = SkillScopeIndex::build(targets, snapshot, git_scope);
    let tags = store.list_tags_for_skill(&record.id)?;
    let installs = installs
        .into_iter()
        .map(|inst| {
            resolve_install_view_with_context(
                targets,
                &scope_index,
                snapshot,
                inst,
                &record.dir_name,
                &record.content_hash,
                &library_path,
            )
        })
        .collect::<Vec<_>>();
    let has_stale_copy = installs
        .iter()
        .any(|i| i.health == SkillInstallHealth::Stale);
    let has_broken_link = installs
        .iter()
        .any(|i| i.health == SkillInstallHealth::Broken);
    let tree = collect_skill_tree_sanitized(&library_path)?;
    let versions = store.list_skill_versions(&record.id)?;

    Ok(LibrarySkillDetail {
        summary: LibrarySkillSummary {
            logo_id: store.skill_logo_id(&record),
            record,
            library_dir: format_posix_path(&library_path),
            tags,
            installs,
            has_stale_copy,
            has_broken_link,
        },
        files: tree.files,
        total_size_bytes: tree.total_bytes,
        versions,
    })
}

/// Resolves user-supplied tag IDs or tag names into canonical `skill_tags.id` values.
pub(crate) fn resolve_skill_tag_ids(
    store: &ZevanStore,
    names_or_ids: &[String],
    create_missing: bool,
) -> ZevanResult<Vec<String>> {
    let existing = store.list_skill_tags()?;
    let mut out = Vec::new();
    let now = now_unix_secs();
    for raw in names_or_ids {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            continue;
        }
        let id = if let Some((tag, _)) = existing
            .iter()
            .find(|(t, _)| t.id == trimmed || t.name.eq_ignore_ascii_case(trimmed))
        {
            tag.id.clone()
        } else if create_missing {
            store.create_or_get_skill_tag(trimmed, now)?.id
        } else {
            continue;
        };
        if !out.contains(&id) {
            out.push(id);
        }
    }
    Ok(out)
}

/// Removes a library skill, unlinks/deletes all managed installations, clears `.git/info/exclude`, and drops DB rows.
pub(crate) fn delete_library_skill_with_cleanup(
    store: &ZevanStore,
    snapshot: &ConfigSnapshot,
    store_dir: &Path,
    skill_id: &str,
) -> ZevanResult<()> {
    store.ensure_writable()?;
    let skill = store
        .get_skill(skill_id)?
        .ok_or_else(|| ZevanError::NotFound(format!("skill `{skill_id}` not found")))?;
    let installs = store.list_skill_installs_for_skill(&skill.id)?;
    let all_installs = store.list_all_skill_installs()?;
    let installs: Vec<_> = installs.iter().collect();
    let mut changes = InstallChanges::default();
    let result = (|| {
        stage_install_cleanup(
            store,
            snapshot,
            &installs,
            &all_installs,
            None,
            &mut changes,
        )?;
        changes.stage_path(&store_dir.join(&skill.id), false)?;
        if !store.delete_skill(&skill.id)? {
            return Err(ZevanError::Conflict(format!("skill {skill_id} changed")));
        }
        Ok(())
    })();
    changes.finish(result)
}

/// Synchronizes all stale `copy` installations across a single skill or the entire library.
pub(crate) fn sync_all_stale_installs(
    store: &ZevanStore,
    snapshot: &ConfigSnapshot,
    store_dir: &Path,
    home_dir: &Path,
    skill_id_filter: Option<&str>,
) -> ZevanResult<SyncStaleOutcome> {
    let skills = match skill_id_filter {
        Some(id) => store.get_skill(id)?.into_iter().collect(),
        None => store.list_skills()?,
    };
    let mut synced_install_ids = Vec::new();
    let mut errors = Vec::new();

    for mut skill in skills {
        let library_dir = refresh_library_skill_from_disk(store, store_dir, &mut skill)?;
        let installs = store.list_skill_installs_for_skill(&skill.id)?;
        for rec in installs {
            if parse_install_mode(&rec.mode) != SkillInstallMode::Copy {
                continue;
            }
            if evaluate_install_health(&rec, &skill.content_hash, &library_dir)
                == SkillInstallHealth::Stale
            {
                match repair_or_sync_install(store, snapshot, store_dir, home_dir, &rec.id, true) {
                    Ok(_) => synced_install_ids.push(rec.id),
                    Err(err) => errors.push(format!("{}: {err}", rec.id)),
                }
            }
        }
    }

    Ok(SyncStaleOutcome {
        synced_count: synced_install_ids.len(),
        synced_install_ids,
        errors,
    })
}

#[cfg(test)]
mod tests;
