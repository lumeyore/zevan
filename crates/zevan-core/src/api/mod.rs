//! Admin router assembly, embedded UI serving, and shared API helpers.

mod activity;
pub(crate) mod backup;
mod calls;
mod cli;
mod clients;
pub(crate) mod dto;
pub(crate) mod market;
mod overrides;
mod overview;
mod overview_items;
mod pinned_tools;
mod projects;
mod remote_backup;
mod servers;
mod settings;
mod skills;
mod stats;
mod tokens;
mod upstreams;
mod upstreams_lifecycle;

use std::{convert::Infallible, sync::Arc, time::Duration};

use axum::{
    Json, Router,
    body::{Body, Bytes},
    extract::{DefaultBodyLimit, Path, State},
    http::{HeaderName, HeaderValue, Request, StatusCode, header},
    middleware::Next,
    response::{
        IntoResponse, Redirect, Response,
        sse::{Event, KeepAlive, Sse},
    },
    routing::{delete, get, patch, post, put},
};
use futures::{Stream, StreamExt};
use rust_embed::Embed;
use serde::Deserialize;
use tokio_util::sync::CancellationToken;
use tracing::Instrument;

use crate::{
    config::{
        AppConfig, CONFIG_MIGRATIONS, CURRENT_CONFIG_SCHEMA_VERSION, CURRENT_GLOBAL_SCHEMA_VERSION,
        ConfigSnapshot, DataPaths, EntryToken, GLOBAL_MIGRATIONS, GlobalManifest,
        normalize_optional_text, read_schema_versioned_json, save_versioned_json,
    },
    error::{REQUEST_ID_HEADER, ZevanError, ZevanResult, scope_request_id},
    state::{GatewayEvent, GatewayState},
    store::{CallRecord, ZevanStore},
};

const MAX_BACKUP_BODY_LIMIT_BYTES: usize = 513 * 1024 * 1024;
const SKILL_ARCHIVE_BODY_LIMIT_BYTES: usize = 96 * 1024 * 1024;
const UI_CONTENT_SECURITY_POLICY: &str = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: https://github.com https://avatars.githubusercontent.com; font-src 'self' data:; connect-src 'self' ipc: http://ipc.localhost; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'";

#[derive(Embed)]
#[folder = "../../ui/dist"]
struct UiAssets;

/// Query parameters carrying an expected config revision.
#[derive(Deserialize)]
pub(super) struct RevisionQuery {
    // Expected file revision hash
    pub(super) revision: Option<String>,
}

/// Builds unauthenticated public routes.
pub(crate) fn public_routes() -> Router<Arc<GatewayState>> {
    Router::new()
        .route("/health", get(get_health))
        .route("/", get(|| async { Redirect::temporary("/ui/") }))
        .route("/ui", get(|| async { Redirect::temporary("/ui/") }))
        .route("/ui/", get(serve_ui_index))
        .route("/ui/{*path}", get(serve_ui_asset))
}

/// Builds admin API routes.
pub(crate) fn admin_api_routes() -> Router<Arc<GatewayState>> {
    Router::new()
        .route("/overview", get(overview::get_overview))
        .route("/stats/overview", get(stats::get_stats_overview))
        .route("/client-activity", get(activity::get_activity))
        .route("/runtime/memory", get(get_runtime_memory))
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
        .route("/upstreams/batch", post(servers::batch_upstreams))
        .route("/servers/{id}/stderr", get(servers::get_server_stderr))
        .route("/upstreams/test", post(upstreams_lifecycle::test_upstream))
        .route(
            "/upstreams/redact-preview",
            post(upstreams::redact_upstream_preview),
        )
        .route(
            "/upstreams/managed/preflight",
            post(upstreams::preflight_managed_upstream_handler),
        )
        .route(
            "/upstreams/sleep-all",
            post(upstreams_lifecycle::sleep_all_upstreams_handler),
        )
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
        .merge(upstreams_lifecycle::upstream_lifecycle_routes())
        .route(
            "/upstreams/{scope}/{name}/logs",
            get(servers::get_upstream_logs).delete(servers::clear_upstream_logs),
        )
        .route(
            "/upstreams/{scope}/{name}/tools/call",
            post(upstreams::call_upstream_tool_admin),
        )
        .route(
            "/upstreams/{scope}/{name}/overrides",
            get(overrides::list_service_overrides),
        )
        .route(
            "/upstreams/{scope}/{name}/overrides/orphaned",
            delete(overrides::clean_orphaned_overrides),
        )
        .route(
            "/upstreams/{scope}/{name}/tools/{tool}/overrides",
            get(overrides::get_tool_overrides)
                .put(overrides::upsert_tool_override)
                .delete(overrides::delete_tool_override),
        )
        .route(
            "/upstreams/{scope}/{name}/tools/{tool}/overrides/preview",
            post(overrides::preview_tool_override),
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
            "/projects/{id}/services",
            put(projects::update_project_services),
        )
        .route(
            "/projects/{id}/upstreams",
            put(projects::update_project_services),
        )
        .route(
            "/projects/{id}/preview",
            get(projects::preview_project_tools),
        )
        .route(
            "/skills/project-counts",
            get(skills::get_project_skill_counts),
        )
        .route("/projects/{id}/skills", get(skills::get_project_skills))
        .route("/preview/global", get(projects::preview_global_tools))
        .merge(market::market_routes())
        .route("/skills", get(skills::list_skills))
        .route("/skills/count", get(skills::count_skills))
        .route("/skills/logos/{logo_id}", get(market::installed_logo))
        .route("/skills/blank", post(skills::create_blank_skill))
        .route("/skills/inspect/git", post(skills::inspect_git_skills))
        .route("/skills/inspect/local", post(skills::inspect_local_skills))
        .route(
            "/skills/inspect/archive",
            post(skills::inspect_archive_skills)
                .layer(DefaultBodyLimit::max(SKILL_ARCHIVE_BODY_LIMIT_BYTES)),
        )
        .route("/skills/import/commit", post(skills::commit_skill_import))
        .route("/skills/updates/check", post(skills::check_git_updates))
        .route("/skills/sync-stale", post(skills::sync_all_stale))
        .route(
            "/skills/batch-install-shared",
            post(skills::batch_install_shared),
        )
        .route("/skills/batch-delete", post(skills::batch_delete_skills))
        .route("/skills/scan", post(skills::scan_installed_skills))
        .route("/skills/adopt", post(skills::adopt_skills))
        .route("/skills/drift/compare", post(skills::compare_skill_drift))
        .route("/skills/drift/resolve", post(skills::resolve_skill_drift))
        .route("/skills/installed", get(skills::list_installed_clients))
        .route("/skills/clients", get(skills::list_skill_clients))
        .route(
            "/skills/clients/override",
            put(skills::upsert_skill_client_override),
        )
        .route(
            "/skills/clients/{id}",
            delete(skills::delete_custom_skill_client),
        )
        .route("/skills/tags", get(skills::list_skill_tags))
        .route("/skills/tags/batch", put(skills::batch_update_tags))
        .route(
            "/skills/tags/{tagId}",
            put(skills::rename_skill_tag).delete(skills::delete_skill_tag),
        )
        .route("/skills/unmanaged/files", get(skills::list_unmanaged_files))
        .route("/skills/unmanaged/read", get(skills::read_unmanaged_file))
        .route(
            "/skills/unmanaged/remove",
            post(skills::remove_unmanaged_skill),
        )
        .route(
            "/skills/installs/{installId}/repair",
            post(skills::repair_install),
        )
        .route(
            "/skills/installs/{installId}/sync",
            post(skills::sync_install),
        )
        .route(
            "/skills/{id}",
            get(skills::get_skill_detail)
                .put(skills::update_skill_meta)
                .delete(skills::delete_skill),
        )
        .route("/skills/{id}/update", post(skills::pull_git_update))
        .route("/skills/{id}/tags", put(skills::set_skill_tags))
        .route("/skills/{id}/files/read", get(skills::read_skill_file))
        .route(
            "/skills/{id}/files",
            put(skills::save_skill_file).delete(skills::delete_skill_file),
        )
        .route(
            "/skills/{id}/versions/{versionId}",
            delete(skills::delete_skill_version),
        )
        .route(
            "/skills/{id}/versions/{versionId}/diff",
            get(skills::diff_skill_version),
        )
        .route(
            "/skills/{id}/versions/{versionId}/restore",
            post(skills::restore_skill_version),
        )
        .route("/skills/{id}/install", post(skills::install_skill))
        .route("/skills/{id}/uninstall", post(skills::uninstall_skill))
        .route("/skills/{id}/install-all", post(skills::toggle_all_clients))
        .merge(skills::skill_v030_routes())
        .route(
            "/pinned-tools/recommendations",
            get(pinned_tools::get_pin_recommendations),
        )
        .route("/pinned-tools", put(pinned_tools::update_pinned_tools))
        .route("/instances", get(upstreams::list_instances))
        .route("/instances/stop", post(upstreams::stop_instance))
        .route("/sessions", get(calls::list_sessions))
        .route("/sessions/sync-tools", post(calls::sync_session_tools))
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
        .route(
            "/backup/preview",
            post(backup::backup_preview).layer(DefaultBodyLimit::max(MAX_BACKUP_BODY_LIMIT_BYTES)),
        )
        .route(
            "/backup/import",
            post(backup::backup_import).layer(DefaultBodyLimit::max(MAX_BACKUP_BODY_LIMIT_BYTES)),
        )
        .route(
            "/backup/remote/config",
            get(remote_backup::get_remote_config).put(remote_backup::put_remote_config),
        )
        .route(
            "/backup/remote/test",
            post(remote_backup::test_remote_connection),
        )
        .route(
            "/backup/remote/snapshots",
            get(remote_backup::list_remote_snapshots),
        )
        .route(
            "/backup/remote/snapshots/{name}",
            delete(remote_backup::delete_remote_snapshot),
        )
        .route(
            "/backup/remote/upload",
            post(remote_backup::upload_remote_snapshot),
        )
        .route(
            "/backup/remote/restore",
            post(remote_backup::restore_remote_snapshot),
        )
        .route("/import/scan", post(backup::import_scan))
        .route("/import/apply", post(backup::import_apply))
        .route("/cli/status", get(cli::get_cli_status))
        .route("/cli/install-skill", post(cli::install_cli_skill))
}

/// Generates a per-request trace ID and attaches it to response headers and tracing spans.
async fn request_id_middleware(req: Request<Body>, next: Next) -> Response {
    let request_id = uuid::Uuid::new_v4().to_string();
    let span = tracing::info_span!(
        "http_request",
        request_id = %request_id,
        method = %req.method(),
        path = %req.uri().path(),
    );
    let mut resp = scope_request_id(request_id.clone(), next.run(req).instrument(span)).await;
    if let Ok(val) = HeaderValue::from_str(&request_id) {
        resp.headers_mut()
            .insert(HeaderName::from_static(REQUEST_ID_HEADER), val);
    }
    resp
}

/// Assembles the full HTTP gateway router.
pub(crate) fn build_full_router(
    state: Arc<GatewayState>,
    shutdown_ct: CancellationToken,
) -> Router {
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
        .layer(axum::middleware::from_fn(request_id_middleware))
        .with_state(state)
}

async fn get_health(State(state): State<Arc<GatewayState>>) -> impl IntoResponse {
    let snap = state.current_snapshot();
    Json(dto::HealthResponse {
        status: "ok",
        version: env!("CARGO_PKG_VERSION"),
        listen: snap.config.data.listen.clone(),
        online_sessions: state.count_online_connections(),
        running_instances: state.upstream_pool.count_running_instances(),
    })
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

/// Returns the Cache-Control header value for an embedded UI asset path.
fn cache_control_for_embedded_file(file_path: &str) -> &'static str {
    if file_path.starts_with("assets/") {
        "public, max-age=31536000, immutable"
    } else {
        "no-cache"
    }
}

fn serve_embedded_file(file_path: &str) -> Response {
    let sec_headers = [
        (header::CONTENT_SECURITY_POLICY, UI_CONTENT_SECURITY_POLICY),
        (header::REFERRER_POLICY, "no-referrer"),
        (header::X_CONTENT_TYPE_OPTIONS, "nosniff"),
        (header::X_FRAME_OPTIONS, "DENY"),
    ];
    match UiAssets::get(file_path) {
        Some(content) => {
            let mime = mime_guess::from_path(file_path).first_or_octet_stream();
            let cache_control = cache_control_for_embedded_file(file_path);
            (
                StatusCode::OK,
                sec_headers,
                [
                    (header::CONTENT_TYPE, mime.as_ref()),
                    (header::CACHE_CONTROL, cache_control),
                ],
                content.data.into_owned(),
            )
                .into_response()
        }
        None => (StatusCode::NOT_FOUND, sec_headers, "UI asset not found").into_response(),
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
                Err(tokio::sync::broadcast::error::RecvError::Lagged(skipped)) => {
                    let ev = GatewayEvent::ResyncRequired { skipped };
                    if let Ok(data) = serde_json::to_string(&ev) {
                        return Some((
                            Ok::<Event, Infallible>(
                                Event::default().event(ev.event_name()).data(data),
                            ),
                            rx,
                        ));
                    }
                }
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

/// Finds a matching entry token by name or token value.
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

/// Resolves the preset client kind associated with an agent name.
pub(super) fn resolve_client_kind_for_agent(cfg: &AppConfig, agent: &str) -> Option<String> {
    find_entry_token(cfg, agent, None).and_then(|(_, t)| t.client_kind.clone())
}

/// Resolves the logical scope for a call record under single-track storage.
pub(super) fn resolve_upstream_call_scope<'a>(
    snap: &'a ConfigSnapshot,
    project: &'a str,
    upstream: &str,
) -> &'a str {
    let trimmed = project.trim();
    if !trimmed.is_empty()
        && let Some(def) = snap.global.data.upstreams.get(upstream)
        && def.project_scope.contains_project(trimmed)
    {
        return trimmed;
    }
    "global"
}

/// Selects the first business upstream call from a reverse-chronological call list.
pub(super) fn find_latest_business_call(calls: &[CallRecord]) -> Option<&CallRecord> {
    calls
        .iter()
        .find(|rec| !rec.upstream.is_empty() && rec.upstream != "zevan" && rec.status != "blocked")
}

/// Builds a recent call summary DTO for topology display.
fn build_recent_call_summary(
    cfg: &AppConfig,
    rec: &CallRecord,
    project_override: Option<&str>,
) -> dto::RecentCallSummary {
    let proj_opt = project_override.or_else(|| {
        let trimmed = rec.project.trim();
        (!trimmed.is_empty()).then_some(trimmed)
    });
    let recent_client_kind = resolve_client_kind_for_agent(cfg, &rec.agent);
    dto::RecentCallSummary {
        log_id: project_override.is_none().then_some(rec.id),
        client_id: crate::state::build_client_id(&rec.agent, proj_opt),
        client_name: rec.agent.clone(),
        client_kind: recent_client_kind,
        server_id: rec.upstream.clone(),
        tool_name: rec.tool.clone(),
        duration_ms: rec.duration_ms,
        ok: rec.status == "ok",
        ts: rec.ts,
        project_id: proj_opt.map(String::from),
    }
}

/// Validates, persists, and reloads the global configuration.
pub(super) async fn save_and_reload_config(
    state: &GatewayState,
    expected_rev: Option<&str>,
    cfg: &AppConfig,
) -> ZevanResult<String> {
    state.current_snapshot().ensure_writable()?;
    cfg.validate()?;
    let rev = save_versioned_json(
        &state.paths.config_file,
        &state.paths.backups_dir,
        "config",
        expected_rev,
        cfg,
    )?;
    state.reload_from_disk().await?;
    state.notify_remote_backup_change();
    Ok(rev)
}

/// Parses an optional JSON request body, returning default when empty.
pub(super) fn parse_optional_body<T: Default + for<'de> Deserialize<'de>>(
    bytes: &Bytes,
) -> ZevanResult<T> {
    if bytes.iter().all(|b| b.is_ascii_whitespace()) {
        return Ok(T::default());
    }
    serde_json::from_slice(bytes)
        .map_err(|e| ZevanError::Validation(format!("invalid JSON request body: {e}")))
}

/// Deserializes a three-state optional text patch field.
pub(super) fn deserialize_patch_optional_text<'de, D>(
    deserializer: D,
) -> Result<Option<Option<String>>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    let opt = Option::<String>::deserialize(deserializer)?;
    Ok(Some(normalize_optional_text(opt.as_deref())))
}

/// Executes a read-only store query on the blocking thread pool.
pub(super) async fn run_store_read<T, F>(store: &Arc<ZevanStore>, f: F) -> ZevanResult<T>
where
    T: Send + 'static,
    F: FnOnce(&ZevanStore) -> ZevanResult<T> + Send + 'static,
{
    let store = Arc::clone(store);
    tokio::task::spawn_blocking(move || f(&store))
        .await
        .map_err(|err| ZevanError::Internal(format!("storage read task aborted: {err}")))?
}

/// Updates derived `config.json` state with optimistic retry on revision conflicts.
pub(super) fn update_config_with_retry<F>(paths: &DataPaths, mut mutate: F) -> ZevanResult<()>
where
    F: FnMut(&mut AppConfig) -> bool,
{
    const MAX_ATTEMPTS: usize = 4;
    for attempt in 0..MAX_ATTEMPTS {
        let (mut cfg, rev) = read_schema_versioned_json::<AppConfig>(
            &paths.config_file,
            CURRENT_CONFIG_SCHEMA_VERSION,
            CONFIG_MIGRATIONS,
        )?;
        if !mutate(&mut cfg) {
            return Ok(());
        }
        match save_versioned_json(
            &paths.config_file,
            &paths.backups_dir,
            "config",
            Some(&rev),
            &cfg,
        ) {
            Ok(_) => return Ok(()),
            Err(ZevanError::RevisionConflict) if attempt + 1 < MAX_ATTEMPTS => continue,
            Err(err) => return Err(err),
        }
    }
    Err(ZevanError::RevisionConflict)
}

/// Updates `global.json` with optimistic retry on revision conflicts.
pub(super) fn update_global_with_retry<F>(paths: &DataPaths, mut mutate: F) -> ZevanResult<bool>
where
    F: FnMut(&mut GlobalManifest) -> bool,
{
    const MAX_ATTEMPTS: usize = 4;
    for attempt in 0..MAX_ATTEMPTS {
        let (mut manifest, rev) = read_schema_versioned_json::<GlobalManifest>(
            &paths.global_file,
            CURRENT_GLOBAL_SCHEMA_VERSION,
            GLOBAL_MIGRATIONS,
        )?;
        if !mutate(&mut manifest) {
            return Ok(false);
        }
        match save_versioned_json(
            &paths.global_file,
            &paths.backups_dir,
            "global",
            Some(&rev),
            &manifest,
        ) {
            Ok(_) => return Ok(true),
            Err(ZevanError::RevisionConflict) if attempt + 1 < MAX_ATTEMPTS => continue,
            Err(err) => return Err(err),
        }
    }
    Err(ZevanError::RevisionConflict)
}

/// Resolves the display name for a session's client.
fn resolve_session_display_name(
    token_name: Option<&str>,
    client_name: &str,
    agent: &str,
) -> Option<String> {
    if let Some(tk) = token_name
        .map(str::trim)
        .filter(|s| !s.is_empty() && !s.eq_ignore_ascii_case("default"))
    {
        return Some(tk.to_string());
    }
    let cname = client_name.trim();
    if !cname.is_empty() {
        return Some(cname.to_string());
    }
    let ag = agent.trim();
    if !ag.is_empty() && ag != "unknown" {
        return Some(ag.to_string());
    }
    None
}

/// Enriches running upstream instances with owning session client display names.
async fn enrich_instances_client_names(
    state: &GatewayState,
    instances: &mut [crate::upstream::InstanceInfoDto],
) {
    if !instances.iter().any(|i| i.owner_session.is_some()) {
        return;
    }
    let mut name_by_session: std::collections::HashMap<String, String> = state
        .list_active_sessions()
        .into_iter()
        .filter_map(|s| {
            let name =
                resolve_session_display_name(s.token_name.as_deref(), &s.client_name, &s.agent)?;
            Some((s.id, name))
        })
        .collect();
    let mut has_missing = false;
    for inst in instances.iter_mut() {
        if let Some(ref sid) = inst.owner_session {
            if let Some(name) = name_by_session.get(sid) {
                inst.client_name = Some(name.clone());
            } else {
                has_missing = true;
            }
        }
    }
    if has_missing
        && let Ok(recent) = run_store_read(&state.store, |s| s.list_recent_sessions(100)).await
    {
        for rec in recent {
            if let Some(name) = resolve_session_display_name(None, &rec.client_name, &rec.agent) {
                name_by_session.entry(rec.id).or_insert(name);
            }
        }
        for inst in instances.iter_mut() {
            if inst.client_name.is_none()
                && let Some(ref sid) = inst.owner_session
                && let Some(name) = name_by_session.get(sid)
            {
                inst.client_name = Some(name.clone());
            }
        }
    }
}

/// Appends offline managed service failures deduplicated by service name.
fn append_offline_server_failures(
    servers: &[dto::OverviewServerItem],
    failed_upstreams: &mut Vec<dto::FailedInstanceItem>,
) {
    for srv in servers {
        if !srv.enabled || !srv.status.is_offline() {
            continue;
        }
        if failed_upstreams.iter().any(|f| f.name == srv.raw_name) {
            continue;
        }
        failed_upstreams.push(dto::FailedInstanceItem {
            scope: "global".to_string(),
            name: srv.raw_name.clone(),
            transport: srv.transport,
            kind: "failed".into(),
            ts: srv
                .lifecycle
                .last_active_at
                .unwrap_or_else(|| chrono::Utc::now().timestamp()),
            message: srv
                .lifecycle
                .last_error
                .clone()
                .unwrap_or_else(|| "service offline".into()),
        });
    }
}

/// Lightweight runtime memory endpoint reporting gateway process and running managed service memory.
async fn get_runtime_memory(State(state): State<Arc<GatewayState>>) -> impl IntoResponse {
    let (self_memory_bytes, memory_map) =
        state.upstream_pool.sample_running_memory_with_self().await;
    let mut services: Vec<dto::RuntimeServiceMemoryItem> = memory_map
        .into_iter()
        .map(
            |((scope, name), memory_bytes)| dto::RuntimeServiceMemoryItem {
                scope,
                name,
                memory_bytes,
            },
        )
        .collect();
    services.sort_by(|a, b| (&a.scope, &a.name).cmp(&(&b.scope, &b.name)));
    Json(dto::RuntimeMemoryResponse {
        self_memory_bytes,
        services,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn embedded_file_cache_control_sets_immutable_for_hashed_assets_and_no_cache_for_index() {
        assert_eq!(
            cache_control_for_embedded_file("assets/index-AbCd1234.js"),
            "public, max-age=31536000, immutable"
        );
        assert_eq!(
            cache_control_for_embedded_file("assets/react-vendor-XyZ987.js"),
            "public, max-age=31536000, immutable"
        );
        assert_eq!(cache_control_for_embedded_file("index.html"), "no-cache");
        assert_eq!(cache_control_for_embedded_file("theme-boot.js"), "no-cache");
    }

    #[test]
    fn update_config_with_retry_retries_on_concurrent_revision_conflict() {
        let dir = tempfile::tempdir().unwrap();
        let paths = DataPaths::from_root(dir.path().to_path_buf());
        paths.ensure_dirs().unwrap();
        let initial = AppConfig::generate_default();
        save_versioned_json(
            &paths.config_file,
            &paths.backups_dir,
            "config",
            None,
            &initial,
        )
        .unwrap();

        let mut attempts = 0usize;
        update_config_with_retry(&paths, |cfg| {
            attempts += 1;
            if attempts == 1 {
                let mut concurrent = cfg.clone();
                concurrent.close_to_tray = !concurrent.close_to_tray;
                save_versioned_json(
                    &paths.config_file,
                    &paths.backups_dir,
                    "config",
                    None,
                    &concurrent,
                )
                .unwrap();
            }
            cfg.freeze_session_tools = !cfg.freeze_session_tools;
            true
        })
        .unwrap();

        assert_eq!(attempts, 2);
        let (latest, _): (AppConfig, String) = read_schema_versioned_json(
            &paths.config_file,
            CURRENT_CONFIG_SCHEMA_VERSION,
            CONFIG_MIGRATIONS,
        )
        .unwrap();
        assert_eq!(latest.close_to_tray, !initial.close_to_tray);
        assert_eq!(latest.freeze_session_tools, !initial.freeze_session_tools);
    }

    #[tokio::test]
    async fn inspect_archive_accepts_body_above_64_mib_for_base64_headroom() {
        use axum::http::Request;
        use tower::ServiceExt;

        let dir = tempfile::tempdir().unwrap();
        let paths = DataPaths::from_root(dir.path().to_path_buf());
        let state = GatewayState::initialize(paths).unwrap();
        let app = admin_api_routes().with_state(state);

        // 65 MiB payload exceeds legacy 64 MiB limit yet fits inside 96 MiB Base64 headroom
        let mut raw = Vec::with_capacity(65 * 1024 * 1024 + 64);
        raw.extend_from_slice(br#"{"fileName":"big.zip","contentBase64":""#);
        raw.resize(raw.len() + 65 * 1024 * 1024, b'!');
        raw.extend_from_slice(br#""}"#);

        let req = Request::builder()
            .method("POST")
            .uri("/skills/inspect/archive")
            .header(header::CONTENT_TYPE, "application/json")
            .body(Body::from(raw))
            .unwrap();
        let resp = app.oneshot(req).await.unwrap();
        assert_ne!(resp.status(), StatusCode::PAYLOAD_TOO_LARGE);
        assert_eq!(resp.status(), StatusCode::BAD_REQUEST);
    }
}
