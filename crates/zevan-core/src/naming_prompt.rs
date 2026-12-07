//! 提示词安全清洗、上游功能简介提炼与代表性工具意图挑选

use std::collections::{HashMap, HashSet};

use indexmap::IndexMap;

use crate::store::CatalogEntry;

/// 提示词工具示例名最大字符数
const MAX_PROMPT_TOOL_NAME_CHARS: usize = 64;

/// 上游说明截断后缀
pub(crate) const UPSTREAM_INSTRUCTIONS_TRUNCATED_SUFFIX: &str = "...（已截断）";

/// 单个上游服务功能简介的最大字符数上限
const MAX_UPSTREAM_SUMMARY_CHARS: usize = 100;

/// 近期高频调用优先入选数量上限
const MAX_FREQ_SAMPLE_TOOLS: usize = 4;

/// 高优先核心查询与执行动作词表
const HIGH_INTENT_VERBS: &[&str] = &[
    "query", "search", "find", "list", "get", "read", "describe", "inspect", "fetch", "view",
    "show", "execute", "run", "call", "analyze", "open", "build", "lint", "check", "status",
];

/// 中优先写入与变更动作词表
const MEDIUM_INTENT_VERBS: &[&str] = &[
    "create", "write", "update", "edit", "set", "send", "post", "upload", "export",
];

/// 低优先连接管理与破坏性动作词表
const LOW_INTENT_VERBS: &[&str] = &[
    "duplicate",
    "begin",
    "commit",
    "rollback",
    "close",
    "disconnect",
    "delete",
    "remove",
    "drop",
    "reset",
    "clear",
    "purge",
    "init",
];

/// 中和文本中的提示词围栏标签
fn neutralize_prompt_fence_tags(text: &str) -> String {
    const TAGS: &[&str] = &[
        "<project_index",
        "</project_index",
        "<upstream_instructions",
        "</upstream_instructions",
    ];
    let bytes = text.as_bytes();
    let mut out = String::with_capacity(text.len());
    let mut cursor = 0usize;
    let mut i = 0usize;
    while i < bytes.len() {
        if bytes[i] == b'<'
            && text.is_char_boundary(i)
            && TAGS.iter().any(|tag| {
                let t = tag.as_bytes();
                bytes.len() - i >= t.len() && bytes[i..i + t.len()].eq_ignore_ascii_case(t)
            })
        {
            out.push_str(&text[cursor..i]);
            out.push_str("&lt;");
            cursor = i + 1;
        }
        i += 1;
    }
    if cursor == 0 {
        return text.to_string();
    }
    out.push_str(&text[cursor..]);
    out
}

/// 清洗提示词单行文本并按字符限长
pub(crate) fn sanitize_for_prompt(raw: &str, max_chars: usize) -> String {
    let cleaned: String = raw
        .chars()
        .map(|c| {
            if c.is_control() || matches!(c, '\u{2028}' | '\u{2029}') {
                ' '
            } else {
                c
            }
        })
        .collect();
    let collapsed: String = cleaned.split_whitespace().collect::<Vec<_>>().join(" ");
    let safe = neutralize_prompt_fence_tags(&collapsed);
    if safe.chars().count() <= max_chars {
        return safe;
    }
    if max_chars <= 3 {
        return safe.chars().take(max_chars).collect();
    }
    let keep = max_chars - 3;
    let truncated: String = safe.chars().take(keep).collect();
    format!("{truncated}...")
}

/// 清洗展示进提示词的工具名
pub(crate) fn sanitize_tool_name_for_prompt(raw: &str) -> String {
    let first_segment = raw
        .trim()
        .split(|c: char| c.is_control() || c.is_whitespace())
        .next()
        .unwrap_or("");
    let filtered: String = first_segment
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | ':' | '-'))
        .collect();
    if filtered.chars().count() <= MAX_PROMPT_TOOL_NAME_CHARS {
        return filtered;
    }
    let keep = MAX_PROMPT_TOOL_NAME_CHARS.saturating_sub(3);
    let truncated: String = filtered.chars().take(keep).collect();
    format!("{truncated}...")
}

/// 清洗并按字节边界限长上游说明
pub(crate) fn sanitize_upstream_instructions(raw: &str, max_bytes: usize) -> String {
    let normalized = raw.replace("\r\n", "\n").replace('\r', "\n");
    let cleaned: String = normalized
        .chars()
        .map(|c| {
            if c == '\n' || c == '\t' {
                c
            } else if c.is_control() || matches!(c, '\u{2028}' | '\u{2029}') {
                ' '
            } else {
                c
            }
        })
        .collect();
    let safe = neutralize_prompt_fence_tags(cleaned.trim());
    if safe.len() <= max_bytes {
        return safe;
    }
    let limit = max_bytes.saturating_sub(UPSTREAM_INSTRUCTIONS_TRUNCATED_SUFFIX.len());
    let mut cut = limit.min(safe.len());
    while cut > 0 && !safe.is_char_boundary(cut) {
        cut -= 1;
    }
    format!(
        "{}{UPSTREAM_INSTRUCTIONS_TRUNCATED_SUFFIX}",
        safe[..cut].trim_end()
    )
}

/// 清理单行 Markdown 修饰前缀 `#`、`-`、`*` 与 `>`
fn strip_markdown_line_prefix(line: &str) -> &str {
    let trimmed = line.trim();
    if let Some(rest) = trimmed.strip_prefix('#') {
        return rest.trim_start_matches('#').trim();
    }
    for prefix in ["- ", "* ", "> "] {
        if let Some(rest) = trimmed.strip_prefix(prefix) {
            return rest.trim();
        }
    }
    trimmed
}

/// 提炼上游服务的 100 字符内单行功能简介
pub(crate) fn extract_upstream_capability_summary(
    upstream_name: &str,
    display_title: Option<&str>,
    manual_description: Option<&str>,
    catalog: Option<&CatalogEntry>,
) -> String {
    if let Some(manual) = manual_description {
        let summary = sanitize_for_prompt(manual, MAX_UPSTREAM_SUMMARY_CHARS);
        if !summary.is_empty() {
            return summary;
        }
    }

    let Some(cat) = catalog else {
        return String::new();
    };

    let is_redundant_label = |candidate: &str| -> bool {
        candidate.eq_ignore_ascii_case(upstream_name)
            || display_title.is_some_and(|t| candidate.eq_ignore_ascii_case(t))
    };

    if let Some(ref raw_instr) = cat.instructions {
        let normalized = raw_instr.replace("\r\n", "\n");
        for block in normalized.split("\n\n") {
            let mut meaningful_lines = Vec::new();
            for raw_line in block.lines() {
                let cleaned = strip_markdown_line_prefix(raw_line);
                if cleaned.is_empty() {
                    continue;
                }
                if cleaned.chars().all(|c| matches!(c, '-' | '=' | '*' | '_')) {
                    continue;
                }
                if meaningful_lines.is_empty() && is_redundant_label(cleaned) {
                    continue;
                }
                meaningful_lines.push(cleaned);
            }
            if !meaningful_lines.is_empty() {
                let joined = meaningful_lines.join(" ");
                let summary = sanitize_for_prompt(&joined, MAX_UPSTREAM_SUMMARY_CHARS);
                if !summary.is_empty() {
                    return summary;
                }
            }
        }
    }

    if let Some(ref info) = cat.server_info {
        if let Some(ref desc) = info.description {
            let summary = sanitize_for_prompt(desc, MAX_UPSTREAM_SUMMARY_CHARS);
            if !summary.is_empty() && !is_redundant_label(&summary) {
                return summary;
            }
        }
        if let Some(ref title) = info.title {
            let summary = sanitize_for_prompt(title, MAX_UPSTREAM_SUMMARY_CHARS);
            if !summary.is_empty() && !is_redundant_label(&summary) {
                return summary;
            }
        }
        let srv_name = sanitize_for_prompt(&info.name, MAX_UPSTREAM_SUMMARY_CHARS);
        if !srv_name.is_empty() && !is_redundant_label(&srv_name) {
            return srv_name;
        }
    }

    String::new()
}

/// 匹配单个动作词所属优先级分档
fn match_verb_tier(token: &str) -> Option<u8> {
    if HIGH_INTENT_VERBS.contains(&token) {
        Some(3)
    } else if MEDIUM_INTENT_VERBS.contains(&token) {
        Some(2)
    } else if LOW_INTENT_VERBS.contains(&token) {
        Some(0)
    } else {
        None
    }
}

/// 切分工具名为小写词元序列
fn split_tool_tokens(raw: &str) -> Vec<String> {
    raw.split(['_', '-', '.'])
        .filter(|seg| !seg.is_empty())
        .map(str::to_ascii_lowercase)
        .collect()
}

/// 识别工具集合共享的非动词服务前缀
fn detect_shared_service_prefix(tools: &[String]) -> Option<String> {
    if tools.len() < 2 {
        return None;
    }
    let mut prefix_counts: HashMap<String, usize> = HashMap::new();
    for name in tools {
        let mut tokens = split_tool_tokens(name);
        if tokens.len() >= 2 {
            prefix_counts
                .entry(tokens.swap_remove(0))
                .and_modify(|c| *c += 1)
                .or_insert(1);
        }
    }
    let threshold = tools.len().div_ceil(2).max(2);
    let (candidate, count) = prefix_counts.into_iter().max_by_key(|(_, c)| *c)?;
    if count < threshold || match_verb_tier(&candidate).is_some() || candidate == "add" {
        return None;
    }
    Some(candidate)
}

/// 剥离公共服务前缀并评估动作意图与分桶键
pub(crate) fn classify_tool_intent(
    upstream_name: &str,
    shared_prefix: Option<&str>,
    tool_name: &str,
) -> (u8, String) {
    let lower = tool_name.trim().to_ascii_lowercase();
    let norm_up = upstream_name.trim().to_ascii_lowercase().replace('-', "_");
    let raw_up = upstream_name.trim().to_ascii_lowercase();

    let mut stripped = lower.as_str();
    'strip: for candidate in [norm_up.as_str(), raw_up.as_str()] {
        if candidate.is_empty() {
            continue;
        }
        for sep in ["__", "_", "-"] {
            let pat = format!("{candidate}{sep}");
            if let Some(rest) = stripped.strip_prefix(&pat)
                && !rest.is_empty()
            {
                stripped = rest;
                break 'strip;
            }
        }
        if norm_up == raw_up {
            break;
        }
    }

    let mut tokens = split_tool_tokens(stripped);
    if tokens.len() >= 2
        && let Some(shared) = shared_prefix
        && tokens[0] == shared
    {
        tokens.remove(0);
    }

    if tokens.is_empty() {
        return (1, lower);
    }
    if tokens[0] == "add" && tokens.get(1).is_some_and(|t| t.starts_with("connection")) {
        return (0, "add_connection".to_string());
    }
    if let Some(tier) = match_verb_tier(&tokens[0]) {
        return (tier, tokens[0].clone());
    }
    if tokens.len() > 1
        && let Some(last) = tokens.last()
        && let Some(tier) = match_verb_tier(last)
    {
        return (tier, last.clone());
    }
    (1, tokens[0].clone())
}

/// 选取上游代表性示例工具
pub(crate) fn select_representative_tools<'a>(
    upstream_name: &str,
    tools: &'a [String],
    call_counts: Option<&HashMap<String, u64>>,
    max_samples: usize,
) -> Vec<&'a str> {
    if tools.is_empty() || max_samples == 0 {
        return Vec::new();
    }

    let shared_prefix = detect_shared_service_prefix(tools);
    let mut metas: Vec<(&'a str, u8, String, u64)> = tools
        .iter()
        .map(|name| {
            let (tier, bucket) =
                classify_tool_intent(upstream_name, shared_prefix.as_deref(), name);
            let calls = call_counts
                .and_then(|m| m.get(name.as_str()))
                .copied()
                .unwrap_or(0);
            (name.as_str(), tier, bucket, calls)
        })
        .collect();

    let mut selected: Vec<&'a str> = Vec::with_capacity(max_samples.min(tools.len()));
    let mut picked_set: HashSet<&'a str> = HashSet::new();

    // 优先选取近期高频调用工具
    let freq_cap = max_samples.min(MAX_FREQ_SAMPLE_TOOLS);
    let mut freq_candidates: Vec<(&'a str, u8, u64)> = metas
        .iter()
        .filter(|(_, _, _, calls)| *calls > 0)
        .map(|(name, tier, _, calls)| (*name, *tier, *calls))
        .collect();
    freq_candidates.sort_by(|a, b| {
        b.2.cmp(&a.2)
            .then_with(|| b.1.cmp(&a.1))
            .then_with(|| a.0.cmp(b.0))
    });
    for (name, _, _) in freq_candidates.into_iter().take(freq_cap) {
        if picked_set.insert(name) {
            selected.push(name);
        }
    }

    if selected.len() >= max_samples {
        return selected;
    }

    // 按优先级分档并轮询各动作桶
    metas.sort_by(|a, b| a.0.cmp(b.0));
    for target_tier in [3u8, 2, 1, 0] {
        let mut buckets: IndexMap<String, Vec<&'a str>> = IndexMap::new();
        for (name, tier, bucket, _) in &metas {
            if *tier != target_tier || picked_set.contains(name) {
                continue;
            }
            buckets.entry(bucket.clone()).or_default().push(*name);
        }
        if buckets.is_empty() {
            continue;
        }

        let mut round = 0usize;
        loop {
            let mut progressed = false;
            for items in buckets.values() {
                if let Some(&candidate) = items.get(round) {
                    progressed = true;
                    if picked_set.insert(candidate) {
                        selected.push(candidate);
                        if selected.len() >= max_samples {
                            return selected;
                        }
                    }
                }
            }
            if !progressed {
                break;
            }
            round += 1;
        }
    }

    selected
}
