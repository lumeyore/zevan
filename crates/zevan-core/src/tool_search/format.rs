//! Byte-budgeted response formatting for `zevan__use_project` and `zevan__find_tools`.

use std::collections::BTreeMap;

use rmcp::model::Tool;
use serde_json::{Map, Value};

use crate::{
    naming::{SessionView, ToolTarget},
    naming_prompt::sanitize_for_prompt,
};

/// Soft byte budget for `zevan__find_tools(query=...)` responses (~7.5 KiB, safely below 10 KB client folding).
pub(crate) const FIND_TOOLS_RESPONSE_BYTE_BUDGET: usize = 7_680;

/// Soft byte budget for server-grouped pure-name directory listings (`use_project` & empty `find_tools`).
pub(crate) const LIST_INDEX_RESPONSE_BYTE_BUDGET: usize = 7_680;

/// Maximum number of top fuzzy matches expanded with full `inputSchema` JSON.
pub(crate) const FUZZY_MAX_FULL_SCHEMAS: usize = 3;

/// Maximum total matches surfaced in a single fuzzy `zevan__find_tools` response (full + summary).
pub(crate) const FUZZY_MAX_TOTAL_MATCHES: usize = 15;

/// Character cap for Rank 1 description on fuzzy search (exact-name lookup returns 100% untruncated).
pub(crate) const FUZZY_TOP1_DESC_MAX_CHARS: usize = 2_500;

/// UTF-8 byte cap for Rank 1 description on fuzzy search so multibyte CJK text cannot blow the budget.
pub(crate) const FUZZY_TOP1_DESC_MAX_BYTES: usize = 3_000;

/// Character cap for Rank 2..3 descriptions on fuzzy search.
pub(crate) const SECONDARY_DESC_MAX_CHARS: usize = 200;

/// Character cap for compact one-line summary descriptions on fuzzy search.
pub(crate) const SUMMARY_DESC_MAX_CHARS: usize = 60;

/// Maximum related tool names appended on an exact-match fast-path response when budget permits.
pub(crate) const EXACT_MATCH_RELATED_LIMIT: usize = 5;

const TOP1_DESC_TRUNC_SUFFIX: &str = "… (pass exact tool name for full description)";
const EXACT_NAME_HINT: &str =
    "Pass an exact tool name to zevan__find_tools(query) for full description and inputSchema.";
const USE_PROJECT_NEXT_HINT: &str = "Next: call zevan__find_tools(query) to load full description & inputSchema, then invoke via zevan__call_tool.";
const FIND_TOOLS_EMPTY_HINT: &str = "Pass query (keyword or exact tool name) to zevan__find_tools to inspect full description and inputSchema.";

/// Controls the per-server overflow hint emitted when a pure-name directory exceeds the byte budget.
#[derive(Clone, Copy)]
enum IndexOverflowStyle {
    UseProject,
    FindToolsAll,
    FindToolsServer,
}

/// Truncates a string on a UTF-8 char boundary to at most `max_chars` scalar values
/// and `max_bytes` UTF-8 bytes, appending `suffix` when shortened.
fn truncate_bounded_with_suffix(
    text: &str,
    max_chars: usize,
    max_bytes: usize,
    suffix: &str,
) -> (String, bool) {
    if text.len() <= max_bytes && text.char_indices().nth(max_chars).is_none() {
        return (text.to_string(), false);
    }
    let suffix_chars = suffix.chars().count();
    if max_chars <= suffix_chars || max_bytes <= suffix.len() {
        let cut = truncate_utf8_bytes(suffix, max_bytes);
        let limited: String = cut.chars().take(max_chars).collect();
        return (limited, true);
    }
    let keep_chars = max_chars - suffix_chars;
    let keep_bytes = max_bytes - suffix.len();
    let mut cut_byte = 0usize;
    for (count, (idx, ch)) in text.char_indices().enumerate() {
        let next_end = idx + ch.len_utf8();
        if count >= keep_chars || next_end > keep_bytes {
            break;
        }
        cut_byte = next_end;
    }
    let trimmed = text[..cut_byte].trim_end();
    let mut out = String::with_capacity(trimmed.len() + suffix.len());
    out.push_str(trimmed);
    out.push_str(suffix);
    (out, true)
}

/// Truncates a string on a UTF-8 char boundary to at most `max_chars` scalar values,
/// appending `suffix` when shortened. Returns `(result, was_truncated)`.
fn truncate_chars_with_suffix(text: &str, max_chars: usize, suffix: &str) -> (String, bool) {
    truncate_bounded_with_suffix(text, max_chars, usize::MAX, suffix)
}

/// Truncates a string on a UTF-8 char boundary to at most `max_chars` scalar values with `'…'`.
fn truncate_chars_with_ellipsis(text: &str, max_chars: usize) -> (String, bool) {
    truncate_chars_with_suffix(text, max_chars, "…")
}

/// Slices a string to at most `max_bytes` on a valid UTF-8 character boundary.
fn truncate_utf8_bytes(text: &str, max_bytes: usize) -> &str {
    if text.len() <= max_bytes {
        return text;
    }
    let mut end = max_bytes;
    while end > 0 && !text.is_char_boundary(end) {
        end -= 1;
    }
    &text[..end]
}

/// Collapses newlines and consecutive whitespace into single spaces for one-line summaries.
fn collapse_to_single_line(text: &str) -> String {
    let mut out = String::with_capacity(text.len().min(128));
    for word in text.split_whitespace() {
        if !out.is_empty() {
            out.push(' ');
        }
        out.push_str(word);
    }
    out
}

/// Serializes a JSON object deterministically with lexicographically sorted keys.
fn serialize_canonical_schema(schema: &Map<String, Value>) -> String {
    fn sort_value(val: &Value) -> Value {
        match val {
            Value::Object(map) => {
                let sorted: BTreeMap<&String, Value> =
                    map.iter().map(|(k, v)| (k, sort_value(v))).collect();
                let mut out = Map::with_capacity(sorted.len());
                for (k, v) in sorted {
                    out.insert(k.clone(), v);
                }
                Value::Object(out)
            }
            Value::Array(arr) => Value::Array(arr.iter().map(sort_value).collect()),
            other => other.clone(),
        }
    }
    let val = sort_value(&Value::Object(schema.clone()));
    serde_json::to_string(&val).unwrap_or_else(|_| "{}".to_string())
}

fn format_overflow_suffix(server: &str, omitted: usize, style: IndexOverflowStyle) -> String {
    match style {
        IndexOverflowStyle::UseProject => {
            format!("... (+{omitted} more; call zevan__find_tools(server=\"{server}\") to list)")
        }
        IndexOverflowStyle::FindToolsAll => {
            format!("(+{omitted} more; pass server=\"{server}\" to inspect)")
        }
        IndexOverflowStyle::FindToolsServer => {
            format!("(+{omitted} more; pass a keyword query to zevan__find_tools to narrow)")
        }
    }
}

/// Formats one server line (`- <server> (<count>): <tool_1>, ...`) within `byte_budget`.
fn format_single_server_index_line(
    server: &str,
    tools: &[String],
    byte_budget: usize,
    style: IndexOverflowStyle,
) -> String {
    let prefix = format!("- {server} ({}): ", tools.len());
    let tools_bytes: usize = tools.iter().map(String::len).sum();
    let sep_bytes = tools.len().saturating_sub(1) * 2;
    if prefix.len() + tools_bytes + sep_bytes <= byte_budget {
        return format!("{prefix}{}", tools.join(", "));
    }

    let mut out = prefix;
    let total = tools.len();
    let mut included = 0usize;
    for (idx, name) in tools.iter().enumerate() {
        let remaining_after = total.saturating_sub(idx + 1);
        let sep = if included == 0 { "" } else { ", " };
        let tail_len = if remaining_after > 0 {
            2 + format_overflow_suffix(server, remaining_after, style).len()
        } else {
            0
        };
        if out.len() + sep.len() + name.len() + tail_len > byte_budget {
            break;
        }
        out.push_str(sep);
        out.push_str(name);
        included += 1;
    }

    let omitted = total.saturating_sub(included);
    if omitted > 0 {
        let raw_suffix = format_overflow_suffix(server, omitted, style);
        let suffix = if included == 0 {
            raw_suffix
        } else {
            format!(", {raw_suffix}")
        };
        if out.len() + suffix.len() <= byte_budget {
            out.push_str(&suffix);
            return out;
        }
        let compact = format!("- {server} ({total} tools)");
        return truncate_utf8_bytes(&compact, byte_budget).to_string();
    }
    out
}

/// Formats a deterministic, server-grouped pure tool-name index bounded by `budget_bytes`.
fn format_server_grouped_tool_index(
    header: &str,
    footer: &str,
    grouped: &BTreeMap<String, Vec<String>>,
    budget_bytes: usize,
    style: IndexOverflowStyle,
) -> String {
    let fixed_overhead = header.len() + 1 + 1 + footer.len();
    let body_budget = budget_bytes.saturating_sub(fixed_overhead);

    let servers: Vec<(&str, &[String])> = grouped
        .iter()
        .map(|(srv, names)| (srv.as_str(), names.as_slice()))
        .collect();
    let full_lines: Vec<String> = servers
        .iter()
        .map(|(srv, names)| format!("- {srv} ({}): {}", names.len(), names.join(", ")))
        .collect();

    let total_full_bytes: usize =
        full_lines.iter().map(String::len).sum::<usize>() + full_lines.len().saturating_sub(1);
    if total_full_bytes <= body_budget {
        return format!("{header}\n{}\n{footer}", full_lines.join("\n"));
    }

    // Fair byte water-filling: shorter servers keep all tools; remaining budget splits evenly.
    let mut order: Vec<usize> = (0..servers.len()).collect();
    order.sort_by_key(|&idx| (full_lines[idx].len(), idx));

    let mut allocated: Vec<Option<String>> = vec![None; servers.len()];
    let mut remaining_budget = body_budget;
    let mut remaining_count = servers.len();

    for (pos, &idx) in order.iter().enumerate() {
        let newline_cost = usize::from(remaining_count > 1);
        let fair_share = remaining_budget / remaining_count;
        let full_len = full_lines[idx].len();
        if full_len + newline_cost <= fair_share {
            allocated[idx] = Some(full_lines[idx].clone());
            remaining_budget = remaining_budget.saturating_sub(full_len + newline_cost);
            remaining_count -= 1;
        } else {
            let tail = &order[pos..];
            let count = tail.len();
            let usable = remaining_budget.saturating_sub(count.saturating_sub(1));
            let per_server = (usable / count).max(24);
            for &rem_idx in tail {
                let (srv, names) = servers[rem_idx];
                allocated[rem_idx] = Some(format_single_server_index_line(
                    srv, names, per_server, style,
                ));
            }
            break;
        }
    }

    let mut body = String::with_capacity(body_budget.min(budget_bytes));
    let mut shown = 0usize;
    for (idx, line_opt) in allocated.into_iter().enumerate() {
        let Some(line) = line_opt else {
            continue;
        };
        let sep = if shown == 0 { "" } else { "\n" };
        let remaining_after = servers.len().saturating_sub(idx + 1);
        let reserve = if remaining_after > 0 { 32 } else { 0 };
        if body.len() + sep.len() + line.len() + reserve > body_budget {
            let omitted = servers.len().saturating_sub(shown);
            let note = if shown == 0 {
                format!("- ... (+{omitted} more servers)")
            } else {
                format!("\n- ... (+{omitted} more servers)")
            };
            if body.len() + note.len() <= body_budget {
                body.push_str(&note);
            }
            break;
        }
        body.push_str(sep);
        body.push_str(&line);
        shown += 1;
    }

    format!("{header}\n{body}\n{footer}")
}

/// Formats the compact server-grouped pure-name directory returned by `zevan__use_project`
/// when on-demand tool discovery is active.
pub(crate) fn format_on_demand_project_directory(
    pid: &str,
    display_name: &str,
    norm_root: &str,
    view: &SessionView,
) -> String {
    let mut grouped: BTreeMap<String, Vec<String>> = BTreeMap::new();
    let mut total_tools = 0usize;

    for tool in view.full_tools() {
        let exposed = tool.name.as_ref();
        let Some(target) = view.mapping.get(exposed) else {
            continue;
        };
        if target.defined_in != pid {
            continue;
        }
        let safe_server = sanitize_for_prompt(&target.upstream, 64);
        let safe_exposed = sanitize_for_prompt(exposed, 128);
        grouped.entry(safe_server).or_default().push(safe_exposed);
        total_tools += 1;
    }

    if grouped.is_empty() {
        return format!(
            "Activated project: {pid} (name: {display_name}, root: {norm_root})\nNo tools are currently available for this project (verify that its services are enabled and probed).\n\n{USE_PROJECT_NEXT_HINT}"
        );
    }

    for names in grouped.values_mut() {
        names.sort();
    }

    let header = format!(
        "Activated project: {pid} (name: {display_name}, root: {norm_root})\nProject tools ({total_tools} tools across {} server(s)):",
        grouped.len()
    );
    format_server_grouped_tool_index(
        &header,
        USE_PROJECT_NEXT_HINT,
        &grouped,
        LIST_INDEX_RESPONSE_BYTE_BUDGET,
        IndexOverflowStyle::UseProject,
    )
}

/// Formats the compact server-grouped pure-name directory for empty-query `zevan__find_tools("")`.
pub(crate) fn format_empty_query_tool_index(
    filtered: &[(&Tool, &ToolTarget)],
    server_filter: Option<&str>,
) -> String {
    let mut grouped: BTreeMap<String, Vec<String>> = BTreeMap::new();
    for &(tool, target) in filtered {
        grouped
            .entry(target.upstream.clone())
            .or_default()
            .push(tool.name.as_ref().to_string());
    }
    for names in grouped.values_mut() {
        names.sort();
    }

    let total = filtered.len();
    let (header, style) = match server_filter {
        Some(srv) => {
            let canonical = grouped
                .keys()
                .next()
                .filter(|_| grouped.len() == 1)
                .map_or(srv, String::as_str);
            (
                format!("Visible tools ({total} total, server `{canonical}`):"),
                IndexOverflowStyle::FindToolsServer,
            )
        }
        None => (
            format!(
                "Visible tools ({total} total across {} server(s)):",
                grouped.len()
            ),
            IndexOverflowStyle::FindToolsAll,
        ),
    };

    format_server_grouped_tool_index(
        &header,
        FIND_TOOLS_EMPTY_HINT,
        &grouped,
        LIST_INDEX_RESPONSE_BYTE_BUDGET,
        style,
    )
}

/// Formats the exact-match fast-path response for `zevan__find_tools(query=...)`,
/// emitting the matched tool's 100% untruncated description and complete `inputSchema`.
pub(crate) fn format_exact_match_response(
    query: &str,
    tool: &Tool,
    target: &ToolTarget,
    related_names: &[String],
) -> String {
    let desc = tool
        .description
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("(no description)");
    let schema_json = serialize_canonical_schema(&tool.input_schema);
    let mut out = format!(
        "Exact match for `{query}`:\n\n### {}\nserver: {}\ndescription: {}\ninputSchema: {}",
        tool.name, target.upstream, desc, schema_json
    );

    if !related_names.is_empty() && out.len() < FIND_TOOLS_RESPONSE_BYTE_BUDGET {
        let mut fitted: Vec<&str> = Vec::new();
        let prefix = "\n\nRelated: ";
        let mut used = out.len() + prefix.len();
        for name in related_names.iter().take(EXACT_MATCH_RELATED_LIMIT) {
            let sep_len = if fitted.is_empty() { 0 } else { 2 };
            if used + sep_len + name.len() > FIND_TOOLS_RESPONSE_BYTE_BUDGET {
                break;
            }
            used += sep_len + name.len();
            fitted.push(name.as_str());
        }
        if !fitted.is_empty() {
            out.push_str(prefix);
            out.push_str(&fitted.join(", "));
        }
    }

    out
}

fn format_more_matches_line(
    omitted: usize,
    server_filter: Option<&str>,
    omitted_slice: &[(i32, &Tool, &ToolTarget)],
) -> String {
    if server_filter.is_some() {
        return format!("(+{omitted} more matches; narrow query to inspect others)");
    }
    if let Some((_, _, first_target)) = omitted_slice.first() {
        format!(
            "(+{omitted} more matches; narrow query or pass server=\"{}\")",
            first_target.upstream
        )
    } else {
        format!("(+{omitted} more matches; narrow query)")
    }
}

/// Formats a byte-budgeted fuzzy search response for `zevan__find_tools(query=...)`.
///
/// Guarantees Rank 1 emits a 100% complete valid JSON `inputSchema`, expands Rank 2..3
/// only while staying within `FIND_TOOLS_RESPONSE_BYTE_BUDGET`, and degrades remaining
/// candidates into concise one-line summaries without ever truncating JSON schemas.
pub(crate) fn format_fuzzy_search_response(
    query: &str,
    server_filter: Option<&str>,
    scored: &[(i32, &Tool, &ToolTarget)],
) -> String {
    let Some(&(_, top_tool, top_target)) = scored.first() else {
        return String::new();
    };

    let header_for = |fc: usize| {
        format!(
            "Matched {} tool(s) for `{query}` (showing top {fc} with full schema):",
            scored.len()
        )
    };
    let header_len = header_for(1).len();

    // Rank 1 is always guaranteed full inputSchema; cap gigantic descriptions char-safely.
    let top_raw_desc = top_tool
        .description
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("(no description)");
    let (top_desc, top_trunc) = truncate_bounded_with_suffix(
        top_raw_desc,
        FUZZY_TOP1_DESC_MAX_CHARS,
        FUZZY_TOP1_DESC_MAX_BYTES,
        TOP1_DESC_TRUNC_SUFFIX,
    );
    let top_schema = serialize_canonical_schema(&top_tool.input_schema);
    let top_block = format!(
        "### {}\nserver: {}\ndescription: {}\ninputSchema: {}",
        top_tool.name, top_target.upstream, top_desc, top_schema
    );

    let mut full_blocks: Vec<String> = Vec::with_capacity(FUZZY_MAX_FULL_SCHEMAS);
    let mut used_bytes = header_len + 2 + top_block.len();
    full_blocks.push(top_block);
    let mut any_truncated_or_downgraded = top_trunc;

    // Rank 2..FUZZY_MAX_FULL_SCHEMAS: expand only if complete schema fits within budget.
    for (idx, &(_, tool, target)) in scored
        .iter()
        .enumerate()
        .skip(1)
        .take(FUZZY_MAX_FULL_SCHEMAS.saturating_sub(1))
    {
        let raw_desc = tool
            .description
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("(no description)");
        let (desc, desc_trunc) = truncate_chars_with_ellipsis(raw_desc, SECONDARY_DESC_MAX_CHARS);
        let schema = serialize_canonical_schema(&tool.input_schema);
        let block = format!(
            "### {}\nserver: {}\ndescription: {}\ninputSchema: {}",
            tool.name, target.upstream, desc, schema
        );

        let has_more_after = idx + 1 < scored.len();
        let will_show_hint = any_truncated_or_downgraded || desc_trunc || has_more_after;
        let hint_reserve = if will_show_hint {
            2 + EXACT_NAME_HINT.len()
        } else {
            0
        };
        let more_reserve = if has_more_after {
            2 + format_more_matches_line(
                scored.len() - (idx + 1),
                server_filter,
                &scored[idx + 1..],
            )
            .len()
        } else {
            0
        };

        if used_bytes + 2 + block.len() + more_reserve + hint_reserve
            <= FIND_TOOLS_RESPONSE_BYTE_BUDGET
        {
            used_bytes += 2 + block.len();
            full_blocks.push(block);
            any_truncated_or_downgraded |= desc_trunc;
        } else {
            any_truncated_or_downgraded = true;
            break;
        }
    }

    let full_count = full_blocks.len();
    let remaining = &scored[full_count..];
    let show_hint = any_truncated_or_downgraded || !remaining.is_empty();
    let hint_reserve = if show_hint {
        2 + EXACT_NAME_HINT.len()
    } else {
        0
    };

    let summary_cap = FUZZY_MAX_TOTAL_MATCHES.saturating_sub(full_count);
    let mut summary_lines: Vec<String> = Vec::new();
    if !remaining.is_empty() && summary_cap > 0 {
        let max_sec_header = format!(
            "Additional matches ({} shown):",
            remaining.len().min(summary_cap)
        )
        .len();
        let mut summary_body_bytes = 0usize;

        for (pos, &(_, tool, _)) in remaining.iter().take(summary_cap).enumerate() {
            let left_after = remaining.len() - (pos + 1);
            let more_len = if left_after > 0 {
                1 + format_more_matches_line(left_after, server_filter, &remaining[pos + 1..]).len()
            } else {
                0
            };
            let single_line = tool
                .description
                .as_deref()
                .map(collapse_to_single_line)
                .unwrap_or_default();
            let (short_desc, _) =
                truncate_chars_with_ellipsis(&single_line, SUMMARY_DESC_MAX_CHARS);
            let full_line = if short_desc.is_empty() {
                format!("- {}", tool.name)
            } else {
                format!("- {}: {short_desc}", tool.name)
            };
            let name_only_line = format!("- {}", tool.name);

            let base_bytes = used_bytes + 2 + max_sec_header + summary_body_bytes + 1;
            if base_bytes + full_line.len() + more_len + hint_reserve
                <= FIND_TOOLS_RESPONSE_BYTE_BUDGET
            {
                summary_body_bytes += 1 + full_line.len();
                summary_lines.push(full_line);
            } else if base_bytes + name_only_line.len() + more_len + hint_reserve
                <= FIND_TOOLS_RESPONSE_BYTE_BUDGET
            {
                summary_body_bytes += 1 + name_only_line.len();
                summary_lines.push(name_only_line);
            } else {
                break;
            }
        }
    }

    let mut sections: Vec<String> = Vec::with_capacity(full_blocks.len() + 3);
    sections.push(header_for(full_count));
    sections.extend(full_blocks);

    let omitted = remaining.len().saturating_sub(summary_lines.len());
    if !summary_lines.is_empty() {
        let mut block = Vec::with_capacity(summary_lines.len() + 2);
        block.push(format!(
            "Additional matches ({} shown):",
            summary_lines.len()
        ));
        block.extend(summary_lines);
        if omitted > 0 {
            let omitted_start = remaining.len() - omitted;
            block.push(format_more_matches_line(
                omitted,
                server_filter,
                &remaining[omitted_start..],
            ));
        }
        sections.push(block.join("\n"));
    } else if omitted > 0 {
        sections.push(format_more_matches_line(omitted, server_filter, remaining));
    }

    if show_hint {
        sections.push(EXACT_NAME_HINT.to_string());
    }

    sections.join("\n\n")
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
            AppConfig, ConfigSnapshot, GlobalManifest, ProjectManifest, UpstreamDef, VersionedDoc,
        },
        naming::{SessionView, ToolTarget},
        tool_search::execute_find_tools,
    };

    fn mk_schema(props: &[(&str, &str)]) -> Arc<Map<String, Value>> {
        let mut pmap = Map::new();
        for (k, t) in props {
            pmap.insert(
                (*k).into(),
                json!({ "type": t, "description": format!("Field {k}") }),
            );
        }
        let mut root = Map::new();
        root.insert("type".into(), json!("object"));
        root.insert("properties".into(), Value::Object(pmap));
        Arc::new(root)
    }

    fn mk_tool(name: &str, desc: &str, props: &[(&str, &str)]) -> Tool {
        Tool::new(name.to_string(), desc.to_string(), mk_schema(props))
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

    fn mk_snapshot(servers: &[&str]) -> ConfigSnapshot {
        let mut upstreams = IndexMap::new();
        for (i, srv) in servers.iter().enumerate() {
            upstreams.insert(
                (*srv).into(),
                UpstreamDef::test_http(&format!("http://127.0.0.1:{}/mcp", 19400 + i)),
            );
        }
        ConfigSnapshot {
            config: VersionedDoc {
                data: AppConfig::generate_default(),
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

    fn assert_all_schemas_valid_json(output: &str) {
        let mut count = 0usize;
        for line in output.lines() {
            if let Some(raw_json) = line.strip_prefix("inputSchema: ") {
                let parsed: Result<Value, _> = serde_json::from_str(raw_json);
                assert!(
                    parsed.is_ok(),
                    "emitted inputSchema must be valid complete JSON, got: {raw_json}"
                );
                count += 1;
            }
        }
        assert!(count >= 1, "expected at least one inputSchema in: {output}");
    }

    #[test]
    fn utf8_multibyte_truncation_preserves_char_boundaries() {
        let sample = "中文描述🚀第一行\n第二行🔥包含多字节字符与表情✨测试边界条件🎉结束";
        for cap in [0usize, 1, 2, 3, 5, 10, 16, 60, 200] {
            let (out, _) = truncate_chars_with_ellipsis(sample, cap);
            assert!(out.chars().count() <= cap, "cap={cap}, out={out}");
        }
        let long_cjk = "查询文档与接口参数✨".repeat(400);
        let (capped, truncated) = truncate_chars_with_suffix(
            &long_cjk,
            FUZZY_TOP1_DESC_MAX_CHARS,
            TOP1_DESC_TRUNC_SUFFIX,
        );
        assert!(truncated);
        assert!(capped.chars().count() <= FUZZY_TOP1_DESC_MAX_CHARS);
        assert!(capped.ends_with(TOP1_DESC_TRUNC_SUFFIX));
        assert!(truncate_utf8_bytes("你好🚀世界", 7).len() <= 7);
    }

    #[test]
    fn exact_match_fast_path_ambiguous_bare_name_and_fuzzy_overflow_downgrade() {
        let snap = mk_snapshot(&["svc-docs", "svc-query"]);
        let mut tools = Vec::new();
        let mut mapping = IndexMap::new();

        let verbose_desc = format!(
            "Retrieve structured specification sections for workflow validation.\n{}",
            "Step details and parameter guidance for document inspection. ".repeat(20)
        );
        assert!(verbose_desc.len() > 1_200);

        // 15 verbose tools on svc-docs, including unique `list_documents` and shared `list_items`.
        for i in 0..15 {
            let orig = match i {
                0 => "list_documents".to_string(),
                1 => "list_items".to_string(),
                _ => format!("inspect_document_section_{i:02}"),
            };
            let exp = format!("svc-docs__{orig}");
            let props = [
                ("workspace_id", "string"),
                ("page_token", "string"),
                ("include_archived", "boolean"),
                ("max_results", "integer"),
            ];
            let desc = if i == 0 {
                format!("{verbose_desc}\nUNIQUE_TAIL_MARKER_EXACT")
            } else {
                format!("Section {i:02}: {verbose_desc}")
            };
            mapping.insert(exp.clone(), mk_target("alpha", "svc-docs", &orig));
            tools.push(mk_tool(&exp, &desc, &props));
        }
        // Ambiguous bare original name `list_items` also exists on svc-query.
        mapping.insert(
            "svc-query__list_items".into(),
            mk_target("alpha", "svc-query", "list_items"),
        );
        tools.push(mk_tool(
            "svc-query__list_items",
            "List query catalog items across schemas.",
            &[("schema", "string")],
        ));

        let view = SessionView {
            tools: Vec::new(),
            searchable_tools: Some(tools),
            on_demand: true,
            mapping,
            instructions: None,
            auto_project_index: None,
        };

        // 1. Exact exposed name returns ONLY that 1 tool with 100% untruncated description + schema.
        let exact_exposed =
            execute_find_tools(&snap, &view, Some("svc-docs__list_documents"), None);
        assert_eq!(exact_exposed.matches("inputSchema:").count(), 1);
        assert!(exact_exposed.contains("UNIQUE_TAIL_MARKER_EXACT"));
        assert!(exact_exposed.contains("Related:"));
        assert!(exact_exposed.len() <= FIND_TOOLS_RESPONSE_BYTE_BUDGET);
        assert_all_schemas_valid_json(&exact_exposed);

        // 2. Unique bare original name also triggers exact-match fast path.
        let exact_bare = execute_find_tools(&snap, &view, Some("list_documents"), None);
        assert_eq!(exact_bare.matches("inputSchema:").count(), 1);
        assert!(exact_bare.contains("UNIQUE_TAIL_MARKER_EXACT"));
        assert!(exact_bare.len() <= FIND_TOOLS_RESPONSE_BYTE_BUDGET);

        // 3. Ambiguous bare original name shared by 2 servers does NOT collapse to a single exact match.
        let ambiguous = execute_find_tools(&snap, &view, Some("list_items"), None);
        assert!(ambiguous.contains("svc-docs__list_items"));
        assert!(ambiguous.contains("svc-query__list_items"));
        assert!(ambiguous.matches("inputSchema:").count() >= 2);
        assert!(ambiguous.len() <= FIND_TOOLS_RESPONSE_BYTE_BUDGET);

        // 4. Fuzzy search over 15 verbose tools stays <= 7,680 bytes with complete JSON schemas.
        let fuzzy = execute_find_tools(&snap, &view, Some("document inspection"), None);
        assert!(
            fuzzy.len() <= FIND_TOOLS_RESPONSE_BYTE_BUDGET,
            "fuzzy len {} exceeded budget",
            fuzzy.len()
        );
        assert!(fuzzy.matches("inputSchema:").count() <= FUZZY_MAX_FULL_SCHEMAS);
        assert!(fuzzy.contains("Additional matches ("));
        assert!(fuzzy.contains(EXACT_NAME_HINT));
        assert_all_schemas_valid_json(&fuzzy);
    }

    #[test]
    fn fuzzy_search_downgrades_huge_schema_rank2_without_truncating_json() {
        let snap = mk_snapshot(&["svc-heavy"]);
        let mut tools = Vec::new();
        let mut mapping = IndexMap::new();
        let huge_desc = "工作流参数说明🚀详细规范内容。".repeat(300);

        let mut big_props = Map::new();
        for f in 0..30 {
            big_props.insert(
                format!("parameter_field_{f:02}"),
                json!({
                    "type": "string",
                    "description": "Long parameter specification for payload testing."
                }),
            );
        }
        let mut root = Map::new();
        root.insert("type".into(), json!("object"));
        root.insert("properties".into(), Value::Object(big_props));
        let huge_schema = Arc::new(root);

        for i in 0..8 {
            let orig = format!("analyze_payload_{i:02}");
            let exp = format!("svc-heavy__{orig}");
            mapping.insert(exp.clone(), mk_target("global", "svc-heavy", &orig));
            tools.push(Tool::new(exp, huge_desc.clone(), Arc::clone(&huge_schema)));
        }

        let view = SessionView {
            tools: Vec::new(),
            searchable_tools: Some(tools),
            on_demand: true,
            mapping,
            instructions: None,
            auto_project_index: None,
        };

        let out = execute_find_tools(&snap, &view, Some("analyze payload"), None);
        assert_eq!(
            out.matches("inputSchema:").count(),
            1,
            "Rank 2 huge schema should downgrade cleanly to summary-only: {out}"
        );
        assert!(
            out.len() <= FIND_TOOLS_RESPONSE_BYTE_BUDGET,
            "got {} bytes",
            out.len()
        );
        assert!(out.contains(TOP1_DESC_TRUNC_SUFFIX));
        assert!(out.contains(EXACT_NAME_HINT));
        assert_all_schemas_valid_json(&out);
    }

    #[test]
    fn extreme_400_tool_catalog_respects_budget_and_emits_hints() {
        let servers = ["svc-a", "svc-b", "svc-c", "svc-d"];
        let snap = mk_snapshot(&servers);
        let mut tools = Vec::new();
        let mut mapping = IndexMap::new();
        for srv in servers {
            for i in 0..100 {
                let orig = format!("manage_resource_entry_{i:03}");
                let exp = format!("{srv}__{orig}");
                mapping.insert(exp.clone(), mk_target("alpha", srv, &orig));
                tools.push(mk_tool(&exp, "Manage resource entries.", &[]));
            }
        }
        let view = SessionView {
            tools: Vec::new(),
            searchable_tools: Some(tools),
            on_demand: true,
            mapping,
            instructions: None,
            auto_project_index: None,
        };

        let all_index = execute_find_tools(&snap, &view, Some(""), None);
        assert!(
            all_index.len() <= LIST_INDEX_RESPONSE_BYTE_BUDGET,
            "400-tool empty find_tools exceeded budget: {} bytes",
            all_index.len()
        );
        assert!(all_index.contains("Visible tools (400 total across 4 server(s)):"));
        assert!(all_index.contains("pass server=\"svc-a\" to inspect"));

        let use_proj = format_on_demand_project_directory("alpha", "Alpha", "/srv/alpha", &view);
        assert!(
            use_proj.len() <= LIST_INDEX_RESPONSE_BYTE_BUDGET,
            "400-tool use_project exceeded budget: {} bytes",
            use_proj.len()
        );
        assert!(use_proj.contains("call zevan__find_tools(server=\"svc-a\") to list"));

        // Single-server 400-tool filter also stays within budget.
        let mut single_tools = Vec::new();
        let mut single_mapping = IndexMap::new();
        for i in 0..400 {
            let orig = format!("bulk_operation_handler_{i:03}");
            let exp = format!("svc-bulk__{orig}");
            single_mapping.insert(exp.clone(), mk_target("alpha", "svc-bulk", &orig));
            single_tools.push(mk_tool(&exp, "Bulk operation.", &[]));
        }
        let single_view = SessionView {
            tools: Vec::new(),
            searchable_tools: Some(single_tools),
            on_demand: true,
            mapping: single_mapping,
            instructions: None,
            auto_project_index: None,
        };
        let single_snap = mk_snapshot(&["svc-bulk"]);
        let scoped = execute_find_tools(&single_snap, &single_view, Some(""), Some("svc-bulk"));
        assert!(
            scoped.len() <= LIST_INDEX_RESPONSE_BYTE_BUDGET,
            "single-server 400-tool exceeded budget: {} bytes",
            scoped.len()
        );
        assert!(scoped.contains("pass a keyword query to zevan__find_tools to narrow"));
    }
}
