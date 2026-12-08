//! Public DTO types for one-click client setup and configuration snapshots.

use serde::{Deserialize, Serialize};

/// Probed state for a single candidate config path.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub(crate) struct ClientPathState {
    // Target config file path
    pub path: String,
    // Whether the file exists on disk
    pub file_exists: bool,
    // Whether Zevan is already configured
    pub zevan_configured: bool,
    // Legacy standalone server keys matching enabled upstreams
    pub reusable_old_mcps: Vec<String>,
}

/// Aggregated setup status for a single client.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub(crate) struct ClientSetupStatus {
    // Canonical client identifier
    pub client: String,
    // Whether one-click apply is supported
    pub supported: bool,
    // Default config file path
    pub default_path: Option<String>,
    // Whitelisted candidate config paths
    pub candidate_paths: Vec<String>,
    // Whether the default path exists
    pub file_exists: bool,
    // Whether Zevan is configured
    pub zevan_configured: bool,
    // Archivable legacy server keys
    pub reusable_old_mcps: Vec<String>,
    // Detailed probe state per candidate path
    pub path_states: Vec<ClientPathState>,
}

/// Origin of a client configuration snapshot.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "snake_case")]
pub(crate) enum SnapshotKind {
    // Pre-write backup created during one-click apply
    Apply,
    // Automatic protection backup created before restore
    PreRestore,
}

/// Metadata for a client configuration snapshot.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub(crate) struct ClientConfigSnapshot {
    // Unique snapshot identifier
    pub id: String,
    // Canonical client identifier
    pub client: String,
    // Target config file path
    pub target_path: String,
    // Relative backup file path
    pub backup_file: Option<String>,
    // Whether the target file existed before writing
    pub existed_before: bool,
    // SHA-256 content hash prior to writing
    pub sha256_before: Option<String>,
    // Creation timestamp in milliseconds
    pub created_at: i64,
    // Archived legacy server keys
    pub archived_upstreams: Vec<String>,
    // Server key written into the client config
    pub server_key: String,
    // Snapshot origin kind
    pub kind: SnapshotKind,
}

/// Snapshot item displayed in the snapshot list.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub(crate) struct ClientSnapshotListItem {
    // Base snapshot metadata
    #[serde(flatten)]
    pub snapshot: ClientConfigSnapshot,
    // Whether the snapshot matches the current file on disk
    pub matches_current: bool,
}

/// Response payload for previewing snapshot content against the current file.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub(crate) struct SnapshotContentView {
    // Unique snapshot identifier
    pub id: String,
    // Canonical client identifier
    pub client: String,
    // Target config file path
    pub target_path: String,
    // Snapshot origin kind
    pub kind: SnapshotKind,
    // Whether the target file existed before writing
    pub existed_before: bool,
    // Whether the snapshot matches the current file on disk
    pub matches_current: bool,
    // Creation timestamp in milliseconds
    pub created_at: i64,
    // Archived legacy server keys
    pub archived_upstreams: Vec<String>,
    // Snapshot text content
    pub snapshot_content: Option<String>,
    // Current file text content
    pub current_content: Option<String>,
    // Expected text after restoring a newly created file
    pub restored_preview_content: Option<String>,
    // Raw byte length of the snapshot
    pub snapshot_bytes: usize,
    // Raw byte length of the current file
    pub current_bytes: usize,
    // Whether preview text was truncated
    pub truncated: bool,
    // Whether the file contains binary content
    pub binary: bool,
}

/// Result of applying a one-click client configuration write.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ApplyClientResult {
    pub client: String,
    pub target_path: String,
    pub snapshot: Option<ClientConfigSnapshot>,
    pub zevan_configured: bool,
    pub archived_upstreams: Vec<String>,
    pub unchanged: bool,
}

/// Read-only preview result for a one-click client configuration write.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PreviewClientResult {
    pub client: String,
    pub target_path: String,
    pub file_exists: bool,
    pub zevan_configured: bool,
    pub up_to_date: bool,
    pub reusable_old_mcps: Vec<String>,
}

/// Result of restoring a client configuration snapshot.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RestoreSnapshotResult {
    pub restored_id: String,
    pub client: String,
    pub target_path: String,
    pub removed_file: bool,
    pub pre_restore_snapshot_id: Option<String>,
    pub already_matched: bool,
    pub reused_existing_backup: bool,
    pub backup_created: bool,
}

/// Result of deleting or pruning client configuration snapshots.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DeleteSnapshotsResult {
    pub deleted_count: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
}
