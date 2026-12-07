//! 全局设置、开机自启与令牌轮换接口

use std::sync::Arc;

use axum::{Json, extract::State, response::IntoResponse};
use serde::Deserialize;

use crate::{
    config::{AppConfig, generate_random_token},
    error::{ZevanError, ZevanResult},
    state::GatewayState,
};

use super::{dto, save_and_reload_config};

/// 查询全局运行设置
pub(super) async fn get_settings(
    State(state): State<Arc<GatewayState>>,
) -> ZevanResult<impl IntoResponse> {
    let snap = state.current_snapshot();
    let seen_clients =
        super::run_store_read(&state.store, |s| s.list_distinct_client_names()).await?;
    let autostart = crate::desktop::query_autostart_status(state.desktop_executable.as_deref());
    Ok(Json(dto::SettingsResponse {
        revision: snap.config.revision.clone(),
        data_dir: state.paths.root.to_string_lossy().replace('\\', "/"),
        version: env!("CARGO_PKG_VERSION"),
        repository_url: env!("CARGO_PKG_REPOSITORY"),
        freeze_session_tools: snap.config.data.freeze_session_tools,
        frozen_pending_sessions: state.count_frozen_pending_sessions(),
        config: snap.config.data.clone(),
        seen_client_names: seen_clients,
        autostart,
    }))
}

/// 查询开机自启状态
pub(super) async fn get_autostart(State(state): State<Arc<GatewayState>>) -> impl IntoResponse {
    Json(crate::desktop::query_autostart_status(
        state.desktop_executable.as_deref(),
    ))
}

#[derive(Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub(super) struct UpdateAutostartPayload {
    enabled: bool,
}

/// 更新开机自启开关
pub(super) async fn update_autostart(
    State(state): State<Arc<GatewayState>>,
    Json(payload): Json<UpdateAutostartPayload>,
) -> ZevanResult<impl IntoResponse> {
    let status = crate::desktop::set_autostart_enabled(
        state.desktop_executable.as_deref(),
        payload.enabled,
    )?;
    Ok(Json(dto::UpdateAutostartResponse {
        ok: true,
        supported: status.supported,
        enabled: status.enabled,
        reason: status.reason,
    }))
}

#[derive(Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub(super) struct UpdateSettingsPayload {
    #[cfg_attr(test, ts(optional = nullable))]
    revision: Option<String>,
    #[cfg_attr(test, ts(as = "AppConfig"))]
    config: serde_json::Value,
}

/// 保存全局运行设置
pub(super) async fn update_settings(
    State(state): State<Arc<GatewayState>>,
    Json(payload): Json<UpdateSettingsPayload>,
) -> ZevanResult<impl IntoResponse> {
    let raw_obj = payload.config.as_object();
    let has_tool_overrides = raw_obj.is_some_and(|m| m.contains_key("toolOverrides"));
    let has_call_idle_timeout = raw_obj.is_some_and(|m| m.contains_key("callIdleTimeoutSec"));
    let has_freeze_session_tools = raw_obj.is_some_and(|m| m.contains_key("freezeSessionTools"));

    let mut next_cfg: AppConfig = serde_json::from_value(payload.config)?;
    let snap = state.current_snapshot();
    snap.ensure_writable()?;
    let prev = snap.config.data.clone();
    next_cfg.schema_version = prev.schema_version;
    if !has_tool_overrides {
        next_cfg.tool_overrides = prev.tool_overrides;
    }
    if !has_call_idle_timeout {
        next_cfg.call_idle_timeout_sec = prev.call_idle_timeout_sec;
    }
    if !has_freeze_session_tools {
        next_cfg.freeze_session_tools = prev.freeze_session_tools;
    }

    let restart_required = prev.listen != next_cfg.listen;
    let rev = save_and_reload_config(&state, payload.revision.as_deref(), &next_cfg).await?;
    Ok(Json(dto::UpdateSettingsResult {
        ok: true,
        revision: rev,
        restart_required,
    }))
}

#[derive(Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub(super) struct RotateTokenPayload {
    #[cfg_attr(test, ts(type = "'admin' | 'entry'"))]
    target: String,
    #[cfg_attr(test, ts(optional = nullable))]
    entry_name: Option<String>,
    #[cfg_attr(test, ts(optional = nullable))]
    revision: Option<String>,
}

/// 轮换管理或入口令牌
pub(super) async fn rotate_token(
    State(state): State<Arc<GatewayState>>,
    Json(payload): Json<RotateTokenPayload>,
) -> ZevanResult<impl IntoResponse> {
    let snap = state.current_snapshot();
    let mut cfg = snap.config.data.clone();
    let new_token = match payload.target.as_str() {
        "admin" => {
            let t = generate_random_token("zv_adm_");
            cfg.admin_token = t.clone();
            t
        }
        "entry" => {
            let name = payload
                .entry_name
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| {
                    ZevanError::Validation("轮换入口令牌时必须提供入口令牌名称".into())
                })?;
            let existing = cfg
                .entry_tokens
                .iter_mut()
                .find(|e| e.name.trim().eq_ignore_ascii_case(name))
                .ok_or_else(|| ZevanError::NotFound(format!("入口令牌 `{name}` 不存在")))?;
            let t = generate_random_token("zv_ent_");
            existing.token = t.clone();
            t
        }
        other => {
            return Err(ZevanError::Validation(format!(
                "未知的令牌轮换目标 `{other}`"
            )));
        }
    };

    let expected_rev = payload
        .revision
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(snap.config.revision.as_str());
    let rev = save_and_reload_config(&state, Some(expected_rev), &cfg).await?;
    Ok(Json(dto::RotateTokenResponse {
        ok: true,
        token: new_token,
        revision: rev,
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

    /// 校验设置接口版本元数据与更新开关
    #[tokio::test]
    async fn settings_api_exposes_version_repo_and_persists_auto_check_updates() {
        let dir = tempfile::tempdir().unwrap();
        let paths = DataPaths::from_root(dir.path().to_path_buf());
        let state = GatewayState::initialize_with_executable(paths, None).expect("init state");
        let app = admin_api_routes().with_state(state);

        // 查询默认设置与版本元数据
        let get_req = Request::builder()
            .method(Method::GET)
            .uri("/settings")
            .body(Body::empty())
            .expect("build get req");
        let resp = app.clone().oneshot(get_req).await.expect("get settings");
        assert_eq!(resp.status(), StatusCode::OK);
        let body: Value = serde_json::from_slice(
            &to_bytes(resp.into_body(), usize::MAX)
                .await
                .expect("read body"),
        )
        .expect("parse json");

        assert_eq!(body["version"], env!("CARGO_PKG_VERSION"));
        assert_eq!(body["repositoryUrl"], env!("CARGO_PKG_REPOSITORY"));
        assert!(body.get("autoCheckUpdates").is_none());
        assert_eq!(body["config"]["autoCheckUpdates"], true);

        // 更新并持久化关闭自动检查更新
        let mut next_cfg = body["config"].clone();
        next_cfg["autoCheckUpdates"] = json!(false);
        let put_payload = json!({
            "revision": body["revision"],
            "config": next_cfg,
        });
        let put_req = Request::builder()
            .method(Method::PUT)
            .uri("/settings")
            .header("content-type", "application/json")
            .body(Body::from(
                serde_json::to_vec(&put_payload).expect("encode put"),
            ))
            .expect("build put req");
        let put_resp = app.clone().oneshot(put_req).await.expect("put settings");
        assert_eq!(put_resp.status(), StatusCode::OK);

        // 再次查询确认变更已落盘生效
        let get_req2 = Request::builder()
            .method(Method::GET)
            .uri("/settings")
            .body(Body::empty())
            .expect("build get req 2");
        let resp2 = app.clone().oneshot(get_req2).await.expect("get settings 2");
        assert_eq!(resp2.status(), StatusCode::OK);
        let body2: Value = serde_json::from_slice(
            &to_bytes(resp2.into_body(), usize::MAX)
                .await
                .expect("read body 2"),
        )
        .expect("parse json 2");

        assert!(body2.get("autoCheckUpdates").is_none());
        assert_eq!(body2["config"]["autoCheckUpdates"], false);
    }

    /// 校验令牌轮换支持大小写不敏感匹配、不存在返回 404 且校验修订号
    #[tokio::test]
    async fn rotate_token_enforces_case_insensitive_match_not_found_and_revision() {
        let dir = tempfile::tempdir().unwrap();
        let paths = DataPaths::from_root(dir.path().to_path_buf());
        let state = GatewayState::initialize_with_executable(paths, None).expect("init state");
        let app = admin_api_routes().with_state(state.clone());

        // 未提供 entryName 时返回 400 且不隐式新建 default
        let missing_req = Request::builder()
            .method(Method::POST)
            .uri("/settings/rotate-token")
            .header("content-type", "application/json")
            .body(Body::from(
                serde_json::to_vec(&json!({ "target": "entry" })).unwrap(),
            ))
            .unwrap();
        let missing_resp = app.clone().oneshot(missing_req).await.unwrap();
        assert_eq!(missing_resp.status(), StatusCode::BAD_REQUEST);
        assert!(state.current_snapshot().config.data.entry_tokens.is_empty());

        // 空白 entryName 返回 400
        let blank_req = Request::builder()
            .method(Method::POST)
            .uri("/settings/rotate-token")
            .header("content-type", "application/json")
            .body(Body::from(
                serde_json::to_vec(&json!({ "target": "entry", "entryName": "   " })).unwrap(),
            ))
            .unwrap();
        let blank_resp = app.clone().oneshot(blank_req).await.unwrap();
        assert_eq!(blank_resp.status(), StatusCode::BAD_REQUEST);

        // 目标令牌不存在返回 404 且绝不隐式新建 default 或目标项
        let not_found_req = Request::builder()
            .method(Method::POST)
            .uri("/settings/rotate-token")
            .header("content-type", "application/json")
            .body(Body::from(
                serde_json::to_vec(&json!({ "target": "entry", "entryName": "ghost" })).unwrap(),
            ))
            .unwrap();
        let not_found_resp = app.clone().oneshot(not_found_req).await.unwrap();
        assert_eq!(not_found_resp.status(), StatusCode::NOT_FOUND);
        assert!(state.current_snapshot().config.data.entry_tokens.is_empty());

        // 创建一个入口令牌用于轮换验证
        let create_req = Request::builder()
            .method(Method::POST)
            .uri("/tokens/entry")
            .header("content-type", "application/json")
            .body(Body::from(
                serde_json::to_vec(&json!({ "name": "ClaudeCode" })).unwrap(),
            ))
            .unwrap();
        let create_resp = app.clone().oneshot(create_req).await.unwrap();
        assert_eq!(create_resp.status(), StatusCode::OK);
        let created_body: Value =
            serde_json::from_slice(&to_bytes(create_resp.into_body(), usize::MAX).await.unwrap())
                .unwrap();
        let old_token = created_body["item"]["token"].as_str().unwrap().to_string();
        let rev1 = created_body["revision"].as_str().unwrap().to_string();

        // 使用不同大小写和前后空格匹配并轮换成功
        let rotate_req = Request::builder()
            .method(Method::POST)
            .uri("/settings/rotate-token")
            .header("content-type", "application/json")
            .body(Body::from(
                serde_json::to_vec(&json!({
                    "target": "entry",
                    "entryName": "  claudecode  ",
                    "revision": rev1,
                }))
                .unwrap(),
            ))
            .unwrap();
        let rotate_resp = app.clone().oneshot(rotate_req).await.unwrap();
        assert_eq!(rotate_resp.status(), StatusCode::OK);
        let rotated_body: Value =
            serde_json::from_slice(&to_bytes(rotate_resp.into_body(), usize::MAX).await.unwrap())
                .unwrap();
        let new_token = rotated_body["token"].as_str().unwrap().to_string();
        assert_ne!(new_token, old_token);
        let tokens_after = &state.current_snapshot().config.data.entry_tokens;
        assert_eq!(tokens_after.len(), 1);
        assert_eq!(tokens_after[0].name, "ClaudeCode");
        assert_eq!(tokens_after[0].token, new_token);

        // 传入过期 revision 返回 409 且令牌不变
        let stale_req = Request::builder()
            .method(Method::POST)
            .uri("/settings/rotate-token")
            .header("content-type", "application/json")
            .body(Body::from(
                serde_json::to_vec(&json!({
                    "target": "entry",
                    "entryName": "ClaudeCode",
                    "revision": "stale-rev-000",
                }))
                .unwrap(),
            ))
            .unwrap();
        let stale_resp = app.clone().oneshot(stale_req).await.unwrap();
        assert_eq!(stale_resp.status(), StatusCode::CONFLICT);
        assert_eq!(
            state.current_snapshot().config.data.entry_tokens[0].token,
            new_token
        );
    }
}
