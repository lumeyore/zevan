//! Remote snapshot backup REST endpoints (`/api/v1/backup/remote/*`).

use std::sync::Arc;

use axum::{
    Json,
    body::Bytes,
    extract::{Path, State},
    response::IntoResponse,
};

use crate::{
    error::{ZevanError, ZevanResult},
    remote_backup::{
        service,
        types::{
            RemoteBackupRestorePayload, RemoteBackupUploadPayload, UpdateRemoteBackupConfigPayload,
        },
    },
    state::GatewayState,
};

use super::parse_optional_body;

/// Handles `GET /api/v1/backup/remote/config` without exposing any raw secret values.
pub(super) async fn get_remote_config(
    State(state): State<Arc<GatewayState>>,
) -> ZevanResult<impl IntoResponse> {
    let view = service::get_config_view(&state)?;
    Ok(Json(view))
}

/// Handles `PUT /api/v1/backup/remote/config`.
pub(super) async fn put_remote_config(
    State(state): State<Arc<GatewayState>>,
    Json(payload): Json<UpdateRemoteBackupConfigPayload>,
) -> ZevanResult<impl IntoResponse> {
    let view = service::update_config(&state, payload).await?;
    Ok(Json(view))
}

/// Parses an optional draft payload, treating empty body, `null`, and `{}` as `None`.
fn parse_optional_draft_body(body: &Bytes) -> ZevanResult<Option<UpdateRemoteBackupConfigPayload>> {
    if body.iter().all(u8::is_ascii_whitespace) {
        return Ok(None);
    }
    let value: serde_json::Value = serde_json::from_slice(body)
        .map_err(|e| ZevanError::Validation(format!("invalid JSON request body: {e}")))?;
    match value {
        serde_json::Value::Null => Ok(None),
        serde_json::Value::Object(ref map) if map.is_empty() => Ok(None),
        other => serde_json::from_value(other)
            .map(Some)
            .map_err(|e| ZevanError::Validation(format!("invalid JSON request body: {e}"))),
    }
}

/// Handles `POST /api/v1/backup/remote/test`.
pub(super) async fn test_remote_connection(
    State(state): State<Arc<GatewayState>>,
    body: Bytes,
) -> ZevanResult<impl IntoResponse> {
    let draft = parse_optional_draft_body(&body)?;
    let result = service::test_connection(&state, draft).await?;
    Ok(Json(result))
}

/// Handles `GET /api/v1/backup/remote/snapshots`.
pub(super) async fn list_remote_snapshots(
    State(state): State<Arc<GatewayState>>,
) -> ZevanResult<impl IntoResponse> {
    let result = service::list_snapshots(&state).await?;
    Ok(Json(result))
}

/// Handles `POST /api/v1/backup/remote/upload`.
pub(super) async fn upload_remote_snapshot(
    State(state): State<Arc<GatewayState>>,
    body: Bytes,
) -> ZevanResult<impl IntoResponse> {
    let payload: RemoteBackupUploadPayload = parse_optional_body(&body)?;
    let result = service::upload_snapshot(state, payload).await?;
    Ok(Json(result))
}

/// Handles `POST /api/v1/backup/remote/restore`.
pub(super) async fn restore_remote_snapshot(
    State(state): State<Arc<GatewayState>>,
    Json(payload): Json<RemoteBackupRestorePayload>,
) -> ZevanResult<impl IntoResponse> {
    let result = tokio::spawn(service::restore_snapshot(state, payload))
        .await
        .map_err(|e| crate::error::ZevanError::Internal(e.to_string()))??;
    Ok(Json(result))
}

/// Handles `DELETE /api/v1/backup/remote/snapshots/{name}`.
pub(super) async fn delete_remote_snapshot(
    State(state): State<Arc<GatewayState>>,
    Path(name): Path<String>,
) -> ZevanResult<impl IntoResponse> {
    let result = service::delete_snapshot(&state, &name).await?;
    Ok(Json(result))
}

#[cfg(test)]
mod tests {
    use axum::{
        body::{Body, to_bytes},
        http::{Method, Request, StatusCode},
    };
    use serde_json::{Value, json};
    use tower::ServiceExt;

    use crate::{api::admin_api_routes, config::DataPaths, state::GatewayState};

    async fn send_json(
        app: &axum::Router,
        method: Method,
        uri: &str,
        body: Option<Value>,
    ) -> (StatusCode, Value) {
        let mut req = Request::builder().method(method).uri(uri);
        let req_body = if let Some(v) = body {
            req = req.header("content-type", "application/json");
            Body::from(serde_json::to_vec(&v).unwrap())
        } else {
            Body::empty()
        };
        let resp = app
            .clone()
            .oneshot(req.body(req_body).unwrap())
            .await
            .unwrap();
        let st = resp.status();
        let bytes = to_bytes(resp.into_body(), usize::MAX).await.unwrap();
        (st, serde_json::from_slice(&bytes).unwrap())
    }

    #[tokio::test]
    async fn remote_backup_config_api_redacts_secrets_and_never_writes_plaintext_to_config_json() {
        let dir = tempfile::tempdir().unwrap();
        let paths = DataPaths::from_root(dir.path().to_path_buf());
        let state = GatewayState::initialize_with_executable(paths.clone(), None).unwrap();
        let app = admin_api_routes().with_state(state.clone());

        let secret_pass = "super-secret-dav-pass-7788";
        let secret_s3 = "super-secret-s3-key-9900";
        let secret_gh = "test-pat-value-5566";
        let secret_phrase = "e2e-passphrase-1122";

        let (st, saved) = send_json(
            &app,
            Method::PUT,
            "/backup/remote/config",
            Some(json!({
                "enabled": true,
                "provider": "s3",
                "schedule": "daily",
                "keepCount": 10,
                "includeSkills": true,
                "encrypt": true,
                "redactSecrets": true,
                "webdav": { "url": "https://dav.example.com", "username": "alice", "basePath": "/zevan" },
                "s3": {
                    "endpoint": "https://r2.example.com",
                    "region": "auto",
                    "bucket": "zevan-bak",
                    "prefix": "snapshots/",
                    "accessKeyId": "test-access-key",
                    "pathStyle": true
                },
                "github": { "owner": "alice", "repo": "private-bak", "branch": "main", "path": "bak" },
                "password": secret_pass,
                "secretKey": secret_s3,
                "token": secret_gh,
                "passphrase": secret_phrase
            })),
        )
        .await;
        assert_eq!(st, StatusCode::OK);
        assert_eq!(saved["hasPassword"], true);
        assert_eq!(saved["hasSecretKey"], true);
        assert_eq!(saved["hasToken"], true);
        assert_eq!(saved["hasPassphrase"], true);

        // GET response must never contain raw secret values
        let (st_get, fetched) = send_json(&app, Method::GET, "/backup/remote/config", None).await;
        assert_eq!(st_get, StatusCode::OK);
        let fetched_text = serde_json::to_string(&fetched).unwrap();
        for secret in [secret_pass, secret_s3, secret_gh, secret_phrase] {
            assert!(
                !fetched_text.contains(secret),
                "GET config leaked raw secret `{secret}`"
            );
        }

        // config.json on disk must contain zero plaintext secrets
        let disk_config = std::fs::read_to_string(&paths.config_file).unwrap();
        for secret in [secret_pass, secret_s3, secret_gh, secret_phrase] {
            assert!(
                !disk_config.contains(secret),
                "config.json leaked raw secret `{secret}`"
            );
        }

        // Legacy PUT with schedule="daily" populates new schedule & runtime status fields
        assert_eq!(fetched["scheduleEnabled"], true);
        assert_eq!(fetched["scheduleKind"], "daily");
        assert_eq!(fetched["scheduleTime"], "02:00");
        assert_eq!(fetched["scheduleWeekday"], 7);
        assert_eq!(fetched["scheduleIntervalHours"], 12);
        assert_eq!(fetched["autoSyncEnabled"], false);
        assert_eq!(fetched["autoSyncDebounceMinutes"], 5);
        assert_eq!(fetched["lastSyncStatus"], "idle");
        assert!(fetched["lastSyncAt"].is_null());
        assert!(fetched["lastSyncTrigger"].is_null());
        assert!(fetched["lastSyncError"].is_null());
        assert!(fetched["nextScheduledAt"].is_string());
        assert!(fetched["pendingAutoSyncAt"].is_null());

        state.shutdown_ct.cancel();
    }

    #[tokio::test]
    async fn remote_backup_validation_and_mutation_debounce_end_to_end() {
        use axum::{Router, routing::any};
        use chrono::Duration as ChronoDuration;
        use std::sync::{
            Arc,
            atomic::{AtomicBool, AtomicUsize, Ordering},
        };

        let dir = tempfile::tempdir().unwrap();
        let paths = DataPaths::from_root(dir.path().to_path_buf());
        let state = GatewayState::initialize_with_executable(paths.clone(), None).unwrap();
        let app = admin_api_routes().with_state(state.clone());

        // Reject invalid debounce, time, weekday, and interval values
        for bad_patch in [
            json!({ "autoSyncDebounceMinutes": 7 }),
            json!({ "scheduleTime": "25:00" }),
            json!({ "scheduleWeekday": 0 }),
            json!({ "scheduleIntervalHours": 3 }),
        ] {
            let mut body = json!({
                "enabled": true,
                "provider": "webdav",
                "keepCount": 5,
                "webdav": { "url": "http://127.0.0.1:1", "username": "u", "basePath": "/bak" }
            });
            for (k, v) in bad_patch.as_object().unwrap() {
                body.as_object_mut().unwrap().insert(k.clone(), v.clone());
            }
            let (st, _) = send_json(&app, Method::PUT, "/backup/remote/config", Some(body)).await;
            assert_eq!(st, StatusCode::BAD_REQUEST);
        }

        // Start a minimal in-process mock WebDAV server
        let uploads = Arc::new(AtomicUsize::new(0));
        let upload_notify = Arc::new(tokio::sync::Notify::new());
        let fail_mode = Arc::new(AtomicBool::new(false));
        let up_cnt = Arc::clone(&uploads);
        let up_notify = Arc::clone(&upload_notify);
        let fail_flag = Arc::clone(&fail_mode);
        let secret_pw = "mock-dav-secret-9911";
        let dav_app = Router::new().fallback(any(move |req: Request<Body>| {
            let up_cnt = Arc::clone(&up_cnt);
            let up_notify = Arc::clone(&up_notify);
            let fail_flag = Arc::clone(&fail_flag);
            async move {
                if fail_flag.load(Ordering::SeqCst) {
                    return (
                        StatusCode::UNAUTHORIZED,
                        format!("auth failed for password={secret_pw}"),
                    );
                }
                match req.method().as_str() {
                    "MKCOL" => (StatusCode::CREATED, String::new()),
                    "PUT" => {
                        up_cnt.fetch_add(1, Ordering::SeqCst);
                        up_notify.notify_one();
                        (StatusCode::CREATED, String::new())
                    }
                    "PROPFIND" => (
                        StatusCode::MULTI_STATUS,
                        r#"<?xml version="1.0"?><d:multistatus xmlns:d="DAV:"></d:multistatus>"#
                            .to_string(),
                    ),
                    _ => (StatusCode::OK, String::new()),
                }
            }
        }));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let dav_addr = listener.local_addr().unwrap();
        let dav_task = tokio::spawn(async move {
            let _ = axum::serve(listener, dav_app).await;
        });

        // Configure auto-sync + weekly schedule
        let (st_put, saved) = send_json(
            &app,
            Method::PUT,
            "/backup/remote/config",
            Some(json!({
                "enabled": true,
                "provider": "webdav",
                "autoSyncEnabled": true,
                "autoSyncDebounceMinutes": 2,
                "scheduleEnabled": true,
                "scheduleKind": "weekly",
                "scheduleTime": "03:30",
                "scheduleWeekday": 1,
                "scheduleIntervalHours": 6,
                "keepCount": 5,
                "webdav": {
                    "url": format!("http://{dav_addr}"),
                    "username": "alice",
                    "basePath": "/zevan"
                },
                "password": secret_pw
            })),
        )
        .await;
        assert_eq!(st_put, StatusCode::OK);
        assert_eq!(saved["schedule"], "weekly");
        assert_eq!(saved["scheduleEnabled"], true);
        assert_eq!(saved["autoSyncEnabled"], true);
        assert!(saved["nextScheduledAt"].is_string());

        // Shorten debounce for deterministic fast test and trigger 3 rapid mutations
        state
            .remote_backup_sync
            .set_debounce_override(Some(ChronoDuration::milliseconds(80)));
        state.spawn_background_tasks(state.shutdown_ct.clone());

        for idx in 0..3 {
            let (st_proj, _) = send_json(
                &app,
                Method::POST,
                "/projects",
                Some(json!({
                    "id": format!("proj-{idx}"),
                    "name": format!("Proj {idx}"),
                    "root": dir.path().to_string_lossy()
                })),
            )
            .await;
            assert_eq!(st_proj, StatusCode::OK);
        }

        let (_, pending_view) = send_json(&app, Method::GET, "/backup/remote/config", None).await;
        assert!(pending_view["pendingAutoSyncAt"].is_string());

        // Wait for debounced auto-sync to fire exactly once
        tokio::time::timeout(std::time::Duration::from_secs(2), upload_notify.notified())
            .await
            .expect("debounced auto-sync upload did not fire");
        assert!(
            tokio::time::timeout(
                std::time::Duration::from_millis(120),
                upload_notify.notified(),
            )
            .await
            .is_err(),
            "debounced auto-sync fired more than once"
        );
        assert_eq!(uploads.load(Ordering::SeqCst), 1);

        let (_, ok_view) = send_json(&app, Method::GET, "/backup/remote/config", None).await;
        assert_eq!(ok_view["lastSyncTrigger"], "auto");
        assert_eq!(ok_view["lastSyncStatus"], "ok");
        assert!(ok_view["lastSyncAt"].is_string());
        assert!(ok_view["lastSyncError"].is_null());
        assert!(ok_view["pendingAutoSyncAt"].is_null());
        let first_ok_at = ok_view["lastSyncAt"].as_str().unwrap().to_string();

        // Trigger a failing manual upload and verify secret is scrubbed and lastSyncAt preserved
        fail_mode.store(true, Ordering::SeqCst);
        let (st_fail, _) = send_json(&app, Method::POST, "/backup/remote/upload", None).await;
        assert_ne!(st_fail, StatusCode::OK);

        let (_, err_view) = send_json(&app, Method::GET, "/backup/remote/config", None).await;
        assert_eq!(err_view["lastSyncStatus"], "error");
        assert_eq!(err_view["lastSyncTrigger"], "manual");
        assert_eq!(err_view["lastSyncAt"], first_ok_at);
        let err_msg = err_view["lastSyncError"].as_str().unwrap();
        assert!(!err_msg.contains(secret_pw), "secret leaked: {err_msg}");

        state.shutdown_ct.cancel();
        dav_task.abort();
    }

    #[tokio::test]
    async fn remote_backup_test_endpoint_supports_stateless_draft_without_persisting() {
        use axum::{Router, routing::any};
        use base64::Engine;
        use std::sync::{Arc, Mutex};

        let dir = tempfile::tempdir().unwrap();
        let paths = DataPaths::from_root(dir.path().to_path_buf());
        let state = GatewayState::initialize_with_executable(paths.clone(), None).unwrap();
        let app = admin_api_routes().with_state(state.clone());

        let mock_dav = |seen: Arc<Mutex<Vec<Option<String>>>>| {
            Router::new().fallback(any(move |req: Request<Body>| {
                let seen = Arc::clone(&seen);
                async move {
                    let auth = req
                        .headers()
                        .get("authorization")
                        .and_then(|v| v.to_str().ok())
                        .map(String::from);
                    seen.lock().unwrap().push(auth);
                    (
                        StatusCode::MULTI_STATUS,
                        r#"<?xml version="1.0"?><d:multistatus xmlns:d="DAV:"></d:multistatus>"#,
                    )
                }
            }))
        };

        let saved_seen = Arc::new(Mutex::new(Vec::new()));
        let draft_seen = Arc::new(Mutex::new(Vec::new()));
        let l1 = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let saved_addr = l1.local_addr().unwrap();
        let s1 = tokio::spawn(async move {
            let _ = axum::serve(l1, mock_dav(saved_seen)).await;
        });
        let l2 = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let draft_addr = l2.local_addr().unwrap();
        let draft_seen_ref = Arc::clone(&draft_seen);
        let s2 = tokio::spawn(async move {
            let _ = axum::serve(l2, mock_dav(draft_seen_ref)).await;
        });

        let (st_put, _) = send_json(
            &app,
            Method::PUT,
            "/backup/remote/config",
            Some(json!({
                "enabled": true,
                "provider": "webdav",
                "keepCount": 5,
                "webdav": { "url": format!("http://{saved_addr}"), "username": "alice", "basePath": "/saved" },
                "password": "stored-password"
            })),
        )
        .await;
        assert_eq!(st_put, StatusCode::OK);
        let config_before = std::fs::read(&paths.config_file).unwrap();

        // Empty body, null, and {} all fall back to stored configuration
        for raw_body in ["", "null", "{}"] {
            let req = Request::builder()
                .method(Method::POST)
                .uri("/backup/remote/test")
                .header("content-type", "application/json")
                .body(Body::from(raw_body))
                .unwrap();
            let resp = app.clone().oneshot(req).await.unwrap();
            assert_eq!(resp.status(), StatusCode::OK, "raw_body={raw_body}");
        }

        // Draft with empty password tests draft URL using stored password without persisting
        let (st_draft_stored_pw, res1) = send_json(
            &app,
            Method::POST,
            "/backup/remote/test",
            Some(json!({
                "enabled": true,
                "provider": "webdav",
                "keepCount": 5,
                "webdav": { "url": format!("http://{draft_addr}"), "username": "alice", "basePath": "/draft" },
                "password": ""
            })),
        )
        .await;
        assert_eq!(st_draft_stored_pw, StatusCode::OK);
        assert_eq!(res1["ok"], true);

        // Draft with explicit password overrides in memory only
        let (st_draft_new_pw, res2) = send_json(
            &app,
            Method::POST,
            "/backup/remote/test",
            Some(json!({
                "enabled": true,
                "provider": "webdav",
                "keepCount": 5,
                "webdav": { "url": format!("http://{draft_addr}"), "username": "bob", "basePath": "/draft" },
                "password": "draft-password"
            })),
        )
        .await;
        assert_eq!(st_draft_new_pw, StatusCode::OK);
        assert_eq!(res2["ok"], true);

        let expected_stored = format!(
            "Basic {}",
            base64::engine::general_purpose::STANDARD.encode("alice:stored-password")
        );
        let expected_draft = format!(
            "Basic {}",
            base64::engine::general_purpose::STANDARD.encode("bob:draft-password")
        );
        let auths = draft_seen.lock().unwrap().clone();
        assert!(auths.contains(&Some(expected_stored)));
        assert!(auths.contains(&Some(expected_draft)));

        // Stored config file and GET view remain completely untouched
        assert_eq!(std::fs::read(&paths.config_file).unwrap(), config_before);
        let (_, after) = send_json(&app, Method::GET, "/backup/remote/config", None).await;
        assert_eq!(after["webdav"]["url"], format!("http://{saved_addr}"));
        assert_eq!(after["webdav"]["username"], "alice");

        // Malformed JSON returns 400
        let bad_req = Request::builder()
            .method(Method::POST)
            .uri("/backup/remote/test")
            .header("content-type", "application/json")
            .body(Body::from("{invalid"))
            .unwrap();
        assert_eq!(
            app.clone().oneshot(bad_req).await.unwrap().status(),
            StatusCode::BAD_REQUEST
        );

        state.shutdown_ct.cancel();
        s1.abort();
        s2.abort();
    }
}
