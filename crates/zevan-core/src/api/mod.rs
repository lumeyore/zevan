//! 管理面路由装配、静态页与公共辅助

mod backup;
mod calls;
mod clients;
mod overview;
mod projects;
mod settings;
mod tokens;
mod upstreams;

use std::{convert::Infallible, sync::Arc, time::Duration};

use axum::{
    Json, Router,
    extract::{Path, State},
    http::{StatusCode, header},
    response::{
        IntoResponse, Redirect, Response,
        sse::{Event, KeepAlive, Sse},
    },
    routing::{delete, get, patch, post},
};
use futures::{Stream, StreamExt};
use rust_embed::Embed;
use serde::Deserialize;
use serde_json::json;
use tokio_util::sync::CancellationToken;

use crate::{
    config::{AppConfig, ConfigSnapshot, EntryToken, save_versioned_json},
    error::ZevanResult,
    state::GatewayState,
    store::CallRecord,
};

#[derive(Embed)]
#[folder = "../../ui/dist"]
struct UiAssets;

/// 修订号查询参数
#[derive(Deserialize)]
pub(super) struct RevisionQuery {
    // 期望文件修订号
    pub(super) revision: Option<String>,
}

/// 组装公开访问路由
pub fn public_routes() -> Router<Arc<GatewayState>> {
    Router::new()
        .route("/health", get(get_health))
        .route("/", get(|| async { Redirect::temporary("/ui/") }))
        .route("/ui", get(|| async { Redirect::temporary("/ui/") }))
        .route("/ui/", get(serve_ui_index))
        .route("/ui/{*path}", get(serve_ui_asset))
}

/// 组装管理面接口路由
pub fn admin_api_routes() -> Router<Arc<GatewayState>> {
    Router::new()
        .route("/overview", get(overview::get_overview))
        .route("/events", get(stream_gateway_events))
        .route("/tokens", get(tokens::list_tokens))
        .route("/tokens/entry", post(tokens::create_entry_token))
        .route(
            "/tokens/entry/{id}",
            patch(tokens::update_entry_token).delete(tokens::delete_entry_token),
        )
        .route("/clients/status", get(clients::get_clients_status))
        .route("/clients/{client}/preview", post(clients::preview_client))
        .route("/clients/{client}/apply", post(clients::apply_client))
        .route(
            "/clients/snapshots",
            get(clients::get_client_snapshots).delete(clients::clear_snapshots),
        )
        .route("/clients/snapshots/{id}", delete(clients::delete_snapshot))
        .route(
            "/clients/snapshots/{id}/content",
            get(clients::get_snapshot_content),
        )
        .route(
            "/clients/snapshots/{id}/restore",
            post(clients::restore_snapshot),
        )
        .route(
            "/upstreams",
            get(upstreams::list_upstreams).post(upstreams::create_upstream),
        )
        .route("/upstreams/test", post(upstreams::test_upstream))
        .route(
            "/upstreams/recheck-offline",
            post(upstreams::recheck_offline_upstreams),
        )
        .route(
            "/upstreams/{scope}/{name}",
            get(upstreams::get_upstream_detail)
                .put(upstreams::update_upstream)
                .delete(upstreams::delete_upstream),
        )
        .route(
            "/upstreams/{scope}/{name}/logs",
            get(upstreams::get_upstream_logs),
        )
        .route(
            "/upstreams/{scope}/{name}/tools/call",
            post(upstreams::call_upstream_tool_admin),
        )
        .route(
            "/projects",
            get(projects::list_projects).post(projects::create_project),
        )
        .route(
            "/projects/{id}",
            get(projects::get_project_detail)
                .put(projects::update_project)
                .delete(projects::delete_project),
        )
        .route(
            "/projects/{id}/preview",
            get(projects::preview_project_tools),
        )
        .route("/preview/global", get(projects::preview_global_tools))
        .route("/instances", get(upstreams::list_instances))
        .route("/instances/stop", post(upstreams::stop_instance))
        .route("/sessions", get(calls::list_sessions))
        .route("/calls", get(calls::list_calls).delete(calls::clear_calls))
        .route("/calls/{id}", get(calls::get_call_detail))
        .route("/rejected/clear", post(calls::clear_rejected_item))
        .route(
            "/settings",
            get(settings::get_settings).put(settings::update_settings),
        )
        .route(
            "/settings/autostart",
            get(settings::get_autostart).put(settings::update_autostart),
        )
        .route("/settings/rotate-token", post(settings::rotate_token))
        .route("/backup/export", get(backup::backup_export))
        .route("/backup/preview", post(backup::backup_preview))
        .route("/backup/import", post(backup::backup_import))
        .route("/import/scan", post(backup::import_scan))
        .route("/import/apply", post(backup::import_apply))
}

/// 组装完整 HTTP 网关路由
pub fn build_full_router(state: Arc<GatewayState>, shutdown_ct: CancellationToken) -> Router {
    let mcp_service = crate::mcp_server::build_mcp_service(state.clone(), shutdown_ct);
    let mcp_router = Router::new()
        .route_service("/gateway", mcp_service)
        .route_layer(axum::middleware::from_fn_with_state(
            state.clone(),
            crate::mcp_server::mcp_auth_guard,
        ));

    let admin_router = admin_api_routes().route_layer(axum::middleware::from_fn_with_state(
        state.clone(),
        crate::mcp_server::admin_auth_guard,
    ));

    Router::new()
        .merge(public_routes())
        .merge(mcp_router)
        .nest("/api/v1", admin_router)
        .layer(axum::middleware::from_fn_with_state(
            state.clone(),
            crate::mcp_server::host_and_origin_guard,
        ))
        .with_state(state)
}

async fn get_health(State(state): State<Arc<GatewayState>>) -> impl IntoResponse {
    let snap = state.current_snapshot();
    Json(json!({
        "status": "ok",
        "version": env!("CARGO_PKG_VERSION"),
        "listen": snap.config.data.listen,
        "onlineSessions": state.count_online_connections(),
        "runningInstances": state.upstream_pool.count_running_instances(),
    }))
}

async fn serve_ui_index() -> Response {
    serve_embedded_file("index.html")
}

async fn serve_ui_asset(Path(path): Path<String>) -> Response {
    let clean = path.trim_start_matches('/');
    if UiAssets::get(clean).is_some() {
        serve_embedded_file(clean)
    } else {
        serve_embedded_file("index.html")
    }
}

fn serve_embedded_file(file_path: &str) -> Response {
    match UiAssets::get(file_path) {
        Some(content) => {
            let mime = mime_guess::from_path(file_path).first_or_octet_stream();
            (
                StatusCode::OK,
                [
                    (header::CONTENT_TYPE, mime.as_ref()),
                    (header::X_CONTENT_TYPE_OPTIONS, "nosniff"),
                    (header::X_FRAME_OPTIONS, "DENY"),
                ],
                content.data.into_owned(),
            )
                .into_response()
        }
        None => (StatusCode::NOT_FOUND, "UI asset not found").into_response(),
    }
}

async fn stream_gateway_events(
    State(state): State<Arc<GatewayState>>,
) -> Sse<impl Stream<Item = Result<Event, Infallible>>> {
    let rx = state.subscribe_events();
    let shutdown_ct = state.shutdown_ct.clone();
    let initial = futures::stream::once(async {
        Ok::<Event, Infallible>(Event::default().comment("connected"))
    });
    let live = futures::stream::unfold(rx, |mut rx| async move {
        loop {
            match rx.recv().await {
                Ok(ev) => {
                    let name = ev.event_name();
                    if let Ok(data) = serde_json::to_string(&ev) {
                        return Some((
                            Ok::<Event, Infallible>(Event::default().event(name).data(data)),
                            rx,
                        ));
                    }
                }
                Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => continue,
                Err(tokio::sync::broadcast::error::RecvError::Closed) => return None,
            }
        }
    });
    let stream = initial
        .chain(live)
        .take_until(shutdown_ct.cancelled_owned());

    Sse::new(stream).keep_alive(
        KeepAlive::new()
            .interval(Duration::from_secs(15))
            .text("keepalive"),
    )
}

/// 查找匹配的入口令牌
pub(super) fn find_entry_token<'a>(
    cfg: &'a AppConfig,
    name: &str,
    explicit_token: Option<&str>,
) -> Option<(usize, &'a EntryToken)> {
    if let Some(tname) = explicit_token
        && let Some(found) = cfg
            .entry_tokens
            .iter()
            .enumerate()
            .find(|(_, t)| t.name.eq_ignore_ascii_case(tname))
    {
        return Some(found);
    }
    cfg.entry_tokens.iter().enumerate().find(|(_, t)| {
        t.name.eq_ignore_ascii_case(name)
            || t.agent
                .as_deref()
                .is_some_and(|a| a.eq_ignore_ascii_case(name))
    })
}

/// 查询客户端关联预设类型
pub(super) fn resolve_client_kind_for_agent(cfg: &AppConfig, agent: &str) -> Option<String> {
    find_entry_token(cfg, agent, None).and_then(|(_, t)| t.client_kind.clone())
}

/// 解析调用记录归属的上游定义作用域
pub(super) fn resolve_upstream_call_scope<'a>(
    snap: &'a ConfigSnapshot,
    project: &'a str,
    upstream: &str,
) -> &'a str {
    let trimmed = project.trim();
    if !trimmed.is_empty() {
        if let Some(pdoc) = snap.projects.get(trimmed)
            && pdoc.data.upstreams.contains_key(upstream)
        {
            return trimmed;
        }
        if snap.global.data.upstreams.contains_key(upstream) {
            return "global";
        }
        return trimmed;
    }
    "global"
}

/// 从按时间倒序的调用记录中选取首条业务上游调用
pub(super) fn find_latest_business_call(calls: &[CallRecord]) -> Option<&CallRecord> {
    calls
        .iter()
        .find(|rec| !rec.upstream.is_empty() && rec.upstream != "zevan" && rec.status != "blocked")
}

/// 将业务调用记录构造为拓扑展示用最近调用摘要
pub(super) fn build_recent_call_summary(
    cfg: &AppConfig,
    rec: &CallRecord,
    project_override: Option<&str>,
) -> serde_json::Value {
    let proj_opt = project_override.or_else(|| {
        let trimmed = rec.project.trim();
        (!trimmed.is_empty()).then_some(trimmed)
    });
    let recent_client_kind = resolve_client_kind_for_agent(cfg, &rec.agent);
    json!({
        "clientId": crate::state::build_client_id(&rec.agent, proj_opt),
        "clientName": rec.agent,
        "clientKind": recent_client_kind,
        "serverId": rec.upstream,
        "toolName": rec.tool,
        "durationMs": rec.duration_ms,
        "ok": rec.status == "ok",
        "ts": rec.ts,
        "projectId": proj_opt,
    })
}

/// 校验并持久化全局配置后重载
pub(super) async fn save_and_reload_config(
    state: &GatewayState,
    expected_rev: Option<&str>,
    cfg: &AppConfig,
) -> ZevanResult<String> {
    cfg.validate()?;
    let rev = save_versioned_json(
        &state.paths.config_file,
        &state.paths.backups_dir,
        "config",
        expected_rev,
        cfg,
    )?;
    state.reload_from_disk().await?;
    Ok(rev)
}
