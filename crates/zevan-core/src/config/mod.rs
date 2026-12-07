//! 配置读写、哈希校验、备份、变量展开与脱敏

mod clients;
mod manifest;
mod snapshot;
mod upstream;

use std::{fs, path::PathBuf};

use indexmap::IndexMap;
use serde::{Deserialize, Serialize};

use self::clients::{collapse_client_alias_key, default_agents};
pub(crate) use self::{
    clients::{
        AgentMapping, PRESET_CLIENT_IDS, next_available_token_color, normalize_client_kind,
        normalize_token_color, normalize_visibility_agent_id, resolve_preset_client_id,
        stable_color_for_key,
    },
    manifest::{
        DEFAULT_IDLE_SLEEP_SEC, catalog_scope_key, dedup_trimmed_strings, normalize_optional_text,
    },
    snapshot::{
        VersionedDoc, canonical_service_id, matches_service_id, validate_project_id,
        validate_project_manifest, validate_slug, validate_tool_alias_suffix,
    },
    upstream::{
        ExpandContext, ExpandedUpstream, expand_template, expand_template_for_preview,
        validate_compose_identifier, validate_compose_path_token,
    },
};
pub use self::{
    clients::{EntryToken, OverrideScopeType, ToolOverrideRecord},
    manifest::{
        AgentVisibilityRules, DockerManagedMode, GlobalManifest, ManagedDockerConfig,
        ManagedRuntimeKind, ManagedUpstreamConfig, ProjectManifest, ShareScope, SleepPolicy,
        ToolFilterRules, TransportKind,
    },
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
    secret::SecretToken,
};

pub(crate) const CURRENT_CONFIG_SCHEMA_VERSION: u32 = 1;
pub(crate) const CURRENT_GLOBAL_SCHEMA_VERSION: u32 = 1;
pub(crate) const CURRENT_PROJECT_SCHEMA_VERSION: u32 = 1;

pub(crate) type SchemaMigrationFn = fn(&mut serde_json::Value);
pub(crate) const CONFIG_MIGRATIONS: &[SchemaMigrationFn] = &[];
pub(crate) const GLOBAL_MIGRATIONS: &[SchemaMigrationFn] = &[];
pub(crate) const PROJECT_MIGRATIONS: &[SchemaMigrationFn] = &[];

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

/// 数据目录布局，默认 `~/.zevan`，可通过 `ZEVAN_HOME` 覆盖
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
            let home = dirs::home_dir()
                .ok_or_else(|| ZevanError::Internal("无法定位当前用户主目录".into()))?;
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
        Self {
            config_file: root.join("config.json"),
            global_file: root.join("global.json"),
            db_file: root.join("zevan.db"),
            root,
            projects_dir,
            backups_dir,
            logs_dir,
            upstream_logs_dir,
            services_dir,
        }
    }

    pub fn ensure_dirs(&self) -> ZevanResult<()> {
        fs::create_dir_all(&self.root)?;
        fs::create_dir_all(&self.projects_dir)?;
        fs::create_dir_all(&self.backups_dir)?;
        fs::create_dir_all(&self.logs_dir)?;
        fs::create_dir_all(&self.upstream_logs_dir)?;
        fs::create_dir_all(&self.services_dir)?;
        Ok(())
    }

    pub fn project_file(&self, project_id: &str) -> PathBuf {
        self.projects_dir.join(format!("{project_id}.json"))
    }

    pub fn upstream_log_file(&self, scope: &str, upstream: &str) -> PathBuf {
        self.upstream_logs_dir
            .join(format!("{scope}__{upstream}.log"))
    }

    /// 返回指定服务的隔离持久化目录
    pub fn service_data_dir(&self, scope: &str, upstream: &str) -> PathBuf {
        self.services_dir.join(scope).join(upstream)
    }
}

/// `config.json` 网关自身配置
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
    /// 关闭窗口时最小化到托盘开关
    pub close_to_tray: bool,
    // 启动时自动检查更新开关
    pub auto_check_updates: bool,
    /// 在线会话工具列表冻结开关
    #[serde(default)]
    pub freeze_session_tools: bool,
    /// 工具覆写配置
    #[serde(
        default,
        deserialize_with = "clients::deserialize_tool_overrides_ignoring_legacy_profiles",
        skip_serializing_if = "Vec::is_empty"
    )]
    pub tool_overrides: Vec<ToolOverrideRecord>,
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

fn default_call_idle_timeout_sec() -> u64 {
    DEFAULT_CALL_IDLE_TIMEOUT_SEC
}

/// 过滤空白以及默认和未知占位标识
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
            tool_overrides: Vec::new(),
        }
    }

    pub fn validate(&self) -> ZevanResult<()> {
        let addr: std::net::SocketAddr = self.listen.parse().map_err(|e| {
            ZevanError::Validation(format!("监听地址格式非法 `{}`: {e}", self.listen))
        })?;
        if addr.ip() != std::net::IpAddr::V4(std::net::Ipv4Addr::LOCALHOST) {
            return Err(ZevanError::Validation(
                "安全限制：网关监听地址必须为本机 IPv4 回环地址 127.0.0.1".into(),
            ));
        }
        let trimmed_admin = self.admin_token.trim();
        if trimmed_admin.len() < 8 {
            return Err(ZevanError::Validation("管理令牌长度至少为 8 个字符".into()));
        }
        let mut seen_token_names = std::collections::HashSet::new();
        let mut seen_token_values = std::collections::HashSet::new();
        for entry in &self.entry_tokens {
            let trimmed_name = entry.name.trim();
            let trimmed_token = entry.token.trim();
            if trimmed_name.is_empty() || trimmed_token.len() < 8 {
                return Err(ZevanError::Validation(
                    "入口令牌名称不能为空，且令牌长度至少为 8 个字符".into(),
                ));
            }
            if !seen_token_names.insert(trimmed_name.to_ascii_lowercase()) {
                return Err(ZevanError::Validation(format!(
                    "入口令牌名称重复 `{trimmed_name}`"
                )));
            }
            if trimmed_token == trimmed_admin {
                return Err(ZevanError::Validation(
                    "安全限制：入口令牌不能与管理令牌相同".into(),
                ));
            }
            if !seen_token_values.insert(trimmed_token) {
                return Err(ZevanError::Validation(format!(
                    "安全限制：入口令牌 `{trimmed_name}` 的令牌值与其他入口令牌重复"
                )));
            }
            if let Some(ref raw_kind) = entry.client_kind
                && !raw_kind.trim().is_empty()
                && normalize_client_kind(raw_kind).is_none()
            {
                return Err(ZevanError::Validation(format!(
                    "入口令牌 `{trimmed_name}` 的预设客户端标识 `{raw_kind}` 非法"
                )));
            }
            if let Some(ref raw_color) = entry.color
                && normalize_token_color(raw_color).is_none()
            {
                return Err(ZevanError::Validation(format!(
                    "入口令牌 `{trimmed_name}` 的色标 `{raw_color}` 非法，仅支持 #RRGGBB"
                )));
            }
        }
        if !(16..=64).contains(&self.tool_name_budget) {
            return Err(ZevanError::Validation(
                "toolNameBudget 必须在 16 到 64 之间".into(),
            ));
        }
        if !(1..=1440).contains(&self.idle_stop_minutes) {
            return Err(ZevanError::Validation(
                "idleStopMinutes 必须在 1 到 1440 之间".into(),
            ));
        }
        if !(1..=1440).contains(&self.session_idle_minutes) {
            return Err(ZevanError::Validation(
                "sessionIdleMinutes 必须在 1 到 1440 之间".into(),
            ));
        }
        if !(1..=3650).contains(&self.call_log_retention_days) {
            return Err(ZevanError::Validation(
                "callLogRetentionDays 必须在 1 到 3650 之间".into(),
            ));
        }
        if !(MIN_CALL_IDLE_TIMEOUT_SEC..=MAX_CALL_IDLE_TIMEOUT_SEC)
            .contains(&self.call_idle_timeout_sec)
        {
            return Err(ZevanError::Validation(format!(
                "callIdleTimeoutSec 必须在 {MIN_CALL_IDLE_TIMEOUT_SEC} 到 {MAX_CALL_IDLE_TIMEOUT_SEC} 之间"
            )));
        }

        for ov in &self.tool_overrides {
            if ov.service_id.trim().is_empty() || ov.original_tool_name.trim().is_empty() {
                return Err(ZevanError::Validation(
                    "工具覆写的 serviceId 与 originalToolName 不能为空".into(),
                ));
            }
            match ov.scope_type {
                OverrideScopeType::Default => {
                    if ov.scope_id.as_deref().is_some_and(|s| !s.trim().is_empty()) {
                        return Err(ZevanError::Validation(
                            "default 作用域工具覆写不能指定 scopeId".into(),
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
                            "client 作用域工具覆写必须指定 scopeId".into(),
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
        Ok(())
    }

    /// 解析客户端名称对应的规范代理标识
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

    /// 归一化客户端可见性标识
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

    /// 按优先级计算客户端可见性规范身份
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

    /// 汇总全部已知预设与已登记客户端标识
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

    /// 校验最小化到托盘默认值与往返读写
    #[test]
    fn close_to_tray_defaults_true_and_roundtrips() {
        let mut custom_cfg = AppConfig::generate_default();
        assert!(custom_cfg.close_to_tray);

        // 验证 `false` 与 `true` 持久化重读一致性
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

    /// 校验仅允许 127.0.0.1、数值配置上下限、唯一令牌值与 EntryToken 色标反序列化归一化
    #[test]
    fn app_config_validate_enforces_ipv4_loopback_limits_unique_tokens_and_color_norm() {
        let mut cfg = AppConfig::generate_default();
        cfg.listen = "[::1]:18765".into();
        assert!(cfg.validate().is_err(), "IPv6 loopback must be rejected");
        cfg.listen = "0.0.0.0:18765".into();
        assert!(cfg.validate().is_err());
        cfg.listen = "127.0.0.1:18765".into();
        assert!(cfg.validate().is_ok());

        // 校验数值上下限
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

        // 校验令牌值唯一性与管理令牌隔离（含空白裁剪）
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

        // 校验 EntryToken.color 反序列化归一化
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
}
