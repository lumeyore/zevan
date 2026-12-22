//! Unmanaged external skill file inspection and safe OS Trash removal (including validated local project skills).

use std::{
    fs,
    path::{Path, PathBuf},
};

use crate::{
    config::ConfigSnapshot,
    error::{ZevanError, ZevanResult},
    skills::{
        adopt::{find_owning_scan_root, reject_parent_traversal},
        fs_archive_git::move_to_trash,
        fs_links::{is_link_entry, same_target_slot},
        fs_util::{
            CollectedSkillTree, collect_skill_tree_sanitized, resolve_contained_path,
            validate_skill_dir_name,
        },
        registry::SkillTargetKind,
        scanner::{SkillScanRoot, build_scan_roots},
        versions::{WorkbenchFileContent, read_workbench_file_bounded},
    },
    store::{SkillInstallRecord, ZevanStore},
};

/// Lists all files and total byte size inside an unmanaged skill folder strictly bounded within registered skill roots.
pub(crate) fn list_unmanaged_skill_files(
    store: &ZevanStore,
    snapshot: &ConfigSnapshot,
    home_dir: &Path,
    raw_dir: &str,
) -> ZevanResult<CollectedSkillTree> {
    let roots = build_scan_roots(store, snapshot, home_dir)?;
    let dir = PathBuf::from(raw_dir);
    find_owning_scan_root(&roots, &dir)?;
    collect_skill_tree_sanitized(&dir)
}

/// Reads a single read-only preview file from an unmanaged skill folder inside known skill roots.
pub(crate) fn read_unmanaged_skill_file(
    store: &ZevanStore,
    snapshot: &ConfigSnapshot,
    home_dir: &Path,
    raw_dir: &str,
    raw_rel_path: &str,
) -> ZevanResult<WorkbenchFileContent> {
    let roots = build_scan_roots(store, snapshot, home_dir)?;
    let dir = PathBuf::from(raw_dir);
    find_owning_scan_root(&roots, &dir)?;
    let (norm_rel, full) = resolve_contained_path(&dir, raw_rel_path)?;
    if !full.is_file() {
        return Err(ZevanError::NotFound(format!("file `{norm_rel}` not found")));
    }
    read_workbench_file_bounded(norm_rel, &full)
}

/// Validates that a `SkillTargetKind::Project` removal target is a direct local child inside a
/// registered project's recognized skill root and cannot escape via symlinks or touch `.git`/roots.
fn validate_project_unmanaged_skill_dir(
    snapshot: &ConfigSnapshot,
    owner_root: &SkillScanRoot,
    dir: &Path,
    dir_name: &str,
) -> ZevanResult<()> {
    if dir_name.eq_ignore_ascii_case(".git")
        || dir_name.eq_ignore_ascii_case(".hg")
        || dir_name.eq_ignore_ascii_case(".svn")
    {
        return Err(ZevanError::Validation(format!(
            "refusing to delete protected repository directory `{dir_name}`"
        )));
    }
    validate_skill_dir_name(dir_name)?;

    let project_doc = snapshot
        .projects
        .get(&owner_root.target_id)
        .ok_or_else(|| {
            ZevanError::Validation(format!(
                "project `{}` is not registered",
                owner_root.target_id
            ))
        })?;
    let project_root = PathBuf::from(&project_doc.data.root);
    let canon_proj_root = fs::canonicalize(&project_root).map_err(|_| {
        ZevanError::Validation(format!(
            "project `{}` root directory does not exist",
            owner_root.target_id
        ))
    })?;
    let canon_scan_root = fs::canonicalize(&owner_root.root_dir).map_err(|_| {
        ZevanError::Validation("project skill root directory does not exist".into())
    })?;
    if canon_scan_root == canon_proj_root || !canon_scan_root.starts_with(&canon_proj_root) {
        return Err(ZevanError::Validation(
            "project skill root escapes the registered project directory via symlink or junction"
                .into(),
        ));
    }

    let parent = dir
        .parent()
        .ok_or_else(|| ZevanError::Validation("skill path has no parent directory".into()))?;
    let canon_parent = fs::canonicalize(parent)
        .map_err(|_| ZevanError::Validation("skill parent directory does not exist".into()))?;
    if canon_parent != canon_scan_root {
        return Err(ZevanError::Validation(
            "target path must be a direct child of a recognized project skill root".into(),
        ));
    }

    let meta = fs::symlink_metadata(dir).map_err(|_| {
        ZevanError::NotFound(format!("skill directory `{}` not found", dir.display()))
    })?;
    if meta.file_type().is_symlink() || is_link_entry(dir) {
        return Err(ZevanError::Validation(
            "refusing to delete a symlinked or junctioned unmanaged project skill directory".into(),
        ));
    }
    if !meta.is_dir() {
        return Err(ZevanError::Validation(
            "target unmanaged project skill path is not a directory".into(),
        ));
    }

    let canon_dir = fs::canonicalize(dir).map_err(|_| {
        ZevanError::Validation("unable to canonicalize project skill directory".into())
    })?;
    if canon_dir == canon_scan_root
        || canon_dir == canon_proj_root
        || canon_dir.parent() != Some(canon_scan_root.as_path())
        || !canon_dir.starts_with(&canon_scan_root)
    {
        return Err(ZevanError::Validation(
            "target path escapes the recognized project skill root".into(),
        ));
    }
    Ok(())
}

/// Safely moves an unmanaged global/client or validated direct local project skill folder to OS Trash.
pub(crate) fn trash_unmanaged_skill_dir(
    store: &ZevanStore,
    snapshot: &ConfigSnapshot,
    home_dir: &Path,
    raw_dir: &str,
) -> ZevanResult<()> {
    store.ensure_writable()?;
    let dir = PathBuf::from(raw_dir);
    reject_parent_traversal(&dir)?;
    let roots = build_scan_roots(store, snapshot, home_dir)?;
    let (owner_root, dir_name) = find_owning_scan_root(&roots, &dir)?;
    if owner_root.target_kind == SkillTargetKind::Project {
        validate_project_unmanaged_skill_dir(snapshot, owner_root, &dir, &dir_name)?;
    }
    let mut managed_owner: Option<SkillInstallRecord> = None;
    for inst in store.list_all_skill_installs()? {
        if !same_target_slot(Path::new(&inst.target_path), &dir) {
            continue;
        }
        if store.get_skill(&inst.skill_id)?.is_none() {
            let _ = store.delete_skill_install(&inst.id);
            continue;
        }
        managed_owner = Some(inst);
        break;
    }
    if let Some(inst) = managed_owner {
        return Err(ZevanError::Validation(format!(
            "cannot trash a managed skill installation slot ({}:{}: `{}`); uninstall it instead",
            inst.target_kind, inst.target_id, inst.skill_id
        )));
    }
    move_to_trash(&dir)
}

#[cfg(test)]
mod tests {
    use indexmap::IndexMap;

    use super::*;
    use crate::{
        config::{
            AppConfig, GlobalManifest, ProjectManifest, SkillInstallMode, SkillsConfig,
            VersionedDoc,
        },
        skills::{
            fs_util::format_posix_path,
            installer::{InstallSkillTargetInput, install_skill_to_target},
            workbench::create_blank_library_skill,
        },
    };

    #[test]
    fn project_unmanaged_trash_allows_direct_local_skill_and_blocks_outside_and_managed_slots() {
        let tmp = tempfile::tempdir().unwrap();
        let store = ZevanStore::open(&tmp.path().join("zevan.db")).unwrap();
        let store_dir = tmp.path().join("skills");
        let home = tmp.path().join("home");
        let proj_root = tmp.path().join("proj");
        fs::create_dir_all(&home).unwrap();
        fs::create_dir_all(proj_root.join(".agents/skills/local-only")).unwrap();
        fs::write(
            proj_root.join(".agents/skills/local-only/SKILL.md"),
            "---\nname: local-only\ndescription: Local\n---\nBody\n",
        )
        .unwrap();
        fs::create_dir_all(proj_root.join(".git")).unwrap();

        let mut projects = IndexMap::new();
        projects.insert(
            "p1".to_string(),
            VersionedDoc {
                data: ProjectManifest {
                    name: "Proj 1".into(),
                    root: format_posix_path(&proj_root),
                    ..Default::default()
                },
                revision: "r1".into(),
            },
        );
        let snap = ConfigSnapshot {
            config: VersionedDoc {
                data: AppConfig::generate_default(),
                revision: "c1".into(),
            },
            global: VersionedDoc {
                data: GlobalManifest::default(),
                revision: "g1".into(),
            },
            projects,
            reload_errors: Vec::new(),
            derived_cache: Default::default(),
        };

        // Allowed: direct non-library local project skill inside `.agents/skills`
        let local_path = format_posix_path(&proj_root.join(".agents/skills/local-only"));
        trash_unmanaged_skill_dir(&store, &snap, &home, &local_path).unwrap();
        assert!(!proj_root.join(".agents/skills/local-only").exists());

        // Rejected: outside directory, project root, skill root itself, and `.git`
        let outside = tmp.path().join("outside-skill");
        fs::create_dir_all(&outside).unwrap();
        assert!(
            trash_unmanaged_skill_dir(&store, &snap, &home, &format_posix_path(&outside)).is_err()
        );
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
                &format_posix_path(&proj_root.join(".git")),
            )
            .is_err()
        );

        // Rejected: managed project skill_installs slot
        let lib_skill = create_blank_library_skill(
            &store,
            &store_dir,
            "managed-proj-skill",
            Some("Managed"),
            None,
            "Managed",
            &[],
        )
        .unwrap();
        install_skill_to_target(
            &store,
            &snap,
            &store_dir,
            &SkillsConfig::default(),
            &home,
            InstallSkillTargetInput {
                skill_id: lib_skill.id.clone(),
                target_kind: SkillTargetKind::Project,
                target_id: "p1".into(),
                target_client_id: None,
                mode: Some(SkillInstallMode::Copy),
                force_overwrite: false,
            },
        )
        .unwrap();
        let managed_slot = proj_root.join(".agents/skills/managed-proj-skill");
        assert!(managed_slot.is_dir());
        let err =
            trash_unmanaged_skill_dir(&store, &snap, &home, &format_posix_path(&managed_slot))
                .unwrap_err();
        assert!(err.to_string().contains("managed skill installation slot"));
        assert!(managed_slot.is_dir());
    }

    #[test]
    fn skill_detail_and_unmanaged_files_compute_total_size_skipping_git() {
        use crate::skills::{
            fs_util::resolve_skill_payload_dir, registry::resolve_skill_targets,
            workbench::get_library_skill_detail_with_targets,
        };

        let tmp = tempfile::tempdir().unwrap();
        let store = ZevanStore::open(&tmp.path().join("zevan.db")).unwrap();
        let store_dir = tmp.path().join("skills");
        let home = tmp.path().join("home");
        let unmanaged_dir = home.join(".agents/skills/ext-size-demo");
        fs::create_dir_all(unmanaged_dir.join("refs")).unwrap();
        fs::create_dir_all(unmanaged_dir.join(".git")).unwrap();

        let skill_md = b"---\nname: ext-size-demo\ndescription: Size test\n---\nBody\n";
        let helper_txt = b"0123456789abcdef";
        fs::write(unmanaged_dir.join("SKILL.md"), skill_md).unwrap();
        fs::write(unmanaged_dir.join("refs/note.txt"), helper_txt).unwrap();
        fs::write(unmanaged_dir.join(".git/HEAD"), b"ref: refs/heads/main\n").unwrap();

        let outside_file = tmp.path().join("outside-secret.txt");
        fs::write(&outside_file, vec![b'x'; 2048]).unwrap();
        #[cfg(unix)]
        {
            let _ = std::os::unix::fs::symlink(&outside_file, unmanaged_dir.join("escape.txt"));
        }
        #[cfg(windows)]
        {
            let _ =
                std::os::windows::fs::symlink_file(&outside_file, unmanaged_dir.join("escape.txt"));
        }

        let snap = ConfigSnapshot {
            config: VersionedDoc {
                data: AppConfig::generate_default(),
                revision: "c1".into(),
            },
            global: VersionedDoc {
                data: GlobalManifest::default(),
                revision: "g1".into(),
            },
            projects: IndexMap::new(),
            reload_errors: Vec::new(),
            derived_cache: Default::default(),
        };

        let unmanaged_tree =
            list_unmanaged_skill_files(&store, &snap, &home, &format_posix_path(&unmanaged_dir))
                .unwrap();
        let expected_unmanaged = (skill_md.len() + helper_txt.len()) as u64;
        assert_eq!(unmanaged_tree.total_bytes, expected_unmanaged);
        assert_eq!(
            unmanaged_tree
                .files
                .iter()
                .map(|f| f.size_bytes)
                .sum::<u64>(),
            expected_unmanaged
        );

        let lib_skill = create_blank_library_skill(
            &store,
            &store_dir,
            "lib-size-demo",
            Some("Lib Size Demo"),
            None,
            "Demo",
            &[],
        )
        .unwrap();
        let payload_dir = resolve_skill_payload_dir(&store_dir, &lib_skill.id, &lib_skill.dir_name);
        fs::create_dir_all(payload_dir.join(".git")).unwrap();
        fs::write(payload_dir.join(".git/config"), vec![b'g'; 512]).unwrap();

        let targets = resolve_skill_targets(&store, &home).unwrap();
        let before = get_library_skill_detail_with_targets(
            &store,
            &snap,
            &store_dir,
            &targets,
            &lib_skill.id,
        )
        .unwrap();
        assert_eq!(
            before.total_size_bytes,
            before.files.iter().map(|f| f.size_bytes).sum::<u64>()
        );

        let extra_bytes = vec![b'a'; 128];
        fs::write(payload_dir.join("extra.txt"), &extra_bytes).unwrap();
        let after = get_library_skill_detail_with_targets(
            &store,
            &snap,
            &store_dir,
            &targets,
            &lib_skill.id,
        )
        .unwrap();
        assert_eq!(
            after.total_size_bytes,
            before.total_size_bytes + extra_bytes.len() as u64
        );
    }
}
