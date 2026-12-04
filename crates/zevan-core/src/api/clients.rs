//! 客户端一键写入接入与配置快照管理接口

use std::sync::Arc;

use axum::{
    Json,
    extract::{Path, Query, State},
    response::IntoResponse,
};
use serde::Deserialize;
use serde_json::json;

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

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct ApplyClientPayload {
    // 入口令牌标识
    token_id: Option<String>,
    // 入口令牌名称
    token_name: Option<String>,
    // 目标配置文件路径
    target_path: Option<String>,
    // 需归档旧服务键名列表
    #[serde(default)]
    archive_upstreams: Vec<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct SnapshotsQuery {
    // 可选客户端筛选
    client: Option<String>,
}

/// 探测全部预设客户端接入状态
pub(super) async fn get_clients_status(
    State(state): State<Arc<GatewayState>>,
) -> ZevanResult<impl IntoResponse> {
    let snap = state.current_snapshot();
    let mcp_base_url = state.effective_mcp_base_url(&snap);
    let env = ClientEnv::detect()?;
    let items = probe_all_clients_status(&snap, &env);
    Ok(Json(json!({
        "mcpBaseUrl": mcp_base_url,
        "items": items,
    })))
}

/// 解析客户端操作使用的入口令牌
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
        .ok_or_else(|| ZevanError::Validation("请指定要写入的入口令牌".into()))?;

    snap.config
        .data
        .entry_tokens
        .iter()
        .find(|t| t.name.trim().eq_ignore_ascii_case(lookup_name))
        .ok_or_else(|| ZevanError::NotFound(format!("未找到入口令牌 `{lookup_name}`")))
}

/// 只读预检指定客户端一键接入状态
pub(super) async fn preview_client(
    State(state): State<Arc<GatewayState>>,
    Path(client): Path<String>,
    Json(payload): Json<ApplyClientPayload>,
) -> ZevanResult<impl IntoResponse> {
    let snap = state.current_snapshot();
    let entry_token = resolve_client_entry_token(&snap, &payload)?;
    let mcp_url = state.effective_mcp_base_url(&snap);
    let env = ClientEnv::detect()?;
    let result = preview_client_config(
        &snap,
        &client,
        payload.target_path.as_deref(),
        &mcp_url,
        &entry_token.token,
        &payload.archive_upstreams,
        &env,
    )?;

    Ok(Json(json!({
        "ok": true,
        "client": result.client,
        "targetPath": result.target_path,
        "fileExists": result.file_exists,
        "zevanConfigured": result.zevan_configured,
        "upToDate": result.up_to_date,
        "reusableOldMcps": result.reusable_old_mcps,
    })))
}

/// 执行指定客户端配置一键写入
pub(super) async fn apply_client(
    State(state): State<Arc<GatewayState>>,
    Path(client): Path<String>,
    Json(payload): Json<ApplyClientPayload>,
) -> ZevanResult<impl IntoResponse> {
    let snap = state.current_snapshot();
    let entry_token = resolve_client_entry_token(&snap, &payload)?;

    let mcp_url = state.effective_mcp_base_url(&snap);
    let env = ClientEnv::detect()?;
    let result = apply_client_config(
        &state.paths.backups_dir,
        &client,
        payload.target_path.as_deref(),
        &mcp_url,
        &entry_token.token,
        &payload.archive_upstreams,
        &env,
    )?;

    Ok(Json(json!({
        "ok": true,
        "client": result.client,
        "targetPath": result.target_path,
        "snapshot": result.snapshot,
        "zevanConfigured": result.zevan_configured,
        "archivedUpstreams": result.archived_upstreams,
        "unchanged": result.unchanged,
    })))
}

/// 查询客户端配置备份快照列表
pub(super) async fn get_client_snapshots(
    State(state): State<Arc<GatewayState>>,
    Query(query): Query<SnapshotsQuery>,
) -> ZevanResult<impl IntoResponse> {
    let env = ClientEnv::detect()?;
    let items = list_client_snapshots(&state.paths.backups_dir, query.client.as_deref(), &env)?;
    Ok(Json(json!({ "items": items })))
}

/// 读取单条快照内容与当前文件对比数据
pub(super) async fn get_snapshot_content(
    State(state): State<Arc<GatewayState>>,
    Path(id): Path<String>,
) -> ZevanResult<impl IntoResponse> {
    let env = ClientEnv::detect()?;
    let view = get_client_snapshot_content(&state.paths.backups_dir, &id, &env)?;
    Ok(Json(view))
}

/// 删除单条客户端配置快照
pub(super) async fn delete_snapshot(
    State(state): State<Arc<GatewayState>>,
    Path(id): Path<String>,
) -> ZevanResult<impl IntoResponse> {
    let result = delete_client_snapshot(&state.paths.backups_dir, &id)?;
    Ok(Json(json!({
        "ok": true,
        "deletedCount": result.deleted_count,
        "id": result.id,
    })))
}

/// 清空全部或指定客户端配置快照
pub(super) async fn clear_snapshots(
    State(state): State<Arc<GatewayState>>,
    Query(query): Query<SnapshotsQuery>,
) -> ZevanResult<impl IntoResponse> {
    let result = clear_client_snapshots(&state.paths.backups_dir, query.client.as_deref())?;
    Ok(Json(json!({
        "ok": true,
        "deletedCount": result.deleted_count,
    })))
}

/// 按快照标识执行客户端配置回退
pub(super) async fn restore_snapshot(
    State(state): State<Arc<GatewayState>>,
    Path(id): Path<String>,
) -> ZevanResult<impl IntoResponse> {
    let env = ClientEnv::detect()?;
    let result = restore_client_snapshot(&state.paths.backups_dir, &id, &env)?;
    Ok(Json(json!({
        "ok": true,
        "restoredId": result.restored_id,
        "client": result.client,
        "targetPath": result.target_path,
        "removedFile": result.removed_file,
        "preRestoreSnapshotId": result.pre_restore_snapshot_id,
        "alreadyMatched": result.already_matched,
        "reusedExistingBackup": result.reused_existing_backup,
        "backupCreated": result.backup_created,
    })))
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

    /// 校验快照管理路由的读写删除契约
    #[tokio::test]
    async fn snapshot_admin_routes_enforce_404_and_delete_clear_contract() {
        let dir = tempfile::tempdir().unwrap();
        let paths = DataPaths::from_root(dir.path().to_path_buf());
        let state = GatewayState::initialize_with_executable(paths, None).expect("init state");
        let app = admin_api_routes().with_state(state.clone());

        // 写入一条模拟索引记录供路由删除验证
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

        // 不存在快照返回 404
        let miss_req = Request::builder()
            .method(Method::GET)
            .uri("/clients/snapshots/not-found/content")
            .body(Body::empty())
            .expect("req");
        let miss_resp = app.clone().oneshot(miss_req).await.expect("resp");
        assert_eq!(miss_resp.status(), StatusCode::NOT_FOUND);

        // 单条删除应返回删除计数 1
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

        // 按客户端清空应返回删除计数 1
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

    /// 校验客户端只读预检路由参数与白名单守卫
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

        // 缺少令牌参数返回 400
        let missing_tok_req = Request::builder()
            .method(Method::POST)
            .uri("/clients/cursor/preview")
            .header("content-type", "application/json")
            .body(Body::from(json!({}).to_string()))
            .expect("req");
        let missing_tok_resp = app.clone().oneshot(missing_tok_req).await.expect("resp");
        assert_eq!(missing_tok_resp.status(), StatusCode::BAD_REQUEST);

        // 未知令牌返回 404
        let unknown_tok_req = Request::builder()
            .method(Method::POST)
            .uri("/clients/cursor/preview")
            .header("content-type", "application/json")
            .body(Body::from(json!({ "tokenId": "not-exist" }).to_string()))
            .expect("req");
        let unknown_tok_resp = app.clone().oneshot(unknown_tok_req).await.expect("resp");
        assert_eq!(unknown_tok_resp.status(), StatusCode::NOT_FOUND);

        // 非白名单路径返回 400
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

        // 不支持一键写入的客户端返回 400
        let unsupported_req = Request::builder()
            .method(Method::POST)
            .uri("/clients/dsh/preview")
            .header("content-type", "application/json")
            .body(Body::from(json!({ "tokenId": "Cursor" }).to_string()))
            .expect("req");
        let unsupported_resp = app.oneshot(unsupported_req).await.expect("resp");
        assert_eq!(unsupported_resp.status(), StatusCode::BAD_REQUEST);
    }
}
