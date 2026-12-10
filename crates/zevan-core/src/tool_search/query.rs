//! Tolerant tool name prefix stripping, call argument parsing, and typo suggestions.

use std::borrow::Cow;

use serde_json::{Map, Value};

use crate::{
    config::ConfigSnapshot, mcp_routing::validate_tool_target_in_snapshot, naming::SessionView,
};

/// Maximum number of closest candidate tool names returned when a tool lookup misses.
pub(crate) const CALL_TOOL_SUGGESTION_LIMIT: usize = 5;

/// Strips common client-added gateway prefixes (`mcp__zevan__`, `mcp_zevan_`, `zevan__`).
pub(crate) fn strip_client_tool_prefix(raw: &str) -> &str {
    let trimmed = raw.trim();
    let lower = trimmed.to_ascii_lowercase();
    for prefix in ["mcp__zevan__", "mcp_zevan_", "zevan__"] {
        if lower.starts_with(prefix) && trimmed.len() > prefix.len() {
            return &trimmed[prefix.len()..];
        }
    }
    trimmed
}

/// Parses tool call `arguments`, tolerating stringified JSON objects and defaulting omitted/null to `{}`.
pub(crate) fn parse_tolerant_call_arguments(
    val: Option<&Value>,
) -> Result<rmcp::model::JsonObject, String> {
    match val {
        None | Some(Value::Null) => Ok(Map::new()),
        Some(Value::Object(obj)) => Ok(obj.clone()),
        Some(Value::String(raw)) => {
            let trimmed = raw.trim();
            if trimmed.is_empty() {
                return Ok(Map::new());
            }
            let parsed: Value = serde_json::from_str(trimmed).map_err(|e| {
                format!("Parameter `arguments` JSON string could not be parsed: {e}")
            })?;
            match parsed {
                Value::Object(obj) => Ok(obj),
                _ => Err("Parameter `arguments` JSON string must decode to a JSON object.".into()),
            }
        }
        Some(_) => Err("Parameter `arguments` must be a JSON object.".into()),
    }
}

/// Computes Levenshtein edit distance on lowercase characters for typo suggestions.
fn edit_distance(a: &str, b: &str) -> usize {
    let a_chars: Vec<char> = a.chars().collect();
    let b_chars: Vec<char> = b.chars().collect();
    let m = a_chars.len();
    let n = b_chars.len();
    if m == 0 {
        return n;
    }
    if n == 0 {
        return m;
    }
    let mut prev: Vec<usize> = (0..=n).collect();
    let mut curr = vec![0usize; n + 1];
    for i in 1..=m {
        curr[0] = i;
        for j in 1..=n {
            let cost = usize::from(a_chars[i - 1] != b_chars[j - 1]);
            curr[j] = (prev[j] + 1).min(curr[j - 1] + 1).min(prev[j - 1] + cost);
        }
        std::mem::swap(&mut prev, &mut curr);
    }
    prev[n]
}

/// Suggests up to `limit` closest live-visible tool names (optionally filtered to one server) on lookup miss.
pub(crate) fn suggest_closest_tools(
    snap: &ConfigSnapshot,
    visibility_agent: &str,
    view: &SessionView,
    server_filter: Option<&str>,
    raw_tool: &str,
    limit: usize,
) -> Vec<String> {
    let q_norm = strip_client_tool_prefix(raw_tool);
    let q_lower = q_norm.to_ascii_lowercase();
    if q_lower.is_empty() || limit == 0 {
        return Vec::new();
    }

    let mut ranked: Vec<(u8, usize, String)> = Vec::new();
    for (exposed, target) in &view.mapping {
        if let Some(srv) = server_filter
            && target.upstream != srv
        {
            continue;
        }
        if validate_tool_target_in_snapshot(snap, target, visibility_agent).is_err() {
            continue;
        }
        let exposed_lower = exposed.to_ascii_lowercase();
        let suffix_lower = target.effective_suffix.to_ascii_lowercase();
        let orig_lower = target.original_name.to_ascii_lowercase();

        let substring_hit = exposed_lower.contains(&q_lower)
            || suffix_lower.contains(&q_lower)
            || orig_lower.contains(&q_lower);
        let dist = edit_distance(&q_lower, &exposed_lower)
            .min(edit_distance(&q_lower, &suffix_lower))
            .min(edit_distance(&q_lower, &orig_lower));
        let max_len = q_lower
            .chars()
            .count()
            .max(suffix_lower.chars().count())
            .max(1);
        let fuzzy_close = dist * 2 <= max_len + 2;
        if substring_hit || fuzzy_close {
            let display_name = if server_filter.is_some() {
                target.effective_suffix.clone()
            } else {
                exposed.clone()
            };
            let priority = if substring_hit { 0 } else { 1 };
            ranked.push((priority, dist, display_name));
        }
    }

    ranked.sort_by(|a, b| {
        a.0.cmp(&b.0)
            .then_with(|| a.1.cmp(&b.1))
            .then_with(|| a.2.cmp(&b.2))
    });
    ranked
        .into_iter()
        .take(limit)
        .map(|(_, _, name)| name)
        .collect()
}

/// Formats a human-readable suggestion suffix when candidate tool names exist.
pub(crate) fn format_tool_suggestions_hint(candidates: &[String]) -> Cow<'static, str> {
    if candidates.is_empty() {
        Cow::Borrowed("")
    } else {
        Cow::Owned(format!(" Closest tools: {}.", candidates.join(", ")))
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    #[test]
    fn strip_client_prefix_and_parse_tolerant_arguments() {
        assert_eq!(
            strip_client_tool_prefix("mcp__zevan__db__query"),
            "db__query"
        );
        assert_eq!(strip_client_tool_prefix("zevan__db__query"), "db__query");
        assert_eq!(strip_client_tool_prefix("db__query"), "db__query");

        assert!(parse_tolerant_call_arguments(None).unwrap().is_empty());
        assert!(
            parse_tolerant_call_arguments(Some(&Value::Null))
                .unwrap()
                .is_empty()
        );
        let parsed = parse_tolerant_call_arguments(Some(&json!("{\"q\":\"ok\"}"))).unwrap();
        assert_eq!(parsed.get("q"), Some(&json!("ok")));
        assert!(parse_tolerant_call_arguments(Some(&json!("[1,2]"))).is_err());
        assert!(parse_tolerant_call_arguments(Some(&json!(42))).is_err());
    }
}
