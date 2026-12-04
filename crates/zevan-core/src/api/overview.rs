//! 网关总览聚合与拓扑视图接口

use std::{
    collections::{HashMap, HashSet},
    sync::Arc,
};

use axum::{Json, extract::State, response::IntoResponse};
use chrono::{Local, TimeZone, Utc};
use indexmap::IndexMap;
use serde::Serialize;
use serde_json::json;

use crate::{
    config::{
        AppConfig, ConfigSnapshot, UpstreamDef, catalog_scope_key, stable_color_for_key,
        token_suffix,
    },
    error::ZevanResult,
    naming::{
        build_session_view, build_view_preview, is_tool_allowed, is_visible_to_agent,
        resolve_effective_upstreams,
    },
    state::{
        ActiveSessionDto, GatewayActivityRecord, GatewayState, GatewayStreamRecord, build_client_id,
    },
    store::{CallFilter, CallRecord, ClientLastSeenRow},
    upstream::resolve_upstream_status,
};

use super::find_entry_token;

/// 归一化非空项目标识
fn non_empty_project(raw: &str) -> Option<&str> {
    (!raw.is_empty()).then_some(raw)
}

/// 按客户端标识聚合最后活跃时间行
fn aggregate_client_last_seen(rows: &[ClientLastSeenRow]) -> HashMap<String, i64> {
    let mut map: HashMap<String, i64> = HashMap::new();
    for row in rows {
        let proj_opt = (!row.project.trim().is_empty()).then_some(row.project.as_str());
        let scoped_cid = build_client_id(&row.agent, proj_opt);
        map.entry(scoped_cid)
            .and_modify(|prev| *prev = (*prev).max(row.last_ts))
            .or_insert(row.last_ts);
        if proj_opt.is_some() {
            let global_cid = build_client_id(&row.agent, None);
            map.entry(global_cid)
                .and_modify(|prev| *prev = (*prev).max(row.last_ts))
                .or_insert(row.last_ts);
        }
    }
    map
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ProjectOverviewItem {
    id: String,
    name: String,
    root: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    description: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    note: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    color: Option<String>,
    upstream_count: usize,
    tool_count: usize,
    tools_by_agent: IndexMap<String, usize>,
    online_sessions: usize,
}

/// 客户端当前关联的作用域条目
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
struct OverviewClientScopeDto {
    // 作用域键
    scope: String,
    // 展示标签
    label: String,
    // 所属项目标识
    project_id: Option<String>,
}

/// 总览客户端聚合记录
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct OverviewClientDto {
    // 客户端唯一ID
    id: String,
    // 客户端展示名
    name: String,
    // 预设客户端类型
    client_kind: Option<String>,
    // 绑定令牌名称
    token_id: Option<String>,
    // 令牌脱敏尾号
    token_suffix: Option<String>,
    // 路由色标值
    color: String,
    // 已关联作用域列表
    scopes: Vec<OverviewClientScopeDto>,
    // 在线状态文本
    status: &'static str,
    // 当前在线标记
    online: bool,
    // 最近活跃时间戳
    last_seen_at: Option<i64>,
    // 最近调用工具名
    last_tool: Option<String>,
    // 最近调用耗时
    last_latency_ms: Option<i64>,
    // 可访问服务作用域键列表
    accessible_server_keys: Vec<String>,
}

/// 令牌解析后的展示元数据
struct ResolvedClientMeta {
    // 客户端展示名
    display_name: String,
    // 关联令牌名
    token_id: Option<String>,
    // 令牌尾号
    token_suffix: Option<String>,
    // 令牌色标
    color: String,
    // 预设客户端类型
    client_kind: Option<String>,
    // 命中的小写令牌名
    matched_token_lower: Option<String>,
    // 命名令牌标记
    is_named_token: bool,
}

/// 解析客户端令牌展示信息
fn resolve_client_meta(
    cfg: &AppConfig,
    agent: &str,
    explicit_token: Option<&str>,
    fallback_token_id: Option<&str>,
    explicit_client_kind: Option<&str>,
) -> ResolvedClientMeta {
    match find_entry_token(cfg, agent, explicit_token) {
        Some((idx, tk)) => {
            let tk_lower = tk.name.trim().to_ascii_lowercase();
            let is_named_token = !tk.name.trim().eq_ignore_ascii_case("default");
            let display_name = if is_named_token {
                tk.name.clone()
            } else {
                agent.to_string()
            };
            ResolvedClientMeta {
                display_name,
                token_id: Some(tk.name.clone()),
                token_suffix: Some(token_suffix(&tk.token)),
                color: tk.effective_color(idx),
                client_kind: explicit_client_kind
                    .map(String::from)
                    .or_else(|| tk.client_kind.clone()),
                matched_token_lower: Some(tk_lower),
                is_named_token,
            }
        }
        None => ResolvedClientMeta {
            display_name: agent.to_string(),
            token_id: fallback_token_id.map(String::from),
            token_suffix: None,
            color: stable_color_for_key(agent),
            client_kind: explicit_client_kind.map(String::from),
            matched_token_lower: None,
            is_named_token: false,
        },
    }
}

/// 计算客户端实际可达服务键列表
fn compute_accessible_servers(
    snap: &ConfigSnapshot,
    client_kind: Option<&str>,
    token_name: Option<&str>,
    client_name: &str,
    project_opt: Option<&str>,
) -> Vec<String> {
    let visibility_agent = snap.config.data.resolve_client_visibility_id(
        client_kind,
        None,
        token_name,
        Some(client_name),
    );
    let mut keys = Vec::new();
    for (uname, (defined_in, def)) in resolve_effective_upstreams(snap, project_opt) {
        if def.enabled && is_visible_to_agent(&def.agents, &visibility_agent) {
            keys.push(format!("{defined_in}/{uname}"));
        }
    }
    keys
}

/// 合并去重字符串集合
fn extend_unique(target: &mut Vec<String>, incoming: Vec<String>) {
    for item in incoming {
        if !target.contains(&item) {
            target.push(item);
        }
    }
}

/// 生成总览客户端实体聚合键
fn build_overview_client_key(meta: &ResolvedClientMeta) -> String {
    if let Some(ref tk_lower) = meta.matched_token_lower
        && meta.is_named_token
    {
        return tk_lower.clone();
    }
    if let Some(ref tk_id) = meta.token_id {
        let trimmed = tk_id.trim();
        if !trimmed.is_empty() && !trimmed.eq_ignore_ascii_case("default") {
            return trimmed.to_ascii_lowercase();
        }
    }
    build_client_id(&meta.display_name, None)
}

/// 构造单个客户端作用域条目
fn build_overview_client_scope(
    snap: &ConfigSnapshot,
    project_opt: Option<&str>,
) -> OverviewClientScopeDto {
    match project_opt {
        Some(pid) => {
            let label = snap
                .projects
                .get(pid)
                .map(|p| p.data.display_name(pid).to_string())
                .unwrap_or_else(|| pid.to_string());
            OverviewClientScopeDto {
                scope: pid.to_string(),
                label,
                project_id: Some(pid.to_string()),
            }
        }
        None => OverviewClientScopeDto {
            scope: "global".to_string(),
            label: "全局".to_string(),
            project_id: None,
        },
    }
}

/// 合并并排序客户端作用域
fn merge_client_scope(scopes: &mut Vec<OverviewClientScopeDto>, incoming: OverviewClientScopeDto) {
    if scopes.iter().any(|s| s.scope == incoming.scope) {
        return;
    }
    scopes.push(incoming);
    scopes.sort_by(|a, b| {
        let a_rank = u8::from(a.project_id.is_some());
        let b_rank = u8::from(b.project_id.is_some());
        a_rank
            .cmp(&b_rank)
            .then_with(|| {
                a.label
                    .to_ascii_lowercase()
                    .cmp(&b.label.to_ascii_lowercase())
            })
            .then_with(|| {
                a.scope
                    .to_ascii_lowercase()
                    .cmp(&b.scope.to_ascii_lowercase())
            })
    });
}

/// 聚合总览项目概览列表
fn collect_overview_projects(
    state: &GatewayState,
    snap: &ConfigSnapshot,
    online_by_project: &HashMap<String, usize>,
) -> Vec<ProjectOverviewItem> {
    let known_agents = snap.config.data.all_known_agent_ids();
    let mut project_items = Vec::new();
    for (pid, pdoc) in &snap.projects {
        // 统计项目专属上游与工具数
        let upstream_count = resolve_effective_upstreams(snap, Some(pid)).len();
        let tool_count = build_view_preview(snap, &state.store, Some(pid), "all").total_tools;
        let mut tools_by_agent = IndexMap::new();
        for agent_name in &known_agents {
            let v = build_session_view(snap, &state.store, Some(pid), agent_name);
            tools_by_agent.insert(agent_name.clone(), v.tools.len());
        }

        // 读取项目在线连接数
        let online_sessions = online_by_project.get(pid).copied().unwrap_or(0);

        project_items.push(ProjectOverviewItem {
            id: pid.clone(),
            name: pdoc.data.display_name(pid).to_string(),
            root: pdoc.data.root.clone(),
            description: pdoc.data.description.clone(),
            note: pdoc.data.note.clone(),
            color: pdoc.data.color.clone(),
            upstream_count,
            tool_count,
            tools_by_agent,
            online_sessions,
        });
    }
    project_items
}

/// 聚合总览客户端列表与在线令牌
fn collect_overview_clients(
    snap: &ConfigSnapshot,
    active_sessions: &[ActiveSessionDto],
    active_gateway_streams: &[GatewayStreamRecord],
    recent_calls: &[CallRecord],
    recent_gateway_activities: &[GatewayActivityRecord],
    latest_call_by_client: &HashMap<String, &CallRecord>,
    historical_last_seen: &HashMap<String, i64>,
) -> (Vec<OverviewClientDto>, HashSet<String>) {
    let fifteen_min_ago = Utc::now().timestamp() - 900;
    let mut clients_by_id: IndexMap<String, OverviewClientDto> = IndexMap::new();
    let mut latest_call_rank_by_key: HashMap<String, (i64, i64)> = HashMap::new();
    let mut online_token_names: HashSet<String> = HashSet::new();
    let mut represented_token_names: HashSet<String> = HashSet::new();

    // 查找客户端在当前作用域的最新调用
    let find_scoped_call = |display_name: &str, agent: &str, project: Option<&str>| {
        let scoped_display_cid = build_client_id(display_name, project);
        let scoped_agent_cid = build_client_id(agent, project);
        [
            latest_call_by_client.get(&scoped_display_cid).copied(),
            latest_call_by_client.get(&scoped_agent_cid).copied(),
        ]
        .into_iter()
        .flatten()
        .max_by_key(|r| (r.ts, r.id))
    };

    // 合并在线会话或网关长流
    let mut upsert_online = |agent: &str,
                             project: Option<&str>,
                             explicit_token: Option<&str>,
                             fallback_token_id: Option<&str>,
                             explicit_kind: Option<&str>,
                             last_active_ts: i64| {
        let meta = resolve_client_meta(
            &snap.config.data,
            agent,
            explicit_token,
            fallback_token_id,
            explicit_kind,
        );
        if let Some(ref tk_lower) = meta.matched_token_lower {
            online_token_names.insert(tk_lower.clone());
            represented_token_names.insert(tk_lower.clone());
        }

        let client_key = build_overview_client_key(&meta);
        let last_rec = find_scoped_call(&meta.display_name, agent, project);
        let accessible_server_keys = compute_accessible_servers(
            snap,
            meta.client_kind.as_deref(),
            meta.token_id.as_deref(),
            agent,
            project,
        );
        let scope_item = build_overview_client_scope(snap, project);

        if let Some(existing) = clients_by_id.get_mut(&client_key) {
            existing.online = true;
            existing.status = "online";
            existing.last_seen_at = Some(existing.last_seen_at.unwrap_or(0).max(last_active_ts));
            if existing.client_kind.is_none() {
                existing.client_kind = meta.client_kind;
            }
            if existing.token_id.is_none() {
                existing.token_id = meta.token_id;
            }
            if existing.token_suffix.is_none() {
                existing.token_suffix = meta.token_suffix;
            }
            merge_client_scope(&mut existing.scopes, scope_item);
            if let Some(rec) = last_rec {
                let rank = (rec.ts, rec.id);
                let should_replace = latest_call_rank_by_key
                    .get(&client_key)
                    .is_none_or(|prev| rank > *prev);
                if should_replace {
                    existing.last_tool = Some(rec.tool.clone());
                    existing.last_latency_ms = Some(rec.duration_ms);
                    latest_call_rank_by_key.insert(client_key.clone(), rank);
                }
            }
            extend_unique(&mut existing.accessible_server_keys, accessible_server_keys);
        } else {
            if let Some(rec) = last_rec {
                latest_call_rank_by_key.insert(client_key.clone(), (rec.ts, rec.id));
            }
            let dto = OverviewClientDto {
                id: client_key.clone(),
                name: meta.display_name,
                client_kind: meta.client_kind,
                token_id: meta.token_id,
                token_suffix: meta.token_suffix,
                color: meta.color,
                scopes: vec![scope_item],
                status: "online",
                online: true,
                last_seen_at: Some(last_active_ts),
                last_tool: last_rec.map(|r| r.tool.clone()),
                last_latency_ms: last_rec.map(|r| r.duration_ms),
                accessible_server_keys,
            };
            clients_by_id.insert(client_key, dto);
        }
    };

    // 按作用域稳定排序在线会话
    let mut sorted_sessions: Vec<&ActiveSessionDto> = active_sessions.iter().collect();
    sorted_sessions.sort_by(|a, b| {
        a.project
            .is_some()
            .cmp(&b.project.is_some())
            .then_with(|| {
                a.project
                    .as_deref()
                    .unwrap_or("")
                    .cmp(b.project.as_deref().unwrap_or(""))
            })
            .then_with(|| a.id.cmp(&b.id))
    });
    for sess in sorted_sessions {
        if sess.auto_mode {
            upsert_online(
                &sess.agent,
                None,
                sess.token_name.as_deref(),
                None,
                sess.client_kind.as_deref(),
                sess.last_active_ts,
            );
            if let Some(ref pid) = sess.project {
                upsert_online(
                    &sess.agent,
                    Some(pid.as_str()),
                    sess.token_name.as_deref(),
                    None,
                    sess.client_kind.as_deref(),
                    sess.last_active_ts,
                );
            }
        } else {
            upsert_online(
                &sess.agent,
                sess.project.as_deref(),
                sess.token_name.as_deref(),
                None,
                sess.client_kind.as_deref(),
                sess.last_active_ts,
            );
        }
    }

    // 按作用域稳定排序网关长流
    let mut sorted_streams: Vec<&GatewayStreamRecord> = active_gateway_streams.iter().collect();
    sorted_streams.sort_by(|a, b| {
        a.project
            .is_some()
            .cmp(&b.project.is_some())
            .then_with(|| {
                a.project
                    .as_deref()
                    .unwrap_or("")
                    .cmp(b.project.as_deref().unwrap_or(""))
            })
            .then_with(|| a.id.cmp(&b.id))
    });
    for st in sorted_streams {
        if st.auto_mode {
            upsert_online(
                &st.agent,
                None,
                st.token_name.as_deref(),
                st.token_name.as_deref(),
                st.client_kind.as_deref(),
                st.last_active_ts,
            );
            if let Some(ref pid) = st.project {
                upsert_online(
                    &st.agent,
                    Some(pid.as_str()),
                    st.token_name.as_deref(),
                    st.token_name.as_deref(),
                    st.client_kind.as_deref(),
                    st.last_active_ts,
                );
            }
        } else {
            upsert_online(
                &st.agent,
                st.project.as_deref(),
                st.token_name.as_deref(),
                st.token_name.as_deref(),
                st.client_kind.as_deref(),
                st.last_active_ts,
            );
        }
    }

    // 写入近期活跃客户端
    let mut insert_recent = |agent: &str,
                             project: Option<&str>,
                             explicit_token: Option<&str>,
                             fallback_token_id: Option<&str>,
                             explicit_kind: Option<&str>,
                             last_seen_at: i64,
                             explicit_call: Option<&CallRecord>| {
        let meta = resolve_client_meta(
            &snap.config.data,
            agent,
            explicit_token,
            fallback_token_id,
            explicit_kind,
        );
        if let Some(ref tk_lower) = meta.matched_token_lower {
            if meta.is_named_token && represented_token_names.contains(tk_lower) {
                return;
            }
            represented_token_names.insert(tk_lower.clone());
        }

        let client_key = build_overview_client_key(&meta);
        if clients_by_id.contains_key(&client_key) {
            return;
        }
        let last_rec =
            explicit_call.or_else(|| find_scoped_call(&meta.display_name, agent, project));

        let accessible_server_keys = compute_accessible_servers(
            snap,
            meta.client_kind.as_deref(),
            meta.token_id.as_deref(),
            agent,
            project,
        );
        let scope_item = build_overview_client_scope(snap, project);
        let dto = OverviewClientDto {
            id: client_key.clone(),
            name: meta.display_name,
            client_kind: meta.client_kind,
            token_id: meta.token_id,
            token_suffix: meta.token_suffix,
            color: meta.color,
            scopes: vec![scope_item],
            status: "recent",
            online: false,
            last_seen_at: Some(last_seen_at),
            last_tool: last_rec.map(|r| r.tool.clone()),
            last_latency_ms: last_rec.map(|r| r.duration_ms),
            accessible_server_keys,
        };
        clients_by_id.insert(client_key, dto);
    };

    // 汇总近 15 分钟调用记录
    for rec in recent_calls {
        if rec.ts < fifteen_min_ago {
            break;
        }
        insert_recent(
            &rec.agent,
            non_empty_project(&rec.project),
            None,
            None,
            None,
            rec.ts,
            Some(rec),
        );
    }

    // 汇总近 15 分钟网关请求
    for act in recent_gateway_activities {
        insert_recent(
            &act.agent,
            act.project.as_deref(),
            act.token_name.as_deref(),
            act.token_name.as_deref(),
            act.client_kind.as_deref(),
            act.last_seen_at,
            None,
        );
    }

    // 补齐已配置未活跃命名令牌
    for (idx, tk) in snap.config.data.entry_tokens.iter().enumerate() {
        if tk.name.trim().eq_ignore_ascii_case("default") {
            continue;
        }
        let tk_lower = tk.name.trim().to_ascii_lowercase();
        if represented_token_names.contains(&tk_lower) || clients_by_id.contains_key(&tk_lower) {
            continue;
        }
        let cid = build_client_id(&tk.name, None);
        let last_rec = latest_call_by_client
            .get(&cid)
            .or_else(|| {
                tk.agent
                    .as_deref()
                    .and_then(|a| latest_call_by_client.get(&build_client_id(a, None)))
            })
            .copied();
        let hist_ts = historical_last_seen.get(&cid).copied().or_else(|| {
            tk.agent
                .as_deref()
                .and_then(|a| historical_last_seen.get(&build_client_id(a, None)).copied())
        });
        let last_seen_at = match (last_rec.map(|r| r.ts), hist_ts) {
            (Some(a), Some(b)) => Some(a.max(b)),
            (Some(a), None) => Some(a),
            (None, Some(b)) => Some(b),
            (None, None) => None,
        };
        let accessible_server_keys = compute_accessible_servers(
            snap,
            tk.client_kind.as_deref(),
            Some(tk.name.as_str()),
            tk.agent.as_deref().unwrap_or(&tk.name),
            None,
        );
        let dto = OverviewClientDto {
            id: cid.clone(),
            name: tk.name.clone(),
            client_kind: tk.client_kind.clone(),
            token_id: Some(tk.name.clone()),
            token_suffix: Some(token_suffix(&tk.token)),
            color: tk.effective_color(idx),
            scopes: vec![build_overview_client_scope(snap, None)],
            status: "idle",
            online: false,
            last_seen_at,
            last_tool: last_rec.map(|r| r.tool.clone()),
            last_latency_ms: last_rec.map(|r| r.duration_ms),
            accessible_server_keys,
        };
        clients_by_id.insert(cid, dto);
    }

    (clients_by_id.into_values().collect(), online_token_names)
}

/// 聚合总览右侧服务拓扑列表
fn collect_overview_servers(
    state: &GatewayState,
    snap: &ConfigSnapshot,
    latest_call_by_upstream: &HashMap<(&str, &str), &CallRecord>,
) -> ZevanResult<Vec<serde_json::Value>> {
    let instances = state.upstream_pool.list_instances();
    let mut servers_map: IndexMap<String, serde_json::Value> = IndexMap::new();
    let mut append_server = |scope: &str,
                             project_name: Option<&str>,
                             project_color: Option<&str>,
                             project_root: Option<&str>,
                             uname: &str,
                             def: &UpstreamDef|
     -> ZevanResult<()> {
        let catalog_scope = catalog_scope_key(scope);
        let fp = def.catalog_fingerprint(project_root);
        let catalog = state.store.get_catalog(uname, catalog_scope, &fp)?;
        let running_count = instances
            .iter()
            .filter(|i| i.defined_in == scope && i.upstream == uname)
            .count();
        let liveness = state.upstream_pool.get_liveness(scope, uname);
        let status = resolve_upstream_status(
            def.enabled,
            running_count,
            liveness.as_ref(),
            catalog.is_some(),
        );
        let tool_count = catalog
            .as_ref()
            .map(|cat| {
                cat.tools
                    .iter()
                    .filter(|t| is_tool_allowed(&def.tools, t.name.as_ref()))
                    .count()
            })
            .unwrap_or(0);
        let last_rec = latest_call_by_upstream.get(&(scope, uname)).copied();
        let scoped_id = format!("{scope}/{uname}");
        let project_id = if scope == "global" { None } else { Some(scope) };
        let entry = json!({
            "id": uname,
            "scopedId": scoped_id,
            "scope": scope,
            "projectId": project_id,
            "projectName": project_name,
            "projectColor": project_color,
            "name": def.title.as_deref().unwrap_or(uname),
            "rawName": uname,
            "icon": def.icon,
            "transport": def.transport,
            "enabled": def.enabled,
            "toolCount": tool_count,
            "lastTool": last_rec.map(|r| r.tool.as_str()),
            "lastLatencyMs": last_rec.map(|r| r.duration_ms),
            "status": status,
        });
        servers_map.insert(scoped_id, entry);
        Ok(())
    };
    for (uname, def) in &snap.global.data.upstreams {
        append_server("global", None, None, None, uname, def)?;
    }
    for (pid, pdoc) in &snap.projects {
        for (uname, def) in &pdoc.data.upstreams {
            append_server(
                pid,
                Some(pdoc.data.display_name(pid)),
                pdoc.data.color.as_deref(),
                Some(&pdoc.data.root),
                uname,
                def,
            )?;
        }
    }
    Ok(servers_map.into_values().collect())
}

/// 查询网关总览数据
pub(super) async fn get_overview(
    State(state): State<Arc<GatewayState>>,
) -> ZevanResult<impl IntoResponse> {
    let snap = state.current_snapshot();
    let active_sessions = state.list_active_sessions();
    let active_gateway_streams = state.list_active_gateway_streams();
    // 在线连接统计汇总
    let (online_connection_count, online_by_project) = state.count_online_summary();
    let running_instances = state.upstream_pool.count_running_instances();

    // 统计全局上游与工具视图
    let global_upstream_count = snap.global.data.upstreams.len();
    let global_view_default = build_session_view(&snap, &state.store, None, "unknown");
    let mut global_tools_by_agent = IndexMap::new();
    for agent_name in snap.config.data.all_known_agent_ids() {
        let v = build_session_view(&snap, &state.store, None, &agent_name);
        global_tools_by_agent.insert(agent_name, v.tools.len());
    }

    // 汇总项目概览
    let project_items = collect_overview_projects(&state, &snap, &online_by_project);

    // 统计今日与近 7 天调用
    let now_local = Local::now();
    let today_midnight = Local
        .from_local_datetime(
            &now_local
                .date_naive()
                .and_hms_opt(0, 0, 0)
                .expect("midnight"),
        )
        .single()
        .map(|dt| dt.timestamp())
        .unwrap_or_else(|| Utc::now().timestamp() - 43_200);
    let seven_days_ago = Utc::now().timestamp() - 7 * 86_400;
    let today_stats = state.store.count_calls_since(today_midnight)?;
    let week_stats = state.store.count_calls_since(seven_days_ago)?;

    // 收集待处理异常项
    let mut unprobed = Vec::new();
    let mut check_unprobed = |scope: &str,
                              project_root: Option<&str>,
                              name: &str,
                              def: &UpstreamDef|
     -> ZevanResult<()> {
        if !def.enabled {
            return Ok(());
        }
        let fp = def.catalog_fingerprint(project_root);
        let has_failure = state
            .upstream_pool
            .get_failure_status(scope, name)
            .is_some();
        if !has_failure
            && state
                .store
                .get_catalog(name, catalog_scope_key(scope), &fp)?
                .is_none()
        {
            unprobed.push(json!({ "scope": scope, "name": name }));
        }
        Ok(())
    };
    for (name, def) in &snap.global.data.upstreams {
        check_unprobed("global", None, name, def)?;
    }
    for (pid, pdoc) in &snap.projects {
        for (name, def) in &pdoc.data.upstreams {
            check_unprobed(pid, Some(&pdoc.data.root), name, def)?;
        }
    }

    let failed_upstreams: Vec<_> = state
        .upstream_pool
        .list_all_failures()
        .into_iter()
        .filter_map(|(scope, name, st)| {
            let (def, _) = snap.find_upstream(&scope, &name)?;
            if !def.enabled {
                return None;
            }
            Some(json!({
                "scope": scope,
                "name": name,
                "transport": def.transport,
                "kind": st.kind,
                "ts": st.ts,
                "message": st.message,
            }))
        })
        .collect();
    let unregistered_projects = state
        .store
        .list_rejected_summary(Some("unregistered_project"))?;
    let seen_clients = state.store.list_distinct_client_names()?;
    let unmapped_clients: Vec<String> = seen_clients
        .into_iter()
        .filter(|c| snap.config.data.resolve_agent(c) == "unknown")
        .collect();

    // 索引近期调用记录
    let recent_calls = state.store.query_calls(&CallFilter {
        limit: Some(200),
        ..Default::default()
    })?;
    let historical_last_seen_rows = state.store.latest_client_last_seen()?;
    let historical_last_seen = aggregate_client_last_seen(&historical_last_seen_rows);
    let mut latest_call_by_client: HashMap<String, &CallRecord> = HashMap::new();
    let mut latest_call_by_upstream: HashMap<(&str, &str), &CallRecord> = HashMap::new();
    for rec in &recent_calls {
        if rec.upstream.is_empty() || rec.upstream == "zevan" || rec.status == "blocked" {
            continue;
        }
        let proj_opt = non_empty_project(&rec.project);
        let cid = build_client_id(&rec.agent, proj_opt);
        latest_call_by_client.entry(cid).or_insert(rec);
        let upstream_scope = super::resolve_upstream_call_scope(&snap, &rec.project, &rec.upstream);
        latest_call_by_upstream
            .entry((upstream_scope, rec.upstream.as_str()))
            .or_insert(rec);
    }

    // 聚合客户端、令牌与服务列表
    let recent_gateway_activities =
        state.list_recent_gateway_activities(Utc::now().timestamp() - 900);
    let (active_clients, online_token_names) = collect_overview_clients(
        &snap,
        &active_sessions,
        &active_gateway_streams,
        &recent_calls,
        &recent_gateway_activities,
        &latest_call_by_client,
        &historical_last_seen,
    );
    let entry_token_summaries: Vec<serde_json::Value> = snap
        .config
        .data
        .entry_tokens
        .iter()
        .enumerate()
        .map(|(idx, tk)| {
            let is_default = tk.name.trim().eq_ignore_ascii_case("default");
            let online = online_token_names.contains(&tk.name.trim().to_ascii_lowercase());
            json!({
                "id": tk.name,
                "name": tk.name,
                "suffix": token_suffix(&tk.token),
                "color": tk.effective_color(idx),
                "agent": tk.agent,
                "clientKind": tk.client_kind,
                "isDefault": is_default,
                "online": online,
            })
        })
        .collect();
    let servers_list = collect_overview_servers(&state, &snap, &latest_call_by_upstream)?;

    let recent_call = super::find_latest_business_call(&recent_calls)
        .map(|rec| super::build_recent_call_summary(&snap.config.data, rec, None));

    Ok(Json(json!({
        "listen": snap.config.data.listen,
        "mcpBaseUrl": state.effective_mcp_base_url(&snap),
        "closeToTray": snap.config.data.close_to_tray,
        "entryTokenCount": snap.config.data.entry_tokens.len(),
        "entryTokens": entry_token_summaries,
        "activeClients": active_clients,
        "activeProjectIds": state.active_project_ids_sorted(),
        "servers": servers_list,
        "recentCall": recent_call,
        "global": {
            "upstreamCount": global_upstream_count,
            "defaultToolCount": global_view_default.tools.len(),
            "toolsByAgent": global_tools_by_agent,
        },
        "projects": project_items,
        "onlineSessions": online_connection_count,
        "runningInstances": running_instances,
        "callsToday": today_stats,
        "callsLast7Days": week_stats,
        "pending": {
            "unprobedUpstreams": unprobed,
            "failedInstances": failed_upstreams,
            "unregisteredProjects": unregistered_projects,
            "unmappedClientInfos": unmapped_clients,
            "reloadErrors": snap.reload_errors,
        }
    })))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::{EntryToken, GlobalManifest, ProjectManifest, UpstreamDef, VersionedDoc};

    #[test]
    fn collect_overview_clients_aggregates_multi_scope_sessions_per_client() {
        let mut cfg = AppConfig::generate_default();
        cfg.entry_tokens = vec![
            EntryToken {
                name: "default".into(),
                token: "zv_default_11111111".into(),
                agent: None,
                client_kind: None,
                color: None,
            },
            EntryToken {
                name: "ZCode".into(),
                token: "zv_zcode_token_9905".into(),
                agent: Some("zcode".into()),
                client_kind: Some("zcode".into()),
                color: Some("#2563eb".into()),
            },
        ];

        let mut global_ups = IndexMap::new();
        global_ups.insert(
            "memory-mcp".into(),
            UpstreamDef::test_http("http://127.0.0.1:19101/mcp"),
        );

        let mut nova_ups = IndexMap::new();
        nova_ups.insert(
            "design".into(),
            UpstreamDef::test_http("http://127.0.0.1:19102/mcp"),
        );

        let mut alpha_ups = IndexMap::new();
        alpha_ups.insert(
            "alpha-mcp".into(),
            UpstreamDef::test_http("http://127.0.0.1:19103/mcp"),
        );

        let mut projects = IndexMap::new();
        projects.insert(
            "nova".into(),
            VersionedDoc {
                data: ProjectManifest {
                    name: "NOVA".into(),
                    root: "D:/Projects/nova".into(),
                    upstreams: nova_ups,
                    ..Default::default()
                },
                revision: "r-nova".into(),
            },
        );
        projects.insert(
            "alpha".into(),
            VersionedDoc {
                data: ProjectManifest {
                    name: "Alpha".into(),
                    root: "D:/Projects/alpha".into(),
                    upstreams: alpha_ups,
                    ..Default::default()
                },
                revision: "r-alpha".into(),
            },
        );

        let snap = ConfigSnapshot {
            config: VersionedDoc {
                data: cfg,
                revision: "rc".into(),
            },
            global: VersionedDoc {
                data: GlobalManifest {
                    upstreams: global_ups,
                },
                revision: "rg".into(),
            },
            projects,
            reload_errors: vec![],
        };

        let mk_sess =
            |id: &str, project: Option<&str>, agent: &str, token_name: Option<&str>, ts: i64| {
                ActiveSessionDto {
                    id: id.into(),
                    project: project.map(String::from),
                    auto_mode: false,
                    agent: agent.into(),
                    token_name: token_name.map(String::from),
                    client_kind: None,
                    client_name: agent.into(),
                    client_version: "1.0.0".into(),
                    started_at: ts - 10,
                    last_active_ts: ts,
                    has_opened_stream: true,
                    active_streams: 1,
                    visible_tools: 1,
                    owned_instances: vec![],
                }
            };

        let sessions = vec![
            mk_sess("s-zcode-nova", Some("nova"), "zcode", Some("ZCode"), 2000),
            mk_sess("s-zcode-global", None, "zcode", Some("ZCode"), 2100),
            mk_sess("s-zcode-alpha", Some("alpha"), "zcode", Some("ZCode"), 1900),
            mk_sess(
                "s-claude-global",
                None,
                "claude-code",
                Some("default"),
                1800,
            ),
            mk_sess("s-codex-nova", Some("nova"), "codex", Some("default"), 1850),
        ];

        let older_global_call = CallRecord {
            id: 1,
            ts: 2050,
            session_id: "s-zcode-global".into(),
            project: String::new(),
            agent: "zcode".into(),
            upstream: "memory-mcp".into(),
            tool: "search".into(),
            duration_ms: 42,
            status: "ok".into(),
            error: None,
        };
        let newer_nova_call = CallRecord {
            id: 2,
            ts: 2099,
            session_id: "s-zcode-nova".into(),
            project: "nova".into(),
            agent: "zcode".into(),
            upstream: "design".into(),
            tool: "get_design".into(),
            duration_ms: 88,
            status: "ok".into(),
            error: None,
        };
        let recent_calls = vec![newer_nova_call, older_global_call];
        let mut latest_call_by_client: HashMap<String, &CallRecord> = HashMap::new();
        for rec in &recent_calls {
            let proj_opt = non_empty_project(&rec.project);
            latest_call_by_client
                .entry(build_client_id(&rec.agent, proj_opt))
                .or_insert(rec);
        }

        let (clients, _) = collect_overview_clients(
            &snap,
            &sessions,
            &[],
            &recent_calls,
            &[],
            &latest_call_by_client,
            &HashMap::new(),
        );
        let online_clients: Vec<&OverviewClientDto> = clients.iter().filter(|c| c.online).collect();
        assert_eq!(online_clients.len(), 3);

        let zcode = online_clients
            .iter()
            .find(|c| c.id == "zcode")
            .expect("aggregated zcode client");
        assert_eq!(zcode.name, "ZCode");
        assert_eq!(zcode.token_suffix.as_deref(), Some("···9905"));
        let scope_pairs: Vec<(&str, &str)> = zcode
            .scopes
            .iter()
            .map(|s| (s.scope.as_str(), s.label.as_str()))
            .collect();
        assert_eq!(
            scope_pairs,
            vec![("global", "全局"), ("alpha", "Alpha"), ("nova", "NOVA")]
        );
        assert_eq!(
            zcode.accessible_server_keys,
            vec!["global/memory-mcp", "alpha/alpha-mcp", "nova/design",]
        );
        assert_eq!(zcode.last_tool.as_deref(), Some("get_design"));
        assert_eq!(zcode.last_latency_ms, Some(88));
        assert_eq!(zcode.last_seen_at, Some(2100));

        // 序列化仅含新作用域字段，不含已移除旧字段
        let zcode_json = serde_json::to_value(zcode).expect("serialize zcode dto");
        assert!(zcode_json.get("scopeLabel").is_none());
        assert!(zcode_json.get("projectId").is_none());
        assert!(zcode_json.get("accessibleServerIds").is_none());
        assert!(zcode_json.get("scopes").is_some());
        assert!(zcode_json.get("accessibleServerKeys").is_some());

        let claude = online_clients
            .iter()
            .find(|c| c.id == "claude-code")
            .expect("claude-code client");
        assert_eq!(claude.accessible_server_keys, vec!["global/memory-mcp"]);
        assert!(claude.color.starts_with('#') && claude.color.len() == 7);
        let codex = online_clients
            .iter()
            .find(|c| c.id == "codex")
            .expect("codex client");
        assert_eq!(codex.scopes.len(), 1);
        assert_eq!(codex.scopes[0].project_id.as_deref(), Some("nova"));
        assert_eq!(codex.accessible_server_keys, vec!["nova/design"]);

        let auto_sess = ActiveSessionDto {
            id: "s-qoder-auto".into(),
            project: Some("nova".into()),
            auto_mode: true,
            agent: "qoder".into(),
            token_name: Some("default".into()),
            client_kind: Some("qoder".into()),
            client_name: "qoder".into(),
            client_version: "1.0.0".into(),
            started_at: 2000,
            last_active_ts: 2200,
            has_opened_stream: true,
            active_streams: 1,
            visible_tools: 4,
            owned_instances: vec![],
        };
        let (auto_clients, _) = collect_overview_clients(
            &snap,
            &[auto_sess],
            &[],
            &[],
            &[],
            &HashMap::new(),
            &HashMap::new(),
        );
        let qoder = auto_clients
            .iter()
            .find(|c| c.id == "qoder")
            .expect("auto mode qoder client");
        let qoder_scopes: Vec<(&str, &str)> = qoder
            .scopes
            .iter()
            .map(|s| (s.scope.as_str(), s.label.as_str()))
            .collect();
        assert_eq!(qoder_scopes, vec![("global", "全局"), ("nova", "NOVA")]);
        assert_eq!(
            qoder.accessible_server_keys,
            vec!["global/memory-mcp", "nova/design"]
        );
    }

    /// 校验客户端最后活跃原始行按作用域与全局标识聚合
    #[test]
    fn aggregate_client_last_seen_merges_project_and_global_timestamps() {
        let rows = vec![
            ClientLastSeenRow {
                agent: "ZCode".into(),
                project: String::new(),
                last_ts: 1000,
            },
            ClientLastSeenRow {
                agent: "zcode".into(),
                project: "alpha".into(),
                last_ts: 1500,
            },
            ClientLastSeenRow {
                agent: "Claude Code".into(),
                project: "beta".into(),
                last_ts: 1200,
            },
        ];
        let map = aggregate_client_last_seen(&rows);
        assert_eq!(map.get("zcode"), Some(&1500));
        assert_eq!(map.get("zcode@alpha"), Some(&1500));
        assert_eq!(map.get("claude code"), Some(&1200));
        assert_eq!(map.get("claude code@beta"), Some(&1200));
    }

    /// 校验同名上游按作用域隔离最近调用统计，不跨项目串数
    #[test]
    fn resolve_call_upstream_scope_isolates_same_name_upstreams_across_scopes() {
        let mut global_upstreams = IndexMap::new();
        global_upstreams.insert("shared-db".into(), UpstreamDef::default());
        global_upstreams.insert("global-only".into(), UpstreamDef::default());

        let mut alpha_upstreams = IndexMap::new();
        alpha_upstreams.insert("shared-db".into(), UpstreamDef::default());

        let mut beta_upstreams = IndexMap::new();
        beta_upstreams.insert("shared-db".into(), UpstreamDef::default());

        let mut projects = IndexMap::new();
        projects.insert(
            "alpha".into(),
            VersionedDoc {
                data: ProjectManifest {
                    name: "Alpha".into(),
                    root: "/srv/alpha".into(),
                    upstreams: alpha_upstreams,
                    ..Default::default()
                },
                revision: "rev-a".into(),
            },
        );
        projects.insert(
            "beta".into(),
            VersionedDoc {
                data: ProjectManifest {
                    name: "Beta".into(),
                    root: "/srv/beta".into(),
                    upstreams: beta_upstreams,
                    ..Default::default()
                },
                revision: "rev-b".into(),
            },
        );

        let snap = ConfigSnapshot {
            config: VersionedDoc {
                data: AppConfig::generate_default(),
                revision: "rev-cfg".into(),
            },
            global: VersionedDoc {
                data: GlobalManifest {
                    upstreams: global_upstreams,
                },
                revision: "rev-g".into(),
            },
            projects,
            reload_errors: Vec::new(),
        };

        let alpha_rec = CallRecord {
            id: 1,
            ts: 1000,
            session_id: "s1".into(),
            project: "alpha".into(),
            agent: "codex".into(),
            upstream: "shared-db".into(),
            tool: "alpha_query".into(),
            duration_ms: 45,
            status: "ok".into(),
            error: None,
        };
        let global_via_beta_rec = CallRecord {
            id: 2,
            ts: 1001,
            session_id: "s2".into(),
            project: "beta".into(),
            agent: "codex".into(),
            upstream: "global-only".into(),
            tool: "global_search".into(),
            duration_ms: 19,
            status: "ok".into(),
            error: None,
        };

        assert_eq!(
            crate::api::resolve_upstream_call_scope(&snap, &alpha_rec.project, &alpha_rec.upstream),
            "alpha"
        );
        assert_eq!(
            crate::api::resolve_upstream_call_scope(
                &snap,
                &global_via_beta_rec.project,
                &global_via_beta_rec.upstream
            ),
            "global"
        );
    }
}
