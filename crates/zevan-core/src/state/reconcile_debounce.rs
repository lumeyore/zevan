//! Debounced batch scheduler for session view reconciliation after config or catalog changes.

use std::{
    future::Future,
    sync::{
        Arc,
        atomic::{AtomicU64, Ordering},
    },
    time::Duration,
};

use tokio::sync::{mpsc, oneshot};
use tokio_util::sync::CancellationToken;

/// Default production debounce window for batching config and catalog changes.
pub const DEFAULT_RECONCILE_DEBOUNCE: Duration = Duration::from_secs(3);

/// Internal control command for the debounce scheduler.
enum DebounceCmd {
    Schedule,
    Cancel,
    Flush(oneshot::Sender<()>),
}

/// Async debouncer that coalesces rapid config/catalog changes into a trailing session reconciliation.
pub(crate) struct ReconcileDebouncer {
    delay_ms: Arc<AtomicU64>,
    tx: mpsc::UnboundedSender<DebounceCmd>,
}

impl ReconcileDebouncer {
    /// Spawns the background debounce task wired to an external event stream and shutdown token.
    pub(crate) fn new_with_source<E, F, Fut>(
        shutdown_ct: CancellationToken,
        initial_delay: Duration,
        mut source_rx: mpsc::UnboundedReceiver<E>,
        on_fire: F,
    ) -> Self
    where
        E: Send + 'static,
        F: Fn() -> Fut + Send + 'static,
        Fut: Future<Output = ()> + Send,
    {
        let delay_ms = Arc::new(AtomicU64::new(duration_to_ms(initial_delay)));
        let task_delay = delay_ms.clone();
        let (tx, mut rx) = mpsc::unbounded_channel::<DebounceCmd>();

        tokio::spawn(async move {
            let mut pending = false;
            let mut deadline: Option<tokio::time::Instant> = None;
            let mut source_open = true;

            loop {
                let sleep_fut = async {
                    match deadline {
                        Some(at) => tokio::time::sleep_until(at).await,
                        None => std::future::pending::<()>().await,
                    }
                };
                tokio::select! {
                    biased;
                    _ = shutdown_ct.cancelled() => break,
                    cmd = rx.recv() => match cmd {
                        Some(DebounceCmd::Schedule) => {
                            pending = true;
                            let ms = task_delay.load(Ordering::Relaxed);
                            deadline = Some(tokio::time::Instant::now() + Duration::from_millis(ms));
                        }
                        Some(DebounceCmd::Cancel) => {
                            pending = false;
                            deadline = None;
                        }
                        Some(DebounceCmd::Flush(done_tx)) => {
                            let had_pending = pending;
                            pending = false;
                            deadline = None;
                            if had_pending {
                                on_fire().await;
                            }
                            let _ = done_tx.send(());
                        }
                        None => break,
                    },
                    ev = source_rx.recv(), if source_open => match ev {
                        Some(_) => {
                            while source_rx.try_recv().is_ok() {}
                            let ms = task_delay.load(Ordering::Relaxed);
                            if ms == 0 {
                                pending = false;
                                deadline = None;
                                on_fire().await;
                            } else {
                                pending = true;
                                deadline = Some(tokio::time::Instant::now() + Duration::from_millis(ms));
                            }
                        }
                        None => {
                            source_open = false;
                        }
                    },
                    _ = sleep_fut, if deadline.is_some() => {
                        pending = false;
                        deadline = None;
                        on_fire().await;
                    }
                }
            }
        });

        Self { delay_ms, tx }
    }

    /// Returns the current debounce delay in milliseconds.
    pub(crate) fn delay_ms(&self) -> u64 {
        self.delay_ms.load(Ordering::Relaxed)
    }

    /// Updates the debounce delay; zero bypasses debouncing and runs inline.
    pub(crate) fn set_delay(&self, delay: Duration) {
        self.delay_ms
            .store(duration_to_ms(delay), Ordering::Relaxed);
    }

    /// Resets the debounce timer and marks a reconciliation pending.
    pub(crate) fn schedule(&self) {
        let _ = self.tx.send(DebounceCmd::Schedule);
    }

    /// Cancels any currently pending debounced reconciliation.
    pub(crate) fn cancel(&self) {
        let _ = self.tx.send(DebounceCmd::Cancel);
    }

    /// Immediately flushes any pending reconciliation and waits for completion.
    pub(crate) async fn flush(&self) {
        let (done_tx, done_rx) = oneshot::channel();
        if self.tx.send(DebounceCmd::Flush(done_tx)).is_ok() {
            let _ = done_rx.await;
        }
    }
}

/// Saturating conversion from `Duration` to milliseconds.
fn duration_to_ms(delay: Duration) -> u64 {
    delay.as_millis().min(u128::from(u64::MAX)) as u64
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::AtomicUsize;

    use super::*;

    // Runs on tokio's paused clock: virtual time only advances once every task is idle, so the
    // ordering of the timers below never depends on real scheduler latency (e.g. a loaded CI host).
    #[tokio::test(start_paused = true)]
    async fn debouncer_batches_rapid_triggers_and_supports_flush_and_cancel() {
        let ct = CancellationToken::new();
        let calls = Arc::new(AtomicUsize::new(0));

        let calls_cb = calls.clone();
        let (_src_tx, src_rx) = mpsc::unbounded_channel::<()>();
        let debouncer = ReconcileDebouncer::new_with_source(
            ct.clone(),
            Duration::from_millis(80),
            src_rx,
            move || {
                let calls_cb = calls_cb.clone();
                async move {
                    calls_cb.fetch_add(1, Ordering::SeqCst);
                }
            },
        );

        // Rapid consecutive triggers coalesce into a single trailing callback
        debouncer.schedule();
        tokio::time::sleep(Duration::from_millis(20)).await;
        debouncer.schedule();
        tokio::time::sleep(Duration::from_millis(20)).await;
        debouncer.schedule();
        assert_eq!(calls.load(Ordering::SeqCst), 0);

        // The earlier deadlines (80ms, 100ms) have passed, but the last schedule still holds it back
        tokio::time::sleep(Duration::from_millis(70)).await;
        assert_eq!(calls.load(Ordering::SeqCst), 0);

        tokio::time::sleep(Duration::from_millis(80)).await;
        assert_eq!(calls.load(Ordering::SeqCst), 1);

        // Calling flush under a long delay completes immediately without waiting
        debouncer.set_delay(Duration::from_secs(30));
        let flush_started = tokio::time::Instant::now();
        debouncer.schedule();
        debouncer.flush().await;
        assert_eq!(calls.load(Ordering::SeqCst), 2);
        assert!(flush_started.elapsed() < Duration::from_secs(30));

        // Cancelled pending schedules do not fire
        debouncer.set_delay(Duration::from_millis(30));
        debouncer.schedule();
        debouncer.cancel();
        tokio::time::sleep(Duration::from_millis(70)).await;
        assert_eq!(calls.load(Ordering::SeqCst), 2);

        ct.cancel();
    }
}
