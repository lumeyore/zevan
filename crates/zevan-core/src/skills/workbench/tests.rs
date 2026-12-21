use super::*;
use crate::skills::{
    fs_util::{
        build_version_snapshot_records, canonical_skill_payload_dir, preferred_skill_payload_dir,
    },
    git_source::SkillImportStagingCache,
    versions::{read_library_skill_file, restore_skill_version, save_library_skill_file},
};
use std::{fs, io::Write};
use zip::{CompressionMethod, ZipWriter, write::SimpleFileOptions};

#[test]
fn blank_local_and_archive_imports_support_same_name_coexistence() {
    let tmp = tempfile::tempdir().expect("tmp");
    let store = ZevanStore::open(&tmp.path().join("zevan.db")).expect("db");
    let store_dir = tmp.path().join("skills");
    let staging_dir = tmp.path().join("staging");
    let cache = SkillImportStagingCache::default();

    let blank = create_blank_library_skill(
        &store,
        &store_dir,
        "agent-browser",
        Some("Agent Browser"),
        Some("Generic"),
        "First variant",
        &["browser".into()],
    )
    .expect("create blank");

    let mut zip_bytes = Vec::new();
    {
        let mut w = ZipWriter::new(std::io::Cursor::new(&mut zip_bytes));
        let opts = SimpleFileOptions::default().compression_method(CompressionMethod::Deflated);
        w.start_file("pkg/agent-browser/SKILL.md", opts)
            .expect("sf");
        w.write_all(
            b"---\nname: agent-browser\ndescription: Custom enterprise variant\ntags: [sds]\n---\nBody\n",
        )
        .expect("wr");
        w.finish().expect("fin");
    }
    let staged =
        inspect_skill_archive_bytes(&cache, &staging_dir, "bundle.skill", &zip_bytes, None)
            .expect("inspect archive");
    let imported = commit_staged_skill_imports(
        &store,
        &store_dir,
        &cache,
        &staged.staging_id,
        &[CommitImportSelection {
            subpath: "agent-browser".into(),
            dir_name_override: None,
            variant_note: Some("SDS Only".into()),
            extra_tags: vec!["team".into()],
        }],
    )
    .expect("commit import");

    assert_eq!(imported.len(), 1);
    assert_eq!(blank.id, "agent-browser");
    assert_eq!(imported[0].id, "agent-browser-v2");
    assert_eq!(blank.dir_name, imported[0].dir_name);
    assert_eq!(imported[0].variant_note.as_deref(), Some("SDS Only"));
    let tags = store.list_tags_for_skill(&imported[0].id).expect("tags");
    assert!(tags.iter().any(|t| t.name == "sds"));
    assert!(tags.iter().any(|t| t.name == "team"));

    let payload_dir = resolve_skill_payload_dir(&store_dir, &imported[0].id, &imported[0].dir_name);
    assert_eq!(
        payload_dir,
        canonical_skill_payload_dir(&store_dir, &imported[0].id, &imported[0].dir_name)
    );
    let disk_skill_md =
        fs::read_to_string(payload_dir.join("SKILL.md")).expect("read original SKILL.md");
    assert!(
        !disk_skill_md.contains("team"),
        "must never mutate SKILL.md on tag"
    );
    let blank_payload = resolve_skill_payload_dir(&store_dir, &blank.id, &blank.dir_name);
    assert_eq!(blank_payload, store_dir.join("agent-browser"));
    assert_eq!(
        blank_payload,
        preferred_skill_payload_dir(&store_dir, &blank.id, &blank.dir_name)
    );
    let blank_md = fs::read_to_string(blank_payload.join("SKILL.md")).expect("blank SKILL.md");
    assert!(blank_md.contains("name: agent-browser"));
    assert!(blank_md.contains("# Agent Browser"));
}

#[test]
fn disk_refresh_skips_rehash_when_unchanged_and_detects_legacy_flat_slug_conflict() {
    let tmp = tempfile::tempdir().expect("tmp");
    let store = ZevanStore::open(&tmp.path().join("zevan.db")).expect("db");
    let store_dir = tmp.path().join("skills");
    let home = tmp.path().join("home");

    let created = create_blank_library_skill(
        &store,
        &store_dir,
        "stat-demo",
        Some("Stat Demo"),
        None,
        "Initial",
        &[],
    )
    .expect("create");
    let mut rec = store.get_skill(&created.id).unwrap().unwrap();
    // Creation seeded stat cache so repeated refresh skips full file reads and hashing
    let (_, ran_full_1) =
        refresh_library_skill_from_disk_inner(&store, &store_dir, &mut rec).unwrap();
    assert!(!ran_full_1);

    // External write invalidates stat cache and triggers full hash + DB sync once
    let payload = resolve_skill_payload_dir(&store_dir, &created.id, &created.dir_name);
    fs::write(
        payload.join("SKILL.md"),
        "---\nname: stat-demo\ndescription: Externally edited content\n---\nBody\n",
    )
    .unwrap();
    let db = rusqlite::Connection::open(tmp.path().join("zevan.db")).unwrap();
    db.execute_batch("CREATE TRIGGER reject_sync BEFORE UPDATE ON skills BEGIN SELECT RAISE(ABORT,'sync failed'); END;").unwrap();
    let before = rec.content_hash.clone();
    assert!(refresh_library_skill_from_disk_inner(&store, &store_dir, &mut rec).is_err());
    assert_eq!(rec.content_hash, before);
    assert_eq!(
        store.get_skill(&rec.id).unwrap().unwrap().content_hash,
        before
    );
    db.execute_batch("DROP TRIGGER reject_sync").unwrap();
    let (_, ran_full_2) =
        refresh_library_skill_from_disk_inner(&store, &store_dir, &mut rec).unwrap();
    assert!(ran_full_2);
    assert_eq!(rec.description, "Externally edited content");
    let (_, ran_full_3) =
        refresh_library_skill_from_disk_inner(&store, &store_dir, &mut rec).unwrap();
    assert!(!ran_full_3);

    // Legacy flat layout <store_dir>/<skill_id>/SKILL.md must resolve slug from skill.dir_name
    let legacy_id = "legacy-id-999";
    let legacy_dir = store_dir.join(legacy_id);
    fs::create_dir_all(&legacy_dir).unwrap();
    fs::write(
        legacy_dir.join("SKILL.md"),
        "---\nname: real-slug\ndescription: Legacy\n---\nL\n",
    )
    .unwrap();
    let legacy_tree = collect_skill_tree(&legacy_dir).unwrap();
    let (lv1, lv1_files) = build_version_snapshot_records(
        &store_dir,
        legacy_id,
        1,
        "import",
        Some("legacy"),
        10,
        &legacy_tree,
    )
    .unwrap();
    store
        .insert_skill_with_tags_and_version(
            &SkillRecord {
                id: legacy_id.into(),
                dir_name: "real-slug".into(),
                display_name: "Legacy".into(),
                variant_note: None,
                description: "Legacy".into(),
                source_type: "local".into(),
                source_ref: None,
                source_subpath: None,
                source_commit: None,
                has_upstream_update: false,
                content_hash: legacy_tree.content_hash.clone(),
                created_at: 10,
                updated_at: 10,
            },
            &[],
            &lv1,
            &lv1_files,
        )
        .unwrap();

    let proj_root = tmp.path().join("proj");
    fs::create_dir_all(proj_root.join(".agents/skills/real-slug")).unwrap();
    fs::write(
        proj_root.join(".agents/skills/real-slug/SKILL.md"),
        "---\nname: real-slug\n---\nProj\n",
    )
    .unwrap();
    store
        .upsert_skill_install(&crate::store::SkillInstallRecord {
            id: "inst-legacy".into(),
            skill_id: legacy_id.into(),
            target_kind: "shared".into(),
            target_id: "shared".into(),
            target_client_id: String::new(),
            target_path: format_posix_path(&home.join(".agents/skills/real-slug")),
            mode: "link".into(),
            fallback_reason: None,
            content_hash: legacy_tree.content_hash,
            installed_at: 10,
        })
        .unwrap();

    let mut projects = indexmap::IndexMap::new();
    projects.insert(
        "p1".into(),
        crate::config::VersionedDoc {
            data: crate::config::ProjectManifest {
                name: "P1".into(),
                root: format_posix_path(&proj_root),
                ..Default::default()
            },
            revision: "1".into(),
        },
    );
    let snap = ConfigSnapshot {
        config: crate::config::VersionedDoc {
            data: crate::config::AppConfig::generate_default(),
            revision: "1".into(),
        },
        global: crate::config::VersionedDoc {
            data: Default::default(),
            revision: "1".into(),
        },
        projects,
        reload_errors: Vec::new(),
        derived_cache: Default::default(),
    };

    let targets = crate::skills::registry::resolve_skill_targets(&store, &home).unwrap();
    let listed =
        list_library_skills_with_targets(&store, &snap, &store_dir, &targets).expect("list");
    let legacy_sum = listed.iter().find(|s| s.record.id == legacy_id).unwrap();
    assert!(legacy_sum.installs[0].scope_conflict.is_some());
}

#[tokio::test]
async fn pull_git_upstream_update_records_pre_update_snapshot_trigger() {
    let tmp = tempfile::tempdir().expect("tmp");
    let repo = tmp.path().join("upstream-repo");
    fs::create_dir_all(&repo).unwrap();
    let run_git = |args: &[&str]| -> bool {
        std::process::Command::new("git")
            .args(args)
            .current_dir(&repo)
            .env("GIT_AUTHOR_NAME", "Test")
            .env("GIT_AUTHOR_EMAIL", "test@example.com")
            .env("GIT_COMMITTER_NAME", "Test")
            .env("GIT_COMMITTER_EMAIL", "test@example.com")
            .output()
            .is_ok_and(|o| o.status.success())
    };
    if !run_git(&["init"]) {
        return;
    }
    fs::write(
        repo.join("SKILL.md"),
        "---\nname: git-skill\ndescription: V1\n---\nV1\n",
    )
    .unwrap();
    assert!(run_git(&["add", "."]));
    assert!(run_git(&["commit", "-m", "v1"]));
    let repo_url = format!("file://{}", format_posix_path(&repo));

    let store = std::sync::Arc::new(ZevanStore::open(&tmp.path().join("zevan.db")).unwrap());
    let store_dir = tmp.path().join("skills");
    let staging_dir = tmp.path().join("staging");
    let cache = SkillImportStagingCache::default();
    let staged = crate::skills::git_source::inspect_git_skills(&cache, &staging_dir, &repo_url)
        .await
        .expect("inspect git");
    let created = commit_staged_skill_imports(
        &store,
        &store_dir,
        &cache,
        &staged.staging_id,
        &[CommitImportSelection {
            subpath: staged.candidates[0].subpath.clone(),
            dir_name_override: None,
            variant_note: None,
            extra_tags: vec![],
        }],
    )
    .expect("commit");
    let skill_id = created[0].id.clone();

    fs::write(
        repo.join("SKILL.md"),
        "---\nname: git-skill\ndescription: V2\n---\nV2\n",
    )
    .unwrap();
    assert!(run_git(&["add", "."]));
    assert!(run_git(&["commit", "-m", "v2"]));

    let outcome = pull_git_skill_upstream_update(
        std::sync::Arc::clone(&store),
        &store_dir,
        &cache,
        &staging_dir,
        &skill_id,
    )
    .await
    .expect("pull update");
    assert_eq!(outcome.skill.description, "V2");
    let vers = store.list_skill_versions(&skill_id).unwrap();
    assert!(vers.iter().any(|v| v.trigger == "pre_update"));
}

#[test]
fn failed_batch_import_rolls_back_payload_rows_and_tags_and_allows_retry() {
    use crate::skills::{
        fs_util::{hash_skill_file_bytes, store_blobs_dir},
        versions::gc_orphan_skill_blobs_with_grace,
    };
    use std::time::Duration;

    let tmp = tempfile::tempdir().expect("temp dir");
    let db_path = tmp.path().join("zevan.db");
    let store = ZevanStore::open(&db_path).expect("store");
    let cache = SkillImportStagingCache::default();
    let source = tmp.path().join("source");
    let store_dir = tmp.path().join("library");
    for name in ["first", "second"] {
        fs::create_dir_all(source.join(name)).expect("candidate dir");
        fs::write(
            source.join(name).join("SKILL.md"),
            format!("---\nname: {name}\n---\nBody\n"),
        )
        .expect("write candidate");
    }
    let unique_bytes = b"\0unique";
    let shared_bytes = b"\0shared";
    fs::write(source.join("first/unique.bin"), unique_bytes).expect("unique asset");
    fs::write(source.join("first/shared.bin"), shared_bytes).expect("shared asset");
    let blobs_dir = store_blobs_dir(&store_dir);
    let unique_blob = blobs_dir.join(hash_skill_file_bytes(unique_bytes, true));
    let shared_blob = blobs_dir.join(hash_skill_file_bytes(shared_bytes, true));
    let staged = inspect_local_skills_dir(
        &cache,
        &tmp.path().join("staging"),
        source.to_str().expect("source path"),
    )
    .expect("inspect");
    let mut selections: Vec<_> = staged
        .candidates
        .iter()
        .map(|c| CommitImportSelection {
            subpath: c.subpath.clone(),
            dir_name_override: None,
            variant_note: None,
            extra_tags: vec!["batch-tag".into()],
        })
        .collect();
    assert_eq!(selections.len(), 2);

    selections[1].dir_name_override = Some("..".into());
    assert!(
        commit_staged_skill_imports(&store, &store_dir, &cache, &staged.staging_id, &selections)
            .is_err()
    );
    assert!(store.list_skills().expect("rows").is_empty());
    assert_eq!(
        fs::read_dir(&store_dir).expect("library contents").count(),
        1
    );
    assert!(blobs_dir.is_dir());
    selections[1].dir_name_override = None;

    let db = rusqlite::Connection::open(db_path).expect("open test DB");
    db.execute_batch(
        "CREATE TRIGGER fail_batch BEFORE INSERT ON skills WHEN NEW.dir_name = 'rejected'
        BEGIN SELECT RAISE(ABORT, 'injected write failure'); END;",
    )
    .expect("inject DB failure");
    selections[1].dir_name_override = Some("rejected".into());
    assert!(
        commit_staged_skill_imports(&store, &store_dir, &cache, &staged.staging_id, &selections)
            .is_err()
    );
    assert!(store.list_skills().expect("rows").is_empty());
    assert!(store.list_skill_tags().expect("tags").is_empty());
    assert_eq!(
        fs::read_dir(&store_dir).expect("library contents").count(),
        1
    );
    assert_eq!(
        fs::read(&unique_blob).expect("orphaned asset"),
        unique_bytes
    );
    assert_eq!(
        fs::read(&shared_blob).expect("unreferenced asset"),
        shared_bytes
    );

    db.execute_batch("DROP TRIGGER fail_batch")
        .expect("restore DB");
    let existing = source.join("existing");
    fs::create_dir(&existing).expect("existing source");
    fs::write(existing.join("SKILL.md"), "Existing skill").expect("existing skill");
    fs::write(existing.join("shared.bin"), shared_bytes).expect("shared asset");
    admit_dir_into_library(
        &store,
        &store_dir,
        &existing,
        AdmitLibrarySkillSpec {
            dir_name: "existing".into(),
            display_name: None,
            variant_note: None,
            source_type: "local".into(),
            source_ref: None,
            source_subpath: None,
            source_commit: None,
            extra_tags: Vec::new(),
            version_note: None,
        },
    )
    .expect("reference shared blob");
    assert_eq!(
        gc_orphan_skill_blobs_with_grace(&store, &store_dir, Duration::ZERO)
            .expect("collect abandoned blobs"),
        1
    );
    assert!(!unique_blob.exists());
    assert!(shared_blob.is_file());

    selections[1].dir_name_override = None;
    let result =
        commit_staged_skill_imports(&store, &store_dir, &cache, &staged.staging_id, &selections)
            .expect("retry batch");
    assert_eq!(result.len(), 2);
    assert_eq!(store.list_skills().expect("rows").len(), 3);
    assert_eq!(store.list_skill_tags().expect("tags")[0].1, 2);
    assert_eq!(
        fs::read(&unique_blob).expect("recreated asset"),
        unique_bytes
    );
    assert_eq!(
        gc_orphan_skill_blobs_with_grace(&store, &store_dir, Duration::ZERO)
            .expect("preserve referenced blobs"),
        0
    );
    assert!(cache.get(&staged.staging_id).is_err());
}

#[test]
fn flat_single_version_variants_case_conflicts_and_legacy_nested_crud_are_supported() {
    let tmp = tempfile::tempdir().expect("tmp");
    let store = ZevanStore::open(&tmp.path().join("zevan.db")).expect("db");
    let store_dir = tmp.path().join("skills");
    let snap = ConfigSnapshot {
        config: crate::config::VersionedDoc {
            data: crate::config::AppConfig::generate_default(),
            revision: "1".into(),
        },
        global: crate::config::VersionedDoc {
            data: Default::default(),
            revision: "1".into(),
        },
        projects: Default::default(),
        reload_errors: Vec::new(),
        derived_cache: Default::default(),
    };

    // First single-version skill uses flat <store_dir>/<slug>/SKILL.md
    let first = create_blank_library_skill(
        &store,
        &store_dir,
        "Agent-Browser",
        Some("Agent Browser"),
        Some("v1"),
        "Primary",
        &[],
    )
    .unwrap();
    assert_eq!(first.id, "Agent-Browser");
    let first_dir = store_dir.join("Agent-Browser");
    assert!(first_dir.join("SKILL.md").is_file());
    assert!(!first_dir.join("Agent-Browser").exists());

    // Case-insensitive conflict allocates -v2 without moving or modifying v1
    let second = create_blank_library_skill(
        &store,
        &store_dir,
        "agent-browser",
        Some("Lower Variant"),
        Some("v2"),
        "Secondary",
        &[],
    )
    .unwrap();
    assert_eq!(second.id, "agent-browser-v2");
    assert!(
        store_dir
            .join("agent-browser-v2/agent-browser/SKILL.md")
            .is_file()
    );
    assert!(first_dir.join("SKILL.md").is_file());

    // Third variant allocates -v3, and non-ID dir_names keep their clean dir_name inside -v2
    let third = create_blank_library_skill(
        &store,
        &store_dir,
        "agent-browser",
        None,
        None,
        "Third",
        &[],
    )
    .unwrap();
    assert_eq!(third.id, "agent-browser-v3");
    assert!(
        store_dir
            .join("agent-browser-v3/agent-browser/SKILL.md")
            .is_file()
    );

    let dotted =
        create_blank_library_skill(&store, &store_dir, "my.skill", None, None, "Dot", &[]).unwrap();
    assert_eq!(dotted.id, "my-skill-v2");
    assert!(store_dir.join("my-skill-v2/my.skill/SKILL.md").is_file());

    // Occupied untracked slot on disk prevents collision without DB entry
    fs::create_dir_all(store_dir.join("Disk-Taken")).unwrap();
    let disk_conflict = allocate_internal_skill_id(&store, &store_dir, "disk-taken").unwrap();
    assert_eq!(disk_conflict, "disk-taken-v2");

    // Flat skill supports file edit, version restore, and deletion
    let (_, v2) = save_library_skill_file(
        &store,
        &store_dir,
        &first.id,
        "notes.md",
        "Flat edit",
        true,
        None,
    )
    .unwrap();
    assert_eq!(v2.version_num, 2);
    assert_eq!(
        read_library_skill_file(&store, &store_dir, &first.id, "notes.md")
            .unwrap()
            .text
            .as_deref(),
        Some("Flat edit")
    );
    let versions = store.list_skill_versions(&first.id).unwrap();
    let v1_id = versions
        .iter()
        .find(|v| v.version_num == 1)
        .unwrap()
        .id
        .clone();
    restore_skill_version(&store, &store_dir, &first.id, &v1_id).unwrap();
    assert!(!first_dir.join("notes.md").exists());

    // Legacy <slug>-<8hex>/<slug>/ layout supports read, edit, detail, and deletion
    let legacy_id = "legacy-demo-1234abcd";
    let legacy_payload = store_dir.join(legacy_id).join("legacy-demo");
    fs::create_dir_all(&legacy_payload).unwrap();
    fs::write(
        legacy_payload.join("SKILL.md"),
        "---\nname: legacy-demo\ndescription: Legacy\n---\nOld\n",
    )
    .unwrap();
    let legacy_tree = collect_skill_tree(&legacy_payload).unwrap();
    let (lv1, lv1_files) =
        build_version_snapshot_records(&store_dir, legacy_id, 1, "import", None, 1, &legacy_tree)
            .unwrap();
    store
        .insert_skill_with_tags_and_version(
            &SkillRecord {
                id: legacy_id.into(),
                dir_name: "legacy-demo".into(),
                display_name: "Legacy Demo".into(),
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
            &lv1_files,
        )
        .unwrap();

    let detail =
        get_library_skill_detail_with_targets(&store, &snap, &store_dir, &[], legacy_id).unwrap();
    assert_eq!(
        detail.summary.library_dir,
        format_posix_path(&legacy_payload)
    );
    save_library_skill_file(
        &store,
        &store_dir,
        legacy_id,
        "extra.txt",
        "legacy edit",
        true,
        None,
    )
    .unwrap();
    assert_eq!(
        read_library_skill_file(&store, &store_dir, legacy_id, "extra.txt")
            .unwrap()
            .text
            .as_deref(),
        Some("legacy edit")
    );

    delete_library_skill_with_cleanup(&store, &snap, &store_dir, &first.id).unwrap();
    assert!(!first_dir.exists());
    assert!(
        store_dir
            .join("agent-browser-v2/agent-browser/SKILL.md")
            .is_file()
    );

    delete_library_skill_with_cleanup(&store, &snap, &store_dir, legacy_id).unwrap();
    assert!(!store_dir.join(legacy_id).exists());
}
