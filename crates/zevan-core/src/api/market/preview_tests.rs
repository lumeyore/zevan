//! Unit and local-HTTP tests for zero-disk market preview cache, ZIP, GitHub API, and install reuse

use std::{
    collections::HashMap,
    io::{Cursor, Write},
    sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    },
    time::Duration,
};

use axum::{
    Router,
    body::Body,
    http::{HeaderValue, Request as HttpRequest, StatusCode, header},
    response::IntoResponse,
    routing::get,
};
use tower::ServiceExt;
use zip::{ZipWriter, write::SimpleFileOptions};

use crate::{
    config::DataPaths, error::ZevanError, skills::fs_util::MAX_TEXT_SNAPSHOT_BYTES,
    state::GatewayState,
};

use super::{
    preview::{
        PreviewHttpEnv, PreviewSourceTarget, classify_preview_target, preview_skill_with_env,
        read_preview_file_with_env,
    },
    preview_cache::{
        MarketMemoryPreviewCache, MarketPreviewFileContent, MarketPreviewFileEntry,
        MarketPreviewMode, MarketPreviewRequest, MarketPreviewResponse, PreviewEntryKind,
        decode_preview_file_bytes,
    },
    preview_zip::{read_zip_entry_in_memory, scan_zip_bytes_in_memory},
};

fn build_test_zip(entries: &[(&str, &[u8])]) -> Vec<u8> {
    let mut writer = ZipWriter::new(Cursor::new(Vec::new()));
    let opts = SimpleFileOptions::default().compression_method(zip::CompressionMethod::Stored);
    for (name, data) in entries {
        writer.start_file(*name, opts).unwrap();
        writer.write_all(data).unwrap();
    }
    writer.finish().unwrap().into_inner()
}

fn make_zip_entry(zip_bytes: Vec<u8>, url: &str) -> (MarketPreviewResponse, PreviewEntryKind) {
    let resp = MarketPreviewResponse {
        mode: MarketPreviewMode::MemoryZip,
        preview_id: None,
        reason: None,
        files: vec![MarketPreviewFileEntry {
            path: "SKILL.md".into(),
            size: 10,
            is_dir: false,
        }],
        default_file: Some("SKILL.md".into()),
        default_content: Some(MarketPreviewFileContent {
            path: "SKILL.md".into(),
            content: format!("url={url}"),
            size: 10,
            binary: false,
            truncated: false,
        }),
    };
    let kind = PreviewEntryKind::MemoryZip {
        zip_bytes: Arc::new(zip_bytes),
        raw_sha256: "00".repeat(32),
        entry_names: HashMap::from([("SKILL.md".into(), "SKILL.md".into())]),
    };
    (resp, kind)
}

async fn spawn_mock_server(router: Router) -> String {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        let _ = axum::serve(listener, router).await;
    });
    format!("http://{addr}")
}

#[test]
fn preview_cache_enforces_lru_entry_cap_byte_budget_ttl_and_concurrency() {
    let cache = MarketMemoryPreviewCache::new_with_limits(2, 100, Duration::from_secs(60));
    let (r1, k1) = make_zip_entry(vec![1; 40], "u1");
    let c1 = cache.insert("u1".into(), None, r1, k1, 40);
    let (r2, k2) = make_zip_entry(vec![2; 40], "u2");
    let c2 = cache.insert("u2".into(), None, r2, k2, 40);
    assert_eq!(cache.stats(), (2, 80));

    // Touch u1 so u2 becomes the least-recently-used entry
    assert!(cache.get_by_key("u1", None).is_some());
    let (r3, k3) = make_zip_entry(vec![3; 40], "u3");
    let _ = cache.insert("u3".into(), None, r3, k3, 40);
    assert!(cache.get_by_key("u1", None).is_some());
    assert!(cache.get_by_key("u2", None).is_none());
    assert!(cache.get_by_key("u3", None).is_some());
    assert!(
        cache
            .get_memory_zip(c1.preview_id.as_deref().unwrap(), Some("u1"))
            .is_some()
    );
    assert!(
        cache
            .get_memory_zip(c2.preview_id.as_deref().unwrap(), Some("u2"))
            .is_none()
    );

    // Byte budget evicts oldest entries until total fits under 100 bytes
    let (r4, k4) = make_zip_entry(vec![4; 85], "u4");
    let _ = cache.insert("u4".into(), None, r4, k4, 85);
    assert_eq!(cache.stats(), (1, 85));
    assert!(cache.get_by_key("u4", None).is_some());

    // TTL expiration removes stale entries automatically
    let short_ttl = MarketMemoryPreviewCache::new_with_limits(5, 1024, Duration::from_secs(60));
    let (rt, kt) = make_zip_entry(vec![7; 16], "ttl");
    let inserted = short_ttl.insert("ttl".into(), None, rt, kt, 16);
    short_ttl.expire_entry_for_test(inserted.preview_id.as_deref().unwrap());
    assert!(short_ttl.get_by_key("ttl", None).is_none());
    assert!(
        short_ttl
            .lookup_read_target(inserted.preview_id.as_deref().unwrap(), "SKILL.md")
            .is_none()
    );
    assert_eq!(short_ttl.stats(), (0, 0));

    // Concurrent reads and writes remain bounded and race-free
    let shared = Arc::new(MarketMemoryPreviewCache::new_with_limits(
        5,
        1024,
        Duration::from_secs(60),
    ));
    let mut handles = Vec::new();
    for worker in 0..8 {
        let c = Arc::clone(&shared);
        handles.push(std::thread::spawn(move || {
            for i in 0..20 {
                let url = format!("https://example.org/s-{worker}-{i}.zip");
                let (resp, kind) = make_zip_entry(vec![worker as u8; 32], &url);
                let out = c.insert(url.clone(), None, resp, kind, 32);
                let _ = c.get_by_key(&url, None);
                let _ = c.lookup_read_target(out.preview_id.as_deref().unwrap(), "SKILL.md");
            }
        }));
    }
    for h in handles {
        h.join().unwrap();
    }
    let (count, bytes) = shared.stats();
    assert!(count <= 5);
    assert!(bytes <= 1024);
}

#[test]
fn memory_zip_scan_filters_traversal_strips_wrapper_and_handles_utf8_truncation() {
    let zip_bytes = build_test_zip(&[
        ("repo-main/SKILL.md", b"---\nname: demo\n---\n# Demo\n"),
        ("repo-main/scripts/run.sh", b"echo hi\n"),
        ("repo-main/assets/logo.bin", b"\x00\x01\x02\x03"),
        ("repo-main/__MACOSX/._SKILL.md", b"junk"),
        ("../escape.txt", b"evil"),
        ("repo-main/../also-evil.txt", b"evil"),
    ]);

    let scanned = scan_zip_bytes_in_memory(&zip_bytes, None).unwrap();
    let paths: Vec<&str> = scanned.files.iter().map(|f| f.path.as_str()).collect();
    assert_eq!(paths, vec!["SKILL.md", "assets/logo.bin", "scripts/run.sh"]);
    assert_eq!(scanned.default_file.as_deref(), Some("SKILL.md"));
    let default = scanned.default_content.unwrap();
    assert!(!default.binary);
    assert!(!default.truncated);
    assert!(default.content.contains("# Demo"));

    let bin = read_zip_entry_in_memory(
        &zip_bytes,
        scanned.entry_names.get("assets/logo.bin").unwrap(),
        "assets/logo.bin",
    )
    .unwrap();
    assert!(bin.binary);
    assert!(bin.content.is_empty());

    // Multi-byte UTF-8 character straddling the 1 MiB truncation boundary remains valid UTF-8 text
    let mut big_utf8 = vec![b'a'; MAX_TEXT_SNAPSHOT_BYTES - 1];
    big_utf8.extend_from_slice("中".as_bytes());
    big_utf8.extend_from_slice(b"tail");
    let decoded = decode_preview_file_bytes("big.md".into(), &big_utf8, None, false);
    assert!(!decoded.binary);
    assert!(decoded.truncated);
    assert_eq!(decoded.content.len(), MAX_TEXT_SNAPSHOT_BYTES - 1);
    assert_eq!(decoded.size, big_utf8.len() as u64);
}

#[test]
fn classify_preview_target_routes_github_zip_non_github_and_blocks_ssrf() {
    assert_eq!(
        classify_preview_target(
            "https://github.com/vercel-labs/agent-skills/tree/main/skills/react",
            None,
            None,
            true
        )
        .unwrap(),
        PreviewSourceTarget::GithubRepo {
            owner: "vercel-labs".into(),
            repo: "agent-skills".into(),
            branch_hint: Some("main".into()),
            subpath: Some("skills/react".into()),
        }
    );
    assert_eq!(
        classify_preview_target(
            "https://github.com/cloudflare/skills",
            Some("skills/workers"),
            None,
            true
        )
        .unwrap(),
        PreviewSourceTarget::GithubRepo {
            owner: "cloudflare".into(),
            repo: "skills".into(),
            branch_hint: None,
            subpath: Some("skills/workers".into()),
        }
    );
    assert!(matches!(
        classify_preview_target(
            "https://github.com/acme/repo/archive/refs/heads/main.zip",
            None,
            None,
            true
        )
        .unwrap(),
        PreviewSourceTarget::MemoryZip { .. }
    ));
    assert!(matches!(
        classify_preview_target(
            "https://api.skillhub.cn/api/v1/download?slug=a",
            None,
            None,
            true
        )
        .unwrap(),
        PreviewSourceTarget::MemoryZip { .. }
    ));
    for git_url in [
        "https://gitlab.com/acme/my-skill",
        "https://gitee.com/acme/my-skill",
        "https://git.example.com/team/skill.git",
        "git@gitlab.com:acme/my-skill.git",
        "ssh://git@example.com/acme/my-skill.git",
    ] {
        assert!(
            matches!(
                classify_preview_target(git_url, None, None, true).unwrap(),
                PreviewSourceTarget::NonGithubGit { .. }
            ),
            "expected NonGithubGit for {git_url}"
        );
    }
    for bad in [
        "https://127.0.0.1/skill.zip",
        "http://example.com/skill.zip",
        "https://localhost/skill.zip",
        "file:///tmp/repo",
    ] {
        assert!(
            classify_preview_target(bad, None, None, true).is_err(),
            "expected rejection for {bad}"
        );
    }
}

#[tokio::test]
async fn memory_zip_preview_is_zero_disk_caches_reads_enforces_size_limit_and_reuses_for_install() {
    let dir = tempfile::tempdir().unwrap();
    let state = GatewayState::initialize(DataPaths::from_root(dir.path().to_path_buf())).unwrap();
    let zip_bytes = Arc::new(build_test_zip(&[
        (
            "bundle/SKILL.md",
            b"---\nname: mem-demo\n---\nHello memory\n",
        ),
        ("bundle/notes/guide.md", b"Guide body\n"),
    ]));
    let hits = Arc::new(AtomicUsize::new(0));
    let zip_clone = Arc::clone(&zip_bytes);
    let hits_clone = Arc::clone(&hits);

    let mock_router = Router::new()
        .route(
            "/skill.zip",
            get(move || {
                let bytes = Arc::clone(&zip_clone);
                let c = Arc::clone(&hits_clone);
                async move {
                    c.fetch_add(1, Ordering::SeqCst);
                    (
                        StatusCode::OK,
                        [(
                            header::CONTENT_TYPE,
                            HeaderValue::from_static("application/zip"),
                        )],
                        (*bytes).clone(),
                    )
                }
            }),
        )
        .route(
            "/oversized.zip",
            get(|| async {
                (
                    StatusCode::OK,
                    [(
                        header::CONTENT_TYPE,
                        HeaderValue::from_static("application/zip"),
                    )],
                    vec![b'P'; 2048],
                )
            }),
        );
    let base = spawn_mock_server(mock_router).await;
    let client = crate::sse_client::shared_http_client().unwrap();
    let env = PreviewHttpEnv {
        client,
        github_api_base: &base,
        github_raw_base: &base,
        validate_market_host: false,
    };

    let skill_url = format!("{base}/skill.zip");
    let first = preview_skill_with_env(
        &state,
        env,
        MarketPreviewRequest {
            url: skill_url.clone(),
            subpath: None,
            force_git_clone: false,
            format: None,
        },
        1024 * 1024,
    )
    .await
    .unwrap();
    assert_eq!(first.mode, MarketPreviewMode::MemoryZip);
    let preview_id = first.preview_id.clone().unwrap();
    assert!(preview_id.starts_with("mprev_"));
    assert_eq!(first.default_file.as_deref(), Some("SKILL.md"));
    assert!(
        first
            .default_content
            .as_ref()
            .unwrap()
            .content
            .contains("Hello memory")
    );
    assert_eq!(hits.load(Ordering::SeqCst), 1);

    // Zero staging directories created on disk during preview
    let staging_dir = dir.path().join("tmp").join("skill-staging");
    assert!(!staging_dir.exists());

    // Second preview call hits LRU cache with zero extra downloads
    let second = preview_skill_with_env(
        &state,
        env,
        MarketPreviewRequest {
            url: skill_url.clone(),
            subpath: None,
            force_git_clone: false,
            format: None,
        },
        1024 * 1024,
    )
    .await
    .unwrap();
    assert_eq!(second.preview_id.as_deref(), Some(preview_id.as_str()));
    assert_eq!(hits.load(Ordering::SeqCst), 1);

    // On-demand single entry read works in memory and blocks traversal
    let guide = read_preview_file_with_env(&state, env, &preview_id, "notes/guide.md")
        .await
        .unwrap();
    assert_eq!(guide.content, "Guide body\n");
    assert!(!guide.binary);
    assert!(matches!(
        read_preview_file_with_env(&state, env, &preview_id, "../escape.txt").await,
        Err(ZevanError::Validation(_))
    ));

    // Oversized archive aborts download and returns fallback reason without writing disk
    let too_big = preview_skill_with_env(
        &state,
        env,
        MarketPreviewRequest {
            url: format!("{base}/oversized.zip"),
            subpath: None,
            force_git_clone: false,
            format: None,
        },
        1024,
    )
    .await
    .unwrap();
    assert_eq!(too_big.mode, MarketPreviewMode::Fallback);
    assert_eq!(too_big.reason.as_deref(), Some("archive_too_large"));
    assert!(too_big.preview_id.is_none());
    assert!(!staging_dir.exists());

    // Install staging via POST /api/v1/skills/import/stage and /market/inspect reuses memory ZIP with zero redownload
    let app = crate::api::admin_api_routes().with_state(Arc::clone(&state));
    let stage_body =
        format!(r#"{{"url":"{skill_url}","name":"mem-demo","preview_id":"{preview_id}"}}"#);
    let stage_req = HttpRequest::post("/skills/import/stage")
        .header("Content-Type", "application/json")
        .body(Body::from(stage_body))
        .unwrap();
    let stage_resp = app.clone().oneshot(stage_req).await.unwrap();
    assert_eq!(stage_resp.status(), StatusCode::OK);
    let stage_bytes = axum::body::to_bytes(stage_resp.into_body(), 1024 * 1024)
        .await
        .unwrap();
    let staged: serde_json::Value = serde_json::from_slice(&stage_bytes).unwrap();
    let staging_id = staged["stagingId"].as_str().unwrap().to_string();
    assert_eq!(staged["candidates"][0]["displayName"], "mem-demo");
    assert_eq!(hits.load(Ordering::SeqCst), 1);

    // Existing /skills/import/staging/{id}/files route remains intact
    let files_req = HttpRequest::get(format!("/skills/import/staging/{staging_id}/files"))
        .body(Body::empty())
        .unwrap();
    let files_resp = app.clone().oneshot(files_req).await.unwrap();
    assert_eq!(files_resp.status(), StatusCode::OK);

    // /market/inspect also reuses preview_id with zero redownload and enforces digest verification
    let bad_digest_body = format!(
        r#"{{"url":"{skill_url}","preview_id":"{preview_id}","digest":"sha256:0000000000000000000000000000000000000000000000000000000000000000"}}"#
    );
    let bad_digest_req = HttpRequest::post("/market/inspect")
        .header("Content-Type", "application/json")
        .body(Body::from(bad_digest_body))
        .unwrap();
    assert_eq!(
        app.clone().oneshot(bad_digest_req).await.unwrap().status(),
        StatusCode::BAD_REQUEST
    );
    let inspect_body =
        format!(r#"{{"url":"{skill_url}","name":"mem-demo","preview_id":"{preview_id}"}}"#);
    let inspect_req = HttpRequest::post("/market/inspect")
        .header("Content-Type", "application/json")
        .body(Body::from(inspect_body))
        .unwrap();
    assert_eq!(
        app.oneshot(inspect_req).await.unwrap().status(),
        StatusCode::OK
    );
    assert_eq!(hits.load(Ordering::SeqCst), 1);
}

#[tokio::test]
async fn github_api_preview_caches_files_and_falls_back_cleanly_on_rate_limit() {
    let dir = tempfile::tempdir().unwrap();
    let state = GatewayState::initialize(DataPaths::from_root(dir.path().to_path_buf())).unwrap();
    let raw_hits = Arc::new(AtomicUsize::new(0));
    let raw_hits_clone = Arc::clone(&raw_hits);

    let mock_router = Router::new()
        .route(
            "/repos/acme/skills-repo/git/trees/main",
            get(|| async {
                (
                    StatusCode::OK,
                    [(
                        header::CONTENT_TYPE,
                        HeaderValue::from_static("application/json"),
                    )],
                    r#"{"tree":[{"path":"skills/alpha/SKILL.md","type":"blob","size":25},{"path":"skills/alpha/helper.py","type":"blob","size":14},{"path":"skills/beta/SKILL.md","type":"blob","size":20}]}"#,
                )
            }),
        )
        .route(
            "/repos/acme/rate-limited/git/trees/HEAD",
            get(|| async { (StatusCode::FORBIDDEN, "rate limit exceeded").into_response() }),
        )
        .route(
            "/acme/skills-repo/main/skills/alpha/SKILL.md",
            get(|| async { (StatusCode::OK, "---\nname: alpha\n---\n# Alpha\n") }),
        )
        .route(
            "/acme/skills-repo/main/skills/alpha/helper.py",
            get(move || {
                let c = Arc::clone(&raw_hits_clone);
                async move {
                    c.fetch_add(1, Ordering::SeqCst);
                    (StatusCode::OK, "print('alpha')\n")
                }
            }),
        );
    let base = spawn_mock_server(mock_router).await;
    let client = crate::sse_client::shared_http_client().unwrap();
    let env = PreviewHttpEnv {
        client,
        github_api_base: &base,
        github_raw_base: &base,
        validate_market_host: false,
    };

    let res = preview_skill_with_env(
        &state,
        env,
        MarketPreviewRequest {
            url: "https://github.com/acme/skills-repo/tree/main/skills/alpha".into(),
            subpath: None,
            force_git_clone: false,
            format: None,
        },
        1024 * 1024,
    )
    .await
    .unwrap();
    assert_eq!(res.mode, MarketPreviewMode::GithubApi);
    let pid = res.preview_id.clone().unwrap();
    let paths: Vec<&str> = res.files.iter().map(|f| f.path.as_str()).collect();
    assert_eq!(paths, vec!["SKILL.md", "helper.py"]);
    assert_eq!(res.default_file.as_deref(), Some("SKILL.md"));
    assert!(
        res.default_content
            .as_ref()
            .unwrap()
            .content
            .contains("# Alpha")
    );

    // First on-demand read fetches raw file; second hits per-entry memory cache
    let h1 = read_preview_file_with_env(&state, env, &pid, "helper.py")
        .await
        .unwrap();
    let h2 = read_preview_file_with_env(&state, env, &pid, "helper.py")
        .await
        .unwrap();
    assert_eq!(h1.content, "print('alpha')\n");
    assert_eq!(h2, h1);
    assert_eq!(raw_hits.load(Ordering::SeqCst), 1);

    // Rate-limited repo returns fallback without triggering git clone or disk writes
    let limited = preview_skill_with_env(
        &state,
        env,
        MarketPreviewRequest {
            url: "https://github.com/acme/rate-limited".into(),
            subpath: None,
            force_git_clone: false,
            format: None,
        },
        1024 * 1024,
    )
    .await
    .unwrap();
    assert_eq!(limited.mode, MarketPreviewMode::Fallback);
    assert_eq!(limited.reason.as_deref(), Some("github_rate_limited"));
    assert!(!dir.path().join("tmp").join("skill-staging").exists());
}

#[tokio::test]
async fn non_github_git_requires_manual_trigger_and_http_routes_validate_inputs() {
    let dir = tempfile::tempdir().unwrap();
    let state = GatewayState::initialize(DataPaths::from_root(dir.path().to_path_buf())).unwrap();
    let app = crate::api::admin_api_routes().with_state(Arc::clone(&state));

    let req = HttpRequest::post("/market/skills/preview")
        .header("Content-Type", "application/json")
        .body(Body::from(
            r#"{"url":"https://gitlab.com/acme/private-skill","force_git_clone":false}"#,
        ))
        .unwrap();
    let resp = app.clone().oneshot(req).await.unwrap();
    assert_eq!(resp.status(), StatusCode::OK);
    let body = axum::body::to_bytes(resp.into_body(), 1024 * 1024)
        .await
        .unwrap();
    let parsed: MarketPreviewResponse = serde_json::from_slice(&body).unwrap();
    assert_eq!(parsed.mode, MarketPreviewMode::ManualGitRequired);
    assert!(parsed.preview_id.is_none());
    assert!(parsed.files.is_empty());
    assert!(!dir.path().join("tmp").join("skill-staging").exists());

    // Local SSRF URL is rejected before I/O
    let ssrf_req = HttpRequest::post("/market/skills/preview")
        .header("Content-Type", "application/json")
        .body(Body::from(r#"{"url":"https://127.0.0.1/secret.zip"}"#))
        .unwrap();
    assert_eq!(
        app.clone().oneshot(ssrf_req).await.unwrap().status(),
        StatusCode::BAD_REQUEST
    );

    // Invalid preview ID or traversal path on /read returns 400
    let bad_id = HttpRequest::get("/market/skills/preview/bad-id/read?path=SKILL.md")
        .body(Body::empty())
        .unwrap();
    assert_eq!(
        app.clone().oneshot(bad_id).await.unwrap().status(),
        StatusCode::BAD_REQUEST
    );
    let traversal =
        HttpRequest::get("/market/skills/preview/mprev_1234567890abcdef/read?path=../secret")
            .body(Body::empty())
            .unwrap();
    assert_eq!(
        app.oneshot(traversal).await.unwrap().status(),
        StatusCode::BAD_REQUEST
    );
}
