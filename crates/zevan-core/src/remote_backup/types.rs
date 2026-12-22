//! Remote backup configuration types, snapshot metadata, and API payloads (zero plaintext secrets).

use serde::{Deserialize, Deserializer, Serialize};

pub(crate) use crate::skills::backup::SkippedBackupSkill;
use crate::{
    backup::BackupMode,
    error::{ZevanError, ZevanResult},
    skills::backup::SkillsBackupLimits,
};

use super::schedule::{format_schedule_time, parse_schedule_time};

pub(crate) const DEFAULT_MAX_UPLOAD_MB: u32 = 128;
pub(crate) const MIN_MAX_UPLOAD_MB: u32 = 50;
pub(crate) const MAX_MAX_UPLOAD_MB: u32 = 512;
pub(crate) const MIN_SKIP_SKILL_OVER_MB: u32 = 1;
pub(crate) const MAX_SKIP_SKILL_OVER_MB: u32 = 512;

/// Supported remote backup storage backends.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "lowercase")]
pub enum RemoteBackupProvider {
    #[default]
    Webdav,
    S3,
    Github,
}

/// Legacy and synchronized remote snapshot backup schedule summary.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "lowercase")]
pub enum RemoteBackupSchedule {
    #[default]
    Off,
    Daily,
    Weekly,
    Interval,
}

/// Time-based schedule kind when scheduled remote sync is enabled.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "lowercase")]
pub enum RemoteBackupScheduleKind {
    #[default]
    Daily,
    Weekly,
    Interval,
}

impl From<RemoteBackupScheduleKind> for RemoteBackupSchedule {
    fn from(kind: RemoteBackupScheduleKind) -> Self {
        match kind {
            RemoteBackupScheduleKind::Daily => Self::Daily,
            RemoteBackupScheduleKind::Weekly => Self::Weekly,
            RemoteBackupScheduleKind::Interval => Self::Interval,
        }
    }
}

/// Trigger source recorded for the most recent remote backup sync attempt.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "lowercase")]
pub(crate) enum RemoteSyncTrigger {
    Manual,
    Auto,
    Scheduled,
}

/// Runtime status of the remote backup sync engine.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "lowercase")]
pub(crate) enum RemoteSyncStatus {
    #[default]
    Idle,
    Syncing,
    Ok,
    Error,
}

/// Non-secret WebDAV remote configuration stored in `config.json`.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct WebdavBackupConfig {
    #[serde(default)]
    pub url: String,
    #[serde(default)]
    pub username: String,
    #[serde(default = "default_webdav_base_path")]
    pub base_path: String,
}

fn default_webdav_base_path() -> String {
    "/zevan-backups".to_string()
}

/// Non-secret S3-compatible remote configuration stored in `config.json`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct S3BackupConfig {
    #[serde(default)]
    pub endpoint: String,
    #[serde(default = "default_s3_region")]
    pub region: String,
    #[serde(default)]
    pub bucket: String,
    #[serde(default = "default_s3_prefix")]
    pub prefix: String,
    #[serde(default)]
    pub access_key_id: String,
    #[serde(default)]
    pub path_style: bool,
}

fn default_s3_region() -> String {
    "auto".to_string()
}

fn default_s3_prefix() -> String {
    "zevan-backups/".to_string()
}

impl Default for S3BackupConfig {
    fn default() -> Self {
        Self {
            endpoint: String::new(),
            region: default_s3_region(),
            bucket: String::new(),
            prefix: default_s3_prefix(),
            access_key_id: String::new(),
            path_style: false,
        }
    }
}

/// Non-secret GitHub private-repository configuration stored in `config.json`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct GithubBackupConfig {
    #[serde(default)]
    pub owner: String,
    #[serde(default)]
    pub repo: String,
    #[serde(default = "default_github_branch")]
    pub branch: String,
    #[serde(default = "default_github_path")]
    pub path: String,
}

fn default_github_branch() -> String {
    "main".to_string()
}

fn default_github_path() -> String {
    "zevan-backups".to_string()
}

impl Default for GithubBackupConfig {
    fn default() -> Self {
        Self {
            owner: String::new(),
            repo: String::new(),
            branch: default_github_branch(),
            path: default_github_path(),
        }
    }
}

/// Persistent non-secret remote snapshot backup configuration stored in `config.json`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct RemoteBackupConfig {
    pub enabled: bool,
    pub provider: RemoteBackupProvider,
    pub schedule: RemoteBackupSchedule,
    pub auto_sync_enabled: bool,
    pub auto_sync_debounce_minutes: u32,
    pub schedule_enabled: bool,
    pub schedule_kind: RemoteBackupScheduleKind,
    pub schedule_time: String,
    pub schedule_weekday: u8,
    pub schedule_interval_hours: u32,
    pub keep_count: usize,
    pub include_skills: bool,
    pub max_upload_mb: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional = nullable))]
    pub skip_skill_over_mb: Option<u32>,
    pub encrypt: bool,
    pub redact_secrets: bool,
    pub webdav: WebdavBackupConfig,
    pub s3: S3BackupConfig,
    pub github: GithubBackupConfig,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional = nullable, type = "number | null"))]
    pub last_backup_at: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional = nullable))]
    pub last_backup_error: Option<String>,
}

/// Wire helper supporting legacy `config.json` entries that only contain `schedule`.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawRemoteBackupConfig {
    #[serde(default)]
    enabled: bool,
    #[serde(default)]
    provider: RemoteBackupProvider,
    #[serde(default)]
    schedule: RemoteBackupSchedule,
    #[serde(default)]
    auto_sync_enabled: bool,
    #[serde(default = "default_auto_sync_debounce_minutes")]
    auto_sync_debounce_minutes: u32,
    #[serde(default)]
    schedule_enabled: Option<bool>,
    #[serde(default)]
    schedule_kind: Option<RemoteBackupScheduleKind>,
    #[serde(default = "default_schedule_time")]
    schedule_time: String,
    #[serde(default = "default_schedule_weekday")]
    schedule_weekday: u8,
    #[serde(default = "default_schedule_interval_hours")]
    schedule_interval_hours: u32,
    #[serde(default = "default_keep_count")]
    keep_count: usize,
    #[serde(default)]
    include_skills: bool,
    #[serde(default = "default_max_upload_mb")]
    max_upload_mb: u32,
    #[serde(default)]
    skip_skill_over_mb: Option<u32>,
    #[serde(default)]
    encrypt: bool,
    #[serde(default = "default_redact_secrets")]
    redact_secrets: bool,
    #[serde(default)]
    webdav: WebdavBackupConfig,
    #[serde(default)]
    s3: S3BackupConfig,
    #[serde(default)]
    github: GithubBackupConfig,
    #[serde(default)]
    last_backup_at: Option<i64>,
    #[serde(default)]
    last_backup_error: Option<String>,
}

impl<'de> Deserialize<'de> for RemoteBackupConfig {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let raw = RawRemoteBackupConfig::deserialize(deserializer)?;
        let schedule_enabled = raw
            .schedule_enabled
            .unwrap_or(!matches!(raw.schedule, RemoteBackupSchedule::Off));
        let schedule_kind = raw.schedule_kind.unwrap_or(match raw.schedule {
            RemoteBackupSchedule::Weekly => RemoteBackupScheduleKind::Weekly,
            RemoteBackupSchedule::Interval => RemoteBackupScheduleKind::Interval,
            RemoteBackupSchedule::Off | RemoteBackupSchedule::Daily => {
                RemoteBackupScheduleKind::Daily
            }
        });
        let mut cfg = Self {
            enabled: raw.enabled,
            provider: raw.provider,
            schedule: raw.schedule,
            auto_sync_enabled: raw.auto_sync_enabled,
            auto_sync_debounce_minutes: raw.auto_sync_debounce_minutes,
            schedule_enabled,
            schedule_kind,
            schedule_time: raw.schedule_time,
            schedule_weekday: raw.schedule_weekday,
            schedule_interval_hours: raw.schedule_interval_hours,
            keep_count: raw.keep_count,
            include_skills: raw.include_skills,
            max_upload_mb: raw.max_upload_mb,
            skip_skill_over_mb: raw.skip_skill_over_mb.filter(|&v| v > 0),
            encrypt: raw.encrypt,
            redact_secrets: raw.redact_secrets,
            webdav: raw.webdav,
            s3: raw.s3,
            github: raw.github,
            last_backup_at: raw.last_backup_at,
            last_backup_error: raw.last_backup_error,
        };
        cfg.sync_legacy_schedule();
        Ok(cfg)
    }
}

fn default_keep_count() -> usize {
    10
}

pub(crate) fn default_max_upload_mb() -> u32 {
    DEFAULT_MAX_UPLOAD_MB
}

fn default_redact_secrets() -> bool {
    true
}

pub(crate) fn default_auto_sync_debounce_minutes() -> u32 {
    5
}

pub(crate) fn default_schedule_time() -> String {
    "02:00".to_string()
}

pub(crate) fn default_schedule_weekday() -> u8 {
    7
}

pub(crate) fn default_schedule_interval_hours() -> u32 {
    12
}

impl Default for RemoteBackupConfig {
    fn default() -> Self {
        Self {
            enabled: false,
            provider: RemoteBackupProvider::Webdav,
            schedule: RemoteBackupSchedule::Off,
            auto_sync_enabled: false,
            auto_sync_debounce_minutes: default_auto_sync_debounce_minutes(),
            schedule_enabled: false,
            schedule_kind: RemoteBackupScheduleKind::Daily,
            schedule_time: default_schedule_time(),
            schedule_weekday: default_schedule_weekday(),
            schedule_interval_hours: default_schedule_interval_hours(),
            keep_count: default_keep_count(),
            include_skills: false,
            max_upload_mb: default_max_upload_mb(),
            skip_skill_over_mb: None,
            encrypt: false,
            redact_secrets: default_redact_secrets(),
            webdav: WebdavBackupConfig::default(),
            s3: S3BackupConfig::default(),
            github: GithubBackupConfig::default(),
            last_backup_at: None,
            last_backup_error: None,
        }
    }
}

impl RemoteBackupConfig {
    /// Returns whether the active provider has minimum connection fields populated.
    pub fn is_provider_configured(&self) -> bool {
        match self.provider {
            RemoteBackupProvider::Webdav => !self.webdav.url.trim().is_empty(),
            RemoteBackupProvider::S3 => {
                !self.s3.endpoint.trim().is_empty() && !self.s3.bucket.trim().is_empty()
            }
            RemoteBackupProvider::Github => {
                !self.github.owner.trim().is_empty() && !self.github.repo.trim().is_empty()
            }
        }
    }

    /// Returns whether remote backup is enabled and the active provider is configured.
    pub fn is_configured(&self) -> bool {
        self.enabled && self.is_provider_configured()
    }

    /// Returns the debounce window clamped to one of the supported minute buckets (`2`, `5`, `15`).
    pub fn effective_debounce_minutes(&self) -> u32 {
        match self.auto_sync_debounce_minutes {
            0..=2 => 2,
            3..=10 => 5,
            _ => 15,
        }
    }

    /// Returns the interval cadence clamped to one of the supported hour buckets (`6`, `12`, `24`).
    pub fn effective_interval_hours(&self) -> u32 {
        match self.schedule_interval_hours {
            0..=8 => 6,
            9..=18 => 12,
            _ => 24,
        }
    }

    /// Returns the configured maximum backup upload size in bytes, clamped to supported bounds.
    pub(crate) fn max_upload_bytes(&self) -> usize {
        (self
            .max_upload_mb
            .clamp(MIN_MAX_UPLOAD_MB, MAX_MAX_UPLOAD_MB) as usize)
            * 1024
            * 1024
    }

    /// Derives active skill backup archive, single-file, and skip limits from this configuration.
    pub(crate) fn skills_backup_limits(&self) -> SkillsBackupLimits {
        SkillsBackupLimits::from_remote_config(self.max_upload_mb, self.skip_skill_over_mb)
    }

    /// Synchronizes the legacy `schedule` field with `schedule_enabled` and `schedule_kind`.
    pub fn sync_legacy_schedule(&mut self) {
        self.schedule = if self.schedule_enabled {
            self.schedule_kind.into()
        } else {
            RemoteBackupSchedule::Off
        };
    }

    /// Normalizes trimmed strings and validates retention, debounce, and schedule bounds.
    pub fn normalize_and_validate(&mut self) -> ZevanResult<()> {
        self.webdav.url = self.webdav.url.trim().to_string();
        self.webdav.username = self.webdav.username.trim().to_string();
        self.webdav.base_path = self.webdav.base_path.trim().to_string();
        self.s3.endpoint = self.s3.endpoint.trim().to_string();
        self.s3.region = self.s3.region.trim().to_string();
        if self.s3.region.is_empty() {
            self.s3.region = default_s3_region();
        }
        self.s3.bucket = self.s3.bucket.trim().to_string();
        self.s3.prefix = self.s3.prefix.trim().to_string();
        self.s3.access_key_id = self.s3.access_key_id.trim().to_string();
        self.github.owner = self.github.owner.trim().to_string();
        self.github.repo = self.github.repo.trim().to_string();
        self.github.branch = self.github.branch.trim().to_string();
        if self.github.branch.is_empty() {
            self.github.branch = default_github_branch();
        }
        self.github.path = self.github.path.trim().to_string();
        if !(1..=50).contains(&self.keep_count) {
            return Err(ZevanError::Validation(
                "remoteBackup.keepCount must be between 1 and 50".into(),
            ));
        }
        if !(MIN_MAX_UPLOAD_MB..=MAX_MAX_UPLOAD_MB).contains(&self.max_upload_mb) {
            return Err(ZevanError::Validation(format!(
                "remoteBackup.maxUploadMb must be between {MIN_MAX_UPLOAD_MB} and {MAX_MAX_UPLOAD_MB}"
            )));
        }
        if self.skip_skill_over_mb == Some(0) {
            self.skip_skill_over_mb = None;
        }
        if let Some(skip_mb) = self.skip_skill_over_mb
            && !(MIN_SKIP_SKILL_OVER_MB..=MAX_SKIP_SKILL_OVER_MB).contains(&skip_mb)
        {
            return Err(ZevanError::Validation(format!(
                "remoteBackup.skipSkillOverMb must be between {MIN_SKIP_SKILL_OVER_MB} and {MAX_SKIP_SKILL_OVER_MB}"
            )));
        }
        if !matches!(self.auto_sync_debounce_minutes, 2 | 5 | 15) {
            return Err(ZevanError::Validation(
                "remoteBackup.autoSyncDebounceMinutes must be 2, 5, or 15".into(),
            ));
        }
        let (hour, minute) = parse_schedule_time(&self.schedule_time)?;
        self.schedule_time = format_schedule_time(hour, minute);
        if !(1..=7).contains(&self.schedule_weekday) {
            return Err(ZevanError::Validation(
                "remoteBackup.scheduleWeekday must be between 1 (Monday) and 7 (Sunday)".into(),
            ));
        }
        if !matches!(self.schedule_interval_hours, 6 | 12 | 24) {
            return Err(ZevanError::Validation(
                "remoteBackup.scheduleIntervalHours must be 6, 12, or 24".into(),
            ));
        }
        self.sync_legacy_schedule();
        Ok(())
    }
}

/// Boolean presence indicators for locally protected remote backup credentials.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RemoteBackupSecretFlags {
    pub has_password: bool,
    pub has_secret_key: bool,
    pub has_token: bool,
    pub has_passphrase: bool,
}

/// Live runtime sync status merged into the remote backup config view.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub(crate) struct RemoteBackupRuntimeStatus {
    pub last_sync_at: Option<String>,
    pub last_sync_trigger: Option<RemoteSyncTrigger>,
    pub last_sync_status: RemoteSyncStatus,
    pub last_sync_error: Option<String>,
    pub next_scheduled_at: Option<String>,
    pub pending_auto_sync_at: Option<String>,
}

/// Redacted view returned by `GET` and `PUT /api/v1/backup/remote/config` (never exposes raw secrets).
#[derive(Debug, Clone, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub(crate) struct RemoteBackupConfigView {
    #[serde(flatten)]
    pub config: RemoteBackupConfig,
    pub has_password: bool,
    pub has_secret_key: bool,
    pub has_token: bool,
    pub has_passphrase: bool,
    #[serde(flatten)]
    pub runtime: RemoteBackupRuntimeStatus,
}

impl RemoteBackupConfigView {
    /// Combines non-secret config, credential presence flags, and runtime sync status.
    pub(crate) fn from_parts(
        config: RemoteBackupConfig,
        flags: RemoteBackupSecretFlags,
        runtime: RemoteBackupRuntimeStatus,
    ) -> Self {
        Self {
            config,
            has_password: flags.has_password,
            has_secret_key: flags.has_secret_key,
            has_token: flags.has_token,
            has_passphrase: flags.has_passphrase,
            runtime,
        }
    }
}

/// Request payload for `PUT /api/v1/backup/remote/config`.
#[derive(Debug, Clone, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub(crate) struct UpdateRemoteBackupConfigPayload {
    pub enabled: bool,
    pub provider: RemoteBackupProvider,
    #[serde(default)]
    #[cfg_attr(test, ts(optional = nullable))]
    pub schedule: Option<RemoteBackupSchedule>,
    #[serde(default)]
    #[cfg_attr(test, ts(optional = nullable))]
    pub auto_sync_enabled: Option<bool>,
    #[serde(default)]
    #[cfg_attr(test, ts(optional = nullable))]
    pub auto_sync_debounce_minutes: Option<u32>,
    #[serde(default)]
    #[cfg_attr(test, ts(optional = nullable))]
    pub schedule_enabled: Option<bool>,
    #[serde(default)]
    #[cfg_attr(test, ts(optional = nullable))]
    pub schedule_kind: Option<RemoteBackupScheduleKind>,
    #[serde(default)]
    #[cfg_attr(test, ts(optional = nullable))]
    pub schedule_time: Option<String>,
    #[serde(default)]
    #[cfg_attr(test, ts(optional = nullable))]
    pub schedule_weekday: Option<u8>,
    #[serde(default)]
    #[cfg_attr(test, ts(optional = nullable))]
    pub schedule_interval_hours: Option<u32>,
    #[serde(default = "default_keep_count")]
    pub keep_count: usize,
    #[serde(default)]
    pub include_skills: bool,
    #[serde(default)]
    #[cfg_attr(test, ts(optional = nullable))]
    pub max_upload_mb: Option<u32>,
    #[serde(default)]
    #[cfg_attr(test, ts(optional = nullable))]
    pub skip_skill_over_mb: Option<u32>,
    #[serde(default)]
    pub encrypt: bool,
    #[serde(default = "default_redact_secrets")]
    pub redact_secrets: bool,
    #[serde(default)]
    pub webdav: WebdavBackupConfig,
    #[serde(default)]
    pub s3: S3BackupConfig,
    #[serde(default)]
    pub github: GithubBackupConfig,
    /// Optional WebDAV password (`None` preserves existing, `Some("")` clears).
    #[serde(default)]
    #[cfg_attr(test, ts(optional = nullable))]
    pub password: Option<String>,
    /// Optional S3 secret access key (`None` preserves existing, `Some("")` clears).
    #[serde(default)]
    #[cfg_attr(test, ts(optional = nullable))]
    pub secret_key: Option<String>,
    /// Optional GitHub PAT (`None` preserves existing, `Some("")` clears).
    #[serde(default)]
    #[cfg_attr(test, ts(optional = nullable))]
    pub token: Option<String>,
    /// Optional E2E encryption passphrase (`None` preserves existing, `Some("")` clears).
    #[serde(default)]
    #[cfg_attr(test, ts(optional = nullable))]
    pub passphrase: Option<String>,
}

/// Metadata describing one remote snapshot archive.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub(crate) struct RemoteSnapshotInfo {
    pub name: String,
    pub created_at: String,
    pub host: String,
    #[cfg_attr(test, ts(type = "number"))]
    pub size_bytes: u64,
    pub encrypted: bool,
    pub include_skills: bool,
    pub provider: RemoteBackupProvider,
}

/// Response payload for `POST /api/v1/backup/remote/test`.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RemoteBackupTestResult {
    pub ok: bool,
    pub provider: RemoteBackupProvider,
    pub message: String,
    pub snapshot_count: usize,
}

/// Response payload for `GET /api/v1/backup/remote/snapshots`.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RemoteSnapshotsListResponse {
    pub provider: RemoteBackupProvider,
    pub snapshots: Vec<RemoteSnapshotInfo>,
}

/// Request payload for `POST /api/v1/backup/remote/upload`.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RemoteBackupUploadPayload {
    pub include_skills: Option<bool>,
    pub encrypt: Option<bool>,
    pub redact_secrets: Option<bool>,
    pub passphrase: Option<String>,
}

/// Response payload for `POST /api/v1/backup/remote/upload`.
#[derive(Debug, Clone, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub(crate) struct RemoteBackupUploadResult {
    pub ok: bool,
    pub snapshot: RemoteSnapshotInfo,
    pub pruned: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    #[cfg_attr(test, ts(as = "Option<Vec<SkippedBackupSkill>>", optional))]
    pub skipped_skills: Vec<SkippedBackupSkill>,
}

/// Request payload for `POST /api/v1/backup/remote/restore`.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RemoteBackupRestorePayload {
    pub name: String,
    #[serde(default = "default_restore_mode")]
    pub mode: BackupMode,
    #[serde(default)]
    pub passphrase: Option<String>,
}

fn default_restore_mode() -> BackupMode {
    BackupMode::Overwrite
}

/// Response payload for `POST /api/v1/backup/remote/restore`.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RemoteBackupRestoreResult {
    pub ok: bool,
    pub snapshot_name: String,
    pub emergency_backup_path: String,
    pub import_result: crate::backup::BackupImportResponse,
}

/// Response payload for `DELETE /api/v1/backup/remote/snapshots/{name}`.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RemoteBackupDeleteResult {
    pub ok: bool,
    pub name: String,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn legacy_remote_backup_config_deserializes_with_default_upload_limits() {
        let legacy: RemoteBackupConfig = serde_json::from_str(
            r#"{
                "enabled": true,
                "provider": "webdav",
                "schedule": "daily",
                "keepCount": 5,
                "includeSkills": true
            }"#,
        )
        .unwrap();
        assert_eq!(legacy.max_upload_mb, 128);
        assert_eq!(legacy.skip_skill_over_mb, None);

        let serialized = serde_json::to_value(&legacy).unwrap();
        assert_eq!(serialized["maxUploadMb"], 128);
        assert!(serialized.get("skipSkillOverMb").is_none());
    }

    #[test]
    fn remote_backup_config_validates_upload_and_skip_bounds_and_normalizes_zero() {
        let mut cfg = RemoteBackupConfig {
            max_upload_mb: 50,
            skip_skill_over_mb: Some(0),
            ..Default::default()
        };
        cfg.normalize_and_validate().unwrap();
        assert_eq!(cfg.max_upload_mb, 50);
        assert_eq!(cfg.skip_skill_over_mb, None);

        let deserialized_zero: RemoteBackupConfig =
            serde_json::from_str(r#"{"maxUploadMb":512,"skipSkillOverMb":0}"#).unwrap();
        assert_eq!(deserialized_zero.max_upload_mb, 512);
        assert_eq!(deserialized_zero.skip_skill_over_mb, None);

        let mut too_small = RemoteBackupConfig {
            max_upload_mb: 49,
            ..Default::default()
        };
        assert!(too_small.normalize_and_validate().is_err());

        let mut too_large = RemoteBackupConfig {
            max_upload_mb: 513,
            ..Default::default()
        };
        assert!(too_large.normalize_and_validate().is_err());

        let mut bad_skip = RemoteBackupConfig {
            skip_skill_over_mb: Some(513),
            ..Default::default()
        };
        assert!(bad_skip.normalize_and_validate().is_err());

        let mut valid_skip = RemoteBackupConfig {
            max_upload_mb: 256,
            skip_skill_over_mb: Some(25),
            ..Default::default()
        };
        valid_skip.normalize_and_validate().unwrap();
        assert_eq!(valid_skip.skip_skill_over_mb, Some(25));
    }
}
