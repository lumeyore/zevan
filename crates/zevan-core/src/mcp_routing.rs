//! MCP tool target resolution and real-time safety validation against the latest snapshot.

use indexmap::IndexMap;
use rmcp::ErrorData as McpError;

use crate::{
    config::{ConfigSnapshot, UpstreamDef},
    naming::{
        SessionView, ToolTarget, build_auto_session_view, format_exposed_tool_name,
        is_project_tool_disabled, is_tool_allowed, is_visible_to_agent,
        resolve_auto_mode_upstreams, resolve_effective_upstreams,
    },
    store::ZevanStore,
};

/// Resolves a tool target in order: exact exposed name, alias suffix, then unrenamed original name.
fn resolve_tool_in_mapping(
    mapping: &IndexMap<String, ToolTarget>,
    raw_tool: &str,
) -> Result<Option<ToolTarget>, String> {
    if let Some(exact) = mapping.get(raw_tool) {
        return Ok(Some(exact.clone()));
    }

    let suffix_matches: Vec<(&String, &ToolTarget)> = mapping
        .iter()
        .filter(|(exposed, t)| {
            t.effective_suffix == raw_tool
                || t.alias_suffix.as_deref() == Some(raw_tool)
                || exposed
                    .split_once("__")
                    .is_some_and(|(_, suffix)| suffix == raw_tool)
        })
        .collect();
    let resolved_matches = if !suffix_matches.is_empty() {
        suffix_matches
    } else {
        mapping
            .iter()
            .filter(|(_, t)| t.alias_suffix.is_none() && t.original_name == raw_tool)
            .collect()
    };

    if resolved_matches.len() > 1 {
        let candidates: Vec<&str> = resolved_matches
            .iter()
            .map(|(name, _)| name.as_str())
            .collect();
        return Err(format!(
            "ambiguous tool name `{raw_tool}`; use full exposed tool name: {}",
            candidates.join(", ")
        ));
    }

    Ok(resolved_matches.into_iter().next().map(|(_, t)| t.clone()))
}

/// Resolves a `zevan__call_tool` target, falling back to the latest snapshot view when frozen or delayed.
pub(crate) fn resolve_auto_call_target(
    snap: &ConfigSnapshot,
    store: &ZevanStore,
    view: &SessionView,
    project_opt: Option<&str>,
    visibility_agent: &str,
    raw_tool: &str,
) -> Result<Option<ToolTarget>, String> {
    if let Some(found) = resolve_tool_in_mapping(&view.mapping, raw_tool)? {
        return Ok(Some(found));
    }
    let fresh = build_auto_session_view(snap, store, project_opt, visibility_agent);
    resolve_tool_in_mapping(&fresh.mapping, raw_tool)
}

/// Re-validates upstream enabled state, client visibility, and tool disable flags against the latest snapshot.
pub(crate) fn validate_tool_target_in_snapshot<'a>(
    snap: &'a ConfigSnapshot,
    target: &ToolTarget,
    visibility_agent: &str,
) -> Result<&'a UpstreamDef, String> {
    let Some((def, _)) = snap.find_upstream(&target.defined_in, &target.upstream) else {
        return Err(format!(
            "upstream `{}` was removed and cannot be called",
            target.upstream
        ));
    };
    if !def.enabled {
        return Err(format!(
            "upstream `{}` is disabled and cannot be called",
            target.upstream
        ));
    }
    if !is_visible_to_agent(&def.agents, visibility_agent) {
        return Err(format!(
            "current client is not permitted to access upstream `{}`",
            target.upstream
        ));
    }
    if !is_tool_allowed(&def.tools, &target.original_name) {
        return Err(format!(
            "tool `{}` is disabled in upstream `{}`",
            target.original_name, target.upstream
        ));
    }
    if target.defined_in != "global" {
        let pid = target.defined_in.as_str();
        let budget = snap.config.data.tool_name_budget;
        let orig_exposed =
            format_exposed_tool_name(&target.upstream, &target.original_name, budget);
        let eff_exposed =
            format_exposed_tool_name(&target.upstream, &target.effective_suffix, budget);
        if snap.projects.get(pid).is_some_and(|pdoc| {
            is_project_tool_disabled(
                &pdoc.data.disabled_tools,
                &target.upstream,
                &target.original_name,
                &orig_exposed,
            ) || is_project_tool_disabled(
                &pdoc.data.disabled_tools,
                &target.upstream,
                &target.original_name,
                &eff_exposed,
            )
        }) {
            return Err(format!(
                "tool `{}` is disabled in project `{pid}`",
                target.original_name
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

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::{AppConfig, GlobalManifest, ProjectManifest, VersionedDoc};

    #[test]
    fn validate_tool_target_only_applies_project_disabled_tools_to_project_upstreams() {
        let mut global_ups = IndexMap::new();
        global_ups.insert("g-svc".into(), UpstreamDef::default());
        let mut proj_ups = IndexMap::new();
        proj_ups.insert("p-svc".into(), UpstreamDef::default());
        let mut projects = IndexMap::new();
        projects.insert(
            "alpha".into(),
            VersionedDoc {
                data: ProjectManifest {
                    name: "Alpha".into(),
                    root: "D:/Projects/alpha".into(),
                    disabled_tools: vec!["g-svc::ping".into(), "p-svc::secret".into()],
                    upstreams: proj_ups,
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
        let err =
            validate_tool_target_in_snapshot(&snap, &project_target, "claude-code").unwrap_err();
        assert!(err.contains("is disabled in project `alpha`"), "got: {err}");
    }
}
