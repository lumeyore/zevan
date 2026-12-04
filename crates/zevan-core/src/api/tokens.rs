//! 入口令牌与色标管理接口

use std::sync::Arc;

use axum::{
    Json,
    extract::{Path, Query, State},
    response::IntoResponse,
};
use serde::Deserialize;
use serde_json::json;

use crate::{
    config::{
        EntryToken, generate_random_token, next_available_token_color, normalize_client_kind,
        normalize_token_color, token_suffix,
    },
    error::{ZevanError, ZevanResult},
    state::GatewayState,
};

use super::{RevisionQuery, save_and_reload_config};

/// 查询访问令牌列表
pub(super) async fn list_tokens(
    State(state): State<Arc<GatewayState>>,
) -> ZevanResult<impl IntoResponse> {
    let snap = state.current_snapshot();
    let entry_tokens: Vec<serde_json::Value> = snap
        .config
        .data
        .entry_tokens
        .iter()
        .enumerate()
        .map(|(idx, tk)| {
            json!({
                "id": tk.name,
                "name": tk.name,
                "token": tk.token,
                "suffix": token_suffix(&tk.token),
                "agent": tk.agent,
                "clientKind": tk.client_kind,
                "color": tk.effective_color(idx),
            })
        })
        .collect();

    Ok(Json(json!({
        "revision": snap.config.revision,
        "listen": snap.config.data.listen,
        "mcpBaseUrl": state.effective_mcp_base_url(&snap),
        "adminToken": snap.config.data.admin_token,
        "entryTokens": entry_tokens,
    })))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct CreateEntryTokenPayload {
    name: String,
    agent: Option<String>,
    client_kind: Option<String>,
    color: Option<String>,
    revision: Option<String>,
}

/// 创建入口令牌
pub(super) async fn create_entry_token(
    State(state): State<Arc<GatewayState>>,
    Json(payload): Json<CreateEntryTokenPayload>,
) -> ZevanResult<impl IntoResponse> {
    let snap = state.current_snapshot();
    let clean_name = payload.name.trim().to_string();
    if clean_name.is_empty() {
        return Err(ZevanError::Validation("入口令牌名称不能为空".into()));
    }

    let mut cfg = snap.config.data.clone();
    if cfg
        .entry_tokens
        .iter()
        .any(|t| t.name.trim().eq_ignore_ascii_case(&clean_name))
    {
        return Err(ZevanError::Validation(format!(
            "入口令牌 `{clean_name}` 已存在"
        )));
    }

    let resolved_color = match payload.color.as_deref() {
        Some(raw) if !raw.trim().is_empty() => normalize_token_color(raw).ok_or_else(|| {
            ZevanError::Validation(format!("非法的色标值 `{raw}`，仅支持 #RRGGBB"))
        })?,
        _ => next_available_token_color(&cfg.entry_tokens),
    };

    let clean_agent = payload
        .agent
        .map(|a| a.trim().to_string())
        .filter(|a| !a.is_empty());

    let clean_client_kind = match payload.client_kind.as_deref() {
        Some(raw) if !raw.trim().is_empty() => Some(
            normalize_client_kind(raw)
                .ok_or_else(|| ZevanError::Validation(format!("非法的预设客户端标识 `{raw}`")))?,
        ),
        _ => None,
    };

    let token_val = generate_random_token("zv_ent_");
    let suffix = token_suffix(&token_val);
    let created = EntryToken {
        name: clean_name.clone(),
        token: token_val.clone(),
        agent: clean_agent.clone(),
        client_kind: clean_client_kind.clone(),
        color: Some(resolved_color.clone()),
    };
    cfg.entry_tokens.push(created);
    let rev = save_and_reload_config(&state, payload.revision.as_deref(), &cfg).await?;

    Ok(Json(json!({
        "ok": true,
        "revision": rev,
        "item": {
            "id": clean_name,
            "name": clean_name,
            "token": token_val,
            "suffix": suffix,
            "agent": clean_agent,
            "clientKind": clean_client_kind,
            "color": resolved_color,
        }
    })))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct UpdateEntryTokenPayload {
    color: Option<String>,
    agent: Option<String>,
    client_kind: Option<String>,
    revision: Option<String>,
}

/// 更新入口令牌属性
pub(super) async fn update_entry_token(
    State(state): State<Arc<GatewayState>>,
    Path(id): Path<String>,
    Json(payload): Json<UpdateEntryTokenPayload>,
) -> ZevanResult<impl IntoResponse> {
    let snap = state.current_snapshot();
    let mut cfg = snap.config.data.clone();
    let target_idx = cfg
        .entry_tokens
        .iter()
        .position(|t| t.name.eq_ignore_ascii_case(id.trim()))
        .ok_or_else(|| ZevanError::NotFound(format!("入口令牌 `{id}` 不存在")))?;

    if let Some(ref raw_color) = payload.color {
        let trimmed = raw_color.trim();
        cfg.entry_tokens[target_idx].color = if trimmed.is_empty() {
            None
        } else {
            Some(normalize_token_color(trimmed).ok_or_else(|| {
                ZevanError::Validation(format!("非法的色标值 `{raw_color}`，仅支持 #RRGGBB"))
            })?)
        };
    }
    if let Some(ref raw_agent) = payload.agent {
        let trimmed = raw_agent.trim();
        cfg.entry_tokens[target_idx].agent = if trimmed.is_empty() {
            None
        } else {
            Some(trimmed.to_string())
        };
    }
    if let Some(ref raw_kind) = payload.client_kind {
        let trimmed = raw_kind.trim();
        cfg.entry_tokens[target_idx].client_kind = if trimmed.is_empty() {
            None
        } else {
            Some(normalize_client_kind(trimmed).ok_or_else(|| {
                ZevanError::Validation(format!("非法的预设客户端标识 `{raw_kind}`"))
            })?)
        };
    }

    let rev = save_and_reload_config(&state, payload.revision.as_deref(), &cfg).await?;

    let updated = &cfg.entry_tokens[target_idx];
    Ok(Json(json!({
        "ok": true,
        "revision": rev,
        "item": {
            "id": updated.name,
            "name": updated.name,
            "suffix": token_suffix(&updated.token),
            "agent": updated.agent,
            "clientKind": updated.client_kind,
            "color": updated.effective_color(target_idx),
        }
    })))
}

/// 删除入口令牌
pub(super) async fn delete_entry_token(
    State(state): State<Arc<GatewayState>>,
    Path(id): Path<String>,
    Query(q): Query<RevisionQuery>,
) -> ZevanResult<impl IntoResponse> {
    let snap = state.current_snapshot();
    let mut cfg = snap.config.data.clone();
    let before = cfg.entry_tokens.len();
    cfg.entry_tokens
        .retain(|t| !t.name.eq_ignore_ascii_case(id.trim()));
    if cfg.entry_tokens.len() == before {
        return Err(ZevanError::NotFound(format!("入口令牌 `{id}` 不存在")));
    }

    let rev = save_and_reload_config(&state, q.revision.as_deref(), &cfg).await?;
    Ok(Json(json!({ "ok": true, "revision": rev })))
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

    /// 校验更新入口令牌色标传入空串时归 None
    #[tokio::test]
    async fn update_entry_token_clears_color_on_blank_string() {
        let dir = tempfile::tempdir().unwrap();
        let paths = DataPaths::from_root(dir.path().to_path_buf());
        let state = GatewayState::initialize_with_executable(paths, None).unwrap();
        let app = admin_api_routes().with_state(state.clone());

        let create_req = Request::builder()
            .method(Method::POST)
            .uri("/tokens/entry")
            .header("content-type", "application/json")
            .body(Body::from(
                serde_json::to_vec(&json!({
                    "name": "Cursor",
                    "color": "#AABBCC",
                }))
                .unwrap(),
            ))
            .unwrap();
        let create_resp = app.clone().oneshot(create_req).await.unwrap();
        assert_eq!(create_resp.status(), StatusCode::OK);
        let created: Value =
            serde_json::from_slice(&to_bytes(create_resp.into_body(), usize::MAX).await.unwrap())
                .unwrap();
        assert_eq!(created["item"]["color"], "#aabbcc");

        let clear_req = Request::builder()
            .method(Method::PATCH)
            .uri("/tokens/entry/Cursor")
            .header("content-type", "application/json")
            .body(Body::from(
                serde_json::to_vec(&json!({
                    "color": "   ",
                    "revision": created["revision"],
                }))
                .unwrap(),
            ))
            .unwrap();
        let clear_resp = app.clone().oneshot(clear_req).await.unwrap();
        assert_eq!(clear_resp.status(), StatusCode::OK);
        assert_eq!(
            state.current_snapshot().config.data.entry_tokens[0].color,
            None
        );
    }
}
