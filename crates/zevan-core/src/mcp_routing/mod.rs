//! MCP tool target resolution and real-time safety validation against the latest snapshot.

mod diagnose;

use std::{borrow::Cow, collections::HashSet, sync::Arc};

use indexmap::IndexMap;
use rmcp::{
    ErrorData as McpError,
    model::{CallToolResult, Tool},
};

use crate::{
    config::{ConfigSnapshot, ShareScope, UpstreamDef, catalog_scope_key},
    mcp_proxy::GatewayErrorCategory,
    naming::{
        AUTO_CALL_TOOL, AUTO_FIND_TOOLS, AUTO_USE_PROJECT_TOOL, SessionView, ToolTarget,
        format_exposed_tool_name, is_project_tool_disabled, is_tool_allowed, is_visible_to_agent,
        resolve_auto_mode_upstreams, resolve_effective_upstreams,
    },
    store::ZevanStore,
    tool_overrides::resolve_tool_override_names_in_snapshot,
    tool_search::strip_client_tool_prefix,
};

pub(crate) use diagnose::diagnose_blocked_tool_async;

/// Result of resolving a tool reference with live snapshot permission checks.
#[derive(Debug, Clone)]
pub(crate) enum ToolResolveOutcome {
    Found(String, ToolTarget),
    NotFound,
    Ambiguous(String),
    Blocked {
        target: ToolTarget,
        category: GatewayErrorCategory,
        reason: String,
    },
}

fn finalize_live_match(
    snap: &ConfigSnapshot,
    visibility_agent: &str,
    raw_tool: &str,
    matches: Vec<(&String, &ToolTarget)>,
) -> ToolResolveOutcome {
    if matches.is_empty() {
        return ToolResolveOutcome::NotFound;
    }
    let mut live_valid: Vec<(&String, &ToolTarget)> = Vec::with_capacity(matches.len());
    let mut first_blocked: Option<(&ToolTarget, GatewayErrorCategory, String)> = None;
    for (name, target) in matches {
        match validate_tool_target_in_snapshot(snap, target, visibility_agent) {
            Ok(_) => live_valid.push((name, target)),
            Err((category, reason)) => {
                if first_blocked.is_none() {
                    first_blocked = Some((target, category, reason));
                }
            }
        }
    }
    match live_valid.len() {
        0 => match first_blocked {
            Some((target, category, reason)) => ToolResolveOutcome::Blocked {
                target: target.clone(),
                category,
                reason,
            },
            None => ToolResolveOutcome::NotFound,
        },
        1 => {
            let (name, target) = live_valid[0];
            ToolResolveOutcome::Found(name.clone(), target.clone())
        }
        _ => {
            let candidates: Vec<&str> = live_valid.iter().map(|(name, _)| name.as_str()).collect();
            ToolResolveOutcome::Ambiguous(format!(
                "ambiguous tool name `{raw_tool}`; use full exposed tool name: {}",
                candidates.join(", ")
            ))
        }
    }
}

/// Resolves a tool target along with its exposed name tolerantly with live permission filtering:
/// exact name, case-insensitive, client-prefixed suffix, alias/suffix, then original name.
fn resolve_exposed_tool_in_mapping_filtered(
    snap: &ConfigSnapshot,
    visibility_agent: &str,
    mapping: &IndexMap<String, ToolTarget>,
    server_filter: Option<&str>,
    raw_tool: &str,
) -> ToolResolveOutcome {
    let matches_server =
        |target: &ToolTarget| server_filter.is_none_or(|srv| target.upstream == srv);

    if let Some((exposed, exact)) = mapping.get_key_value(raw_tool)
        && matches_server(exact)
    {
        return finalize_live_match(snap, visibility_agent, raw_tool, vec![(exposed, exact)]);
    }

    let stripped = strip_client_tool_prefix(raw_tool);
    if stripped != raw_tool
        && let Some((exposed, exact)) = mapping.get_key_value(stripped)
        && matches_server(exact)
    {
        return finalize_live_match(snap, visibility_agent, raw_tool, vec![(exposed, exact)]);
    }

    // Case-insensitive exact exposed name match (also after stripping common gateway prefixes)
    let ci_exact: Vec<(&String, &ToolTarget)> = mapping
        .iter()
        .filter(|(exposed, target)| {
            matches_server(target)
                && (exposed.eq_ignore_ascii_case(raw_tool)
                    || exposed.eq_ignore_ascii_case(stripped))
        })
        .collect();
    if !ci_exact.is_empty() {
        return finalize_live_match(snap, visibility_agent, raw_tool, ci_exact);
    }

    // Arbitrary client-prefixed suffix match (e.g. `mcp__mygateway__github__search_code`)
    let raw_lower = raw_tool.to_ascii_lowercase();
    let prefixed_matches: Vec<(&String, &ToolTarget)> = mapping
        .iter()
        .filter(|(exposed, target)| {
            if !matches_server(target) {
                return false;
            }
            let exp_lower = exposed.to_ascii_lowercase();
            raw_lower.len() > exp_lower.len()
                && raw_lower.ends_with(&exp_lower)
                && matches!(
                    raw_lower.as_bytes()[raw_lower.len() - exp_lower.len() - 1],
                    b'_' | b':' | b'/' | b'.'
                )
        })
        .collect();
    if !prefixed_matches.is_empty() {
        return finalize_live_match(snap, visibility_agent, raw_tool, prefixed_matches);
    }

    // Exact or case-insensitive suffix / alias match
    let suffix_matches: Vec<(&String, &ToolTarget)> = mapping
        .iter()
        .filter(|(exposed, t)| {
            matches_server(t)
                && (t.effective_suffix.eq_ignore_ascii_case(stripped)
                    || t.alias_suffix
                        .as_deref()
                        .is_some_and(|a| a.eq_ignore_ascii_case(stripped))
                    || exposed
                        .split_once("__")
                        .is_some_and(|(_, suffix)| suffix.eq_ignore_ascii_case(stripped)))
        })
        .collect();
    if !suffix_matches.is_empty() {
        return finalize_live_match(snap, visibility_agent, raw_tool, suffix_matches);
    }

    let orig_matches: Vec<(&String, &ToolTarget)> = mapping
        .iter()
        .filter(|(_, t)| {
            matches_server(t)
                && t.alias_suffix.is_none()
                && t.original_name.eq_ignore_ascii_case(stripped)
        })
        .collect();
    finalize_live_match(snap, visibility_agent, raw_tool, orig_matches)
}

/// Resolves a tool target along with its exposed name tolerantly across the whole mapping.
pub(crate) fn resolve_exposed_tool_in_mapping(
    snap: &ConfigSnapshot,
    visibility_agent: &str,
    mapping: &IndexMap<String, ToolTarget>,
    raw_tool: &str,
) -> ToolResolveOutcome {
    resolve_exposed_tool_in_mapping_filtered(snap, visibility_agent, mapping, None, raw_tool)
}

/// Resolves a tool target tolerantly within a single upstream server's entries without cloning.
pub(crate) fn resolve_exposed_tool_in_server_mapping(
    snap: &ConfigSnapshot,
    visibility_agent: &str,
    mapping: &IndexMap<String, ToolTarget>,
    server: &str,
    raw_tool: &str,
) -> ToolResolveOutcome {
    resolve_exposed_tool_in_mapping_filtered(
        snap,
        visibility_agent,
        mapping,
        Some(server),
        raw_tool,
    )
}

/// Resolves `(catalog_scope, fingerprint)` for loading an upstream's cached catalog.
pub(super) fn resolve_catalog_key(
    snap: &ConfigSnapshot,
    defined_in: &str,
    upstream_name: &str,
    def: &UpstreamDef,
) -> (String, String) {
    let project_ctx = (defined_in != "global")
        .then(|| {
            snap.projects
                .get(defined_in)
                .map(|p| (defined_in, p.data.root.as_str()))
        })
        .flatten();
    let (cat_scope_name, fp_root) = def.effective_runtime_scope(project_ctx);
    let fp = snap
        .catalog_fingerprint_for(cat_scope_name, upstream_name, def, fp_root)
        .to_string();
    (catalog_scope_key(cat_scope_name).to_string(), fp)
}

/// Builds a lightweight tool mapping from cached catalogs without querying `calls` or rebuilding project indexes.
fn build_scope_tool_mapping(
    snap: &ConfigSnapshot,
    store: &ZevanStore,
    project_opt: Option<&str>,
    auto_mode: bool,
    visibility_agent: &str,
    upstream_filter: Option<&str>,
) -> IndexMap<String, ToolTarget> {
    let budget = snap.config.data.tool_name_budget;
    let resolved_upstreams = if auto_mode {
        resolve_auto_mode_upstreams(snap, project_opt)
    } else {
        resolve_effective_upstreams(snap, project_opt)
    };
    let disabled_tools = project_opt
        .and_then(|pid| snap.projects.get(pid))
        .map(|doc| doc.data.disabled_tools.as_slice())
        .unwrap_or(&[]);

    let mut seen_exposed: HashSet<String> =
        [AUTO_USE_PROJECT_TOOL, AUTO_FIND_TOOLS, AUTO_CALL_TOOL]
            .into_iter()
            .map(String::from)
            .chain(resolved_upstreams.keys().cloned())
            .collect();
    let mut entries: Vec<(String, ToolTarget)> = Vec::new();

    for (upstream_name, (defined_in, def)) in resolved_upstreams {
        if let Some(target_srv) = upstream_filter
            && upstream_name != target_srv
        {
            continue;
        }
        if !def.enabled || !is_visible_to_agent(&def.agents, visibility_agent) {
            continue;
        }
        let (catalog_scope, fp) = resolve_catalog_key(snap, &defined_in, &upstream_name, def);
        let Some(cached) = store
            .get_catalog_cached(&upstream_name, &catalog_scope, &fp)
            .ok()
            .flatten()
        else {
            continue;
        };
        for raw_tool in &cached.entry.tools {
            let orig_name = raw_tool.name.as_ref();
            if !is_tool_allowed(&def.tools, orig_name) {
                continue;
            }
            let resolved = resolve_tool_override_names_in_snapshot(
                snap,
                &defined_in,
                &upstream_name,
                orig_name,
                None,
                Some(visibility_agent),
                budget,
            );
            if defined_in != "global"
                && is_project_tool_disabled(
                    disabled_tools,
                    &upstream_name,
                    orig_name,
                    &resolved.effective_name,
                )
            {
                continue;
            }
            if !seen_exposed.insert(resolved.effective_name.clone()) {
                continue;
            }
            entries.push((
                resolved.effective_name,
                ToolTarget {
                    upstream: upstream_name.clone(),
                    original_name: orig_name.to_string(),
                    effective_suffix: resolved.effective_suffix,
                    alias_suffix: resolved.alias_suffix,
                    defined_in: defined_in.clone(),
                },
            ));
        }
    }

    entries.sort_by(|(a_exp, a_t), (b_exp, b_t)| {
        let a_tier = u8::from(a_t.defined_in != "global");
        let b_tier = u8::from(b_t.defined_in != "global");
        a_tier
            .cmp(&b_tier)
            .then_with(|| a_exp.cmp(b_exp))
            .then_with(|| a_t.defined_in.cmp(&b_t.defined_in))
            .then_with(|| a_t.upstream.cmp(&b_t.upstream))
            .then_with(|| a_t.original_name.cmp(&b_t.original_name))
    });
    entries.into_iter().collect()
}

/// Resolves a `zevan__call_tool` target with live permission checks, offloading catalog fallback reads.
pub(crate) async fn resolve_auto_call_target(
    snap: &Arc<ConfigSnapshot>,
    store: &Arc<ZevanStore>,
    view: &SessionView,
    project_opt: Option<&str>,
    auto_mode: bool,
    visibility_agent: &str,
    raw_tool: &str,
) -> ToolResolveOutcome {
    let first = resolve_exposed_tool_in_mapping(snap, visibility_agent, &view.mapping, raw_tool);
    if !matches!(first, ToolResolveOutcome::NotFound) {
        return first;
    }

    let snap_owned = Arc::clone(snap);
    let store_owned = Arc::clone(store);
    let project_owned = project_opt.map(String::from);
    let vis_owned = visibility_agent.to_string();
    let raw_owned = raw_tool.to_string();

    tokio::task::spawn_blocking(move || {
        let hint = extract_upstream_hint(&raw_owned);
        if let Some(ref srv_hint) = hint {
            let scoped = build_scope_tool_mapping(
                &snap_owned,
                &store_owned,
                project_owned.as_deref(),
                auto_mode,
                &vis_owned,
                Some(srv_hint.as_str()),
            );
            if !scoped.is_empty() {
                let res =
                    resolve_exposed_tool_in_mapping(&snap_owned, &vis_owned, &scoped, &raw_owned);
                if !matches!(res, ToolResolveOutcome::NotFound) {
                    return res;
                }
            }
        }
        let full = build_scope_tool_mapping(
            &snap_owned,
            &store_owned,
            project_owned.as_deref(),
            auto_mode,
            &vis_owned,
            None,
        );
        resolve_exposed_tool_in_mapping(&snap_owned, &vis_owned, &full, &raw_owned)
    })
    .await
    .unwrap_or(ToolResolveOutcome::NotFound)
}

/// Loads a single tool definition from its upstream catalog on the blocking thread pool.
pub(crate) async fn load_single_cached_tool_def(
    snap: &Arc<ConfigSnapshot>,
    store: &Arc<ZevanStore>,
    target: &ToolTarget,
    exposed_name: &str,
    visibility_agent: &str,
) -> Option<Tool> {
    let (def, _) = snap.find_upstream(&target.defined_in, &target.upstream)?;
    let (catalog_scope, fp) = resolve_catalog_key(snap, &target.defined_in, &target.upstream, def);

    let store_owned = Arc::clone(store);
    let upstream_owned = target.upstream.clone();
    let cached = tokio::task::spawn_blocking(move || {
        store_owned
            .get_catalog_cached(&upstream_owned, &catalog_scope, &fp)
            .ok()
            .flatten()
    })
    .await
    .ok()??;

    let raw_tool = cached
        .entry
        .tools
        .iter()
        .find(|t| t.name.as_ref() == target.original_name)?;
    let resolved = resolve_tool_override_names_in_snapshot(
        snap,
        &target.defined_in,
        &target.upstream,
        raw_tool.name.as_ref(),
        raw_tool.description.as_deref(),
        Some(visibility_agent),
        snap.config.data.tool_name_budget,
    );
    let mut rewritten = raw_tool.clone();
    rewritten.name = Cow::Owned(exposed_name.to_string());
    rewritten.description = resolved.effective_description.map(Cow::Owned);
    Some(rewritten)
}

/// Re-validates upstream enabled state, client visibility, and tool disable flags against the latest snapshot.
pub(crate) fn validate_tool_target_in_snapshot<'a>(
    snap: &'a ConfigSnapshot,
    target: &ToolTarget,
    visibility_agent: &str,
) -> Result<&'a UpstreamDef, (GatewayErrorCategory, String)> {
    use GatewayErrorCategory::{Permission, Routing};
    let u = target.upstream.as_str();
    let Some((def, _)) = snap.find_upstream(&target.defined_in, u) else {
        return Err((
            Routing,
            format!("upstream `{u}` was removed and cannot be called"),
        ));
    };
    if !def.enabled {
        return Err((
            Permission,
            format!("upstream `{u}` is disabled and cannot be called"),
        ));
    }
    if target.defined_in == "global" {
        if !def.project_scope.is_all() {
            return Err((
                Routing,
                format!("upstream `{u}` is no longer globally exposed and cannot be called"),
            ));
        }
    } else if !def.project_scope.contains_project(&target.defined_in) {
        return Err((
            Routing,
            format!(
                "upstream `{u}` is not bound to project `{}` and cannot be called",
                target.defined_in
            ),
        ));
    }
    if !is_visible_to_agent(&def.agents, visibility_agent) {
        return Err((
            Permission,
            format!("current client is not permitted to access upstream `{u}`"),
        ));
    }
    if !is_tool_allowed(&def.tools, &target.original_name) {
        return Err((
            Permission,
            format!(
                "tool `{}` is disabled in upstream `{u}`",
                target.original_name
            ),
        ));
    }
    if target.defined_in != "global" {
        let pid = target.defined_in.as_str();
        let budget = snap.config.data.tool_name_budget;
        let orig_exposed = format_exposed_tool_name(u, &target.original_name, budget);
        let eff_exposed = format_exposed_tool_name(u, &target.effective_suffix, budget);
        if snap.projects.get(pid).is_some_and(|pdoc| {
            is_project_tool_disabled(
                &pdoc.data.disabled_tools,
                u,
                &target.original_name,
                &orig_exposed,
            ) || is_project_tool_disabled(
                &pdoc.data.disabled_tools,
                u,
                &target.original_name,
                &eff_exposed,
            )
        }) {
            return Err((
                Permission,
                format!(
                    "tool `{}` is disabled in project `{pid}`",
                    target.original_name
                ),
            ));
        }
    }
    Ok(def)
}

/// Parse a scoped resource URI in `<upstream>::<uri>` or `zevan://<upstream>/<uri>` form.
pub(crate) fn parse_scoped_resource_uri(raw_uri: &str) -> Result<(String, String), McpError> {
    if let Some((upstream, inner_uri)) = raw_uri.split_once("::")
        && !upstream.trim().is_empty()
        && !inner_uri.trim().is_empty()
    {
        return Ok((upstream.trim().to_string(), inner_uri.to_string()));
    }
    if let Some(rest) = raw_uri.strip_prefix("zevan://")
        && let Some((upstream, inner_uri)) = rest.split_once('/')
        && !upstream.trim().is_empty()
        && !inner_uri.trim().is_empty()
    {
        return Ok((upstream.trim().to_string(), inner_uri.to_string()));
    }
    Err(McpError::invalid_params(
        format!(
            "resource URI `{raw_uri}` is missing target service prefix (use `<service>::<uri>` or `zevan://<service>/<uri>`)"
        ),
        None,
    ))
}

/// Parse a scoped prompt name in `<upstream>__<prompt>` or `<upstream>::<prompt>` form.
pub(crate) fn parse_scoped_prompt_name(raw_name: &str) -> Result<(String, String), McpError> {
    for sep in ["__", "::"] {
        if let Some((upstream, prompt)) = raw_name.split_once(sep)
            && !upstream.trim().is_empty()
            && !prompt.trim().is_empty()
        {
            return Ok((upstream.trim().to_string(), prompt.to_string()));
        }
    }
    Err(McpError::invalid_params(
        format!(
            "prompt name `{raw_name}` is missing target service prefix (use `<service>__<prompt>`)"
        ),
        None,
    ))
}

/// Resolve an enabled, agent-visible upstream definition for the current session scope.
pub(crate) fn resolve_visible_upstream_for_session<'a>(
    snap: &'a ConfigSnapshot,
    project_id: Option<&str>,
    auto_mode: bool,
    visibility_agent: &str,
    upstream_name: &str,
) -> Option<(String, &'a UpstreamDef)> {
    let upstreams = if auto_mode {
        resolve_auto_mode_upstreams(snap, project_id)
    } else {
        resolve_effective_upstreams(snap, project_id)
    };
    let (defined_in, def) = upstreams.get(upstream_name)?;
    if !def.enabled || !is_visible_to_agent(&def.agents, visibility_agent) {
        return None;
    }
    Some((defined_in.clone(), *def))
}

/// Extracts an optional upstream server prefix hint from an exposed tool name (e.g. `foo__bar` -> `foo`).
pub(crate) fn extract_upstream_hint(raw_tool: &str) -> Option<String> {
    let stripped = strip_client_tool_prefix(raw_tool.trim());
    stripped
        .split_once("__")
        .map(|(srv, _)| srv.trim())
        .filter(|s| !s.is_empty())
        .map(String::from)
}

/// Resolves runtime scope, share scope, and project context, keeping managed upstreams project-agnostic.
pub(crate) fn resolve_upstream_runtime_target<'a>(
    snap: &'a ConfigSnapshot,
    def: &UpstreamDef,
    candidate_project: Option<&'a str>,
) -> (&'a str, ShareScope, Option<&'a str>, Option<&'a str>) {
    if def.is_managed() {
        return ("global", ShareScope::Global, None, None);
    }
    let project_root = candidate_project
        .and_then(|pid| snap.projects.get(pid))
        .map(|p| p.data.root.as_str());
    let (runtime_scope, _) = def.effective_runtime_scope(candidate_project.zip(project_root));
    (
        runtime_scope,
        def.effective_share(),
        candidate_project,
        project_root,
    )
}

/// Extracts plain text error content from a failed `CallToolResult`.
pub(crate) fn extract_tool_error_text(res: &CallToolResult) -> String {
    let mut parts = Vec::new();
    for item in &res.content {
        if let Some(txt) = item.as_text() {
            parts.push(txt.text.as_str());
        }
    }
    if parts.is_empty() {
        "tool returned isError=true".into()
    } else {
        parts.join("\n")
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::{AppConfig, GlobalManifest, ProjectManifest, ProjectScope, VersionedDoc};

    #[test]
    fn validate_tool_target_only_applies_project_disabled_tools_to_project_upstreams() {
        let mut global_ups = IndexMap::new();
        global_ups.insert("g-svc".into(), UpstreamDef::default());
        global_ups.insert(
            "p-svc".into(),
            UpstreamDef {
                project_scope: ProjectScope::selected(["alpha"]),
                ..Default::default()
            },
        );
        let mut projects = IndexMap::new();
        projects.insert(
            "alpha".into(),
            VersionedDoc {
                data: ProjectManifest {
                    name: "Alpha".into(),
                    root: "D:/Projects/alpha".into(),
                    disabled_tools: vec!["g-svc::ping".into(), "p-svc::secret".into()],
                    ..Default::default()
                },
                revision: "r1".into(),
            },
        );
        let snap = ConfigSnapshot {
            config: VersionedDoc {
                data: AppConfig::generate_default(),
                revision: "rc".into(),
            },
            global: VersionedDoc {
                data: GlobalManifest {
                    upstreams: global_ups,
                    ..Default::default()
                },
                revision: "rg".into(),
            },
            projects,
            reload_errors: vec![],
            derived_cache: Default::default(),
        };
        let global_target = ToolTarget {
            defined_in: "global".into(),
            upstream: "g-svc".into(),
            original_name: "ping".into(),
            effective_suffix: "ping".into(),
            alias_suffix: None,
        };
        assert!(validate_tool_target_in_snapshot(&snap, &global_target, "claude-code").is_ok());

        let project_target = ToolTarget {
            defined_in: "alpha".into(),
            upstream: "p-svc".into(),
            original_name: "secret".into(),
            effective_suffix: "secret".into(),
            alias_suffix: None,
        };
        let (category, err) =
            validate_tool_target_in_snapshot(&snap, &project_target, "claude-code").unwrap_err();
        assert_eq!(category, GatewayErrorCategory::Permission);
        assert!(err.contains("is disabled in project `alpha`"), "got: {err}");
    }
}
