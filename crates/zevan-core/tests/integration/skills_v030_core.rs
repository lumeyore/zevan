//! Isolated integration tests covering v0.3.0 skill discovery, semantic diffing, link parsing, and Git exclude guards.

use std::fs;

use anyhow::{Context, Result};
use reqwest::{Method, StatusCode};
use serde_json::json;
use zevan_core::{GlobalManifest, ProjectManifest};

use crate::harness::{TestGatewayHarness, path_posix, run_git_in};

#[tokio::test]
async fn scan_folds_magpie_source_metadata_and_flags_script_diff_with_filename() -> Result<()> {
    let h = TestGatewayHarness::start_skills(GlobalManifest::default(), vec![]).await;
    let home = h.skills_home_dir();

    // Differing only in recognized .magpie-library metadata produces zero conflict
    let claude_meta = home.join(".claude/skills/meta-only");
    let cursor_meta = home.join(".cursor/skills/meta-only");
    fs::create_dir_all(&claude_meta)?;
    fs::create_dir_all(&cursor_meta)?;
    fs::write(
        claude_meta.join("SKILL.md"),
        "---\nname: meta-only\ndescription: Same\n---\nSame body\n",
    )?;
    fs::write(
        cursor_meta.join("SKILL.md"),
        "---\nname: meta-only\ndescription: Same\n---\nSame body\n",
    )?;
    fs::write(
        claude_meta.join(".magpie-library"),
        r#"{"source":"github","repo":"acme/meta","installedAt":"2026-01-01"}"#,
    )?;
    fs::write(
        cursor_meta.join(".magpie-library"),
        r#"{"source":"local","repo":"acme/meta","installedAt":"2026-02-02"}"#,
    )?;

    // Script-only change conflicts and includes exact script filename
    let claude_script = home.join(".claude/skills/script-diff");
    let cursor_script = home.join(".cursor/skills/script-diff");
    fs::create_dir_all(claude_script.join("scripts"))?;
    fs::create_dir_all(cursor_script.join("scripts"))?;
    fs::write(
        claude_script.join("SKILL.md"),
        "---\nname: script-diff\ndescription: Same\n---\nBody\n",
    )?;
    fs::write(
        cursor_script.join("SKILL.md"),
        "---\nname: script-diff\ndescription: Same\n---\nBody\n",
    )?;
    fs::write(claude_script.join("scripts/check.sh"), "echo v1\n")?;
    fs::write(cursor_script.join("scripts/check.sh"), "echo v2\n")?;

    let (status, scan) = h.admin_json(Method::POST, "/skills/scan", None).await;
    assert_eq!(status, StatusCode::OK);
    let groups = scan["groups"].as_array().context("groups array")?;

    let meta_group = groups
        .iter()
        .find(|g| g["dirName"] == "meta-only")
        .context("meta-only group")?;
    assert_eq!(meta_group["hasConflict"], false);
    assert_eq!(meta_group["variants"].as_array().map(Vec::len), Some(1));

    let script_group = groups
        .iter()
        .find(|g| g["dirName"] == "script-diff")
        .context("script-diff group")?;
    assert_eq!(script_group["hasConflict"], true);
    let variants = script_group["variants"].as_array().context("variants")?;
    assert_eq!(variants.len(), 2);
    let has_script_filename = variants.iter().any(|v| {
        v["diffsFromBaseline"]
            .as_array()
            .is_some_and(|diffs| diffs.iter().any(|d| d["relPath"] == "scripts/check.sh"))
    });
    assert!(has_script_filename, "expected scripts/check.sh in diffs");

    h.shutdown().await;
    Ok(())
}

#[tokio::test]
async fn project_install_handles_tracked_untracked_non_repo_and_broken_git_exclude_failure()
-> Result<()> {
    let tmp = tempfile::tempdir()?;
    let non_repo = tmp.path().join("plain-proj");
    let git_repo = tmp.path().join("git-proj");
    let broken_repo = tmp.path().join("broken-proj");
    let unwritable_repo = tmp.path().join("unwritable-proj");
    fs::create_dir_all(&non_repo)?;
    fs::create_dir_all(&git_repo)?;
    fs::create_dir_all(&broken_repo)?;
    fs::create_dir_all(unwritable_repo.join(".git/info/exclude"))?;
    fs::write(broken_repo.join(".git"), "gitdir: ./missing-target\n")?;

    let tracked_dir = git_repo.join(".agents/skills/tracked-skill");
    fs::create_dir_all(&tracked_dir)?;
    fs::write(
        tracked_dir.join("SKILL.md"),
        "---\nname: tracked-skill\ndescription: Native\n---\nRepo\n",
    )?;
    if !run_git_in(&git_repo, &["init"]) {
        return Ok(());
    }
    assert!(run_git_in(
        &git_repo,
        &["add", ".agents/skills/tracked-skill/SKILL.md"]
    ));
    assert!(run_git_in(
        &git_repo,
        &["commit", "-m", "track native skill"]
    ));

    let pm = |name: &str, root: &std::path::Path| ProjectManifest {
        name: name.into(),
        root: path_posix(root),
        ..Default::default()
    };
    let h = TestGatewayHarness::start_skills(
        GlobalManifest::default(),
        vec![
            ("plain", pm("plain", &non_repo)),
            ("repo", pm("repo", &git_repo)),
            ("broken", pm("broken", &broken_repo)),
            ("unwritable", pm("unwritable", &unwritable_repo)),
        ],
    )
    .await;

    let (st_a, skill_a) = h
        .admin_json(
            Method::POST,
            "/skills/blank",
            Some(json!({ "dirName": "untracked-skill", "displayName": "Untracked", "description": "Demo" })),
        )
        .await;
    assert_eq!(st_a, StatusCode::OK);
    let id_a = skill_a["id"].as_str().context("skill A id")?;

    // Non-repo install succeeds with gitExcluded = false
    let (st_plain, res_plain) = h
        .admin_json(
            Method::POST,
            &format!("/skills/{id_a}/install"),
            Some(json!({ "targetKind": "project", "targetId": "plain", "mode": "copy" })),
        )
        .await;
    assert_eq!(st_plain, StatusCode::OK);
    assert_eq!(res_plain["ok"], true);
    assert_eq!(res_plain["install"]["gitExcluded"], false);
    assert_eq!(res_plain["install"]["gitTracked"], false);

    // Untracked Git repo install applies .git/info/exclude
    let (st_repo, res_repo) = h
        .admin_json(
            Method::POST,
            &format!("/skills/{id_a}/install"),
            Some(json!({ "targetKind": "project", "targetId": "repo", "mode": "copy" })),
        )
        .await;
    assert_eq!(st_repo, StatusCode::OK);
    assert_eq!(res_repo["ok"], true);
    assert_eq!(res_repo["install"]["gitExcluded"], true);
    assert_eq!(res_repo["install"]["gitTracked"], false);

    // Broken `.git` pointer must never report gitExcluded = true
    let (st_broken, res_broken) = h
        .admin_json(
            Method::POST,
            &format!("/skills/{id_a}/install"),
            Some(json!({ "targetKind": "project", "targetId": "broken", "mode": "copy" })),
        )
        .await;
    assert_eq!(st_broken, StatusCode::OK);
    assert_eq!(res_broken["install"]["gitExcluded"], false);

    // Unwritable .git/info/exclude fails install and rolls back cleanly
    let (st_unwritable, _) = h
        .admin_json(
            Method::POST,
            &format!("/skills/{id_a}/install"),
            Some(json!({ "targetKind": "project", "targetId": "unwritable", "mode": "copy" })),
        )
        .await;
    assert_ne!(st_unwritable, StatusCode::OK);
    assert!(
        !unwritable_repo
            .join(".agents/skills/untracked-skill")
            .exists()
    );

    // Tracked skill returns gitTracked conflict and refuses force overwrite
    let (st_b, skill_b) = h
        .admin_json(
            Method::POST,
            "/skills/blank",
            Some(json!({ "dirName": "tracked-skill", "displayName": "Tracked", "description": "Demo" })),
        )
        .await;
    assert_eq!(st_b, StatusCode::OK);
    let id_b = skill_b["id"].as_str().context("skill B id")?;

    let (st_conf, res_conf) = h
        .admin_json(
            Method::POST,
            &format!("/skills/{id_b}/install"),
            Some(json!({ "targetKind": "project", "targetId": "repo", "mode": "copy" })),
        )
        .await;
    assert_eq!(st_conf, StatusCode::OK);
    assert_eq!(res_conf["ok"], false);
    assert_eq!(res_conf["conflict"]["gitTracked"], true);

    // Adopting a native project skill keeps the native directory intact in the project
    let (st_adopt, _) = h
        .admin_json(
            Method::POST,
            "/skills/adopt",
            Some(json!({
                "actions": [{
                    "strategy": "pick_source",
                    "dirName": "tracked-skill",
                    "chosenPath": path_posix(&tracked_dir),
                    "replaceOriginalWithLink": true,
                    "syncOthers": false
                }]
            })),
        )
        .await;
    assert_eq!(st_adopt, StatusCode::OK);
    assert!(tracked_dir.join("SKILL.md").is_file());
    assert!(!fs::symlink_metadata(&tracked_dir)?.file_type().is_symlink());

    h.shutdown().await;
    Ok(())
}

#[tokio::test]
async fn inspect_git_rejects_non_skill_blob_and_issue_urls() -> Result<()> {
    let h = TestGatewayHarness::start_skills(GlobalManifest::default(), vec![]).await;

    for bad_url in [
        "https://github.com/acme/demo-skills/blob/main/README.md",
        "https://github.com/acme/demo-skills/issues/12",
        "https://github.com/acme/demo-skills/tree",
    ] {
        let (status, _) = h
            .admin_json(
                Method::POST,
                "/skills/inspect/git",
                Some(json!({ "source": bad_url })),
            )
            .await;
        assert_eq!(
            status,
            StatusCode::BAD_REQUEST,
            "expected 400 for {bad_url}"
        );
    }

    h.shutdown().await;
    Ok(())
}
