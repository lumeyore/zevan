//! Upstream service management, connectivity testing, and instance endpoints.

use std::{
    collections::HashMap,
    sync::Arc,
    time::{Duration, Instant},
};

use axum::{
    Json,
    extract::{Path, Query, State},
    response::IntoResponse,
};
use chrono::Utc;
use serde::Deserialize;

use crate::{
    config::{
        ConfigSnapshot, GlobalManifest, ProjectManifest, ShareScope, SleepPolicy, UpstreamDef,
        canonical_service_id, catalog_scope_key, normalize_optional_text, save_versioned_json,
        validate_project_id, validate_slug,
    },
    error::{ZevanError, ZevanResult},
    managed::{LogStreamKind, ServiceLogEntry, preflight_managed_upstream},
    naming::{
        ToolAnnotationsView, format_exposed_tool_name, is_project_tool_disabled, is_tool_allowed,
        is_visible_to_agent,
    },
    state::{AdminStaticAgg, GatewayState},
    store::{CallFilter, UsageGroupRow},
    tool_overrides::{
        ServiceTokenTotals, compute_service_token_totals, remove_overrides_for_upstream,
        resolve_tool_override_with_schema_tokens_in_snapshot,
    },
    upstream::{
        CallUpstreamParams, InstanceInfoDto, ProbeExecution, ProbeOptions, TestConnectionResult,
        UpstreamCallOutcome, build_instance_key, read_upstream_log_tail, truncate_upstream_log,
    },
};

#[cfg(test)]
use crate::upstream::resolve_upstream_status;

use super::{
    RevisionQuery, dto, parse_optional_body, resolve_client_kind_for_agent,
    resolve_upstream_call_scope,
};

/// Collects project IDs that shadow a global upstream with a same-name project upstream.
fn shadowed_projects_for_global_upstream(snap: &ConfigSnapshot, upstream: &str) -> Vec<String> {
    snap.projects
        .iter()
        .filter(|(_, pdoc)| pdoc.data.upstreams.contains_key(upstream))
        .map(|(pid, _)| pid.clone())
        .collect()
}

const ADMIN_TOOL_CALL_TIMEOUT: Duration = Duration::from_secs(30);

/// Resolved upstream definition with its owning manifest context.
pub(super) struct ScopedUpstream {
    // Upstream definition
    pub(super) def: UpstreamDef,
    // Owning manifest revision
    pub(super) revision: String,
    // Owning project ID
    pub(super) project_id: Option<String>,
    // Owning project root directory
    pub(super) project_root: Option<String>,
}

/// Loads an upstream definition and scope context by scope and name.
pub(super) fn load_scoped_upstream(
    snap: &ConfigSnapshot,
    scope: &str,
    name: &str,
) -> ZevanResult<ScopedUpstream> {
    if scope == "global" {
        let def =
            snap.global.data.upstreams.get(name).ok_or_else(|| {
                ZevanError::NotFound(format!("global upstream `{name}` not found"))
            })?;
        return Ok(ScopedUpstream {
            def: def.clone(),
            revision: snap.global.revision.clone(),
            project_id: None,
            project_root: None,
        });
    }
    let pdoc = snap
        .projects
        .get(scope)
        .ok_or_else(|| ZevanError::NotFound(format!("project `{scope}` not found")))?;
    let def = pdoc.data.upstreams.get(name).ok_or_else(|| {
        ZevanError::NotFound(format!("upstream `{name}` not found in project `{scope}`"))
    })?;
    Ok(ScopedUpstream {
        def: def.clone(),
        revision: pdoc.revision.clone(),
        project_id: Some(scope.to_string()),
        project_root: Some(pdoc.data.root.clone()),
    })
}

/// Optional override resolution context parameters for upstream list and detail views.
#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct UpstreamViewQuery {
    // Client identifier accepting both clientId and client
    #[serde(alias = "client")]
    client_id: Option<String>,
}

/// Lists summary entries for all configured upstreams.
pub(super) async fn list_upstreams(
    State(state): State<Arc<GatewayState>>,
    Query(q): Query<UpstreamViewQuery>,
) -> ZevanResult<impl IntoResponse> {
    let snap = state.current_snapshot();
    let instances = state.upstream_pool.list_instances();
    let seven_days_ago = Utc::now().timestamp() - 7 * 86_400;
    let client_ctx = q
        .client_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let static_agg = if client_ctx.is_none() {
        Some(state.admin_static_agg(&snap)?)
    } else {
        None
    };

    let catalog_keys: Vec<(String, String, String, String)> = if static_agg.is_none() {
        let mut keys = Vec::new();
        for (name, def) in &snap.global.data.upstreams {
            keys.push((
                "global".to_string(),
                name.clone(),
                catalog_scope_key("global").to_string(),
                snap.catalog_fingerprint_for("global", name, def, None)
                    .into_owned(),
            ));
        }
        for (pid, pdoc) in &snap.projects {
            for (name, def) in &pdoc.data.upstreams {
                keys.push((
                    pid.clone(),
                    name.clone(),
                    catalog_scope_key(pid).to_string(),
                    snap.catalog_fingerprint_for(pid, name, def, Some(&pdoc.data.root))
                        .into_owned(),
                ));
            }
        }
        keys
    } else {
        Vec::new()
    };

    let (usage_rows, direct_catalogs) = super::run_store_read(&state.store, move |store| {
        let usage = store.usage_breakdown_since(seven_days_ago)?;
        let mut cats = HashMap::with_capacity(catalog_keys.len());
        for (scope, name, cat_scope, fp) in catalog_keys {
            let cat = store.get_catalog_cached(&name, &cat_scope, &fp)?;
            cats.insert((scope, name), cat);
        }
        Ok((usage, cats))
    })
    .await?;

    let (_, memory_map) = state.upstream_pool.sample_running_memory_with_self().await;
    let catalog_source = match static_agg.as_deref() {
        Some(agg) => UpstreamCatalogSource::Static(agg),
        None => UpstreamCatalogSource::Direct(&direct_catalogs),
    };
    let mut items = Vec::new();
    for (name, def) in &snap.global.data.upstreams {
        items.push(build_upstream_summary_item(
            &state,
            &snap,
            catalog_source,
            "global",
            name,
            def,
            &instances,
            &usage_rows,
            client_ctx,
            &memory_map,
        ));
    }
    for (pid, pdoc) in &snap.projects {
        for (name, def) in &pdoc.data.upstreams {
            items.push(build_upstream_summary_item(
                &state,
                &snap,
                catalog_source,
                pid,
                name,
                def,
                &instances,
                &usage_rows,
                client_ctx,
                &memory_map,
            ));
        }
    }

    Ok(Json(dto::UpstreamsListResponse {
        global_revision: snap.global.revision.clone(),
        items,
    }))
}

#[derive(Clone, Copy)]
enum UpstreamCatalogSource<'a> {
    Static(&'a AdminStaticAgg),
    Direct(&'a HashMap<(String, String), Option<Arc<crate::store::CachedCatalog>>>),
}

#[allow(clippy::too_many_arguments)]
fn build_upstream_summary_item(
    state: &GatewayState,
    snap: &ConfigSnapshot,
    catalog_source: UpstreamCatalogSource<'_>,
    scope: &str,
    name: &str,
    def: &UpstreamDef,
    instances: &[InstanceInfoDto],
    usage_rows: &[UsageGroupRow],
    client_id: Option<&str>,
    memory_map: &HashMap<(String, String), Option<u64>>,
) -> dto::UpstreamSummary {
    let key = (scope.to_string(), name.to_string());
    let (has_catalog, total_count, token_totals) = match catalog_source {
        UpstreamCatalogSource::Static(agg) => match agg.services.get(&key) {
            Some(svc) => (svc.has_catalog, svc.total_tools, svc.token_totals),
            None => (
                false,
                0,
                compute_service_token_totals(snap, scope, name, def, None, client_id),
            ),
        },
        UpstreamCatalogSource::Direct(map) => {
            let catalog = map.get(&key).and_then(|c| c.as_deref());
            let totals = compute_service_token_totals(snap, scope, name, def, catalog, client_id);
            (
                catalog.is_some(),
                catalog.map_or(0, |cat| cat.entry.tools.len()),
                totals,
            )
        }
    };

    let running_count = instances
        .iter()
        .filter(|i| i.defined_in == scope && i.upstream == name)
        .count();
    let (lifecycle, status_enum) = state.upstream_pool.lifecycle_snapshot_and_status(
        scope,
        name,
        def,
        has_catalog,
        Some(memory_map),
    );
    let (calls_7d, failed_7d) = usage_rows
        .iter()
        .filter(|r| {
            r.upstream == name
                && resolve_upstream_call_scope(snap, &r.project, &r.upstream) == scope
        })
        .fold((0i64, 0i64), |(acc_t, acc_f), r| {
            (acc_t + r.total, acc_f + r.failed)
        });
    dto::UpstreamSummary {
        service_id: canonical_service_id(scope, name),
        scope: scope.to_string(),
        name: name.to_string(),
        title: def.title.clone(),
        description: def.description.clone(),
        icon: def.icon.clone(),
        transport: def.transport,
        share: def.effective_share(),
        enabled: def.enabled,
        managed: def.is_managed(),
        sleep_policy: def.sleep_policy,
        idle_sleep_sec: def.idle_sleep_sec,
        status: status_enum,
        health: status_enum.health(),
        lifecycle,
        exposed_tools: token_totals.enabled_tool_count,
        total_tools: total_count,
        estimated_tokens: token_totals.estimated_tokens,
        original_estimated_tokens: token_totals.original_estimated_tokens,
        running_instances: running_count,
        calls_7d,
        failed_7d,
        agents: def.agents.clone(),
        definition: def.redacted_clone(),
    }
}

/// Returns detailed metadata, tools, and stats for a single upstream.
pub(super) async fn get_upstream_detail(
    State(state): State<Arc<GatewayState>>,
    Path((scope, name)): Path<(String, String)>,
    Query(q): Query<UpstreamViewQuery>,
) -> ZevanResult<impl IntoResponse> {
    let snap = state.current_snapshot();
    let ScopedUpstream {
        def,
        revision,
        project_root,
        ..
    } = load_scoped_upstream(&snap, &scope, &name)?;

    let catalog_scope = catalog_scope_key(&scope).to_string();
    let fp = snap
        .catalog_fingerprint_for(&scope, &name, &def, project_root.as_deref())
        .into_owned();
    let seven_days_ago = Utc::now().timestamp() - 7 * 86_400;
    let proj_filter = (scope != "global").then(|| scope.clone());
    let excluded_projects = if scope == "global" {
        shadowed_projects_for_global_upstream(&snap, &name)
    } else {
        Vec::new()
    };
    let query_name = name.clone();
    let (catalog, tool_stats, all_usage_rows, recent_errors) =
        super::run_store_read(&state.store, move |store| {
            let cat = store.get_catalog_cached(&query_name, &catalog_scope, &fp)?;
            let stats = store.tool_stats_for_upstream_excluding(
                &query_name,
                proj_filter.as_deref(),
                &excluded_projects,
                seven_days_ago,
            )?;
            let usage = store.usage_breakdown_since(seven_days_ago)?;
            let errors = store.query_calls(&CallFilter {
                projects: proj_filter.into_iter().collect(),
                excluded_projects,
                upstreams: vec![query_name],
                status: Some("failed".into()),
                limit: Some(20),
                ..Default::default()
            })?;
            Ok((cat, stats, usage, errors))
        })
        .await?;

    let mut instances: Vec<_> = state
        .upstream_pool
        .list_instances()
        .into_iter()
        .filter(|i| i.defined_in == scope && i.upstream == name)
        .collect();
    super::enrich_instances_client_names(&state, &mut instances).await;
    let (_, memory_map) = state.upstream_pool.sample_running_memory_with_self().await;
    let liveness = state.upstream_pool.get_liveness(&scope, &name);
    let failure = liveness
        .as_ref()
        .and_then(|lv| lv.failure_status().cloned());
    let (lifecycle, status_enum) = state.upstream_pool.lifecycle_snapshot_and_status(
        &scope,
        &name,
        &def,
        catalog.is_some(),
        Some(&memory_map),
    );

    let client_ctx = q
        .client_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());

    let tool_stat_map: HashMap<String, (i64, i64)> = tool_stats
        .into_iter()
        .map(|r| (r.tool, (r.total, r.failed)))
        .collect();

    let budget = snap.config.data.tool_name_budget;
    let project_disabled_tools = if scope == "global" {
        &[][..]
    } else {
        snap.projects
            .get(&scope)
            .map(|p| p.data.disabled_tools.as_slice())
            .unwrap_or(&[])
    };
    // Single pass over the tool catalog to build tool details and sum enabled token estimates
    let mut token_totals = ServiceTokenTotals::default();
    let tools_detail: Vec<_> = catalog
        .as_ref()
        .map(|cat| {
            cat.entry
                .tools
                .iter()
                .zip(cat.schema_tokens.iter())
                .map(|(t, &schema_tokens)| {
                    let orig = t.name.as_ref();
                    let allowed = is_tool_allowed(&def.tools, orig);
                    let exposed = format_exposed_tool_name(&name, orig, budget);
                    let resolved = resolve_tool_override_with_schema_tokens_in_snapshot(
                        &snap,
                        &scope,
                        &name,
                        orig,
                        t.description.as_deref(),
                        schema_tokens,
                        client_ctx,
                        budget,
                    );
                    let project_disabled = scope != "global"
                        && is_project_tool_disabled(
                            project_disabled_tools,
                            &name,
                            orig,
                            &resolved.effective_name,
                        );
                    if allowed && !project_disabled {
                        token_totals.estimated_tokens += resolved.estimated_tokens;
                        token_totals.original_estimated_tokens +=
                            resolved.original_estimated_tokens;
                        token_totals.enabled_tool_count += 1;
                    }
                    let (calls, failed) = tool_stat_map.get(orig).copied().unwrap_or((0, 0));
                    dto::UpstreamToolItem {
                        original_name: orig.to_string(),
                        exposed_name: exposed,
                        effective_name: resolved.effective_name,
                        alias_suffix: resolved.alias_suffix,
                        description: t.description.as_deref().map(String::from),
                        effective_description: resolved.effective_description,
                        override_source: resolved.override_source,
                        alias_source: resolved.alias_source,
                        description_source: resolved.description_source,
                        estimated_tokens: resolved.estimated_tokens,
                        original_estimated_tokens: resolved.original_estimated_tokens,
                        input_schema: serde_json::Value::Object((*t.input_schema).clone()),
                        annotations: ToolAnnotationsView::from_tool(t),
                        allowed,
                        project_disabled,
                        calls_7d: calls,
                        failed_7d: failed,
                    }
                })
                .collect()
        })
        .unwrap_or_default();

    let configured_projects = if scope == "global" {
        Vec::new()
    } else {
        vec![scope.clone()]
    };

    let mut candidate_agents = snap.config.data.all_known_agent_ids();
    for custom in &def.agents.only {
        let norm = snap.config.data.resolve_visibility_agent(custom);
        if !norm.is_empty() && norm != "unknown" && !candidate_agents.contains(&norm) {
            candidate_agents.push(norm);
        }
    }
    let mut visible_agents: Vec<String> = candidate_agents
        .into_iter()
        .filter(|ag| is_visible_to_agent(&def.agents, ag))
        .collect();
    if is_visible_to_agent(&def.agents, "unknown") {
        visible_agents.push("unknown".into());
    }

    let usage_rows: Vec<_> = all_usage_rows
        .into_iter()
        .filter(|r| {
            r.upstream == name
                && resolve_upstream_call_scope(&snap, &r.project, &r.upstream) == scope
        })
        .collect();

    let recent_errors: Vec<dto::CallRecordDto> = recent_errors
        .into_iter()
        .map(|rec| {
            let client_kind = resolve_client_kind_for_agent(&snap.config.data, &rec.agent);
            dto::CallRecordDto::from_record(rec, client_kind)
        })
        .collect();

    let redacted_definition = def.redacted_clone();
    Ok(Json(dto::UpstreamDetail {
        service_id: canonical_service_id(&scope, &name),
        scope: scope.clone(),
        name,
        icon: def.icon.clone(),
        revision,
        status: status_enum,
        health: status_enum.health(),
        lifecycle,
        estimated_tokens: token_totals.estimated_tokens,
        original_estimated_tokens: token_totals.original_estimated_tokens,
        failure,
        definition: def,
        redacted_definition,
        catalog_fetched_at: catalog.as_ref().map(|c| c.entry.fetched_at),
        instructions: catalog.as_ref().and_then(|c| c.entry.instructions.clone()),
        instances,
        tools: tools_detail,
        where_used: dto::UpstreamWhereUsed {
            scope,
            configured_projects,
            visible_agents,
            actual_calls_7d: usage_rows,
        },
        recent_errors,
    }))
}

#[derive(Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub(super) struct UpsertUpstreamPayload {
    #[cfg_attr(test, ts(optional = nullable))]
    scope: Option<String>,
    #[cfg_attr(test, ts(optional = nullable))]
    name: Option<String>,
    #[cfg_attr(test, ts(optional = nullable))]
    revision: Option<String>,
    definition: UpstreamDef,
}

/// Creates a new upstream service definition.
pub(super) async fn create_upstream(
    State(state): State<Arc<GatewayState>>,
    Json(payload): Json<UpsertUpstreamPayload>,
) -> ZevanResult<impl IntoResponse> {
    let scope = payload
        .scope
        .as_deref()
        .unwrap_or("global")
        .trim()
        .to_string();
    let name = payload
        .name
        .as_deref()
        .ok_or_else(|| ZevanError::Validation("upstream `name` is required".into()))?
        .trim()
        .to_string();

    save_upstream_entry(
        &state,
        &scope,
        &name,
        payload.definition,
        payload.revision.as_deref(),
        true,
    )
    .await
}

/// Updates an existing upstream service definition.
pub(super) async fn update_upstream(
    State(state): State<Arc<GatewayState>>,
    Path((scope, name)): Path<(String, String)>,
    Json(payload): Json<UpsertUpstreamPayload>,
) -> ZevanResult<impl IntoResponse> {
    save_upstream_entry(
        &state,
        &scope,
        &name,
        payload.definition,
        payload.revision.as_deref(),
        false,
    )
    .await
}

/// Returns whether two upstream definitions differ only in their display icon.
fn only_icon_changed(prev: &UpstreamDef, next: &UpstreamDef) -> bool {
    if prev.icon == next.icon {
        return false;
    }
    let mut prev_no_icon = prev.clone();
    prev_no_icon.icon = None;
    let mut next_no_icon = next.clone();
    next_no_icon.icon = None;
    serde_json::to_value(&prev_no_icon).ok() == serde_json::to_value(&next_no_icon).ok()
}

async fn save_upstream_entry(
    state: &Arc<GatewayState>,
    scope: &str,
    name: &str,
    mut def: UpstreamDef,
    expected_rev: Option<&str>,
    is_create: bool,
) -> ZevanResult<Json<dto::SaveUpstreamResponse>> {
    def.description = normalize_optional_text(def.description.as_deref());
    def.icon = normalize_optional_text(def.icon.as_deref());
    let snap = state.current_snapshot();
    snap.ensure_writable()?;
    def.normalize_visibility_rules(&snap.config.data);
    let prev_def = (!is_create)
        .then(|| snap.find_upstream(scope, name).map(|(d, _)| d.clone()))
        .flatten();
    let next_enabled = def.enabled;
    let next_is_managed = def.is_managed();
    let next_always_on = def.sleep_policy == SleepPolicy::AlwaysOn;
    let skip_reprobe = prev_def
        .as_ref()
        .is_some_and(|prev| only_icon_changed(prev, &def));

    let new_rev = if scope == "global" {
        def.validate(name, true)?;
        let mut manifest: GlobalManifest = snap.global.data.clone();
        if is_create && manifest.upstreams.contains_key(name) {
            return Err(ZevanError::Validation(format!(
                "global upstream `{name}` already exists"
            )));
        }
        manifest.upstreams.insert(name.to_string(), def);
        save_versioned_json(
            &state.paths.global_file,
            &state.paths.backups_dir,
            "global",
            expected_rev,
            &manifest,
        )?
    } else {
        def.validate(name, false)?;
        let pdoc = snap
            .projects
            .get(scope)
            .ok_or_else(|| ZevanError::NotFound(format!("project `{scope}` not found")))?;
        let mut manifest: ProjectManifest = pdoc.data.clone();
        if is_create && manifest.upstreams.contains_key(name) {
            return Err(ZevanError::Validation(format!(
                "upstream `{name}` already exists in project `{scope}`"
            )));
        }
        manifest.upstreams.insert(name.to_string(), def);
        save_versioned_json(
            &state.paths.project_file(scope),
            &state.paths.backups_dir,
            &format!("projects_{scope}"),
            expected_rev,
            &manifest,
        )?
    };

    state.reload_from_disk().await?;
    if next_enabled && next_is_managed && next_always_on {
        state.spawn_always_on_managed_services();
    }
    if next_is_managed {
        state.cancel_upstream_probes(scope, name);
        state.reset_offline_recheck_backoff(scope, name);
    }
    let auto_probing = if skip_reprobe || next_is_managed {
        false
    } else {
        state.reset_offline_recheck_backoff(scope, name);
        state.spawn_upstream_auto_probe(scope.to_string(), name.to_string())
    };
    Ok(Json(dto::SaveUpstreamResponse {
        ok: true,
        revision: new_rev,
        auto_probing,
    }))
}

/// Deletes an upstream service definition.
pub(super) async fn delete_upstream(
    State(state): State<Arc<GatewayState>>,
    Path((scope, name)): Path<(String, String)>,
    Query(q): Query<RevisionQuery>,
) -> ZevanResult<impl IntoResponse> {
    let snap = state.current_snapshot();
    snap.ensure_writable()?;
    let new_rev = if scope == "global" {
        let mut manifest = snap.global.data.clone();
        if manifest.upstreams.shift_remove(&name).is_none() {
            return Err(ZevanError::NotFound(format!(
                "global upstream `{name}` not found"
            )));
        }
        save_versioned_json(
            &state.paths.global_file,
            &state.paths.backups_dir,
            "global",
            q.revision.as_deref(),
            &manifest,
        )?
    } else {
        let pdoc = snap
            .projects
            .get(&scope)
            .ok_or_else(|| ZevanError::NotFound(format!("project `{scope}` not found")))?;
        let mut manifest = pdoc.data.clone();
        if manifest.upstreams.shift_remove(&name).is_none() {
            return Err(ZevanError::NotFound(format!(
                "upstream `{name}` not found in project `{scope}`"
            )));
        }
        save_versioned_json(
            &state.paths.project_file(&scope),
            &state.paths.backups_dir,
            &format!("projects_{scope}"),
            q.revision.as_deref(),
            &manifest,
        )?
    };

    let config_update_res = super::update_config_with_retry(&state.paths, |cfg| {
        remove_overrides_for_upstream(&mut cfg.tool_overrides, &scope, &name) > 0
    });
    state.cancel_upstream_probes(&scope, &name);
    state.reload_from_disk().await?;
    config_update_res?;
    Ok(Json(dto::DeleteUpstreamResponse {
        ok: true,
        revision: new_rev,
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

    let (def, proj_id, proj_root, record_liveness) = if let Some(inline_def) = payload.definition {
        inline_def.validate(&payload.name, is_global)?;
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
        let saved_fp = snap
            .find_upstream(scope, &payload.name)
            .map(|(d, saved_root)| d.catalog_fingerprint(saved_root));
        let inline_fp =
            inline_def.catalog_fingerprint(if is_global { None } else { root.as_deref() });
        let matches_saved = saved_fp.as_deref() == Some(inline_fp.as_str());
        (inline_def, pid, root, matches_saved)
    } else {
        let loaded = load_scoped_upstream(&snap, scope, &payload.name)?;
        (loaded.def, loaded.project_id, loaded.project_root, true)
    };

    let result = match state
        .upstream_pool
        .probe_connection(
            &payload.name,
            scope,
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
        let fp = def.catalog_fingerprint(if is_global {
            None
        } else {
            proj_root.as_deref()
        });
        state.reset_offline_recheck_backoff(scope, &payload.name);
        state.emit_upstream_status_changed(scope, &payload.name, def.enabled, &fp);
    }

    Ok(Json(result))
}

#[derive(Default, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS), ts(rename = "RecheckOfflinePayload"))]
#[serde(rename_all = "camelCase")]
pub(super) struct RecheckOfflineParams {
    #[serde(default)]
    #[cfg_attr(test, ts(optional = nullable))]
    scope: Option<String>,
    #[serde(default)]
    #[cfg_attr(test, ts(as = "Option<bool>", optional))]
    active_only: bool,
}

/// Manually rechecks offline remote upstreams.
pub(super) async fn recheck_offline_upstreams(
    State(state): State<Arc<GatewayState>>,
    Query(query): Query<RecheckOfflineParams>,
    body: axum::body::Bytes,
) -> ZevanResult<impl IntoResponse> {
    let body_params: RecheckOfflineParams = parse_optional_body(&body)?;

    let raw_scope = body_params.scope.or(query.scope);
    let normalized_scope = raw_scope
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty() && !s.eq_ignore_ascii_case("all"));
    let active_only = body_params.active_only || query.active_only;

    let stats = state
        .recheck_offline_upstreams(normalized_scope, active_only)
        .await?;
    Ok(Json(stats))
}

#[derive(Default, Deserialize)]
pub(super) struct LogTailQuery {
    lines: Option<usize>,
    stream: Option<String>,
    keyword: Option<String>,
}

/// Reads the service runtime log ring buffer with fallback to legacy disk log tails.
pub(super) async fn get_upstream_logs(
    State(state): State<Arc<GatewayState>>,
    Path((scope, name)): Path<(String, String)>,
    Query(q): Query<LogTailQuery>,
) -> ZevanResult<impl IntoResponse> {
    let snap = state.current_snapshot();
    load_scoped_upstream(&snap, &scope, &name)?;
    let log_store = state.upstream_pool.service_logs();
    let max_lines = q.lines.unwrap_or(200).clamp(10, log_store.capacity());
    let stream_filter = LogStreamKind::parse_filter(q.stream.as_deref());
    let (mut entries, mut total) = log_store.query(
        &scope,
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
        let fallback_lines = read_upstream_log_tail(&state.paths, &scope, &name, max_lines);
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
    load_scoped_upstream(&snap, &scope, &name)?;
    state.upstream_pool.service_logs().clear(&scope, &name);
    truncate_upstream_log(&state.paths, &scope, &name)?;
    Ok(Json(dto::ClearUpstreamLogsResponse {
        ok: true,
        scope,
        name,
    }))
}

#[derive(Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub(super) struct ManagedPreflightPayload {
    #[cfg_attr(test, ts(optional = nullable))]
    scope: Option<String>,
    name: String,
    definition: UpstreamDef,
    #[cfg_attr(test, ts(optional = nullable))]
    project_root: Option<String>,
}

/// Handles command assembly and environment preflight checks for managed upstreams.
pub(super) async fn preflight_managed_upstream_handler(
    State(state): State<Arc<GatewayState>>,
    Json(payload): Json<ManagedPreflightPayload>,
) -> ZevanResult<impl IntoResponse> {
    let snap = state.current_snapshot();
    let raw_scope = payload
        .scope
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("global");
    let (scope, proj_id, proj_root) = if raw_scope.eq_ignore_ascii_case("global") {
        ("global".to_string(), None, None)
    } else {
        validate_project_id(raw_scope)?;
        let (canonical, existing) = match snap.find_project_case_insensitive(raw_scope) {
            Some((cid, pdoc)) => (cid.to_string(), Some(pdoc)),
            None => (raw_scope.to_string(), None),
        };
        let root = payload
            .project_root
            .as_deref()
            .map(|r| r.trim().replace('\\', "/"))
            .filter(|r| !r.is_empty())
            .or_else(|| existing.map(|p| p.data.root.clone()));
        (canonical.clone(), Some(canonical), root)
    };
    let raw_name = payload.name.trim();
    let effective_name = if raw_name.is_empty() {
        "preview"
    } else {
        validate_slug(raw_name, 16, "upstream name")?;
        if raw_name.eq_ignore_ascii_case("zevan") {
            return Err(ZevanError::Validation(
                "upstream name cannot use reserved name `zevan`".into(),
            ));
        }
        raw_name
    };
    let res = preflight_managed_upstream(
        &state.paths,
        &scope,
        effective_name,
        &payload.definition,
        proj_id.as_deref(),
        proj_root.as_deref(),
    )
    .await;
    Ok(Json(res))
}

#[derive(Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS), ts(rename = "CallUpstreamToolPayload"))]
#[serde(rename_all = "camelCase")]
pub(super) struct CallUpstreamToolAdminPayload {
    tool_name: String,
    #[serde(default)]
    #[cfg_attr(test, ts(optional, type = "Record<string, unknown>"))]
    arguments: Option<serde_json::Value>,
}

fn extract_playground_tool_error(res: &rmcp::model::CallToolResult) -> String {
    let parts: Vec<&str> = res
        .content
        .iter()
        .filter_map(|item| item.as_text().map(|txt| txt.text.as_str()))
        .collect();
    if !parts.is_empty() {
        return parts.join("\n");
    }
    if let Some(ref sc) = res.structured_content
        && let Ok(text) = serde_json::to_string(sc)
    {
        return text;
    }
    "tool returned an error (isError: true)".to_string()
}

/// Executes a single upstream tool from the admin playground.
pub(super) async fn call_upstream_tool_admin(
    State(state): State<Arc<GatewayState>>,
    Path((scope, name)): Path<(String, String)>,
    body: axum::body::Bytes,
) -> ZevanResult<impl IntoResponse> {
    if body.iter().all(|b| b.is_ascii_whitespace()) {
        return Err(ZevanError::Validation("body requires `toolName`".into()));
    }
    let payload: CallUpstreamToolAdminPayload = serde_json::from_slice(&body)
        .map_err(|e| ZevanError::Validation(format!("invalid JSON request body: {e}")))?;

    let tool_name = payload.tool_name.trim();
    if tool_name.is_empty() {
        return Err(ZevanError::Validation("`toolName` cannot be empty".into()));
    }

    let args_obj = match payload.arguments {
        None | Some(serde_json::Value::Null) => serde_json::Map::new(),
        Some(serde_json::Value::Object(map)) => map,
        Some(_) => {
            return Err(ZevanError::Validation(
                "`arguments` must be a JSON object".into(),
            ));
        }
    };

    let snap = state.current_snapshot();
    let ScopedUpstream {
        def,
        project_id,
        project_root,
        ..
    } = load_scoped_upstream(&snap, &scope, &name)?;

    if !def.enabled {
        return Err(ZevanError::Validation(format!(
            "upstream `{name}` is disabled; enable it before testing tools"
        )));
    }

    let temp_session_id = format!("playground-{}", uuid::Uuid::new_v4());
    let share = def.effective_share();
    let inst_key = build_instance_key(share, &name, project_id.as_deref(), &temp_session_id);
    let call_ct = state.shutdown_ct.child_token();
    let started = Instant::now();

    let exec_result = tokio::time::timeout(
        ADMIN_TOOL_CALL_TIMEOUT,
        state.upstream_pool.call_tool(CallUpstreamParams {
            key: inst_key,
            defined_in: &scope,
            def: &def,
            project: project_id.as_deref(),
            project_root: project_root.as_deref(),
            agent: "admin",
            tool_name,
            arguments: Some(args_obj),
            progress_token: None,
            downstream_peer: None,
            cancel_token: call_ct.clone(),
            idle_timeout: ADMIN_TOOL_CALL_TIMEOUT,
        }),
    )
    .await;

    let duration_ms = started.elapsed().as_millis() as i64;
    if exec_result.is_err() {
        call_ct.cancel();
    }
    if share == ShareScope::Session {
        state.upstream_pool.stop_session_instances(&temp_session_id);
    }

    let upstream_responded = matches!(exec_result, Ok(UpstreamCallOutcome::Result(_)));
    let response = match exec_result {
        Ok(UpstreamCallOutcome::Result(res)) => {
            let is_err = res.is_error == Some(true);
            let err_msg = is_err.then(|| extract_playground_tool_error(&res));
            dto::PlaygroundToolCallResponse {
                ok: !is_err,
                is_error: is_err,
                duration_ms,
                content: res.content,
                structured_content: res.structured_content,
                error: err_msg,
            }
        }
        other => {
            let err_msg = match other {
                Ok(UpstreamCallOutcome::Failed(msg)) => msg,
                Ok(UpstreamCallOutcome::Cancelled) => "playground call cancelled".into(),
                _ => format!(
                    "playground timed out (>{}s)",
                    ADMIN_TOOL_CALL_TIMEOUT.as_secs()
                ),
            };
            dto::PlaygroundToolCallResponse {
                ok: false,
                is_error: false,
                duration_ms,
                content: vec![],
                structured_content: None,
                error: Some(err_msg),
            }
        }
    };

    if upstream_responded {
        state.reset_offline_recheck_backoff(&scope, &name);
    }
    let fp = def.catalog_fingerprint(project_root.as_deref());
    state.emit_upstream_status_changed(&scope, &name, def.enabled, &fp);

    Ok(Json(response))
}

/// Lists currently running upstream instances.
pub(super) async fn list_instances(State(state): State<Arc<GatewayState>>) -> impl IntoResponse {
    let mut items = state.upstream_pool.list_instances();
    super::enrich_instances_client_names(&state, &mut items).await;
    Json(dto::InstancesListResponse { items })
}

/// Returns a redacted copy of an unsaved upstream configuration draft.
pub(super) async fn redact_upstream_preview(
    Json(payload): Json<dto::RedactUpstreamPreviewPayload>,
) -> impl IntoResponse {
    Json(dto::RedactUpstreamPreviewResponse {
        redacted_definition: payload.definition.redacted_clone(),
    })
}

/// Stops a specific running upstream instance.
pub(super) async fn stop_instance(
    State(state): State<Arc<GatewayState>>,
    Json(payload): Json<dto::StopInstancePayload>,
) -> ZevanResult<impl IntoResponse> {
    state
        .upstream_pool
        .stop_by_display_key_async(&payload.key)
        .await?;
    Ok(Json(dto::OkResponse { ok: true }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::{AgentVisibilityRules, DataPaths, TransportKind};
    use indexmap::IndexMap;
    use serde_json::json;

    #[test]
    fn resolve_upstream_status_distinguishes_standby_from_verified_ready() {
        use crate::upstream::{UpstreamLiveness, UpstreamRuntimeStatus};

        let verified = UpstreamLiveness::Verified {
            ts: 1000,
            fingerprint: "fp1".into(),
            seq: 1,
        };
        let failed = UpstreamLiveness::Failed {
            status: UpstreamRuntimeStatus {
                kind: "failed".into(),
                ts: 1000,
                message: "connection refused".into(),
                stderr_tail: vec![],
            },
            fingerprint: Some("fp1".into()),
            seq: 2,
        };
        let exited = UpstreamLiveness::Failed {
            status: UpstreamRuntimeStatus {
                kind: "exited".into(),
                ts: 1000,
                message: "process exited".into(),
                stderr_tail: vec![],
            },
            fingerprint: Some("fp1".into()),
            seq: 3,
        };

        assert_eq!(
            resolve_upstream_status(false, 1, Some(&verified), true),
            dto::UpstreamStatus::Disabled
        );
        assert_eq!(
            resolve_upstream_status(true, 1, Some(&failed), true),
            dto::UpstreamStatus::Running
        );
        assert_eq!(
            resolve_upstream_status(true, 0, Some(&failed), true),
            dto::UpstreamStatus::Failed
        );
        assert_eq!(
            resolve_upstream_status(true, 0, Some(&exited), true),
            dto::UpstreamStatus::Exited
        );
        assert_eq!(
            resolve_upstream_status(true, 0, None, true),
            dto::UpstreamStatus::Standby
        );
        assert_eq!(
            resolve_upstream_status(true, 0, Some(&verified), true),
            dto::UpstreamStatus::Ready
        );
        assert_eq!(
            resolve_upstream_status(true, 0, None, false),
            dto::UpstreamStatus::Unprobed
        );
    }

    #[test]
    fn playground_error_extraction_and_response_serialization() {
        use rmcp::model::{CallToolResult, ContentBlock};

        let text_err = CallToolResult::error(vec![
            ContentBlock::text("第一行错误"),
            ContentBlock::text("第二行明细"),
        ]);
        assert_eq!(
            extract_playground_tool_error(&text_err),
            "第一行错误\n第二行明细"
        );

        let structured_err = CallToolResult::structured_error(json!({ "code": "E_BAD_ARG" }));
        assert!(extract_playground_tool_error(&structured_err).contains("E_BAD_ARG"));

        let empty_err = CallToolResult::error(vec![]);
        assert_eq!(
            extract_playground_tool_error(&empty_err),
            "tool returned an error (isError: true)"
        );

        let payload: CallUpstreamToolAdminPayload = serde_json::from_value(json!({
            "toolName": "search",
        }))
        .unwrap();
        assert_eq!(payload.tool_name, "search");
        assert!(payload.arguments.is_none());

        let resp_json = serde_json::to_value(dto::PlaygroundToolCallResponse {
            ok: true,
            is_error: false,
            duration_ms: 15,
            content: vec![ContentBlock::text("ok")],
            structured_content: Some(json!({ "count": 1 })),
            error: None,
        })
        .unwrap();
        assert_eq!(resp_json["ok"], true);
        assert_eq!(resp_json["isError"], false);
        assert_eq!(resp_json["durationMs"], 15);
        assert_eq!(resp_json["structuredContent"]["count"], 1);
        assert!(resp_json.get("error").is_none());
    }

    #[tokio::test]
    async fn upstream_readiness_summary_tracks_enabled_stdio_and_http_states() {
        use crate::{
            desktop::format_tray_status_summary, i18n::ResolvedLanguage, store::CatalogEntry,
        };

        let dir = tempfile::tempdir().unwrap();
        let paths = DataPaths::from_root(dir.path().to_path_buf());
        let state = GatewayState::initialize(paths.clone()).unwrap();

        let initial = state.upstream_readiness_summary();
        assert_eq!(initial.ready, 0);
        assert_eq!(initial.total, 0);
        assert_eq!(
            format_tray_status_summary(18765, Some(initial), ResolvedLanguage::ZhCn),
            "网关运行中 · 端口 18765"
        );
        assert_eq!(
            format_tray_status_summary(18765, Some(initial), ResolvedLanguage::En),
            "Gateway running · Port 18765"
        );

        let stdio_cached = UpstreamDef {
            command: Some("npx".into()),
            ..Default::default()
        };
        let http_standby = UpstreamDef::test_http("http://127.0.0.1:19201/mcp");
        let mut disabled_http = UpstreamDef::test_http("http://127.0.0.1:19202/mcp");
        disabled_http.enabled = false;

        state
            .store
            .upsert_catalog(&CatalogEntry {
                fingerprint: stdio_cached.catalog_fingerprint(None),
                upstream: "fs-stdio".into(),
                project: String::new(),
                fetched_at: 1000,
                server_info: None,
                instructions: None,
                tools: vec![],
            })
            .unwrap();
        state
            .store
            .upsert_catalog(&CatalogEntry {
                fingerprint: http_standby.catalog_fingerprint(None),
                upstream: "doc-http".into(),
                project: String::new(),
                fetched_at: 1000,
                server_info: None,
                instructions: None,
                tools: vec![],
            })
            .unwrap();

        let mut global_ups = IndexMap::new();
        global_ups.insert("fs-stdio".into(), stdio_cached);
        global_ups.insert("doc-http".into(), http_standby);
        global_ups.insert("off-http".into(), disabled_http);
        save_versioned_json(
            &paths.global_file,
            &paths.backups_dir,
            "global",
            None,
            &GlobalManifest {
                upstreams: global_ups,
                ..GlobalManifest::default()
            },
        )
        .unwrap();
        state.reload_from_disk().await.unwrap();

        let summary = state.upstream_readiness_summary();
        assert_eq!(summary.ready, 1);
        assert_eq!(summary.total, 2);
        assert_eq!(
            format_tray_status_summary(18765, Some(summary), ResolvedLanguage::ZhCn),
            "服务就绪：1/2 · 端口 18765"
        );
        assert_eq!(
            format_tray_status_summary(18765, Some(summary), ResolvedLanguage::En),
            "Ready: 1/2 · Port 18765"
        );

        // Unregistered or path-traversal upstream names must be rejected from log reads
        std::fs::write(paths.logs_dir.join("zevan.log"), "secret-log-line\n").unwrap();
        let err = get_upstream_logs(
            State(state.clone()),
            Path(("global".into(), "zevan".into())),
            Query(LogTailQuery {
                lines: Some(50),
                ..Default::default()
            }),
        )
        .await;
        assert!(err.is_err());
    }

    /// Verifies upstream visibility mutual exclusion, normalization, and summary exposure.
    #[tokio::test]
    async fn upstream_visibility_rules_validate_normalize_and_expose_in_summary() {
        use axum::{
            body::{Body, to_bytes},
            http::{Method, Request, StatusCode},
        };
        use serde_json::Value;
        use tower::ServiceExt;

        use crate::api::admin_api_routes;

        let dir = tempfile::tempdir().unwrap();
        let paths = DataPaths::from_root(dir.path().to_path_buf());
        let state = GatewayState::initialize_with_executable(paths, None).unwrap();
        let app = admin_api_routes().with_state(state);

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

        // Trim, normalize aliases, and deduplicate visibility rules on save
        let valid_def = UpstreamDef {
            transport: TransportKind::Http,
            url: Some("http://127.0.0.1:19888/mcp".into()),
            agents: AgentVisibilityRules {
                only: vec![" Cursor CLI ".into(), "cursor".into(), "Kiro CLI".into()],
            },
            enabled: false,
            ..Default::default()
        };
        let (st_ok, created) = send(
            Method::POST,
            "/upstreams",
            Some(json!({
                "scope": "global",
                "name": "vis-svc",
                "definition": valid_def
            })),
        )
        .await;
        assert_eq!(st_ok, StatusCode::OK);
        let rev = created["revision"].as_str().unwrap().to_string();

        let (_, list_res) = send(Method::GET, "/upstreams", None).await;
        assert_eq!(
            list_res["items"][0]["agents"]["only"],
            json!(["cursor", "kiro-cli"])
        );

        let (_, detail_res) = send(Method::GET, "/upstreams/global/vis-svc", None).await;
        assert_eq!(
            detail_res["whereUsed"]["visibleAgents"],
            json!(["cursor", "kiro-cli"])
        );

        // Clearing the allowlist restores visibility for all clients
        let all_visible_def = UpstreamDef {
            agents: AgentVisibilityRules::default(),
            ..valid_def
        };
        let (st_put, _) = send(
            Method::PUT,
            "/upstreams/global/vis-svc",
            Some(json!({
                "revision": rev,
                "definition": all_visible_def
            })),
        )
        .await;
        assert_eq!(st_put, StatusCode::OK);

        let (_, detail_all) = send(Method::GET, "/upstreams/global/vis-svc", None).await;
        let visible_all = detail_all["whereUsed"]["visibleAgents"].as_array().unwrap();
        assert!(visible_all.iter().any(|v| v == "unknown"));
        assert!(visible_all.iter().any(|v| v == "claude-code"));
    }

    /// Verifies upstream icons and tool annotations roundtrip and icon-only edits skip re-probing.
    #[tokio::test]
    async fn upstream_icon_and_tool_annotations_roundtrip_across_endpoints() {
        use axum::{
            body::{Body, to_bytes},
            http::{Method, Request, StatusCode},
        };
        use rmcp::model::{Tool, ToolAnnotations};
        use serde_json::Value;
        use tower::ServiceExt;

        use crate::{api::admin_api_routes, store::CatalogEntry};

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

        let def = UpstreamDef {
            title: Some("Icon Service".into()),
            icon: Some("database".into()),
            transport: crate::config::TransportKind::Http,
            url: Some("http://127.0.0.1:19889/mcp".into()),
            enabled: true,
            ..Default::default()
        };
        let fp = def.catalog_fingerprint(None);

        let schema = Arc::new(serde_json::Map::new());
        let mut annotated_tool = Tool::new("read_rows", "读取记录", schema.clone());
        annotated_tool.annotations = Some(
            ToolAnnotations::new()
                .read_only(true)
                .destructive(false)
                .idempotent(true),
        );
        let mut empty_ann_tool = Tool::new("plain_ping", "普通连通", schema);
        empty_ann_tool.annotations = Some(ToolAnnotations::new());

        state
            .store
            .upsert_catalog(&CatalogEntry {
                fingerprint: fp.clone(),
                upstream: "icon-svc".into(),
                project: String::new(),
                fetched_at: 1700000000,
                server_info: None,
                instructions: None,
                tools: vec![annotated_tool, empty_ann_tool],
            })
            .unwrap();

        let (st_create, created) = send(
            Method::POST,
            "/upstreams",
            Some(json!({
                "scope": "global",
                "name": "icon-svc",
                "definition": def
            })),
        )
        .await;
        assert_eq!(st_create, StatusCode::OK);
        let rev = created["revision"].as_str().unwrap().to_string();

        // Verify list, detail, and overview expose icon and tool details expose camelCase annotations
        let (_, list_json) = send(Method::GET, "/upstreams", None).await;
        assert_eq!(list_json["items"][0]["icon"], "database");

        let (_, detail_json) = send(Method::GET, "/upstreams/global/icon-svc", None).await;
        assert_eq!(detail_json["icon"], "database");
        assert_eq!(detail_json["definition"]["icon"], "database");
        let tools = detail_json["tools"].as_array().unwrap();
        assert_eq!(tools[0]["originalName"], "plain_ping");
        assert_eq!(tools[1]["originalName"], "read_rows");
        assert!(tools[0].get("annotations").is_none());
        assert_eq!(
            tools[1]["annotations"],
            json!({
                "readOnlyHint": true,
                "destructiveHint": false,
                "idempotentHint": true
            })
        );

        let (_, ov_json) = send(Method::GET, "/overview", None).await;
        assert_eq!(ov_json["servers"][0]["icon"], "database");

        // Changing only icon skips auto-probe and preserves the cached catalog hit
        let mut icon_only = def.clone();
        icon_only.icon = Some("globe".into());
        let (st_put, put_json) = send(
            Method::PUT,
            "/upstreams/global/icon-svc",
            Some(json!({
                "revision": rev,
                "definition": icon_only
            })),
        )
        .await;
        assert_eq!(st_put, StatusCode::OK);
        assert_eq!(put_json["autoProbing"], false);

        let (_, detail_after) = send(Method::GET, "/upstreams/global/icon-svc", None).await;
        assert_eq!(detail_after["icon"], "globe");
        assert_eq!(detail_after["tools"].as_array().unwrap().len(), 2);

        state.shutdown_ct.cancel();
    }

    /// Verifies scope isolation for same-name upstream stats/errors and invalid scope rejection on test.
    #[tokio::test]
    async fn same_name_upstream_stats_isolate_scopes_and_test_rejects_invalid_scope() {
        use axum::{
            body::{Body, to_bytes},
            http::{Method, Request, StatusCode},
        };
        use rmcp::model::Tool;
        use serde_json::{Value, json};
        use tower::ServiceExt;

        use crate::{
            api::admin_api_routes,
            config::{DataPaths, GlobalManifest, ProjectManifest, save_versioned_json},
            state::GatewayState,
            store::{CallStatus, CatalogEntry, NewCallRecord},
        };

        let dir = tempfile::tempdir().unwrap();
        let paths = DataPaths::from_root(dir.path().to_path_buf());
        let state = GatewayState::initialize_with_executable(paths.clone(), None).unwrap();

        let shared_def = UpstreamDef {
            transport: crate::config::TransportKind::Http,
            url: Some("http://127.0.0.1:19891/mcp".into()),
            enabled: true,
            ..Default::default()
        };
        let mut global_manifest = GlobalManifest::default();
        global_manifest
            .upstreams
            .insert("memory".into(), shared_def.clone());
        save_versioned_json(
            &paths.global_file,
            &paths.backups_dir,
            "global",
            None,
            &global_manifest,
        )
        .unwrap();

        let mut alpha_manifest = ProjectManifest {
            name: "Alpha".into(),
            root: "D:/Work/alpha".into(),
            ..Default::default()
        };
        alpha_manifest
            .upstreams
            .insert("memory".into(), shared_def.clone());
        save_versioned_json(
            &paths.project_file("alpha"),
            &paths.backups_dir,
            "projects_alpha",
            None,
            &alpha_manifest,
        )
        .unwrap();

        let beta_manifest = ProjectManifest {
            name: "Beta".into(),
            root: "D:/Work/beta".into(),
            ..Default::default()
        };
        save_versioned_json(
            &paths.project_file("beta"),
            &paths.backups_dir,
            "projects_beta",
            None,
            &beta_manifest,
        )
        .unwrap();
        state.reload_from_disk().await.unwrap();

        let schema = Arc::new(serde_json::Map::new());
        let tool = Tool::new("find", "搜索", schema);
        state
            .store
            .upsert_catalog(&CatalogEntry {
                fingerprint: shared_def.catalog_fingerprint(None),
                upstream: "memory".into(),
                project: String::new(),
                fetched_at: 1700000000,
                server_info: None,
                instructions: None,
                tools: vec![tool.clone()],
            })
            .unwrap();
        state
            .store
            .upsert_catalog(&CatalogEntry {
                fingerprint: shared_def.catalog_fingerprint(Some("D:/Work/alpha")),
                upstream: "memory".into(),
                project: "alpha".into(),
                fetched_at: 1700000000,
                server_info: None,
                instructions: None,
                tools: vec![tool],
            })
            .unwrap();

        let record = |project: &'static str, status: CallStatus, err: Option<&'static str>| {
            state
                .store
                .record_call(&NewCallRecord {
                    session_id: "s-scope",
                    project,
                    agent: "claude-code",
                    upstream: "memory",
                    tool: "find",
                    duration_ms: 12,
                    status,
                    error: err,
                    request_json: None,
                    response_json: None,
                    request_bytes: None,
                    response_bytes: None,
                    request_truncated: false,
                    response_truncated: false,
                })
                .unwrap();
        };

        // global and beta calls belong to global/memory; alpha calls must stay isolated to alpha/memory
        record("", CallStatus::Ok, None);
        record("beta", CallStatus::Failed, Some("global-boom"));
        record("alpha", CallStatus::Ok, None);
        record("alpha", CallStatus::Failed, Some("alpha-boom-1"));
        record("alpha", CallStatus::Failed, Some("alpha-boom-2"));

        let app = admin_api_routes().with_state(state.clone());
        let send = |method: Method, uri: &str, body: Option<Value>| {
            let app = app.clone();
            let uri = uri.to_string();
            async move {
                let mut builder = Request::builder().method(method).uri(uri);
                let req_body = if let Some(v) = body {
                    builder = builder.header("content-type", "application/json");
                    Body::from(serde_json::to_vec(&v).unwrap())
                } else {
                    Body::empty()
                };
                let resp = app.oneshot(builder.body(req_body).unwrap()).await.unwrap();
                let st = resp.status();
                let bytes = to_bytes(resp.into_body(), usize::MAX).await.unwrap();
                let json: Value = serde_json::from_slice(&bytes).unwrap();
                (st, json)
            }
        };

        // 7-day call stats in list response remain isolated by scope
        let (_, list_json) = send(Method::GET, "/upstreams", None).await;
        let items = list_json["items"].as_array().unwrap();
        let g_item = items
            .iter()
            .find(|i| i["scope"] == "global" && i["name"] == "memory")
            .unwrap();
        let a_item = items
            .iter()
            .find(|i| i["scope"] == "alpha" && i["name"] == "memory")
            .unwrap();
        assert_eq!(g_item["calls7d"], 2);
        assert_eq!(g_item["failed7d"], 1);
        assert_eq!(a_item["calls7d"], 3);
        assert_eq!(a_item["failed7d"], 2);

        // Detail tool stats, call attribution, and recent errors remain isolated by scope
        let (_, g_detail) = send(Method::GET, "/upstreams/global/memory", None).await;
        assert_eq!(g_detail["tools"][0]["calls7d"], 2);
        assert_eq!(g_detail["tools"][0]["failed7d"], 1);
        let g_usage = g_detail["whereUsed"]["actualCalls7d"].as_array().unwrap();
        assert!(g_usage.iter().all(|r| r["project"] != "alpha"));
        let g_errs = g_detail["recentErrors"].as_array().unwrap();
        assert_eq!(g_errs.len(), 1);
        assert_eq!(g_errs[0]["error"], "global-boom");

        let (_, a_detail) = send(Method::GET, "/upstreams/alpha/memory", None).await;
        assert_eq!(a_detail["tools"][0]["calls7d"], 3);
        assert_eq!(a_detail["tools"][0]["failed7d"], 2);
        let a_errs = a_detail["recentErrors"].as_array().unwrap();
        assert_eq!(a_errs.len(), 2);
        assert!(a_errs.iter().all(|e| e["project"] == "alpha"));

        // Inline draft with invalid scope must return 400
        for bad_scope in ["", "   ", "../bad", "a/b"] {
            let (st, _) = send(
                Method::POST,
                "/upstreams/test",
                Some(json!({
                    "scope": bad_scope,
                    "name": "probe-svc",
                    "definition": {
                        "transport": "http",
                        "url": "http://127.0.0.1:19892/mcp"
                    }
                })),
            )
            .await;
            assert_eq!(
                st,
                StatusCode::BAD_REQUEST,
                "invalid scope `{bad_scope}` must be rejected"
            );
        }

        state.shutdown_ct.cancel();
    }

    /// Verifies test_upstream normalizes scope/projectRoot and skips catalog persistence for drafts.
    #[tokio::test]
    async fn test_upstream_normalizes_scope_root_and_skips_catalog_persist_for_drafts() {
        use axum::{
            body::{Body, to_bytes},
            http::{Method, Request, StatusCode},
        };
        use rmcp::{
            ErrorData as McpError, RoleServer, ServerHandler,
            model::{
                Implementation, ListToolsResult, PaginatedRequestParams, ServerCapabilities,
                ServerConfig, Tool,
            },
            service::RequestContext,
            transport::streamable_http_server::{
                StreamableHttpServerConfig, StreamableHttpService,
                session::local::LocalSessionManager,
            },
        };
        use serde_json::Value;
        use tower::ServiceExt;

        use crate::api::admin_api_routes;

        #[derive(Clone)]
        struct TinyMockServer;

        impl ServerHandler for TinyMockServer {
            fn get_info(&self) -> ServerConfig {
                ServerConfig::new(ServerCapabilities::builder().enable_tools().build())
                    .with_server_info(Implementation::new("tiny-mock", "1.0.0"))
            }

            async fn list_tools(
                &self,
                _req: Option<PaginatedRequestParams>,
                _ctx: RequestContext<RoleServer>,
            ) -> Result<ListToolsResult, McpError> {
                Ok(ListToolsResult::with_all_items(vec![Tool::new(
                    "ping",
                    "ping tool",
                    Arc::new(serde_json::Map::new()),
                )]))
            }
        }

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let srv_ct = tokio_util::sync::CancellationToken::new();
        let srv_ct_bg = srv_ct.clone();
        let svc = StreamableHttpService::new(
            || Ok(TinyMockServer),
            Arc::new(LocalSessionManager::default()),
            StreamableHttpServerConfig::default().disable_allowed_hosts(),
        );
        let mock_app = axum::Router::new().route_service("/mcp", svc);
        let srv_handle = tokio::spawn(async move {
            let _ = axum::serve(listener, mock_app)
                .with_graceful_shutdown(async move {
                    srv_ct_bg.cancelled().await;
                })
                .await;
        });

        let dir = tempfile::tempdir().unwrap();
        let paths = DataPaths::from_root(dir.path().to_path_buf());
        let state = GatewayState::initialize_with_executable(paths.clone(), None).unwrap();

        let mut headers = std::collections::BTreeMap::new();
        headers.insert("X-Root".into(), "${projectRoot}".into());
        let mut saved_def = UpstreamDef::test_http(&format!("http://{addr}/mcp"));
        saved_def.share = Some(crate::config::ShareScope::Project);
        saved_def.headers = headers;

        let mut proj_ups = IndexMap::new();
        proj_ups.insert("probe-svc".into(), saved_def.clone());
        let alpha_manifest = ProjectManifest {
            name: "Alpha".into(),
            root: "D:/Work/alpha".into(),
            upstreams: proj_ups,
            ..Default::default()
        };
        save_versioned_json(
            &paths.project_file("alpha"),
            &paths.backups_dir,
            "projects_alpha",
            None,
            &alpha_manifest,
        )
        .unwrap();
        state.reload_from_disk().await.unwrap();

        let app = admin_api_routes().with_state(state.clone());

        // Unsaved draft (different headers/root) must not persist catalog cache or record liveness
        let draft_resp = app
            .clone()
            .oneshot(
                Request::builder()
                    .method(Method::POST)
                    .uri("/upstreams/test")
                    .header("content-type", "application/json")
                    .body(Body::from(
                        serde_json::to_vec(&json!({
                            "scope": "ALPHA",
                            "name": "probe-svc",
                            "projectRoot": "  D:\\Work\\draft  ",
                            "definition": {
                                "transport": "http",
                                "url": format!("http://{addr}/mcp"),
                                "share": "project",
                                "headers": { "X-Root": "${projectRoot}" }
                            }
                        }))
                        .unwrap(),
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(draft_resp.status(), StatusCode::OK);
        let draft_json: Value =
            serde_json::from_slice(&to_bytes(draft_resp.into_body(), usize::MAX).await.unwrap())
                .unwrap();
        assert_eq!(draft_json["ok"], true);
        assert_eq!(state.store.catalog_upsert_count(), 0);
        assert!(
            state
                .upstream_pool
                .get_liveness("alpha", "probe-svc")
                .is_none()
        );

        // Different-case scope + backslash projectRoot normalize to match the saved fingerprint and persist catalog/liveness
        let saved_resp = app
            .oneshot(
                Request::builder()
                    .method(Method::POST)
                    .uri("/upstreams/test")
                    .header("content-type", "application/json")
                    .body(Body::from(
                        serde_json::to_vec(&json!({
                            "scope": "ALPHA",
                            "name": "probe-svc",
                            "projectRoot": "  D:\\Work\\alpha  ",
                            "definition": {
                                "transport": "http",
                                "url": format!("http://{addr}/mcp"),
                                "share": "project",
                                "headers": { "X-Root": "${projectRoot}" }
                            }
                        }))
                        .unwrap(),
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(saved_resp.status(), StatusCode::OK);
        let saved_json: Value =
            serde_json::from_slice(&to_bytes(saved_resp.into_body(), usize::MAX).await.unwrap())
                .unwrap();
        assert_eq!(saved_json["ok"], true);
        assert_eq!(state.store.catalog_upsert_count(), 1);
        assert!(
            state
                .upstream_pool
                .get_liveness("alpha", "probe-svc")
                .is_some()
        );

        state.shutdown_ct.cancel();
        srv_ct.cancel();
        let _ = srv_handle.await;
    }

    /// Verifies upstream redaction preview masks draft secrets while preserving template variables.
    #[tokio::test]
    async fn redact_upstream_preview_masks_draft_secrets_and_preserves_templates() {
        use axum::{
            body::{Body, to_bytes},
            http::{Method, Request, StatusCode},
        };
        use serde_json::Value;
        use tower::ServiceExt;

        let dir = tempfile::tempdir().unwrap();
        let paths = DataPaths::from_root(dir.path().to_path_buf());
        let state = GatewayState::initialize_with_executable(paths, None).expect("init state");
        let app = crate::api::admin_api_routes().with_state(state);

        let resp = app
            .oneshot(
                Request::builder()
                    .method(Method::POST)
                    .uri("/upstreams/redact-preview")
                    .header("content-type", "application/json")
                    .body(Body::from(
                        json!({
                            "definition": {
                                "transport": "http",
                                "url": "https://alice:draft_pw@mcp.example.com/sse?token=draft_q",
                                "headers": {
                                    "Authorization": "Bearer draft_tok",
                                    "X-Keep": "${env:KEEP_HDR}",
                                    "X-Profile": "prod"
                                },
                                "managed": {
                                    "enabled": true,
                                    "runtime": "docker",
                                    "args": ["--token", "draft_arg_tok"],
                                    "env": {
                                        "API_KEY": "draft_managed_key",
                                        "SAFE_VAR": "${env:KEEP_MANAGED}"
                                    },
                                    "readyUrl": "http://127.0.0.1:8080/health?token=draft_ready",
                                    "docker": {
                                        "mode": "managed",
                                        "image": "example/mcp:latest",
                                        "extraArgs": ["--api-key=draft_docker_key"]
                                    }
                                }
                            }
                        })
                        .to_string(),
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();

        assert_eq!(resp.status(), StatusCode::OK);
        let body: Value =
            serde_json::from_slice(&to_bytes(resp.into_body(), usize::MAX).await.unwrap()).unwrap();
        let redacted = &body["redactedDefinition"];
        assert_eq!(
            redacted["url"],
            "https://alice:••••••••@mcp.example.com/sse?token=••••••••"
        );
        assert_eq!(redacted["headers"]["Authorization"], "••••••••");
        assert_eq!(redacted["headers"]["X-Keep"], "${env:KEEP_HDR}");
        assert_eq!(redacted["headers"]["X-Profile"], "prod");
        assert_eq!(redacted["managed"]["env"]["API_KEY"], "••••••••");
        assert_eq!(
            redacted["managed"]["env"]["SAFE_VAR"],
            "${env:KEEP_MANAGED}"
        );
        assert_eq!(redacted["managed"]["args"], json!(["--token", "••••••••"]));
        assert_eq!(
            redacted["managed"]["readyUrl"],
            "http://127.0.0.1:8080/health?token=••••••••"
        );
        assert_eq!(
            redacted["managed"]["docker"]["extraArgs"],
            json!(["--api-key=••••••••"])
        );
        let raw_json = body.to_string();
        for secret in [
            "draft_pw",
            "draft_q",
            "draft_tok",
            "draft_arg_tok",
            "draft_managed_key",
            "draft_ready",
            "draft_docker_key",
        ] {
            assert!(!raw_json.contains(secret), "leaked `{secret}`");
        }
    }
}
