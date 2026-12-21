//! Entry token and badge color management endpoints.

use std::sync::Arc;

use axum::{
    Json,
    extract::{Path, Query, State},
    response::IntoResponse,
};
use serde::Deserialize;

use crate::{
    config::{
        EntryToken, generate_random_token, next_available_token_color, normalize_client_kind,
        normalize_token_color, token_suffix,
    },
    error::{ZevanError, ZevanResult},
    state::GatewayState,
};

use super::{RevisionQuery, dto, save_and_reload_config};

/// Lists configured access tokens.
pub(super) async fn list_tokens(
    State(state): State<Arc<GatewayState>>,
) -> ZevanResult<impl IntoResponse> {
    let snap = state.current_snapshot();
    let entry_tokens: Vec<dto::EntryTokenDetail> = snap
        .config
        .data
        .entry_tokens
        .iter()
        .enumerate()
        .map(|(idx, tk)| dto::EntryTokenDetail {
            id: tk.name.clone(),
            name: tk.name.clone(),
            token: tk.token.clone(),
            suffix: token_suffix(&tk.token),
            agent: tk.agent.clone(),
            client_kind: tk.client_kind.clone(),
            color: tk.effective_color(idx),
        })
        .collect();

    Ok(Json(dto::TokensResponse {
        revision: snap.config.revision.clone(),
        listen: snap.config.data.listen.clone(),
        mcp_base_url: state.effective_mcp_base_url(&snap),
        admin_token: snap.config.data.admin_token.clone(),
        entry_tokens,
    }))
}

#[derive(Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub(super) struct CreateEntryTokenPayload {
    name: String,
    #[cfg_attr(test, ts(optional = nullable))]
    agent: Option<String>,
    #[cfg_attr(test, ts(optional = nullable))]
    client_kind: Option<String>,
    #[cfg_attr(test, ts(optional = nullable))]
    color: Option<String>,
    #[cfg_attr(test, ts(optional = nullable))]
    revision: Option<String>,
}

/// Creates a new entry token.
pub(super) async fn create_entry_token(
    State(state): State<Arc<GatewayState>>,
    Json(payload): Json<CreateEntryTokenPayload>,
) -> ZevanResult<impl IntoResponse> {
    let snap = state.current_snapshot();
    let clean_name = payload.name.trim().to_string();
    if clean_name.is_empty() {
        return Err(ZevanError::Validation(
            "entry token name cannot be empty".into(),
        ));
    }

    let mut cfg = snap.config.data.clone();
    if cfg
        .entry_tokens
        .iter()
        .any(|t| t.name.trim().eq_ignore_ascii_case(&clean_name))
    {
        return Err(ZevanError::Validation(format!(
            "entry token `{clean_name}` already exists"
        )));
    }

    let resolved_color = match payload.color.as_deref() {
        Some(raw) if !raw.trim().is_empty() => normalize_token_color(raw).ok_or_else(|| {
            ZevanError::Validation(format!("invalid color `{raw}`; expected #RRGGBB"))
        })?,
        _ => next_available_token_color(&cfg.entry_tokens),
    };

    let clean_agent = payload
        .agent
        .map(|a| a.trim().to_string())
        .filter(|a| !a.is_empty());

    let clean_client_kind = match payload.client_kind.as_deref() {
        Some(raw) if !raw.trim().is_empty() => {
            Some(normalize_client_kind(raw).ok_or_else(|| {
                ZevanError::Validation(format!("invalid preset client kind `{raw}`"))
            })?)
        }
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
    let expected_rev = payload.revision.as_deref().unwrap_or(&snap.config.revision);
    let rev = save_and_reload_config(&state, Some(expected_rev), &cfg).await?;

    Ok(Json(dto::CreateEntryTokenResponse {
        ok: true,
        revision: rev,
        item: dto::EntryTokenDetail {
            id: clean_name.clone(),
            name: clean_name,
            token: token_val,
            suffix,
            agent: clean_agent,
            client_kind: clean_client_kind,
            color: resolved_color,
        },
    }))
}

#[derive(Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub(super) struct UpdateEntryTokenPayload {
    #[cfg_attr(test, ts(optional = nullable))]
    color: Option<String>,
    #[cfg_attr(test, ts(optional = nullable))]
    agent: Option<String>,
    #[cfg_attr(test, ts(optional = nullable))]
    client_kind: Option<String>,
    #[cfg_attr(test, ts(optional = nullable))]
    revision: Option<String>,
}

/// Updates an existing entry token's attributes.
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
        .ok_or_else(|| ZevanError::NotFound(format!("entry token `{id}` not found")))?;

    if let Some(ref raw_color) = payload.color {
        let trimmed = raw_color.trim();
        cfg.entry_tokens[target_idx].color = if trimmed.is_empty() {
            None
        } else {
            Some(normalize_token_color(trimmed).ok_or_else(|| {
                ZevanError::Validation(format!("invalid color `{raw_color}`; expected #RRGGBB"))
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
                ZevanError::Validation(format!("invalid preset client kind `{raw_kind}`"))
            })?)
        };
    }

    let expected_rev = payload.revision.as_deref().unwrap_or(&snap.config.revision);
    let rev = save_and_reload_config(&state, Some(expected_rev), &cfg).await?;

    let updated = &cfg.entry_tokens[target_idx];
    Ok(Json(dto::UpdateEntryTokenResponse {
        ok: true,
        revision: rev,
        item: dto::UpdatedEntryTokenItem {
            id: updated.name.clone(),
            name: updated.name.clone(),
            suffix: token_suffix(&updated.token),
            agent: updated.agent.clone(),
            client_kind: updated.client_kind.clone(),
            color: updated.effective_color(target_idx),
        },
    }))
}

/// Deletes an entry token.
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
        return Err(ZevanError::NotFound(format!(
            "entry token `{id}` not found"
        )));
    }

    let expected_rev = q.revision.as_deref().unwrap_or(&snap.config.revision);
    let rev = save_and_reload_config(&state, Some(expected_rev), &cfg).await?;
    Ok(Json(dto::DeleteEntryTokenResponse {
        ok: true,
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

    /// Verifies updating an entry token with a blank color string clears it to None.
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

    #[tokio::test]
    async fn stale_token_and_override_writes_preserve_saved_store_dir() {
        use crate::{
            config::{ConfigSnapshot, TransportKind, UpstreamDef},
            config_io::{atomic_write, save_versioned_json},
            skills::fs_util::format_posix_path,
        };

        let temp = tempfile::tempdir().unwrap();
        let paths = DataPaths::from_root(temp.path().join("data"));
        let mut initial = ConfigSnapshot::load_or_init(&paths).unwrap();
        initial.global.data.upstreams.insert(
            "demo".into(),
            UpstreamDef {
                transport: TransportKind::Stdio,
                command: Some("example-command".into()),
                enabled: false,
                ..Default::default()
            },
        );
        atomic_write(
            &paths.global_file,
            &serde_json::to_vec(&initial.global.data).unwrap(),
        )
        .unwrap();
        let state = GatewayState::initialize_with_executable(paths.clone(), None).unwrap();
        let stale = state.current_snapshot();
        let mut migrated = stale.config.data.clone();
        let store_dir = temp.path().join("migrated");
        migrated.skills.store_dir = Some(format_posix_path(&store_dir));
        // Pause at the migration's save-before-reload boundary.
        let saved_revision = save_versioned_json(
            &paths.config_file,
            &paths.backups_dir,
            "config",
            Some(&stale.config.revision),
            &migrated,
        )
        .unwrap();
        let app = admin_api_routes().with_state(state.clone());
        for (method, endpoint, body) in [
            (Method::POST, "/tokens/entry", json!({"name": "demo"})),
            (
                Method::PUT,
                "/upstreams/global/demo/tools/example/overrides",
                json!({"scopeType": "default", "description": "Example"}),
            ),
        ] {
            let request = |body: &Value| {
                Request::builder()
                    .method(method.clone())
                    .uri(endpoint)
                    .header("content-type", "application/json")
                    .body(Body::from(body.to_string()))
                    .unwrap()
            };
            let response = app.clone().oneshot(request(&body)).await.unwrap();
            assert_eq!(response.status(), StatusCode::CONFLICT, "{endpoint}");
        }
        let saved = ConfigSnapshot::load_strict(&paths).unwrap();
        assert_eq!(saved.config.revision, saved_revision);
        assert_eq!(
            paths.effective_skills_dir(&saved.config.data.skills),
            store_dir
        );
        assert!(saved.config.data.entry_tokens.is_empty());
        assert!(saved.config.data.tool_overrides.is_empty());

        state.reload_from_disk().await.unwrap();
        let response = app
            .oneshot(
                Request::post("/tokens/entry")
                    .header("content-type", "application/json")
                    .body(Body::from(
                        json!({
                            "name": "demo",
                            "revision": stale.config.revision,
                        })
                        .to_string(),
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::CONFLICT);
        assert_eq!(state.current_snapshot().config.revision, saved_revision);
    }
}
