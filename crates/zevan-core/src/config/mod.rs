//! Configuration I/O, hashing, backup rotation, template expansion, and redaction.

mod catalog_backfill;
mod clients;
mod manifest;
mod migration;
mod skills;
mod snapshot;
mod upstream;

use std::{fs, path::PathBuf};

use indexmap::IndexMap;
use serde::{Deserialize, Serialize};

use self::clients::{collapse_client_alias_key, default_agents};
use self::skills::join_tilde_subpath;
pub(crate) use self::{
    catalog_backfill::backfill_migrated_catalogs,
    clients::{
        AgentMapping, PRESET_CLIENT_IDS, is_on_demand_discovery_enabled,
        next_available_token_color, normalize_client_kind, normalize_token_color,
        normalize_visibility_agent_id, resolve_preset_client_id, should_fold_service_tools,
        stable_color_for_key,
    },
    manifest::{
        DEFAULT_IDLE_SLEEP_SEC, catalog_scope_key, dedup_trimmed_strings, normalize_optional_text,
    },
    migration::{
        merge_legacy_project_upstreams_in_json, migrate_backup_v1_to_v2,
        migrate_data_dir_v1_to_v2_on_disk, sanitize_imported_project_scope,
    },
    snapshot::{
        VersionedDoc, canonical_service_id, matches_service_id, validate_project_id,
        validate_project_manifest, validate_slug, validate_tool_alias_suffix,
    },
    upstream::{
        ExpandContext, ExpandedUpstream, MAX_UPSTREAM_NOTE_CHARS, expand_template,
        expand_template_for_preview, validate_compose_identifier, validate_compose_path_token,
    },
};
pub use self::{
    clients::{EntryToken, OverrideScopeType, ToolOverrideRecord, ToolsModeOverride},
    manifest::{
        AgentVisibilityRules, DockerManagedMode, GlobalManifest, ManagedDockerConfig,
        ManagedRuntimeKind, ManagedUpstreamConfig, ProjectManifest, ProjectScope, ProjectScopeMode,
        ShareScope, SleepPolicy, ToolFilterRules, TransportKind,
    },
    skills::{SkillInstallMode, SkillsConfig},
    snapshot::ConfigSnapshot,
    upstream::UpstreamDef,
};
pub use crate::config_io::save_versioned_json;
pub(crate) use crate::config_io::{
    atomic_write, delete_project_file, read_schema_versioned_json, rename_and_save_project_json,
    run_value_migrations,
};
pub use crate::secret::token_suffix;
pub(crate) use crate::secret::{generate_random_token, sha256_hex};
use crate::{
    error::{ZevanError, ZevanResult},
    i18n::UiLanguage,
    secret::SecretToken,
};

pub(crate) const CURRENT_CONFIG_SCHEMA_VERSION: u32 = 5;
pub(crate) const CURRENT_GLOBAL_SCHEMA_VERSION: u32 = 2;
pub(crate) const CURRENT_PROJECT_SCHEMA_VERSION: u32 = 2;

pub(crate) type SchemaMigrationFn = fn(&mut serde_json::Value);
pub(crate) const CONFIG_MIGRATIONS: &[SchemaMigrationFn] = &[
    migration::migrate_config_v1_to_v2,
    migration::migrate_config_v2_to_v3,
    migration::migrate_config_v3_to_v4,
    migration::migrate_config_v4_to_v5,
];
pub(crate) const GLOBAL_MIGRATIONS: &[SchemaMigrationFn] = &[migration::migrate_global_v1_to_v2];
pub(crate) const PROJECT_MIGRATIONS: &[SchemaMigrationFn] = &[migration::migrate_project_v1_to_v2];

const _: () = assert!(
    CURRENT_CONFIG_SCHEMA_VERSION >= 1
        && CONFIG_MIGRATIONS.len() == (CURRENT_CONFIG_SCHEMA_VERSION - 1) as usize
);
const _: () = assert!(
    CURRENT_GLOBAL_SCHEMA_VERSION >= 1
        && GLOBAL_MIGRATIONS.len() == (CURRENT_GLOBAL_SCHEMA_VERSION - 1) as usize
);
const _: () = assert!(
    CURRENT_PROJECT_SCHEMA_VERSION >= 1
        && PROJECT_MIGRATIONS.len() == (CURRENT_PROJECT_SCHEMA_VERSION - 1) as usize
);

/// Data directory layout, defaulting to `~/.zevan` and overridable via `ZEVAN_HOME`.
#[derive(Debug, Clone)]
pub struct DataPaths {
    pub root: PathBuf,
    pub config_file: PathBuf,
    pub global_file: PathBuf,
    pub projects_dir: PathBuf,
    pub backups_dir: PathBuf,
    pub db_file: PathBuf,
    pub logs_dir: PathBuf,
    pub upstream_logs_dir: PathBuf,
    pub services_dir: PathBuf,
    pub skills_dir: PathBuf,
    pub remote_backup_secrets_file: PathBuf,
    pub remote_backup_state_file: PathBuf,
}

impl DataPaths {
    pub fn resolve(override_dir: Option<PathBuf>) -> ZevanResult<Self> {
        let root = if let Some(dir) = override_dir {
            dir
        } else if let Ok(env_dir) = std::env::var("ZEVAN_HOME")
            && !env_dir.trim().is_empty()
        {
            PathBuf::from(env_dir)
        } else {
            let home = dirs::home_dir().ok_or_else(|| {
                ZevanError::Internal("unable to resolve current user home directory".into())
            })?;
            home.join(".zevan")
        };
        Ok(Self::from_root(root))
    }

    pub fn from_root(root: PathBuf) -> Self {
        let projects_dir = root.join("projects");
        let backups_dir = root.join("backups");
        let logs_dir = root.join("logs");
        let upstream_logs_dir = logs_dir.join("upstreams");
        let services_dir = root.join("services");
        let skills_dir = root.join("skills");
        Self {
            config_file: root.join("config.json"),
            global_file: root.join("global.json"),
            db_file: root.join("zevan.db"),
            remote_backup_secrets_file: root.join("remote-backup.secrets.bin"),
            remote_backup_state_file: root.join("remote-backup.state.json"),
            root,
            projects_dir,
            backups_dir,
            logs_dir,
            upstream_logs_dir,
            services_dir,
            skills_dir,
        }
    }

    pub fn ensure_dirs(&self) -> ZevanResult<()> {
        fs::create_dir_all(&self.root)?;
        fs::create_dir_all(&self.projects_dir)?;
        fs::create_dir_all(&self.backups_dir)?;
        fs::create_dir_all(&self.logs_dir)?;
        fs::create_dir_all(&self.upstream_logs_dir)?;
        fs::create_dir_all(&self.services_dir)?;
        fs::create_dir_all(&self.skills_dir)?;
        Ok(())
    }

    pub fn project_file(&self, project_id: &str) -> PathBuf {
        self.projects_dir.join(format!("{project_id}.json"))
    }

    pub fn upstream_log_file(&self, scope: &str, upstream: &str) -> PathBuf {
        self.upstream_logs_dir
            .join(format!("{scope}__{upstream}.log"))
    }

    /// Returns the isolated persistent data directory for a service.
    pub fn service_data_dir(&self, scope: &str, upstream: &str) -> PathBuf {
        self.services_dir.join(scope).join(upstream)
    }

    /// Resolves the active central skill library directory from config or default `<data_dir>/skills`.
    pub fn effective_skills_dir(&self, skills: &SkillsConfig) -> PathBuf {
        let Some(raw) = skills
            .store_dir
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        else {
            return self.skills_dir.clone();
        };
        if raw == "~" || raw.starts_with("~/") || raw.starts_with(r"~\") {
            return dirs::home_dir()
                .and_then(|home| join_tilde_subpath(&home, raw).ok())
                .unwrap_or_else(|| self.skills_dir.clone());
        }
        PathBuf::from(raw)
    }
}

/// Gateway application configuration (`config.json`).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct AppConfig {
    #[serde(default = "default_config_schema_version")]
    pub schema_version: u32,
    #[serde(default = "default_listen")]
    pub listen: String,
    #[cfg_attr(test, ts(type = "string"))]
    pub admin_token: SecretToken,
    #[serde(default)]
    pub entry_tokens: Vec<EntryToken>,
    #[serde(default = "default_agents")]
    pub agents: IndexMap<String, AgentMapping>,
    #[serde(default = "default_tool_name_budget")]
    pub tool_name_budget: usize,
    #[serde(default = "default_idle_stop_minutes")]
    pub idle_stop_minutes: u64,
    #[serde(default = "default_session_idle_minutes")]
    pub session_idle_minutes: u64,
    #[serde(default = "default_retention_days")]
    pub call_log_retention_days: u64,
    #[serde(default = "default_call_idle_timeout_sec")]
    pub call_idle_timeout_sec: u64,
    pub record_call_payloads: bool,
    /// Minimize window to system tray on close.
    pub close_to_tray: bool,
    // Automatically check for updates on startup
    pub auto_check_updates: bool,
    /// Freeze tool lists for active sessions until manually synced.
    #[serde(default)]
    pub freeze_session_tools: bool,
    /// Enable per-server on-demand tool folding when a service exceeds the per-service threshold.
    #[serde(default = "default_on_demand_tool_discovery")]
    pub on_demand_tool_discovery: bool,
    /// Per-service native tool exposure limit above which tools fold into a service proxy tool.
    #[serde(default = "default_on_demand_tool_threshold")]
    pub on_demand_tool_threshold: usize,
    /// Preferred UI language (`"system"` or one of the 8 supported BCP-47 tags)
    #[serde(default, deserialize_with = "deserialize_ui_language_tolerant")]
    pub language: UiLanguage,
    /// Tool metadata override records.
    #[serde(
        default,
        deserialize_with = "clients::deserialize_tool_overrides_ignoring_legacy_profiles",
        skip_serializing_if = "Vec::is_empty"
    )]
    pub tool_overrides: Vec<ToolOverrideRecord>,
    /// Globally pinned tool IDs exposed directly when on-demand loading is enabled.
    #[serde(
        default,
        deserialize_with = "crate::tool_search::deserialize_pinned_tools",
        skip_serializing_if = "Vec::is_empty"
    )]
    pub pinned_tools: Vec<String>,
    /// Global preferences for skill library management.
    #[serde(default)]
    pub skills: SkillsConfig,
    /// Non-secret configuration for remote snapshot backups (secrets stored separately).
    #[serde(default)]
    pub remote_backup: crate::remote_backup::RemoteBackupConfig,
    /// Immutable credential generation selected by this configuration revision.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(skip))]
    pub(crate) remote_credentials_id: Option<String>,
}

fn default_config_schema_version() -> u32 {
    CURRENT_CONFIG_SCHEMA_VERSION
}

fn default_listen() -> String {
    "127.0.0.1:18765".into()
}

fn default_tool_name_budget() -> usize {
    52
}

fn default_idle_stop_minutes() -> u64 {
    10
}

fn default_session_idle_minutes() -> u64 {
    30
}

fn default_retention_days() -> u64 {
    30
}

const DEFAULT_CALL_IDLE_TIMEOUT_SEC: u64 = 300;
const MIN_CALL_IDLE_TIMEOUT_SEC: u64 = 30;
const MAX_CALL_IDLE_TIMEOUT_SEC: u64 = 3600;
const DEFAULT_ON_DEMAND_TOOL_THRESHOLD: usize = 8;
const MAX_ON_DEMAND_TOOL_THRESHOLD: usize = 1000;

fn default_call_idle_timeout_sec() -> u64 {
    DEFAULT_CALL_IDLE_TIMEOUT_SEC
}

fn default_on_demand_tool_discovery() -> bool {
    false
}

fn default_on_demand_tool_threshold() -> usize {
    DEFAULT_ON_DEMAND_TOOL_THRESHOLD
}

/// Deserializes `AppConfig.language` tolerantly, falling back to `UiLanguage::System` on unknown or non-string values.
fn deserialize_ui_language_tolerant<'de, D>(deserializer: D) -> Result<UiLanguage, D::Error>
where
    D: serde::Deserializer<'de>,
{
    let raw = serde_json::Value::deserialize(deserializer)?;
    match serde_json::from_value::<UiLanguage>(raw.clone()) {
        Ok(lang) => Ok(lang),
        Err(_) => {
            tracing::warn!(
                raw_language = %raw,
                "unrecognized config.json language value; falling back to system"
            );
            Ok(UiLanguage::System)
        }
    }
}

/// Filters out blank, default, and unknown placeholder identifiers.
fn non_default_trimmed(raw: Option<&str>) -> Option<&str> {
    raw.map(str::trim).filter(|s| {
        !s.is_empty() && !s.eq_ignore_ascii_case("default") && !s.eq_ignore_ascii_case("unknown")
    })
}

impl AppConfig {
    pub fn generate_default() -> Self {
        Self {
            schema_version: CURRENT_CONFIG_SCHEMA_VERSION,
            listen: default_listen(),
            admin_token: generate_random_token("zv_adm_"),
            entry_tokens: Vec::new(),
            agents: default_agents(),
            tool_name_budget: default_tool_name_budget(),
            idle_stop_minutes: default_idle_stop_minutes(),
            session_idle_minutes: default_session_idle_minutes(),
            call_log_retention_days: default_retention_days(),
            call_idle_timeout_sec: default_call_idle_timeout_sec(),
            record_call_payloads: true,
            close_to_tray: true,
            auto_check_updates: true,
            freeze_session_tools: false,
            on_demand_tool_discovery: default_on_demand_tool_discovery(),
            on_demand_tool_threshold: default_on_demand_tool_threshold(),
            language: UiLanguage::System,
            tool_overrides: Vec::new(),
            pinned_tools: Vec::new(),
            skills: SkillsConfig::default(),
            remote_backup: crate::remote_backup::RemoteBackupConfig::default(),
            remote_credentials_id: None,
        }
    }

    /// Reads and validates `config.json` without creating directories or parsing manifests.
    /// Returns default settings when `config.json` does not exist yet.
    pub fn load_readonly(paths: &DataPaths) -> ZevanResult<Self> {
        match read_schema_versioned_json::<Self>(
            &paths.config_file,
            CURRENT_CONFIG_SCHEMA_VERSION,
            CONFIG_MIGRATIONS,
        ) {
            Ok((cfg, _)) => {
                cfg.validate()?;
                Ok(cfg)
            }
            Err(ZevanError::Io(ref io_err)) if io_err.kind() == std::io::ErrorKind::NotFound => {
                Ok(Self::generate_default())
            }
            Err(err) => Err(err),
        }
    }

    pub fn validate(&self) -> ZevanResult<()> {
        let addr: std::net::SocketAddr = self.listen.parse().map_err(|e| {
            ZevanError::Validation(format!("invalid listen address `{}`: {e}", self.listen))
        })?;
        if addr.ip() != std::net::IpAddr::V4(std::net::Ipv4Addr::LOCALHOST) {
            return Err(ZevanError::Validation(
                "security policy: gateway listen address must be IPv4 loopback 127.0.0.1".into(),
            ));
        }
        let trimmed_admin = self.admin_token.trim();
        if trimmed_admin.len() < 8 {
            return Err(ZevanError::Validation(
                "admin token must be at least 8 characters".into(),
            ));
        }
        let mut seen_token_names = std::collections::HashSet::new();
        let mut seen_token_values = std::collections::HashSet::new();
        for entry in &self.entry_tokens {
            let trimmed_name = entry.name.trim();
            let trimmed_token = entry.token.trim();
            if trimmed_name.is_empty() || trimmed_token.len() < 8 {
                return Err(ZevanError::Validation(
                    "entry token name cannot be empty and token must be at least 8 characters"
                        .into(),
                ));
            }
            if !seen_token_names.insert(trimmed_name.to_ascii_lowercase()) {
                return Err(ZevanError::Validation(format!(
                    "duplicate entry token name `{trimmed_name}`"
                )));
            }
            if trimmed_token == trimmed_admin {
                return Err(ZevanError::Validation(
                    "security policy: entry token must differ from admin token".into(),
                ));
            }
            if !seen_token_values.insert(trimmed_token) {
                return Err(ZevanError::Validation(format!(
                    "security policy: entry token `{trimmed_name}` duplicates another entry token value"
                )));
            }
            if let Some(ref raw_kind) = entry.client_kind
                && !raw_kind.trim().is_empty()
                && normalize_client_kind(raw_kind).is_none()
            {
                return Err(ZevanError::Validation(format!(
                    "entry token `{trimmed_name}` has invalid preset client kind `{raw_kind}`"
                )));
            }
            if let Some(ref raw_color) = entry.color
                && normalize_token_color(raw_color).is_none()
            {
                return Err(ZevanError::Validation(format!(
                    "entry token `{trimmed_name}` has invalid color `{raw_color}`; expected #RRGGBB"
                )));
            }
        }
        if !(16..=64).contains(&self.tool_name_budget) {
            return Err(ZevanError::Validation(
                "toolNameBudget must be between 16 and 64".into(),
            ));
        }
        if !(1..=1440).contains(&self.idle_stop_minutes) {
            return Err(ZevanError::Validation(
                "idleStopMinutes must be between 1 and 1440".into(),
            ));
        }
        if !(1..=1440).contains(&self.session_idle_minutes) {
            return Err(ZevanError::Validation(
                "sessionIdleMinutes must be between 1 and 1440".into(),
            ));
        }
        if !(1..=3650).contains(&self.call_log_retention_days) {
            return Err(ZevanError::Validation(
                "callLogRetentionDays must be between 1 and 3650".into(),
            ));
        }
        if !(MIN_CALL_IDLE_TIMEOUT_SEC..=MAX_CALL_IDLE_TIMEOUT_SEC)
            .contains(&self.call_idle_timeout_sec)
        {
            return Err(ZevanError::Validation(format!(
                "callIdleTimeoutSec must be between {MIN_CALL_IDLE_TIMEOUT_SEC} and {MAX_CALL_IDLE_TIMEOUT_SEC}"
            )));
        }
        if self.on_demand_tool_threshold > MAX_ON_DEMAND_TOOL_THRESHOLD {
            return Err(ZevanError::Validation(format!(
                "onDemandToolThreshold must be between 0 and {MAX_ON_DEMAND_TOOL_THRESHOLD}"
            )));
        }

        for ov in &self.tool_overrides {
            if ov.service_id.trim().is_empty() || ov.original_tool_name.trim().is_empty() {
                return Err(ZevanError::Validation(
                    "tool override serviceId and originalToolName cannot be empty".into(),
                ));
            }
            match ov.scope_type {
                OverrideScopeType::Default => {
                    if ov.scope_id.as_deref().is_some_and(|s| !s.trim().is_empty()) {
                        return Err(ZevanError::Validation(
                            "default-scoped tool override cannot specify scopeId".into(),
                        ));
                    }
                }
                OverrideScopeType::Client => {
                    if ov
                        .scope_id
                        .as_deref()
                        .map(str::trim)
                        .is_none_or(str::is_empty)
                    {
                        return Err(ZevanError::Validation(
                            "client-scoped tool override must specify scopeId".into(),
                        ));
                    }
                }
            }
            if let Some(ref alias) = ov.alias_suffix
                && !alias.trim().is_empty()
            {
                validate_tool_alias_suffix(alias)?;
            }
        }

        self.skills.validate(None)
    }

    /// Resolves a client name to its canonical agent identifier.
    pub fn resolve_agent(&self, client_name: &str) -> String {
        let target = client_name.trim();
        if target.is_empty() {
            return "unknown".into();
        }
        let target_slug = collapse_client_alias_key(target);
        for (agent_id, mapping) in &self.agents {
            let matched = agent_id.trim().eq_ignore_ascii_case(target)
                || collapse_client_alias_key(agent_id) == target_slug
                || mapping.client_names.iter().any(|c| {
                    c.trim().eq_ignore_ascii_case(target)
                        || collapse_client_alias_key(c) == target_slug
                });
            if matched {
                return resolve_preset_client_id(agent_id)
                    .map(String::from)
                    .unwrap_or_else(|| agent_id.trim().to_lowercase());
            }
        }
        if let Some(preset) = resolve_preset_client_id(target) {
            return preset.to_string();
        }
        "unknown".into()
    }

    /// Normalizes a client identity string for visibility matching.
    pub fn resolve_visibility_agent(&self, client_identity: &str) -> String {
        let trimmed = client_identity.trim();
        if trimmed.is_empty()
            || trimmed.eq_ignore_ascii_case("unknown")
            || trimmed.eq_ignore_ascii_case("default")
        {
            return "unknown".into();
        }
        let mapped = self.resolve_agent(trimmed);
        if mapped != "unknown" {
            mapped
        } else {
            trimmed.to_lowercase()
        }
    }

    /// Resolves the canonical client visibility ID by priority order.
    pub fn resolve_client_visibility_id(
        &self,
        client_kind: Option<&str>,
        bound_agent: Option<&str>,
        token_name: Option<&str>,
        client_info_name: Option<&str>,
    ) -> String {
        let matched_token = token_name
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .and_then(|tname| {
                self.entry_tokens
                    .iter()
                    .find(|t| t.name.trim().eq_ignore_ascii_case(tname))
            });
        let eff_kind = client_kind
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .or_else(|| {
                matched_token
                    .and_then(|t| t.client_kind.as_deref())
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
            });
        if let Some(ck) = non_default_trimmed(eff_kind) {
            return self.resolve_visibility_agent(ck);
        }

        let eff_agent = bound_agent
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .or_else(|| {
                matched_token
                    .and_then(|t| t.agent.as_deref())
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
            });
        if let Some(ba) = non_default_trimmed(eff_agent) {
            return self.resolve_visibility_agent(ba);
        }

        if let Some(tn) = non_default_trimmed(token_name) {
            return self.resolve_visibility_agent(tn);
        }

        if let Some(ci) = client_info_name.map(str::trim).filter(|s| !s.is_empty()) {
            return self.resolve_visibility_agent(ci);
        }

        "unknown".into()
    }

    /// Normalizes an optional admin preview/view `clientId` query parameter.
    pub fn resolve_preview_client_id(&self, raw: Option<&str>) -> Option<String> {
        let trimmed = raw.map(str::trim)?;
        if trimmed.is_empty() || trimmed.eq_ignore_ascii_case("all") {
            return None;
        }
        Some(self.resolve_client_visibility_id(None, None, Some(trimmed), Some(trimmed)))
    }

    /// Resolves session visibility ID preferring `raw_client_name` before falling back to `agent`.
    pub fn resolve_session_visibility_id(
        &self,
        client_kind: Option<&str>,
        token_name: Option<&str>,
        raw_client_name: &str,
        agent: &str,
    ) -> String {
        let client_hint = if raw_client_name.trim().is_empty() {
            agent
        } else {
            raw_client_name
        };
        self.resolve_client_visibility_id(client_kind, None, token_name, Some(client_hint))
    }

    /// Lists all known preset and registered client identifiers.
    pub fn all_known_agent_ids(&self) -> Vec<String> {
        let mut out = Vec::with_capacity(PRESET_CLIENT_IDS.len() + self.entry_tokens.len());
        let mut push_unique = |val: String| {
            if !val.is_empty() && val != "unknown" && !out.contains(&val) {
                out.push(val);
            }
        };
        for id in PRESET_CLIENT_IDS {
            push_unique((*id).to_string());
        }
        for key in self.agents.keys() {
            push_unique(self.resolve_visibility_agent(key));
        }
        for tk in &self.entry_tokens {
            if tk.name.trim().eq_ignore_ascii_case("default") {
                continue;
            }
            push_unique(self.resolve_client_visibility_id(
                tk.client_kind.as_deref(),
                tk.agent.as_deref(),
                Some(&tk.name),
                None,
            ));
        }
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Verifies `close_to_tray` defaults to true and roundtrips across disk.
    #[test]
    fn close_to_tray_defaults_true_and_roundtrips() {
        let mut custom_cfg = AppConfig::generate_default();
        assert!(custom_cfg.close_to_tray);

        // Verify `false` and `true` roundtrip identically on disk
        let dir = tempfile::tempdir().unwrap();
        let paths = DataPaths::from_root(dir.path().to_path_buf());
        paths.ensure_dirs().unwrap();
        fs::write(
            &paths.global_file,
            serde_json::to_vec_pretty(&GlobalManifest::default()).unwrap(),
        )
        .unwrap();

        custom_cfg.close_to_tray = false;
        let rev1 = save_versioned_json(
            &paths.config_file,
            &paths.backups_dir,
            "config",
            None,
            &custom_cfg,
        )
        .unwrap();
        let snap1 = ConfigSnapshot::load_strict(&paths).unwrap();
        assert!(!snap1.config.data.close_to_tray);

        custom_cfg.close_to_tray = true;
        let _rev2 = save_versioned_json(
            &paths.config_file,
            &paths.backups_dir,
            "config",
            Some(&rev1),
            &custom_cfg,
        )
        .unwrap();
        let snap2 = ConfigSnapshot::load_strict(&paths).unwrap();
        assert!(snap2.config.data.close_to_tray);
    }

    /// Verifies IPv4 loopback enforcement, numeric bounds, token uniqueness, and color normalization.
    #[test]
    fn app_config_validate_enforces_ipv4_loopback_limits_unique_tokens_and_color_norm() {
        let mut cfg = AppConfig::generate_default();
        cfg.listen = "[::1]:18765".into();
        assert!(cfg.validate().is_err(), "IPv6 loopback must be rejected");
        cfg.listen = "0.0.0.0:18765".into();
        assert!(cfg.validate().is_err());
        cfg.listen = "127.0.0.1:18765".into();
        assert!(cfg.validate().is_ok());

        // Verify numeric bounds
        for bad_idle in [0, 1441, u64::MAX] {
            let mut c = cfg.clone();
            c.idle_stop_minutes = bad_idle;
            assert!(c.validate().is_err(), "idle_stop_minutes={bad_idle}");

            let mut c2 = cfg.clone();
            c2.session_idle_minutes = bad_idle;
            assert!(c2.validate().is_err(), "session_idle_minutes={bad_idle}");
        }
        for bad_days in [0, 3651, u64::MAX] {
            let mut c = cfg.clone();
            c.call_log_retention_days = bad_days;
            assert!(c.validate().is_err(), "call_log_retention_days={bad_days}");
        }
        assert_eq!(cfg.call_idle_timeout_sec, DEFAULT_CALL_IDLE_TIMEOUT_SEC);
        for bad_call_idle in [0, 29, 3601, u64::MAX] {
            let mut c = cfg.clone();
            c.call_idle_timeout_sec = bad_call_idle;
            assert!(
                c.validate().is_err(),
                "call_idle_timeout_sec={bad_call_idle}"
            );
        }
        let mut boundary = cfg.clone();
        boundary.idle_stop_minutes = 1440;
        boundary.session_idle_minutes = 1440;
        boundary.call_log_retention_days = 3650;
        boundary.call_idle_timeout_sec = 30;
        assert!(boundary.validate().is_ok());
        boundary.call_idle_timeout_sec = 3600;
        assert!(boundary.validate().is_ok());

        // Verify token uniqueness and isolation from admin token (including trimmed values)
        let mut dup_admin = cfg.clone();
        dup_admin.entry_tokens.push(EntryToken {
            name: "client-a".into(),
            token: format!("  {}  ", dup_admin.admin_token.expose()).into(),
            agent: None,
            client_kind: None,
            color: None,
        });
        assert!(dup_admin.validate().is_err());

        let mut dup_entry = cfg.clone();
        dup_entry.entry_tokens.push(EntryToken {
            name: "client-a".into(),
            token: "zv_ent_same_secret_0001".into(),
            agent: None,
            client_kind: None,
            color: None,
        });
        dup_entry.entry_tokens.push(EntryToken {
            name: "client-b".into(),
            token: "  zv_ent_same_secret_0001  ".into(),
            agent: None,
            client_kind: None,
            color: None,
        });
        assert!(dup_entry.validate().is_err());

        // Verify EntryToken.color normalization on deserialization
        let blank_color: EntryToken =
            serde_json::from_str(r#"{"name":"c1","token":"zv_ent_00001111","color":"   "}"#)
                .unwrap();
        assert_eq!(blank_color.color, None);
        let upper_color: EntryToken =
            serde_json::from_str(r#"{"name":"c1","token":"zv_ent_00001111","color":" #AABBCC "}"#)
                .unwrap();
        assert_eq!(upper_color.color.as_deref(), Some("#aabbcc"));
    }

    #[test]
    fn legacy_config_with_profiles_and_profile_overrides_loads_smoothly() {
        let dir = tempfile::tempdir().unwrap();
        let paths = DataPaths::from_root(dir.path().to_path_buf());
        paths.ensure_dirs().unwrap();

        let legacy_json = serde_json::json!({
            "schemaVersion": 1,
            "listen": "127.0.0.1:18765",
            "adminToken": "zv_adm_test_legacy_profiles_01",
            "entryTokens": [],
            "recordCallPayloads": true,
            "closeToTray": true,
            "autoCheckUpdates": true,
            "profiles": [
                {
                    "id": "daily-dev",
                    "name": "日常开发",
                    "color": "#2563eb",
                    "enabledServiceIds": ["memory-mcp"]
                }
            ],
            "activeProfileId": "daily-dev",
            "toolOverrides": [
                {
                    "serviceId": "memory-mcp",
                    "originalToolName": "search",
                    "scopeType": "default",
                    "aliasSuffix": "find_mem",
                    "description": "默认描述",
                    "updatedAt": 1700000001
                },
                {
                    "serviceId": "memory-mcp",
                    "originalToolName": "search",
                    "scopeType": "profile",
                    "scopeId": "daily-dev",
                    "aliasSuffix": "legacy_prof_alias",
                    "description": "旧预设覆写",
                    "updatedAt": 1700000002
                },
                {
                    "serviceId": "memory-mcp",
                    "originalToolName": "search",
                    "scopeType": "client",
                    "scopeId": "codex",
                    "description": "Codex 专属描述",
                    "updatedAt": 1700000003
                }
            ]
        });
        fs::write(
            &paths.config_file,
            serde_json::to_vec_pretty(&legacy_json).unwrap(),
        )
        .unwrap();
        fs::write(&paths.global_file, br#"{"schemaVersion":1,"upstreams":{}}"#).unwrap();

        let snap = ConfigSnapshot::load_strict(&paths).unwrap();
        snap.config.data.validate().unwrap();
        assert_eq!(
            snap.config.data.schema_version,
            CURRENT_CONFIG_SCHEMA_VERSION
        );
        assert!(!snap.config.data.on_demand_tool_discovery);
        assert_eq!(snap.config.data.on_demand_tool_threshold, 8);
        assert_eq!(snap.config.data.language, UiLanguage::System);
        assert_eq!(snap.config.data.tool_overrides.len(), 2);
        assert_eq!(
            snap.config.data.tool_overrides[0].scope_type,
            OverrideScopeType::Default
        );
        assert_eq!(
            snap.config.data.tool_overrides[0].alias_suffix.as_deref(),
            Some("find_mem")
        );
        assert_eq!(
            snap.config.data.tool_overrides[1].scope_type,
            OverrideScopeType::Client
        );
        assert_eq!(
            snap.config.data.tool_overrides[1].scope_id.as_deref(),
            Some("codex")
        );

        let serialized = serde_json::to_value(&snap.config.data).unwrap();
        assert!(serialized.get("profiles").is_none());
        assert!(serialized.get("activeProfileId").is_none());
        let saved_overrides = serialized["toolOverrides"].as_array().unwrap();
        assert_eq!(saved_overrides.len(), 2);
    }

    #[test]
    fn app_config_load_readonly_skips_directory_init_and_corrupt_manifests() {
        let dir = tempfile::tempdir().unwrap();
        let uninitialized = dir.path().join("missing-home");
        let missing_paths = DataPaths::from_root(uninitialized.clone());

        let defaults = AppConfig::load_readonly(&missing_paths).unwrap();
        assert_eq!(defaults.listen, "127.0.0.1:18765");
        assert_eq!(defaults.language, UiLanguage::System);
        assert!(
            !uninitialized.exists(),
            "readonly config load must not create data directories"
        );

        let paths = DataPaths::from_root(dir.path().to_path_buf());
        fs::create_dir_all(&paths.projects_dir).unwrap();
        let mut cfg = AppConfig::generate_default();
        cfg.listen = "127.0.0.1:19876".into();
        cfg.language = UiLanguage::Ja;
        fs::write(&paths.config_file, serde_json::to_vec_pretty(&cfg).unwrap()).unwrap();
        // Corrupt project manifest and omit global.json to ensure single-file isolation
        fs::write(paths.project_file("broken"), "{ not valid json").unwrap();

        let loaded = AppConfig::load_readonly(&paths).unwrap();
        assert_eq!(loaded.listen, "127.0.0.1:19876");
        assert_eq!(loaded.language, UiLanguage::Ja);
        assert!(!paths.global_file.exists());
    }

    #[test]
    fn disk_config_unknown_or_null_language_falls_back_to_system_including_newer_schema() {
        let dir = tempfile::tempdir().unwrap();
        let paths = DataPaths::from_root(dir.path().to_path_buf());
        paths.ensure_dirs().unwrap();
        fs::write(&paths.global_file, br#"{"schemaVersion":1,"upstreams":{}}"#).unwrap();

        let base = serde_json::to_value(AppConfig::generate_default()).unwrap();
        for (schema_ver, raw_lang) in [
            (1u32, serde_json::Value::Null),
            (1, serde_json::json!("pt-BR")),
            (1, serde_json::json!(123)),
            (99, serde_json::json!("ar-SA")),
        ] {
            let mut val = base.clone();
            let obj = val.as_object_mut().unwrap();
            obj.insert("schemaVersion".into(), serde_json::json!(schema_ver));
            obj.insert("language".into(), raw_lang);
            fs::write(&paths.config_file, serde_json::to_vec_pretty(&val).unwrap()).unwrap();

            let readonly = AppConfig::load_readonly(&paths).unwrap();
            assert_eq!(readonly.language, UiLanguage::System);
            let expected_ver = if schema_ver < CURRENT_CONFIG_SCHEMA_VERSION {
                CURRENT_CONFIG_SCHEMA_VERSION
            } else {
                schema_ver
            };
            assert_eq!(readonly.schema_version, expected_ver);

            let snap = ConfigSnapshot::load_strict(&paths).unwrap();
            assert_eq!(snap.config.data.language, UiLanguage::System);
            if schema_ver > CURRENT_CONFIG_SCHEMA_VERSION {
                assert!(matches!(
                    snap.ensure_writable(),
                    Err(ZevanError::ConfigNewerVersion(_))
                ));
            }
        }
    }

    #[test]
    fn resolve_preview_client_id_and_session_visibility_id_normalize_consistently() {
        let mut cfg = AppConfig::generate_default();
        cfg.entry_tokens.push(EntryToken {
            name: "MyClaudeToken".into(),
            token: "zv_ent_preview_claude_0001".into(),
            agent: None,
            client_kind: Some("claude-code".into()),
            color: None,
        });
        cfg.entry_tokens.push(EntryToken {
            name: "LegacyAgentToken".into(),
            token: "zv_ent_preview_agent_0002".into(),
            agent: Some("Cursor".into()),
            client_kind: None,
            color: None,
        });

        assert_eq!(cfg.resolve_preview_client_id(None), None);
        assert_eq!(cfg.resolve_preview_client_id(Some("")), None);
        assert_eq!(cfg.resolve_preview_client_id(Some("   ")), None);
        assert_eq!(cfg.resolve_preview_client_id(Some("all")), None);
        assert_eq!(cfg.resolve_preview_client_id(Some(" ALL ")), None);
        assert_eq!(
            cfg.resolve_preview_client_id(Some("MyClaudeToken"))
                .as_deref(),
            Some("claude-code")
        );
        assert_eq!(
            cfg.resolve_preview_client_id(Some("LegacyAgentToken"))
                .as_deref(),
            Some("cursor")
        );
        assert_eq!(
            cfg.resolve_preview_client_id(Some("Claude Code"))
                .as_deref(),
            Some("claude-code")
        );

        assert_eq!(
            cfg.resolve_session_visibility_id(None, None, "Claude Code", "unknown"),
            "claude-code"
        );
        assert_eq!(
            cfg.resolve_session_visibility_id(None, None, "   ", "codex"),
            "codex"
        );
    }

    #[test]
    fn skills_config_blocks_tilde_hijacks_and_dangerous_store_dirs() {
        let dir = tempfile::tempdir().unwrap();
        let data_paths = DataPaths::from_root(dir.path().join("data-root"));

        for bad in [
            "~",
            "~/",
            "~/C:/Windows",
            r"~/D:\evil",
            "~//etc",
            "~/../outside",
            "/",
            r"C:\",
            r"C:\Windows",
            "/etc",
            "/var",
            "/System",
        ] {
            let mut cfg = AppConfig::generate_default();
            cfg.skills.store_dir = Some(bad.into());
            assert!(
                cfg.validate().is_err(),
                "expected store_dir `{bad}` to be rejected"
            );
        }

        let hijacked = SkillsConfig {
            store_dir: Some("~/C:/Windows".into()),
            ..SkillsConfig::default()
        };
        assert_eq!(
            data_paths.effective_skills_dir(&hijacked),
            data_paths.skills_dir
        );
        let root_tilde = SkillsConfig {
            store_dir: Some("~".into()),
            ..SkillsConfig::default()
        };
        assert_eq!(
            data_paths.effective_skills_dir(&root_tilde),
            data_paths.skills_dir
        );

        let valid_tilde = SkillsConfig {
            store_dir: Some("~/my-zevan-skills".into()),
            ..SkillsConfig::default()
        };
        assert!(valid_tilde.validate(Some(&data_paths.root)).is_ok());
        assert!(
            data_paths
                .effective_skills_dir(&valid_tilde)
                .ends_with("my-zevan-skills")
        );

        let data_root_cfg = SkillsConfig {
            store_dir: Some(data_paths.root.to_string_lossy().into_owned()),
            ..SkillsConfig::default()
        };
        assert!(data_root_cfg.validate(Some(&data_paths.root)).is_err());
    }
}
