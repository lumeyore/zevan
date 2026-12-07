//! 项目清单与工具视图预览接口

use std::sync::Arc;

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
        ProjectManifest, UpstreamDef, dedup_trimmed_strings, delete_project_file,
        normalize_optional_text, normalize_token_color, rename_and_save_project_json,
        save_versioned_json, validate_project_id, validate_project_manifest,
    },
    error::{ZevanError, ZevanResult},
    naming::{build_view_preview, resolve_effective_upstreams},
    state::GatewayState,
    store::CallFilter,
    tool_overrides::{remove_overrides_for_project, rename_project_in_overrides},
};

use super::{
    RevisionQuery, build_recent_call_summary, deserialize_patch_optional_text, dto,
    find_latest_business_call,
};

/// 规范化项目十六进制色标
fn parse_optional_project_color(raw: Option<&str>) -> ZevanResult<Option<String>> {
    match normalize_optional_text(raw) {
        Some(text) => normalize_token_color(&text).map(Some).ok_or_else(|| {
            ZevanError::Validation(format!("非法的项目色标 `{text}`，仅支持 #RRGGBB"))
        }),
        None => Ok(None),
    }
}

/// 查询项目列表及在线连接数
pub(super) async fn list_projects(
    State(state): State<Arc<GatewayState>>,
) -> ZevanResult<impl IntoResponse> {
    // 当前配置快照
    let snap = state.current_snapshot();
    let base_url = state.effective_mcp_base_url(&snap);
    // 分项目在线连接数
    let online_by_project = state.count_online_connections_by_project();
    // 项目列表数据
    let mut items = Vec::new();

    // 组装项目摘要与在线连接数
    for (pid, pdoc) in &snap.projects {
        let upstream_count = resolve_effective_upstreams(&snap, Some(pid)).len();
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
            project_upstream_count: pdoc.data.upstreams.len(),
            online_sessions: online,
            entry_url: format!("{base_url}?project={pid}"),
        });
    }

    Ok(Json(dto::ProjectsListResponse { items }))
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

/// 创建项目配置清单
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
            "项目 ID `{pid}` 与已有项目 `{conflict_id}` 冲突"
        )));
    }
    let target = state.paths.project_file(&pid);
    if target.exists() {
        return Err(ZevanError::Conflict(format!("项目 `{pid}` 已存在")));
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
        &state.paths.backups_dir,
        &format!("projects_{pid}"),
        None,
        &manifest,
    )?;

    let _ = state
        .store
        .clear_rejected("unregistered_project", Some(&pid));
    state.reload_from_disk().await?;
    Ok(Json(dto::ProjectMutationResponse {
        ok: true,
        id: pid,
        revision: rev,
    }))
}

/// 查询单个项目详情
pub(super) async fn get_project_detail(
    State(state): State<Arc<GatewayState>>,
    Path(id): Path<String>,
) -> ZevanResult<impl IntoResponse> {
    let snap = state.current_snapshot();
    let pdoc = snap
        .projects
        .get(&id)
        .ok_or_else(|| ZevanError::NotFound(format!("项目 `{id}` 不存在")))?;

    let active_sessions = state.list_project_online_sessions(&id);

    let project_id = id.clone();
    let seven_days_ago = Utc::now().timestamp() - 7 * 86_400;
    let (recent_project_calls, usage_rows) = super::run_store_read(&state.store, move |store| {
        let calls = store.query_calls(&CallFilter {
            projects: vec![project_id],
            limit: Some(50),
            ..Default::default()
        })?;
        let usage = store.usage_breakdown_since(seven_days_ago)?;
        Ok((calls, usage))
    })
    .await?;
    let recent_call = find_latest_business_call(&recent_project_calls)
        .map(|rec| build_recent_call_summary(&snap.config.data, rec, Some(id.as_str())));

    let call_stats: Vec<_> = usage_rows.into_iter().filter(|r| r.project == id).collect();

    let redacted_upstreams: IndexMap<String, UpstreamDef> = pdoc
        .data
        .upstreams
        .iter()
        .map(|(k, v)| (k.clone(), v.redacted_clone()))
        .collect();

    let base_url = state.effective_mcp_base_url(&snap);
    Ok(Json(dto::ProjectDetail {
        entry_url: format!("{base_url}?project={id}"),
        id,
        revision: pdoc.revision.clone(),
        root_exists: std::path::Path::new(&pdoc.data.root).is_dir(),
        manifest: dto::ProjectManifestView {
            name: pdoc.data.name.clone(),
            root: pdoc.data.root.clone(),
            description: pdoc.data.description.clone(),
            note: pdoc.data.note.clone(),
            color: pdoc.data.color.clone(),
            disabled_tools: pdoc.data.disabled_tools.clone(),
            upstreams: redacted_upstreams,
        },
        online_sessions: active_sessions,
        recent_call,
        call_stats_7d: call_stats,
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
    #[cfg_attr(test, ts(optional = nullable))]
    upstreams: Option<IndexMap<String, UpstreamDef>>,
}

/// 更新或重命名项目配置
pub(super) async fn update_project(
    State(state): State<Arc<GatewayState>>,
    Path(id): Path<String>,
    Json(payload): Json<UpdateProjectPayload>,
) -> ZevanResult<impl IntoResponse> {
    let snap = state.current_snapshot();
    let existing = snap
        .projects
        .get(&id)
        .ok_or_else(|| ZevanError::NotFound(format!("项目 `{id}` 不存在")))?;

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
                "项目 ID `{target_id}` 与已有项目 `{conflict_id}` 冲突"
            )));
        }
        let case_only = target_id.eq_ignore_ascii_case(&id);
        if !case_only && state.paths.project_file(&target_id).exists() {
            return Err(ZevanError::Conflict(format!(
                "项目 ID `{target_id}` 已存在"
            )));
        }
    }

    let disabled_tools = match payload.disabled_tools {
        Some(list) => dedup_trimmed_strings(&list),
        None => existing.data.disabled_tools.clone(),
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
    let old_upstreams = existing.data.upstreams.clone();
    let upstreams = match payload.upstreams {
        Some(mut map) => {
            for def in map.values_mut() {
                def.description = normalize_optional_text(def.description.as_deref());
                def.icon = normalize_optional_text(def.icon.as_deref());
                def.normalize_visibility_rules(&snap.config.data);
            }
            map
        }
        None => existing.data.upstreams.clone(),
    };

    let manifest = ProjectManifest {
        schema_version: existing.data.schema_version,
        name: payload.name.trim().to_string(),
        root: payload.root.trim().replace('\\', "/"),
        description,
        note,
        color,
        disabled_tools,
        upstreams,
    };
    validate_project_manifest(&target_id, &manifest)?;
    snap.ensure_writable()?;

    let mut config_update_res: ZevanResult<()> = Ok(());
    let rev = if is_renamed {
        let rev = rename_and_save_project_json(
            &state.paths.project_file(&id),
            &state.paths.project_file(&target_id),
            &state.paths.backups_dir,
            &id,
            &target_id,
            payload.revision.as_deref(),
            &manifest,
        )?;
        state.store.rename_project(&id, &target_id)?;
        state.on_project_renamed(&id, &target_id);
        config_update_res = super::update_config_with_retry(&state.paths, |cfg| {
            let before = cfg.tool_overrides.clone();
            rename_project_in_overrides(&mut cfg.tool_overrides, &id, &target_id);
            cfg.tool_overrides != before
        });
        rev
    } else {
        save_versioned_json(
            &state.paths.project_file(&id),
            &state.paths.backups_dir,
            &format!("projects_{id}"),
            payload.revision.as_deref(),
            &manifest,
        )?
    };

    state.reload_from_disk().await?;
    config_update_res?;

    // 取消被移除或停用的服务探测并对新增及变更的启用远程服务触发异步探测
    if !is_renamed {
        for old_name in old_upstreams.keys() {
            if !manifest.upstreams.contains_key(old_name) {
                state.cancel_upstream_probes(&target_id, old_name);
            }
        }
    }
    let new_root = manifest.root.as_str();
    for (uname, new_def) in &manifest.upstreams {
        if !new_def.enabled || !new_def.transport.is_remote() || new_def.is_managed() {
            state.cancel_upstream_probes(&target_id, uname);
            continue;
        }
        let needs_probe = is_renamed
            || match old_upstreams.get(uname) {
                None => true,
                Some(old_def) => {
                    !old_def.enabled
                        || !old_def.transport.is_remote()
                        || old_def.catalog_fingerprint(Some(old_root.as_str()))
                            != new_def.catalog_fingerprint(Some(new_root))
                        || old_def.runtime_fingerprint(Some(old_root.as_str()))
                            != new_def.runtime_fingerprint(Some(new_root))
                }
            };
        if needs_probe {
            state.reset_offline_recheck_backoff(&target_id, uname);
            state.spawn_upstream_auto_probe(target_id.clone(), uname.clone());
        }
    }

    Ok(Json(dto::ProjectMutationResponse {
        ok: true,
        id: target_id,
        revision: rev,
    }))
}

/// 删除项目配置文件
pub(super) async fn delete_project(
    State(state): State<Arc<GatewayState>>,
    Path(id): Path<String>,
    Query(q): Query<RevisionQuery>,
) -> ZevanResult<impl IntoResponse> {
    validate_project_id(&id)?;
    let snap = state.current_snapshot();
    snap.ensure_writable()?;
    delete_project_file(
        &state.paths.project_file(&id),
        &state.paths.backups_dir,
        &id,
        q.revision.as_deref(),
    )?;
    let config_update_res = super::update_config_with_retry(&state.paths, |cfg| {
        remove_overrides_for_project(&mut cfg.tool_overrides, &id) > 0
    });
    state.on_project_deleted(&id);
    state.reload_from_disk().await?;
    config_update_res?;
    Ok(Json(dto::OkResponse { ok: true }))
}

#[derive(Deserialize)]
pub(super) struct PreviewQuery {
    agent: Option<String>,
}

/// 预览项目暴露工具列表
pub(super) async fn preview_project_tools(
    State(state): State<Arc<GatewayState>>,
    Path(id): Path<String>,
    Query(q): Query<PreviewQuery>,
) -> ZevanResult<impl IntoResponse> {
    let snap = state.current_snapshot();
    if !snap.projects.contains_key(&id) {
        return Err(ZevanError::NotFound(format!("项目 `{id}` 不存在")));
    }
    let agent = q.agent.as_deref().unwrap_or("all");
    let preview = build_view_preview(&snap, &state.store, Some(&id), agent);
    Ok(Json(preview))
}

/// 预览全局暴露工具列表
pub(super) async fn preview_global_tools(
    State(state): State<Arc<GatewayState>>,
    Query(q): Query<PreviewQuery>,
) -> ZevanResult<impl IntoResponse> {
    let snap = state.current_snapshot();
    let agent = q.agent.as_deref().unwrap_or("all");
    let preview = build_view_preview(&snap, &state.store, None, agent);
    Ok(Json(preview))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    /// 校验项目更新 `note` 三态：省略保留、空值清空、非空 trim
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

    /// 校验项目 `color` 创建、查询、更新、清空与非法值拦截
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

        // 创建项目并写入自动归一化后的色标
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

        // 校验列表、详情与总览返回归一化色标
        let (st, list_res) = send_req(&app, Method::GET, "/projects", None).await;
        assert_eq!(st, StatusCode::OK);
        assert_eq!(list_res["items"][0]["color"], "#2ead94");

        let (st, detail_res) = send_req(&app, Method::GET, "/projects/demo", None).await;
        assert_eq!(st, StatusCode::OK);
        assert_eq!(detail_res["manifest"]["color"], "#2ead94");

        let (st, ov_res) = send_req(&app, Method::GET, "/overview", None).await;
        assert_eq!(st, StatusCode::OK);
        assert_eq!(ov_res["projects"][0]["color"], "#2ead94");

        // 更新时省略 color 保持原色标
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

        // 更新为新色标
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

        // 旧命名色标与非法色标返回 400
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

        // 显式传 null 清空色标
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

        // 非法项目 ID 删除返回 400 且不删除配置文件
        let (st, _) = send_req(&app, Method::DELETE, "/projects/..%2Fconfig", None).await;
        assert_eq!(st, StatusCode::BAD_REQUEST);
        assert!(dir.path().join("config.json").exists());
    }

    /// 校验空名称回退与预览客户端过滤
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

        // 创建混合大小写空名称项目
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

        // 写入客户端可见性上游与目录缓存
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
                "root": "/srv/mixed-proj",
                "upstreams": ups
            })),
        )
        .await;
        assert_eq!(st, StatusCode::OK);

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
                fingerprint: cursor_only.catalog_fingerprint(Some("/srv/mixed-proj")),
                upstream: "cur-svc".into(),
                project: "MyMixed_Proj-01".into(),
                fetched_at: 1000,
                server_info: None,
                instructions: None,
                tools: vec![mk_tool("cursor_ping", false)],
            })
            .unwrap();
        state
            .store
            .upsert_catalog(&CatalogEntry {
                fingerprint: claude_only.catalog_fingerprint(Some("/srv/mixed-proj")),
                upstream: "cc-svc".into(),
                project: "MyMixed_Proj-01".into(),
                fetched_at: 1000,
                server_info: None,
                instructions: None,
                tools: vec![mk_tool("claude_ping", true)],
            })
            .unwrap();

        // 校验原始大小写回退与项目工具数
        let (_, list_json) = send(Method::GET, "/projects", None).await;
        assert_eq!(list_json["items"][0]["name"], "MyMixed_Proj-01");
        let (_, ov_json) = send(Method::GET, "/overview", None).await;
        assert_eq!(ov_json["projects"][0]["name"], "MyMixed_Proj-01");
        assert_eq!(ov_json["projects"][0]["toolCount"], 2);

        // 校验不限客户端与指定客户端预览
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

        // 校验按命名入口令牌绑定客户端预览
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

    /// 校验修改监听配置未重启前总览、令牌与项目接口统一返回运行期监听地址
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

        // 修改磁盘 listen 为尚未重启的新端口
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

    /// 校验项目更新自动触发新增远程服务探测且删除项目取消在途探测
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

        // 通过 PUT /projects/:id 新增远程服务应自动触发异步探测
        let mut up_map = IndexMap::new();
        up_map.insert(
            "slow-http".to_string(),
            UpstreamDef {
                icon: Some("cloud".into()),
                transport: TransportKind::Http,
                url: Some(format!("http://{srv_addr}/mcp")),
                enabled: true,
                ..Default::default()
            },
        );
        let (st_upd, upd_json) = send(
            Method::PUT,
            "/projects/probe-proj",
            Some(json!({
                "revision": rev,
                "name": "Probe Proj",
                "root": proj_dir.to_string_lossy(),
                "upstreams": up_map
            })),
        )
        .await;
        assert_eq!(st_upd, StatusCode::OK);
        let next_rev = upd_json["revision"].as_str().unwrap().to_string();

        let deadline = Instant::now() + Duration::from_secs(3);
        while hits.load(Ordering::SeqCst) == 0 && Instant::now() < deadline {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        assert!(
            hits.load(Ordering::SeqCst) >= 1,
            "update_project must trigger remote upstream auto-probe"
        );

        let (_, detail) = send(Method::GET, "/projects/probe-proj", None).await;
        assert_eq!(
            detail["manifest"]["upstreams"]["slow-http"]["icon"],
            "cloud"
        );

        // 删除项目时立即取消在途探测且不污染验活与目录缓存
        let (st_del, _) = send(
            Method::DELETE,
            &format!("/projects/probe-proj?revision={next_rev}"),
            None,
        )
        .await;
        assert_eq!(st_del, StatusCode::OK);
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert!(
            state
                .upstream_pool
                .get_liveness("probe-proj", "slow-http")
                .is_none()
        );

        state.shutdown_ct.cancel();
        srv_ct.cancel();
        let _ = srv_handle.await;
    }

    /// 校验项目详情返回最近有效调用并合并纯长流在线会话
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

        // 写入其他项目、本项目有效调用以及应被过滤的内置与拦截记录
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

        // 注册仅建立网关长流的在线连接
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

        // 校验过滤掉 zevan 与 blocked 后命中最近有效调用
        assert_eq!(detail["recentCall"]["serverId"], "jenkins-mcp");
        assert_eq!(detail["recentCall"]["toolName"], "trigger_build");
        assert_eq!(detail["recentCall"]["durationMs"], 135);
        assert_eq!(detail["recentCall"]["ok"], true);
        assert_eq!(detail["recentCall"]["projectId"], "demo-stream");

        // 校验纯长流被合并进 onlineSessions
        let sessions = detail["onlineSessions"].as_array().unwrap();
        assert_eq!(sessions.len(), 1);
        assert_eq!(sessions[0]["id"], "stream-demo-1");
        assert_eq!(sessions[0]["tokenName"], "Codex Main");
        assert_eq!(sessions[0]["clientKind"], "codex");
        assert_eq!(sessions[0]["hasOpenedStream"], true);
    }

    /// 校验项目重命名后已启用远程服务自动重新探测恢复验活状态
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

        // 绑定瞬断端口以快速产生新作用域探活结果
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        drop(listener);

        let remote_def = UpstreamDef {
            transport: TransportKind::Http,
            url: Some(format!("http://127.0.0.1:{port}/mcp")),
            startup_timeout_sec: Some(2),
            enabled: true,
            ..Default::default()
        };
        let mut manifest = ProjectManifest {
            name: "Old Name".into(),
            root: "D:/Work/rename-probe".into(),
            ..Default::default()
        };
        manifest
            .upstreams
            .insert("remote-svc".into(), remote_def.clone());
        let rev = save_versioned_json(
            &paths.project_file("old-proj"),
            &paths.backups_dir,
            "projects_old-proj",
            None,
            &manifest,
        )
        .unwrap();
        state.reload_from_disk().await.unwrap();

        // 先为旧作用域写入一次探测记录，随后重命名会清空旧验活并触发新作用域重探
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

        // 等待异步重探写入新作用域验活结果，确认未停留在无记录 standby 态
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
}
