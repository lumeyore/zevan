//! 全局清单、项目清单与托管运行时配置模型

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

/// 上游休眠策略
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "snake_case")]
pub enum SleepPolicy {
    #[default]
    OnDemand,
    AlwaysOn,
    Manual,
}

/// 托管运行时类型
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

/// Docker 容器托管模式
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "lowercase")]
pub enum DockerManagedMode {
    #[default]
    Managed,
    Attach,
    Compose,
}

/// Docker 托管子配置
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct ManagedDockerConfig {
    /// 容器接入模式
    #[serde(default)]
    pub mode: DockerManagedMode,
    /// 目标容器名称
    #[serde(
        default,
        deserialize_with = "deserialize_optional_trimmed",
        skip_serializing_if = "Option::is_none"
    )]
    pub container_name: Option<String>,
    /// 容器镜像名
    #[serde(
        default,
        deserialize_with = "deserialize_optional_trimmed",
        skip_serializing_if = "Option::is_none"
    )]
    pub image: Option<String>,
    /// 端口映射列表
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub ports: Vec<String>,
    /// 数据卷挂载列表
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub volumes: Vec<String>,
    /// 容器网络模式
    #[serde(
        default,
        deserialize_with = "deserialize_optional_trimmed",
        skip_serializing_if = "Option::is_none"
    )]
    pub network_mode: Option<String>,
    /// 容器启动参数列表（Cmd）
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub extra_args: Vec<String>,
    /// Compose 编排文件路径列表
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub compose_files: Vec<String>,
    /// Compose 项目名称
    #[serde(
        default,
        deserialize_with = "deserialize_optional_trimmed",
        skip_serializing_if = "Option::is_none"
    )]
    pub compose_project: Option<String>,
    /// Compose 环境文件路径
    #[serde(
        default,
        deserialize_with = "deserialize_optional_trimmed",
        skip_serializing_if = "Option::is_none"
    )]
    pub compose_env_file: Option<String>,
    /// Compose 子服务名称列表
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

/// HTTP/SSE 上游生命周期托管配置
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct ManagedUpstreamConfig {
    /// 是否启用托管
    #[serde(default)]
    pub enabled: bool,
    /// 运行时类型
    #[serde(default)]
    pub runtime: ManagedRuntimeKind,
    /// 启动命令或包名
    #[serde(
        default,
        deserialize_with = "deserialize_optional_trimmed",
        skip_serializing_if = "Option::is_none"
    )]
    pub command: Option<String>,
    /// 命令行参数列表
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub args: Vec<String>,
    /// 工作目录路径
    #[serde(
        default,
        deserialize_with = "deserialize_optional_trimmed",
        skip_serializing_if = "Option::is_none"
    )]
    pub cwd: Option<String>,
    /// 环境变量映射表
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub env: BTreeMap<String, String>,
    /// Docker 子配置
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub docker: Option<ManagedDockerConfig>,
    /// 健康探活地址
    #[serde(
        default,
        deserialize_with = "deserialize_optional_trimmed",
        skip_serializing_if = "Option::is_none"
    )]
    pub ready_url: Option<String>,
    /// 启动就绪超时秒数
    #[serde(default = "default_managed_start_timeout_sec")]
    #[cfg_attr(test, ts(as = "Option<u64>", optional))]
    pub start_timeout_sec: u64,
    /// 停止宽限秒数
    #[serde(default = "default_managed_stop_grace_sec")]
    #[cfg_attr(test, ts(as = "Option<u64>", optional))]
    pub stop_grace_sec: u64,
    /// 崩溃自动重启开关
    #[serde(default = "default_managed_auto_restart")]
    #[cfg_attr(test, ts(as = "Option<bool>", optional))]
    pub auto_restart: bool,
    /// 最大自动重启次数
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

/// `global.json` 全局上游清单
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

/// 规范化可选说明文本，去空白且空串归 `None`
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

/// 规范化可选色标，空白归 `None`，合法值转小写
/// 非法值保留原文本交由校验阶段报错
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

/// `projects/<id>.json` 项目级上游清单
///
/// 项目入口仅暴露本项目专属上游，不继承全局
#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct ProjectManifest {
    #[serde(default = "default_project_schema_version")]
    pub schema_version: u32,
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
#[cfg_attr(test, derive(ts_rs::TS))]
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

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::validate_project_manifest;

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
            parsed.upstreams["sqlkit"].runtime_fingerprint(Some("D:/Projects/order-core")),
            minimal_proj.upstreams["sqlkit"].runtime_fingerprint(Some("D:/Projects/order-core")),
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
}
