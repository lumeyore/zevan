//! Adoption workflows, library-target drift resolution, unmanaged preview, and OS Trash cleanup.

use std::{
    collections::HashSet,
    fs,
    path::{Component, Path, PathBuf},
};

use crate::{
    config::{ConfigSnapshot, SkillInstallMode, SkillsConfig},
    error::{ZevanError, ZevanResult},
    skills::{
        catalog::{collect_cached_hashes, invalidate_external_skill_stat_cache},
        diff::{SkillFileDiff, compare_collected_file_sets},
        frontmatter::extract_frontmatter_from_files,
        fs_links::{link_points_to, paths_overlap, same_target_slot},
        fs_util::{
            build_version_snapshot_records, collect_skill_tree_sanitized,
            copy_skill_dir_sanitized_tree, find_skill_md_path, format_posix_path,
            resolve_skill_payload_dir, strip_verbatim_prefix,
        },
        git_exclude::{
            find_install_collision, is_existing_install_git_tracked, is_install_target_git_tracked,
            same_install_slot,
        },
        install_health::parse_install_mode,
        installer::{InstallSkillTargetInput, install_skill_to_target},
        registry::{ResolvedSkillTarget, SkillTargetKind, canonical_target_id},
        scanner::{
            SkillScanRoot, build_scan_roots, dir_name_group_key, same_dir_name,
            scan_adopt_groups_for_dir_names,
        },
        versions::record_pre_update_snapshot,
        workbench::{AdmitLibrarySkillSpec, admit_dir_into_library},
    },
    store::{SkillContentUpdate, SkillRecord, ZevanStore, now_unix_secs},
};

/// Adoption strategy per scanned directory group or single selection.
#[derive(Debug, Clone)]
pub(crate) enum AdoptGroupAction {
    PickSource {
        dir_name: String,
        chosen_path: String,
        variant_note: Option<String>,
        sync_others: bool,
        replace_original_with_link: bool,
    },
    KeepSeparate {
        dir_name: String,
        items: Vec<(String, Option<String>, bool)>,
    },
    Skip,
}

/// Strategy to resolve drift between a library skill and an installed/unmanaged disk copy.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum DriftResolutionMode {
    LibraryWins,
    TargetWinsWriteback,
    KeepSeparate,
}

fn same_lexical_dir_path(a: &str, b: &str) -> bool {
    let na = a.trim_end_matches('/');
    let nb = b.trim_end_matches('/');
    if cfg!(any(windows, target_os = "macos")) {
        na.eq_ignore_ascii_case(nb)
    } else {
        na == nb
    }
}

pub(crate) fn find_owning_scan_root<'a>(
    roots: &'a [SkillScanRoot],
    skill_dir: &Path,
) -> ZevanResult<(&'a SkillScanRoot, String)> {
    let parent = skill_dir
        .parent()
        .ok_or_else(|| ZevanError::Validation("skill path has no parent directory".into()))?;
    let clean_parent = strip_verbatim_prefix(parent);
    let clean_parent_posix = format_posix_path(&clean_parent);
    let dir_name = skill_dir
        .file_name()
        .and_then(|s| s.to_str())
        .ok_or_else(|| ZevanError::Validation("invalid skill folder name".into()))?
        .to_string();

    for root in roots {
        let root_posix = format_posix_path(&strip_verbatim_prefix(&root.root_dir));
        if same_lexical_dir_path(&root_posix, &clean_parent_posix) {
            return Ok((root, dir_name));
        }
    }

    if let Ok(canon_parent) = fs::canonicalize(&clean_parent) {
        for root in roots {
            if let Ok(canon_root) = fs::canonicalize(&root.root_dir)
                && canon_root == canon_parent
            {
                return Ok((root, dir_name));
            }
        }
    }

    Err(ZevanError::Validation(format!(
        "path `{}` is outside registered skill directories",
        skill_dir.display()
    )))
}

pub(crate) fn reject_parent_traversal(path: &Path) -> ZevanResult<()> {
    if path.components().any(|c| matches!(c, Component::ParentDir)) {
        return Err(ZevanError::Validation(format!(
            "path `{}` cannot contain parent traversal segments",
            format_posix_path(path)
        )));
    }
    Ok(())
}

fn verify_admitted_library_payload(store_dir: &Path, rec: &SkillRecord) -> ZevanResult<()> {
    let lib_dir = resolve_skill_payload_dir(store_dir, &rec.id, &rec.dir_name);
    if !lib_dir.is_dir() || find_skill_md_path(&lib_dir).is_none() {
        return Err(ZevanError::Internal(format!(
            "library payload for `{}` failed verification after admission",
            rec.id
        )));
    }
    Ok(())
}

/// Invalidates cached stat hashes across pre-operation canonical path, target slot, and final link destination.
pub(crate) fn invalidate_slot_stat_caches(
    pre_canon: Option<&Path>,
    slot_path: &Path,
    installed_path: Option<&Path>,
) {
    if let Some(canon) = pre_canon {
        invalidate_external_skill_stat_cache(canon);
    }
    invalidate_external_skill_stat_cache(slot_path);
    if let Some(installed) = installed_path {
        invalidate_external_skill_stat_cache(installed);
    }
}

struct AdoptEnv<'a> {
    store: &'a ZevanStore,
    snapshot: &'a ConfigSnapshot,
    store_dir: &'a Path,
    skills_cfg: &'a SkillsConfig,
    home_dir: &'a Path,
}

fn try_replace_adopted_source_with_link(
    env: &AdoptEnv<'_>,
    rec: &SkillRecord,
    owner_root: &SkillScanRoot,
    source_path: &Path,
) -> ZevanResult<()> {
    if owner_root.target_kind == SkillTargetKind::Project {
        return Ok(());
    }
    if is_existing_install_git_tracked(None, source_path)? {
        return Ok(());
    }
    let pre_canon = fs::canonicalize(source_path).ok();
    let out = install_skill_to_target(
        env.store,
        env.snapshot,
        env.store_dir,
        env.skills_cfg,
        env.home_dir,
        InstallSkillTargetInput {
            skill_id: rec.id.clone(),
            target_kind: owner_root.target_kind,
            target_id: owner_root.target_id.clone(),
            target_client_id: None,
            mode: Some(SkillInstallMode::Link),
            force_overwrite: true,
        },
    )?;
    let installed_path = out
        .install
        .as_ref()
        .map(|i| PathBuf::from(&i.record.target_path));
    invalidate_slot_stat_caches(pre_canon.as_deref(), source_path, installed_path.as_deref());
    Ok(())
}

/// Adopts scanned external skills into the central library using per-group conflict resolution strategies.
pub(crate) fn adopt_scanned_skills(
    store: &ZevanStore,
    snapshot: &ConfigSnapshot,
    store_dir: &Path,
    skills_cfg: &SkillsConfig,
    home_dir: &Path,
    actions: Vec<AdoptGroupAction>,
) -> ZevanResult<Vec<SkillRecord>> {
    store.ensure_writable()?;
    let roots = build_scan_roots(store, snapshot, home_dir)?;
    let sync_dir_keys: HashSet<String> = actions
        .iter()
        .filter_map(|action| match action {
            AdoptGroupAction::PickSource {
                dir_name,
                sync_others: true,
                ..
            } => Some(dir_name_group_key(dir_name)),
            _ => None,
        })
        .collect();
    let groups = if sync_dir_keys.is_empty() {
        Vec::new()
    } else {
        scan_adopt_groups_for_dir_names(store, snapshot, store_dir, home_dir, &sync_dir_keys)?
    };
    let env = AdoptEnv {
        store,
        snapshot,
        store_dir,
        skills_cfg,
        home_dir,
    };
    let mut adopted = Vec::new();

    for action in actions {
        match action {
            AdoptGroupAction::Skip => continue,
            AdoptGroupAction::PickSource {
                dir_name,
                chosen_path,
                variant_note,
                sync_others,
                replace_original_with_link,
            } => {
                let path = PathBuf::from(&chosen_path);
                reject_parent_traversal(&path)?;
                let (owner_root, real_dir_name) = find_owning_scan_root(&roots, &path)?;
                let rec = admit_dir_into_library(
                    store,
                    store_dir,
                    &path,
                    AdmitLibrarySkillSpec {
                        dir_name: real_dir_name,
                        display_name: None,
                        variant_note,
                        source_type: "adopted".to_string(),
                        source_ref: Some(owner_root.target_id.clone()),
                        source_subpath: None,
                        source_commit: None,
                        extra_tags: Vec::new(),
                        version_note: Some(format!("Adopted from {}", owner_root.target_name)),
                    },
                )?;
                verify_admitted_library_payload(store_dir, &rec)?;
                if replace_original_with_link {
                    try_replace_adopted_source_with_link(&env, &rec, owner_root, &path)?;
                }
                if sync_others
                    && let Some(group) = groups
                        .iter()
                        .find(|g| same_dir_name(&g.dir_name, &dir_name))
                {
                    for variant in &group.variants {
                        for occ in &variant.occurrences {
                            let occ_path = Path::new(&occ.path);
                            if same_target_slot(occ_path, &path)
                                || occ.target_kind == SkillTargetKind::Project
                                || is_existing_install_git_tracked(None, occ_path)?
                            {
                                continue;
                            }
                            let pre_canon = fs::canonicalize(occ_path).ok();
                            let out = install_skill_to_target(
                                store,
                                snapshot,
                                store_dir,
                                skills_cfg,
                                home_dir,
                                InstallSkillTargetInput {
                                    skill_id: rec.id.clone(),
                                    target_kind: occ.target_kind,
                                    target_id: occ.target_id.clone(),
                                    target_client_id: None,
                                    mode: Some(skills_cfg.default_install_mode),
                                    force_overwrite: true,
                                },
                            )?;
                            let installed_path = out
                                .install
                                .as_ref()
                                .map(|i| PathBuf::from(&i.record.target_path));
                            invalidate_slot_stat_caches(
                                pre_canon.as_deref(),
                                occ_path,
                                installed_path.as_deref(),
                            );
                        }
                    }
                }
                adopted.push(rec);
            }
            AdoptGroupAction::KeepSeparate { dir_name, items } => {
                let expected_dir = dir_name.trim();
                for (raw_path, custom_note, replace_link) in items {
                    let path = PathBuf::from(&raw_path);
                    reject_parent_traversal(&path)?;
                    let (owner_root, real_dir_name) = find_owning_scan_root(&roots, &path)?;
                    if !expected_dir.is_empty() && !same_dir_name(&real_dir_name, expected_dir) {
                        return Err(ZevanError::Validation(format!(
                            "skill directory `{real_dir_name}` does not match group `{expected_dir}`"
                        )));
                    }
                    let note = custom_note
                        .filter(|s| !s.trim().is_empty())
                        .unwrap_or_else(|| owner_root.target_name.clone());
                    let rec = admit_dir_into_library(
                        store,
                        store_dir,
                        &path,
                        AdmitLibrarySkillSpec {
                            dir_name: real_dir_name,
                            display_name: None,
                            variant_note: Some(note),
                            source_type: "adopted".to_string(),
                            source_ref: Some(owner_root.target_id.clone()),
                            source_subpath: None,
                            source_commit: None,
                            extra_tags: Vec::new(),
                            version_note: Some(format!("Adopted from {}", owner_root.target_name)),
                        },
                    )?;
                    verify_admitted_library_payload(store_dir, &rec)?;
                    if replace_link {
                        try_replace_adopted_source_with_link(&env, &rec, owner_root, &path)?;
                    }
                    adopted.push(rec);
                }
            }
        }
    }

    Ok(adopted)
}

/// Compares live files at a discovered external directory against a central library skill.
pub(crate) fn compare_external_skill_drift(
    store: &ZevanStore,
    snapshot: &ConfigSnapshot,
    store_dir: &Path,
    home_dir: &Path,
    target_path: &str,
    library_skill_id: &str,
) -> ZevanResult<(String, String, Vec<SkillFileDiff>)> {
    let roots = build_scan_roots(store, snapshot, home_dir)?;
    let ext_dir = PathBuf::from(target_path);
    find_owning_scan_root(&roots, &ext_dir)?;
    let lib_skill = store
        .get_skill(library_skill_id)?
        .ok_or_else(|| ZevanError::NotFound(format!("skill `{library_skill_id}` not found")))?;

    let lib_tree = collect_skill_tree_sanitized(&resolve_skill_payload_dir(
        store_dir,
        &lib_skill.id,
        &lib_skill.dir_name,
    ))?;
    let ext_tree = collect_skill_tree_sanitized(&ext_dir)?;

    Ok((
        lib_tree.content_hash,
        ext_tree.content_hash,
        compare_collected_file_sets(&lib_tree.files, &ext_tree.files),
    ))
}

/// Input parameters to resolve content drift between a library skill and an external copy.
pub(crate) struct ResolveDriftInput {
    pub target_path: String,
    pub library_skill_id: String,
    pub resolution: DriftResolutionMode,
    pub variant_note: Option<String>,
}

/// Resolves content drift between a discovered client copy and an existing library skill.
pub(crate) fn resolve_external_skill_drift(
    store: &ZevanStore,
    snapshot: &ConfigSnapshot,
    store_dir: &Path,
    skills_cfg: &SkillsConfig,
    home_dir: &Path,
    input: ResolveDriftInput,
) -> ZevanResult<Option<SkillRecord>> {
    store.ensure_writable()?;
    let ResolveDriftInput {
        target_path,
        library_skill_id,
        resolution,
        variant_note,
    } = input;
    let roots = build_scan_roots(store, snapshot, home_dir)?;
    let ext_dir = PathBuf::from(&target_path);
    let (owner_root, real_dir_name) = find_owning_scan_root(&roots, &ext_dir)?;

    match resolution {
        DriftResolutionMode::LibraryWins => {
            if owner_root.target_kind == SkillTargetKind::Project {
                return Err(ZevanError::Validation(
                    "cannot overwrite native project directory; keep separate or adopt instead"
                        .into(),
                ));
            }
            install_skill_to_target(
                store,
                snapshot,
                store_dir,
                skills_cfg,
                home_dir,
                InstallSkillTargetInput {
                    skill_id: library_skill_id.clone(),
                    target_kind: owner_root.target_kind,
                    target_id: owner_root.target_id.clone(),
                    target_client_id: None,
                    mode: Some(skills_cfg.default_install_mode),
                    force_overwrite: true,
                },
            )?;
            Ok(store.get_skill(&library_skill_id)?)
        }
        DriftResolutionMode::TargetWinsWriteback => {
            let lib_skill = store.get_skill(&library_skill_id)?.ok_or_else(|| {
                ZevanError::NotFound(format!("skill `{library_skill_id}` not found"))
            })?;
            let _pre = record_pre_update_snapshot(
                store,
                store_dir,
                &lib_skill.id,
                "pre_restore",
                &format!("Backup before writeback from {}", owner_root.target_name),
            )?;
            let lib_dir = resolve_skill_payload_dir(store_dir, &lib_skill.id, &lib_skill.dir_name);
            let tree = copy_skill_dir_sanitized_tree(&ext_dir, &lib_dir)?;
            let fm = extract_frontmatter_from_files(&tree.files);
            let display_name = match fm.name.filter(|s| !s.trim().is_empty()) {
                Some(name) if name == lib_skill.dir_name && !lib_skill.display_name.is_empty() => {
                    lib_skill.display_name.clone()
                }
                Some(name) => name,
                None => lib_skill.display_name.clone(),
            };
            let description = fm.description.unwrap_or_default();
            let now = now_unix_secs();
            let ver_num = store.next_skill_version_num(&lib_skill.id)?;
            let wb_note = format!("Writeback from {}", owner_root.target_name);
            let (ver, ver_files) = build_version_snapshot_records(
                store_dir,
                &lib_skill.id,
                ver_num,
                "edit",
                Some(&wb_note),
                now,
                &tree,
            )?;
            store.update_skill_content_and_add_version(
                &SkillContentUpdate {
                    id: &lib_skill.id,
                    display_name: &display_name,
                    description: &description,
                    content_hash: &tree.content_hash,
                    updated_at: now,
                },
                &ver,
                &ver_files,
            )?;
            if owner_root.target_kind != SkillTargetKind::Project {
                let _ = install_skill_to_target(
                    store,
                    snapshot,
                    store_dir,
                    skills_cfg,
                    home_dir,
                    InstallSkillTargetInput {
                        skill_id: lib_skill.id.clone(),
                        target_kind: owner_root.target_kind,
                        target_id: owner_root.target_id.clone(),
                        target_client_id: None,
                        mode: Some(
                            store
                                .list_skill_installs_for_skill(&lib_skill.id)?
                                .into_iter()
                                .find(|i| {
                                    i.target_kind == owner_root.target_kind.as_str()
                                        && i.target_id == owner_root.target_id
                                        && i.target_client_id.is_empty()
                                })
                                .map(|i| parse_install_mode(&i.mode))
                                .unwrap_or(skills_cfg.default_install_mode),
                        ),
                        force_overwrite: true,
                    },
                )?;
            }
            Ok(store.get_skill(&lib_skill.id)?)
        }
        DriftResolutionMode::KeepSeparate => {
            let rec = admit_dir_into_library(
                store,
                store_dir,
                &ext_dir,
                AdmitLibrarySkillSpec {
                    dir_name: real_dir_name,
                    display_name: None,
                    variant_note: variant_note
                        .filter(|s| !s.trim().is_empty())
                        .or_else(|| Some(owner_root.target_name.clone())),
                    source_type: "adopted".to_string(),
                    source_ref: Some(owner_root.target_id.clone()),
                    source_subpath: None,
                    source_commit: None,
                    extra_tags: Vec::new(),
                    version_note: Some(format!("Kept separate from {}", owner_root.target_name)),
                },
            )?;
            Ok(Some(rec))
        }
    }
}

pub(crate) use super::unmanaged::{
    list_unmanaged_skill_files, read_unmanaged_skill_file, trash_unmanaged_skill_dir,
};

/// Result of checking shared destination collisions and Git tracking guards for client-to-shared migration.
#[derive(Debug, Clone)]
pub(crate) struct SharedMigrationSlotCheck {
    pub conflict_existing_path: Option<String>,
    pub conflict_same_content: Option<bool>,
}

fn skill_dir_content_hash(dir: &Path) -> Option<String> {
    collect_cached_hashes(dir)
        .map(|(raw, _)| raw)
        .filter(|h| !h.is_empty())
        .or_else(|| {
            collect_skill_tree_sanitized(dir)
                .ok()
                .map(|t| t.content_hash)
                .filter(|h| !h.is_empty())
        })
}

/// Verifies client-to-shared slot safety, Git tracking rules, and target collision state.
pub(crate) fn check_shared_migration_slots(
    src_path: &Path,
    shared_dest: &Path,
    skill_dir_name: Option<&str>,
    dir_name: &str,
    remove_source: bool,
    force_overwrite: bool,
) -> ZevanResult<SharedMigrationSlotCheck> {
    if let Some(expected) = skill_dir_name
        && !same_dir_name(expected, dir_name)
    {
        return Err(ZevanError::Validation(format!(
            "skill directory name `{expected}` does not match `{dir_name}`"
        )));
    }
    if same_install_slot(src_path, shared_dest) {
        return Err(ZevanError::Validation(
            "source and shared destination resolve to the same slot".into(),
        ));
    }
    let collision = find_install_collision(shared_dest)?;
    let check_dest = collision.as_deref().unwrap_or(shared_dest);
    if is_install_target_git_tracked(None, shared_dest)?
        || (check_dest != shared_dest && is_install_target_git_tracked(None, check_dest)?)
    {
        return Err(ZevanError::Conflict(format!(
            "shared target path `{}` is tracked by Git and cannot be overwritten",
            format_posix_path(check_dest)
        )));
    }
    if remove_source && is_existing_install_git_tracked(None, src_path)? {
        return Err(ZevanError::Conflict(format!(
            "source path `{}` is tracked by Git and cannot be removed",
            format_posix_path(src_path)
        )));
    }
    if let Some(existing_shared) = collision.as_deref()
        && !force_overwrite
    {
        let same = skill_dir_content_hash(existing_shared)
            .zip(skill_dir_content_hash(src_path))
            .is_some_and(|(a, b)| a == b);
        return Ok(SharedMigrationSlotCheck {
            conflict_existing_path: Some(format_posix_path(existing_shared)),
            conflict_same_content: Some(same),
        });
    }
    Ok(SharedMigrationSlotCheck {
        conflict_existing_path: None,
        conflict_same_content: None,
    })
}

/// Checks ownership and collects source rows for the migration transaction.
pub(crate) fn migrated_source_ids(
    store: &ZevanStore,
    source_id: &str,
    src_path: &Path,
) -> ZevanResult<Vec<String>> {
    let mut stale_ids = Vec::new();
    for inst in store.list_all_skill_installs()? {
        if !same_install_slot(Path::new(&inst.target_path), src_path) {
            continue;
        }
        if inst.target_kind == SkillTargetKind::Client.as_str()
            && canonical_target_id(&inst.target_id) == source_id
        {
            stale_ids.push(inst.id);
        } else {
            return Err(ZevanError::Conflict(format!(
                "source path `{}` is still referenced by another managed install",
                format_posix_path(src_path)
            )));
        }
    }
    Ok(stale_ids)
}

/// Finds other global universal client targets holding a differing same-name copy after migration
pub(crate) fn collect_shadowing_clients_for_shared(
    targets: &[ResolvedSkillTarget],
    shared_target: &ResolvedSkillTarget,
    norm_source_id: &str,
    dir_name: &str,
    final_shared_path: &Path,
) -> ZevanResult<Vec<String>> {
    let Some(shared_hash) = skill_dir_content_hash(final_shared_path) else {
        return Ok(Vec::new());
    };
    let mut shadowing = Vec::new();
    for target in targets {
        if target.target_kind != SkillTargetKind::Client
            || !target.reads_global_universal
            || canonical_target_id(&target.id) == norm_source_id
            || paths_overlap(&target.global_dir, &shared_target.global_dir)
            || same_target_slot(&target.global_dir, &shared_target.global_dir)
            || !target.global_dir.is_dir()
        {
            continue;
        }
        let candidate = target.global_dir.join(dir_name);
        let Some(existing_copy) = find_install_collision(&candidate)? else {
            continue;
        };
        if !existing_copy.is_dir()
            || find_skill_md_path(&existing_copy).is_none()
            || same_install_slot(&existing_copy, final_shared_path)
            || link_points_to(&existing_copy, final_shared_path)
        {
            continue;
        }
        if let Some(copy_hash) = skill_dir_content_hash(&existing_copy)
            && copy_hash != shared_hash
        {
            shadowing.push(target.id.clone());
        }
    }
    shadowing.sort();
    shadowing.dedup();
    Ok(shadowing)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::{AppConfig, ProjectManifest, VersionedDoc};
    use indexmap::IndexMap;

    #[test]
    fn scan_groups_same_name_conflicts_and_blocks_native_delete() {
        let tmp = tempfile::tempdir().expect("tmp");
        let store = ZevanStore::open(&tmp.path().join("zevan.db")).expect("db");
        let store_dir = tmp.path().join("skills");
        let home = tmp.path().join("home");
        let claude_a = home.join(".claude/skills/shared-name");
        let cursor_b = home.join(".cursor/skills/shared-name");
        fs::create_dir_all(&claude_a).expect("mkdir");
        fs::create_dir_all(&cursor_b).expect("mkdir");
        fs::write(
            claude_a.join("SKILL.md"),
            "---\nname: shared-name\ndescription: A\n---\nA1\n",
        )
        .expect("w");
        fs::write(
            cursor_b.join("SKILL.md"),
            "---\nname: shared-name\ndescription: B\n---\nB1\n",
        )
        .expect("w");

        let proj_root = tmp.path().join("proj");
        fs::create_dir_all(proj_root.join(".agents/skills/native-skill")).expect("proj dir");
        fs::write(
            proj_root.join(".agents/skills/native-skill/SKILL.md"),
            "---\nname: native-skill\ndescription: Native\n---\nRepo\n",
        )
        .expect("w");

        let mut projects = IndexMap::new();
        projects.insert(
            "p1".to_string(),
            VersionedDoc {
                data: ProjectManifest {
                    name: "Proj 1".into(),
                    root: format_posix_path(&proj_root),
                    ..Default::default()
                },
                revision: "1".into(),
            },
        );
        let snap = ConfigSnapshot {
            config: VersionedDoc {
                data: AppConfig::generate_default(),
                revision: "1".into(),
            },
            global: VersionedDoc {
                data: Default::default(),
                revision: "1".into(),
            },
            projects,
            reload_errors: Vec::new(),
            derived_cache: Default::default(),
        };

        let groups = crate::skills::scanner::scan_all_for_adopt(&store, &snap, &store_dir, &home)
            .expect("scan");
        let shared_grp = groups
            .iter()
            .find(|g| g.dir_name == "shared-name")
            .expect("group");
        assert!(shared_grp.has_conflict);
        assert_eq!(shared_grp.variants.len(), 2);

        let adopted = adopt_scanned_skills(
            &store,
            &snap,
            &store_dir,
            &SkillsConfig::default(),
            &home,
            vec![AdoptGroupAction::KeepSeparate {
                dir_name: "shared-name".into(),
                items: vec![
                    (format_posix_path(&claude_a), None, false),
                    (
                        format_posix_path(&cursor_b),
                        Some("Cursor Edition".into()),
                        false,
                    ),
                ],
            }],
        )
        .expect("adopt");
        assert_eq!(adopted.len(), 2);

        // Direct non-library local project skill inside a registered project skill root can be trashed safely
        let native_path = format_posix_path(&proj_root.join(".agents/skills/native-skill"));
        trash_unmanaged_skill_dir(&store, &snap, &home, &native_path)
            .expect("validated direct local project skill should be removable");
        assert!(!proj_root.join(".agents/skills/native-skill").exists());

        // Project root itself, `.git`, traversal, and paths outside project skill roots must stay blocked
        assert!(
            trash_unmanaged_skill_dir(&store, &snap, &home, &format_posix_path(&proj_root))
                .is_err()
        );
        assert!(
            trash_unmanaged_skill_dir(
                &store,
                &snap,
                &home,
                &format_posix_path(&proj_root.join(".agents/skills")),
            )
            .is_err()
        );
        assert!(
            trash_unmanaged_skill_dir(
                &store,
                &snap,
                &home,
                &format_posix_path(&proj_root.join(".agents/skills/.git")),
            )
            .is_err()
        );
        assert!(
            trash_unmanaged_skill_dir(
                &store,
                &snap,
                &home,
                &format!(
                    "{}/../outside",
                    format_posix_path(&proj_root.join(".agents/skills"))
                ),
            )
            .is_err()
        );

        let upper = home.join(".claude/skills/CaseSkill");
        let lower = home.join(".cursor/skills/caseskill");
        fs::create_dir_all(&upper).expect("mkdir upper");
        fs::create_dir_all(&lower).expect("mkdir lower");
        fs::write(upper.join("SKILL.md"), "---\nname: CaseSkill\n---\nU\n").expect("w");
        fs::write(lower.join("SKILL.md"), "---\nname: caseskill\n---\nL\n").expect("w");
        let keep_case = adopt_scanned_skills(
            &store,
            &snap,
            &store_dir,
            &SkillsConfig::default(),
            &home,
            vec![AdoptGroupAction::KeepSeparate {
                dir_name: "CaseSkill".into(),
                items: vec![
                    (format_posix_path(&upper), Some("Upper".into()), false),
                    (format_posix_path(&lower), Some("Lower".into()), false),
                ],
            }],
        );
        if cfg!(any(windows, target_os = "macos")) {
            assert_eq!(keep_case.expect("case keep separate").len(), 2);
        } else {
            assert!(keep_case.is_err());
        }
    }

    #[test]
    fn adopt_without_sync_others_skips_full_machine_scan_and_unrelated_dirs() {
        use crate::skills::catalog::test_external_cache_counters_for_dir;

        let tmp = tempfile::tempdir().expect("tmp");
        let store = ZevanStore::open(&tmp.path().join("zevan.db")).expect("db");
        let store_dir = tmp.path().join("skills");
        let home = tmp.path().join("home");

        let pick_dir = home.join(".claude/skills/quick-pick");
        let companion_pick = home.join(".cursor/skills/quick-pick");
        fs::create_dir_all(&pick_dir).expect("mkdir pick");
        fs::create_dir_all(&companion_pick).expect("mkdir companion");
        fs::write(pick_dir.join("SKILL.md"), "---\nname: Quick Pick\n---\nQ\n").expect("w");
        fs::write(
            companion_pick.join("SKILL.md"),
            "---\nname: Quick Pick\n---\nQ2\n",
        )
        .expect("w");

        let sync_a = home.join(".claude/skills/sync-target");
        let sync_b = home.join(".cursor/skills/sync-target");
        fs::create_dir_all(&sync_a).expect("mkdir sync a");
        fs::create_dir_all(&sync_b).expect("mkdir sync b");
        fs::write(sync_a.join("SKILL.md"), "---\nname: Sync\n---\nA\n").expect("w");
        fs::write(sync_b.join("SKILL.md"), "---\nname: Sync\n---\nB\n").expect("w");

        let unrelated = home.join(".cursor/skills/unrelated-heavy");
        fs::create_dir_all(&unrelated).expect("mkdir unrelated");
        fs::write(unrelated.join("SKILL.md"), "---\nname: Unrelated\n---\nU\n").expect("w");
        fs::write(
            unrelated.join("extra.txt"),
            "should never be scanned during adopt\n",
        )
        .expect("w");

        let snap = ConfigSnapshot {
            config: VersionedDoc {
                data: AppConfig::generate_default(),
                revision: "r1".into(),
            },
            global: VersionedDoc {
                data: Default::default(),
                revision: "g1".into(),
            },
            projects: IndexMap::new(),
            reload_errors: Vec::new(),
            derived_cache: Default::default(),
        };
        let out = adopt_scanned_skills(
            &store,
            &snap,
            &store_dir,
            &SkillsConfig::default(),
            &home,
            vec![AdoptGroupAction::PickSource {
                dir_name: "quick-pick".into(),
                chosen_path: format_posix_path(&pick_dir),
                variant_note: None,
                sync_others: false,
                replace_original_with_link: false,
            }],
        )
        .expect("adopt without sync_others");
        assert_eq!(out.len(), 1);
        assert_eq!(test_external_cache_counters_for_dir(&companion_pick).0, 0);
        assert_eq!(test_external_cache_counters_for_dir(&unrelated).0, 0);
        assert!(
            store
                .list_all_skill_installs()
                .expect("installs")
                .is_empty()
        );

        let out_sync = adopt_scanned_skills(
            &store,
            &snap,
            &store_dir,
            &SkillsConfig::default(),
            &home,
            vec![AdoptGroupAction::PickSource {
                dir_name: "sync-target".into(),
                chosen_path: format_posix_path(&sync_a),
                variant_note: None,
                sync_others: true,
                replace_original_with_link: false,
            }],
        )
        .expect("adopt with sync_others");
        assert_eq!(out_sync.len(), 1);
        assert_eq!(test_external_cache_counters_for_dir(&companion_pick).0, 0);
        assert_eq!(test_external_cache_counters_for_dir(&unrelated).0, 0);
        assert!(
            !store
                .list_all_skill_installs()
                .expect("installs")
                .is_empty()
        );
    }

    #[test]
    fn adopt_pick_and_keep_separate_replace_source_with_link_and_cache_invalidation() {
        use crate::skills::{
            fs_links::link_points_to, registry::resolve_skill_targets,
            scanner::probe_unmanaged_locations_for_skill,
        };

        let tmp = tempfile::tempdir().expect("tmp");
        let store = ZevanStore::open(&tmp.path().join("zevan.db")).expect("db");
        let store_dir = tmp.path().join("skills");
        let home = tmp.path().join("home");
        let shared_src = home.join(".agents/skills/article-cowriter");
        let cursor_src = home.join(".cursor/skills/cursor-only");
        fs::create_dir_all(&shared_src).expect("mkdir shared");
        fs::create_dir_all(&cursor_src).expect("mkdir cursor");
        fs::write(
            shared_src.join("SKILL.md"),
            "---\nname: article-cowriter\ndescription: Cowriter\n---\nBody\n",
        )
        .expect("write shared skill");
        fs::write(shared_src.join("notes.txt"), "hello world").expect("write notes");
        fs::write(
            cursor_src.join("SKILL.md"),
            "---\nname: cursor-only\ndescription: Cursor\n---\nCursor body\n",
        )
        .expect("write cursor skill");

        // Warm external stat cache before adoption so cache invalidation is exercised.
        let _ = crate::skills::catalog::collect_cached_hashes(&shared_src);

        let snap = ConfigSnapshot {
            config: VersionedDoc {
                data: AppConfig::generate_default(),
                revision: "1".into(),
            },
            global: VersionedDoc {
                data: Default::default(),
                revision: "1".into(),
            },
            projects: IndexMap::new(),
            reload_errors: Vec::new(),
            derived_cache: Default::default(),
        };

        let adopted = adopt_scanned_skills(
            &store,
            &snap,
            &store_dir,
            &SkillsConfig::default(),
            &home,
            vec![
                AdoptGroupAction::PickSource {
                    dir_name: "article-cowriter".into(),
                    chosen_path: format_posix_path(&shared_src),
                    variant_note: None,
                    sync_others: false,
                    replace_original_with_link: true,
                },
                AdoptGroupAction::KeepSeparate {
                    dir_name: "cursor-only".into(),
                    items: vec![(
                        format_posix_path(&cursor_src),
                        Some("Cursor Variant".into()),
                        true,
                    )],
                },
            ],
        )
        .expect("adopt with replace_original_with_link");
        assert_eq!(adopted.len(), 2);

        let ac = store
            .get_skill("article-cowriter")
            .expect("get ac")
            .expect("ac record");
        let ac_lib = resolve_skill_payload_dir(&store_dir, &ac.id, &ac.dir_name);
        assert!(ac_lib.join("SKILL.md").is_file());
        assert_eq!(
            store_dir.join("article-cowriter").join("SKILL.md"),
            ac_lib.join("SKILL.md")
        );

        let ac_installs = store
            .list_skill_installs_for_skill(&ac.id)
            .expect("ac installs");
        assert_eq!(ac_installs.len(), 1);
        assert_eq!(ac_installs[0].target_id, "shared");
        if ac_installs[0].mode == "link" {
            assert!(link_points_to(&shared_src, &ac_lib));
        } else {
            assert!(shared_src.join("SKILL.md").is_file());
        }

        let targets = resolve_skill_targets(&store, &home).expect("targets");
        let detail = crate::skills::workbench::get_library_skill_detail_with_targets(
            &store, &snap, &store_dir, &targets, &ac.id,
        )
        .expect("detail");
        let unmanaged = crate::skills::scanner::probe_unmanaged_locations_for_skill(
            &store,
            &store_dir,
            &targets,
            &ac,
            &detail.summary.installs,
        )
        .expect("probe unmanaged");
        assert!(unmanaged.is_empty());

        let co = &adopted[1];
        let co_installs = store
            .list_skill_installs_for_skill(&co.id)
            .expect("co installs");
        assert_eq!(co_installs.len(), 1);
        assert_eq!(co_installs[0].target_id, "cursor");
        let co_lib = resolve_skill_payload_dir(&store_dir, &co.id, &co.dir_name);
        if co_installs[0].mode == "link" {
            assert!(link_points_to(&cursor_src, &co_lib));
        }
        let _ = probe_unmanaged_locations_for_skill(&store, &store_dir, &targets, &ac, &[])
            .expect("probe signature");
    }

    #[test]
    fn adopt_external_symlink_takeover_and_git_tracked_project_safety() {
        use crate::skills::fs_links::{install_skill_target, is_link_entry, link_points_to};
        use std::process::Command;

        let tmp = tempfile::tempdir().expect("tmp");
        let store = ZevanStore::open(&tmp.path().join("zevan.db")).expect("db");
        let store_dir = tmp.path().join("skills");
        let home = tmp.path().join("home");

        let external_real = tmp.path().join("external/cua-driver");
        fs::create_dir_all(&external_real).expect("mkdir ext");
        fs::write(
            external_real.join("SKILL.md"),
            "---\nname: cua-driver\ndescription: Ext\n---\nExternal truth\n",
        )
        .expect("write ext");
        fs::write(external_real.join("sentinel.txt"), "do-not-delete").expect("write sentinel");

        let client_link = home.join(".agents/skills/cua-driver");
        let (seed_mode, _) =
            install_skill_target(&external_real, &client_link, SkillInstallMode::Link, true)
                .expect("seed link");
        if seed_mode == SkillInstallMode::Link {
            assert!(is_link_entry(&client_link));
        }

        let proj_root = tmp.path().join("proj");
        let tracked_skill = proj_root.join(".agents/skills/tracked-team");
        fs::create_dir_all(&tracked_skill).expect("mkdir proj skill");
        fs::write(
            tracked_skill.join("SKILL.md"),
            "---\nname: tracked-team\ndescription: Team\n---\nRepo\n",
        )
        .expect("write tracked");

        let run_git = |args: &[&str]| {
            let out = Command::new("git")
                .current_dir(&proj_root)
                .env("GIT_AUTHOR_NAME", "Tester")
                .env("GIT_AUTHOR_EMAIL", "tester@example.com")
                .env("GIT_COMMITTER_NAME", "Tester")
                .env("GIT_COMMITTER_EMAIL", "tester@example.com")
                .args(args)
                .output()
                .expect("run git");
            assert!(
                out.status.success(),
                "{}",
                String::from_utf8_lossy(&out.stderr)
            );
        };
        run_git(&["init"]);
        run_git(&["add", "."]);
        run_git(&["-c", "commit.gpgsign=false", "commit", "-m", "init"]);

        let mut projects = IndexMap::new();
        projects.insert(
            "p1".to_string(),
            VersionedDoc {
                data: ProjectManifest {
                    name: "Proj".into(),
                    root: format_posix_path(&proj_root),
                    ..Default::default()
                },
                revision: "1".into(),
            },
        );
        let snap = ConfigSnapshot {
            config: VersionedDoc {
                data: AppConfig::generate_default(),
                revision: "1".into(),
            },
            global: VersionedDoc {
                data: Default::default(),
                revision: "1".into(),
            },
            projects,
            reload_errors: Vec::new(),
            derived_cache: Default::default(),
        };

        let adopted = adopt_scanned_skills(
            &store,
            &snap,
            &store_dir,
            &SkillsConfig::default(),
            &home,
            vec![
                AdoptGroupAction::PickSource {
                    dir_name: "cua-driver".into(),
                    chosen_path: format_posix_path(&client_link),
                    variant_note: None,
                    sync_others: false,
                    replace_original_with_link: true,
                },
                AdoptGroupAction::PickSource {
                    dir_name: "tracked-team".into(),
                    chosen_path: format_posix_path(&tracked_skill),
                    variant_note: None,
                    sync_others: false,
                    replace_original_with_link: true,
                },
            ],
        )
        .expect("adopt external link and git project skill");
        assert_eq!(adopted.len(), 2);

        let cua = store
            .get_skill("cua-driver")
            .expect("get cua")
            .expect("cua record");
        let cua_lib = resolve_skill_payload_dir(&store_dir, &cua.id, &cua.dir_name);
        let cua_installs = store
            .list_skill_installs_for_skill(&cua.id)
            .expect("cua installs");
        assert_eq!(cua_installs.len(), 1);
        if cua_installs[0].mode == "link" {
            assert!(link_points_to(&client_link, &cua_lib));
        }
        assert_eq!(
            fs::read_to_string(external_real.join("sentinel.txt")).expect("ext sentinel"),
            "do-not-delete"
        );
        assert!(external_real.join("SKILL.md").is_file());

        let team = store
            .get_skill("tracked-team")
            .expect("get team")
            .expect("team record");
        assert!(!is_link_entry(&tracked_skill));
        assert!(tracked_skill.join("SKILL.md").is_file());
        assert!(
            store
                .list_skill_installs_for_skill(&team.id)
                .expect("team installs")
                .is_empty()
        );
    }

    #[test]
    fn trash_unmanaged_skill_dir_prunes_orphan_install_rows_and_reports_live_owner() {
        use crate::{
            config::SkillInstallMode,
            skills::fs_links::{install_skill_target, is_link_entry},
        };
        use rusqlite::Connection;

        let tmp = tempfile::tempdir().expect("tmp");
        let db_path = tmp.path().join("zevan.db");
        let store = ZevanStore::open(&db_path).expect("db");
        let store_dir = tmp.path().join("skills");
        let home = tmp.path().join("home");
        let snap = ConfigSnapshot {
            config: VersionedDoc {
                data: AppConfig::generate_default(),
                revision: "1".into(),
            },
            global: VersionedDoc {
                data: Default::default(),
                revision: "1".into(),
            },
            projects: IndexMap::new(),
            reload_errors: Vec::new(),
            derived_cache: Default::default(),
        };

        let shared_root = home.join(".agents/skills");
        let ext_payload = tmp.path().join("ext/orphan-skill");
        fs::create_dir_all(&ext_payload).expect("mkdir ext");
        fs::write(
            ext_payload.join("SKILL.md"),
            "---\nname: orphan-skill\n---\nBody\n",
        )
        .expect("w");
        let orphan_slot = shared_root.join("orphan-skill");
        install_skill_target(&ext_payload, &orphan_slot, SkillInstallMode::Link, true)
            .expect("seed link");

        drop(store);
        {
            let conn = Connection::open(&db_path).expect("raw db");
            conn.execute_batch("PRAGMA foreign_keys = OFF;")
                .expect("fk off");
            conn.execute(
                "INSERT INTO skill_installs (id, skill_id, target_kind, target_id, target_client_id, target_path, mode, fallback_reason, content_hash, installed_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, NULL, ?8, 1700000000)",
                rusqlite::params![
                    "inst-orphan",
                    "deleted-skill-id",
                    "shared",
                    "shared",
                    "",
                    format_posix_path(&orphan_slot),
                    "link",
                    "h1",
                ],
            )
            .expect("insert orphan install");
        }

        let store = ZevanStore::open(&db_path).expect("reopen db");
        trash_unmanaged_skill_dir(&store, &snap, &home, &format_posix_path(&orphan_slot))
            .expect("orphan install row must not block trashing unmanaged dir");
        assert!(
            store
                .list_all_skill_installs()
                .expect("installs")
                .is_empty(),
            "orphan skill_installs row should be pruned"
        );
        assert!(!is_link_entry(&orphan_slot) && !orphan_slot.exists());

        // Live managed install slot still rejects trashing with target_kind/target_id/skill_id details.
        let live_src = home.join(".claude/skills/live-owned");
        fs::create_dir_all(&live_src).expect("mkdir live");
        fs::write(
            live_src.join("SKILL.md"),
            "---\nname: live-owned\n---\nLive\n",
        )
        .expect("w");
        let adopted = adopt_scanned_skills(
            &store,
            &snap,
            &store_dir,
            &SkillsConfig::default(),
            &home,
            vec![AdoptGroupAction::PickSource {
                dir_name: "live-owned".into(),
                chosen_path: format_posix_path(&live_src),
                variant_note: None,
                sync_others: false,
                replace_original_with_link: true,
            }],
        )
        .expect("adopt live");
        let err = trash_unmanaged_skill_dir(&store, &snap, &home, &format_posix_path(&live_src))
            .expect_err("live managed slot must fail");
        let msg = err.to_string();
        assert!(msg.contains("cannot trash a managed skill installation slot"));
        assert!(msg.contains("client:claude-code"));
        assert!(msg.contains(&adopted[0].id));
    }
}
