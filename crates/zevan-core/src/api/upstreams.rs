//! 上游服务、连通测试与实例接口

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
use serde::{Deserialize, Serialize};
use serde_json::json;

use crate::{
    config::{
        ConfigSnapshot, GlobalManifest, ProjectManifest, ShareScope, UpstreamDef,
        catalog_scope_key, normalize_optional_text, save_versioned_json, validate_project_id,
    },
    error::{ZevanError, ZevanResult},
    naming::{ToolAnnotationsView, format_exposed_tool_name, is_tool_allowed, is_visible_to_agent},
    state::GatewayState,
    store::{CallFilter, UsageGroupRow},
    upstream::{
        CallUpstreamParams, InstanceInfoDto, ProbeExecution, ProbeOptions, TestConnectionResult,
        UpstreamCallOutcome, build_instance_key, read_upstream_log_tail, resolve_upstream_status,
    },
};

use super::{RevisionQuery, resolve_upstream_call_scope};

/// 收集定义了同名项目专属上游以覆盖全局上游的项目列表
fn shadowed_projects_for_global_upstream(snap: &ConfigSnapshot, upstream: &str) -> Vec<String> {
    snap.projects
        .iter()
        .filter(|(_, pdoc)| pdoc.data.upstreams.contains_key(upstream))
        .map(|(pid, _)| pid.clone())
        .collect()
}

const ADMIN_TOOL_CALL_TIMEOUT: Duration = Duration::from_secs(30);

/// 已解析作用域上游信息
struct ScopedUpstream {
    // 上游定义
    def: UpstreamDef,
    // 清单修订号
    revision: String,
    // 所属项目ID
    project_id: Option<String>,
    // 项目根目录
    project_root: Option<String>,
}

/// 按作用域加载上游定义与上下文
fn load_scoped_upstream(
    snap: &ConfigSnapshot,
    scope: &str,
    name: &str,
) -> ZevanResult<ScopedUpstream> {
    if scope == "global" {
        let def = snap
            .global
            .data
            .upstreams
            .get(name)
            .ok_or_else(|| ZevanError::NotFound(format!("全局上游 `{name}` 不存在")))?;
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
        .ok_or_else(|| ZevanError::NotFound(format!("项目 `{scope}` 不存在")))?;
    let def = pdoc
        .data
        .upstreams
        .get(name)
        .ok_or_else(|| ZevanError::NotFound(format!("项目 `{scope}` 中不存在上游 `{name}`")))?;
    Ok(ScopedUpstream {
        def: def.clone(),
        revision: pdoc.revision.clone(),
        project_id: Some(scope.to_string()),
        project_root: Some(pdoc.data.root.clone()),
    })
}

/// 查询全部上游摘要列表
pub(super) async fn list_upstreams(
    State(state): State<Arc<GatewayState>>,
) -> ZevanResult<impl IntoResponse> {
    let snap = state.current_snapshot();
    let instances = state.upstream_pool.list_instances();
    let seven_days_ago = Utc::now().timestamp() - 7 * 86_400;
    let usage_rows = state.store.usage_breakdown_since(seven_days_ago)?;

    let mut items = Vec::new();
    for (name, def) in &snap.global.data.upstreams {
        items.push(build_upstream_summary_item(
            &state,
            &snap,
            "global",
            None,
            name,
            def,
            &instances,
            &usage_rows,
        )?);
    }
    for (pid, pdoc) in &snap.projects {
        for (name, def) in &pdoc.data.upstreams {
            items.push(build_upstream_summary_item(
                &state,
                &snap,
                pid,
                Some(&pdoc.data.root),
                name,
                def,
                &instances,
                &usage_rows,
            )?);
        }
    }

    Ok(Json(json!({
        "globalRevision": snap.global.revision,
        "items": items,
    })))
}

#[allow(clippy::too_many_arguments)]
fn build_upstream_summary_item(
    state: &GatewayState,
    snap: &ConfigSnapshot,
    scope: &str,
    project_root: Option<&str>,
    name: &str,
    def: &UpstreamDef,
    instances: &[InstanceInfoDto],
    usage_rows: &[UsageGroupRow],
) -> ZevanResult<serde_json::Value> {
    let catalog_scope = catalog_scope_key(scope);
    let fp = def.catalog_fingerprint(project_root);
    let catalog = state.store.get_catalog(name, catalog_scope, &fp)?;

    let running_count = instances
        .iter()
        .filter(|i| i.defined_in == scope && i.upstream == name)
        .count();
    let liveness = state.upstream_pool.get_liveness(scope, name);
    let status = resolve_upstream_status(
        def.enabled,
        running_count,
        liveness.as_ref(),
        catalog.is_some(),
    );

    let (exposed_count, total_count) = match catalog {
        Some(ref cat) => {
            let total = cat.tools.len();
            let exposed = cat
                .tools
                .iter()
                .filter(|t| is_tool_allowed(&def.tools, t.name.as_ref()))
                .count();
            (exposed, total)
        }
        None => (0, 0),
    };

    let (calls_7d, failed_7d) = usage_rows
        .iter()
        .filter(|r| {
            r.upstream == name
                && resolve_upstream_call_scope(snap, &r.project, &r.upstream) == scope
        })
        .fold((0i64, 0i64), |(acc_t, acc_f), r| {
            (acc_t + r.total, acc_f + r.failed)
        });

    Ok(json!({
        "scope": scope,
        "name": name,
        "title": def.title,
        "description": def.description,
        "icon": def.icon,
        "transport": def.transport,
        "share": def.effective_share(),
        "enabled": def.enabled,
        "status": status,
        "exposedTools": exposed_count,
        "totalTools": total_count,
        "runningInstances": running_count,
        "calls7d": calls_7d,
        "failed7d": failed_7d,
        "agents": def.agents,
        "definition": def.redacted_clone(),
    }))
}

/// 查询单个上游详情
pub(super) async fn get_upstream_detail(
    State(state): State<Arc<GatewayState>>,
    Path((scope, name)): Path<(String, String)>,
) -> ZevanResult<impl IntoResponse> {
    let snap = state.current_snapshot();
    let ScopedUpstream {
        def,
        revision,
        project_root,
        ..
    } = load_scoped_upstream(&snap, &scope, &name)?;

    let catalog_scope = catalog_scope_key(&scope);
    let fp = def.catalog_fingerprint(project_root.as_deref());
    let catalog = state.store.get_catalog(&name, catalog_scope, &fp)?;

    let instances: Vec<_> = state
        .upstream_pool
        .list_instances()
        .into_iter()
        .filter(|i| i.defined_in == scope && i.upstream == name)
        .collect();

    let liveness = state.upstream_pool.get_liveness(&scope, &name);
    let failure = liveness
        .as_ref()
        .and_then(|lv| lv.failure_status().cloned());
    let status = resolve_upstream_status(
        def.enabled,
        instances.len(),
        liveness.as_ref(),
        catalog.is_some(),
    );

    let seven_days_ago = Utc::now().timestamp() - 7 * 86_400;
    let proj_filter = if scope == "global" {
        None
    } else {
        Some(scope.as_str())
    };
    let excluded_projects = if scope == "global" {
        shadowed_projects_for_global_upstream(&snap, &name)
    } else {
        Vec::new()
    };
    let tool_stats = state.store.tool_stats_for_upstream_excluding(
        &name,
        proj_filter,
        &excluded_projects,
        seven_days_ago,
    )?;
    let tool_stat_map: HashMap<String, (i64, i64)> = tool_stats
        .into_iter()
        .map(|r| (r.tool, (r.total, r.failed)))
        .collect();

    let budget = snap.config.data.tool_name_budget;
    let tools_detail: Vec<_> = catalog
        .as_ref()
        .map(|cat| {
            cat.tools
                .iter()
                .map(|t| {
                    let orig = t.name.as_ref();
                    let allowed = is_tool_allowed(&def.tools, orig);
                    let exposed = format_exposed_tool_name(&name, orig, budget);
                    let (calls, failed) = tool_stat_map.get(orig).copied().unwrap_or((0, 0));
                    let mut tool_obj = json!({
                        "originalName": orig,
                        "exposedName": exposed,
                        "description": t.description,
                        "inputSchema": t.schema_as_json_value(),
                        "allowed": allowed,
                        "calls7d": calls,
                        "failed7d": failed,
                    });
                    if let Some(ann) = ToolAnnotationsView::from_tool(t)
                        && let Some(map) = tool_obj.as_object_mut()
                    {
                        map.insert("annotations".into(), json!(ann));
                    }
                    tool_obj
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

    let usage_rows: Vec<_> = state
        .store
        .usage_breakdown_since(seven_days_ago)?
        .into_iter()
        .filter(|r| {
            r.upstream == name
                && resolve_upstream_call_scope(&snap, &r.project, &r.upstream) == scope
        })
        .collect();

    let recent_errors = state.store.query_calls(&CallFilter {
        projects: proj_filter.into_iter().map(String::from).collect(),
        excluded_projects,
        upstreams: vec![name.clone()],
        status: Some("failed".into()),
        limit: Some(20),
        ..Default::default()
    })?;

    Ok(Json(json!({
        "scope": scope,
        "name": name,
        "icon": def.icon,
        "revision": revision,
        "status": status,
        "failure": failure,
        "definition": def,
        "redactedDefinition": def.redacted_clone(),
        "catalogFetchedAt": catalog.as_ref().map(|c| c.fetched_at),
        "instructions": catalog.as_ref().and_then(|c| c.instructions.clone()),
        "instances": instances,
        "tools": tools_detail,
        "whereUsed": {
            "scope": scope,
            "configuredProjects": configured_projects,
            "visibleAgents": visible_agents,
            "actualCalls7d": usage_rows,
        },
        "recentErrors": recent_errors,
    })))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct UpsertUpstreamPayload {
    scope: Option<String>,
    name: Option<String>,
    revision: Option<String>,
    definition: UpstreamDef,
}

/// 创建上游服务定义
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
        .ok_or_else(|| ZevanError::Validation("必须提供上游名称 name".into()))?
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

/// 更新上游服务定义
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

/// 判断两次上游定义是否仅变更了展示图标字段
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
) -> ZevanResult<Json<serde_json::Value>> {
    def.description = normalize_optional_text(def.description.as_deref());
    def.icon = normalize_optional_text(def.icon.as_deref());
    let snap = state.current_snapshot();
    def.normalize_visibility_rules(&snap.config.data);
    let prev_def = (!is_create)
        .then(|| snap.find_upstream(scope, name).map(|(d, _)| d.clone()))
        .flatten();
    let skip_reprobe = prev_def
        .as_ref()
        .is_some_and(|prev| only_icon_changed(prev, &def));

    let new_rev = if scope == "global" {
        def.validate(name, true)?;
        let mut manifest: GlobalManifest = snap.global.data.clone();
        if is_create && manifest.upstreams.contains_key(name) {
            return Err(ZevanError::Validation(format!("全局上游 `{name}` 已存在")));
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
            .ok_or_else(|| ZevanError::NotFound(format!("项目 `{scope}` 不存在")))?;
        let mut manifest: ProjectManifest = pdoc.data.clone();
        if is_create && manifest.upstreams.contains_key(name) {
            return Err(ZevanError::Validation(format!(
                "项目 `{scope}` 中已存在上游 `{name}`"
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
    let auto_probing = if skip_reprobe {
        false
    } else {
        state.reset_offline_recheck_backoff(scope, name);
        state.spawn_upstream_auto_probe(scope.to_string(), name.to_string())
    };
    Ok(Json(json!({
        "ok": true,
        "revision": new_rev,
        "autoProbing": auto_probing,
    })))
}

/// 删除上游服务定义
pub(super) async fn delete_upstream(
    State(state): State<Arc<GatewayState>>,
    Path((scope, name)): Path<(String, String)>,
    Query(q): Query<RevisionQuery>,
) -> ZevanResult<impl IntoResponse> {
    let snap = state.current_snapshot();
    let new_rev = if scope == "global" {
        let mut manifest = snap.global.data.clone();
        if manifest.upstreams.shift_remove(&name).is_none() {
            return Err(ZevanError::NotFound(format!("全局上游 `{name}` 不存在")));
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
            .ok_or_else(|| ZevanError::NotFound(format!("项目 `{scope}` 不存在")))?;
        let mut manifest = pdoc.data.clone();
        if manifest.upstreams.shift_remove(&name).is_none() {
            return Err(ZevanError::NotFound(format!(
                "项目 `{scope}` 中不存在上游 `{name}`"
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

    state.reload_from_disk().await?;
    state.cancel_upstream_probes(&scope, &name);
    Ok(Json(json!({ "ok": true, "revision": new_rev })))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct TestUpstreamPayload {
    scope: String,
    name: String,
    definition: Option<UpstreamDef>,
    project_root: Option<String>,
}

/// 测试上游服务连通性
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
            error: Some("测试已取消".into()),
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
#[serde(rename_all = "camelCase")]
pub(super) struct RecheckOfflineParams {
    #[serde(default)]
    scope: Option<String>,
    #[serde(default)]
    active_only: bool,
}

/// 手动重检离线远程服务
pub(super) async fn recheck_offline_upstreams(
    State(state): State<Arc<GatewayState>>,
    Query(query): Query<RecheckOfflineParams>,
    body: axum::body::Bytes,
) -> ZevanResult<impl IntoResponse> {
    let body_params: RecheckOfflineParams = if body.iter().all(|b| b.is_ascii_whitespace()) {
        RecheckOfflineParams::default()
    } else {
        serde_json::from_slice(&body)
            .map_err(|e| ZevanError::Validation(format!("请求体 JSON 格式非法: {e}")))?
    };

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

#[derive(Deserialize)]
pub(super) struct LogTailQuery {
    lines: Option<usize>,
}

/// 读取上游错误日志尾部
pub(super) async fn get_upstream_logs(
    State(state): State<Arc<GatewayState>>,
    Path((scope, name)): Path<(String, String)>,
    Query(q): Query<LogTailQuery>,
) -> ZevanResult<impl IntoResponse> {
    let snap = state.current_snapshot();
    load_scoped_upstream(&snap, &scope, &name)?;
    let max_lines = q.lines.unwrap_or(200).clamp(10, 1000);
    let lines = read_upstream_log_tail(&state.paths, &name, max_lines);
    Ok(Json(json!({ "name": name, "lines": lines })))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CallUpstreamToolAdminPayload {
    tool_name: String,
    #[serde(default)]
    arguments: Option<serde_json::Value>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct PlaygroundToolCallResponse {
    ok: bool,
    is_error: bool,
    duration_ms: i64,
    content: Vec<rmcp::model::ContentBlock>,
    #[serde(skip_serializing_if = "Option::is_none")]
    structured_content: Option<serde_json::Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<String>,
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
    "工具返回错误（isError: true）".to_string()
}

/// 管理端单工具试运行接口
pub(super) async fn call_upstream_tool_admin(
    State(state): State<Arc<GatewayState>>,
    Path((scope, name)): Path<(String, String)>,
    body: axum::body::Bytes,
) -> ZevanResult<impl IntoResponse> {
    if body.iter().all(|b| b.is_ascii_whitespace()) {
        return Err(ZevanError::Validation(
            "请求体不能为空，需包含 toolName 字段".into(),
        ));
    }
    let payload: CallUpstreamToolAdminPayload = serde_json::from_slice(&body)
        .map_err(|e| ZevanError::Validation(format!("请求体 JSON 格式非法: {e}")))?;

    let tool_name = payload.tool_name.trim();
    if tool_name.is_empty() {
        return Err(ZevanError::Validation(
            "工具名称 `toolName` 不能为空".into(),
        ));
    }

    let args_obj = match payload.arguments {
        None | Some(serde_json::Value::Null) => serde_json::Map::new(),
        Some(serde_json::Value::Object(map)) => map,
        Some(_) => {
            return Err(ZevanError::Validation(
                "入参 `arguments` 必须为 JSON 对象（例如 `{}`）".into(),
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
            "上游服务 `{name}` 当前已停用，请先启用该服务后再试运行工具"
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
            PlaygroundToolCallResponse {
                ok: !is_err,
                is_error: is_err,
                duration_ms,
                content: res.content,
                structured_content: res.structured_content,
                error: err_msg,
            }
        }
        Ok(UpstreamCallOutcome::Failed(err_msg)) => PlaygroundToolCallResponse {
            ok: false,
            is_error: false,
            duration_ms,
            content: vec![],
            structured_content: None,
            error: Some(err_msg),
        },
        Ok(UpstreamCallOutcome::Cancelled) => PlaygroundToolCallResponse {
            ok: false,
            is_error: false,
            duration_ms,
            content: vec![],
            structured_content: None,
            error: Some("试运行已取消".into()),
        },
        Err(_) => PlaygroundToolCallResponse {
            ok: false,
            is_error: false,
            duration_ms,
            content: vec![],
            structured_content: None,
            error: Some(format!(
                "工具试运行超时（>{}s）",
                ADMIN_TOOL_CALL_TIMEOUT.as_secs()
            )),
        },
    };

    if upstream_responded {
        state.reset_offline_recheck_backoff(&scope, &name);
    }
    let fp = def.catalog_fingerprint(project_root.as_deref());
    state.emit_upstream_status_changed(&scope, &name, def.enabled, &fp);

    Ok(Json(response))
}

/// 查询运行中的上游实例
pub(super) async fn list_instances(State(state): State<Arc<GatewayState>>) -> impl IntoResponse {
    Json(json!({ "items": state.upstream_pool.list_instances() }))
}

#[derive(Deserialize)]
pub(super) struct StopInstancePayload {
    key: String,
}

/// 停止指定运行实例
pub(super) async fn stop_instance(
    State(state): State<Arc<GatewayState>>,
    Json(payload): Json<StopInstancePayload>,
) -> ZevanResult<impl IntoResponse> {
    state.upstream_pool.stop_by_display_key(&payload.key)?;
    Ok(Json(json!({ "ok": true })))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::{AgentVisibilityRules, DataPaths, TransportKind};
    use indexmap::IndexMap;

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
            "disabled"
        );
        assert_eq!(
            resolve_upstream_status(true, 1, Some(&failed), true),
            "running"
        );
        assert_eq!(
            resolve_upstream_status(true, 0, Some(&failed), true),
            "failed"
        );
        assert_eq!(
            resolve_upstream_status(true, 0, Some(&exited), true),
            "exited"
        );
        assert_eq!(resolve_upstream_status(true, 0, None, true), "standby");
        assert_eq!(
            resolve_upstream_status(true, 0, Some(&verified), true),
            "ready"
        );
        assert_eq!(resolve_upstream_status(true, 0, None, false), "unprobed");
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
            "工具返回错误（isError: true）"
        );

        let payload: CallUpstreamToolAdminPayload = serde_json::from_value(json!({
            "toolName": "search",
        }))
        .unwrap();
        assert_eq!(payload.tool_name, "search");
        assert!(payload.arguments.is_none());

        let resp_json = serde_json::to_value(PlaygroundToolCallResponse {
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
        use crate::{desktop::format_tray_status_summary, store::CatalogEntry};

        let dir = tempfile::tempdir().unwrap();
        let paths = DataPaths::from_root(dir.path().to_path_buf());
        let state = GatewayState::initialize(paths.clone()).unwrap();

        let initial = state.upstream_readiness_summary();
        assert_eq!(initial.ready, 0);
        assert_eq!(initial.total, 0);
        assert_eq!(
            format_tray_status_summary(18765, Some(initial)),
            "网关运行中 · 端口 18765"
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
            },
        )
        .unwrap();
        state.reload_from_disk().await.unwrap();

        let summary = state.upstream_readiness_summary();
        assert_eq!(summary.ready, 1);
        assert_eq!(summary.total, 2);
        assert_eq!(
            format_tray_status_summary(18765, Some(summary)),
            "服务就绪：1/2 · 端口 18765"
        );

        // 未登记或含路径穿越的上游名禁止读取日志
        std::fs::write(paths.logs_dir.join("zevan.log"), "secret-log-line\n").unwrap();
        let err = get_upstream_logs(
            State(state.clone()),
            Path(("global".into(), "zevan".into())),
            Query(LogTailQuery { lines: Some(50) }),
        )
        .await;
        assert!(err.is_err());
    }

    /// 校验上游可见性互斥与摘要返回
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

        // 保存时裁剪、别名归一化并去重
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

        // 清空白名单后恢复全部客户端可见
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

    /// 校验上游图标与工具注解在管理面接口与预览中的透出及单改图标跳过重探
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

        // 校验列表、详情与总览均透出 icon 且工具详情透出 camelCase annotations
        let (_, list_json) = send(Method::GET, "/upstreams", None).await;
        assert_eq!(list_json["items"][0]["icon"], "database");

        let (_, detail_json) = send(Method::GET, "/upstreams/global/icon-svc", None).await;
        assert_eq!(detail_json["icon"], "database");
        assert_eq!(detail_json["definition"]["icon"], "database");
        let tools = detail_json["tools"].as_array().unwrap();
        assert_eq!(
            tools[0]["annotations"],
            json!({
                "readOnlyHint": true,
                "destructiveHint": false,
                "idempotentHint": true
            })
        );
        assert!(tools[1].get("annotations").is_none());

        let (_, ov_json) = send(Method::GET, "/overview", None).await;
        assert_eq!(ov_json["servers"][0]["icon"], "database");

        // 仅修改 icon 时不触发自动重探且原目录缓存继续命中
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

    /// 校验同名全局与项目上游统计与错误隔离，以及测试接口非法作用域拦截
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

        // global 与 beta 应归属 global/memory；alpha 专属调用必须严格隔离到 alpha/memory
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

        // 列表 7 日统计分离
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

        // 详情工具统计、实际调用归属与近期错误分离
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

        // 内联草稿非法 scope 必须返回 400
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

    /// 校验 test_upstream 归并大小写项目 ID、归一化 projectRoot 且草稿不写盘目录缓存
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

        // 未保存草稿（不同 headers/root）不应写盘目录缓存或记录验活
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

        // 大小写不同 scope + 反斜杠 projectRoot 归一化后与已保存指纹一致，写入目录与验活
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
}
