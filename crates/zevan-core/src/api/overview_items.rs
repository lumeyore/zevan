//! Overview project and service topology list aggregation.

use std::collections::HashMap;

use indexmap::IndexMap;

use crate::{
    config::{ConfigSnapshot, ProjectScopeMode, UpstreamDef},
    state::{AdminStaticAgg, GatewayState, build_client_id},
    store::{CallRecord, ClientLastSeenRow},
};

use super::dto::{OverviewServerItem, ProjectOverviewItem};

/// Aggregates overview project summary items.
pub(super) fn collect_overview_projects(
    snap: &ConfigSnapshot,
    static_agg: &AdminStaticAgg,
    online_by_project: &HashMap<String, usize>,
    root_exists_map: &HashMap<String, bool>,
) -> Vec<ProjectOverviewItem> {
    let mut project_items = Vec::with_capacity(snap.projects.len());
    for (pid, pdoc) in &snap.projects {
        let (upstream_count, tool_count, tools_by_agent) = match static_agg.projects.get(pid) {
            Some(agg) => (
                agg.upstream_count,
                agg.tool_count,
                agg.tools_by_agent.clone(),
            ),
            None => (0, 0, IndexMap::new()),
        };

        let online_sessions = online_by_project.get(pid).copied().unwrap_or(0);
        project_items.push(ProjectOverviewItem {
            id: pid.clone(),
            name: pdoc.data.display_name(pid).to_string(),
            root: pdoc.data.root.clone(),
            root_exists: root_exists_map.get(pid).copied().unwrap_or(false),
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

/// Aggregates overview right-side service topology items.
pub(super) fn collect_overview_servers(
    state: &GatewayState,
    snap: &ConfigSnapshot,
    static_agg: &AdminStaticAgg,
    latest_call_by_upstream: &HashMap<(&str, &str), &CallRecord>,
    memory_map: &HashMap<(String, String), Option<u64>>,
) -> Vec<OverviewServerItem> {
    let mut servers_map: IndexMap<String, OverviewServerItem> = IndexMap::new();
    let mut append_server = |scope: &str,
                             runtime_scope: &str,
                             project_name: Option<&str>,
                             project_color: Option<&str>,
                             uname: &str,
                             def: &UpstreamDef| {
        let srv_agg = static_agg
            .services
            .get(&(scope.to_string(), uname.to_string()))
            .or_else(|| {
                static_agg
                    .services
                    .get(&("global".to_string(), uname.to_string()))
            })
            .copied()
            .unwrap_or_default();
        let (lifecycle, status_enum) = state.upstream_pool.lifecycle_snapshot_and_status(
            runtime_scope,
            uname,
            def,
            srv_agg.has_catalog,
            Some(memory_map),
        );
        let tool_count = srv_agg.token_totals.enabled_tool_count;
        let last_rec = latest_call_by_upstream
            .get(&(scope, uname))
            .or_else(|| latest_call_by_upstream.get(&("global", uname)))
            .copied();
        let scoped_id = format!("{scope}/{uname}");
        let project_id = (scope != "global").then(|| scope.to_string());
        let entry = OverviewServerItem {
            id: uname.to_string(),
            scoped_id: scoped_id.clone(),
            scope: scope.to_string(),
            project_id,
            project_name: project_name.map(String::from),
            project_color: project_color.map(String::from),
            name: def.title.as_deref().unwrap_or(uname).to_string(),
            raw_name: uname.to_string(),
            icon: def.icon.clone(),
            transport: def.transport,
            enabled: def.enabled,
            managed: def.is_managed(),
            sleep_policy: def.sleep_policy,
            project_scope: def.project_scope.clone(),
            tool_count,
            estimated_tokens: srv_agg.token_totals.estimated_tokens,
            last_tool: last_rec.map(|r| r.tool.clone()),
            last_latency_ms: last_rec.map(|r| r.duration_ms),
            status: status_enum,
            health: status_enum.health(),
            lifecycle,
        };
        servers_map.insert(scoped_id, entry);
    };
    for (uname, def) in &snap.global.data.upstreams {
        if def.project_scope.mode == ProjectScopeMode::All {
            append_server("global", "global", None, None, uname, def);
        }
    }
    for (pid, pdoc) in &snap.projects {
        for (uname, def) in &snap.global.data.upstreams {
            if def.project_scope.contains_project(pid) {
                let (rt_scope, _) =
                    def.effective_runtime_scope(Some((pid.as_str(), pdoc.data.root.as_str())));
                append_server(
                    pid,
                    rt_scope,
                    Some(pdoc.data.display_name(pid)),
                    pdoc.data.color.as_deref(),
                    uname,
                    def,
                );
            }
        }
    }
    servers_map.into_values().collect()
}

/// Computes deduplicated enabled token totals across global (`All`) and project (`Selected`) servers.
pub(super) fn compute_overview_token_summary(servers: &[OverviewServerItem]) -> (u64, u64) {
    let mut selected_max_tokens: HashMap<&str, u64> = HashMap::new();
    let mut global_enabled_tokens = 0u64;
    for srv in servers {
        if !srv.enabled || srv.project_scope.is_unassigned() {
            continue;
        }
        let tok = srv.estimated_tokens as u64;
        if srv.project_scope.is_all() {
            global_enabled_tokens += tok;
        } else {
            let entry = selected_max_tokens.entry(&srv.raw_name).or_insert(0);
            *entry = (*entry).max(tok);
        }
    }
    (global_enabled_tokens, selected_max_tokens.values().sum())
}

/// Aggregates last-seen timestamps by client identifier.
pub(super) fn aggregate_client_last_seen(rows: &[ClientLastSeenRow]) -> HashMap<String, i64> {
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
