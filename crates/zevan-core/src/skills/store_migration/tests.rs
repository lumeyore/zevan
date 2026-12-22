use super::*;
use crate::{
    GatewayStartOptions,
    config::{AppConfig, ConfigSnapshot, DataPaths},
    config_io::save_versioned_json,
    skills::{
        install_health::{SkillInstallHealth, evaluate_install_health},
        installer::{InstallSkillTargetInput, install_skill_to_target},
        registry::SkillTargetKind,
        workbench::create_blank_library_skill,
    },
    store::SkillInstallRecord,
};

#[test]
fn store_dir_migration_rejects_nested_paths_and_handles_cross_volume_fallback() {
    let tmp = tempfile::tempdir().expect("tmp");
    let data_root = tmp.path().join("data");
    let old_dir = data_root.join("skills");
    let nested = old_dir.join("nested");
    let home = tmp.path().join("home");
    fs::create_dir_all(&data_root).expect("data root");
    let store = ZevanStore::open(&data_root.join("zevan.db")).expect("db");

    let skill = create_blank_library_skill(
        &store,
        &old_dir,
        "alpha",
        Some("Alpha"),
        None,
        "Test skill",
        &[],
    )
    .expect("create skill");

    let snap = crate::config::ConfigSnapshot {
        config: crate::config::VersionedDoc {
            data: AppConfig::generate_default(),
            revision: "r1".into(),
        },
        global: crate::config::VersionedDoc {
            data: Default::default(),
            revision: "g1".into(),
        },
        projects: Default::default(),
        reload_errors: Vec::new(),
        derived_cache: Default::default(),
    };
    let inst_out = install_skill_to_target(
        &store,
        &snap,
        &old_dir,
        &Default::default(),
        &home,
        InstallSkillTargetInput {
            skill_id: skill.id.clone(),
            target_kind: SkillTargetKind::Shared,
            target_id: "shared".into(),
            target_client_id: None,
            mode: Some(SkillInstallMode::Link),
            force_overwrite: false,
        },
    )
    .expect("install shared");
    assert!(inst_out.ok);
    let install_rec = inst_out.install.expect("install").record;

    // Add a binary asset cached in `.blobs` and verify `.blobs` migrates too
    let blobs_dir = store_blobs_dir(&old_dir);
    fs::create_dir_all(&blobs_dir).unwrap();
    let fake_hash = "a".repeat(64);
    fs::write(blobs_dir.join(&fake_hash), b"\x00\x01blob").unwrap();

    // Nested child and parent container must both be rejected.
    assert!(prepare_store_dir_migration(&store, &data_root, &old_dir, &nested, &home).is_err());
    assert!(prepare_store_dir_migration(&store, &data_root, &old_dir, &data_root, &home).is_err());

    // Cross-volume fallback copies, verifies, rebuilds links, and keeps old_dir until commit.
    let new_dir = tmp.path().join("custom-skills");
    let commit_handle =
        prepare_store_dir_migration_with_mode(&store, &data_root, &old_dir, &new_dir, &home, true)
            .expect("migrate")
            .expect("migration performed");
    let new_payload = resolve_skill_payload_dir(&new_dir, &skill.id, &skill.dir_name);
    assert!(new_payload.join("SKILL.md").is_file());
    assert_eq!(
        fs::read(store_blobs_dir(&new_dir).join(&fake_hash)).unwrap(),
        b"\x00\x01blob"
    );
    assert!(old_dir.join(&skill.id).exists());
    commit_handle.commit(&data_root).unwrap();
    assert!(!old_dir.join(&skill.id).exists());
    assert!(!store_blobs_dir(&old_dir).exists());

    let updated_rec = store
        .list_skill_installs_for_skill(&skill.id)
        .expect("list")
        .into_iter()
        .find(|r| r.id == install_rec.id)
        .expect("updated rec");
    assert_eq!(
        evaluate_install_health(&updated_rec, &skill.content_hash, &new_payload),
        SkillInstallHealth::Ok
    );
}

#[test]
fn store_dir_migration_respects_target_junction_compatibility() {
    let tmp = tempfile::tempdir().expect("tmp");
    let data_root = tmp.path().join("data");
    let old_dir = data_root.join("skills");
    let new_dir = tmp.path().join("new-skills");
    let home = tmp.path().join("home");
    fs::create_dir_all(&data_root).unwrap();
    let store = ZevanStore::open(&data_root.join("zevan.db")).unwrap();

    let skill = create_blank_library_skill(
        &store,
        &old_dir,
        "ag-skill",
        Some("AG Skill"),
        None,
        "Antigravity junction capability check",
        &[],
    )
    .unwrap();
    let old_payload = resolve_skill_payload_dir(&old_dir, &skill.id, &skill.dir_name);
    let target_path = home.join(".gemini/config/skills/ag-skill");
    fs::create_dir_all(target_path.parent().unwrap()).unwrap();

    // Simulate a Link install for antigravity (junction_compatible = false)
    #[cfg(windows)]
    let linked = crate::skills::fs_links::install_skill_target_with_options(
        &old_payload,
        &target_path,
        SkillInstallMode::Link,
        true,
        false,
    )
    .is_ok_and(|(m, _)| m == SkillInstallMode::Link);
    #[cfg(unix)]
    let linked = std::os::unix::fs::symlink(&old_payload, &target_path).is_ok();
    if !linked {
        return;
    }
    let install = SkillInstallRecord {
        id: "inst-ag".into(),
        skill_id: skill.id.clone(),
        target_kind: "client".into(),
        target_id: "antigravity".into(),
        target_client_id: String::new(),
        target_path: format_posix_path(&target_path),
        mode: "link".into(),
        fallback_reason: None,
        content_hash: skill.content_hash.clone(),
        installed_at: 10,
    };
    store.upsert_skill_install(&install).unwrap();
    store
        .upsert_skill_install(&SkillInstallRecord {
            id: "inst-alias".into(),
            target_id: "claude-code".into(),
            ..install
        })
        .unwrap();

    let commit = prepare_store_dir_migration(&store, &data_root, &old_dir, &new_dir, &home)
        .expect("migrate")
        .expect("performed");
    assert_eq!(commit.rebuilt_links.len(), 1);
    // Rollback handle captured antigravity's actual junction_compatible = false
    assert!(!commit.rebuilt_links[0].junction_compatible);
    commit.commit(&data_root).unwrap();

    let installs = store.list_skill_installs_for_skill(&skill.id).unwrap();
    assert_eq!(installs.len(), 2);
    let rec = installs.iter().find(|r| r.id == "inst-ag").unwrap();
    let alias = installs.iter().find(|r| r.id == "inst-alias").unwrap();
    assert_eq!(rec.mode, alias.mode);
    assert_eq!(rec.fallback_reason, alias.fallback_reason);
    if rec.mode == "copy" {
        assert_eq!(
            rec.fallback_reason.as_deref(),
            Some("windows_junction_incompatible")
        );
    }
}

#[tokio::test]
async fn interrupted_same_volume_migration_recovers_before_and_after_config_commit() {
    let dir = tempfile::tempdir().unwrap();
    let data_root = dir.path().join("data");
    let paths = DataPaths::from_root(data_root.clone());
    let home = dir.path().join("home");
    let old_dir = paths.skills_dir.clone();
    let new_dir = dir.path().join("new-store");
    let snapshot = ConfigSnapshot::load_or_init(&paths).unwrap();
    let mut cfg = snapshot.config.data;
    cfg.listen = "127.0.0.1:0".into();
    let original_rev = save_versioned_json(
        &paths.config_file,
        &paths.backups_dir,
        "config",
        Some(&snapshot.config.revision),
        &cfg,
    )
    .unwrap();
    let start = || {
        crate::start_gateway_with_options(
            Some(data_root.clone()),
            GatewayStartOptions {
                startup_probe: false,
                offline_recheck: false,
                ..Default::default()
            },
        )
    };
    fs::create_dir_all(&old_dir).unwrap();
    fs::create_dir_all(&home).unwrap();
    let store = ZevanStore::open(&data_root.join("zevan.db")).unwrap();

    // Legacy flat folder `<old_dir>/<id>/SKILL.md` verifies old_lib_dir cache before moving
    let lib_dir = old_dir.join("sk_flat");
    fs::create_dir_all(&lib_dir).unwrap();
    fs::write(lib_dir.join("SKILL.md"), b"---\nname: flat\n---\n").unwrap();
    let tree = collect_skill_tree(&lib_dir).unwrap();
    let (ver, vf) = crate::skills::fs_util::build_version_snapshot_records(
        &old_dir, "sk_flat", 1, "import", None, 1, &tree,
    )
    .unwrap();
    store
        .insert_skill_with_tags_and_version(
            &crate::store::SkillRecord {
                id: "sk_flat".into(),
                dir_name: "flat".into(),
                display_name: "flat".into(),
                variant_note: None,
                description: String::new(),
                source_type: "local".into(),
                source_ref: None,
                source_subpath: None,
                source_commit: None,
                has_upstream_update: false,
                content_hash: tree.content_hash.clone(),
                created_at: 1,
                updated_at: 1,
            },
            &[],
            &ver,
            &vf,
        )
        .unwrap();
    let target_link = home.join(".claude/skills/flat");
    install_skill_target(&lib_dir, &target_link, SkillInstallMode::Link, true).unwrap();
    store
        .upsert_skill_install(&SkillInstallRecord {
            id: "inst-flat".into(),
            skill_id: "sk_flat".into(),
            target_kind: "client".into(),
            target_id: "claude-code".into(),
            target_client_id: "claude-code".into(),
            target_path: format_posix_path(&target_link),
            mode: "link".into(),
            fallback_reason: None,
            content_hash: tree.content_hash,
            installed_at: 1,
        })
        .unwrap();

    fs::create_dir(&new_dir).unwrap();
    let pending = plan_migration(&store, &old_dir, &new_dir, &home, true).unwrap();
    atomic_write(
        &journal_path(&data_root),
        &serde_json::to_vec(&pending).unwrap(),
    )
    .unwrap();
    fs::rename(&lib_dir, new_dir.join("sk_flat")).unwrap();
    assert!(!lib_dir.exists());
    drop(store);

    let gw = start().await.unwrap();
    assert_eq!(
        paths.effective_skills_dir(&gw.state.current_snapshot().config.data.skills),
        old_dir
    );
    assert!(lib_dir.join("SKILL.md").is_file());
    assert!(target_link.join("SKILL.md").is_file());
    assert!(!new_dir.exists());
    assert!(!journal_path(&data_root).exists());
    gw.shutdown().await;

    let store = ZevanStore::open(&paths.db_file).unwrap();
    let _pending = prepare_store_dir_migration(&store, &data_root, &old_dir, &new_dir, &home)
        .unwrap()
        .unwrap();
    drop(store);
    let gw = start().await.unwrap();
    assert!(lib_dir.join("SKILL.md").is_file());
    assert!(target_link.join("SKILL.md").is_file());
    assert_eq!(
        gw.state.store.list_all_skill_installs().unwrap()[0].installed_at,
        1
    );
    gw.shutdown().await;

    let store = ZevanStore::open(&paths.db_file).unwrap();
    let _pending = prepare_store_dir_migration(&store, &data_root, &old_dir, &new_dir, &home)
        .unwrap()
        .unwrap();
    cfg.skills.store_dir = Some(format_posix_path(&new_dir));
    let migrated_rev = save_versioned_json(
        &paths.config_file,
        &paths.backups_dir,
        "config",
        Some(&original_rev),
        &cfg,
    )
    .unwrap();
    let installed_at = store.list_all_skill_installs().unwrap()[0].installed_at;
    assert_ne!(installed_at, 1);
    drop(store);

    for _ in 0..2 {
        let gw = start().await.unwrap();
        let snapshot = gw.state.current_snapshot();
        assert_eq!(snapshot.config.revision, migrated_rev);
        assert_eq!(
            paths.effective_skills_dir(&snapshot.config.data.skills),
            new_dir
        );
        assert!(!lib_dir.exists());
        assert!(new_dir.join("sk_flat/SKILL.md").is_file());
        assert!(target_link.join("SKILL.md").is_file());
        assert_eq!(
            gw.state.store.list_all_skill_installs().unwrap()[0].installed_at,
            installed_at
        );
        assert!(!journal_path(&data_root).exists());
        gw.shutdown().await;
    }
}
