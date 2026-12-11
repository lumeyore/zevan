//! Per-server on-demand tool folding, service proxy builders, and schema validation.

mod format;
mod pinned;
mod query;
mod schema;

use std::{
    collections::{BTreeMap, HashSet},
    sync::{Arc, OnceLock},
};

use rmcp::model::Tool;
use serde_json::{Map, Value, json};

use crate::{
    config::{
        AppConfig, ConfigSnapshot, ToolsModeOverride, UpstreamDef, is_on_demand_discovery_enabled,
        should_fold_service_tools,
    },
    naming::{
        AUTO_CALL_TOOL, AUTO_USE_PROJECT_TOOL, SessionView, is_project_tool_disabled,
        is_tool_allowed,
    },
    naming_prompt::{
        build_auto_routing_rules_text, extract_upstream_capability_summary, sanitize_for_prompt,
    },
    store::{CachedCatalog, CatalogEntry, canonicalize_json_object, canonicalize_tool_in_place},
    tool_overrides::{
        ResolvedToolOverride, ServiceTokenTotals, estimate_tool_schema_tokens,
        estimate_tool_tokens_with_schema, resolve_tool_override_with_schema_tokens_in_snapshot,
    },
};

#[cfg(test)]
pub(crate) use self::format::format_auto_project_tools_summary;
pub(crate) use self::{
    format::{
        ProxyCatalogEntry, format_auto_project_tools_summary_async, format_schema_batch_response,
        format_service_directory, format_service_directory_with_exposed,
    },
    pinned::{
        MAX_EXPOSED_TOOLS, MAX_RECOMMENDED_PINS, MIN_RECOMMENDED_CALLS_30D,
        build_effective_pinned_set, canonicalize_pinned_tools, deserialize_pinned_tools,
        effective_scope_pinned_tools, filter_global_pinned_tools, filter_project_pinned_tools,
        format_pinned_tool_id, is_tool_pinned_in_scope, remove_pinned_tools_for_upstream,
        validate_and_canonicalize_pinned_tools,
    },
    query::{
        CALL_TOOL_SUGGESTION_LIMIT, format_tool_suggestions_hint, parse_tolerant_call_arguments,
        strip_client_tool_prefix, suggest_closest_tools,
    },
    schema::validate_tool_arguments,
};

/// Returns whether an upstream tool explicitly opts out of on-demand folding via `_meta`.
pub(crate) fn is_always_load_tool(tool: &Tool) -> bool {
    let Some(ref meta) = tool.meta else {
        return false;
    };
    meta.0
        .get("anthropic/alwaysLoad")
        .and_then(Value::as_bool)
        .unwrap_or(false)
        || meta
            .0
            .get("antigravity/alwaysLoad")
            .and_then(Value::as_bool)
            .unwrap_or(false)
}

/// Builds the deterministic English tool-mode declaration prepended to session `instructions`.
pub(crate) fn build_tool_mode_declaration(
    cfg: &AppConfig,
    tools_override: ToolsModeOverride,
    client_id: Option<&str>,
) -> String {
    if is_on_demand_discovery_enabled(cfg, tools_override, client_id) {
        format!(
            "[Zevan Tool Mode] per-server folding: servers with more than {} tools are exposed as one proxy tool (`<server>`); invoke it directly with action \"call\" when catalog parameter signatures are clear, or use action \"schema\" for full parameter details.",
            cfg.on_demand_tool_threshold
        )
    } else {
        "[Zevan Tool Mode] full exposure: all visible tools are exposed directly with complete parameter schemas.".to_string()
    }
}

/// Prepends the tool-mode declaration as the first paragraph of session `instructions`.
pub(crate) fn prepend_tool_mode_instructions(
    mode_banner: String,
    existing: Option<String>,
) -> Option<String> {
    match existing {
        Some(rest) if !rest.trim().is_empty() => Some(format!("{mode_banner}\n\n{rest}")),
        _ => Some(mode_banner),
    }
}

/// Resolves a concise single-line service purpose summary for proxy descriptions and directories.
pub(crate) fn resolve_service_summary(
    snap: &ConfigSnapshot,
    upstream_name: &str,
    catalog: Option<&CatalogEntry>,
) -> String {
    let def = snap.global.data.upstreams.get(upstream_name);
    let distinct_title = def
        .and_then(|d| d.title.as_deref())
        .map(|t| sanitize_for_prompt(t, 64))
        .filter(|t| !t.is_empty() && !t.eq_ignore_ascii_case(upstream_name));
    let summary = extract_upstream_capability_summary(
        upstream_name,
        distinct_title.as_deref(),
        def.and_then(|d| d.description.as_deref()),
        catalog,
    );
    if !summary.is_empty() {
        return summary;
    }
    distinct_title.unwrap_or_default()
}

/// Returns the canonical static inputSchema shared by all per-server proxy tools (Section 3.3).
pub(crate) fn build_service_proxy_schema() -> Arc<Map<String, Value>> {
    static PROXY_SCHEMA: OnceLock<Arc<Map<String, Value>>> = OnceLock::new();
    PROXY_SCHEMA
        .get_or_init(|| {
            let raw = json!({
                "type": "object",
                "properties": {
                    "action": {
                        "type": "string",
                        "enum": ["schema", "call"]
                    },
                    "tools": {
                        "type": "array",
                        "items": { "type": "string" }
                    },
                    "tool": {
                        "type": "string"
                    },
                    "arguments": {
                        "type": "object"
                    }
                },
                "required": ["action"]
            });
            let map = raw.as_object().cloned().unwrap_or_default();
            Arc::new(canonicalize_json_object(&map))
        })
        .clone()
}

/// Builds a single service proxy `Tool` whose name equals the service name.
pub(crate) fn build_service_proxy_tool(
    upstream_name: &str,
    service_summary: &str,
    entries: &[ProxyCatalogEntry<'_>],
    exposed_directly: &[&str],
) -> Tool {
    let desc =
        format_service_directory_with_exposed(service_summary, entries, exposed_directly, true);
    Tool::new(
        upstream_name.to_string(),
        desc,
        build_service_proxy_schema(),
    )
}

/// Builds the project-switching meta-tool definition for `/gateway` auto-routing mode.
pub(crate) fn build_auto_use_project_tool(project_index: &str) -> Tool {
    let desc = build_auto_routing_rules_text(project_index);
    let schema_val = json!({
        "type": "object",
        "properties": {
            "project": {
                "type": ["string", "null"],
                "description": "Target project ID (case-insensitive match against registered project IDs); pass \"\" or null to unmount the active project and return to global-only mode"
            }
        },
        "additionalProperties": false
    });
    let schema = Arc::new(schema_val.as_object().cloned().unwrap_or_default());
    let mut tool = Tool::new(AUTO_USE_PROJECT_TOOL, desc, schema);
    canonicalize_tool_in_place(&mut tool);
    tool
}

/// Builds the fallback-only & cross-project meta-tool `zevan__call_tool` for `/gateway` auto-routing mode.
pub(crate) fn build_auto_call_tool_meta() -> Tool {
    let desc = "Fallback-only tool caller and schema loader. Always invoke a service's own tool (`<server>` proxy or `<server>__<tool>` native) directly when it is visible in `tools/list`. Use `zevan__call_tool` only as a fallback when your client does not refresh `tools/list` after `zevan__use_project` (or when binding/calling a project tool in one step via `project`). Pass `action: \"call\"` (default) to execute or `action: \"schema\"` to inspect full parameter details.";
    let schema_val = json!({
        "type": "object",
        "properties": {
            "action": {
                "type": "string",
                "enum": ["call", "schema"],
                "description": "Operation to perform: \"call\" (default) executes the tool; \"schema\" loads its complete description and inputSchema"
            },
            "tool": {
                "type": "string",
                "description": "Exposed tool name (for example filesystem__read_file), alias, or unambiguous short tool name"
            },
            "arguments": {
                "type": "object",
                "description": "Argument object forwarded to the target tool when action is \"call\"; defaults to an empty object"
            },
            "project": {
                "type": ["string", "null"],
                "description": "Optional target project ID: a non-empty ID activates/switches to that project before executing; \"\" unmounts back to global-only mode; omit or pass null to keep the current binding"
            }
        },
        "required": ["tool"],
        "additionalProperties": false
    });
    let schema = Arc::new(schema_val.as_object().cloned().unwrap_or_default());
    let mut tool = Tool::new(AUTO_CALL_TOOL, desc, schema);
    canonicalize_tool_in_place(&mut tool);
    tool
}

/// Applies per-server on-demand folding and mode declaration to a constructed `SessionView`.
///
/// Ordering is strictly preserved: built-in meta-tools first (in `/gateway` auto mode only),
/// followed by global services sorted by service name, followed by project services sorted by
/// service name. `alwaysLoad` tools stay native and are excluded from the per-service threshold.
pub(crate) fn maybe_fold_session_view(
    mut view: SessionView,
    snap: &ConfigSnapshot,
    tools_override: ToolsModeOverride,
    client_id: Option<&str>,
    service_summaries: &BTreeMap<String, String>,
) -> SessionView {
    let mode_banner = build_tool_mode_declaration(&snap.config.data, tools_override, client_id);
    view.instructions = prepend_tool_mode_instructions(mode_banner, view.instructions);

    if !is_on_demand_discovery_enabled(&snap.config.data, tools_override, client_id) {
        view.on_demand = false;
        view.proxy_upstreams.clear();
        return view;
    }

    let original_tools = std::mem::take(&mut view.tools);
    let mut meta_tools: Vec<Tool> = Vec::new();
    let mut upstream_tools: Vec<Tool> = Vec::with_capacity(original_tools.len());
    let mut grouped: BTreeMap<(u8, String), Vec<usize>> = BTreeMap::new();

    for tool in original_tools {
        if let Some(target) = view.mapping.get(tool.name.as_ref()) {
            let tier = u8::from(target.defined_in != "global");
            let idx = upstream_tools.len();
            grouped
                .entry((tier, target.upstream.clone()))
                .or_default()
                .push(idx);
            upstream_tools.push(tool);
        } else {
            meta_tools.push(tool);
        }
    }

    let mut exposed_tools: Vec<Tool> = Vec::with_capacity(meta_tools.len() + grouped.len() * 2);
    exposed_tools.extend(meta_tools);

    let mut proxy_upstreams: HashSet<String> = HashSet::new();
    for ((_tier, upstream_name), mut srv_indices) in grouped {
        srv_indices.sort_by(|&a, &b| {
            upstream_tools[a]
                .name
                .as_ref()
                .cmp(upstream_tools[b].name.as_ref())
        });

        let non_always_load_count = srv_indices
            .iter()
            .filter(|&&idx| !is_always_load_tool(&upstream_tools[idx]))
            .count();

        if should_fold_service_tools(
            &snap.config.data,
            non_always_load_count,
            tools_override,
            client_id,
        ) {
            let mut directly_exposed: Vec<usize> = Vec::new();
            let mut folded_remaining: Vec<usize> = Vec::with_capacity(srv_indices.len());
            for idx in &srv_indices {
                let tool = &upstream_tools[*idx];
                let pinned = view.mapping.get(tool.name.as_ref()).is_some_and(|target| {
                    is_tool_pinned_in_scope(
                        snap,
                        &target.defined_in,
                        &target.upstream,
                        &target.original_name,
                    )
                });
                if is_always_load_tool(tool) || pinned {
                    directly_exposed.push(*idx);
                } else {
                    folded_remaining.push(*idx);
                }
            }
            if !folded_remaining.is_empty() {
                let entries: Vec<ProxyCatalogEntry<'_>> = folded_remaining
                    .iter()
                    .filter_map(|&idx| {
                        let tool = &upstream_tools[idx];
                        let target = view.mapping.get(tool.name.as_ref())?;
                        Some(ProxyCatalogEntry::from_tool(tool, target))
                    })
                    .collect();
                let direct_names: Vec<&str> = directly_exposed
                    .iter()
                    .map(|&idx| upstream_tools[idx].name.as_ref())
                    .collect();
                let summary = service_summaries
                    .get(&upstream_name)
                    .map(String::as_str)
                    .unwrap_or("");
                exposed_tools.push(build_service_proxy_tool(
                    &upstream_name,
                    summary,
                    &entries,
                    &direct_names,
                ));
                proxy_upstreams.insert(upstream_name);
            }
            exposed_tools.extend(
                directly_exposed
                    .into_iter()
                    .map(|idx| upstream_tools[idx].clone()),
            );
        } else {
            // Expose all tools natively in deterministic exposed-name order
            exposed_tools.extend(
                srv_indices
                    .into_iter()
                    .map(|idx| upstream_tools[idx].clone()),
            );
        }
    }

    view.tools = exposed_tools;
    view.searchable_tools = Some(upstream_tools);
    view.proxy_upstreams = proxy_upstreams;
    view.on_demand = true;
    view
}

/// Lightweight descriptor of one enabled tool for computing actual exposed service tokens.
pub(crate) struct ServiceExposedToolInput<'a> {
    pub exposed_name: &'a str,
    pub short_name: &'a str,
    pub original_name: &'a str,
    pub effective_description: Option<&'a str>,
    pub raw_tool: &'a Tool,
    pub native_tokens: usize,
    pub pinned: bool,
}

fn service_proxy_schema_tokens() -> usize {
    static PROXY_SCHEMA_TOKENS: OnceLock<usize> = OnceLock::new();
    *PROXY_SCHEMA_TOKENS.get_or_init(|| {
        let dummy = Tool::new("", "", build_service_proxy_schema());
        estimate_tool_schema_tokens(&dummy)
    })
}

/// Computes `(exposed_tool_count, estimated_tokens)` for one service under the requested mode override.
pub(crate) fn estimate_service_exposed_stats(
    snap: &ConfigSnapshot,
    upstream_name: &str,
    service_summary: &str,
    enabled_tools: &[ServiceExposedToolInput<'_>],
    tools_override: ToolsModeOverride,
    client_id: Option<&str>,
) -> (usize, usize) {
    let mut non_always_load_count = 0usize;
    let mut direct_tokens = 0usize;
    let mut direct_names: Vec<&str> = Vec::new();
    let mut folded_entries: Vec<ProxyCatalogEntry<'_>> = Vec::new();
    let mut total_native_tokens = 0usize;

    for item in enabled_tools {
        total_native_tokens += item.native_tokens;
        let is_always = is_always_load_tool(item.raw_tool);
        if !is_always {
            non_always_load_count += 1;
        }
        if is_always || item.pinned {
            direct_tokens += item.native_tokens;
            direct_names.push(item.exposed_name);
        } else {
            let (read_only, destructive) = format::tool_annotation_flags(item.raw_tool);
            folded_entries.push(ProxyCatalogEntry {
                short_name: item.short_name,
                original_name: item.original_name,
                description: item.effective_description,
                input_schema: Some(item.raw_tool.input_schema.as_ref()),
                read_only,
                destructive,
            });
        }
    }

    if should_fold_service_tools(
        &snap.config.data,
        non_always_load_count,
        tools_override,
        client_id,
    ) {
        if folded_entries.is_empty() {
            (direct_names.len(), direct_tokens)
        } else {
            let desc = format_service_directory_with_exposed(
                service_summary,
                &folded_entries,
                &direct_names,
                true,
            );
            let proxy_tokens = estimate_tool_tokens_with_schema(
                upstream_name,
                Some(desc.as_str()),
                service_proxy_schema_tokens(),
            );
            (1 + direct_names.len(), direct_tokens + proxy_tokens)
        }
    } else {
        (enabled_tools.len(), total_native_tokens)
    }
}

/// Computes the actual `tools/list` token estimate for one service under current config.
///
/// Mirrors `maybe_fold_session_view`: when `onDemandToolDiscovery` is enabled and non-`alwaysLoad`
/// tools exceed `onDemandToolThreshold`, returns proxy tool tokens plus native pinned/`alwaysLoad` tokens;
/// otherwise returns the sum of all native tool tokens.
pub(crate) fn estimate_service_exposed_tokens(
    snap: &ConfigSnapshot,
    upstream_name: &str,
    service_summary: &str,
    enabled_tools: &[ServiceExposedToolInput<'_>],
    client_id: Option<&str>,
) -> usize {
    estimate_service_exposed_stats(
        snap,
        upstream_name,
        service_summary,
        enabled_tools,
        ToolsModeOverride::Auto,
        client_id,
    )
    .1
}

/// Single evaluated tool entry produced alongside exposed service token totals.
pub(crate) struct EvaluatedCatalogTool<'a> {
    pub raw_tool: &'a Tool,
    pub allowed: bool,
    pub project_disabled: bool,
    pub pinned: bool,
    pub resolved: ResolvedToolOverride,
}

/// Evaluates all catalog tools and computes actual exposed and original token totals in a single pass.
pub(crate) fn evaluate_service_catalog_tools<'a>(
    snap: &ConfigSnapshot,
    scope: &str,
    upstream_name: &str,
    def: &UpstreamDef,
    catalog: Option<&'a CachedCatalog>,
    client_id: Option<&str>,
) -> (Vec<EvaluatedCatalogTool<'a>>, ServiceTokenTotals) {
    let Some(cat) = catalog else {
        return (Vec::new(), ServiceTokenTotals::default());
    };
    let budget = snap.config.data.tool_name_budget;
    let disabled_tools = if scope == "global" {
        &[][..]
    } else {
        snap.projects
            .get(scope)
            .map(|p| p.data.disabled_tools.as_slice())
            .unwrap_or(&[])
    };
    let pinned_set = build_effective_pinned_set(snap, scope);

    let mut evaluated = Vec::with_capacity(cat.entry.tools.len());
    let mut totals = ServiceTokenTotals::default();
    for (tool, &schema_tokens) in cat.entry.tools.iter().zip(cat.schema_tokens.iter()) {
        let orig = tool.name.as_ref();
        let allowed = is_tool_allowed(&def.tools, orig);
        let resolved = resolve_tool_override_with_schema_tokens_in_snapshot(
            snap,
            scope,
            upstream_name,
            orig,
            tool.description.as_deref(),
            schema_tokens,
            client_id,
            budget,
        );
        let project_disabled = scope != "global"
            && is_project_tool_disabled(
                disabled_tools,
                upstream_name,
                orig,
                &resolved.effective_name,
            );
        let pinned = pinned_set.contains(format_pinned_tool_id(upstream_name, orig).as_str());
        if allowed && !project_disabled {
            totals.original_estimated_tokens += resolved.original_estimated_tokens;
            totals.enabled_tool_count += 1;
        }
        evaluated.push(EvaluatedCatalogTool {
            raw_tool: tool,
            allowed,
            project_disabled,
            pinned,
            resolved,
        });
    }

    let inputs: Vec<ServiceExposedToolInput<'_>> = evaluated
        .iter()
        .filter(|item| item.allowed && !item.project_disabled)
        .map(|item| ServiceExposedToolInput {
            exposed_name: item.resolved.effective_name.as_str(),
            short_name: item.resolved.effective_suffix.as_str(),
            original_name: item.resolved.original_name.as_str(),
            effective_description: item.resolved.effective_description.as_deref(),
            raw_tool: item.raw_tool,
            native_tokens: item.resolved.estimated_tokens,
            pinned: item.pinned,
        })
        .collect();
    let summary = resolve_service_summary(snap, upstream_name, Some(&cat.entry));
    totals.estimated_tokens =
        estimate_service_exposed_tokens(snap, upstream_name, &summary, &inputs, client_id);
    (evaluated, totals)
}

/// Computes actual exposed and original enabled tool token totals for a service from its cached catalog.
pub(crate) fn compute_exposed_service_token_totals(
    snap: &ConfigSnapshot,
    scope: &str,
    upstream_name: &str,
    def: &UpstreamDef,
    catalog: Option<&CachedCatalog>,
    client_id: Option<&str>,
) -> ServiceTokenTotals {
    evaluate_service_catalog_tools(snap, scope, upstream_name, def, catalog, client_id).1
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use indexmap::IndexMap;
    use rmcp::model::Tool;
    use serde_json::{Map, Value, json};

    use super::*;
    use crate::{
        config::{
            AppConfig, ConfigSnapshot, GlobalManifest, ProjectManifest, ProjectScope,
            ToolsModeOverride, UpstreamDef, VersionedDoc,
        },
        naming::{SessionView, ToolTarget},
    };

    fn mk_schema() -> Arc<Map<String, Value>> {
        Arc::new(
            json!({
                "type": "object",
                "properties": { "q": { "type": "string" } }
            })
            .as_object()
            .cloned()
            .unwrap(),
        )
    }

    fn mk_tool(name: &str, desc: &str, always_key: Option<&str>) -> Tool {
        let mut t = Tool::new(name.to_string(), desc.to_string(), mk_schema());
        if let Some(key) = always_key {
            t.meta = serde_json::from_value(json!({ key: true })).ok();
        }
        t
    }

    fn mk_target(defined_in: &str, upstream: &str, orig: &str) -> ToolTarget {
        ToolTarget {
            defined_in: defined_in.into(),
            upstream: upstream.into(),
            original_name: orig.into(),
            effective_suffix: orig.into(),
            alias_suffix: None,
        }
    }

    fn mk_snapshot(on_demand: bool, threshold: usize, servers: &[(&str, bool)]) -> ConfigSnapshot {
        let mut cfg = AppConfig::generate_default();
        cfg.on_demand_tool_discovery = on_demand;
        cfg.on_demand_tool_threshold = threshold;
        let mut upstreams = IndexMap::new();
        for (idx, &(name, is_project)) in servers.iter().enumerate() {
            let mut def = UpstreamDef::test_http(&format!("http://127.0.0.1:{}/mcp", 19500 + idx));
            if is_project {
                def.project_scope = ProjectScope::selected(["alpha"]);
            }
            upstreams.insert(name.to_string(), def);
        }
        ConfigSnapshot {
            config: VersionedDoc {
                data: cfg,
                revision: "rc".into(),
            },
            global: VersionedDoc {
                data: GlobalManifest {
                    upstreams,
                    ..Default::default()
                },
                revision: "rg".into(),
            },
            projects: IndexMap::from([(
                "alpha".into(),
                VersionedDoc {
                    data: ProjectManifest {
                        name: "Alpha".into(),
                        root: "/srv/alpha".into(),
                        ..Default::default()
                    },
                    revision: "rp".into(),
                },
            )]),
            reload_errors: Vec::new(),
            derived_cache: Default::default(),
        }
    }

    #[test]
    fn per_service_folding_boundary_table_with_always_load_exclusion() {
        struct Case {
            label: &'static str,
            on_demand_cfg: bool,
            override_mode: ToolsModeOverride,
            regular_count: usize,
            always_load_count: usize,
            expect_proxy: bool,
            expect_exposed_len: usize,
        }

        let cases = [
            Case {
                label: "8 regular, 0 alwaysLoad => all 8 native",
                on_demand_cfg: true,
                override_mode: ToolsModeOverride::Auto,
                regular_count: 8,
                always_load_count: 0,
                expect_proxy: false,
                expect_exposed_len: 8,
            },
            Case {
                label: "9 regular, 0 alwaysLoad => 1 proxy",
                on_demand_cfg: true,
                override_mode: ToolsModeOverride::Auto,
                regular_count: 9,
                always_load_count: 0,
                expect_proxy: true,
                expect_exposed_len: 1,
            },
            Case {
                label: "8 regular + 1 alwaysLoad (9 total) => all 9 native",
                on_demand_cfg: true,
                override_mode: ToolsModeOverride::Auto,
                regular_count: 8,
                always_load_count: 1,
                expect_proxy: false,
                expect_exposed_len: 9,
            },
            Case {
                label: "9 regular + 1 alwaysLoad (10 total) => 1 proxy + 1 native alwaysLoad",
                on_demand_cfg: true,
                override_mode: ToolsModeOverride::Auto,
                regular_count: 9,
                always_load_count: 1,
                expect_proxy: true,
                expect_exposed_len: 2,
            },
            Case {
                label: "0 regular + 10 alwaysLoad => all 10 native, no proxy",
                on_demand_cfg: true,
                override_mode: ToolsModeOverride::Auto,
                regular_count: 0,
                always_load_count: 10,
                expect_proxy: false,
                expect_exposed_len: 10,
            },
            Case {
                label: "onDemand=false => full exposure even with 12 tools",
                on_demand_cfg: false,
                override_mode: ToolsModeOverride::Auto,
                regular_count: 12,
                always_load_count: 0,
                expect_proxy: false,
                expect_exposed_len: 12,
            },
            Case {
                label: "?tools=all overrides onDemand=true => full exposure",
                on_demand_cfg: true,
                override_mode: ToolsModeOverride::All,
                regular_count: 12,
                always_load_count: 0,
                expect_proxy: false,
                expect_exposed_len: 12,
            },
            Case {
                label: "?tools=on-demand overrides onDemand=false => proxy folding",
                on_demand_cfg: false,
                override_mode: ToolsModeOverride::OnDemand,
                regular_count: 9,
                always_load_count: 1,
                expect_proxy: true,
                expect_exposed_len: 2,
            },
        ];

        for c in cases {
            let snap = mk_snapshot(c.on_demand_cfg, 8, &[("svc", false)]);
            let mut tools = Vec::new();
            let mut mapping = IndexMap::new();
            for i in 0..c.always_load_count {
                let orig = format!("pin_{i:02}");
                let exp = format!("svc__{orig}");
                let key = if i % 2 == 0 {
                    "anthropic/alwaysLoad"
                } else {
                    "antigravity/alwaysLoad"
                };
                mapping.insert(exp.clone(), mk_target("global", "svc", &orig));
                tools.push(mk_tool(&exp, "Pinned tool.", Some(key)));
            }
            for i in 0..c.regular_count {
                let orig = format!("op_{i:02}");
                let exp = format!("svc__{orig}");
                mapping.insert(exp.clone(), mk_target("global", "svc", &orig));
                tools.push(mk_tool(&exp, "Regular tool.", None));
            }

            let base = SessionView {
                tools,
                mapping,
                instructions: None,
                auto_project_index: None,
                searchable_tools: None,
                proxy_upstreams: HashSet::new(),
                on_demand: false,
                source_stamp: None,
            };
            let summaries = BTreeMap::from([("svc".into(), "Service summary.".into())]);
            let folded = maybe_fold_session_view(base, &snap, c.override_mode, None, &summaries);

            assert_eq!(
                folded.proxy_upstreams.contains("svc"),
                c.expect_proxy,
                "case `{}` proxy flag mismatch",
                c.label
            );
            assert_eq!(
                folded.tools.len(),
                c.expect_exposed_len,
                "case `{}` tool count mismatch: {:?}",
                c.label,
                folded
                    .tools
                    .iter()
                    .map(|t| t.name.as_ref())
                    .collect::<Vec<_>>()
            );

            let instr = folded.instructions.as_deref().unwrap_or("");
            if is_on_demand_discovery_enabled(&snap.config.data, c.override_mode, None) {
                assert!(instr.starts_with("[Zevan Tool Mode] per-server folding:"));
            } else {
                assert!(instr.starts_with("[Zevan Tool Mode] full exposure:"));
            }

            if c.expect_proxy {
                let proxy = folded
                    .tools
                    .iter()
                    .find(|t| t.name.as_ref() == "svc")
                    .expect("proxy tool present");
                let desc = proxy.description.as_deref().unwrap_or("");
                assert!(
                    desc.contains(&format!("Tools ({}):", c.regular_count)),
                    "case `{}` proxy description must list only remaining tools: {desc}",
                    c.label
                );
                assert!(!desc.contains("- pin_00("));
                if c.always_load_count > 0 {
                    assert!(
                        desc.contains("Exposed directly: svc__pin_00"),
                        "case `{}` proxy description must list directly exposed alwaysLoad tools: {desc}",
                        c.label
                    );
                } else {
                    assert!(!desc.contains("Exposed directly:"));
                }
            }
        }
    }

    #[test]
    fn call_tool_fallback_guidance_mode_instructions_and_exposed_tokens_align() {
        let call_meta = build_auto_call_tool_meta();
        let desc = call_meta.description.as_deref().unwrap_or("");
        assert!(desc.contains("Fallback-only"), "got: {desc}");
        assert!(desc.contains("`<server>` proxy or `<server>__<tool>` native"));
        assert!(desc.contains("only as a fallback when your client does not refresh `tools/list`"));

        let mut cfg = AppConfig::generate_default();
        cfg.on_demand_tool_discovery = true;
        let folding_decl = build_tool_mode_declaration(&cfg, ToolsModeOverride::Auto, None);
        assert!(
            folding_decl.contains("action \"call\" when catalog parameter signatures are clear")
        );
        assert!(folding_decl.contains("action \"schema\" for full parameter details"));
        let native_decl =
            build_tool_mode_declaration(&cfg, ToolsModeOverride::Auto, Some("claude-code"));
        assert!(native_decl.starts_with("[Zevan Tool Mode] full exposure:"));

        let snap = mk_snapshot(true, 1, &[("svc", false)]);
        let no_param_tool = Tool::new(
            "svc__a",
            "Op A.",
            Arc::new(json!({ "type": "object" }).as_object().cloned().unwrap()),
        );
        let many_param_tool = Tool::new(
            "svc__b",
            "Op B.",
            Arc::new(
                json!({
                    "type": "object",
                    "required": ["alpha", "beta"],
                    "properties": {
                        "alpha": { "type": "string" },
                        "beta": { "type": "string" },
                        "gamma": { "type": "string" },
                        "delta": { "type": "string" }
                    }
                })
                .as_object()
                .cloned()
                .unwrap(),
            ),
        );
        let bare_inputs = [
            ServiceExposedToolInput {
                exposed_name: "svc__a",
                short_name: "a",
                original_name: "a",
                effective_description: Some("Op A."),
                raw_tool: &no_param_tool,
                native_tokens: 100,
                pinned: false,
            },
            ServiceExposedToolInput {
                exposed_name: "svc__b",
                short_name: "b",
                original_name: "b",
                effective_description: Some("Op B."),
                raw_tool: &no_param_tool,
                native_tokens: 100,
                pinned: false,
            },
        ];
        let rich_inputs = [
            ServiceExposedToolInput {
                exposed_name: "svc__a",
                short_name: "a",
                original_name: "a",
                effective_description: Some("Op A."),
                raw_tool: &no_param_tool,
                native_tokens: 100,
                pinned: false,
            },
            ServiceExposedToolInput {
                exposed_name: "svc__b",
                short_name: "b",
                original_name: "b",
                effective_description: Some("Op B."),
                raw_tool: &many_param_tool,
                native_tokens: 100,
                pinned: false,
            },
        ];
        let tok_bare =
            estimate_service_exposed_tokens(&snap, "svc", "Summary.", &bare_inputs, None);
        let tok_rich =
            estimate_service_exposed_tokens(&snap, "svc", "Summary.", &rich_inputs, None);
        assert!(
            tok_rich > tok_bare,
            "proxy token estimate must reflect parameter signatures ({tok_rich} vs {tok_bare})"
        );
        let tok_native = estimate_service_exposed_tokens(
            &snap,
            "svc",
            "Summary.",
            &bare_inputs,
            Some("claude-code"),
        );
        assert_eq!(tok_native, 200);
    }

    #[test]
    fn maybe_fold_exempts_native_search_clients_in_auto_mode_and_folds_on_explicit_override() {
        let snap = mk_snapshot(true, 8, &[("svc", false)]);
        let summaries = BTreeMap::from([("svc".into(), "Service summary.".into())]);
        let make_base = || {
            let mut tools = Vec::new();
            let mut mapping = IndexMap::new();
            for i in 0..10 {
                let orig = format!("op_{i:02}");
                let exp = format!("svc__{orig}");
                mapping.insert(exp.clone(), mk_target("global", "svc", &orig));
                tools.push(mk_tool(&exp, "Regular tool.", None));
            }
            SessionView {
                tools,
                mapping,
                instructions: None,
                auto_project_index: None,
                searchable_tools: None,
                proxy_upstreams: HashSet::from(["stale".into()]),
                on_demand: true,
                source_stamp: None,
            }
        };

        for cid in ["claude-code", "codex", "antigravity", "Claude Code", "agy"] {
            let view = maybe_fold_session_view(
                make_base(),
                &snap,
                ToolsModeOverride::Auto,
                Some(cid),
                &summaries,
            );
            assert!(!view.on_demand, "expected on_demand=false for {cid}");
            assert!(view.proxy_upstreams.is_empty());
            assert_eq!(view.tools.len(), 10);
            assert!(
                view.instructions
                    .as_deref()
                    .unwrap_or("")
                    .starts_with("[Zevan Tool Mode] full exposure:")
            );

            let forced = maybe_fold_session_view(
                make_base(),
                &snap,
                ToolsModeOverride::OnDemand,
                Some(cid),
                &summaries,
            );
            assert!(forced.on_demand, "expected explicit override to fold {cid}");
            assert!(forced.proxy_upstreams.contains("svc"));
            assert_eq!(forced.tools.len(), 1);
            assert!(
                forced
                    .instructions
                    .as_deref()
                    .unwrap_or("")
                    .starts_with("[Zevan Tool Mode] per-server folding:")
            );
        }

        for cid in ["windsurf", "vscode", "unknown"] {
            let view = maybe_fold_session_view(
                make_base(),
                &snap,
                ToolsModeOverride::Auto,
                Some(cid),
                &summaries,
            );
            assert!(view.on_demand, "expected folding for non-exempt {cid}");
            assert!(view.proxy_upstreams.contains("svc"));
            assert_eq!(view.tools.len(), 1);
        }
    }
}
