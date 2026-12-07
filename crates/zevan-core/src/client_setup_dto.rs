//! 客户端一键接入与配置快照对外 DTO 类型

use serde::{Deserialize, Serialize};

/// 单个候选路径探测状态
#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub(crate) struct ClientPathState {
    // 目标配置文件路径
    pub path: String,
    // 文件是否存在
    pub file_exists: bool,
    // 是否已接入 Zevan
    pub zevan_configured: bool,
    // 同名旧散装服务列表
    pub reusable_old_mcps: Vec<String>,
}

/// 单个客户端接入状态
#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub(crate) struct ClientSetupStatus {
    // 规范客户端标识
    pub client: String,
    // 是否支持一键写入
    pub supported: bool,
    // 默认配置路径
    pub default_path: Option<String>,
    // 白名单候选路径列表
    pub candidate_paths: Vec<String>,
    // 默认路径是否存在
    pub file_exists: bool,
    // 是否已配置 Zevan
    pub zevan_configured: bool,
    // 可归档同名旧服务
    pub reusable_old_mcps: Vec<String>,
    // 各候选路径明细
    pub path_states: Vec<ClientPathState>,
}

/// 快照生成来源类型
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "snake_case")]
pub(crate) enum SnapshotKind {
    // 一键接入写前备份
    Apply,
    // 回退前自动保护备份
    PreRestore,
}

/// 客户端配置快照元数据
#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub(crate) struct ClientConfigSnapshot {
    // 快照唯一标识
    pub id: String,
    // 规范客户端标识
    pub client: String,
    // 目标配置文件路径
    pub target_path: String,
    // 相对备份文件路径
    pub backup_file: Option<String>,
    // 写入前文件是否存在
    pub existed_before: bool,
    // 写入前内容哈希
    pub sha256_before: Option<String>,
    // 创建时间戳毫秒
    pub created_at: i64,
    // 已归档旧服务列表
    pub archived_upstreams: Vec<String>,
    // 写入服务键名
    pub server_key: String,
    // 快照生成来源
    pub kind: SnapshotKind,
}

/// 快照列表展示项
#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub(crate) struct ClientSnapshotListItem {
    // 快照基础元数据
    #[serde(flatten)]
    pub snapshot: ClientConfigSnapshot,
    // 是否与当前磁盘一致
    pub matches_current: bool,
}

/// 快照内容与对比预览响应
#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub(crate) struct SnapshotContentView {
    // 快照唯一标识
    pub id: String,
    // 规范客户端标识
    pub client: String,
    // 目标配置文件路径
    pub target_path: String,
    // 快照生成来源
    pub kind: SnapshotKind,
    // 写入前文件是否存在
    pub existed_before: bool,
    // 是否与当前磁盘一致
    pub matches_current: bool,
    // 创建时间戳毫秒
    pub created_at: i64,
    // 已归档旧服务列表
    pub archived_upstreams: Vec<String>,
    // 快照文本内容
    pub snapshot_content: Option<String>,
    // 当前文件文本内容
    pub current_content: Option<String>,
    // 首次创建回退预期文本
    pub restored_preview_content: Option<String>,
    // 快照原始字节数
    pub snapshot_bytes: usize,
    // 当前文件原始字节数
    pub current_bytes: usize,
    // 是否发生长度截断
    pub truncated: bool,
    // 是否包含二进制内容
    pub binary: bool,
}
