//! One-click client setup and configuration snapshot management endpoints.

use std::sync::Arc;

use axum::{
    Json,
    extract::{Path, Query, State},
    response::IntoResponse,
};
use serde::Deserialize;

use crate::{
    client_setup::{
        ClientEnv, apply_client_config, clear_client_snapshots, delete_client_snapshot,
        get_client_snapshot_content, list_client_snapshots, preview_client_config,
        probe_all_clients_status, restore_client_snapshot,
    },
    config::{ConfigSnapshot, EntryToken},
    error::{ZevanError, ZevanResult},
    state::GatewayState,
};

use super::dto;

#[derive(Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub(super) struct ApplyClientPayload {
    // Entry token identifier
    #[cfg_attr(test, ts(optional = nullable))]
    token_id: Option<String>,
    // Entry token name
    #[cfg_attr(test, ts(optional = nullable))]
    token_name: Option<String>,
    // Target client config file path
    #[cfg_attr(test, ts(optional = nullable))]
    target_path: Option<String>,
    // Legacy server keys to archive
    #[serde(default)]
    #[cfg_attr(test, ts(as = "Option<Vec<String>>", optional))]
    archive_upstreams: Vec<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct SnapshotsQuery {
    // Optional client filter
    client: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct SnapshotContentQuery {
    // Return unredacted plaintext content when true
    #[serde(default)]
    include_secrets: bool,
}

/// Redacts snapshot content view fields according to the query toggle.
fn apply_snapshot_content_redaction(
    view: &mut crate::client_setup::SnapshotContentView,
    include_secrets: bool,
) {
    if include_secrets || view.binary {
        return;
    }
    view.snapshot_content = view
        .snapshot_content
        .as_deref()
        .map(zevan_import::redact_config_text);
    view.current_content = view
        .current_content
        .as_deref()
        .map(zevan_import::redact_config_text);
    view.restored_preview_content = view
        .restored_preview_content
        .as_deref()
        .map(zevan_import::redact_config_text);
}

/// Runs blocking client config and snapshot disk I/O on the blocking thread pool.
async fn run_client_io<T, F>(f: F) -> ZevanResult<T>
where
    T: Send + 'static,
    F: FnOnce() -> ZevanResult<T> + Send + 'static,
{
    tokio::task::spawn_blocking(f)
        .await
        .map_err(|err| ZevanError::Internal(format!("client config task aborted: {err}")))?
}

/// Probes connection status for all preset MCP clients.
pub(super) async fn get_clients_status(
    State(state): State<Arc<GatewayState>>,
) -> ZevanResult<impl IntoResponse> {
    let snap = state.current_snapshot();
    let mcp_base_url = state.effective_mcp_base_url(&snap);
    let items = run_client_io(move || {
        let env = ClientEnv::detect()?;
        Ok(probe_all_clients_status(&snap, &env))
    })
    .await?;
    Ok(Json(dto::ClientsStatusResponse {
        mcp_base_url,
        items,
    }))
}

/// Resolves the entry token used for a client setup operation.
fn resolve_client_entry_token<'a>(
    snap: &'a ConfigSnapshot,
    payload: &ApplyClientPayload,
) -> ZevanResult<&'a EntryToken> {
    let lookup_name = payload
        .token_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .or_else(|| {
            payload
                .token_name
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
        })
        .ok_or_else(|| ZevanError::Validation("entry token must be specified".into()))?;

    snap.config
        .data
        .entry_tokens
        .iter()
        .find(|t| t.name.trim().eq_ignore_ascii_case(lookup_name))
        .ok_or_else(|| ZevanError::NotFound(format!("entry token `{lookup_name}` not found")))
}

/// Previews one-click client setup changes without writing to disk.
pub(super) async fn preview_client(
    State(state): State<Arc<GatewayState>>,
    Path(client): Path<String>,
    Json(payload): Json<ApplyClientPayload>,
) -> ZevanResult<impl IntoResponse> {
    let snap = state.current_snapshot();
    let token = resolve_client_entry_token(&snap, &payload)?.token.clone();
    let mcp_url = state.effective_mcp_base_url(&snap);
    let target_path = payload.target_path;
    let archive_upstreams = payload.archive_upstreams;
    let result = run_client_io(move || {
        let env = ClientEnv::detect()?;
        preview_client_config(
            &snap,
            &client,
            target_path.as_deref(),
            &mcp_url,
            &token,
            &archive_upstreams,
            &env,
        )
    })
    .await?;

    Ok(Json(dto::PreviewClientResponse {
        ok: true,
        client: result.client,
        target_path: result.target_path,
        file_exists: result.file_exists,
        zevan_configured: result.zevan_configured,
        up_to_date: result.up_to_date,
        reusable_old_mcps: result.reusable_old_mcps,
    }))
}

/// Applies one-click gateway configuration to the target client.
pub(super) async fn apply_client(
    State(state): State<Arc<GatewayState>>,
    Path(client): Path<String>,
    Json(payload): Json<ApplyClientPayload>,
) -> ZevanResult<impl IntoResponse> {
    let snap = state.current_snapshot();
    let token = resolve_client_entry_token(&snap, &payload)?.token.clone();
    let mcp_url = state.effective_mcp_base_url(&snap);
    let backups_dir = state.paths.backups_dir.clone();
    let target_path = payload.target_path;
    let archive_upstreams = payload.archive_upstreams;
    let result = run_client_io(move || {
        let env = ClientEnv::detect()?;
        apply_client_config(
            &backups_dir,
            &client,
            target_path.as_deref(),
            &mcp_url,
            &token,
            &archive_upstreams,
            &env,
        )
    })
    .await?;

    Ok(Json(dto::ApplyClientResponse {
        ok: true,
        client: result.client,
        target_path: result.target_path,
        snapshot: result.snapshot,
        zevan_configured: result.zevan_configured,
        archived_upstreams: result.archived_upstreams,
        unchanged: result.unchanged,
    }))
}

/// Lists client configuration backup snapshots.
pub(super) async fn get_client_snapshots(
    State(state): State<Arc<GatewayState>>,
    Query(query): Query<SnapshotsQuery>,
) -> ZevanResult<impl IntoResponse> {
    let backups_dir = state.paths.backups_dir.clone();
    let client = query.client;
    let items = run_client_io(move || {
        let env = ClientEnv::detect()?;
        list_client_snapshots(&backups_dir, client.as_deref(), &env)
    })
    .await?;
    Ok(Json(dto::ClientSnapshotsListResponse { items }))
}

/// Reads a single snapshot and compares it against the current client file.
pub(super) async fn get_snapshot_content(
    State(state): State<Arc<GatewayState>>,
    Path(id): Path<String>,
    Query(query): Query<SnapshotContentQuery>,
) -> ZevanResult<impl IntoResponse> {
    let backups_dir = state.paths.backups_dir.clone();
    let include_secrets = query.include_secrets;
    let view = run_client_io(move || {
        let env = ClientEnv::detect()?;
        let mut view = get_client_snapshot_content(&backups_dir, &id, &env)?;
        apply_snapshot_content_redaction(&mut view, include_secrets);
        Ok(view)
    })
    .await?;
    Ok(Json(view))
}

/// Deletes a single client configuration snapshot.
pub(super) async fn delete_snapshot(
    State(state): State<Arc<GatewayState>>,
    Path(id): Path<String>,
) -> ZevanResult<impl IntoResponse> {
    let backups_dir = state.paths.backups_dir.clone();
    let result = run_client_io(move || delete_client_snapshot(&backups_dir, &id)).await?;
    Ok(Json(dto::DeleteSnapshotsResponse {
        ok: true,
        deleted_count: result.deleted_count,
        id: result.id,
    }))
}

/// Clears all snapshots or those belonging to a specific client.
pub(super) async fn clear_snapshots(
    State(state): State<Arc<GatewayState>>,
    Query(query): Query<SnapshotsQuery>,
) -> ZevanResult<impl IntoResponse> {
    let backups_dir = state.paths.backups_dir.clone();
    let client = query.client;
    let result =
        run_client_io(move || clear_client_snapshots(&backups_dir, client.as_deref())).await?;
    Ok(Json(dto::DeleteSnapshotsResponse {
        ok: true,
        deleted_count: result.deleted_count,
        id: None,
    }))
}

/// Restores a client configuration file from a snapshot.
pub(super) async fn restore_snapshot(
    State(state): State<Arc<GatewayState>>,
    Path(id): Path<String>,
) -> ZevanResult<impl IntoResponse> {
    let backups_dir = state.paths.backups_dir.clone();
    let result = run_client_io(move || {
        let env = ClientEnv::detect()?;
        restore_client_snapshot(&backups_dir, &id, &env)
    })
    .await?;
    Ok(Json(dto::RestoreSnapshotResponse {
        ok: true,
        restored_id: result.restored_id,
        client: result.client,
        target_path: result.target_path,
        removed_file: result.removed_file,
        pre_restore_snapshot_id: result.pre_restore_snapshot_id,
        already_matched: result.already_matched,
        reused_existing_backup: result.reused_existing_backup,
        backup_created: result.backup_created,
    }))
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

    /// Verifies 404 handling and delete/clear contracts on snapshot admin routes.
    #[tokio::test]
    async fn snapshot_admin_routes_enforce_404_and_delete_clear_contract() {
        let dir = tempfile::tempdir().unwrap();
        let paths = DataPaths::from_root(dir.path().to_path_buf());
        let state = GatewayState::initialize_with_executable(paths, None).expect("init state");
        let app = admin_api_routes().with_state(state.clone());

        // Seed a mock snapshot index entry for route deletion checks
        let idx_path = state
            .paths
            .backups_dir
            .join("client-configs")
            .join("index.json");
        std::fs::create_dir_all(idx_path.parent().expect("parent")).expect("mkdir");
        let seed = json!([
            {
                "id": "snap-api-1",
                "client": "cursor",
                "targetPath": "C:/mock/.cursor/mcp.json",
                "backupFile": null,
                "existedBefore": false,
                "sha256Before": "",
                "createdAt": 1700000000001i64,
                "archivedUpstreams": [],
                "serverKey": "zevan",
                "kind": "apply"
            },
            {
                "id": "snap-api-2",
                "client": "zcode",
                "targetPath": "C:/mock/.zcode/cli/config.json",
                "backupFile": null,
                "existedBefore": false,
                "sha256Before": "",
                "createdAt": 1700000000002i64,
                "archivedUpstreams": [],
                "serverKey": "zevan",
                "kind": "pre_restore"
            }
        ]);
        std::fs::write(&idx_path, serde_json::to_vec(&seed).expect("encode")).expect("write");

        // Non-existent snapshot returns 404
        let miss_req = Request::builder()
            .method(Method::GET)
            .uri("/clients/snapshots/not-found/content")
            .body(Body::empty())
            .expect("req");
        let miss_resp = app.clone().oneshot(miss_req).await.expect("resp");
        assert_eq!(miss_resp.status(), StatusCode::NOT_FOUND);

        // Single delete reports deleted count 1
        let del_req = Request::builder()
            .method(Method::DELETE)
            .uri("/clients/snapshots/snap-api-1")
            .body(Body::empty())
            .expect("req");
        let del_resp = app.clone().oneshot(del_req).await.expect("resp");
        assert_eq!(del_resp.status(), StatusCode::OK);
        let del_body: Value = serde_json::from_slice(
            &to_bytes(del_resp.into_body(), usize::MAX)
                .await
                .expect("bytes"),
        )
        .expect("json");
        assert_eq!(del_body["deletedCount"], 1);
        assert_eq!(del_body["id"], "snap-api-1");

        // Client-scoped clear reports deleted count 1
        let clr_req = Request::builder()
            .method(Method::DELETE)
            .uri("/clients/snapshots?client=zcode")
            .body(Body::empty())
            .expect("req");
        let clr_resp = app.clone().oneshot(clr_req).await.expect("resp");
        assert_eq!(clr_resp.status(), StatusCode::OK);
        let clr_body: Value = serde_json::from_slice(
            &to_bytes(clr_resp.into_body(), usize::MAX)
                .await
                .expect("bytes"),
        )
        .expect("json");
        assert_eq!(clr_body["deletedCount"], 1);
    }

    /// Verifies token and path-whitelist guards on the client preview route.
    #[tokio::test]
    async fn preview_client_route_enforces_token_and_whitelist_guards() {
        use crate::config::{AppConfig, EntryToken, save_versioned_json};

        let dir = tempfile::tempdir().unwrap();
        let paths = DataPaths::from_root(dir.path().to_path_buf());
        paths.ensure_dirs().unwrap();
        let mut cfg = AppConfig::generate_default();
        cfg.entry_tokens.push(EntryToken {
            name: "Cursor".into(),
            token: "zv_ent_cursor_preview_test".into(),
            agent: None,
            client_kind: Some("cursor".into()),
            color: None,
        });
        save_versioned_json(&paths.config_file, &paths.backups_dir, "config", None, &cfg)
            .expect("save cfg");
        let state = GatewayState::initialize_with_executable(paths, None).expect("init state");
        let app = admin_api_routes().with_state(state);

        // Missing token parameter returns 400
        let missing_tok_req = Request::builder()
            .method(Method::POST)
            .uri("/clients/cursor/preview")
            .header("content-type", "application/json")
            .body(Body::from(json!({}).to_string()))
            .expect("req");
        let missing_tok_resp = app.clone().oneshot(missing_tok_req).await.expect("resp");
        assert_eq!(missing_tok_resp.status(), StatusCode::BAD_REQUEST);

        // Unknown token returns 404
        let unknown_tok_req = Request::builder()
            .method(Method::POST)
            .uri("/clients/cursor/preview")
            .header("content-type", "application/json")
            .body(Body::from(json!({ "tokenId": "not-exist" }).to_string()))
            .expect("req");
        let unknown_tok_resp = app.clone().oneshot(unknown_tok_req).await.expect("resp");
        assert_eq!(unknown_tok_resp.status(), StatusCode::NOT_FOUND);

        // Path outside whitelist returns 400
        let outside_path = dir
            .path()
            .join("outside.json")
            .to_string_lossy()
            .to_string();
        let evil_req = Request::builder()
            .method(Method::POST)
            .uri("/clients/cursor/preview")
            .header("content-type", "application/json")
            .body(Body::from(
                json!({
                    "tokenId": "Cursor",
                    "targetPath": outside_path,
                })
                .to_string(),
            ))
            .expect("req");
        let evil_resp = app.clone().oneshot(evil_req).await.expect("resp");
        assert_eq!(evil_resp.status(), StatusCode::BAD_REQUEST);

        // Client without one-click apply support returns 400
        let unsupported_req = Request::builder()
            .method(Method::POST)
            .uri("/clients/dsh/preview")
            .header("content-type", "application/json")
            .body(Body::from(json!({ "tokenId": "Cursor" }).to_string()))
            .expect("req");
        let unsupported_resp = app.oneshot(unsupported_req).await.expect("resp");
        assert_eq!(unsupported_resp.status(), StatusCode::BAD_REQUEST);
    }

    /// Verifies snapshot content redacts secrets by default and preserves plaintext when includeSecrets is true.
    #[test]
    fn snapshot_content_redacts_by_default_and_preserves_plaintext_when_requested() {
        let dir = tempfile::tempdir().unwrap();
        let backups_dir = dir.path().join("backups");
        let env = crate::client_setup::ClientEnv {
            home_dir: dir.path().join("home"),
            app_data_dir: dir.path().join("appdata"),
        };
        let target = env.home_dir.join(".cursor").join("mcp.json");
        std::fs::create_dir_all(target.parent().unwrap()).unwrap();
        std::fs::write(
            &target,
            r#"{
  "mcpServers": {
    "zevan": {
      "url": "http://127.0.0.1:18765/gateway",
      "headers": { "Authorization": "Bearer zv_ent_current_secret_99" }
    }
  }
}"#,
        )
        .unwrap();

        let snap_dir = backups_dir.join("client-configs");
        std::fs::create_dir_all(&snap_dir).unwrap();
        std::fs::write(
            snap_dir.join("snap-redact.bak"),
            r#"{
  "mcpServers": {
    "demo": {
      "url": "https://alice:snap_pw_secret@mcp.example.com/sse?api_key=snap_key_secret",
      "headers": {
        "Authorization": "Bearer zv_ent_old_secret_11",
        "X-Keep": "${env:KEEP_TOKEN}"
      }
    }
  }
}"#,
        )
        .unwrap();
        std::fs::write(
            snap_dir.join("index.json"),
            json!([
                {
                    "id": "snap-redact",
                    "client": "cursor",
                    "targetPath": target.to_string_lossy().to_string(),
                    "backupFile": "snap-redact.bak",
                    "existedBefore": true,
                    "sha256Before": "abc",
                    "createdAt": 1700000000001i64,
                    "archivedUpstreams": [],
                    "serverKey": "zevan",
                    "kind": "apply"
                }
            ])
            .to_string(),
        )
        .unwrap();

        let mut masked =
            crate::client_setup::get_client_snapshot_content(&backups_dir, "snap-redact", &env)
                .expect("read snapshot");
        let mut plain = masked.clone();
        super::apply_snapshot_content_redaction(&mut masked, false);
        super::apply_snapshot_content_redaction(&mut plain, true);

        let masked_snap = masked.snapshot_content.as_deref().unwrap();
        let masked_cur = masked.current_content.as_deref().unwrap();
        assert!(!masked_snap.contains("snap_pw_secret"));
        assert!(!masked_snap.contains("snap_key_secret"));
        assert!(!masked_snap.contains("zv_ent_old_secret_11"));
        assert!(masked_snap.contains("${env:KEEP_TOKEN}"));
        assert!(masked_snap.contains("Bearer ••••••••"));
        assert!(!masked_cur.contains("zv_ent_current_secret_99"));
        assert!(masked_cur.contains("Bearer ••••••••"));

        let plain_snap = plain.snapshot_content.as_deref().unwrap();
        let plain_cur = plain.current_content.as_deref().unwrap();
        assert!(plain_snap.contains("zv_ent_old_secret_11"));
        assert!(plain_cur.contains("zv_ent_current_secret_99"));
    }
}
