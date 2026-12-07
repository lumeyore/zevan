//! 探活调度器门面与单飞并发协调，不依赖同级状态子模块

mod runner;
mod tracker;

use std::{
    collections::HashMap,
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    time::{Duration, Instant},
};

use parking_lot::Mutex;
use tokio::sync::{Mutex as AsyncMutex, Notify, Semaphore};
use tokio_util::sync::CancellationToken;

pub(crate) use runner::{
    ProbeEnv, ProbeHost, RemoteProbeTarget, recheck_offline_upstreams,
    resolve_eligible_offline_target, spawn_offline_http_recheck,
    spawn_project_http_probes_if_needed, spawn_startup_http_probes, spawn_upstream_auto_probe,
};
#[cfg(test)]
pub(crate) use runner::{
    RemoteProbeOutcome, build_remote_probe_target, execute_remote_probe_and_apply,
};
#[cfg(test)]
pub(crate) use tracker::OfflineRecheckTracker;
pub(crate) use tracker::ScopedUpstreamKey;
pub use tracker::{
    DEFAULT_OFFLINE_RECHECK_INTERVALS_SEC, OfflineRecheckBackoff, RecheckOfflineStats,
};

use tracker::AutoProbeTokenTable;

/// 远程探测并发上限
pub(crate) const STARTUP_PROBE_CONCURRENCY: usize = 5;

/// 在锁外批量取消令牌集合
fn cancel_tokens(tokens: Vec<CancellationToken>) {
    for ct in tokens {
        ct.cancel();
    }
}

/// 探活调度器，每项方法最多持有一把同步锁，令牌取消在锁外执行
pub(crate) struct ProbeScheduler {
    project_activation_probe_enabled: AtomicBool,
    auto_probe_locks: Mutex<HashMap<ScopedUpstreamKey, Arc<AsyncMutex<()>>>>,
    auto_probe_tokens: Mutex<AutoProbeTokenTable>,
    remote_probe_sem: Arc<Semaphore>,
    offline_recheck_tracker: Mutex<tracker::OfflineRecheckTracker>,
    offline_recheck_notify: Notify,
}

impl ProbeScheduler {
    /// 构造默认远程探活调度器
    pub(crate) fn new() -> Self {
        Self {
            project_activation_probe_enabled: AtomicBool::new(true),
            auto_probe_locks: Mutex::new(HashMap::new()),
            auto_probe_tokens: Mutex::new(AutoProbeTokenTable::new()),
            remote_probe_sem: Arc::new(Semaphore::new(STARTUP_PROBE_CONCURRENCY)),
            offline_recheck_tracker: Mutex::new(tracker::OfflineRecheckTracker::new(
                OfflineRecheckBackoff::default(),
            )),
            offline_recheck_notify: Notify::new(),
        }
    }

    /// 设置项目激活探测开关
    pub(crate) fn set_project_activation_probe_enabled(&self, enabled: bool) {
        self.project_activation_probe_enabled
            .store(enabled, Ordering::Relaxed);
    }

    /// 读取项目激活探测开关状态
    pub(crate) fn is_project_activation_probe_enabled(&self) -> bool {
        self.project_activation_probe_enabled
            .load(Ordering::Relaxed)
    }

    /// 获取远程探测全局并发信号量句柄
    pub(crate) fn semaphore(&self) -> Arc<Semaphore> {
        self.remote_probe_sem.clone()
    }

    /// 唤醒离线复检调度循环
    pub(crate) fn notify_offline_recheck(&self) {
        self.offline_recheck_notify.notify_one();
    }

    /// 等待离线复检唤醒信号
    pub(crate) async fn wait_offline_recheck_notify(&self) {
        self.offline_recheck_notify.notified().await;
    }

    /// 获取或创建单个 `(scope, name)` 的探测串行异步锁
    pub(crate) fn get_or_create_probe_lock(&self, key: &ScopedUpstreamKey) -> Arc<AsyncMutex<()>> {
        let mut locks = self.auto_probe_locks.lock();
        locks
            .entry(key.clone())
            .or_insert_with(|| Arc::new(AsyncMutex::new(())))
            .clone()
    }

    /// 为单个上游签发自动探测取消令牌，锁外取消被覆盖的旧令牌
    pub(crate) fn issue_auto_probe_token(
        &self,
        key: ScopedUpstreamKey,
        parent_ct: &CancellationToken,
    ) -> (u64, CancellationToken) {
        let child_ct = parent_ct.child_token();
        let (token_id, prev_ct) = self.auto_probe_tokens.lock().issue(key, child_ct.clone());
        if let Some(old) = prev_ct {
            old.cancel();
        }
        (token_id, child_ct)
    }

    /// 按序号释放自动探测令牌
    pub(crate) fn release_auto_probe_token(&self, key: &ScopedUpstreamKey, token_id: u64) {
        self.auto_probe_tokens
            .lock()
            .release_if_current(key, token_id);
    }

    /// 取消单个上游的自动探活与离线退避记录
    pub(crate) fn cancel_upstream_probes(&self, scope: &str, name: &str) {
        let key = (scope.to_string(), name.to_string());
        let auto_ct = self.auto_probe_tokens.lock().remove_key(&key);
        if let Some(ct) = auto_ct {
            ct.cancel();
        }
        self.auto_probe_locks
            .lock()
            .retain(|k, lock| !(k == &key && Arc::strong_count(lock) == 1));
        let recheck_ct =
            self.offline_recheck_tracker
                .lock()
                .reset_key(scope, name, None, Instant::now());
        if let Some(ct) = recheck_ct {
            ct.cancel();
        }
        self.notify_offline_recheck();
    }

    /// 取消指定作用域的全部自动探活与离线退避记录
    pub(crate) fn cancel_scope_probes(&self, target_scope: &str) {
        let auto_tokens = self.auto_probe_tokens.lock().remove_scope(target_scope);
        cancel_tokens(auto_tokens);
        self.auto_probe_locks
            .lock()
            .retain(|(scope, _), lock| !(scope == target_scope && Arc::strong_count(lock) == 1));
        let recheck_tokens = self
            .offline_recheck_tracker
            .lock()
            .remove_scope(target_scope);
        cancel_tokens(recheck_tokens);
        self.notify_offline_recheck();
    }

    /// 读取离线复检单次超时上限
    pub(crate) fn probe_timeout_cap(&self) -> Duration {
        self.offline_recheck_tracker
            .lock()
            .backoff()
            .probe_timeout_cap
            .max(Duration::from_millis(200))
    }

    /// 更新离线复检退避策略
    pub(crate) fn set_backoff(&self, backoff: OfflineRecheckBackoff) {
        self.offline_recheck_tracker.lock().set_backoff(backoff);
    }

    /// 同步离线集合并收集到期复检任务
    pub(crate) fn sync_and_collect_due(
        &self,
        active_offline: &HashMap<ScopedUpstreamKey, String>,
        parent_ct: &CancellationToken,
        now: Instant,
    ) -> (
        Vec<(ScopedUpstreamKey, u64, CancellationToken)>,
        Option<Instant>,
    ) {
        let (due, earliest, to_cancel) = self.offline_recheck_tracker.lock().sync_and_collect_due(
            active_offline,
            parent_ct,
            now,
        );
        cancel_tokens(to_cancel);
        (due, earliest)
    }

    /// 标记指定上游复检已恢复并清除退避记录
    pub(crate) fn mark_recovered(&self, key: &ScopedUpstreamKey) {
        let prev_ct = self
            .offline_recheck_tracker
            .lock()
            .on_recheck_recovered(key);
        if let Some(ct) = prev_ct {
            ct.cancel();
        }
    }

    /// 标记指定上游复检仍失败并推进退避步数
    pub(crate) fn mark_still_failed(&self, key: &ScopedUpstreamKey, epoch: u64) {
        self.offline_recheck_tracker
            .lock()
            .on_recheck_still_failed(key, epoch, Instant::now());
    }

    /// 标记指定上游本次复检跳过，保持步数不变
    pub(crate) fn mark_skipped(&self, key: &ScopedUpstreamKey, epoch: u64) {
        self.offline_recheck_tracker
            .lock()
            .on_recheck_skipped(key, epoch, Instant::now());
    }

    /// 重置单个上游的退避记录
    pub(crate) fn reset_key(&self, scope: &str, name: &str, current_offline_fp: Option<String>) {
        let prev_ct = self.offline_recheck_tracker.lock().reset_key(
            scope,
            name,
            current_offline_fp,
            Instant::now(),
        );
        if let Some(ct) = prev_ct {
            ct.cancel();
        }
    }

    /// 批量重置目标列表的退避记录并返回当前超时上限
    pub(crate) fn reset_targets_and_timeout(&self, targets: &[RemoteProbeTarget]) -> Duration {
        let (to_cancel, timeout_cap) = {
            let mut tracker = self.offline_recheck_tracker.lock();
            let now = Instant::now();
            let cancelled: Vec<CancellationToken> = targets
                .iter()
                .filter_map(|t| {
                    tracker.reset_key(&t.scope, &t.name, Some(t.catalog_fp.clone()), now)
                })
                .collect();
            let cap = tracker
                .backoff()
                .probe_timeout_cap
                .max(Duration::from_millis(200));
            (cancelled, cap)
        };
        cancel_tokens(to_cancel);
        timeout_cap
    }

    #[cfg(test)]
    pub(crate) fn has_auto_probe_token(&self, scope: &str, name: &str) -> bool {
        self.auto_probe_tokens
            .lock()
            .contains_key(&(scope.to_string(), name.to_string()))
    }
}
