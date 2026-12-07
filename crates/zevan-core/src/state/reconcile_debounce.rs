//! 配置与目录变更后的会话重算防抖批合并调度器，不依赖同级状态子模块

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

/// 生产环境默认配置与目录变更防抖合并时长
pub const DEFAULT_RECONCILE_DEBOUNCE: Duration = Duration::from_secs(3);

/// 防抖调度器内部控制指令
enum DebounceCmd {
    Schedule,
    Cancel,
    Flush(oneshot::Sender<()>),
}

/// 将高频配置与目录变更合并为尾部单次会话视图重算的异步调度器
pub(crate) struct ReconcileDebouncer {
    delay_ms: Arc<AtomicU64>,
    tx: mpsc::UnboundedSender<DebounceCmd>,
}

impl ReconcileDebouncer {
    /// 启动防抖后台任务并同时接入外部变更事件通道与关闭令牌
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

    /// 读取当前生效的防抖毫秒数
    pub(crate) fn delay_ms(&self) -> u64 {
        self.delay_ms.load(Ordering::Relaxed)
    }

    /// 调整防抖等待时长，设为零时直接走同步通道
    pub(crate) fn set_delay(&self, delay: Duration) {
        self.delay_ms
            .store(duration_to_ms(delay), Ordering::Relaxed);
    }

    /// 重置防抖窗口并标记待执行重算
    pub(crate) fn schedule(&self) {
        let _ = self.tx.send(DebounceCmd::Schedule);
    }

    /// 取消当前挂起的防抖定时任务
    pub(crate) fn cancel(&self) {
        let _ = self.tx.send(DebounceCmd::Cancel);
    }

    /// 立即刷出挂起的防抖任务并等待本次重算完成
    pub(crate) async fn flush(&self) {
        let (done_tx, done_rx) = oneshot::channel();
        if self.tx.send(DebounceCmd::Flush(done_tx)).is_ok() {
            let _ = done_rx.await;
        }
    }
}

/// 将时长饱和转换为毫秒整数
fn duration_to_ms(delay: Duration) -> u64 {
    delay.as_millis().min(u128::from(u64::MAX)) as u64
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::AtomicUsize;

    use super::*;

    #[tokio::test]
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

        // 连续多次触发合并为停手后单次回调
        debouncer.schedule();
        tokio::time::sleep(Duration::from_millis(20)).await;
        debouncer.schedule();
        tokio::time::sleep(Duration::from_millis(20)).await;
        debouncer.schedule();
        assert_eq!(calls.load(Ordering::SeqCst), 0);

        tokio::time::sleep(Duration::from_millis(150)).await;
        assert_eq!(calls.load(Ordering::SeqCst), 1);

        // 长窗口下调用 flush 零等待立即完成
        debouncer.set_delay(Duration::from_secs(30));
        debouncer.schedule();
        debouncer.flush().await;
        assert_eq!(calls.load(Ordering::SeqCst), 2);

        // 取消挂起任务后不会再触发
        debouncer.set_delay(Duration::from_millis(30));
        debouncer.schedule();
        debouncer.cancel();
        tokio::time::sleep(Duration::from_millis(70)).await;
        assert_eq!(calls.load(Ordering::SeqCst), 2);

        ct.cancel();
    }
}
