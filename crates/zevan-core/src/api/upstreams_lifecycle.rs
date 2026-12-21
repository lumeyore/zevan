//! Upstream service lifecycle control endpoints.

use std::sync::Arc;

use axum::{
    Json, Router,
    extract::{Path, State},
    response::IntoResponse,
    routing::{patch, post},
};

use crate::{
    config::{
        ConfigSnapshot, GlobalManifest, MAX_UPSTREAM_NOTE_CHARS, ProjectScopeMode, TransportKind,
        UpstreamDef, catalog_scope_key, normalize_optional_text, save_versioned_json,
        validate_project_id,
    },
    error::{ZevanError, ZevanResult},
    state::GatewayState,
    upstream::{ProbeExecution, ProbeOptions, TestConnectionResult},
};
use serde::Deserialize;

use super::{dto, parse_optional_body};

/// Resolved upstream definition with its unified manifest and optional project context.
pub(super) struct ScopedUpstream {
    pub(super) def: UpstreamDef,
    pub(super) revision: String,
    pub(super) runtime_scope: String,
    pub(super) project_id: Option<String>,
    pub(super) project_root: Option<String>,
}

/// Validates and normalizes `def.project_scope` using a case-insensitive project lookup function.
pub(super) fn normalize_and_validate_project_scope_with<'a, F>(
    name: &str,
    def: &mut UpstreamDef,
    find_project: F,
) -> ZevanResult<()>
where
    F: Fn(&str) -> Option<&'a str>,
{
    match def.project_scope.mode {
        ProjectScopeMode::All | ProjectScopeMode::Unassigned => {
            if !def.project_scope.projects.is_empty() {
                return Err(ZevanError::Validation(format!(
                    "upstream `{name}` with projectScope mode `{:?}` must have an empty projects list",
                    def.project_scope.mode
                )));
            }
        }
        ProjectScopeMode::Selected => {
            let mut normalized = Vec::new();
            for raw_pid in &def.project_scope.projects {
                let trimmed = raw_pid.trim();
                if trimmed.is_empty() {
                    continue;
                }
                let Some(canonical_pid) = find_project(trimmed) else {
                    return Err(ZevanError::Validation(format!(
                        "upstream `{name}` references unknown project `{trimmed}`"
                    )));
                };
                if !normalized.iter().any(|existing| existing == canonical_pid) {
                    normalized.push(canonical_pid.to_string());
                }
            }
            if normalized.is_empty() {
                return Err(ZevanError::Validation(format!(
                    "upstream `{name}` with projectScope mode `selected` requires at least one registered project"
                )));
            }
            def.project_scope.projects = normalized;
        }
    }
    Ok(())
}

/// Validates and normalizes `def.project_scope` against the live registered projects.
pub(super) fn normalize_and_validate_project_scope(
    name: &str,
    def: &mut UpstreamDef,
    snap: &ConfigSnapshot,
) -> ZevanResult<()> {
    normalize_and_validate_project_scope_with(name, def, |pid| {
        snap.find_project_case_insensitive(pid).map(|(id, _)| id)
    })
}

/// Loads a unified upstream definition from `global.json`, validating optional project scope routes.
pub(super) fn load_scoped_upstream(
    snap: &ConfigSnapshot,
    scope: &str,
    name: &str,
) -> ZevanResult<ScopedUpstream> {
    let def = snap
        .global
        .data
        .upstreams
        .get(name)
        .ok_or_else(|| ZevanError::NotFound(format!("upstream `{name}` not found")))?;
    if scope == "global" {
        return Ok(ScopedUpstream {
            def: def.clone(),
            revision: snap.global.revision.clone(),
            runtime_scope: "global".to_string(),
            project_id: None,
            project_root: None,
        });
    }
    let pdoc = snap
        .projects
        .get(scope)
        .ok_or_else(|| ZevanError::NotFound(format!("project `{scope}` not found")))?;
    if !def.project_scope.contains_project(scope) {
        return Err(ZevanError::NotFound(format!(
            "upstream `{name}` is not bound to project `{scope}`"
        )));
    }
    let (rt_scope, rt_root) = def.effective_runtime_scope(Some((scope, &pdoc.data.root)));
    Ok(ScopedUpstream {
        def: def.clone(),
        revision: snap.global.revision.clone(),
        runtime_scope: rt_scope.to_string(),
        project_id: (!def.is_managed()).then(|| scope.to_string()),
        project_root: rt_root.map(String::from),
    })
}

/// Broadcasts an upstream lifecycle state change and builds the action response.
async fn build_lifecycle_action_response(
    state: &GatewayState,
    scope: &str,
    name: &str,
    def: &UpstreamDef,
    project_root: Option<&str>,
    was_running: Option<bool>,
) -> ZevanResult<dto::UpstreamLifecycleActionResponse> {
    let fp = def.catalog_fingerprint(project_root);
    state.emit_upstream_status_changed(scope, name, def.enabled, &fp);

    let name_owned = name.to_string();
    let scope_key = catalog_scope_key(scope).to_string();
    let has_catalog = super::run_store_read(&state.store, move |store| {
        Ok(store
            .get_catalog_cached(&name_owned, &scope_key, &fp)?
            .is_some())
    })
    .await?;
    let (_, memory_map) = state.upstream_pool.sample_running_memory_with_self().await;
    let (lifecycle, status_enum) = state.upstream_pool.lifecycle_snapshot_and_status(
        scope,
        name,
        def,
        has_catalog,
        Some(&memory_map),
    );
    let last_error =
        super::servers::resolve_concise_last_error(state, scope, name, status_enum, &lifecycle);
    Ok(dto::UpstreamLifecycleActionResponse {
        ok: true,
        scope: scope.to_string(),
        name: name.to_string(),
        status: status_enum,
        health: status_enum.health(),
        last_error,
        lifecycle,
        was_running,
    })
}

/// Runs an enabled-only start or restart lifecycle action and builds the unified response.
async fn run_enabled_lifecycle_action(
    state: &GatewayState,
    scope: &str,
    name: &str,
    is_restart: bool,
) -> ZevanResult<dto::UpstreamLifecycleActionResponse> {
    let snap = state.current_snapshot();
    let ScopedUpstream {
        def,
        runtime_scope,
        project_id,
        project_root,
        ..
    } = load_scoped_upstream(&snap, scope, name)?;
    if !def.enabled {
        let verb = if is_restart { "restarting" } else { "starting" };
        return Err(ZevanError::Validation(format!(
            "upstream `{name}` is disabled; enable it before {verb}"
        )));
    }
    let op_res = if is_restart {
        state.reset_offline_recheck_backoff(&runtime_scope, name);
        state
            .upstream_pool
            .restart_upstream(
                &runtime_scope,
                name,
                &def,
                project_id.as_deref(),
                project_root.as_deref(),
            )
            .await
    } else {
        state.reset_offline_recheck_backoff(&runtime_scope, name);
        state
            .upstream_pool
            .start_upstream(
                &runtime_scope,
                name,
                &def,
                project_id.as_deref(),
                project_root.as_deref(),
            )
            .await
    };
    let body = build_lifecycle_action_response(
        state,
        &runtime_scope,
        name,
        &def,
        project_root.as_deref(),
        None,
    )
    .await?;
    op_res.map(|()| body).map_err(ZevanError::Internal)
}

/// Manually starts or wakes a single upstream service.
pub(super) async fn start_upstream_handler(
    State(state): State<Arc<GatewayState>>,
    Path((scope, name)): Path<(String, String)>,
) -> ZevanResult<impl IntoResponse> {
    Ok(Json(
        run_enabled_lifecycle_action(&state, &scope, &name, false).await?,
    ))
}

/// Manually puts a single upstream service to sleep.
pub(super) async fn sleep_upstream_handler(
    State(state): State<Arc<GatewayState>>,
    Path((scope, name)): Path<(String, String)>,
) -> ZevanResult<impl IntoResponse> {
    let snap = state.current_snapshot();
    let ScopedUpstream {
        def,
        runtime_scope,
        project_root,
        ..
    } = load_scoped_upstream(&snap, &scope, &name)?;
    let was_running = state
        .upstream_pool
        .sleep_upstream(&runtime_scope, &name, &def, false)
        .await;
    Ok(Json(
        build_lifecycle_action_response(
            &state,
            &runtime_scope,
            &name,
            &def,
            project_root.as_deref(),
            Some(was_running),
        )
        .await?,
    ))
}

/// Builds upstream lifecycle and note routes.
pub(super) fn upstream_lifecycle_routes() -> Router<Arc<GatewayState>> {
    Router::new()
        .route(
            "/upstreams/{scope}/{name}/start",
            post(start_upstream_handler),
        )
        .route(
            "/upstreams/{scope}/{name}/sleep",
            post(sleep_upstream_handler),
        )
        .route(
            "/upstreams/{scope}/{name}/restart",
            post(restart_upstream_handler),
        )
        .route("/upstreams/{scope}/{name}/note", patch(patch_upstream_note))
}

/// Updates only an upstream's UI-only display note without re-probing or restarting the service.
pub(super) async fn patch_upstream_note(
    State(state): State<Arc<GatewayState>>,
    Path((scope, name)): Path<(String, String)>,
    Json(payload): Json<dto::UpdateUpstreamNotePayload>,
) -> ZevanResult<impl IntoResponse> {
    let normalized_note = normalize_optional_text(payload.note.as_deref());
    if let Some(ref text) = normalized_note
        && text.chars().count() > MAX_UPSTREAM_NOTE_CHARS
    {
        return Err(ZevanError::Validation(format!(
            "upstream `{name}` note cannot exceed {MAX_UPSTREAM_NOTE_CHARS} characters"
        )));
    }

    let snap = state.current_snapshot();
    snap.ensure_writable()?;
    state.store.ensure_writable()?;

    let canonical_scope = if scope.eq_ignore_ascii_case("global") {
        "global"
    } else {
        snap.find_project_case_insensitive(&scope)
            .map(|(cid, _)| cid)
            .unwrap_or(scope.as_str())
    };
    let ScopedUpstream {
        mut def,
        runtime_scope,
        project_root,
        ..
    } = load_scoped_upstream(&snap, canonical_scope, &name)?;

    let mut manifest: GlobalManifest = snap.global.data.clone();
    let Some(entry) = manifest.upstreams.get_mut(&name) else {
        return Err(ZevanError::NotFound(format!("upstream `{name}` not found")));
    };
    entry.note = normalized_note.clone();
    def.note = normalized_note.clone();
    let paths = state.paths.clone();
    let expected_rev = snap.global.revision.clone();
    let new_rev = tokio::task::spawn_blocking(move || {
        save_versioned_json(
            &paths.global_file,
            &paths.backups_dir,
            "global",
            Some(expected_rev.as_str()),
            &manifest,
        )
    })
    .await
    .map_err(|err| ZevanError::Internal(format!("upstream note save worker failed: {err}")))??;

    state.reload_from_disk().await?;
    state.notify_remote_backup_change();
    let fp = def.catalog_fingerprint(project_root.as_deref());
    state.emit_upstream_status_changed(&runtime_scope, &name, def.enabled, &fp);

    Ok(Json(dto::UpdateUpstreamNoteResponse {
        ok: true,
        revision: new_rev,
        note: normalized_note,
    }))
}

/// Manually restarts a single upstream service.
pub(super) async fn restart_upstream_handler(
    State(state): State<Arc<GatewayState>>,
    Path((scope, name)): Path<(String, String)>,
) -> ZevanResult<impl IntoResponse> {
    Ok(Json(
        run_enabled_lifecycle_action(&state, &scope, &name, true).await?,
    ))
}

/// Puts all running STDIO and managed upstream services to sleep.
pub(super) async fn sleep_all_upstreams_handler(
    State(state): State<Arc<GatewayState>>,
    body: axum::body::Bytes,
) -> ZevanResult<impl IntoResponse> {
    let payload: dto::SleepAllPayload = parse_optional_body(&body)?;
    let include_always_on = payload.include_always_on.unwrap_or(true);
    let snap = state.current_snapshot();
    let slept = state
        .upstream_pool
        .sleep_all_upstreams(&snap, include_always_on)
        .await;
    for (name, def) in &snap.global.data.upstreams {
        if def.is_managed() || def.transport == TransportKind::Stdio {
            let fp = snap.catalog_fingerprint_for("global", name, def, None);
            state.emit_upstream_status_changed("global", name, def.enabled, &fp);
            if def.is_project_expanded() {
                for (pid, pdoc) in &snap.projects {
                    if def.project_scope.applies_to_project(pid) {
                        let pfp =
                            snap.catalog_fingerprint_for(pid, name, def, Some(&pdoc.data.root));
                        state.emit_upstream_status_changed(pid, name, def.enabled, &pfp);
                    }
                }
            }
        }
    }
    Ok(Json(dto::SleepAllUpstreamsResponse {
        ok: true,
        slept_count: slept,
    }))
}

#[derive(Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub(super) struct TestUpstreamPayload {
    scope: String,
    name: String,
    #[cfg_attr(test, ts(optional = nullable))]
    definition: Option<UpstreamDef>,
    #[cfg_attr(test, ts(optional = nullable))]
    project_root: Option<String>,
}

/// Tests connectivity and tool discovery for an upstream service.
pub(super) async fn test_upstream(
    State(state): State<Arc<GatewayState>>,
    Json(payload): Json<TestUpstreamPayload>,
) -> ZevanResult<impl IntoResponse> {
    let snap = state.current_snapshot();
    let raw_scope = payload.scope.trim();
    let (scope, existing_proj) = if raw_scope.eq_ignore_ascii_case("global") {
        ("global", None)
    } else {
        validate_project_id(raw_scope)?;
        if let Some((canonical_pid, pdoc)) = snap.find_project_case_insensitive(raw_scope) {
            (canonical_pid, Some(pdoc))
        } else {
            (raw_scope, None)
        }
    };
    let is_global = scope == "global";

    let (def, rt_scope, proj_id, proj_root, record_liveness) =
        if let Some(inline_def) = payload.definition {
            inline_def.validate(&payload.name)?;
            let root = if is_global {
                None
            } else {
                payload
                    .project_root
                    .as_deref()
                    .map(|r| r.trim().replace('\\', "/"))
                    .filter(|r| !r.is_empty())
                    .or_else(|| existing_proj.map(|p| p.data.root.clone()))
            };
            let pid = (!is_global).then(|| scope.to_string());
            let (effective_scope, effective_root) =
                inline_def.effective_runtime_scope(pid.as_deref().zip(root.as_deref()));
            let saved_fp = snap
                .find_upstream(effective_scope, &payload.name)
                .map(|(d, saved_root)| d.catalog_fingerprint(saved_root));
            let inline_fp = inline_def.catalog_fingerprint(effective_root);
            let matches_saved = saved_fp.as_deref() == Some(inline_fp.as_str());
            let effective_scope_owned = effective_scope.to_string();
            let effective_root_owned = effective_root.map(String::from);
            (
                inline_def,
                effective_scope_owned,
                pid,
                effective_root_owned,
                matches_saved,
            )
        } else {
            let loaded = load_scoped_upstream(&snap, scope, &payload.name)?;
            (
                loaded.def,
                loaded.runtime_scope,
                loaded.project_id,
                loaded.project_root,
                true,
            )
        };

    let result = match state
        .upstream_pool
        .probe_connection(
            &payload.name,
            &rt_scope,
            &def,
            proj_id.as_deref(),
            proj_root.as_deref(),
            ProbeOptions {
                timeout_cap: None,
                record_liveness,
                persist_catalog: record_liveness,
                cancel_token: None,
            },
        )
        .await
    {
        ProbeExecution::Completed(res) => *res,
        ProbeExecution::Cancelled => TestConnectionResult {
            ok: false,
            duration_ms: 0,
            server_info: None,
            instructions: None,
            tools: vec![],
            stderr_tail: vec![],
            error: Some("connection test cancelled".into()),
        },
    };

    if record_liveness {
        let fp = def.catalog_fingerprint(proj_root.as_deref());
        state.reset_offline_recheck_backoff(&rt_scope, &payload.name);
        state.emit_upstream_status_changed(&rt_scope, &payload.name, def.enabled, &fp);
    }

    Ok(Json(result))
}
