//! On-demand tool discovery folding, meta-tool builders, and fair-budget server catalog formatting.

mod format;
mod query;

use std::sync::Arc;

use indexmap::IndexMap;
use rmcp::model::Tool;
use serde_json::{Value, json};

use crate::{
    config::{ConfigSnapshot, ToolsModeOverride, should_use_on_demand_discovery},
    naming::{AUTO_CALL_TOOL, AUTO_FIND_TOOLS, AUTO_USE_PROJECT_TOOL, SessionView, ToolTarget},
    naming_prompt::{build_auto_routing_rules_text, sanitize_for_prompt},
    store::canonicalize_tool_in_place,
};

pub(crate) use self::format::format_on_demand_project_directory;
use self::query::extract_first_clause;
pub(crate) use self::query::{
    CALL_TOOL_SUGGESTION_LIMIT, execute_find_tools, format_tool_suggestions_hint,
    parse_tolerant_call_arguments, strip_client_tool_prefix, suggest_closest_tools,
};

/// Maximum character budget for the anti-blind-search server/tool catalog inside `zevan__find_tools.description`.
pub(crate) const FIND_TOOLS_CATALOG_CHAR_BUDGET: usize = 1200;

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
    Tool::new(AUTO_USE_PROJECT_TOOL, desc, schema)
}

/// Builds the direct-execution meta-tool definition for `/gateway` auto-routing mode.
pub(crate) fn build_auto_call_tool_meta() -> Tool {
    let desc = "Direct execution fallback and one-step cross-project tool caller for global or project tools visible in this session. Use when: (1) a project was just activated via `zevan__use_project` and the client has not refreshed its native tool list yet—pass `tool` and `arguments` directly; (2) resuming a session or calling across projects—pass `project` to bind/switch and execute in one step (pass \"\" to unmount back to global-only mode first).";
    let schema_val = json!({
        "type": "object",
        "properties": {
            "tool": {
                "type": "string",
                "description": "Exposed tool name (for example filesystem__read_file or github__search_code) or an unambiguous original upstream tool name"
            },
            "arguments": {
                "type": "object",
                "description": "Argument object forwarded to the target tool; defaults to an empty object"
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
    Tool::new(AUTO_CALL_TOOL, desc, schema)
}

/// Builds the project-bound `zevan__call_tool` definition for isolated `/gateway?project=<id>` sessions.
pub(crate) fn build_isolated_call_tool_meta() -> Tool {
    let desc = "Execute a tool belonging to this isolated project session. Use after discovering tools with `zevan__find_tools`. Pass `tool` (exposed or suffix name) and optional `arguments` object.";
    let schema_val = json!({
        "type": "object",
        "properties": {
            "tool": {
                "type": "string",
                "description": "Exposed tool name (for example db__query) or an unambiguous tool name suffix"
            },
            "arguments": {
                "type": "object",
                "description": "Argument object forwarded to the target tool; defaults to an empty object"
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

/// Builds the `zevan__find_tools` meta-tool definition embedding the 1200-char fair-budget catalog.
pub(crate) fn build_find_tools_meta(
    snap: &ConfigSnapshot,
    upstream_tools: &[Tool],
    mapping: &IndexMap<String, ToolTarget>,
) -> Tool {
    let desc = build_find_tools_catalog_description(snap, upstream_tools, mapping);
    let schema_val = json!({
        "type": "object",
        "properties": {
            "query": {
                "type": "string",
                "description": "Search keywords or exact tool name. Omit or pass empty string to list all visible tool names concisely without schemas."
            },
            "server": {
                "type": "string",
                "description": "Optional upstream server name filter."
            }
        },
        "additionalProperties": false
    });
    let schema = Arc::new(schema_val.as_object().cloned().unwrap_or_default());
    let mut tool = Tool::new(AUTO_FIND_TOOLS, desc, schema);
    canonicalize_tool_in_place(&mut tool);
    tool
}

/// Applies universal on-demand folding to a constructed `SessionView` when eligible.
pub(crate) fn maybe_fold_session_view(
    mut view: SessionView,
    snap: &ConfigSnapshot,
    auto_mode: bool,
    tools_override: ToolsModeOverride,
) -> SessionView {
    if !should_use_on_demand_discovery(&snap.config.data, view.mapping.len(), tools_override) {
        return view;
    }

    let original_tools = std::mem::take(&mut view.tools);
    let mut preserved_meta: Vec<Tool> = Vec::new();
    let mut upstream_tools: Vec<Tool> = Vec::with_capacity(original_tools.len());
    for tool in original_tools {
        if view.mapping.contains_key(tool.name.as_ref()) {
            upstream_tools.push(tool);
        } else {
            preserved_meta.push(tool);
        }
    }

    let always_load: Vec<Tool> = upstream_tools
        .iter()
        .filter(|t| is_always_load_tool(t))
        .cloned()
        .collect();

    let find_tool = build_find_tools_meta(snap, &upstream_tools, &view.mapping);
    let mut folded_tools: Vec<Tool> = Vec::with_capacity(3 + always_load.len());
    if auto_mode {
        // Order: zevan__use_project, zevan__find_tools, zevan__call_tool, then alwaysLoad tools.
        let mut use_project = None;
        let mut call_tool = None;
        for meta in preserved_meta {
            if meta.name.as_ref() == AUTO_USE_PROJECT_TOOL {
                use_project = Some(meta);
            } else if meta.name.as_ref() == AUTO_CALL_TOOL {
                call_tool = Some(meta);
            }
        }
        if let Some(up) = use_project {
            folded_tools.push(up);
        }
        folded_tools.push(find_tool);
        if let Some(ct) = call_tool {
            folded_tools.push(ct);
        }
    } else {
        // Isolated `/gateway?project=<id>`: strictly NO `zevan__use_project`.
        folded_tools.push(find_tool);
        folded_tools.push(build_isolated_call_tool_meta());
    }
    folded_tools.extend(always_load);

    view.tools = folded_tools;
    view.searchable_tools = Some(upstream_tools);
    view.on_demand = true;
    view
}

struct ServerCatalogEntry {
    tier: u8,
    server: String,
    summary: String,
    tool_names: Vec<String>,
}

/// Truncates a string to at most `max_chars` Unicode scalar values.
pub(super) fn truncate_chars(text: &str, max_chars: usize) -> String {
    if text.chars().count() <= max_chars {
        return text.to_string();
    }
    if max_chars <= 3 {
        return text.chars().take(max_chars).collect();
    }
    let prefix: String = text.chars().take(max_chars - 3).collect();
    format!("{prefix}...")
}

/// Formats one server line within a target character budget.
fn format_server_catalog_line(entry: &ServerCatalogEntry, char_budget: usize) -> String {
    let header = if entry.summary.is_empty() {
        format!("- {}: ", entry.server)
    } else {
        format!("- {} ({}): ", entry.server, entry.summary)
    };
    let full_tools = entry.tool_names.join(", ");
    let full_line = format!("{header}{full_tools}");
    if full_line.chars().count() <= char_budget {
        return full_line;
    }

    // Drop summary first if budget is tight.
    let base_header = if header.chars().count() + 12 <= char_budget {
        header
    } else {
        format!("- {}: ", entry.server)
    };
    let header_chars = base_header.chars().count();
    if header_chars >= char_budget {
        return truncate_chars(&format!("- {}", entry.server), char_budget);
    }

    let mut out = base_header;
    let total = entry.tool_names.len();
    let mut included = 0usize;
    for (idx, tname) in entry.tool_names.iter().enumerate() {
        let remaining_after = total.saturating_sub(idx + 1);
        let tail_reserve = if remaining_after > 0 {
            format!(", +{} more", remaining_after).chars().count()
        } else {
            0
        };
        let sep = if included == 0 { "" } else { ", " };
        let needed =
            out.chars().count() + sep.chars().count() + tname.chars().count() + tail_reserve;
        if needed > char_budget {
            break;
        }
        out.push_str(sep);
        out.push_str(tname);
        included += 1;
    }

    let omitted = total.saturating_sub(included);
    if omitted > 0 {
        let suffix = if included == 0 {
            format!("{} tools", total)
        } else {
            format!(", +{omitted} more")
        };
        if out.chars().count() + suffix.chars().count() <= char_budget {
            out.push_str(&suffix);
        } else {
            return truncate_chars(&out, char_budget);
        }
    }
    out
}

/// Builds a deterministic 1200-char fair-budget catalog description for `zevan__find_tools`.
pub(crate) fn build_find_tools_catalog_description(
    snap: &ConfigSnapshot,
    upstream_tools: &[Tool],
    mapping: &IndexMap<String, ToolTarget>,
) -> String {
    let intro = "Search visible MCP tools and load inputSchema on demand (pass `query` and optional `server`, or omit `query` to list tool names). Call discovered tools via `zevan__call_tool`.";
    let mut grouped: IndexMap<String, ServerCatalogEntry> = IndexMap::new();

    for tool in upstream_tools {
        let exposed = tool.name.as_ref();
        let Some(target) = mapping.get(exposed) else {
            continue;
        };
        let tier = u8::from(target.defined_in != "global");
        let entry = grouped.entry(target.upstream.clone()).or_insert_with(|| {
            let def = snap.global.data.upstreams.get(&target.upstream);
            let summary_raw = def
                .and_then(|d| d.description.as_deref().or(d.title.as_deref()))
                .unwrap_or("");
            let summary = if summary_raw.eq_ignore_ascii_case(&target.upstream) {
                String::new()
            } else {
                extract_first_clause(&sanitize_for_prompt(summary_raw, 48))
            };
            ServerCatalogEntry {
                tier,
                server: sanitize_for_prompt(&target.upstream, 32),
                summary,
                tool_names: Vec::new(),
            }
        });
        entry.tool_names.push(exposed.to_string());
    }

    if grouped.is_empty() {
        return format!("{intro}\nActive servers: none.");
    }

    let mut servers: Vec<ServerCatalogEntry> = grouped.into_values().collect();
    servers.sort_by(|a, b| a.tier.cmp(&b.tier).then_with(|| a.server.cmp(&b.server)));

    let header = format!("{intro}\nActive servers:\n");
    let header_chars = header.chars().count();
    let total_budget = FIND_TOOLS_CATALOG_CHAR_BUDGET.saturating_sub(header_chars);

    let full_lines: Vec<String> = servers
        .iter()
        .map(|s| format_server_catalog_line(s, usize::MAX))
        .collect();

    // Fair-budget water-filling: shorter servers receive full text first; remaining budget splits evenly.
    let mut order: Vec<usize> = (0..servers.len()).collect();
    order.sort_by_key(|&idx| (full_lines[idx].chars().count(), idx));

    let mut allocated: Vec<Option<String>> = vec![None; servers.len()];
    let mut remaining_budget = total_budget;
    let mut remaining_count = servers.len();

    for (pos, &idx) in order.iter().enumerate() {
        let newline_cost = usize::from(remaining_count > 1);
        let fair_share = remaining_budget / remaining_count;
        let full_len = full_lines[idx].chars().count();
        if full_len + newline_cost <= fair_share {
            allocated[idx] = Some(full_lines[idx].clone());
            remaining_budget = remaining_budget.saturating_sub(full_len + newline_cost);
            remaining_count -= 1;
        } else {
            let tail_indices = &order[pos..];
            let count = tail_indices.len();
            let newlines_needed = count.saturating_sub(1);
            let usable = remaining_budget.saturating_sub(newlines_needed);
            let per_server = (usable / count).max(16);
            for &rem_idx in tail_indices {
                allocated[rem_idx] =
                    Some(format_server_catalog_line(&servers[rem_idx], per_server));
            }
            break;
        }
    }

    let mut out = header;
    let mut shown = 0usize;
    for (idx, line_opt) in allocated.into_iter().enumerate() {
        let Some(line) = line_opt else {
            continue;
        };
        let sep = if shown == 0 { "" } else { "\n" };
        let remaining_after = servers.len().saturating_sub(idx + 1);
        let reserve = if remaining_after > 0 { 24 } else { 0 };
        if out.chars().count() + sep.chars().count() + line.chars().count() + reserve
            > FIND_TOOLS_CATALOG_CHAR_BUDGET
        {
            let omitted = servers.len().saturating_sub(shown);
            let note = format!("\n- ... (+{omitted} more servers)");
            if out.chars().count() + note.chars().count() <= FIND_TOOLS_CATALOG_CHAR_BUDGET {
                out.push_str(&note);
            }
            break;
        }
        out.push_str(sep);
        out.push_str(&line);
        shown += 1;
    }

    if out.chars().count() > FIND_TOOLS_CATALOG_CHAR_BUDGET {
        truncate_chars(&out, FIND_TOOLS_CATALOG_CHAR_BUDGET)
    } else {
        out
    }
}
