//! Round-2 regression tests for sanitized symlink import/drift, single-skill archives, dangling symlinks, and adopt safety.

use std::{
    fs,
    io::{Cursor, Write},
    path::Path,
};

use base64::{Engine as _, engine::general_purpose::STANDARD as BASE64_STD};
use reqwest::{Method, StatusCode};
use serde_json::json;
use zevan_core::{AppConfig, GatewayStartOptions, GlobalManifest, ProjectManifest};
use zip::{ZipWriter, write::SimpleFileOptions};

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

fn make_dangling_dir_link(link: &Path, scratch_parent: &Path, tag: &str) {
    if let Some(parent) = link.parent() {
        fs::create_dir_all(parent).unwrap();
    }
    let missing_target = scratch_parent.join(format!("missing-target-{tag}"));
    fs::create_dir_all(&missing_target).unwrap();
    #[cfg(windows)]
    {
        let status = std::process::Command::new("cmd")
            .args(["/C", "mklink", "/J"])
            .arg(link)
            .arg(&missing_target)
            .status()
            .unwrap();
        assert!(status.success(), "mklink /J failed");
    }
    #[cfg(unix)]
    std::os::unix::fs::symlink(&missing_target, link).unwrap();
    fs::remove_dir(&missing_target).unwrap();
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

fn build_zip_base64(entries: &[(&str, &[u8])]) -> String {
    let mut buf = Cursor::new(Vec::new());
    {
        let mut zw = ZipWriter::new(&mut buf);
        let opts = SimpleFileOptions::default();
        for (name, data) in entries {
            zw.start_file(*name, opts).unwrap();
            zw.write_all(data).unwrap();
        }
        zw.finish().unwrap();
    }
    BASE64_STD.encode(buf.into_inner())
}

#[tokio::test]
async fn sanitized_symlink_import_drift_compare_writeback_and_archive_edge_cases() {
    let tmp = tempfile::tempdir().unwrap();
    let local_src = tmp.path().join("local-skill-with-bad-link");
    fs::create_dir_all(&local_src).unwrap();
    fs::write(
        local_src.join("SKILL.md"),
        "---\nname: local-link-test\ndescription: Local v1\n---\nHello\n",
    )
    .unwrap();
    make_dangling_dir_link(&local_src.join("bad-link"), tmp.path(), "src");

    let (h, home) = create_isolated_gateway(vec![]).await;

    // 1. Inspect & commit local skill containing a dangling symlink must succeed instead of 400.
    let (st, insp) = h
        .admin_json(
            Method::POST,
            "/skills/inspect/local",
            Some(json!({ "path": path_posix(&local_src) })),
        )
        .await;
    assert_eq!(st, StatusCode::OK, "sanitized local inspect failed: {insp}");
    let cand_warnings = insp["candidates"][0]["warnings"].as_array().unwrap();
    assert!(
        cand_warnings.iter().any(|w| w["code"] == "symlink_escape"),
        "expected symlink_escape warning: {cand_warnings:?}"
    );
    let (st, committed) = h
        .admin_json(
            Method::POST,
            "/skills/import/commit",
            Some(json!({
                "stagingId": insp["stagingId"],
                "selections": [{ "subpath": insp["candidates"][0]["subpath"] }]
            })),
        )
        .await;
    assert_eq!(st, StatusCode::OK);
    let skill_id = committed["skills"][0]["id"].as_str().unwrap().to_string();

    // 2. External unmanaged directory also has a dangling symlink: drift compare + TargetWinsWriteback must succeed.
    let ext_dir = home.join(".claude").join("skills").join("local-link-test");
    fs::create_dir_all(&ext_dir).unwrap();
    fs::write(
        ext_dir.join("SKILL.md"),
        "---\nname: local-link-test\ndescription: External Updated\n---\nUpdated body\n",
    )
    .unwrap();
    make_dangling_dir_link(&ext_dir.join("dangling-sub"), tmp.path(), "ext");

    let (st, diff_resp) = h
        .admin_json(
            Method::POST,
            "/skills/drift/compare",
            Some(json!({
                "targetPath": path_posix(&ext_dir),
                "librarySkillId": skill_id
            })),
        )
        .await;
    assert_eq!(
        st,
        StatusCode::OK,
        "sanitized drift compare failed: {diff_resp}"
    );
    assert!(!diff_resp["diffs"].as_array().unwrap().is_empty());

    let (st, resolved_resp) = h
        .admin_json(
            Method::POST,
            "/skills/drift/resolve",
            Some(json!({
                "targetPath": path_posix(&ext_dir),
                "librarySkillId": skill_id,
                "resolution": "target_wins_writeback"
            })),
        )
        .await;
    assert_eq!(
        st,
        StatusCode::OK,
        "sanitized writeback failed: {resolved_resp}"
    );
    assert_eq!(resolved_resp["skill"]["description"], "External Updated");

    // 3. Single-skill archive wrapper must preserve dir_name, and Chinese name at root falls back to stem.
    let single_zip = build_zip_base64(&[(
        "my-cool-skill/SKILL.md",
        "---\nname: \"代码审查助手\"\n---\nSingle\n".as_bytes(),
    )]);
    let (st, single_insp) = h
        .admin_json(
            Method::POST,
            "/skills/inspect/archive",
            Some(json!({ "fileName": "upload.skill", "contentBase64": single_zip })),
        )
        .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(single_insp["candidates"][0]["dirName"], "my-cool-skill");

    let root_cjk_zip = build_zip_base64(&[(
        "SKILL.md",
        "---\nname: \"代码审查助手\"\n---\nRoot CJK\n".as_bytes(),
    )]);
    let (st, root_insp) = h
        .admin_json(
            Method::POST,
            "/skills/inspect/archive",
            Some(json!({ "fileName": "code-reviewer.zip", "contentBase64": root_cjk_zip })),
        )
        .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(root_insp["candidates"][0]["dirName"], "code-reviewer");

    h.shutdown().await;
}

#[tokio::test]
async fn scanner_exposes_dangling_symlinks_matches_zed_and_blocks_junctioned_project_delete() {
    let tmp = tempfile::tempdir().unwrap();
    let proj_root = tmp.path().join("proj-redirect");
    fs::create_dir_all(&proj_root).unwrap();
    let (h, home) = create_isolated_gateway(vec![(
        "proj-redir",
        ProjectManifest {
            name: "Redirected Project".into(),
            root: path_posix(&proj_root),
            ..Default::default()
        },
    )])
    .await;

    let shared_dir = home.join(".agents").join("skills");
    fs::create_dir_all(&shared_dir).unwrap();
    make_dir_link(&proj_root.join(".agents").join("skills"), &shared_dir);

    // Seed an unmanaged skill inside ~/.agents/skills + a dangling symlink inside ~/.claude/skills.
    let shared_unmanaged = shared_dir.join("native-or-shared");
    fs::create_dir_all(&shared_unmanaged).unwrap();
    fs::write(
        shared_unmanaged.join("SKILL.md"),
        "---\nname: native-or-shared\ndescription: Native\n---\nHello\n",
    )
    .unwrap();
    let dangling_entry = home.join(".claude").join("skills").join("broken-link");
    make_dangling_dir_link(&dangling_entry, tmp.path(), "scan");

    let installed = h.admin_get("/skills/installed").await;
    let claude_view = installed["clients"]
        .as_array()
        .unwrap()
        .iter()
        .find(|c| c["targetId"] == "claude-code")
        .unwrap();
    let broken_scanned = claude_view["entries"]
        .as_array()
        .unwrap()
        .iter()
        .find(|e| e["dirName"] == "broken-link")
        .unwrap();
    assert_eq!(broken_scanned["isDanglingLink"], true);
    assert!(broken_scanned["linkTarget"].as_str().is_some());

    // Even when `<proj>/.agents/skills` junctions to `~/.agents/skills`, targeting the project path MUST be blocked.
    let via_proj_path = path_posix(&proj_root.join(".agents/skills/native-or-shared"));
    let (st, _) = h
        .admin_json(
            Method::POST,
            "/skills/unmanaged/remove",
            Some(json!({ "dir": via_proj_path })),
        )
        .await;
    assert_eq!(
        st,
        StatusCode::BAD_REQUEST,
        "2-pass find_owning_scan_root must identify project path even through junction to shared"
    );
    assert!(shared_unmanaged.exists());

    // A managed `shared` install must also be recognized as managed in Zed's view (not unmanaged).
    let (st, blank) = h
        .admin_json(
            Method::POST,
            "/skills/blank",
            Some(json!({
                "dirName": "shared-managed-demo",
                "displayName": "Shared Managed",
                "description": "Shared",
                "tags": []
            })),
        )
        .await;
    assert_eq!(st, StatusCode::OK);
    let sid = blank["id"].as_str().unwrap();
    let (st, _) = h
        .admin_json(
            Method::POST,
            &format!("/skills/{sid}/install"),
            Some(json!({ "targetKind": "shared", "targetId": "shared", "mode": "copy" })),
        )
        .await;
    assert_eq!(st, StatusCode::OK);

    let after = h.admin_get("/skills/installed").await;
    let zed_view = after["clients"]
        .as_array()
        .unwrap()
        .iter()
        .find(|c| c["targetId"] == "zed")
        .unwrap();
    let zed_entry = zed_view["entries"]
        .as_array()
        .unwrap()
        .iter()
        .find(|e| e["dirName"] == "shared-managed-demo")
        .unwrap();
    assert_eq!(
        zed_entry["isManaged"], true,
        "Zed sharing ~/.agents/skills must recognize shared managed install"
    );

    h.shutdown().await;
}
