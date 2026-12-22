//! Remote snapshot backup orchestration: upload, prune, emergency-backed restore, and background sync.

use std::sync::Arc;

use chrono::{DateTime, Local, Utc};

use crate::{
    backup::{BackupActionPayload, BackupBundle, parse_backup_action_payload},
    config::save_versioned_json,
    config_io::atomic_write,
    error::{ZevanError, ZevanResult},
    skills::backup::SkillsBackupLimits,
    state::GatewayState,
};

use super::{
    build_snapshot_filename,
    credentials::{RemoteBackupSecrets, load_remote_secrets, save_remote_secrets},
    crypto::{decrypt_backup_bytes, encrypt_backup_bytes, is_encrypted_backup},
    current_host_slug, github, parse_snapshot_info, s3,
    schedule::sanitize_remote_backup_error,
    sync_coord::UploadErrorContext,
    types::{
        RemoteBackupConfig, RemoteBackupConfigView, RemoteBackupDeleteResult, RemoteBackupProvider,
        RemoteBackupRestorePayload, RemoteBackupRestoreResult, RemoteBackupSchedule,
        RemoteBackupScheduleKind, RemoteBackupTestResult, RemoteBackupUploadPayload,
        RemoteBackupUploadResult, RemoteSnapshotInfo, RemoteSnapshotsListResponse,
        RemoteSyncTrigger, UpdateRemoteBackupConfigPayload,
    },
    validate_snapshot_filename, webdav,
};

fn credential_path(state: &GatewayState, cfg: &crate::config::AppConfig) -> std::path::PathBuf {
    let base = &state.paths.remote_backup_secrets_file;
    cfg.remote_credentials_id.as_ref().map_or_else(
        || base.clone(),
        |id| base.with_extension(format!("{}.bin", crate::config::sha256_hex(id.as_bytes()))),
    )
}

fn paired_secrets(
    state: &GatewayState,
    cfg: &crate::config::AppConfig,
) -> ZevanResult<RemoteBackupSecrets> {
    let path = credential_path(state, cfg);
    if cfg.remote_credentials_id.is_some() && std::fs::metadata(&path)?.len() == 0 {
        return Err(ZevanError::Conflict(
            "missing backup credential generation".into(),
        ));
    }
    load_remote_secrets(&path)
}

/// Returns the redacted remote backup configuration view with secret flags and runtime sync status.
pub(crate) fn get_config_view(state: &GatewayState) -> ZevanResult<RemoteBackupConfigView> {
    let snap = state.current_snapshot();
    let secrets = paired_secrets(state, &snap.config.data)?;
    let mut cfg = snap.config.data.remote_backup.clone();
    let runtime = state.remote_backup_sync.runtime_status(&cfg, Local::now());
    cfg.last_backup_at = state
        .remote_backup_sync
        .last_sync_unix()
        .or(cfg.last_backup_at);
    cfg.last_backup_error = runtime.last_sync_error.clone();
    Ok(RemoteBackupConfigView::from_parts(
        cfg,
        secrets.flags(),
        runtime,
    ))
}

/// Builds and validates a normalized `RemoteBackupConfig` by overlaying an update payload onto `prev`.
fn build_effective_config(
    prev: &RemoteBackupConfig,
    payload: &UpdateRemoteBackupConfigPayload,
) -> ZevanResult<RemoteBackupConfig> {
    let (schedule_enabled, schedule_kind) = match payload.schedule_enabled {
        Some(enabled) => (enabled, payload.schedule_kind.unwrap_or(prev.schedule_kind)),
        None => {
            let legacy = payload.schedule.unwrap_or(RemoteBackupSchedule::Off);
            let enabled = legacy != RemoteBackupSchedule::Off;
            let kind = payload.schedule_kind.unwrap_or(match legacy {
                RemoteBackupSchedule::Weekly => RemoteBackupScheduleKind::Weekly,
                RemoteBackupSchedule::Interval => RemoteBackupScheduleKind::Interval,
                RemoteBackupSchedule::Daily => RemoteBackupScheduleKind::Daily,
                RemoteBackupSchedule::Off => prev.schedule_kind,
            });
            (enabled, kind)
        }
    };

    let mut next_remote = RemoteBackupConfig {
        enabled: payload.enabled,
        provider: payload.provider,
        schedule: payload.schedule.unwrap_or(RemoteBackupSchedule::Off),
        auto_sync_enabled: payload.auto_sync_enabled.unwrap_or(prev.auto_sync_enabled),
        auto_sync_debounce_minutes: payload
            .auto_sync_debounce_minutes
            .unwrap_or(prev.auto_sync_debounce_minutes),
        schedule_enabled,
        schedule_kind,
        schedule_time: payload
            .schedule_time
            .clone()
            .unwrap_or_else(|| prev.schedule_time.clone()),
        schedule_weekday: payload.schedule_weekday.unwrap_or(prev.schedule_weekday),
        schedule_interval_hours: payload
            .schedule_interval_hours
            .unwrap_or(prev.schedule_interval_hours),
        keep_count: payload.keep_count,
        include_skills: payload.include_skills,
        max_upload_mb: payload.max_upload_mb.unwrap_or(prev.max_upload_mb),
        skip_skill_over_mb: match payload.skip_skill_over_mb {
            None => prev.skip_skill_over_mb,
            Some(0) => None,
            Some(v) => Some(v),
        },
        encrypt: payload.encrypt,
        redact_secrets: payload.redact_secrets,
        webdav: payload.webdav.clone(),
        s3: payload.s3.clone(),
        github: payload.github.clone(),
        last_backup_at: prev.last_backup_at,
        last_backup_error: prev.last_backup_error.clone(),
    };
    next_remote.normalize_and_validate()?;
    Ok(next_remote)
}

/// Persists updated non-secret config to `config.json` and secret fields to the protected store.
pub(crate) async fn update_config(
    state: &GatewayState,
    payload: UpdateRemoteBackupConfigPayload,
) -> ZevanResult<RemoteBackupConfigView> {
    let snap = state.current_snapshot();
    snap.ensure_writable()?;
    let mut next_remote = build_effective_config(&snap.config.data.remote_backup, &payload)?;

    let mut secrets = paired_secrets(state, &snap.config.data)?;
    secrets.apply_patch(
        payload.password,
        payload.secret_key,
        payload.token,
        payload.passphrase,
    );

    let mut next_cfg = snap.config.data.clone();
    next_cfg.remote_backup = next_remote.clone();
    next_cfg.remote_credentials_id = Some(uuid::Uuid::new_v4().to_string());
    next_cfg.validate()?;
    let path = credential_path(state, &next_cfg);
    save_remote_secrets(&path, &secrets)?;
    if let Err(err) = save_versioned_json(
        &state.paths.config_file,
        &state.paths.backups_dir,
        "config",
        Some(snap.config.revision.as_str()),
        &next_cfg,
    ) {
        std::fs::remove_file(path)?;
        return Err(err);
    }
    state.reload_from_disk().await?;
    if snap.config.data.remote_credentials_id.is_some() {
        let previous = credential_path(state, &snap.config.data);
        if let Err(err) = std::fs::remove_file(previous) {
            tracing::warn!(%err,"cannot retire backup credentials");
        }
    }
    state.remote_backup_sync.on_config_updated(&next_remote);

    let runtime = state
        .remote_backup_sync
        .runtime_status(&next_remote, Local::now());
    next_remote.last_backup_at = state
        .remote_backup_sync
        .last_sync_unix()
        .or(next_remote.last_backup_at);
    next_remote.last_backup_error = runtime.last_sync_error.clone();

    Ok(RemoteBackupConfigView::from_parts(
        next_remote,
        secrets.flags(),
        runtime,
    ))
}

/// Tests connectivity against either an optional stateless draft payload or stored config.
pub(crate) async fn test_connection(
    state: &GatewayState,
    draft: Option<UpdateRemoteBackupConfigPayload>,
) -> ZevanResult<RemoteBackupTestResult> {
    let snap = state.current_snapshot();
    let mut secrets = paired_secrets(state, &snap.config.data)?;
    let cfg = match draft {
        Some(payload) => {
            let effective = build_effective_config(&snap.config.data.remote_backup, &payload)?;
            secrets.apply_non_empty_patch(
                payload.password.as_deref(),
                payload.secret_key.as_deref(),
                payload.token.as_deref(),
                payload.passphrase.as_deref(),
            );
            effective
        }
        None => snap.config.data.remote_backup.clone(),
    };

    let count = match cfg.provider {
        RemoteBackupProvider::Webdav => {
            webdav::test_connection(&cfg.webdav, secrets.webdav_password.as_deref()).await?
        }
        RemoteBackupProvider::S3 => {
            let secret = secrets.s3_secret_access_key.as_deref().unwrap_or_default();
            s3::test_connection(&cfg.s3, secret).await?
        }
        RemoteBackupProvider::Github => {
            let token = secrets.github_token.as_deref().unwrap_or_default();
            github::test_connection(&cfg.github, token).await?
        }
    };

    Ok(RemoteBackupTestResult {
        ok: true,
        provider: cfg.provider,
        message: format!("connected successfully ({count} snapshot(s) found)"),
        snapshot_count: count,
    })
}

/// Lists remote snapshots from the active provider.
pub(crate) async fn list_snapshots(
    state: &GatewayState,
) -> ZevanResult<RemoteSnapshotsListResponse> {
    let snap = state.current_snapshot();
    let cfg = &snap.config.data.remote_backup;
    let secrets = paired_secrets(state, &snap.config.data)?;
    let snapshots = list_from_provider(cfg, &secrets).await?;
    Ok(RemoteSnapshotsListResponse {
        provider: cfg.provider,
        snapshots,
    })
}

async fn list_from_provider(
    cfg: &RemoteBackupConfig,
    secrets: &RemoteBackupSecrets,
) -> ZevanResult<Vec<RemoteSnapshotInfo>> {
    match cfg.provider {
        RemoteBackupProvider::Webdav => {
            webdav::list_snapshots(&cfg.webdav, secrets.webdav_password.as_deref()).await
        }
        RemoteBackupProvider::S3 => {
            let secret = secrets.s3_secret_access_key.as_deref().unwrap_or_default();
            s3::list_snapshots(&cfg.s3, secret).await
        }
        RemoteBackupProvider::Github => {
            let token = secrets.github_token.as_deref().unwrap_or_default();
            github::list_snapshots(&cfg.github, token).await
        }
    }
}

/// Returns the effective upload byte ceiling for the active remote backup provider.
pub(crate) fn effective_provider_upload_limit(cfg: &RemoteBackupConfig) -> usize {
    let configured = cfg.max_upload_bytes();
    match cfg.provider {
        RemoteBackupProvider::Github => github::effective_github_upload_limit(configured),
        RemoteBackupProvider::Webdav | RemoteBackupProvider::S3 => configured,
    }
}

async fn upload_to_provider(
    cfg: &RemoteBackupConfig,
    secrets: &RemoteBackupSecrets,
    filename: &str,
    bytes: Vec<u8>,
) -> ZevanResult<()> {
    match cfg.provider {
        RemoteBackupProvider::Webdav => {
            webdav::upload_snapshot(
                &cfg.webdav,
                secrets.webdav_password.as_deref(),
                filename,
                bytes,
            )
            .await
        }
        RemoteBackupProvider::S3 => {
            let secret = secrets.s3_secret_access_key.as_deref().unwrap_or_default();
            s3::upload_snapshot(&cfg.s3, secret, filename, bytes).await
        }
        RemoteBackupProvider::Github => {
            let token = secrets.github_token.as_deref().unwrap_or_default();
            github::upload_snapshot(&cfg.github, token, filename, bytes, cfg.max_upload_bytes())
                .await
        }
    }
}

async fn download_from_provider(
    cfg: &RemoteBackupConfig,
    secrets: &RemoteBackupSecrets,
    filename: &str,
) -> ZevanResult<Vec<u8>> {
    match cfg.provider {
        RemoteBackupProvider::Webdav => {
            webdav::download_snapshot(&cfg.webdav, secrets.webdav_password.as_deref(), filename)
                .await
        }
        RemoteBackupProvider::S3 => {
            let secret = secrets.s3_secret_access_key.as_deref().unwrap_or_default();
            s3::download_snapshot(&cfg.s3, secret, filename).await
        }
        RemoteBackupProvider::Github => {
            let token = secrets.github_token.as_deref().unwrap_or_default();
            github::download_snapshot(&cfg.github, token, filename).await
        }
    }
}

async fn delete_from_provider(
    cfg: &RemoteBackupConfig,
    secrets: &RemoteBackupSecrets,
    filename: &str,
) -> ZevanResult<()> {
    match cfg.provider {
        RemoteBackupProvider::Webdav => {
            webdav::delete_snapshot(&cfg.webdav, secrets.webdav_password.as_deref(), filename).await
        }
        RemoteBackupProvider::S3 => {
            let secret = secrets.s3_secret_access_key.as_deref().unwrap_or_default();
            s3::delete_snapshot(&cfg.s3, secret, filename).await
        }
        RemoteBackupProvider::Github => {
            let token = secrets.github_token.as_deref().unwrap_or_default();
            github::delete_snapshot(&cfg.github, token, filename).await
        }
    }
}

/// Runs a manual snapshot upload serialized by the single-flight upload lock.
pub(crate) async fn upload_snapshot(
    state: Arc<GatewayState>,
    payload: RemoteBackupUploadPayload,
) -> ZevanResult<RemoteBackupUploadResult> {
    let _upload_guard = state.remote_backup_sync.lock_upload().await;
    upload_snapshot_locked(Arc::clone(&state), payload, RemoteSyncTrigger::Manual, None).await
}

/// Exports current configuration (and optional skills), encrypts if enabled, uploads, and prunes old snapshots.
async fn upload_snapshot_locked(
    state: Arc<GatewayState>,
    payload: RemoteBackupUploadPayload,
    trigger: RemoteSyncTrigger,
    scheduled_slot: Option<DateTime<Utc>>,
) -> ZevanResult<RemoteBackupUploadResult> {
    let mut flight = state.remote_backup_sync.begin_upload(trigger);
    let snap = state.current_snapshot();
    let writable = snap.ensure_writable().is_ok();
    let cfg = snap.config.data.remote_backup.clone();
    let secrets = match paired_secrets(&state, &snap.config.data) {
        Ok(s) => s,
        Err(err) => {
            let sanitized = sanitize_remote_backup_error(&err.to_string(), &[]);
            state.remote_backup_sync.finish_upload_err(
                &mut flight,
                UploadErrorContext {
                    trigger,
                    sanitized_err: sanitized,
                    scheduled_slot,
                    cfg: &cfg,
                    now_utc: Utc::now(),
                    state_file: &state.paths.remote_backup_state_file,
                    writable,
                },
            );
            return Err(err);
        }
    };

    let result = execute_snapshot_upload(&state, &snap, &cfg, &secrets, &payload).await;
    match result {
        Ok(upload_res) => {
            state.remote_backup_sync.finish_upload_ok(
                &mut flight,
                trigger,
                Utc::now(),
                &state.paths.remote_backup_state_file,
                writable,
            );
            Ok(upload_res)
        }
        Err(err) => {
            let secret_refs: Vec<&str> = [
                secrets.webdav_password.as_deref(),
                secrets.s3_secret_access_key.as_deref(),
                secrets.github_token.as_deref(),
                secrets.encryption_passphrase.as_deref(),
                payload.passphrase.as_deref(),
            ]
            .into_iter()
            .flatten()
            .collect();
            let sanitized = sanitize_remote_backup_error(&err.to_string(), &secret_refs);
            state.remote_backup_sync.finish_upload_err(
                &mut flight,
                UploadErrorContext {
                    trigger,
                    sanitized_err: sanitized,
                    scheduled_slot,
                    cfg: &cfg,
                    now_utc: Utc::now(),
                    state_file: &state.paths.remote_backup_state_file,
                    writable,
                },
            );
            Err(err)
        }
    }
}

/// Builds the snapshot payload, uploads it to the active remote provider, and prunes stale archives.
async fn execute_snapshot_upload(
    state: &Arc<GatewayState>,
    snap: &Arc<crate::config::ConfigSnapshot>,
    cfg: &RemoteBackupConfig,
    secrets: &RemoteBackupSecrets,
    payload: &RemoteBackupUploadPayload,
) -> ZevanResult<RemoteBackupUploadResult> {
    let include_skills = payload.include_skills.unwrap_or(cfg.include_skills);
    let encrypt = payload.encrypt.unwrap_or(cfg.encrypt);
    let redact = payload.redact_secrets.unwrap_or(cfg.redact_secrets);

    let _skill_guard = if include_skills {
        Some(state.read_skill_storage().await)
    } else {
        None
    };

    let store = Arc::clone(&state.store);
    let skills_dir = state.paths.effective_skills_dir(&snap.config.data.skills);
    let export_snap = Arc::clone(snap);
    let limits = cfg.skills_backup_limits();
    let (raw_bytes, skipped_skills) = tokio::task::spawn_blocking(move || -> ZevanResult<_> {
        let mut bundle = crate::backup::build_export_bundle(&export_snap, redact);
        let mut skipped = Vec::new();
        if include_skills {
            let outcome = crate::skills::backup::export_skills_bundle_with_limits(
                &store,
                &skills_dir,
                limits,
            )?;
            bundle.skills = Some(outcome.bundle);
            skipped = outcome.skipped_skills;
        }
        let bytes = serde_json::to_vec(&bundle)
            .map_err(|e| ZevanError::Internal(format!("backup serialization failed: {e}")))?;
        Ok((bytes, skipped))
    })
    .await
    .map_err(|e| ZevanError::Internal(format!("backup export task failed: {e}")))??;

    drop(_skill_guard);
    let final_bytes = if encrypt {
        let passphrase = payload
            .passphrase
            .as_deref()
            .filter(|s| !s.is_empty())
            .or(secrets.encryption_passphrase.as_deref())
            .ok_or_else(|| {
                ZevanError::Validation(
                    "encryption is enabled but no encryption passphrase is configured".into(),
                )
            })?;
        let pass_owned = passphrase.to_string();
        tokio::task::spawn_blocking(move || encrypt_backup_bytes(&raw_bytes, &pass_owned))
            .await
            .map_err(|e| ZevanError::Internal(format!("backup encryption task failed: {e}")))??
    } else {
        raw_bytes
    };

    let effective_limit = effective_provider_upload_limit(cfg);
    if final_bytes.len() > effective_limit {
        let actual_mib = final_bytes.len() as f64 / (1024.0 * 1024.0);
        let limit_mib = effective_limit as f64 / (1024.0 * 1024.0);
        let detail = if cfg.provider == RemoteBackupProvider::Github
            && cfg.max_upload_bytes() > github::GITHUB_PLATFORM_MAX_BYTES
        {
            format!(
                "backup archive ({actual_mib:.1} MiB) exceeds the {limit_mib:.0} MiB effective GitHub upload limit (GitHub Contents API 100 MiB platform ceiling); configure skipSkillOverMb, disable includeSkills, or switch to S3/WebDAV"
            )
        } else {
            format!(
                "backup archive ({actual_mib:.1} MiB) exceeds the configured {limit_mib:.0} MiB upload limit; raise maxUploadMb or configure skipSkillOverMb"
            )
        };
        return Err(ZevanError::Validation(detail));
    }

    let size_bytes = final_bytes.len() as u64;
    let host = current_host_slug();
    let filename = build_snapshot_filename(&host, encrypt, include_skills);

    upload_to_provider(cfg, secrets, &filename, final_bytes).await?;

    // Prune excess snapshots beyond `keep_count`
    let mut pruned = Vec::new();
    if let Ok(mut existing) = list_from_provider(cfg, secrets).await {
        existing.sort_by(|a, b| b.name.cmp(&a.name));
        for stale in existing.into_iter().skip(cfg.keep_count.max(1)) {
            if stale.name != filename
                && delete_from_provider(cfg, secrets, &stale.name)
                    .await
                    .is_ok()
            {
                pruned.push(stale.name);
            }
        }
    }

    let snapshot =
        parse_snapshot_info(&filename, size_bytes, cfg.provider).unwrap_or(RemoteSnapshotInfo {
            name: filename,
            created_at: Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Secs, true),
            host,
            size_bytes,
            encrypted: encrypt,
            include_skills,
            provider: cfg.provider,
        });

    Ok(RemoteBackupUploadResult {
        ok: true,
        snapshot,
        pruned,
        skipped_skills,
    })
}

/// Downloads a remote snapshot, creates a local emergency backup first, and restores atomically.
pub(crate) async fn restore_snapshot(
    state: Arc<GatewayState>,
    payload: RemoteBackupRestorePayload,
) -> ZevanResult<RemoteBackupRestoreResult> {
    let _upload_guard = state.remote_backup_sync.lock_upload().await;
    let clean_name = validate_snapshot_filename(&payload.name)?.to_string();
    let snap = state.current_snapshot();
    snap.ensure_writable()?;
    let cfg = snap.config.data.remote_backup.clone();
    let secrets = paired_secrets(&state, &snap.config.data)?;

    let raw_bytes = download_from_provider(&cfg, &secrets, &clean_name).await?;
    let plain_bytes = if is_encrypted_backup(&raw_bytes) || clean_name.ends_with(".enc") {
        let passphrase = payload
            .passphrase
            .as_deref()
            .filter(|s| !s.is_empty())
            .or(secrets.encryption_passphrase.as_deref())
            .ok_or_else(|| {
                ZevanError::Validation(
                    "snapshot is encrypted; provide an encryption passphrase to restore".into(),
                )
            })?
            .to_string();
        tokio::task::spawn_blocking(move || decrypt_backup_bytes(&raw_bytes, &passphrase))
            .await
            .map_err(|e| ZevanError::Internal(format!("backup decryption task failed: {e}")))??
    } else {
        raw_bytes
    };

    // Parse and validate backup bundle before mutating any local files
    let mode = payload.mode;
    let backup: BackupBundle = tokio::task::spawn_blocking(move || {
        parse_backup_action_payload(&wrap_action_payload(&plain_bytes, mode)?)
    })
    .await
    .map_err(|e| ZevanError::Internal(e.to_string()))??
    .backup;

    let limits = cfg.skills_backup_limits();
    // Save a local emergency backup before running restore
    let _guard = state.write_skill_storage().await;
    let emergency_path = save_local_emergency_backup(
        &state,
        SkillsBackupLimits::from_remote_config(super::types::MAX_MAX_UPLOAD_MB, None),
    )
    .await?;

    let import_result = crate::api::backup::apply_locked_import(
        Arc::clone(&state),
        BackupActionPayload {
            backup,
            mode: payload.mode,
        },
        limits,
    )
    .await?;

    Ok(RemoteBackupRestoreResult {
        ok: true,
        snapshot_name: clean_name,
        emergency_backup_path: emergency_path,
        import_result,
    })
}

fn wrap_action_payload(
    bundle_json: &[u8],
    mode: crate::backup::BackupMode,
) -> ZevanResult<Vec<u8>> {
    let mode_str = match mode {
        crate::backup::BackupMode::Merge => "merge",
        crate::backup::BackupMode::Overwrite => "overwrite",
    };
    let mut wrapped = Vec::with_capacity(bundle_json.len() + 32);
    wrapped.extend_from_slice(format!(r#"{{"mode":"{mode_str}","backup":"#).as_bytes());
    wrapped.extend_from_slice(bundle_json);
    wrapped.push(b'}');
    Ok(wrapped)
}

/// Persists a local unredacted emergency backup snapshot before applying a remote restore.
async fn save_local_emergency_backup(
    state: &GatewayState,
    limits: SkillsBackupLimits,
) -> ZevanResult<String> {
    let snap = state.current_snapshot();
    let store = Arc::clone(&state.store);
    let paths = state.paths.clone();
    let skills_dir = paths.effective_skills_dir(&snap.config.data.skills);
    tokio::task::spawn_blocking(move || -> ZevanResult<String> {
        let mut bundle = crate::backup::build_export_bundle(&snap, false);
        let outcome =
            crate::skills::backup::export_skills_bundle_with_limits(&store, &skills_dir, limits)?;
        if !outcome.skipped_skills.is_empty() {
            return Err(ZevanError::Conflict("incomplete emergency backup".into()));
        }
        bundle.skills = Some(outcome.bundle);
        let bytes = serde_json::to_vec_pretty(&bundle)
            .map_err(|e| ZevanError::Internal(format!("emergency backup failed: {e}")))?;
        let filename = format!("pre-remote-restore-{}.json", uuid::Uuid::new_v4());
        let dest = paths.backups_dir.join(&filename);
        atomic_write(&dest, &bytes)?;
        Ok(format!("backups/{filename}"))
    })
    .await
    .map_err(|e| ZevanError::Internal(format!("emergency backup task failed: {e}")))?
}

/// Deletes a single remote snapshot by filename.
pub(crate) async fn delete_snapshot(
    state: &GatewayState,
    name: &str,
) -> ZevanResult<RemoteBackupDeleteResult> {
    let clean_name = validate_snapshot_filename(name)?.to_string();
    let snap = state.current_snapshot();
    let cfg = snap.config.data.remote_backup.clone();
    let secrets = paired_secrets(state, &snap.config.data)?;
    delete_from_provider(&cfg, &secrets, &clean_name).await?;
    Ok(RemoteBackupDeleteResult {
        ok: true,
        name: clean_name,
    })
}

/// Evaluates debounced auto-sync and wall-clock schedules and runs at most one due upload.
pub(crate) async fn run_background_sync_tick(state: &Arc<GatewayState>) {
    let snap = state.current_snapshot();
    if snap.ensure_writable().is_err() {
        return;
    }
    let cfg = snap.config.data.remote_backup.clone();
    if !cfg.is_configured() {
        return;
    }
    if state
        .remote_backup_sync
        .next_due_background_trigger(&cfg, Local::now())
        .is_none()
    {
        return;
    }
    let Some(_upload_guard) = state.remote_backup_sync.try_lock_upload() else {
        return;
    };

    // Re-evaluate after acquiring the lock so a just-finished manual upload supersedes pending runs
    let fresh_snap = state.current_snapshot();
    if fresh_snap.ensure_writable().is_err() {
        return;
    }
    let fresh_cfg = fresh_snap.config.data.remote_backup.clone();
    let Some(due) = state
        .remote_backup_sync
        .next_due_background_trigger(&fresh_cfg, Local::now())
    else {
        return;
    };

    if let Err(err) = upload_snapshot_locked(
        Arc::clone(state),
        RemoteBackupUploadPayload::default(),
        due.trigger,
        due.scheduled_slot,
    )
    .await
    {
        let clean = sanitize_remote_backup_error(&err.to_string(), &[]);
        tracing::warn!(trigger = ?due.trigger, "background remote backup sync failed: {clean}");
    }
}

#[cfg(test)]
mod tests {
    use std::fs;

    use axum::{Router, body::Body, http::Request, http::StatusCode, routing::any};
    use tokio::net::TcpListener;

    use super::*;
    use crate::{
        config::DataPaths,
        remote_backup::types::{GithubBackupConfig, S3BackupConfig, WebdavBackupConfig},
        skills::{fs_util::resolve_skill_payload_dir, workbench::create_blank_library_skill},
    };

    #[test]
    fn effective_provider_upload_limit_caps_github_at_platform_ceiling() {
        let mut cfg = RemoteBackupConfig {
            provider: RemoteBackupProvider::Webdav,
            max_upload_mb: 256,
            ..Default::default()
        };
        assert_eq!(effective_provider_upload_limit(&cfg), 256 * 1024 * 1024);

        cfg.provider = RemoteBackupProvider::S3;
        assert_eq!(effective_provider_upload_limit(&cfg), 256 * 1024 * 1024);

        cfg.provider = RemoteBackupProvider::Github;
        assert_eq!(
            effective_provider_upload_limit(&cfg),
            github::GITHUB_PLATFORM_MAX_BYTES
        );

        cfg.max_upload_mb = 64;
        assert_eq!(effective_provider_upload_limit(&cfg), 64 * 1024 * 1024);
    }

    #[tokio::test]
    async fn update_config_preserves_and_clears_limits_and_upload_surfaces_skipped_skills() {
        let dir = tempfile::tempdir().unwrap();
        let paths = DataPaths::from_root(dir.path().to_path_buf());
        let state = GatewayState::initialize_with_executable(paths.clone(), None).unwrap();

        let dav_app = Router::new().fallback(any(|req: Request<Body>| async move {
            match req.method().as_str() {
                "MKCOL" => (StatusCode::CREATED, String::new()),
                "PUT" => (StatusCode::CREATED, String::new()),
                "PROPFIND" => (
                    StatusCode::MULTI_STATUS,
                    r#"<?xml version="1.0"?><d:multistatus xmlns:d="DAV:"></d:multistatus>"#
                        .to_string(),
                ),
                _ => (StatusCode::OK, String::new()),
            }
        }));
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let _ = axum::serve(listener, dav_app).await;
        });

        // 1. Set maxUploadMb=200 and skipSkillOverMb=1
        let base_payload = |max_upload_mb: Option<u32>, skip_skill_over_mb: Option<u32>| {
            UpdateRemoteBackupConfigPayload {
                enabled: true,
                provider: RemoteBackupProvider::Webdav,
                schedule: None,
                auto_sync_enabled: None,
                auto_sync_debounce_minutes: None,
                schedule_enabled: Some(false),
                schedule_kind: None,
                schedule_time: None,
                schedule_weekday: None,
                schedule_interval_hours: None,
                keep_count: 5,
                include_skills: true,
                max_upload_mb,
                skip_skill_over_mb,
                encrypt: false,
                redact_secrets: true,
                webdav: WebdavBackupConfig {
                    url: format!("http://{addr}"),
                    username: "alice".into(),
                    base_path: "/zevan".into(),
                },
                s3: S3BackupConfig::default(),
                github: GithubBackupConfig::default(),
                password: Some("test-pass".into()),
                secret_key: None,
                token: None,
                passphrase: None,
            }
        };

        let view1 = update_config(&state, base_payload(Some(200), Some(1)))
            .await
            .unwrap();
        assert_eq!(view1.config.max_upload_mb, 200);
        assert_eq!(view1.config.skip_skill_over_mb, Some(1));

        let original = fs::read(&paths.config_file).unwrap();
        let mut changed = original.clone();
        changed.push(b' ');
        fs::write(&paths.config_file, &changed).unwrap();
        let mut conflict = base_payload(None, None);
        conflict.password = Some("rejected".into());
        assert!(update_config(&state, conflict).await.is_err());
        assert_eq!(
            paired_secrets(&state, &state.current_snapshot().config.data)
                .unwrap()
                .webdav_password
                .as_deref(),
            Some("test-pass")
        );
        fs::write(&paths.config_file, original).unwrap();

        // 2. Partial update omitting both fields preserves previous values
        let view2 = update_config(&state, base_payload(None, None))
            .await
            .unwrap();
        assert_eq!(view2.config.max_upload_mb, 200);
        assert_eq!(view2.config.skip_skill_over_mb, Some(1));

        // 3. Create one small skill and one 2 MiB skill, then upload and inspect skippedSkills
        let root = paths.effective_skills_dir(&state.current_snapshot().config.data.skills);
        let _small =
            create_blank_library_skill(&state.store, &root, "small-remote", None, None, "", &[])
                .unwrap();
        let big =
            create_blank_library_skill(&state.store, &root, "big-remote", None, None, "", &[])
                .unwrap();
        let big_payload = resolve_skill_payload_dir(&root, &big.id, &big.dir_name);
        let big_file = fs::File::create(big_payload.join("blob.bin")).unwrap();
        big_file.set_len(2 * 1024 * 1024).unwrap();

        let upload_res = upload_snapshot(Arc::clone(&state), RemoteBackupUploadPayload::default())
            .await
            .unwrap();
        assert!(upload_res.ok);
        assert_eq!(upload_res.skipped_skills.len(), 1);
        assert_eq!(upload_res.skipped_skills[0].id, big.id);
        assert_eq!(upload_res.skipped_skills[0].dir_name, big.dir_name);
        assert!(upload_res.skipped_skills[0].size_bytes > 2 * 1024 * 1024);

        let limits = state
            .current_snapshot()
            .config
            .data
            .remote_backup
            .skills_backup_limits();
        assert!(save_local_emergency_backup(&state, limits).await.is_err());
        let rescued = save_local_emergency_backup(&state, SkillsBackupLimits::default())
            .await
            .unwrap();
        let saved: BackupBundle =
            serde_json::from_slice(&fs::read(paths.root.join(rescued)).unwrap()).unwrap();
        assert_eq!(saved.skills.unwrap().skills.len(), 2);

        // 4. Setting skipSkillOverMb=0 clears it back to None
        let view3 = update_config(&state, base_payload(None, Some(0)))
            .await
            .unwrap();
        assert_eq!(view3.config.max_upload_mb, 200);
        assert_eq!(view3.config.skip_skill_over_mb, None);

        server.abort();
        state.shutdown_ct.cancel();
    }
}
