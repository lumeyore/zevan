//! Tool override configuration, live token preview, and orphan cleanup endpoints.

use std::sync::Arc;

use axum::{
    Json,
    extract::{Path, Query, State},
    response::IntoResponse,
};
use chrono::Utc;
use serde::Deserialize;

use crate::{
    config::{OverrideScopeType, ToolOverrideRecord, canonical_service_id, matches_service_id},
    error::ZevanResult,
    naming::format_exposed_tool_name,
    state::{GatewayEvent, GatewayState, load_catalog_by_keys},
    store::CachedCatalog,
    tool_overrides::{
        ResolvedToolOverride, delete_tool_override_records, estimate_text_tokens,
        is_override_orphaned, remove_orphaned_overrides, resolve_tool_override_with_schema_tokens,
        upsert_tool_override_record, validate_tool_override_conflicts_with_reserved,
    },
};

use super::{
    dto::{
        PreviewToolOverrideResponse, RemovedOverridesResponse, ServiceOverrideItem,
        ServiceOverridesListResponse, ToolOverrideContextView, ToolOverrideScopesView,
        ToolOverrideUpstreamView, ToolOverridesDetailResponse, UpsertToolOverrideResponse,
    },
    save_and_reload_config,
    upstreams_lifecycle::load_scoped_upstream,
};

/// Context query parameters for inspecting a single tool override.
#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct ToolOverrideContextQuery {
    // Client identifier
    client_id: Option<String>,
}

/// Shared payload for previewing and saving a single tool override.
#[derive(Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub(super) struct PreviewToolOverridePayload {
    // Override scope type
    scope_type: OverrideScopeType,
    // Target scope identifier
    #[cfg_attr(test, ts(optional = nullable))]
    scope_id: Option<String>,
    // Custom tool alias suffix
    #[cfg_attr(test, ts(optional = nullable))]
    alias_suffix: Option<String>,
    // Custom tool description
    #[cfg_attr(test, ts(optional = nullable))]
    description: Option<String>,
    // Client identifier used for preview
    #[cfg_attr(test, ts(optional = nullable))]
    preview_client_id: Option<String>,
}

/// Request body for saving a single tool override.
#[derive(Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub(super) struct UpsertToolOverridePayload {
    // Expected config revision
    #[cfg_attr(test, ts(optional = nullable))]
    revision: Option<String>,
    // Core override input fields
    #[serde(flatten)]
    input: PreviewToolOverridePayload,
}

/// Query parameters for deleting a single tool override.
#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct DeleteToolOverrideQuery {
    // Expected config revision
    revision: Option<String>,
    // Override scope type
    scope_type: Option<OverrideScopeType>,
    // Target scope identifier
    scope_id: Option<String>,
}

/// Verifies the service exists and loads its cached tool catalog across effective scopes.
async fn load_upstream_catalog(
    state: &GatewayState,
    scope: &str,
    name: &str,
) -> ZevanResult<(
    Arc<crate::config::ConfigSnapshot>,
    Option<Arc<CachedCatalog>>,
)> {
    let snap = state.current_snapshot();
    let loaded = load_scoped_upstream(&snap, scope, name)?;
    let lookup_keys = snap.effective_catalog_lookup_keys(
        &loaded.runtime_scope,
        name,
        &loaded.def,
        loaded.project_root.as_deref(),
    );
    let upstream_name = name.to_string();
    let catalog = super::run_store_read(&state.store, move |store| {
        load_catalog_by_keys(store, &upstream_name, &lookup_keys)
    })
    .await?;
    Ok((snap, catalog))
}

/// Validates candidate override naming conflicts for a single service.
fn validate_service_override_conflicts(
    snap: &crate::config::ConfigSnapshot,
    scope: &str,
    name: &str,
    catalog: Option<&CachedCatalog>,
    candidate_overrides: &[ToolOverrideRecord],
) -> ZevanResult<()> {
    let catalog_tools = catalog.map(|c| c.entry.tools.as_slice()).unwrap_or(&[]);
    let proxy_names: Vec<&str> = snap
        .global
        .data
        .upstreams
        .keys()
        .map(String::as_str)
        .collect();
    validate_tool_override_conflicts_with_reserved(
        candidate_overrides,
        scope,
        name,
        catalog_tools,
        snap.config.data.tool_name_budget,
        &proxy_names,
    )
}

/// Builds a uniform error response for invalid override previews.
fn invalid_preview_response(
    error: String,
    before_effective: &ResolvedToolOverride,
) -> PreviewToolOverrideResponse {
    PreviewToolOverrideResponse {
        valid: false,
        conflict: false,
        error: Some(error),
        effective: before_effective.clone(),
        delta_tokens: 0,
        delta_from_upstream: before_effective.estimated_tokens as isize
            - before_effective.original_estimated_tokens as isize,
    }
}

/// Resolves the default client identifier for override previews.
fn effective_preview_client<'a>(
    explicit: Option<&'a str>,
    edited_scope_type: Option<OverrideScopeType>,
    edited_scope_id: Option<&'a str>,
) -> Option<&'a str> {
    if let Some(cid) = explicit.map(str::trim).filter(|s| !s.is_empty()) {
        return Some(cid);
    }
    if edited_scope_type == Some(OverrideScopeType::Client) {
        return edited_scope_id.map(str::trim).filter(|s| !s.is_empty());
    }
    None
}

/// Resolves effective override preview for an active or orphaned tool.
fn resolve_for_tool_or_orphan(
    overrides: &[ToolOverrideRecord],
    scope: &str,
    name: &str,
    tool_name: &str,
    catalog: Option<&CachedCatalog>,
    client_id: Option<&str>,
    budget: usize,
) -> ResolvedToolOverride {
    let (upstream_desc, schema_tokens) = catalog
        .and_then(|c| {
            c.entry
                .tools
                .iter()
                .zip(c.schema_tokens.iter())
                .find(|(t, _)| t.name.as_ref() == tool_name)
                .map(|(t, &st)| (t.description.as_deref(), st))
        })
        .unwrap_or_else(|| (None, estimate_text_tokens("{}")));
    resolve_tool_override_with_schema_tokens(
        overrides,
        scope,
        name,
        tool_name,
        upstream_desc,
        schema_tokens,
        client_id,
        budget,
    )
}

/// Returns overrides and effective inheritance preview for a single tool.
pub(super) async fn get_tool_overrides(
    State(state): State<Arc<GatewayState>>,
    Path((scope, name, tool_name)): Path<(String, String, String)>,
    Query(q): Query<ToolOverrideContextQuery>,
) -> ZevanResult<impl IntoResponse> {
    let (snap, catalog) = load_upstream_catalog(&state, &scope, &name).await?;
    let budget = snap.config.data.tool_name_budget;
    let service_id = canonical_service_id(&scope, &name);
    let orphaned = is_override_orphaned(catalog.as_ref().map(|c| &c.entry), &tool_name);

    let mut default_rec: Option<ToolOverrideRecord> = None;
    let mut client_recs: Vec<ToolOverrideRecord> = Vec::new();
    for rec in &snap.config.data.tool_overrides {
        if !matches_service_id(&rec.service_id, &scope, &name)
            || rec.original_tool_name != tool_name
        {
            continue;
        }
        match rec.scope_type {
            OverrideScopeType::Default => default_rec = Some(rec.clone()),
            OverrideScopeType::Client => client_recs.push(rec.clone()),
        }
    }
    client_recs.sort_by(|a, b| a.scope_id.cmp(&b.scope_id));

    let client_ctx = effective_preview_client(q.client_id.as_deref(), None, None);
    let effective = resolve_for_tool_or_orphan(
        &snap.config.data.tool_overrides,
        &scope,
        &name,
        &tool_name,
        catalog.as_deref(),
        client_ctx,
        budget,
    );

    let upstream_tool = catalog
        .as_ref()
        .and_then(|c| c.entry.tools.iter().find(|t| t.name.as_ref() == tool_name));
    let upstream_exposed = format_exposed_tool_name(&name, &tool_name, budget);

    Ok(Json(ToolOverridesDetailResponse {
        revision: snap.config.revision.clone(),
        service_id,
        scope,
        name,
        original_tool_name: tool_name,
        orphaned,
        context: ToolOverrideContextView {
            client_id: client_ctx.map(String::from),
        },
        upstream: ToolOverrideUpstreamView {
            exposed_name: upstream_exposed,
            description: upstream_tool.and_then(|t| t.description.as_deref().map(String::from)),
            estimated_tokens: effective.original_estimated_tokens,
        },
        scopes: ToolOverrideScopesView {
            default: default_rec,
            clients: client_recs,
        },
        effective,
    }))
}

/// Saves a scoped override for a single tool.
pub(super) async fn upsert_tool_override(
    State(state): State<Arc<GatewayState>>,
    Path((scope, name, tool_name)): Path<(String, String, String)>,
    Json(payload): Json<UpsertToolOverridePayload>,
) -> ZevanResult<impl IntoResponse> {
    let (snap, catalog) = load_upstream_catalog(&state, &scope, &name).await?;
    let input = &payload.input;

    let mut cfg = snap.config.data.clone();
    let record = upsert_tool_override_record(
        &mut cfg.tool_overrides,
        &scope,
        &name,
        &tool_name,
        input.scope_type,
        input.scope_id.as_deref(),
        input.alias_suffix.as_deref(),
        input.description.as_deref(),
    )?;

    validate_service_override_conflicts(
        &snap,
        &scope,
        &name,
        catalog.as_deref(),
        &cfg.tool_overrides,
    )?;

    let expected_rev = payload.revision.as_deref().unwrap_or(&snap.config.revision);
    let new_rev = save_and_reload_config(&state, Some(expected_rev), &cfg).await?;
    let service_id = canonical_service_id(&scope, &name);
    state.emit_event(GatewayEvent::ToolOverridesChanged {
        service_id: service_id.clone(),
        original_tool_name: tool_name.clone(),
        ts: Utc::now().timestamp_millis(),
    });

    let client_ctx = effective_preview_client(
        input.preview_client_id.as_deref(),
        Some(input.scope_type),
        input.scope_id.as_deref(),
    );
    let effective = resolve_for_tool_or_orphan(
        &cfg.tool_overrides,
        &scope,
        &name,
        &tool_name,
        catalog.as_deref(),
        client_ctx,
        cfg.tool_name_budget,
    );

    Ok(Json(UpsertToolOverrideResponse {
        ok: true,
        revision: new_rev,
        service_id,
        record,
        effective,
    }))
}

/// Deletes one or all overrides for a single tool.
pub(super) async fn delete_tool_override(
    State(state): State<Arc<GatewayState>>,
    Path((scope, name, tool_name)): Path<(String, String, String)>,
    Query(q): Query<DeleteToolOverrideQuery>,
) -> ZevanResult<impl IntoResponse> {
    let (snap, catalog) = load_upstream_catalog(&state, &scope, &name).await?;
    let mut cfg = snap.config.data.clone();
    let removed = delete_tool_override_records(
        &mut cfg.tool_overrides,
        &scope,
        &name,
        &tool_name,
        q.scope_type,
        q.scope_id.as_deref(),
    );
    let revision = if removed > 0 {
        validate_service_override_conflicts(
            &snap,
            &scope,
            &name,
            catalog.as_deref(),
            &cfg.tool_overrides,
        )?;
        let expected_rev = q.revision.as_deref().unwrap_or(&snap.config.revision);
        let rev = save_and_reload_config(&state, Some(expected_rev), &cfg).await?;
        state.emit_event(GatewayEvent::ToolOverridesChanged {
            service_id: canonical_service_id(&scope, &name),
            original_tool_name: tool_name,
            ts: Utc::now().timestamp_millis(),
        });
        rev
    } else {
        snap.config.revision.clone()
    };

    Ok(Json(RemovedOverridesResponse {
        ok: true,
        removed,
        revision,
    }))
}

/// Previews token delta and naming conflicts before saving a tool override.
pub(super) async fn preview_tool_override(
    State(state): State<Arc<GatewayState>>,
    Path((scope, name, tool_name)): Path<(String, String, String)>,
    Json(payload): Json<PreviewToolOverridePayload>,
) -> ZevanResult<impl IntoResponse> {
    let (snap, catalog) = load_upstream_catalog(&state, &scope, &name).await?;
    let budget = snap.config.data.tool_name_budget;

    let client_ctx = effective_preview_client(
        payload.preview_client_id.as_deref(),
        Some(payload.scope_type),
        payload.scope_id.as_deref(),
    );

    let before_effective = resolve_for_tool_or_orphan(
        &snap.config.data.tool_overrides,
        &scope,
        &name,
        &tool_name,
        catalog.as_deref(),
        client_ctx,
        budget,
    );

    let mut candidate = snap.config.data.tool_overrides.clone();
    if let Err(err) = upsert_tool_override_record(
        &mut candidate,
        &scope,
        &name,
        &tool_name,
        payload.scope_type,
        payload.scope_id.as_deref(),
        payload.alias_suffix.as_deref(),
        payload.description.as_deref(),
    ) {
        return Ok(Json(invalid_preview_response(
            err.to_string(),
            &before_effective,
        )));
    }

    let after_effective = resolve_for_tool_or_orphan(
        &candidate,
        &scope,
        &name,
        &tool_name,
        catalog.as_deref(),
        client_ctx,
        budget,
    );
    let delta_tokens =
        after_effective.estimated_tokens as isize - before_effective.estimated_tokens as isize;
    let delta_from_upstream = after_effective.estimated_tokens as isize
        - after_effective.original_estimated_tokens as isize;

    let conflict_err =
        validate_service_override_conflicts(&snap, &scope, &name, catalog.as_deref(), &candidate)
            .err();

    Ok(Json(PreviewToolOverrideResponse {
        valid: conflict_err.is_none(),
        conflict: conflict_err.is_some(),
        error: conflict_err.map(|e| e.to_string()),
        effective: after_effective,
        delta_tokens,
        delta_from_upstream,
    }))
}

/// Lists all tool overrides and orphan flags under a service.
pub(super) async fn list_service_overrides(
    State(state): State<Arc<GatewayState>>,
    Path((scope, name)): Path<(String, String)>,
) -> ZevanResult<impl IntoResponse> {
    let (snap, catalog) = load_upstream_catalog(&state, &scope, &name).await?;
    let service_id = canonical_service_id(&scope, &name);

    let mut orphaned_count = 0usize;
    let mut items = Vec::new();
    for rec in &snap.config.data.tool_overrides {
        if !matches_service_id(&rec.service_id, &scope, &name) {
            continue;
        }
        let orphaned =
            is_override_orphaned(catalog.as_ref().map(|c| &c.entry), &rec.original_tool_name);
        if orphaned {
            orphaned_count += 1;
        }
        items.push(ServiceOverrideItem {
            service_id: rec.service_id.clone(),
            original_tool_name: rec.original_tool_name.clone(),
            scope_type: rec.scope_type,
            scope_id: rec.scope_id.clone(),
            alias_suffix: rec.alias_suffix.clone(),
            description: rec.description.clone(),
            updated_at: rec.updated_at,
            orphaned,
        });
    }

    Ok(Json(ServiceOverridesListResponse {
        revision: snap.config.revision.clone(),
        service_id,
        orphaned_count,
        items,
    }))
}

/// Cleans all orphaned tool overrides under a service.
pub(super) async fn clean_orphaned_overrides(
    State(state): State<Arc<GatewayState>>,
    Path((scope, name)): Path<(String, String)>,
    Query(q): Query<super::RevisionQuery>,
) -> ZevanResult<impl IntoResponse> {
    let (snap, catalog) = load_upstream_catalog(&state, &scope, &name).await?;
    let mut cfg = snap.config.data.clone();
    let removed = remove_orphaned_overrides(
        &mut cfg.tool_overrides,
        &scope,
        &name,
        catalog.as_ref().map(|c| &c.entry),
    );

    let revision = if removed > 0 {
        let expected_rev = q.revision.as_deref().unwrap_or(&snap.config.revision);
        let rev = save_and_reload_config(&state, Some(expected_rev), &cfg).await?;
        state.emit_event(GatewayEvent::ToolOverridesChanged {
            service_id: canonical_service_id(&scope, &name),
            original_tool_name: String::new(),
            ts: Utc::now().timestamp_millis(),
        });
        rev
    } else {
        snap.config.revision.clone()
    };

    Ok(Json(RemovedOverridesResponse {
        ok: true,
        removed,
        revision,
    }))
}
