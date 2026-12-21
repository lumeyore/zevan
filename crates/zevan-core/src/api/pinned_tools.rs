//! Frequency-based pinned tool recommendations, pin persistence endpoints, and delete cascade cleanup.

use std::{
    collections::{HashMap, HashSet},
    sync::Arc,
};

use axum::{
    Json,
    extract::{Query, State},
    response::IntoResponse,
};
use serde::{Deserialize, Serialize};
#[cfg(test)]
use ts_rs::TS;

use crate::{
    config::{
        CURRENT_PROJECT_SCHEMA_VERSION, ConfigSnapshot, DataPaths, PROJECT_MIGRATIONS,
        ProjectManifest, ToolsModeOverride, read_schema_versioned_json, save_versioned_json,
    },
    error::{ZevanError, ZevanResult},
    naming::{is_project_tool_disabled, is_tool_allowed, resolve_effective_upstreams},
    state::{GatewayState, load_catalog_by_keys},
    store::CachedCatalog,
    tool_overrides::{
        remove_overrides_for_upstream, resolve_tool_override_with_schema_tokens_in_snapshot,
    },
    tool_search::{
        MAX_EXPOSED_TOOLS, MAX_RECOMMENDED_PINS, MIN_RECOMMENDED_CALLS_30D,
        ServiceExposedToolInput, effective_scope_pinned_tools, estimate_service_exposed_stats,
        filter_global_pinned_tools, filter_project_pinned_tools, format_pinned_tool_id,
        is_always_load_tool, remove_pinned_tools_for_upstream, resolve_service_summary,
        validate_and_canonicalize_pinned_tools,
    },
};

use super::{run_store_read, update_config_with_retry};

/// Single candidate tool in the pin recommendations response.
#[derive(Debug, Clone, Serialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub(crate) struct PinCandidateItem {
    pub tool_id: String,
    pub upstream: String,
    pub tool_name: String,
    #[cfg_attr(test, ts(type = "number"))]
    pub calls_30d: u64,
    pub estimated_tokens: usize,
    pub currently_pinned: bool,
    pub recommended: bool,
}

/// Response payload for `GET /api/v1/pinned-tools/recommendations`.
#[derive(Debug, Clone, Serialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub(crate) struct PinRecommendationsResponse {
    pub project: Option<String>,
    #[cfg_attr(test, ts(type = "number"))]
    pub total_calls_30d: u64,
    #[cfg_attr(test, ts(type = "number"))]
    pub base_always_exposed_calls_30d: u64,
    pub base_exposed_tools: usize,
    pub base_estimated_tokens: usize,
    pub max_exposed_tools: usize,
    pub max_recommended_pins: usize,
    pub current_pinned_tools: Vec<String>,
    pub candidates: Vec<PinCandidateItem>,
}

/// Request payload for `PUT /api/v1/pinned-tools`.
#[derive(Debug, Clone, Deserialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub(crate) struct UpdatePinnedToolsRequest {
    #[serde(default)]
    #[cfg_attr(test, ts(optional = nullable))]
    pub project: Option<String>,
    pub pinned_tools: Vec<String>,
}

/// Response payload for `PUT /api/v1/pinned-tools`.
#[derive(Debug, Clone, Serialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub(crate) struct UpdatePinnedToolsResponse {
    pub project: Option<String>,
    pub pinned_tools: Vec<String>,
}

#[derive(Default, Deserialize)]
pub(super) struct PinRecommendationsQuery {
    project: Option<String>,
}

/// Updates a single project manifest file with optimistic retry on revision conflicts.
fn update_project_with_retry<F>(
    paths: &DataPaths,
    project_id: &str,
    mut mutate: F,
) -> ZevanResult<bool>
where
    F: FnMut(&mut ProjectManifest) -> bool,
{
    const MAX_ATTEMPTS: usize = 4;
    let file_path = paths.project_file(project_id);
    let label = format!("projects_{project_id}");
    for attempt in 0..MAX_ATTEMPTS {
        let (mut manifest, rev) = read_schema_versioned_json::<ProjectManifest>(
            &file_path,
            CURRENT_PROJECT_SCHEMA_VERSION,
            PROJECT_MIGRATIONS,
        )?;
        if !mutate(&mut manifest) {
            return Ok(false);
        }
        match save_versioned_json(
            &file_path,
            &paths.backups_dir,
            &label,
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

/// Removes tool overrides and pinned tool entries referencing a deleted upstream across global and project configs.
pub(super) fn cleanup_upstream_config_on_delete(
    paths: &DataPaths,
    snap: &ConfigSnapshot,
    upstream_name: &str,
) -> ZevanResult<()> {
    update_config_with_retry(paths, |cfg| {
        let removed_overrides =
            remove_overrides_for_upstream(&mut cfg.tool_overrides, "global", upstream_name) > 0;
        let removed_pins = remove_pinned_tools_for_upstream(&mut cfg.pinned_tools, upstream_name);
        removed_overrides || removed_pins
    })?;
    for (pid, pdoc) in &snap.projects {
        if pdoc
            .data
            .pinned_tools
            .iter()
            .any(|p| p.starts_with(upstream_name) && p[upstream_name.len()..].starts_with("__"))
        {
            update_project_with_retry(paths, pid, |manifest| {
                remove_pinned_tools_for_upstream(&mut manifest.pinned_tools, upstream_name)
            })?;
        }
    }
    Ok(())
}

/// Computes frequency-based pinned tool recommendations for global or project scope.
pub(super) async fn get_pin_recommendations(
    State(state): State<Arc<GatewayState>>,
    Query(query): Query<PinRecommendationsQuery>,
) -> ZevanResult<impl IntoResponse> {
    let snap = state.current_snapshot();
    let project_id = query
        .project
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from);
    if let Some(ref pid) = project_id
        && !snap.projects.contains_key(pid)
    {
        return Err(ZevanError::NotFound(format!("project `{pid}` not found")));
    }

    let resolved_upstreams = resolve_effective_upstreams(&snap, project_id.as_deref());
    let project_root = project_id
        .as_deref()
        .and_then(|pid| snap.projects.get(pid))
        .map(|p| p.data.root.as_str());

    let mut catalog_specs: Vec<(String, Vec<(String, String)>)> = Vec::new();
    for (uname, (_defined_in, def)) in &resolved_upstreams {
        if !def.enabled {
            continue;
        }
        let proj_pair = project_id.as_deref().zip(project_root);
        let (rt_scope, rt_root) = def.effective_runtime_scope(proj_pair);
        let keys = snap.effective_catalog_lookup_keys(rt_scope, uname, def, rt_root);
        catalog_specs.push((uname.clone(), keys));
    }

    let pid_for_db = project_id.clone();
    let (catalogs, primary_usage, fallback_usage) = run_store_read(&state.store, move |store| {
        let mut cats: HashMap<String, Option<Arc<CachedCatalog>>> =
            HashMap::with_capacity(catalog_specs.len());
        for (uname, keys) in catalog_specs {
            let cat = load_catalog_by_keys(store, &uname, &keys)?;
            cats.insert(uname, cat);
        }
        match pid_for_db.as_deref() {
            Some(pid) => {
                let scoped = store.query_tool_usage_30d(Some(pid))?;
                let all = if scoped.is_empty() {
                    Some(store.query_tool_usage_30d(None)?)
                } else {
                    None
                };
                Ok((cats, scoped, all))
            }
            None => {
                let all = store.query_tool_usage_30d(None)?;
                Ok((cats, all, None))
            }
        }
    })
    .await?;

    let scope_name = project_id.as_deref().unwrap_or("global");
    let current_pinned_tools = effective_scope_pinned_tools(&snap, project_id.as_deref());
    let current_pinned_set: HashSet<&str> =
        current_pinned_tools.iter().map(String::as_str).collect();
    let disabled_tools = project_id
        .as_deref()
        .and_then(|pid| snap.projects.get(pid))
        .map(|p| p.data.disabled_tools.as_slice())
        .unwrap_or(&[]);
    let budget = snap.config.data.tool_name_budget;

    struct EvalTool<'a> {
        tool_id: String,
        orig: &'a str,
        exposed_name: String,
        short_name: String,
        effective_description: Option<String>,
        raw_tool: &'a rmcp::model::Tool,
        estimated_tokens: usize,
        is_always_load: bool,
        currently_pinned: bool,
    }

    let mut per_service: Vec<(&str, String, Vec<EvalTool<'_>>)> = Vec::new();
    for (uname, (_defined_in, def)) in &resolved_upstreams {
        if !def.enabled {
            continue;
        }
        let Some(Some(cat)) = catalogs.get(uname) else {
            continue;
        };
        let mut items = Vec::new();
        for (tool, &schema_tokens) in cat.entry.tools.iter().zip(cat.schema_tokens.iter()) {
            let orig = tool.name.as_ref();
            if !is_tool_allowed(&def.tools, orig) {
                continue;
            }
            let resolved = resolve_tool_override_with_schema_tokens_in_snapshot(
                &snap,
                scope_name,
                uname,
                orig,
                tool.description.as_deref(),
                schema_tokens,
                None,
                budget,
            );
            if project_id.is_some()
                && is_project_tool_disabled(disabled_tools, uname, orig, &resolved.effective_name)
            {
                continue;
            }
            let tool_id = format_pinned_tool_id(uname, orig);
            let currently_pinned = current_pinned_set.contains(tool_id.as_str());
            items.push(EvalTool {
                tool_id,
                orig,
                exposed_name: resolved.effective_name,
                short_name: resolved.effective_suffix,
                effective_description: resolved.effective_description,
                raw_tool: tool,
                estimated_tokens: resolved.estimated_tokens,
                is_always_load: is_always_load_tool(tool),
                currently_pinned,
            });
        }
        let summary = resolve_service_summary(&snap, uname, Some(&cat.entry));
        per_service.push((uname.as_str(), summary, items));
    }

    let use_primary = project_id.is_none()
        || per_service.iter().any(|(uname, _, items)| {
            items.iter().any(|it| {
                primary_usage
                    .get(&((*uname).to_string(), it.orig.to_string()))
                    .copied()
                    .unwrap_or(0)
                    > 0
            })
        });
    let usage_map = if use_primary {
        primary_usage
    } else if let Some(fb) = fallback_usage {
        fb
    } else {
        run_store_read(&state.store, |store| store.query_tool_usage_30d(None)).await?
    };

    let mut total_calls_30d = 0u64;
    let mut base_always_exposed_calls_30d = 0u64;
    let mut base_exposed_tools = if project_id.is_none() { 2 } else { 0 };
    let mut base_estimated_tokens = 0usize;
    let mut candidates: Vec<PinCandidateItem> = Vec::new();

    for (uname, summary, items) in &per_service {
        let non_always_count = items.iter().filter(|it| !it.is_always_load).count();
        let is_foldable = non_always_count > snap.config.data.on_demand_tool_threshold;
        let inputs: Vec<ServiceExposedToolInput<'_>> = items
            .iter()
            .map(|it| ServiceExposedToolInput {
                exposed_name: it.exposed_name.as_str(),
                short_name: it.short_name.as_str(),
                original_name: it.orig,
                effective_description: it.effective_description.as_deref(),
                raw_tool: it.raw_tool,
                native_tokens: it.estimated_tokens,
                pinned: false,
            })
            .collect();
        let (svc_exposed, svc_tokens) = estimate_service_exposed_stats(
            &snap,
            uname,
            summary,
            &inputs,
            ToolsModeOverride::OnDemand,
            None,
        );
        base_exposed_tools += svc_exposed;
        base_estimated_tokens += svc_tokens;

        for it in items {
            let calls = usage_map
                .get(&((*uname).to_string(), it.orig.to_string()))
                .copied()
                .unwrap_or(0);
            total_calls_30d = total_calls_30d.saturating_add(calls);
            let already_exposed = !is_foldable || it.is_always_load;
            if already_exposed {
                base_always_exposed_calls_30d = base_always_exposed_calls_30d.saturating_add(calls);
            } else if calls > 0 || it.currently_pinned {
                candidates.push(PinCandidateItem {
                    tool_id: it.tool_id.clone(),
                    upstream: (*uname).to_string(),
                    tool_name: it.orig.to_string(),
                    calls_30d: calls,
                    estimated_tokens: it.estimated_tokens,
                    currently_pinned: it.currently_pinned,
                    recommended: false,
                });
            }
        }
    }

    candidates.sort_by(|a, b| {
        b.calls_30d
            .cmp(&a.calls_30d)
            .then_with(|| a.tool_id.cmp(&b.tool_id))
    });
    let mut allowed_slots =
        MAX_RECOMMENDED_PINS.min(MAX_EXPOSED_TOOLS.saturating_sub(base_exposed_tools));
    for item in &mut candidates {
        if allowed_slots == 0 || item.calls_30d < MIN_RECOMMENDED_CALLS_30D {
            break;
        }
        item.recommended = true;
        allowed_slots -= 1;
    }

    Ok(Json(PinRecommendationsResponse {
        project: project_id,
        total_calls_30d,
        base_always_exposed_calls_30d,
        base_exposed_tools,
        base_estimated_tokens,
        max_exposed_tools: MAX_EXPOSED_TOOLS,
        max_recommended_pins: MAX_RECOMMENDED_PINS,
        current_pinned_tools,
        candidates,
    }))
}

/// Replaces global or project-scoped `pinnedTools`, persists config, and triggers reload.
pub(super) async fn update_pinned_tools(
    State(state): State<Arc<GatewayState>>,
    Json(payload): Json<UpdatePinnedToolsRequest>,
) -> ZevanResult<impl IntoResponse> {
    let snap = state.current_snapshot();
    snap.ensure_writable()?;
    let canonical = validate_and_canonicalize_pinned_tools(&payload.pinned_tools)?;
    let project_id = payload
        .project
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from);
    let (effective, changed) = match project_id.as_deref() {
        None => {
            let effective = filter_global_pinned_tools(&snap, &canonical);
            let mut did_change = false;
            update_config_with_retry(&state.paths, |cfg| {
                if cfg.pinned_tools == effective {
                    false
                } else {
                    cfg.pinned_tools = effective.clone();
                    did_change = true;
                    true
                }
            })?;
            (effective, did_change)
        }
        Some(pid) => {
            if !snap.projects.contains_key(pid) {
                return Err(ZevanError::NotFound(format!("project `{pid}` not found")));
            }
            let effective = filter_project_pinned_tools(&snap, pid, &canonical);
            let did_change = update_project_with_retry(&state.paths, pid, |manifest| {
                if manifest.pinned_tools == effective {
                    false
                } else {
                    manifest.pinned_tools = effective.clone();
                    true
                }
            })?;
            (effective, did_change)
        }
    };

    if changed {
        state.reload_from_disk().await?;
        state.notify_remote_backup_change();
    }
    Ok(Json(UpdatePinnedToolsResponse {
        project: project_id,
        pinned_tools: effective,
    }))
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use axum::{
        body::{Body, to_bytes},
        http::{Method, Request, StatusCode},
    };
    use rmcp::model::Tool;
    use serde_json::{Value, json};
    use tower::ServiceExt;

    use crate::{
        api::admin_api_routes,
        config::{
            AppConfig, DataPaths, GlobalManifest, ProjectManifest, ProjectScope, UpstreamDef,
            save_versioned_json,
        },
        state::GatewayState,
        store::{CallStatus, CatalogEntry, NewCallRecord},
    };

    fn mk_tools(prefix: &str, count: usize) -> Vec<Tool> {
        let schema = Arc::new(
            json!({
                "type": "object",
                "properties": {
                    "sql": { "type": "string", "description": "Query statement" }
                }
            })
            .as_object()
            .cloned()
            .unwrap(),
        );
        (1..=count)
            .map(|i| {
                Tool::new(
                    format!("{prefix}{i:02}"),
                    format!("Execute {prefix} action {i:02}."),
                    schema.clone(),
                )
            })
            .collect()
    }

    async fn req_json(
        app: &axum::Router,
        method: Method,
        uri: &str,
        body: Option<Value>,
    ) -> (StatusCode, Value) {
        let mut builder = Request::builder().method(method).uri(uri);
        let req_body = match body {
            Some(v) => {
                builder = builder.header("content-type", "application/json");
                Body::from(serde_json::to_vec(&v).unwrap())
            }
            None => Body::empty(),
        };
        let resp = app
            .clone()
            .oneshot(builder.body(req_body).unwrap())
            .await
            .unwrap();
        let status = resp.status();
        let bytes = to_bytes(resp.into_body(), usize::MAX).await.unwrap();
        let parsed = serde_json::from_slice(&bytes).unwrap_or(Value::Null);
        (status, parsed)
    }

    fn record_valid_call(
        state: &GatewayState,
        project: &str,
        upstream: &str,
        tool: &str,
        count: usize,
    ) {
        for _ in 0..count {
            state
                .store
                .record_call(&NewCallRecord {
                    session_id: "sess-test",
                    project,
                    agent: "codex",
                    upstream,
                    tool,
                    duration_ms: 5,
                    status: CallStatus::Ok,
                    error: None,
                    request_json: None,
                    response_json: None,
                    request_bytes: Some(0),
                    response_bytes: Some(0),
                    request_truncated: false,
                    response_truncated: false,
                })
                .unwrap();
        }
    }

    #[tokio::test]
    async fn pin_recommendations_requires_two_calls_and_keeps_one_call_candidates() {
        let dir = tempfile::tempdir().unwrap();
        let paths = DataPaths::from_root(dir.path().to_path_buf());
        let state = GatewayState::initialize_with_executable(paths.clone(), None).unwrap();

        let mut cfg = AppConfig::generate_default();
        cfg.on_demand_tool_discovery = true;
        cfg.on_demand_tool_threshold = 8;
        cfg.pinned_tools = vec!["big__t04".into()];
        save_versioned_json(&paths.config_file, &paths.backups_dir, "config", None, &cfg).unwrap();

        let big = UpstreamDef::test_http("http://127.0.0.1:19401/mcp");
        let mut global = GlobalManifest::default();
        global.upstreams.insert("big".into(), big.clone());
        save_versioned_json(
            &paths.global_file,
            &paths.backups_dir,
            "global",
            None,
            &global,
        )
        .unwrap();
        state
            .store
            .upsert_catalog(&CatalogEntry {
                fingerprint: big.catalog_fingerprint(None),
                upstream: "big".into(),
                project: String::new(),
                fetched_at: 1000,
                server_info: None,
                instructions: None,
                tools: mk_tools("t", 10),
            })
            .unwrap();
        state.reload_from_disk().await.unwrap();

        record_valid_call(&state, "", "big", "t01", 3);
        record_valid_call(&state, "", "big", "t02", 2);
        record_valid_call(&state, "", "big", "t03", 1);

        let app = admin_api_routes().with_state(state);
        let (st, rec) = req_json(&app, Method::GET, "/pinned-tools/recommendations", None).await;
        assert_eq!(st, StatusCode::OK);
        let candidates = rec["candidates"].as_array().unwrap();
        assert_eq!(candidates.len(), 4);
        assert_eq!(candidates[0]["toolId"], "big__t01");
        assert_eq!(candidates[0]["calls30d"], json!(3));
        assert_eq!(candidates[0]["recommended"], true);
        assert_eq!(candidates[1]["toolId"], "big__t02");
        assert_eq!(candidates[1]["calls30d"], json!(2));
        assert_eq!(candidates[1]["recommended"], true);
        assert_eq!(candidates[2]["toolId"], "big__t03");
        assert_eq!(candidates[2]["calls30d"], json!(1));
        assert_eq!(candidates[2]["recommended"], false);
        assert_eq!(candidates[3]["toolId"], "big__t04");
        assert_eq!(candidates[3]["calls30d"], json!(0));
        assert_eq!(candidates[3]["currentlyPinned"], true);
        assert_eq!(candidates[3]["recommended"], false);
    }

    #[tokio::test]
    async fn global_pin_scope_hygiene_blocks_sds_dbx_pollution_and_filters_put() {
        let dir = tempfile::tempdir().unwrap();
        let sds_root = dir.path().join("SDS");
        std::fs::create_dir_all(&sds_root).unwrap();
        let paths = DataPaths::from_root(dir.path().to_path_buf());
        let state = GatewayState::initialize_with_executable(paths.clone(), None).unwrap();

        let mut cfg = AppConfig::generate_default();
        cfg.on_demand_tool_discovery = true;
        cfg.on_demand_tool_threshold = 8;
        // Seed stale global pins targeting project-only `dbx` and unassigned `spare`
        cfg.pinned_tools = vec![
            "dbx__q01".into(),
            "glob-off__o01".into(),
            "glob-on__g01".into(),
            "spare__u01".into(),
        ];
        save_versioned_json(&paths.config_file, &paths.backups_dir, "config", None, &cfg).unwrap();

        let glob_on = UpstreamDef::test_http("http://127.0.0.1:19411/mcp");
        let mut glob_off = UpstreamDef::test_http("http://127.0.0.1:19412/mcp");
        glob_off.enabled = false;
        let mut dbx = UpstreamDef::test_http("http://127.0.0.1:19413/mcp");
        dbx.project_scope = ProjectScope::selected(["SDS"]);
        let mut spare = UpstreamDef::test_http("http://127.0.0.1:19414/mcp");
        spare.project_scope = ProjectScope::unassigned();

        let mut global = GlobalManifest::default();
        global.upstreams.insert("glob-on".into(), glob_on.clone());
        global.upstreams.insert("glob-off".into(), glob_off.clone());
        global.upstreams.insert("dbx".into(), dbx.clone());
        global.upstreams.insert("spare".into(), spare.clone());
        save_versioned_json(
            &paths.global_file,
            &paths.backups_dir,
            "global",
            None,
            &global,
        )
        .unwrap();

        let sds_manifest = ProjectManifest {
            name: "SDS".into(),
            root: sds_root.to_string_lossy().into_owned(),
            ..Default::default()
        };
        save_versioned_json(
            &paths.project_file("SDS"),
            &paths.backups_dir,
            "projects_SDS",
            None,
            &sds_manifest,
        )
        .unwrap();

        for (uname, def, prefix) in [
            ("glob-on", &glob_on, "g"),
            ("glob-off", &glob_off, "o"),
            ("dbx", &dbx, "q"),
            ("spare", &spare, "u"),
        ] {
            state
                .store
                .upsert_catalog(&CatalogEntry {
                    fingerprint: def.catalog_fingerprint(None),
                    upstream: uname.into(),
                    project: String::new(),
                    fetched_at: 1000,
                    server_info: None,
                    instructions: None,
                    tools: mk_tools(prefix, 10),
                })
                .unwrap();
        }
        state.reload_from_disk().await.unwrap();
        record_valid_call(&state, "SDS", "dbx", "q01", 2);

        let app = admin_api_routes().with_state(state.clone());

        // Global preview excludes stale non-global pins while keeping temporarily disabled global pin
        let (st, global_preview) = req_json(&app, Method::GET, "/preview/global", None).await;
        assert_eq!(st, StatusCode::OK);
        assert_eq!(
            global_preview["pinnedTools"],
            json!(["glob-off__o01", "glob-on__g01"])
        );

        // Project SDS preview and upstream details are never polluted by stale global `dbx__q01`
        let (st, sds_preview) = req_json(&app, Method::GET, "/projects/SDS/preview", None).await;
        assert_eq!(st, StatusCode::OK);
        let dbx_q01 = sds_preview["tools"]
            .as_array()
            .unwrap()
            .iter()
            .find(|t| t["upstream"] == "dbx" && t["originalName"] == "q01")
            .unwrap();
        assert_eq!(dbx_q01["globalPinned"], false);
        assert_eq!(dbx_q01["pinned"], false);
        let unpolluted_dbx_tokens = sds_preview["serviceTokens"]["dbx"].as_u64().unwrap();

        let (st, upstreams_list) = req_json(&app, Method::GET, "/upstreams", None).await;
        assert_eq!(st, StatusCode::OK);
        let dbx_summary = upstreams_list["items"]
            .as_array()
            .unwrap()
            .iter()
            .find(|u| u["name"] == "dbx")
            .unwrap();
        assert_eq!(
            dbx_summary["estimatedTokens"],
            json!(unpolluted_dbx_tokens),
            "UpstreamSummary for project-only dbx must not be polluted by global pinnedTools"
        );

        let (st, dbx_detail) = req_json(&app, Method::GET, "/upstreams/global/dbx", None).await;
        assert_eq!(st, StatusCode::OK);
        let q01_detail = dbx_detail["tools"]
            .as_array()
            .unwrap()
            .iter()
            .find(|t| t["originalName"] == "q01")
            .unwrap();
        assert_eq!(q01_detail["pinned"], false);

        // SDS recommendations must still offer dbx__q01 rather than treating it as baseline-pinned
        let (st, sds_rec) = req_json(
            &app,
            Method::GET,
            "/pinned-tools/recommendations?project=SDS",
            None,
        )
        .await;
        assert_eq!(st, StatusCode::OK);
        let sds_cands = sds_rec["candidates"].as_array().unwrap();
        assert_eq!(sds_cands.len(), 1);
        assert_eq!(sds_cands[0]["toolId"], "dbx__q01");
        assert_eq!(sds_cands[0]["recommended"], true);

        // PUT /pinned-tools (global) filters out project-only/unassigned upstreams and keeps disabled global
        let (st, put_global) = req_json(
            &app,
            Method::PUT,
            "/pinned-tools",
            Some(json!({
                "pinnedTools": ["dbx__q01", "glob-off__o01", "glob-on__g02", "spare__u01"]
            })),
        )
        .await;
        assert_eq!(st, StatusCode::OK);
        assert_eq!(
            put_global["pinnedTools"],
            json!(["glob-off__o01", "glob-on__g02"])
        );
        assert_eq!(
            state.current_snapshot().config.data.pinned_tools,
            vec!["glob-off__o01".to_string(), "glob-on__g02".to_string()]
        );

        // Project-scoped PUT still pins dbx__q01 for SDS without marking it globalPinned
        let (st, put_sds) = req_json(
            &app,
            Method::PUT,
            "/pinned-tools",
            Some(json!({ "project": "SDS", "pinnedTools": ["dbx__q01"] })),
        )
        .await;
        assert_eq!(st, StatusCode::OK);
        assert_eq!(put_sds["pinnedTools"], json!(["dbx__q01"]));

        let (st, sds_preview_after) =
            req_json(&app, Method::GET, "/projects/SDS/preview", None).await;
        assert_eq!(st, StatusCode::OK);
        let dbx_q01_after = sds_preview_after["tools"]
            .as_array()
            .unwrap()
            .iter()
            .find(|t| t["upstream"] == "dbx" && t["originalName"] == "q01")
            .unwrap();
        assert_eq!(dbx_q01_after["globalPinned"], false);
        assert_eq!(dbx_q01_after["pinned"], true);
    }

    #[tokio::test]
    async fn project_pin_hygiene_filters_cross_project_and_unbound_services() {
        let dir = tempfile::tempdir().unwrap();
        let sds_root = dir.path().join("SDS");
        let other_root = dir.path().join("OTHER");
        std::fs::create_dir_all(&sds_root).unwrap();
        std::fs::create_dir_all(&other_root).unwrap();
        let paths = DataPaths::from_root(dir.path().to_path_buf());
        let state = GatewayState::initialize_with_executable(paths.clone(), None).unwrap();

        let mut cfg = AppConfig::generate_default();
        cfg.on_demand_tool_discovery = true;
        cfg.on_demand_tool_threshold = 8;
        save_versioned_json(&paths.config_file, &paths.backups_dir, "config", None, &cfg).unwrap();

        let glob_svc = UpstreamDef::test_http("http://127.0.0.1:19421/mcp");
        let mut dbx = UpstreamDef::test_http("http://127.0.0.1:19422/mcp");
        dbx.project_scope = ProjectScope::selected(["SDS"]);
        let mut dbx_off = UpstreamDef::test_http("http://127.0.0.1:19423/mcp");
        dbx_off.project_scope = ProjectScope::selected(["SDS"]);
        dbx_off.enabled = false;
        let mut other_svc = UpstreamDef::test_http("http://127.0.0.1:19424/mcp");
        other_svc.project_scope = ProjectScope::selected(["OTHER"]);

        let mut global = GlobalManifest::default();
        global.upstreams.insert("glob-svc".into(), glob_svc.clone());
        global.upstreams.insert("dbx".into(), dbx.clone());
        global.upstreams.insert("dbx-off".into(), dbx_off.clone());
        global
            .upstreams
            .insert("other-svc".into(), other_svc.clone());
        save_versioned_json(
            &paths.global_file,
            &paths.backups_dir,
            "global",
            None,
            &global,
        )
        .unwrap();

        for (pid, root) in [("SDS", &sds_root), ("OTHER", &other_root)] {
            let manifest = ProjectManifest {
                name: pid.into(),
                root: root.to_string_lossy().into_owned(),
                ..Default::default()
            };
            save_versioned_json(
                &paths.project_file(pid),
                &paths.backups_dir,
                &format!("projects_{pid}"),
                None,
                &manifest,
            )
            .unwrap();
        }
        for (uname, def, prefix) in [
            ("glob-svc", &glob_svc, "g"),
            ("dbx", &dbx, "q"),
            ("other-svc", &other_svc, "o"),
        ] {
            state
                .store
                .upsert_catalog(&CatalogEntry {
                    fingerprint: def.catalog_fingerprint(None),
                    upstream: uname.into(),
                    project: String::new(),
                    fetched_at: 1000,
                    server_info: None,
                    instructions: None,
                    tools: mk_tools(prefix, 10),
                })
                .unwrap();
        }
        state.reload_from_disk().await.unwrap();

        let app = admin_api_routes().with_state(state.clone());

        // PUT /pinned-tools filters out global, cross-project, and nonexistent upstreams while preserving disabled bound service
        let (st, put_res) = req_json(
            &app,
            Method::PUT,
            "/pinned-tools",
            Some(json!({
                "project": "SDS",
                "pinnedTools": [
                    "dbx__q01",
                    "dbx-off__d01",
                    "other-svc__o01",
                    "glob-svc__g01",
                    "ghost__x01"
                ]
            })),
        )
        .await;
        assert_eq!(st, StatusCode::OK);
        assert_eq!(put_res["pinnedTools"], json!(["dbx-off__d01", "dbx__q01"]));

        // PUT /projects/SDS applies the exact same project-scope hygiene
        let rev = state.current_snapshot().projects["SDS"].revision.clone();
        let (st, _) = req_json(
            &app,
            Method::PUT,
            "/projects/SDS",
            Some(json!({
                "revision": rev,
                "name": "SDS",
                "root": sds_root.to_string_lossy(),
                "pinnedTools": ["dbx__q01", "dbx-off__d01", "other-svc__o01", "glob-svc__g01"]
            })),
        )
        .await;
        assert_eq!(st, StatusCode::OK);
        assert_eq!(
            state.current_snapshot().projects["SDS"].data.pinned_tools,
            vec!["dbx-off__d01".to_string(), "dbx__q01".to_string()]
        );

        // Unbind `dbx` from SDS and reload; recommendations and preview must hide stale `dbx__q01`
        global.upstreams.get_mut("dbx").unwrap().project_scope = ProjectScope::selected(["OTHER"]);
        save_versioned_json(
            &paths.global_file,
            &paths.backups_dir,
            "global",
            None,
            &global,
        )
        .unwrap();
        state.reload_from_disk().await.unwrap();

        let (st, rec) = req_json(
            &app,
            Method::GET,
            "/pinned-tools/recommendations?project=SDS",
            None,
        )
        .await;
        assert_eq!(st, StatusCode::OK);
        assert_eq!(rec["currentPinnedTools"], json!(["dbx-off__d01"]));

        let (st, preview) = req_json(&app, Method::GET, "/projects/SDS/preview", None).await;
        assert_eq!(st, StatusCode::OK);
        assert_eq!(preview["pinnedTools"], json!(["dbx-off__d01"]));
    }
}
