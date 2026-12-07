//! 工具覆写配置、实时 Token 预览与孤立记录清理接口

use std::sync::Arc;

use axum::{
    Json,
    extract::{Path, Query, State},
    response::IntoResponse,
};
use chrono::Utc;
use serde::Deserialize;

use crate::{
    config::{
        AppConfig, OverrideScopeType, ToolOverrideRecord, canonical_service_id, catalog_scope_key,
        matches_service_id,
    },
    error::{ZevanError, ZevanResult},
    naming::format_exposed_tool_name,
    state::{GatewayEvent, GatewayState},
    store::CachedCatalog,
    tool_overrides::{
        ResolvedToolOverride, delete_tool_override_records, estimate_text_tokens,
        is_override_orphaned, remove_orphaned_overrides, resolve_tool_override_with_schema_tokens,
        upsert_tool_override_record, validate_tool_override_conflicts,
    },
};

use super::{
    dto::{
        PreviewToolOverrideResponse, RemovedOverridesResponse, ServiceOverrideItem,
        ServiceOverridesListResponse, ToolOverrideContextView, ToolOverrideScopesView,
        ToolOverrideUpstreamView, ToolOverridesDetailResponse, UpsertToolOverrideResponse,
    },
    save_and_reload_config,
};

/// 单工具覆写查询上下文参数
#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct ToolOverrideContextQuery {
    // 客户端标识
    client_id: Option<String>,
}

/// 单工具覆写实时预览与保存共享载荷
#[derive(Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub(super) struct PreviewToolOverridePayload {
    // 覆写作用域类型
    scope_type: OverrideScopeType,
    // 作用域目标标识
    #[cfg_attr(test, ts(optional = nullable))]
    scope_id: Option<String>,
    // 覆写后缀别名
    #[cfg_attr(test, ts(optional = nullable))]
    alias_suffix: Option<String>,
    // 覆写描述文本
    #[cfg_attr(test, ts(optional = nullable))]
    description: Option<String>,
    // 预览所用客户端标识
    #[cfg_attr(test, ts(optional = nullable))]
    preview_client_id: Option<String>,
}

/// 单工具覆写保存请求体
#[derive(Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub(super) struct UpsertToolOverridePayload {
    // 期望配置修订号
    #[cfg_attr(test, ts(optional = nullable))]
    revision: Option<String>,
    // 覆写核心输入字段
    #[serde(flatten)]
    input: PreviewToolOverridePayload,
}

/// 单工具覆写删除查询参数
#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct DeleteToolOverrideQuery {
    // 期望配置修订号
    revision: Option<String>,
    // 覆写作用域类型
    scope_type: Option<OverrideScopeType>,
    // 作用域目标标识
    scope_id: Option<String>,
}

/// 校验服务存在并读取预计算目录缓存
async fn load_upstream_catalog(
    state: &GatewayState,
    scope: &str,
    name: &str,
) -> ZevanResult<(
    Arc<crate::config::ConfigSnapshot>,
    Option<Arc<CachedCatalog>>,
)> {
    let snap = state.current_snapshot();
    let Some((def, project_root)) = snap.find_upstream(scope, name) else {
        return Err(ZevanError::NotFound(format!(
            "作用域 `{scope}` 中不存在上游服务 `{name}`"
        )));
    };
    let catalog_scope = catalog_scope_key(scope).to_string();
    let fp = def.catalog_fingerprint(project_root);
    let upstream_name = name.to_string();
    let catalog = super::run_store_read(&state.store, move |store| {
        store.get_catalog_cached(&upstream_name, &catalog_scope, &fp)
    })
    .await?;
    Ok((snap, catalog))
}

/// 组装配置上下文并校验单服务的候选覆写命名冲突
fn validate_service_override_conflicts(
    cfg: &AppConfig,
    scope: &str,
    name: &str,
    catalog: Option<&CachedCatalog>,
    candidate_overrides: &[ToolOverrideRecord],
) -> ZevanResult<()> {
    let catalog_tools = catalog.map(|c| c.entry.tools.as_slice()).unwrap_or(&[]);
    validate_tool_override_conflicts(
        candidate_overrides,
        scope,
        name,
        catalog_tools,
        cfg.tool_name_budget,
    )
}

/// 构造预览校验失败的统一响应载荷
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

/// 解析默认预览客户端标识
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

/// 解析工具在指定覆写列表与上下文中的合并预览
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

/// 查询单个工具的覆写配置与生效继承预览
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

/// 保存单条工具作用域覆写配置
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
        &cfg,
        &scope,
        &name,
        catalog.as_deref(),
        &cfg.tool_overrides,
    )?;

    let new_rev = save_and_reload_config(&state, payload.revision.as_deref(), &cfg).await?;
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

/// 删除单条或全部指定工具的覆写配置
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
            &cfg,
            &scope,
            &name,
            catalog.as_deref(),
            &cfg.tool_overrides,
        )?;
        let rev = save_and_reload_config(&state, q.revision.as_deref(), &cfg).await?;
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

/// 保存前实时预估工具覆写的 Token 变化与命名冲突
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

    let conflict_err = validate_service_override_conflicts(
        &snap.config.data,
        &scope,
        &name,
        catalog.as_deref(),
        &candidate,
    )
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

/// 列出指定服务下的全部工具覆写与孤立标记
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

/// 一键清理指定服务下所有失效孤立的工具覆写记录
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
        let rev = save_and_reload_config(&state, q.revision.as_deref(), &cfg).await?;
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
