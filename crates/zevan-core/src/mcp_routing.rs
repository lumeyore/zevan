//! MCP tool target resolution and real-time safety validation against the latest snapshot.

use indexmap::IndexMap;
use rmcp::{ErrorData as McpError, model::CallToolResult};

use crate::{
    config::{ConfigSnapshot, ShareScope, UpstreamDef, catalog_scope_key},
    naming::{
        SessionView, ToolTarget, build_auto_session_view, build_session_view,
        format_exposed_tool_name, is_project_tool_disabled, is_tool_allowed, is_visible_to_agent,
        resolve_auto_mode_upstreams, resolve_effective_upstreams,
    },
    store::ZevanStore,
    tool_overrides::resolve_tool_override_names_in_snapshot,
    tool_search::strip_client_tool_prefix,
};

fn finalize_single_match(
    raw_tool: &str,
    matches: Vec<(&String, &ToolTarget)>,
) -> Result<Option<ToolTarget>, String> {
    if matches.len() > 1 {
        let candidates: Vec<&str> = matches.iter().map(|(name, _)| name.as_str()).collect();
        return Err(format!(
            "ambiguous tool name `{raw_tool}`; use full exposed tool name: {}",
            candidates.join(", ")
        ));
    }
    Ok(matches.into_iter().next().map(|(_, t)| t.clone()))
}

/// Resolves a tool target tolerantly: exact name, case-insensitive, client-prefixed suffix, alias/suffix, then original name.
pub(crate) fn resolve_tool_in_mapping(
    mapping: &IndexMap<String, ToolTarget>,
    raw_tool: &str,
) -> Result<Option<ToolTarget>, String> {
    if let Some(exact) = mapping.get(raw_tool) {
        return Ok(Some(exact.clone()));
    }

    let stripped = strip_client_tool_prefix(raw_tool);
    if stripped != raw_tool
        && let Some(exact) = mapping.get(stripped)
    {
        return Ok(Some(exact.clone()));
    }

    // Case-insensitive exact exposed name match (also after stripping common gateway prefixes).
    let ci_exact: Vec<(&String, &ToolTarget)> = mapping
        .iter()
        .filter(|(exposed, _)| {
            exposed.eq_ignore_ascii_case(raw_tool) || exposed.eq_ignore_ascii_case(stripped)
        })
        .collect();
    if !ci_exact.is_empty() {
        return finalize_single_match(raw_tool, ci_exact);
    }

    // Arbitrary client-prefixed suffix match (e.g. `mcp__mygateway__github__search_code`).
    let raw_lower = raw_tool.to_ascii_lowercase();
    let prefixed_matches: Vec<(&String, &ToolTarget)> = mapping
        .iter()
        .filter(|(exposed, _)| {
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
        return finalize_single_match(raw_tool, prefixed_matches);
    }

    // Exact or case-insensitive suffix / alias match.
    let suffix_matches: Vec<(&String, &ToolTarget)> = mapping
        .iter()
        .filter(|(exposed, t)| {
            t.effective_suffix.eq_ignore_ascii_case(stripped)
                || t.alias_suffix
                    .as_deref()
                    .is_some_and(|a| a.eq_ignore_ascii_case(stripped))
                || exposed
                    .split_once("__")
                    .is_some_and(|(_, suffix)| suffix.eq_ignore_ascii_case(stripped))
        })
        .collect();
    if !suffix_matches.is_empty() {
        return finalize_single_match(raw_tool, suffix_matches);
    }

    let orig_matches: Vec<(&String, &ToolTarget)> = mapping
        .iter()
        .filter(|(_, t)| t.alias_suffix.is_none() && t.original_name.eq_ignore_ascii_case(stripped))
        .collect();
    finalize_single_match(raw_tool, orig_matches)
}

/// Resolves a `zevan__call_tool` target, falling back to the latest snapshot view when frozen or delayed.
pub(crate) fn resolve_auto_call_target(
    snap: &ConfigSnapshot,
    store: &ZevanStore,
    view: &SessionView,
    project_opt: Option<&str>,
    auto_mode: bool,
    visibility_agent: &str,
    raw_tool: &str,
) -> Result<Option<ToolTarget>, String> {
    if let Some(found) = resolve_tool_in_mapping(&view.mapping, raw_tool)? {
        return Ok(Some(found));
    }
    let fresh = if auto_mode {
        build_auto_session_view(snap, store, project_opt, visibility_agent)
    } else {
        build_session_view(snap, store, project_opt, visibility_agent)
    };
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
    if target.defined_in == "global" {
        if !def.project_scope.is_all() {
            return Err(format!(
                "upstream `{}` is no longer globally exposed and cannot be called",
                target.upstream
            ));
        }
    } else if !def.project_scope.contains_project(&target.defined_in) {
        return Err(format!(
            "upstream `{}` is not bound to project `{}` and cannot be called",
            target.upstream, target.defined_in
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

/// Diagnostic breakdown explaining why a tool call was blocked or missing.
pub(crate) struct BlockedToolDiagnosis {
    pub project: Option<String>,
    pub upstream: String,
    pub tool: String,
    pub reason: String,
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
        let project_ctx = (defined_in != "global")
            .then(|| {
                snapshot
                    .projects
                    .get(defined_in)
                    .map(|p| (defined_in.as_str(), p.data.root.as_str()))
            })
            .flatten();
        let (cat_scope_name, fp_root) = def.effective_runtime_scope(project_ctx);
        let catalog_scope = catalog_scope_key(cat_scope_name);
        let fp = snapshot.catalog_fingerprint_for(cat_scope_name, uname, def, fp_root);
        let catalog_opt = store
            .get_catalog_cached(uname, catalog_scope, &fp)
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
            let proj = (defined_in != "global").then(|| defined_in.clone());
            if !def.enabled {
                return BlockedToolDiagnosis {
                    project: proj,
                    upstream: uname.clone(),
                    tool: orig_name,
                    reason: format!("Upstream service `{uname}` is disabled"),
                };
            }
            if !is_visible_to_agent(&def.agents, visibility_agent) {
                return BlockedToolDiagnosis {
                    project: proj,
                    upstream: uname.clone(),
                    tool: orig_name,
                    reason: format!("Current client is not permitted to access upstream `{uname}`"),
                };
            }
            if !is_tool_allowed(&def.tools, &orig_name) {
                let reason =
                    format!("Tool `{orig_name}` is blocked by upstream `{uname}` filter rules");
                return BlockedToolDiagnosis {
                    project: proj,
                    upstream: uname.clone(),
                    tool: orig_name,
                    reason,
                };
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
                let reason = format!("Tool `{orig_name}` is disabled in project `{defined_in}`");
                return BlockedToolDiagnosis {
                    project: proj,
                    upstream: uname.clone(),
                    tool: orig_name,
                    reason,
                };
            }
            if matched_old_renamed {
                let reason = format!(
                    "Tool `{raw_tool}` was renamed to `{effective_name}`; call the new name instead"
                );
                return BlockedToolDiagnosis {
                    project: proj,
                    upstream: uname.clone(),
                    tool: orig_name,
                    reason,
                };
            }
            if !in_catalog {
                let reason = format!("Tool `{orig_name}` does not exist in upstream `{uname}`");
                return BlockedToolDiagnosis {
                    project: proj,
                    upstream: uname.clone(),
                    tool: orig_name,
                    reason,
                };
            }
        }
    }

    if let Some((srv, tl)) = raw_tool.split_once("__")
        && !srv.is_empty()
        && !tl.is_empty()
        && let Some(def) = snapshot.global.data.upstreams.get(srv)
    {
        if !auto_mode && session_project.is_some() && def.project_scope.is_all() {
            return BlockedToolDiagnosis {
                project: session_project.map(String::from),
                upstream: srv.to_string(),
                tool: tl.to_string(),
                reason: format!(
                    "Project-isolated session cannot call global service `{srv}` tool `{tl}`"
                ),
            };
        }
        if def.project_scope.is_unassigned() {
            return BlockedToolDiagnosis {
                project: session_project.map(String::from),
                upstream: srv.to_string(),
                tool: tl.to_string(),
                reason: format!("Service `{srv}` is unassigned and not exposed to clients"),
            };
        }
        if def.project_scope.is_selected() {
            let owners = def.project_scope.projects.join(", ");
            return BlockedToolDiagnosis {
                project: session_project.map(String::from),
                upstream: srv.to_string(),
                tool: tl.to_string(),
                reason: format!(
                    "Owning project(s) `{owners}` not active or not permitted to call `{raw_tool}`"
                ),
            };
        }
    }

    BlockedToolDiagnosis {
        project: session_project.map(String::from),
        upstream: String::new(),
        tool: raw_tool.to_string(),
        reason: format!("Tool `{raw_tool}` not found or not permitted"),
    }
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
        let err =
            validate_tool_target_in_snapshot(&snap, &project_target, "claude-code").unwrap_err();
        assert!(err.contains("is disabled in project `alpha`"), "got: {err}");
    }
}
