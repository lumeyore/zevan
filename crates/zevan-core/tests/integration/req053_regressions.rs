//! Regression integration tests for v0.3.0 (REQ-053) skills migration, atomic backup, and sync fixes.

use std::{fs, io::Write};

use base64::{Engine as _, engine::general_purpose::STANDARD as BASE64_STD};
use reqwest::{Method, StatusCode};
use serde_json::{Value, json};
use zevan_core::{AppConfig, GatewayEvent, GatewayStartOptions, GlobalManifest};
use zip::{CompressionMethod, ZipWriter, write::SimpleFileOptions};

use crate::harness::{TestGatewayHarness, path_posix, project_manifest};

async fn admin_json(
    h: &TestGatewayHarness,
    method: Method,
    path: &str,
    body: Option<Value>,
) -> (StatusCode, Value) {
    let mut req = h
        .http
        .request(method, format!("{}{path}", h.base_url))
        .bearer_auth(&h.admin_token);
    if let Some(b) = body {
        req = req.json(&b);
    }
    let resp = req.send().await.unwrap();
    let status = resp.status();
    let text = resp.text().await.unwrap();
    let val: Value = serde_json::from_str(&text).unwrap_or_else(|_| json!({ "raw": text }));
    (status, val)
}

fn build_zip_base64(entries: &[(&str, &[u8])]) -> String {
    let mut buf = Vec::new();
    {
        let mut writer = ZipWriter::new(std::io::Cursor::new(&mut buf));
        let opts = SimpleFileOptions::default().compression_method(CompressionMethod::Deflated);
        for (name, data) in entries {
            writer.start_file(*name, opts).unwrap();
            writer.write_all(data).unwrap();
        }
        writer.finish().unwrap();
    }
    BASE64_STD.encode(buf)
}

#[tokio::test]
async fn store_dir_change_migrates_library_preserves_links_and_rejects_nested() {
    let tmp = tempfile::tempdir().unwrap();
    let custom_store = tmp.path().join("custom-skills-store");
    let h = TestGatewayHarness::start_custom(
        tmp,
        AppConfig::generate_default(),
        GlobalManifest::default(),
        vec![],
        GatewayStartOptions {
            startup_probe: false,
            offline_recheck: false,
            ..GatewayStartOptions::default()
        },
    )
    .await;
    let home = h._temp_dir.path().join("isolated-home");
    fs::create_dir_all(&home).unwrap();
    h.gw.state.set_skills_home_dir(home.clone());

    let (st, created) = admin_json(
        &h,
        Method::POST,
        "/api/v1/skills/blank",
        Some(json!({
            "dirName": "migrate-demo",
            "displayName": "Migrate Demo",
            "description": "Preserved across storeDir change"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let skill_id = created["id"].as_str().unwrap().to_string();

    let (st, inst_res) = admin_json(
        &h,
        Method::POST,
        &format!("/api/v1/skills/{skill_id}/install"),
        Some(json!({ "targetKind": "shared", "targetId": "shared", "mode": "link" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(inst_res["ok"], true);

    let (_, settings_res) = admin_json(&h, Method::GET, "/api/v1/settings", None).await;
    let rev = settings_res["revision"].as_str().unwrap().to_string();
    let mut cfg_val = settings_res["config"].clone();

    // Reject nested child and containing parent directories before moving any files.
    let nested_dir = h.data_dir.join("skills/nested-child");
    cfg_val["skills"]["storeDir"] = json!(path_posix(&nested_dir));
    let (st, _) = admin_json(
        &h,
        Method::PUT,
        "/api/v1/settings",
        Some(json!({ "revision": rev, "config": cfg_val })),
    )
    .await;
    assert_eq!(st, StatusCode::BAD_REQUEST);
    assert_eq!(skill_id, "migrate-demo");
    assert!(
        h.data_dir
            .join("skills")
            .join(&skill_id)
            .join("SKILL.md")
            .is_file()
    );

    let mut parent_cfg = settings_res["config"].clone();
    parent_cfg["skills"]["storeDir"] = json!(path_posix(&h.data_dir));
    let (st, _) = admin_json(
        &h,
        Method::PUT,
        "/api/v1/settings",
        Some(json!({ "revision": rev, "config": parent_cfg })),
    )
    .await;
    assert_eq!(st, StatusCode::BAD_REQUEST);

    // Valid storeDir change migrates library folders, keeps links healthy, and emits SkillsChanged.
    let mut ev_rx = h.gw.state.subscribe_events();
    let mut valid_cfg = settings_res["config"].clone();
    valid_cfg["skills"]["storeDir"] = json!(path_posix(&custom_store));
    let (st, put_ok) = admin_json(
        &h,
        Method::PUT,
        "/api/v1/settings",
        Some(json!({ "revision": rev, "config": valid_cfg })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(put_ok["ok"], true);
    assert!(custom_store.join(&skill_id).join("SKILL.md").is_file());
    assert!(!h.data_dir.join("skills").join(&skill_id).exists());

    let mut saw_skills_changed = false;
    while let Ok(ev) = ev_rx.try_recv() {
        if matches!(ev, GatewayEvent::SkillsChanged { .. }) {
            saw_skills_changed = true;
        }
    }
    assert!(
        saw_skills_changed,
        "expected SkillsChanged on storeDir change"
    );

    let (st, detail) =
        admin_json(&h, Method::GET, &format!("/api/v1/skills/{skill_id}"), None).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(
        detail["skill"]["libraryDir"],
        path_posix(&custom_store.join(&skill_id))
    );
    assert_eq!(detail["skill"]["installs"][0]["health"], "ok");

    h.gw.shutdown().await;
}

#[tokio::test]
async fn backup_import_corrupt_skills_archive_leaves_config_and_runtime_untouched() {
    let tmp = tempfile::tempdir().unwrap();
    let proj_root = tmp.path().join("existing-repo");
    fs::create_dir_all(&proj_root).unwrap();

    let mut cfg = AppConfig::generate_default();
    cfg.language = zevan_core::UiLanguage::En;
    let h = TestGatewayHarness::start_custom(
        tmp,
        cfg,
        GlobalManifest::default(),
        vec![("existing", project_manifest("Existing", &proj_root))],
        GatewayStartOptions {
            startup_probe: false,
            offline_recheck: false,
            ..GatewayStartOptions::default()
        },
    )
    .await;

    let (st, skill_created) = admin_json(
        &h,
        Method::POST,
        "/api/v1/skills/blank",
        Some(json!({ "dirName": "keeper", "description": "Must remain untouched" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let keeper_id = skill_created["id"].as_str().unwrap().to_string();

    let (st, exported) = admin_json(
        &h,
        Method::GET,
        "/api/v1/backup/export?includeSkills=true",
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    let config_before = fs::read(h.data_dir.join("config.json")).unwrap();
    let global_before = fs::read(h.data_dir.join("global.json")).unwrap();
    let backups_before: Vec<_> = fs::read_dir(h.data_dir.join("backups"))
        .unwrap()
        .flatten()
        .map(|e| e.file_name())
        .collect();

    // Build a backup payload with config/project mutations plus a skills ZIP missing rec.id/SKILL.md.
    let mut bad_backup = exported;
    bad_backup["language"] = json!("ja");
    bad_backup["projects"]["injected-proj"] = json!({
        "schemaVersion": 2,
        "name": "Injected",
        "root": path_posix(&proj_root)
    });
    bad_backup["skills"]["archiveBase64"] = json!(build_zip_base64(&[(
        "unrelated/README.md",
        b"missing skill md"
    )]));

    let (st_prev, _) = admin_json(
        &h,
        Method::POST,
        "/api/v1/backup/preview",
        Some(json!({ "mode": "overwrite", "backup": bad_backup })),
    )
    .await;
    assert_eq!(st_prev, StatusCode::BAD_REQUEST);

    let (st_imp, _) = admin_json(
        &h,
        Method::POST,
        "/api/v1/backup/import",
        Some(json!({ "mode": "overwrite", "backup": bad_backup })),
    )
    .await;
    assert_eq!(st_imp, StatusCode::BAD_REQUEST);

    assert_eq!(
        fs::read(h.data_dir.join("config.json")).unwrap(),
        config_before
    );
    assert_eq!(
        fs::read(h.data_dir.join("global.json")).unwrap(),
        global_before
    );
    assert!(!h.data_dir.join("projects/injected-proj.json").exists());
    let backups_after: Vec<_> = fs::read_dir(h.data_dir.join("backups"))
        .unwrap()
        .flatten()
        .map(|e| e.file_name())
        .collect();
    assert_eq!(backups_before, backups_after);

    let snap_after = h.gw.state.current_snapshot();
    assert_eq!(snap_after.config.data.language, zevan_core::UiLanguage::En);
    assert!(!snap_after.projects.contains_key("injected-proj"));
    let (_, listed) = admin_json(&h, Method::GET, "/api/v1/skills", None).await;
    assert_eq!(listed["skills"].as_array().unwrap().len(), 1);
    assert_eq!(listed["skills"][0]["id"], keeper_id);

    h.gw.shutdown().await;
}

#[tokio::test]
async fn batch_install_conflict_carries_skill_id_and_project_lifecycle_syncs_skills() {
    let tmp = tempfile::tempdir().unwrap();
    let root_a = tmp.path().join("repo-a");
    let root_b = tmp.path().join("repo-b");
    fs::create_dir_all(root_a.join(".git/info")).unwrap();
    fs::create_dir_all(root_b.join(".git/info")).unwrap();

    let h = TestGatewayHarness::start_custom(
        tmp,
        AppConfig::generate_default(),
        GlobalManifest::default(),
        vec![("proj-sync", project_manifest("Proj Sync", &root_a))],
        GatewayStartOptions {
            startup_probe: false,
            offline_recheck: false,
            ..GatewayStartOptions::default()
        },
    )
    .await;
    let home = h._temp_dir.path().join("isolated-home");
    fs::create_dir_all(&home).unwrap();
    h.gw.state.set_skills_home_dir(home);

    let (_, s1) = admin_json(
        &h,
        Method::POST,
        "/api/v1/skills/blank",
        Some(json!({ "dirName": "shared-variant", "variantNote": "V1" })),
    )
    .await;
    let (_, s2) = admin_json(
        &h,
        Method::POST,
        "/api/v1/skills/blank",
        Some(json!({ "dirName": "shared-variant", "variantNote": "V2" })),
    )
    .await;
    let id1 = s1["id"].as_str().unwrap().to_string();
    let id2 = s2["id"].as_str().unwrap().to_string();

    let (st, batch_res) = admin_json(
        &h,
        Method::POST,
        "/api/v1/skills/batch-install-shared",
        Some(json!({ "skillIds": [id1, id2], "forceOverwrite": false })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(batch_res["installedSkillIds"], json!([id1]));
    assert_eq!(batch_res["conflicts"][0]["skillId"], id2);

    // Project root change cleans up old root installs and `.git/info/exclude` + emits SkillsChanged.
    let (st, _) = admin_json(
        &h,
        Method::POST,
        &format!("/api/v1/skills/{id1}/install"),
        Some(json!({ "targetKind": "project", "targetId": "proj-sync" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert!(root_a.join(".agents/skills/shared-variant").exists());

    let (_, proj_detail) = admin_json(&h, Method::GET, "/api/v1/projects/proj-sync", None).await;
    let mut ev_rx = h.gw.state.subscribe_events();
    let (st, _) = admin_json(
        &h,
        Method::PUT,
        "/api/v1/projects/proj-sync",
        Some(json!({
            "revision": proj_detail["revision"],
            "name": "Proj Sync",
            "root": path_posix(&root_b)
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert!(!root_a.join(".agents/skills/shared-variant").exists());
    let exclude_a = fs::read_to_string(root_a.join(".git/info/exclude")).unwrap_or_default();
    assert!(!exclude_a.contains(".agents/skills/shared-variant"));

    let mut saw_root_change_event = false;
    while let Ok(ev) = ev_rx.try_recv() {
        if matches!(ev, GatewayEvent::SkillsChanged { .. }) {
            saw_root_change_event = true;
        }
    }
    assert!(
        saw_root_change_event,
        "expected SkillsChanged on project root change"
    );

    // Re-install to new root_b, then delete project and verify cleanup + SkillsChanged.
    let (st, _) = admin_json(
        &h,
        Method::POST,
        &format!("/api/v1/skills/{id1}/install"),
        Some(json!({ "targetKind": "project", "targetId": "proj-sync" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert!(root_b.join(".agents/skills/shared-variant").exists());

    let (_, proj_detail_b) = admin_json(&h, Method::GET, "/api/v1/projects/proj-sync", None).await;
    let rev_b = proj_detail_b["revision"].as_str().unwrap();
    let (st, _) = admin_json(
        &h,
        Method::DELETE,
        &format!("/api/v1/projects/proj-sync?revision={rev_b}"),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert!(!root_b.join(".agents/skills/shared-variant").exists());
    let exclude_b = fs::read_to_string(root_b.join(".git/info/exclude")).unwrap_or_default();
    assert!(!exclude_b.contains(".agents/skills/shared-variant"));

    let mut saw_delete_event = false;
    while let Ok(ev) = ev_rx.try_recv() {
        if matches!(ev, GatewayEvent::SkillsChanged { .. }) {
            saw_delete_event = true;
        }
    }
    assert!(saw_delete_event, "expected SkillsChanged on project delete");

    let (_, detail_after_delete) =
        admin_json(&h, Method::GET, &format!("/api/v1/skills/{id1}"), None).await;
    let has_proj_install = detail_after_delete["skill"]["installs"]
        .as_array()
        .unwrap()
        .iter()
        .any(|i| i["targetKind"] == "project");
    assert!(!has_proj_install);

    h.gw.shutdown().await;
}
