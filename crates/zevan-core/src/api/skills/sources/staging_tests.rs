use std::fs;

use axum::{
    body::{Body, to_bytes},
    http::{Request, StatusCode},
};
use serde_json::Value;
use tower::ServiceExt;

use super::*;
use crate::{api::admin_api_routes, config::DataPaths};

#[tokio::test]
async fn cancel_staged_import_removes_dir_immediately_and_is_idempotent() {
    let temp = tempfile::tempdir().unwrap();
    let paths = DataPaths::from_root(temp.path().join("data"));
    let state = GatewayState::initialize_with_executable(paths, None).unwrap();
    state.set_skills_home_dir(temp.path().join("home"));

    let source = temp.path().join("demo");
    fs::create_dir(&source).unwrap();
    fs::write(source.join("SKILL.md"), "---\nname: demo\n---\nBody\n").unwrap();
    let ctx = build_skill_ctx(&state);
    let staged = inspect_local_skills_dir(
        &state.skill_staging,
        &ctx.staging_dir,
        source.to_str().unwrap(),
    )
    .unwrap();
    assert!(staged.staging_root.is_dir());

    let app = admin_api_routes().with_state(state.clone());
    let uri = format!("/skills/import/staging/{}", staged.staging_id);

    let first = app
        .clone()
        .oneshot(Request::delete(&uri).body(Body::empty()).unwrap())
        .await
        .unwrap();
    assert_eq!(first.status(), StatusCode::OK);
    let first_json: Value =
        serde_json::from_slice(&to_bytes(first.into_body(), 4096).await.unwrap()).unwrap();
    assert_eq!(first_json["removed"], true);
    assert!(!staged.staging_root.exists());
    assert!(state.skill_staging.get(&staged.staging_id).is_err());

    let second = app
        .oneshot(Request::delete(&uri).body(Body::empty()).unwrap())
        .await
        .unwrap();
    assert_eq!(second.status(), StatusCode::OK);
    let second_json: Value =
        serde_json::from_slice(&to_bytes(second.into_body(), 4096).await.unwrap()).unwrap();
    assert_eq!(second_json["removed"], false);
}

#[tokio::test]
async fn cancel_staged_import_rejects_invalid_staging_ids() {
    let temp = tempfile::tempdir().unwrap();
    let paths = DataPaths::from_root(temp.path().join("data"));
    let state = GatewayState::initialize_with_executable(paths, None).unwrap();
    let app = admin_api_routes().with_state(state);

    for invalid_id in [
        "not-stg-123",
        "stg-",
        "stg-..",
        "stg-a..b",
        "stg-foo%2Fbar",
        "stg-foo%5Cbar",
        "stg-bad:colon",
    ] {
        let resp = app
            .clone()
            .oneshot(
                Request::delete(format!("/skills/import/staging/{invalid_id}"))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(
            resp.status(),
            StatusCode::BAD_REQUEST,
            "expected 400 for staging_id `{invalid_id}`"
        );
    }
}

#[tokio::test]
async fn gateway_initialize_sweeps_orphaned_stg_dirs_only() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().join("data");
    let staging_dir = root.join("tmp").join("skill-staging");
    let orphan = staging_dir.join("stg-22222222-2222-4222-8222-222222222222");
    let keep_dir = staging_dir.join("manual-dir");
    let keep_file = staging_dir.join("stg-marker.txt");
    fs::create_dir_all(&orphan).unwrap();
    fs::write(orphan.join("SKILL.md"), "---\nname: old\n---\n").unwrap();
    fs::create_dir_all(&keep_dir).unwrap();
    fs::write(&keep_file, "keep").unwrap();

    let _state = GatewayState::initialize(DataPaths::from_root(root)).unwrap();

    assert!(!orphan.exists());
    assert!(keep_dir.exists());
    assert!(keep_file.exists());
}

#[tokio::test]
async fn staged_preview_lists_and_reads_files_with_containment_and_size_caps() {
    let temp = tempfile::tempdir().unwrap();
    let paths = DataPaths::from_root(temp.path().join("data"));
    let state = GatewayState::initialize_with_executable(paths, None).unwrap();
    state.set_skills_home_dir(temp.path().join("home"));

    let source = temp.path().join("preview-skill");
    fs::create_dir_all(source.join("refs")).unwrap();
    fs::write(
        source.join("SKILL.md"),
        "---\nname: Preview Skill\ndescription: Inspect me\n---\n# Hello\n",
    )
    .unwrap();
    fs::write(source.join("refs/guide.txt"), "guide body").unwrap();
    // Oversized (> 1 MiB) text file
    let huge = vec![b'A'; 1024 * 1024 + 32];
    fs::write(source.join("refs/huge.txt"), &huge).unwrap();

    let ctx = build_skill_ctx(&state);
    let staged = inspect_local_skills_dir(
        &state.skill_staging,
        &ctx.staging_dir,
        source.to_str().unwrap(),
    )
    .unwrap();

    // Plant an escaping symlink directly inside the staged dir to verify read containment
    let outside = temp.path().join("secret.txt");
    fs::write(&outside, "top-secret").unwrap();
    let staged_candidate_dir = &staged.candidates[0].source_dir;
    #[cfg(unix)]
    let _ = std::os::unix::fs::symlink(&outside, staged_candidate_dir.join("escape.txt"));
    #[cfg(windows)]
    let _ = std::os::windows::fs::symlink_file(&outside, staged_candidate_dir.join("escape.txt"));

    let app = admin_api_routes().with_state(state.clone());

    // 1. List files via staging_id
    let list_resp = app
        .clone()
        .oneshot(
            Request::get(format!(
                "/skills/import/staging/{}/files",
                staged.staging_id
            ))
            .body(Body::empty())
            .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(list_resp.status(), StatusCode::OK);
    let list_json: Value =
        serde_json::from_slice(&to_bytes(list_resp.into_body(), 65536).await.unwrap()).unwrap();
    assert_eq!(list_json["stagingId"], staged.staging_id);
    let rel_paths: Vec<&str> = list_json["files"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|v| v["relPath"].as_str())
        .collect();
    assert!(rel_paths.contains(&"SKILL.md"));
    assert!(rel_paths.contains(&"refs/guide.txt"));
    assert!(rel_paths.contains(&"refs/huge.txt"));
    assert!(!rel_paths.contains(&"escape.txt"));

    // 2. Read SKILL.md
    let read_resp = app
        .clone()
        .oneshot(
            Request::get(format!(
                "/skills/import/staging/{}/read?path=SKILL.md",
                staged.staging_id
            ))
            .body(Body::empty())
            .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(read_resp.status(), StatusCode::OK);
    let read_json: Value =
        serde_json::from_slice(&to_bytes(read_resp.into_body(), 65536).await.unwrap()).unwrap();
    assert_eq!(read_json["relPath"], "SKILL.md");
    assert_eq!(read_json["isTooLarge"], false);
    assert!(read_json["text"].as_str().unwrap().contains("# Hello"));

    // 3. Oversized (> 1 MiB) file sets isTooLarge and omits text
    let huge_resp = app
        .clone()
        .oneshot(
            Request::get(format!(
                "/skills/import/staging/{}/read?path=refs%2Fhuge.txt",
                staged.staging_id
            ))
            .body(Body::empty())
            .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(huge_resp.status(), StatusCode::OK);
    let huge_json: Value =
        serde_json::from_slice(&to_bytes(huge_resp.into_body(), 65536).await.unwrap()).unwrap();
    assert_eq!(huge_json["isTooLarge"], true);
    assert!(huge_json["text"].is_null());

    // 4. Reject traversal, absolute paths, and invalid staging IDs
    for bad_uri in [
        format!(
            "/skills/import/staging/{}/read?path=..%2Fsecret.txt",
            staged.staging_id
        ),
        format!(
            "/skills/import/staging/{}/read?path=%2Fetc%2Fpasswd",
            staged.staging_id
        ),
        "/skills/import/staging/bad-id/files".to_string(),
        "/skills/import/staging/bad-id/read?path=SKILL.md".to_string(),
    ] {
        let resp = app
            .clone()
            .oneshot(Request::get(&bad_uri).body(Body::empty()).unwrap())
            .await
            .unwrap();
        assert_eq!(
            resp.status(),
            StatusCode::BAD_REQUEST,
            "expected 400 for {bad_uri}"
        );
    }

    // 5. Escaping symlink is blocked if OS permitted creating it
    if staged_candidate_dir
        .join("escape.txt")
        .symlink_metadata()
        .is_ok()
    {
        let esc_resp = app
            .clone()
            .oneshot(
                Request::get(format!(
                    "/skills/import/staging/{}/read?path=escape.txt",
                    staged.staging_id
                ))
                .body(Body::empty())
                .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(esc_resp.status(), StatusCode::BAD_REQUEST);
    }

    // 6. Unknown subpath and missing staging ID return 404
    let missing_sub = app
        .clone()
        .oneshot(
            Request::get(format!(
                "/skills/import/staging/{}/files?subpath=nonexistent",
                staged.staging_id
            ))
            .body(Body::empty())
            .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(missing_sub.status(), StatusCode::NOT_FOUND);

    let missing_sid = app
        .oneshot(
            Request::get("/skills/import/staging/stg-99999999-9999-4999-8999-999999999999/files")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(missing_sid.status(), StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn staged_preview_handles_binary_utf8_boundary_subpath_missing_and_cancel() {
    let temp = tempfile::tempdir().unwrap();
    let paths = DataPaths::from_root(temp.path().join("data"));
    let state = GatewayState::initialize_with_executable(paths, None).unwrap();
    state.set_skills_home_dir(temp.path().join("home"));

    let source = temp.path().join("multi-skill-pack");
    let alpha = source.join("alpha");
    let beta = source.join("beta");
    fs::create_dir_all(alpha.join("refs")).unwrap();
    fs::create_dir_all(beta.join("docs")).unwrap();
    fs::write(alpha.join("SKILL.md"), "---\nname: Alpha\n---\nAlpha\n").unwrap();
    fs::write(alpha.join("refs/raw-nul.bin"), b"PNG\x00\x01\x02").unwrap();
    fs::write(alpha.join("refs/bad-utf8.bin"), [0xff, 0xfe, 0xfd]).unwrap();

    // > 1 MiB valid UTF-8 text where byte 8191 cuts inside a 3-byte Chinese character
    let mut huge_utf8 = vec![b'a'; 8191];
    huge_utf8.extend_from_slice("中文边界测试".repeat(60_000).as_bytes());
    assert!(huge_utf8.len() > 1024 * 1024);
    assert!(std::str::from_utf8(&huge_utf8).is_ok());
    assert!(std::str::from_utf8(&huge_utf8[..8192]).is_err());
    fs::write(alpha.join("refs/huge-utf8.txt"), &huge_utf8).unwrap();

    // > 1 MiB binary file with NUL byte inside prefix
    let mut huge_bin = vec![b'B'; 1024 * 1024 + 64];
    huge_bin[128] = 0;
    fs::write(alpha.join("refs/huge.bin"), &huge_bin).unwrap();

    fs::write(beta.join("SKILL.md"), "---\nname: Beta\n---\nBeta\n").unwrap();
    fs::write(beta.join("docs/beta.txt"), "beta-content").unwrap();

    let ctx = build_skill_ctx(&state);
    let staged = inspect_local_skills_dir(
        &state.skill_staging,
        &ctx.staging_dir,
        source.to_str().unwrap(),
    )
    .unwrap();
    assert_eq!(staged.candidates.len(), 2);

    let app = admin_api_routes().with_state(state.clone());

    // 1. Oversized UTF-8 text split mid-character at 8192 bytes is NOT misclassified as binary
    let huge_utf8_resp = app
        .clone()
        .oneshot(
            Request::get(format!(
                "/skills/import/staging/{}/read?subpath=alpha&path=refs%2Fhuge-utf8.txt",
                staged.staging_id
            ))
            .body(Body::empty())
            .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(huge_utf8_resp.status(), StatusCode::OK);
    let huge_utf8_json: Value =
        serde_json::from_slice(&to_bytes(huge_utf8_resp.into_body(), 65536).await.unwrap())
            .unwrap();
    assert_eq!(huge_utf8_json["isTooLarge"], true);
    assert_eq!(huge_utf8_json["isBinary"], false);
    assert!(huge_utf8_json["text"].is_null());

    // 2. Oversized binary file flags both isTooLarge and isBinary
    let huge_bin_resp = app
        .clone()
        .oneshot(
            Request::get(format!(
                "/skills/import/staging/{}/read?subpath=alpha&path=refs%2Fhuge.bin",
                staged.staging_id
            ))
            .body(Body::empty())
            .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(huge_bin_resp.status(), StatusCode::OK);
    let huge_bin_json: Value =
        serde_json::from_slice(&to_bytes(huge_bin_resp.into_body(), 65536).await.unwrap()).unwrap();
    assert_eq!(huge_bin_json["isTooLarge"], true);
    assert_eq!(huge_bin_json["isBinary"], true);
    assert!(huge_bin_json["text"].is_null());

    // 3. Small NUL binary and non-UTF-8 files report isBinary: true, isTooLarge: false, text: null
    for rel in ["refs%2Fraw-nul.bin", "refs%2Fbad-utf8.bin"] {
        let resp = app
            .clone()
            .oneshot(
                Request::get(format!(
                    "/skills/import/staging/{}/read?subpath=alpha&path={rel}",
                    staged.staging_id
                ))
                .body(Body::empty())
                .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::OK);
        let json: Value =
            serde_json::from_slice(&to_bytes(resp.into_body(), 65536).await.unwrap()).unwrap();
        assert_eq!(json["isBinary"], true, "expected binary for {rel}");
        assert_eq!(
            json["isTooLarge"], false,
            "expected not too large for {rel}"
        );
        assert!(json["text"].is_null(), "expected null text for {rel}");
    }

    // 4. Multi-candidate subpath switching selects the non-first candidate (`beta`)
    let beta_files = app
        .clone()
        .oneshot(
            Request::get(format!(
                "/skills/import/staging/{}/files?subpath=beta",
                staged.staging_id
            ))
            .body(Body::empty())
            .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(beta_files.status(), StatusCode::OK);
    let beta_files_json: Value =
        serde_json::from_slice(&to_bytes(beta_files.into_body(), 65536).await.unwrap()).unwrap();
    assert_eq!(beta_files_json["subpath"], "beta");
    let beta_paths: Vec<&str> = beta_files_json["files"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|v| v["relPath"].as_str())
        .collect();
    assert!(beta_paths.contains(&"docs/beta.txt"));
    assert!(!beta_paths.contains(&"refs/raw-nul.bin"));

    let beta_read = app
        .clone()
        .oneshot(
            Request::get(format!(
                "/skills/import/staging/{}/read?subpath=beta&path=docs%2Fbeta.txt",
                staged.staging_id
            ))
            .body(Body::empty())
            .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(beta_read.status(), StatusCode::OK);
    let beta_read_json: Value =
        serde_json::from_slice(&to_bytes(beta_read.into_body(), 65536).await.unwrap()).unwrap();
    assert_eq!(beta_read_json["text"], "beta-content");

    // 5. Missing file and directory path return 404
    for missing_path in ["refs%2Fmissing.txt", "refs"] {
        let resp = app
            .clone()
            .oneshot(
                Request::get(format!(
                    "/skills/import/staging/{}/read?subpath=alpha&path={missing_path}",
                    staged.staging_id
                ))
                .body(Body::empty())
                .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(
            resp.status(),
            StatusCode::NOT_FOUND,
            "expected 404 for {missing_path}"
        );
    }

    // 6. Canceling staging makes subsequent /files and /read return 404
    let cancel_resp = app
        .clone()
        .oneshot(
            Request::delete(format!("/skills/import/staging/{}", staged.staging_id))
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(cancel_resp.status(), StatusCode::OK);

    for after_cancel_uri in [
        format!("/skills/import/staging/{}/files", staged.staging_id),
        format!(
            "/skills/import/staging/{}/read?path=SKILL.md",
            staged.staging_id
        ),
    ] {
        let resp = app
            .clone()
            .oneshot(Request::get(&after_cancel_uri).body(Body::empty()).unwrap())
            .await
            .unwrap();
        assert_eq!(
            resp.status(),
            StatusCode::NOT_FOUND,
            "expected 404 after cancel for {after_cancel_uri}"
        );
    }
}
