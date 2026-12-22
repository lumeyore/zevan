//! Round-2 regression tests for slot-path uninstall/overwrite, Git-tracked guard, exclude resync, shadowing, and client overrides.

use std::{fs, path::Path};

use reqwest::{Method, StatusCode};
use serde_json::json;
use zevan_core::{AppConfig, GatewayStartOptions, GlobalManifest, ProjectManifest};

use crate::harness::{TestGatewayHarness, path_posix};

async fn create_isolated_gateway(
    projects: Vec<(&str, ProjectManifest)>,
) -> (TestGatewayHarness, std::path::PathBuf) {
    let mut cfg = AppConfig::generate_default();
    cfg.listen = "127.0.0.1:0".into();
    let h = TestGatewayHarness::start_custom(
        tempfile::tempdir().unwrap(),
        cfg,
        GlobalManifest::default(),
        projects,
        GatewayStartOptions {
            startup_probe: false,
            offline_recheck: false,
            ..GatewayStartOptions::default()
        },
    )
    .await;
    let home = h._temp_dir.path().join("home");
    fs::create_dir_all(&home).unwrap();
    h.gw.state.set_skills_home_dir(home.clone());
    (h, home)
}

fn make_dir_link(link: &Path, target: &Path) {
    if let Some(parent) = link.parent() {
        fs::create_dir_all(parent).unwrap();
    }
    #[cfg(windows)]
    {
        let status = std::process::Command::new("cmd")
            .args(["/C", "mklink", "/J"])
            .arg(link)
            .arg(target)
            .status()
            .unwrap();
        assert!(status.success(), "mklink /J failed");
    }
    #[cfg(unix)]
    std::os::unix::fs::symlink(target, link).unwrap();
}

fn run_git(dir: &Path, args: &[&str]) -> bool {
    std::process::Command::new("git")
        .args(args)
        .current_dir(dir)
        .env("GIT_AUTHOR_NAME", "Tester")
        .env("GIT_AUTHOR_EMAIL", "t@example.com")
        .env("GIT_COMMITTER_NAME", "Tester")
        .env("GIT_COMMITTER_EMAIL", "t@example.com")
        .status()
        .map(|s| s.success())
        .unwrap_or(false)
}

#[tokio::test]
async fn multi_client_slot_uninstall_switch_zed_reuse_and_junction_project_cleanup() {
    let tmp = tempfile::tempdir().unwrap();
    let proj_junction_root = tmp.path().join("proj-junction");
    fs::create_dir_all(&proj_junction_root).unwrap();
    let (h, home) = create_isolated_gateway(vec![(
        "proj-junc",
        ProjectManifest {
            name: "Junc Project".into(),
            root: path_posix(&proj_junction_root),
            ..Default::default()
        },
    )])
    .await;

    // Junction project `.agents/skills` to global `~/.agents/skills`.
    let shared_dir = home.join(".agents").join("skills");
    fs::create_dir_all(&shared_dir).unwrap();
    let proj_skills_dir = proj_junction_root.join(".agents").join("skills");
    make_dir_link(&proj_skills_dir, &shared_dir);

    let (st, blank) = h
        .admin_json(
            Method::POST,
            "/skills/blank",
            Some(json!({
                "dirName": "slot-skill",
                "displayName": "Slot Skill A",
                "description": "Skill A",
                "tags": []
            })),
        )
        .await;
    assert_eq!(st, StatusCode::OK);
    let skill_a = blank["id"].as_str().unwrap().to_string();

    // Install into two clients via Link mode so both point to the same library directory.
    let (st, inst_claude) = h
        .admin_json(
            Method::POST,
            &format!("/skills/{skill_a}/install"),
            Some(json!({ "targetKind": "client", "targetId": "claude-code", "mode": "link" })),
        )
        .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(inst_claude["ok"], true);
    let (st, inst_cursor) = h
        .admin_json(
            Method::POST,
            &format!("/skills/{skill_a}/install"),
            Some(json!({ "targetKind": "client", "targetId": "cursor", "mode": "link" })),
        )
        .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(inst_cursor["ok"], true);

    let claude_path = home.join(".claude").join("skills").join("slot-skill");
    let cursor_path = home.join(".cursor").join("skills").join("slot-skill");
    assert!(claude_path.exists());
    assert!(cursor_path.exists());

    // Switch `claude-code` from Link -> Copy while `cursor` still points to the same library dir.
    let (st, switched) = h
        .admin_json(
            Method::POST,
            &format!("/skills/{skill_a}/install"),
            Some(json!({ "targetKind": "client", "targetId": "claude-code", "mode": "copy" })),
        )
        .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(switched["install"]["mode"], "copy");

    // Re-switch `claude-code` back to Link then uninstall; disk target MUST be removed despite `cursor` still linking library.
    let (st, _) = h
        .admin_json(
            Method::POST,
            &format!("/skills/{skill_a}/install"),
            Some(json!({ "targetKind": "client", "targetId": "claude-code", "mode": "link" })),
        )
        .await;
    assert_eq!(st, StatusCode::OK);
    let (st, _) = h
        .admin_json(
            Method::POST,
            &format!("/skills/{skill_a}/uninstall"),
            Some(json!({ "targetKind": "client", "targetId": "claude-code" })),
        )
        .await;
    assert_eq!(st, StatusCode::OK);
    assert!(
        !claude_path.exists() && fs::symlink_metadata(&claude_path).is_err(),
        "uninstalling claude-code must remove its slot link even when cursor also links library"
    );
    assert!(cursor_path.exists());

    // Install into `shared`, then install same skill to `zed` (shares `~/.agents/skills`): MUST reuse single row.
    let (st, shared_inst) = h
        .admin_json(
            Method::POST,
            &format!("/skills/{skill_a}/install"),
            Some(json!({ "targetKind": "shared", "targetId": "shared", "mode": "copy" })),
        )
        .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(shared_inst["ok"], true);
    let (st, zed_inst) = h
        .admin_json(
            Method::POST,
            &format!("/skills/{skill_a}/install"),
            Some(json!({ "targetKind": "client", "targetId": "zed", "mode": "copy" })),
        )
        .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(zed_inst["ok"], true);

    let list = h.admin_get("/skills").await;
    let a_installs = list["skills"]
        .as_array()
        .unwrap()
        .iter()
        .find(|s| s["id"] == skill_a)
        .unwrap()["installs"]
        .as_array()
        .unwrap();
    let shared_slot_count = a_installs
        .iter()
        .filter(|i| i["targetId"] == "shared" || i["targetId"] == "zed")
        .count();
    assert_eq!(
        shared_slot_count, 1,
        "zed must reuse existing shared install row on ~/.agents/skills"
    );

    // Install into junctioned project `proj-junc` (same physical slot as `~/.agents/skills`), then delete project.
    let (st, _) = h
        .admin_json(
            Method::POST,
            &format!("/skills/{skill_a}/install"),
            Some(
                json!({ "targetKind": "project", "targetId": "proj-junc", "forceOverwrite": true }),
            ),
        )
        .await;
    assert_eq!(st, StatusCode::OK);
    let (st, _) = h
        .admin_json(Method::DELETE, "/projects/proj-junc", None)
        .await;
    assert_eq!(st, StatusCode::OK);
    assert!(
        shared_dir.join("slot-skill").exists(),
        "deleting a project whose .agents/skills junctions to ~/.agents/skills must NOT delete global shared skill"
    );

    // Cross-target overwrite: blank variant B with same `dirName` force-overwriting `zed` must supersede skill A's `shared` row.
    let (st, blank_b) = h
        .admin_json(
            Method::POST,
            "/skills/blank",
            Some(json!({
                "dirName": "slot-skill",
                "displayName": "Slot Skill B",
                "variantNote": "Variant B",
                "description": "Skill B",
                "tags": []
            })),
        )
        .await;
    assert_eq!(st, StatusCode::OK);
    let skill_b = blank_b["id"].as_str().unwrap().to_string();
    let (st, over_resp) = h
        .admin_json(
            Method::POST,
            &format!("/skills/{skill_b}/install"),
            Some(json!({ "targetKind": "client", "targetId": "zed", "forceOverwrite": true })),
        )
        .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(over_resp["ok"], true);
    let after = h.admin_get("/skills").await;
    let a_after = after["skills"]
        .as_array()
        .unwrap()
        .iter()
        .find(|s| s["id"] == skill_a)
        .unwrap()["installs"]
        .as_array()
        .unwrap();
    assert!(
        a_after
            .iter()
            .all(|i| i["targetId"] != "shared" && i["targetId"] != "zed"),
        "superseded shared install row for skill A must be removed after overwrite"
    );

    h.shutdown().await;
}

#[tokio::test]
async fn git_tracked_guard_exclude_resync_and_shared_named_project_isolation() {
    let tmp = tempfile::tempdir().unwrap();
    let tracked_repo = tmp.path().join("tracked-repo");
    let lazy_repo = tmp.path().join("lazy-repo");
    fs::create_dir_all(tracked_repo.join(".agents/skills/team-skill")).unwrap();
    fs::write(
        tracked_repo.join(".agents/skills/team-skill/SKILL.md"),
        "---\nname: team-skill\ndescription: Team tracked\n---\nTEAM\n",
    )
    .unwrap();
    if !run_git(&tracked_repo, &["init"]) {
        return;
    }
    assert!(run_git(&tracked_repo, &["add", "."]));
    assert!(run_git(
        &tracked_repo,
        &["commit", "-m", "commit team skill"]
    ));

    fs::create_dir_all(&lazy_repo).unwrap();

    let (h, _home) = create_isolated_gateway(vec![
        (
            "shared",
            ProjectManifest {
                name: "Project Literally Named Shared".into(),
                root: path_posix(&tracked_repo),
                ..Default::default()
            },
        ),
        (
            "lazy-proj",
            ProjectManifest {
                name: "Lazy Git Init Project".into(),
                root: path_posix(&lazy_repo),
                ..Default::default()
            },
        ),
    ])
    .await;

    let (st, s_team) = h
        .admin_json(
            Method::POST,
            "/skills/blank",
            Some(json!({
                "dirName": "team-skill",
                "displayName": "Team Override Attempt",
                "description": "Mine",
                "tags": []
            })),
        )
        .await;
    assert_eq!(st, StatusCode::OK);
    let team_skill_id = s_team["id"].as_str().unwrap().to_string();

    // Project scan must flag tracked team skill and force gitExcluded=false.
    let proj_view = h.admin_get("/projects/shared/skills").await;
    let tracked_entry = proj_view["entries"]
        .as_array()
        .unwrap()
        .iter()
        .find(|e| e["dirName"] == "team-skill")
        .unwrap();
    assert_eq!(tracked_entry["gitTracked"], true);
    assert_eq!(tracked_entry["gitExcluded"], false);

    // Install without force -> conflict with `gitTracked: true`.
    let (st, conflict_resp) = h
        .admin_json(
            Method::POST,
            &format!("/skills/{team_skill_id}/install"),
            Some(json!({ "targetKind": "project", "targetId": "shared", "forceOverwrite": false })),
        )
        .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(conflict_resp["ok"], false);
    assert_eq!(conflict_resp["conflict"]["gitTracked"], true);

    // Install WITH forceOverwrite=true -> refused with 409 and untouched on disk.
    let (st, _) = h
        .admin_json(
            Method::POST,
            &format!("/skills/{team_skill_id}/install"),
            Some(json!({ "targetKind": "project", "targetId": "shared", "forceOverwrite": true })),
        )
        .await;
    assert_eq!(st, StatusCode::CONFLICT);
    let on_disk =
        fs::read_to_string(tracked_repo.join(".agents/skills/team-skill/SKILL.md")).unwrap();
    assert!(on_disk.contains("TEAM"));

    // Untracked skill installed into project id="shared" must NOT trigger false global `indirectClients`.
    let (st, s_other) = h
        .admin_json(
            Method::POST,
            "/skills/blank",
            Some(json!({
                "dirName": "local-only",
                "displayName": "Local Only",
                "description": "Local",
                "tags": []
            })),
        )
        .await;
    assert_eq!(st, StatusCode::OK);
    let local_id = s_other["id"].as_str().unwrap().to_string();
    let (st, inst_shared_proj) = h
        .admin_json(
            Method::POST,
            &format!("/skills/{local_id}/install"),
            Some(json!({ "targetKind": "project", "targetId": "shared", "mode": "copy" })),
        )
        .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(inst_shared_proj["ok"], true);
    assert_eq!(inst_shared_proj["install"]["gitExcluded"], true);
    assert_eq!(inst_shared_proj["install"]["gitTracked"], false);

    let list = h.admin_get("/skills").await;
    let local_summary = list["skills"]
        .as_array()
        .unwrap()
        .iter()
        .find(|s| s["id"] == local_id)
        .unwrap();
    assert_eq!(
        local_summary["indirectClients"].as_array().unwrap().len(),
        0,
        "project literally named `shared` must not trigger global indirectClients"
    );

    // Install into non-git `lazy-proj`, run `git init` later, then repair -> must resync `.git/info/exclude`.
    let (st, lazy_inst) = h
        .admin_json(
            Method::POST,
            &format!("/skills/{local_id}/install"),
            Some(json!({ "targetKind": "project", "targetId": "lazy-proj", "mode": "copy" })),
        )
        .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(lazy_inst["install"]["gitExcluded"], false);
    let lazy_install_id = lazy_inst["install"]["id"].as_str().unwrap().to_string();
    assert!(run_git(&lazy_repo, &["init"]));

    let (st, repaired) = h
        .admin_json(
            Method::POST,
            &format!("/skills/installs/{lazy_install_id}/repair"),
            None,
        )
        .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(repaired["install"]["gitExcluded"], true);

    h.shutdown().await;
}

#[tokio::test]
async fn shadow_warning_copy_writeback_meta_sync_and_custom_client_cleanup() {
    let tmp = tempfile::tempdir().unwrap();
    let proj_root = tmp.path().join("proj-meta");
    fs::create_dir_all(&proj_root).unwrap();
    let (h, home) = create_isolated_gateway(vec![(
        "proj-m",
        ProjectManifest {
            name: "Meta Project".into(),
            root: path_posix(&proj_root),
            ..Default::default()
        },
    )])
    .await;

    let (st, blank) = h
        .admin_json(
            Method::POST,
            "/skills/blank",
            Some(json!({
                "dirName": "shadow-demo",
                "displayName": "Shadow Demo",
                "description": "Original Desc",
                "tags": []
            })),
        )
        .await;
    assert_eq!(st, StatusCode::OK);
    let skill_id = blank["id"].as_str().unwrap().to_string();

    // Updating description via meta endpoint persists into SKILL.md so next file save never clobbers it.
    let (st, meta_updated) = h
        .admin_json(
            Method::PUT,
            &format!("/skills/{skill_id}"),
            Some(json!({ "description": "Updated Meta Desc" })),
        )
        .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(meta_updated["description"], "Updated Meta Desc");
    let (st, _) = h
        .admin_json(
            Method::PUT,
            &format!("/skills/{skill_id}/files"),
            Some(json!({ "path": "extra.txt", "content": "notes", "createOnly": true })),
        )
        .await;
    assert_eq!(st, StatusCode::OK);
    let detail = h.admin_get(&format!("/skills/{skill_id}")).await;
    assert_eq!(detail["skill"]["description"], "Updated Meta Desc");

    // Same-scope shadowing: install in BOTH `shared` and `codex` (readsGlobalUniversal=true).
    let (st, _) = h
        .admin_json(
            Method::POST,
            &format!("/skills/{skill_id}/install"),
            Some(json!({ "targetKind": "shared", "targetId": "shared", "mode": "copy" })),
        )
        .await;
    assert_eq!(st, StatusCode::OK);
    let (st, codex_inst) = h
        .admin_json(
            Method::POST,
            &format!("/skills/{skill_id}/install"),
            Some(json!({ "targetKind": "client", "targetId": "codex", "mode": "copy" })),
        )
        .await;
    assert_eq!(st, StatusCode::OK);
    assert!(
        codex_inst["install"]["shadowWarning"]
            .as_str()
            .is_some_and(|w| w.contains("shared directory")),
        "expected same-scope shadowWarning when installed in both shared and codex: {codex_inst}"
    );

    // Copy install writeback parity: copy target edit + library sync must yield `ok`, never stuck `stale`.
    let (st, proj_inst) = h
        .admin_json(
            Method::POST,
            &format!("/skills/{skill_id}/install"),
            Some(json!({ "targetKind": "project", "targetId": "proj-m", "mode": "copy" })),
        )
        .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(proj_inst["install"]["health"], "ok");
    let copied_md = proj_root.join(".agents/skills/shadow-demo/SKILL.md");
    let modified_md = fs::read_to_string(&copied_md).unwrap() + "\nUpdated from target\n";
    fs::write(&copied_md, &modified_md).unwrap();
    let stale_view = h.admin_get(&format!("/skills/{skill_id}")).await;
    let proj_row_stale = stale_view["skill"]["installs"]
        .as_array()
        .unwrap()
        .iter()
        .find(|i| i["targetId"] == "proj-m")
        .unwrap();
    assert_eq!(proj_row_stale["health"], "stale");
    let (st, _) = h
        .admin_json(
            Method::PUT,
            &format!("/skills/{skill_id}/files"),
            Some(json!({ "path": "SKILL.md", "content": modified_md, "createOnly": false })),
        )
        .await;
    assert_eq!(st, StatusCode::OK);
    let synced_view = h.admin_get(&format!("/skills/{skill_id}")).await;
    let proj_row_ok = synced_view["skill"]["installs"]
        .as_array()
        .unwrap()
        .iter()
        .find(|i| i["targetId"] == "proj-m")
        .unwrap();
    assert_eq!(
        proj_row_ok["health"], "ok",
        "matching Copy disk hash must report ok instead of permanently stuck stale"
    );

    // Custom client creation + install + delete cleans up disk targets cleanly.
    let custom_dir = tmp.path().join("custom-agent-skills");
    let (st, created_client) = h
        .admin_json(
            Method::PUT,
            "/skills/clients/override",
            Some(json!({
                "displayName": "Custom QA",
                "globalDir": path_posix(&custom_dir),
                "projectRelDir": ".customqa/skills",
                "readsShared": false
            })),
        )
        .await;
    assert_eq!(st, StatusCode::OK);
    let custom_id = created_client["id"].as_str().unwrap().to_string();
    let (st, _) = h
        .admin_json(
            Method::POST,
            &format!("/skills/{skill_id}/install"),
            Some(json!({ "targetKind": "client", "targetId": custom_id })),
        )
        .await;
    assert_eq!(st, StatusCode::OK);
    assert!(custom_dir.join("shadow-demo").exists());
    let (st, _) = h
        .admin_json(
            Method::DELETE,
            &format!("/skills/clients/{custom_id}"),
            None,
        )
        .await;
    assert_eq!(st, StatusCode::OK);
    assert!(
        !custom_dir.join("shadow-demo").exists(),
        "deleting custom client must remove its unshared disk installs"
    );
    let _ = home;

    h.shutdown().await;
}
