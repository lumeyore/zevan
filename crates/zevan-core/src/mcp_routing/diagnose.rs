//! Blocked and unresolved tool call diagnosis for audit logging and categorized gateway errors.

use std::sync::Arc;

use crate::{
    config::ConfigSnapshot,
    mcp_proxy::GatewayErrorCategory,
    mcp_server::BUILTIN_GATEWAY_UPSTREAM,
    naming::{
        format_exposed_tool_name, is_project_tool_disabled, is_tool_allowed, is_visible_to_agent,
        resolve_auto_mode_upstreams, resolve_effective_upstreams,
    },
    store::ZevanStore,
    tool_overrides::resolve_tool_override_names_in_snapshot,
};

use super::resolve_catalog_key;

/// Diagnostic breakdown explaining why a tool call was blocked or missing.
pub(crate) struct BlockedToolDiagnosis {
    pub project: Option<String>,
    pub upstream: String,
    pub tool: String,
    pub category: GatewayErrorCategory,
    pub reason: String,
}

impl BlockedToolDiagnosis {
    fn new(
        project: Option<String>,
        upstream: impl Into<String>,
        tool: impl Into<String>,
        category: GatewayErrorCategory,
        reason: String,
    ) -> Self {
        Self {
            project,
            upstream: upstream.into(),
            tool: tool.into(),
            category,
            reason,
        }
    }
}

/// Offloads blocked tool diagnosis onto Tokio's blocking thread pool.
pub(crate) async fn diagnose_blocked_tool_async(
    snapshot: &Arc<ConfigSnapshot>,
    store: &Arc<ZevanStore>,
    session_project: Option<&str>,
    auto_mode: bool,
    visibility_agent: &str,
    raw_tool: &str,
    allow_bare_name: bool,
) -> BlockedToolDiagnosis {
    let snap = Arc::clone(snapshot);
    let store = Arc::clone(store);
    let project = session_project.map(String::from);
    let vis = visibility_agent.to_string();
    let tool = raw_tool.to_string();
    tokio::task::spawn_blocking(move || {
        diagnose_blocked_tool(
            &snap,
            &store,
            project.as_deref(),
            auto_mode,
            &vis,
            &tool,
            allow_bare_name,
        )
    })
    .await
    .unwrap_or_else(|_| {
        BlockedToolDiagnosis::new(
            session_project.map(String::from),
            BUILTIN_GATEWAY_UPSTREAM,
            raw_tool,
            GatewayErrorCategory::Upstream,
            format!("Tool `{raw_tool}` could not be diagnosed"),
        )
    })
}

/// Diagnoses the specific reason an unauthorized or missing tool call was blocked.
pub(crate) fn diagnose_blocked_tool(
    snapshot: &ConfigSnapshot,
    store: &ZevanStore,
    session_project: Option<&str>,
    auto_mode: bool,
    visibility_agent: &str,
    raw_tool: &str,
    allow_bare_name: bool,
) -> BlockedToolDiagnosis {
    let budget = snapshot.config.data.tool_name_budget;
    let upstreams = if auto_mode {
        resolve_auto_mode_upstreams(snapshot, session_project)
    } else {
        resolve_effective_upstreams(snapshot, session_project)
    };

    for (uname, (defined_in, def)) in &upstreams {
        let (catalog_scope, fp) = resolve_catalog_key(snapshot, defined_in, uname, def);
        let catalog_opt = store
            .get_catalog_cached(uname, &catalog_scope, &fp)
            .ok()
            .flatten();

        struct MatchedCatalogTool {
            orig_name: String,
            in_catalog: bool,
            effective_name: String,
            matched_old_renamed: bool,
        }
        let mut matched_tool: Option<MatchedCatalogTool> = None;
        if let Some(ref cat) = catalog_opt {
            for t in &cat.entry.tools {
                let orig = t.name.as_ref();
                let orig_exposed = format_exposed_tool_name(uname, orig, budget);
                let resolved = resolve_tool_override_names_in_snapshot(
                    snapshot,
                    defined_in,
                    uname,
                    orig,
                    None,
                    Some(visibility_agent),
                    budget,
                );
                let hit_effective = resolved.effective_name == raw_tool
                    || (allow_bare_name
                        && (resolved.effective_suffix == raw_tool
                            || resolved.alias_suffix.as_deref() == Some(raw_tool)));
                let hit_old = orig_exposed == raw_tool || (allow_bare_name && orig == raw_tool);
                if hit_effective || hit_old {
                    let matched_old_renamed =
                        !hit_effective && hit_old && resolved.alias_suffix.is_some();
                    matched_tool = Some(MatchedCatalogTool {
                        orig_name: orig.to_string(),
                        in_catalog: true,
                        effective_name: resolved.effective_name,
                        matched_old_renamed,
                    });
                    break;
                }
            }
        }
        if matched_tool.is_none()
            && let Some(rest) = raw_tool.strip_prefix(&format!("{uname}__"))
            && !rest.is_empty()
        {
            let exposed = format_exposed_tool_name(uname, rest, budget);
            matched_tool = Some(MatchedCatalogTool {
                orig_name: rest.to_string(),
                in_catalog: false,
                effective_name: exposed,
                matched_old_renamed: false,
            });
        }

        if let Some(MatchedCatalogTool {
            orig_name,
            in_catalog,
            effective_name,
            matched_old_renamed,
        }) = matched_tool
        {
            use GatewayErrorCategory::{Permission, Routing, Upstream};
            let proj = (defined_in != "global").then(|| defined_in.clone());
            let mk = |cat, reason| {
                BlockedToolDiagnosis::new(proj.clone(), uname, &orig_name, cat, reason)
            };
            if !def.enabled {
                return mk(
                    Permission,
                    format!("Upstream service `{uname}` is disabled"),
                );
            }
            if !is_visible_to_agent(&def.agents, visibility_agent) {
                return mk(
                    Permission,
                    format!("Current client is not permitted to access upstream `{uname}`"),
                );
            }
            if !is_tool_allowed(&def.tools, &orig_name) {
                return mk(
                    Permission,
                    format!("Tool `{orig_name}` is blocked by upstream `{uname}` filter rules"),
                );
            }
            let exposed = format_exposed_tool_name(uname, &orig_name, budget);
            if defined_in != "global"
                && snapshot.projects.get(defined_in).is_some_and(|pdoc| {
                    is_project_tool_disabled(&pdoc.data.disabled_tools, uname, &orig_name, &exposed)
                        || is_project_tool_disabled(
                            &pdoc.data.disabled_tools,
                            uname,
                            &orig_name,
                            &effective_name,
                        )
                })
            {
                return mk(
                    Permission,
                    format!("Tool `{orig_name}` is disabled in project `{defined_in}`"),
                );
            }
            if matched_old_renamed {
                return mk(
                    Routing,
                    format!(
                        "Tool `{raw_tool}` was renamed to `{effective_name}`; call the new name instead"
                    ),
                );
            }
            if catalog_opt.is_none() {
                return mk(
                    Upstream,
                    format!("Upstream service `{uname}` is offline or unavailable"),
                );
            }
            if !in_catalog {
                return mk(
                    Routing,
                    format!("Tool `{orig_name}` does not exist in upstream `{uname}`"),
                );
            }
        }
    }

    use GatewayErrorCategory::{Permission, Routing};
    let proj = session_project.map(String::from);
    if let Some((srv, tl)) = raw_tool.split_once("__")
        && !srv.is_empty()
        && !tl.is_empty()
        && let Some(def) = snapshot.global.data.upstreams.get(srv)
    {
        if !auto_mode && session_project.is_some() && def.project_scope.is_all() {
            return BlockedToolDiagnosis::new(
                proj,
                srv,
                tl,
                Permission,
                format!("Project-isolated session cannot call global service `{srv}` tool `{tl}`"),
            );
        }
        if def.project_scope.is_unassigned() {
            return BlockedToolDiagnosis::new(
                proj,
                srv,
                tl,
                Routing,
                format!("Service `{srv}` is unassigned and not exposed to clients"),
            );
        }
        if def.project_scope.is_selected() {
            let owners = def.project_scope.projects.join(", ");
            return BlockedToolDiagnosis::new(
                proj,
                srv,
                tl,
                Routing,
                format!(
                    "Owning project(s) `{owners}` not active or not permitted to call `{raw_tool}`"
                ),
            );
        }
    }

    BlockedToolDiagnosis::new(
        proj,
        "",
        raw_tool,
        Routing,
        format!("Tool `{raw_tool}` not found or not permitted"),
    )
}
