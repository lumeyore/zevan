use super::*;
use crate::{
    skills::{
        fs_util::store_blobs_dir,
        versions::{restore_skill_version, save_library_skill_file},
    },
    store::SkillGitPullUpdate,
};

#[test]
fn restore_and_overwrite_keep_oldest_assets_at_history_limit() {
    let tmp = tempfile::tempdir().unwrap();
    let src = ZevanStore::open(&tmp.path().join("source.db")).unwrap();
    let src_dir = tmp.path().join("source");
    let skill = create_blank_library_skill(&src, &src_dir, "demo", None, None, "", &[]).unwrap();
    let payload = resolve_skill_payload_dir(&src_dir, &skill.id, &skill.dir_name);
    let asset = b"\x00v1\xff";
    let shared = b"\x00cross-skill\xff";
    fs::write(payload.join("asset.bin"), asset).unwrap();
    fs::write(payload.join("shared.bin"), shared).unwrap();
    let mut bundle = export_skills_bundle(&src, &src_dir).unwrap();
    bundle.skills[0].source_type = "git".into();
    bundle.skills[0].source_ref = Some("https://example.com/demo".into());
    bundle.skills[0].source_subpath = Some("skills/demo".into());
    bundle.skills[0].source_commit = Some("commit-a".into());
    fs::remove_file(payload.join("shared.bin")).unwrap();
    let second = create_blank_library_skill(&src, &src_dir, "second", None, None, "", &[]).unwrap();
    let second_payload = resolve_skill_payload_dir(&src_dir, &second.id, &second.dir_name);
    fs::write(second_payload.join("shared.bin"), shared).unwrap();
    let mut overwrite_bundle = export_skills_bundle(&src, &src_dir).unwrap();
    *overwrite_bundle
        .skills
        .iter_mut()
        .find(|record| record.id == skill.id)
        .unwrap() = bundle.skills[0].clone();
    overwrite_bundle
        .skills
        .sort_by_key(|record| record.id != skill.id);

    for (count, overwrite) in [(49, false), (50, false), (49, true), (50, true)] {
        let db_path = tmp.path().join(format!("history-{count}-{overwrite}.db"));
        let db = ZevanStore::open(&db_path).unwrap();
        let root = tmp.path().join(format!("history-{count}-{overwrite}"));
        import_skills_bundle(&db, &root, Some(&bundle), BackupMode::Merge).unwrap();
        let payload = resolve_skill_payload_dir(&root, &skill.id, &skill.dir_name);
        let asset_path = payload.join("asset.bin");
        let discarded = payload.join("discarded.bin");
        let discarded_bytes = b"\x00only-v2\xff";
        let discarded_blob =
            store_blobs_dir(&root).join(hash_skill_file_bytes(discarded_bytes, true));
        fs::remove_file(&asset_path).unwrap();
        fs::remove_file(payload.join("shared.bin")).unwrap();
        let initial = db.list_skill_versions(&skill.id).unwrap().remove(0);
        let edit_count = if overwrite { count - 2 } else { count };
        fs::write(&discarded, discarded_bytes).unwrap();
        for n in 2..=edit_count {
            save_library_skill_file(
                &db,
                &root,
                &skill.id,
                "notes.md",
                &format!("Edit {n}"),
                false,
                None,
            )
            .unwrap();
            if n == 2 {
                fs::remove_file(&discarded).unwrap();
            }
        }
        assert!(discarded_blob.is_file());
        if overwrite {
            let before_pull = db.get_skill(&skill.id).unwrap().unwrap();
            let tree = collect_skill_tree(&payload).unwrap();
            let (mut pre, files) =
                build_version_snapshot_records(&root, &skill.id, 0, "pre_update", None, 2, &tree)
                    .unwrap();
            let (mut pulled, pulled_files) =
                build_version_snapshot_records(&root, &skill.id, 0, "import", None, 3, &tree)
                    .unwrap();
            db.update_skill_after_git_pull(
                &SkillGitPullUpdate {
                    id: &skill.id,
                    display_name: "demo",
                    description: "",
                    source_commit: Some("commit-b"),
                    content_hash: &tree.content_hash,
                    updated_at: 3,
                },
                (&mut pre, &files),
                (&mut pulled, &pulled_files),
            )
            .unwrap();
            let conn = rusqlite::Connection::open(&db_path).unwrap();
            conn.execute(
                "UPDATE skills SET source_ref = 'https://example.com/new', source_subpath = 'new/path'
                 WHERE id = ?1",
                [&skill.id],
            ).unwrap();
            assert!(!db.update_skill_git_state(&before_pull, true, 4).unwrap());
            let checked = db.get_skill(&skill.id).unwrap().unwrap();
            assert!(db.update_skill_git_state(&checked, true, 4).unwrap());
            assert_eq!(db.list_skill_versions(&skill.id).unwrap().len(), count);

            let outcome =
                import_skills_bundle(&db, &root, Some(&overwrite_bundle), BackupMode::Overwrite)
                    .unwrap();
            assert_eq!(outcome.overwritten.len(), 1);
            assert_eq!(outcome.added.len(), 1);
            let restored = db.get_skill(&skill.id).unwrap().unwrap();
            assert_eq!(restored.source_commit.as_deref(), Some("commit-a"));
            assert_eq!(restored.source_ref, bundle.skills[0].source_ref);
            assert_eq!(restored.source_subpath, bundle.skills[0].source_subpath);
            assert!(!restored.has_upstream_update);
            assert!(!db.update_skill_git_state(&checked, true, 5).unwrap());
            let mut stale_ref = restored.clone();
            stale_ref.source_ref = checked.source_ref;
            let mut stale_path = restored;
            stale_path.source_subpath = checked.source_subpath;
            assert!(!db.update_skill_git_state(&stale_ref, true, 6).unwrap());
            assert!(!db.update_skill_git_state(&stale_path, true, 6).unwrap());
            let imported = db.list_skill_versions(&skill.id).unwrap().remove(0);
            assert_eq!(imported.version_num, count as i64 + 2);
            assert!(
                db.get_skill_version(&skill.id, &initial.id)
                    .unwrap()
                    .is_none()
            );
            assert_eq!(
                imported.content_hash,
                db.get_skill(&skill.id).unwrap().unwrap().content_hash
            );
            let mut expected_blobs = HashSet::from([
                hash_skill_file_bytes(asset, true),
                hash_skill_file_bytes(shared, true),
            ]);
            if count == 49 {
                expected_blobs.insert(hash_skill_file_bytes(discarded_bytes, true));
            }
            assert_eq!(
                db.list_referenced_skill_blob_hashes().unwrap(),
                expected_blobs
            );
            assert!(discarded_blob.is_file());
            gc_orphan_skill_blobs_with_grace(&db, &root, Duration::ZERO).unwrap();
            assert_eq!(discarded_blob.exists(), count == 49);
            let second_path = resolve_skill_payload_dir(&root, &second.id, &second.dir_name);
            let second_v1 = db.list_skill_versions(&second.id).unwrap().remove(0);
            fs::remove_file(second_path.join("shared.bin")).unwrap();
            restore_skill_version(&db, &root, &second.id, &second_v1.id).unwrap();
            assert_eq!(fs::read(second_path.join("shared.bin")).unwrap(), shared);
            assert_eq!(fs::read(&asset_path).unwrap(), asset);
            fs::remove_file(&asset_path).unwrap();
            restore_skill_version(&db, &root, &skill.id, &imported.id).unwrap();
        } else {
            fs::write(payload.join("unsaved-drift.txt"), "external").unwrap();
            let conn = rusqlite::Connection::open(&db_path).unwrap();
            conn.execute_batch(
                "CREATE TRIGGER reject_restored_snapshot BEFORE INSERT ON skill_versions
                 WHEN NEW.trigger = 'restore'
                 BEGIN SELECT RAISE(ABORT, 'injected restore failure'); END;",
            )
            .unwrap();
            let error = restore_skill_version(&db, &root, &skill.id, &initial.id).unwrap_err();
            assert!(error.to_string().contains("injected restore failure"));
            assert!(!asset_path.exists());
            assert_eq!(
                fs::read_to_string(payload.join("notes.md")).unwrap(),
                format!("Edit {count}")
            );
            assert_eq!(db.list_skill_versions(&skill.id).unwrap().len(), count);
            assert!(
                db.get_skill_version(&skill.id, &initial.id)
                    .unwrap()
                    .is_some()
            );
            conn.execute_batch("DROP TRIGGER reject_restored_snapshot")
                .unwrap();

            let (pre, restored) =
                restore_skill_version(&db, &root, &skill.id, &initial.id).unwrap();
            assert_eq!(pre.trigger, "pre_restore");
            assert_eq!(pre.version_num, count as i64 + 1);
            assert_eq!(restored.trigger, "restore");
            assert_eq!(restored.version_num, count as i64 + 2);
            gc_orphan_skill_blobs_with_grace(&db, &root, Duration::ZERO).unwrap();
            assert_eq!(discarded_blob.exists(), count == 49);
            fs::remove_file(&asset_path).unwrap();
            restore_skill_version(&db, &root, &skill.id, &restored.id).unwrap();
        }
        assert_eq!(fs::read(&asset_path).unwrap(), asset);
        assert_eq!(db.list_skill_versions(&skill.id).unwrap().len(), 50);
    }
}
