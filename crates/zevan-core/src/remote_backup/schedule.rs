//! Pure schedule calculation, time parsing, and error sanitization for remote backup sync.

use chrono::{
    DateTime, Datelike, Days, Duration, LocalResult, NaiveDate, NaiveTime, TimeZone, Utc,
};

use crate::{
    error::{ZevanError, ZevanResult},
    redact::{PAYLOAD_REDACTED_VALUE, redact_error_text},
    store::truncate_utf8_bytes,
};

use super::types::{RemoteBackupConfig, RemoteBackupScheduleKind};

const MAX_SYNC_ERROR_BYTES: usize = 240;

/// Evaluated schedule status for one wall-clock instant.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct ScheduleDecision {
    pub is_due: bool,
    pub most_recent_slot: Option<DateTime<Utc>>,
    pub next_run_at: Option<DateTime<Utc>>,
}

/// Parses a 24-hour local `HH:MM` schedule time string into `(hour, minute)`.
pub(crate) fn parse_schedule_time(raw: &str) -> ZevanResult<(u32, u32)> {
    let trimmed = raw.trim();
    let Some((h_str, m_str)) = trimmed.split_once(':') else {
        return Err(ZevanError::Validation(
            "remoteBackup.scheduleTime must use HH:MM 24-hour format".into(),
        ));
    };
    let valid_digits = (1..=2).contains(&h_str.len())
        && m_str.len() == 2
        && h_str.bytes().all(|b| b.is_ascii_digit())
        && m_str.bytes().all(|b| b.is_ascii_digit());
    if !valid_digits {
        return Err(ZevanError::Validation(
            "remoteBackup.scheduleTime must use HH:MM 24-hour format".into(),
        ));
    }
    let hour: u32 = h_str.parse().map_err(|_| {
        ZevanError::Validation("remoteBackup.scheduleTime hour is out of range".into())
    })?;
    let minute: u32 = m_str.parse().map_err(|_| {
        ZevanError::Validation("remoteBackup.scheduleTime minute is out of range".into())
    })?;
    if hour > 23 || minute > 59 {
        return Err(ZevanError::Validation(
            "remoteBackup.scheduleTime must be between 00:00 and 23:59".into(),
        ));
    }
    Ok((hour, minute))
}

/// Formats `(hour, minute)` into canonical `HH:MM` notation.
pub(crate) fn format_schedule_time(hour: u32, minute: u32) -> String {
    format!("{hour:02}:{minute:02}")
}

/// Resolves a local calendar date and wall-clock time to UTC, stepping forward across DST gaps.
fn resolve_local_datetime<Tz: TimeZone>(
    tz: &Tz,
    date: NaiveDate,
    time: NaiveTime,
) -> Option<DateTime<Utc>> {
    let naive = date.and_time(time);
    match tz.from_local_datetime(&naive) {
        LocalResult::Single(dt) => Some(dt.with_timezone(&Utc)),
        LocalResult::Ambiguous(earliest, _) => Some(earliest.with_timezone(&Utc)),
        LocalResult::None => {
            for offset_min in 1..=180 {
                let shifted = naive + Duration::minutes(offset_min);
                match tz.from_local_datetime(&shifted) {
                    LocalResult::Single(dt) => return Some(dt.with_timezone(&Utc)),
                    LocalResult::Ambiguous(earliest, _) => {
                        return Some(earliest.with_timezone(&Utc));
                    }
                    LocalResult::None => continue,
                }
            }
            None
        }
    }
}

/// Evaluates whether a scheduled remote backup is due and computes the next scheduled UTC instant.
pub(crate) fn evaluate_schedule<Tz: TimeZone>(
    cfg: &RemoteBackupConfig,
    now_local: DateTime<Tz>,
    last_sync_at: Option<DateTime<Utc>>,
    baseline_at: DateTime<Utc>,
) -> ScheduleDecision {
    if !cfg.is_configured() || !cfg.schedule_enabled {
        return ScheduleDecision {
            is_due: false,
            most_recent_slot: None,
            next_run_at: None,
        };
    }

    let now_utc = now_local.with_timezone(&Utc);
    let ref_ts = last_sync_at.unwrap_or(baseline_at);
    let tz = now_local.timezone();
    let today = now_local.date_naive();
    let (hour, minute) = parse_schedule_time(&cfg.schedule_time).unwrap_or((2, 0));
    let target_time = NaiveTime::from_hms_opt(hour, minute, 0).unwrap_or(NaiveTime::MIN);

    match cfg.schedule_kind {
        RemoteBackupScheduleKind::Daily => {
            let Some(today_slot) = resolve_local_datetime(&tz, today, target_time) else {
                return ScheduleDecision {
                    is_due: false,
                    most_recent_slot: None,
                    next_run_at: None,
                };
            };
            let (most_recent_slot, next_future_slot) = if now_utc >= today_slot {
                let tomorrow = today.checked_add_days(Days::new(1));
                let next_slot = tomorrow.and_then(|d| resolve_local_datetime(&tz, d, target_time));
                (Some(today_slot), next_slot)
            } else {
                let yesterday = today.checked_sub_days(Days::new(1));
                let prev_slot = yesterday.and_then(|d| resolve_local_datetime(&tz, d, target_time));
                (prev_slot, Some(today_slot))
            };
            let is_due = most_recent_slot.is_some_and(|slot| ref_ts < slot);
            ScheduleDecision {
                is_due,
                most_recent_slot,
                next_run_at: next_future_slot,
            }
        }
        RemoteBackupScheduleKind::Weekly => {
            let target_wd = if (1..=7).contains(&cfg.schedule_weekday) {
                u32::from(cfg.schedule_weekday)
            } else {
                7
            };
            let now_wd = now_local.weekday().number_from_monday();
            let days_since = (now_wd + 7 - target_wd) % 7;
            let Some(candidate_date) = today.checked_sub_days(Days::new(u64::from(days_since)))
            else {
                return ScheduleDecision {
                    is_due: false,
                    most_recent_slot: None,
                    next_run_at: None,
                };
            };
            let Some(candidate_slot) = resolve_local_datetime(&tz, candidate_date, target_time)
            else {
                return ScheduleDecision {
                    is_due: false,
                    most_recent_slot: None,
                    next_run_at: None,
                };
            };
            let (most_recent_slot, next_future_slot) = if now_utc >= candidate_slot {
                let next_date = candidate_date.checked_add_days(Days::new(7));
                let next_slot = next_date.and_then(|d| resolve_local_datetime(&tz, d, target_time));
                (Some(candidate_slot), next_slot)
            } else {
                let prev_date = candidate_date.checked_sub_days(Days::new(7));
                let prev_slot = prev_date.and_then(|d| resolve_local_datetime(&tz, d, target_time));
                (prev_slot, Some(candidate_slot))
            };
            let is_due = most_recent_slot.is_some_and(|slot| ref_ts < slot);
            ScheduleDecision {
                is_due,
                most_recent_slot,
                next_run_at: next_future_slot,
            }
        }
        RemoteBackupScheduleKind::Interval => {
            let hours = i64::from(cfg.effective_interval_hours());
            let due_at = ref_ts + Duration::hours(hours);
            if now_utc >= due_at {
                ScheduleDecision {
                    is_due: true,
                    most_recent_slot: Some(due_at),
                    next_run_at: Some(now_utc),
                }
            } else {
                ScheduleDecision {
                    is_due: false,
                    most_recent_slot: None,
                    next_run_at: Some(due_at),
                }
            }
        }
    }
}

/// Scrubs known secret literals, auth headers, and URL credentials from a sync error string.
pub(crate) fn sanitize_remote_backup_error(raw: &str, secrets: &[&str]) -> String {
    let mut text = raw.to_string();

    let mut literals: Vec<&str> = secrets
        .iter()
        .copied()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .collect();
    literals.sort_by_key(|s| std::cmp::Reverse(s.len()));
    literals.dedup();
    for secret in literals {
        text = text.replace(secret, PAYLOAD_REDACTED_VALUE);
    }

    text = redact_error_text(&text);
    text = redact_basic_auth_tokens(&text);

    let collapsed = text.split_whitespace().collect::<Vec<_>>().join(" ");
    if collapsed.is_empty() {
        return "remote backup sync failed".to_string();
    }
    let (short, truncated) = truncate_utf8_bytes(&collapsed, MAX_SYNC_ERROR_BYTES);
    if truncated {
        format!("{short}...")
    } else {
        short
    }
}

/// Replaces inline `Basic <credentials>` tokens with `[REDACTED]`.
fn redact_basic_auth_tokens(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut rest = input;
    while let Some(idx) = find_ascii_case_insensitive(rest, "basic ") {
        let prefix_end = idx + "basic ".len();
        out.push_str(&rest[..prefix_end]);
        let after = &rest[prefix_end..];
        let token_len = after
            .find(|c: char| c.is_whitespace() || matches!(c, ',' | ';' | '"' | '\'' | ')'))
            .unwrap_or(after.len());
        if token_len > 0 {
            out.push_str(PAYLOAD_REDACTED_VALUE);
            rest = &after[token_len..];
        } else {
            rest = after;
        }
    }
    out.push_str(rest);
    out
}

/// Finds the first byte index of an ASCII lowercase needle within a haystack case-insensitively.
fn find_ascii_case_insensitive(haystack: &str, needle_lower: &str) -> Option<usize> {
    let hay_bytes = haystack.as_bytes();
    let needle_bytes = needle_lower.as_bytes();
    if needle_bytes.is_empty() || needle_bytes.len() > hay_bytes.len() {
        return None;
    }
    for i in 0..=(hay_bytes.len() - needle_bytes.len()) {
        if hay_bytes[i..i + needle_bytes.len()]
            .iter()
            .zip(needle_bytes.iter())
            .all(|(a, b)| a.to_ascii_lowercase() == *b)
        {
            return Some(i);
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use chrono::FixedOffset;

    use super::*;
    use crate::remote_backup::types::{RemoteBackupProvider, RemoteBackupSchedule};

    fn configured_cfg() -> RemoteBackupConfig {
        let mut cfg = RemoteBackupConfig {
            enabled: true,
            provider: RemoteBackupProvider::Webdav,
            schedule_enabled: true,
            ..Default::default()
        };
        cfg.webdav.url = "https://dav.example.com".to_string();
        cfg
    }

    fn dt_utc(year: i32, month: u32, day: u32, h: u32, m: u32, s: u32) -> DateTime<Utc> {
        Utc.with_ymd_and_hms(year, month, day, h, m, s).unwrap()
    }

    fn dt_plus8(year: i32, month: u32, day: u32, h: u32, m: u32, s: u32) -> DateTime<FixedOffset> {
        let tz = FixedOffset::east_opt(8 * 3600).unwrap();
        tz.with_ymd_and_hms(year, month, day, h, m, s).unwrap()
    }

    #[test]
    fn legacy_config_deserialization_migrates_schedule_fields() {
        let daily: RemoteBackupConfig = serde_json::from_str(r#"{"schedule":"daily"}"#).unwrap();
        assert!(daily.schedule_enabled);
        assert_eq!(daily.schedule_kind, RemoteBackupScheduleKind::Daily);
        assert_eq!(daily.schedule, RemoteBackupSchedule::Daily);
        assert_eq!(daily.schedule_time, "02:00");
        assert_eq!(daily.schedule_weekday, 7);
        assert_eq!(daily.schedule_interval_hours, 12);
        assert!(!daily.auto_sync_enabled);
        assert_eq!(daily.auto_sync_debounce_minutes, 5);

        let weekly: RemoteBackupConfig = serde_json::from_str(r#"{"schedule":"weekly"}"#).unwrap();
        assert!(weekly.schedule_enabled);
        assert_eq!(weekly.schedule_kind, RemoteBackupScheduleKind::Weekly);
        assert_eq!(weekly.schedule, RemoteBackupSchedule::Weekly);

        let off: RemoteBackupConfig = serde_json::from_str(r#"{"schedule":"off"}"#).unwrap();
        assert!(!off.schedule_enabled);
        assert_eq!(off.schedule_kind, RemoteBackupScheduleKind::Daily);
        assert_eq!(off.schedule, RemoteBackupSchedule::Off);

        // Explicit scheduleEnabled=false overrides stale legacy schedule value
        let disabled: RemoteBackupConfig = serde_json::from_str(
            r#"{"schedule":"weekly","scheduleEnabled":false,"scheduleKind":"weekly"}"#,
        )
        .unwrap();
        assert!(!disabled.schedule_enabled);
        assert_eq!(disabled.schedule_kind, RemoteBackupScheduleKind::Weekly);
        assert_eq!(disabled.schedule, RemoteBackupSchedule::Off);
    }

    #[test]
    fn daily_schedule_next_run_and_missed_window_catch_up() {
        let mut cfg = configured_cfg();
        cfg.schedule_kind = RemoteBackupScheduleKind::Daily;
        cfg.schedule_time = "02:00".to_string();

        // 2026-12-14 01:30+08 (before today's 02:00+08) with sync yesterday evening -> not due
        let now_before = dt_plus8(2026, 12, 14, 1, 30, 0);
        let last_ok = dt_plus8(2026, 12, 13, 20, 0, 0).with_timezone(&Utc);
        let dec = evaluate_schedule(&cfg, now_before, Some(last_ok), last_ok);
        assert!(!dec.is_due);
        assert_eq!(
            dec.next_run_at,
            Some(dt_plus8(2026, 12, 14, 2, 0, 0).with_timezone(&Utc))
        );

        // Woke up at 2026-12-14 09:15+08 after missing 02:00+08 -> due immediately
        let now_after_wake = dt_plus8(2026, 12, 14, 9, 15, 0);
        let dec_wake = evaluate_schedule(&cfg, now_after_wake, Some(last_ok), last_ok);
        assert!(dec_wake.is_due);
        assert_eq!(
            dec_wake.next_run_at,
            Some(dt_plus8(2026, 12, 15, 2, 0, 0).with_timezone(&Utc))
        );

        // Already synced at 02:05+08 today -> not due, next run is tomorrow 02:00+08
        let synced_today = dt_plus8(2026, 12, 14, 2, 5, 0).with_timezone(&Utc);
        let dec_done = evaluate_schedule(&cfg, now_after_wake, Some(synced_today), synced_today);
        assert!(!dec_done.is_due);
        assert_eq!(
            dec_done.next_run_at,
            Some(dt_plus8(2026, 12, 15, 2, 0, 0).with_timezone(&Utc))
        );
    }

    #[test]
    fn weekly_schedule_next_run_and_missed_window_catch_up() {
        let mut cfg = configured_cfg();
        cfg.schedule_kind = RemoteBackupScheduleKind::Weekly;
        cfg.schedule_weekday = 7; // Sunday
        cfg.schedule_time = "03:30".to_string();

        // 2026-12-13 is Sunday; before 03:30 UTC -> next run is today 03:30 UTC
        let sun_before = dt_utc(2026, 12, 13, 2, 0, 0);
        let last_week = dt_utc(2026, 12, 6, 4, 0, 0);
        let dec1 = evaluate_schedule(&cfg, sun_before, Some(last_week), last_week);
        assert!(!dec1.is_due);
        assert_eq!(dec1.next_run_at, Some(dt_utc(2026, 12, 13, 3, 30, 0)));

        // Laptop slept through Sunday 03:30 and woke up Monday 2026-12-14 10:00 -> due immediately
        let mon_wake = dt_utc(2026, 12, 14, 10, 0, 0);
        let dec2 = evaluate_schedule(&cfg, mon_wake, Some(last_week), last_week);
        assert!(dec2.is_due);
        assert_eq!(dec2.next_run_at, Some(dt_utc(2026, 12, 20, 3, 30, 0)));

        // Already synced on Sunday 03:35 -> Monday is not due, next run is next Sunday
        let sun_synced = dt_utc(2026, 12, 13, 3, 35, 0);
        let dec3 = evaluate_schedule(&cfg, mon_wake, Some(sun_synced), sun_synced);
        assert!(!dec3.is_due);
        assert_eq!(dec3.next_run_at, Some(dt_utc(2026, 12, 20, 3, 30, 0)));
    }

    #[test]
    fn interval_schedule_next_run_and_wake_catch_up() {
        let mut cfg = configured_cfg();
        cfg.schedule_kind = RemoteBackupScheduleKind::Interval;
        cfg.schedule_interval_hours = 6;

        let baseline = dt_utc(2026, 12, 14, 8, 0, 0);
        // Never synced yet: next run is baseline + 6h
        let dec_initial = evaluate_schedule(&cfg, dt_utc(2026, 12, 14, 9, 0, 0), None, baseline);
        assert!(!dec_initial.is_due);
        assert_eq!(
            dec_initial.next_run_at,
            Some(dt_utc(2026, 12, 14, 14, 0, 0))
        );

        // Last sync at 08:00, woke at 15:30 (>= 14:00) -> due immediately
        let wake = dt_utc(2026, 12, 14, 15, 30, 0);
        let dec_due = evaluate_schedule(&cfg, wake, Some(baseline), baseline);
        assert!(dec_due.is_due);
        assert_eq!(dec_due.next_run_at, Some(wake));
    }

    #[test]
    fn sanitize_error_strips_passwords_tokens_keys_and_urls() {
        let raw = "PUT https://alice:dav-pass-9988@dav.example.com/bak?token=ghp_secret12345 failed:\nAuthorization: Bearer my-pat-7766, Basic dXNlcjpwYXNz, secret=s3-key-4433, passphrase=e2e-phrase-2211";
        let clean = sanitize_remote_backup_error(
            raw,
            &[
                "dav-pass-9988",
                "s3-key-4433",
                "my-pat-7766",
                "e2e-phrase-2211",
            ],
        );
        for secret in [
            "dav-pass-9988",
            "ghp_secret12345",
            "my-pat-7766",
            "dXNlcjpwYXNz",
            "s3-key-4433",
            "e2e-phrase-2211",
        ] {
            assert!(
                !clean.contains(secret),
                "sanitized error leaked `{secret}`: {clean}"
            );
        }
        assert!(!clean.contains('\n'));
    }
}
