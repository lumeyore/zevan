//! 不含锁的离线退避跟踪器、自动探活令牌表与退避参数类型，不依赖同级状态子模块

use std::{
    collections::HashMap,
    time::{Duration, Instant},
};

use serde::{Deserialize, Serialize};
use tokio_util::sync::CancellationToken;

/// 离线远程上游默认退避间隔秒数，按 `30s -> 60s -> 120s` 封顶
pub const DEFAULT_OFFLINE_RECHECK_INTERVALS_SEC: [u64; 3] = [30, 60, 120];

/// 上游作用域唯一键 `(scope, name)`
pub(crate) type ScopedUpstreamKey = (String, String);

/// 单条到期离线复检任务，含目标键、在途代次与取消令牌
pub(crate) type DueRecheckTask = (ScopedUpstreamKey, u64, CancellationToken);

/// 离线复检同步结果，含到期任务、最早下次到期时间与待锁外取消令牌
pub(crate) type DueRecheckBatch = (Vec<DueRecheckTask>, Option<Instant>, Vec<CancellationToken>);

/// 离线 HTTP/SSE 上游后台复检退避参数
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OfflineRecheckBackoff {
    /// 退避间隔序列，超长后封顶于末尾项
    pub intervals: Vec<Duration>,
    /// 单次复检探测超时上限
    pub probe_timeout_cap: Duration,
}

impl Default for OfflineRecheckBackoff {
    fn default() -> Self {
        Self {
            intervals: DEFAULT_OFFLINE_RECHECK_INTERVALS_SEC
                .into_iter()
                .map(Duration::from_secs)
                .collect(),
            probe_timeout_cap: Duration::from_secs(crate::DEFAULT_STARTUP_PROBE_TIMEOUT_SEC),
        }
    }
}

impl OfflineRecheckBackoff {
    /// 按给定间隔序列与默认 5s 超时构造退避策略
    pub fn with_intervals<I>(intervals: I) -> Self
    where
        I: IntoIterator<Item = Duration>,
    {
        Self {
            intervals: intervals.into_iter().collect(),
            probe_timeout_cap: Duration::from_secs(crate::DEFAULT_STARTUP_PROBE_TIMEOUT_SEC),
        }
    }

    /// 计算 `step` 步退避时长，从 0 起算，空序列取 30s
    pub fn interval_for_step(&self, step: usize) -> Duration {
        let raw = match self.intervals.len() {
            0 => Duration::from_secs(DEFAULT_OFFLINE_RECHECK_INTERVALS_SEC[0]),
            len => self.intervals[step.min(len - 1)],
        };
        raw.max(Duration::from_millis(5))
    }

    /// 空闲巡检周期，上限 1s，短间隔下匹配首档间隔
    pub(crate) fn idle_poll_interval(&self) -> Duration {
        self.interval_for_step(0).min(Duration::from_secs(1))
    }
}

/// 手动一键重检离线服务的汇总结果
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(rename = "RecheckOfflineResult"))]
pub struct RecheckOfflineStats {
    pub checked: usize,
    pub recovered: usize,
    pub still_failed: usize,
}

/// 单个离线或待检测远程上游的退避调度记录
#[derive(Debug, Clone)]
pub(crate) struct BackoffScheduleEntry {
    pub step: usize,
    pub next_due: Instant,
    pub in_flight: Option<(u64, CancellationToken)>,
    pub catalog_fp: String,
}

/// 不含锁的自动探活令牌表，维护单调递增令牌序号与按作用域取消
#[derive(Debug, Default)]
pub(crate) struct AutoProbeTokenTable {
    tokens: HashMap<ScopedUpstreamKey, (u64, CancellationToken)>,
    next_seq: u64,
}

impl AutoProbeTokenTable {
    /// 构造空的自动探活令牌表
    pub(crate) fn new() -> Self {
        Self::default()
    }

    /// 签发新令牌并替换旧记录，返回新序号与需在锁外取消的旧令牌
    pub(crate) fn issue(
        &mut self,
        key: ScopedUpstreamKey,
        token: CancellationToken,
    ) -> (u64, Option<CancellationToken>) {
        self.next_seq = self.next_seq.saturating_add(1);
        let token_id = self.next_seq;
        let prev = self.tokens.insert(key, (token_id, token));
        (token_id, prev.map(|(_, ct)| ct))
    }

    /// 仅当序号匹配时移除令牌，返回是否发生清理
    pub(crate) fn release_if_current(&mut self, key: &ScopedUpstreamKey, token_id: u64) -> bool {
        if self.tokens.get(key).is_some_and(|(id, _)| *id == token_id) {
            self.tokens.remove(key);
            true
        } else {
            false
        }
    }

    /// 移除并返回单个上游的取消令牌
    pub(crate) fn remove_key(&mut self, key: &ScopedUpstreamKey) -> Option<CancellationToken> {
        self.tokens.remove(key).map(|(_, ct)| ct)
    }

    /// 移除指定作用域全部令牌并返回待取消列表
    pub(crate) fn remove_scope(&mut self, target_scope: &str) -> Vec<CancellationToken> {
        let mut cancelled = Vec::new();
        self.tokens.retain(|(scope, _), (_, ct)| {
            if scope == target_scope {
                cancelled.push(ct.clone());
                false
            } else {
                true
            }
        });
        cancelled
    }

    #[cfg(test)]
    pub(crate) fn contains_key(&self, key: &ScopedUpstreamKey) -> bool {
        self.tokens.contains_key(key)
    }
}

/// 不含锁的离线或待检测 HTTP/SSE 上游退避状态跟踪器
#[derive(Debug)]
pub(crate) struct OfflineRecheckTracker {
    backoff: OfflineRecheckBackoff,
    entries: HashMap<ScopedUpstreamKey, BackoffScheduleEntry>,
    next_gen: u64,
}

impl OfflineRecheckTracker {
    /// 按给定退避策略构造跟踪器
    pub(crate) fn new(backoff: OfflineRecheckBackoff) -> Self {
        Self {
            backoff,
            entries: HashMap::new(),
            next_gen: 0,
        }
    }

    /// 更新退避策略
    pub(crate) fn set_backoff(&mut self, backoff: OfflineRecheckBackoff) {
        self.backoff = backoff;
    }

    /// 读取当前退避策略
    pub(crate) fn backoff(&self) -> &OfflineRecheckBackoff {
        &self.backoff
    }

    #[cfg(test)]
    pub(crate) fn entry_step(&self, scope: &str, name: &str) -> Option<usize> {
        self.entries
            .get(&(scope.to_string(), name.to_string()))
            .map(|e| e.step)
    }

    /// 同步离线远程上游集合，返回到期任务、最早下次到期时间与待取消旧令牌
    pub(crate) fn sync_and_collect_due(
        &mut self,
        active_offline: &HashMap<ScopedUpstreamKey, String>,
        parent_ct: &CancellationToken,
        now: Instant,
    ) -> DueRecheckBatch {
        let mut to_cancel = Vec::new();
        self.entries.retain(|key, entry| {
            let keep = active_offline.contains_key(key);
            if !keep && let Some((_, ref ct)) = entry.in_flight {
                to_cancel.push(ct.clone());
            }
            keep
        });

        let first_wait = self.backoff.interval_for_step(0);
        let mut due = Vec::new();

        for (key, catalog_fp) in active_offline {
            let replace_entry = match self.entries.get(key) {
                None => true,
                Some(existing) => existing.catalog_fp != *catalog_fp,
            };
            if replace_entry {
                if let Some(prev) = self.entries.remove(key)
                    && let Some((_, ct)) = prev.in_flight
                {
                    to_cancel.push(ct);
                }
                self.entries.insert(
                    key.clone(),
                    BackoffScheduleEntry {
                        step: 0,
                        next_due: now + first_wait,
                        in_flight: None,
                        catalog_fp: catalog_fp.clone(),
                    },
                );
            }

            if let Some(entry) = self.entries.get_mut(key)
                && entry.in_flight.is_none()
                && now >= entry.next_due
            {
                self.next_gen = self.next_gen.saturating_add(1);
                let epoch = self.next_gen;
                let task_ct = parent_ct.child_token();
                entry.in_flight = Some((epoch, task_ct.clone()));
                due.push((key.clone(), epoch, task_ct));
            }
        }

        let earliest_due = self
            .entries
            .values()
            .filter(|e| e.in_flight.is_none())
            .map(|e| e.next_due)
            .min();

        (due, earliest_due, to_cancel)
    }

    /// 探通恢复后清除退避记录并返回需取消的在途令牌
    pub(crate) fn on_recheck_recovered(
        &mut self,
        key: &ScopedUpstreamKey,
    ) -> Option<CancellationToken> {
        self.entries
            .remove(key)
            .and_then(|prev| prev.in_flight.map(|(_, ct)| ct))
    }

    /// 复检失败且在途代数匹配时推进退避步数
    pub(crate) fn on_recheck_still_failed(
        &mut self,
        key: &ScopedUpstreamKey,
        epoch: u64,
        now: Instant,
    ) {
        let Some(entry) = self.entries.get_mut(key) else {
            return;
        };
        if entry.in_flight.as_ref().map(|(g, _)| *g) != Some(epoch) {
            return;
        }
        entry.in_flight = None;
        entry.step = entry.step.saturating_add(1);
        entry.next_due = now + self.backoff.interval_for_step(entry.step);
    }

    /// 跳过写回时释放 `in_flight` 标记，不递增退避步数
    pub(crate) fn on_recheck_skipped(&mut self, key: &ScopedUpstreamKey, epoch: u64, now: Instant) {
        let Some(entry) = self.entries.get_mut(key) else {
            return;
        };
        if entry.in_flight.as_ref().map(|(g, _)| *g) != Some(epoch) {
            return;
        }
        entry.in_flight = None;
        let retry_floor = now + self.backoff.interval_for_step(entry.step);
        if entry.next_due < retry_floor {
            entry.next_due = retry_floor;
        }
    }

    /// 重置指定上游退避步数并返回旧在途令牌
    pub(crate) fn reset_key(
        &mut self,
        scope: &str,
        name: &str,
        current_offline_fp: Option<String>,
        now: Instant,
    ) -> Option<CancellationToken> {
        let key = (scope.to_string(), name.to_string());
        let old_ct = self
            .entries
            .remove(&key)
            .and_then(|prev| prev.in_flight.map(|(_, ct)| ct));
        if let Some(catalog_fp) = current_offline_fp {
            let next_due = now + self.backoff.interval_for_step(0);
            self.entries.insert(
                key,
                BackoffScheduleEntry {
                    step: 0,
                    next_due,
                    in_flight: None,
                    catalog_fp,
                },
            );
        }
        old_ct
    }

    /// 清理指定作用域退避记录并返回需取消的全部在途令牌
    pub(crate) fn remove_scope(&mut self, target_scope: &str) -> Vec<CancellationToken> {
        let mut to_cancel = Vec::new();
        self.entries.retain(|(scope, _), entry| {
            if scope == target_scope {
                if let Some((_, ref ct)) = entry.in_flight {
                    to_cancel.push(ct.clone());
                }
                false
            } else {
                true
            }
        });
        to_cancel
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn auto_probe_token_table_issues_replaces_and_cancels_by_scope() {
        let mut table = AutoProbeTokenTable::new();
        let k_glob = ("global".to_string(), "svc-a".to_string());
        let k_proj1 = ("alpha".to_string(), "svc-1".to_string());
        let k_proj2 = ("alpha".to_string(), "svc-2".to_string());

        let (id1, prev1) = table.issue(k_glob.clone(), CancellationToken::new());
        assert_eq!(id1, 1);
        assert!(prev1.is_none());
        assert!(table.contains_key(&k_glob));

        let (id2, prev2) = table.issue(k_glob.clone(), CancellationToken::new());
        assert_eq!(id2, 2);
        assert!(prev2.is_some());
        assert!(!table.release_if_current(&k_glob, id1));
        assert!(table.contains_key(&k_glob));
        assert!(table.release_if_current(&k_glob, id2));
        assert!(!table.contains_key(&k_glob));

        let _ = table.issue(k_glob.clone(), CancellationToken::new());
        let _ = table.issue(k_proj1.clone(), CancellationToken::new());
        let _ = table.issue(k_proj2.clone(), CancellationToken::new());
        let removed_scope = table.remove_scope("alpha");
        assert_eq!(removed_scope.len(), 2);
        assert!(!table.contains_key(&k_proj1));
        assert!(!table.contains_key(&k_proj2));
        assert!(table.contains_key(&k_glob));

        assert!(table.remove_key(&k_glob).is_some());
        assert!(!table.contains_key(&k_glob));
    }

    #[test]
    fn offline_recheck_tracker_backoff_caps_and_resets_cleanly() {
        let backoff = OfflineRecheckBackoff::default();
        assert_eq!(backoff.interval_for_step(0), Duration::from_secs(30));
        assert_eq!(backoff.interval_for_step(1), Duration::from_secs(60));
        assert_eq!(backoff.interval_for_step(2), Duration::from_secs(120));
        assert_eq!(backoff.interval_for_step(10), Duration::from_secs(120));

        let mut tracker = OfflineRecheckTracker::new(backoff);
        let parent = CancellationToken::new();
        let key = ("global".to_string(), "remote-a".to_string());
        let mut active = HashMap::new();
        active.insert(key.clone(), "fp-1".to_string());

        let t0 = Instant::now();
        let (due0, next0, cancelled0) = tracker.sync_and_collect_due(&active, &parent, t0);
        assert!(due0.is_empty());
        assert!(cancelled0.is_empty());
        assert_eq!(next0, Some(t0 + Duration::from_secs(30)));
        assert_eq!(tracker.entry_step("global", "remote-a"), Some(0));

        let t1 = t0 + Duration::from_secs(30);
        let (due1, _, _) = tracker.sync_and_collect_due(&active, &parent, t1);
        assert_eq!(due1.len(), 1);
        tracker.on_recheck_still_failed(&key, due1[0].1, t1);
        assert_eq!(tracker.entry_step("global", "remote-a"), Some(1));

        let t2 = t1 + Duration::from_secs(60);
        let (due2, _, _) = tracker.sync_and_collect_due(&active, &parent, t2);
        assert_eq!(due2.len(), 1);
        tracker.on_recheck_skipped(&key, due2[0].1, t2);
        assert_eq!(tracker.entry_step("global", "remote-a"), Some(1));

        let t3 = t2 + Duration::from_secs(60);
        let (due3, _, _) = tracker.sync_and_collect_due(&active, &parent, t3);
        assert_eq!(due3.len(), 1);
        active.insert(key.clone(), "fp-2".to_string());
        let (_, _, cancelled_fp) = tracker.sync_and_collect_due(&active, &parent, t3);
        assert_eq!(cancelled_fp.len(), 1);
        assert_eq!(tracker.entry_step("global", "remote-a"), Some(0));

        tracker.on_recheck_recovered(&key);
        assert_eq!(tracker.entry_step("global", "remote-a"), None);

        tracker.reset_key("beta", "svc-p", Some("fp-b".into()), t3);
        assert_eq!(tracker.entry_step("beta", "svc-p"), Some(0));
        let _ = tracker.remove_scope("beta");
        assert_eq!(tracker.entry_step("beta", "svc-p"), None);
    }
}
