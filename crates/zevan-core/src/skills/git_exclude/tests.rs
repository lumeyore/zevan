use super::*;
use crate::{
    config::{AppConfig, ProjectManifest, VersionedDoc},
    store::{SkillInstallRecord, SkillRecord, SkillVersionRecord},
};
use indexmap::IndexMap;

#[test]
fn non_git_and_worktree_commondir_exclude_with_refcheck() {
    let dir = tempfile::tempdir().unwrap();

    // Non-Git project silently skips exclude without failing
    let non_git = dir.path().join("plain-dir");
    fs::create_dir_all(non_git.join(".agents/skills/demo")).unwrap();
    assert!(
        !update_git_info_exclude(&non_git, &non_git.join(".agents/skills/demo"), true).unwrap()
    );

    // Main repo + linked worktree + submodule layout
    let main_repo = dir.path().join("main-repo");
    let common_git = main_repo.join(".git");
    fs::create_dir_all(common_git.join("worktrees").join("wt-b")).unwrap();
    fs::create_dir_all(common_git.join("info")).unwrap();
    fs::write(common_git.join("info").join("exclude"), "*.userlog\n").unwrap();

    let wt_b = dir.path().join("wt-b");
    fs::create_dir_all(&wt_b).unwrap();
    let wt_gitdir = common_git.join("worktrees").join("wt-b");
    fs::write(
        wt_b.join(".git"),
        format!("gitdir: {}\n", format_posix_path(&wt_gitdir)),
    )
    .unwrap();
    fs::write(wt_gitdir.join("commondir"), "../..\n").unwrap();

    let target_a = main_repo.join(".agents").join("skills").join("demo");
    let target_b = wt_b.join(".agents").join("skills").join("demo");
    assert!(update_git_info_exclude(&wt_b, &target_b, true).unwrap());
    let shared_exclude = common_git.join("info").join("exclude");
    let content = fs::read_to_string(&shared_exclude).unwrap();
    assert!(content.contains("*.userlog"));
    assert!(content.contains(ZEVAN_EXCLUDE_START));
    assert!(is_git_info_excluded(&main_repo, &target_a));
    assert!(is_git_info_excluded(&wt_b, &target_b));

    // Sibling worktree still installed keeps shared exclude entry intact
    let store = ZevanStore::open(&dir.path().join("zevan.db")).unwrap();
    store
        .insert_skill_with_tags_and_version(
            &SkillRecord {
                id: "sk_demo".into(),
                dir_name: "demo".into(),
                display_name: "Demo".into(),
                variant_note: None,
                description: String::new(),
                source_type: "local".into(),
                source_ref: None,
                source_subpath: None,
                source_commit: None,
                has_upstream_update: false,
                content_hash: "h".into(),
                created_at: 1,
                updated_at: 1,
            },
            &[],
            &SkillVersionRecord {
                id: "v1".into(),
                skill_id: "sk_demo".into(),
                version_num: 1,
                trigger: "import".into(),
                note: None,
                content_hash: "h".into(),
                file_count: 0,
                total_bytes: 0,
                created_at: 1,
            },
            &[],
        )
        .unwrap();
    for (pid, ppath) in [("proj-a", &target_a), ("proj-b", &target_b)] {
        store
            .upsert_skill_install(&SkillInstallRecord {
                id: format!("inst-{pid}"),
                skill_id: "sk_demo".into(),
                target_kind: "project".into(),
                target_id: pid.into(),
                target_client_id: "shared".into(),
                target_path: format_posix_path(ppath),
                mode: "link".into(),
                fallback_reason: None,
                content_hash: "h".into(),
                installed_at: 1,
            })
            .unwrap();
    }
    let mut projects = IndexMap::new();
    for (pid, pdir) in [("proj-a", &main_repo), ("proj-b", &wt_b)] {
        projects.insert(
            pid.to_string(),
            VersionedDoc {
                data: ProjectManifest {
                    name: pid.into(),
                    root: format_posix_path(pdir),
                    ..ProjectManifest::default()
                },
                revision: "p1".into(),
            },
        );
    }
    let snapshot = ConfigSnapshot {
        config: VersionedDoc {
            data: AppConfig::generate_default(),
            revision: "r1".into(),
        },
        global: VersionedDoc {
            data: Default::default(),
            revision: "g1".into(),
        },
        projects,
        reload_errors: Vec::new(),
        derived_cache: Default::default(),
    };

    assert!(
        !remove_project_git_exclude_if_unreferenced(
            &store,
            &snapshot,
            &wt_b,
            &target_b,
            &["inst-proj-b".into()],
        )
        .unwrap()
    );
    assert!(is_git_info_excluded(&main_repo, &target_a));

    // Removing final worktree reference removes Zevan entry while preserving user line
    store.delete_skill_install("inst-proj-a").unwrap();
    assert!(
        remove_project_git_exclude_if_unreferenced(
            &store,
            &snapshot,
            &wt_b,
            &target_b,
            &["inst-proj-b".into()],
        )
        .unwrap()
    );
    let after = fs::read_to_string(&shared_exclude).unwrap();
    assert!(after.contains("*.userlog"));
    assert!(!after.contains(".agents/skills/demo"));
    assert!(!after.contains(ZEVAN_EXCLUDE_START));

    // Submodule `.git` file without `commondir` resolves directly to submodule gitdir
    let sub_mod = main_repo.join("vendor").join("sub");
    let sub_gitdir = common_git.join("modules").join("vendor").join("sub");
    fs::create_dir_all(&sub_mod).unwrap();
    fs::create_dir_all(&sub_gitdir).unwrap();
    fs::write(
        sub_mod.join(".git"),
        "gitdir: ../../.git/modules/vendor/sub\n",
    )
    .unwrap();
    let sub_target = sub_mod.join(".agents/skills/demo");
    assert!(update_git_info_exclude(&sub_mod, &sub_target, true).unwrap());
    assert!(sub_gitdir.join("info").join("exclude").is_file());
}

#[test]
fn exclude_preserves_crlf_and_never_deletes_user_rules_outside_marker_block() {
    let dir = tempfile::tempdir().unwrap();
    let repo = dir.path().join("crlf-repo");
    let exclude_path = repo.join(".git").join("info").join("exclude");
    fs::create_dir_all(exclude_path.parent().unwrap()).unwrap();
    fs::write(
        &exclude_path,
        "# user authored\r\n.agents/skills/user-owned\r\n",
    )
    .unwrap();

    let user_target = repo.join(".agents/skills/user-owned");
    let managed_target = repo.join(".agents/skills/zevan-owned");

    // Adding and removing a user-authored rule must leave the user rule untouched outside block
    assert!(update_git_info_exclude(&repo, &user_target, true).unwrap());
    assert!(!update_git_info_exclude(&repo, &user_target, false).unwrap());
    let mid = fs::read_to_string(&exclude_path).unwrap();
    assert_eq!(mid, "# user authored\r\n.agents/skills/user-owned\r\n");

    // Adding then removing a Zevan-managed pattern preserves CRLF throughout the file
    assert!(update_git_info_exclude(&repo, &managed_target, true).unwrap());
    let with_managed = fs::read_to_string(&exclude_path).unwrap();
    assert!(with_managed.contains("\r\n# >>> Zevan managed skills\r\n.agents/skills/zevan-owned\r\n# <<< Zevan managed skills\r\n"));
    assert!(!with_managed.replace("\r\n", "").contains('\n'));

    assert!(update_git_info_exclude(&repo, &managed_target, false).unwrap());
    let after = fs::read_to_string(&exclude_path).unwrap();
    assert_eq!(after, "# user authored\r\n.agents/skills/user-owned\r\n");
}

#[test]
fn exclude_escapes_metachars_handles_legacy_lines_and_rejects_broken_gitdir() {
    let dir = tempfile::tempdir().unwrap();
    let broken_repo = dir.path().join("broken-repo");
    fs::create_dir_all(broken_repo.join(".agents/skills/demo")).unwrap();
    fs::write(broken_repo.join(".git"), "gitdir: ./missing-gitdir\n").unwrap();
    assert!(resolve_git_repo_and_common_dir(&broken_repo).is_none());
    assert!(
        !update_git_info_exclude(&broken_repo, &broken_repo.join(".agents/skills/demo"), true)
            .unwrap()
    );
    assert!(!broken_repo.join("missing-gitdir").exists());

    let repo = dir.path().join("meta-repo");
    fs::create_dir_all(repo.join(".git/info")).unwrap();
    let target = repo.join(".agents/skills/demo[1]");
    assert_eq!(
        git_exclude_pattern(&repo, &target).as_deref(),
        Some(".agents/skills/demo\\[1\\]")
    );
    // Simulate legacy unescaped managed line; removal still cleans it up cleanly.
    fs::write(
        repo.join(".git/info/exclude"),
        format!("{ZEVAN_EXCLUDE_START}\n.agents/skills/demo[1]\n{ZEVAN_EXCLUDE_END}\n"),
    )
    .unwrap();
    assert!(is_git_info_excluded(&repo, &target));
    assert!(update_git_info_exclude(&repo, &target, false).unwrap());
    assert!(!is_git_info_excluded(&repo, &target));

    // Re-adding writes the escaped pattern so brackets match literally.
    assert!(update_git_info_exclude(&repo, &target, true).unwrap());
    let content = fs::read_to_string(repo.join(".git/info/exclude")).unwrap();
    assert!(content.contains(".agents/skills/demo\\[1\\]"));
}

#[test]
fn git_tracked_detection_batches_and_avoids_prefix_collisions() {
    let dir = tempfile::tempdir().unwrap();
    let repo = dir.path().join("tracked-repo");
    fs::create_dir_all(repo.join(".agents/skills/team-skill-2")).unwrap();
    fs::create_dir_all(repo.join(".agents/skills/team-skill")).unwrap();
    fs::write(
        repo.join(".agents/skills/team-skill-2/SKILL.md"),
        "# Team2\n",
    )
    .unwrap();
    let run_git = |args: &[&str]| {
        std::process::Command::new("git")
            .args(args)
            .current_dir(&repo)
            .status()
            .map(|s| s.success())
            .unwrap_or(false)
    };
    assert!(run_git(&["init"]));
    let _ = run_git(&["config", "user.email", "test@example.com"]);
    let _ = run_git(&["config", "user.name", "Tester"]);
    assert!(run_git(&["add", "."]));
    assert!(run_git(&["commit", "-m", "track team skill 2"]));

    assert!(is_path_git_tracked(
        &repo,
        Path::new(".agents/skills/team-skill-2")
    ));
    assert!(!is_path_git_tracked(
        &repo,
        Path::new(".agents/skills/team-skill")
    ));
    let mut read = TrackedReadCache::default();
    let a = repo.join(".agents/skills/team-skill");
    let b = repo.join(".agents/skills/team-skill-2");
    assert!(read.contains(&repo, &b).unwrap());
    assert!(!read.contains(&repo, &a).unwrap());
    fs::write(a.join("SKILL.md"), "new").unwrap();
    assert!(run_git(&["add", "."]));
    assert!(!read.contains(&repo, &a).unwrap());
    assert!(is_install_target_git_tracked(Some(&repo), &a).unwrap());
    let tracked = list_git_tracked_paths(&repo).expect("list tracked");
    assert!(tracked.contains(".agents/skills/team-skill-2/SKILL.md"));
}

#[cfg(any(windows, target_os = "macos"))]
#[test]
fn complete_git_index_errors_reject_verification_and_complete_results_remain_distinct() {
    let temp = tempfile::tempdir().unwrap();
    let repo = temp.path().join("repo");
    let target = repo.join(".agents/skills/late");
    fs::create_dir_all(repo.join(".git")).unwrap();
    fs::create_dir_all(&target).unwrap();
    fs::write(repo.join(".git/HEAD"), "ref: refs/heads/main\n").unwrap();
    let payload = target.join("SKILL.md");
    fs::write(&payload, b"preserved project bytes").unwrap();
    let cases = [
        (
            Err(GitExecError::CommandFailed(
                "git output exceeds the 64-byte limit".into(),
            )),
            None,
        ),
        (Ok(Vec::new()), Some(false)),
        (Ok(b".agents/skills/late/SKILL.md\0".to_vec()), Some(true)),
    ];
    for (complete_result, expected) in cases {
        let mut complete_result = Some(complete_result);
        let mut calls = 0;
        let result = is_project_target_git_tracked(&repo, &target, |args, timeout| {
            assert_eq!(timeout, GIT_READONLY_TIMEOUT);
            calls += 1;
            if args.contains(&"--") {
                assert_eq!(calls, 1);
                Ok(Vec::new())
            } else {
                assert_eq!(args.last(), Some(&"-z"));
                complete_result.take().unwrap()
            }
        });
        assert_eq!(calls, 2);
        match expected {
            None => assert!(matches!(result, Err(ZevanError::Conflict(message))
                if message.contains("cannot verify Git index"))),
            Some(tracked) => assert_eq!(result.unwrap(), tracked),
        }
        assert_eq!(fs::read(&payload).unwrap(), b"preserved project bytes");
    }
}

#[cfg(any(windows, target_os = "macos"))]
#[test]
fn deleted_tracked_working_tree_still_matches_case_variants_and_index_keys() {
    let dir = tempfile::tempdir().unwrap();
    let repo = dir.path().join("deleted-case-repo");
    let lower = repo.join(".agents/skills/foo");
    fs::create_dir_all(&lower).unwrap();
    fs::write(lower.join("SKILL.md"), "# Foo\n").unwrap();

    let run_git = |args: &[&str]| {
        std::process::Command::new("git")
            .args(args)
            .current_dir(&repo)
            .status()
            .map(|s| s.success())
            .unwrap_or(false)
    };
    assert!(run_git(&["init"]));
    let _ = run_git(&["config", "user.email", "test@example.com"]);
    let _ = run_git(&["config", "user.name", "Tester"]);
    assert!(run_git(&["add", "."]));
    assert!(run_git(&["commit", "-m", "track foo"]));

    // Remove working tree directory without git rm
    fs::remove_dir_all(&lower).unwrap();
    let upper = repo.join(".agents/skills/Foo");
    assert!(
        is_install_target_git_tracked(Some(&repo), &upper).unwrap(),
        "case variant of deleted tracked directory must stay protected"
    );

    let index =
        load_git_tracked_index(&repo, &[&repo.join(".agents/skills")]).expect("load tracked index");
    assert!(index.contains_target(&lower));
    assert!(index.contains_target(&upper));
    assert_eq!(
        GitTrackedIndex::key(".agents/skills/Foo/"),
        GitTrackedIndex::key(".agents/skills/foo")
    );

    // Verify an existing untracked skill stays allowed alongside an unrelated missing index entry
    let existing = repo.join(".agents/skills/other");
    fs::create_dir_all(&existing).unwrap();
    fs::write(existing.join("SKILL.md"), "# Other\n").unwrap();
    assert!(!is_install_target_git_tracked(Some(&repo), &existing).unwrap());
}
