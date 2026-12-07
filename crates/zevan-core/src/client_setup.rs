//! 客户端一键写入接入与快照回退

use std::{
    collections::{BTreeSet, HashMap, HashSet},
    fs,
    path::{Component, Path, PathBuf},
    sync::{Arc, LazyLock},
};

use chrono::Utc;
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use serde_json::{Map as JsonMap, Value as JsonValue, json};
use toml_edit::{DocumentMut, InlineTable, Item, Table, Value as TomlValue};
use zevan_import::{
    ClientConfigFormat as ConfigFormat, SUPPORTED_CLIENT_SPECS, SupportedClientConfigSpec,
    find_supported_client_spec, is_zevan_entry, resolve_user_client_targets, sanitize_slug_key,
    strip_jsonc,
};

use crate::{
    config::{ConfigSnapshot, atomic_write, resolve_preset_client_id, sha256_hex},
    error::{ZevanError, ZevanResult},
};

const ZEVAN_SERVER_KEY: &str = "zevan";
const MAX_SNAPSHOTS_PER_TARGET: usize = 10;
const SNAPSHOT_PREVIEW_MAX_BYTES: usize = 512 * 1024;
const MAX_APPLY_CAS_ATTEMPTS: usize = 3;

static SNAPSHOT_INDEX_LOCK: Mutex<()> = Mutex::new(());
static TARGET_FILE_LOCKS: LazyLock<Mutex<HashMap<String, Arc<Mutex<()>>>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

/// 规范化目标文件互斥锁键
fn normalize_target_lock_key(path: &Path) -> String {
    let resolved = fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    let raw = resolved.to_string_lossy();
    let stripped = raw.strip_prefix(r"\\?\").unwrap_or(&raw);
    let normalized = stripped.replace('\\', "/");
    if cfg!(windows) {
        normalized.to_ascii_lowercase()
    } else {
        normalized
    }
}

/// 获取指定目标路径的进程内互斥锁
fn acquire_target_file_lock(path: &Path) -> Arc<Mutex<()>> {
    let key = normalize_target_lock_key(path);
    let mut map = TARGET_FILE_LOCKS.lock();
    if map.len() > 64 {
        map.retain(|k, lock| k == &key || Arc::strong_count(lock) > 1);
    }
    map.entry(key)
        .or_insert_with(|| Arc::new(Mutex::new(())))
        .clone()
}

/// 读取可能不存在的文件字节
fn read_optional_file(path: &Path) -> ZevanResult<Option<Vec<u8>>> {
    match fs::read(path) {
        Ok(bytes) => Ok(Some(bytes)),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(err) => Err(err.into()),
    }
}

/// 客户端配置目录环境
#[derive(Debug, Clone)]
pub(crate) struct ClientEnv {
    // 用户主目录
    pub home_dir: PathBuf,
    // 系统应用数据目录
    pub app_data_dir: PathBuf,
}

impl ClientEnv {
    /// 探测本机主目录与应用数据目录
    pub(crate) fn detect() -> ZevanResult<Self> {
        let home_dir = dirs::home_dir()
            .ok_or_else(|| ZevanError::Internal("无法定位当前用户主目录".into()))?;
        let app_data_dir = dirs::config_dir().unwrap_or_else(|| home_dir.join(".config"));
        Ok(Self {
            home_dir,
            app_data_dir,
        })
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum JsonDialect {
    TypeHttpUrl,
    BareUrl,
    ServerUrl,
    HttpUrl,
    OpenCodeRemote,
    KimiHttp,
}

#[derive(Debug, Clone, Copy)]
struct ClientSpec {
    // 规范客户端标识
    id: &'static str,
    // 文件格式类型
    format: ConfigFormat,
    // JSON 容器路径段
    container_path: &'static [&'static str],
    // JSON 条目方言
    dialect: JsonDialect,
}

/// 返回受支持客户端的写入条目方言
fn json_dialect_for_client(client_id: &str) -> JsonDialect {
    match client_id {
        "claude-code" | "zcode" | "qoder" | "workbuddy" | "codebuddy" | "kiro-cli" | "vscode" => {
            JsonDialect::TypeHttpUrl
        }
        "antigravity" | "windsurf" => JsonDialect::ServerUrl,
        "gemini-cli" => JsonDialect::HttpUrl,
        "opencode" => JsonDialect::OpenCodeRemote,
        "kimi" => JsonDialect::KimiHttp,
        _ => JsonDialect::BareUrl,
    }
}

/// 从共享客户端配置规格构造写入规格
fn client_spec_from_shared(base: &'static SupportedClientConfigSpec) -> ClientSpec {
    ClientSpec {
        id: base.id,
        format: base.format,
        container_path: base.container_path,
        dialect: json_dialect_for_client(base.id),
    }
}

const UNSUPPORTED_PRESETS: &[&str] = &["dsh", "cline", "zed"];

pub(crate) use crate::client_setup_dto::{
    ClientConfigSnapshot, ClientPathState, ClientSetupStatus, ClientSnapshotListItem,
    SnapshotContentView, SnapshotKind,
};

/// 一键接入执行结果
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ApplyClientResult {
    // 规范客户端标识
    pub client: String,
    // 实际写入路径
    pub target_path: String,
    // 写入前快照记录
    pub snapshot: Option<ClientConfigSnapshot>,
    // 是否已接入 Zevan
    pub zevan_configured: bool,
    // 本次归档旧服务
    pub archived_upstreams: Vec<String>,
    // 配置无变化时跳过写入
    pub unchanged: bool,
}

/// 一键接入只读预检结果
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PreviewClientResult {
    // 规范客户端标识
    pub client: String,
    // 目标配置文件路径
    pub target_path: String,
    // 目标文件是否存在
    pub file_exists: bool,
    // 是否已接入 Zevan
    pub zevan_configured: bool,
    // 磁盘配置是否已是最新
    pub up_to_date: bool,
    // 可归档同名旧服务
    pub reusable_old_mcps: Vec<String>,
}

/// 快照回退执行结果
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RestoreSnapshotResult {
    // 已恢复快照标识
    pub restored_id: String,
    // 规范客户端标识
    pub client: String,
    // 目标配置文件路径
    pub target_path: String,
    // 是否已删除新建文件
    pub removed_file: bool,
    // 恢复前安全快照标识
    pub pre_restore_snapshot_id: Option<String>,
    // 是否原本已一致跳过
    pub already_matched: bool,
    // 是否复用已有保护快照
    pub reused_existing_backup: bool,
    // 是否新写入保护快照
    pub backup_created: bool,
}

/// 快照删除与清理结果
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DeleteSnapshotsResult {
    // 已清理快照数量
    pub deleted_count: usize,
    // 单条删除快照标识
    #[serde(skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
}

/// 查找第一梯队客户端规格
fn find_supported_spec(raw_client: &str) -> Option<ClientSpec> {
    let canonical = resolve_preset_client_id(raw_client)?;
    find_supported_client_spec(canonical).map(client_spec_from_shared)
}

/// 返回客户端白名单路径列表
fn candidate_paths_for_client(client_id: &str, env: &ClientEnv) -> Vec<PathBuf> {
    resolve_user_client_targets(client_id, &env.home_dir, Some(&env.app_data_dir))
        .into_iter()
        .map(|(_, path)| path)
        .collect()
}

/// 格式化路径为斜杠字符串
fn display_path(path: &Path) -> String {
    path.to_string_lossy().replace('\\', "/")
}

/// 归一化白名单比对路径
fn normalize_path_for_compare(raw: &Path) -> Option<String> {
    let mut parts = Vec::new();
    for comp in raw.components() {
        match comp {
            Component::ParentDir => return None,
            Component::CurDir => {}
            other => {
                parts.push(other.as_os_str().to_string_lossy().replace('\\', "/"));
            }
        }
    }
    let joined = parts.join("/");
    let trimmed = joined.trim_end_matches('/');
    if cfg!(windows) {
        Some(trimmed.to_ascii_lowercase())
    } else {
        Some(trimmed.to_string())
    }
}

/// 校验目标路径属于客户端白名单
fn resolve_whitelisted_path(
    client_id: &str,
    requested_path: Option<&str>,
    env: &ClientEnv,
) -> ZevanResult<PathBuf> {
    let candidates = candidate_paths_for_client(client_id, env);
    if candidates.is_empty() {
        return Err(ZevanError::Validation(format!(
            "客户端 `{client_id}` 不支持一键写入配置"
        )));
    }
    let Some(raw) = requested_path.map(str::trim).filter(|s| !s.is_empty()) else {
        // 优先选择已存在的候选路径
        if let Some(existing) = candidates.iter().find(|p| p.exists()) {
            return Ok(existing.clone());
        }
        return Ok(candidates[0].clone());
    };
    let req_norm = normalize_path_for_compare(Path::new(raw))
        .ok_or_else(|| ZevanError::Validation("目标路径包含非法目录穿越段".into()))?;
    for allowed in &candidates {
        if normalize_path_for_compare(allowed).as_deref() == Some(req_norm.as_str()) {
            return Ok(allowed.clone());
        }
    }
    Err(ZevanError::Validation(format!(
        "目标路径 `{raw}` 不在客户端 `{client_id}` 的允许路径白名单内"
    )))
}

/// 收集已纳管且启用的上游名称集
fn collect_enabled_upstream_keys(snap: &ConfigSnapshot) -> HashSet<String> {
    let mut keys = HashSet::new();
    let mut push_up = |name: &str, title: Option<&str>| {
        let lower = name.trim().to_ascii_lowercase();
        if !lower.is_empty() {
            keys.insert(lower);
        }
        if let Some(t) = title.map(str::trim).filter(|s| !s.is_empty()) {
            keys.insert(t.to_ascii_lowercase());
        }
    };
    for (name, def) in &snap.global.data.upstreams {
        if def.enabled {
            push_up(name, def.title.as_deref());
        }
    }
    for pdoc in snap.projects.values() {
        for (name, def) in &pdoc.data.upstreams {
            if def.enabled {
                push_up(name, def.title.as_deref());
            }
        }
    }
    keys
}

/// 判断旧条目是否命中已纳管启用上游
fn matches_enabled_upstream(key: &str, enabled_keys: &HashSet<String>) -> bool {
    let lower = key.trim().to_ascii_lowercase();
    if enabled_keys.contains(&lower) {
        return true;
    }
    let slug = sanitize_slug_key(key);
    !slug.is_empty() && enabled_keys.contains(&slug)
}

/// 解析 JSON 配置文件根节点
fn parse_json_object_or_empty(raw: &str, path: &Path) -> ZevanResult<JsonMap<String, JsonValue>> {
    let cleaned = strip_jsonc(raw);
    if cleaned.trim().is_empty() {
        return Ok(JsonMap::new());
    }
    let val: JsonValue = serde_json::from_str(&cleaned).map_err(|e| {
        ZevanError::Validation(format!("解析配置文件 JSON 失败 ({}): {e}", path.display()))
    })?;
    match val {
        JsonValue::Object(map) => Ok(map),
        _ => Err(ZevanError::Validation(format!(
            "配置文件根节点必须为 JSON 对象 ({})",
            path.display()
        ))),
    }
}

/// 从 JSON 服务项中提取 URL 字段
fn extract_json_entry_url(val: &JsonValue) -> Option<&str> {
    let obj = val.as_object()?;
    for field in ["url", "serverUrl", "httpUrl"] {
        if let Some(s) = obj.get(field).and_then(JsonValue::as_str) {
            return Some(s);
        }
    }
    obj.get("transport")
        .and_then(JsonValue::as_object)
        .and_then(|t| t.get("url"))
        .and_then(JsonValue::as_str)
}

/// 按路径查找 JSON 服务容器
fn find_json_container<'a>(
    root: &'a JsonMap<String, JsonValue>,
    path: &[&str],
) -> Option<&'a JsonMap<String, JsonValue>> {
    let mut cur = root;
    for key in path {
        cur = cur.get(*key)?.as_object()?;
    }
    Some(cur)
}

/// 解析配置文本中的接入状态与旧服务
fn probe_text_entries(
    spec: &ClientSpec,
    path: &Path,
    text: &str,
    enabled_keys: &HashSet<String>,
) -> (bool, Vec<String>) {
    let mut zevan_configured = false;
    let mut reusable = Vec::new();

    match spec.format {
        ConfigFormat::Json => {
            if let Ok(root) = parse_json_object_or_empty(text, path)
                && let Some(container) = find_json_container(&root, spec.container_path)
            {
                for (key, val) in container {
                    let url = extract_json_entry_url(val);
                    if is_zevan_entry(key, url) {
                        zevan_configured = true;
                        continue;
                    }
                    if matches_enabled_upstream(key, enabled_keys) {
                        reusable.push(key.clone());
                    }
                }
            }
        }
        ConfigFormat::CodexToml => {
            let without_bom = text.strip_prefix('\u{feff}').unwrap_or(text);
            if let Ok(doc) = without_bom.parse::<DocumentMut>()
                && let Some(servers) = doc.get("mcp_servers").and_then(Item::as_table_like)
            {
                for (key, item) in servers.iter() {
                    let url = item
                        .as_table_like()
                        .and_then(|t| t.get("url"))
                        .and_then(Item::as_str);
                    if is_zevan_entry(key, url) {
                        zevan_configured = true;
                        continue;
                    }
                    if matches_enabled_upstream(key, enabled_keys) {
                        reusable.push(key.to_string());
                    }
                }
            }
        }
    }

    (zevan_configured, reusable)
}

/// 探测单个目标文件路径的接入状态
fn probe_single_path(
    spec: &ClientSpec,
    path: &Path,
    enabled_keys: &HashSet<String>,
) -> ClientPathState {
    let file_exists = path.exists();
    if !file_exists {
        return ClientPathState {
            path: display_path(path),
            file_exists: false,
            zevan_configured: false,
            reusable_old_mcps: Vec::new(),
        };
    }

    let Ok(bytes) = fs::read(path) else {
        return ClientPathState {
            path: display_path(path),
            file_exists: true,
            zevan_configured: false,
            reusable_old_mcps: Vec::new(),
        };
    };
    let Ok(text) = std::str::from_utf8(&bytes) else {
        return ClientPathState {
            path: display_path(path),
            file_exists: true,
            zevan_configured: false,
            reusable_old_mcps: Vec::new(),
        };
    };

    let (zevan_configured, reusable) = probe_text_entries(spec, path, text, enabled_keys);

    ClientPathState {
        path: display_path(path),
        file_exists: true,
        zevan_configured,
        reusable_old_mcps: reusable,
    }
}

/// 探测全部预设客户端接入状态
pub(crate) fn probe_all_clients_status(
    snap: &ConfigSnapshot,
    env: &ClientEnv,
) -> Vec<ClientSetupStatus> {
    let enabled_keys = collect_enabled_upstream_keys(snap);
    let mut out = Vec::with_capacity(SUPPORTED_CLIENT_SPECS.len() + UNSUPPORTED_PRESETS.len());

    for base in SUPPORTED_CLIENT_SPECS {
        let spec = client_spec_from_shared(base);
        let candidates = candidate_paths_for_client(spec.id, env);
        let path_states: Vec<ClientPathState> = candidates
            .iter()
            .map(|p| probe_single_path(&spec, p, &enabled_keys))
            .collect();
        let default_idx = path_states
            .iter()
            .position(|st| st.file_exists)
            .unwrap_or(0);
        let default_state = path_states.get(default_idx);
        let any_configured = path_states.iter().any(|st| st.zevan_configured);

        out.push(ClientSetupStatus {
            client: spec.id.to_string(),
            supported: true,
            default_path: default_state.map(|s| s.path.clone()),
            candidate_paths: candidates.iter().map(|p| display_path(p)).collect(),
            file_exists: default_state.is_some_and(|s| s.file_exists),
            zevan_configured: any_configured,
            reusable_old_mcps: default_state
                .map(|s| s.reusable_old_mcps.clone())
                .unwrap_or_default(),
            path_states,
        });
    }

    for &id in UNSUPPORTED_PRESETS {
        out.push(ClientSetupStatus {
            client: id.to_string(),
            supported: false,
            default_path: None,
            candidate_paths: Vec::new(),
            file_exists: false,
            zevan_configured: false,
            reusable_old_mcps: Vec::new(),
            path_states: Vec::new(),
        });
    }

    out
}

/// 构造客户端方言对应的 JSON 服务项
fn build_client_json_entry(dialect: JsonDialect, mcp_url: &str, token: &str) -> JsonValue {
    let bearer = format!("Bearer {token}");
    match dialect {
        JsonDialect::TypeHttpUrl => json!({
            "type": "http",
            "url": mcp_url,
            "headers": {
                "Authorization": bearer
            }
        }),
        JsonDialect::BareUrl => json!({
            "url": mcp_url,
            "headers": {
                "Authorization": bearer
            }
        }),
        JsonDialect::ServerUrl => json!({
            "serverUrl": mcp_url,
            "headers": {
                "Authorization": bearer
            }
        }),
        JsonDialect::HttpUrl => json!({
            "httpUrl": mcp_url,
            "headers": {
                "Authorization": bearer
            }
        }),
        JsonDialect::OpenCodeRemote => json!({
            "type": "remote",
            "url": mcp_url,
            "headers": {
                "Authorization": bearer
            },
            "enabled": true
        }),
        JsonDialect::KimiHttp => json!({
            "url": mcp_url,
            "transport": "http",
            "headers": {
                "Authorization": bearer
            }
        }),
    }
}

/// 合并写入 JSON 格式客户端配置
fn merge_json_client_config(
    spec: &ClientSpec,
    path: &Path,
    existing_raw: Option<&str>,
    mcp_url: &str,
    token: &str,
    archive_set: &BTreeSet<String>,
) -> ZevanResult<(Vec<u8>, Vec<String>)> {
    let mut root = match existing_raw {
        Some(raw) => parse_json_object_or_empty(raw, path)?,
        None => JsonMap::new(),
    };

    // 逐层定位或创建服务容器对象
    let container = ensure_json_container_mut(&mut root, spec.container_path, path)?;

    let mut archived = Vec::new();
    for key in archive_set {
        let should_skip = container
            .get(key)
            .is_some_and(|val| is_zevan_entry(key, extract_json_entry_url(val)));
        if should_skip {
            continue;
        }
        if container.remove(key).is_some() {
            archived.push(key.clone());
        }
    }

    container.insert(
        ZEVAN_SERVER_KEY.to_string(),
        build_client_json_entry(spec.dialect, mcp_url, token),
    );

    let mut bytes = serde_json::to_vec_pretty(&JsonValue::Object(root))?;
    bytes.push(b'\n');
    Ok((bytes, archived))
}

/// 定位或创建可变 JSON 服务容器
fn ensure_json_container_mut<'a>(
    root: &'a mut JsonMap<String, JsonValue>,
    path: &[&str],
    file_path: &Path,
) -> ZevanResult<&'a mut JsonMap<String, JsonValue>> {
    let mut cur = root;
    for &seg in path {
        let entry = cur
            .entry(seg.to_string())
            .or_insert_with(|| JsonValue::Object(JsonMap::new()));
        if entry.is_null() {
            *entry = JsonValue::Object(JsonMap::new());
        }
        cur = entry.as_object_mut().ok_or_else(|| {
            ZevanError::Validation(format!(
                "配置文件中 `{seg}` 字段不是 JSON 对象 ({})",
                file_path.display()
            ))
        })?;
    }
    Ok(cur)
}

/// 合并写入 Codex TOML 配置
fn merge_codex_toml_config(
    path: &Path,
    existing_raw: Option<&str>,
    mcp_url: &str,
    token: &str,
    archive_set: &BTreeSet<String>,
) -> ZevanResult<(Vec<u8>, Vec<String>)> {
    let mut doc = match existing_raw {
        Some(raw) if !raw.trim().is_empty() => {
            let without_bom = raw.strip_prefix('\u{feff}').unwrap_or(raw);
            without_bom.parse::<DocumentMut>().map_err(|e| {
                ZevanError::Validation(format!("解析 Codex TOML 失败 ({}): {e}", path.display()))
            })?
        }
        _ => DocumentMut::new(),
    };

    if !doc.contains_key("mcp_servers") {
        let mut servers_table = Table::new();
        servers_table.set_implicit(true);
        doc["mcp_servers"] = Item::Table(servers_table);
    }

    let servers = doc["mcp_servers"].as_table_like_mut().ok_or_else(|| {
        ZevanError::Validation(format!(
            "Codex 配置中 mcp_servers 字段不是有效表 ({})",
            path.display()
        ))
    })?;

    let mut archived = Vec::new();
    for key in archive_set {
        let should_skip = servers.get(key).is_some_and(|item| {
            let url = item
                .as_table_like()
                .and_then(|t| t.get("url"))
                .and_then(Item::as_str);
            is_zevan_entry(key, url)
        });
        if should_skip {
            continue;
        }
        if servers.remove(key).is_some() {
            archived.push(key.clone());
        }
    }

    let mut zevan_table = Table::new();
    zevan_table["url"] = toml_edit::value(mcp_url);
    let mut headers = InlineTable::new();
    headers.insert("Authorization", TomlValue::from(format!("Bearer {token}")));
    zevan_table["http_headers"] = Item::Value(TomlValue::InlineTable(headers));
    servers.insert(ZEVAN_SERVER_KEY, Item::Table(zevan_table));

    let mut out = doc.to_string();
    if !out.ends_with('\n') {
        out.push('\n');
    }
    Ok((out.into_bytes(), archived))
}

/// 获取客户端配置快照根目录
fn client_backups_root(backups_dir: &Path) -> PathBuf {
    backups_dir.join("client-configs")
}

/// 获取快照索引文件路径
fn snapshot_index_path(backups_dir: &Path) -> PathBuf {
    client_backups_root(backups_dir).join("index.json")
}

/// 读取快照索引列表
fn read_snapshot_index(backups_dir: &Path) -> ZevanResult<Vec<ClientConfigSnapshot>> {
    let idx_path = snapshot_index_path(backups_dir);
    if !idx_path.exists() {
        return Ok(Vec::new());
    }
    let bytes = fs::read(&idx_path)?;
    let text = std::str::from_utf8(&bytes)
        .map_err(|e| ZevanError::Validation(format!("快照索引文件不是合法 UTF-8: {e}")))?;
    let trimmed = text.strip_prefix('\u{feff}').unwrap_or(text).trim();
    if trimmed.is_empty() {
        return Ok(Vec::new());
    }
    let items: Vec<ClientConfigSnapshot> = serde_json::from_str(trimmed)
        .map_err(|e| ZevanError::Validation(format!("解析快照索引失败: {e}")))?;
    Ok(items)
}

/// 原子写入快照索引列表
fn write_snapshot_index(backups_dir: &Path, items: &[ClientConfigSnapshot]) -> ZevanResult<()> {
    let idx_path = snapshot_index_path(backups_dir);
    let mut serialized = serde_json::to_vec_pretty(items)?;
    serialized.push(b'\n');
    atomic_write(&idx_path, &serialized)
}

/// 归一化客户端与目标路径分组键
fn snapshot_target_key(client_id: &str, target_path: &str) -> String {
    let canonical_client = resolve_preset_client_id(client_id)
        .unwrap_or(client_id)
        .to_ascii_lowercase();
    let replaced = target_path.trim().replace('\\', "/");
    let stripped = replaced
        .strip_prefix("//?/")
        .unwrap_or(replaced.as_str())
        .trim_end_matches('/');
    let norm_path = if cfg!(windows) {
        stripped.to_ascii_lowercase()
    } else if stripped.as_bytes().get(1) == Some(&b':') {
        let mut chars = stripped.chars();
        let drive = chars
            .next()
            .map(|c| c.to_ascii_lowercase())
            .unwrap_or_default();
        format!("{drive}{}", chars.as_str())
    } else {
        stripped.to_string()
    };
    format!("{canonical_client}\0{norm_path}")
}

/// 校验备份相对路径处于快照目录内
fn resolve_safe_backup_path(backups_dir: &Path, rel: &str) -> ZevanResult<PathBuf> {
    let trimmed = rel.trim();
    if trimmed.is_empty() || trimmed.contains('\0') {
        return Err(ZevanError::Validation("快照备份文件路径非法".into()));
    }
    let rel_path = Path::new(trimmed);
    if rel_path.is_absolute()
        || rel_path.components().any(|c| {
            matches!(
                c,
                Component::ParentDir | Component::RootDir | Component::Prefix(_)
            )
        })
    {
        return Err(ZevanError::Validation("快照备份文件路径非法".into()));
    }
    let root = client_backups_root(backups_dir);
    let candidate = root.join(rel_path);
    if root.exists() && candidate.exists() {
        let canon_root = fs::canonicalize(&root)?;
        let canon_target = fs::canonicalize(&candidate)?;
        if !canon_target.starts_with(&canon_root) {
            return Err(ZevanError::Validation("快照备份文件路径越界".into()));
        }
    }
    Ok(candidate)
}

/// 安全删除未被引用的快照物理文件
fn remove_unreferenced_backup_file(
    backups_dir: &Path,
    rel_opt: Option<&str>,
    remaining: &[ClientConfigSnapshot],
) {
    let Some(rel) = rel_opt.map(str::trim).filter(|s| !s.is_empty()) else {
        return;
    };
    let still_used = remaining
        .iter()
        .any(|item| item.backup_file.as_deref() == Some(rel));
    if still_used {
        return;
    }
    if let Ok(path) = resolve_safe_backup_path(backups_dir, rel) {
        let _ = fs::remove_file(path);
    }
}

/// 判断已有快照是否匹配目标状态
fn snapshot_matches_content(
    snap: &ClientConfigSnapshot,
    backups_dir: &Path,
    existed_before: bool,
    sha256_before: Option<&str>,
) -> bool {
    if !existed_before {
        return !snap.existed_before;
    }
    if !snap.existed_before {
        return false;
    }
    let Some(expected_hash) = sha256_before.filter(|h| !h.is_empty()) else {
        return false;
    };
    if snap.sha256_before.as_deref() != Some(expected_hash) {
        return false;
    }
    snap.backup_file
        .as_deref()
        .and_then(|rel| resolve_safe_backup_path(backups_dir, rel).ok())
        .is_some_and(|p| p.is_file())
}

/// 按单目标滚动上限裁剪最旧快照
fn prune_target_snapshots(
    items: &mut Vec<ClientConfigSnapshot>,
    target_key: &str,
) -> Vec<Option<String>> {
    let mut matching_indices: Vec<usize> = items
        .iter()
        .enumerate()
        .filter(|(_, item)| snapshot_target_key(&item.client, &item.target_path) == target_key)
        .map(|(idx, _)| idx)
        .collect();
    if matching_indices.len() <= MAX_SNAPSHOTS_PER_TARGET {
        return Vec::new();
    }
    matching_indices.sort_by(|&a, &b| {
        items[b]
            .created_at
            .cmp(&items[a].created_at)
            .then_with(|| b.cmp(&a))
    });
    let evict_set: HashSet<usize> = matching_indices
        .into_iter()
        .skip(MAX_SNAPSHOTS_PER_TARGET)
        .collect();

    let mut evicted_files = Vec::new();
    let mut kept = Vec::with_capacity(items.len() - evict_set.len());
    for (idx, item) in items.drain(..).enumerate() {
        if evict_set.contains(&idx) {
            evicted_files.push(item.backup_file);
        } else {
            kept.push(item);
        }
    }
    *items = kept;
    evicted_files
}

/// 保存或复用同内容配置快照
fn record_or_reuse_snapshot_backup(
    backups_dir: &Path,
    client_id: &str,
    target_path: &Path,
    original_bytes: Option<&[u8]>,
    archived_upstreams: Vec<String>,
    server_key: &str,
    kind: SnapshotKind,
) -> ZevanResult<(ClientConfigSnapshot, bool)> {
    let target_display = display_path(target_path);
    let target_key = snapshot_target_key(client_id, &target_display);
    let existed_before = original_bytes.is_some();
    let hash_before = original_bytes.map(sha256_hex);

    let _guard = SNAPSHOT_INDEX_LOCK.lock();
    let mut items = read_snapshot_index(backups_dir)?;

    // 命中同目标同指纹快照时直接复用
    if let Some(existing) = items.iter().rev().find(|snap| {
        snapshot_target_key(&snap.client, &snap.target_path) == target_key
            && snapshot_matches_content(snap, backups_dir, existed_before, hash_before.as_deref())
    }) {
        return Ok((existing.clone(), true));
    }

    let now = Utc::now();
    let ts_str = now.format("%Y%m%dT%H%M%S%.3fZ");
    let short_id = &uuid::Uuid::new_v4().simple().to_string()[..8];
    let snap_id = format!("{client_id}-{ts_str}-{short_id}");

    let (backup_file, sha256_before) = match (original_bytes, hash_before) {
        (Some(bytes), Some(hash)) => {
            let rel = format!("{client_id}/{ts_str}-{short_id}.bak");
            let full = resolve_safe_backup_path(backups_dir, &rel)?;
            atomic_write(&full, bytes)?;
            (Some(rel), Some(hash))
        }
        _ => (None, Some(String::new())),
    };

    let snapshot = ClientConfigSnapshot {
        id: snap_id,
        client: client_id.to_string(),
        target_path: target_display,
        backup_file,
        existed_before,
        sha256_before,
        created_at: now.timestamp_millis(),
        archived_upstreams,
        server_key: server_key.to_string(),
        kind,
    };

    items.push(snapshot.clone());
    let evicted_files = prune_target_snapshots(&mut items, &target_key);
    write_snapshot_index(backups_dir, &items)?;
    for rel in evicted_files {
        remove_unreferenced_backup_file(backups_dir, rel.as_deref(), &items);
    }
    Ok((snapshot, false))
}

struct RemovalSimulation {
    // 是否实际移除了目标键
    changed: bool,
    // 移除后的剩余文件字节
    next_bytes: Option<Vec<u8>>,
}

/// 模拟移除新建文件中的 Zevan 条目
fn simulate_remove_zevan_from_bytes(
    spec: &ClientSpec,
    target_path: &Path,
    bytes: &[u8],
    server_key: &str,
) -> ZevanResult<RemovalSimulation> {
    let text = std::str::from_utf8(bytes).map_err(|e| {
        ZevanError::Validation(format!(
            "目标配置文件不是合法 UTF-8 ({}): {e}",
            target_path.display()
        ))
    })?;

    match spec.format {
        ConfigFormat::Json => {
            let mut root = parse_json_object_or_empty(text, target_path)?;
            let removed = remove_json_key_and_prune(&mut root, spec.container_path, server_key);
            if !removed {
                return Ok(RemovalSimulation {
                    changed: false,
                    next_bytes: Some(bytes.to_vec()),
                });
            }
            if root.is_empty() {
                return Ok(RemovalSimulation {
                    changed: true,
                    next_bytes: None,
                });
            }
            let mut out = serde_json::to_vec_pretty(&JsonValue::Object(root))?;
            out.push(b'\n');
            Ok(RemovalSimulation {
                changed: true,
                next_bytes: Some(out),
            })
        }
        ConfigFormat::CodexToml => {
            let without_bom = text.strip_prefix('\u{feff}').unwrap_or(text);
            let mut doc = without_bom.parse::<DocumentMut>().map_err(|e| {
                ZevanError::Validation(format!(
                    "解析 Codex TOML 失败 ({}): {e}",
                    target_path.display()
                ))
            })?;
            let mut removed = false;
            let mut drop_servers = false;
            if let Some(servers) = doc.get_mut("mcp_servers").and_then(Item::as_table_like_mut) {
                removed = servers.remove(server_key).is_some();
                if servers.is_empty() {
                    drop_servers = true;
                }
            }
            if drop_servers {
                doc.remove("mcp_servers");
            }
            if !removed {
                return Ok(RemovalSimulation {
                    changed: false,
                    next_bytes: Some(bytes.to_vec()),
                });
            }
            if doc.is_empty() {
                return Ok(RemovalSimulation {
                    changed: true,
                    next_bytes: None,
                });
            }
            let mut out = doc.to_string();
            if !out.ends_with('\n') {
                out.push('\n');
            }
            Ok(RemovalSimulation {
                changed: true,
                next_bytes: Some(out.into_bytes()),
            })
        }
    }
}

/// 实时判断快照是否与磁盘一致
fn compute_snapshot_matches_current(snap: &ClientConfigSnapshot, env: &ClientEnv) -> bool {
    let Some(spec) = find_supported_spec(&snap.client) else {
        return false;
    };
    let Ok(target_path) = resolve_whitelisted_path(spec.id, Some(&snap.target_path), env) else {
        return false;
    };

    if snap.existed_before {
        let Some(expected_hash) = snap.sha256_before.as_deref().filter(|h| !h.is_empty()) else {
            return false;
        };
        let Ok(cur_bytes) = fs::read(&target_path) else {
            return false;
        };
        return sha256_hex(&cur_bytes) == expected_hash;
    }

    if !target_path.exists() {
        return true;
    }
    let Ok(cur_bytes) = fs::read(&target_path) else {
        return false;
    };
    simulate_remove_zevan_from_bytes(&spec, &target_path, &cur_bytes, &snap.server_key)
        .is_ok_and(|sim| !sim.changed)
}

/// 安全截断并解码预览文本
fn decode_preview_bytes(bytes: &[u8]) -> (Option<String>, usize, bool, bool) {
    let total = bytes.len();
    let truncated = total > SNAPSHOT_PREVIEW_MAX_BYTES;
    let slice = if truncated {
        &bytes[..SNAPSHOT_PREVIEW_MAX_BYTES]
    } else {
        bytes
    };
    if slice.contains(&0) {
        return (None, total, truncated, true);
    }
    if truncated {
        for trim in 0..=3 {
            let end = slice.len().saturating_sub(trim);
            if let Ok(text) = std::str::from_utf8(&slice[..end]) {
                return (Some(text.to_string()), total, true, false);
            }
        }
        return (None, total, true, true);
    }
    match std::str::from_utf8(slice) {
        Ok(text) => (Some(text.to_string()), total, false, false),
        Err(_) => (None, total, false, true),
    }
}

struct EvaluatedClientMerge {
    // 合并后的目标字节
    next_bytes: Vec<u8>,
    // 本次归档旧服务
    archived: Vec<String>,
    // 合并前后字节是否一致
    unchanged: bool,
}

/// 规范化待归档旧服务名称集合
fn normalize_archive_set(archive_upstreams: &[String]) -> BTreeSet<String> {
    archive_upstreams
        .iter()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .collect()
}

/// 校验并解码目标配置文件文本
fn decode_optional_utf8<'a>(bytes: Option<&'a [u8]>, path: &Path) -> ZevanResult<Option<&'a str>> {
    match bytes {
        Some(raw) => std::str::from_utf8(raw).map(Some).map_err(|e| {
            ZevanError::Validation(format!(
                "目标配置文件不是合法 UTF-8 ({}): {e}",
                path.display()
            ))
        }),
        None => Ok(None),
    }
}

/// 在内存中合并客户端配置并比对字节差异
fn evaluate_client_merge(
    spec: &ClientSpec,
    target_path: &Path,
    existing_bytes: Option<&[u8]>,
    existing_text: Option<&str>,
    mcp_url: &str,
    token: &str,
    archive_set: &BTreeSet<String>,
) -> ZevanResult<EvaluatedClientMerge> {
    let (next_bytes, archived) = match spec.format {
        ConfigFormat::Json => merge_json_client_config(
            spec,
            target_path,
            existing_text,
            mcp_url,
            token,
            archive_set,
        )?,
        ConfigFormat::CodexToml => {
            merge_codex_toml_config(target_path, existing_text, mcp_url, token, archive_set)?
        }
    };
    let unchanged = existing_bytes == Some(next_bytes.as_slice());
    Ok(EvaluatedClientMerge {
        next_bytes,
        archived,
        unchanged,
    })
}

/// 只读预检客户端一键接入变更状态
pub(crate) fn preview_client_config(
    snap: &ConfigSnapshot,
    raw_client: &str,
    target_path_opt: Option<&str>,
    mcp_url: &str,
    token: &str,
    archive_upstreams: &[String],
    env: &ClientEnv,
) -> ZevanResult<PreviewClientResult> {
    let spec = find_supported_spec(raw_client).ok_or_else(|| {
        ZevanError::Validation(format!(
            "客户端 `{raw_client}` 不支持一键写入，请改用配置片段"
        ))
    })?;
    let target_path = resolve_whitelisted_path(spec.id, target_path_opt, env)?;
    let target_lock = acquire_target_file_lock(&target_path);
    let _file_guard = target_lock.lock();

    let archive_set = normalize_archive_set(archive_upstreams);
    let existing_bytes = read_optional_file(&target_path)?;
    let existing_text = decode_optional_utf8(existing_bytes.as_deref(), &target_path)?;
    let evaluated = evaluate_client_merge(
        &spec,
        &target_path,
        existing_bytes.as_deref(),
        existing_text,
        mcp_url,
        token,
        &archive_set,
    )?;

    let (zevan_configured, reusable_old_mcps) = match existing_text {
        Some(text) => {
            let enabled_keys = collect_enabled_upstream_keys(snap);
            probe_text_entries(&spec, &target_path, text, &enabled_keys)
        }
        None => (false, Vec::new()),
    };

    Ok(PreviewClientResult {
        client: spec.id.to_string(),
        target_path: display_path(&target_path),
        file_exists: existing_bytes.is_some(),
        zevan_configured,
        up_to_date: evaluated.unchanged,
        reusable_old_mcps,
    })
}

/// 执行客户端一键接入配置写入
pub(crate) fn apply_client_config(
    backups_dir: &Path,
    raw_client: &str,
    target_path_opt: Option<&str>,
    mcp_url: &str,
    token: &str,
    archive_upstreams: &[String],
    env: &ClientEnv,
) -> ZevanResult<ApplyClientResult> {
    apply_client_config_with_hook(
        backups_dir,
        raw_client,
        target_path_opt,
        mcp_url,
        token,
        archive_upstreams,
        env,
        |_| {},
    )
}

/// 执行带写前校验钩子的一键接入写入
#[allow(clippy::too_many_arguments)]
fn apply_client_config_with_hook<F>(
    backups_dir: &Path,
    raw_client: &str,
    target_path_opt: Option<&str>,
    mcp_url: &str,
    token: &str,
    archive_upstreams: &[String],
    env: &ClientEnv,
    mut before_recheck: F,
) -> ZevanResult<ApplyClientResult>
where
    F: FnMut(usize),
{
    let spec = find_supported_spec(raw_client).ok_or_else(|| {
        ZevanError::Validation(format!(
            "客户端 `{raw_client}` 不支持一键写入，请改用配置片段"
        ))
    })?;
    let target_path = resolve_whitelisted_path(spec.id, target_path_opt, env)?;
    let target_lock = acquire_target_file_lock(&target_path);
    let _file_guard = target_lock.lock();

    let archive_set = normalize_archive_set(archive_upstreams);

    for attempt in 0..MAX_APPLY_CAS_ATTEMPTS {
        let existing_bytes = read_optional_file(&target_path)?;
        let expected_hash = existing_bytes.as_deref().map(sha256_hex);
        let existing_text = decode_optional_utf8(existing_bytes.as_deref(), &target_path)?;
        let evaluated = evaluate_client_merge(
            &spec,
            &target_path,
            existing_bytes.as_deref(),
            existing_text,
            mcp_url,
            token,
            &archive_set,
        )?;

        // 合并后字节无变化时跳过写盘与快照
        if evaluated.unchanged {
            return Ok(ApplyClientResult {
                client: spec.id.to_string(),
                target_path: display_path(&target_path),
                snapshot: None,
                zevan_configured: true,
                archived_upstreams: evaluated.archived,
                unchanged: true,
            });
        }

        // 写前复核目标文件指纹
        before_recheck(attempt);
        let latest_before_snap = read_optional_file(&target_path)?;
        if latest_before_snap.as_deref().map(sha256_hex) != expected_hash {
            continue;
        }

        let (snapshot, _reused) = record_or_reuse_snapshot_backup(
            backups_dir,
            spec.id,
            &target_path,
            existing_bytes.as_deref(),
            evaluated.archived.clone(),
            ZEVAN_SERVER_KEY,
            SnapshotKind::Apply,
        )?;

        // 落盘前再次复核文件指纹
        let latest_before_write = read_optional_file(&target_path)?;
        if latest_before_write.as_deref().map(sha256_hex) != expected_hash {
            continue;
        }

        atomic_write(&target_path, &evaluated.next_bytes)?;

        return Ok(ApplyClientResult {
            client: spec.id.to_string(),
            target_path: display_path(&target_path),
            snapshot: Some(snapshot),
            zevan_configured: true,
            archived_upstreams: evaluated.archived,
            unchanged: false,
        });
    }

    Err(ZevanError::Conflict(format!(
        "目标配置文件在写入期间被外部修改，已中止覆盖，请稍后重试 ({})",
        target_path.display()
    )))
}

/// 列出客户端配置快照并计算当前匹配态
pub(crate) fn list_client_snapshots(
    backups_dir: &Path,
    client_filter: Option<&str>,
    env: &ClientEnv,
) -> ZevanResult<Vec<ClientSnapshotListItem>> {
    let mut items = {
        let _guard = SNAPSHOT_INDEX_LOCK.lock();
        read_snapshot_index(backups_dir)?
    };
    if let Some(raw_client) = client_filter.map(str::trim).filter(|s| !s.is_empty()) {
        let canonical = resolve_preset_client_id(raw_client).unwrap_or(raw_client);
        items.retain(|it| it.client.eq_ignore_ascii_case(canonical));
    }
    // 保留同毫秒写入顺序后整体倒序
    items.reverse();
    items.sort_by_key(|item| std::cmp::Reverse(item.created_at));
    Ok(items
        .into_iter()
        .map(|snapshot| {
            let matches_current = compute_snapshot_matches_current(&snapshot, env);
            ClientSnapshotListItem {
                snapshot,
                matches_current,
            }
        })
        .collect())
}

/// 读取快照备份与当前文件对比内容
pub(crate) fn get_client_snapshot_content(
    backups_dir: &Path,
    snapshot_id: &str,
    env: &ClientEnv,
) -> ZevanResult<SnapshotContentView> {
    let snap = {
        let _guard = SNAPSHOT_INDEX_LOCK.lock();
        read_snapshot_index(backups_dir)?
            .into_iter()
            .find(|s| s.id == snapshot_id)
            .ok_or_else(|| ZevanError::NotFound(format!("未找到配置快照 `{snapshot_id}`")))?
    };

    let spec = find_supported_spec(&snap.client).ok_or_else(|| {
        ZevanError::Validation(format!("不支持查看客户端 `{}` 的快照", snap.client))
    })?;
    let target_path = resolve_whitelisted_path(spec.id, Some(&snap.target_path), env)?;

    let (snapshot_content, snapshot_bytes, snap_trunc, snap_bin) = if snap.existed_before {
        let rel = snap
            .backup_file
            .as_deref()
            .ok_or_else(|| ZevanError::Internal("快照缺少备份文件路径".into()))?;
        let backup_path = resolve_safe_backup_path(backups_dir, rel)?;
        if !backup_path.is_file() {
            return Err(ZevanError::NotFound(format!(
                "快照备份文件缺失 ({})",
                backup_path.display()
            )));
        }
        let bytes = fs::read(&backup_path)?;
        decode_preview_bytes(&bytes)
    } else {
        (None, 0, false, false)
    };

    let current_raw = if target_path.is_file() {
        Some(fs::read(&target_path)?)
    } else {
        None
    };
    let (current_content, current_bytes, cur_trunc, cur_bin) = match current_raw.as_deref() {
        Some(bytes) => decode_preview_bytes(bytes),
        None => (None, 0, false, false),
    };

    let mut preview_trunc = false;
    let mut preview_bin = false;
    let restored_preview_content = if !snap.existed_before {
        match current_raw.as_deref() {
            Some(cur_bytes) => {
                match simulate_remove_zevan_from_bytes(
                    &spec,
                    &target_path,
                    cur_bytes,
                    &snap.server_key,
                ) {
                    Ok(sim) => match sim.next_bytes {
                        Some(next_bytes) => {
                            let (txt, _, t, b) = decode_preview_bytes(&next_bytes);
                            preview_trunc = t;
                            preview_bin = b;
                            txt
                        }
                        None => None,
                    },
                    Err(_) => None,
                }
            }
            None => None,
        }
    } else {
        None
    };

    let matches_current = compute_snapshot_matches_current(&snap, env);

    Ok(SnapshotContentView {
        id: snap.id,
        client: snap.client,
        target_path: display_path(&target_path),
        kind: snap.kind,
        existed_before: snap.existed_before,
        matches_current,
        created_at: snap.created_at,
        archived_upstreams: snap.archived_upstreams,
        snapshot_content,
        current_content,
        restored_preview_content,
        snapshot_bytes,
        current_bytes,
        truncated: snap_trunc || cur_trunc || preview_trunc,
        binary: snap_bin || cur_bin || preview_bin,
    })
}

/// 删除单条快照记录及其备份文件
pub(crate) fn delete_client_snapshot(
    backups_dir: &Path,
    snapshot_id: &str,
) -> ZevanResult<DeleteSnapshotsResult> {
    let _guard = SNAPSHOT_INDEX_LOCK.lock();
    let mut items = read_snapshot_index(backups_dir)?;
    let pos = items
        .iter()
        .position(|s| s.id == snapshot_id)
        .ok_or_else(|| ZevanError::NotFound(format!("未找到配置快照 `{snapshot_id}`")))?;
    let removed = items.remove(pos);
    write_snapshot_index(backups_dir, &items)?;
    remove_unreferenced_backup_file(backups_dir, removed.backup_file.as_deref(), &items);
    Ok(DeleteSnapshotsResult {
        deleted_count: 1,
        id: Some(removed.id),
    })
}

/// 清空全部或指定客户端配置快照
pub(crate) fn clear_client_snapshots(
    backups_dir: &Path,
    client_filter: Option<&str>,
) -> ZevanResult<DeleteSnapshotsResult> {
    let _guard = SNAPSHOT_INDEX_LOCK.lock();
    let items = read_snapshot_index(backups_dir)?;
    let filter_canonical = client_filter
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|raw| resolve_preset_client_id(raw).unwrap_or(raw).to_string());

    let mut removed = Vec::new();
    let mut kept = Vec::new();
    for item in items {
        let should_delete = match filter_canonical.as_deref() {
            Some(target) => item.client.eq_ignore_ascii_case(target),
            None => true,
        };
        if should_delete {
            removed.push(item);
        } else {
            kept.push(item);
        }
    }

    let deleted_count = removed.len();
    write_snapshot_index(backups_dir, &kept)?;
    for old in removed {
        remove_unreferenced_backup_file(backups_dir, old.backup_file.as_deref(), &kept);
    }
    Ok(DeleteSnapshotsResult {
        deleted_count,
        id: None,
    })
}

/// 从新建文件中移除 Zevan 条目
fn remove_zevan_from_created_file(
    spec: &ClientSpec,
    target_path: &Path,
    server_key: &str,
) -> ZevanResult<bool> {
    for _ in 0..MAX_APPLY_CAS_ATTEMPTS {
        let Some(bytes) = read_optional_file(target_path)? else {
            return Ok(false);
        };
        let expected_hash = sha256_hex(&bytes);
        let sim = simulate_remove_zevan_from_bytes(spec, target_path, &bytes, server_key)?;
        if !sim.changed {
            return Ok(false);
        }
        let latest = read_optional_file(target_path)?;
        if latest.as_deref().map(sha256_hex).as_deref() != Some(expected_hash.as_str()) {
            continue;
        }
        return match sim.next_bytes {
            None => {
                fs::remove_file(target_path)?;
                Ok(true)
            }
            Some(out) => {
                atomic_write(target_path, &out)?;
                Ok(false)
            }
        };
    }
    Err(ZevanError::Conflict(format!(
        "目标配置文件在回退期间被外部修改，请稍后重试 ({})",
        target_path.display()
    )))
}

/// 移除嵌套 JSON 服务键并清理空容器
fn remove_json_key_and_prune(
    root: &mut JsonMap<String, JsonValue>,
    container_path: &[&str],
    server_key: &str,
) -> bool {
    match container_path {
        [first] => {
            let mut removed = false;
            let mut prune = false;
            if let Some(obj) = root.get_mut(*first).and_then(JsonValue::as_object_mut) {
                removed = obj.remove(server_key).is_some();
                prune = obj.is_empty();
            }
            if prune {
                root.remove(*first);
            }
            removed
        }
        [first, second] => {
            let mut removed = false;
            let mut prune_first = false;
            if let Some(outer) = root.get_mut(*first).and_then(JsonValue::as_object_mut) {
                let mut prune_second = false;
                if let Some(inner) = outer.get_mut(*second).and_then(JsonValue::as_object_mut) {
                    removed = inner.remove(server_key).is_some();
                    prune_second = inner.is_empty();
                }
                if prune_second {
                    outer.remove(*second);
                }
                prune_first = outer.is_empty();
            }
            if prune_first {
                root.remove(*first);
            }
            removed
        }
        _ => false,
    }
}

/// 按快照记录执行安全回退
pub(crate) fn restore_client_snapshot(
    backups_dir: &Path,
    snapshot_id: &str,
    env: &ClientEnv,
) -> ZevanResult<RestoreSnapshotResult> {
    let target_snap = {
        let _guard = SNAPSHOT_INDEX_LOCK.lock();
        read_snapshot_index(backups_dir)?
            .into_iter()
            .find(|s| s.id == snapshot_id)
            .ok_or_else(|| ZevanError::NotFound(format!("未找到配置快照 `{snapshot_id}`")))?
    };

    let spec = find_supported_spec(&target_snap.client).ok_or_else(|| {
        ZevanError::Validation(format!("不支持回退客户端 `{}` 的快照", target_snap.client))
    })?;
    let target_path = resolve_whitelisted_path(spec.id, Some(&target_snap.target_path), env)?;
    let target_lock = acquire_target_file_lock(&target_path);
    let _file_guard = target_lock.lock();

    // 与当前磁盘一致时跳过回退
    if compute_snapshot_matches_current(&target_snap, env) {
        return Ok(RestoreSnapshotResult {
            restored_id: target_snap.id,
            client: spec.id.to_string(),
            target_path: display_path(&target_path),
            removed_file: false,
            pre_restore_snapshot_id: None,
            already_matched: true,
            reused_existing_backup: false,
            backup_created: false,
        });
    }

    // 预先校验并读取备份内容
    let orig_bytes = if target_snap.existed_before {
        let rel = target_snap
            .backup_file
            .as_deref()
            .ok_or_else(|| ZevanError::Internal("快照缺少备份文件路径".into()))?;
        let backup_path = resolve_safe_backup_path(backups_dir, rel)?;
        if !backup_path.is_file() {
            return Err(ZevanError::NotFound(format!(
                "快照备份文件缺失 ({})",
                backup_path.display()
            )));
        }
        Some(fs::read(&backup_path)?)
    } else {
        None
    };

    // 回退前按内容指纹去重留存保护快照
    let current_bytes_opt = read_optional_file(&target_path)?;
    let (pre_snap, reused) = record_or_reuse_snapshot_backup(
        backups_dir,
        spec.id,
        &target_path,
        current_bytes_opt.as_deref(),
        Vec::new(),
        &target_snap.server_key,
        SnapshotKind::PreRestore,
    )?;

    let removed_file = if let Some(bytes) = orig_bytes {
        atomic_write(&target_path, &bytes)?;
        false
    } else {
        remove_zevan_from_created_file(&spec, &target_path, &target_snap.server_key)?
    };

    Ok(RestoreSnapshotResult {
        restored_id: target_snap.id,
        client: spec.id.to_string(),
        target_path: display_path(&target_path),
        removed_file,
        pre_restore_snapshot_id: Some(pre_snap.id),
        already_matched: false,
        reused_existing_backup: reused,
        backup_created: !reused,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::{
        AppConfig, DataPaths, GlobalManifest, TransportKind, UpstreamDef, save_versioned_json,
    };

    fn mk_temp_env(tag: &str) -> (tempfile::TempDir, ClientEnv, DataPaths) {
        let root = tempfile::Builder::new()
            .prefix(&format!("zevan-cli-setup-{tag}-"))
            .tempdir()
            .unwrap();
        let home_dir = root.path().join("home");
        let app_data_dir = root.path().join("appdata");
        let data_dir = root.path().join("zevan-data");
        fs::create_dir_all(&home_dir).unwrap();
        fs::create_dir_all(&app_data_dir).unwrap();
        let paths = DataPaths::from_root(data_dir);
        paths.ensure_dirs().unwrap();
        (
            root,
            ClientEnv {
                home_dir,
                app_data_dir,
            },
            paths,
        )
    }

    fn mk_http_upstream(enabled: bool) -> UpstreamDef {
        UpstreamDef {
            transport: TransportKind::Http,
            url: Some("http://127.0.0.1:19999/mcp".into()),
            enabled,
            ..Default::default()
        }
    }

    /// 校验 JSON 合并归档与注释剥离
    #[test]
    fn jsonc_merge_preserves_other_keys_archives_selected_and_restores() {
        let (_root, env, paths) = mk_temp_env("jsonc");
        let claude_path = env.home_dir.join(".claude.json");
        let orig = r#"{
  // 已有编辑器主题设置
  "theme": "dark",
  "mcpServers": {
    "github": { "command": "npx", "args": ["-y", "gh-mcp"], },
    "keepme": { "command": "npx", "args": ["-y", "keep-mcp"] },
  },
}
"#;
        fs::write(&claude_path, orig).unwrap();

        // 构造快照校验同名旧服务识别
        let mut global = GlobalManifest::default();
        global
            .upstreams
            .insert("github".into(), mk_http_upstream(true));
        global
            .upstreams
            .insert("disabled-up".into(), mk_http_upstream(false));
        let cfg = AppConfig::generate_default();
        save_versioned_json(&paths.config_file, &paths.backups_dir, "config", None, &cfg).unwrap();
        save_versioned_json(
            &paths.global_file,
            &paths.backups_dir,
            "global",
            None,
            &global,
        )
        .unwrap();
        let snap = ConfigSnapshot::load_strict(&paths).unwrap();

        let statuses = probe_all_clients_status(&snap, &env);
        let claude = statuses.iter().find(|s| s.client == "claude-code").unwrap();
        assert!(claude.supported);
        assert!(claude.file_exists);
        assert!(!claude.zevan_configured);
        assert_eq!(claude.reusable_old_mcps, vec!["github".to_string()]);

        // 归档 github 并保留其余配置项
        let applied = apply_client_config(
            &paths.backups_dir,
            "claude-code",
            None,
            "http://127.0.0.1:18765/gateway",
            "zv_ent_test_token_1234",
            &["github".into()],
            &env,
        )
        .unwrap();
        let applied_snap = applied.snapshot.as_ref().unwrap();
        assert!(applied_snap.existed_before);
        assert_eq!(applied.archived_upstreams, vec!["github".to_string()]);

        let updated: JsonValue =
            serde_json::from_str(&fs::read_to_string(&claude_path).unwrap()).unwrap();
        assert_eq!(updated["theme"], "dark");
        assert!(updated["mcpServers"].get("github").is_none());
        assert!(updated["mcpServers"].get("keepme").is_some());
        assert_eq!(
            updated["mcpServers"]["zevan"]["url"],
            "http://127.0.0.1:18765/gateway"
        );
        assert_eq!(
            updated["mcpServers"]["zevan"]["headers"]["Authorization"],
            "Bearer zv_ent_test_token_1234"
        );

        // 回退快照应按原字节精确还原
        let restored = restore_client_snapshot(&paths.backups_dir, &applied_snap.id, &env).unwrap();
        assert!(!restored.removed_file);
        assert!(restored.pre_restore_snapshot_id.is_some());
        assert_eq!(fs::read_to_string(&claude_path).unwrap(), orig);
    }

    /// 校验 Codex TOML 读写与回退
    #[test]
    fn codex_toml_preserves_comments_and_other_sections() {
        let (_root, env, paths) = mk_temp_env("codex");
        let codex_path = env.home_dir.join(".codex").join("config.toml");
        fs::create_dir_all(codex_path.parent().unwrap()).unwrap();
        let orig = r#"# 顶部自定义注释
model = "o3"

# 已有服务说明
[mcp_servers.old_svc]
command = "npx"

[mcp_servers.keep_svc]
command = "uvx"
"#;
        fs::write(&codex_path, orig).unwrap();

        let applied = apply_client_config(
            &paths.backups_dir,
            "codex",
            None,
            "http://127.0.0.1:18765/gateway",
            "zv_ent_codex_9999",
            &["old_svc".into()],
            &env,
        )
        .unwrap();

        let text = fs::read_to_string(&codex_path).unwrap();
        assert!(text.contains("# 顶部自定义注释"));
        assert!(text.contains("model = \"o3\""));
        assert!(text.contains("[mcp_servers.keep_svc]"));
        assert!(!text.contains("[mcp_servers.old_svc]"));
        assert!(text.contains("[mcp_servers.zevan]"));
        assert!(text.contains("Bearer zv_ent_codex_9999"));

        let _ = restore_client_snapshot(
            &paths.backups_dir,
            &applied.snapshot.as_ref().unwrap().id,
            &env,
        )
        .unwrap();
        assert_eq!(fs::read_to_string(&codex_path).unwrap(), orig);
    }

    /// 校验路径白名单与防越权写入
    #[test]
    fn target_path_whitelist_rejects_arbitrary_paths() {
        let (root, env, paths) = mk_temp_env("whitelist");
        let evil = root.path().join("evil.json").to_string_lossy().to_string();
        let err = apply_client_config(
            &paths.backups_dir,
            "cursor",
            Some(&evil),
            "http://127.0.0.1:18765/gateway",
            "zv_ent_cursor_1234",
            &[],
            &env,
        )
        .unwrap_err();
        assert!(matches!(err, ZevanError::Validation(_)));
        assert!(!Path::new(&evil).exists());

        // 目录穿越同样被拦截
        let traversal = format!("{}/../outside.json", display_path(&env.home_dir));
        let err2 = apply_client_config(
            &paths.backups_dir,
            "cursor",
            Some(&traversal),
            "http://127.0.0.1:18765/gateway",
            "zv_ent_cursor_1234",
            &[],
            &env,
        )
        .unwrap_err();
        assert!(matches!(err2, ZevanError::Validation(_)));
    }

    /// 校验首次新建文件回退与备份隔离
    #[test]
    fn restore_newly_created_file_deletes_empty_and_keeps_extra_keys() {
        let (_root, env, paths) = mk_temp_env("created");
        let zcode_path = env.home_dir.join(".zcode").join("cli").join("config.json");
        assert!(!zcode_path.exists());

        // 首次写入新建文件
        let applied1 = apply_client_config(
            &paths.backups_dir,
            "zcode",
            None,
            "http://127.0.0.1:18765/gateway",
            "zv_ent_zcode_1111",
            &[],
            &env,
        )
        .unwrap();
        let applied1_snap = applied1.snapshot.as_ref().unwrap();
        assert!(!applied1_snap.existed_before);
        assert!(zcode_path.exists());

        // 若无其他配置则回退时删除新建文件
        let res1 = restore_client_snapshot(&paths.backups_dir, &applied1_snap.id, &env).unwrap();
        assert!(res1.removed_file);
        assert!(!zcode_path.exists());

        // 含其他键时回退仅移除 zevan 条目
        let applied2 = apply_client_config(
            &paths.backups_dir,
            "zcode",
            None,
            "http://127.0.0.1:18765/gateway",
            "zv_ent_zcode_2222",
            &[],
            &env,
        )
        .unwrap();
        let mut doc: JsonValue =
            serde_json::from_str(&fs::read_to_string(&zcode_path).unwrap()).unwrap();
        doc["editor"] = json!("vim");
        fs::write(&zcode_path, serde_json::to_vec_pretty(&doc).unwrap()).unwrap();

        let res2 = restore_client_snapshot(
            &paths.backups_dir,
            &applied2.snapshot.as_ref().unwrap().id,
            &env,
        )
        .unwrap();
        assert!(!res2.removed_file);
        assert!(zcode_path.exists());
        let after: JsonValue =
            serde_json::from_str(&fs::read_to_string(&zcode_path).unwrap()).unwrap();
        assert_eq!(after["editor"], "vim");
        assert!(after.get("mcp").is_none());

        // 校验与配置备份互不干扰
        let cfg = AppConfig::generate_default();
        for _ in 0..25 {
            save_versioned_json(&paths.config_file, &paths.backups_dir, "config", None, &cfg)
                .unwrap();
        }
        let snaps = list_client_snapshots(&paths.backups_dir, Some("zcode"), &env).unwrap();
        assert!(snaps.len() >= 2);
        assert!(snapshot_index_path(&paths.backups_dir).exists());
    }

    /// 校验跳过自身入口与多路径探测
    #[test]
    fn skips_self_gateway_entries_and_detects_trae_candidates() {
        let (_root, env, paths) = mk_temp_env("self-skip");
        let trae_cn = env
            .app_data_dir
            .join("Trae CN")
            .join("User")
            .join("mcp.json");
        fs::create_dir_all(trae_cn.parent().unwrap()).unwrap();
        fs::write(
            &trae_cn,
            r#"{
  "mcpServers": {
    "zevan": { "url": "http://127.0.0.1:18765/gateway" },
    "zevan-gateway": { "url": "http://localhost:18765/gateway" },
    "my-local-gw": { "url": "http://127.0.0.1:18765/gateway?project=demo" },
    "github": { "command": "npx" }
  }
}"#,
        )
        .unwrap();

        let mut global = GlobalManifest::default();
        global
            .upstreams
            .insert("github".into(), mk_http_upstream(true));
        global
            .upstreams
            .insert("zevan-gateway".into(), mk_http_upstream(true));
        global
            .upstreams
            .insert("my-local-gw".into(), mk_http_upstream(true));
        let cfg = AppConfig::generate_default();
        save_versioned_json(&paths.config_file, &paths.backups_dir, "config", None, &cfg).unwrap();
        save_versioned_json(
            &paths.global_file,
            &paths.backups_dir,
            "global",
            None,
            &global,
        )
        .unwrap();
        let snap = ConfigSnapshot::load_strict(&paths).unwrap();

        let statuses = probe_all_clients_status(&snap, &env);
        let trae = statuses.iter().find(|s| s.client == "trae").unwrap();
        assert!(trae.supported);
        assert!(trae.zevan_configured);
        assert_eq!(trae.candidate_paths.len(), 2);
        assert_eq!(
            trae.default_path.as_deref(),
            Some(display_path(&trae_cn).as_str())
        );
        assert_eq!(trae.reusable_old_mcps, vec!["github".to_string()]);

        // 校验第二梯队不支持一键写入
        for unsupported in ["dsh", "cline", "zed"] {
            let item = statuses.iter().find(|s| s.client == unsupported).unwrap();
            assert!(!item.supported);
        }

        // 校验缺失备份文件时不写多余预恢复快照
        let missing_applied = apply_client_config(
            &paths.backups_dir,
            "trae",
            None,
            "http://127.0.0.1:18765/gateway",
            "zv_ent_trae_missing_1234",
            &[],
            &env,
        )
        .unwrap();
        let missing_snap = missing_applied.snapshot.as_ref().unwrap();
        let bak_rel = missing_snap.backup_file.as_deref().unwrap();
        fs::remove_file(client_backups_root(&paths.backups_dir).join(bak_rel)).unwrap();
        let before_count = list_client_snapshots(&paths.backups_dir, Some("trae"), &env)
            .unwrap()
            .len();
        let restore_err =
            restore_client_snapshot(&paths.backups_dir, &missing_snap.id, &env).unwrap_err();
        assert!(matches!(restore_err, ZevanError::NotFound(_)));
        let after_count = list_client_snapshots(&paths.backups_dir, Some("trae"), &env)
            .unwrap()
            .len();
        assert_eq!(before_count, after_count);
    }

    /// 校验反复互切回退不膨胀与空回退跳过
    #[test]
    fn restore_ping_pong_stays_at_two_and_skips_already_matched() {
        let (_root, env, paths) = mk_temp_env("pingpong");
        let claude_path = env.home_dir.join(".claude.json");
        let state_a = "{\n  \"theme\": \"light\",\n  \"mcpServers\": {\n    \"demo\": { \"command\": \"npx\" }\n  }\n}\n";
        fs::write(&claude_path, state_a).unwrap();

        let applied = apply_client_config(
            &paths.backups_dir,
            "claude-code",
            None,
            "http://127.0.0.1:18765/gateway",
            "zv_ent_pingpong_1234",
            &[],
            &env,
        )
        .unwrap();
        let applied_snap = applied.snapshot.as_ref().unwrap();
        let state_b = fs::read_to_string(&claude_path).unwrap();
        assert_ne!(state_a, state_b);
        assert_eq!(applied_snap.kind, SnapshotKind::Apply);
        assert_eq!(
            list_client_snapshots(&paths.backups_dir, Some("claude-code"), &env)
                .unwrap()
                .len(),
            1
        );

        // 第 1 次回退 A：新建 B 的保护快照
        let r1 = restore_client_snapshot(&paths.backups_dir, &applied_snap.id, &env).unwrap();
        assert!(!r1.already_matched);
        assert!(!r1.reused_existing_backup);
        assert!(r1.backup_created);
        let snap_b_id = r1.pre_restore_snapshot_id.clone().unwrap();
        assert_eq!(fs::read_to_string(&claude_path).unwrap(), state_a);

        // 连续互切 4 次并验证快照总数恒为 2
        let r2 = restore_client_snapshot(&paths.backups_dir, &snap_b_id, &env).unwrap();
        assert!(!r2.already_matched);
        assert!(r2.reused_existing_backup);
        assert!(!r2.backup_created);
        assert_eq!(fs::read_to_string(&claude_path).unwrap(), state_b);

        let r3 = restore_client_snapshot(&paths.backups_dir, &applied_snap.id, &env).unwrap();
        assert!(r3.reused_existing_backup);
        assert!(!r3.backup_created);
        assert_eq!(fs::read_to_string(&claude_path).unwrap(), state_a);

        let r4 = restore_client_snapshot(&paths.backups_dir, &snap_b_id, &env).unwrap();
        assert!(r4.reused_existing_backup);
        assert!(!r4.backup_created);
        assert_eq!(fs::read_to_string(&claude_path).unwrap(), state_b);

        let snaps = list_client_snapshots(&paths.backups_dir, Some("claude-code"), &env).unwrap();
        assert_eq!(snaps.len(), 2);
        let snap_b = snaps.iter().find(|s| s.snapshot.id == snap_b_id).unwrap();
        let snap_a = snaps
            .iter()
            .find(|s| s.snapshot.id == applied_snap.id)
            .unwrap();
        assert_eq!(snap_b.snapshot.kind, SnapshotKind::PreRestore);
        assert!(snap_b.matches_current);
        assert!(!snap_a.matches_current);

        // 已一致快照回退时直接跳过不写新备份
        let noop = restore_client_snapshot(&paths.backups_dir, &snap_b_id, &env).unwrap();
        assert!(noop.already_matched);
        assert!(!noop.reused_existing_backup);
        assert!(!noop.backup_created);
        assert!(noop.pre_restore_snapshot_id.is_none());
        assert_eq!(
            list_client_snapshots(&paths.backups_dir, Some("claude-code"), &env)
                .unwrap()
                .len(),
            2
        );
    }

    /// 校验单目标超过十份自动裁剪旧快照与备份
    #[test]
    fn rolling_cap_prunes_oldest_snapshots_and_bak_files() {
        let (_root, env, paths) = mk_temp_env("cap10");
        let cursor_path = env.home_dir.join(".cursor").join("mcp.json");
        fs::create_dir_all(cursor_path.parent().unwrap()).unwrap();

        let mut created_baks = Vec::new();
        for idx in 0..12usize {
            let content = format!("{{\n  \"rev\": {idx},\n  \"mcpServers\": {{}}\n}}\n");
            fs::write(&cursor_path, &content).unwrap();
            let res = apply_client_config(
                &paths.backups_dir,
                "cursor",
                None,
                "http://127.0.0.1:18765/gateway",
                &format!("zv_ent_cap_{idx}"),
                &[],
                &env,
            )
            .unwrap();
            created_baks.push(res.snapshot.unwrap().backup_file.unwrap());
            std::thread::sleep(std::time::Duration::from_millis(2));
        }

        let snaps = list_client_snapshots(&paths.backups_dir, Some("cursor"), &env).unwrap();
        assert_eq!(snaps.len(), MAX_SNAPSHOTS_PER_TARGET);

        // 校验最旧两份备份已删且保留最新十份
        for rel in &created_baks[0..2] {
            assert!(!client_backups_root(&paths.backups_dir).join(rel).exists());
        }
        for rel in &created_baks[2..12] {
            assert!(client_backups_root(&paths.backups_dir).join(rel).is_file());
        }
    }

    /// 校验首次新建快照匹配态与预期回退预览
    #[test]
    fn newly_created_snapshot_matches_current_and_restored_preview() {
        let (_root, env, paths) = mk_temp_env("new-preview");
        let zcode_path = env.home_dir.join(".zcode").join("cli").join("config.json");

        let applied = apply_client_config(
            &paths.backups_dir,
            "zcode",
            None,
            "http://127.0.0.1:18765/gateway",
            "zv_ent_zcode_prev_1",
            &[],
            &env,
        )
        .unwrap();
        let applied_snap = applied.snapshot.as_ref().unwrap();
        assert!(!applied_snap.existed_before);
        assert_eq!(applied_snap.sha256_before.as_deref(), Some(""));

        // 仅含接入项时不匹配且预期删文件
        let view1 =
            get_client_snapshot_content(&paths.backups_dir, &applied_snap.id, &env).unwrap();
        assert!(!view1.matches_current);
        assert!(view1.snapshot_content.is_none());
        assert!(view1.current_content.is_some());
        assert!(view1.restored_preview_content.is_none());

        // 追加其他键后预期预览保留其余配置
        let mut doc: JsonValue =
            serde_json::from_str(&fs::read_to_string(&zcode_path).unwrap()).unwrap();
        doc["editor"] = json!("zed");
        fs::write(&zcode_path, serde_json::to_vec_pretty(&doc).unwrap()).unwrap();

        let view2 =
            get_client_snapshot_content(&paths.backups_dir, &applied_snap.id, &env).unwrap();
        assert!(!view2.matches_current);
        let preview = view2.restored_preview_content.unwrap();
        assert!(preview.contains("\"editor\": \"zed\""));
        assert!(!preview.contains("\"zevan\""));

        // 移除接入项后视为与新建前状态一致
        fs::write(&zcode_path, "{\n  \"editor\": \"zed\"\n}\n").unwrap();
        let view3 =
            get_client_snapshot_content(&paths.backups_dir, &applied_snap.id, &env).unwrap();
        assert!(view3.matches_current);
    }

    /// 校验单条删除与按客户端或全量清空隔离
    #[test]
    fn delete_and_clear_snapshots_never_touch_client_configs() {
        let (_root, env, paths) = mk_temp_env("del-clear");
        let claude_path = env.home_dir.join(".claude.json");
        let cursor_path = env.home_dir.join(".cursor").join("mcp.json");
        fs::create_dir_all(cursor_path.parent().unwrap()).unwrap();
        fs::write(&claude_path, "{\"theme\":\"a\"}\n").unwrap();
        fs::write(
            &cursor_path,
            "{\"mcpServers\":{\"x\":{\"command\":\"npx\"}}}\n",
        )
        .unwrap();

        let c1 = apply_client_config(
            &paths.backups_dir,
            "claude-code",
            None,
            "http://127.0.0.1:18765/gateway",
            "zv_ent_del_1",
            &[],
            &env,
        )
        .unwrap();
        fs::write(&claude_path, "{\"theme\":\"b\"}\n").unwrap();
        let c2 = apply_client_config(
            &paths.backups_dir,
            "claude-code",
            None,
            "http://127.0.0.1:18765/gateway",
            "zv_ent_del_2",
            &[],
            &env,
        )
        .unwrap();
        let k1 = apply_client_config(
            &paths.backups_dir,
            "cursor",
            None,
            "http://127.0.0.1:18765/gateway",
            "zv_ent_del_3",
            &[],
            &env,
        )
        .unwrap();

        let claude_after_apply = fs::read_to_string(&claude_path).unwrap();
        let cursor_after_apply = fs::read_to_string(&cursor_path).unwrap();

        let c1_snap = c1.snapshot.unwrap();
        let c2_snap = c2.snapshot.unwrap();
        let k1_snap = k1.snapshot.unwrap();

        // 单条删除仅移除对应记录与物理 .bak
        let del1 = delete_client_snapshot(&paths.backups_dir, &c1_snap.id).unwrap();
        assert_eq!(del1.deleted_count, 1);
        assert!(
            !client_backups_root(&paths.backups_dir)
                .join(c1_snap.backup_file.unwrap())
                .exists()
        );
        assert!(matches!(
            delete_client_snapshot(&paths.backups_dir, &c1_snap.id),
            Err(ZevanError::NotFound(_))
        ));

        // 按客户端清空仅删除目标客户端快照
        let clr_claude = clear_client_snapshots(&paths.backups_dir, Some("claude-code")).unwrap();
        assert_eq!(clr_claude.deleted_count, 1);
        assert!(
            !client_backups_root(&paths.backups_dir)
                .join(c2_snap.backup_file.unwrap())
                .exists()
        );
        assert_eq!(
            list_client_snapshots(&paths.backups_dir, None, &env)
                .unwrap()
                .len(),
            1
        );

        // 全量清空剩余快照
        let clr_all = clear_client_snapshots(&paths.backups_dir, None).unwrap();
        assert_eq!(clr_all.deleted_count, 1);
        assert!(
            !client_backups_root(&paths.backups_dir)
                .join(k1_snap.backup_file.unwrap())
                .exists()
        );
        assert!(
            list_client_snapshots(&paths.backups_dir, None, &env)
                .unwrap()
                .is_empty()
        );

        // 客户端真实配置文件必须完好无损
        assert_eq!(
            fs::read_to_string(&claude_path).unwrap(),
            claude_after_apply
        );
        assert_eq!(
            fs::read_to_string(&cursor_path).unwrap(),
            cursor_after_apply
        );
    }

    /// 校验内容读取截断二进制降级与路径防穿越
    #[test]
    fn snapshot_content_handles_truncation_binary_and_path_traversal() {
        let (_root, env, paths) = mk_temp_env("content-guard");
        let cursor_path = env.home_dir.join(".cursor").join("mcp.json");
        fs::create_dir_all(cursor_path.parent().unwrap()).unwrap();

        // 构造超上限大文件验证安全截断
        let padding = "x".repeat(SNAPSHOT_PREVIEW_MAX_BYTES + 4096);
        let huge_json = format!("{{\"note\":\"{padding}\",\"mcpServers\":{{}}}}\n");
        fs::write(&cursor_path, &huge_json).unwrap();
        let applied = apply_client_config(
            &paths.backups_dir,
            "cursor",
            None,
            "http://127.0.0.1:18765/gateway",
            "zv_ent_huge_1",
            &[],
            &env,
        )
        .unwrap();

        let applied_snap = applied.snapshot.as_ref().unwrap();
        let view = get_client_snapshot_content(&paths.backups_dir, &applied_snap.id, &env).unwrap();
        assert!(view.truncated);
        assert!(!view.binary);
        assert!(view.snapshot_bytes > SNAPSHOT_PREVIEW_MAX_BYTES);
        assert!(view.snapshot_content.unwrap().len() <= SNAPSHOT_PREVIEW_MAX_BYTES);

        // 构造二进制备份验证安全降级预览
        let bin_bak = client_backups_root(&paths.backups_dir)
            .join(applied_snap.backup_file.as_deref().unwrap());
        fs::write(&bin_bak, [0u8, 159, 146, 150]).unwrap();
        let bin_view =
            get_client_snapshot_content(&paths.backups_dir, &applied_snap.id, &env).unwrap();
        assert!(bin_view.binary);
        assert!(bin_view.snapshot_content.is_none());

        // 构造含路径穿越的恶意索引条目验证拦截
        let idx_path = snapshot_index_path(&paths.backups_dir);
        let evil_idx = json!([{
            "id": "evil-snap",
            "client": "cursor",
            "targetPath": display_path(&cursor_path),
            "backupFile": "../../outside.txt",
            "existedBefore": true,
            "sha256Before": "deadbeef",
            "createdAt": 1700000000001i64,
            "archivedUpstreams": [],
            "serverKey": "zevan",
            "kind": "apply"
        }]);
        fs::write(&idx_path, serde_json::to_vec_pretty(&evil_idx).unwrap()).unwrap();
        let err = get_client_snapshot_content(&paths.backups_dir, "evil-snap", &env).unwrap_err();
        assert!(matches!(err, ZevanError::Validation(_)));
    }

    /// 校验 JSON 保序与重复写入幂等
    #[test]
    fn apply_preserves_json_key_order_and_skips_unchanged_reapply() {
        let (_root, env, paths) = mk_temp_env("key-order");
        let claude_path = env.home_dir.join(".claude.json");
        let orig = r#"{
  "theme": "dark",
  "numStartups": 42,
  "mcpServers": {
    "zeta-image": {
      "type": "stdio",
      "command": "npx",
      "args": [
        "-y",
        "zeta-image-mcp"
      ],
      "env": {
        "MODE": "fast"
      }
    },
    "chrome-devtools": {
      "command": "cmd",
      "args": [
        "/c",
        "npx",
        "-y",
        "chrome-devtools-mcp@latest"
      ]
    }
  },
  "projects": {
    "/demo": {
      "hasTrustDialogAccepted": true
    }
  }
}
"#;
        fs::write(&claude_path, orig).unwrap();

        let applied = apply_client_config(
            &paths.backups_dir,
            "claude-code",
            None,
            "http://127.0.0.1:18765/gateway",
            "zv_ent_order_1234",
            &[],
            &env,
        )
        .unwrap();
        assert!(!applied.unchanged);
        assert!(applied.snapshot.is_some());

        let after = fs::read_to_string(&claude_path).unwrap();

        // 顶层键顺序保持原样不按字母重排
        let pos_theme = after.find("\"theme\"").unwrap();
        let pos_startups = after.find("\"numStartups\"").unwrap();
        let pos_servers = after.find("\"mcpServers\"").unwrap();
        let pos_projects = after.find("\"projects\"").unwrap();
        assert!(pos_theme < pos_startups);
        assert!(pos_startups < pos_servers);
        assert!(pos_servers < pos_projects);

        // 服务项保持原始顺序不变
        let pos_zeta = after.find("\"zeta-image\"").unwrap();
        let pos_chrome = after.find("\"chrome-devtools\"").unwrap();
        let pos_zevan = after.find("\"zevan\"").unwrap();
        assert!(pos_zeta < pos_chrome);
        assert!(pos_chrome < pos_zevan);

        // 校验无关服务内部字段序
        let zeta_slice = &after[pos_zeta..pos_chrome];
        let m_type = zeta_slice.find("\"type\"").unwrap();
        let m_cmd = zeta_slice.find("\"command\"").unwrap();
        let m_args = zeta_slice.find("\"args\"").unwrap();
        let m_env = zeta_slice.find("\"env\"").unwrap();
        assert!(m_type < m_cmd);
        assert!(m_cmd < m_args);
        assert!(m_args < m_env);

        // 校验新增服务可读字段序
        let zevan_slice = &after[pos_zevan..pos_projects];
        let r_type = zevan_slice.find("\"type\"").unwrap();
        let r_url = zevan_slice.find("\"url\"").unwrap();
        let r_headers = zevan_slice.find("\"headers\"").unwrap();
        assert!(r_type < r_url);
        assert!(r_url < r_headers);

        // 重复写入完全一致配置时跳过写盘与快照
        let applied2 = apply_client_config(
            &paths.backups_dir,
            "claude-code",
            None,
            "http://127.0.0.1:18765/gateway",
            "zv_ent_order_1234",
            &[],
            &env,
        )
        .unwrap();
        assert!(applied2.unchanged);
        assert!(applied2.snapshot.is_none());
        assert_eq!(fs::read_to_string(&claude_path).unwrap(), after);
        assert_eq!(
            list_client_snapshots(&paths.backups_dir, Some("claude-code"), &env)
                .unwrap()
                .len(),
            1
        );
    }

    /// 校验外部并发改写重试与冲突中止
    #[test]
    fn apply_retries_on_concurrent_external_edit_and_aborts_on_persistent_conflict() {
        let (_root, env, paths) = mk_temp_env("cas-retry");
        let claude_path = env.home_dir.join(".claude.json");
        fs::write(
            &claude_path,
            "{\n  \"theme\": \"dark\",\n  \"mcpServers\": {}\n}\n",
        )
        .unwrap();

        // 触发单次外部并发改写并验证合并
        let path_for_hook = claude_path.clone();
        let res = apply_client_config_with_hook(
            &paths.backups_dir,
            "claude-code",
            None,
            "http://127.0.0.1:18765/gateway",
            "zv_ent_cas_1234",
            &[],
            &env,
            move |attempt| {
                if attempt == 0 {
                    fs::write(
                        &path_for_hook,
                        "{\n  \"theme\": \"light\",\n  \"clientExtra\": 42,\n  \"mcpServers\": {}\n}\n",
                    )
                    .unwrap();
                }
            },
        )
        .unwrap();
        assert!(!res.unchanged);
        let snap = res.snapshot.expect("snapshot recorded");
        let final_doc: JsonValue =
            serde_json::from_str(&fs::read_to_string(&claude_path).unwrap()).unwrap();
        assert_eq!(final_doc["theme"], "light");
        assert_eq!(final_doc["clientExtra"], 42);
        assert_eq!(
            final_doc["mcpServers"]["zevan"]["url"],
            "http://127.0.0.1:18765/gateway"
        );

        // 校验快照备份文件权限
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let bak_rel = snap.backup_file.as_deref().unwrap();
            let bak_path = resolve_safe_backup_path(&paths.backups_dir, bak_rel).unwrap();
            let mode = fs::metadata(&bak_path).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o600);
        }
        #[cfg(not(unix))]
        let _ = snap;

        // 触发持续并发冲突并校验报错
        let path_for_conflict = claude_path.clone();
        let err = apply_client_config_with_hook(
            &paths.backups_dir,
            "claude-code",
            None,
            "http://127.0.0.1:18765/gateway",
            "zv_ent_cas_9999",
            &[],
            &env,
            move |attempt| {
                let body = format!(
                    "{{\n  \"theme\": \"light\",\n  \"externalSeq\": {attempt},\n  \"mcpServers\": {{}}\n}}\n"
                );
                fs::write(&path_for_conflict, body).unwrap();
            },
        )
        .unwrap_err();
        assert!(
            matches!(err, ZevanError::Conflict(_)),
            "expected Conflict error, got: {err:?}"
        );
        let preserved: JsonValue =
            serde_json::from_str(&fs::read_to_string(&claude_path).unwrap()).unwrap();
        assert_eq!(preserved["externalSeq"], MAX_APPLY_CAS_ATTEMPTS - 1);
        assert!(preserved["mcpServers"]["zevan"].is_null());
    }

    /// 校验同目标文件并发写入与回退串行化
    #[test]
    fn concurrent_apply_and_restore_serialize_per_target_path() {
        let (_root, env, paths) = mk_temp_env("concurrent-lock");
        let claude_path = env.home_dir.join(".claude.json");
        fs::write(
            &claude_path,
            "{\n  \"theme\": \"dark\",\n  \"mcpServers\": {}\n}\n",
        )
        .unwrap();

        let first = apply_client_config(
            &paths.backups_dir,
            "claude-code",
            None,
            "http://127.0.0.1:18765/gateway",
            "zv_ent_init_0001",
            &[],
            &env,
        )
        .unwrap();
        let snap_id = first.snapshot.unwrap().id;

        let mut handles = Vec::new();
        for idx in 0..4usize {
            let bdir = paths.backups_dir.clone();
            let e = env.clone();
            let sid = snap_id.clone();
            handles.push(std::thread::spawn(move || {
                if idx % 2 == 0 {
                    apply_client_config(
                        &bdir,
                        "claude-code",
                        None,
                        "http://127.0.0.1:18765/gateway",
                        &format!("zv_ent_conc_{idx}"),
                        &[],
                        &e,
                    )
                    .map(|_| ())
                } else {
                    restore_client_snapshot(&bdir, &sid, &e).map(|_| ())
                }
            }));
        }
        for handle in handles {
            handle.join().unwrap().unwrap();
        }

        let parsed: JsonValue =
            serde_json::from_str(&fs::read_to_string(&claude_path).unwrap()).unwrap();
        assert_eq!(parsed["theme"], "dark");
    }

    /// 校验只读预检各场景判定且不修改磁盘与快照
    #[test]
    fn preview_client_config_evaluates_all_states_without_mutating_disk_or_snapshots() {
        let (root, env, paths) = mk_temp_env("preview");
        let mut global = GlobalManifest::default();
        global
            .upstreams
            .insert("github".into(), mk_http_upstream(true));
        let cfg = AppConfig::generate_default();
        save_versioned_json(&paths.config_file, &paths.backups_dir, "config", None, &cfg).unwrap();
        save_versioned_json(
            &paths.global_file,
            &paths.backups_dir,
            "global",
            None,
            &global,
        )
        .unwrap();
        let snap = ConfigSnapshot::load_strict(&paths).unwrap();

        let claude_path = env.home_dir.join(".claude.json");
        let gateway_url = "http://127.0.0.1:18765/gateway";
        let token_a = "zv_ent_preview_aaa1";
        let token_b = "zv_ent_preview_bbb2";

        // 目标文件不存在时判定非最新且不写盘
        let missing =
            preview_client_config(&snap, "claude-code", None, gateway_url, token_a, &[], &env)
                .unwrap();
        assert_eq!(missing.client, "claude-code");
        assert_eq!(missing.target_path, display_path(&claude_path));
        assert!(!missing.file_exists);
        assert!(!missing.zevan_configured);
        assert!(!missing.up_to_date);
        assert!(missing.reusable_old_mcps.is_empty());
        assert!(!claude_path.exists());
        assert!(!client_backups_root(&paths.backups_dir).exists());

        // 写入后逐字节一致且无待归档旧项时判定已是最新
        let applied = apply_client_config(
            &paths.backups_dir,
            "claude-code",
            None,
            gateway_url,
            token_a,
            &[],
            &env,
        )
        .unwrap();
        assert!(!applied.unchanged);
        let snap_count_after_apply = list_client_snapshots(&paths.backups_dir, None, &env)
            .unwrap()
            .len();
        assert_eq!(snap_count_after_apply, 1);

        let bytes_before = fs::read(&claude_path).unwrap();
        let mtime_before = fs::metadata(&claude_path).unwrap().modified().unwrap();
        std::thread::sleep(std::time::Duration::from_millis(25));

        let synced =
            preview_client_config(&snap, "claude-code", None, gateway_url, token_a, &[], &env)
                .unwrap();
        assert!(synced.file_exists);
        assert!(synced.zevan_configured);
        assert!(synced.up_to_date);
        assert!(synced.reusable_old_mcps.is_empty());

        // 令牌或网关地址变化时判定非最新
        let diff_token =
            preview_client_config(&snap, "claude-code", None, gateway_url, token_b, &[], &env)
                .unwrap();
        assert!(diff_token.file_exists);
        assert!(diff_token.zevan_configured);
        assert!(!diff_token.up_to_date);

        let diff_url = preview_client_config(
            &snap,
            "claude-code",
            None,
            "http://127.0.0.1:19999/gateway",
            token_a,
            &[],
            &env,
        )
        .unwrap();
        assert!(!diff_url.up_to_date);

        // 验证多次预检后文件字节、修改时间与快照数量保持原样
        assert_eq!(fs::read(&claude_path).unwrap(), bytes_before);
        assert_eq!(
            fs::metadata(&claude_path).unwrap().modified().unwrap(),
            mtime_before
        );
        assert_eq!(
            list_client_snapshots(&paths.backups_dir, None, &env)
                .unwrap()
                .len(),
            snap_count_after_apply
        );

        // 选中待归档旧散装服务时判定非最新
        let cursor_path = env.home_dir.join(".cursor").join("mcp.json");
        fs::create_dir_all(cursor_path.parent().unwrap()).unwrap();
        let cursor_json = serde_json::to_string_pretty(&json!({
            "mcpServers": {
                "github": { "command": "npx", "args": ["-y", "gh-mcp"] },
                "zevan": {
                    "url": gateway_url,
                    "headers": {
                        "Authorization": format!("Bearer {token_a}")
                    }
                }
            }
        }))
        .unwrap()
            + "\n";
        fs::write(&cursor_path, &cursor_json).unwrap();
        let cursor_mtime = fs::metadata(&cursor_path).unwrap().modified().unwrap();
        std::thread::sleep(std::time::Duration::from_millis(25));

        let with_archive = preview_client_config(
            &snap,
            "cursor",
            None,
            gateway_url,
            token_a,
            &["github".into()],
            &env,
        )
        .unwrap();
        assert!(with_archive.file_exists);
        assert!(with_archive.zevan_configured);
        assert!(!with_archive.up_to_date);
        assert_eq!(with_archive.reusable_old_mcps, vec!["github".to_string()]);

        // 取消勾选旧项后与磁盘逐字节一致时判定已是最新
        let without_archive =
            preview_client_config(&snap, "cursor", None, gateway_url, token_a, &[], &env).unwrap();
        assert!(without_archive.up_to_date);
        assert_eq!(
            without_archive.reusable_old_mcps,
            vec!["github".to_string()]
        );

        // 确认只读预检未改动磁盘文件与快照目录
        assert_eq!(fs::read_to_string(&cursor_path).unwrap(), cursor_json);
        assert_eq!(
            fs::metadata(&cursor_path).unwrap().modified().unwrap(),
            cursor_mtime
        );
        assert!(
            list_client_snapshots(&paths.backups_dir, Some("cursor"), &env)
                .unwrap()
                .is_empty()
        );

        // 校验白名单路径拦截对只读预检同样生效
        let evil = root
            .path()
            .join("outside.json")
            .to_string_lossy()
            .to_string();
        let err = preview_client_config(
            &snap,
            "cursor",
            Some(&evil),
            gateway_url,
            token_a,
            &[],
            &env,
        )
        .unwrap_err();
        assert!(matches!(err, ZevanError::Validation(_)));
    }

    /// 校验 Codex TOML 只读预检判定且不写盘
    #[test]
    fn preview_codex_toml_detects_up_to_date_and_archive_changes() {
        let (_root, env, paths) = mk_temp_env("preview-codex");
        let mut global = GlobalManifest::default();
        global
            .upstreams
            .insert("old-svc".into(), mk_http_upstream(true));
        let cfg = AppConfig::generate_default();
        save_versioned_json(&paths.config_file, &paths.backups_dir, "config", None, &cfg).unwrap();
        save_versioned_json(
            &paths.global_file,
            &paths.backups_dir,
            "global",
            None,
            &global,
        )
        .unwrap();
        let snap = ConfigSnapshot::load_strict(&paths).unwrap();

        let codex_path = env.home_dir.join(".codex").join("config.toml");
        fs::create_dir_all(codex_path.parent().unwrap()).unwrap();
        fs::write(&codex_path, "[mcp_servers.old-svc]\ncommand = \"npx\"\n").unwrap();

        let gateway_url = "http://127.0.0.1:18765/gateway";
        let token = "zv_ent_codex_prev_1";
        let before =
            preview_client_config(&snap, "codex", None, gateway_url, token, &[], &env).unwrap();
        assert!(before.file_exists);
        assert!(!before.zevan_configured);
        assert!(!before.up_to_date);
        assert_eq!(before.reusable_old_mcps, vec!["old-svc".to_string()]);

        let _ = apply_client_config(
            &paths.backups_dir,
            "codex",
            None,
            gateway_url,
            token,
            &[],
            &env,
        )
        .unwrap();
        let bytes_after_apply = fs::read(&codex_path).unwrap();

        let same =
            preview_client_config(&snap, "codex", None, gateway_url, token, &[], &env).unwrap();
        assert!(same.up_to_date);
        assert_eq!(same.reusable_old_mcps, vec!["old-svc".to_string()]);

        let with_archive = preview_client_config(
            &snap,
            "codex",
            None,
            gateway_url,
            token,
            &["old-svc".into()],
            &env,
        )
        .unwrap();
        assert!(!with_archive.up_to_date);
        assert_eq!(fs::read(&codex_path).unwrap(), bytes_after_apply);
    }

    /// 构造固定初始配置文本用于客户端写入快照测试
    fn build_snapshot_fixture(spec: &SupportedClientConfigSpec) -> String {
        match spec.format {
            ConfigFormat::CodexToml => {
                "# 保留顶部注释\nmodel = \"o3\"\n\n[mcp_servers.old-gh]\ncommand = \"npx\"\nargs = [\"-y\", \"gh-mcp\"]\n\n[mcp_servers.keep-local]\ncommand = \"uvx\"\n".to_string()
            }
            ConfigFormat::Json => {
                let mut root = JsonMap::new();
                root.insert("theme".into(), json!("dark"));
                let mut servers = JsonMap::new();
                servers.insert(
                    "old-gh".into(),
                    json!({ "command": "npx", "args": ["-y", "gh-mcp"] }),
                );
                servers.insert(
                    "keep-local".into(),
                    json!({ "command": "uvx", "args": ["keep-mcp"] }),
                );
                let mut nested = JsonValue::Object(servers);
                for seg in spec.container_path.iter().rev() {
                    let mut wrapper = JsonMap::new();
                    wrapper.insert((*seg).to_string(), nested);
                    nested = JsonValue::Object(wrapper);
                }
                if let JsonValue::Object(top) = nested {
                    for (k, v) in top {
                        root.insert(k, v);
                    }
                }
                format!(
                    "{}\n",
                    serde_json::to_string_pretty(&JsonValue::Object(root)).unwrap()
                )
            }
        }
    }

    /// 为全部 16 个受支持客户端建立配置写入结果快照
    #[test]
    fn all_16_supported_clients_apply_snapshots() {
        assert_eq!(SUPPORTED_CLIENT_SPECS.len(), 16);
        let gateway_url = "http://127.0.0.1:18765/gateway";
        let entry_token = "zv_ent_snapshot_test_0001";

        for spec in SUPPORTED_CLIENT_SPECS {
            let (_root, env, paths) = mk_temp_env(&format!("snap-{}", spec.id));
            let targets =
                resolve_user_client_targets(spec.id, &env.home_dir, Some(&env.app_data_dir));
            assert!(
                !targets.is_empty(),
                "客户端 {} 应至少解析出一个默认目标路径",
                spec.id
            );
            let target_path = &targets[0].1;
            if let Some(parent) = target_path.parent() {
                fs::create_dir_all(parent).unwrap();
            }
            fs::write(target_path, build_snapshot_fixture(spec)).unwrap();

            let applied = apply_client_config(
                &paths.backups_dir,
                spec.id,
                None,
                gateway_url,
                entry_token,
                &["old-gh".into()],
                &env,
            )
            .unwrap();
            assert_eq!(applied.client, spec.id);
            assert_eq!(applied.archived_upstreams, vec!["old-gh".to_string()]);

            let rendered = fs::read_to_string(target_path)
                .unwrap()
                .replace("\r\n", "\n");
            insta::with_settings!({
                omit_expression => true,
            }, {
                insta::assert_snapshot!(format!("client_setup_{}", spec.id), rendered);
            });
        }
    }
}
