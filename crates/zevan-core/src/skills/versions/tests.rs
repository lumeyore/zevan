use super::*;
use crate::{
    skills::{
        diff::DiffStatus, frontmatter::render_blank_skill_md, fs_util::hash_skill_file_bytes,
        workbench::create_blank_library_skill,
    },
    store::SkillRecord,
};

fn version_summary(store: &ZevanStore, skill_id: &str) -> Vec<(i64, String)> {
    store
        .list_skill_versions(skill_id)
        .expect("list versions")
        .into_iter()
        .map(|v| (v.version_num, v.trigger))
        .collect()
}

#[test]
fn edit_diff_and_restore_deduplicates_matching_pre_restore_and_records_restore_trigger() {
    let tmp = tempfile::tempdir().expect("tmp");
    let store = ZevanStore::open(&tmp.path().join("zevan.db")).expect("db");
    let store_dir = tmp.path().join("skills");
    let skill =
        create_blank_library_skill(&store, &store_dir, "demo", None, None, "V1", &[]).unwrap();
    let skill_id = skill.id.as_str();
    let v1 = store.list_skill_versions(skill_id).unwrap().remove(0);

    let (_, v2) = save_library_skill_file(
        &store,
        &store_dir,
        skill_id,
        "SKILL.md",
        "---\nname: demo\ndescription: V2\n---\nEdited\n",
        false,
        None,
    )
    .expect("save edit");
    assert_eq!(v2.version_num, 2);

    let (_, diffs) =
        diff_skill_version(&store, &store_dir, skill_id, &v1.id, Some(&v2.id)).expect("diff");
    assert!(
        diffs
            .iter()
            .any(|d| d.rel_path == "SKILL.md" && d.status == DiffStatus::Modified)
    );
    assert!(read_library_skill_file(&store, &store_dir, skill_id, "../escape").is_err());

    let (backup, restored) =
        restore_skill_version(&store, &store_dir, skill_id, &v1.id).expect("restore");
    assert_eq!(backup.id, v2.id);
    assert_eq!(backup.trigger, "edit");
    assert_eq!(restored.trigger, "restore");
    assert_eq!(restored.version_num, 3);
    assert_eq!(restored.note.as_deref(), Some("Restored v1"));
    assert_eq!(
        version_summary(&store, skill_id),
        vec![
            (3, "restore".into()),
            (2, "edit".into()),
            (1, "import".into())
        ]
    );
    let current = read_library_skill_file(&store, &store_dir, skill_id, "SKILL.md").expect("read");
    assert!(current.text.expect("text").contains("description: V1"));
}

#[test]
fn restore_keeps_pre_restore_backup_when_disk_drifted_externally() {
    let tmp = tempfile::tempdir().expect("tmp");
    let store = ZevanStore::open(&tmp.path().join("zevan.db")).expect("db");
    let store_dir = tmp.path().join("skills");
    let skill =
        create_blank_library_skill(&store, &store_dir, "demo", None, None, "V1", &[]).unwrap();
    let v1 = store.list_skill_versions(&skill.id).unwrap().remove(0);
    let lib_dir = resolve_skill_payload_dir(&store_dir, &skill.id, &skill.dir_name);

    let (_, v2) = save_library_skill_file(
        &store,
        &store_dir,
        &skill.id,
        "SKILL.md",
        "---\nname: demo\ndescription: V2\n---\nEdited\n",
        false,
        None,
    )
    .unwrap();
    assert_eq!(v2.version_num, 2);

    fs::write(lib_dir.join("external.md"), "unsaved external disk edit\n").unwrap();

    let (backup, restored) =
        restore_skill_version(&store, &store_dir, &skill.id, &v1.id).expect("restore with drift");
    assert_eq!(backup.trigger, "pre_restore");
    assert_eq!(backup.version_num, 3);
    assert_eq!(backup.note.as_deref(), Some("Backup before restoring v1"));
    assert_eq!(restored.trigger, "restore");
    assert_eq!(restored.version_num, 4);
    assert_eq!(restored.note.as_deref(), Some("Restored v1"));
    assert!(!lib_dir.join("external.md").exists());
    assert_eq!(
        version_summary(&store, &skill.id),
        vec![
            (4, "restore".into()),
            (3, "pre_restore".into()),
            (2, "edit".into()),
            (1, "import".into()),
        ]
    );

    // Restoring the pre_restore snapshot recovers the external disk edit
    restore_skill_version(&store, &store_dir, &skill.id, &backup.id).unwrap();
    assert_eq!(
        fs::read_to_string(lib_dir.join("external.md")).unwrap(),
        "unsaved external disk edit\n"
    );
}

#[test]
fn delete_file_blocks_case_insensitive_skill_md_and_unlinks_internal_symlinks() {
    let tmp = tempfile::tempdir().expect("tmp");
    let store = ZevanStore::open(&tmp.path().join("zevan.db")).expect("db");
    let store_dir = tmp.path().join("skills");
    let skill_id = "sk-del-guard";
    let lib_dir = crate::skills::fs_util::canonical_skill_payload_dir(&store_dir, skill_id, "demo");
    fs::create_dir_all(lib_dir.join("sub")).expect("mkdir");
    fs::write(
        lib_dir.join("SKILL.md"),
        render_blank_skill_md("demo", "demo", "Protected"),
    )
    .expect("write skill");
    fs::write(lib_dir.join("sub/keep.txt"), b"keep-me").expect("write sub file");

    let tree = collect_skill_tree(&lib_dir).expect("collect");
    let (v1, v1_files) =
        build_version_snapshot_records(&store_dir, skill_id, 1, "import", Some("v1"), 10, &tree)
            .expect("snap");
    store
        .insert_skill_with_tags_and_version(
            &SkillRecord {
                id: skill_id.into(),
                dir_name: "demo".into(),
                display_name: "demo".into(),
                variant_note: None,
                description: "Protected".into(),
                source_type: "blank".into(),
                source_ref: None,
                source_subpath: None,
                source_commit: None,
                has_upstream_update: false,
                content_hash: tree.content_hash,
                created_at: 10,
                updated_at: 10,
            },
            &[],
            &v1,
            &v1_files,
        )
        .expect("insert");

    for bad in ["SKILL.md", "skill.md", "Skill.md"] {
        assert!(
            delete_library_skill_file(&store, &store_dir, skill_id, bad).is_err(),
            "expected deletion of `{bad}` to be rejected"
        );
    }
    assert!(lib_dir.join("SKILL.md").is_file());

    let link_path = lib_dir.join("sub-link");
    let _ = crate::skills::fs_links::install_skill_target(
        &lib_dir.join("sub"),
        &link_path,
        crate::config::SkillInstallMode::Link,
        true,
    )
    .expect("create internal link");
    delete_library_skill_file(&store, &store_dir, skill_id, "sub-link")
        .expect("unlink internal symlink");
    assert!(!link_path.exists());
    assert_eq!(
        fs::read_to_string(lib_dir.join("sub/keep.txt")).expect("read target"),
        "keep-me"
    );
}

#[test]
fn restore_recovers_modified_or_deleted_binary_and_oversized_assets_from_blobs() {
    let tmp = tempfile::tempdir().expect("tmp");
    let store = ZevanStore::open(&tmp.path().join("zevan.db")).expect("db");
    let store_dir = tmp.path().join("skills");
    let skill_id = "sk-bin-restore";
    let lib_dir = crate::skills::fs_util::canonical_skill_payload_dir(&store_dir, skill_id, "demo");
    fs::create_dir_all(&lib_dir).expect("mkdir");
    fs::write(
        lib_dir.join("SKILL.md"),
        render_blank_skill_md("demo", "demo", "V1"),
    )
    .unwrap();
    let v1_bin = b"\x00\x01\x02v1-bin".to_vec();
    let v1_big = vec![b'1'; MAX_TEXT_SNAPSHOT_BYTES + 32];
    fs::write(lib_dir.join("asset.bin"), &v1_bin).unwrap();
    fs::write(lib_dir.join("big.txt"), &v1_big).unwrap();

    let tree_v1 = collect_skill_tree(&lib_dir).expect("collect v1");
    let (v1, v1_files) =
        build_version_snapshot_records(&store_dir, skill_id, 1, "import", Some("v1"), 10, &tree_v1)
            .unwrap();
    store
        .insert_skill_with_tags_and_version(
            &SkillRecord {
                id: skill_id.into(),
                dir_name: "demo".into(),
                display_name: "demo".into(),
                variant_note: None,
                description: "V1".into(),
                source_type: "blank".into(),
                source_ref: None,
                source_subpath: None,
                source_commit: None,
                has_upstream_update: false,
                content_hash: tree_v1.content_hash,
                created_at: 10,
                updated_at: 10,
            },
            &[],
            &v1,
            &v1_files,
        )
        .unwrap();

    // Simulate v2 replacing asset.bin and deleting big.txt, then saving a new snapshot
    let v2_bin = b"\x00\x09\x08v2-bin".to_vec();
    fs::write(lib_dir.join("asset.bin"), &v2_bin).unwrap();
    fs::remove_file(lib_dir.join("big.txt")).unwrap();
    let (_, _) = save_library_skill_file(
        &store,
        &store_dir,
        skill_id,
        "SKILL.md",
        "---\nname: demo\ndescription: V2\n---\nV2\n",
        false,
        None,
    )
    .unwrap();

    // Restoring v1 must recover v1 binary + oversized assets and preserve v2 in pre_restore
    let (pre_restore, _) =
        restore_skill_version(&store, &store_dir, skill_id, &v1.id).expect("restore v1");
    assert_eq!(fs::read(lib_dir.join("asset.bin")).unwrap(), v1_bin);
    assert_eq!(fs::read(lib_dir.join("big.txt")).unwrap(), v1_big);

    // Rolling forward to pre_restore must recover v2 binary and drop big.txt
    let _ =
        restore_skill_version(&store, &store_dir, skill_id, &pre_restore.id).expect("restore v2");
    assert_eq!(fs::read(lib_dir.join("asset.bin")).unwrap(), v2_bin);
    assert!(!lib_dir.join("big.txt").exists());

    // Missing both live disk and `.blobs` must abort before modifying library_dir or DB
    fs::remove_dir_all(crate::skills::fs_util::store_blobs_dir(&store_dir)).unwrap();
    let history = history_identity(&store, skill_id);
    let err = restore_skill_version(&store, &store_dir, skill_id, &v1.id).unwrap_err();
    assert!(matches!(err, ZevanError::Validation(message) if
        message.contains("cannot restore") && message.contains("asset.bin") && message.contains("missing")));
    assert_eq!(fs::read(lib_dir.join("asset.bin")).unwrap(), v2_bin);
    assert_eq!(history_identity(&store, skill_id), history);
}

#[test]
fn recovery_works_when_dir_missing_or_dangling_symlink_and_gc_removes_orphan_blobs() {
    let dir = tempfile::tempdir().unwrap();
    let store_dir = dir.path().join("store");
    let db_path = dir.path().join("zevan.db");
    let store = ZevanStore::open(&db_path).unwrap();
    let skill_id = "sk_rec";
    let lib_dir = crate::skills::fs_util::canonical_skill_payload_dir(&store_dir, skill_id, "demo");
    fs::create_dir_all(&lib_dir).unwrap();
    fs::write(lib_dir.join("SKILL.md"), b"---\nname: demo\n---\nv1\n").unwrap();
    let t1 = collect_skill_tree(&lib_dir).unwrap();
    let (v1, f1) =
        build_version_snapshot_records(&store_dir, skill_id, 1, "import", None, 1, &t1).unwrap();
    store
        .insert_skill_with_tags_and_version(
            &crate::store::SkillRecord {
                id: skill_id.into(),
                dir_name: "demo".into(),
                display_name: "demo".into(),
                variant_note: None,
                description: String::new(),
                source_type: "blank".into(),
                source_ref: None,
                source_subpath: None,
                source_commit: None,
                has_upstream_update: false,
                content_hash: t1.content_hash,
                created_at: 1,
                updated_at: 1,
            },
            &[],
            &v1,
            &f1,
        )
        .unwrap();

    // Ignored paths must be rejected in save_library_skill_file
    assert!(
        save_library_skill_file(
            &store,
            &store_dir,
            skill_id,
            ".git/config",
            "bad",
            true,
            None
        )
        .is_err()
    );

    // Delete folder completely and restore from DB snapshot
    fs::remove_dir_all(&lib_dir).unwrap();
    let count_before = store.list_skill_versions(skill_id).unwrap().len();
    let (_, restored) = restore_skill_version(&store, &store_dir, skill_id, &v1.id).unwrap();
    assert!(lib_dir.join("SKILL.md").is_file());
    assert_eq!(restored.version_num, 2);
    assert_eq!(
        store.list_skill_versions(skill_id).unwrap().len(),
        count_before + 1
    );

    // Create dangling/escaping symlink inside lib_dir, restore succeeds and delete unlinks it
    let missing_target = dir.path().join("missing-outside");
    let sym_path = lib_dir.join("bad-sym");
    #[cfg(windows)]
    let linked = crate::skills::fs_links::install_skill_target(
        &missing_target,
        &sym_path,
        crate::config::SkillInstallMode::Link,
        true,
    )
    .is_ok();
    #[cfg(unix)]
    let linked = std::os::unix::fs::symlink(&missing_target, &sym_path).is_ok();
    if linked {
        assert!(restore_skill_version(&store, &store_dir, skill_id, &v1.id).is_ok());
        assert!(!sym_path.exists());
        #[cfg(unix)]
        let _ = std::os::unix::fs::symlink(&missing_target, &sym_path);
        #[cfg(windows)]
        let _ = crate::skills::fs_links::install_skill_target(
            &missing_target,
            &sym_path,
            crate::config::SkillInstallMode::Link,
            true,
        );
        if fs::symlink_metadata(&sym_path).is_ok() {
            assert!(delete_library_skill_file(&store, &store_dir, skill_id, "bad-sym").is_ok());
            assert!(fs::symlink_metadata(&sym_path).is_err());
        }
    }

    // GC removes orphan blobs older than min_age while preserving active/tmp blobs
    let blobs = store_blobs_dir(&store_dir);
    fs::create_dir_all(&blobs).unwrap();
    let orphan = blobs.join("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");
    let inflight = blobs.join(".tmp-123");
    fs::write(&orphan, b"orphan").unwrap();
    fs::write(&inflight, b"tmp").unwrap();
    assert_eq!(
        gc_orphan_skill_blobs_with_grace(&store, &store_dir, Duration::ZERO).unwrap(),
        1
    );
    assert!(!orphan.exists());
    assert!(inflight.is_file());
}

#[test]
fn reused_blob_mtime_refresh_survives_orphan_gc_grace_window() {
    let dir = tempfile::tempdir().unwrap();
    let store_dir = dir.path().join("store");
    let store = ZevanStore::open(&dir.path().join("zevan.db")).unwrap();
    let skill_id = "sk_reuse";
    let lib_dir = crate::skills::fs_util::canonical_skill_payload_dir(&store_dir, skill_id, "demo");
    fs::create_dir_all(&lib_dir).unwrap();
    fs::write(lib_dir.join("SKILL.md"), b"---\nname: demo\n---\n").unwrap();
    let bin_payload = b"\x00\x01\x02\x03reused-binary".to_vec();
    fs::write(lib_dir.join("asset.bin"), &bin_payload).unwrap();

    let tree = collect_skill_tree(&lib_dir).unwrap();
    let bin_hash = tree
        .files
        .iter()
        .find(|f| f.rel_path == "asset.bin")
        .unwrap()
        .content_hash
        .clone();
    let blobs = store_blobs_dir(&store_dir);
    fs::create_dir_all(&blobs).unwrap();
    let reused_blob = blobs.join(&bin_hash);
    fs::write(&reused_blob, &bin_payload).unwrap();
    let stale_time = SystemTime::now() - Duration::from_secs(3600);
    let file = fs::File::options().write(true).open(&reused_blob).unwrap();
    file.set_modified(stale_time).unwrap();
    drop(file);

    // Snapshot build reuses existing blob and refreshes its mtime before DB commit
    let (_ver, _files) =
        build_version_snapshot_records(&store_dir, skill_id, 1, "import", None, 1, &tree).unwrap();

    assert_eq!(
        gc_orphan_skill_blobs_with_grace(&store, &store_dir, Duration::from_secs(60)).unwrap(),
        0
    );
    assert!(reused_blob.is_file());
}

/// Returns the persisted version IDs and hashes in history order.
fn history_identity(store: &ZevanStore, id: &str) -> Vec<(String, String)> {
    store
        .list_skill_versions(id)
        .unwrap()
        .into_iter()
        .map(|v| (v.id, v.content_hash))
        .collect()
}

#[test]
fn failed_edit_commits_restore_original_entries_and_leave_only_unreferenced_new_blobs() {
    let dir = tempfile::tempdir().unwrap();
    let db = dir.path().join("zevan.db");
    let store = ZevanStore::open(&db).unwrap();
    let store_dir = dir.path().join("skills");
    let skill =
        create_blank_library_skill(&store, &store_dir, "demo", None, None, "Before", &[]).unwrap();
    let live = resolve_skill_payload_dir(&store_dir, &skill.id, &skill.dir_name);
    let asset = b"\x00original";
    let original_hash = hash_skill_file_bytes(asset, true);
    fs::write(live.join("asset.bin"), asset).unwrap();
    save_library_skill_file(
        &store, &store_dir, &skill.id, "note.txt", "before", true, None,
    )
    .unwrap();

    let history = history_identity(&store, &skill.id);
    let live_hash = collect_skill_tree(&live).unwrap().content_hash;
    rusqlite::Connection::open(db)
        .unwrap()
        .execute_batch(
            "CREATE TABLE fault (id TEXT REFERENCES skills(id) DEFERRABLE INITIALLY DEFERRED);
         CREATE TRIGGER fail_edit AFTER INSERT ON skill_versions WHEN NEW.trigger = 'edit'
         BEGIN INSERT INTO fault VALUES ('missing-skill'); END;",
        )
        .unwrap();

    let new_content = "\0uncommitted";
    let errors = [
        save_library_skill_file(
            &store, &store_dir, &skill.id, "note.txt", "after", false, None,
        )
        .unwrap_err(),
        save_library_skill_file(
            &store,
            &store_dir,
            &skill.id,
            "nested/new.bin",
            new_content,
            true,
            None,
        )
        .unwrap_err(),
        delete_library_skill_file(&store, &store_dir, &skill.id, "asset.bin").unwrap_err(),
    ];
    for err in errors {
        assert!(
            matches!(err, ZevanError::Storage(message) if message.contains("FOREIGN KEY constraint failed"))
        );
    }
    assert_eq!(fs::read(live.join("note.txt")).unwrap(), b"before");
    assert_eq!(fs::read(live.join("asset.bin")).unwrap(), asset);
    assert!(!live.join("nested").exists());
    assert_eq!(history_identity(&store, &skill.id), history);
    assert_eq!(
        store.get_skill(&skill.id).unwrap().unwrap().content_hash,
        live_hash
    );
    assert_eq!(collect_skill_tree(&live).unwrap().content_hash, live_hash);
    let referenced = store.list_referenced_skill_blob_hashes().unwrap();
    assert_eq!(referenced, HashSet::from([original_hash.clone()]));
    let orphan_hash = hash_skill_file_bytes(new_content.as_bytes(), true);
    let blobs = store_blobs_dir(&store_dir);
    assert_eq!(
        fs::read(blobs.join(&orphan_hash)).unwrap(),
        new_content.as_bytes()
    );
    assert_eq!(
        gc_orphan_skill_blobs_with_grace(&store, &store_dir, Duration::ZERO).unwrap(),
        1
    );
    assert!(!blobs.join(orphan_hash).exists());
    assert_eq!(fs::read(blobs.join(original_hash)).unwrap(), asset);
}

#[test]
fn pruning_a_skill_keeps_a_blob_staged_by_another_skill_until_it_commits() {
    let dir = tempfile::tempdir().unwrap();
    let store = ZevanStore::open(&dir.path().join("zevan.db")).unwrap();
    let store_dir = dir.path().join("skills");
    let a = create_blank_library_skill(&store, &store_dir, "alpha", None, None, "", &[]).unwrap();
    let b = create_blank_library_skill(&store, &store_dir, "beta", None, None, "", &[]).unwrap();
    let a_dir = resolve_skill_payload_dir(&store_dir, &a.id, &a.dir_name);
    let b_dir = resolve_skill_payload_dir(&store_dir, &b.id, &b.dir_name);
    let shared = b"\x00shared";
    let orphan = b"\x00only-alpha";
    let shared_text = b"line\n".repeat(220_000);
    let orphan_text = b"line\r\n".repeat(220_000);
    fs::write(a_dir.join("shared.bin"), shared).unwrap();
    fs::write(a_dir.join("orphan.bin"), orphan).unwrap();
    fs::write(a_dir.join("shared.txt"), &shared_text).unwrap();
    fs::write(a_dir.join("orphan.txt"), &orphan_text).unwrap();
    let first =
        record_pre_update_snapshot(&store, &store_dir, &a.id, "edit", "External assets").unwrap();
    for name in ["shared.bin", "orphan.bin", "shared.txt", "orphan.txt"] {
        fs::remove_file(a_dir.join(name)).unwrap();
    }
    for _ in 0..50 - 1 {
        record_pre_update_snapshot(&store, &store_dir, &a.id, "edit", "Fill retained history")
            .unwrap();
    }
    let (prepared, wait_prepared) = std::sync::mpsc::sync_channel(0);
    let (pruned, wait_pruned) = std::sync::mpsc::sync_channel(0);
    let b_version = std::thread::scope(|scope| {
        let (b_dir, store, store_dir, b, shared_text) =
            (&b_dir, &store, &store_dir, &b, &shared_text);
        let staged = scope.spawn(move || {
            fs::write(b_dir.join("shared.bin"), shared).unwrap();
            fs::write(b_dir.join("shared.txt"), shared_text).unwrap();
            let tree = collect_skill_tree(b_dir).unwrap();
            let (mut version, files) =
                build_version_snapshot_records(store_dir, &b.id, 0, "edit", None, 2, &tree)
                    .unwrap();
            prepared.send(()).unwrap();
            wait_pruned.recv().unwrap();
            store
                .record_skill_version_next_num(&mut version, &files)
                .unwrap();
            version
        });
        wait_prepared.recv().unwrap();
        let result =
            save_library_skill_file(store, store_dir, &a.id, "edited.md", "done", true, None);
        pruned.send(()).unwrap();
        result.unwrap();
        staged.join().unwrap()
    });
    assert!(store.get_skill_version(&a.id, &first.id).unwrap().is_none());
    let shared_hash = hash_skill_file_bytes(shared, true);
    let shared_raw_key = format!("raw-{}", crate::secret::sha256_hex(&shared_text));
    assert_eq!(
        store.list_referenced_skill_blob_hashes().unwrap(),
        HashSet::from([shared_hash.clone(), shared_raw_key.clone()])
    );
    assert_eq!(
        gc_orphan_skill_blobs_with_grace(&store, &store_dir, Duration::ZERO).unwrap(),
        2
    );
    let blobs = store_blobs_dir(&store_dir);
    assert!(!blobs.join(hash_skill_file_bytes(orphan, true)).exists());
    assert!(
        !blobs
            .join(format!("raw-{}", crate::secret::sha256_hex(&orphan_text)))
            .exists()
    );
    assert_eq!(fs::read(blobs.join(shared_hash)).unwrap(), shared);
    assert_eq!(fs::read(blobs.join(shared_raw_key)).unwrap(), shared_text);
    fs::remove_file(b_dir.join("shared.bin")).unwrap();
    fs::remove_file(b_dir.join("shared.txt")).unwrap();
    restore_skill_version(&store, &store_dir, &b.id, &b_version.id).unwrap();
    assert_eq!(fs::read(b_dir.join("shared.bin")).unwrap(), shared);
    assert_eq!(fs::read(b_dir.join("shared.txt")).unwrap(), shared_text);
}

#[test]
fn delete_skill_version_cleans_unreferenced_blobs_preserves_live_files_and_supports_all_positions()
{
    let dir = tempfile::tempdir().unwrap();
    let store = ZevanStore::open(&dir.path().join("zevan.db")).unwrap();
    let store_dir = dir.path().join("skills");
    let skill =
        create_blank_library_skill(&store, &store_dir, "demo", None, None, "V1", &[]).unwrap();
    let lib_dir = resolve_skill_payload_dir(&store_dir, &skill.id, &skill.dir_name);
    let blobs = store_blobs_dir(&store_dir);

    // Record v2 with a unique binary blob and a shared binary blob
    let unique_bin = b"\x00only-v2-blob";
    let shared_bin = b"\x00shared-v2-v3-blob";
    fs::write(lib_dir.join("unique.bin"), unique_bin).unwrap();
    fs::write(lib_dir.join("shared.bin"), shared_bin).unwrap();
    let (_, v2) = save_library_skill_file(
        &store,
        &store_dir,
        &skill.id,
        "SKILL.md",
        "---\nname: demo\ndescription: V2\n---\nV2\n",
        false,
        None,
    )
    .unwrap();
    assert_eq!(v2.version_num, 2);

    // Record v3 keeping shared.bin but removing unique.bin
    fs::remove_file(lib_dir.join("unique.bin")).unwrap();
    let (_, v3) = save_library_skill_file(
        &store,
        &store_dir,
        &skill.id,
        "SKILL.md",
        "---\nname: demo\ndescription: V3\n---\nV3\n",
        false,
        None,
    )
    .unwrap();
    assert_eq!(v3.version_num, 3);

    let unique_hash = hash_skill_file_bytes(unique_bin, true);
    let shared_hash = hash_skill_file_bytes(shared_bin, true);
    assert!(blobs.join(&unique_hash).is_file());
    assert!(blobs.join(&shared_hash).is_file());

    let v1 = store
        .list_skill_versions(&skill.id)
        .unwrap()
        .into_iter()
        .find(|v| v.version_num == 1)
        .unwrap();

    // Deleting older v2 removes its DB row and unique blob while keeping shared blob, live files, and v1/v3 restorable
    let deleted_v2 = delete_skill_version(&store, &store_dir, &skill.id, &v2.id).unwrap();
    assert_eq!(deleted_v2.id, v2.id);
    assert!(
        store
            .get_skill_version(&skill.id, &v2.id)
            .unwrap()
            .is_none()
    );
    assert!(!blobs.join(&unique_hash).exists());
    assert!(blobs.join(&shared_hash).is_file());
    assert!(
        fs::read_to_string(lib_dir.join("SKILL.md"))
            .unwrap()
            .contains("V3")
    );

    // Remaining older snapshot v1 stays intact and restorable, and v3 recovers shared.bin from .blobs
    let (_, restored_v1) = restore_skill_version(&store, &store_dir, &skill.id, &v1.id).unwrap();
    assert!(
        fs::read_to_string(lib_dir.join("SKILL.md"))
            .unwrap()
            .contains("V1")
    );
    assert!(!lib_dir.join("shared.bin").exists());
    let (_, restored_v3) = restore_skill_version(&store, &store_dir, &skill.id, &v3.id).unwrap();
    assert!(
        fs::read_to_string(lib_dir.join("SKILL.md"))
            .unwrap()
            .contains("V3")
    );
    assert_eq!(fs::read(lib_dir.join("shared.bin")).unwrap(), shared_bin);
    delete_skill_version(&store, &store_dir, &skill.id, &restored_v3.id).unwrap();
    delete_skill_version(&store, &store_dir, &skill.id, &restored_v1.id).unwrap();

    // Deleting latest v3 updates remaining history cleanly and subsequent edit creates a valid new version
    delete_skill_version(&store, &store_dir, &skill.id, &v3.id).unwrap();
    assert!(!blobs.join(&shared_hash).exists());
    assert_eq!(
        version_summary(&store, &skill.id),
        vec![(1, "import".into())]
    );
    assert!(
        fs::read_to_string(lib_dir.join("SKILL.md"))
            .unwrap()
            .contains("V3")
    );

    let (_, next_v) = save_library_skill_file(
        &store,
        &store_dir,
        &skill.id,
        "SKILL.md",
        "---\nname: demo\ndescription: V4\n---\nV4\n",
        false,
        None,
    )
    .unwrap();
    assert_eq!(next_v.version_num, 2);

    // Deleting all remaining versions leaves 0 snapshots while preserving live SKILL.md
    delete_skill_version(&store, &store_dir, &skill.id, &next_v.id).unwrap();
    delete_skill_version(&store, &store_dir, &skill.id, &v1.id).unwrap();
    assert!(store.list_skill_versions(&skill.id).unwrap().is_empty());
    assert!(
        fs::read_to_string(lib_dir.join("SKILL.md"))
            .unwrap()
            .contains("V4")
    );

    // Non-existent skill or version returns NotFound
    assert!(matches!(
        delete_skill_version(&store, &store_dir, "missing-skill", &v1.id),
        Err(ZevanError::NotFound(_))
    ));
    assert!(matches!(
        delete_skill_version(&store, &store_dir, &skill.id, &v1.id),
        Err(ZevanError::NotFound(_))
    ));
}
