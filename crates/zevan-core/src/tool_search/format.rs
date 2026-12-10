//! Deterministic formatting for service proxy directories, `schema` responses, and project activation.

use std::{
    collections::{BTreeMap, HashSet},
    sync::Arc,
};

use rmcp::model::Tool;
use serde_json::{Map, Value};

use crate::{
    config::{ConfigSnapshot, catalog_scope_key},
    naming::{SessionView, ToolTarget},
    naming_prompt::sanitize_for_prompt,
    store::{ZevanStore, canonicalize_json_value},
};

use super::{resolve_service_summary, schema::clean_schema_lossless};

/// Maximum Unicode character count for a tool's one-line purpose clause in proxy directories.
pub(crate) const PROXY_TOOL_PURPOSE_MAX_CHARS: usize = 60;

/// Maximum top-level parameters rendered inline in each proxy catalog tool signature.
pub(crate) const PROXY_TOOL_MAX_PARAMS: usize = 6;

/// Exact usage footer appended to every folded service proxy tool description.
pub(crate) const PROXY_USAGE_FOOTER: &str = r#"Call directly with {"action":"call","tool":"...","arguments":{...}} when parameters are clear; use {"action":"schema","tools":[...]} for full parameter details."#;

/// Common lowercase abbreviations (without trailing dot) that must not terminate a sentence.
const SENTENCE_ABBREVIATIONS: &[&str] = &[
    "e.g", "i.e", "etc", "vs", "cf", "eg", "ie", "al", "approx", "avg", "dept", "dr", "est", "fig",
    "inc", "jr", "ltd", "max", "min", "mr", "mrs", "ms", "no", "prof", "ref", "sr", "st", "vol",
];

/// Trailing abbreviation stubs removed when truncation lands on an abbreviation.
const TRAILING_ABBREV_STUBS: &[&str] = &["e.g", "i.e", "etc", "vs", "cf", "eg", "ie", "approx"];

/// Single tool entry rendered inside a service directory block (Section 3.2).
#[derive(Debug, Clone, Copy)]
pub(crate) struct ProxyCatalogEntry<'a> {
    pub short_name: &'a str,
    pub original_name: &'a str,
    pub description: Option<&'a str>,
    pub input_schema: Option<&'a Map<String, Value>>,
    pub read_only: bool,
    pub destructive: bool,
}

impl<'a> ProxyCatalogEntry<'a> {
    /// Builds a catalog entry from a resolved visible `Tool` and its `ToolTarget`.
    pub(crate) fn from_tool(tool: &'a Tool, target: &'a ToolTarget) -> Self {
        let (read_only, destructive) = tool_annotation_flags(tool);
        Self {
            short_name: target.effective_suffix.as_str(),
            original_name: target.original_name.as_str(),
            description: tool.description.as_deref(),
            input_schema: Some(tool.input_schema.as_ref()),
            read_only,
            destructive,
        }
    }
}

/// Formats a compact deterministic top-level parameter signature from `inputSchema`.
///
/// Required properties are listed first (sorted alphabetically with `*`), followed by optional
/// properties (sorted alphabetically with `?`), capped at `PROXY_TOOL_MAX_PARAMS` with `, +N`.
pub(crate) fn format_param_signature(schema: Option<&Map<String, Value>>) -> String {
    let Some(props) = schema
        .and_then(|s| s.get("properties"))
        .and_then(Value::as_object)
    else {
        return "()".to_string();
    };
    if props.is_empty() {
        return "()".to_string();
    }

    let required_set: HashSet<&str> = schema
        .and_then(|s| s.get("required"))
        .and_then(Value::as_array)
        .map(|arr| arr.iter().filter_map(Value::as_str).collect())
        .unwrap_or_default();

    let mut required: Vec<&str> = Vec::new();
    let mut optional: Vec<&str> = Vec::new();
    for key in props.keys() {
        if required_set.contains(key.as_str()) {
            required.push(key.as_str());
        } else {
            optional.push(key.as_str());
        }
    }
    required.sort_unstable();
    optional.sort_unstable();

    let total = required.len() + optional.len();
    let mut parts: Vec<String> = Vec::with_capacity(total.min(PROXY_TOOL_MAX_PARAMS) + 1);
    for param in required
        .into_iter()
        .map(|k| format!("{k}*"))
        .chain(optional.into_iter().map(|k| format!("{k}?")))
        .take(PROXY_TOOL_MAX_PARAMS)
    {
        parts.push(param);
    }
    if total > PROXY_TOOL_MAX_PARAMS {
        parts.push(format!("+{}", total - PROXY_TOOL_MAX_PARAMS));
    }
    format!("({})", parts.join(", "))
}

/// Extracts explicit upstream `readOnlyHint` / `destructiveHint` flags without inferring from names.
pub(crate) fn tool_annotation_flags(tool: &Tool) -> (bool, bool) {
    let Some(ref ann) = tool.annotations else {
        return (false, false);
    };
    (
        ann.read_only_hint == Some(true),
        ann.destructive_hint == Some(true),
    )
}

fn earliest_unclosed_bracket_byte(slice: &str) -> Option<usize> {
    let mut stack: Vec<(char, usize)> = Vec::new();
    for (idx, ch) in slice.char_indices() {
        match ch {
            '(' | '[' | '（' | '【' => stack.push((ch, idx)),
            ')' if stack.last().is_some_and(|(o, _)| *o == '(') => {
                stack.pop();
            }
            ']' if stack.last().is_some_and(|(o, _)| *o == '[') => {
                stack.pop();
            }
            '）' if stack.last().is_some_and(|(o, _)| *o == '（') => {
                stack.pop();
            }
            '】' if stack.last().is_some_and(|(o, _)| *o == '【') => {
                stack.pop();
            }
            _ => {}
        }
    }
    stack.first().map(|(_, idx)| *idx)
}

fn is_abbreviation_dot(text: &str, dot_idx: usize) -> bool {
    if dot_idx == 0 {
        return false;
    }
    if text.as_bytes()[dot_idx - 1] == b'.' {
        return true;
    }
    let start = text[..dot_idx]
        .rfind(|c: char| {
            c.is_whitespace() || matches!(c, '(' | '[' | '{' | '"' | '\'' | ',' | ';' | ':')
        })
        .map(|i| i + text[i..].chars().next().map_or(1, char::len_utf8))
        .unwrap_or(0);
    let word = &text[start..dot_idx];
    if word.is_empty() {
        return false;
    }
    let lower = word.to_ascii_lowercase();
    if SENTENCE_ABBREVIATIONS.contains(&lower.as_str()) {
        return true;
    }
    word.contains('.')
        && word
            .split('.')
            .all(|seg| seg.len() == 1 && seg.bytes().all(|b| b.is_ascii_alphabetic()))
}

/// Truncates text on a UTF-8 char boundary to at most `max_chars` scalar values with `'…'`,
/// avoiding unclosed brackets, odd backticks, split ASCII words, and dangling abbreviation stubs.
pub(super) fn truncate_chars_ellipsis(text: &str, max_chars: usize) -> String {
    if text.chars().count() <= max_chars {
        return text.to_string();
    }
    if max_chars <= 1 {
        return text.chars().take(max_chars).collect();
    }
    let cut_byte = text
        .char_indices()
        .nth(max_chars - 1)
        .map_or(text.len(), |(idx, _)| idx);
    let raw_kept = &text[..cut_byte];
    let next_char = text[cut_byte..].chars().next();
    let mut kept = raw_kept;

    if let Some(open_idx) = earliest_unclosed_bracket_byte(kept) {
        let before = kept[..open_idx].trim_end();
        if !before.is_empty() {
            kept = before;
        }
    }

    if kept.len() == raw_kept.len()
        && next_char.is_some_and(|c| c.is_ascii() && !c.is_whitespace())
        && kept
            .chars()
            .last()
            .is_some_and(|c| c.is_ascii() && !c.is_whitespace())
        && let Some(ws_idx) = kept.rfind(char::is_whitespace)
    {
        let before_word = kept[..ws_idx].trim_end();
        if !before_word.is_empty() {
            kept = before_word;
        }
    }

    if kept.matches('`').count() % 2 == 1
        && let Some(tick_idx) = kept.rfind('`')
    {
        let before = kept[..tick_idx].trim_end();
        if !before.is_empty() {
            kept = before;
            if let Some(open_idx) = earliest_unclosed_bracket_byte(kept) {
                let before_open = kept[..open_idx].trim_end();
                if !before_open.is_empty() {
                    kept = before_open;
                }
            }
        }
    }

    loop {
        let trimmed = kept.trim_end_matches(|c: char| {
            c.is_whitespace()
                || matches!(
                    c,
                    ',' | ';'
                        | ':'
                        | '.'
                        | '-'
                        | '–'
                        | '—'
                        | '/'
                        | '('
                        | '['
                        | '（'
                        | '【'
                        | '、'
                        | '，'
                        | '；'
                        | '：'
                )
        });
        let Some(last_tok) = trimmed.split_whitespace().last() else {
            kept = trimmed;
            break;
        };
        let lower = last_tok.to_ascii_lowercase();
        if TRAILING_ABBREV_STUBS.contains(&lower.as_str()) {
            let prefix_len = trimmed.len().saturating_sub(last_tok.len());
            let candidate = trimmed[..prefix_len].trim_end();
            if !candidate.is_empty() {
                kept = candidate;
                continue;
            }
        }
        kept = trimmed;
        break;
    }

    if kept.is_empty() {
        kept = raw_kept.trim_end();
    }
    format!("{kept}…")
}

/// Extracts the first sentence from a tool description and caps it to 60 characters.
pub(crate) fn format_short_purpose(raw: Option<&str>) -> String {
    let Some(raw_text) = raw else {
        return String::new();
    };
    let trimmed = raw_text.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    // Collapse newlines and control characters into single spaces before sentence boundary scan.
    let single_line = sanitize_for_prompt(trimmed, 512);
    if single_line.is_empty() {
        return String::new();
    }

    let mut end_byte = single_line.len();
    for (idx, ch) in single_line.char_indices() {
        if matches!(ch, '.' | ';' | '!' | '?' | '。' | '；' | '！' | '？') {
            let next_byte = idx + ch.len_utf8();
            let next_is_boundary = single_line[next_byte..]
                .chars()
                .next()
                .is_none_or(char::is_whitespace);
            if !ch.is_ascii()
                || (next_is_boundary && (ch != '.' || !is_abbreviation_dot(&single_line, idx)))
            {
                end_byte = idx;
                break;
            }
        }
    }

    let clause = single_line[..end_byte].trim();
    truncate_chars_ellipsis(clause, PROXY_TOOL_PURPOSE_MAX_CHARS)
}

/// Formats one tool line: `- <short_name>(<params>): <purpose> [read-only] [destructive]`.
pub(crate) fn format_directory_tool_line(entry: &ProxyCatalogEntry<'_>) -> String {
    let sig = format_param_signature(entry.input_schema);
    let purpose = format_short_purpose(entry.description);
    let mut line = if purpose.is_empty() {
        format!("- {}{sig}", entry.short_name)
    } else {
        format!("- {}{sig}: {purpose}", entry.short_name)
    };
    if entry.read_only {
        line.push_str(" [read-only]");
    }
    if entry.destructive {
        line.push_str(" [destructive]");
    }
    line
}

/// Formats a complete service tool directory following Section 3.2.
///
/// Entries are sorted lexicographically by `short_name` and listed in full with zero truncation.
pub(crate) fn format_service_directory(
    service_summary: &str,
    entries: &[ProxyCatalogEntry<'_>],
    include_proxy_footer: bool,
) -> String {
    format_service_directory_with_exposed(service_summary, entries, &[], include_proxy_footer)
}

/// Formats a service tool directory, optionally appending an `Exposed directly:` line above the footer.
pub(crate) fn format_service_directory_with_exposed(
    service_summary: &str,
    entries: &[ProxyCatalogEntry<'_>],
    exposed_directly: &[&str],
    include_proxy_footer: bool,
) -> String {
    let mut sorted: Vec<ProxyCatalogEntry<'_>> = entries.to_vec();
    sorted.sort_by(|a, b| {
        a.short_name
            .cmp(b.short_name)
            .then_with(|| a.original_name.cmp(b.original_name))
    });

    let mut lines: Vec<String> = Vec::with_capacity(sorted.len() + 4);
    let clean_summary = service_summary.trim();
    if !clean_summary.is_empty() {
        lines.push(clean_summary.to_string());
    }
    lines.push(format!("Tools ({}):", sorted.len()));
    for entry in &sorted {
        lines.push(format_directory_tool_line(entry));
    }
    if !exposed_directly.is_empty() {
        let mut direct: Vec<&str> = exposed_directly.to_vec();
        direct.sort_unstable();
        direct.dedup();
        lines.push(format!("Exposed directly: {}", direct.join(", ")));
    }
    if include_proxy_footer {
        lines.push(PROXY_USAGE_FOOTER.to_string());
    }
    lines.join("\n")
}

/// Formats the Section 3.2 service directory returned by `zevan__use_project` on activation.
pub(crate) fn format_project_activation_directory(
    pid: &str,
    display_name: &str,
    norm_root: &str,
    view: &SessionView,
    service_summaries: &BTreeMap<String, String>,
) -> String {
    let mut grouped: BTreeMap<String, Vec<ProxyCatalogEntry<'_>>> = BTreeMap::new();
    for tool in view.full_tools() {
        let exposed = tool.name.as_ref();
        let Some(target) = view.mapping.get(exposed) else {
            continue;
        };
        if target.defined_in != pid {
            continue;
        }
        grouped
            .entry(target.upstream.clone())
            .or_default()
            .push(ProxyCatalogEntry::from_tool(tool, target));
    }

    let header = format!("Activated project: {pid} (name: {display_name}, root: {norm_root})");
    if grouped.is_empty() {
        return format!(
            "{header}\nNo tools are currently available for this project (verify that its services are enabled and probed)."
        );
    }

    let mut sections: Vec<String> = Vec::with_capacity(grouped.len() + 2);
    sections.push(header);
    for (server, entries) in &grouped {
        let summary = service_summaries
            .get(server)
            .map(String::as_str)
            .unwrap_or("");
        let is_proxy = view.proxy_upstreams.contains(server);
        let dir = format_service_directory(summary, entries, is_proxy);
        sections.push(format!("### {server}\n{dir}"));
    }
    sections.push(
        "Invoke visible service tools (`<server>` proxy or `<server>__<tool>` native) directly; use `zevan__call_tool` only as a fallback if your client does not refresh `tools/list` after `zevan__use_project`."
            .to_string(),
    );
    sections.join("\n\n")
}

/// Formats the project tool summary returned by `zevan__use_project` (Section 3.2 directory format).
pub(crate) fn format_auto_project_tools_summary(
    snapshot: &ConfigSnapshot,
    store: &ZevanStore,
    view: &SessionView,
    active_project: Option<&str>,
) -> String {
    let Some(pid) = active_project else {
        let global_count = view
            .mapping
            .values()
            .filter(|target| target.defined_in == "global")
            .count();
        return format!(
            "Switched back to global-only mode (no active project; {global_count} global tools available).\nInvoke visible service tools (`<server>` proxy or `<server>__<tool>` native) directly; use `zevan__call_tool` only as a fallback if your client does not refresh `tools/list`."
        );
    };

    let (display_name, norm_root) = snapshot
        .projects
        .get(pid)
        .map(|pdoc| {
            (
                sanitize_for_prompt(pdoc.data.display_name(pid), 64),
                sanitize_for_prompt(&pdoc.data.root.trim().replace('\\', "/"), 200),
            )
        })
        .unwrap_or_else(|| (sanitize_for_prompt(pid, 64), String::new()));

    let project_root = snapshot.projects.get(pid).map(|d| d.data.root.as_str());
    let mut summaries = BTreeMap::new();
    for (uname, def) in &snapshot.global.data.upstreams {
        if !def.project_scope.contains_project(pid) {
            continue;
        }
        let (cat_scope_name, fp_root) = def.effective_runtime_scope(project_root.map(|r| (pid, r)));
        let fp = snapshot.catalog_fingerprint_for(cat_scope_name, uname, def, fp_root);
        let cat = store
            .get_catalog_cached(uname, catalog_scope_key(cat_scope_name), &fp)
            .ok()
            .flatten();
        summaries.insert(
            uname.clone(),
            resolve_service_summary(snapshot, uname, cat.as_deref().map(|c| &c.entry)),
        );
    }

    format_project_activation_directory(pid, &display_name, &norm_root, view, &summaries)
}

/// Offloads project activation tool summary formatting and catalog reads onto Tokio's blocking pool.
pub(crate) async fn format_auto_project_tools_summary_async(
    snapshot: Arc<ConfigSnapshot>,
    store: Arc<ZevanStore>,
    view: Arc<SessionView>,
    active_project: Option<String>,
) -> String {
    let fallback_pid = active_project.clone();
    tokio::task::spawn_blocking(move || {
        format_auto_project_tools_summary(&snapshot, &store, &view, active_project.as_deref())
    })
    .await
    .unwrap_or_else(|_| match fallback_pid {
        Some(pid) => format!("Activated project: {pid}"),
        None => "Switched back to global-only mode.".to_string(),
    })
}

/// Formats a deterministic JSON payload for `action = "schema"` (proxy tool or `zevan__call_tool`).
///
/// Tool descriptions are emitted verbatim without truncation, schemas are losslessly cleaned,
/// and all JSON keys are recursively sorted lexicographically.
pub(crate) fn format_schema_batch_response(
    scoped_server: Option<&str>,
    tools: &[(&Tool, &ToolTarget)],
    errors: &[(String, String)],
) -> String {
    let mut tool_items = Vec::with_capacity(tools.len());
    for &(tool, target) in tools {
        let mut item = Map::new();
        if scoped_server.is_none() {
            item.insert("server".to_string(), Value::String(target.upstream.clone()));
        }
        item.insert(
            "name".to_string(),
            Value::String(tool.name.as_ref().to_string()),
        );
        item.insert(
            "shortName".to_string(),
            Value::String(target.effective_suffix.clone()),
        );
        item.insert(
            "description".to_string(),
            Value::String(tool.description.as_deref().unwrap_or("").to_string()),
        );
        let cleaned = clean_schema_lossless(&tool.input_schema);
        item.insert("inputSchema".to_string(), Value::Object(cleaned));
        tool_items.push(Value::Object(item));
    }

    let mut root = Map::new();
    if let Some(server) = scoped_server {
        root.insert("server".to_string(), Value::String(server.to_string()));
    }
    root.insert("tools".to_string(), Value::Array(tool_items));
    if !errors.is_empty() {
        let err_items: Vec<Value> = errors
            .iter()
            .map(|(tool_name, msg)| {
                let mut e = Map::new();
                e.insert("tool".to_string(), Value::String(tool_name.clone()));
                e.insert("error".to_string(), Value::String(msg.clone()));
                Value::Object(e)
            })
            .collect();
        root.insert("errors".to_string(), Value::Array(err_items));
    }

    let canonical = canonicalize_json_value(Value::Object(root));
    serde_json::to_string(&canonical).unwrap_or_else(|_| "{}".to_string())
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use rmcp::model::ToolAnnotations;
    use serde_json::json;

    use super::*;

    fn mk_tool(name: &str, desc: &str, read_only: Option<bool>, destructive: Option<bool>) -> Tool {
        let schema = Arc::new(
            json!({
                "$schema": "https://json-schema.org/draft/2020-12/schema",
                "type": "object",
                "required": [],
                "properties": {
                    "b": { "type": "string", "default": null, "examples": ["x"] },
                    "a": { "type": "integer", "title": "Count" }
                }
            })
            .as_object()
            .cloned()
            .unwrap(),
        );
        let mut tool = Tool::new(name.to_string(), desc.to_string(), schema);
        if read_only.is_some() || destructive.is_some() {
            let mut ann = ToolAnnotations::default();
            ann.read_only_hint = read_only;
            ann.destructive_hint = destructive;
            tool.annotations = Some(ann);
        }
        tool
    }

    #[test]
    fn service_directory_sorts_alphabetically_caps_purpose_and_respects_explicit_annotations() {
        let long_desc = "Search across every indexed document and return ranked passages with metadata. Second sentence omitted.";
        let find_schema = json!({
            "type": "object",
            "required": ["query"],
            "properties": {
                "target_uri": { "type": "string" },
                "limit": { "type": "integer" },
                "query": { "type": "string" },
                "context_type": { "type": "string" }
            }
        });
        let entries = vec![
            ProxyCatalogEntry {
                short_name: "delete_item",
                original_name: "delete_item",
                description: Some("Delete an item permanently."),
                input_schema: None,
                read_only: false,
                destructive: true,
            },
            ProxyCatalogEntry {
                short_name: "read_file",
                original_name: "read_file",
                description: Some("Read file contents. Extra detail."),
                input_schema: find_schema.as_object(),
                read_only: true,
                destructive: false,
            },
            ProxyCatalogEntry {
                short_name: "delete_unannotated",
                original_name: "delete_unannotated",
                description: Some(long_desc),
                input_schema: None,
                read_only: false,
                destructive: false,
            },
        ];

        let dir = format_service_directory("Knowledge base service.", &entries, true);
        let lines: Vec<&str> = dir.lines().collect();
        assert_eq!(lines[0], "Knowledge base service.");
        assert_eq!(lines[1], "Tools (3):");
        assert_eq!(
            lines[2],
            "- delete_item(): Delete an item permanently [destructive]"
        );
        assert!(lines[3].starts_with("- delete_unannotated(): "));
        assert!(!lines[3].contains("[destructive]"));
        assert!(!lines[3].contains("[read-only]"));
        let purpose = lines[3].strip_prefix("- delete_unannotated(): ").unwrap();
        assert!(purpose.chars().count() <= PROXY_TOOL_PURPOSE_MAX_CHARS);
        assert_eq!(
            lines[4],
            "- read_file(query*, context_type?, limit?, target_uri?): Read file contents [read-only]"
        );
        assert_eq!(lines[5], PROXY_USAGE_FOOTER);
    }

    #[test]
    fn param_signature_formats_zero_sorted_and_capped_params() {
        let cases = [
            (json!({ "type": "object" }), "()"),
            (json!({ "type": "object", "properties": {} }), "()"),
            (
                json!({
                    "type": "object",
                    "required": ["query"],
                    "properties": {
                        "target_uri": { "type": "string" },
                        "limit": { "type": "integer" },
                        "query": { "type": "string" },
                        "context_type": { "type": "string" }
                    }
                }),
                "(query*, context_type?, limit?, target_uri?)",
            ),
            (
                json!({
                    "type": "object",
                    "required": ["b", "a"],
                    "properties": {
                        "j": {}, "i": {}, "h": {}, "g": {}, "f": {},
                        "e": {}, "d": {}, "c": {}, "b": {}, "a": {}
                    }
                }),
                "(a*, b*, c?, d?, e?, f?, +4)",
            ),
            (
                json!({
                    "type": "object",
                    "required": ["r7", "r6", "r5", "r4", "r3", "r2", "r1"],
                    "properties": {
                        "opt": {}, "r1": {}, "r2": {}, "r3": {},
                        "r4": {}, "r5": {}, "r6": {}, "r7": {}
                    }
                }),
                "(r1*, r2*, r3*, r4*, r5*, r6*, +2)",
            ),
        ];
        for (schema, expected) in cases {
            assert_eq!(format_param_signature(schema.as_object()), expected);
        }
        assert_eq!(format_param_signature(None), "()");
    }

    #[test]
    fn format_short_purpose_preserves_abbreviations_versions_and_trims_cleanly() {
        let cases = [
            (
                "Search memories (e.g. notes, docs). Second sentence.",
                "Search memories (e.g. notes, docs)",
            ),
            (
                "Compare A vs. B, i.e. fast mode, etc. for ranking.",
                "Compare A vs. B, i.e. fast mode, etc. for ranking",
            ),
            (
                "Supports protocol v1.2 with 3.14 threshold. Extra details.",
                "Supports protocol v1.2 with 3.14 threshold",
            ),
            (
                "Search indexed memories and files under target URI (e.g. viking://user/memories).",
                "Search indexed memories and files under target URI…",
            ),
            (
                "Search all indexed memories and documents under target URI, e.g. viking://foo",
                "Search all indexed memories and documents under target URI…",
            ),
            (
                "Find (v1.2) indexed documents under target URI (e.g. viking://user/memories).",
                "Find (v1.2) indexed documents under target URI…",
            ),
        ];
        for (input, expected) in cases {
            let out = format_short_purpose(Some(input));
            assert_eq!(out, expected, "input: {input}");
            assert!(out.chars().count() <= PROXY_TOOL_PURPOSE_MAX_CHARS);
            assert_eq!(
                out.matches('(').count(),
                out.matches(')').count(),
                "unbalanced parens in `{out}`"
            );
        }
    }

    #[test]
    fn format_short_purpose_handles_unclosed_and_balanced_backticks() {
        let cases = [
            (
                "Press a combination of keys simultaneously — e.g. `Ctrl + C` on desktop",
                "Press a combination of keys simultaneously…",
            ),
            (
                "Press a combination of keys simultaneously — e.g. `Ctrl+C` or `Alt+Tab`",
                "Press a combination of keys simultaneously — e.g. `Ctrl+C`…",
            ),
            (
                "Use `foo` to run bar across all workspace modules and report detailed results",
                "Use `foo` to run bar across all workspace modules and…",
            ),
            (
                "Use `foo` to run the workspace command `bar baz qux quux corge` safely",
                "Use `foo` to run the workspace command…",
            ),
            (
                "Press a combination of keys simultaneously — e.g. hotkey `按键`",
                "Press a combination of keys simultaneously — e.g. hotkey…",
            ),
            (
                "Execute target command with explicit flag prefix: `alpha beta gamma delta`",
                "Execute target command with explicit flag prefix…",
            ),
        ];
        for (input, expected) in cases {
            let out = format_short_purpose(Some(input));
            assert_eq!(out, expected, "input: {input}");
            assert!(out.chars().count() <= PROXY_TOOL_PURPOSE_MAX_CHARS);
            assert_eq!(
                out.matches('`').count() % 2,
                0,
                "odd unclosed backticks in `{out}`"
            );
        }
    }

    #[test]
    fn schema_batch_response_is_deterministic_lossless_and_untruncated() {
        let long_desc = "Detailed documentation paragraph. ".repeat(40);
        let t1 = mk_tool("svc__search", &long_desc, Some(true), None);
        let target1 = ToolTarget {
            defined_in: "global".into(),
            upstream: "svc".into(),
            original_name: "search".into(),
            effective_suffix: "search".into(),
            alias_suffix: None,
        };
        let out = format_schema_batch_response(Some("svc"), &[(&t1, &target1)], &[]);
        let parsed: Value = serde_json::from_str(&out).unwrap();
        assert_eq!(parsed["server"], "svc");
        assert_eq!(parsed["tools"][0]["description"], long_desc);
        assert_eq!(parsed["tools"][0]["name"], "svc__search");
        assert_eq!(parsed["tools"][0]["shortName"], "search");
        assert!(parsed["tools"][0]["inputSchema"].get("$schema").is_none());
        assert!(parsed["tools"][0]["inputSchema"].get("required").is_none());
        assert_eq!(
            parsed["tools"][0]["inputSchema"]["properties"]["b"]["examples"],
            json!(["x"])
        );
        assert_eq!(
            parsed["tools"][0]["inputSchema"]["properties"]["a"]["title"],
            "Count"
        );
        // Deterministic canonical key order.
        assert_eq!(
            out,
            format_schema_batch_response(Some("svc"), &[(&t1, &target1)], &[])
        );
    }
}
