use std::{fs, future::Future, task::Poll, time::Duration};

use axum::{
    Router,
    body::{Body, Bytes, to_bytes},
    http::{Method, Request, StatusCode},
    response::Response,
};
use serde_json::Value;
use tower::ServiceExt;

use crate::{
    api::{admin_api_routes, dto::GatewayEvent},
    config::DataPaths,
    skills::{versions::gc_orphan_skill_blobs_with_grace, workbench::create_blank_library_skill},
    state::GatewayState,
};

async fn request(app: &Router, method: Method, uri: &str, body: Bytes) -> Response {
    app.clone()
        .oneshot(
            Request::builder()
                .method(method)
                .uri(uri)
                .header("content-type", "application/json")
                .body(Body::from(body))
                .unwrap(),
        )
        .await
        .unwrap()
}

#[tokio::test]
async fn skill_backup_export_round_trips_at_http_body_limit() {
    const BODY_LIMIT: usize = 64 * 1024 * 1024;
    const PREFIX: &[u8] = br#"{"mode":"overwrite","backup":"#;
    const SUFFIX: &[u8] = b"}";
    const EXPORT: &str = "/backup/export?includeSkills=true";
    let tmp = tempfile::tempdir().unwrap();
    let paths = DataPaths::from_root(tmp.path().to_path_buf());
    let state = GatewayState::initialize_with_executable(paths.clone(), None).unwrap();
    let root = paths.effective_skills_dir(&state.current_snapshot().config.data.skills);
    let skill = create_blank_library_skill(&state.store, &root, "budget-demo", None, None, "", &[])
        .unwrap();
    assert_eq!(skill.id, "budget-demo");
    let asset = root.join(&skill.id).join("asset.bin");
    fs::write(&asset, b"\x00budget\xff").unwrap();
    let app = admin_api_routes().with_state(state);

    // Configure maxUploadMb=64 to validate the dynamic 64 MiB HTTP export/preview/import ceiling
    let cfg_resp = request(
        &app,
        Method::PUT,
        "/backup/remote/config",
        Bytes::from_static(
            br#"{"enabled":false,"provider":"webdav","keepCount":10,"maxUploadMb":64}"#,
        ),
    )
    .await;
    assert_eq!(cfg_resp.status(), StatusCode::OK);

    let baseline = request(&app, Method::GET, EXPORT, Bytes::new()).await;
    assert_eq!(baseline.status(), StatusCode::OK);
    let baseline = to_bytes(baseline.into_body(), BODY_LIMIT).await.unwrap();
    let baseline_json: Value = serde_json::from_slice(&baseline).unwrap();
    let previous_size = baseline_json["skills"]["skills"][0]["description"]
        .as_str()
        .unwrap()
        .len();
    let fitting_size = BODY_LIMIT - PREFIX.len() - SUFFIX.len() - baseline.len() + previous_size;
    let db = rusqlite::Connection::open(&paths.db_file).unwrap();
    let update_description = |size| {
        db.execute(
            "UPDATE skills SET description = ?1 WHERE id = ?2",
            rusqlite::params!["a".repeat(size), &skill.id],
        )
        .unwrap();
    };
    update_description(fitting_size + 1);
    let rejected = request(&app, Method::GET, EXPORT, Bytes::new()).await;
    assert_eq!(rejected.status(), StatusCode::BAD_REQUEST);
    let rejected = to_bytes(rejected.into_body(), 4096).await.unwrap();
    let rejected: Value = serde_json::from_slice(&rejected).unwrap();
    assert!(
        rejected["error"]
            .as_str()
            .unwrap()
            .contains("HTTP import request size")
    );

    update_description(fitting_size);
    drop(db);
    let accepted = request(&app, Method::GET, EXPORT, Bytes::new()).await;
    assert_eq!(accepted.status(), StatusCode::OK);
    let accepted = to_bytes(accepted.into_body(), BODY_LIMIT).await.unwrap();
    let mut body = Vec::with_capacity(BODY_LIMIT + 1);
    body.extend_from_slice(PREFIX);
    body.extend_from_slice(&accepted);
    body.extend_from_slice(SUFFIX);
    assert_eq!(body.len(), BODY_LIMIT);
    drop(accepted);
    body.push(b' ');
    let body = Bytes::from(body);
    let preview = request(&app, Method::POST, "/backup/preview", body.clone()).await;
    assert_eq!(preview.status(), StatusCode::PAYLOAD_TOO_LARGE);
    let preview_err: Value =
        serde_json::from_slice(&to_bytes(preview.into_body(), 4096).await.unwrap()).unwrap();
    assert!(preview_err["error"].as_str().unwrap().contains("64 MiB"));
    let import = request(&app, Method::POST, "/backup/import", body.clone()).await;
    assert_eq!(import.status(), StatusCode::PAYLOAD_TOO_LARGE);
    let import_err: Value =
        serde_json::from_slice(&to_bytes(import.into_body(), 4096).await.unwrap()).unwrap();
    assert!(import_err["error"].as_str().unwrap().contains("64 MiB"));

    let body = body.slice(..BODY_LIMIT);
    fs::remove_file(&asset).unwrap();
    for route in ["/backup/preview", "/backup/import"] {
        let response = request(&app, Method::POST, route, body.clone()).await;
        let status = response.status();
        let bytes = to_bytes(response.into_body(), 4096).await.unwrap();
        let result: Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(status, StatusCode::OK, "{route}: {result}");
        assert_eq!(result["skills"]["overwritten"].as_array().unwrap().len(), 1);
    }
    assert_eq!(fs::read(asset).unwrap(), b"\x00budget\xff");
}

#[tokio::test]
async fn disconnected_import_holds_the_gc_lock_through_commit_and_event() {
    let tmp = tempfile::tempdir().unwrap();
    let paths = DataPaths::from_root(tmp.path().to_path_buf());
    let state = GatewayState::initialize_with_executable(paths.clone(), None).unwrap();
    let root = paths.effective_skills_dir(&state.current_snapshot().config.data.skills);
    let skill =
        create_blank_library_skill(&state.store, &root, "demo", None, None, "", &[]).unwrap();
    assert_eq!(skill.id, "demo");
    let asset = root.join(&skill.id).join("asset.bin");
    let incoming = b"\x00incoming\xff";
    fs::write(&asset, incoming).unwrap();
    let app = admin_api_routes().with_state(state.clone());
    let exported = request(
        &app,
        Method::GET,
        "/backup/export?includeSkills=true",
        Bytes::new(),
    )
    .await;
    assert_eq!(exported.status(), StatusCode::OK);
    let exported = to_bytes(exported.into_body(), 8192).await.unwrap();
    let exported = std::str::from_utf8(&exported).unwrap();
    let payload = format!(r#"{{"mode":"overwrite","backup":{exported}}}"#);
    fs::write(&asset, b"\x00prior\xff").unwrap();

    let db = rusqlite::Connection::open(&paths.db_file).unwrap();
    db.execute_batch("BEGIN IMMEDIATE").unwrap();
    let mut events = state.subscribe_events();
    let response =
        tokio::spawn(
            async move { request(&app, Method::POST, "/backup/import", payload.into()).await },
        );
    tokio::time::timeout(Duration::from_secs(5), async {
        let mut poll = tokio::time::interval(Duration::from_millis(2));
        poll.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        while !fs::read(&asset).is_ok_and(|bytes| bytes == incoming) {
            assert!(
                !response.is_finished(),
                "import completed before exchanging the live folder"
            );
            poll.tick().await;
        }
    })
    .await
    .unwrap();
    response.abort();
    assert!(response.await.unwrap_err().is_cancelled());
    assert!(events.try_recv().is_err());
    let mut gc_lock = std::pin::pin!(state.write_skill_storage());
    assert!(std::future::poll_fn(|cx| Poll::Ready(gc_lock.as_mut().poll(cx).is_pending())).await);
    db.execute_batch("COMMIT").unwrap();

    let _exclusive = tokio::time::timeout(Duration::from_secs(5), gc_lock)
        .await
        .unwrap();
    assert!(matches!(
        events.try_recv().unwrap(),
        GatewayEvent::SkillsChanged { .. }
    ));
    assert!(events.try_recv().is_err());
    assert_eq!(state.store.list_skill_versions(&skill.id).unwrap().len(), 3);
    gc_orphan_skill_blobs_with_grace(&state.store, &root, Duration::ZERO).unwrap();
    assert_eq!(fs::read(asset).unwrap(), incoming);
}

#[tokio::test]
async fn local_backup_export_honors_skip_skill_over_mb() {
    let tmp = tempfile::tempdir().unwrap();
    let paths = DataPaths::from_root(tmp.path().to_path_buf());
    let state = GatewayState::initialize_with_executable(paths.clone(), None).unwrap();
    let root = paths.effective_skills_dir(&state.current_snapshot().config.data.skills);

    let small = create_blank_library_skill(&state.store, &root, "small-local", None, None, "", &[])
        .unwrap();
    let big =
        create_blank_library_skill(&state.store, &root, "big-local", None, None, "", &[]).unwrap();
    let big_file = fs::File::create(root.join(&big.id).join("large.bin")).unwrap();
    big_file.set_len(2 * 1024 * 1024).unwrap();

    let app = admin_api_routes().with_state(state);
    let cfg_resp = request(
        &app,
        Method::PUT,
        "/backup/remote/config",
        Bytes::from_static(
            br#"{"enabled":false,"provider":"webdav","keepCount":10,"maxUploadMb":128,"skipSkillOverMb":1}"#,
        ),
    )
    .await;
    assert_eq!(cfg_resp.status(), StatusCode::OK);

    let exported = request(
        &app,
        Method::GET,
        "/backup/export?includeSkills=true",
        Bytes::new(),
    )
    .await;
    assert_eq!(exported.status(), StatusCode::OK);
    assert_eq!(
        exported
            .headers()
            .get("x-zevan-skipped-skills-count")
            .and_then(|v| v.to_str().ok()),
        Some("1")
    );
    let body = to_bytes(exported.into_body(), 1024 * 1024).await.unwrap();
    let parsed: Value = serde_json::from_slice(&body).unwrap();
    let exported_skills = parsed["skills"]["skills"].as_array().unwrap();
    assert_eq!(exported_skills.len(), 1);
    assert_eq!(exported_skills[0]["id"], small.id);
}
