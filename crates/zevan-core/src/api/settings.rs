//! Global runtime settings, launch-at-login, and token rotation endpoints.

use std::sync::Arc;

use axum::{Json, extract::State, response::IntoResponse};
use serde::Deserialize;

use crate::{
    config::{AppConfig, ConfigSnapshot, generate_random_token, sha256_hex},
    config_io::save_versioned_json,
    error::{ZevanError, ZevanResult},
    i18n::UiLanguage,
    skills::{
        registry::resolve_user_home_dir,
        store_migration::{
            StoreDirMigrationCommit, prepare_store_dir_migration, recover_store_dir_migration,
        },
    },
    state::{GatewayEvent, GatewayState},
    store::now_unix_secs,
};

use super::{dto, save_and_reload_config};

/// Returns global runtime settings and version metadata.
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
        resolved_language: snap.config.data.language.resolve(),
        config: snap.config.data.clone(),
        seen_client_names: seen_clients,
        autostart,
    }))
}

/// Queries current launch-at-login status.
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

/// Updates the launch-at-login toggle.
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

/// Validates and persists global runtime settings.
pub(super) async fn update_settings(
    State(state): State<Arc<GatewayState>>,
    Json(payload): Json<UpdateSettingsPayload>,
) -> ZevanResult<impl IntoResponse> {
    tokio::spawn(update_settings_locked(state, payload))
        .await
        .map_err(|err| ZevanError::Internal(format!("settings update task failed: {err}")))?
}

/// Keeps the skill storage guard through configuration save and migration finalization.
async fn update_settings_locked(
    state: Arc<GatewayState>,
    payload: UpdateSettingsPayload,
) -> ZevanResult<Json<dto::UpdateSettingsResult>> {
    let raw_obj = payload.config.as_object();
    let has_tool_overrides = raw_obj.is_some_and(|m| m.contains_key("toolOverrides"));
    let has_pinned_tools = raw_obj.is_some_and(|m| m.contains_key("pinnedTools"));
    let has_call_idle_timeout = raw_obj.is_some_and(|m| m.contains_key("callIdleTimeoutSec"));
    let has_freeze_session_tools = raw_obj.is_some_and(|m| m.contains_key("freezeSessionTools"));
    let has_on_demand_discovery = raw_obj.is_some_and(|m| m.contains_key("onDemandToolDiscovery"));
    let has_on_demand_threshold = raw_obj.is_some_and(|m| m.contains_key("onDemandToolThreshold"));
    let has_skills = raw_obj.is_some_and(|m| m.contains_key("skills"));
    let has_max_versions = raw_obj
        .and_then(|m| m.get("skills"))
        .and_then(|s| s.as_object())
        .is_some_and(|s| s.contains_key("maxVersionsPerSkill"));
    let explicit_language = match raw_obj.and_then(|m| m.get("language")) {
        Some(raw_lang) => Some(serde_json::from_value::<UiLanguage>(raw_lang.clone())?),
        None => None,
    };

    let mut next_cfg: AppConfig = serde_json::from_value(payload.config)?;
    let _skill_storage_guard = state.write_skill_storage().await;
    let snap = state.current_snapshot();
    snap.ensure_writable()?;
    let prev = snap.config.data.clone();
    next_cfg.schema_version = prev.schema_version;
    if !has_tool_overrides {
        next_cfg.tool_overrides = prev.tool_overrides;
    }
    if !has_pinned_tools {
        next_cfg.pinned_tools = prev.pinned_tools;
    } else {
        next_cfg.pinned_tools =
            crate::tool_search::filter_global_pinned_tools(&snap, &next_cfg.pinned_tools);
    }
    if !has_call_idle_timeout {
        next_cfg.call_idle_timeout_sec = prev.call_idle_timeout_sec;
    }
    if !has_freeze_session_tools {
        next_cfg.freeze_session_tools = prev.freeze_session_tools;
    }
    if !has_on_demand_discovery {
        next_cfg.on_demand_tool_discovery = prev.on_demand_tool_discovery;
    }
    if !has_on_demand_threshold {
        next_cfg.on_demand_tool_threshold = prev.on_demand_tool_threshold;
    }
    if !has_skills {
        next_cfg.skills = prev.skills.clone();
    } else if !has_max_versions {
        next_cfg.skills.max_versions_per_skill = prev.skills.max_versions_per_skill;
    }
    next_cfg.language = explicit_language.unwrap_or(prev.language);
    next_cfg.validate()?;
    next_cfg.skills.validate(Some(&state.paths.root))?;

    if let Some(expected_rev) = payload.revision.as_deref() {
        let current_rev = std::fs::read(&state.paths.config_file)
            .ok()
            .map(|bytes| sha256_hex(&bytes));
        if current_rev.as_deref() != Some(expected_rev) {
            return Err(ZevanError::RevisionConflict);
        }
    }

    let old_skills_dir = state.paths.effective_skills_dir(&prev.skills);
    let new_skills_dir = state.paths.effective_skills_dir(&next_cfg.skills);
    let prev_max_versions = prev.skills.max_versions_per_skill;
    let next_max_versions = next_cfg.skills.max_versions_per_skill;
    let active_skills_dir = new_skills_dir.clone();
    let restart_required = prev.listen != next_cfg.listen;
    let resolved_language = next_cfg.language.resolve();
    let rev = if old_skills_dir == new_skills_dir {
        let store = Arc::clone(&state.store);
        let root = state.paths.root.clone();
        tokio::task::spawn_blocking(move || {
            recover_store_dir_migration(&store, &root, &old_skills_dir)
        })
        .await
        .map_err(|err| ZevanError::Internal(format!("storeDir recovery task failed: {err}")))??;
        save_and_reload_config(&state, payload.revision.as_deref(), &next_cfg).await?
    } else {
        migrate_and_save_settings(&state, &snap, next_cfg).await?
    };
    if next_max_versions < prev_max_versions && !state.store.is_read_only() {
        let store = Arc::clone(&state.store);
        let skills_dir = active_skills_dir;
        match tokio::task::spawn_blocking(move || {
            let unreferenced = store.prune_all_skill_versions_to_limit(next_max_versions)?;
            crate::skills::versions::remove_unreferenced_snapshot_blobs(&skills_dir, &unreferenced);
            Ok::<(), ZevanError>(())
        })
        .await
        {
            Ok(Ok(())) => {
                state.emit_event(GatewayEvent::SkillsChanged {
                    ts: now_unix_secs(),
                });
            }
            Ok(Err(err)) => {
                tracing::warn!(%err, "failed to prune existing skill versions after lowering retention cap");
            }
            Err(err) => {
                tracing::warn!(%err, "skill version prune task failed after lowering retention cap");
            }
        }
    }
    Ok(Json(dto::UpdateSettingsResult {
        ok: true,
        revision: rev,
        restart_required,
        resolved_language,
    }))
}

/// Persists the settings after staging paths, rolling back only if config persistence fails.
async fn migrate_and_save_settings(
    state: &Arc<GatewayState>,
    previous: &ConfigSnapshot,
    next_cfg: AppConfig,
) -> ZevanResult<String> {
    let old_dir = state
        .paths
        .effective_skills_dir(&previous.config.data.skills);
    let new_dir = state.paths.effective_skills_dir(&next_cfg.skills);
    let paths = state.paths.clone();
    let store = Arc::clone(&state.store);
    let home_dir = state
        .skill_staging
        .home_override()
        .unwrap_or_else(|| resolve_user_home_dir(&paths.root));
    let revision = previous.config.revision.clone();
    let (fallback, pending) = tokio::task::spawn_blocking(move || {
        let mut fallback = ConfigSnapshot::load_strict(&paths)?;
        if fallback.config.revision != revision {
            return Err(ZevanError::RevisionConflict);
        }
        let pending =
            prepare_store_dir_migration(&store, &paths.root, &old_dir, &new_dir, &home_dir)?;
        let rev = match save_versioned_json(
            &paths.config_file,
            &paths.backups_dir,
            "config",
            Some(&revision),
            &next_cfg,
        ) {
            Ok(rev) => rev,
            Err(err) => {
                if let Some(pending) = pending {
                    pending.rollback(&store, &paths.root)?;
                }
                return Err(err);
            }
        };
        fallback.config.data = next_cfg;
        fallback.config.revision = rev;
        fallback.derived_cache = Default::default();
        Ok((fallback, pending))
    })
    .await
    .map_err(|err| ZevanError::Internal(format!("storeDir migration task failed: {err}")))??;

    let rev = fallback.config.revision.clone();
    publish_saved_settings(state, fallback, pending).await;
    Ok(rev)
}

/// Publishes and finalizes committed settings even if unrelated config files fail to reload.
async fn publish_saved_settings(
    state: &GatewayState,
    mut fallback: ConfigSnapshot,
    pending: Option<StoreDirMigrationCommit>,
) {
    if let Err(err) = state.reload_from_disk().await {
        tracing::warn!(%err, "reloading saved settings failed, applying validated snapshot");
        fallback.reload_errors = vec![err.to_string()];
        state.apply_new_snapshot(fallback).await;
    }
    if let Some(pending) = pending {
        let root = state.paths.root.clone();
        let cleanup = tokio::task::spawn_blocking(move || pending.commit(&root)).await;
        match cleanup {
            Ok(Ok(())) => {}
            Ok(Err(err)) => tracing::warn!(%err, "saved skill migration cleanup is pending"),
            Err(err) => tracing::warn!(%err, "saved skill migration cleanup task failed"),
        }
        state.emit_event(GatewayEvent::SkillsChanged {
            ts: now_unix_secs(),
        });
    }
    state.notify_remote_backup_change();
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

/// Rotates the admin token or a named entry token.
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
                    ZevanError::Validation(
                        "entry token name is required when rotating an entry token".into(),
                    )
                })?;
            let existing = cfg
                .entry_tokens
                .iter_mut()
                .find(|e| e.name.trim().eq_ignore_ascii_case(name))
                .ok_or_else(|| ZevanError::NotFound(format!("entry token `{name}` not found")))?;
            let t = generate_random_token("zv_ent_");
            existing.token = t.clone();
            t
        }
        other => {
            return Err(ZevanError::Validation(format!(
                "unknown token rotation target `{other}`"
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

    #[tokio::test]
    async fn saved_store_dir_remains_active_if_reload_fails() {
        use super::{prepare_store_dir_migration, publish_saved_settings, save_versioned_json};
        use crate::skills::{fs_util::format_posix_path, workbench::create_blank_library_skill};

        let temp = tempfile::tempdir().unwrap();
        let paths = DataPaths::from_root(temp.path().join("data"));
        let state = GatewayState::initialize_with_executable(paths.clone(), None).unwrap();
        let new_dir = temp.path().join("new-store");
        let skill = create_blank_library_skill(
            &state.store,
            &paths.skills_dir,
            "demo",
            None,
            None,
            "Test skill",
            &[],
        )
        .unwrap();
        let mut fallback = state.current_snapshot().as_ref().clone();
        let pending = prepare_store_dir_migration(
            &state.store,
            &paths.root,
            &paths.skills_dir,
            &new_dir,
            temp.path(),
        )
        .unwrap();
        assert!(pending.is_some());
        fallback.config.data.skills.store_dir = Some(format_posix_path(&new_dir));
        fallback.config.revision = save_versioned_json(
            &paths.config_file,
            &paths.backups_dir,
            "config",
            Some(&fallback.config.revision),
            &fallback.config.data,
        )
        .unwrap();
        let good_global = std::fs::read(&paths.global_file).unwrap();
        std::fs::write(&paths.global_file, b"invalid global config").unwrap();

        publish_saved_settings(&state, fallback, pending).await;
        assert_eq!(state.current_snapshot().reload_errors.len(), 1);
        assert_eq!(
            paths.effective_skills_dir(&state.current_snapshot().config.data.skills),
            new_dir
        );
        assert!(new_dir.join(&skill.id).is_dir());
        assert!(!paths.skills_dir.join(&skill.id).exists());
        assert!(!paths.root.join("skill-store-migration.json").exists());

        std::fs::write(&paths.global_file, good_global).unwrap();
        state.reload_from_disk().await.unwrap();
        assert!(state.current_snapshot().reload_errors.is_empty());
        assert_eq!(
            paths.effective_skills_dir(&state.current_snapshot().config.data.skills),
            new_dir
        );
    }

    /// Verifies version metadata exposure and `autoCheckUpdates` persistence on settings endpoints.
    #[tokio::test]
    async fn settings_api_exposes_version_repo_and_persists_auto_check_updates() {
        let dir = tempfile::tempdir().unwrap();
        let paths = DataPaths::from_root(dir.path().to_path_buf());
        let state = GatewayState::initialize_with_executable(paths, None).expect("init state");
        let app = admin_api_routes().with_state(state);

        // Fetch default settings and version metadata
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

        // Persist autoCheckUpdates disabled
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

        // Re-query to confirm the change persisted on disk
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

    #[tokio::test]
    async fn settings_api_exposes_resolved_language_preserves_missing_key_and_rejects_invalid() {
        let dir = tempfile::tempdir().unwrap();
        let paths = DataPaths::from_root(dir.path().to_path_buf());
        let state = GatewayState::initialize_with_executable(paths, None).expect("init state");
        let app = admin_api_routes().with_state(state.clone());

        let get_resp = app
            .clone()
            .oneshot(
                Request::builder()
                    .method(Method::GET)
                    .uri("/settings")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(get_resp.status(), StatusCode::OK);
        let body: Value =
            serde_json::from_slice(&to_bytes(get_resp.into_body(), usize::MAX).await.unwrap())
                .unwrap();
        assert_eq!(body["config"]["language"], "system");
        assert!(
            matches!(
                body["resolvedLanguage"].as_str(),
                Some("en" | "zh-CN" | "zh-TW" | "ja" | "ko" | "de" | "fr" | "es")
            ),
            "unexpected resolvedLanguage: {}",
            body["resolvedLanguage"]
        );

        // Update language to "ja" and verify resolvedLanguage + event emission.
        let mut ev_rx = state.subscribe_events();
        let mut next_cfg = body["config"].clone();
        next_cfg["language"] = json!("ja");
        let put_resp = app
            .clone()
            .oneshot(
                Request::builder()
                    .method(Method::PUT)
                    .uri("/settings")
                    .header("content-type", "application/json")
                    .body(Body::from(
                        serde_json::to_vec(&json!({
                            "revision": body["revision"],
                            "config": next_cfg,
                        }))
                        .unwrap(),
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(put_resp.status(), StatusCode::OK);
        let put_body: Value =
            serde_json::from_slice(&to_bytes(put_resp.into_body(), usize::MAX).await.unwrap())
                .unwrap();
        assert_eq!(put_body["resolvedLanguage"], "ja");

        let ev = ev_rx.try_recv().expect("expected locale_changed event");
        assert_eq!(ev.event_name(), "locale_changed");
        let ev_json = serde_json::to_value(&ev).unwrap();
        assert_eq!(ev_json["type"], "locale_changed");
        assert_eq!(ev_json["language"], "ja");
        assert_eq!(ev_json["resolvedLanguage"], "ja");

        // Omitting `language` key in PUT payload must preserve previous "ja" and emit no locale event.
        let mut omit_cfg = body["config"].clone();
        omit_cfg.as_object_mut().unwrap().remove("language");
        omit_cfg["autoCheckUpdates"] = json!(false);
        let put_omit_resp = app
            .clone()
            .oneshot(
                Request::builder()
                    .method(Method::PUT)
                    .uri("/settings")
                    .header("content-type", "application/json")
                    .body(Body::from(
                        serde_json::to_vec(&json!({
                            "revision": put_body["revision"],
                            "config": omit_cfg,
                        }))
                        .unwrap(),
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(put_omit_resp.status(), StatusCode::OK);
        let omit_body: Value = serde_json::from_slice(
            &to_bytes(put_omit_resp.into_body(), usize::MAX)
                .await
                .unwrap(),
        )
        .unwrap();
        assert_eq!(omit_body["resolvedLanguage"], "ja");
        assert_eq!(
            state.current_snapshot().config.data.language,
            crate::i18n::UiLanguage::Ja
        );
        assert!(
            ev_rx.try_recv().is_err(),
            "updating settings without changing language must not emit locale_changed"
        );

        // Invalid language payloads (unknown tag, null, non-string) must be rejected with 400.
        for bad_lang in [json!("pt-BR"), Value::Null, json!(123)] {
            let mut bad_cfg = body["config"].clone();
            bad_cfg["language"] = bad_lang.clone();
            let bad_resp = app
                .clone()
                .oneshot(
                    Request::builder()
                        .method(Method::PUT)
                        .uri("/settings")
                        .header("content-type", "application/json")
                        .body(Body::from(
                            serde_json::to_vec(&json!({
                                "revision": omit_body["revision"],
                                "config": bad_cfg,
                            }))
                            .unwrap(),
                        ))
                        .unwrap(),
                )
                .await
                .unwrap();
            assert_eq!(
                bad_resp.status(),
                StatusCode::BAD_REQUEST,
                "invalid language {bad_lang} must return 400"
            );
        }
    }

    /// Verifies token rotation case-insensitive matching, 404 on missing token, and revision checks.
    #[tokio::test]
    async fn rotate_token_enforces_case_insensitive_match_not_found_and_revision() {
        let dir = tempfile::tempdir().unwrap();
        let paths = DataPaths::from_root(dir.path().to_path_buf());
        let state = GatewayState::initialize_with_executable(paths, None).expect("init state");
        let app = admin_api_routes().with_state(state.clone());

        // Omitting entryName returns 400 without implicitly creating default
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

        // Blank entryName returns 400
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

        // Missing target token returns 404 without implicitly creating default or target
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

        // Create an entry token for rotation testing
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

        // Match case-insensitively with surrounding whitespace and rotate successfully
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

        // Stale revision returns 409 and leaves the token unchanged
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
