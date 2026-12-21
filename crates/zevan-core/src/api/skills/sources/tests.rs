use std::{fs, process::Command, time::Duration};

use axum::{
    body::{Body, to_bytes},
    http::{Request, StatusCode},
};
use serde_json::Value;
use tower::ServiceExt;

use super::*;
use crate::{
    api::admin_api_routes,
    config::DataPaths,
    skills::workbench::{AdmitLibrarySkillSpec, admit_dir_into_library},
};

#[tokio::test]
async fn import_reports_the_committed_skill_and_event_when_detail_lookup_fails() {
    let temp = tempfile::tempdir().unwrap();
    let paths = DataPaths::from_root(temp.path().join("data"));
    let state = GatewayState::initialize_with_executable(paths.clone(), None).unwrap();
    state.set_skills_home_dir(temp.path().join("home"));
    let source = temp.path().join("demo");
    fs::create_dir(&source).unwrap();
    fs::write(source.join("SKILL.md"), "---\nname: demo\n---\nDraft\n").unwrap();
    let ctx = build_skill_ctx(&state);
    let staged = inspect_local_skills_dir(
        &state.skill_staging,
        &ctx.staging_dir,
        source.to_str().unwrap(),
    )
    .unwrap();
    rusqlite::Connection::open(&paths.db_file)
        .unwrap()
        .execute_batch("DROP TABLE skill_client_overrides;")
        .unwrap();
    assert!(resolve_skill_targets(&state.store, &ctx.home_dir).is_err());

    let mut events = state.subscribe_events();
    let payload = format!(
        r#"{{"stagingId":{},"selections":[{{"subpath":{},"extraTags":["fixture"]}}]}}"#,
        serde_json::to_string(&staged.staging_id).unwrap(),
        serde_json::to_string(&staged.candidates[0].subpath).unwrap(),
    );
    let response = admin_api_routes()
        .with_state(state.clone())
        .oneshot(
            Request::post("/skills/import/commit")
                .header("content-type", "application/json")
                .body(Body::from(payload))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    let body: Value =
        serde_json::from_slice(&to_bytes(response.into_body(), 8192).await.unwrap()).unwrap();
    let skills = state.store.list_skills().unwrap();
    assert_eq!(skills.len(), 1);
    assert_eq!(body["skills"][0]["id"], skills[0].id);
    assert_eq!(body["skills"][0]["contentHash"], skills[0].content_hash);
    assert_eq!(body["skills"][0]["tags"][0]["name"], "fixture");
    assert!(matches!(
        events.try_recv().unwrap(),
        dto::GatewayEvent::SkillsChanged { .. }
    ));
}

#[tokio::test]
async fn cancelling_pull_after_fetch_keeps_its_pending_commit_and_publishes_once() {
    let temp = tempfile::tempdir().unwrap();
    let paths = DataPaths::from_root(temp.path().join("data"));
    let state = GatewayState::initialize_with_executable(paths.clone(), None).unwrap();
    state.set_skills_home_dir(temp.path().join("home"));
    let source = temp.path().join("demo");
    fs::create_dir(&source).unwrap();
    let git = |args: &[&str]| {
        let result = Command::new("git")
            .current_dir(&source)
            .env("GIT_AUTHOR_NAME", "Tester")
            .env("GIT_AUTHOR_EMAIL", "t@example.com")
            .env("GIT_COMMITTER_NAME", "Tester")
            .env("GIT_COMMITTER_EMAIL", "t@example.com")
            .args(args)
            .output()
            .unwrap();
        assert!(
            result.status.success(),
            "{}",
            String::from_utf8_lossy(&result.stderr)
        );
        String::from_utf8(result.stdout).unwrap().trim().to_string()
    };
    git(&["init"]);
    fs::write(source.join(".gitattributes"), "SKILL.md eol=lf\n").unwrap();
    git(&["add", ".gitattributes"]);
    let skill_md = source.join("SKILL.md");
    fs::write(&skill_md, "---\nname: demo\n---\nBefore\n").unwrap();
    git(&["add", "SKILL.md"]);
    git(&["commit", "-m", "before"]);
    let previous_commit = git(&["rev-parse", "HEAD"]);
    let skill = admit_dir_into_library(
        &state.store,
        &paths.skills_dir,
        &source,
        AdmitLibrarySkillSpec {
            dir_name: "demo".into(),
            display_name: None,
            variant_note: None,
            source_type: "git".into(),
            source_ref: Some(format!("file://{}", format_posix_path(&source))),
            source_subpath: Some(".".into()),
            source_commit: Some(previous_commit),
            extra_tags: Vec::new(),
            version_note: None,
        },
    )
    .unwrap();
    let next = b"---\nname: demo\n---\nAfter\n";
    fs::write(&skill_md, next).unwrap();
    git(&["add", "SKILL.md"]);
    git(&["commit", "-m", "after"]);
    let new_commit = git(&["rev-parse", "HEAD"]);

    let mut events = state.subscribe_events();
    let app = admin_api_routes().with_state(state.clone());
    let url = format!("/skills/{}/update", skill.id);
    let stale_confirmation = Request::post(format!("{url}?checkedContentHash=stale"))
        .body(Body::empty())
        .unwrap();
    let conflict = app.clone().oneshot(stale_confirmation).await.unwrap();
    assert_eq!(conflict.status(), StatusCode::CONFLICT);
    assert!(events.try_recv().is_err());

    let reader = state.read_skill_storage().await;
    let request = Request::post(url).body(Body::empty()).unwrap();
    let response = tokio::spawn(app.oneshot(request));
    let staging = build_skill_ctx(&state).staging_dir;
    tokio::time::timeout(Duration::from_secs(20), async {
        let mut poll = tokio::time::interval(Duration::from_millis(5));
        poll.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        loop {
            let staged = fs::read_dir(&staging)
                .into_iter()
                .flatten()
                .flatten()
                .any(|entry| {
                    state
                        .skill_staging
                        .get(&entry.file_name().to_string_lossy())
                        .is_ok()
                });
            if staged {
                break;
            }
            assert!(
                !response.is_finished(),
                "pull exited before staging was ready"
            );
            poll.tick().await;
        }
    })
    .await
    .unwrap();
    response.abort();
    assert!(response.await.unwrap_err().is_cancelled());
    assert_eq!(state.store.list_skill_versions(&skill.id).unwrap().len(), 1);
    drop(reader);

    let event = tokio::time::timeout(Duration::from_secs(20), events.recv())
        .await
        .unwrap()
        .unwrap();
    assert!(matches!(event, dto::GatewayEvent::SkillsChanged { .. }));
    assert!(events.try_recv().is_err());
    let current = state.store.get_skill(&skill.id).unwrap().unwrap();
    assert_eq!(current.source_commit.as_deref(), Some(new_commit.as_str()));
    let versions = state.store.list_skill_versions(&skill.id).unwrap();
    assert_eq!(versions.len(), 3);
    assert_eq!(versions[0].content_hash, current.content_hash);
    assert_eq!(versions[1].content_hash, skill.content_hash);
    let library = resolve_skill_payload_dir(&paths.skills_dir, &skill.id, &skill.dir_name);
    assert_eq!(fs::read(library.join("SKILL.md")).unwrap(), next);
}

#[tokio::test]
async fn skill_write_endpoints_wait_for_exclusive_storage_lock() {
    let temp = tempfile::tempdir().unwrap();
    let paths = DataPaths::from_root(temp.path().join("data"));
    let state = GatewayState::initialize_with_executable(paths.clone(), None).unwrap();
    state.set_skills_home_dir(temp.path().join("home"));
    let app = admin_api_routes().with_state(state.clone());

    let skill_a = crate::skills::workbench::create_blank_library_skill(
        &state.store,
        &paths.skills_dir,
        "lock-a",
        None,
        None,
        "A",
        &["tag-a".to_string()],
    )
    .unwrap();
    let skill_b = crate::skills::workbench::create_blank_library_skill(
        &state.store,
        &paths.skills_dir,
        "lock-b",
        None,
        None,
        "B",
        &[],
    )
    .unwrap();
    let tag_id = state.store.list_skill_tags().unwrap()[0].0.id.clone();

    let requests = vec![
        Request::put(format!("/skills/{}/tags", skill_a.id))
            .header("content-type", "application/json")
            .body(Body::from(r#"{"tags":["tag-a","tag-b"]}"#))
            .unwrap(),
        Request::put("/skills/tags/batch")
            .header("content-type", "application/json")
            .body(Body::from(format!(
                r#"{{"skillIds":[{}],"addTags":["batch-tag"],"removeTags":[]}}"#,
                serde_json::to_string(&skill_a.id).unwrap()
            )))
            .unwrap(),
        Request::put(format!("/skills/tags/{tag_id}"))
            .header("content-type", "application/json")
            .body(Body::from(r#"{"name":"tag-renamed"}"#))
            .unwrap(),
        Request::delete(format!("/skills/tags/{tag_id}"))
            .body(Body::empty())
            .unwrap(),
        Request::delete(format!("/skills/{}", skill_a.id))
            .body(Body::empty())
            .unwrap(),
        Request::post("/skills/batch-delete")
            .header("content-type", "application/json")
            .body(Body::from(format!(
                r#"{{"skillIds":[{}]}}"#,
                serde_json::to_string(&skill_b.id).unwrap()
            )))
            .unwrap(),
        Request::post("/skills/unmanaged/remove")
            .header("content-type", "application/json")
            .body(Body::from(format!(
                r#"{{"dir":{}}}"#,
                serde_json::to_string(&format_posix_path(&temp.path().join("outside-missing")))
                    .unwrap()
            )))
            .unwrap(),
    ];

    for (idx, req) in requests.into_iter().enumerate() {
        let reader = state.read_skill_storage().await;
        let mut handle = tokio::spawn(app.clone().oneshot(req));
        assert!(
            tokio::time::timeout(Duration::from_millis(30), &mut handle)
                .await
                .is_err(),
            "write endpoint #{idx} bypassed exclusive skill_storage write lock"
        );
        drop(reader);
        let resp = tokio::time::timeout(Duration::from_secs(10), handle)
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        if idx < 6 {
            assert_eq!(resp.status(), StatusCode::OK, "endpoint #{idx} failed");
        } else {
            assert_eq!(resp.status(), StatusCode::BAD_REQUEST);
        }
    }
}

#[tokio::test]
async fn scan_cancel_endpoint_respects_generation_and_scan_id_binding() {
    let temp = tempfile::tempdir().unwrap();
    let paths = DataPaths::from_root(temp.path().join("data"));
    let state = GatewayState::initialize_with_executable(paths, None).unwrap();
    state.set_skills_home_dir(temp.path().join("home"));
    let app = admin_api_routes().with_state(state.clone());

    let invalid = app
        .clone()
        .oneshot(
            Request::post("/skills/scan/cancel")
                .header("content-type", "application/json")
                .body(Body::from("{not-json"))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(invalid.status(), StatusCode::BAD_REQUEST);

    let first = state.skill_scan_coord.begin_scan();
    let second = state.skill_scan_coord.begin_scan();
    assert!(first.cancel_token.is_cancelled());
    assert!(!second.cancel_token.is_cancelled());

    let stale_body = format!(
        r#"{{"scanId":{},"generation":{}}}"#,
        serde_json::to_string(&first.scan_id).unwrap(),
        first.generation,
    );
    let stale_resp = app
        .clone()
        .oneshot(
            Request::post("/skills/scan/cancel")
                .header("content-type", "application/json")
                .body(Body::from(stale_body))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(stale_resp.status(), StatusCode::OK);
    let stale_json: Value =
        serde_json::from_slice(&to_bytes(stale_resp.into_body(), 4096).await.unwrap()).unwrap();
    assert_eq!(stale_json["cancelled"], false);
    assert!(
        !second.cancel_token.is_cancelled(),
        "stale scan cancel must not cancel newer active scan"
    );

    let active_body = format!(
        r#"{{"scanId":{},"generation":{}}}"#,
        serde_json::to_string(&second.scan_id).unwrap(),
        second.generation,
    );
    let active_resp = app
        .oneshot(
            Request::post("/skills/scan/cancel")
                .header("content-type", "application/json")
                .body(Body::from(active_body))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(active_resp.status(), StatusCode::OK);
    let active_json: Value =
        serde_json::from_slice(&to_bytes(active_resp.into_body(), 4096).await.unwrap()).unwrap();
    assert_eq!(active_json["cancelled"], true);
    assert!(second.cancel_token.is_cancelled());
}

#[tokio::test]
async fn check_git_updates_releases_storage_lock_during_network_probes() {
    use std::{
        io::{Read, Write},
        net::TcpListener,
    };

    let temp = tempfile::tempdir().unwrap();
    let paths = DataPaths::from_root(temp.path().join("data"));
    let state = GatewayState::initialize_with_executable(paths.clone(), None).unwrap();
    state.set_skills_home_dir(temp.path().join("home"));

    // Seed a fast local repo skill (deleted mid-probe) and a kept local repo skill
    let fast_repo = temp.path().join("fast-repo");
    let kept_repo = temp.path().join("kept-repo");
    for (repo, slug) in [(&fast_repo, "aaa-fast"), (&kept_repo, "mmm-kept")] {
        fs::create_dir(repo).unwrap();
        let git = |args: &[&str]| {
            let result = Command::new("git")
                .current_dir(repo)
                .env("GIT_AUTHOR_NAME", "Tester")
                .env("GIT_AUTHOR_EMAIL", "t@example.com")
                .env("GIT_COMMITTER_NAME", "Tester")
                .env("GIT_COMMITTER_EMAIL", "t@example.com")
                .args(args)
                .output()
                .unwrap();
            assert!(
                result.status.success(),
                "{}",
                String::from_utf8_lossy(&result.stderr)
            );
            String::from_utf8(result.stdout).unwrap().trim().to_string()
        };
        git(&["init"]);
        fs::write(
            repo.join("SKILL.md"),
            format!("---\nname: {slug}\n---\nV1\n"),
        )
        .unwrap();
        git(&["add", "SKILL.md"]);
        git(&["commit", "-m", "v1"]);
        let c1 = git(&["rev-parse", "HEAD"]);
        fs::write(
            repo.join("SKILL.md"),
            format!("---\nname: {slug}\n---\nV2\n"),
        )
        .unwrap();
        git(&["add", "SKILL.md"]);
        git(&["commit", "-m", "v2"]);
        admit_dir_into_library(
            &state.store,
            &paths.skills_dir,
            repo,
            AdmitLibrarySkillSpec {
                dir_name: slug.into(),
                display_name: None,
                variant_note: None,
                source_type: "git".into(),
                source_ref: Some(format!("file://{}", format_posix_path(repo))),
                source_subpath: Some(".".into()),
                source_commit: Some(c1),
                extra_tags: Vec::new(),
                version_note: None,
            },
        )
        .unwrap();
    }

    // Seed a stalled HTTP Git remote that holds its socket open until signaled
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let addr = listener.local_addr().unwrap();
    let (probe_started_tx, probe_started_rx) = tokio::sync::oneshot::channel::<()>();
    let (release_probe_tx, release_probe_rx) = std::sync::mpsc::channel::<()>();
    let server = std::thread::spawn(move || {
        if let Ok((mut stream, _)) = listener.accept() {
            let mut buf = [0u8; 1024];
            let _ = stream.read(&mut buf);
            let _ = probe_started_tx.send(());
            let _ = release_probe_rx.recv_timeout(Duration::from_secs(10));
            let _ = stream.write_all(
                b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
            );
        }
    });

    let stalled_src = temp.path().join("zzz-stalled");
    fs::create_dir(&stalled_src).unwrap();
    fs::write(
        stalled_src.join("SKILL.md"),
        "---\nname: zzz-stalled\n---\nBody\n",
    )
    .unwrap();
    admit_dir_into_library(
        &state.store,
        &paths.skills_dir,
        &stalled_src,
        AdmitLibrarySkillSpec {
            dir_name: "zzz-stalled".into(),
            display_name: None,
            variant_note: None,
            source_type: "git".into(),
            source_ref: Some(format!("http://{addr}/org/stalled.git")),
            source_subpath: None,
            source_commit: Some("0000000".into()),
            extra_tags: Vec::new(),
            version_note: None,
        },
    )
    .unwrap();

    let app = admin_api_routes().with_state(state.clone());
    let check_handle = tokio::spawn(
        app.clone().oneshot(
            Request::post("/skills/updates/check")
                .body(Body::empty())
                .unwrap(),
        ),
    );

    tokio::time::timeout(Duration::from_secs(5), probe_started_rx)
        .await
        .expect("network probe did not start")
        .unwrap();

    // Write endpoints must not be starved while network probe is in flight
    let delete_resp = tokio::time::timeout(
        Duration::from_millis(500),
        app.oneshot(
            Request::delete("/skills/aaa-fast")
                .body(Body::empty())
                .unwrap(),
        ),
    )
    .await
    .expect("write endpoint blocked by check_git_updates lock")
    .unwrap();
    assert_eq!(delete_resp.status(), StatusCode::OK);

    let _ = release_probe_tx.send(());
    let _ = server.join();

    let check_resp = tokio::time::timeout(Duration::from_secs(5), check_handle)
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    assert_eq!(check_resp.status(), StatusCode::OK);
    let body: Value =
        serde_json::from_slice(&to_bytes(check_resp.into_body(), 8192).await.unwrap()).unwrap();
    let updates = body["updates"].as_array().unwrap();
    assert_eq!(body["checkedCount"], 2);
    assert!(
        !updates.iter().any(|u| u["skillId"] == "aaa-fast"),
        "skill deleted mid-probe must be skipped: {body}"
    );
    let kept = updates
        .iter()
        .find(|u| u["skillId"] == "mmm-kept")
        .expect("kept skill status");
    assert_eq!(kept["hasUpstreamUpdate"], true);
    let stalled = updates
        .iter()
        .find(|u| u["skillId"] == "zzz-stalled")
        .expect("stalled skill status");
    assert_eq!(stalled["hasUpstreamUpdate"], false);
}

#[tokio::test]
async fn inspect_git_skills_releases_storage_lock_during_network_fetch() {
    use std::{
        io::{Read, Write},
        net::TcpListener,
    };

    let temp = tempfile::tempdir().unwrap();
    let paths = DataPaths::from_root(temp.path().join("data"));
    let state = GatewayState::initialize_with_executable(paths.clone(), None).unwrap();
    state.set_skills_home_dir(temp.path().join("home"));

    let skill = crate::skills::workbench::create_blank_library_skill(
        &state.store,
        &paths.skills_dir,
        "keep-unlocked",
        None,
        None,
        "Verify write endpoints do not block on inspect_git_skills",
        &[],
    )
    .unwrap();

    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let addr = listener.local_addr().unwrap();
    let (probe_started_tx, probe_started_rx) = tokio::sync::oneshot::channel::<()>();
    let (release_probe_tx, release_probe_rx) = std::sync::mpsc::channel::<()>();
    let server = std::thread::spawn(move || {
        if let Ok((mut stream, _)) = listener.accept() {
            let mut buf = [0u8; 1024];
            let _ = stream.read(&mut buf);
            let _ = probe_started_tx.send(());
            let _ = release_probe_rx.recv_timeout(Duration::from_secs(10));
            let _ = stream.write_all(
                b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
            );
        }
    });

    let app = admin_api_routes().with_state(state.clone());
    let writer_guard = state.write_skill_storage().await;
    let inspect_req = Request::post("/skills/inspect/git")
        .header("content-type", "application/json")
        .body(Body::from(format!(
            r#"{{"source":"http://{addr}/org/stalled.git"}}"#
        )))
        .unwrap();
    let inspect_handle = tokio::spawn(app.clone().oneshot(inspect_req));

    let mut probe_started_rx = probe_started_rx;
    // Confirm inspect waits for initial storage read lock before touching network
    assert!(
        tokio::time::timeout(Duration::from_millis(50), &mut probe_started_rx)
            .await
            .is_err(),
        "inspect started network fetch before acquiring storage read lock"
    );
    assert!(!inspect_handle.is_finished());
    drop(writer_guard);

    tokio::time::timeout(Duration::from_secs(5), probe_started_rx)
        .await
        .expect("git inspect network request did not start")
        .unwrap();

    // Write endpoint must succeed immediately while network fetch is in flight
    let delete_resp = tokio::time::timeout(
        Duration::from_millis(500),
        app.oneshot(
            Request::delete(format!("/skills/{}", skill.id))
                .body(Body::empty())
                .unwrap(),
        ),
    )
    .await
    .expect("write endpoint blocked by inspect_git_skills lock")
    .unwrap();
    assert_eq!(delete_resp.status(), StatusCode::OK);

    let _ = release_probe_tx.send(());
    let _ = server.join();

    let inspect_resp = tokio::time::timeout(Duration::from_secs(5), inspect_handle)
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    assert_eq!(inspect_resp.status(), StatusCode::INTERNAL_SERVER_ERROR);
}

#[tokio::test]
async fn unmanaged_file_write_updates_disk_invalidates_cache_and_enforces_security_boundaries() {
    let temp = tempfile::tempdir().unwrap();
    let paths = DataPaths::from_root(temp.path().join("data"));
    let state = GatewayState::initialize_with_executable(paths, None).unwrap();
    let home = temp.path().join("home");
    state.set_skills_home_dir(home.clone());

    let ext_dir = home.join(".claude/skills/ext-demo");
    fs::create_dir_all(&ext_dir).unwrap();
    let initial_md = "---\nname: Ext Demo\ndescription: Initial1\n---\nBody\n";
    fs::write(ext_dir.join("SKILL.md"), initial_md).unwrap();

    let outside_dir = temp.path().join("outside/ext-demo");
    fs::create_dir_all(&outside_dir).unwrap();
    fs::write(outside_dir.join("SKILL.md"), initial_md).unwrap();

    let app = admin_api_routes().with_state(state.clone());

    // Warm external stat cache via /skills/installed before same-length edit.
    let installed_before = app
        .clone()
        .oneshot(
            Request::get("/skills/installed")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(installed_before.status(), StatusCode::OK);
    let installed_before_json: Value =
        serde_json::from_slice(&to_bytes(installed_before.into_body(), 65536).await.unwrap())
            .unwrap();
    let claude_before = installed_before_json["clients"]
        .as_array()
        .unwrap()
        .iter()
        .find(|c| c["targetId"] == "claude-code")
        .unwrap();
    assert_eq!(claude_before["entries"][0]["description"], "Initial1");

    let reader = state.read_skill_storage().await;
    let updated_md = "---\nname: Ext Demo\ndescription: Updated2\n---\nBody\n";
    assert_eq!(updated_md.len(), initial_md.len());
    let put_body = |dir: &str, path: &str, content: &str| {
        format!(
            r#"{{"dir":{},"path":{},"content":{}}}"#,
            serde_json::to_string(dir).unwrap(),
            serde_json::to_string(path).unwrap(),
            serde_json::to_string(content).unwrap(),
        )
    };
    let mut events = state.subscribe_events();
    let mut write_handle = tokio::spawn(
        app.clone().oneshot(
            Request::put("/skills/unmanaged/file")
                .header("content-type", "application/json")
                .body(Body::from(put_body(
                    &format_posix_path(&ext_dir),
                    "SKILL.md",
                    updated_md,
                )))
                .unwrap(),
        ),
    );
    assert!(
        tokio::time::timeout(Duration::from_millis(30), &mut write_handle)
            .await
            .is_err(),
        "unmanaged file write bypassed storage read lock"
    );
    drop(reader);

    let write_resp = tokio::time::timeout(Duration::from_secs(5), write_handle)
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    assert_eq!(write_resp.status(), StatusCode::OK);
    let write_json: Value =
        serde_json::from_slice(&to_bytes(write_resp.into_body(), 16384).await.unwrap()).unwrap();
    assert_eq!(write_json["relPath"], "SKILL.md");
    assert_eq!(write_json["text"], updated_md);
    assert!(matches!(
        events.try_recv().unwrap(),
        dto::GatewayEvent::SkillsChanged { .. }
    ));

    let installed_after = app
        .clone()
        .oneshot(
            Request::get("/skills/installed")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(installed_after.status(), StatusCode::OK);
    let installed_after_json: Value =
        serde_json::from_slice(&to_bytes(installed_after.into_body(), 65536).await.unwrap())
            .unwrap();
    let claude_after = installed_after_json["clients"]
        .as_array()
        .unwrap()
        .iter()
        .find(|c| c["targetId"] == "claude-code")
        .unwrap();
    assert_eq!(claude_after["entries"][0]["description"], "Updated2");

    // Reject untrusted directory, traversal, and oversized (> 1 MiB) writes without emitting events.
    let too_big = "x".repeat(crate::skills::fs_util::MAX_TEXT_SNAPSHOT_BYTES + 1);
    for (dir, rel, content) in [
        (format_posix_path(&outside_dir), "SKILL.md", "bad"),
        (format_posix_path(&ext_dir), "../escape.md", "bad"),
        (format_posix_path(&ext_dir), ".git/config", "bad"),
        (format_posix_path(&ext_dir), "references/big.md", &too_big),
    ] {
        let resp = app
            .clone()
            .oneshot(
                Request::put("/skills/unmanaged/file")
                    .header("content-type", "application/json")
                    .body(Body::from(put_body(&dir, rel, content)))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::BAD_REQUEST);
    }
    assert!(events.try_recv().is_err());
}
