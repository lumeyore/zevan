//! Debounced auto-sync state, single-flight guard, retry backoff, and restart-safe sync persistence.

use std::{fs, path::Path, time::Duration};

use chrono::{DateTime, Duration as ChronoDuration, SecondsFormat, TimeZone, Utc};
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use tokio::sync::{Mutex as AsyncMutex, MutexGuard as AsyncMutexGuard, Notify};

use crate::config_io::atomic_write;

use super::{
    schedule::{evaluate_schedule, sanitize_remote_backup_error},
    types::{
        RemoteBackupConfig, RemoteBackupRuntimeStatus, RemoteBackupScheduleKind, RemoteSyncStatus,
        RemoteSyncTrigger,
    },
};

const POLL_INTERVAL_SECS: u64 = 30;
const RETRY_BACKOFF_MINUTES: i64 = 5;
const MAX_BACKGROUND_RETRIES: u32 = 3;

/// Background sync job selected for immediate execution on a scheduler tick.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct DueBackgroundSync {
    pub trigger: RemoteSyncTrigger,
    pub scheduled_slot: Option<DateTime<Utc>>,
}

/// Context passed when recording a failed upload outcome.
pub(crate) struct UploadErrorContext<'a> {
    pub trigger: RemoteSyncTrigger,
    pub sanitized_err: String,
    pub scheduled_slot: Option<DateTime<Utc>>,
    pub cfg: &'a RemoteBackupConfig,
    pub now_utc: DateTime<Utc>,
    pub state_file: &'a Path,
    pub writable: bool,
}

/// Persisted subset of runtime sync state stored in `remote-backup.state.json`.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RemoteBackupPersistedState {
    #[serde(default)]
    last_sync_at: Option<String>,
    #[serde(default)]
    last_sync_trigger: Option<RemoteSyncTrigger>,
    #[serde(default)]
    last_sync_status: RemoteSyncStatus,
    #[serde(default)]
    last_sync_error: Option<String>,
}

struct SyncRuntimeInner {
    last_sync_at: Option<DateTime<Utc>>,
    last_sync_trigger: Option<RemoteSyncTrigger>,
    last_sync_status: RemoteSyncStatus,
    last_sync_error: Option<String>,
    in_flight: bool,
    pending_auto_sync_at: Option<DateTime<Utc>>,
    auto_retry_count: u32,
    auto_next_retry_at: Option<DateTime<Utc>>,
    scheduled_retry_count: u32,
    scheduled_next_retry_at: Option<DateTime<Utc>>,
    scheduled_suppressed_slot: Option<DateTime<Utc>>,
    scheduled_suppressed_until: Option<DateTime<Utc>>,
    schedule_baseline_at: DateTime<Utc>,
    #[cfg(test)]
    debounce_override: Option<ChronoDuration>,
}

/// Coordinates single-flight uploads, debounced change notifications, and wall-clock scheduling.
pub(crate) struct RemoteBackupSyncCoord {
    upload_lock: AsyncMutex<()>,
    wake: Notify,
    inner: Mutex<SyncRuntimeInner>,
}

impl RemoteBackupSyncCoord {
    /// Initializes sync state from `state_file`, falling back to legacy config fields when absent.
    pub(crate) fn new(state_file: &Path, initial_cfg: &RemoteBackupConfig) -> Self {
        let now = Utc::now();
        let persisted = load_persisted_state(state_file);
        let (last_sync_at, last_sync_trigger, last_sync_status, last_sync_error) = match persisted {
            Some(saved) => {
                let parsed_at = saved
                    .last_sync_at
                    .as_deref()
                    .and_then(|s| DateTime::parse_from_rfc3339(s).ok())
                    .map(|dt| dt.with_timezone(&Utc));
                let normalized_status = match saved.last_sync_status {
                    RemoteSyncStatus::Syncing => {
                        if parsed_at.is_some() {
                            RemoteSyncStatus::Ok
                        } else {
                            RemoteSyncStatus::Idle
                        }
                    }
                    other => other,
                };
                (
                    parsed_at,
                    saved.last_sync_trigger,
                    normalized_status,
                    saved.last_sync_error,
                )
            }
            None => {
                let legacy_at = initial_cfg
                    .last_backup_at
                    .and_then(|ts| DateTime::from_timestamp(ts, 0));
                let legacy_err = initial_cfg
                    .last_backup_error
                    .as_deref()
                    .filter(|s| !s.trim().is_empty())
                    .map(|s| sanitize_remote_backup_error(s, &[]));
                let status = if legacy_err.is_some() {
                    RemoteSyncStatus::Error
                } else if legacy_at.is_some() {
                    RemoteSyncStatus::Ok
                } else {
                    RemoteSyncStatus::Idle
                };
                (legacy_at, None, status, legacy_err)
            }
        };

        Self {
            upload_lock: AsyncMutex::new(()),
            wake: Notify::new(),
            inner: Mutex::new(SyncRuntimeInner {
                last_sync_at,
                last_sync_trigger,
                last_sync_status,
                last_sync_error,
                in_flight: false,
                pending_auto_sync_at: None,
                auto_retry_count: 0,
                auto_next_retry_at: None,
                scheduled_retry_count: 0,
                scheduled_next_retry_at: None,
                scheduled_suppressed_slot: None,
                scheduled_suppressed_until: None,
                schedule_baseline_at: now,
                #[cfg(test)]
                debounce_override: None,
            }),
        }
    }

    /// Arms or extends the auto-sync debounce deadline when auto-sync is enabled and configured.
    pub(crate) fn notify_change(&self, cfg: &RemoteBackupConfig, writable: bool) {
        self.notify_change_at(cfg, writable, Utc::now());
    }

    /// Arms or extends the auto-sync debounce deadline using an explicit timestamp.
    pub(crate) fn notify_change_at(
        &self,
        cfg: &RemoteBackupConfig,
        writable: bool,
        now_utc: DateTime<Utc>,
    ) {
        if !writable || !cfg.auto_sync_enabled || !cfg.is_configured() {
            return;
        }
        let mut inner = self.inner.lock();
        let delay = effective_debounce_duration(&inner, cfg);
        inner.pending_auto_sync_at = Some(now_utc + delay);
        inner.auto_retry_count = 0;
        inner.auto_next_retry_at = None;
        drop(inner);
        self.wake.notify_one();
    }

    /// Reconciles pending timers and retry backoff after remote backup config is updated.
    pub(crate) fn on_config_updated(&self, cfg: &RemoteBackupConfig) {
        let now = Utc::now();
        let mut inner = self.inner.lock();
        if !cfg.auto_sync_enabled || !cfg.is_configured() {
            inner.pending_auto_sync_at = None;
        }
        inner.auto_retry_count = 0;
        inner.auto_next_retry_at = None;
        inner.scheduled_retry_count = 0;
        inner.scheduled_next_retry_at = None;
        inner.scheduled_suppressed_slot = None;
        inner.scheduled_suppressed_until = None;
        if inner.last_sync_at.is_none() {
            inner.schedule_baseline_at = now;
        }
        drop(inner);
        self.wake.notify_one();
    }

    /// Returns a snapshot of runtime sync fields for the config/status API response.
    pub(crate) fn runtime_status<Tz: TimeZone>(
        &self,
        cfg: &RemoteBackupConfig,
        now_local: DateTime<Tz>,
    ) -> RemoteBackupRuntimeStatus {
        let inner = self.inner.lock();
        let decision = evaluate_schedule(
            cfg,
            now_local,
            inner.last_sync_at,
            inner.schedule_baseline_at,
        );
        let pending = if cfg.auto_sync_enabled && cfg.is_configured() {
            inner.pending_auto_sync_at.map(format_utc_rfc3339)
        } else {
            None
        };
        RemoteBackupRuntimeStatus {
            last_sync_at: inner.last_sync_at.map(format_utc_rfc3339),
            last_sync_trigger: inner.last_sync_trigger,
            last_sync_status: inner.last_sync_status,
            last_sync_error: inner.last_sync_error.clone(),
            next_scheduled_at: decision.next_run_at.map(format_utc_rfc3339),
            pending_auto_sync_at: pending,
        }
    }

    /// Returns the last successful sync timestamp as Unix seconds for legacy config view fields.
    pub(crate) fn last_sync_unix(&self) -> Option<i64> {
        self.inner.lock().last_sync_at.map(|dt| dt.timestamp())
    }

    /// Returns the next scheduler wakeup wait duration, capped at 30 seconds for sleep/wake safety.
    pub(crate) fn next_poll_delay(&self, now_utc: DateTime<Utc>) -> Duration {
        let cap = Duration::from_secs(POLL_INTERVAL_SECS);
        let inner = self.inner.lock();
        let mut earliest: Option<DateTime<Utc>> = inner.pending_auto_sync_at;
        if let Some(retry_at) = inner.scheduled_next_retry_at {
            earliest = Some(earliest.map_or(retry_at, |cur| cur.min(retry_at)));
        }
        let Some(target) = earliest else {
            return cap;
        };
        match (target - now_utc).to_std() {
            Ok(delta) => delta.min(cap).max(Duration::from_millis(10)),
            Err(_) => Duration::from_millis(10),
        }
    }

    /// Returns a future notified whenever config or mutation events update the sync schedule.
    pub(crate) fn notified(&self) -> tokio::sync::futures::Notified<'_> {
        self.wake.notified()
    }

    /// Determines whether an auto-sync or scheduled sync is due at `now_local`.
    pub(crate) fn next_due_background_trigger<Tz: TimeZone>(
        &self,
        cfg: &RemoteBackupConfig,
        now_local: DateTime<Tz>,
    ) -> Option<DueBackgroundSync> {
        if !cfg.is_configured() {
            return None;
        }
        let now_utc = now_local.with_timezone(&Utc);
        let inner = self.inner.lock();
        if inner.in_flight {
            return None;
        }

        if cfg.auto_sync_enabled
            && let Some(deadline) = inner.pending_auto_sync_at
            && now_utc >= deadline
        {
            if let Some(retry_at) = inner.auto_next_retry_at
                && now_utc < retry_at
            {
                // Still inside retry backoff window
            } else {
                return Some(DueBackgroundSync {
                    trigger: RemoteSyncTrigger::Auto,
                    scheduled_slot: None,
                });
            }
        }

        if cfg.schedule_enabled {
            let decision = evaluate_schedule(
                cfg,
                now_local,
                inner.last_sync_at,
                inner.schedule_baseline_at,
            );
            if decision.is_due {
                if let Some(retry_at) = inner.scheduled_next_retry_at
                    && now_utc < retry_at
                {
                    return None;
                }
                if let Some(suppressed_until) = inner.scheduled_suppressed_until
                    && now_utc < suppressed_until
                {
                    return None;
                }
                if matches!(
                    cfg.schedule_kind,
                    RemoteBackupScheduleKind::Daily | RemoteBackupScheduleKind::Weekly
                ) && decision.most_recent_slot.is_some()
                    && inner.scheduled_suppressed_slot == decision.most_recent_slot
                {
                    return None;
                }
                return Some(DueBackgroundSync {
                    trigger: RemoteSyncTrigger::Scheduled,
                    scheduled_slot: decision.most_recent_slot,
                });
            }
        }

        None
    }

    /// Acquires the exclusive single-flight upload lock asynchronously (used by manual backup and restore).
    pub(crate) async fn lock_upload(&self) -> AsyncMutexGuard<'_, ()> {
        self.upload_lock.lock().await
    }

    /// Attempts to acquire the single-flight upload lock without blocking (used by background sync).
    pub(crate) fn try_lock_upload(&self) -> Option<AsyncMutexGuard<'_, ()>> {
        self.upload_lock.try_lock().ok()
    }

    /// Marks an upload as in-flight and returns a guard that restores status if dropped early.
    pub(crate) fn begin_upload(&self, trigger: RemoteSyncTrigger) -> UploadFlightGuard<'_> {
        let mut inner = self.inner.lock();
        let prev_status = inner.last_sync_status;
        inner.in_flight = true;
        inner.last_sync_status = RemoteSyncStatus::Syncing;
        match trigger {
            RemoteSyncTrigger::Manual => {
                inner.pending_auto_sync_at = None;
                inner.auto_retry_count = 0;
                inner.auto_next_retry_at = None;
                inner.scheduled_retry_count = 0;
                inner.scheduled_next_retry_at = None;
                inner.scheduled_suppressed_slot = None;
                inner.scheduled_suppressed_until = None;
            }
            RemoteSyncTrigger::Auto => {
                inner.pending_auto_sync_at = None;
                inner.auto_next_retry_at = None;
            }
            RemoteSyncTrigger::Scheduled => {
                inner.scheduled_next_retry_at = None;
            }
        }
        UploadFlightGuard {
            coord: self,
            prev_status,
            finished: false,
        }
    }

    /// Records a successful upload outcome and persists state when writable.
    pub(crate) fn finish_upload_ok(
        &self,
        guard: &mut UploadFlightGuard<'_>,
        trigger: RemoteSyncTrigger,
        now_utc: DateTime<Utc>,
        state_file: &Path,
        writable: bool,
    ) {
        guard.finished = true;
        let persisted = {
            let mut inner = self.inner.lock();
            inner.in_flight = false;
            inner.last_sync_at = Some(now_utc);
            inner.last_sync_trigger = Some(trigger);
            inner.last_sync_status = RemoteSyncStatus::Ok;
            inner.last_sync_error = None;
            inner.auto_retry_count = 0;
            inner.auto_next_retry_at = None;
            inner.scheduled_retry_count = 0;
            inner.scheduled_next_retry_at = None;
            inner.scheduled_suppressed_slot = None;
            inner.scheduled_suppressed_until = None;
            if trigger == RemoteSyncTrigger::Scheduled {
                inner.pending_auto_sync_at = None;
            }
            persisted_snapshot(&inner)
        };
        if writable {
            save_persisted_state(state_file, &persisted);
        }
    }

    /// Records a failed upload outcome with sanitized error and bounded retry backoff.
    pub(crate) fn finish_upload_err(
        &self,
        guard: &mut UploadFlightGuard<'_>,
        ctx: UploadErrorContext<'_>,
    ) {
        guard.finished = true;
        let persisted = {
            let mut inner = self.inner.lock();
            inner.in_flight = false;
            inner.last_sync_trigger = Some(ctx.trigger);
            inner.last_sync_status = RemoteSyncStatus::Error;
            inner.last_sync_error = Some(ctx.sanitized_err);
            let backoff = ChronoDuration::minutes(RETRY_BACKOFF_MINUTES);
            match ctx.trigger {
                RemoteSyncTrigger::Auto => {
                    inner.auto_retry_count = inner.auto_retry_count.saturating_add(1);
                    if inner.auto_retry_count <= MAX_BACKGROUND_RETRIES {
                        let retry_at = ctx.now_utc + backoff;
                        inner.auto_next_retry_at = Some(retry_at);
                        if inner.pending_auto_sync_at.is_none() {
                            inner.pending_auto_sync_at = Some(retry_at);
                        }
                    } else {
                        inner.auto_next_retry_at = None;
                    }
                }
                RemoteSyncTrigger::Scheduled => {
                    inner.scheduled_retry_count = inner.scheduled_retry_count.saturating_add(1);
                    if inner.scheduled_retry_count <= MAX_BACKGROUND_RETRIES {
                        inner.scheduled_next_retry_at = Some(ctx.now_utc + backoff);
                    } else {
                        inner.scheduled_next_retry_at = None;
                        match ctx.cfg.schedule_kind {
                            RemoteBackupScheduleKind::Daily | RemoteBackupScheduleKind::Weekly => {
                                inner.scheduled_suppressed_slot = ctx.scheduled_slot;
                            }
                            RemoteBackupScheduleKind::Interval => {
                                let hours = i64::from(ctx.cfg.effective_interval_hours());
                                inner.scheduled_suppressed_until =
                                    Some(ctx.now_utc + ChronoDuration::hours(hours));
                            }
                        }
                    }
                }
                RemoteSyncTrigger::Manual => {}
            }
            persisted_snapshot(&inner)
        };
        if ctx.writable {
            save_persisted_state(ctx.state_file, &persisted);
        }
    }

    #[cfg(test)]
    pub(crate) fn set_debounce_override(&self, delay: Option<ChronoDuration>) {
        self.inner.lock().debounce_override = delay;
    }
}

/// Drop guard that resets `in_flight` if an async upload task is cancelled before finishing.
pub(crate) struct UploadFlightGuard<'a> {
    coord: &'a RemoteBackupSyncCoord,
    prev_status: RemoteSyncStatus,
    finished: bool,
}

impl Drop for UploadFlightGuard<'_> {
    fn drop(&mut self) {
        if !self.finished {
            let mut inner = self.coord.inner.lock();
            inner.in_flight = false;
            if inner.last_sync_status == RemoteSyncStatus::Syncing {
                inner.last_sync_status = self.prev_status;
            }
        }
    }
}

fn format_utc_rfc3339(dt: DateTime<Utc>) -> String {
    dt.to_rfc3339_opts(SecondsFormat::Secs, true)
}

fn effective_debounce_duration(
    inner: &SyncRuntimeInner,
    cfg: &RemoteBackupConfig,
) -> ChronoDuration {
    #[cfg(test)]
    if let Some(ov) = inner.debounce_override {
        return ov;
    }
    let _ = inner;
    ChronoDuration::minutes(i64::from(cfg.effective_debounce_minutes()))
}

fn persisted_snapshot(inner: &SyncRuntimeInner) -> RemoteBackupPersistedState {
    let status = match inner.last_sync_status {
        RemoteSyncStatus::Syncing => {
            if inner.last_sync_at.is_some() {
                RemoteSyncStatus::Ok
            } else {
                RemoteSyncStatus::Idle
            }
        }
        other => other,
    };
    RemoteBackupPersistedState {
        last_sync_at: inner.last_sync_at.map(format_utc_rfc3339),
        last_sync_trigger: inner.last_sync_trigger,
        last_sync_status: status,
        last_sync_error: inner.last_sync_error.clone(),
    }
}

fn load_persisted_state(path: &Path) -> Option<RemoteBackupPersistedState> {
    let bytes = fs::read(path).ok()?;
    serde_json::from_slice(&bytes).ok()
}

fn save_persisted_state(path: &Path, state: &RemoteBackupPersistedState) {
    if let Ok(bytes) = serde_json::to_vec_pretty(state)
        && let Err(err) = atomic_write(path, &bytes)
    {
        tracing::warn!("failed to persist remote backup sync state: {err}");
    }
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;
    use std::sync::atomic::{AtomicUsize, Ordering};

    use super::*;
    use crate::remote_backup::types::RemoteBackupProvider;

    fn auto_cfg() -> RemoteBackupConfig {
        let mut cfg = RemoteBackupConfig {
            enabled: true,
            provider: RemoteBackupProvider::Webdav,
            auto_sync_enabled: true,
            auto_sync_debounce_minutes: 5,
            ..Default::default()
        };
        cfg.webdav.url = "https://dav.example.com".to_string();
        cfg
    }

    #[test]
    fn debounce_coalesces_rapid_mutations_into_single_upload_and_manual_clears_pending() {
        let dir = tempfile::tempdir().unwrap();
        let state_file = dir.path().join("remote-backup.state.json");
        let cfg = auto_cfg();
        let coord = RemoteBackupSyncCoord::new(&state_file, &cfg);

        let t0 = Utc.with_ymd_and_hms(2026, 12, 14, 10, 0, 0).unwrap();
        coord.notify_change_at(&cfg, true, t0);
        coord.notify_change_at(&cfg, true, t0 + ChronoDuration::seconds(30));
        coord.notify_change_at(&cfg, true, t0 + ChronoDuration::minutes(2));

        // Deadline was pushed out to t0 + 2m + 5m = 10:07:00
        let status = coord.runtime_status(&cfg, t0 + ChronoDuration::minutes(3));
        assert_eq!(
            status.pending_auto_sync_at.as_deref(),
            Some("2026-12-14T10:07:00Z")
        );
        assert!(
            coord
                .next_due_background_trigger(&cfg, t0 + ChronoDuration::minutes(6))
                .is_none()
        );

        let due = coord.next_due_background_trigger(&cfg, t0 + ChronoDuration::minutes(7));
        assert_eq!(
            due,
            Some(DueBackgroundSync {
                trigger: RemoteSyncTrigger::Auto,
                scheduled_slot: None,
            })
        );

        // Starting and finishing one auto upload clears the pending deadline
        let mut flight = coord.begin_upload(RemoteSyncTrigger::Auto);
        assert!(
            coord
                .next_due_background_trigger(&cfg, t0 + ChronoDuration::minutes(7))
                .is_none()
        );
        coord.finish_upload_ok(
            &mut flight,
            RemoteSyncTrigger::Auto,
            t0 + ChronoDuration::minutes(7),
            &state_file,
            true,
        );
        assert!(
            coord
                .next_due_background_trigger(&cfg, t0 + ChronoDuration::minutes(8))
                .is_none()
        );

        // Reloading state from disk preserves lastSyncAt and lastSyncTrigger across restarts
        let reloaded = RemoteBackupSyncCoord::new(&state_file, &cfg);
        let st_reloaded = reloaded.runtime_status(&cfg, t0 + ChronoDuration::minutes(8));
        assert_eq!(
            st_reloaded.last_sync_at.as_deref(),
            Some("2026-12-14T10:07:00Z")
        );
        assert_eq!(st_reloaded.last_sync_trigger, Some(RemoteSyncTrigger::Auto));
        assert_eq!(st_reloaded.last_sync_status, RemoteSyncStatus::Ok);

        // Arming auto-sync then running manual backup clears pendingAutoSyncAt
        reloaded.notify_change_at(&cfg, true, t0 + ChronoDuration::minutes(9));
        assert!(
            reloaded
                .runtime_status(&cfg, t0 + ChronoDuration::minutes(9))
                .pending_auto_sync_at
                .is_some()
        );
        let mut manual = reloaded.begin_upload(RemoteSyncTrigger::Manual);
        reloaded.finish_upload_ok(
            &mut manual,
            RemoteSyncTrigger::Manual,
            t0 + ChronoDuration::minutes(10),
            &state_file,
            true,
        );
        let st_after = reloaded.runtime_status(&cfg, t0 + ChronoDuration::minutes(10));
        assert!(st_after.pending_auto_sync_at.is_none());
        assert_eq!(st_after.last_sync_trigger, Some(RemoteSyncTrigger::Manual));
    }

    #[test]
    fn failed_auto_sync_backs_off_and_stops_after_max_retries() {
        let dir = tempfile::tempdir().unwrap();
        let state_file = dir.path().join("remote-backup.state.json");
        let cfg = auto_cfg();
        let coord = RemoteBackupSyncCoord::new(&state_file, &cfg);

        let mut now = Utc.with_ymd_and_hms(2026, 12, 14, 12, 0, 0).unwrap();
        coord.notify_change_at(&cfg, true, now);
        now += ChronoDuration::minutes(5);

        // Initial attempt + 3 retries = 4 total attempts, each spaced by 5 min
        for attempt in 0..4 {
            assert_eq!(
                coord
                    .next_due_background_trigger(&cfg, now)
                    .map(|d| d.trigger),
                Some(RemoteSyncTrigger::Auto),
                "expected attempt {attempt} to be due"
            );
            let mut flight = coord.begin_upload(RemoteSyncTrigger::Auto);
            coord.finish_upload_err(
                &mut flight,
                UploadErrorContext {
                    trigger: RemoteSyncTrigger::Auto,
                    sanitized_err: "network offline".to_string(),
                    scheduled_slot: None,
                    cfg: &cfg,
                    now_utc: now,
                    state_file: &state_file,
                    writable: true,
                },
            );
            // 1 minute later must still be inside backoff (or exhausted after 4th)
            assert!(
                coord
                    .next_due_background_trigger(&cfg, now + ChronoDuration::minutes(1))
                    .is_none()
            );
            now += ChronoDuration::minutes(5);
        }

        // After 3 retries exhausted, no further tight-loop retries occur until a new mutation arrives
        assert!(
            coord
                .next_due_background_trigger(&cfg, now + ChronoDuration::hours(2))
                .is_none()
        );
    }

    #[tokio::test]
    async fn single_flight_guard_prevents_concurrent_uploads() {
        let dir = tempfile::tempdir().unwrap();
        let state_file = dir.path().join("remote-backup.state.json");
        let cfg = auto_cfg();
        let coord = Arc::new(RemoteBackupSyncCoord::new(&state_file, &cfg));

        let active = Arc::new(AtomicUsize::new(0));
        let max_seen = Arc::new(AtomicUsize::new(0));

        // Background try_lock returns None while manual lock is held
        let hold = coord.lock_upload().await;
        assert!(coord.try_lock_upload().is_none());
        drop(hold);

        let mut handles = Vec::new();
        for _ in 0..4 {
            let c = Arc::clone(&coord);
            let a = Arc::clone(&active);
            let m = Arc::clone(&max_seen);
            handles.push(tokio::spawn(async move {
                let _guard = c.lock_upload().await;
                let cur = a.fetch_add(1, Ordering::SeqCst) + 1;
                m.fetch_max(cur, Ordering::SeqCst);
                tokio::task::yield_now().await;
                a.fetch_sub(1, Ordering::SeqCst);
            }));
        }
        for h in handles {
            h.await.unwrap();
        }
        assert_eq!(max_seen.load(Ordering::SeqCst), 1);
    }
}
