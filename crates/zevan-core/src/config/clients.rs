//! Preset client mapping, token colors, and tool override configuration models.

use std::{collections::HashMap, sync::OnceLock};

use indexmap::IndexMap;
use serde::{Deserialize, Serialize};

use super::{
    AppConfig,
    manifest::{deserialize_optional_color, deserialize_optional_trimmed},
};
use crate::secret::SecretToken;

/// Per-entry tool exposure mode override parsed from `?tools=...`.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Hash)]
pub enum ToolsModeOverride {
    /// Automatically choose full vs on-demand discovery based on config and threshold.
    #[default]
    Auto,
    /// Force gateway on-demand tool discovery mode (`?tools=on-demand`).
    OnDemand,
    /// Force full tool exposure (`?tools=all`).
    All,
}

impl ToolsModeOverride {
    /// Parses a `?tools=...` query parameter value.
    pub(crate) fn from_query(raw: Option<&str>) -> Self {
        let Some(val) = raw.map(str::trim).filter(|s| !s.is_empty()) else {
            return Self::Auto;
        };
        if val.eq_ignore_ascii_case("on-demand") {
            Self::OnDemand
        } else if val.eq_ignore_ascii_case("all") {
            Self::All
        } else {
            Self::Auto
        }
    }
}

/// Canonical preset client IDs with built-in on-demand MCP tool search enabled by default.
pub(crate) const NATIVE_TOOL_SEARCH_CLIENTS: &[&str] = &[
    "claude-code",
    "codex",
    "antigravity",
    "cursor",
    "qoder",
    "pi",
    "opencode",
    "kiro-cli",
    "kimi",
    "zcode",
];

/// Returns whether a client ID or alias natively supports on-demand MCP tool search.
pub(crate) fn client_supports_native_tool_search(client_id: &str) -> bool {
    resolve_preset_client_id(client_id)
        .is_some_and(|canonical| NATIVE_TOOL_SEARCH_CLIENTS.contains(&canonical))
}

/// Returns whether per-server on-demand folding is active for this session view.
pub(crate) fn is_on_demand_discovery_enabled(
    cfg: &AppConfig,
    tools_override: ToolsModeOverride,
    client_id: Option<&str>,
) -> bool {
    match tools_override {
        ToolsModeOverride::OnDemand => true,
        ToolsModeOverride::All => false,
        ToolsModeOverride::Auto => {
            cfg.on_demand_tool_discovery
                && !client_id.is_some_and(client_supports_native_tool_search)
        }
    }
}

/// Decides whether a single service's remaining (non-`alwaysLoad`) visible tools should fold into a proxy tool.
pub(crate) fn should_fold_service_tools(
    cfg: &AppConfig,
    remaining_tool_count: usize,
    tools_override: ToolsModeOverride,
    client_id: Option<&str>,
) -> bool {
    is_on_demand_discovery_enabled(cfg, tools_override, client_id)
        && remaining_tool_count > cfg.on_demand_tool_threshold
}

/// Built-in canonical preset client identifiers.
pub(crate) const PRESET_CLIENT_IDS: &[&str] = &[
    "claude-code",
    "codex",
    "zcode",
    "dsh",
    "antigravity",
    "cursor",
    "workbuddy",
    "opencode",
    "gemini-cli",
    "qoder",
    "vscode",
    "windsurf",
    "zed",
    "cline",
    "kimi",
    "pi",
    "trae",
    "codebuddy",
    "kiro-cli",
];

const PRESET_CLIENT_ALIASES: &[(&str, &[&str])] = &[
    (
        "claude-code",
        &["claude-code", "claude code", "claude", "cc"],
    ),
    (
        "codex",
        &["codex", "codex-mcp-client", "openai-codex", "openai codex"],
    ),
    ("zcode", &["zcode", "z-code", "z code"]),
    (
        "dsh",
        &["dsh", "deepseek-harness", "deepseek harness", "dsh-desktop"],
    ),
    (
        "antigravity",
        &[
            "antigravity",
            "antigravity-app",
            "antigravity-agent",
            "antigravity-cli",
            "agy",
        ],
    ),
    (
        "cursor",
        &[
            "cursor",
            "cursor-agent",
            "cursor-local",
            "cursor-cli",
            "cursor cli",
            "cursor-vscode",
        ],
    ),
    (
        "workbuddy",
        &[
            "workbuddy",
            "workbuddy-ai",
            "work-buddy",
            "work buddy",
            "workbuddy ai",
            "workbuddyai",
            "workbuddy-intl",
        ],
    ),
    ("opencode", &["opencode", "open-code", "open code"]),
    ("gemini-cli", &["gemini-cli", "gemini cli", "gemini"]),
    (
        "qoder",
        &["qoder", "qoder-cli", "qoder cli", "qodercli", "qoder-cn"],
    ),
    (
        "vscode",
        &[
            "vscode",
            "vs-code",
            "vs code",
            "visual-studio-code",
            "visual studio code",
        ],
    ),
    (
        "windsurf",
        &["windsurf", "windsurf-ide", "codeium-windsurf"],
    ),
    ("zed", &["zed", "zed-editor", "zed editor"]),
    ("cline", &["cline", "cline-cli", "cline cli", "claude-dev"]),
    (
        "kimi",
        &["kimi", "kimi-code", "kimi code", "kimi-cli", "kimi cli"],
    ),
    ("pi", &["pi", "pi-mcp-adapter", "pi-desktop"]),
    (
        "trae",
        &["trae", "trae-ide", "trae ide", "trae-cn", "trae cn"],
    ),
    (
        "codebuddy",
        &[
            "codebuddy",
            "code-buddy",
            "code buddy",
            "codebuddy-ai",
            "codebuddy-cli",
            "codebuddy cli",
        ],
    ),
    (
        "kiro-cli",
        &["kiro-cli", "kiro cli", "kiro", "kiro-ide", "kiro ide"],
    ),
];

/// Collapses a client alias into a lowercase hyphenated lookup key.
pub(super) fn collapse_client_alias_key(raw: &str) -> String {
    raw.trim()
        .split(|c: char| c.is_whitespace() || c == '_' || c == '-')
        .filter(|seg| !seg.is_empty())
        .map(str::to_lowercase)
        .collect::<Vec<_>>()
        .join("-")
}

/// Resolves a client name or alias to a built-in canonical preset client ID.
pub(crate) fn resolve_preset_client_id(raw: &str) -> Option<&'static str> {
    static MAP: OnceLock<HashMap<String, &'static str>> = OnceLock::new();
    let trimmed = raw.trim().to_lowercase();
    if trimmed.is_empty() {
        return None;
    }
    let map = MAP.get_or_init(|| {
        PRESET_CLIENT_ALIASES
            .iter()
            .flat_map(|&(id, aliases)| {
                aliases
                    .iter()
                    .flat_map(move |&a| [(a.to_string(), id), (collapse_client_alias_key(a), id)])
            })
            .collect()
    });
    map.get(&trimmed)
        .or_else(|| map.get(&collapse_client_alias_key(&trimmed)))
        .copied()
}

/// Normalizes a client visibility identifier.
pub(crate) fn normalize_visibility_agent_id(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.eq_ignore_ascii_case("unknown")
        || trimmed.eq_ignore_ascii_case("default")
    {
        return "unknown".to_string();
    }
    if let Some(preset) = resolve_preset_client_id(trimmed) {
        return preset.to_string();
    }
    trimmed.to_lowercase()
}

pub(super) fn default_agents() -> IndexMap<String, AgentMapping> {
    let mut map = IndexMap::new();
    for (id, aliases) in PRESET_CLIENT_ALIASES {
        map.insert(
            (*id).to_string(),
            AgentMapping {
                client_names: aliases.iter().map(|s| (*s).to_string()).collect(),
            },
        );
    }
    map
}

/// Default entry token hex color.
#[cfg(test)]
const DEFAULT_TOKEN_COLOR: &str = "#2ead94";

/// Twelve-color standard route palette.
const TOKEN_PALETTE_COLORS: &[&str] = &[
    "#2ead94", "#3226b5", "#d36e09", "#c01b6e", "#16a8c5", "#792ab2", "#2caf42", "#105ecb",
    "#d6ac05", "#8ab526", "#9f653c", "#52525b",
];

/// Validates and normalizes a 6-digit hex token color.
pub(crate) fn normalize_token_color(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let lower = trimmed.to_ascii_lowercase();
    if lower.len() == 7
        && lower.starts_with('#')
        && lower.bytes().skip(1).all(|b| b.is_ascii_hexdigit())
    {
        return Some(lower);
    }
    None
}

/// Picks a default hex color by token index.
fn default_color_for_token(index: usize) -> String {
    TOKEN_PALETTE_COLORS[index % TOKEN_PALETTE_COLORS.len()].to_string()
}

/// Computes a deterministic hex color from a client key hash.
pub(crate) fn stable_color_for_key(key: &str) -> String {
    let mut hash: u32 = 2_166_136_261;
    for b in key.trim().to_ascii_lowercase().as_bytes() {
        hash ^= *b as u32;
        hash = hash.wrapping_mul(16_777_619);
    }
    TOKEN_PALETTE_COLORS[(hash as usize) % TOKEN_PALETTE_COLORS.len()].to_string()
}

/// Allocates the next unused hex color for a new entry token.
pub(crate) fn next_available_token_color(existing: &[EntryToken]) -> String {
    let used: std::collections::HashSet<String> = existing
        .iter()
        .enumerate()
        .map(|(idx, t)| t.effective_color(idx))
        .collect();
    for hex in TOKEN_PALETTE_COLORS {
        if !used.contains(*hex) {
            return (*hex).to_string();
        }
    }
    default_color_for_token(existing.len())
}

/// Validates and normalizes a preset client kind identifier.
/// Allows `1..=32` lowercase alphanumeric characters and hyphens.
pub(crate) fn normalize_client_kind(raw: &str) -> Option<String> {
    let trimmed = raw.trim().to_ascii_lowercase();
    if trimmed.is_empty() || trimmed.len() > 32 {
        return None;
    }
    if trimmed.starts_with('-') || trimmed.ends_with('-') {
        return None;
    }
    if trimmed
        .chars()
        .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-')
    {
        Some(trimmed)
    } else {
        None
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct EntryToken {
    pub name: String,
    #[cfg_attr(test, ts(type = "string"))]
    pub token: SecretToken,
    /// Explicit bound agent identifier when dedicated to a specific agent.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent: Option<String>,
    /// Explicitly selected preset client kind identifier.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub client_kind: Option<String>,
    /// Entry token hex badge color.
    #[serde(
        default,
        deserialize_with = "deserialize_optional_color",
        skip_serializing_if = "Option::is_none"
    )]
    pub color: Option<String>,
}

impl EntryToken {
    pub fn effective_color(&self, index: usize) -> String {
        self.color
            .as_deref()
            .and_then(normalize_token_color)
            .unwrap_or_else(|| default_color_for_token(index))
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct AgentMapping {
    #[serde(default)]
    pub client_names: Vec<String>,
}

/// Scope level for a tool override.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "lowercase")]
pub enum OverrideScopeType {
    Default,
    Client,
}

/// Deserializes tool overrides while silently dropping removed legacy `profile` entries.
pub(super) fn deserialize_tool_overrides_ignoring_legacy_profiles<'de, D>(
    deserializer: D,
) -> Result<Vec<ToolOverrideRecord>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    let raw_items = Option::<Vec<serde_json::Value>>::deserialize(deserializer)?;
    let Some(items) = raw_items else {
        return Ok(Vec::new());
    };
    let mut out = Vec::with_capacity(items.len());
    for item in items {
        let is_legacy_profile = item
            .get("scopeType")
            .and_then(serde_json::Value::as_str)
            .is_some_and(|s| s.trim().eq_ignore_ascii_case("profile"));
        if is_legacy_profile {
            continue;
        }
        let rec = serde_json::from_value(item).map_err(serde::de::Error::custom)?;
        out.push(rec);
    }
    Ok(out)
}

/// Tool metadata override record.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct ToolOverrideRecord {
    /// Owning service identifier.
    pub service_id: String,
    /// Original upstream tool name.
    pub original_tool_name: String,
    /// Override scope level.
    pub scope_type: OverrideScopeType,
    /// Target scope identifier.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub scope_id: Option<String>,
    /// Custom tool alias suffix.
    #[serde(
        default,
        deserialize_with = "deserialize_optional_trimmed",
        skip_serializing_if = "Option::is_none"
    )]
    pub alias_suffix: Option<String>,
    /// Custom tool description.
    #[serde(
        default,
        deserialize_with = "deserialize_optional_trimmed",
        skip_serializing_if = "Option::is_none"
    )]
    pub description: Option<String>,
    /// Last update timestamp in Unix seconds.
    #[serde(default)]
    pub updated_at: i64,
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::{AppConfig, token_suffix};

    /// Verifies token color and client kind normalization.
    #[test]
    fn token_color_and_client_kind_normalization() {
        assert_eq!(normalize_token_color(" Teal "), None);
        assert_eq!(normalize_token_color("#AABBCC"), Some("#aabbcc".into()));
        assert_eq!(normalize_token_color(" #2EAD94 "), Some("#2ead94".into()));
        assert_eq!(normalize_token_color("#12345"), None);
        assert_eq!(normalize_token_color("unknown"), None);

        assert_eq!(
            normalize_client_kind("Claude-Code"),
            Some("claude-code".into())
        );
        assert_eq!(normalize_client_kind("-bad"), None);
        assert_eq!(normalize_client_kind("bad_kind"), None);
        assert_eq!(token_suffix("zv_ent_1234abcd"), "···abcd");

        let default_cfg = AppConfig::generate_default();
        assert!(default_cfg.entry_tokens.is_empty());
        assert!(default_cfg.validate().is_ok());
        assert_eq!(
            next_available_token_color(&default_cfg.entry_tokens),
            DEFAULT_TOKEN_COLOR
        );

        let mut with_one_cfg = AppConfig::generate_default();
        with_one_cfg.entry_tokens.push(EntryToken {
            name: "Claude Code".into(),
            token: "zv_ent_claude_0001".into(),
            agent: None,
            client_kind: Some("claude-code".into()),
            color: Some(DEFAULT_TOKEN_COLOR.into()),
        });
        assert_eq!(
            next_available_token_color(&with_one_cfg.entry_tokens),
            "#3226b5"
        );
        let hashed = stable_color_for_key("unmapped-client");
        assert!(normalize_token_color(&hashed).is_some());

        // Verify legacy named colors fail validation
        let mut bad_cfg = with_one_cfg;
        bad_cfg.entry_tokens[0].color = Some("teal".into());
        assert!(bad_cfg.validate().is_err());
    }

    /// Verifies preset client normalization and four-tier client visibility resolution priority.
    #[test]
    fn client_visibility_priority_and_all_19_presets_normalize_cleanly() {
        assert_eq!(PRESET_CLIENT_IDS.len(), 19);
        let mut cfg = AppConfig::generate_default();
        cfg.entry_tokens.push(EntryToken {
            name: "Claude Code Desktop".into(),
            token: "zv_ent_claude_desktop_001".into(),
            agent: None,
            client_kind: Some("claude-code".into()),
            color: Some("#2ead94".into()),
        });
        cfg.entry_tokens.push(EntryToken {
            name: "Work Slot".into(),
            token: "zv_ent_work_slot_002".into(),
            agent: Some("DeepSeek Harness".into()),
            client_kind: None,
            color: Some("#3226b5".into()),
        });

        // Verify four-tier client identity resolution priority
        assert_eq!(
            cfg.resolve_client_visibility_id(
                Some("claude-code"),
                Some("codex"),
                Some("Claude Code Desktop"),
                Some("cursor"),
            ),
            "claude-code"
        );
        assert_eq!(
            cfg.resolve_client_visibility_id(
                None,
                None,
                Some("Claude Code Desktop"),
                Some("other-client"),
            ),
            "claude-code"
        );
        assert_eq!(
            cfg.resolve_client_visibility_id(None, None, Some("Work Slot"), Some("cursor")),
            "dsh"
        );
        assert_eq!(
            cfg.resolve_client_visibility_id(None, None, Some("Custom Bot"), Some("cursor")),
            "custom bot"
        );
        assert_eq!(
            cfg.resolve_client_visibility_id(None, None, Some("default"), Some("Kiro CLI")),
            "kiro-cli"
        );
        assert_eq!(
            cfg.resolve_client_visibility_id(None, None, Some("default"), Some("MyIDE")),
            "myide"
        );
        assert_eq!(
            cfg.resolve_client_visibility_id(None, None, Some("default"), None),
            "unknown"
        );

        // Verify alias normalization for all 19 preset clients
        let cases = [
            ("Claude Code", "claude-code"),
            ("codex-mcp-client", "codex"),
            ("Z-Code", "zcode"),
            ("DeepSeek Harness", "dsh"),
            ("Antigravity-CLI", "antigravity"),
            ("Cursor CLI", "cursor"),
            ("WorkBuddy AI", "workbuddy"),
            ("Open Code", "opencode"),
            ("Gemini CLI", "gemini-cli"),
            ("Qoder-CN", "qoder"),
            ("VS Code", "vscode"),
            ("Windsurf", "windsurf"),
            ("Zed Editor", "zed"),
            ("Cline CLI", "cline"),
            ("Kimi Code", "kimi"),
            ("pi-mcp-adapter", "pi"),
            ("Trae CN", "trae"),
            ("Code Buddy", "codebuddy"),
            ("Kiro CLI", "kiro-cli"),
            ("  MyCustomAgent  ", "mycustomagent"),
        ];
        for (input, expected) in cases {
            assert_eq!(
                cfg.resolve_visibility_agent(input),
                expected,
                "failed for input `{input}`"
            );
        }
    }

    #[test]
    fn universal_on_demand_discovery_threshold_and_overrides() {
        let mut cfg = AppConfig::generate_default();
        assert!(!cfg.on_demand_tool_discovery);
        assert_eq!(cfg.on_demand_tool_threshold, 8);

        // Default config keeps Auto folding OFF while honoring explicit `?tools=on-demand`
        assert!(!is_on_demand_discovery_enabled(
            &cfg,
            ToolsModeOverride::Auto,
            None
        ));
        assert!(is_on_demand_discovery_enabled(
            &cfg,
            ToolsModeOverride::OnDemand,
            None
        ));
        assert!(!is_on_demand_discovery_enabled(
            &cfg,
            ToolsModeOverride::All,
            None
        ));
        assert!(!should_fold_service_tools(
            &cfg,
            50,
            ToolsModeOverride::Auto,
            None
        ));
        assert!(!should_fold_service_tools(
            &cfg,
            8,
            ToolsModeOverride::OnDemand,
            None
        ));
        assert!(should_fold_service_tools(
            &cfg,
            9,
            ToolsModeOverride::OnDemand,
            None
        ));
        assert!(!should_fold_service_tools(
            &cfg,
            50,
            ToolsModeOverride::All,
            None
        ));

        // Enabling `onDemandToolDiscovery` applies per-service threshold: <= 8 stays native, > 8 folds
        cfg.on_demand_tool_discovery = true;
        for (count, expected) in [(0, false), (8, false), (9, true), (50, true)] {
            assert_eq!(
                should_fold_service_tools(&cfg, count, ToolsModeOverride::Auto, None),
                expected,
                "auto mode mismatch for count={count}"
            );
        }
        assert!(!should_fold_service_tools(
            &cfg,
            50,
            ToolsModeOverride::All,
            None
        ));

        // Query parameter parser handles all documented values
        assert_eq!(
            ToolsModeOverride::from_query(Some("on-demand")),
            ToolsModeOverride::OnDemand
        );
        assert_eq!(
            ToolsModeOverride::from_query(Some("ALL")),
            ToolsModeOverride::All
        );
        assert_eq!(
            ToolsModeOverride::from_query(Some("unknown")),
            ToolsModeOverride::Auto
        );
    }

    #[test]
    fn native_tool_search_clients_exempt_in_auto_mode_and_honor_explicit_override() {
        assert_eq!(NATIVE_TOOL_SEARCH_CLIENTS.len(), 10);
        for &cid in NATIVE_TOOL_SEARCH_CLIENTS {
            assert!(
                PRESET_CLIENT_IDS.contains(&cid),
                "native-search client `{cid}` must be a canonical preset"
            );
        }

        let native_inputs = [
            "claude-code",
            "codex",
            "antigravity",
            "cursor",
            "qoder",
            "pi",
            "opencode",
            "kiro-cli",
            "kimi",
            "zcode",
            "Claude Code",
            "codex-mcp-client",
            "antigravity-cli",
            "agy",
            "pi-mcp-adapter",
            "kimi-cli",
        ];
        let non_exempt_inputs = [
            "vscode",
            "codebuddy",
            "workbuddy",
            "windsurf",
            "trae",
            "gemini-cli",
            "dsh",
            "cline",
            "zed",
            "unknown",
            "custom-agent",
        ];

        let mut cfg_on = AppConfig::generate_default();
        cfg_on.on_demand_tool_discovery = true;
        let cfg_off = AppConfig::generate_default();

        for cid in native_inputs {
            assert!(
                client_supports_native_tool_search(cid),
                "expected native: {cid}"
            );
            assert!(!is_on_demand_discovery_enabled(
                &cfg_on,
                ToolsModeOverride::Auto,
                Some(cid)
            ));
            assert!(!should_fold_service_tools(
                &cfg_on,
                20,
                ToolsModeOverride::Auto,
                Some(cid)
            ));
            assert!(!is_on_demand_discovery_enabled(
                &cfg_off,
                ToolsModeOverride::Auto,
                Some(cid)
            ));
            assert!(is_on_demand_discovery_enabled(
                &cfg_on,
                ToolsModeOverride::OnDemand,
                Some(cid)
            ));
            assert!(should_fold_service_tools(
                &cfg_on,
                20,
                ToolsModeOverride::OnDemand,
                Some(cid)
            ));
            assert!(should_fold_service_tools(
                &cfg_off,
                20,
                ToolsModeOverride::OnDemand,
                Some(cid)
            ));
            assert!(!is_on_demand_discovery_enabled(
                &cfg_on,
                ToolsModeOverride::All,
                Some(cid)
            ));
        }

        for cid in non_exempt_inputs {
            assert!(
                !client_supports_native_tool_search(cid),
                "expected non-exempt: {cid}"
            );
            assert!(is_on_demand_discovery_enabled(
                &cfg_on,
                ToolsModeOverride::Auto,
                Some(cid)
            ));
            assert!(should_fold_service_tools(
                &cfg_on,
                9,
                ToolsModeOverride::Auto,
                Some(cid)
            ));
            assert!(!should_fold_service_tools(
                &cfg_on,
                8,
                ToolsModeOverride::Auto,
                Some(cid)
            ));
            assert!(!is_on_demand_discovery_enabled(
                &cfg_off,
                ToolsModeOverride::Auto,
                Some(cid)
            ));
            assert!(should_fold_service_tools(
                &cfg_off,
                9,
                ToolsModeOverride::OnDemand,
                Some(cid)
            ));
        }
    }
}
