//! Pre-write impact preview and explicit opt-in target execution for skill adoption.

use std::{
    collections::HashSet,
    path::{Path, PathBuf},
};

use crate::{
    config::SkillInstallMode,
    error::{ZevanError, ZevanResult},
    skills::{
        adopt::find_owning_scan_root,
        catalog::SkillClientAttribution,
        diff::SkillFileDiff,
        direct_install::SkillOpsContext,
        fs_links::{paths_overlap, same_target_slot},
        fs_util::{CollectedSkillFile, collect_skill_tree_sanitized, format_posix_path},
        installer::{
            InstallSkillTargetInput, ResolvedInstallDestination, install_skill_to_target,
            resolve_install_destination,
        },
        registry::{
            ResolvedSkillTarget, SkillTargetKind, canonical_target_id, resolve_skill_targets,
        },
        scanner::{build_scan_roots, same_dir_name},
        semantic_diff::compare_skill_trees_semantic,
        workbench::{AdmitLibrarySkillSpec, admit_dir_into_library},
    },
    store::SkillRecord,
};

/// Explicit non-project target opted in for sync during planned adoption.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct AdoptSyncTargetSpec {
    pub target_kind: SkillTargetKind,
    pub target_id: String,
    pub mode: Option<SkillInstallMode>,
}

/// Single variant entry selected under `AdoptActionPlan::KeepVersions`.
#[derive(Debug, Clone)]
pub(crate) struct AdoptKeepVersionItem {
    pub path: String,
    pub variant_note: Option<String>,
    pub replace_original_with_link: bool,
}

/// Planned adoption action with explicit opt-in sync targets and default-off cross-client sync.
#[derive(Debug, Clone)]
pub(crate) enum AdoptActionPlan {
    ImportSelected {
        dir_name: String,
        chosen_path: String,
        variant_note: Option<String>,
        sync_targets: Vec<AdoptSyncTargetSpec>,
        replace_original_with_link: bool,
    },
    KeepVersions {
        dir_name: String,
        items: Vec<AdoptKeepVersionItem>,
    },
    Skip,
}

/// Pre-write impact preview for one concrete directory target that will be written or overwritten.
#[derive(Debug, Clone)]
pub(crate) struct AdoptOverwritePreviewItem {
    pub dir_name: String,
    pub target_kind: SkillTargetKind,
    pub target_id: String,
    pub target_name: String,
    pub target_path: String,
    pub affected_clients: Vec<SkillClientAttribution>,
    pub will_overwrite_existing: bool,
    pub current_content_hash: Option<String>,
    pub content_diffs: Vec<SkillFileDiff>,
}

/// Protected or ignored target recorded during adoption preview.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct AdoptSkippedTargetPreview {
    pub target_id: String,
    pub target_path: Option<String>,
    pub reason: String,
}

/// Complete read-only preview of an adoption plan before any disk writes occur.
#[derive(Debug, Clone)]
pub(crate) struct AdoptExecutionPlanPreview {
    pub library_copy_count: usize,
    pub original_dirs_untouched: bool,
    pub overwrite_targets: Vec<AdoptOverwritePreviewItem>,
    pub skipped_targets: Vec<AdoptSkippedTargetPreview>,
}

fn collect_affected_clients_for_path(
    targets: &[ResolvedSkillTarget],
    target_kind: SkillTargetKind,
    target_id: &str,
    target_parent: &Path,
) -> Vec<SkillClientAttribution> {
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    let canon_id = canonical_target_id(target_id);
    if let Some(primary) = targets.iter().find(|t| t.id == canon_id)
        && seen.insert(primary.id.clone())
    {
        out.push(SkillClientAttribution {
            target_kind: primary.target_kind,
            target_id: primary.id.clone(),
            target_client_id: String::new(),
            display_name: primary.display_name.clone(),
            icon_id: primary.icon_id.clone(),
            is_indirect_shared: false,
        });
    }
    for candidate in targets {
        if candidate.target_kind != SkillTargetKind::Client {
            continue;
        }
        let reads_via_shared =
            target_kind == SkillTargetKind::Shared && candidate.reads_global_universal;
        let overlaps_physically = paths_overlap(&candidate.global_dir, target_parent);
        if (reads_via_shared || overlaps_physically) && seen.insert(candidate.id.clone()) {
            out.push(SkillClientAttribution {
                target_kind: SkillTargetKind::Client,
                target_id: candidate.id.clone(),
                target_client_id: String::new(),
                display_name: candidate.display_name.clone(),
                icon_id: candidate.icon_id.clone(),
                is_indirect_shared: reads_via_shared && !overlaps_physically,
            });
        }
    }
    out
}

fn build_overwrite_preview_item(
    targets: &[ResolvedSkillTarget],
    source_files: Option<&[CollectedSkillFile]>,
    dir_name: &str,
    target_kind: SkillTargetKind,
    dest: ResolvedInstallDestination,
) -> AdoptOverwritePreviewItem {
    let target_name = targets
        .iter()
        .find(|t| t.id == canonical_target_id(&dest.norm_target_id))
        .map(|t| t.display_name.clone())
        .unwrap_or_else(|| dest.norm_target_id.clone());
    let target_parent = dest.target_path.parent().unwrap_or(&dest.target_path);
    let affected_clients = collect_affected_clients_for_path(
        targets,
        target_kind,
        &dest.norm_target_id,
        target_parent,
    );
    let will_overwrite_existing = dest.target_path.exists();
    let (current_content_hash, content_diffs) = if will_overwrite_existing {
        if let Ok(existing_tree) = collect_skill_tree_sanitized(&dest.target_path) {
            let diffs = source_files
                .map(|src| compare_skill_trees_semantic(&existing_tree.files, src).content_diffs)
                .unwrap_or_default();
            (Some(existing_tree.content_hash), diffs)
        } else {
            (None, Vec::new())
        }
    } else {
        (None, Vec::new())
    };

    AdoptOverwritePreviewItem {
        dir_name: dir_name.to_string(),
        target_kind,
        target_id: dest.norm_target_id,
        target_name,
        target_path: format_posix_path(&dest.target_path),
        affected_clients,
        will_overwrite_existing,
        current_content_hash,
        content_diffs,
    }
}

fn slot_already_handled(handled_slots: &[PathBuf], candidate: &Path) -> bool {
    handled_slots
        .iter()
        .any(|slot| same_target_slot(candidate, slot))
}

/// Previews exact library copies, write paths, and affected clients for a planned adoption batch without writing to disk.
pub(crate) fn preview_adopt_plan(
    ctx: SkillOpsContext<'_>,
    actions: &[AdoptActionPlan],
) -> ZevanResult<AdoptExecutionPlanPreview> {
    let targets = resolve_skill_targets(ctx.store, ctx.home_dir)?;
    let roots = build_scan_roots(ctx.store, ctx.snapshot, ctx.home_dir)?;
    let mut library_copy_count = 0usize;
    let mut overwrite_targets = Vec::new();
    let mut skipped_targets = Vec::new();

    for action in actions {
        match action {
            AdoptActionPlan::Skip => {}
            AdoptActionPlan::ImportSelected {
                dir_name,
                chosen_path,
                sync_targets,
                replace_original_with_link,
                ..
            } => {
                let src_path = PathBuf::from(chosen_path);
                let (owner_root, real_dir_name) = find_owning_scan_root(&roots, &src_path)?;
                let expected = dir_name.trim();
                if !expected.is_empty() && !same_dir_name(&real_dir_name, expected) {
                    return Err(ZevanError::Validation(format!(
                        "skill directory `{real_dir_name}` does not match group `{expected}`"
                    )));
                }
                library_copy_count += 1;
                let source_files = collect_skill_tree_sanitized(&src_path)
                    .ok()
                    .map(|t| t.files);
                let mut handled_slots = vec![src_path.clone()];

                if *replace_original_with_link {
                    if owner_root.target_kind == SkillTargetKind::Project {
                        skipped_targets.push(AdoptSkippedTargetPreview {
                            target_id: owner_root.target_id.clone(),
                            target_path: Some(format_posix_path(&src_path)),
                            reason: "native project skill directory is protected and will not be replaced".into(),
                        });
                    } else {
                        let owner_dest = resolve_install_destination(
                            ctx.store,
                            ctx.snapshot,
                            ctx.home_dir,
                            owner_root.target_kind,
                            &owner_root.target_id,
                            None,
                            &real_dir_name,
                        )?;
                        handled_slots.push(owner_dest.target_path.clone());
                        overwrite_targets.push(build_overwrite_preview_item(
                            &targets,
                            source_files.as_deref(),
                            &real_dir_name,
                            owner_root.target_kind,
                            owner_dest,
                        ));
                    }
                }

                for sync_target in sync_targets {
                    if sync_target.target_kind == SkillTargetKind::Project {
                        skipped_targets.push(AdoptSkippedTargetPreview {
                            target_id: sync_target.target_id.clone(),
                            target_path: None,
                            reason: "project targets cannot be overwritten during adoption sync"
                                .into(),
                        });
                        continue;
                    }
                    let dest = resolve_install_destination(
                        ctx.store,
                        ctx.snapshot,
                        ctx.home_dir,
                        sync_target.target_kind,
                        &sync_target.target_id,
                        None,
                        &real_dir_name,
                    )?;
                    if slot_already_handled(&handled_slots, &dest.target_path) {
                        continue;
                    }
                    handled_slots.push(dest.target_path.clone());
                    overwrite_targets.push(build_overwrite_preview_item(
                        &targets,
                        source_files.as_deref(),
                        &real_dir_name,
                        sync_target.target_kind,
                        dest,
                    ));
                }
            }
            AdoptActionPlan::KeepVersions { dir_name, items } => {
                let expected = dir_name.trim();
                for item in items {
                    let src_path = PathBuf::from(&item.path);
                    let (owner_root, real_dir_name) = find_owning_scan_root(&roots, &src_path)?;
                    if !expected.is_empty() && !same_dir_name(&real_dir_name, expected) {
                        return Err(ZevanError::Validation(format!(
                            "skill directory `{real_dir_name}` does not match group `{expected}`"
                        )));
                    }
                    library_copy_count += 1;
                    if item.replace_original_with_link {
                        if owner_root.target_kind == SkillTargetKind::Project {
                            skipped_targets.push(AdoptSkippedTargetPreview {
                                target_id: owner_root.target_id.clone(),
                                target_path: Some(format_posix_path(&src_path)),
                                reason: "native project skill directory is protected and will not be replaced".into(),
                            });
                        } else {
                            let source_files = collect_skill_tree_sanitized(&src_path)
                                .ok()
                                .map(|t| t.files);
                            let owner_dest = resolve_install_destination(
                                ctx.store,
                                ctx.snapshot,
                                ctx.home_dir,
                                owner_root.target_kind,
                                &owner_root.target_id,
                                None,
                                &real_dir_name,
                            )?;
                            overwrite_targets.push(build_overwrite_preview_item(
                                &targets,
                                source_files.as_deref(),
                                &real_dir_name,
                                owner_root.target_kind,
                                owner_dest,
                            ));
                        }
                    }
                }
            }
        }
    }

    let original_dirs_untouched = overwrite_targets.is_empty();
    Ok(AdoptExecutionPlanPreview {
        library_copy_count,
        original_dirs_untouched,
        overwrite_targets,
        skipped_targets,
    })
}

/// Executes planned adoption actions, touching only explicitly selected sync targets while leaving unselected targets intact.
pub(crate) fn adopt_scanned_skills_planned(
    ctx: SkillOpsContext<'_>,
    actions: Vec<AdoptActionPlan>,
) -> ZevanResult<Vec<SkillRecord>> {
    ctx.store.ensure_writable()?;
    let roots = build_scan_roots(ctx.store, ctx.snapshot, ctx.home_dir)?;
    let mut adopted = Vec::new();

    for action in actions {
        match action {
            AdoptActionPlan::Skip => continue,
            AdoptActionPlan::ImportSelected {
                dir_name,
                chosen_path,
                variant_note,
                sync_targets,
                replace_original_with_link,
            } => {
                let src_path = PathBuf::from(&chosen_path);
                let (owner_root, real_dir_name) = find_owning_scan_root(&roots, &src_path)?;
                let expected = dir_name.trim();
                if !expected.is_empty() && !same_dir_name(&real_dir_name, expected) {
                    return Err(ZevanError::Validation(format!(
                        "skill directory `{real_dir_name}` does not match group `{expected}`"
                    )));
                }
                let rec = admit_dir_into_library(
                    ctx.store,
                    ctx.store_dir,
                    &src_path,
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
                let mut handled_slots = vec![src_path.clone()];
                if replace_original_with_link && owner_root.target_kind != SkillTargetKind::Project
                {
                    let owner_dest = resolve_install_destination(
                        ctx.store,
                        ctx.snapshot,
                        ctx.home_dir,
                        owner_root.target_kind,
                        &owner_root.target_id,
                        None,
                        &rec.dir_name,
                    )?;
                    handled_slots.push(owner_dest.target_path);
                    let _ = install_skill_to_target(
                        ctx.store,
                        ctx.snapshot,
                        ctx.store_dir,
                        ctx.skills_cfg,
                        ctx.home_dir,
                        InstallSkillTargetInput {
                            skill_id: rec.id.clone(),
                            target_kind: owner_root.target_kind,
                            target_id: owner_root.target_id.clone(),
                            target_client_id: None,
                            mode: Some(SkillInstallMode::Link),
                            force_overwrite: true,
                        },
                    )?;
                }
                for sync_target in sync_targets {
                    if sync_target.target_kind == SkillTargetKind::Project {
                        continue;
                    }
                    let dest = resolve_install_destination(
                        ctx.store,
                        ctx.snapshot,
                        ctx.home_dir,
                        sync_target.target_kind,
                        &sync_target.target_id,
                        None,
                        &rec.dir_name,
                    )?;
                    if slot_already_handled(&handled_slots, &dest.target_path) {
                        continue;
                    }
                    handled_slots.push(dest.target_path);
                    let _ = install_skill_to_target(
                        ctx.store,
                        ctx.snapshot,
                        ctx.store_dir,
                        ctx.skills_cfg,
                        ctx.home_dir,
                        InstallSkillTargetInput {
                            skill_id: rec.id.clone(),
                            target_kind: sync_target.target_kind,
                            target_id: sync_target.target_id,
                            target_client_id: None,
                            mode: sync_target
                                .mode
                                .or(Some(ctx.skills_cfg.default_install_mode)),
                            force_overwrite: true,
                        },
                    )?;
                }
                adopted.push(rec);
            }
            AdoptActionPlan::KeepVersions { dir_name, items } => {
                let expected_dir = dir_name.trim();
                for item in items {
                    let src_path = PathBuf::from(&item.path);
                    let (owner_root, real_dir_name) = find_owning_scan_root(&roots, &src_path)?;
                    if !expected_dir.is_empty() && !same_dir_name(&real_dir_name, expected_dir) {
                        return Err(ZevanError::Validation(format!(
                            "skill directory `{real_dir_name}` does not match group `{expected_dir}`"
                        )));
                    }
                    let note = item
                        .variant_note
                        .filter(|s| !s.trim().is_empty())
                        .unwrap_or_else(|| owner_root.target_name.clone());
                    let rec = admit_dir_into_library(
                        ctx.store,
                        ctx.store_dir,
                        &src_path,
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
                    if item.replace_original_with_link
                        && owner_root.target_kind != SkillTargetKind::Project
                    {
                        let _ = install_skill_to_target(
                            ctx.store,
                            ctx.snapshot,
                            ctx.store_dir,
                            ctx.skills_cfg,
                            ctx.home_dir,
                            InstallSkillTargetInput {
                                skill_id: rec.id.clone(),
                                target_kind: owner_root.target_kind,
                                target_id: owner_root.target_id.clone(),
                                target_client_id: None,
                                mode: Some(SkillInstallMode::Link),
                                force_overwrite: true,
                            },
                        )?;
                    }
                    adopted.push(rec);
                }
            }
        }
    }

    Ok(adopted)
}

#[cfg(test)]
mod tests {
    use std::fs;

    use indexmap::IndexMap;

    use super::*;
    use crate::{
        config::{AppConfig, ConfigSnapshot, ProjectManifest, SkillsConfig, VersionedDoc},
        store::ZevanStore,
    };

    fn make_snapshot(projects: Vec<(&str, &Path)>) -> ConfigSnapshot {
        let mut map = IndexMap::new();
        for (id, root) in projects {
            map.insert(
                id.to_string(),
                VersionedDoc {
                    data: ProjectManifest {
                        name: id.to_string(),
                        root: format_posix_path(root),
                        ..Default::default()
                    },
                    revision: "1".into(),
                },
            );
        }
        ConfigSnapshot {
            config: VersionedDoc {
                data: AppConfig::generate_default(),
                revision: "1".into(),
            },
            global: VersionedDoc {
                data: Default::default(),
                revision: "1".into(),
            },
            projects: map,
            reload_errors: Vec::new(),
            derived_cache: Default::default(),
        }
    }

    #[test]
    fn planned_adopt_leaves_unselected_targets_untouched_and_previews_affected_clients() {
        let tmp = tempfile::tempdir().unwrap();
        let store = ZevanStore::open(&tmp.path().join("zevan.db")).unwrap();
        let store_dir = tmp.path().join("store");
        let home = tmp.path().join("home");
        let claude_dir = home.join(".claude/skills/helper");
        let cursor_dir = home.join(".cursor/skills/helper");
        let windsurf_dir = home.join(".codeium/windsurf/skills/helper");
        for dir in [&claude_dir, &cursor_dir, &windsurf_dir] {
            fs::create_dir_all(dir).unwrap();
        }
        fs::write(
            claude_dir.join("SKILL.md"),
            "---\nname: helper\n---\nClaude V2\n",
        )
        .unwrap();
        fs::write(
            cursor_dir.join("SKILL.md"),
            "---\nname: helper\n---\nCursor V1\n",
        )
        .unwrap();
        fs::write(
            windsurf_dir.join("SKILL.md"),
            "---\nname: helper\n---\nWindsurf V1\n",
        )
        .unwrap();

        let snap = make_snapshot(vec![]);
        let cfg = SkillsConfig::default();
        let ctx = SkillOpsContext {
            store: &store,
            snapshot: &snap,
            store_dir: &store_dir,
            skills_cfg: &cfg,
            home_dir: &home,
        };

        let actions = vec![AdoptActionPlan::ImportSelected {
            dir_name: "helper".into(),
            chosen_path: format_posix_path(&claude_dir),
            variant_note: None,
            sync_targets: vec![
                AdoptSyncTargetSpec {
                    target_kind: SkillTargetKind::Shared,
                    target_id: "shared".into(),
                    mode: Some(SkillInstallMode::Copy),
                },
                AdoptSyncTargetSpec {
                    target_kind: SkillTargetKind::Client,
                    target_id: "cursor".into(),
                    mode: Some(SkillInstallMode::Copy),
                },
            ],
            replace_original_with_link: false,
        }];

        let preview = preview_adopt_plan(ctx, &actions).unwrap();
        assert_eq!(preview.library_copy_count, 1);
        assert!(!preview.original_dirs_untouched);
        assert_eq!(preview.overwrite_targets.len(), 2);
        let shared_preview = preview
            .overwrite_targets
            .iter()
            .find(|p| p.target_kind == SkillTargetKind::Shared)
            .unwrap();
        assert!(
            shared_preview
                .affected_clients
                .iter()
                .any(|c| c.target_id == "codex")
        );
        let cursor_preview = preview
            .overwrite_targets
            .iter()
            .find(|p| p.target_id == "cursor")
            .unwrap();
        assert!(cursor_preview.will_overwrite_existing);
        assert!(!cursor_preview.content_diffs.is_empty());

        let adopted = adopt_scanned_skills_planned(ctx, actions).unwrap();
        assert_eq!(adopted.len(), 1);
        assert!(
            fs::read_to_string(cursor_dir.join("SKILL.md"))
                .unwrap()
                .contains("Claude V2")
        );
        assert!(
            fs::read_to_string(windsurf_dir.join("SKILL.md"))
                .unwrap()
                .contains("Windsurf V1")
        );
    }

    #[test]
    fn planned_adopt_dedups_original_slot_when_link_and_sync_overlap_and_handles_keep_versions_case()
     {
        use crate::skills::fs_links::is_link_entry;

        let tmp = tempfile::tempdir().unwrap();
        let store = ZevanStore::open(&tmp.path().join("zevan.db")).unwrap();
        let store_dir = tmp.path().join("store");
        let home = tmp.path().join("home");
        let claude_dir = home.join(".claude/skills/helper");
        let cursor_dir = home.join(".cursor/skills/helper");
        fs::create_dir_all(&claude_dir).unwrap();
        fs::create_dir_all(&cursor_dir).unwrap();
        fs::write(
            claude_dir.join("SKILL.md"),
            "---\nname: helper\n---\nClaude V2\n",
        )
        .unwrap();
        fs::write(
            cursor_dir.join("SKILL.md"),
            "---\nname: helper\n---\nCursor V1\n",
        )
        .unwrap();

        let snap = make_snapshot(vec![]);
        let cfg = SkillsConfig::default();
        let ctx = SkillOpsContext {
            store: &store,
            snapshot: &snap,
            store_dir: &store_dir,
            skills_cfg: &cfg,
            home_dir: &home,
        };

        let overlap_actions = vec![AdoptActionPlan::ImportSelected {
            dir_name: "helper".into(),
            chosen_path: format_posix_path(&claude_dir),
            variant_note: None,
            sync_targets: vec![
                AdoptSyncTargetSpec {
                    target_kind: SkillTargetKind::Client,
                    target_id: "claude-code".into(),
                    mode: Some(SkillInstallMode::Copy),
                },
                AdoptSyncTargetSpec {
                    target_kind: SkillTargetKind::Client,
                    target_id: "cursor".into(),
                    mode: Some(SkillInstallMode::Copy),
                },
                AdoptSyncTargetSpec {
                    target_kind: SkillTargetKind::Client,
                    target_id: "cursor".into(),
                    mode: Some(SkillInstallMode::Copy),
                },
            ],
            replace_original_with_link: true,
        }];

        let preview = preview_adopt_plan(ctx, &overlap_actions).unwrap();
        assert_eq!(preview.overwrite_targets.len(), 2);
        assert_eq!(
            preview
                .overwrite_targets
                .iter()
                .filter(|t| t.target_id == "claude-code")
                .count(),
            1
        );
        assert_eq!(
            preview
                .overwrite_targets
                .iter()
                .filter(|t| t.target_id == "cursor")
                .count(),
            1
        );

        let adopted = adopt_scanned_skills_planned(ctx, overlap_actions).unwrap();
        assert_eq!(adopted.len(), 1);
        let installs = store.list_skill_installs_for_skill(&adopted[0].id).unwrap();
        let claude_install = installs
            .iter()
            .find(|i| i.target_id == "claude-code")
            .unwrap();
        if is_link_entry(&claude_dir) {
            assert_eq!(claude_install.mode, "link");
        }
        assert!(
            fs::read_to_string(cursor_dir.join("SKILL.md"))
                .unwrap()
                .contains("Claude V2")
        );

        // KeepVersions accepts case-variant directory names on case-insensitive platforms
        let upper_dir = home.join(".claude/skills/DemoCase");
        let lower_dir = home.join(".cursor/skills/democase");
        fs::create_dir_all(&upper_dir).unwrap();
        fs::create_dir_all(&lower_dir).unwrap();
        fs::write(upper_dir.join("SKILL.md"), "---\nname: DemoCase\n---\nA\n").unwrap();
        fs::write(lower_dir.join("SKILL.md"), "---\nname: democase\n---\nB\n").unwrap();

        let keep_actions = vec![AdoptActionPlan::KeepVersions {
            dir_name: "DemoCase".into(),
            items: vec![
                AdoptKeepVersionItem {
                    path: format_posix_path(&upper_dir),
                    variant_note: Some("Upper".into()),
                    replace_original_with_link: false,
                },
                AdoptKeepVersionItem {
                    path: format_posix_path(&lower_dir),
                    variant_note: Some("Lower".into()),
                    replace_original_with_link: false,
                },
            ],
        }];
        let preview_res = preview_adopt_plan(ctx, &keep_actions);
        let exec_res = adopt_scanned_skills_planned(ctx, keep_actions);
        if cfg!(any(windows, target_os = "macos")) {
            assert_eq!(preview_res.unwrap().library_copy_count, 2);
            assert_eq!(exec_res.unwrap().len(), 2);
        } else {
            assert!(preview_res.is_err());
            assert!(exec_res.is_err());
        }
    }
}
