//! Project manifest management and tool-view preview endpoints.

use std::{collections::HashSet, sync::Arc};

use axum::{
    Json,
    extract::{Path, Query, State},
    response::IntoResponse,
};
use chrono::Utc;
use indexmap::IndexMap;
use serde::Deserialize;

use crate::{
    config::{
        ProjectManifest, ProjectScope, UpstreamDef, dedup_trimmed_strings, delete_project_file,
        normalize_optional_text, normalize_token_color, rename_and_save_project_json,
        save_versioned_json, validate_project_id, validate_project_manifest,
    },
    error::{ZevanError, ZevanResult},
    naming::build_view_preview,
    state::GatewayState,
    store::CallFilter,
};

use super::{
    RevisionQuery, build_recent_call_summary, deserialize_patch_optional_text, dto,
    find_latest_business_call,
};

/// Validates and normalizes an optional hex project color.
fn parse_optional_project_color(raw: Option<&str>) -> ZevanResult<Option<String>> {
    match normalize_optional_text(raw) {
        Some(text) => normalize_token_color(&text).map(Some).ok_or_else(|| {
            ZevanError::Validation(format!("invalid project color `{text}`; expected #RRGGBB"))
        }),
        None => Ok(None),
    }
}

/// Lists registered projects with online connection counts.
pub(super) async fn list_projects(
    State(state): State<Arc<GatewayState>>,
) -> ZevanResult<impl IntoResponse> {
    // Current config snapshot
    let snap = state.current_snapshot();
    let base_url = state.effective_mcp_base_url(&snap);
    // Online connection counts per project
    let online_by_project = state.count_online_connections_by_project();
    tokio::task::spawn_blocking(move || {
        // Collected project list items
        let mut items = Vec::new();

        // Assemble project summaries and online connection counts
        for (pid, pdoc) in &snap.projects {
            let service_names: Vec<String> = snap
                .global
                .data
                .upstreams
                .iter()
                .filter(|(_, def)| def.project_scope.contains_project(pid))
                .map(|(name, _)| name.clone())
                .collect();
            let upstream_count = service_names.len();
            let online = online_by_project.get(pid).copied().unwrap_or(0);

            items.push(dto::ProjectSummary {
                id: pid.clone(),
                name: pdoc.data.display_name(pid).to_string(),
                raw_name: pdoc.data.name.clone(),
                root: pdoc.data.root.clone(),
                root_exists: std::path::Path::new(&pdoc.data.root).is_dir(),
                description: pdoc.data.description.clone(),
                note: pdoc.data.note.clone(),
                color: pdoc.data.color.clone(),
                revision: pdoc.revision.clone(),
                upstream_count,
                project_upstream_count: upstream_count,
                service_names,
                online_sessions: online,
                entry_url: format!("{base_url}?project={pid}"),
            });
        }

        Json(dto::ProjectsListResponse { items })
    })
    .await
    .map_err(|e| ZevanError::Internal(e.to_string()))
}

#[derive(Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub(super) struct CreateProjectPayload {
    id: String,
    name: String,
    root: String,
    #[serde(default)]
    #[cfg_attr(test, ts(optional = nullable))]
    description: Option<String>,
    #[serde(default)]
    #[cfg_attr(test, ts(optional = nullable))]
    note: Option<String>,
    #[serde(default)]
    #[cfg_attr(test, ts(optional = nullable))]
    color: Option<String>,
}

/// Creates a new project manifest.
pub(super) async fn create_project(
    State(state): State<Arc<GatewayState>>,
    Json(payload): Json<CreateProjectPayload>,
) -> ZevanResult<impl IntoResponse> {
    let pid = payload.id.trim().to_string();
    validate_project_id(&pid)?;

    let snap = state.current_snapshot();
    snap.ensure_writable()?;
    if let Some((conflict_id, _)) = snap.find_project_case_insensitive(&pid) {
        return Err(ZevanError::Conflict(format!(
            "project ID `{pid}` conflicts with existing project `{conflict_id}`"
        )));
    }
    let target = state.paths.project_file(&pid);
    let paths = state.paths.clone();
    let (pid, rev) = super::run_store_read(&state.store, move |store| {
        if target.try_exists()? {
            return Err(ZevanError::Conflict(format!(
                "project `{pid}` already exists"
            )));
        }

        let color = parse_optional_project_color(payload.color.as_deref())?;
        let manifest = ProjectManifest {
            name: payload.name.trim().to_string(),
            root: payload.root.trim().replace('\\', "/"),
            description: normalize_optional_text(payload.description.as_deref()),
            note: normalize_optional_text(payload.note.as_deref()),
            color,
            ..ProjectManifest::default()
        };
        validate_project_manifest(&pid, &manifest)?;

        let rev = save_versioned_json(
            &target,
            &paths.backups_dir,
            &format!("projects_{pid}"),
            None,
            &manifest,
        )?;

        store.clear_rejected("unregistered_project", Some(&pid))?;
        Ok((pid, rev))
    })
    .await?;
    state.reload_from_disk().await?;
    state.notify_remote_backup_change();
    Ok(Json(dto::ProjectMutationResponse {
        ok: true,
        id: pid,
        revision: rev,
    }))
}

/// Returns detailed configuration and status for a single project.
pub(super) async fn get_project_detail(
    State(state): State<Arc<GatewayState>>,
    Path(id): Path<String>,
) -> ZevanResult<impl IntoResponse> {
    let snap = state.current_snapshot();
    let pdoc = snap
        .projects
        .get(&id)
        .ok_or_else(|| ZevanError::NotFound(format!("project `{id}` not found")))?;

    let active_sessions = state.list_project_online_sessions(&id);

    let project_id = id.clone();
    let seven_days_ago = Utc::now().timestamp() - 7 * 86_400;
    let root = pdoc.data.root.clone();
    let (recent_project_calls, usage_rows, root_exists) =
        super::run_store_read(&state.store, move |store| {
            let calls = store.query_calls(&CallFilter {
                projects: vec![project_id],
                limit: Some(50),
                ..Default::default()
            })?;
            let usage = store.usage_breakdown_since(seven_days_ago)?;
            Ok((calls, usage, std::path::Path::new(&root).is_dir()))
        })
        .await?;
    let recent_call = find_latest_business_call(&recent_project_calls)
        .map(|rec| build_recent_call_summary(&snap.config.data, rec, Some(id.as_str())));

    let call_stats: Vec<_> = usage_rows.into_iter().filter(|r| r.project == id).collect();

    let static_agg = state.admin_static_agg(&snap)?;
    let (_, memory_map) = state.upstream_pool.sample_running_memory_with_self().await;
    let mut redacted_upstreams: IndexMap<String, UpstreamDef> = IndexMap::new();
    let mut bound_services: Vec<dto::ProjectServiceSummary> = Vec::new();
    for (uname, def) in &snap.global.data.upstreams {
        if !def.project_scope.contains_project(&id) {
            continue;
        }
        redacted_upstreams.insert(uname.clone(), def.redacted_clone());
        let (rt_scope, _) = def.effective_runtime_scope(Some((&id, &pdoc.data.root)));
        let srv_agg = static_agg
            .services
            .get(&(rt_scope.to_string(), uname.clone()))
            .or_else(|| {
                static_agg
                    .services
                    .get(&("global".to_string(), uname.clone()))
            })
            .copied()
            .unwrap_or_default();
        let (_, status_enum) = state.upstream_pool.lifecycle_snapshot_and_status(
            rt_scope,
            uname,
            def,
            srv_agg.has_catalog,
            Some(&memory_map),
        );
        bound_services.push(dto::ProjectServiceSummary {
            name: uname.clone(),
            title: def.title.clone(),
            description: def.description.clone(),
            icon: def.icon.clone(),
            note: def.note.clone(),
            transport: def.transport,
            enabled: def.enabled,
            project_scope: def.project_scope.clone(),
            exposed_tools: srv_agg.token_totals.enabled_tool_count,
            total_tools: srv_agg.total_tools,
            status: status_enum,
            health: status_enum.health(),
        });
    }

    let base_url = state.effective_mcp_base_url(&snap);
    Ok(Json(dto::ProjectDetail {
        entry_url: format!("{base_url}?project={id}"),
        id,
        revision: pdoc.revision.clone(),
        root_exists,
        manifest: dto::ProjectManifestView {
            name: pdoc.data.name.clone(),
            root: pdoc.data.root.clone(),
            description: pdoc.data.description.clone(),
            note: pdoc.data.note.clone(),
            color: pdoc.data.color.clone(),
            disabled_tools: pdoc.data.disabled_tools.clone(),
            pinned_tools: pdoc.data.pinned_tools.clone(),
            upstreams: redacted_upstreams,
        },
        services: bound_services,
        online_sessions: active_sessions,
        recent_call,
        call_stats_7d: call_stats.into_iter().map(Into::into).collect(),
        known_agents: snap.config.data.all_known_agent_ids(),
    }))
}

#[derive(Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub(super) struct UpdateProjectPayload {
    #[cfg_attr(test, ts(optional = nullable))]
    revision: Option<String>,
    #[serde(default)]
    #[cfg_attr(test, ts(optional = nullable))]
    new_id: Option<String>,
    name: String,
    root: String,
    #[serde(default, deserialize_with = "deserialize_patch_optional_text")]
    #[cfg_attr(test, ts(optional = nullable, type = "string | null"))]
    description: Option<Option<String>>,
    #[serde(default, deserialize_with = "deserialize_patch_optional_text")]
    #[cfg_attr(test, ts(optional = nullable, type = "string | null"))]
    note: Option<Option<String>>,
    #[serde(default, deserialize_with = "deserialize_patch_optional_text")]
    #[cfg_attr(test, ts(optional = nullable, type = "string | null"))]
    color: Option<Option<String>>,
    #[cfg_attr(test, ts(optional = nullable))]
    disabled_tools: Option<Vec<String>>,
    #[serde(default)]
    #[cfg_attr(test, ts(optional = nullable))]
    pinned_tools: Option<Vec<String>>,
}

/// Updates or renames an existing project manifest, cascading `newId` into `global.json` `projectScope`.
pub(super) async fn update_project(
    State(state): State<Arc<GatewayState>>,
    Path(id): Path<String>,
    Json(payload): Json<UpdateProjectPayload>,
) -> ZevanResult<impl IntoResponse> {
    tokio::spawn(apply_project_update(state, id, payload))
        .await
        .map_err(|err| ZevanError::Internal(format!("project update task failed: {err}")))?
}

/// Updates the project while the task owns the installation lock independently of the request.
async fn apply_project_update(
    state: Arc<GatewayState>,
    id: String,
    payload: UpdateProjectPayload,
) -> ZevanResult<Json<dto::ProjectMutationResponse>> {
    let skill_storage_guard = state.write_skill_storage().await;
    let snap = state.current_snapshot();
    let existing = snap
        .projects
        .get(&id)
        .ok_or_else(|| ZevanError::NotFound(format!("project `{id}` not found")))?;

    let target_id = payload
        .new_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(&id)
        .to_string();
    validate_project_id(&target_id)?;

    let is_renamed = target_id != id;
    if is_renamed {
        if let Some(conflict_id) = snap
            .projects
            .keys()
            .find(|other| other.as_str() != id.as_str() && other.eq_ignore_ascii_case(&target_id))
        {
            return Err(ZevanError::Conflict(format!(
                "project ID `{target_id}` conflicts with existing project `{conflict_id}`"
            )));
        }
        let case_only = target_id.eq_ignore_ascii_case(&id);
        if !case_only && state.paths.project_file(&target_id).exists() {
            return Err(ZevanError::Conflict(format!(
                "project ID `{target_id}` already exists"
            )));
        }
    }

    let disabled_tools = match payload.disabled_tools {
        Some(list) => dedup_trimmed_strings(&list),
        None => existing.data.disabled_tools.clone(),
    };
    let pinned_tools = match payload.pinned_tools {
        Some(list) => {
            let canonical = crate::tool_search::canonicalize_pinned_tools(&list);
            crate::tool_search::filter_project_pinned_tools(&snap, &id, &canonical)
        }
        None => existing.data.pinned_tools.clone(),
    };

    let description = match payload.description {
        Some(next_desc) => next_desc,
        None => existing.data.description.clone(),
    };
    let note = match payload.note {
        Some(next_note) => next_note,
        None => existing.data.note.clone(),
    };
    let color = match payload.color {
        Some(next_color) => parse_optional_project_color(next_color.as_deref())?,
        None => existing.data.color.clone(),
    };
    let old_root = existing.data.root.clone();

    let manifest = ProjectManifest {
        schema_version: existing.data.schema_version,
        name: payload.name.trim().to_string(),
        root: payload.root.trim().replace('\\', "/"),
        description,
        note,
        color,
        disabled_tools,
        pinned_tools,
    };
    validate_project_manifest(&target_id, &manifest)?;
    snap.ensure_writable()?;

    let new_root = manifest.root.as_str();
    let root_changed =
        crate::skills::fs_links::resolve_parent_symlinks(std::path::Path::new(&old_root))
            != crate::skills::fs_links::resolve_parent_symlinks(std::path::Path::new(new_root));
    let cleanup = if root_changed {
        let store = Arc::clone(&state.store);
        let snap = Arc::clone(&snap);
        let id = id.clone();
        let old_path = std::path::PathBuf::from(&old_root);
        Some(
            tokio::task::spawn_blocking(move || {
                crate::skills::installer::prepare_project_skill_cleanup(
                    &store,
                    &snap,
                    &id,
                    Some(&old_path),
                )
            })
            .await
            .map_err(|err| {
                ZevanError::Internal(format!("project cleanup worker failed: {err}"))
            })??,
        )
    } else {
        None
    };
    let write_state = Arc::clone(&state);
    let write_id = id.clone();
    let write_target = target_id.clone();
    let write_manifest = manifest.clone();
    let result = tokio::task::spawn_blocking(move || {
        let persist = || -> ZevanResult<_> {
            if !is_renamed {
                return save_versioned_json(
                    &write_state.paths.project_file(&write_id),
                    &write_state.paths.backups_dir,
                    &format!("projects_{write_id}"),
                    payload.revision.as_deref(),
                    &write_manifest,
                );
            }
            rename_and_save_project_json(
                &write_state.paths.project_file(&write_id),
                &write_state.paths.project_file(&write_target),
                &write_state.paths.backups_dir,
                &write_id,
                &write_target,
                payload.revision.as_deref(),
                &write_manifest,
            )
        };
        match cleanup {
            Some(cleanup) => cleanup.finish(&write_state.store, &write_id, persist),
            None => persist(),
        }
    })
    .await
    .map_err(|err| ZevanError::Internal(format!("project update worker failed: {err}")))?;
    let (global_update_res, store_rename_res) = if is_renamed && result.is_ok() {
        let paths = state.paths.clone();
        let store = Arc::clone(&state.store);
        let old_id = id.clone();
        let new_id = target_id.clone();
        let (global_res, store_res) = tokio::task::spawn_blocking(move || {
            let global_result = super::update_global_with_retry(&paths, |global| {
                let mut changed = false;
                for def in global.upstreams.values_mut() {
                    if def.project_scope.rename_project(&old_id, &new_id) {
                        changed = true;
                    }
                }
                changed
            });
            let store_result = store.rename_project(&old_id, &new_id);
            (global_result, store_result)
        })
        .await
        .map_err(|err| ZevanError::Internal(format!("project rename worker failed: {err}")))?;
        state.on_project_renamed(&id, &target_id);
        (global_res, store_res)
    } else {
        (Ok(false), Ok(()))
    };
    state.reload_from_disk().await?;
    state.notify_remote_backup_change();
    let rev = result?;
    global_update_res?;
    store_rename_res?;
    if is_renamed || root_changed {
        state.emit_event(crate::state::GatewayEvent::SkillsChanged {
            ts: crate::store::now_unix_secs(),
        });
        let fresh_snap = state.current_snapshot();
        for (uname, def) in &fresh_snap.global.data.upstreams {
            if !def.enabled
                || !def.transport.is_remote()
                || def.is_managed()
                || !def.is_project_expanded()
                || !def.project_scope.applies_to_project(&target_id)
            {
                continue;
            }
            if is_renamed
                || def.catalog_fingerprint(Some(old_root.as_str()))
                    != def.catalog_fingerprint(Some(new_root))
            {
                state.reset_offline_recheck_backoff(&target_id, uname);
                state.spawn_upstream_auto_probe(target_id.clone(), uname.clone());
            }
        }
    }

    drop(skill_storage_guard);
    Ok(Json(dto::ProjectMutationResponse {
        ok: true,
        id: target_id,
        revision: rev,
    }))
}

#[derive(Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub(super) struct UpdateProjectServicesPayload {
    service_names: Vec<String>,
    #[cfg_attr(test, ts(optional = nullable))]
    revision: Option<String>,
}

/// Atomically updates which non-global MCP services are bound to a project.
///
/// Removing the last bound project from a `selected` service automatically transitions it to
/// `unassigned` (never `all`).
pub(super) async fn update_project_services(
    State(state): State<Arc<GatewayState>>,
    Path(id): Path<String>,
    Json(payload): Json<UpdateProjectServicesPayload>,
) -> ZevanResult<impl IntoResponse> {
    validate_project_id(&id)?;
    let snap = state.current_snapshot();
    snap.ensure_writable()?;
    if !snap.projects.contains_key(&id) {
        return Err(ZevanError::NotFound(format!("project `{id}` not found")));
    }

    let requested = dedup_trimmed_strings(&payload.service_names);
    for svc_name in &requested {
        let Some(def) = snap.global.data.upstreams.get(svc_name) else {
            return Err(ZevanError::Validation(format!(
                "unknown service `{svc_name}`"
            )));
        };
        if def.project_scope.is_all() {
            return Err(ZevanError::Validation(format!(
                "service `{svc_name}` has projectScope mode `all` and cannot be bound per-project"
            )));
        }
    }

    let target_set: HashSet<&str> = requested.iter().map(String::as_str).collect();
    let mut next_global = snap.global.data.clone();
    let mut added = Vec::new();
    let mut removed = Vec::new();
    let mut transitioned_to_unassigned = Vec::new();

    for (uname, def) in &mut next_global.upstreams {
        if def.project_scope.is_all() {
            continue;
        }
        let want_bound = target_set.contains(uname.as_str());
        let currently_bound = def.project_scope.contains_project(&id);
        if want_bound && !currently_bound {
            if def.project_scope.is_unassigned() {
                def.project_scope = ProjectScope::selected(vec![id.clone()]);
            } else {
                def.project_scope.projects.push(id.clone());
            }
            added.push(uname.clone());
        } else if !want_bound && currently_bound {
            def.project_scope.remove_project(&id);
            removed.push(uname.clone());
            if def.project_scope.is_unassigned() {
                transitioned_to_unassigned.push(uname.clone());
            }
        }
    }

    let expected_rev = payload
        .revision
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(snap.global.revision.as_str())
        .to_string();
    let paths = state.paths.clone();
    let manifest_to_save = next_global.clone();
    let new_global_rev = tokio::task::spawn_blocking(move || {
        save_versioned_json(
            &paths.global_file,
            &paths.backups_dir,
            "global",
            Some(expected_rev.as_str()),
            &manifest_to_save,
        )
    })
    .await
    .map_err(|err| ZevanError::Internal(format!("project services save worker failed: {err}")))??;

    for uname in &removed {
        state.cancel_upstream_probes(&id, uname);
    }
    for uname in &transitioned_to_unassigned {
        state.cancel_upstream_probes("global", uname);
        if let Some(def) = next_global.upstreams.get(uname) {
            state
                .upstream_pool
                .sleep_upstream("global", uname, def, true)
                .await;
        }
    }
    state.reload_from_disk().await?;
    state.notify_remote_backup_change();
    if !added.is_empty() {
        state.spawn_always_on_managed_services();
        let fresh_snap = state.current_snapshot();
        let proj_pair = fresh_snap
            .projects
            .get(&id)
            .map(|p| (id.as_str(), p.data.root.as_str()));
        for uname in &added {
            let Some(def) = fresh_snap.global.data.upstreams.get(uname) else {
                continue;
            };
            let (rt_scope, _) = def.effective_runtime_scope(proj_pair);
            state.reset_offline_recheck_backoff(rt_scope, uname);
            if def.enabled && !def.is_managed() && def.transport.is_remote() {
                state.spawn_upstream_auto_probe(rt_scope.to_string(), uname.clone());
            }
        }
    }

    let bound_after: Vec<String> = next_global
        .upstreams
        .iter()
        .filter(|(_, def)| def.project_scope.contains_project(&id))
        .map(|(name, _)| name.clone())
        .collect();

    Ok(Json(dto::UpdateProjectServicesResponse {
        ok: true,
        project_id: id,
        global_revision: new_global_rev,
        service_names: bound_after,
        added,
        removed,
        transitioned_to_unassigned,
    }))
}

/// Deletes a project manifest file and removes the project from all `global.json` `projectScope` bindings.
///
/// Any `selected` service whose last bound project is deleted automatically transitions to `unassigned`.
pub(super) async fn delete_project(
    State(state): State<Arc<GatewayState>>,
    Path(id): Path<String>,
    Query(q): Query<RevisionQuery>,
) -> ZevanResult<impl IntoResponse> {
    tokio::spawn(apply_project_deletion(state, id, q.revision))
        .await
        .map_err(|err| ZevanError::Internal(format!("project deletion task failed: {err}")))?
}

/// Removes the installations and manifest while the task owns the installation lock.
async fn apply_project_deletion(
    state: Arc<GatewayState>,
    id: String,
    revision: Option<String>,
) -> ZevanResult<Json<dto::OkResponse>> {
    validate_project_id(&id)?;
    let skill_storage_guard = state.write_skill_storage().await;
    let snap = state.current_snapshot();
    snap.ensure_writable()?;
    let cleanup_state = Arc::clone(&state);
    let cleanup_id = id.clone();
    tokio::task::spawn_blocking(move || {
        let root = snap
            .projects
            .get(&cleanup_id)
            .map(|p| std::path::Path::new(&p.data.root));
        let cleanup = crate::skills::installer::prepare_project_skill_cleanup(
            &cleanup_state.store,
            &snap,
            &cleanup_id,
            root,
        )?;
        cleanup.finish(&cleanup_state.store, &cleanup_id, || {
            delete_project_file(
                &cleanup_state.paths.project_file(&cleanup_id),
                &cleanup_state.paths.backups_dir,
                &cleanup_id,
                revision.as_deref(),
            )
        })
    })
    .await
    .map_err(|err| ZevanError::Internal(format!("project cleanup worker failed: {err}")))??;
    let paths = state.paths.clone();
    let deleted_id = id.clone();
    let (global_update_res, transitioned_unassigned) = tokio::task::spawn_blocking(move || {
        let mut transitioned: Vec<(String, UpstreamDef)> = Vec::new();
        let res = super::update_global_with_retry(&paths, |global| {
            let mut changed = false;
            transitioned.clear();
            for (uname, def) in &mut global.upstreams {
                if def.project_scope.remove_project(&deleted_id) {
                    changed = true;
                    if def.project_scope.is_unassigned() {
                        transitioned.push((uname.clone(), def.clone()));
                    }
                }
            }
            changed
        });
        (res, transitioned)
    })
    .await
    .map_err(|err| ZevanError::Internal(format!("project delete global worker failed: {err}")))?;
    for (uname, def) in &transitioned_unassigned {
        state.cancel_upstream_probes("global", uname);
        state
            .upstream_pool
            .sleep_upstream("global", uname, def, true)
            .await;
    }
    state.on_project_deleted(&id);
    state.reload_from_disk().await?;
    state.notify_remote_backup_change();
    global_update_res?;
    state.emit_event(crate::state::GatewayEvent::SkillsChanged {
        ts: crate::store::now_unix_secs(),
    });
    drop(skill_storage_guard);
    Ok(Json(dto::OkResponse { ok: true }))
}

#[derive(Deserialize)]
pub(super) struct PreviewQuery {
    agent: Option<String>,
}

/// Previews the exposed tool list for a project.
pub(super) async fn preview_project_tools(
    State(state): State<Arc<GatewayState>>,
    Path(id): Path<String>,
    Query(q): Query<PreviewQuery>,
) -> ZevanResult<impl IntoResponse> {
    let snap = state.current_snapshot();
    if !snap.projects.contains_key(&id) {
        return Err(ZevanError::NotFound(format!("project `{id}` not found")));
    }
    let agent = q.agent.unwrap_or_else(|| "all".to_string());
    let preview = super::run_store_read(&state.store, move |store| {
        Ok(build_view_preview(&snap, store, Some(&id), &agent))
    })
    .await?;
    Ok(Json(preview))
}

/// Previews the exposed tool list for the global scope.
pub(super) async fn preview_global_tools(
    State(state): State<Arc<GatewayState>>,
    Query(q): Query<PreviewQuery>,
) -> ZevanResult<impl IntoResponse> {
    let snap = state.current_snapshot();
    let agent = q.agent.unwrap_or_else(|| "all".to_string());
    let preview = super::run_store_read(&state.store, move |store| {
        Ok(build_view_preview(&snap, store, None, &agent))
    })
    .await?;
    Ok(Json(preview))
}

#[cfg(test)]
#[path = "projects/skill_cleanup_tests.rs"]
mod skill_cleanup_tests;

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    /// Verifies three-state `note` patching on project updates: omit keeps, null clears, non-empty trims.
    #[test]
    fn update_project_payload_note_supports_three_state_patch() {
        let omitted: UpdateProjectPayload = serde_json::from_value(json!({
            "name": "Demo",
            "root": "D:/Demo"
        }))
        .expect("parse omitted note");
        assert_eq!(omitted.note, None);

        let cleared_empty: UpdateProjectPayload = serde_json::from_value(json!({
            "name": "Demo",
            "root": "D:/Demo",
            "note": "   "
        }))
        .expect("parse blank note");
        assert_eq!(cleared_empty.note, Some(None));

        let cleared_null: UpdateProjectPayload = serde_json::from_value(json!({
            "name": "Demo",
            "root": "D:/Demo",
            "note": null
        }))
        .expect("parse null note");
        assert_eq!(cleared_null.note, Some(None));

        let updated: UpdateProjectPayload = serde_json::from_value(json!({
            "name": "Demo",
            "root": "D:/Demo",
            "note": "  仅界面可见备注  ",
            "color": "  #D36E09  "
        }))
        .expect("parse trimmed note and color");
        assert_eq!(updated.note, Some(Some("仅界面可见备注".to_string())));
        assert_eq!(updated.color, Some(Some("#D36E09".to_string())));
        assert_eq!(omitted.color, None);
    }

    /// Verifies project `color` creation, query, update, clearing, and invalid value rejection.
    #[tokio::test]
    async fn project_color_api_create_update_and_overview_roundtrip() {
        use axum::{
            body::{Body, to_bytes},
            http::{Method, Request, StatusCode},
        };
        use serde_json::Value;
        use tower::ServiceExt;

        use crate::{api::admin_api_routes, config::DataPaths};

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
            let json = serde_json::from_slice(&bytes).unwrap();
            (status, json)
        }

        let dir = tempfile::tempdir().unwrap();
        let paths = DataPaths::from_root(dir.path().to_path_buf());
        let state = GatewayState::initialize_with_executable(paths, None).unwrap();
        let app = admin_api_routes().with_state(state);

        // Create project and persist normalized hex color
        let (st, created) = send_req(
            &app,
            Method::POST,
            "/projects",
            Some(json!({
                "id": "demo",
                "name": "Demo",
                "root": "D:/Projects/demo",
                "color": "  #2EAD94 "
            })),
        )
        .await;
        assert_eq!(st, StatusCode::OK);
        let rev1 = created["revision"].as_str().unwrap().to_string();

        // Verify list, detail, and overview return the normalized color
        let (st, list_res) = send_req(&app, Method::GET, "/projects", None).await;
        assert_eq!(st, StatusCode::OK);
        assert_eq!(list_res["items"][0]["color"], "#2ead94");

        let (st, detail_res) = send_req(&app, Method::GET, "/projects/demo", None).await;
        assert_eq!(st, StatusCode::OK);
        assert_eq!(detail_res["manifest"]["color"], "#2ead94");

        let (st, ov_res) = send_req(&app, Method::GET, "/overview", None).await;
        assert_eq!(st, StatusCode::OK);
        assert_eq!(ov_res["projects"][0]["color"], "#2ead94");

        // Omitting color during update keeps the existing value
        let (st, upd1) = send_req(
            &app,
            Method::PUT,
            "/projects/demo",
            Some(json!({
                "revision": rev1,
                "name": "Demo Core",
                "root": "D:/Projects/demo"
            })),
        )
        .await;
        assert_eq!(st, StatusCode::OK);
        let rev2 = upd1["revision"].as_str().unwrap().to_string();
        let (_, detail_after_omit) = send_req(&app, Method::GET, "/projects/demo", None).await;
        assert_eq!(detail_after_omit["manifest"]["color"], "#2ead94");

        // Update to a new color
        let (st, upd2) = send_req(
            &app,
            Method::PUT,
            "/projects/demo",
            Some(json!({
                "revision": rev2,
                "name": "Demo Core",
                "root": "D:/Projects/demo",
                "color": "#C01B6E"
            })),
        )
        .await;
        assert_eq!(st, StatusCode::OK);
        let rev3 = upd2["revision"].as_str().unwrap().to_string();
        let (_, detail_after_rose) = send_req(&app, Method::GET, "/projects/demo", None).await;
        assert_eq!(detail_after_rose["manifest"]["color"], "#c01b6e");

        // Legacy named colors and invalid values return 400
        for bad_color in ["teal", "not-a-color"] {
            let (st, _) = send_req(
                &app,
                Method::PUT,
                "/projects/demo",
                Some(json!({
                    "revision": rev3,
                    "name": "Demo Core",
                    "root": "D:/Projects/demo",
                    "color": bad_color
                })),
            )
            .await;
            assert_eq!(st, StatusCode::BAD_REQUEST);
        }

        // Explicit null clears the color
        let (st, _) = send_req(
            &app,
            Method::PUT,
            "/projects/demo",
            Some(json!({
                "revision": rev3,
                "name": "Demo Core",
                "root": "D:/Projects/demo",
                "color": null
            })),
        )
        .await;
        assert_eq!(st, StatusCode::OK);
        let (_, detail_cleared) = send_req(&app, Method::GET, "/projects/demo", None).await;
        assert!(detail_cleared["manifest"]["color"].is_null());

        // Deleting an invalid project ID returns 400 without removing any config file
        let (st, _) = send_req(&app, Method::DELETE, "/projects/..%2Fconfig", None).await;
        assert_eq!(st, StatusCode::BAD_REQUEST);
        assert!(dir.path().join("config.json").exists());
    }

    /// Verifies empty-name fallback preserves ID case and tool preview filters by client.
    #[tokio::test]
    async fn empty_project_name_preserves_id_case_and_preview_filters_by_agent() {
        use axum::{
            body::{Body, to_bytes},
            http::{Method, Request, StatusCode},
        };
        use rmcp::model::Tool;
        use serde_json::Value;
        use std::sync::Arc;
        use tower::ServiceExt;

        use crate::{
            api::admin_api_routes,
            config::{AgentVisibilityRules, DataPaths, TransportKind},
            store::CatalogEntry,
        };

        let dir = tempfile::tempdir().unwrap();
        let paths = DataPaths::from_root(dir.path().to_path_buf());
        let state = GatewayState::initialize_with_executable(paths.clone(), None).unwrap();
        let app = admin_api_routes().with_state(state.clone());

        let send = |method: Method, uri: &str, body: Option<Value>| {
            let app = app.clone();
            let uri = uri.to_string();
            async move {
                let req = match body {
                    Some(val) => Request::builder()
                        .method(method)
                        .uri(&uri)
                        .header("content-type", "application/json")
                        .body(Body::from(serde_json::to_vec(&val).unwrap()))
                        .unwrap(),
                    None => Request::builder()
                        .method(method)
                        .uri(&uri)
                        .body(Body::empty())
                        .unwrap(),
                };
                let resp = app.oneshot(req).await.unwrap();
                let st = resp.status();
                let bytes = to_bytes(resp.into_body(), usize::MAX).await.unwrap();
                let json: Value = serde_json::from_slice(&bytes).unwrap();
                (st, json)
            }
        };

        // Create a mixed-case project with an empty display name
        let (st, created) = send(
            Method::POST,
            "/projects",
            Some(json!({
                "id": "MyMixed_Proj-01",
                "name": "   ",
                "root": "/srv/mixed-proj"
            })),
        )
        .await;
        assert_eq!(st, StatusCode::OK);
        let rev = created["revision"].as_str().unwrap().to_string();

        // Write an upstream with client visibility rules and seed its tool catalog cache
        let cursor_only = UpstreamDef {
            transport: TransportKind::Http,
            url: Some("http://127.0.0.1:19801/mcp".into()),
            agents: AgentVisibilityRules {
                only: vec!["Cursor CLI".into()],
            },
            ..Default::default()
        };
        let claude_only = UpstreamDef {
            agents: AgentVisibilityRules {
                only: vec!["Claude Code".into()],
            },
            ..cursor_only.clone()
        };
        let mut ups = IndexMap::new();
        ups.insert("cur-svc".to_string(), cursor_only.clone());
        ups.insert("cc-svc".to_string(), claude_only.clone());

        let (st, _) = send(
            Method::PUT,
            "/projects/MyMixed_Proj-01",
            Some(json!({
                "revision": rev,
                "name": "",
                "root": "/srv/mixed-proj"
            })),
        )
        .await;
        assert_eq!(st, StatusCode::OK);
        for (uname, mut def) in ups {
            def.project_scope = crate::config::ProjectScope::selected(["MyMixed_Proj-01"]);
            let (st_up, _) = send(
                Method::POST,
                "/upstreams",
                Some(json!({
                    "scope": "global",
                    "name": uname,
                    "definition": def
                })),
            )
            .await;
            assert_eq!(st_up, StatusCode::OK);
        }

        let mk_tool = |name: &str, with_schema: bool| {
            let mut schema = serde_json::Map::new();
            if with_schema {
                schema.insert("type".into(), json!("object"));
                schema.insert(
                    "properties".into(),
                    json!({ "query": { "type": "string", "description": "Search text" } }),
                );
                schema.insert("required".into(), json!(["query"]));
            }
            Tool::new(name.to_string(), "desc", Arc::new(schema))
        };
        state
            .store
            .upsert_catalog(&CatalogEntry {
                fingerprint: cursor_only.catalog_fingerprint(None),
                upstream: "cur-svc".into(),
                project: String::new(),
                fetched_at: 1000,
                server_info: None,
                instructions: None,
                tools: vec![mk_tool("cursor_ping", false)],
            })
            .unwrap();
        state
            .store
            .upsert_catalog(&CatalogEntry {
                fingerprint: claude_only.catalog_fingerprint(None),
                upstream: "cc-svc".into(),
                project: String::new(),
                fetched_at: 1000,
                server_info: None,
                instructions: None,
                tools: vec![mk_tool("claude_ping", true)],
            })
            .unwrap();

        // Verify original-case ID fallback and project tool count
        let (_, list_json) = send(Method::GET, "/projects", None).await;
        assert_eq!(list_json["items"][0]["name"], "MyMixed_Proj-01");
        let (_, ov_json) = send(Method::GET, "/overview", None).await;
        assert_eq!(ov_json["projects"][0]["name"], "MyMixed_Proj-01");
        assert_eq!(ov_json["projects"][0]["toolCount"], 2);

        // Verify unrestricted and client-specific tool previews
        let (_, pv_default) = send(Method::GET, "/projects/MyMixed_Proj-01/preview", None).await;
        assert_eq!(pv_default["agent"], "all");
        assert_eq!(pv_default["totalTools"], 2);

        let (_, pv_all) = send(
            Method::GET,
            "/projects/MyMixed_Proj-01/preview?agent=all",
            None,
        )
        .await;
        assert_eq!(pv_all["totalTools"], 2);

        let (_, pv_claude) = send(
            Method::GET,
            "/projects/MyMixed_Proj-01/preview?agent=Claude%20Code",
            None,
        )
        .await;
        assert_eq!(pv_claude["agent"], "claude-code");
        assert_eq!(pv_claude["totalTools"], 1);
        assert_eq!(pv_claude["tools"][0]["originalName"], "claude_ping");
        assert_eq!(
            pv_claude["tools"][0]["inputSchema"]["properties"]["query"]["type"],
            "string"
        );
        assert_eq!(
            pv_claude["tools"][0]["inputSchema"]["required"],
            json!(["query"])
        );

        let (_, pv_cursor) = send(
            Method::GET,
            "/projects/MyMixed_Proj-01/preview?agent=Cursor%20CLI",
            None,
        )
        .await;
        assert_eq!(pv_cursor["agent"], "cursor");
        assert_eq!(pv_cursor["totalTools"], 1);
        assert_eq!(pv_cursor["tools"][0]["originalName"], "cursor_ping");
        assert_eq!(pv_cursor["tools"][0]["inputSchema"], json!({}));

        // Verify tool preview scoped to a named entry token's bound client
        let (_, tok_created) = send(
            Method::POST,
            "/tokens/entry",
            Some(json!({
                "name": "Work Desktop",
                "clientKind": "cursor"
            })),
        )
        .await;
        assert!(tok_created["ok"].as_bool().unwrap_or(false));
        let (_, pv_token) = send(
            Method::GET,
            "/projects/MyMixed_Proj-01/preview?agent=Work%20Desktop",
            None,
        )
        .await;
        assert_eq!(pv_token["agent"], "cursor");
        assert_eq!(pv_token["totalTools"], 1);
        assert_eq!(pv_token["tools"][0]["originalName"], "cursor_ping");
    }

    /// Verifies overview, tokens, and project endpoints report the active listen URL before restart.
    #[tokio::test]
    async fn effective_mcp_base_url_stays_consistent_across_endpoints_before_restart() {
        use axum::{
            body::{Body, to_bytes},
            http::{Method, Request, StatusCode},
        };
        use serde_json::Value;
        use tower::ServiceExt;

        use crate::{api::admin_api_routes, config::DataPaths};

        let dir = tempfile::tempdir().unwrap();
        let proj_dir = dir.path().join("demo-proj");
        std::fs::create_dir_all(&proj_dir).unwrap();
        let paths = DataPaths::from_root(dir.path().to_path_buf());
        let state = GatewayState::initialize_with_executable(paths, None).unwrap();
        state.set_bound_port(28123);
        let app = admin_api_routes().with_state(state.clone());

        let send = |method: Method, uri: &str, body: Option<Value>| {
            let app = app.clone();
            let uri = uri.to_string();
            async move {
                let req = match body {
                    Some(val) => Request::builder()
                        .method(method)
                        .uri(&uri)
                        .header("content-type", "application/json")
                        .body(Body::from(serde_json::to_vec(&val).unwrap()))
                        .unwrap(),
                    None => Request::builder()
                        .method(method)
                        .uri(&uri)
                        .body(Body::empty())
                        .unwrap(),
                };
                let resp = app.oneshot(req).await.unwrap();
                let st = resp.status();
                let bytes = to_bytes(resp.into_body(), usize::MAX).await.unwrap();
                let json: Value = serde_json::from_slice(&bytes).unwrap();
                (st, json)
            }
        };

        let (st_proj, _) = send(
            Method::POST,
            "/projects",
            Some(json!({
                "id": "demo",
                "name": "Demo",
                "root": proj_dir.to_string_lossy()
            })),
        )
        .await;
        assert_eq!(st_proj, StatusCode::OK);

        // Update disk listen config to a new port not yet active before restart
        let (_, settings_get) = send(Method::GET, "/settings", None).await;
        let rev = settings_get["revision"].as_str().unwrap();
        let mut next_cfg = settings_get["config"].clone();
        next_cfg["listen"] = json!("127.0.0.1:29999");
        let (st_set, _) = send(
            Method::PUT,
            "/settings",
            Some(json!({
                "revision": rev,
                "config": next_cfg
            })),
        )
        .await;
        assert_eq!(st_set, StatusCode::OK);

        let expected_base = "http://127.0.0.1:28123/gateway";
        let (_, ov) = send(Method::GET, "/overview", None).await;
        assert_eq!(ov["mcpBaseUrl"], expected_base);

        let (_, toks) = send(Method::GET, "/tokens", None).await;
        assert_eq!(toks["mcpBaseUrl"], expected_base);

        let (_, projs) = send(Method::GET, "/projects", None).await;
        assert_eq!(
            projs["items"][0]["entryUrl"],
            format!("{expected_base}?project=demo")
        );

        let (_, proj_detail) = send(Method::GET, "/projects/demo", None).await;
        assert_eq!(
            proj_detail["entryUrl"],
            format!("{expected_base}?project=demo")
        );

        assert_eq!(
            state.effective_mcp_base_url(&state.current_snapshot()),
            expected_base
        );

        state.shutdown_ct.cancel();
    }

    /// Verifies project updates trigger probes for new remote upstreams and project deletion cancels in-flight probes.
    #[tokio::test]
    async fn update_project_triggers_auto_probe_and_delete_project_cancels_inflight_probes() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        use std::time::{Duration, Instant};

        use axum::{
            body::{Body, to_bytes},
            http::{Method, Request, StatusCode},
        };
        use serde_json::Value;
        use tokio::sync::Notify;
        use tokio_util::sync::CancellationToken;
        use tower::ServiceExt;

        use crate::{
            api::admin_api_routes,
            config::{DataPaths, TransportKind},
        };

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let srv_addr = listener.local_addr().unwrap();
        let hits = Arc::new(AtomicUsize::new(0));
        let hits_srv = hits.clone();
        let entered = Arc::new(Notify::new());
        let entered_srv = entered.clone();
        let srv_ct = CancellationToken::new();
        let srv_ct_task = srv_ct.clone();

        let srv_handle = tokio::spawn(async move {
            loop {
                tokio::select! {
                    _ = srv_ct_task.cancelled() => break,
                    acc = listener.accept() => {
                        let Ok((_sock, _)) = acc else { break; };
                        hits_srv.fetch_add(1, Ordering::SeqCst);
                        entered_srv.notify_waiters();
                        tokio::time::sleep(Duration::from_secs(10)).await;
                    }
                }
            }
        });

        let dir = tempfile::tempdir().unwrap();
        let proj_dir = dir.path().join("probe-proj");
        std::fs::create_dir_all(&proj_dir).unwrap();
        let paths = DataPaths::from_root(dir.path().to_path_buf());
        let state = GatewayState::initialize_with_executable(paths, None).unwrap();
        let app = admin_api_routes().with_state(state.clone());

        let send = |method: Method, uri: &str, body: Option<Value>| {
            let app = app.clone();
            let uri = uri.to_string();
            async move {
                let req = match body {
                    Some(val) => Request::builder()
                        .method(method)
                        .uri(&uri)
                        .header("content-type", "application/json")
                        .body(Body::from(serde_json::to_vec(&val).unwrap()))
                        .unwrap(),
                    None => Request::builder()
                        .method(method)
                        .uri(&uri)
                        .body(Body::empty())
                        .unwrap(),
                };
                let resp = app.oneshot(req).await.unwrap();
                let st = resp.status();
                let bytes = to_bytes(resp.into_body(), usize::MAX).await.unwrap();
                let json: Value = serde_json::from_slice(&bytes).unwrap();
                (st, json)
            }
        };

        let (_, created) = send(
            Method::POST,
            "/projects",
            Some(json!({
                "id": "probe-proj",
                "name": "Probe Proj",
                "root": proj_dir.to_string_lossy()
            })),
        )
        .await;
        let rev = created["revision"].as_str().unwrap().to_string();

        // Creating a project-bound remote upstream via POST /upstreams triggers an async probe
        let slow_def = UpstreamDef {
            icon: Some("cloud".into()),
            transport: TransportKind::Http,
            url: Some(format!("http://{srv_addr}/mcp")),
            project_scope: crate::config::ProjectScope::selected(["probe-proj"]),
            enabled: true,
            ..Default::default()
        };
        let (st_upd, _) = send(
            Method::POST,
            "/upstreams",
            Some(json!({
                "scope": "global",
                "name": "slow-http",
                "definition": slow_def
            })),
        )
        .await;
        assert_eq!(st_upd, StatusCode::OK);

        let deadline = Instant::now() + Duration::from_secs(3);
        while hits.load(Ordering::SeqCst) == 0 && Instant::now() < deadline {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        assert!(
            hits.load(Ordering::SeqCst) >= 1,
            "creating a project-bound remote upstream must trigger auto-probe"
        );

        let (_, detail) = send(Method::GET, "/projects/probe-proj", None).await;
        assert_eq!(
            detail["manifest"]["upstreams"]["slow-http"]["icon"],
            "cloud"
        );

        // Deleting the project transitions the service to unassigned and cancels in-flight probes
        let (st_del, _) = send(
            Method::DELETE,
            &format!("/projects/probe-proj?revision={rev}"),
            None,
        )
        .await;
        assert_eq!(st_del, StatusCode::OK);
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert!(
            state
                .upstream_pool
                .get_liveness("global", "slow-http")
                .is_none()
        );
        let snap_after = state.current_snapshot();
        assert_eq!(
            snap_after.global.data.upstreams["slow-http"].project_scope,
            crate::config::ProjectScope::unassigned()
        );

        state.shutdown_ct.cancel();
        srv_ct.cancel();
        let _ = srv_handle.await;
    }

    /// Verifies project detail returns the latest valid call and merges stream-only online sessions.
    #[tokio::test]
    async fn project_detail_returns_recent_call_and_merges_gateway_streams() {
        use axum::{
            body::{Body, to_bytes},
            http::{Method, Request, StatusCode},
        };
        use serde_json::Value;
        use tower::ServiceExt;

        use crate::{
            api::admin_api_routes,
            config::DataPaths,
            store::{CallStatus, NewCallRecord},
        };

        let dir = tempfile::tempdir().unwrap();
        let paths = DataPaths::from_root(dir.path().to_path_buf());
        let state = GatewayState::initialize_with_executable(paths, None).unwrap();
        let app = admin_api_routes().with_state(state.clone());

        let send = |method: Method, uri: &str, body: Option<Value>| {
            let app = app.clone();
            let uri = uri.to_string();
            async move {
                let req = match body {
                    Some(val) => Request::builder()
                        .method(method)
                        .uri(&uri)
                        .header("content-type", "application/json")
                        .body(Body::from(serde_json::to_vec(&val).unwrap()))
                        .unwrap(),
                    None => Request::builder()
                        .method(method)
                        .uri(&uri)
                        .body(Body::empty())
                        .unwrap(),
                };
                let resp = app.oneshot(req).await.unwrap();
                let st = resp.status();
                let bytes = to_bytes(resp.into_body(), usize::MAX).await.unwrap();
                let json: Value = serde_json::from_slice(&bytes).unwrap();
                (st, json)
            }
        };

        let (st, _) = send(
            Method::POST,
            "/projects",
            Some(json!({
                "id": "demo-stream",
                "name": "Demo Stream",
                "root": "D:/Projects/demo-stream"
            })),
        )
        .await;
        assert_eq!(st, StatusCode::OK);

        // Insert calls for another project, valid calls for this project, and built-in/blocked calls to filter out
        state
            .store
            .record_call(&NewCallRecord {
                session_id: "s-other",
                project: "other-proj",
                agent: "codex",
                upstream: "db-mcp",
                tool: "other_tool",
                duration_ms: 42,
                status: CallStatus::Ok,
                error: None,
                request_json: None,
                response_json: None,
                request_bytes: None,
                response_bytes: None,
                request_truncated: false,
                response_truncated: false,
            })
            .unwrap();
        state
            .store
            .record_call(&NewCallRecord {
                session_id: "s-valid",
                project: "demo-stream",
                agent: "codex",
                upstream: "jenkins-mcp",
                tool: "trigger_build",
                duration_ms: 135,
                status: CallStatus::Ok,
                error: None,
                request_json: None,
                response_json: None,
                request_bytes: None,
                response_bytes: None,
                request_truncated: false,
                response_truncated: false,
            })
            .unwrap();
        state
            .store
            .record_call(&NewCallRecord {
                session_id: "s-builtin",
                project: "demo-stream",
                agent: "codex",
                upstream: "zevan",
                tool: "zevan__use_project",
                duration_ms: 5,
                status: CallStatus::Ok,
                error: None,
                request_json: None,
                response_json: None,
                request_bytes: None,
                response_bytes: None,
                request_truncated: false,
                response_truncated: false,
            })
            .unwrap();
        state
            .store
            .record_call(&NewCallRecord {
                session_id: "s-blocked",
                project: "demo-stream",
                agent: "codex",
                upstream: "jenkins-mcp",
                tool: "drop_all",
                duration_ms: 3,
                status: CallStatus::Blocked,
                error: Some("denied"),
                request_json: None,
                response_json: None,
                request_bytes: None,
                response_bytes: None,
                request_truncated: false,
                response_truncated: false,
            })
            .unwrap();

        // Register an online connection backed only by a gateway stream
        state.register_gateway_stream(
            "stream-demo-1".into(),
            Some("demo-stream".into()),
            false,
            None,
            "codex".into(),
            Some("Codex Main".into()),
            Some("codex".into()),
        );

        let (st, detail) = send(Method::GET, "/projects/demo-stream", None).await;
        assert_eq!(st, StatusCode::OK);

        // Verify zevan and blocked records are excluded so recentCall picks the latest valid call
        assert_eq!(detail["recentCall"]["serverId"], "jenkins-mcp");
        assert_eq!(detail["recentCall"]["toolName"], "trigger_build");
        assert_eq!(detail["recentCall"]["durationMs"], 135);
        assert_eq!(detail["recentCall"]["ok"], true);
        assert_eq!(detail["recentCall"]["projectId"], "demo-stream");

        // Verify stream-only connection is merged into onlineSessions
        let sessions = detail["onlineSessions"].as_array().unwrap();
        assert_eq!(sessions.len(), 1);
        assert_eq!(sessions[0]["id"], "stream-demo-1");
        assert_eq!(sessions[0]["tokenName"], "Codex Main");
        assert_eq!(sessions[0]["clientKind"], "codex");
        assert_eq!(sessions[0]["hasOpenedStream"], true);
    }

    /// Verifies renaming a project re-probes enabled remote upstreams to restore liveness state.
    #[tokio::test]
    async fn rename_project_reprobes_enabled_remote_upstreams() {
        use axum::{
            body::{Body, to_bytes},
            http::{Method, Request, StatusCode},
        };
        use serde_json::{Value, json};
        use tower::ServiceExt;

        use crate::{
            api::admin_api_routes,
            config::{DataPaths, ProjectManifest, TransportKind, UpstreamDef, save_versioned_json},
            state::GatewayState,
            upstream::ProbeOptions,
        };

        let dir = tempfile::tempdir().unwrap();
        let paths = DataPaths::from_root(dir.path().to_path_buf());
        let state = GatewayState::initialize_with_executable(paths.clone(), None).unwrap();

        // Bind an ephemeral port that immediately drops to produce a fast probe result under the new scope
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        drop(listener);

        let remote_def = UpstreamDef {
            transport: TransportKind::Http,
            url: Some(format!("http://127.0.0.1:{port}/mcp")),
            share: Some(crate::config::ShareScope::Project),
            headers: std::collections::BTreeMap::from([("X-Project".into(), "${project}".into())]),
            project_scope: crate::config::ProjectScope::selected(["old-proj"]),
            startup_timeout_sec: Some(2),
            enabled: true,
            ..Default::default()
        };
        let mut global = crate::config::GlobalManifest::default();
        global
            .upstreams
            .insert("remote-svc".into(), remote_def.clone());
        save_versioned_json(
            &paths.global_file,
            &paths.backups_dir,
            "global",
            None,
            &global,
        )
        .unwrap();
        let manifest = ProjectManifest {
            name: "Old Name".into(),
            root: "D:/Work/rename-probe".into(),
            ..Default::default()
        };
        let rev = save_versioned_json(
            &paths.project_file("old-proj"),
            &paths.backups_dir,
            "projects_old-proj",
            None,
            &manifest,
        )
        .unwrap();
        state.reload_from_disk().await.unwrap();

        // Seed a probe record under the old scope; renaming clears it and triggers a re-probe under the new scope
        let _ = state
            .upstream_pool
            .probe_connection(
                "remote-svc",
                "old-proj",
                &remote_def,
                Some("old-proj"),
                Some("D:/Work/rename-probe"),
                ProbeOptions {
                    timeout_cap: Some(std::time::Duration::from_secs(2)),
                    record_liveness: true,
                    persist_catalog: false,
                    cancel_token: None,
                },
            )
            .await;
        assert!(
            state
                .upstream_pool
                .get_liveness("old-proj", "remote-svc")
                .is_some()
        );

        let app = admin_api_routes().with_state(state.clone());
        let body = json!({
            "newId": "new-proj",
            "name": "New Name",
            "root": "D:/Work/rename-probe",
            "revision": rev
        });
        let resp = app
            .oneshot(
                Request::builder()
                    .method(Method::PUT)
                    .uri("/projects/old-proj")
                    .header("content-type", "application/json")
                    .body(Body::from(serde_json::to_vec(&body).unwrap()))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::OK);
        let parsed: Value =
            serde_json::from_slice(&to_bytes(resp.into_body(), usize::MAX).await.unwrap()).unwrap();
        assert_eq!(parsed["id"], "new-proj");

        // Wait for async re-probe under the new scope so status does not remain in unprobed standby
        let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(4);
        while state
            .upstream_pool
            .get_liveness("new-proj", "remote-svc")
            .is_none()
            && tokio::time::Instant::now() < deadline
        {
            tokio::time::sleep(std::time::Duration::from_millis(25)).await;
        }
        assert!(
            state
                .upstream_pool
                .get_liveness("old-proj", "remote-svc")
                .is_none()
        );
        assert!(
            state
                .upstream_pool
                .get_liveness("new-proj", "remote-svc")
                .is_some(),
            "renamed project remote upstream must be re-probed"
        );

        state.shutdown_ct.cancel();
    }

    #[tokio::test]
    async fn update_project_trailing_slash_and_case_preserves_skill_installs() {
        use axum::{
            body::Body,
            http::{Method, Request, StatusCode},
        };
        use serde_json::json;
        use tower::ServiceExt;

        use crate::{
            api::admin_api_routes,
            config::{DataPaths, ProjectManifest, save_versioned_json},
            skills::fs_util::format_posix_path,
            state::GatewayState,
            store::{SkillInstallRecord, SkillRecord, SkillVersionRecord},
        };

        let dir = tempfile::tempdir().unwrap();
        let proj_dir = dir.path().join("MyProj");
        let other_dir = dir.path().join("OtherProj");
        std::fs::create_dir_all(&proj_dir).unwrap();
        std::fs::create_dir_all(&other_dir).unwrap();

        let paths = DataPaths::from_root(dir.path().join("data"));
        let state = GatewayState::initialize_with_executable(paths.clone(), None).unwrap();
        let norm_proj = format_posix_path(&proj_dir);
        let rev = save_versioned_json(
            &paths.project_file("p1"),
            &paths.backups_dir,
            "projects_p1",
            None,
            &ProjectManifest {
                name: "P1".into(),
                root: norm_proj.clone(),
                ..Default::default()
            },
        )
        .unwrap();
        state.reload_from_disk().await.unwrap();

        let sk = SkillRecord {
            id: "sk_proj".into(),
            dir_name: "demo".into(),
            display_name: "Demo".into(),
            variant_note: None,
            description: String::new(),
            source_type: "blank".into(),
            source_ref: None,
            source_subpath: None,
            source_commit: None,
            has_upstream_update: false,
            content_hash: "h1".into(),
            created_at: 1,
            updated_at: 1,
        };
        let ver = SkillVersionRecord {
            id: "v_proj".into(),
            skill_id: "sk_proj".into(),
            version_num: 1,
            trigger: "import".into(),
            note: None,
            content_hash: "h1".into(),
            file_count: 0,
            total_bytes: 0,
            created_at: 1,
        };
        state
            .store
            .insert_skill_with_tags_and_version(&sk, &[], &ver, &[])
            .unwrap();
        let inst_path = proj_dir.join(".agents/skills/demo");
        std::fs::create_dir_all(&inst_path).unwrap();
        std::fs::write(inst_path.join("SKILL.md"), b"---\nname: demo\n---\n").unwrap();
        state
            .store
            .upsert_skill_install(&SkillInstallRecord {
                id: "inst_p1".into(),
                skill_id: "sk_proj".into(),
                target_kind: "project".into(),
                target_id: "p1".into(),
                target_client_id: "claude-code".into(),
                target_path: format_posix_path(&inst_path),
                mode: "copy".into(),
                fallback_reason: None,
                content_hash: "h1".into(),
                installed_at: 1,
            })
            .unwrap();

        let equiv_root = if cfg!(windows) {
            format!("{}/", norm_proj.to_ascii_lowercase())
        } else {
            format!("{norm_proj}/")
        };
        let app = admin_api_routes().with_state(state.clone());
        let resp = app
            .clone()
            .oneshot(
                Request::builder()
                    .method(Method::PUT)
                    .uri("/projects/p1")
                    .header("content-type", "application/json")
                    .body(Body::from(
                        serde_json::to_vec(&json!({
                            "name": "P1",
                            "root": equiv_root,
                            "revision": rev
                        }))
                        .unwrap(),
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::OK);
        assert_eq!(
            state
                .store
                .list_skill_installs_for_skill("sk_proj")
                .unwrap()
                .len(),
            1
        );
        assert!(inst_path.exists());

        let rev2 = state
            .current_snapshot()
            .projects
            .get("p1")
            .unwrap()
            .revision
            .clone();
        let manifest_before = std::fs::read(paths.project_file("p1")).unwrap();
        let skill_reader = state.read_skill_storage().await;
        let mut change_root = std::pin::pin!(
            app.oneshot(
                Request::builder()
                    .method(Method::PUT)
                    .uri("/projects/p1")
                    .header("content-type", "application/json")
                    .body(Body::from(
                        serde_json::to_vec(&json!({
                            "name": "P1",
                            "root": format_posix_path(&other_dir),
                            "revision": rev2
                        }))
                        .unwrap(),
                    ))
                    .unwrap(),
            )
        );
        assert!(futures::poll!(change_root.as_mut()).is_pending());
        assert_eq!(
            std::fs::read(paths.project_file("p1")).unwrap(),
            manifest_before
        );
        drop(skill_reader);
        let resp2 = change_root.await.unwrap();
        assert_eq!(resp2.status(), StatusCode::OK);
        assert!(
            state
                .store
                .list_skill_installs_for_skill("sk_proj")
                .unwrap()
                .is_empty()
        );
        assert!(!inst_path.exists());
        state.shutdown_ct.cancel();
    }

    #[tokio::test]
    async fn rename_project_reloads_disk_state_even_when_store_rename_fails() {
        use axum::{
            body::Body,
            http::{Method, Request},
        };
        use serde_json::json;
        use tower::ServiceExt;

        use crate::{
            api::admin_api_routes,
            config::{DataPaths, ProjectManifest, ProjectScope, UpstreamDef, save_versioned_json},
            state::GatewayState,
        };

        let dir = tempfile::tempdir().unwrap();
        let proj_dir = dir.path().join("alpha-dir");
        std::fs::create_dir_all(&proj_dir).unwrap();
        let paths = DataPaths::from_root(dir.path().to_path_buf());
        let state = GatewayState::initialize_with_executable(paths.clone(), None).unwrap();

        let mut global = state.current_snapshot().global.data.clone();
        let mut def = UpstreamDef::test_http("http://127.0.0.1:19876/mcp");
        def.project_scope = ProjectScope::selected(["alpha"]);
        global.upstreams.insert("svc".into(), def);
        save_versioned_json(
            &paths.global_file,
            &paths.backups_dir,
            "global",
            None,
            &global,
        )
        .unwrap();
        save_versioned_json(
            &paths.project_file("alpha"),
            &paths.backups_dir,
            "projects_alpha",
            None,
            &ProjectManifest {
                name: "Alpha".into(),
                root: proj_dir.to_string_lossy().replace('\\', "/"),
                ..Default::default()
            },
        )
        .unwrap();
        state.reload_from_disk().await.unwrap();

        // Break SQLite rename_project so it fails after the manifest rename succeeds on disk
        rusqlite::Connection::open(&paths.db_file)
            .unwrap()
            .execute_batch("DROP TABLE tool_usage_daily;")
            .unwrap();

        let rev = state.current_snapshot().projects["alpha"].revision.clone();
        let app = admin_api_routes().with_state(state.clone());
        let resp = app
            .oneshot(
                Request::builder()
                    .method(Method::PUT)
                    .uri("/projects/alpha")
                    .header("content-type", "application/json")
                    .body(Body::from(
                        serde_json::to_vec(&json!({
                            "newId": "beta",
                            "name": "Beta",
                            "root": proj_dir.to_string_lossy().replace('\\', "/"),
                            "revision": rev
                        }))
                        .unwrap(),
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert!(!resp.status().is_success());

        // In-memory snapshot must still reflect the renamed manifest and updated global projectScope
        let fresh = state.current_snapshot();
        assert!(!fresh.projects.contains_key("alpha"));
        assert!(fresh.projects.contains_key("beta"));
        assert!(
            fresh.global.data.upstreams["svc"]
                .project_scope
                .contains_project("beta")
        );
        state.shutdown_ct.cancel();
    }
}
