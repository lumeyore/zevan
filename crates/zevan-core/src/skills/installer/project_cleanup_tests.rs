use super::*;

#[test]
fn project_cleanup_preserves_every_install_on_exclude_or_database_failure() {
    let f = ProjectInstallFixture::new("demo");
    f.set_client_location("custom-demo", Some(".custom/skills"));
    for client in ["shared", "custom-demo"] {
        assert!(f.install(client, false).expect("install").ok);
    }
    let installs = f.store.list_all_skill_installs().expect("install rows");
    let exclude = f.project.join(".git/info/exclude");
    let before = fs::read(&exclude).expect("exclude bytes");
    let cleanup =
        || cleanup_project_skill_installs(&f.store, &f.snapshot, "project", Some(&f.project));
    fs::write(&exclude, [0xff]).expect("invalid exclude");
    assert!(cleanup().is_err());
    assert_eq!(fs::read(&exclude).expect("exclude bytes"), [0xff]);
    assert_eq!(f.store.list_all_skill_installs().expect("rows").len(), 2);
    for install in &installs {
        assert!(Path::new(&install.target_path).join("SKILL.md").is_file());
    }

    fs::write(&exclude, &before).expect("restore exclude");
    let db = rusqlite::Connection::open(f.tmp.path().join("zevan.db")).expect("test database");
    db.execute_batch(
        "CREATE TRIGGER reject_cleanup BEFORE DELETE ON skill_installs
         BEGIN SELECT RAISE(ABORT, 'injected cleanup failure'); END;",
    )
    .expect("inject database failure");
    assert!(
        cleanup()
            .expect_err("failed cleanup")
            .to_string()
            .contains("injected cleanup failure")
    );
    assert_eq!(fs::read(&exclude).expect("exclude bytes"), before);
    let rows = f.store.list_all_skill_installs().expect("rows");
    assert_eq!(rows.len(), installs.len());
    for install in &installs {
        assert!(
            rows.iter()
                .any(|row| row.id == install.id && row.target_path == install.target_path)
        );
        assert!(Path::new(&install.target_path).join("SKILL.md").is_file());
    }
    db.execute_batch("DROP TRIGGER reject_cleanup")
        .expect("restore database");
    assert_eq!(cleanup().expect("retry cleanup"), 2);
    assert!(f.store.list_all_skill_installs().expect("rows").is_empty());
    for install in &installs {
        assert!(!Path::new(&install.target_path).exists());
    }
}

#[test]
fn failed_project_manifest_write_restores_install_ids_and_original_bytes() {
    let f = ProjectInstallFixture::new("demo");
    let install = f
        .install("shared", false)
        .expect("install")
        .install
        .expect("install row")
        .record;
    let payload = Path::new(&install.target_path).join("SKILL.md");
    fs::write(&payload, "preserved local edit").expect("local edit");
    let exclude = f.project.join(".git/info/exclude");
    let before = fs::read(&exclude).expect("exclude bytes");
    let cleanup = prepare_project_skill_cleanup(&f.store, &f.snapshot, "project", Some(&f.project))
        .expect("stage cleanup");
    assert!(!payload.is_file());
    let error = cleanup
        .finish(&f.store, "project", || -> ZevanResult<()> {
            assert!(
                f.store
                    .list_all_skill_installs()
                    .expect("rows during write")
                    .is_empty()
            );
            Err(ZevanError::RevisionConflict)
        })
        .expect_err("manifest failure");
    assert!(matches!(error, ZevanError::RevisionConflict));
    assert_eq!(
        fs::read_to_string(payload).expect("restored payload"),
        "preserved local edit"
    );
    assert_eq!(fs::read(exclude).expect("restored exclude"), before);
    let rows = f.store.list_all_skill_installs().expect("restored rows");
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0].id, install.id);
    assert_eq!(rows[0].target_path, install.target_path);
}

#[test]
fn batch_cleanup_restores_the_first_projects_exclude_when_the_second_is_unreadable() {
    let f = ProjectInstallFixture::new("demo");
    let first = f
        .install("shared", false)
        .expect("first install")
        .install
        .expect("row")
        .record;
    let second_root = f.tmp.path().join("second");
    fs::create_dir(&second_root).expect("second project");
    let git = std::process::Command::new("git")
        .arg("init")
        .current_dir(&second_root)
        .output()
        .expect("git init");
    assert!(git.status.success());
    let mut snapshot = f.snapshot.clone();
    snapshot.projects.insert(
        "second".into(),
        crate::config::VersionedDoc {
            data: crate::config::ProjectManifest {
                root: format_posix_path(&second_root),
                ..Default::default()
            },
            revision: "fixture".into(),
        },
    );
    let second = install_skill_to_target(
        &f.store,
        &snapshot,
        &f.tmp.path().join("skills"),
        &snapshot.config.data.skills,
        &f.tmp.path().join("home"),
        InstallSkillTargetInput {
            skill_id: f.skill_id.clone(),
            target_kind: SkillTargetKind::Project,
            target_id: "second".into(),
            target_client_id: Some("shared".into()),
            mode: Some(SkillInstallMode::Copy),
            force_overwrite: false,
        },
    )
    .expect("second install")
    .install
    .expect("row")
    .record;
    let first_exclude = f.project.join(".git/info/exclude");
    let before = fs::read(&first_exclude).expect("first exclude");
    let second_exclude = second_root.join(".git/info/exclude");
    fs::write(&second_exclude, [0xff]).expect("invalid second exclude");
    let all = f.store.list_all_skill_installs().expect("all rows");
    assert!(
        cleanup_skill_install_paths(&f.store, &snapshot, &[&first, &second], &all, None).is_err()
    );
    assert_eq!(
        fs::read(first_exclude).expect("restored first exclude"),
        before
    );
    assert_eq!(fs::read(second_exclude).expect("second exclude"), [0xff]);
    for install in [&first, &second] {
        assert!(Path::new(&install.target_path).join("SKILL.md").is_file());
    }
    assert_eq!(f.store.list_all_skill_installs().expect("rows").len(), 2);
}

#[test]
fn repair_with_git_exclude_disabled_keeps_shared_worktree_exclude_until_unreferenced() {
    let f = ProjectInstallFixture::new("demo");
    f.git(&[
        "-c",
        "user.name=Tester",
        "-c",
        "user.email=tester@example.com",
        "commit",
        "--allow-empty",
        "-m",
        "init",
    ]);
    let wt_dir = f.tmp.path().join("wt-b");
    f.git(&["worktree", "add", "-b", "wt-b", &format_posix_path(&wt_dir)]);

    let mut snapshot = f.snapshot.clone();
    snapshot.projects.insert(
        "wt-b".into(),
        crate::config::VersionedDoc {
            data: crate::config::ProjectManifest {
                root: format_posix_path(&wt_dir),
                ..Default::default()
            },
            revision: "wt".into(),
        },
    );

    let store_dir = f.tmp.path().join("skills");
    let home_dir = f.tmp.path().join("home");
    let inst_a = install_skill_to_target(
        &f.store,
        &snapshot,
        &store_dir,
        &snapshot.config.data.skills,
        &home_dir,
        InstallSkillTargetInput {
            skill_id: f.skill_id.clone(),
            target_kind: SkillTargetKind::Project,
            target_id: "project".into(),
            target_client_id: Some("shared".into()),
            mode: Some(SkillInstallMode::Copy),
            force_overwrite: false,
        },
    )
    .expect("install main")
    .install
    .expect("main row")
    .record;
    let inst_b = install_skill_to_target(
        &f.store,
        &snapshot,
        &store_dir,
        &snapshot.config.data.skills,
        &home_dir,
        InstallSkillTargetInput {
            skill_id: f.skill_id.clone(),
            target_kind: SkillTargetKind::Project,
            target_id: "wt-b".into(),
            target_client_id: Some("shared".into()),
            mode: Some(SkillInstallMode::Copy),
            force_overwrite: false,
        },
    )
    .expect("install wt-b")
    .install
    .expect("wt-b row")
    .record;
    assert!(crate::skills::git_exclude::is_git_info_excluded(
        &f.project,
        Path::new(&inst_a.target_path),
    ));

    snapshot.config.data.skills.git_exclude = false;
    repair_or_sync_install(&f.store, &snapshot, &store_dir, &home_dir, &inst_b.id, true)
        .expect("repair wt-b with exclude disabled");
    assert!(
        crate::skills::git_exclude::is_git_info_excluded(
            &f.project,
            Path::new(&inst_a.target_path),
        ),
        "sibling worktree still references shared exclude rule"
    );

    assert!(
        uninstall_skill_from_target(
            &f.store,
            &snapshot,
            &f.skill_id,
            SkillTargetKind::Project,
            "project",
            Some("shared"),
        )
        .expect("uninstall main")
    );
    repair_or_sync_install(&f.store, &snapshot, &store_dir, &home_dir, &inst_b.id, true)
        .expect("repair wt-b after main removed");
    assert!(
        !crate::skills::git_exclude::is_git_info_excluded(&wt_dir, Path::new(&inst_b.target_path),),
        "exclude rule should be removed once no sibling worktree references it"
    );
}

#[test]
fn library_delete_restores_payload_install_and_exclude_on_abort() {
    let f = ProjectInstallFixture::new("demo");
    let rec = f.install("shared", false).unwrap().install.unwrap().record;
    let root = f.tmp.path().join("skills");
    let library = root.join(&f.skill_id);
    let exclude = f.project.join(".git/info/exclude");
    let before = fs::read(&exclude).unwrap();
    let remove = || {
        crate::skills::workbench::delete_library_skill_with_cleanup(
            &f.store,
            &f.snapshot,
            &root,
            &f.skill_id,
        )
    };
    let verify = || {
        assert!(library.is_dir());
        assert!(Path::new(&rec.target_path).join("SKILL.md").is_file());
        assert_eq!(fs::read(&exclude).unwrap(), before);
        assert_eq!(f.store.list_all_skill_installs().unwrap()[0].id, rec.id);
    };
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        let handle = fs::OpenOptions::new()
            .read(true)
            .share_mode(3)
            .custom_flags(0x02000000)
            .open(&library)
            .unwrap();
        assert!(remove().is_err());
        drop(handle);
        verify();
    }
    let db = rusqlite::Connection::open(f.tmp.path().join("zevan.db")).unwrap();
    db.execute_batch("CREATE TRIGGER reject_delete BEFORE DELETE ON skills BEGIN SELECT RAISE(ABORT,'delete failed'); END;").unwrap();
    assert!(remove().unwrap_err().to_string().contains("delete failed"));
    verify();
    db.execute_batch("DROP TRIGGER reject_delete").unwrap();
    remove().unwrap();
    assert!(!library.exists());
    assert!(f.store.list_all_skill_installs().unwrap().is_empty());
}

#[test]
fn disable_all_rolls_back_second_row_failure() {
    let f = ProjectInstallFixture::new("demo");
    let root = f.tmp.path().join("skills");
    let home = f.tmp.path().join("home");
    let cfg = &f.snapshot.config.data.skills;
    for client in ["cursor", "codex"] {
        assert!(
            install_skill_to_target(
                &f.store,
                &f.snapshot,
                &root,
                cfg,
                &home,
                InstallSkillTargetInput {
                    skill_id: f.skill_id.clone(),
                    target_kind: SkillTargetKind::Client,
                    target_id: client.into(),
                    target_client_id: None,
                    mode: Some(SkillInstallMode::Copy),
                    force_overwrite: false,
                }
            )
            .unwrap()
            .ok
        );
    }
    let rows = f.store.list_all_skill_installs().unwrap();
    let disable = || {
        toggle_all_clients_install(
            &f.store,
            &f.snapshot,
            &root,
            cfg,
            &home,
            ToggleAllClientsInput {
                skill_id: f.skill_id.clone(),
                enable: false,
                client_ids: None,
                mode: None,
            },
        )
    };
    let db = rusqlite::Connection::open(f.tmp.path().join("zevan.db")).unwrap();
    db.execute_batch("CREATE TRIGGER reject_second BEFORE DELETE ON skill_installs WHEN (SELECT COUNT(*) FROM skill_installs)=1 BEGIN SELECT RAISE(ABORT,'second failed'); END;").unwrap();
    assert!(disable().is_err());
    assert_eq!(f.store.list_all_skill_installs().unwrap().len(), 2);
    for row in &rows {
        assert!(Path::new(&row.target_path).join("SKILL.md").is_file());
    }
    db.execute_batch("DROP TRIGGER reject_second").unwrap();
    assert_eq!(disable().unwrap().removed_targets.len(), 2);
    for row in rows {
        assert!(!Path::new(&row.target_path).exists());
    }
}
