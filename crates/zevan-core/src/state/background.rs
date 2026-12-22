//! Background filesystem watcher and periodic store flush tasks.

use std::{
    path::PathBuf,
    sync::Arc,
    time::{Duration, Instant},
};

use notify::{Event, RecommendedWatcher, RecursiveMode, Watcher};
use rmcp::transport::streamable_http_server::session::{SessionId, SessionManager};
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;

use crate::{state::GatewayState, store::ZevanStore};

/// Watches `.json` changes in the config directory and invokes the reload callback with 350ms debouncing.
pub(crate) fn spawn_config_watcher<F, Fut>(
    watch_root: PathBuf,
    shutdown_ct: CancellationToken,
    mut on_change: F,
) where
    F: FnMut() -> Fut + Send + 'static,
    Fut: std::future::Future<Output = ()> + Send,
{
    tokio::spawn(async move {
        let (fs_tx, mut fs_rx) = mpsc::unbounded_channel::<()>();
        let watcher_res: notify::Result<RecommendedWatcher> =
            notify::recommended_watcher(move |res: notify::Result<Event>| {
                if let Ok(ev) = res {
                    let relevant = ev.paths.iter().any(|p| {
                        let ext_ok = p.extension().and_then(|s| s.to_str()) == Some("json");
                        let in_backups = p.components().any(|c| c.as_os_str() == "backups");
                        let is_tmp = p
                            .file_name()
                            .and_then(|s| s.to_str())
                            .is_some_and(|n| n.contains(".tmp."));
                        let is_remote_state = p
                            .file_name()
                            .and_then(|s| s.to_str())
                            .is_some_and(|n| n == "remote-backup.state.json");
                        ext_ok && !in_backups && !is_tmp && !is_remote_state
                    });
                    if relevant {
                        let _ = fs_tx.send(());
                    }
                }
            });

        let Ok(mut watcher) = watcher_res else {
            tracing::warn!("failed to initialize config file watcher");
            return;
        };
        let _ = watcher.watch(&watch_root, RecursiveMode::Recursive);

        loop {
            tokio::select! {
                _ = shutdown_ct.cancelled() => break,
                maybe_ev = fs_rx.recv() => {
                    if maybe_ev.is_none() {
                        break;
                    }
                    tokio::time::sleep(Duration::from_millis(350)).await;
                    while fs_rx.try_recv().is_ok() {}
                    on_change().await;
                }
            }
        }
    });
}

/// Spawns background tasks for batched call-audit persistence and periodic rejected-request flushing.
pub(crate) fn spawn_store_flush_tasks(store: Arc<ZevanStore>, shutdown_ct: CancellationToken) {
    tokio::spawn(async move {
        let notify = store.call_audit_notifier();
        let mut tick = tokio::time::interval(Duration::from_secs(10));
        tick.tick().await;
        loop {
            tokio::select! {
                _ = shutdown_ct.cancelled() => break,
                _ = notify.notified() => {
                    tokio::select! {
                        _ = shutdown_ct.cancelled() => {}
                        _ = tokio::time::sleep(Duration::from_millis(25)) => {}
                    }
                    let s = store.clone();
                    if let Ok(Err(err)) =
                        tokio::task::spawn_blocking(move || s.flush_call_audit()).await
                    {
                        tracing::warn!("failed to flush call audit queue asynchronously: {err}");
                    }
                }
                _ = tick.tick() => {
                    let s = store.clone();
                    let _ = tokio::task::spawn_blocking(move || {
                        if let Err(err) = s.flush_call_audit() {
                            tracing::warn!("failed to flush call audit queue on timer: {err}");
                        }
                        if let Err(err) = s.flush_rejected() {
                            tracing::warn!("failed to flush rejected request counters on timer: {err}");
                        }
                    })
                    .await;
                }
            }
        }
    });
}

/// Spawns maintenance, remote backup sync, store flush, and config watcher tasks bound to `shutdown_ct`.
pub(super) fn spawn_all(state: &Arc<GatewayState>, shutdown_ct: CancellationToken) {
    spawn_maintenance_loop(state.clone(), shutdown_ct.clone());
    spawn_remote_backup_scheduler(state.clone(), shutdown_ct.clone());
    spawn_store_flush_tasks(state.store.clone(), shutdown_ct.clone());
    let st_watch = state.clone();
    spawn_config_watcher(state.paths.root.clone(), shutdown_ct, move || {
        let st = st_watch.clone();
        async move {
            let _ = st.reload_from_disk_if_changed().await;
        }
    });
}

/// Spawns the wall-clock remote backup scheduler polling at most every 30s for debounce and sleep/wake catch-up.
pub(super) fn spawn_remote_backup_scheduler(
    state: Arc<GatewayState>,
    shutdown_ct: CancellationToken,
) {
    tokio::spawn(async move {
        loop {
            let wait = state.remote_backup_sync.next_poll_delay(chrono::Utc::now());
            tokio::select! {
                _ = shutdown_ct.cancelled() => break,
                _ = state.remote_backup_sync.notified() => {}
                _ = tokio::time::sleep(wait) => {}
            }
            if shutdown_ct.is_cancelled() {
                break;
            }
            crate::remote_backup::service::run_background_sync_tick(&state).await;
        }
    });
}

/// Spawns the periodic maintenance loop for session expiration, idle upstream reaping, and daily pruning.
pub(super) fn spawn_maintenance_loop(state: Arc<GatewayState>, shutdown_ct: CancellationToken) {
    tokio::spawn(async move {
        let mut tick = tokio::time::interval(Duration::from_secs(5));
        let mut last_prune = Instant::now() - Duration::from_secs(86_400);
        loop {
            tokio::select! {
                _ = shutdown_ct.cancelled() => break,
                _ = tick.tick() => {
                    run_maintenance_tick(&state, &mut last_prune).await;
                }
            }
        }
    });
}

/// Runs periodic session expiration, idle upstream reaping, and retention pruning.
pub(super) async fn run_maintenance_tick(state: &Arc<GatewayState>, last_prune: &mut Instant) {
    let snap = state.current_snapshot();
    let instance_idle =
        Duration::from_secs(snap.config.data.idle_stop_minutes.max(1).saturating_mul(60));
    let (expired_sessions, total_online, by_project) = state
        .sessions
        .collect_maintenance_snapshot(snap.config.data.session_idle_minutes);
    state.sessions.prune_recent_activity();
    for (sid, reason) in expired_sessions {
        state.finalize_session(&sid, reason);
        let rmcp_sid: SessionId = sid.into();
        let _ = state.local_session_mgr.close_session(&rmcp_sid).await;
    }
    state
        .upstream_pool
        .reap_idle_with_policy(&snap, total_online, &by_project, instance_idle)
        .await;

    if last_prune.elapsed() >= Duration::from_secs(86_400) {
        let store = state.store.clone();
        let retention_days = snap.config.data.call_log_retention_days;
        let _ =
            tokio::task::spawn_blocking(move || store.prune_expired_records(retention_days)).await;
        let _skill_guard = state.write_skill_storage().await;
        let fresh_snap = state.current_snapshot();
        let store_gc = state.store.clone();
        let skills_root = state
            .paths
            .effective_skills_dir(&fresh_snap.config.data.skills);
        let _ = tokio::task::spawn_blocking(move || {
            crate::skills::versions::gc_orphan_skill_blobs(&store_gc, &skills_root)
        })
        .await;
        *last_prune = Instant::now();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        config::{AppConfig, DataPaths, save_versioned_json},
        skills::fs_util::store_blobs_dir,
    };
    use std::time::SystemTime;

    #[tokio::test]
    async fn maintenance_gc_waits_for_write_lock_and_uses_fresh_store_dir() {
        let Some(mut last_prune) = Instant::now().checked_sub(Duration::from_secs(86_401)) else {
            return;
        };
        let dir = tempfile::tempdir().unwrap();
        let paths = DataPaths::from_root(dir.path().to_path_buf());
        let state = GatewayState::initialize(paths.clone()).unwrap();

        let old_root = state
            .paths
            .effective_skills_dir(&state.current_snapshot().config.data.skills);
        let new_root = dir.path().join("migrated-skills");
        let old_blobs = store_blobs_dir(&old_root);
        let new_blobs = store_blobs_dir(&new_root);
        std::fs::create_dir_all(&old_blobs).unwrap();
        std::fs::create_dir_all(&new_blobs).unwrap();

        let old_orphan = old_blobs.join("1".repeat(64));
        let new_orphan = new_blobs.join("2".repeat(64));
        std::fs::write(&old_orphan, b"old").unwrap();
        std::fs::write(&new_orphan, b"new").unwrap();
        let past = SystemTime::now() - Duration::from_secs(700);
        for p in [&old_orphan, &new_orphan] {
            let f = std::fs::File::options().write(true).open(p).unwrap();
            f.set_modified(past).unwrap();
        }

        let guard = state.write_skill_storage().await;
        let st_bg = Arc::clone(&state);
        let handle = tokio::spawn(async move {
            run_maintenance_tick(&st_bg, &mut last_prune).await;
        });

        tokio::time::sleep(Duration::from_millis(60)).await;
        assert!(!handle.is_finished());
        assert!(old_orphan.is_file());
        assert!(new_orphan.is_file());

        // Simulate concurrent storeDir switch finishing while holding write_skill_storage
        let mut updated_cfg = AppConfig::generate_default();
        updated_cfg.skills.store_dir = Some(new_root.to_string_lossy().replace('\\', "/"));
        save_versioned_json(
            &paths.config_file,
            &paths.backups_dir,
            "config",
            None,
            &updated_cfg,
        )
        .unwrap();
        state.reload_from_disk().await.unwrap();

        drop(guard);
        handle.await.unwrap();

        assert!(
            old_orphan.is_file(),
            "stale pre-migration skills root must not be scanned after lock acquisition"
        );
        assert!(
            !new_orphan.is_file(),
            "fresh storeDir orphan blob must be garbage collected"
        );
    }
}
