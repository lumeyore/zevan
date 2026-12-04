//! 会话、调用日志与拦截记录接口

use std::sync::Arc;

use axum::{
    Json,
    extract::{Path, RawQuery, State},
    response::IntoResponse,
};
use serde::Deserialize;
use serde_json::json;

use crate::{
    config::AppConfig,
    error::{ZevanError, ZevanResult},
    state::GatewayState,
    store::{CallFilter, MAX_CALL_FILTER_BIND_PARAMS},
};

use super::resolve_client_kind_for_agent;

/// 判断 HTTP 项目查询参数是否指代全局作用域
fn is_global_project_query_token(val: &str) -> bool {
    val.eq_ignore_ascii_case("__global__") || val.eq_ignore_ascii_case("global") || val == "全局"
}

/// 展开客户端筛选条件至落库可能的规范 ID、别名与入口令牌名
fn expand_client_filter_terms(cfg: &AppConfig, raw_terms: &[String]) -> Vec<String> {
    let mut expanded = Vec::new();
    let mut push_unique = |val: &str| {
        let trimmed = val.trim();
        if !trimmed.is_empty() {
            let lower = trimmed.to_lowercase();
            if !expanded.contains(&lower) {
                expanded.push(lower);
            }
        }
    };

    for raw in raw_terms {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            continue;
        }
        push_unique(trimmed);

        let resolved = cfg.resolve_agent(trimmed);
        if resolved != "unknown" {
            push_unique(&resolved);
            if let Some(mapping) = cfg.agents.get(&resolved) {
                for alias in &mapping.client_names {
                    push_unique(alias);
                }
            }
        }
        for tk in &cfg.entry_tokens {
            let tk_matches = tk.name.trim().eq_ignore_ascii_case(trimmed)
                || (resolved != "unknown"
                    && (tk
                        .client_kind
                        .as_deref()
                        .is_some_and(|k| cfg.resolve_agent(k) == resolved)
                        || tk
                            .agent
                            .as_deref()
                            .is_some_and(|a| cfg.resolve_agent(a) == resolved)));
            if tk_matches {
                push_unique(&tk.name);
                if let Some(ref ag) = tk.agent {
                    push_unique(ag);
                }
            }
        }
    }
    expanded
}

/// 收集去重小写词项并校验累计词项上限
fn push_dedup_term(target: &mut Vec<String>, raw: &str) {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return;
    }
    let lower = trimmed.to_lowercase();
    if !target.contains(&lower) {
        target.push(lower);
    }
}

/// 解析 `GET /calls` 重复键与逗号分隔查询参数
fn parse_calls_query(raw_query: Option<&str>, cfg: &AppConfig) -> ZevanResult<CallFilter> {
    let mut filter = CallFilter::default();
    let mut raw_clients = Vec::new();
    let mut raw_term_count = 0usize;

    let Some(qs) = raw_query.filter(|s| !s.is_empty()) else {
        return Ok(filter);
    };

    for (key, val) in url::form_urlencoded::parse(qs.as_bytes()) {
        let trimmed = val.trim();
        if trimmed.is_empty() {
            continue;
        }
        match key.as_ref() {
            "project" | "projects" => {
                for seg in trimmed.split(',') {
                    let s = seg.trim();
                    if s.is_empty() {
                        continue;
                    }
                    raw_term_count += 1;
                    if raw_term_count > MAX_CALL_FILTER_BIND_PARAMS {
                        return Err(ZevanError::Validation(format!(
                            "筛选条件过多，最多支持 {MAX_CALL_FILTER_BIND_PARAMS} 项"
                        )));
                    }
                    if is_global_project_query_token(s) {
                        filter.include_global = true;
                    } else {
                        push_dedup_term(&mut filter.projects, s);
                    }
                }
            }
            "client" | "clients" | "agent" | "agents" => {
                // 若整值精确匹配已配置的含逗号令牌名，则保持整体不拆词
                let is_exact_token_name = cfg
                    .entry_tokens
                    .iter()
                    .any(|tk| tk.name.trim().eq_ignore_ascii_case(trimmed));
                if is_exact_token_name {
                    raw_term_count += 1;
                    if raw_term_count > MAX_CALL_FILTER_BIND_PARAMS {
                        return Err(ZevanError::Validation(format!(
                            "筛选条件过多，最多支持 {MAX_CALL_FILTER_BIND_PARAMS} 项"
                        )));
                    }
                    raw_clients.push(trimmed.to_string());
                } else {
                    for seg in trimmed.split(',') {
                        let s = seg.trim();
                        if s.is_empty() {
                            continue;
                        }
                        raw_term_count += 1;
                        if raw_term_count > MAX_CALL_FILTER_BIND_PARAMS {
                            return Err(ZevanError::Validation(format!(
                                "筛选条件过多，最多支持 {MAX_CALL_FILTER_BIND_PARAMS} 项"
                            )));
                        }
                        raw_clients.push(s.to_string());
                    }
                }
            }
            "upstream" | "upstreams" => {
                for seg in trimmed.split(',') {
                    let s = seg.trim();
                    if s.is_empty() {
                        continue;
                    }
                    raw_term_count += 1;
                    if raw_term_count > MAX_CALL_FILTER_BIND_PARAMS {
                        return Err(ZevanError::Validation(format!(
                            "筛选条件过多，最多支持 {MAX_CALL_FILTER_BIND_PARAMS} 项"
                        )));
                    }
                    push_dedup_term(&mut filter.upstreams, s);
                }
            }
            "status" => {
                filter.status = Some(trimmed.to_string());
            }
            "since" => {
                let parsed = trimmed.parse::<i64>().map_err(|_| {
                    ZevanError::Validation(format!("非法的起始时间戳 since `{trimmed}`"))
                })?;
                filter.since = Some(parsed);
            }
            "until" => {
                let parsed = trimmed.parse::<i64>().map_err(|_| {
                    ZevanError::Validation(format!("非法的结束时间戳 until `{trimmed}`"))
                })?;
                filter.until = Some(parsed);
            }
            "page" => {
                let parsed = trimmed
                    .parse::<usize>()
                    .map_err(|_| ZevanError::Validation(format!("非法的页码 page `{trimmed}`")))?;
                filter.page = Some(parsed);
            }
            "pageSize" | "page_size" => {
                let parsed = trimmed.parse::<usize>().map_err(|_| {
                    ZevanError::Validation(format!("非法的分页大小 pageSize `{trimmed}`"))
                })?;
                filter.page_size = Some(parsed);
            }
            _ => {}
        }
    }

    if !raw_clients.is_empty() {
        filter.clients = expand_client_filter_terms(cfg, &raw_clients);
    }

    let scalar_binds = usize::from(
        filter
            .status
            .as_deref()
            .is_some_and(|s| !s.is_empty() && !s.eq_ignore_ascii_case("all")),
    ) + usize::from(filter.since.is_some())
        + usize::from(filter.until.is_some());
    let total_binds =
        filter.projects.len() + filter.clients.len() + filter.upstreams.len() + scalar_binds;
    if total_binds > MAX_CALL_FILTER_BIND_PARAMS {
        return Err(ZevanError::Validation(format!(
            "筛选条件展开后过多，单次最多支持 {MAX_CALL_FILTER_BIND_PARAMS} 项"
        )));
    }

    Ok(filter)
}

/// 查询在线与近期会话
pub(super) async fn list_sessions(
    State(state): State<Arc<GatewayState>>,
) -> ZevanResult<impl IntoResponse> {
    let active = state.list_active_sessions();
    let history = state.store.list_recent_sessions(100)?;
    Ok(Json(json!({
        "online": active,
        "recent": history,
    })))
}

/// 分页查询调用审计记录列表
pub(super) async fn list_calls(
    State(state): State<Arc<GatewayState>>,
    RawQuery(raw_query): RawQuery,
) -> ZevanResult<impl IntoResponse> {
    let snap = state.current_snapshot();
    let filter = parse_calls_query(raw_query.as_deref(), &snap.config.data)?;
    let page = state.store.query_calls_page(&filter)?;
    let enriched: Vec<serde_json::Value> = page
        .items
        .into_iter()
        .map(|rec| {
            let client_kind = resolve_client_kind_for_agent(&snap.config.data, &rec.agent);
            json!({
                "id": rec.id,
                "ts": rec.ts,
                "sessionId": rec.session_id,
                "project": rec.project,
                "agent": rec.agent,
                "clientKind": client_kind,
                "upstream": rec.upstream,
                "tool": rec.tool,
                "durationMs": rec.duration_ms,
                "status": rec.status,
                "error": rec.error,
            })
        })
        .collect();
    Ok(Json(json!({
        "items": enriched,
        "total": page.total,
        "page": page.page,
        "pageSize": page.page_size,
        "totalPages": page.total_pages,
    })))
}

/// 查询单条调用记录详情
pub(super) async fn get_call_detail(
    State(state): State<Arc<GatewayState>>,
    Path(id): Path<i64>,
) -> ZevanResult<impl IntoResponse> {
    let Some(rec) = state.store.get_call_by_id(id)? else {
        return Err(ZevanError::NotFound(format!("调用记录 `{id}` 不存在")));
    };
    let snap = state.current_snapshot();
    let client_kind = resolve_client_kind_for_agent(&snap.config.data, &rec.agent);
    Ok(Json(json!({
        "id": rec.id,
        "ts": rec.ts,
        "sessionId": rec.session_id,
        "project": rec.project,
        "agent": rec.agent,
        "clientKind": client_kind,
        "upstream": rec.upstream,
        "tool": rec.tool,
        "durationMs": rec.duration_ms,
        "status": rec.status,
        "error": rec.error,
        "requestJson": rec.request_json,
        "responseJson": rec.response_json,
        "requestBytes": rec.request_bytes,
        "responseBytes": rec.response_bytes,
        "requestTruncated": rec.request_truncated,
        "responseTruncated": rec.response_truncated,
    })))
}

/// 清空全部调用记录
pub(super) async fn clear_calls(
    State(state): State<Arc<GatewayState>>,
) -> ZevanResult<impl IntoResponse> {
    let deleted = state.store.clear_all_calls()?;
    Ok(Json(json!({ "ok": true, "deleted": deleted })))
}

#[derive(Deserialize)]
pub(super) struct ClearRejectedPayload {
    kind: String,
    detail: Option<String>,
}

/// 清除已拦截提示条目
pub(super) async fn clear_rejected_item(
    State(state): State<Arc<GatewayState>>,
    Json(payload): Json<ClearRejectedPayload>,
) -> ZevanResult<impl IntoResponse> {
    state
        .store
        .clear_rejected(&payload.kind, payload.detail.as_deref())?;
    Ok(Json(json!({ "ok": true })))
}

#[cfg(test)]
mod tests {
    use axum::{
        body::{Body, to_bytes},
        http::{Method, Request, StatusCode},
    };
    use serde_json::Value;
    use tower::ServiceExt;

    use crate::{
        api::admin_api_routes,
        config::DataPaths,
        state::GatewayState,
        store::{CallStatus, NewCallRecord},
    };

    async fn send_json(app: &axum::Router, method: Method, uri: &str) -> (StatusCode, Value) {
        let resp = app
            .clone()
            .oneshot(
                Request::builder()
                    .method(method)
                    .uri(uri)
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        let status = resp.status();
        let bytes = to_bytes(resp.into_body(), usize::MAX).await.unwrap();
        let json = serde_json::from_slice(&bytes).unwrap();
        (status, json)
    }

    #[tokio::test]
    async fn list_calls_pagination_and_filter_clamping_work() {
        let dir = tempfile::tempdir().unwrap();
        let paths = DataPaths::from_root(dir.path().to_path_buf());
        let state = GatewayState::initialize_with_executable(paths, None).unwrap();

        // 写入 25 条调用记录，18 条属 alpha，7 条属全局
        for idx in 1..=25_usize {
            let (project, agent, upstream, status) = if idx <= 18 {
                let st = if idx <= 7 {
                    CallStatus::Failed
                } else {
                    CallStatus::Ok
                };
                ("alpha", "Claude Code", "memory", st)
            } else {
                ("", "ZCode", "context7", CallStatus::Ok)
            };
            let tool = format!("tool-{idx:02}");
            state
                .store
                .record_call(&NewCallRecord {
                    session_id: "sess-page",
                    project,
                    agent,
                    upstream,
                    tool: &tool,
                    duration_ms: idx as i64 * 10,
                    error: (status == CallStatus::Failed).then_some("boom"),
                    ..NewCallRecord::for_test(status)
                })
                .unwrap();
        }

        let app = admin_api_routes().with_state(state);

        // 校验默认分页返回第 1 页 20 条
        let (st, p1) = send_json(&app, Method::GET, "/calls").await;
        assert_eq!(st, StatusCode::OK);
        assert_eq!(p1["total"], 25);
        assert_eq!(p1["page"], 1);
        assert_eq!(p1["pageSize"], 20);
        assert_eq!(p1["totalPages"], 2);
        let p1_items = p1["items"].as_array().unwrap();
        assert_eq!(p1_items.len(), 20);
        assert_eq!(p1_items[0]["tool"], "tool-25");
        assert_eq!(p1_items[19]["tool"], "tool-06");

        // 校验第 2 页无重复衔接
        let (st, p2) = send_json(&app, Method::GET, "/calls?page=2&pageSize=20").await;
        assert_eq!(st, StatusCode::OK);
        assert_eq!(p2["total"], 25);
        assert_eq!(p2["page"], 2);
        assert_eq!(p2["pageSize"], 20);
        assert_eq!(p2["totalPages"], 2);
        let p2_items = p2["items"].as_array().unwrap();
        assert_eq!(p2_items.len(), 5);
        assert_eq!(p2_items[0]["tool"], "tool-05");
        assert_eq!(p2_items[4]["tool"], "tool-01");

        // 越界页码自动钳制到末页
        let (st, clamped) = send_json(&app, Method::GET, "/calls?page=99&pageSize=20").await;
        assert_eq!(st, StatusCode::OK);
        assert_eq!(clamped["page"], 2);
        assert_eq!(clamped["totalPages"], 2);
        assert_eq!(clamped["items"].as_array().unwrap().len(), 5);

        // 校验筛选条件与分页联动
        let (st, filtered) = send_json(
            &app,
            Method::GET,
            "/calls?project=alpha&status=failed&page=2&pageSize=3",
        )
        .await;
        assert_eq!(st, StatusCode::OK);
        assert_eq!(filtered["total"], 7);
        assert_eq!(filtered["page"], 2);
        assert_eq!(filtered["pageSize"], 3);
        assert_eq!(filtered["totalPages"], 3);
        let f_items = filtered["items"].as_array().unwrap();
        assert_eq!(f_items.len(), 3);
        assert_eq!(f_items[0]["tool"], "tool-04");
        assert_eq!(f_items[2]["tool"], "tool-02");

        // 非法页码与过大 pageSize 钳制至合法区间 `1..=100`
        let (st, bounded) = send_json(&app, Method::GET, "/calls?page=0&pageSize=500").await;
        assert_eq!(st, StatusCode::OK);
        assert_eq!(bounded["page"], 1);
        assert_eq!(bounded["pageSize"], 100);
        assert_eq!(bounded["totalPages"], 1);
        assert_eq!(bounded["items"].as_array().unwrap().len(), 25);

        // 清空后高页码收敛至第 1 页且总数为 0
        let (st, cleared) = send_json(&app, Method::DELETE, "/calls").await;
        assert_eq!(st, StatusCode::OK);
        assert_eq!(cleared["deleted"], 25);

        let (st, empty) = send_json(&app, Method::GET, "/calls?page=3&pageSize=20").await;
        assert_eq!(st, StatusCode::OK);
        assert_eq!(empty["total"], 0);
        assert_eq!(empty["page"], 1);
        assert_eq!(empty["pageSize"], 20);
        assert_eq!(empty["totalPages"], 0);
        assert!(empty["items"].as_array().unwrap().is_empty());
    }

    /// 校验调用日志接口支持项目、客户端与上游的多选筛选及内置元工具筛选
    #[tokio::test]
    async fn list_calls_supports_multi_value_project_client_and_upstream_filters() {
        let dir = tempfile::tempdir().unwrap();
        let paths = DataPaths::from_root(dir.path().to_path_buf());
        let state = GatewayState::initialize_with_executable(paths, None).unwrap();

        let seed = [
            (
                "",
                "Claude Code",
                "zevan",
                "zevan__use_project",
                CallStatus::Ok,
            ),
            ("", "zcode", "memory", "mem_read", CallStatus::Ok),
            ("alpha", "Claude Code", "sqlkit", "run_sql", CallStatus::Ok),
            ("alpha", "cursor", "memory", "mem_write", CallStatus::Failed),
            (
                "alpha-extra",
                "Claude Code",
                "sqlkit",
                "other_sql",
                CallStatus::Ok,
            ),
            ("beta", "qoder", "design", "get_frame", CallStatus::Ok),
        ];
        for (idx, (project, agent, upstream, tool, status)) in seed.into_iter().enumerate() {
            state
                .store
                .record_call(&NewCallRecord {
                    session_id: "sess-multi",
                    project,
                    agent,
                    upstream,
                    tool,
                    duration_ms: (idx as i64 + 1) * 5,
                    ..NewCallRecord::for_test(status)
                })
                .unwrap();
        }

        let app = admin_api_routes().with_state(state.clone());

        // 同维重复参数 OR：__global__ 与精确项目 alpha（不误伤 alpha-extra）
        let (st, res_proj) =
            send_json(&app, Method::GET, "/calls?project=__global__&project=alpha").await;
        assert_eq!(st, StatusCode::OK);
        assert_eq!(res_proj["total"], 4);
        assert_eq!(res_proj["items"].as_array().unwrap().len(), 4);

        // 逗号分隔别名参数 + 跨维 AND：projects + clients + upstreams（含内置 zevan）
        let (st, res_combo) = send_json(
            &app,
            Method::GET,
            "/calls?projects=__global__,alpha&clients=claude-code,zcode&upstreams=zevan,memory",
        )
        .await;
        assert_eq!(st, StatusCode::OK);
        assert_eq!(res_combo["total"], 2);
        let combo_items = res_combo["items"].as_array().unwrap();
        assert_eq!(combo_items.len(), 2);
        let tools: Vec<&str> = combo_items
            .iter()
            .filter_map(|v| v["tool"].as_str())
            .collect();
        assert!(tools.contains(&"zevan__use_project"));
        assert!(tools.contains(&"mem_read"));

        // 校验精确匹配不把子串当作前缀模糊命中
        let (st, res_exact) = send_json(&app, Method::GET, "/calls?project=alp").await;
        assert_eq!(st, StatusCode::OK);
        assert_eq!(res_exact["total"], 0);
        assert!(res_exact["items"].as_array().unwrap().is_empty());

        state.shutdown_ct.cancel();
    }

    /// 校验非法查询参数、超限多值筛选与含逗号令牌名展开匹配
    #[tokio::test]
    async fn list_calls_validates_query_bounds_and_expands_comma_token_names() {
        let dir = tempfile::tempdir().unwrap();
        let paths = DataPaths::from_root(dir.path().to_path_buf());
        let state = GatewayState::initialize_with_executable(paths.clone(), None).unwrap();

        // 写入含逗号的入口令牌并重载快照
        let snap = state.current_snapshot();
        let mut cfg = snap.config.data.clone();
        cfg.entry_tokens.push(crate::config::EntryToken {
            name: "Team, Inc.".into(),
            token: "zv_ent_comma_tok_test".into(),
            agent: None,
            client_kind: Some("claude-code".into()),
            color: Some("#2ead94".into()),
        });
        crate::config::save_versioned_json(
            &paths.config_file,
            &paths.backups_dir,
            "config",
            Some(&snap.config.revision),
            &cfg,
        )
        .unwrap();
        state.reload_from_disk().await.unwrap();

        state
            .store
            .record_call(&NewCallRecord {
                session_id: "sess-comma",
                project: "alpha",
                agent: "Team, Inc.",
                upstream: "memory",
                tool: "comma_tool",
                duration_ms: 12,
                ..NewCallRecord::for_test(CallStatus::Ok)
            })
            .unwrap();

        let app = admin_api_routes().with_state(state.clone());

        // 按预设类型筛选时自动展开并保留含逗号令牌名
        let (st, by_kind) = send_json(&app, Method::GET, "/calls?client=claude-code").await;
        assert_eq!(st, StatusCode::OK);
        assert_eq!(by_kind["total"], 1);
        assert_eq!(by_kind["items"][0]["agent"], "Team, Inc.");

        // 直接按含逗号令牌名筛选同样命中
        let (st, by_token) = send_json(&app, Method::GET, "/calls?client=Team%2C%20Inc.").await;
        assert_eq!(st, StatusCode::OK);
        assert_eq!(by_token["total"], 1);
        assert_eq!(by_token["items"][0]["tool"], "comma_tool");

        // 非法 since/until/page/pageSize 返回 400
        for bad_uri in [
            "/calls?since=not_num",
            "/calls?until=xyz",
            "/calls?page=abc",
            "/calls?pageSize=-1",
        ] {
            let (st, _) = send_json(&app, Method::GET, bad_uri).await;
            assert_eq!(st, StatusCode::BAD_REQUEST, "must reject {bad_uri}");
        }

        // 超出词项上限返回 400 而非 500
        let many: Vec<String> = (0..=crate::store::MAX_CALL_FILTER_BIND_PARAMS)
            .map(|i| format!("u{i}"))
            .collect();
        let over_uri = format!("/calls?upstreams={}", many.join(","));
        let (st, _) = send_json(&app, Method::GET, &over_uri).await;
        assert_eq!(st, StatusCode::BAD_REQUEST);

        state.shutdown_ct.cancel();
    }
}
