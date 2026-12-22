//! Server diagnostic stderr endpoint (`GET /api/v1/servers/{id}/stderr`) and batch upstream actions.

use std::sync::Arc;

use axum::{
    Json,
    extract::{Path, Query, State},
    response::IntoResponse,
};
use serde::{Deserialize, Serialize};

use crate::{
    config::{ProjectScope, save_versioned_json},
    error::{ZevanError, ZevanResult},
    managed::{LogStreamKind, ServiceLifecycleSnapshot, ServiceLogEntry},
    service_log::{STDERR_RING_MAX_LINES, summarize_single_line_error},
    state::{GatewayState, load_catalog_by_keys, resolve_effective_lifecycle_and_status},
    upstream::{read_upstream_log_tail, truncate_upstream_log},
};

use super::{
    dto::{self, UpstreamStatus},
    upstreams_lifecycle::{load_scoped_upstream, normalize_and_validate_project_scope},
};

/// Response payload for `GET /api/v1/servers/{id}/stderr`.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ServerStderrResponse {
    pub server_id: String,
    pub lines: Vec<String>,
    pub last_error: Option<String>,
    pub updated_at: Option<i64>,
}

/// Batch action kinds supported by `POST /api/v1/upstreams/batch`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) enum BatchUpstreamAction {
    Enable,
    Disable,
    Sleep,
    SetScope,
}

/// Request payload for `POST /api/v1/upstreams/batch`.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct BatchUpstreamPayload {
    ids: Vec<String>,
    action: BatchUpstreamAction,
    project_scope: Option<ProjectScope>,
}

/// Response payload for `POST /api/v1/upstreams/batch`.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct BatchUpstreamResponse {
    pub ok: bool,
    pub updated: Vec<String>,
    pub skipped: Vec<String>,
    pub revision: String,
}

/// Resolves a concise single-line last error for a server, returning `None` when healthy.
pub(super) fn resolve_concise_last_error(
    state: &GatewayState,
    scope: &str,
    name: &str,
    status: UpstreamStatus,
    lifecycle: &ServiceLifecycleSnapshot,
) -> Option<String> {
    if !status.is_offline() && lifecycle.last_error.is_none() {
        return None;
    }
    if let Some(ref raw) = lifecycle.last_error
        && let Some(summary) = summarize_single_line_error(raw)
    {
        return Some(summary);
    }
    if status.is_offline() {
        return state
            .upstream_pool
            .service_logs()
            .snapshot_stderr(scope, name)
            .last_error;
    }
    None
}

/// Resolves a raw server ID (allowing optional `global/` prefix) to its manifest key.
fn resolve_server_name<'a>(
    snap: &'a crate::config::ConfigSnapshot,
    raw_id: &'a str,
) -> ZevanResult<&'a str> {
    let trimmed = raw_id.trim();
    let candidate = trimmed.strip_prefix("global/").unwrap_or(trimmed);
    if snap.global.data.upstreams.contains_key(candidate) {
        return Ok(candidate);
    }
    Err(ZevanError::NotFound(format!(
        "MCP server `{raw_id}` not found"
    )))
}

#[derive(Default, Deserialize)]
pub(super) struct LogTailQuery {
    pub(super) lines: Option<usize>,
    pub(super) stream: Option<String>,
    pub(super) keyword: Option<String>,
}

/// Reads the service runtime log ring buffer with fallback to legacy disk log tails.
pub(super) async fn get_upstream_logs(
    State(state): State<Arc<GatewayState>>,
    Path((scope, name)): Path<(String, String)>,
    Query(q): Query<LogTailQuery>,
) -> ZevanResult<impl IntoResponse> {
    let snap = state.current_snapshot();
    let loaded = load_scoped_upstream(&snap, &scope, &name)?;
    let log_store = state.upstream_pool.service_logs();
    let max_lines = q.lines.unwrap_or(200).clamp(10, log_store.capacity());
    let stream_filter = LogStreamKind::parse_filter(q.stream.as_deref());
    let (mut entries, mut total) = log_store.query(
        &loaded.runtime_scope,
        &name,
        stream_filter,
        q.keyword.as_deref(),
        max_lines,
    );

    if total == 0 && stream_filter != Some(LogStreamKind::Stdout) {
        let kw_lower = q
            .keyword
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_lowercase);
        let fallback_lines =
            read_upstream_log_tail(&state.paths, &loaded.runtime_scope, &name, max_lines);
        total = fallback_lines.len();
        entries = fallback_lines
            .into_iter()
            .filter(|line| {
                kw_lower
                    .as_deref()
                    .is_none_or(|kw| line.to_lowercase().contains(kw))
            })
            .enumerate()
            .map(|(idx, line)| ServiceLogEntry {
                seq: (idx + 1) as u64,
                ts: 0,
                stream: LogStreamKind::Stderr,
                line,
            })
            .collect();
    }

    let lines: Vec<String> = entries.iter().map(|e| e.line.clone()).collect();
    Ok(Json(dto::UpstreamLogsResponse {
        scope,
        name,
        lines,
        entries,
        total,
        capacity: log_store.capacity(),
    }))
}

/// Clears in-memory ring logs and legacy disk logs for a service.
pub(super) async fn clear_upstream_logs(
    State(state): State<Arc<GatewayState>>,
    Path((scope, name)): Path<(String, String)>,
) -> ZevanResult<impl IntoResponse> {
    let snap = state.current_snapshot();
    let loaded = load_scoped_upstream(&snap, &scope, &name)?;
    state
        .upstream_pool
        .service_logs()
        .clear(&loaded.runtime_scope, &name);
    truncate_upstream_log(&state.paths, &loaded.runtime_scope, &name)?;
    Ok(Json(dto::ClearUpstreamLogsResponse {
        ok: true,
        scope,
        name,
    }))
}

/// Handles `GET /api/v1/servers/{id}/stderr`.
pub(super) async fn get_server_stderr(
    State(state): State<Arc<GatewayState>>,
    Path(id): Path<String>,
) -> ZevanResult<impl IntoResponse> {
    let snap = state.current_snapshot();
    let server_name = resolve_server_name(&snap, &id)?.to_string();
    let def = snap
        .global
        .data
        .upstreams
        .get(&server_name)
        .cloned()
        .ok_or_else(|| ZevanError::NotFound(format!("MCP server `{id}` not found")))?;

    let catalog_keys = snap.effective_catalog_lookup_keys("global", &server_name, &def, None);
    let query_name = server_name.clone();
    let has_catalog = super::run_store_read(&state.store, move |store| {
        Ok(load_catalog_by_keys(store, &query_name, &catalog_keys)?.is_some())
    })
    .await?;

    let (lifecycle, status, _) = resolve_effective_lifecycle_and_status(
        &snap,
        &state.upstream_pool,
        "global",
        &server_name,
        &def,
        has_catalog,
        None,
    );

    let mut ring = state
        .upstream_pool
        .service_logs()
        .snapshot_stderr("global", &server_name);
    if ring.lines.is_empty() {
        let disk_lines =
            read_upstream_log_tail(&state.paths, "global", &server_name, STDERR_RING_MAX_LINES);
        if !disk_lines.is_empty() {
            ring.lines = disk_lines;
        }
    }

    let last_error = resolve_concise_last_error(&state, "global", &server_name, status, &lifecycle);
    let updated_at = ring.updated_at.or(lifecycle.last_active_at);

    Ok(Json(ServerStderrResponse {
        server_id: server_name,
        lines: ring.lines,
        last_error,
        updated_at,
    }))
}

/// Handles `POST /api/v1/upstreams/batch` for atomic enable/disable/setScope or batch sleep.
pub(super) async fn batch_upstreams(
    State(state): State<Arc<GatewayState>>,
    Json(payload): Json<BatchUpstreamPayload>,
) -> ZevanResult<impl IntoResponse> {
    if payload.ids.is_empty() {
        return Err(ZevanError::Validation(
            "batch operation requires at least one server ID".into(),
        ));
    }

    let snap = state.current_snapshot();
    let mut resolved_names = Vec::with_capacity(payload.ids.len());
    for raw in &payload.ids {
        let name = resolve_server_name(&snap, raw)?.to_string();
        if !resolved_names.contains(&name) {
            resolved_names.push(name);
        }
    }

    if payload.action == BatchUpstreamAction::Sleep {
        let mut updated = Vec::new();
        let mut skipped = Vec::new();
        for name in resolved_names {
            let Some(def) = snap.global.data.upstreams.get(&name) else {
                skipped.push(name);
                continue;
            };
            if !def.enabled {
                skipped.push(name);
                continue;
            }
            let _ = state
                .upstream_pool
                .sleep_upstream("global", &name, def, false)
                .await;
            updated.push(name);
        }
        return Ok(Json(BatchUpstreamResponse {
            ok: true,
            updated,
            skipped,
            revision: snap.global.revision.clone(),
        }));
    }

    snap.ensure_writable()?;
    let mut manifest = snap.global.data.clone();
    let mut updated = Vec::new();
    let mut skipped = Vec::new();

    for name in &resolved_names {
        let Some(def) = manifest.upstreams.get_mut(name) else {
            skipped.push(name.clone());
            continue;
        };
        match payload.action {
            BatchUpstreamAction::Enable => {
                if def.enabled {
                    skipped.push(name.clone());
                } else {
                    def.enabled = true;
                    updated.push(name.clone());
                }
            }
            BatchUpstreamAction::Disable => {
                if !def.enabled {
                    skipped.push(name.clone());
                } else {
                    def.enabled = false;
                    updated.push(name.clone());
                }
            }
            BatchUpstreamAction::SetScope => {
                let scope = payload.project_scope.clone().ok_or_else(|| {
                    ZevanError::Validation(
                        "projectScope is required when action is `setScope`".into(),
                    )
                })?;
                def.project_scope = scope;
                normalize_and_validate_project_scope(name, def, &snap)?;
                updated.push(name.clone());
            }
            BatchUpstreamAction::Sleep => unreachable!(),
        }
    }

    let revision = if updated.is_empty() {
        snap.global.revision.clone()
    } else {
        let rev = save_versioned_json(
            &state.paths.global_file,
            &state.paths.backups_dir,
            "global",
            Some(snap.global.revision.as_str()),
            &manifest,
        )?;
        state.reload_from_disk().await?;
        state.notify_remote_backup_change();
        rev
    };

    Ok(Json(BatchUpstreamResponse {
        ok: true,
        updated,
        skipped,
        revision,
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

    use crate::{
        api::admin_api_routes,
        config::{DataPaths, TransportKind, UpstreamDef, save_versioned_json},
        managed::LogStreamKind,
        state::GatewayState,
    };

    async fn send_req(
        app: &axum::Router,
        method: Method,
        uri: &str,
        body: Option<Value>,
    ) -> (StatusCode, Value) {
        let mut builder = Request::builder().method(method).uri(uri);
        let req_body = if let Some(val) = body {
            builder = builder.header("content-type", "application/json");
            Body::from(serde_json::to_vec(&val).unwrap())
        } else {
            Body::empty()
        };
        let resp = app
            .clone()
            .oneshot(builder.body(req_body).unwrap())
            .await
            .unwrap();
        let status = resp.status();
        let bytes = to_bytes(resp.into_body(), usize::MAX).await.unwrap();
        let val = serde_json::from_slice(&bytes).unwrap();
        (status, val)
    }

    #[tokio::test]
    async fn server_stderr_endpoint_and_batch_actions_work() {
        let dir = tempfile::tempdir().unwrap();
        let paths = DataPaths::from_root(dir.path().to_path_buf());
        let state = GatewayState::initialize_with_executable(paths.clone(), None).unwrap();

        let snap = state.current_snapshot();
        let mut global = snap.global.data.clone();
        global.upstreams.insert(
            "demo-srv".into(),
            UpstreamDef {
                transport: TransportKind::Stdio,
                command: Some("node".into()),
                enabled: true,
                ..Default::default()
            },
        );
        save_versioned_json(
            &paths.global_file,
            &paths.backups_dir,
            "global",
            Some(&snap.global.revision),
            &global,
        )
        .unwrap();
        state.reload_from_disk().await.unwrap();

        state.upstream_pool.service_logs().push(
            "global",
            "demo-srv",
            LogStreamKind::Stderr,
            "Error: ECONNREFUSED",
        );

        let app = admin_api_routes().with_state(state.clone());
        let (st, stderr_body) = send_req(&app, Method::GET, "/servers/demo-srv/stderr", None).await;
        assert_eq!(st, StatusCode::OK);
        assert_eq!(stderr_body["serverId"], "demo-srv");
        assert_eq!(stderr_body["lines"][0], "Error: ECONNREFUSED");

        // Missing server returns 404
        let (st404, _) = send_req(&app, Method::GET, "/servers/missing/stderr", None).await;
        assert_eq!(st404, StatusCode::NOT_FOUND);

        // Batch disable flips enabled flag cleanly
        let (st_batch, batch_body) = send_req(
            &app,
            Method::POST,
            "/upstreams/batch",
            Some(json!({ "ids": ["demo-srv"], "action": "disable" })),
        )
        .await;
        assert_eq!(st_batch, StatusCode::OK);
        assert_eq!(batch_body["updated"][0], "demo-srv");
        assert!(!state.current_snapshot().global.data.upstreams["demo-srv"].enabled);

        state.shutdown_ct.cancel();
    }
}
