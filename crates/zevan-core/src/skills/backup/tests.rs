mod history;
mod limits;

use super::*;

use crate::{
    skills::{
        fs_links::{install_skill_target, link_points_to, remove_managed_target},
        fs_util::{format_posix_path, hash_skill_file_bytes, store_blobs_dir},
        versions::gc_orphan_skill_blobs_with_grace,
        workbench::create_blank_library_skill,
    },
    store::SkillInstallRecord,
};
use std::time::Duration;

#[test]
fn skills_backup_round_trip_supports_merge_and_overwrite() {
    let src_tmp = tempfile::tempdir().expect("src");
    let src_store = ZevanStore::open(&src_tmp.path().join("src.db")).expect("db");
    let src_dir = src_tmp.path().join("skills");
    let created = create_blank_library_skill(
        &src_store,
        &src_dir,
        "my-skill",
        Some("My Skill"),
        Some("v1"),
        "Backup test skill",
        &["ops".into()],
    )
    .expect("create");

    let bundle = export_skills_bundle(&src_store, &src_dir).expect("export");
    assert_eq!(bundle.skills.len(), 1);

    let dst_tmp = tempfile::tempdir().expect("dst");
    let dst_store = ZevanStore::open(&dst_tmp.path().join("dst.db")).expect("dst db");
    let dst_dir = dst_tmp.path().join("skills");

    let (prev, _) = preview_skills_backup(&dst_store, &dst_dir, Some(&bundle), BackupMode::Merge)
        .expect("prev");
    assert_eq!(prev.added.len(), 1);

    let imp1 =
        import_skills_bundle(&dst_store, &dst_dir, Some(&bundle), BackupMode::Merge).expect("imp1");
    assert_eq!(imp1.added.len(), 1);
    assert!(
        preferred_skill_payload_dir(&dst_dir, &created.id, &created.dir_name)
            .join("SKILL.md")
            .is_file()
    );
    assert!(!dst_dir.join(&created.id).join(&created.dir_name).exists());

    let imp2 =
        import_skills_bundle(&dst_store, &dst_dir, Some(&bundle), BackupMode::Merge).expect("imp2");
    assert_eq!(imp2.skipped.len(), 1);

    let imp3 = import_skills_bundle(&dst_store, &dst_dir, Some(&bundle), BackupMode::Overwrite)
        .expect("imp3");
    assert_eq!(imp3.overwritten.len(), 1);
}

#[test]
fn export_and_preview_enforce_skill_md_symmetry() {
    let tmp = tempfile::tempdir().expect("tmp");
    let store = ZevanStore::open(&tmp.path().join("src.db")).expect("db");
    let store_dir = tmp.path().join("skills");
    let created = create_blank_library_skill(
        &store,
        &store_dir,
        "broken-skill",
        Some("Broken Skill"),
        None,
        "Desc",
        &[],
    )
    .expect("create");

    let valid_bundle = export_skills_bundle(&store, &store_dir).expect("valid export");

    // Deleting SKILL.md on disk must cause export to fail symmetrically.
    fs::remove_file(
        resolve_skill_payload_dir(&store_dir, &created.id, &created.dir_name).join("SKILL.md"),
    )
    .expect("rm skill md");
    assert!(export_skills_bundle(&store, &store_dir).is_err());

    // Preview and import must both reject a bundle whose ZIP omits rec.id/SKILL.md.
    let empty_zip = pack_skills_to_zip_bytes(&[]).expect("empty zip");
    let corrupt_bundle = SkillsBackupBundle {
        skills: valid_bundle.skills,
        archive_base64: BASE64_STD.encode(empty_zip),
        group_notes: BTreeMap::new(),
    };
    let dst_tmp = tempfile::tempdir().expect("dst");
    let dst_store = ZevanStore::open(&dst_tmp.path().join("dst.db")).expect("dst db");
    assert!(
        preview_skills_backup(
            &dst_store,
            &dst_tmp.path().join("skills"),
            Some(&corrupt_bundle),
            BackupMode::Merge
        )
        .is_err()
    );
    assert!(
        import_skills_bundle(
            &dst_store,
            &dst_tmp.path().join("skills"),
            Some(&corrupt_bundle),
            BackupMode::Merge,
        )
        .is_err()
    );
}

#[test]
fn atomic_skills_backup_updates_dir_name_on_overwrite_and_rolls_back_on_error() {
    let src_tmp = tempfile::tempdir().expect("src");
    let src_store = ZevanStore::open(&src_tmp.path().join("src.db")).expect("db");
    let src_dir = src_tmp.path().join("skills");
    let sk1 = create_blank_library_skill(
        &src_store,
        &src_dir,
        "renamed-slug",
        Some("Renamed Skill"),
        None,
        "Updated body",
        &["v2".into()],
    )
    .expect("sk1");
    let sk2 = create_blank_library_skill(
        &src_store,
        &src_dir,
        "second-skill",
        Some("Second Skill"),
        None,
        "Second body",
        &[],
    )
    .expect("sk2");
    let incoming_asset = b"\x00incoming\xff";
    fs::write(
        resolve_skill_payload_dir(&src_dir, &sk1.id, &sk1.dir_name).join("asset.bin"),
        incoming_asset,
    )
    .unwrap();
    let bundle = export_skills_bundle(&src_store, &src_dir).expect("export");

    let dst_tmp = tempfile::tempdir().expect("dst");
    let dst_store = ZevanStore::open(&dst_tmp.path().join("dst.db")).expect("dst db");
    let dst_dir = dst_tmp.path().join("skills");

    // Seed sk1 with an older dir_name and verify Overwrite updates dir_name + disk path
    let old_payload = dst_dir.join(&sk1.id).join("old-slug");
    fs::create_dir_all(&old_payload).unwrap();
    fs::write(
        old_payload.join("SKILL.md"),
        "---\nname: old-slug\ndescription: Old\n---\nOld\n",
    )
    .unwrap();
    let old_tree = collect_skill_tree(&old_payload).unwrap();
    let (old_v1, old_v1_files) =
        build_version_snapshot_records(&dst_dir, &sk1.id, 1, "import", Some("old"), 5, &old_tree)
            .unwrap();
    dst_store
        .insert_skill_with_tags_and_version(
            &SkillRecord {
                id: sk1.id.clone(),
                dir_name: "old-slug".into(),
                display_name: "Old Skill".into(),
                variant_note: None,
                description: "Old".into(),
                source_type: "blank".into(),
                source_ref: None,
                source_subpath: None,
                source_commit: None,
                has_upstream_update: false,
                content_hash: old_tree.content_hash,
                created_at: 5,
                updated_at: 5,
            },
            &[],
            &old_v1,
            &old_v1_files,
        )
        .unwrap();

    // Inject a missing staged folder for sk2 after prepare_commit to trigger mid-swap rollback
    let prepared = prepare_skills_import(Some(&bundle), BackupMode::Overwrite)
        .unwrap()
        .unwrap();
    let staged = prepared.prepare_commit(&dst_store, &dst_dir).unwrap();
    fs::remove_dir_all(&staged.swaps[1].staged_container).unwrap();
    assert!(staged.commit(&dst_store).is_err());

    // Rollback must restore sk1's original dir_name, files, and omit sk2 completely
    assert!(old_payload.join("SKILL.md").is_file());
    assert!(!dst_dir.join(&sk1.id).join("renamed-slug").exists());
    assert!(!dst_dir.join(&sk2.id).exists());
    assert_eq!(
        dst_store.get_skill(&sk1.id).unwrap().unwrap().dir_name,
        "old-slug"
    );
    assert!(dst_store.get_skill(&sk2.id).unwrap().is_none());

    // Reject the database transaction after all directory exchanges.
    let conn = rusqlite::Connection::open(dst_tmp.path().join("dst.db")).unwrap();
    conn.execute_batch(
        "CREATE TRIGGER reject_import BEFORE INSERT ON skill_versions
         WHEN NEW.trigger = 'import'
         BEGIN SELECT RAISE(ABORT, 'injected backup transaction failure'); END;",
    )
    .unwrap();
    let old_file = fs::read(old_payload.join("SKILL.md")).unwrap();
    let original_versions = || {
        dst_store
            .list_skill_versions(&sk1.id)
            .unwrap()
            .into_iter()
            .map(|version| (version.id, version.content_hash))
            .collect::<Vec<_>>()
    };
    let old_versions = original_versions();
    let error = import_skills_bundle(&dst_store, &dst_dir, Some(&bundle), BackupMode::Overwrite)
        .unwrap_err();
    assert!(
        error
            .to_string()
            .contains("injected backup transaction failure")
    );
    assert_eq!(fs::read(old_payload.join("SKILL.md")).unwrap(), old_file);
    assert_eq!(original_versions(), old_versions);
    assert!(!dst_dir.join(&sk2.id).exists());
    let incoming_hash = hash_skill_file_bytes(incoming_asset, true);
    let incoming_blob = store_blobs_dir(&dst_dir).join(&incoming_hash);
    assert!(
        dst_store
            .list_referenced_skill_blob_hashes()
            .unwrap()
            .is_empty()
    );
    assert!(incoming_blob.is_file());
    gc_orphan_skill_blobs_with_grace(&dst_store, &dst_dir, Duration::ZERO).unwrap();
    assert!(!incoming_blob.exists());

    let staged = prepare_skills_import(Some(&bundle), BackupMode::Overwrite)
        .unwrap()
        .unwrap()
        .prepare_commit(&dst_store, &dst_dir)
        .unwrap();
    let recovery = staged
        .swaps
        .iter()
        .find(|swap| swap.container_dir == dst_dir.join(&sk1.id))
        .unwrap()
        .backup_container
        .clone();
    let error = staged
        .commit_with_rename(&dst_store, |from, to| {
            if from == recovery {
                return Err(std::io::Error::new(
                    ErrorKind::PermissionDenied,
                    "injected rollback rename failure",
                ));
            }
            fs::rename(from, to)
        })
        .unwrap_err()
        .to_string();
    assert!(error.contains("injected backup transaction failure"));
    assert!(error.contains("injected rollback rename failure"));
    assert!(error.contains(&recovery.display().to_string()));
    assert_eq!(
        fs::read(recovery.join("old-slug/SKILL.md")).unwrap(),
        old_file
    );
    assert_eq!(original_versions(), old_versions);
    assert!(!dst_dir.join(&sk2.id).exists());
    fs::rename(&recovery, dst_dir.join(&sk1.id)).unwrap();
    conn.execute_batch("DROP TRIGGER reject_import").unwrap();

    // Full commit updates sk1 dir_name cleanly and drops old-slug folder
    let res = import_skills_bundle(&dst_store, &dst_dir, Some(&bundle), BackupMode::Overwrite)
        .expect("overwrite");
    assert_eq!(res.overwritten.len(), 1);
    assert_eq!(res.added.len(), 1);
    assert_eq!(
        dst_store.get_skill(&sk1.id).unwrap().unwrap().dir_name,
        "renamed-slug"
    );
    assert!(
        preferred_skill_payload_dir(&dst_dir, &sk1.id, "renamed-slug")
            .join("SKILL.md")
            .is_file()
    );
    assert!(!dst_dir.join(&sk1.id).join("renamed-slug").exists());
    assert!(!old_payload.exists());
}

#[test]
fn overwrite_rebuilds_existing_links_when_dir_name_changes_and_validates_case_ids() {
    let dir = tempfile::tempdir().unwrap();
    let src_dir = dir.path().join("src-store");
    let dst_dir = dir.path().join("dst-store");
    let src_store = ZevanStore::open(&dir.path().join("src.db")).unwrap();
    let dst_store = ZevanStore::open(&dir.path().join("dst.db")).unwrap();

    let sk = create_blank_library_skill(
        &src_store,
        &src_dir,
        "new-slug",
        Some("New"),
        None,
        "Body",
        &[],
    )
    .unwrap();
    let bundle = export_skills_bundle(&src_store, &src_dir).unwrap();

    // Case-insensitive duplicate IDs must fail
    let mut dup_bundle = bundle.clone();
    let mut dup_rec = dup_bundle.skills[0].clone();
    dup_rec.id = dup_rec.id.to_ascii_uppercase();
    dup_bundle.skills.push(dup_rec);
    assert!(prepare_skills_import(Some(&dup_bundle), BackupMode::Merge).is_err());

    // Destination has older slug and a link install pointing to old path
    let old_payload = preferred_skill_payload_dir(&dst_dir, &sk.id, "old-slug");
    fs::create_dir_all(&old_payload).unwrap();
    fs::write(old_payload.join("SKILL.md"), b"---\nname: old\n---\n").unwrap();
    let old_tree = collect_skill_tree(&old_payload).unwrap();
    let (old_v1, old_f1) =
        build_version_snapshot_records(&dst_dir, &sk.id, 1, "import", None, 1, &old_tree).unwrap();
    dst_store
        .insert_skill_with_tags_and_version(
            &SkillRecord {
                id: sk.id.clone(),
                dir_name: "old-slug".into(),
                display_name: "Old".into(),
                variant_note: None,
                description: String::new(),
                source_type: "blank".into(),
                source_ref: None,
                source_subpath: None,
                source_commit: None,
                has_upstream_update: false,
                content_hash: old_tree.content_hash.clone(),
                created_at: 1,
                updated_at: 1,
            },
            &[],
            &old_v1,
            &old_f1,
        )
        .unwrap();
    let client_link = dir.path().join("cursor/demo");
    install_skill_target(&old_payload, &client_link, SkillInstallMode::Link, true).unwrap();
    dst_store
        .upsert_skill_install(&SkillInstallRecord {
            id: "inst_bw".into(),
            skill_id: sk.id.clone(),
            target_kind: "client".into(),
            target_id: "cursor".into(),
            target_client_id: "cursor".into(),
            target_path: format_posix_path(&client_link),
            mode: "link".into(),
            fallback_reason: None,
            content_hash: old_tree.content_hash,
            installed_at: 1,
        })
        .unwrap();

    let old_link_target = fs::read_link(&client_link).unwrap();
    let stage = || {
        prepare_skills_import(Some(&bundle), BackupMode::Overwrite)
            .unwrap()
            .unwrap()
            .prepare_commit(&dst_store, &dst_dir)
    };
    let error = stage()
        .unwrap()
        .commit_with_rename(&dst_store, |from, to| {
            if to == client_link
                && from
                    .file_name()
                    .unwrap()
                    .to_string_lossy()
                    .starts_with(".backup-link-stage-")
            {
                return Err(std::io::Error::other("injected link publish failure"));
            }
            fs::rename(from, to)
        })
        .unwrap_err();
    assert!(error.to_string().contains("injected link publish failure"));
    assert_eq!(fs::read_link(&client_link).unwrap(), old_link_target);
    assert!(link_points_to(&client_link, &old_payload));

    let staged = stage().unwrap();
    remove_managed_target(&client_link).unwrap();
    fs::create_dir(&client_link).unwrap();
    fs::write(client_link.join("SKILL.md"), b"local replacement").unwrap();
    let error = staged.commit(&dst_store).unwrap_err();
    assert!(error.to_string().contains("installed skill link changed"));
    assert!(matches!(stage(), Err(ZevanError::Conflict(_))));
    assert_eq!(
        fs::read(client_link.join("SKILL.md")).unwrap(),
        b"local replacement"
    );
    assert!(old_payload.join("SKILL.md").is_file());
    remove_managed_target(&client_link).unwrap();
    install_skill_target(&old_payload, &client_link, SkillInstallMode::Link, true).unwrap();

    let alias_parent = dir.path().join("second-client");
    let (mode, _) = install_skill_target(
        &dir.path().join("cursor"),
        &alias_parent,
        SkillInstallMode::Link,
        true,
    )
    .unwrap();
    assert_eq!(mode, SkillInstallMode::Link);
    let alias_link = alias_parent.join("demo");
    let mut duplicate = dst_store
        .list_skill_installs_for_skill(&sk.id)
        .unwrap()
        .remove(0);
    duplicate.id = "inst_second_project".into();
    duplicate.target_kind = "project".into();
    duplicate.target_id = "second-project".into();
    duplicate.target_path = format_posix_path(&alias_link);
    dst_store.upsert_skill_install(&duplicate).unwrap();
    let original_installs = dst_store.list_skill_installs_for_skill(&sk.id).unwrap();
    let original_versions: Vec<_> = dst_store
        .list_skill_versions(&sk.id)
        .unwrap()
        .into_iter()
        .map(|version| (version.id, version.content_hash))
        .collect();
    let db = rusqlite::Connection::open(dir.path().join("dst.db")).unwrap();
    db.execute_batch(
        "CREATE TRIGGER reject_shared_links BEFORE INSERT ON skill_versions
         WHEN NEW.trigger = 'import' BEGIN SELECT RAISE(ABORT, 'injected shared link commit failure'); END;",
    ).unwrap();
    let error = stage().unwrap().commit(&dst_store).unwrap_err();
    assert!(
        error
            .to_string()
            .contains("injected shared link commit failure")
    );
    assert!(link_points_to(&client_link, &old_payload));
    assert!(link_points_to(&alias_link, &old_payload));
    let restored = dst_store.list_skill_installs_for_skill(&sk.id).unwrap();
    assert_eq!(restored.len(), 2);
    for install in &original_installs {
        assert!(restored.iter().any(|row| row.id == install.id
            && row.target_path == install.target_path
            && row.content_hash == install.content_hash
            && row.installed_at == install.installed_at));
    }
    assert_eq!(
        dst_store
            .list_skill_versions(&sk.id)
            .unwrap()
            .into_iter()
            .map(|version| (version.id, version.content_hash))
            .collect::<Vec<_>>(),
        original_versions
    );
    db.execute_batch("DROP TRIGGER reject_shared_links")
        .unwrap();
    let mut link_publications = 0;
    stage()
        .unwrap()
        .commit_with_rename(&dst_store, |from, to| {
            if from
                .file_name()
                .is_some_and(|name| name.to_string_lossy().starts_with(".backup-link-stage-"))
            {
                link_publications += 1;
            }
            fs::rename(from, to)
        })
        .unwrap();
    assert_eq!(link_publications, 1);
    let new_payload = preferred_skill_payload_dir(&dst_dir, &sk.id, "new-slug");
    assert!(new_payload.join("SKILL.md").is_file());
    assert!(link_points_to(&client_link, &new_payload));
    assert!(link_points_to(&alias_link, &new_payload));
    let installs = dst_store.list_skill_installs_for_skill(&sk.id).unwrap();
    assert_eq!(installs.len(), 2);
    assert!(
        installs
            .iter()
            .all(|install| install.content_hash == sk.content_hash)
    );
    remove_managed_target(&alias_parent).unwrap();
}

#[test]
fn backup_preview_and_commit_reject_equivalent_library_ids() {
    let tmp = tempfile::tempdir().unwrap();
    let store = ZevanStore::open(&tmp.path().join("skills.db")).unwrap();
    let root = tmp.path().join("skills");
    let skill = create_blank_library_skill(&store, &root, "demo", None, None, "", &[]).unwrap();
    let payload = resolve_skill_payload_dir(&root, &skill.id, &skill.dir_name);
    let mut bundle = export_skills_bundle(&store, &root).unwrap();
    let alias = skill.id.to_ascii_uppercase();
    let bytes = fs::read(payload.join("SKILL.md")).unwrap();
    bundle.archive_base64 =
        BASE64_STD.encode(pack_skills_to_zip_bytes(&[(alias.clone(), payload.clone())]).unwrap());
    bundle.skills[0].id = alias.clone();
    for mode in [BackupMode::Merge, BackupMode::Overwrite] {
        let error = preview_skills_backup(&store, &root, Some(&bundle), mode).unwrap_err();
        assert!(matches!(error, ZevanError::Conflict(msg) if msg.contains("existing library ID")));
        let error = import_skills_bundle(&store, &root, Some(&bundle), mode).unwrap_err();
        assert!(matches!(error, ZevanError::Conflict(msg) if msg.contains("existing library ID")));
        assert!(store.get_skill(&alias).unwrap().is_none());
        assert_eq!(fs::read(payload.join("SKILL.md")).unwrap(), bytes);
    }

    let empty_store = ZevanStore::open(&tmp.path().join("empty.db")).unwrap();
    let prepared = prepare_skills_import(Some(&bundle), BackupMode::Merge)
        .unwrap()
        .unwrap();
    let empty_root = tmp.path().join("empty");
    let staged = prepared.prepare_commit(&empty_store, &empty_root).unwrap();
    let occupied = empty_root.join(&alias);
    fs::create_dir(&occupied).unwrap();
    fs::write(occupied.join("SKILL.md"), b"local files").unwrap();
    let error = staged.commit(&empty_store).unwrap_err();
    assert!(matches!(error, ZevanError::Conflict(msg) if msg.contains("became occupied")));
    let error = preview_skills_backup(&empty_store, &empty_root, Some(&bundle), BackupMode::Merge)
        .unwrap_err();
    assert!(matches!(error, ZevanError::Conflict(msg) if msg.contains("occupied library slot")));
    assert_eq!(fs::read(occupied.join("SKILL.md")).unwrap(), b"local files");
    assert!(empty_store.get_skill(&alias).unwrap().is_none());
}

#[test]
fn backup_round_trip_preserves_flat_layout_without_rebuilding_links_and_imports_legacy_nested() {
    let dir = tempfile::tempdir().unwrap();
    let src_store = ZevanStore::open(&dir.path().join("src.db")).unwrap();
    let src_dir = dir.path().join("src-store");

    // 1. Flat single-version skill + legacy <slug>-<8hex>/<slug>/ skill
    let flat = create_blank_library_skill(&src_store, &src_dir, "flat-demo", None, None, "V1", &[])
        .unwrap();
    assert_eq!(flat.id, "flat-demo");
    assert!(src_dir.join("flat-demo/SKILL.md").is_file());

    let legacy_id = "legacy-demo-a1b2c3d4";
    let legacy_payload = src_dir.join(legacy_id).join("legacy-demo");
    fs::create_dir_all(&legacy_payload).unwrap();
    fs::write(
        legacy_payload.join("SKILL.md"),
        "---\nname: legacy-demo\ndescription: Legacy\n---\nBody\n",
    )
    .unwrap();
    let legacy_tree = collect_skill_tree(&legacy_payload).unwrap();
    let (lv1, lf1) =
        build_version_snapshot_records(&src_dir, legacy_id, 1, "import", None, 1, &legacy_tree)
            .unwrap();
    src_store
        .insert_skill_with_tags_and_version(
            &SkillRecord {
                id: legacy_id.into(),
                dir_name: "legacy-demo".into(),
                display_name: "Legacy".into(),
                variant_note: None,
                description: "Legacy".into(),
                source_type: "local".into(),
                source_ref: None,
                source_subpath: None,
                source_commit: None,
                has_upstream_update: false,
                content_hash: legacy_tree.content_hash,
                created_at: 1,
                updated_at: 1,
            },
            &[],
            &lv1,
            &lf1,
        )
        .unwrap();

    let bundle = export_skills_bundle(&src_store, &src_dir).unwrap();

    // Restoring into a fresh library preserves flat layout and legacy nested layout
    let dst_store = ZevanStore::open(&dir.path().join("dst.db")).unwrap();
    let dst_dir = dir.path().join("dst-store");
    let imported =
        import_skills_bundle(&dst_store, &dst_dir, Some(&bundle), BackupMode::Merge).unwrap();
    assert_eq!(imported.added.len(), 2);
    assert!(dst_dir.join("flat-demo/SKILL.md").is_file());
    assert!(!dst_dir.join("flat-demo/flat-demo").exists());
    assert!(
        dst_dir
            .join(legacy_id)
            .join("legacy-demo/SKILL.md")
            .is_file()
    );

    // Overwriting an existing flat skill with a managed link skips unnecessary link rebuilds
    let link_slot = dir.path().join("client/flat-demo");
    install_skill_target(
        &dst_dir.join("flat-demo"),
        &link_slot,
        SkillInstallMode::Link,
        true,
    )
    .unwrap();
    dst_store
        .upsert_skill_install(&SkillInstallRecord {
            id: "inst_flat".into(),
            skill_id: flat.id.clone(),
            target_kind: "client".into(),
            target_id: "cursor".into(),
            target_client_id: "cursor".into(),
            target_path: format_posix_path(&link_slot),
            mode: "link".into(),
            fallback_reason: None,
            content_hash: flat.content_hash,
            installed_at: 1,
        })
        .unwrap();

    let staged = prepare_skills_import(Some(&bundle), BackupMode::Overwrite)
        .unwrap()
        .unwrap()
        .prepare_commit(&dst_store, &dst_dir)
        .unwrap();
    assert!(
        staged.install_rebuilds.is_empty(),
        "flat restore keeping the same slot must not schedule link rebuilds"
    );
    staged.commit(&dst_store).unwrap();
    assert!(dst_dir.join("flat-demo/SKILL.md").is_file());
    assert!(!dst_dir.join("flat-demo/flat-demo").exists());
    assert!(link_points_to(&link_slot, &dst_dir.join("flat-demo")));
}

#[test]
fn skills_backup_group_notes_round_trip_merge_overwrite_and_legacy_compat() {
    let dir = tempfile::tempdir().unwrap();
    let src_store = ZevanStore::open(&dir.path().join("src.db")).unwrap();
    let src_dir = dir.path().join("src-store");
    create_blank_library_skill(&src_store, &src_dir, "lark-doc", None, None, "Doc", &[]).unwrap();
    src_store
        .set_skill_group_note("prefix:lark", Some("飞书官方套件"))
        .unwrap();
    src_store
        .set_skill_group_note("repo:acme/tools", Some("团队工具集"))
        .unwrap();

    let bundle = export_skills_bundle(&src_store, &src_dir).unwrap();
    assert_eq!(bundle.group_notes.len(), 2);
    assert_eq!(
        bundle.group_notes.get("prefix:lark").map(String::as_str),
        Some("飞书官方套件")
    );

    let dst_store = ZevanStore::open(&dir.path().join("dst.db")).unwrap();
    let dst_dir = dir.path().join("dst-store");
    dst_store
        .set_skill_group_note("prefix:lark", Some("本地保留备注"))
        .unwrap();
    dst_store
        .set_skill_group_note("prefix:local-only", Some("仅本地分组"))
        .unwrap();

    // Merge mode keeps existing local group note and adds missing ones
    import_skills_bundle(&dst_store, &dst_dir, Some(&bundle), BackupMode::Merge).unwrap();
    let after_merge = dst_store.list_skill_group_notes().unwrap();
    assert_eq!(
        after_merge.get("prefix:lark").map(String::as_str),
        Some("本地保留备注")
    );
    assert_eq!(
        after_merge.get("repo:acme/tools").map(String::as_str),
        Some("团队工具集")
    );
    assert_eq!(
        after_merge.get("prefix:local-only").map(String::as_str),
        Some("仅本地分组")
    );

    // Overwrite mode updates matching keys while leaving unmentioned local notes intact
    import_skills_bundle(&dst_store, &dst_dir, Some(&bundle), BackupMode::Overwrite).unwrap();
    let after_overwrite = dst_store.list_skill_group_notes().unwrap();
    assert_eq!(
        after_overwrite.get("prefix:lark").map(String::as_str),
        Some("飞书官方套件")
    );
    assert_eq!(
        after_overwrite.get("prefix:local-only").map(String::as_str),
        Some("仅本地分组")
    );

    // Legacy bundle missing groupNotes deserializes cleanly and preserves existing notes
    let mut raw_val = serde_json::to_value(&bundle).unwrap();
    raw_val.as_object_mut().unwrap().remove("groupNotes");
    let legacy_bundle: SkillsBackupBundle = serde_json::from_value(raw_val).unwrap();
    assert!(legacy_bundle.group_notes.is_empty());
    import_skills_bundle(
        &dst_store,
        &dst_dir,
        Some(&legacy_bundle),
        BackupMode::Overwrite,
    )
    .unwrap();
    assert_eq!(
        dst_store
            .list_skill_group_notes()
            .unwrap()
            .get("prefix:lark")
            .map(String::as_str),
        Some("飞书官方套件")
    );

    // Group-notes-only bundle (no skills) still restores notes cleanly
    let notes_only_store = ZevanStore::open(&dir.path().join("notes-only.db")).unwrap();
    let empty_zip = pack_skills_to_zip_bytes(&[]).unwrap();
    let notes_only_bundle = SkillsBackupBundle {
        skills: Vec::new(),
        archive_base64: BASE64_STD.encode(empty_zip),
        group_notes: [("prefix:only".to_string(), "仅备注恢复".to_string())]
            .into_iter()
            .collect(),
    };
    import_skills_bundle(
        &notes_only_store,
        &dir.path().join("notes-only-store"),
        Some(&notes_only_bundle),
        BackupMode::Merge,
    )
    .unwrap();
    assert_eq!(
        notes_only_store
            .list_skill_group_notes()
            .unwrap()
            .get("prefix:only")
            .map(String::as_str),
        Some("仅备注恢复")
    );
}
