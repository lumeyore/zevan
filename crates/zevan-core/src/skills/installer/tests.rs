use super::*;
use crate::skills::workbench::sync_all_stale_installs;
use crate::{
    config::AppConfig,
    skills::frontmatter::render_blank_skill_md,
    store::{SkillRecord, SkillVersionRecord, ZevanStore},
};
use indexmap::IndexMap;

fn seed_test_skill(store: &ZevanStore, store_dir: &Path, dir_name: &str) -> (String, PathBuf) {
    let id = format!("sk-{}", generate_uuid_v4());
    let lib_dir = crate::skills::fs_util::canonical_skill_payload_dir(store_dir, &id, dir_name);
    std::fs::create_dir_all(&lib_dir).expect("mkdir");
    std::fs::write(
        lib_dir.join("SKILL.md"),
        render_blank_skill_md(dir_name, dir_name, "Initial description"),
    )
    .expect("write skill md");
    let tree = collect_skill_tree(&lib_dir).expect("collect");
    let rec = SkillRecord {
        id: id.clone(),
        dir_name: dir_name.to_string(),
        display_name: dir_name.to_string(),
        variant_note: None,
        description: "Initial description".to_string(),
        source_type: "blank".to_string(),
        source_ref: None,
        source_subpath: None,
        source_commit: None,
        has_upstream_update: false,
        content_hash: tree.content_hash.clone(),
        created_at: 10,
        updated_at: 10,
    };
    let ver = SkillVersionRecord {
        id: format!("ver-{}", generate_uuid_v4()),
        skill_id: id.clone(),
        version_num: 1,
        trigger: "import".to_string(),
        note: Some("v1".to_string()),
        content_hash: tree.content_hash,
        file_count: 1,
        total_bytes: tree.total_bytes as i64,
        created_at: 10,
    };
    store
        .insert_skill_with_tags_and_version(&rec, &[], &ver, &[])
        .expect("insert");
    (id, lib_dir)
}

fn empty_snapshot() -> ConfigSnapshot {
    ConfigSnapshot {
        config: crate::config::VersionedDoc {
            data: AppConfig::generate_default(),
            revision: "r1".into(),
        },
        global: crate::config::VersionedDoc {
            data: Default::default(),
            revision: "g1".into(),
        },
        projects: IndexMap::new(),
        reload_errors: Vec::new(),
        derived_cache: Default::default(),
    }
}

#[test]
fn toggle_all_installs_shared_and_skips_shared_readers() {
    let tmp = tempfile::tempdir().expect("tmp");
    let store = ZevanStore::open(&tmp.path().join("zevan.db")).expect("db");
    let store_dir = tmp.path().join("skills");
    let home = tmp.path().join("home");
    std::fs::create_dir_all(home.join(".claude").join("skills")).expect("claude");
    std::fs::create_dir_all(home.join(".codex").join("skills")).expect("codex");

    let (skill_id, _) = seed_test_skill(&store, &store_dir, "demo-skill");
    let snap = empty_snapshot();
    let cfg = SkillsConfig::default();

    let out = toggle_all_clients_install(
        &store,
        &snap,
        &store_dir,
        &cfg,
        &home,
        ToggleAllClientsInput {
            skill_id,
            enable: true,
            client_ids: None,
            mode: None,
        },
    )
    .expect("toggle all");

    assert!(out.installed_targets.contains(&"shared".to_string()));
    assert!(out.installed_targets.contains(&"claude-code".to_string()));
    assert!(out.skipped_shared_readers.contains(&"codex".to_string()));
    assert!(home.join(".agents/skills/demo-skill/SKILL.md").exists());
    assert!(home.join(".claude/skills/demo-skill/SKILL.md").exists());
    assert!(!home.join(".codex/skills/demo-skill").exists());
}

#[test]
fn conflict_blocks_silent_overwrite_and_copy_sync_repairs_stale() {
    let tmp = tempfile::tempdir().expect("tmp");
    let store = ZevanStore::open(&tmp.path().join("zevan.db")).expect("db");
    let store_dir = tmp.path().join("skills");
    let home = tmp.path().join("home");
    let claude_existing = home.join(".claude/skills/alpha");
    std::fs::create_dir_all(&claude_existing).expect("mkdir");
    std::fs::write(claude_existing.join("SKILL.md"), "unmanaged").expect("write");

    let (skill_id, lib_dir) = seed_test_skill(&store, &store_dir, "alpha");
    let snap = empty_snapshot();
    let cfg = SkillsConfig::default();

    let conflict_res = install_skill_to_target(
        &store,
        &snap,
        &store_dir,
        &cfg,
        &home,
        InstallSkillTargetInput {
            skill_id: skill_id.clone(),
            target_kind: SkillTargetKind::Client,
            target_id: "claude-code".into(),
            target_client_id: None,
            mode: Some(SkillInstallMode::Copy),
            force_overwrite: false,
        },
    )
    .expect("install attempt");
    assert!(!conflict_res.ok);
    assert!(conflict_res.conflict.is_some());

    let forced = install_skill_to_target(
        &store,
        &snap,
        &store_dir,
        &cfg,
        &home,
        InstallSkillTargetInput {
            skill_id: skill_id.clone(),
            target_kind: SkillTargetKind::Client,
            target_id: "claude-code".into(),
            target_client_id: None,
            mode: Some(SkillInstallMode::Copy),
            force_overwrite: true,
        },
    )
    .expect("forced install");
    assert!(forced.ok);
    let install_id = forced.install.expect("install").record.id;

    std::fs::write(
        lib_dir.join("SKILL.md"),
        "---\nname: alpha\ndescription: Updated\n---\nNew",
    )
    .expect("edit library");
    let new_hash = collect_skill_tree(&lib_dir).expect("hash").content_hash;
    store
        .update_skill_content_and_add_version(
            &crate::store::SkillContentUpdate {
                id: &skill_id,
                display_name: "alpha",
                description: "Updated",
                content_hash: &new_hash,
                updated_at: 20,
            },
            &SkillVersionRecord {
                id: "ver-2".into(),
                skill_id: skill_id.clone(),
                version_num: 2,
                trigger: "edit".into(),
                note: None,
                content_hash: new_hash.clone(),
                file_count: 1,
                total_bytes: 50,
                created_at: 20,
            },
            &[],
        )
        .expect("update skill");

    let sync =
        sync_all_stale_installs(&store, &snap, &store_dir, &home, Some(&skill_id)).expect("sync");
    assert_eq!(sync.synced_count, 1);
    assert_eq!(sync.synced_install_ids, vec![install_id]);
    let synced_text =
        std::fs::read_to_string(home.join(".claude/skills/alpha/SKILL.md")).expect("read");
    assert!(synced_text.contains("Updated"));
}

#[test]
fn promoting_zed_client_install_to_shared_succeeds_and_prunes_client_row() {
    let tmp = tempfile::tempdir().expect("tmp");
    let store = ZevanStore::open(&tmp.path().join("zevan.db")).expect("db");
    let store_dir = tmp.path().join("skills");
    let home = tmp.path().join("home");
    std::fs::create_dir_all(home.join(".agents/skills")).expect("shared dir");

    let (skill_id, _) = seed_test_skill(&store, &store_dir, "promote-demo");
    let (other_id, _) = seed_test_skill(&store, &store_dir, "promote-demo");
    let snap = empty_snapshot();
    let cfg = SkillsConfig::default();

    let zed_out = install_skill_to_target(
        &store,
        &snap,
        &store_dir,
        &cfg,
        &home,
        InstallSkillTargetInput {
            skill_id: skill_id.clone(),
            target_kind: SkillTargetKind::Client,
            target_id: "zed".into(),
            target_client_id: None,
            mode: Some(SkillInstallMode::Copy),
            force_overwrite: false,
        },
    )
    .expect("zed install");
    assert!(zed_out.ok);

    let shared_out = install_skill_to_target(
        &store,
        &snap,
        &store_dir,
        &cfg,
        &home,
        InstallSkillTargetInput {
            skill_id: skill_id.clone(),
            target_kind: SkillTargetKind::Shared,
            target_id: SHARED_TARGET_ID.into(),
            target_client_id: None,
            mode: Some(SkillInstallMode::Copy),
            force_overwrite: false,
        },
    )
    .expect("promote to shared");
    assert!(shared_out.ok);
    assert!(shared_out.conflict.is_none());
    let shared_rec = shared_out.install.expect("install").record;
    assert_eq!(shared_rec.target_kind, "shared");
    assert_eq!(shared_rec.target_id, SHARED_TARGET_ID);

    let rows = store
        .list_skill_installs_for_skill(&skill_id)
        .expect("rows");
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0].target_kind, "shared");
    assert_eq!(rows[0].target_id, SHARED_TARGET_ID);

    // Another skill with the same directory slug must still trigger conflict without force
    let conflict_out = install_skill_to_target(
        &store,
        &snap,
        &store_dir,
        &cfg,
        &home,
        InstallSkillTargetInput {
            skill_id: other_id,
            target_kind: SkillTargetKind::Shared,
            target_id: SHARED_TARGET_ID.into(),
            target_client_id: None,
            mode: Some(SkillInstallMode::Copy),
            force_overwrite: false,
        },
    )
    .expect("other skill conflict");
    assert!(!conflict_out.ok);
    assert!(conflict_out.conflict.is_some());
}

#[test]
fn resolve_install_destination_rejects_traversal_empty_and_absolute_dir_names() {
    let tmp = tempfile::tempdir().expect("tempdir");
    let store = ZevanStore::open(&tmp.path().join("zevan.db")).expect("store");
    let home = tmp.path().join("home");
    let proj_root = tmp.path().join("proj");
    std::fs::create_dir_all(&proj_root).expect("proj root");
    let mut snap = empty_snapshot();
    snap.projects.insert(
        "proj".into(),
        crate::config::VersionedDoc {
            data: crate::config::ProjectManifest {
                root: format_posix_path(&proj_root),
                ..Default::default()
            },
            revision: "1".into(),
        },
    );

    for bad in [
        "",
        "   ",
        ".",
        "..",
        "../../src/main.rs",
        "/abs/path",
        "C:/Windows/win.ini",
        "nested/skill",
        r"nested\skill",
        "CON",
        "demo.",
    ] {
        for (kind, target_id, client_id) in [
            (SkillTargetKind::Shared, SHARED_TARGET_ID, None),
            (SkillTargetKind::Client, "claude-code", None),
            (SkillTargetKind::Project, "proj", Some("shared")),
        ] {
            let err =
                resolve_install_destination(&store, &snap, &home, kind, target_id, client_id, bad)
                    .expect_err(&format!(
                        "expected validation error for `{bad}` on {kind:?}"
                    ));
            assert!(
                matches!(err, ZevanError::Validation(_)),
                "unexpected error for `{bad}`: {err:?}"
            );
        }
    }
}

#[test]
fn force_overwrite_captures_restorable_snapshot_only_when_target_differs() {
    let tmp = tempfile::tempdir().expect("tempdir");
    let store_dir = tmp.path().join("skills_store");
    let home = tmp.path().join("home");
    let store = ZevanStore::open(&tmp.path().join("zevan.db")).expect("store");
    let cfg = SkillsConfig::default();
    let snap = empty_snapshot();
    let (skill_id, lib_dir) = seed_test_skill(&store, &store_dir, "demo-snap");
    let lib_content = fs::read_to_string(lib_dir.join("SKILL.md")).expect("lib read");

    let target_dir = home.join(".claude").join("skills").join("demo-snap");
    fs::create_dir_all(target_dir.join("assets")).expect("mkdir");
    fs::write(
        target_dir.join("SKILL.md"),
        "---\nname: demo-snap\n---\nCustom local body\n",
    )
    .expect("write custom");
    fs::write(target_dir.join("assets").join("extra.bin"), [1u8, 2, 3, 4]).expect("write bin");

    // Non-forced install still rejects conflict without snapshot or deletion
    let conflict = install_skill_to_target(
        &store,
        &snap,
        &store_dir,
        &cfg,
        &home,
        InstallSkillTargetInput {
            skill_id: skill_id.clone(),
            target_kind: SkillTargetKind::Client,
            target_id: "claude-code".into(),
            target_client_id: None,
            mode: Some(SkillInstallMode::Copy),
            force_overwrite: false,
        },
    )
    .expect("conflict outcome");
    assert!(!conflict.ok);
    assert!(conflict.conflict.is_some());
    assert!(conflict.backup_snapshot_id.is_none());
    assert_eq!(store.list_skill_versions(&skill_id).expect("vers").len(), 1);
    assert!(target_dir.join("assets").join("extra.bin").exists());

    // Forced overwrite captures historical snapshot before replacing target
    let forced = install_skill_to_target(
        &store,
        &snap,
        &store_dir,
        &cfg,
        &home,
        InstallSkillTargetInput {
            skill_id: skill_id.clone(),
            target_kind: SkillTargetKind::Client,
            target_id: "claude-code".into(),
            target_client_id: None,
            mode: Some(SkillInstallMode::Copy),
            force_overwrite: true,
        },
    )
    .expect("forced install");
    assert!(forced.ok);
    let snap_id = forced.backup_snapshot_id.expect("backup snapshot created");
    assert!(!target_dir.join("assets").join("extra.bin").exists());
    assert_eq!(
        fs::read_to_string(target_dir.join("SKILL.md")).expect("replaced"),
        lib_content
    );

    let versions = store.list_skill_versions(&skill_id).expect("versions");
    let backup = versions
        .iter()
        .find(|v| v.id == snap_id)
        .expect("backup in history");
    assert_eq!(backup.trigger, "pre_restore");
    assert_eq!(backup.note.as_deref(), Some("overwrite_backup:claude-code"));

    // Restoring the backup snapshot recovers overwritten files into the library
    crate::skills::versions::restore_skill_version(&store, &store_dir, &skill_id, &snap_id)
        .expect("restore snapshot");
    assert_eq!(
        fs::read_to_string(lib_dir.join("SKILL.md")).expect("restored md"),
        "---\nname: demo-snap\n---\nCustom local body\n"
    );
    assert_eq!(
        fs::read(lib_dir.join("assets").join("extra.bin")).expect("restored bin"),
        vec![1u8, 2, 3, 4]
    );
}

#[test]
fn force_overwrite_skips_snapshot_when_target_matches_library_and_aborts_safely_on_error() {
    let tmp = tempfile::tempdir().expect("tempdir");
    let store_dir = tmp.path().join("skills_store");
    let home = tmp.path().join("home");
    let store = ZevanStore::open(&tmp.path().join("zevan.db")).expect("store");
    let cfg = SkillsConfig::default();
    let snap = empty_snapshot();
    let (skill_id, lib_dir) = seed_test_skill(&store, &store_dir, "demo-ident");

    // Identical unmanaged copy does not create duplicate snapshot
    let identical_target = home.join(".agents").join("skills").join("demo-ident");
    fs::create_dir_all(&identical_target).expect("mkdir");
    fs::copy(lib_dir.join("SKILL.md"), identical_target.join("SKILL.md")).expect("copy");
    let ident_out = install_skill_to_target(
        &store,
        &snap,
        &store_dir,
        &cfg,
        &home,
        InstallSkillTargetInput {
            skill_id: skill_id.clone(),
            target_kind: SkillTargetKind::Shared,
            target_id: SHARED_TARGET_ID.into(),
            target_client_id: None,
            mode: Some(SkillInstallMode::Copy),
            force_overwrite: true,
        },
    )
    .expect("identical overwrite");
    assert!(ident_out.ok);
    assert!(ident_out.backup_snapshot_id.is_none());
    assert_eq!(store.list_skill_versions(&skill_id).expect("vers").len(), 1);

    // Matching symlink install does not create duplicate snapshot
    let linked_out = install_skill_to_target(
        &store,
        &snap,
        &store_dir,
        &cfg,
        &home,
        InstallSkillTargetInput {
            skill_id: skill_id.clone(),
            target_kind: SkillTargetKind::Shared,
            target_id: SHARED_TARGET_ID.into(),
            target_client_id: None,
            mode: Some(SkillInstallMode::Link),
            force_overwrite: true,
        },
    )
    .expect("link overwrite");
    assert!(linked_out.ok);
    assert!(linked_out.backup_snapshot_id.is_none());
    let link_reapply = install_skill_to_target(
        &store,
        &snap,
        &store_dir,
        &cfg,
        &home,
        InstallSkillTargetInput {
            skill_id: skill_id.clone(),
            target_kind: SkillTargetKind::Shared,
            target_id: SHARED_TARGET_ID.into(),
            target_client_id: None,
            mode: Some(SkillInstallMode::Link),
            force_overwrite: true,
        },
    )
    .expect("reapply link");
    assert!(link_reapply.ok);
    assert!(link_reapply.backup_snapshot_id.is_none());

    // Blocked blob store aborts snapshot capture before modifying the client copy
    let broken_store_dir = tmp.path().join("broken_store");
    let (_, broken_lib) = seed_test_skill(&store, &broken_store_dir, "demo-safe");
    let broken_id = store
        .list_skills()
        .expect("list")
        .into_iter()
        .find(|s| s.dir_name == "demo-safe")
        .expect("skill")
        .id;
    let client_dir = home.join(".claude").join("skills").join("demo-safe");
    fs::create_dir_all(&client_dir).expect("mkdir");
    fs::write(client_dir.join("SKILL.md"), "precious custom edits").expect("write");
    fs::write(client_dir.join("asset.bin"), [0u8, 159, 146, 150]).expect("write bin");
    fs::create_dir_all(&broken_store_dir).expect("ensure store root");
    fs::write(
        crate::skills::fs_util::store_blobs_dir(&broken_store_dir),
        b"block-blobs-dir",
    )
    .expect("block blobs dir");
    assert!(broken_lib.is_dir());

    let err = install_skill_to_target(
        &store,
        &snap,
        &broken_store_dir,
        &cfg,
        &home,
        InstallSkillTargetInput {
            skill_id: broken_id,
            target_kind: SkillTargetKind::Client,
            target_id: "claude-code".into(),
            target_client_id: None,
            mode: Some(SkillInstallMode::Copy),
            force_overwrite: true,
        },
    )
    .expect_err("snapshot failure must abort overwrite");
    assert!(!err.to_string().is_empty());
    assert_eq!(
        fs::read_to_string(client_dir.join("SKILL.md")).expect("preserved"),
        "precious custom edits"
    );
}

#[path = "project_tests.rs"]
mod project_tests;
