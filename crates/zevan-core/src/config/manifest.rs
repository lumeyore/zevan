//! Global manifest, project manifest, and managed runtime configuration models.

use std::collections::BTreeMap;

use indexmap::IndexMap;
use serde::{Deserialize, Serialize};

use super::{
    AppConfig, CURRENT_GLOBAL_SCHEMA_VERSION, CURRENT_PROJECT_SCHEMA_VERSION, UpstreamDef,
    clients::{normalize_token_color, resolve_preset_client_id},
};

fn default_global_schema_version() -> u32 {
    CURRENT_GLOBAL_SCHEMA_VERSION
}

fn default_project_schema_version() -> u32 {
    CURRENT_PROJECT_SCHEMA_VERSION
}

/// Upstream sleep policy.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "snake_case")]
pub enum SleepPolicy {
    #[default]
    OnDemand,
    AlwaysOn,
    Manual,
}

/// Managed upstream runtime kind.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "lowercase")]
pub enum ManagedRuntimeKind {
    #[default]
    Binary,
    Python,
    Node,
    Docker,
}

/// Docker container management mode.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "lowercase")]
pub enum DockerManagedMode {
    #[default]
    Managed,
    Attach,
    Compose,
}

/// Docker sub-configuration for managed upstreams.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct ManagedDockerConfig {
    /// Container management mode.
    #[serde(default)]
    pub mode: DockerManagedMode,
    /// Target container name.
    #[serde(
        default,
        deserialize_with = "deserialize_optional_trimmed",
        skip_serializing_if = "Option::is_none"
    )]
    pub container_name: Option<String>,
    /// Container image name.
    #[serde(
        default,
        deserialize_with = "deserialize_optional_trimmed",
        skip_serializing_if = "Option::is_none"
    )]
    pub image: Option<String>,
    /// Port mapping definitions.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub ports: Vec<String>,
    /// Volume mount definitions.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub volumes: Vec<String>,
    /// Container network mode.
    #[serde(
        default,
        deserialize_with = "deserialize_optional_trimmed",
        skip_serializing_if = "Option::is_none"
    )]
    pub network_mode: Option<String>,
    /// Extra container startup arguments (Cmd).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub extra_args: Vec<String>,
    /// Docker Compose file paths.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub compose_files: Vec<String>,
    /// Docker Compose project name.
    #[serde(
        default,
        deserialize_with = "deserialize_optional_trimmed",
        skip_serializing_if = "Option::is_none"
    )]
    pub compose_project: Option<String>,
    /// Docker Compose env file path.
    #[serde(
        default,
        deserialize_with = "deserialize_optional_trimmed",
        skip_serializing_if = "Option::is_none"
    )]
    pub compose_env_file: Option<String>,
    /// Target Docker Compose service names.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub compose_services: Vec<String>,
}

pub(crate) const DEFAULT_IDLE_SLEEP_SEC: u64 = 600;
const DEFAULT_MANAGED_START_TIMEOUT_SEC: u64 = 30;
const DEFAULT_MANAGED_STOP_GRACE_SEC: u64 = 5;
const DEFAULT_MANAGED_MAX_RESTARTS: u32 = 3;

pub(super) fn default_idle_sleep_sec() -> u64 {
    DEFAULT_IDLE_SLEEP_SEC
}

fn default_managed_start_timeout_sec() -> u64 {
    DEFAULT_MANAGED_START_TIMEOUT_SEC
}

fn default_managed_stop_grace_sec() -> u64 {
    DEFAULT_MANAGED_STOP_GRACE_SEC
}

fn default_managed_auto_restart() -> bool {
    true
}

fn default_managed_max_restarts() -> u32 {
    DEFAULT_MANAGED_MAX_RESTARTS
}

/// Lifecycle management configuration for HTTP/SSE upstreams.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct ManagedUpstreamConfig {
    /// Whether lifecycle management is enabled.
    #[serde(default)]
    pub enabled: bool,
    /// Managed runtime kind.
    #[serde(default)]
    pub runtime: ManagedRuntimeKind,
    /// Launch command or package name.
    #[serde(
        default,
        deserialize_with = "deserialize_optional_trimmed",
        skip_serializing_if = "Option::is_none"
    )]
    pub command: Option<String>,
    /// Command-line arguments.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub args: Vec<String>,
    /// Working directory path.
    #[serde(
        default,
        deserialize_with = "deserialize_optional_trimmed",
        skip_serializing_if = "Option::is_none"
    )]
    pub cwd: Option<String>,
    /// Environment variables map.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub env: BTreeMap<String, String>,
    /// Docker runtime sub-configuration.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub docker: Option<ManagedDockerConfig>,
    /// Readiness probe URL.
    #[serde(
        default,
        deserialize_with = "deserialize_optional_trimmed",
        skip_serializing_if = "Option::is_none"
    )]
    pub ready_url: Option<String>,
    /// Startup readiness timeout in seconds.
    #[serde(default = "default_managed_start_timeout_sec")]
    #[cfg_attr(test, ts(as = "Option<u64>", optional))]
    pub start_timeout_sec: u64,
    /// Graceful stop timeout in seconds.
    #[serde(default = "default_managed_stop_grace_sec")]
    #[cfg_attr(test, ts(as = "Option<u64>", optional))]
    pub stop_grace_sec: u64,
    /// Whether to auto-restart on unexpected exit.
    #[serde(default = "default_managed_auto_restart")]
    #[cfg_attr(test, ts(as = "Option<bool>", optional))]
    pub auto_restart: bool,
    /// Maximum consecutive auto-restart attempts.
    #[serde(default = "default_managed_max_restarts")]
    #[cfg_attr(test, ts(as = "Option<u32>", optional))]
    pub max_restarts: u32,
}

impl Default for ManagedUpstreamConfig {
    fn default() -> Self {
        Self {
            enabled: false,
            runtime: ManagedRuntimeKind::default(),
            command: None,
            args: Vec::new(),
            cwd: None,
            env: BTreeMap::new(),
            docker: None,
            ready_url: None,
            start_timeout_sec: default_managed_start_timeout_sec(),
            stop_grace_sec: default_managed_stop_grace_sec(),
            auto_restart: default_managed_auto_restart(),
            max_restarts: default_managed_max_restarts(),
        }
    }
}

/// Global upstream manifest (`global.json`).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct GlobalManifest {
    #[serde(default = "default_global_schema_version")]
    pub schema_version: u32,
    #[serde(default)]
    pub upstreams: IndexMap<String, UpstreamDef>,
}

impl Default for GlobalManifest {
    fn default() -> Self {
        Self {
            schema_version: CURRENT_GLOBAL_SCHEMA_VERSION,
            upstreams: IndexMap::new(),
        }
    }
}

/// Trims optional text and collapses blank strings to `None`.
pub(crate) fn normalize_optional_text(raw: Option<&str>) -> Option<String> {
    raw.map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from)
}

pub(crate) fn deserialize_optional_trimmed<'de, D>(
    deserializer: D,
) -> Result<Option<String>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    let opt = Option::<String>::deserialize(deserializer)?;
    Ok(normalize_optional_text(opt.as_deref()))
}

/// Normalizes optional hex colors: blanks become `None`, valid hex lowercases.
/// Preserves invalid strings verbatim for rejection during validation.
pub(crate) fn deserialize_optional_color<'de, D>(
    deserializer: D,
) -> Result<Option<String>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    let opt = Option::<String>::deserialize(deserializer)?;
    Ok(normalize_optional_text(opt.as_deref())
        .map(|trimmed| normalize_token_color(&trimmed).unwrap_or(trimmed)))
}

/// Project-scoped upstream manifest (`projects/<id>.json`).
///
/// Project endpoints expose only project-specific upstreams without inheriting global ones.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct ProjectManifest {
    #[serde(default = "default_project_schema_version")]
    pub schema_version: u32,
    #[serde(default)]
    pub name: String,
    pub root: String,
    /// Project purpose and tool usage description.
    #[serde(
        default,
        deserialize_with = "deserialize_optional_trimmed",
        skip_serializing_if = "Option::is_none"
    )]
    pub description: Option<String>,
    /// UI-only display note; must never enter any MCP protocol response.
    #[serde(
        default,
        deserialize_with = "deserialize_optional_trimmed",
        skip_serializing_if = "Option::is_none"
    )]
    pub note: Option<String>,
    /// UI-only hex badge color.
    /// Must never enter any MCP protocol response.
    #[serde(
        default,
        deserialize_with = "deserialize_optional_color",
        skip_serializing_if = "Option::is_none"
    )]
    pub color: Option<String>,
    /// Project-level disabled tool list supporting `<upstream>::<tool>` or exposed names.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub disabled_tools: Vec<String>,
    #[serde(default)]
    pub upstreams: IndexMap<String, UpstreamDef>,
}

impl Default for ProjectManifest {
    fn default() -> Self {
        Self {
            schema_version: CURRENT_PROJECT_SCHEMA_VERSION,
            name: String::new(),
            root: String::new(),
            description: None,
            note: None,
            color: None,
            disabled_tools: Vec::new(),
            upstreams: IndexMap::new(),
        }
    }
}

impl ProjectManifest {
    /// Returns the display name for the project, falling back to `project_id`.
    pub fn display_name<'a>(&'a self, project_id: &'a str) -> &'a str {
        let trimmed = self.name.trim();
        if trimmed.is_empty() {
            project_id
        } else {
            trimmed
        }
    }
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "lowercase")]
pub enum TransportKind {
    #[default]
    Stdio,
    Http,
    Sse,
}

impl TransportKind {
    /// Returns whether the transport kind is a remote HTTP/SSE protocol.
    pub(crate) fn is_remote(self) -> bool {
        matches!(self, Self::Http | Self::Sse)
    }
}

/// Converts a logical scope name into the catalog table scope key.
pub(crate) fn catalog_scope_key(scope: &str) -> &str {
    if scope == "global" { "" } else { scope }
}

/// Trims and deduplicates a list of strings.
pub(crate) fn dedup_trimmed_strings(items: &[String]) -> Vec<String> {
    let mut out = Vec::new();
    for item in items {
        let trimmed = item.trim();
        if !trimmed.is_empty() && !out.iter().any(|x| x == trimmed) {
            out.push(trimmed.to_string());
        }
    }
    out
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "lowercase")]
pub enum ShareScope {
    Global,
    Project,
    Session,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct ToolFilterRules {
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub allow: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub deny: Vec<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct AgentVisibilityRules {
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub only: Vec<String>,
}

/// Normalizes a single client visibility rule entry.
fn normalize_visibility_rule_entry(raw: &str, cfg: Option<&AppConfig>) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    if let Some(c) = cfg {
        let mapped = c.resolve_agent(trimmed);
        if mapped != "unknown" {
            return Some(mapped);
        }
    } else if let Some(preset) = resolve_preset_client_id(trimmed) {
        return Some(preset.to_string());
    }
    Some(trimmed.to_lowercase())
}

impl AgentVisibilityRules {
    /// Trims, normalizes, and deduplicates the client visibility allowlist.
    pub fn normalize(&mut self, cfg: Option<&AppConfig>) {
        let mut out = Vec::new();
        for item in &self.only {
            if let Some(norm) = normalize_visibility_rule_entry(item, cfg)
                && !out.contains(&norm)
            {
                out.push(norm);
            }
        }
        self.only = out;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::validate_project_manifest;

    /// Verifies roundtrip serialization of default config and project manifests.
    #[test]
    fn current_config_and_project_manifest_roundtrip() {
        let cfg = AppConfig::generate_default();
        let cfg_raw = serde_json::to_string(&cfg).expect("serialize default config");
        let cfg_back: AppConfig = serde_json::from_str(&cfg_raw).expect("parse default config");
        assert_eq!(cfg_back.listen, cfg.listen);
        assert_eq!(cfg_back.admin_token, cfg.admin_token);
        assert!(cfg_back.record_call_payloads);
        assert!(cfg_back.close_to_tray);
        assert!(cfg_back.auto_check_updates);

        // Missing required boolean flags must fail deserialization
        for missing_key in ["recordCallPayloads", "closeToTray", "autoCheckUpdates"] {
            let mut val = serde_json::to_value(&cfg).unwrap();
            val.as_object_mut().unwrap().remove(missing_key);
            assert!(
                serde_json::from_value::<AppConfig>(val).is_err(),
                "config missing {missing_key} must fail deserialization"
            );
        }

        let manifest = ProjectManifest {
            name: "Order Core".into(),
            root: "D:/Projects/order-core".into(),
            description: Some("订单核心服务".into()),
            note: Some("仅界面备注".into()),
            color: Some("#2563eb".into()),
            disabled_tools: vec!["sqlkit::drop_table".into()],
            ..ProjectManifest::default()
        };
        let manifest_raw = serde_json::to_string(&manifest).expect("serialize project manifest");
        let manifest_back: ProjectManifest =
            serde_json::from_str(&manifest_raw).expect("parse project manifest");
        assert_eq!(manifest_back.name, "Order Core");
        assert_eq!(manifest_back.root, "D:/Projects/order-core");
        assert_eq!(manifest_back.description.as_deref(), Some("订单核心服务"));
        assert_eq!(manifest_back.note.as_deref(), Some("仅界面备注"));
        assert_eq!(manifest_back.color.as_deref(), Some("#2563eb"));
        assert_eq!(
            manifest_back.disabled_tools,
            vec!["sqlkit::drop_table".to_string()]
        );
    }

    /// Verifies description persistence, trimming, and blank omission.
    #[test]
    fn description_persists_trims_and_omits_blank() {
        // Omitting optional description deserializes to None
        let minimal_proj_raw = r#"{
            "name": "Order Core",
            "root": "D:/Projects/order-core",
            "upstreams": {
                "sqlkit": {
                    "transport": "http",
                    "url": "http://127.0.0.1:18900/mcp"
                }
            }
        }"#;
        let minimal_proj: ProjectManifest =
            serde_json::from_str(minimal_proj_raw).expect("parse project without description");
        assert_eq!(minimal_proj.description, None);
        assert_eq!(minimal_proj.upstreams["sqlkit"].description, None);

        // Verify non-empty description serialization does not alter fingerprints
        let with_desc_raw = r#"{
            "name": "Order Core",
            "root": "D:/Projects/order-core",
            "description": "  电商交易与库存核心后端  ",
            "upstreams": {
                "sqlkit": {
                    "title": "SQLKit",
                    "description": "  订单库只读 SQL 查询与慢查询分析  ",
                    "transport": "http",
                    "url": "http://127.0.0.1:18900/mcp"
                }
            }
        }"#;
        let parsed: ProjectManifest =
            serde_json::from_str(with_desc_raw).expect("parse project with description");
        assert_eq!(
            parsed.description.as_deref(),
            Some("电商交易与库存核心后端")
        );
        assert_eq!(
            parsed.upstreams["sqlkit"].description.as_deref(),
            Some("订单库只读 SQL 查询与慢查询分析")
        );
        assert_eq!(
            parsed.upstreams["sqlkit"].catalog_fingerprint(Some("D:/Projects/order-core")),
            minimal_proj.upstreams["sqlkit"].catalog_fingerprint(Some("D:/Projects/order-core")),
            "description change must not invalidate SQLite catalog fingerprint"
        );
        assert_eq!(
            parsed.upstreams["sqlkit"].runtime_fingerprint(Some("D:/Projects/order-core")),
            minimal_proj.upstreams["sqlkit"].runtime_fingerprint(Some("D:/Projects/order-core")),
            "description change must not trigger instance restart"
        );
        let saved_json = serde_json::to_string(&parsed).expect("serialize project");
        assert!(saved_json.contains("\"description\":\"电商交易与库存核心后端\""));
        assert!(saved_json.contains("\"description\":\"订单库只读 SQL 查询与慢查询分析\""));

        // Verify blank descriptions normalize to None
        let blank_raw = r#"{
            "name": "Order Core",
            "root": "D:/Projects/order-core",
            "description": "   \n\t  ",
            "upstreams": {
                "sqlkit": {
                    "description": "",
                    "transport": "http",
                    "url": "http://127.0.0.1:18900/mcp"
                }
            }
        }"#;
        let blank_parsed: ProjectManifest =
            serde_json::from_str(blank_raw).expect("parse blank descriptions");
        assert_eq!(blank_parsed.description, None);
        assert_eq!(blank_parsed.upstreams["sqlkit"].description, None);
        let clean_json = serde_json::to_string(&blank_parsed).expect("serialize cleaned");
        assert!(
            !clean_json.contains("description"),
            "None description must be omitted on serialization: {clean_json}"
        );
    }

    /// Verifies note persistence, trimming, and blank omission.
    #[test]
    fn project_note_persists_trims_and_omits_blank() {
        // Omitting optional note deserializes to None
        let omitted_raw = r#"{
            "name": "Sample App",
            "root": "D:/Projects/sample-app",
            "description": "给 Agent 的用途说明",
            "upstreams": {}
        }"#;
        let omitted: ProjectManifest =
            serde_json::from_str(omitted_raw).expect("parse project without note");
        assert_eq!(omitted.note, None);
        assert_eq!(omitted.description.as_deref(), Some("给 Agent 的用途说明"));
        let omitted_saved = serde_json::to_string(&omitted).expect("serialize omitted note");
        assert!(
            !omitted_saved.contains("\"note\""),
            "None note must be omitted on serialization: {omitted_saved}"
        );

        // Non-empty note trims automatically without affecting description
        let with_note_raw = r#"{
            "name": "Sample App",
            "root": "D:/Projects/sample-app",
            "description": "给 Agent 的用途说明",
            "note": "  仅供界面查看的个人项目备注  ",
            "upstreams": {}
        }"#;
        let parsed: ProjectManifest =
            serde_json::from_str(with_note_raw).expect("parse project with note");
        assert_eq!(parsed.note.as_deref(), Some("仅供界面查看的个人项目备注"));
        assert_eq!(parsed.description.as_deref(), Some("给 Agent 的用途说明"));
        let saved = serde_json::to_string(&parsed).expect("serialize project with note");
        assert!(saved.contains("\"note\":\"仅供界面查看的个人项目备注\""));

        // Blank or empty notes normalize to None and are omitted on serialization
        for blank_raw in [
            r#"{"name":"A","root":"D:/A","note":"   \t\n  ","upstreams":{}}"#,
            r#"{"name":"A","root":"D:/A","note":"","upstreams":{}}"#,
            r#"{"name":"A","root":"D:/A","note":null,"upstreams":{}}"#,
        ] {
            let blank: ProjectManifest = serde_json::from_str(blank_raw).expect("parse blank note");
            assert_eq!(blank.note, None);
            let out = serde_json::to_string(&blank).expect("serialize blank note");
            assert!(
                !out.contains("\"note\""),
                "blank note must normalize to None and omit field: {out}"
            );
        }
    }

    /// Verifies project color persistence, normalization, validation, and blank omission.
    #[test]
    fn project_color_persists_normalizes_validates_and_omits_blank() {
        // Omitting optional color deserializes to None
        let omitted_raw = r#"{
            "name": "Sample Color",
            "root": "D:/Projects/sample-color",
            "upstreams": {}
        }"#;
        let omitted: ProjectManifest =
            serde_json::from_str(omitted_raw).expect("parse project without color");
        assert_eq!(omitted.color, None);
        assert!(validate_project_manifest("sample", &omitted).is_ok());
        let omitted_saved = serde_json::to_string(&omitted).expect("serialize omitted color");
        assert!(
            !omitted_saved.contains("\"color\""),
            "None color must be omitted on serialization: {omitted_saved}"
        );

        // Hex colors trim and normalize to lowercase
        let hex: ProjectManifest = serde_json::from_str(
            r#"{"name":"A","root":"D:/A","color":" #2563EB ","upstreams":{}}"#,
        )
        .expect("parse hex color");
        assert_eq!(hex.color.as_deref(), Some("#2563eb"));
        assert!(validate_project_manifest("a", &hex).is_ok());
        let hex_json = serde_json::to_string(&hex).expect("serialize hex color");
        assert!(hex_json.contains("\"color\":\"#2563eb\""));

        // Legacy named colors are rejected during validation
        let named: ProjectManifest =
            serde_json::from_str(r#"{"name":"A","root":"D:/A","color":"  Teal  ","upstreams":{}}"#)
                .expect("parse named color raw");
        assert!(validate_project_manifest("a", &named).is_err());

        // Blank or null colors normalize to None and are omitted on serialization
        for blank_raw in [
            r#"{"name":"A","root":"D:/A","color":"   ","upstreams":{}}"#,
            r#"{"name":"A","root":"D:/A","color":"","upstreams":{}}"#,
            r#"{"name":"A","root":"D:/A","color":null,"upstreams":{}}"#,
        ] {
            let blank: ProjectManifest =
                serde_json::from_str(blank_raw).expect("parse blank color");
            assert_eq!(blank.color, None);
            assert!(validate_project_manifest("a", &blank).is_ok());
            let out = serde_json::to_string(&blank).expect("serialize blank color");
            assert!(!out.contains("\"color\""));
        }

        // Invalid color values are rejected by `validate_project_manifest`
        let invalid: ProjectManifest = serde_json::from_str(
            r#"{"name":"A","root":"D:/A","color":"neon-invalid","upstreams":{}}"#,
        )
        .expect("parse invalid color raw");
        assert!(validate_project_manifest("a", &invalid).is_err());
    }

    /// Verifies visibility allowlist normalization and empty project name fallback.
    #[test]
    fn agent_rules_normalization_and_empty_project_name_fallback() {
        let cfg = AppConfig::generate_default();
        let mut rules = AgentVisibilityRules {
            only: vec![
                " Claude Code ".into(),
                "claude-code".into(),
                "KIRO CLI".into(),
                "  MyTool  ".into(),
                "   ".into(),
            ],
        };
        rules.normalize(Some(&cfg));
        assert_eq!(rules.only, vec!["claude-code", "kiro-cli", "mytool"]);

        let valid_def = UpstreamDef {
            transport: TransportKind::Http,
            url: Some("http://127.0.0.1:19999/mcp".into()),
            agents: rules,
            ..Default::default()
        };
        assert!(valid_def.validate("demo-up", true).is_ok());

        let all_visible_def = UpstreamDef {
            transport: TransportKind::Http,
            url: Some("http://127.0.0.1:19999/mcp".into()),
            ..Default::default()
        };
        let serialized = serde_json::to_value(&all_visible_def).unwrap();
        assert!(serialized.get("agents").is_none());

        let blank_proj = ProjectManifest {
            name: "   ".into(),
            root: "/srv/mixed-proj".into(),
            ..Default::default()
        };
        assert!(validate_project_manifest("MyMixed_Proj-01", &blank_proj).is_ok());
        assert_eq!(
            blank_proj.display_name("MyMixed_Proj-01"),
            "MyMixed_Proj-01"
        );
    }
}
