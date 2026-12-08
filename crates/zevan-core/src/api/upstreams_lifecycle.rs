//! Upstream service lifecycle control endpoints.

use std::sync::Arc;

use axum::{
    Json,
    extract::{Path, State},
    response::IntoResponse,
};

use crate::{
    config::{TransportKind, UpstreamDef, catalog_scope_key},
    error::{ZevanError, ZevanResult},
    state::GatewayState,
};

use super::{
    dto, parse_optional_body,
    upstreams::{ScopedUpstream, load_scoped_upstream},
};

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

    let has_catalog = state
        .store
        .get_catalog_cached(name, catalog_scope_key(scope), &fp)?
        .is_some();
    let (_, memory_map) = state.upstream_pool.sample_running_memory_with_self().await;
    let (lifecycle, status_enum) = state.upstream_pool.lifecycle_snapshot_and_status(
        scope,
        name,
        def,
        has_catalog,
        Some(&memory_map),
    );
    Ok(dto::UpstreamLifecycleActionResponse {
        ok: true,
        scope: scope.to_string(),
        name: name.to_string(),
        status: status_enum,
        health: status_enum.health(),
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
        state
            .upstream_pool
            .restart_upstream(
                scope,
                name,
                &def,
                project_id.as_deref(),
                project_root.as_deref(),
            )
            .await
    } else {
        state
            .upstream_pool
            .start_upstream(
                scope,
                name,
                &def,
                project_id.as_deref(),
                project_root.as_deref(),
            )
            .await
    };
    let body =
        build_lifecycle_action_response(state, scope, name, &def, project_root.as_deref(), None)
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
        def, project_root, ..
    } = load_scoped_upstream(&snap, &scope, &name)?;
    let was_running = state
        .upstream_pool
        .sleep_upstream(&scope, &name, &def, false)
        .await;
    Ok(Json(
        build_lifecycle_action_response(
            &state,
            &scope,
            &name,
            &def,
            project_root.as_deref(),
            Some(was_running),
        )
        .await?,
    ))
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
        }
    }
    for (pid, pdoc) in &snap.projects {
        for (name, def) in &pdoc.data.upstreams {
            if def.is_managed() || def.transport == TransportKind::Stdio {
                let fp = snap.catalog_fingerprint_for(pid, name, def, Some(&pdoc.data.root));
                state.emit_upstream_status_changed(pid, name, def.enabled, &fp);
            }
        }
    }
    Ok(Json(dto::SleepAllUpstreamsResponse {
        ok: true,
        slept_count: slept,
    }))
}
