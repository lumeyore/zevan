//! Background filesystem watcher and periodic store flush tasks.

use std::{path::PathBuf, sync::Arc, time::Duration};

use notify::{Event, RecommendedWatcher, RecursiveMode, Watcher};
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;

use crate::store::ZevanStore;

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
                        ext_ok && !in_backups && !is_tmp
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
