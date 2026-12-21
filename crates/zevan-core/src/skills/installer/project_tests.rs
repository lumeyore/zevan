use super::*;

#[path = "project_cleanup_tests.rs"]
mod cleanup_tests;

struct ProjectInstallFixture {
    store: ZevanStore,
    snapshot: ConfigSnapshot,
    project: PathBuf,
    skill_id: String,
    tmp: tempfile::TempDir,
}

impl ProjectInstallFixture {
    fn new(name: &str) -> Self {
        let tmp = tempfile::tempdir().expect("temp dir");
        let project = tmp.path().join("project");
        fs::create_dir(&project).expect("project dir");
        let store = ZevanStore::open(&tmp.path().join("zevan.db")).expect("store");
        let (skill_id, _) = seed_test_skill(&store, &tmp.path().join("skills"), name);
        let mut snapshot = empty_snapshot();
        snapshot.config.data.skills.git_exclude = true;
        snapshot.projects.insert(
            "project".into(),
            crate::config::VersionedDoc {
                data: crate::config::ProjectManifest {
                    root: format_posix_path(&project),
                    ..Default::default()
                },
                revision: "demo".into(),
            },
        );
        let fixture = Self {
            tmp,
            store,
            snapshot,
            project,
            skill_id,
        };
        fixture.git(&["init"]);
        fixture
    }

    fn git(&self, args: &[&str]) -> String {
        let out = std::process::Command::new("git")
            .args(args)
            .current_dir(&self.project)
            .output()
            .expect("run git");
        assert!(
            out.status.success(),
            "{}",
            String::from_utf8_lossy(&out.stderr)
        );
        String::from_utf8_lossy(&out.stdout).into_owned()
    }

    fn install(&self, client: &str, force_overwrite: bool) -> ZevanResult<SkillInstallOutcome> {
        install_skill_to_target(
            &self.store,
            &self.snapshot,
            &self.tmp.path().join("skills"),
            &self.snapshot.config.data.skills,
            &self.tmp.path().join("home"),
            InstallSkillTargetInput {
                skill_id: self.skill_id.clone(),
                target_kind: SkillTargetKind::Project,
                target_id: "project".into(),
                target_client_id: Some(client.into()),
                mode: Some(SkillInstallMode::Copy),
                force_overwrite,
            },
        )
    }

    fn set_client_location(&self, id: &str, rel: Option<&str>) {
        self.store
            .upsert_skill_client_override(&crate::store::SkillClientOverrideRecord {
                id: id.into(),
                display_name: None,
                is_custom: id.starts_with("custom-"),
                global_dir: id
                    .starts_with("custom-")
                    .then(|| format_posix_path(&self.tmp.path().join(id))),
                project_rel_dir: rel.map(str::to_owned),
                reads_shared: None,
                updated_at: 1,
            })
            .expect("client override");
    }

    fn scan(&self) -> Vec<crate::skills::scanner::ScannedInstalledEntry> {
        crate::skills::scanner::scan_registered_project_skills(
            &self.store,
            &self.snapshot,
            &self.tmp.path().join("skills"),
            &self.tmp.path().join("home"),
            "project",
        )
        .expect("scan project")
        .entries
    }
}

#[test]
fn project_force_install_checks_git_for_the_actual_case_collision() {
    let f = ProjectInstallFixture::new("demo");
    let upper = f.project.join(".agents/skills/Demo");
    fs::create_dir_all(&upper).expect("upper");
    fs::write(upper.join("SKILL.md"), "tracked").expect("write");
    f.git(&["add", "-f", "--", ".agents/skills/Demo/SKILL.md"]);

    let conflict = f
        .install("shared", false)
        .expect("conflict response")
        .conflict
        .expect("conflict");
    assert!(conflict.git_tracked);
    assert!(conflict.target_path.ends_with("/Demo"));
    assert!(matches!(
        f.install("shared", true),
        Err(ZevanError::Conflict(_))
    ));
    assert_eq!(
        fs::read_to_string(upper.join("SKILL.md")).expect("read"),
        "tracked"
    );

    // This branch exercises both exact and case-only matches on case-sensitive volumes
    let lower = f.project.join(".agents/skills/demo");
    if !lower.exists() {
        fs::create_dir(&lower).expect("lower");
        fs::write(lower.join("SKILL.md"), "untracked").expect("write");
        assert!(f.install("shared", true).expect("install exact").ok);
        assert_eq!(
            fs::read_to_string(upper.join("SKILL.md")).expect("read"),
            "tracked"
        );
        assert_ne!(
            fs::read_to_string(lower.join("SKILL.md")).expect("read"),
            "untracked"
        );
    }
}

#[cfg(windows)]
#[test]
fn index_spelling_preserves_a_copy_renamed_on_a_case_insensitive_volume() {
    let f = ProjectInstallFixture::new("demo");
    assert!(f.install("shared", false).expect("install").ok);
    let lower = f.project.join(".agents/skills/demo");
    let upper = lower.with_file_name("Demo");
    if !upper.is_dir() {
        return;
    }
    let intermediate = lower.with_file_name("intermediate");
    fs::rename(&lower, &intermediate).expect("move copy aside");
    fs::rename(&intermediate, &upper).expect("change spelling");
    f.git(&["add", "-f", "--", ".agents/skills/Demo/SKILL.md"]);
    fs::rename(&upper, &intermediate).expect("move uppercase copy aside");
    fs::rename(&intermediate, &lower).expect("restore original spelling");
    f.git(&[
        "ls-files",
        "--error-unmatch",
        "--",
        ".agents/skills/Demo/SKILL.md",
    ]);
    let payload = lower.join("SKILL.md");
    fs::write(&payload, "unstaged edit").expect("edit copy");
    assert!(matches!(
        f.install("shared", true),
        Err(ZevanError::Conflict(_))
    ));
    assert!(
        uninstall_skill_from_target(
            &f.store,
            &f.snapshot,
            &f.skill_id,
            SkillTargetKind::Project,
            "project",
            Some("shared"),
        )
        .expect("uninstall")
    );
    assert_eq!(fs::read_to_string(&payload).expect("read"), "unstaged edit");
}

#[test]
fn relocating_to_a_distinct_case_variant_requires_overwrite_confirmation() {
    let f = ProjectInstallFixture::new("demo");
    assert!(f.install("shared", false).expect("install").ok);
    let other = f.project.join(".AGENTS/skills/demo");
    if other.exists() {
        return;
    }
    fs::create_dir_all(&other).expect("distinct path");
    let payload = other.join("SKILL.md");
    fs::write(&payload, "independent user copy").expect("write");
    f.set_client_location("shared", Some(".AGENTS/skills"));
    let moved = f.install("shared", false).expect("install outcome");
    assert!(!moved.ok);
    assert!(moved.conflict.is_some());
    assert_eq!(
        fs::read_to_string(payload).expect("preserved copy"),
        "independent user copy"
    );
}

#[cfg(windows)]
#[test]
fn project_git_protection_follows_unicode_filesystem_aliases() {
    let f = ProjectInstallFixture::new("équipe");
    let target = f.project.join(".agents/skills/équipe");
    let index_spelling = ".agents/skills/Équipe/SKILL.md";
    assert!(f.install("shared", false).expect("install").ok);
    let payload = target.join("SKILL.md");
    if !f.project.join(index_spelling).is_file() {
        return;
    }
    let alias = f.project.join(".agents/skills/Équipe");
    assert!(same_install_slot(&target, &alias));
    assert_eq!(
        find_install_collision(&alias).expect("physical collision"),
        Some(target.clone())
    );
    let object = f.git(&["hash-object", "-w", "--", ".agents/skills/équipe/SKILL.md"]);
    f.git(&[
        "update-index",
        "--add",
        "--cacheinfo",
        &format!("100644,{},{}", object.trim(), index_spelling),
    ]);
    f.git(&["ls-files", "--error-unmatch", "--", index_spelling]);
    fs::write(&payload, "uncommitted edit").expect("edit");
    assert!(matches!(
        f.install("shared", true),
        Err(ZevanError::Conflict(_))
    ));
    assert!(
        uninstall_skill_from_target(
            &f.store,
            &f.snapshot,
            &f.skill_id,
            SkillTargetKind::Project,
            "project",
            Some("shared"),
        )
        .expect("uninstall")
    );
    assert_eq!(
        fs::read_to_string(&payload).expect("read tracked file"),
        "uncommitted edit"
    );
}

#[test]
fn tracking_a_project_copy_after_install_preserves_edits_at_every_removal_entry() {
    for operation in ["uninstall", "library", "client"] {
        let f = ProjectInstallFixture::new("demo");
        f.set_client_location("custom-demo", Some(".custom/skills"));
        let install = f
            .install("custom-demo", false)
            .expect("install")
            .install
            .expect("row");
        let rel = ".custom/skills/demo/SKILL.md";
        f.git(&["add", "-f", "--", rel]);
        let path = f.project.join(rel);
        fs::write(&path, "user edits after git add").expect("edit copy");

        match operation {
            "uninstall" => assert!(
                uninstall_skill_from_target(
                    &f.store,
                    &f.snapshot,
                    &f.skill_id,
                    SkillTargetKind::Project,
                    "project",
                    Some("custom-demo"),
                )
                .expect("uninstall")
            ),
            "library" => crate::skills::workbench::delete_library_skill_with_cleanup(
                &f.store,
                &f.snapshot,
                &f.tmp.path().join("skills"),
                &f.skill_id,
            )
            .expect("delete library skill"),
            "client" => {
                crate::skills::registry::delete_custom_client(&f.store, &f.snapshot, "custom-demo")
                    .expect("delete custom client")
            }
            _ => unreachable!(),
        }
        assert_eq!(
            fs::read_to_string(&path).expect("read"),
            "user edits after git add"
        );
        assert!(
            f.store
                .list_all_skill_installs()
                .expect("installs")
                .is_empty()
        );
        assert!(!crate::skills::git_exclude::is_git_info_excluded(
            &f.project,
            Path::new(&install.record.target_path),
        ));
    }
}

#[test]
fn shared_alias_scans_once_and_reports_the_install_identity_after_shared_moves() {
    let f = ProjectInstallFixture::new("demo");
    let install = f
        .install("antigravity", false)
        .expect("install")
        .install
        .expect("row");
    assert_eq!(
        f.install("shared", false)
            .expect("alias install")
            .install
            .expect("row")
            .record
            .id,
        install.record.id
    );
    for shared_location in [None, Some(".relocated/skills")] {
        f.set_client_location("shared", shared_location);
        let entries = f.scan();
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].target_client_id, "antigravity");
        assert_eq!(
            entries[0].install_id.as_deref(),
            Some(install.record.id.as_str())
        );
    }
    let entry = f.scan().remove(0);
    assert!(
        uninstall_skill_from_target(
            &f.store,
            &f.snapshot,
            &f.skill_id,
            entry.target_kind,
            &entry.target_id,
            Some(&entry.target_client_id),
        )
        .expect("uninstall using scan identity")
    );
    assert!(!Path::new(&entry.path).exists());
    assert!(
        f.store
            .list_all_skill_installs()
            .expect("installs")
            .is_empty()
    );
}

#[test]
fn moving_and_resetting_a_project_install_keeps_id_and_restores_old_state_on_failure() {
    let f = ProjectInstallFixture::new("demo");
    let old = f
        .install("shared", false)
        .expect("original install")
        .install
        .expect("row")
        .record;
    let exclude_file = f.project.join(".git/info/exclude");
    let before = fs::read(&exclude_file).expect("original exclude");
    let old_payload = f.project.join(".agents/skills/demo/SKILL.md");
    let new_payload = f.project.join(".custom/skills/demo/SKILL.md");
    fs::write(&old_payload, "preserve old copy on failure").expect("edit");
    f.set_client_location("shared", Some(".custom/skills"));

    let db = rusqlite::Connection::open(f.tmp.path().join("zevan.db")).expect("open test DB");
    db.execute_batch("CREATE TRIGGER fail_move BEFORE UPDATE ON skill_installs BEGIN SELECT RAISE(ABORT, 'injected write failure'); END;").expect("inject DB failure");
    assert!(f.install("shared", false).is_err());
    assert_eq!(
        fs::read_to_string(&old_payload).expect("old copy"),
        "preserve old copy on failure"
    );
    assert!(!new_payload.parent().expect("new dir").exists());
    assert_eq!(fs::read(&exclude_file).expect("restored exclude"), before);
    assert_eq!(
        f.store.list_all_skill_installs().expect("rows")[0].target_path,
        old.target_path
    );

    db.execute_batch("DROP TRIGGER fail_move;")
        .expect("restore DB");
    for (rel, present, absent) in [
        (Some(".custom/skills"), &new_payload, &old_payload),
        (None, &old_payload, &new_payload),
    ] {
        f.set_client_location("shared", rel);
        let moved = f
            .install("shared", false)
            .expect("move")
            .install
            .expect("row")
            .record;
        assert_eq!(moved.id, old.id);
        assert_eq!(
            f.store.list_all_skill_installs().expect("rows")[0].target_path,
            moved.target_path
        );
        assert!(present.is_file());
        assert!(!absent.parent().expect("old dir").exists());
        assert!(crate::skills::git_exclude::is_git_info_excluded(
            &f.project,
            present.parent().expect("new dir")
        ));
        assert!(!crate::skills::git_exclude::is_git_info_excluded(
            &f.project,
            absent.parent().expect("old dir")
        ));
    }
}

#[test]
fn unreadable_exclude_does_not_create_or_replace_a_target() {
    let f = ProjectInstallFixture::new("demo");
    let exclude_file = f.project.join(".git/info/exclude");
    fs::write(&exclude_file, [0xff]).expect("non UTF-8 exclude");
    let target = f.project.join(".agents/skills/demo");
    assert!(f.install("shared", false).is_err());
    assert!(!target.exists());

    fs::create_dir_all(&target).expect("existing target");
    let path = target.join("SKILL.md");
    fs::write(&path, "existing user bytes").expect("existing content");
    assert!(f.install("shared", true).is_err());
    assert_eq!(
        fs::read_to_string(&path).expect("original content"),
        "existing user bytes"
    );
    assert_eq!(fs::read(&exclude_file).expect("original exclude"), [0xff]);
    assert!(f.store.list_all_skill_installs().expect("rows").is_empty());
}

#[test]
fn uninstall_retries_after_exclude_or_database_failure() {
    let f = ProjectInstallFixture::new("demo");
    let install = f
        .install("shared", false)
        .expect("install")
        .install
        .expect("row");
    let target = Path::new(&install.record.target_path);
    let payload = target.join("SKILL.md");
    let excludes = f.project.join(".git/info/exclude");
    let exclude_bytes = fs::read(&excludes).expect("original exclude");
    let uninstall = || {
        uninstall_skill_from_target(
            &f.store,
            &f.snapshot,
            &f.skill_id,
            SkillTargetKind::Project,
            "project",
            Some("shared"),
        )
    };
    fs::write(&excludes, [0xff]).expect("unreadable exclude");
    assert!(uninstall().is_err());
    assert!(payload.is_file());
    assert_eq!(fs::read(&excludes).expect("read"), [0xff]);
    assert_eq!(f.store.list_all_skill_installs().expect("rows").len(), 1);

    fs::write(&excludes, &exclude_bytes).expect("restore exclude");
    let db = rusqlite::Connection::open(f.tmp.path().join("zevan.db")).expect("open test DB");
    db.execute_batch("CREATE TRIGGER fail_uninstall BEFORE DELETE ON skill_installs BEGIN SELECT RAISE(ABORT, 'injected delete failure'); END;").expect("inject DB failure");
    assert!(uninstall().is_err());
    assert!(payload.is_file());
    assert_eq!(fs::read(&excludes).expect("read"), exclude_bytes);
    assert_eq!(f.store.list_all_skill_installs().expect("rows").len(), 1);

    db.execute_batch("DROP TRIGGER fail_uninstall")
        .expect("restore DB");
    assert!(uninstall().expect("retry uninstall"));
    assert!(!target.exists());
    assert!(f.store.list_all_skill_installs().expect("rows").is_empty());
    assert!(!crate::skills::git_exclude::is_git_info_excluded(
        &f.project, target
    ));
}

#[test]
fn install_copy_failure_restores_overwritten_directory_and_exact_exclude_bytes() {
    let f = ProjectInstallFixture::new("demo");
    let exclude_file = f.project.join(".git/info/exclude");
    let exclude_bytes = b"# custom\r\n*.editor";
    fs::write(&exclude_file, exclude_bytes).expect("user exclude");
    let target = f.project.join(".agents/skills/demo");
    fs::create_dir_all(&target).expect("existing target");
    fs::write(target.join("SKILL.md"), "original content").expect("existing content");
    let oversized = f
        .tmp
        .path()
        .join("skills")
        .join(&f.skill_id)
        .join("demo/assets.bin");
    fs::File::create(&oversized)
        .expect("create large file")
        .set_len(crate::skills::fs_util::MAX_SINGLE_FILE_BYTES + 1)
        .expect("set large file size");

    assert!(matches!(
        f.install("shared", true),
        Err(ZevanError::Validation(_))
    ));
    assert_eq!(
        fs::read(&exclude_file).expect("restored excludes"),
        exclude_bytes
    );
    assert_eq!(
        fs::read_to_string(target.join("SKILL.md")).expect("restored copy"),
        "original content"
    );
    assert!(f.store.list_all_skill_installs().expect("rows").is_empty());
}

#[test]
fn unreadable_git_index_cannot_be_mistaken_for_an_untracked_copy() {
    let f = ProjectInstallFixture::new("demo");
    let rel = ".agents/skills/demo/SKILL.md";
    assert!(f.install("shared", false).expect("install").ok);
    f.git(&["add", "-f", "--", rel]);
    fs::write(f.project.join(".git/index"), "corrupt test index").expect("inject invalid index");
    assert!(matches!(
        f.install("shared", true),
        Err(ZevanError::Conflict(_))
    ));
    assert!(matches!(
        uninstall_skill_from_target(
            &f.store,
            &f.snapshot,
            &f.skill_id,
            SkillTargetKind::Project,
            "project",
            Some("shared"),
        ),
        Err(ZevanError::Conflict(_))
    ));
    assert!(f.project.join(rel).is_file());
    assert_eq!(f.store.list_all_skill_installs().expect("rows").len(), 1);
}

#[cfg(any(windows, target_os = "macos"))]
#[test]
fn deleted_tracked_working_tree_blocks_case_variant_install_and_exclude() {
    let f = ProjectInstallFixture::new("Foo");
    let lower = f.project.join(".agents/skills/foo");
    fs::create_dir_all(&lower).expect("lower dir");
    fs::write(lower.join("SKILL.md"), "tracked").expect("write tracked");
    f.git(&["add", "-f", "--", ".agents/skills/foo/SKILL.md"]);
    fs::remove_dir_all(&lower).expect("delete only from working tree");

    let conflict = f
        .install("shared", false)
        .expect("conflict response")
        .conflict
        .expect("expected conflict");
    assert!(conflict.git_tracked);
    assert!(matches!(
        f.install("shared", true),
        Err(ZevanError::Conflict(_))
    ));
    assert!(!f.project.join(".agents/skills/Foo").exists());
    assert!(!crate::skills::git_exclude::is_git_info_excluded(
        &f.project,
        &f.project.join(".agents/skills/Foo"),
    ));
}
