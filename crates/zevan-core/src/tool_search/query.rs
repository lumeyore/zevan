//! On-demand tool search scoring, CJK/English matching, and tolerant `zevan__call_tool` helpers.

use std::{
    borrow::Cow,
    collections::{BTreeMap, HashSet},
};

use rmcp::model::Tool;
use serde_json::{Map, Value};

use crate::{
    config::ConfigSnapshot,
    naming::{SessionView, ToolTarget},
};

use super::{
    format::{
        EXACT_MATCH_RELATED_LIMIT, format_empty_query_tool_index, format_exact_match_response,
        format_fuzzy_search_response,
    },
    truncate_chars,
};

/// Minimum relevance score required for a tool to match a non-empty search query.
const MIN_SEARCH_RELEVANCE_SCORE: i32 = 25;

/// Maximum number of closest candidate tool names returned on a `zevan__call_tool` miss.
pub(crate) const CALL_TOOL_SUGGESTION_LIMIT: usize = 5;

/// Extracts the concise first clause from a tool or server description.
pub(crate) fn extract_first_clause(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    let first_line = trimmed.lines().next().unwrap_or(trimmed).trim();
    let mut end_byte = first_line.len();
    for (idx, ch) in first_line.char_indices() {
        if matches!(ch, '.' | ';' | '。' | '；' | '!' | '！' | '?' | '？') {
            let next_byte = idx + ch.len_utf8();
            let next_is_boundary = first_line[next_byte..]
                .chars()
                .next()
                .is_none_or(|n| n.is_whitespace());
            if next_is_boundary || !ch.is_ascii() {
                end_byte = idx;
                break;
            }
        }
    }
    truncate_chars(first_line[..end_byte].trim(), 120)
}

/// Splits an identifier or sentence into lowercase ASCII word tokens (handling snake_case, kebab-case, camelCase).
fn tokenize_ascii_words(text: &str) -> Vec<String> {
    let mut tokens = Vec::new();
    let mut current = String::new();
    let mut prev_lower = false;

    for ch in text.chars() {
        if ch.is_ascii_alphanumeric() {
            if ch.is_ascii_uppercase() && prev_lower && !current.is_empty() {
                tokens.push(std::mem::take(&mut current));
            }
            let lower = ch.to_ascii_lowercase();
            prev_lower = ch.is_ascii_lowercase();
            current.push(lower);
        } else if !current.is_empty() {
            tokens.push(std::mem::take(&mut current));
            prev_lower = false;
        } else {
            prev_lower = false;
        }
    }
    if !current.is_empty() {
        tokens.push(current);
    }
    tokens
}

/// Applies lightweight deterministic English stemming for tool search matching.
fn stem_english_word(word: &str) -> String {
    if word.len() <= 3 {
        return word.to_string();
    }
    if let Some(stem) = word.strip_suffix("ies")
        && stem.len() >= 2
    {
        return format!("{stem}y");
    }
    for suffix in ["ing", "tion", "ment", "ed", "es", "er"] {
        if let Some(stem) = word.strip_suffix(suffix)
            && stem.len() >= 3
        {
            return stem.to_string();
        }
    }
    if let Some(stem) = word.strip_suffix('s')
        && !word.ends_with("ss")
        && stem.len() >= 3
    {
        return stem.to_string();
    }
    word.to_string()
}

fn is_cjk_char(ch: char) -> bool {
    matches!(
        ch as u32,
        0x3400..=0x4DBF
            | 0x4E00..=0x9FFF
            | 0xF900..=0xFAFF
            | 0x3040..=0x309F
            | 0x30A0..=0x30FF
            | 0xAC00..=0xD7AF
    )
}

fn is_cjk_stop_rune(ch: char) -> bool {
    matches!(
        ch,
        '的' | '了'
            | '着'
            | '过'
            | '呢'
            | '吗'
            | '吧'
            | '啊'
            | '把'
            | '被'
            | '给'
            | '让'
            | '在'
            | '是'
            | '这'
            | '那'
            | '个'
            | '一'
            | '些'
            | '和'
            | '与'
            | '及'
            | '或'
            | '也'
            | '都'
            | '就'
            | '很'
            | '太'
            | '请'
            | '帮'
            | '我'
            | '你'
            | '他'
            | '们'
            | '要'
            | '想'
            | '用'
            | '来'
            | '去'
            | '到'
            | '从'
            | '向'
            | '对'
    )
}

/// Extracts CJK 2-grams (with stop-rune stripping) from spaceless CJK text runs.
fn extract_cjk_bigrams(text: &str) -> Vec<String> {
    let mut bigrams = Vec::new();
    let mut run: Vec<char> = Vec::new();

    let flush_run = |run: &mut Vec<char>, out: &mut Vec<String>| {
        if run.len() == 1 {
            out.push(run[0].to_string());
        } else if run.len() >= 2 {
            for pair in run.windows(2) {
                let mut bg = String::with_capacity(6);
                bg.push(pair[0]);
                bg.push(pair[1]);
                out.push(bg);
            }
        }
        run.clear();
    };

    for ch in text.chars() {
        if is_cjk_char(ch) {
            if !is_cjk_stop_rune(ch) {
                run.push(ch);
            }
        } else {
            flush_run(&mut run, &mut bigrams);
        }
    }
    flush_run(&mut run, &mut bigrams);
    bigrams
}

/// Normalizes a client-prefixed tool name by stripping common gateway prefixes (`mcp__zevan__`, `zevan__`, etc.).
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

/// Scores a single candidate tool against a search query.
fn score_tool_match(
    tool: &Tool,
    target: &ToolTarget,
    server_summary: &str,
    query_raw: &str,
    query_words: &[(String, String)],
    query_cjk: &[String],
) -> i32 {
    let exposed = tool.name.as_ref();
    let orig = target.original_name.as_str();
    let suffix = target.effective_suffix.as_str();
    let desc = tool.description.as_deref().unwrap_or("");
    let q_norm = strip_client_tool_prefix(query_raw);
    let q_lower = q_norm.to_ascii_lowercase();

    let mut score = 0i32;

    // Exact name matching takes highest priority.
    if exposed.eq_ignore_ascii_case(query_raw) || exposed.eq_ignore_ascii_case(q_norm) {
        score += 1000;
    } else if orig.eq_ignore_ascii_case(q_norm) || suffix.eq_ignore_ascii_case(q_norm) {
        score += 900;
    } else if q_lower.len() >= 2 && !(query_words.is_empty() && query_cjk.is_empty()) {
        let exposed_lower = exposed.to_ascii_lowercase();
        let orig_lower = orig.to_ascii_lowercase();
        if exposed_lower.contains(&q_lower) || orig_lower.contains(&q_lower) {
            score += 220;
        } else if desc.to_ascii_lowercase().contains(&q_lower) {
            score += 90;
        }
    }

    // English token + stemming + prefix matching.
    if !query_words.is_empty() {
        let name_tokens: Vec<(String, String)> = tokenize_ascii_words(exposed)
            .into_iter()
            .chain(tokenize_ascii_words(orig))
            .map(|w| {
                let st = stem_english_word(&w);
                (w, st)
            })
            .collect();
        let server_tokens: Vec<(String, String)> = tokenize_ascii_words(&target.upstream)
            .into_iter()
            .chain(tokenize_ascii_words(server_summary))
            .map(|w| {
                let st = stem_english_word(&w);
                (w, st)
            })
            .collect();
        let desc_tokens: Vec<(String, String)> = tokenize_ascii_words(desc)
            .into_iter()
            .map(|w| {
                let st = stem_english_word(&w);
                (w, st)
            })
            .collect();

        let mut matched_terms = 0usize;
        for (qw, qstem) in query_words {
            let mut best_term = 0i32;
            for (tw, tstem) in &name_tokens {
                if tw == qw {
                    best_term = best_term.max(65);
                } else if tstem == qstem
                    || (qw.len() >= 3 && (tw.starts_with(qw) || tstem.starts_with(qstem)))
                {
                    best_term = best_term.max(45);
                }
            }
            for (tw, tstem) in &server_tokens {
                if tw == qw {
                    best_term = best_term.max(38);
                } else if tstem == qstem || (qw.len() >= 3 && tw.starts_with(qw)) {
                    best_term = best_term.max(25);
                }
            }
            for (tw, tstem) in &desc_tokens {
                if tw == qw {
                    best_term = best_term.max(28);
                } else if tstem == qstem
                    || (qw.len() >= 3 && (tw.starts_with(qw) || tstem.starts_with(qstem)))
                {
                    best_term = best_term.max(18);
                }
            }
            if best_term > 0 {
                matched_terms += 1;
                score += best_term;
            }
        }
        if matched_terms == query_words.len() && query_words.len() >= 2 {
            score += 50;
        }
    }

    // CJK stop-rune stripped 2-gram matching.
    if !query_cjk.is_empty() {
        let name_cjk: HashSet<String> = extract_cjk_bigrams(exposed)
            .into_iter()
            .chain(extract_cjk_bigrams(orig))
            .collect();
        let body_cjk: HashSet<String> = extract_cjk_bigrams(desc)
            .into_iter()
            .chain(extract_cjk_bigrams(server_summary))
            .collect();

        let mut matched_bg = 0usize;
        for bg in query_cjk {
            if name_cjk.contains(bg) {
                score += 55;
                matched_bg += 1;
            } else if body_cjk.contains(bg) {
                score += 32;
                matched_bg += 1;
            }
        }
        if matched_bg * 2 >= query_cjk.len() && matched_bg > 0 {
            score += 40;
        }
    }

    score
}

/// Finds a unique exact match by exposed name or unambiguous original upstream name.
fn find_exact_tool_match<'a>(
    filtered: &[(&'a Tool, &'a ToolTarget)],
    query_trimmed: &str,
) -> Option<(&'a Tool, &'a ToolTarget)> {
    let q_norm = strip_client_tool_prefix(query_trimmed);

    let exposed_hits: Vec<(&Tool, &ToolTarget)> = filtered
        .iter()
        .copied()
        .filter(|(tool, _)| {
            tool.name.eq_ignore_ascii_case(query_trimmed) || tool.name.eq_ignore_ascii_case(q_norm)
        })
        .collect();
    if exposed_hits.len() == 1 {
        return Some(exposed_hits[0]);
    }
    if !exposed_hits.is_empty() {
        return None;
    }

    let original_hits: Vec<(&Tool, &ToolTarget)> = filtered
        .iter()
        .copied()
        .filter(|(_, target)| {
            target.original_name.eq_ignore_ascii_case(q_norm)
                || target.effective_suffix.eq_ignore_ascii_case(q_norm)
        })
        .collect();
    if original_hits.len() == 1 {
        return Some(original_hits[0]);
    }
    None
}

/// Formats a zero-match summary listing available visible servers and sample tools.
fn format_zero_match_summary(
    query: &str,
    server_filter: Option<&str>,
    all_candidates: &[(&Tool, &ToolTarget)],
) -> String {
    let mut by_server: BTreeMap<&str, Vec<&str>> = BTreeMap::new();
    let mut has_cjk_catalog = false;
    let mut has_ascii_catalog = false;
    for (tool, target) in all_candidates {
        by_server
            .entry(target.upstream.as_str())
            .or_default()
            .push(tool.name.as_ref());
        let text = tool.description.as_deref().unwrap_or("");
        if text.chars().any(is_cjk_char) || tool.name.chars().any(is_cjk_char) {
            has_cjk_catalog = true;
        }
        if tool.name.chars().any(|c| c.is_ascii_alphabetic()) {
            has_ascii_catalog = true;
        }
    }

    let mut out = match server_filter {
        Some(srv) => format!("No matching tools found for query `{query}` in server `{srv}`."),
        None => format!("No matching tools found for query `{query}`."),
    };

    if by_server.is_empty() {
        out.push_str("\nNo tools are currently visible in this session.");
        return out;
    }

    out.push_str("\nAvailable visible servers:");
    for (srv, tools) in &by_server {
        let samples: Vec<&str> = tools.iter().copied().take(5).collect();
        let more = if tools.len() > 5 {
            format!(", +{} more", tools.len() - 5)
        } else {
            String::new()
        };
        out.push_str(&format!("\n- {srv}: {}{more}", samples.join(", ")));
    }

    let query_has_non_ascii = !query.is_ascii();
    if query_has_non_ascii && has_ascii_catalog && !has_cjk_catalog {
        out.push_str(
            "\nHint: available tools are named and described in English; retry with concise English keywords.",
        );
    }
    out
}

/// Executes the `zevan__find_tools` search engine against the active session view.
pub(crate) fn execute_find_tools(
    snap: &ConfigSnapshot,
    view: &SessionView,
    query: Option<&str>,
    server: Option<&str>,
) -> String {
    let server_filter = server
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_ascii_lowercase);
    let query_trimmed = query.map(str::trim).unwrap_or("");

    let all_visible: Vec<(&Tool, &ToolTarget)> = view
        .full_tools()
        .iter()
        .filter_map(|tool| {
            let target = view.mapping.get(tool.name.as_ref())?;
            Some((tool, target))
        })
        .collect();

    let filtered: Vec<(&Tool, &ToolTarget)> = all_visible
        .iter()
        .copied()
        .filter(|(_, target)| {
            server_filter
                .as_deref()
                .is_none_or(|srv| target.upstream.eq_ignore_ascii_case(srv))
        })
        .collect();

    // Empty query: return compact server-grouped pure tool-name index (no descriptions or schemas).
    if query_trimmed.is_empty() {
        if filtered.is_empty() {
            return format_zero_match_summary("", server_filter.as_deref(), &all_visible);
        }
        return format_empty_query_tool_index(&filtered, server_filter.as_deref());
    }

    let query_words: Vec<(String, String)> = tokenize_ascii_words(query_trimmed)
        .into_iter()
        .map(|w| {
            let st = stem_english_word(&w);
            (w, st)
        })
        .collect();
    let query_cjk = extract_cjk_bigrams(query_trimmed);

    // Exact-match fast path: emit only that 1 tool in full (untruncated description + schema).
    if let Some((exact_tool, exact_target)) = find_exact_tool_match(&filtered, query_trimmed) {
        let server_summary = snap
            .global
            .data
            .upstreams
            .get(&exact_target.upstream)
            .and_then(|d| d.description.as_deref().or(d.title.as_deref()))
            .unwrap_or("");
        let mut siblings: Vec<(i32, &str)> = filtered
            .iter()
            .filter(|(tool, target)| {
                target.upstream == exact_target.upstream && tool.name != exact_tool.name
            })
            .map(|(tool, target)| {
                let score = score_tool_match(
                    tool,
                    target,
                    server_summary,
                    query_trimmed,
                    &query_words,
                    &query_cjk,
                );
                (score, tool.name.as_ref())
            })
            .collect();
        siblings.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| a.1.cmp(b.1)));
        let related: Vec<String> = siblings
            .into_iter()
            .take(EXACT_MATCH_RELATED_LIMIT)
            .map(|(_, name)| name.to_string())
            .collect();
        return format_exact_match_response(query_trimmed, exact_tool, exact_target, &related);
    }

    let mut scored: Vec<(i32, &Tool, &ToolTarget)> = Vec::new();
    for &(tool, target) in &filtered {
        let server_summary = snap
            .global
            .data
            .upstreams
            .get(&target.upstream)
            .and_then(|d| d.description.as_deref().or(d.title.as_deref()))
            .unwrap_or("");
        let score = score_tool_match(
            tool,
            target,
            server_summary,
            query_trimmed,
            &query_words,
            &query_cjk,
        );
        if score >= MIN_SEARCH_RELEVANCE_SCORE {
            scored.push((score, tool, target));
        }
    }

    if scored.is_empty() {
        return format_zero_match_summary(query_trimmed, server_filter.as_deref(), &all_visible);
    }

    scored.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| a.1.name.cmp(&b.1.name)));

    format_fuzzy_search_response(query_trimmed, server_filter.as_deref(), &scored)
}

/// Parses `zevan__call_tool` `arguments`, tolerating stringified JSON objects.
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

/// Computes bounded Levenshtein edit distance on lowercase characters for typo suggestions.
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

/// Suggests up to `limit` closest visible tool names when a `zevan__call_tool` lookup misses.
pub(crate) fn suggest_closest_tools(
    snap: &ConfigSnapshot,
    view: &SessionView,
    raw_tool: &str,
    limit: usize,
) -> Vec<String> {
    let q_norm = strip_client_tool_prefix(raw_tool);
    let q_lower = q_norm.to_ascii_lowercase();
    let query_words: Vec<(String, String)> = tokenize_ascii_words(q_norm)
        .into_iter()
        .map(|w| {
            let st = stem_english_word(&w);
            (w, st)
        })
        .collect();
    let query_cjk = extract_cjk_bigrams(q_norm);

    let mut ranked: Vec<(i32, usize, String)> = Vec::new();
    for tool in view.full_tools() {
        let exposed = tool.name.as_ref();
        let Some(target) = view.mapping.get(exposed) else {
            continue;
        };
        let server_summary = snap
            .global
            .data
            .upstreams
            .get(&target.upstream)
            .and_then(|d| d.description.as_deref().or(d.title.as_deref()))
            .unwrap_or("");
        let search_score = score_tool_match(
            tool,
            target,
            server_summary,
            q_norm,
            &query_words,
            &query_cjk,
        );
        let exposed_lower = exposed.to_ascii_lowercase();
        let suffix_lower = target.effective_suffix.to_ascii_lowercase();
        let dist =
            edit_distance(&q_lower, &exposed_lower).min(edit_distance(&q_lower, &suffix_lower));
        let max_len = q_lower
            .chars()
            .count()
            .max(suffix_lower.chars().count())
            .max(1);
        let fuzzy_close = dist * 2 <= max_len + 2;
        if search_score > 0 || fuzzy_close {
            ranked.push((search_score, dist, exposed.to_string()));
        }
    }

    ranked.sort_by(|a, b| {
        b.0.cmp(&a.0)
            .then_with(|| a.1.cmp(&b.1))
            .then_with(|| a.2.cmp(&b.2))
    });
    ranked
        .into_iter()
        .take(limit)
        .map(|(_, _, name)| name)
        .collect()
}

/// Helper alias returning a human-readable suggestion suffix if candidates exist.
pub(crate) fn format_tool_suggestions_hint(candidates: &[String]) -> Cow<'static, str> {
    if candidates.is_empty() {
        Cow::Borrowed("")
    } else {
        Cow::Owned(format!(" Closest tools: {}.", candidates.join(", ")))
    }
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
        naming::{AUTO_CALL_TOOL, AUTO_FIND_TOOLS, AUTO_USE_PROJECT_TOOL, SessionView, ToolTarget},
        tool_search::{
            FIND_TOOLS_CATALOG_CHAR_BUDGET, build_auto_call_tool_meta, build_auto_use_project_tool,
            build_find_tools_catalog_description, is_always_load_tool, maybe_fold_session_view,
        },
    };

    fn mk_schema(props: &[(&str, &str)]) -> Arc<Map<String, Value>> {
        let mut pmap = Map::new();
        for (k, t) in props {
            pmap.insert((*k).into(), json!({ "type": t }));
        }
        let mut root = Map::new();
        root.insert("type".into(), json!("object"));
        root.insert("properties".into(), Value::Object(pmap));
        Arc::new(root)
    }

    fn mk_tool(name: &str, desc: &str, props: &[(&str, &str)], always_key: Option<&str>) -> Tool {
        let mut t = Tool::new(name.to_string(), desc.to_string(), mk_schema(props));
        if let Some(key) = always_key {
            t.meta = serde_json::from_value(json!({ key: true })).ok();
        }
        t
    }

    fn mk_snapshot(upstreams: IndexMap<String, UpstreamDef>) -> ConfigSnapshot {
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

    fn mk_target(defined_in: &str, upstream: &str, orig: &str) -> ToolTarget {
        ToolTarget {
            defined_in: defined_in.into(),
            upstream: upstream.into(),
            original_name: orig.into(),
            effective_suffix: orig.into(),
            alias_suffix: None,
        }
    }

    #[test]
    fn find_tools_catalog_fair_budget_and_always_load_exemption() {
        let mut ups = IndexMap::new();
        ups.insert(
            "tiny".into(),
            UpstreamDef::test_http("http://127.0.0.1:19101/mcp"),
        );
        ups.insert(
            "big-a".into(),
            UpstreamDef::test_http("http://127.0.0.1:19102/mcp"),
        );
        ups.insert(
            "big-b".into(),
            UpstreamDef {
                project_scope: ProjectScope::selected(["alpha"]),
                ..UpstreamDef::test_http("http://127.0.0.1:19103/mcp")
            },
        );
        let snap = mk_snapshot(ups);

        let mut tools = Vec::new();
        let mut mapping = IndexMap::new();
        for (i, key) in [Some("anthropic/alwaysLoad"), Some("antigravity/alwaysLoad")]
            .into_iter()
            .enumerate()
        {
            let orig = format!("pin_{i}");
            let exp = format!("tiny__{orig}");
            let t = mk_tool(&exp, "Pinned tool.", &[("id", "string")], key);
            assert!(is_always_load_tool(&t));
            mapping.insert(exp, mk_target("global", "tiny", &orig));
            tools.push(t);
        }
        for srv in ["big-a", "big-b"] {
            let defined_in = if srv == "big-a" { "global" } else { "alpha" };
            for i in 0..25 {
                let orig = format!("long_operation_handler_{i:02}");
                let exp = format!("{srv}__{orig}");
                mapping.insert(exp.clone(), mk_target(defined_in, srv, &orig));
                tools.push(mk_tool(&exp, "Handles bulk operations.", &[], None));
            }
        }

        // Catalog stays within 1200 chars, includes short server in full, and never starves others.
        let catalog = build_find_tools_catalog_description(&snap, &tools, &mapping);
        assert!(
            catalog.chars().count() <= FIND_TOOLS_CATALOG_CHAR_BUDGET,
            "catalog exceeded 1200 chars: {}",
            catalog.chars().count()
        );
        assert!(catalog.contains("tiny__pin_0"));
        assert!(catalog.contains("tiny__pin_1"));
        assert!(catalog.contains("- big-a:"));
        assert!(catalog.contains("- big-b:"));

        // Auto-mode folded view preserves meta-tools and alwaysLoad tools.
        let mut auto_tools = vec![
            build_auto_use_project_tool("- alpha"),
            build_auto_call_tool_meta(),
        ];
        auto_tools.extend(tools.clone());
        let auto_view = maybe_fold_session_view(
            SessionView {
                tools: auto_tools,
                searchable_tools: None,
                on_demand: false,
                mapping: mapping.clone(),
                instructions: None,
                auto_project_index: None,
            },
            &snap,
            true,
            ToolsModeOverride::Auto,
        );
        assert!(auto_view.on_demand);
        let auto_names: Vec<&str> = auto_view.tools.iter().map(|t| t.name.as_ref()).collect();
        assert_eq!(
            auto_names,
            vec![
                AUTO_USE_PROJECT_TOOL,
                AUTO_FIND_TOOLS,
                AUTO_CALL_TOOL,
                "tiny__pin_0",
                "tiny__pin_1"
            ]
        );
        assert_eq!(auto_view.full_tools().len(), tools.len());

        // Isolated `/gateway?project=<id>` folded view strictly omits `zevan__use_project` and `project` param.
        let iso_view = maybe_fold_session_view(
            SessionView {
                tools: tools.clone(),
                searchable_tools: None,
                on_demand: false,
                mapping,
                instructions: None,
                auto_project_index: None,
            },
            &snap,
            false,
            ToolsModeOverride::Auto,
        );
        let iso_names: Vec<&str> = iso_view.tools.iter().map(|t| t.name.as_ref()).collect();
        assert_eq!(
            iso_names,
            vec![
                AUTO_FIND_TOOLS,
                AUTO_CALL_TOOL,
                "tiny__pin_0",
                "tiny__pin_1"
            ]
        );
        assert!(!iso_names.contains(&AUTO_USE_PROJECT_TOOL));
        let iso_call = iso_view
            .tools
            .iter()
            .find(|t| t.name.as_ref() == AUTO_CALL_TOOL)
            .unwrap();
        let props = iso_call
            .input_schema
            .get("properties")
            .unwrap()
            .as_object()
            .unwrap();
        assert!(!props.contains_key("project"));
    }

    #[test]
    fn execute_find_tools_empty_english_stemming_cjk_bigrams_tiers_and_zero_match() {
        let mut ups = IndexMap::new();
        ups.insert(
            "fs".into(),
            UpstreamDef::test_http("http://127.0.0.1:19201/mcp"),
        );
        ups.insert(
            "shop".into(),
            UpstreamDef::test_http("http://127.0.0.1:19202/mcp"),
        );
        let snap = mk_snapshot(ups);

        let mut tools = Vec::new();
        let mut mapping = IndexMap::new();
        for i in 0..24 {
            let orig = format!("search_file_{i:02}");
            let exp = format!("fs__{orig}");
            mapping.insert(exp.clone(), mk_target("global", "fs", &orig));
            tools.push(mk_tool(
                &exp,
                "Search files by pattern. Extra secondary sentence.",
                &[("z_param", "string"), ("a_param", "number")],
                None,
            ));
        }
        mapping.insert(
            "shop__refund_order".into(),
            mk_target("global", "shop", "refund_order"),
        );
        tools.push(mk_tool(
            "shop__refund_order",
            "处理订单退款与售后查询。更多细节。",
            &[("order_id", "string")],
            None,
        ));

        let view = SessionView {
            tools: Vec::new(),
            searchable_tools: Some(tools),
            on_demand: true,
            mapping,
            instructions: None,
            auto_project_index: None,
        };

        // Empty query returns compact server-grouped pure tool-name index without descriptions or schemas.
        let empty = execute_find_tools(&snap, &view, None, Some("shop"));
        assert!(empty.contains("- shop (1): shop__refund_order"));
        assert!(!empty.contains("inputSchema:"));
        assert!(!empty.contains("处理订单退款与售后查询"));

        // English stemming matches >15 tools: top 3 full canonical schema + next 12 concise summaries + overflow hint.
        let en = execute_find_tools(&snap, &view, Some("searching files"), None);
        assert_eq!(en.matches("inputSchema:").count(), 3);
        assert!(en.contains("Additional matches (12 shown):"));
        assert!(en.contains("(+9 more matches;"));
        assert!(
            en.contains(
                r#""properties":{"a_param":{"type":"number"},"z_param":{"type":"string"}}"#
            )
        );

        // CJK stop-rune stripping + 2-gram matching finds CJK tool.
        let cjk = execute_find_tools(&snap, &view, Some("请帮我查询订单的退款"), None);
        assert!(cjk.contains("shop__refund_order"));
        assert!(cjk.contains("inputSchema:"));

        // Lone CJK stop-rune query must not fall back to raw substring scoring (+90).
        let stop_only = execute_find_tools(&snap, &view, Some("的"), None);
        assert!(stop_only.contains("No matching tools found"));
        assert!(!stop_only.contains("inputSchema:"));

        // Unrelated query falls below relevance threshold and returns server summary.
        let miss = execute_find_tools(&snap, &view, Some("quantum_teleportation"), None);
        assert!(miss.contains("No matching tools found"));
        assert!(miss.contains("Available visible servers:"));

        // Non-ASCII query against English-only server filter emits English keyword hint.
        let en_only_view = SessionView {
            tools: Vec::new(),
            searchable_tools: Some(
                view.full_tools()
                    .iter()
                    .filter(|t| t.name.starts_with("fs__"))
                    .cloned()
                    .collect(),
            ),
            on_demand: true,
            mapping: view
                .mapping
                .iter()
                .filter(|(k, _)| k.starts_with("fs__"))
                .map(|(k, v)| (k.clone(), v.clone()))
                .collect(),
            instructions: None,
            auto_project_index: None,
        };
        let cn_miss = execute_find_tools(&snap, &en_only_view, Some("创建工单"), None);
        assert!(cn_miss.contains("retry with concise English keywords"));
    }

    #[test]
    fn tolerant_call_arguments_and_closest_tool_suggestions() {
        assert_eq!(parse_tolerant_call_arguments(None).unwrap().len(), 0);
        assert_eq!(
            parse_tolerant_call_arguments(Some(&Value::Null))
                .unwrap()
                .len(),
            0
        );
        let from_str = parse_tolerant_call_arguments(Some(&json!(r#"{"limit": 5}"#))).unwrap();
        assert_eq!(from_str.get("limit"), Some(&json!(5)));
        assert!(parse_tolerant_call_arguments(Some(&json!("[1, 2]"))).is_err());
        assert!(parse_tolerant_call_arguments(Some(&json!("{bad"))).is_err());
        assert!(parse_tolerant_call_arguments(Some(&json!(42))).is_err());

        assert_eq!(
            strip_client_tool_prefix("mcp__zevan__db__query"),
            "db__query"
        );
        assert_eq!(strip_client_tool_prefix("zevan__db__query"), "db__query");

        let snap = mk_snapshot(IndexMap::from([(
            "db".into(),
            UpstreamDef::test_http("http://127.0.0.1:19209/mcp"),
        )]));
        let mut tools = Vec::new();
        let mut mapping = IndexMap::new();
        for orig in [
            "query_rows",
            "query_tables",
            "query_schema",
            "query_index",
            "query_plan",
            "query_stats",
        ] {
            let exp = format!("db__{orig}");
            mapping.insert(exp.clone(), mk_target("global", "db", orig));
            tools.push(mk_tool(&exp, "Run SQL query.", &[], None));
        }
        let view = SessionView {
            tools: Vec::new(),
            searchable_tools: Some(tools),
            on_demand: true,
            mapping,
            instructions: None,
            auto_project_index: None,
        };
        let cands =
            suggest_closest_tools(&snap, &view, "db__qurey_rows", CALL_TOOL_SUGGESTION_LIMIT);
        assert!(cands.len() <= CALL_TOOL_SUGGESTION_LIMIT);
        assert!(cands.contains(&"db__query_rows".to_string()));
        assert!(format_tool_suggestions_hint(&cands).contains("Closest tools:"));
    }
}
