//! Deterministic token estimation and tool metadata override resolution.

use std::collections::{HashMap, HashSet};

use chrono::Utc;
use rmcp::model::Tool;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use crate::{
    config::{
        ConfigSnapshot, OverrideScopeType, ToolOverrideRecord, UpstreamDef, canonical_service_id,
        matches_service_id, normalize_optional_text, normalize_visibility_agent_id,
        validate_tool_alias_suffix,
    },
    error::{ZevanError, ZevanResult},
    naming::{
        AUTO_CALL_TOOL, AUTO_USE_PROJECT_TOOL, format_exposed_tool_name, is_project_tool_disabled,
        is_tool_allowed,
    },
    store::{CachedCatalog, CatalogEntry},
};

/// Reserved gateway meta-tool names that upstream tool overrides cannot claim.
const RESERVED_META_TOOLS: &[&str] = &[AUTO_USE_PROJECT_TOOL, AUTO_CALL_TOOL];

/// Fixed JSON wrapper token overhead per tool definition.
const TOOL_SCHEMA_BASE_OVERHEAD_TOKENS: usize = 8;

/// Maximum recursion depth when traversing JSON schemas.
const MAX_SCHEMA_DEPTH: usize = 32;

/// Fixed token estimate for schema subtrees exceeding maximum depth.
const SCHEMA_DEPTH_OVERFLOW_TOKENS: usize = 4;

/// Effective source tier of a resolved tool override.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "lowercase")]
pub(crate) enum OverrideSource {
    Upstream,
    Default,
    Client,
}

/// Lightweight resolved tool override names and descriptions without token estimation.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct ResolvedToolOverrideNames {
    /// Original upstream tool name.
    pub original_name: String,
    /// Effective override alias suffix, if set.
    pub alias_suffix: Option<String>,
    /// Final suffix appended after `<upstream>__`.
    pub effective_suffix: String,
    /// Final externally exposed tool name.
    pub effective_name: String,
    /// Final effective tool description.
    pub effective_description: Option<String>,
    /// Highest-priority override source applied to this tool.
    pub override_source: OverrideSource,
    /// Override source tier for the alias suffix.
    pub alias_source: OverrideSource,
    /// Override source tier for the description.
    pub description_source: OverrideSource,
}

impl ResolvedToolOverrideNames {
    /// Computes effective and original token estimates from precomputed schema tokens.
    pub(crate) fn estimate_tokens(
        &self,
        upstream_name: &str,
        upstream_description: Option<&str>,
        schema_tokens: usize,
        budget: usize,
    ) -> (usize, usize) {
        let effective = estimate_tool_tokens_with_schema(
            &self.effective_name,
            self.effective_description.as_deref(),
            schema_tokens,
        );
        let original =
            if self.alias_suffix.is_none() && self.description_source == OverrideSource::Upstream {
                effective
            } else {
                let orig_name = if self.alias_suffix.is_some() {
                    format_exposed_tool_name(upstream_name, &self.original_name, budget)
                } else {
                    self.effective_name.clone()
                };
                estimate_tool_tokens_with_schema(&orig_name, upstream_description, schema_tokens)
            };
        (effective, original)
    }

    /// Attaches precomputed token estimates to produce a full resolved override.
    pub(crate) fn with_tokens(
        self,
        upstream_name: &str,
        upstream_description: Option<&str>,
        schema_tokens: usize,
        budget: usize,
    ) -> ResolvedToolOverride {
        let (estimated_tokens, original_estimated_tokens) =
            self.estimate_tokens(upstream_name, upstream_description, schema_tokens, budget);
        ResolvedToolOverride {
            original_name: self.original_name,
            alias_suffix: self.alias_suffix,
            effective_suffix: self.effective_suffix,
            effective_name: self.effective_name,
            effective_description: self.effective_description,
            override_source: self.override_source,
            alias_source: self.alias_source,
            description_source: self.description_source,
            estimated_tokens,
            original_estimated_tokens,
        }
    }
}

/// Merged override resolution and token estimate for a single tool.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub(crate) struct ResolvedToolOverride {
    /// Original upstream tool name.
    pub original_name: String,
    /// Effective override alias suffix, if set.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub alias_suffix: Option<String>,
    /// Final suffix appended after `<upstream>__`.
    pub effective_suffix: String,
    /// Final externally exposed tool name.
    pub effective_name: String,
    /// Final effective tool description.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub effective_description: Option<String>,
    /// Highest-priority override source applied to this tool.
    pub override_source: OverrideSource,
    /// Override source tier for the alias suffix.
    pub alias_source: OverrideSource,
    /// Override source tier for the description.
    pub description_source: OverrideSource,
    /// Estimated tokens for the effective tool definition.
    pub estimated_tokens: usize,
    /// Estimated tokens for the original upstream tool definition.
    pub original_estimated_tokens: usize,
}

/// Aggregated token totals for an upstream service.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub(crate) struct ServiceTokenTotals {
    /// Sum of effective estimated tokens across enabled tools.
    pub estimated_tokens: usize,
    /// Sum of original estimated tokens across enabled tools.
    pub original_estimated_tokens: usize,
    /// Count of enabled tools.
    pub enabled_tool_count: usize,
}

/// Returns whether a character falls within CJK or fullwidth Unicode ranges.
fn is_cjk_char(ch: char) -> bool {
    matches!(
        ch as u32,
        0x3000..=0x303F
            | 0x3040..=0x30FF
            | 0x3400..=0x4DBF
            | 0x4E00..=0x9FFF
            | 0xAC00..=0xD7AF
            | 0xF900..=0xFAFF
            | 0xFF00..=0xFFEF
            | 0x20000..=0x2A6DF
    )
}

/// Zero-allocation deterministic token accumulator.
#[derive(Default)]
struct TokenAccumulator {
    /// Token count from ASCII alphanumeric word segments.
    word_tokens: usize,
    /// Count of CJK and fullwidth characters.
    cjk_chars: usize,
    /// Count of punctuation and JSON structural symbols.
    punct_chars: usize,
    /// Fixed tokens added by depth overflow pruning.
    fixed_tokens: usize,
}

impl TokenAccumulator {
    /// Accumulates word, wide-character, and punctuation counts from a text slice.
    fn push_text(&mut self, text: &str) {
        let mut ascii_run = 0usize;
        for ch in text.chars() {
            if ch.is_ascii_alphanumeric() {
                ascii_run += 1;
            } else {
                if ascii_run > 0 {
                    self.word_tokens = self.word_tokens.saturating_add(ascii_run.div_ceil(4));
                    ascii_run = 0;
                }
                if is_cjk_char(ch) {
                    self.cjk_chars = self.cjk_chars.saturating_add(1);
                } else if !ch.is_whitespace() {
                    self.punct_chars = self.punct_chars.saturating_add(1);
                }
            }
        }
        if ascii_run > 0 {
            self.word_tokens = self.word_tokens.saturating_add(ascii_run.div_ceil(4));
        }
    }

    /// Traverses a JSON object map with bounded depth and accumulates token counts.
    fn push_map(&mut self, map: &Map<String, Value>, depth: usize) {
        self.punct_chars = self
            .punct_chars
            .saturating_add(2 + map.len().saturating_sub(1));
        for (key, val) in map {
            self.punct_chars = self.punct_chars.saturating_add(3);
            self.push_text(key);
            self.push_value(val, depth + 1);
        }
    }

    /// Traverses a JSON value with bounded depth and accumulates token counts.
    fn push_value(&mut self, value: &Value, depth: usize) {
        if depth >= MAX_SCHEMA_DEPTH {
            self.fixed_tokens = self
                .fixed_tokens
                .saturating_add(SCHEMA_DEPTH_OVERFLOW_TOKENS);
            return;
        }
        match value {
            Value::Null => {
                self.word_tokens = self.word_tokens.saturating_add(1);
            }
            Value::Bool(flag) => {
                self.word_tokens = self.word_tokens.saturating_add(if *flag { 1 } else { 2 });
            }
            Value::Number(num) => {
                let _ = std::fmt::Write::write_fmt(self, format_args!("{num}"));
            }
            Value::String(text) => {
                self.punct_chars = self.punct_chars.saturating_add(2);
                self.push_text(text);
            }
            Value::Array(items) => {
                self.punct_chars = self
                    .punct_chars
                    .saturating_add(2 + items.len().saturating_sub(1));
                for item in items {
                    self.push_value(item, depth + 1);
                }
            }
            Value::Object(map) => self.push_map(map, depth),
        }
    }

    /// Finalizes and returns the estimated total token count.
    fn finish(self) -> usize {
        self.word_tokens
            .saturating_add(self.cjk_chars.saturating_mul(3).div_ceil(2))
            .saturating_add(self.punct_chars.div_ceil(2))
            .saturating_add(self.fixed_tokens)
    }
}

impl std::fmt::Write for TokenAccumulator {
    fn write_str(&mut self, s: &str) -> std::fmt::Result {
        self.push_text(s);
        Ok(())
    }
}

/// Deterministically estimates token count for arbitrary text.
pub(crate) fn estimate_text_tokens(text: &str) -> usize {
    if text.is_empty() {
        return 0;
    }
    let mut acc = TokenAccumulator::default();
    acc.push_text(text);
    acc.finish()
}

/// Estimates token count by traversing a JSON schema value directly.
pub fn estimate_schema_value_tokens(input_schema: &Value) -> usize {
    let mut acc = TokenAccumulator::default();
    acc.push_value(input_schema, 0);
    acc.finish()
}

/// Precomputes token count for an MCP tool's `inputSchema`.
pub(crate) fn estimate_tool_schema_tokens(tool: &Tool) -> usize {
    let mut acc = TokenAccumulator::default();
    acc.push_map(&tool.input_schema, 0);
    acc.finish()
}

/// Estimates effective token count for a single tool using precomputed schema tokens.
pub(crate) fn estimate_tool_tokens_with_schema(
    effective_name: &str,
    effective_description: Option<&str>,
    schema_tokens: usize,
) -> usize {
    let name_tokens = estimate_text_tokens(effective_name);
    let desc_tokens = effective_description
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(estimate_text_tokens)
        .unwrap_or(0);
    (TOOL_SCHEMA_BASE_OVERHEAD_TOKENS + name_tokens + desc_tokens + schema_tokens).max(1)
}

/// Normalizes a client identifier for override lookup context.
pub(crate) fn normalize_override_client_id(raw: Option<&str>) -> Option<String> {
    let text = raw?.trim();
    if text.is_empty()
        || text.eq_ignore_ascii_case("all")
        || text.eq_ignore_ascii_case("unknown")
        || text.eq_ignore_ascii_case("default")
    {
        return None;
    }
    let norm = normalize_visibility_agent_id(text);
    (norm != "unknown").then_some(norm)
}

impl ToolOverrideRecord {
    /// Returns whether this override record matches the given scope type and scope ID.
    pub(crate) fn matches_scope(
        &self,
        scope_type: OverrideScopeType,
        scope_id: Option<&str>,
    ) -> bool {
        if self.scope_type != scope_type {
            return false;
        }
        match scope_type {
            OverrideScopeType::Default => true,
            OverrideScopeType::Client => normalize_override_client_id(self.scope_id.as_deref())
                .zip(normalize_override_client_id(scope_id))
                .is_some_and(|(a, b)| a == b),
        }
    }
}

/// Resolves effective override names and descriptions in a single pass over matching records.
fn resolve_override_names_from_records<'a, I>(
    matching_records: I,
    upstream_name: &str,
    original_tool_name: &str,
    upstream_description: Option<&str>,
    norm_client: Option<&str>,
    budget: usize,
) -> ResolvedToolOverrideNames
where
    I: IntoIterator<Item = &'a ToolOverrideRecord>,
{
    let mut default_rec: Option<&ToolOverrideRecord> = None;
    let mut client_rec: Option<&ToolOverrideRecord> = None;
    for rec in matching_records {
        match rec.scope_type {
            OverrideScopeType::Default => {
                if default_rec.is_none() {
                    default_rec = Some(rec);
                }
            }
            OverrideScopeType::Client => {
                if client_rec.is_none()
                    && norm_client.is_some()
                    && rec.matches_scope(OverrideScopeType::Client, norm_client)
                {
                    client_rec = Some(rec);
                }
            }
        }
    }

    let pick_tier = |field: fn(&ToolOverrideRecord) -> Option<&str>| {
        [
            (client_rec, OverrideSource::Client),
            (default_rec, OverrideSource::Default),
        ]
        .into_iter()
        .find_map(|(rec, src)| {
            rec.and_then(field)
                .and_then(|v| normalize_optional_text(Some(v)))
                .map(|val| (val, src))
        })
    };
    let (alias_suffix, alias_source) = match pick_tier(|r| r.alias_suffix.as_deref()) {
        Some((alias, src)) => (Some(alias), src),
        None => (None, OverrideSource::Upstream),
    };
    let (effective_description, description_source) = match pick_tier(|r| r.description.as_deref())
    {
        Some((desc, src)) => (Some(desc), src),
        None => (
            upstream_description.map(String::from),
            OverrideSource::Upstream,
        ),
    };

    let effective_suffix = alias_suffix
        .clone()
        .unwrap_or_else(|| original_tool_name.to_string());
    let effective_name = format_exposed_tool_name(upstream_name, &effective_suffix, budget);

    ResolvedToolOverrideNames {
        original_name: original_tool_name.to_string(),
        alias_suffix,
        effective_suffix,
        effective_name,
        effective_description,
        override_source: alias_source.max(description_source),
        alias_source,
        description_source,
    }
}

/// Resolves effective override names and descriptions using the snapshot's derived index.
pub(crate) fn resolve_tool_override_names_in_snapshot(
    snap: &ConfigSnapshot,
    scope: &str,
    upstream_name: &str,
    original_tool_name: &str,
    upstream_description: Option<&str>,
    client_id: Option<&str>,
    budget: usize,
) -> ResolvedToolOverrideNames {
    let norm_client = normalize_override_client_id(client_id);
    let indices = snap.tool_override_indices(scope, upstream_name, original_tool_name);
    let overrides = &snap.config.data.tool_overrides;
    let matching = indices.iter().filter_map(|&idx| overrides.get(idx));
    resolve_override_names_from_records(
        matching,
        upstream_name,
        original_tool_name,
        upstream_description,
        norm_client.as_deref(),
        budget,
    )
}

/// Resolves effective override and token estimates using the snapshot index and precomputed schema tokens.
#[allow(clippy::too_many_arguments)]
pub(crate) fn resolve_tool_override_with_schema_tokens_in_snapshot(
    snap: &ConfigSnapshot,
    scope: &str,
    upstream_name: &str,
    original_tool_name: &str,
    upstream_description: Option<&str>,
    schema_tokens: usize,
    client_id: Option<&str>,
    budget: usize,
) -> ResolvedToolOverride {
    resolve_tool_override_names_in_snapshot(
        snap,
        scope,
        upstream_name,
        original_tool_name,
        upstream_description,
        client_id,
        budget,
    )
    .with_tokens(upstream_name, upstream_description, schema_tokens, budget)
}

/// Resolves effective override names and descriptions without serializing schemas or estimating tokens.
pub(crate) fn resolve_tool_override_names(
    overrides: &[ToolOverrideRecord],
    scope: &str,
    upstream_name: &str,
    original_tool_name: &str,
    upstream_description: Option<&str>,
    client_id: Option<&str>,
    budget: usize,
) -> ResolvedToolOverrideNames {
    let norm_client = normalize_override_client_id(client_id);
    let matching = overrides.iter().filter(|rec| {
        rec.original_tool_name == original_tool_name
            && matches_service_id(&rec.service_id, scope, upstream_name)
    });
    resolve_override_names_from_records(
        matching,
        upstream_name,
        original_tool_name,
        upstream_description,
        norm_client.as_deref(),
        budget,
    )
}

/// Resolves effective override and token estimates reusing precomputed schema tokens.
#[allow(clippy::too_many_arguments)]
pub(crate) fn resolve_tool_override_with_schema_tokens(
    overrides: &[ToolOverrideRecord],
    scope: &str,
    upstream_name: &str,
    original_tool_name: &str,
    upstream_description: Option<&str>,
    schema_tokens: usize,
    client_id: Option<&str>,
    budget: usize,
) -> ResolvedToolOverride {
    resolve_tool_override_names(
        overrides,
        scope,
        upstream_name,
        original_tool_name,
        upstream_description,
        client_id,
        budget,
    )
    .with_tokens(upstream_name, upstream_description, schema_tokens, budget)
}

/// Inserts or updates a scoped tool override, deleting it when both alias and description are empty.
#[allow(clippy::too_many_arguments)]
pub(crate) fn upsert_tool_override_record(
    overrides: &mut Vec<ToolOverrideRecord>,
    scope: &str,
    upstream_name: &str,
    original_tool_name: &str,
    scope_type: OverrideScopeType,
    raw_scope_id: Option<&str>,
    raw_alias_suffix: Option<&str>,
    raw_description: Option<&str>,
) -> ZevanResult<Option<ToolOverrideRecord>> {
    let orig = original_tool_name.trim();
    if orig.is_empty() {
        return Err(ZevanError::Validation("tool name cannot be empty".into()));
    }

    let normalized_scope_id = match scope_type {
        OverrideScopeType::Default => None,
        OverrideScopeType::Client => {
            Some(normalize_override_client_id(raw_scope_id).ok_or_else(|| {
                ZevanError::Validation("client scope requires a valid client identifier".into())
            })?)
        }
    };

    let alias_suffix = normalize_optional_text(raw_alias_suffix);
    if let Some(ref alias) = alias_suffix {
        validate_tool_alias_suffix(alias)?;
    }
    let description = normalize_optional_text(raw_description);

    // Remove previous record with the same scope key
    overrides.retain(|rec| {
        !(matches_service_id(&rec.service_id, scope, upstream_name)
            && rec.original_tool_name == orig
            && rec.matches_scope(scope_type, normalized_scope_id.as_deref()))
    });

    if alias_suffix.is_none() && description.is_none() {
        return Ok(None);
    }

    let record = ToolOverrideRecord {
        service_id: canonical_service_id(scope, upstream_name),
        original_tool_name: orig.to_string(),
        scope_type,
        scope_id: normalized_scope_id,
        alias_suffix,
        description,
        updated_at: Utc::now().timestamp(),
    };
    overrides.push(record.clone());
    Ok(Some(record))
}

/// Deletes matching tool override records and returns the removed count.
pub(crate) fn delete_tool_override_records(
    overrides: &mut Vec<ToolOverrideRecord>,
    scope: &str,
    upstream_name: &str,
    original_tool_name: &str,
    scope_type: Option<OverrideScopeType>,
    raw_scope_id: Option<&str>,
) -> usize {
    let before = overrides.len();
    overrides.retain(|rec| {
        if !matches_service_id(&rec.service_id, scope, upstream_name)
            || rec.original_tool_name != original_tool_name
        {
            return true;
        }
        match scope_type {
            None => false,
            Some(target_type) => !rec.matches_scope(target_type, raw_scope_id),
        }
    });
    before - overrides.len()
}

/// Validates candidate overrides for duplicate names, alias collisions, and reserved meta-tool conflicts.
pub fn validate_tool_override_conflicts(
    candidate_overrides: &[ToolOverrideRecord],
    scope: &str,
    upstream_name: &str,
    catalog_tools: &[Tool],
    budget: usize,
) -> ZevanResult<()> {
    // Collect all original tool names for this service and index its override records
    let mut all_tool_names: Vec<&str> = Vec::with_capacity(catalog_tools.len());
    let mut seen_tools: HashSet<&str> = HashSet::with_capacity(catalog_tools.len());
    for tool in catalog_tools {
        let name = tool.name.as_ref();
        if seen_tools.insert(name) {
            all_tool_names.push(name);
        }
    }

    let mut overrides_by_tool: HashMap<&str, Vec<&ToolOverrideRecord>> = HashMap::new();
    let mut active_clients: Vec<Option<String>> = vec![None];
    let mut seen_clients: HashSet<String> = HashSet::new();

    for rec in candidate_overrides {
        if !matches_service_id(&rec.service_id, scope, upstream_name) {
            continue;
        }
        let orig = rec.original_tool_name.as_str();
        if seen_tools.insert(orig) {
            all_tool_names.push(orig);
        }
        overrides_by_tool.entry(orig).or_default().push(rec);

        if rec.scope_type == OverrideScopeType::Client
            && let Some(cid) = normalize_override_client_id(rec.scope_id.as_deref())
            && seen_clients.insert(cid.clone())
        {
            active_clients.push(Some(cid));
        }
    }
    if all_tool_names.is_empty() {
        return Ok(());
    }

    let mut suffix_owners: HashMap<String, &str> = HashMap::with_capacity(all_tool_names.len());
    let mut exposed_owners: HashMap<String, &str> = HashMap::with_capacity(all_tool_names.len());
    for cid in &active_clients {
        suffix_owners.clear();
        exposed_owners.clear();
        for &orig in &all_tool_names {
            let tool_recs = overrides_by_tool
                .get(orig)
                .map(Vec::as_slice)
                .unwrap_or(&[]);
            let resolved = resolve_override_names_from_records(
                tool_recs.iter().copied(),
                upstream_name,
                orig,
                None,
                cid.as_deref(),
                budget,
            );
            if RESERVED_META_TOOLS.contains(&resolved.effective_name.as_str()) {
                return Err(ZevanError::Validation(format!(
                    "effective tool name `{}` conflicts with a reserved gateway meta-tool",
                    resolved.effective_name
                )));
            }
            if let Some(other) = suffix_owners.insert(resolved.effective_suffix.clone(), orig)
                && other != orig
            {
                return Err(ZevanError::Conflict(format!(
                    "tool `{orig}` alias suffix `{}` conflicts with `{other}` in the same service",
                    resolved.effective_suffix
                )));
            }
            if let Some(other) = exposed_owners.insert(resolved.effective_name.clone(), orig)
                && other != orig
            {
                return Err(ZevanError::Conflict(format!(
                    "tool `{orig}` effective name `{}` conflicts with `{other}` in the same service",
                    resolved.effective_name
                )));
            }
        }
    }

    Ok(())
}

/// Computes effective and original enabled tool token totals for a service from cached catalogs.
pub(crate) fn compute_service_token_totals(
    snap: &ConfigSnapshot,
    scope: &str,
    upstream_name: &str,
    def: &UpstreamDef,
    catalog: Option<&CachedCatalog>,
    client_id: Option<&str>,
) -> ServiceTokenTotals {
    let Some(cat) = catalog else {
        return ServiceTokenTotals::default();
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

    let mut totals = ServiceTokenTotals::default();
    for (tool, &schema_tokens) in cat.entry.tools.iter().zip(cat.schema_tokens.iter()) {
        let orig = tool.name.as_ref();
        if !is_tool_allowed(&def.tools, orig) {
            continue;
        }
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
        if scope != "global"
            && is_project_tool_disabled(
                disabled_tools,
                upstream_name,
                orig,
                &resolved.effective_name,
            )
        {
            continue;
        }
        totals.estimated_tokens += resolved.estimated_tokens;
        totals.original_estimated_tokens += resolved.original_estimated_tokens;
        totals.enabled_tool_count += 1;
    }
    totals
}

/// Returns whether an override record refers to a tool no longer present in the upstream catalog.
pub(crate) fn is_override_orphaned(
    catalog: Option<&CatalogEntry>,
    original_tool_name: &str,
) -> bool {
    let Some(cat) = catalog else {
        return false;
    };
    !cat.tools
        .iter()
        .any(|t| t.name.as_ref() == original_tool_name)
}

/// Removes all orphaned override records for a service and returns the removed count.
pub(crate) fn remove_orphaned_overrides(
    overrides: &mut Vec<ToolOverrideRecord>,
    scope: &str,
    upstream_name: &str,
    catalog: Option<&CatalogEntry>,
) -> usize {
    let Some(cat) = catalog else {
        return 0;
    };
    let live_names: HashSet<&str> = cat.tools.iter().map(|t| t.name.as_ref()).collect();
    let before = overrides.len();
    overrides.retain(|rec| {
        if !matches_service_id(&rec.service_id, scope, upstream_name) {
            return true;
        }
        live_names.contains(rec.original_tool_name.as_str())
    });
    before - overrides.len()
}

/// Cascade-deletes all tool overrides belonging to a deleted upstream service.
pub(crate) fn remove_overrides_for_upstream(
    overrides: &mut Vec<ToolOverrideRecord>,
    scope: &str,
    upstream_name: &str,
) -> usize {
    let before = overrides.len();
    overrides.retain(|rec| !matches_service_id(&rec.service_id, scope, upstream_name));
    before - overrides.len()
}

/// Cascade-deletes all tool overrides belonging to upstreams under a deleted project.
pub(crate) fn remove_overrides_for_project(
    overrides: &mut Vec<ToolOverrideRecord>,
    project_id: &str,
) -> usize {
    let slash_prefix = format!("{project_id}/");
    let before = overrides.len();
    overrides.retain(|rec| !rec.service_id.trim().starts_with(&slash_prefix));
    before - overrides.len()
}

/// Updates project-scoped override `serviceId` values when a project is renamed.
pub(crate) fn rename_project_in_overrides(
    overrides: &mut [ToolOverrideRecord],
    old_project_id: &str,
    new_project_id: &str,
) {
    let old_prefix = format!("{old_project_id}/");
    for rec in overrides {
        if let Some(rest) = rec.service_id.strip_prefix(&old_prefix) {
            rec.service_id = format!("{new_project_id}/{rest}");
        }
    }
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use serde_json::json;

    use super::*;

    fn estimate_tool_tokens(
        effective_name: &str,
        effective_description: Option<&str>,
        input_schema: &Value,
    ) -> usize {
        let schema_tokens = estimate_schema_value_tokens(input_schema);
        estimate_tool_tokens_with_schema(effective_name, effective_description, schema_tokens)
    }

    #[allow(clippy::too_many_arguments)]
    fn resolve_tool_override(
        overrides: &[ToolOverrideRecord],
        scope: &str,
        upstream_name: &str,
        original_tool_name: &str,
        upstream_description: Option<&str>,
        input_schema: &Value,
        client_id: Option<&str>,
        budget: usize,
    ) -> ResolvedToolOverride {
        let schema_tokens = estimate_schema_value_tokens(input_schema);
        resolve_tool_override_with_schema_tokens(
            overrides,
            scope,
            upstream_name,
            original_tool_name,
            upstream_description,
            schema_tokens,
            client_id,
            budget,
        )
    }

    fn resolve_tool_override_for_tool(
        overrides: &[ToolOverrideRecord],
        scope: &str,
        upstream_name: &str,
        tool: &Tool,
        client_id: Option<&str>,
        budget: usize,
    ) -> ResolvedToolOverride {
        let schema_tokens = estimate_tool_schema_tokens(tool);
        resolve_tool_override_with_schema_tokens(
            overrides,
            scope,
            upstream_name,
            tool.name.as_ref(),
            tool.description.as_deref(),
            schema_tokens,
            client_id,
            budget,
        )
    }

    fn mk_tool(name: &str, desc: &str) -> Tool {
        let schema = Arc::new(
            json!({
                "type": "object",
                "properties": {
                    "query": { "type": "string", "description": "Search query keyword" }
                },
                "required": ["query"]
            })
            .as_object()
            .cloned()
            .unwrap_or_default(),
        );
        Tool::new(name.to_string(), desc.to_string(), schema)
    }

    #[test]
    fn deterministic_token_estimator_scales_with_cjk_and_description_length() {
        let schema = json!({ "type": "object", "properties": { "path": { "type": "string" } } });
        let short_a = estimate_tool_tokens("fs__read", Some("Read file"), &schema);
        let short_b = estimate_tool_tokens("fs__read", Some("Read file"), &schema);
        assert_eq!(short_a, short_b);

        let verbose = estimate_tool_tokens(
            "fs__read",
            Some(
                "Read the complete contents of a file from disk with UTF-8 decoding and detailed error reporting across multiple platforms",
            ),
            &schema,
        );
        assert!(verbose > short_a);

        let cjk = estimate_tool_tokens(
            "fs__read",
            Some("读取磁盘文件内容并返回完整的 UTF-8 编码文本结果"),
            &schema,
        );
        assert!(cjk > short_a);
    }

    #[test]
    fn two_tier_override_priority_and_field_independent_fallback() {
        let tool = mk_tool("search_issues", "Upstream original description");
        let overrides = vec![
            ToolOverrideRecord {
                service_id: "github".into(),
                original_tool_name: "search_issues".into(),
                scope_type: OverrideScopeType::Default,
                scope_id: None,
                alias_suffix: Some("find_issues".into()),
                description: Some("Default concise description".into()),
                updated_at: 1,
            },
            ToolOverrideRecord {
                service_id: "github".into(),
                original_tool_name: "search_issues".into(),
                scope_type: OverrideScopeType::Client,
                scope_id: Some("cursor".into()),
                alias_suffix: Some("issues".into()),
                description: None,
                updated_at: 2,
            },
        ];

        // Default scope resolves default override
        let r_def = resolve_tool_override_for_tool(&overrides, "global", "github", &tool, None, 52);
        assert_eq!(r_def.effective_name, "github__find_issues");
        assert_eq!(
            r_def.effective_description.as_deref(),
            Some("Default concise description")
        );
        assert_eq!(r_def.override_source, OverrideSource::Default);

        // Client scope: alias resolves from client while description falls back to default
        let r_client = resolve_tool_override_for_tool(
            &overrides,
            "global",
            "github",
            &tool,
            Some("Cursor CLI"),
            52,
        );
        assert_eq!(r_client.effective_name, "github__issues");
        assert_eq!(r_client.alias_source, OverrideSource::Client);
        assert_eq!(
            r_client.effective_description.as_deref(),
            Some("Default concise description")
        );
        assert_eq!(r_client.description_source, OverrideSource::Default);
        assert_eq!(r_client.override_source, OverrideSource::Client);
    }

    #[test]
    fn alias_conflict_detection_blocks_duplicate_and_original_collision() {
        let tools = vec![
            mk_tool("list_files", "List files"),
            mk_tool("read_file", "Read file"),
        ];

        // Alias collides with another tool's original name
        let conflict_orig = vec![ToolOverrideRecord {
            service_id: "fs".into(),
            original_tool_name: "list_files".into(),
            scope_type: OverrideScopeType::Default,
            scope_id: None,
            alias_suffix: Some("read_file".into()),
            description: None,
            updated_at: 1,
        }];
        let err = validate_tool_override_conflicts(&conflict_orig, "global", "fs", &tools, 52)
            .unwrap_err();
        assert!(matches!(err, ZevanError::Conflict(_)));
        assert!(err.to_string().contains("read_file"));

        // Cross-layer merge causes two tools to resolve to the same alias (default + client)
        let cross_layer = vec![
            ToolOverrideRecord {
                service_id: "fs".into(),
                original_tool_name: "list_files".into(),
                scope_type: OverrideScopeType::Default,
                scope_id: None,
                alias_suffix: Some("inspect".into()),
                description: None,
                updated_at: 1,
            },
            ToolOverrideRecord {
                service_id: "fs".into(),
                original_tool_name: "read_file".into(),
                scope_type: OverrideScopeType::Client,
                scope_id: Some("codex".into()),
                alias_suffix: Some("inspect".into()),
                description: None,
                updated_at: 2,
            },
        ];
        let err2 =
            validate_tool_override_conflicts(&cross_layer, "global", "fs", &tools, 52).unwrap_err();
        assert!(matches!(err2, ZevanError::Conflict(_)));
        assert!(err2.to_string().contains("list_files"));
    }

    /// Verifies pruned conflict validation matches full client-dimension enumeration.
    #[test]
    fn pruned_conflict_validation_matches_full_cartesian_oracle() {
        let tools = vec![
            mk_tool("list_files", "List files"),
            mk_tool("read_file", "Read file"),
            mk_tool("write_file", "Write file"),
        ];
        let known_clients: Vec<String> = crate::config::PRESET_CLIENT_IDS
            .iter()
            .map(|s| (*s).to_string())
            .collect();
        let budget = 52;

        // Exhaustive client-dimension reference oracle
        let oracle_validate = |overrides: &[ToolOverrideRecord],
                               scope: &str,
                               upstream: &str,
                               cat_tools: &[Tool]|
         -> Result<(), &'static str> {
            let mut all_names: Vec<String> = cat_tools
                .iter()
                .map(|t| t.name.as_ref().to_string())
                .collect();
            for rec in overrides {
                if matches_service_id(&rec.service_id, scope, upstream)
                    && !all_names.contains(&rec.original_tool_name)
                {
                    all_names.push(rec.original_tool_name.clone());
                }
            }
            let mut check_clients: Vec<String> = known_clients
                .iter()
                .filter_map(|c| normalize_override_client_id(Some(c)))
                .collect();
            for rec in overrides {
                if matches_service_id(&rec.service_id, scope, upstream)
                    && rec.scope_type == OverrideScopeType::Client
                    && let Some(cid) = normalize_override_client_id(rec.scope_id.as_deref())
                    && !check_clients.contains(&cid)
                {
                    check_clients.push(cid);
                }
            }
            let empty_schema = Value::Object(serde_json::Map::new());
            let mut client_opts: Vec<Option<&str>> = vec![None];
            client_opts.extend(check_clients.iter().map(|c| Some(c.as_str())));

            for &cid in &client_opts {
                let mut suffix_owners: HashMap<String, String> = HashMap::new();
                let mut exposed_owners: HashMap<String, String> = HashMap::new();
                for orig in &all_names {
                    let resolved = resolve_tool_override(
                        overrides,
                        scope,
                        upstream,
                        orig,
                        None,
                        &empty_schema,
                        cid,
                        budget,
                    );
                    if RESERVED_META_TOOLS.contains(&resolved.effective_name.as_str()) {
                        return Err("validation");
                    }
                    if let Some(other) =
                        suffix_owners.insert(resolved.effective_suffix.clone(), orig.clone())
                        && other != *orig
                    {
                        return Err("conflict");
                    }
                    if let Some(other) =
                        exposed_owners.insert(resolved.effective_name.clone(), orig.clone())
                        && other != *orig
                    {
                        return Err("conflict");
                    }
                }
            }
            Ok(())
        };

        let mk_rec = |service_id: &str,
                      orig: &str,
                      scope_type: OverrideScopeType,
                      scope_id: Option<&str>,
                      alias: Option<&str>,
                      desc: Option<&str>| ToolOverrideRecord {
            service_id: service_id.into(),
            original_tool_name: orig.into(),
            scope_type,
            scope_id: scope_id.map(String::from),
            alias_suffix: alias.map(String::from),
            description: desc.map(String::from),
            updated_at: 1,
        };

        let cases: Vec<(&str, &str, Vec<Tool>, Vec<ToolOverrideRecord>)> = vec![
            ("clean-empty", "fs", tools.clone(), vec![]),
            (
                "other-service-overrides-ignored",
                "fs",
                tools.clone(),
                vec![mk_rec(
                    "other",
                    "list_files",
                    OverrideScopeType::Default,
                    None,
                    Some("read_file"),
                    None,
                )],
            ),
            (
                "valid-multitier-non-conflicting",
                "fs",
                tools.clone(),
                vec![
                    mk_rec(
                        "fs",
                        "list_files",
                        OverrideScopeType::Default,
                        None,
                        Some("ls"),
                        Some("Short ls"),
                    ),
                    mk_rec(
                        "fs",
                        "write_file",
                        OverrideScopeType::Client,
                        Some("codex"),
                        Some("save"),
                        None,
                    ),
                ],
            ),
            (
                "cross-tier-default-and-client-collision",
                "fs",
                tools.clone(),
                vec![
                    mk_rec(
                        "fs",
                        "list_files",
                        OverrideScopeType::Default,
                        None,
                        Some("shared_alias"),
                        None,
                    ),
                    mk_rec(
                        "fs",
                        "read_file",
                        OverrideScopeType::Client,
                        Some("cursor"),
                        Some("shared_alias"),
                        None,
                    ),
                ],
            ),
            (
                "custom-client-not-in-preset-conflicts",
                "fs",
                tools.clone(),
                vec![
                    mk_rec(
                        "fs",
                        "list_files",
                        OverrideScopeType::Client,
                        Some("my-custom-ide"),
                        Some("dup"),
                        None,
                    ),
                    mk_rec(
                        "fs",
                        "write_file",
                        OverrideScopeType::Client,
                        Some("my-custom-ide"),
                        Some("dup"),
                        None,
                    ),
                ],
            ),
            (
                "description-only-override-ok",
                "fs",
                tools.clone(),
                vec![mk_rec(
                    "fs",
                    "list_files",
                    OverrideScopeType::Client,
                    Some("codex"),
                    None,
                    Some("Custom desc only"),
                )],
            ),
            (
                "reserved-meta-tool-blocked",
                "zevan",
                vec![],
                vec![mk_rec(
                    "zevan",
                    "raw_tool",
                    OverrideScopeType::Default,
                    None,
                    Some("use_project"),
                    None,
                )],
            ),
        ];

        for (label, upstream, cat_tools, overrides) in cases {
            let expected = oracle_validate(&overrides, "global", upstream, &cat_tools);
            let actual = match validate_tool_override_conflicts(
                &overrides, "global", upstream, &cat_tools, budget,
            ) {
                Ok(()) => Ok(()),
                Err(ZevanError::Validation(_)) => Err("validation"),
                Err(ZevanError::Conflict(_)) => Err("conflict"),
                Err(other) => panic!("unexpected error variant for {label}: {other:?}"),
            };
            assert_eq!(actual, expected, "mismatch on scenario `{label}`");
        }

        // Verify lightweight name resolution and precomputed token resolution match the full path exactly
        let sample_overrides = vec![
            mk_rec(
                "fs",
                "read_file",
                OverrideScopeType::Default,
                None,
                Some("cat"),
                Some("Default short desc"),
            ),
            mk_rec(
                "fs",
                "read_file",
                OverrideScopeType::Client,
                Some("codex"),
                None,
                Some("Codex desc"),
            ),
        ];
        let full = resolve_tool_override_for_tool(
            &sample_overrides,
            "global",
            "fs",
            &tools[1],
            Some("codex"),
            budget,
        );
        let names = resolve_tool_override_names(
            &sample_overrides,
            "global",
            "fs",
            tools[1].name.as_ref(),
            tools[1].description.as_deref(),
            Some("codex"),
            budget,
        );
        let schema_tok = estimate_tool_schema_tokens(&tools[1]);
        let cached = resolve_tool_override_with_schema_tokens(
            &sample_overrides,
            "global",
            "fs",
            tools[1].name.as_ref(),
            tools[1].description.as_deref(),
            schema_tok,
            Some("codex"),
            budget,
        );
        assert_eq!(names.effective_name, full.effective_name);
        assert_eq!(names.effective_description, full.effective_description);
        assert_eq!(names.override_source, full.override_source);
        assert_eq!(cached, full);
    }

    /// Builds a nested JSON object schema of the specified depth.
    fn build_nested_object_schema(depth: usize) -> Value {
        let mut current = json!({ "type": "string", "description": "leaf value" });
        for level in (0..depth).rev() {
            let mut map = Map::new();
            map.insert("type".into(), json!("object"));
            map.insert(format!("level_{level}"), current);
            current = Value::Object(map);
        }
        current
    }

    /// Builds a nested JSON array schema of the specified depth.
    fn build_nested_array_schema(depth: usize) -> Value {
        let mut current = json!("leaf");
        for _ in 0..depth {
            current = Value::Array(vec![current]);
        }
        current
    }

    #[test]
    fn schema_token_estimates_match_representative_snapshots() {
        let cases: Vec<(&str, Value)> = vec![
            ("empty_object", json!({})),
            (
                "simple_query",
                json!({
                    "type": "object",
                    "properties": {
                        "query": { "type": "string", "description": "Search query keyword" }
                    },
                    "required": ["query"]
                }),
            ),
            (
                "cjk_and_scalars",
                json!({
                    "type": "object",
                    "properties": {
                        "keyword": { "type": "string", "description": "按关键词检索项目文档与配置" },
                        "limit": { "type": "integer", "minimum": 1, "maximum": 100, "default": 20 },
                        "offset": { "type": "integer", "minimum": -50, "default": 0 },
                        "ratio": { "type": "number", "default": 0.75 },
                        "includeArchived": { "type": "boolean", "default": false },
                        "cursor": { "type": ["string", "null"], "default": null }
                    },
                    "required": ["keyword"]
                }),
            ),
            (
                "nested_array_and_oneof",
                json!({
                    "type": "object",
                    "properties": {
                        "filters": {
                            "type": "array",
                            "items": {
                                "oneOf": [
                                    {
                                        "type": "object",
                                        "properties": {
                                            "field": { "type": "string" },
                                            "values": { "type": "array", "items": { "type": "string" } }
                                        },
                                        "required": ["field", "values"]
                                    },
                                    {
                                        "type": "object",
                                        "properties": {
                                            "since": { "type": "integer" },
                                            "until": { "type": "integer" }
                                        }
                                    }
                                ]
                            }
                        }
                    }
                }),
            ),
            (
                "git_pr_tool",
                json!({
                    "type": "object",
                    "properties": {
                        "owner": { "type": "string", "description": "Repository owner" },
                        "repo": { "type": "string", "description": "Repository name" },
                        "title": { "type": "string", "description": "Pull request title" },
                        "body": { "type": "string", "description": "Pull request markdown body" },
                        "head": { "type": "string", "description": "Source branch name" },
                        "base": { "type": "string", "description": "Target branch name" },
                        "draft": { "type": "boolean", "default": false },
                        "labels": { "type": "array", "items": { "type": "string" } }
                    },
                    "required": ["owner", "repo", "title", "head", "base"]
                }),
            ),
            ("depth_32_boundary", build_nested_object_schema(32)),
            ("depth_64_overflow", build_nested_object_schema(64)),
        ];

        let mut lines = Vec::with_capacity(cases.len());
        for (name, schema) in cases {
            let value_tokens = estimate_schema_value_tokens(&schema);
            let tool = Tool::new(
                name.to_string(),
                format!("Tool for {name}"),
                Arc::new(schema.as_object().cloned().unwrap_or_default()),
            );
            let tool_schema_tokens = estimate_tool_schema_tokens(&tool);
            assert_eq!(
                tool_schema_tokens, value_tokens,
                "schema estimator mismatch for {name}"
            );
            let full_tool_tokens = estimate_tool_tokens(
                &format!("srv__{name}"),
                Some(&format!("Tool for {name}")),
                &schema,
            );
            lines.push(format!(
                "{name}: schema={value_tokens}, tool={full_tool_tokens}"
            ));
        }

        insta::with_settings!({
            omit_expression => true,
        }, {
            insta::assert_snapshot!("schema_token_estimates", lines.join("\n"));
        });
    }

    #[test]
    fn schema_token_estimator_handles_64_level_nesting_without_overflow() {
        let shallow = build_nested_object_schema(16);
        let at_limit = build_nested_object_schema(32);
        let over_35 = build_nested_object_schema(35);
        let over_64 = build_nested_object_schema(64);

        let tok_16 = estimate_schema_value_tokens(&shallow);
        let tok_32 = estimate_schema_value_tokens(&at_limit);
        let tok_35 = estimate_schema_value_tokens(&over_35);
        let tok_64 = estimate_schema_value_tokens(&over_64);

        assert!(tok_32 > tok_16);
        // Subtrees beyond depth 32 use a constant estimate, so deeper trees with matching prefixes yield equal counts
        assert_eq!(tok_35, tok_64);
        assert!(tok_64 > 0);

        let tool_64 = Tool::new(
            "deep_tool",
            "Deeply nested schema",
            Arc::new(over_64.as_object().cloned().unwrap_or_default()),
        );
        assert_eq!(estimate_tool_schema_tokens(&tool_64), tok_64);

        let arr_35 = build_nested_array_schema(35);
        let arr_64 = build_nested_array_schema(64);
        let arr_tok_35 = estimate_schema_value_tokens(&arr_35);
        let arr_tok_64 = estimate_schema_value_tokens(&arr_64);
        assert_eq!(arr_tok_35, arr_tok_64);
        assert!(arr_tok_64 > 0);
    }
}
