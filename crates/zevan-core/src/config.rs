//! 配置读写、哈希校验、备份、变量展开与脱敏

use std::{
    collections::BTreeMap,
    fs,
    path::{Path, PathBuf},
};

use chrono::Utc;
use indexmap::IndexMap;
use rand::Rng;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::{
    error::{ZevanError, ZevanResult},
    redact::{redact_args_with, redact_secret_map, redact_url_with},
};

const MAX_BACKUPS_PER_FILE: usize = 20;
pub const REDACTED_MASK: &str = "••••••••";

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
        Self {
            config_file: root.join("config.json"),
            global_file: root.join("global.json"),
            db_file: root.join("zevan.db"),
            root,
            projects_dir,
            backups_dir,
            logs_dir,
            upstream_logs_dir,
        }
    }

    pub fn ensure_dirs(&self) -> ZevanResult<()> {
        fs::create_dir_all(&self.root)?;
        fs::create_dir_all(&self.projects_dir)?;
        fs::create_dir_all(&self.backups_dir)?;
        fs::create_dir_all(&self.logs_dir)?;
        fs::create_dir_all(&self.upstream_logs_dir)?;
        Ok(())
    }

    pub fn project_file(&self, project_id: &str) -> PathBuf {
        self.projects_dir.join(format!("{project_id}.json"))
    }

    pub fn upstream_log_file(&self, upstream: &str) -> PathBuf {
        self.upstream_logs_dir.join(format!("{upstream}.log"))
    }
}

/// `config.json` 网关自身配置
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AppConfig {
    #[serde(default = "default_listen")]
    pub listen: String,
    pub admin_token: String,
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
    pub record_call_payloads: bool,
    /// 关闭窗口时最小化到托盘开关
    pub close_to_tray: bool,
    // 启动时自动检查更新开关
    pub auto_check_updates: bool,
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

/// 内置预设客户端标识清单
pub const PRESET_CLIENT_IDS: &[&str] = &[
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

/// 折叠客户端别名为连字符小写键
fn collapse_client_alias_key(raw: &str) -> String {
    raw.trim()
        .split(|c: char| c.is_whitespace() || c == '_' || c == '-')
        .filter(|seg| !seg.is_empty())
        .map(str::to_lowercase)
        .collect::<Vec<_>>()
        .join("-")
}

/// 匹配内置预设客户端规范标识
pub fn resolve_preset_client_id(raw: &str) -> Option<&'static str> {
    let trimmed = raw.trim().to_lowercase();
    if trimmed.is_empty() {
        return None;
    }
    let slug = collapse_client_alias_key(&trimmed);
    for (id, aliases) in PRESET_CLIENT_ALIASES {
        if aliases
            .iter()
            .any(|a| *a == trimmed || collapse_client_alias_key(a) == slug)
        {
            return Some(*id);
        }
    }
    None
}

/// 归一化客户端可见性标识
pub fn normalize_visibility_agent_id(raw: &str) -> String {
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

fn default_agents() -> IndexMap<String, AgentMapping> {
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

/// 默认入口令牌色标
pub const DEFAULT_TOKEN_COLOR: &str = "#2ead94";

/// 十二色标准路由主色表
pub const TOKEN_PALETTE_COLORS: &[&str] = &[
    "#2ead94", "#3226b5", "#d36e09", "#c01b6e", "#16a8c5", "#792ab2", "#2caf42", "#105ecb",
    "#d6ac05", "#8ab526", "#9f653c", "#52525b",
];

/// 校验并归一化十六进制色标
pub fn normalize_token_color(raw: &str) -> Option<String> {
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

/// 按序号生成默认十六进制色标
pub fn default_color_for_token(index: usize) -> String {
    TOKEN_PALETTE_COLORS[index % TOKEN_PALETTE_COLORS.len()].to_string()
}

/// 按哈希为客户端生成稳定色标
pub fn stable_color_for_key(key: &str) -> String {
    let mut hash: u32 = 2_166_136_261;
    for b in key.trim().to_ascii_lowercase().as_bytes() {
        hash ^= *b as u32;
        hash = hash.wrapping_mul(16_777_619);
    }
    TOKEN_PALETTE_COLORS[(hash as usize) % TOKEN_PALETTE_COLORS.len()].to_string()
}

/// 为新建令牌分配未占用十六进制色标
pub fn next_available_token_color(existing: &[EntryToken]) -> String {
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

/// 生成 `···xxxx` 格式的令牌脱敏尾号
pub fn token_suffix(token: &str) -> String {
    let chars: Vec<char> = token.chars().collect();
    let tail: String = if chars.len() >= 4 {
        chars[chars.len() - 4..].iter().collect()
    } else {
        chars.into_iter().collect()
    };
    format!("···{tail}")
}

/// 校验并归一化预设客户端标识
/// 仅限 `1..=32` 位小写字母、数字和连字符
pub fn normalize_client_kind(raw: &str) -> Option<String> {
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
#[serde(rename_all = "camelCase")]
pub struct EntryToken {
    pub name: String,
    pub token: String,
    /// 专用于特定 agent 时的显式绑定标识
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent: Option<String>,
    /// 显式选择的预设客户端类型标识
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub client_kind: Option<String>,
    /// 接入令牌十六进制色标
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
#[serde(rename_all = "camelCase")]
pub struct AgentMapping {
    #[serde(default)]
    pub client_names: Vec<String>,
}

impl AppConfig {
    pub fn generate_default() -> Self {
        Self {
            listen: default_listen(),
            admin_token: generate_random_token("zv_adm_"),
            entry_tokens: Vec::new(),
            agents: default_agents(),
            tool_name_budget: default_tool_name_budget(),
            idle_stop_minutes: default_idle_stop_minutes(),
            session_idle_minutes: default_session_idle_minutes(),
            call_log_retention_days: default_retention_days(),
            record_call_payloads: true,
            close_to_tray: true,
            auto_check_updates: true,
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
        if let Some(ck) = eff_kind
            && !ck.eq_ignore_ascii_case("default")
            && !ck.eq_ignore_ascii_case("unknown")
        {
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
        if let Some(ba) = eff_agent
            && !ba.eq_ignore_ascii_case("default")
            && !ba.eq_ignore_ascii_case("unknown")
        {
            return self.resolve_visibility_agent(ba);
        }

        if let Some(tn) = token_name.map(str::trim).filter(|s| {
            !s.is_empty()
                && !s.eq_ignore_ascii_case("default")
                && !s.eq_ignore_ascii_case("unknown")
        }) {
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

/// `global.json` 全局上游清单
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GlobalManifest {
    #[serde(default)]
    pub upstreams: IndexMap<String, UpstreamDef>,
}

/// 规范化可选说明文本，去空白且空串归 `None`
pub fn normalize_optional_text(raw: Option<&str>) -> Option<String> {
    raw.map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from)
}

fn deserialize_optional_trimmed<'de, D>(deserializer: D) -> Result<Option<String>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    let opt = Option::<String>::deserialize(deserializer)?;
    Ok(normalize_optional_text(opt.as_deref()))
}

/// 规范化可选色标，空白归 `None`，合法值转小写
/// 非法值保留原文本交由校验阶段报错
fn deserialize_optional_color<'de, D>(deserializer: D) -> Result<Option<String>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    let opt = Option::<String>::deserialize(deserializer)?;
    Ok(normalize_optional_text(opt.as_deref())
        .map(|trimmed| normalize_token_color(&trimmed).unwrap_or(trimmed)))
}

/// `projects/<id>.json` 项目级上游清单
///
/// 项目入口仅暴露本项目专属上游，不继承全局
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectManifest {
    #[serde(default)]
    pub name: String,
    pub root: String,
    /// 项目业务与工具用途说明
    #[serde(
        default,
        deserialize_with = "deserialize_optional_trimmed",
        skip_serializing_if = "Option::is_none"
    )]
    pub description: Option<String>,
    /// 纯界面展示备注，严禁进入 MCP 协议面
    #[serde(
        default,
        deserialize_with = "deserialize_optional_trimmed",
        skip_serializing_if = "Option::is_none"
    )]
    pub note: Option<String>,
    /// 纯界面展示十六进制色标
    /// 严禁进入 MCP 协议面
    #[serde(
        default,
        deserialize_with = "deserialize_optional_color",
        skip_serializing_if = "Option::is_none"
    )]
    pub color: Option<String>,
    /// 项目级单工具禁用列表，支持 `<upstream>::<tool>` 或暴露名
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub disabled_tools: Vec<String>,
    #[serde(default)]
    pub upstreams: IndexMap<String, UpstreamDef>,
}

impl ProjectManifest {
    /// 获取项目展示名称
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
#[serde(rename_all = "lowercase")]
pub enum TransportKind {
    #[default]
    Stdio,
    Http,
    Sse,
}

impl TransportKind {
    /// 判断是否为远程传输协议
    pub(crate) fn is_remote(self) -> bool {
        matches!(self, Self::Http | Self::Sse)
    }
}

/// 转换作用域为目录表键
pub(crate) fn catalog_scope_key(scope: &str) -> &str {
    if scope == "global" { "" } else { scope }
}

/// 清洗并去重字符串列表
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
#[serde(rename_all = "lowercase")]
pub enum ShareScope {
    Global,
    Project,
    Session,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolFilterRules {
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub allow: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub deny: Vec<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentVisibilityRules {
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub only: Vec<String>,
}

/// 归一化单条可见性规则项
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
    /// 裁剪归一化并去重可见性白名单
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

/// 单个上游定义
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpstreamDef {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    /// 上游服务用途说明，索引中优先覆盖目录摘要
    #[serde(
        default,
        deserialize_with = "deserialize_optional_trimmed",
        skip_serializing_if = "Option::is_none"
    )]
    pub description: Option<String>,
    /// 纯界面展示图标标识，不计入目录与运行期指纹
    #[serde(
        default,
        deserialize_with = "deserialize_optional_trimmed",
        skip_serializing_if = "Option::is_none"
    )]
    pub icon: Option<String>,
    pub transport: TransportKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub command: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub args: Vec<String>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub env: BTreeMap<String, String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cwd: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub headers: BTreeMap<String, String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub share: Option<ShareScope>,
    #[serde(default, skip_serializing_if = "is_empty_tool_rules")]
    pub tools: ToolFilterRules,
    #[serde(default, skip_serializing_if = "is_empty_agent_rules")]
    pub agents: AgentVisibilityRules,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub startup_timeout_sec: Option<u64>,
    #[serde(default = "default_enabled")]
    pub enabled: bool,
}

fn default_enabled() -> bool {
    true
}

impl Default for UpstreamDef {
    fn default() -> Self {
        Self {
            title: None,
            description: None,
            icon: None,
            transport: TransportKind::default(),
            command: None,
            args: Vec::new(),
            env: BTreeMap::new(),
            cwd: None,
            url: None,
            headers: BTreeMap::new(),
            share: None,
            tools: ToolFilterRules::default(),
            agents: AgentVisibilityRules::default(),
            startup_timeout_sec: None,
            enabled: default_enabled(),
        }
    }
}

#[cfg(test)]
impl UpstreamDef {
    /// 构造测试用远程上游
    pub(crate) fn test_http(url: &str) -> Self {
        Self {
            transport: TransportKind::Http,
            url: Some(url.into()),
            share: Some(ShareScope::Global),
            ..Self::default()
        }
    }
}

fn is_empty_tool_rules(r: &ToolFilterRules) -> bool {
    r.allow.is_empty() && r.deny.is_empty()
}

fn is_empty_agent_rules(r: &AgentVisibilityRules) -> bool {
    r.only.is_empty()
}

pub const DEFAULT_STARTUP_TIMEOUT_SEC: u64 = 3000;
const MAX_STARTUP_TIMEOUT_SEC: u64 = 86_400;

impl UpstreamDef {
    /// 解析默认复用范围，stdio 默认 `session`，HTTP/SSE 默认 `global`
    pub fn effective_share(&self) -> ShareScope {
        self.share.unwrap_or(match self.transport {
            TransportKind::Stdio => ShareScope::Session,
            TransportKind::Http | TransportKind::Sse => ShareScope::Global,
        })
    }

    pub fn effective_startup_timeout_sec(&self) -> u64 {
        self.startup_timeout_sec
            .unwrap_or(DEFAULT_STARTUP_TIMEOUT_SEC)
            .clamp(1, MAX_STARTUP_TIMEOUT_SEC)
    }

    /// 计算上游连接特征指纹
    /// 仅改过滤或可见性字段不使目录失效
    pub fn catalog_fingerprint(&self, project_root: Option<&str>) -> String {
        let payload = serde_json::json!({
            "transport": self.transport,
            "command": self.command,
            "args": self.args,
            "env": self.env,
            "cwd": self.cwd,
            "url": self.url,
            "headers": self.headers,
            "projectRoot": project_root.unwrap_or(""),
        });
        let bytes = serde_json::to_vec(&payload).unwrap_or_default();
        sha256_hex(&bytes)[..16].to_string()
    }

    /// 计算上游完整定义指纹
    pub fn runtime_fingerprint(&self) -> String {
        let payload = serde_json::json!({
            "transport": self.transport,
            "command": self.command,
            "args": self.args,
            "env": self.env,
            "cwd": self.cwd,
            "url": self.url,
            "headers": self.headers,
            "share": self.effective_share(),
            "startupTimeoutSec": self.effective_startup_timeout_sec(),
            "enabled": self.enabled,
        });
        let bytes = serde_json::to_vec(&payload).unwrap_or_default();
        sha256_hex(&bytes)[..16].to_string()
    }

    /// 生成管理页列表展示用的打码副本
    pub fn redacted_clone(&self) -> Self {
        let mut copy = self.clone();
        copy.env = redact_secret_map(&self.env, REDACTED_MASK, true);
        copy.headers = redact_secret_map(&self.headers, REDACTED_MASK, true);
        copy.args = redact_args_with(&self.args, REDACTED_MASK, true);
        if let Some(ref raw_url) = copy.url {
            copy.url = Some(redact_url_with(raw_url, REDACTED_MASK, false, true));
        }
        copy
    }

    /// 归一化上游客户端可见性规则
    pub fn normalize_visibility_rules(&mut self, cfg: &AppConfig) {
        self.agents.normalize(Some(cfg));
    }

    pub fn validate(&self, name: &str, is_global_manifest: bool) -> ZevanResult<()> {
        validate_slug(name, 16, "上游名称")?;
        if let Some(ref raw_icon) = self.icon {
            let trimmed = raw_icon.trim();
            if !trimmed.is_empty() {
                validate_slug(trimmed, 32, &format!("上游 `{name}` 的图标标识"))?;
            }
        }

        match self.transport {
            TransportKind::Stdio => {
                let cmd = self.command.as_deref().unwrap_or("").trim();
                if cmd.is_empty() {
                    return Err(ZevanError::Validation(format!(
                        "上游 `{name}` 为 stdio 类型，必须填写 command"
                    )));
                }
            }
            TransportKind::Http | TransportKind::Sse => {
                let raw_url = self.url.as_deref().unwrap_or("").trim();
                if raw_url.is_empty() {
                    return Err(ZevanError::Validation(format!(
                        "上游 `{name}` 必须填写 url"
                    )));
                }
                if !raw_url.starts_with("http://")
                    && !raw_url.starts_with("https://")
                    && !raw_url.starts_with("${")
                {
                    return Err(ZevanError::Validation(format!(
                        "上游 `{name}` 的 url 必须以 http:// 或 https:// 开头"
                    )));
                }
            }
        }

        // 校验上下文变量与复用范围约束
        let share = self.effective_share();
        let all_texts = self.collect_template_strings();
        let uses_project_var = all_texts
            .iter()
            .any(|s| s.contains("${project}") || s.contains("${projectRoot}"));
        let uses_agent_var = all_texts.iter().any(|s| s.contains("${agent}"));

        if uses_project_var && share == ShareScope::Global {
            return Err(ZevanError::Validation(format!(
                "上游 `{name}` 使用了 ${{project}} 或 ${{projectRoot}} 变量，share 不能设为 global"
            )));
        }
        if uses_project_var
            && is_global_manifest
            && share != ShareScope::Project
            && share != ShareScope::Session
        {
            return Err(ZevanError::Validation(format!(
                "全局上游 `{name}` 使用项目变量时，share 必须为 project 或 session"
            )));
        }
        if uses_agent_var && share != ShareScope::Session {
            return Err(ZevanError::Validation(format!(
                "上游 `{name}` 使用了 ${{agent}} 变量，share 只能设为 session"
            )));
        }

        Ok(())
    }

    fn collect_template_strings(&self) -> Vec<&str> {
        let mut out = Vec::new();
        if let Some(ref c) = self.command {
            out.push(c.as_str());
        }
        for a in &self.args {
            out.push(a.as_str());
        }
        for v in self.env.values() {
            out.push(v.as_str());
        }
        if let Some(ref cwd) = self.cwd {
            out.push(cwd.as_str());
        }
        if let Some(ref u) = self.url {
            out.push(u.as_str());
        }
        for v in self.headers.values() {
            out.push(v.as_str());
        }
        out
    }
}

/// 展开运行期上下文变量
#[derive(Debug, Clone, Default)]
pub struct ExpandContext<'a> {
    pub project: Option<&'a str>,
    pub project_root: Option<&'a str>,
    pub agent: Option<&'a str>,
}

#[derive(Debug, Clone)]
pub struct ExpandedUpstream {
    pub transport: TransportKind,
    pub command: String,
    pub args: Vec<String>,
    pub env: BTreeMap<String, String>,
    pub cwd: PathBuf,
    pub url: String,
    pub headers: BTreeMap<String, String>,
    pub startup_timeout_sec: u64,
}

impl UpstreamDef {
    pub fn expand(&self, ctx: &ExpandContext<'_>) -> ZevanResult<ExpandedUpstream> {
        let command = expand_template(self.command.as_deref().unwrap_or(""), ctx);
        let args = self
            .args
            .iter()
            .map(|a| expand_template(a, ctx))
            .collect::<Vec<_>>();
        let env = self
            .env
            .iter()
            .map(|(k, v)| (k.clone(), expand_template(v, ctx)))
            .collect::<BTreeMap<_, _>>();
        let url = expand_template(self.url.as_deref().unwrap_or(""), ctx);
        let headers = self
            .headers
            .iter()
            .map(|(k, v)| (k.clone(), expand_template(v, ctx)))
            .collect::<BTreeMap<_, _>>();

        let cwd = if let Some(ref raw_cwd) = self.cwd
            && !raw_cwd.trim().is_empty()
        {
            PathBuf::from(expand_template(raw_cwd, ctx))
        } else if let Some(proj_root) = ctx.project_root
            && !proj_root.trim().is_empty()
        {
            PathBuf::from(proj_root)
        } else {
            dirs::home_dir().unwrap_or_else(|| PathBuf::from("."))
        };

        Ok(ExpandedUpstream {
            transport: self.transport,
            command,
            args,
            env,
            cwd,
            url,
            headers,
            startup_timeout_sec: self.effective_startup_timeout_sec(),
        })
    }
}

pub fn expand_template(input: &str, ctx: &ExpandContext<'_>) -> String {
    let mut out = String::with_capacity(input.len());
    let mut rest = input;
    while let Some(start) = rest.find("${") {
        out.push_str(&rest[..start]);
        let after_open = &rest[start + 2..];
        let Some(end) = after_open.find('}') else {
            out.push_str(&rest[start..]);
            return out;
        };
        let token = &after_open[..end];
        let replacement = match token {
            "project" => ctx.project.unwrap_or("").to_string(),
            "projectRoot" => ctx.project_root.unwrap_or("").to_string(),
            "agent" => ctx.agent.unwrap_or("unknown").to_string(),
            _ if token.starts_with("env:") => {
                let env_key = &token[4..];
                std::env::var(env_key).unwrap_or_default()
            }
            _ => {
                if let Some((var_name, default_val)) = token.split_once(":-") {
                    match std::env::var(var_name) {
                        Ok(val) if !val.is_empty() => val,
                        _ => default_val.to_string(),
                    }
                } else if let Ok(val) = std::env::var(token) {
                    val
                } else {
                    format!("${{{token}}}")
                }
            }
        };
        out.push_str(&replacement);
        rest = &after_open[end + 1..];
    }
    out.push_str(rest);
    out
}

/// 带修订号的内存配置快照
#[derive(Debug, Clone)]
pub struct VersionedDoc<T> {
    pub data: T,
    pub revision: String,
}

#[derive(Debug, Clone)]
pub struct ConfigSnapshot {
    pub config: VersionedDoc<AppConfig>,
    pub global: VersionedDoc<GlobalManifest>,
    pub projects: IndexMap<String, VersionedDoc<ProjectManifest>>,
    /// 最近一次文件热加载的语法或校验错误列表
    pub reload_errors: Vec<String>,
}

impl ConfigSnapshot {
    pub fn load_or_init(paths: &DataPaths) -> ZevanResult<Self> {
        paths.ensure_dirs()?;

        if !paths.config_file.exists() {
            let default_cfg = AppConfig::generate_default();
            let text = serde_json::to_string_pretty(&default_cfg)?;
            atomic_write(&paths.config_file, text.as_bytes())?;
        }

        if !paths.global_file.exists() {
            let default_global = GlobalManifest::default();
            let text = serde_json::to_string_pretty(&default_global)?;
            atomic_write(&paths.global_file, text.as_bytes())?;
        }

        Self::load_strict(paths)
    }

    pub fn load_strict(paths: &DataPaths) -> ZevanResult<Self> {
        let (cfg, cfg_rev) = read_versioned_json::<AppConfig>(&paths.config_file)?;
        cfg.validate()?;

        let (global, global_rev) = read_versioned_json::<GlobalManifest>(&paths.global_file)?;
        for (name, def) in &global.upstreams {
            def.validate(name, true)?;
        }

        let mut projects = IndexMap::new();
        let mut entries: Vec<_> = fs::read_dir(&paths.projects_dir)?
            .filter_map(Result::ok)
            .collect();
        entries.sort_by_key(|e| e.file_name());

        for entry in entries {
            let path = entry.path();
            if path.extension().and_then(|s| s.to_str()) != Some("json") {
                continue;
            }
            let Some(stem) = path.file_stem().and_then(|s| s.to_str()) else {
                continue;
            };
            validate_project_id(stem)?;
            let (manifest, rev) = read_versioned_json::<ProjectManifest>(&path)?;
            validate_project_manifest(stem, &manifest)?;
            projects.insert(
                stem.to_string(),
                VersionedDoc {
                    data: manifest,
                    revision: rev,
                },
            );
        }

        Ok(Self {
            config: VersionedDoc {
                data: cfg,
                revision: cfg_rev,
            },
            global: VersionedDoc {
                data: global,
                revision: global_rev,
            },
            projects,
            reload_errors: Vec::new(),
        })
    }

    /// 按作用域查找上游定义与根目录
    pub(crate) fn find_upstream(
        &self,
        scope: &str,
        name: &str,
    ) -> Option<(&UpstreamDef, Option<&str>)> {
        if scope == "global" {
            self.global.data.upstreams.get(name).map(|def| (def, None))
        } else {
            self.projects.get(scope).and_then(|pdoc| {
                pdoc.data
                    .upstreams
                    .get(name)
                    .map(|def| (def, Some(pdoc.data.root.as_str())))
            })
        }
    }

    /// 按大小写不敏感查找项目
    pub(crate) fn find_project_case_insensitive(
        &self,
        raw_id: &str,
    ) -> Option<(&str, &VersionedDoc<ProjectManifest>)> {
        let trimmed = raw_id.trim();
        if trimmed.is_empty() {
            return None;
        }
        if let Some((k, doc)) = self.projects.get_key_value(trimmed) {
            return Some((k.as_str(), doc));
        }
        self.projects
            .iter()
            .find(|(k, _)| k.eq_ignore_ascii_case(trimmed))
            .map(|(k, doc)| (k.as_str(), doc))
    }
}

pub fn validate_project_manifest(project_id: &str, manifest: &ProjectManifest) -> ZevanResult<()> {
    validate_project_id(project_id)?;
    if manifest.root.trim().is_empty() {
        return Err(ZevanError::Validation(format!(
            "项目 `{project_id}` 的根目录 root 不能为空"
        )));
    }
    if let Some(ref raw_color) = manifest.color
        && normalize_token_color(raw_color).is_none()
    {
        return Err(ZevanError::Validation(format!(
            "项目 `{project_id}` 的色标 `{raw_color}` 非法，仅支持 #RRGGBB"
        )));
    }
    for (name, def) in &manifest.upstreams {
        def.validate(name, false)?;
    }
    Ok(())
}

/// 校验项目 ID，限 `1..=64` 位字母数字 `-` `_`
/// 禁用保留名 `global` 与 `__global__`
pub fn validate_project_id(value: &str) -> ZevanResult<()> {
    if value.is_empty() || value.len() > 64 {
        return Err(ZevanError::Validation(
            "项目 ID 长度必须在 1 到 64 个字符之间".into(),
        ));
    }
    if !value
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
    {
        return Err(ZevanError::Validation(
            "项目 ID 仅支持英文字母（不限大小写）、数字、- 和 _，不可包含中文或特殊字符".into(),
        ));
    }
    if value.eq_ignore_ascii_case("global") {
        return Err(ZevanError::Validation(
            "项目 ID 不能使用保留名称 `global`".into(),
        ));
    }
    if value.eq_ignore_ascii_case("__global__") {
        return Err(ZevanError::Validation(
            "项目 ID 不能使用保留名称 `__global__`".into(),
        ));
    }
    Ok(())
}

/// 校验 `[a-z0-9-]` 标识符与长度上限
pub fn validate_slug(value: &str, max_len: usize, label: &str) -> ZevanResult<()> {
    if value.is_empty() || value.len() > max_len {
        return Err(ZevanError::Validation(format!(
            "{label} `{value}` 长度必须在 1..={max_len} 之间"
        )));
    }
    if value.starts_with('-') || value.ends_with('-') {
        return Err(ZevanError::Validation(format!(
            "{label} `{value}` 不能以连字符开头或结尾"
        )));
    }
    if !value
        .chars()
        .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-')
    {
        return Err(ZevanError::Validation(format!(
            "{label} `{value}` 只能包含小写字母、数字和连字符"
        )));
    }
    Ok(())
}

/// 校验修订号、保留 20 份备份并原子写回配置
pub fn save_versioned_json<T: Serialize>(
    target: &Path,
    backups_dir: &Path,
    backup_prefix: &str,
    expected_revision: Option<&str>,
    value: &T,
) -> ZevanResult<String> {
    if target.exists() {
        let current_bytes = fs::read(target)?;
        let current_rev = sha256_hex(&current_bytes);
        if let Some(expected) = expected_revision
            && expected != current_rev
        {
            return Err(ZevanError::RevisionConflict);
        }
        create_backup(backups_dir, backup_prefix, &current_bytes)?;
    } else if expected_revision.is_some() {
        return Err(ZevanError::RevisionConflict);
    }

    let mut serialized = serde_json::to_vec_pretty(value)?;
    serialized.push(b'\n');
    atomic_write(target, &serialized)?;
    Ok(sha256_hex(&serialized))
}

/// 重命名并保存项目配置文件
pub fn rename_and_save_project_json<T: Serialize>(
    old_target: &Path,
    new_target: &Path,
    backups_dir: &Path,
    old_project_id: &str,
    new_project_id: &str,
    expected_revision: Option<&str>,
    value: &T,
) -> ZevanResult<String> {
    if !old_target.exists() {
        return Err(ZevanError::NotFound(format!(
            "项目 `{old_project_id}` 不存在"
        )));
    }
    let current_bytes = fs::read(old_target)?;
    let current_rev = sha256_hex(&current_bytes);
    if let Some(expected) = expected_revision
        && expected != current_rev
    {
        return Err(ZevanError::RevisionConflict);
    }

    let case_only_rename =
        old_project_id != new_project_id && old_project_id.eq_ignore_ascii_case(new_project_id);
    if !case_only_rename && new_target.exists() {
        return Err(ZevanError::Conflict(format!(
            "项目 ID `{new_project_id}` 已存在"
        )));
    }

    create_backup(
        backups_dir,
        &format!("projects_{old_project_id}"),
        &current_bytes,
    )?;

    let mut serialized = serde_json::to_vec_pretty(value)?;
    serialized.push(b'\n');
    let new_rev = sha256_hex(&serialized);

    if let Some(parent) = new_target.parent() {
        fs::create_dir_all(parent)?;
    }

    // 临时文件名含 `.tmp.`，配置监听器据此忽略
    let new_tmp = new_target.with_file_name(format!(
        ".{new_project_id}.rename.tmp.{}",
        uuid::Uuid::new_v4()
    ));
    fs::write(&new_tmp, &serialized)?;

    if case_only_rename {
        let old_staging = old_target.with_file_name(format!(
            ".{old_project_id}.old.tmp.{}",
            uuid::Uuid::new_v4()
        ));
        if let Err(err) = fs::rename(old_target, &old_staging) {
            let _ = fs::remove_file(&new_tmp);
            return Err(err.into());
        }
        if let Err(err) = fs::rename(&new_tmp, new_target) {
            let _ = fs::rename(&old_staging, old_target);
            let _ = fs::remove_file(&new_tmp);
            return Err(err.into());
        }
        let _ = fs::remove_file(&old_staging);
    } else {
        if let Err(err) = fs::rename(&new_tmp, new_target) {
            let _ = fs::remove_file(&new_tmp);
            return Err(err.into());
        }
        if let Err(err) = fs::remove_file(old_target) {
            let _ = fs::remove_file(new_target);
            return Err(err.into());
        }
    }

    Ok(new_rev)
}

pub fn delete_project_file(
    target: &Path,
    backups_dir: &Path,
    project_id: &str,
    expected_revision: Option<&str>,
) -> ZevanResult<()> {
    if !target.exists() {
        return Err(ZevanError::NotFound(format!("项目 `{project_id}` 不存在")));
    }
    let current_bytes = fs::read(target)?;
    let current_rev = sha256_hex(&current_bytes);
    if let Some(expected) = expected_revision
        && expected != current_rev
    {
        return Err(ZevanError::RevisionConflict);
    }
    create_backup(
        backups_dir,
        &format!("projects_{project_id}"),
        &current_bytes,
    )?;
    fs::remove_file(target)?;
    Ok(())
}

fn read_versioned_json<T: for<'de> Deserialize<'de>>(path: &Path) -> ZevanResult<(T, String)> {
    let bytes = fs::read(path)?;
    let rev = sha256_hex(&bytes);
    let text = std::str::from_utf8(&bytes).map_err(|e| {
        ZevanError::Validation(format!("文件不是合法 UTF-8 ({}): {e}", path.display()))
    })?;
    let without_bom = text.strip_prefix('\u{feff}').unwrap_or(text);
    let parsed: T = serde_json::from_str(without_bom).map_err(|e| {
        ZevanError::Validation(format!("解析配置文件失败 ({}): {e}", path.display()))
    })?;
    Ok((parsed, rev))
}

/// 解析原子写入最终文件路径
fn resolve_atomic_write_target(target: &Path) -> ZevanResult<PathBuf> {
    let mut current = target.to_path_buf();
    for _ in 0..16 {
        match fs::symlink_metadata(&current) {
            Ok(meta) if meta.file_type().is_symlink() => {
                if let Ok(canonical) = fs::canonicalize(&current) {
                    return Ok(canonical);
                }
                let link_target = fs::read_link(&current)?;
                current = if link_target.is_absolute() {
                    link_target
                } else if let Some(parent) = current.parent() {
                    parent.join(link_target)
                } else {
                    link_target
                };
            }
            Ok(_) => return Ok(current),
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(current),
            Err(err) => return Err(err.into()),
        }
    }
    Err(ZevanError::Validation(format!(
        "目标路径存在过深或循环符号链接: {}",
        target.display()
    )))
}

/// 原子写入文件内容并同步落盘
pub(crate) fn atomic_write(target: &Path, bytes: &[u8]) -> ZevanResult<()> {
    let effective_target = resolve_atomic_write_target(target)?;
    if let Some(parent) = effective_target.parent()
        && !parent.as_os_str().is_empty()
    {
        fs::create_dir_all(parent)?;
    }

    #[cfg(unix)]
    let target_mode: u32 = {
        use std::os::unix::fs::PermissionsExt;
        match fs::metadata(&effective_target) {
            Ok(meta) => meta.permissions().mode() & 0o7777,
            Err(_) => 0o600,
        }
    };

    let tmp_name = format!(
        ".{}.tmp.{}",
        effective_target
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or("config"),
        uuid::Uuid::new_v4()
    );
    let tmp_path = effective_target.with_file_name(tmp_name);

    let mut opts = fs::OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    let mut file = opts.open(&tmp_path)?;

    let write_res: std::io::Result<()> = (|| {
        use std::io::Write;
        file.write_all(bytes)?;
        file.sync_all()?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            file.set_permissions(fs::Permissions::from_mode(target_mode))?;
        }
        Ok(())
    })();
    drop(file);

    if let Err(err) = write_res {
        let _ = fs::remove_file(&tmp_path);
        return Err(err.into());
    }

    if let Err(err) = fs::rename(&tmp_path, &effective_target) {
        let _ = fs::remove_file(&tmp_path);
        return Err(err.into());
    }
    Ok(())
}

fn create_backup(backups_dir: &Path, prefix: &str, content: &[u8]) -> ZevanResult<()> {
    fs::create_dir_all(backups_dir)?;
    let ts = Utc::now().format("%Y%m%dT%H%M%S%.3fZ");
    let file_name = format!("{prefix}.{ts}.json");
    fs::write(backups_dir.join(file_name), content)?;

    // 每个逻辑文件只保留最近 20 份备份
    let match_prefix = format!("{prefix}.");
    let mut matched: Vec<PathBuf> = fs::read_dir(backups_dir)?
        .filter_map(Result::ok)
        .map(|e| e.path())
        .filter(|p| {
            p.file_name()
                .and_then(|s| s.to_str())
                .is_some_and(|n| n.starts_with(&match_prefix) && n.ends_with(".json"))
        })
        .collect();
    matched.sort();
    if matched.len() > MAX_BACKUPS_PER_FILE {
        let remove_count = matched.len() - MAX_BACKUPS_PER_FILE;
        for old in matched.into_iter().take(remove_count) {
            let _ = fs::remove_file(old);
        }
    }
    Ok(())
}

pub fn generate_random_token(prefix: &str) -> String {
    let mut bytes = [0u8; 24];
    rand::rng().fill_bytes(&mut bytes);
    let mut out = String::from(prefix);
    for b in bytes {
        use std::fmt::Write;
        let _ = write!(&mut out, "{b:02x}");
    }
    out
}

pub fn sha256_hex(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    let digest = hasher.finalize();
    let mut out = String::with_capacity(digest.len() * 2);
    for b in digest {
        use std::fmt::Write;
        let _ = write!(&mut out, "{b:02x}");
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 校验令牌色标与客户端标识归一化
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

        // 校验旧命名色标在配置校验时被拒绝
        let mut bad_cfg = with_one_cfg;
        bad_cfg.entry_tokens[0].color = Some("teal".into());
        assert!(bad_cfg.validate().is_err());
    }

    /// 校验上游变量与共用范围约束
    #[test]
    fn upstream_validate_enforces_share_scope_rules() {
        let mut def = UpstreamDef {
            command: Some("npx".into()),
            args: vec!["--root".into(), "${projectRoot}".into()],
            share: Some(ShareScope::Global),
            ..Default::default()
        };
        assert!(def.validate("fs", true).is_err());

        def.share = Some(ShareScope::Project);
        assert!(def.validate("fs", true).is_ok());

        def.args.push("${agent}".into());
        assert!(def.validate("fs", true).is_err());

        def.share = Some(ShareScope::Session);
        assert!(def.validate("fs", true).is_ok());
    }

    /// 校验项目 ID 合法字符集及中文、空格、保留名拒绝
    #[test]
    fn project_id_validation_enforces_ascii_charset() {
        for valid in [
            "nova",
            "NOVA",
            "My_App-01",
            "A",
            "_lead",
            "-dash",
            &"a".repeat(64),
        ] {
            assert!(validate_project_id(valid).is_ok(), "should accept {valid}");
        }
        for invalid in [
            "",
            &"a".repeat(65),
            "中文项目",
            "my app",
            "a/b",
            "a\\b",
            "a.b",
            "proj@1",
            "global",
            "Global",
            "__global__",
            "__GLOBAL__",
        ] {
            assert!(
                validate_project_id(invalid).is_err(),
                "should reject {invalid}"
            );
        }
    }

    /// 校验默认配置与项目清单往返读写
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

        // 缺少必需开关字段时反序列化报错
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
            upstreams: IndexMap::new(),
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

    /// 校验项目文件正常改名、仅改大小写及冲突拒绝
    #[test]
    fn rename_project_file_handles_case_only_and_conflict() {
        let dir = tempfile::tempdir().unwrap();
        let paths = DataPaths::from_root(dir.path().to_path_buf());
        paths.ensure_dirs().unwrap();

        let initial = ProjectManifest {
            name: "NOVA".into(),
            root: "D:/Projects/nova".into(),
            ..Default::default()
        };
        let rev1 = save_versioned_json(
            &paths.project_file("nova"),
            &paths.backups_dir,
            "projects_nova",
            None,
            &initial,
        )
        .unwrap();

        // 仅改大小写重命名校验
        let rev2 = rename_and_save_project_json(
            &paths.project_file("nova"),
            &paths.project_file("NOVA"),
            &paths.backups_dir,
            "nova",
            "NOVA",
            Some(&rev1),
            &initial,
        )
        .unwrap();
        let file_names: Vec<String> = fs::read_dir(&paths.projects_dir)
            .unwrap()
            .filter_map(Result::ok)
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .collect();
        assert_eq!(file_names, vec!["NOVA.json".to_string()]);

        // 跨名重命名校验
        let _rev3 = rename_and_save_project_json(
            &paths.project_file("NOVA"),
            &paths.project_file("Core_App"),
            &paths.backups_dir,
            "NOVA",
            "Core_App",
            Some(&rev2),
            &initial,
        )
        .unwrap();
        let file_names_after: Vec<String> = fs::read_dir(&paths.projects_dir)
            .unwrap()
            .filter_map(Result::ok)
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .collect();
        assert_eq!(file_names_after, vec!["Core_App.json".to_string()]);

        // 与已有其他项目重名时返回 Conflict
        let _ = save_versioned_json(
            &paths.project_file("other"),
            &paths.backups_dir,
            "projects_other",
            None,
            &initial,
        )
        .unwrap();
        let conflict_err = rename_and_save_project_json(
            &paths.project_file("other"),
            &paths.project_file("Core_App"),
            &paths.backups_dir,
            "other",
            "Core_App",
            None,
            &initial,
        );
        assert!(matches!(conflict_err, Err(ZevanError::Conflict(_))));
    }

    /// 校验说明字段读写与空白归空
    #[test]
    fn description_persists_trims_and_omits_blank() {
        // 省略可选说明字段时反序列化为空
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

        // 校验非空说明序列化与指纹不变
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
            parsed.upstreams["sqlkit"].runtime_fingerprint(),
            minimal_proj.upstreams["sqlkit"].runtime_fingerprint(),
            "description change must not trigger instance restart"
        );
        let saved_json = serde_json::to_string(&parsed).expect("serialize project");
        assert!(saved_json.contains("\"description\":\"电商交易与库存核心后端\""));
        assert!(saved_json.contains("\"description\":\"订单库只读 SQL 查询与慢查询分析\""));

        // 校验空白说明归一化为空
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

    /// 校验备注字段读写与空白归空
    #[test]
    fn project_note_persists_trims_and_omits_blank() {
        // 省略可选备注字段时反序列化为空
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

        // 非空 note 自动去空白并与 description 互不干扰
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

        // 纯空白或空串 note 归一化为 None 且序列化省略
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

    /// 校验色标读写、归一化与校验
    #[test]
    fn project_color_persists_normalizes_validates_and_omits_blank() {
        // 省略可选色标字段时反序列化为空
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

        // 十六进制色标自动去空白并归一化小写
        let hex: ProjectManifest = serde_json::from_str(
            r#"{"name":"A","root":"D:/A","color":" #2563EB ","upstreams":{}}"#,
        )
        .expect("parse hex color");
        assert_eq!(hex.color.as_deref(), Some("#2563eb"));
        assert!(validate_project_manifest("a", &hex).is_ok());
        let hex_json = serde_json::to_string(&hex).expect("serialize hex color");
        assert!(hex_json.contains("\"color\":\"#2563eb\""));

        // 旧命名色标由校验阶段拒绝
        let named: ProjectManifest =
            serde_json::from_str(r#"{"name":"A","root":"D:/A","color":"  Teal  ","upstreams":{}}"#)
                .expect("parse named color raw");
        assert!(validate_project_manifest("a", &named).is_err());

        // 空白或 null 归一化为 None 并省略写出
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

        // 非法色标值由 `validate_project_manifest` 拒绝
        let invalid: ProjectManifest = serde_json::from_str(
            r#"{"name":"A","root":"D:/A","color":"neon-invalid","upstreams":{}}"#,
        )
        .expect("parse invalid color raw");
        assert!(validate_project_manifest("a", &invalid).is_err());
    }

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

    /// 校验预设客户端归一化与身份优先级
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

        // 校验四级身份解析优先级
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

        // 校验全部 19 个预设客户端别名归一化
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

    /// 校验可见性白名单归一化与空项目名回退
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

    /// 校验原子写入异常清理与权限保留
    #[test]
    fn atomic_write_handles_rename_failure_cleanup_symlinks_and_unix_permissions() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path();

        // 验证改名失败时清理临时文件
        let dir_target = dir.join("occupied-dir");
        fs::create_dir_all(&dir_target).unwrap();
        assert!(atomic_write(&dir_target, b"secret-token-body").is_err());
        let leftovers: Vec<_> = fs::read_dir(dir)
            .unwrap()
            .filter_map(Result::ok)
            .filter(|e| e.file_name().to_string_lossy().contains(".tmp."))
            .collect();
        assert!(
            leftovers.is_empty(),
            "temp files must be cleaned on rename failure: {leftovers:?}"
        );

        // 验证符号链接写入保留原链接
        let real_file = dir.join("dotfiles-real.json");
        fs::write(&real_file, b"before").unwrap();
        let link_file = dir.join("client-link.json");
        #[cfg(unix)]
        let symlink_created = std::os::unix::fs::symlink(&real_file, &link_file).is_ok();
        #[cfg(windows)]
        let symlink_created = std::os::windows::fs::symlink_file(&real_file, &link_file).is_ok();
        if symlink_created {
            atomic_write(&link_file, b"after-symlink-write").unwrap();
            assert!(
                fs::symlink_metadata(&link_file)
                    .unwrap()
                    .file_type()
                    .is_symlink(),
                "symlink must be preserved"
            );
            assert_eq!(fs::read(&real_file).unwrap(), b"after-symlink-write");
        }

        // 校验新建权限与原权限继承
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;

            let fresh = dir.join("fresh.json");
            atomic_write(&fresh, b"v1").unwrap();
            let fresh_mode = fs::metadata(&fresh).unwrap().permissions().mode() & 0o777;
            assert_eq!(fresh_mode, 0o600);

            let custom = dir.join("custom.json");
            fs::write(&custom, b"v1").unwrap();
            fs::set_permissions(&custom, fs::Permissions::from_mode(0o640)).unwrap();
            atomic_write(&custom, b"v2").unwrap();
            let kept_mode = fs::metadata(&custom).unwrap().permissions().mode() & 0o777;
            assert_eq!(kept_mode, 0o640);
        }
    }

    /// 校验管理面脱敏覆盖命令行标志、地址凭据与模板豁免
    #[test]
    fn redacted_clone_masks_args_userinfo_query_and_fragment() {
        let def = UpstreamDef {
            transport: TransportKind::Http,
            args: vec![
                "--pat".into(),
                "pat_secret_1".into(),
                "--pat=pat_secret_2".into(),
                "-p".into(),
                "pw_secret_1".into(),
                "-p=pw_secret_2".into(),
                "--jwt".into(),
                "jwt_secret_1".into(),
                "--sig=sig_secret_1".into(),
                "--signature".into(),
                "signature_secret_1".into(),
                "--pwd".into(),
                "pwd_secret_1".into(),
                "--pat=${env:KEEP_PAT}".into(),
                "--port".into(),
                "8080".into(),
                "--path".into(),
                "/tmp/work".into(),
            ],
            url: Some(
                "https://alice:pass_secret@mcp.example.com/sse?token=q_secret&api_key=${env:KEEP_KEY}&mode=fast#token=frag_secret&sig=frag_sig&tab=1"
                    .into(),
            ),
            ..Default::default()
        };

        let redacted = def.redacted_clone();
        assert_eq!(
            redacted.args,
            vec![
                "--pat",
                REDACTED_MASK,
                &format!("--pat={REDACTED_MASK}"),
                "-p",
                REDACTED_MASK,
                &format!("-p={REDACTED_MASK}"),
                "--jwt",
                REDACTED_MASK,
                &format!("--sig={REDACTED_MASK}"),
                "--signature",
                REDACTED_MASK,
                "--pwd",
                REDACTED_MASK,
                "--pat=${env:KEEP_PAT}",
                "--port",
                "8080",
                "--path",
                "/tmp/work",
            ]
        );
        assert_eq!(
            redacted.url.as_deref(),
            Some(
                format!(
                    "https://alice:{REDACTED_MASK}@mcp.example.com/sse?token={REDACTED_MASK}&api_key=${{env:KEEP_KEY}}&mode=fast#token={REDACTED_MASK}&sig={REDACTED_MASK}&tab=1"
                )
                .as_str()
            )
        );

        // 校验无冒号单段令牌 userinfo 脱敏与模板豁免
        let single_token = UpstreamDef {
            transport: TransportKind::Http,
            url: Some("https://raw_tok_secret@mcp.example.com/mcp".into()),
            ..Default::default()
        };
        assert_eq!(
            single_token.redacted_clone().url.as_deref(),
            Some(format!("https://{REDACTED_MASK}@mcp.example.com/mcp").as_str())
        );

        let template_userinfo = UpstreamDef {
            transport: TransportKind::Http,
            url: Some("https://${env:RAW_TOK}@mcp.example.com/mcp#token=${env:FRAG_TOK}".into()),
            ..Default::default()
        };
        assert_eq!(
            template_userinfo.redacted_clone().url.as_deref(),
            Some("https://${env:RAW_TOK}@mcp.example.com/mcp#token=${env:FRAG_TOK}")
        );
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
        let mut boundary = cfg.clone();
        boundary.idle_stop_minutes = 1440;
        boundary.session_idle_minutes = 1440;
        boundary.call_log_retention_days = 3650;
        assert!(boundary.validate().is_ok());

        // 校验令牌值唯一性与管理令牌隔离（含空白裁剪）
        let mut dup_admin = cfg.clone();
        dup_admin.entry_tokens.push(EntryToken {
            name: "client-a".into(),
            token: format!("  {}  ", dup_admin.admin_token),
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

    /// 校验位置参数数据库连接串与带用户信息地址脱敏
    #[test]
    fn redacted_clone_masks_positional_connection_strings() {
        let def = UpstreamDef {
            transport: TransportKind::Stdio,
            command: Some("npx".into()),
            args: vec![
                "-y".into(),
                "@modelcontextprotocol/server-postgres".into(),
                "postgres://db_user:test-pg-pass@127.0.0.1:5432/app".into(),
                "postgresql://db_user:${env:PG_PASS}@127.0.0.1:5432/app".into(),
                "mysql://root:test-mysql-pass@127.0.0.1:3306/shop".into(),
                "redis://:test-redis-pass@127.0.0.1:6379/0".into(),
                "mongodb+srv://mongo_user:test-mongo-pass@cluster.example.com/admin?authSource=admin"
                    .into(),
                "https://api_user:test-http-pass@api.example.com/v1?api_key=test-query-key&mode=ro"
                    .into(),
                "--dsn=postgres://app:test-dsn-pass@127.0.0.1:5432/core".into(),
            ],
            ..Default::default()
        };

        let redacted = def.redacted_clone();
        assert_eq!(
            redacted.args,
            vec![
                "-y",
                "@modelcontextprotocol/server-postgres",
                &format!("postgres://db_user:{REDACTED_MASK}@127.0.0.1:5432/app"),
                "postgresql://db_user:${env:PG_PASS}@127.0.0.1:5432/app",
                &format!("mysql://root:{REDACTED_MASK}@127.0.0.1:3306/shop"),
                &format!("redis://:{REDACTED_MASK}@127.0.0.1:6379/0"),
                &format!(
                    "mongodb+srv://mongo_user:{REDACTED_MASK}@cluster.example.com/admin?authSource={REDACTED_MASK}"
                ),
                &format!(
                    "https://api_user:{REDACTED_MASK}@api.example.com/v1?api_key={REDACTED_MASK}&mode=ro"
                ),
                &format!("--dsn=postgres://app:{REDACTED_MASK}@127.0.0.1:5432/core"),
            ]
        );
    }

    /// 校验上游图标字段合法性且修改图标不影响目录与运行期指纹
    #[test]
    fn upstream_icon_validation_normalization_and_fingerprint_invariance() {
        let base = UpstreamDef {
            title: Some("Database".into()),
            description: Some("业务库查询服务".into()),
            icon: None,
            transport: TransportKind::Stdio,
            command: Some("npx".into()),
            args: vec!["-y".into(), "demo-db-mcp".into()],
            ..Default::default()
        };
        assert!(base.validate("db-mcp", true).is_ok());

        let base_cat_fp = base.catalog_fingerprint(Some("/repo/demo"));
        let base_run_fp = base.runtime_fingerprint();

        let mut with_icon = base.clone();
        with_icon.icon = Some("database".into());
        assert!(with_icon.validate("db-mcp", true).is_ok());
        assert_eq!(
            with_icon.catalog_fingerprint(Some("/repo/demo")),
            base_cat_fp
        );
        assert_eq!(with_icon.runtime_fingerprint(), base_run_fp);

        let mut switched_icon = base.clone();
        switched_icon.icon = Some("git-branch-2".into());
        assert!(switched_icon.validate("db-mcp", true).is_ok());
        assert_eq!(
            switched_icon.catalog_fingerprint(Some("/repo/demo")),
            base_cat_fp
        );
        assert_eq!(switched_icon.runtime_fingerprint(), base_run_fp);

        // 空白字符串反序列化归为 None，序列化省略字段
        let blank_deser: UpstreamDef =
            serde_json::from_str(r#"{"transport":"stdio","command":"npx","icon":"   "}"#).unwrap();
        assert_eq!(blank_deser.icon, None);
        let serialized_none = serde_json::to_value(&blank_deser).unwrap();
        assert!(serialized_none.get("icon").is_none());

        // 非法字符与超长图标被拒绝
        for bad_icon in [
            "Database",
            "../evil",
            "<svg>",
            "icon_underscore",
            "-leading",
            "trailing-",
            "a12345678901234567890123456789012",
        ] {
            let mut bad = base.clone();
            bad.icon = Some(bad_icon.into());
            assert!(
                bad.validate("db-mcp", true).is_err(),
                "expected icon `{bad_icon}` to fail validation"
            );
        }
    }
}
