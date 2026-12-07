//! 托管实例单飞唤醒、崩溃退避重启、休眠回收与停机清理

use std::{
    fs,
    pin::Pin,
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    time::{Duration, Instant},
};

use chrono::Utc;
use tokio::sync::Mutex as AsyncMutex;

use super::{
    LaunchContext, LifecycleState, LogStreamKind, ManagedRuntimeManager, ManagedRuntimeRecord,
    ManagedStopHandle, StartCancelGuard, UnexpectedExitContext, assemble_managed_command,
    local_process::execute_stop_handle,
};
use crate::{
    config::{
        ConfigSnapshot, DEFAULT_IDLE_SLEEP_SEC, DockerManagedMode, ManagedRuntimeKind, SleepPolicy,
        UpstreamDef,
    },
    redact::redact_error_text,
};

impl ManagedRuntimeManager {
    /// 触发状态变更回调
    pub(super) fn emit_status(&self, scope: &str, name: &str, state: LifecycleState) {
        if let Some(cb) = self.status_cb.lock().clone() {
            cb(scope, name, state);
        }
    }

    /// 获取单服务并发单飞锁
    pub(super) fn flight_lock(&self, key: &(String, String)) -> Arc<AsyncMutex<()>> {
        let mut map = self.flight_locks.lock();
        map.entry(key.clone())
            .or_insert_with(|| Arc::new(AsyncMutex::new(())))
            .clone()
    }

    /// 取消指定服务当前正在执行的启动或退避等待
    pub(super) fn cancel_in_flight_start(&self, key: &(String, String)) {
        if let Some((_, ct)) = self.start_cancels.lock().get(key) {
            ct.cancel();
        }
    }

    /// 若运行已超过稳定阈值则归零重启计数
    pub(super) fn maybe_reset_restarts(rec: &mut ManagedRuntimeRecord, window: Duration) {
        if rec.restart_count > 0
            && rec
                .started_instant
                .is_some_and(|inst| inst.elapsed() >= window)
        {
            rec.restart_count = 0;
        }
    }

    /// 若运行态已超过稳定阈值则归零并返回最新重启计数
    pub(super) fn effective_restart_count(&self, rec: &mut ManagedRuntimeRecord) -> u32 {
        let window = *self.restart_reset_window.lock();
        if rec.state == LifecycleState::Running {
            Self::maybe_reset_restarts(rec, window);
        }
        rec.restart_count
    }

    /// 按代数取出并清空停止句柄
    pub(super) fn take_generation_stop_handle(
        &self,
        key: &(String, String),
        generation: u64,
    ) -> Option<ManagedStopHandle> {
        let mut map = self.records.lock();
        map.get_mut(key)
            .filter(|r| r.generation == generation)
            .and_then(|r| r.stop_handle.take())
    }

    /// 代数一致时将服务状态切换为运行态
    pub(super) fn mark_running_if_current(&self, key: &(String, String), generation: u64) {
        let mut map = self.records.lock();
        if let Some(rec) = map.get_mut(key)
            && rec.generation == generation
        {
            rec.state = LifecycleState::Running;
            rec.started_instant = Some(Instant::now());
            rec.last_active_at = Some(Utc::now().timestamp());
            rec.last_active_instant = Some(Instant::now());
            rec.last_error = None;
        }
    }

    /// 并发合并确保指定托管服务已运行并探活就绪
    #[allow(clippy::too_many_arguments)]
    pub async fn ensure_running<F>(
        self: &Arc<Self>,
        scope: &str,
        name: &str,
        def: &UpstreamDef,
        project_id: Option<&str>,
        project_root: Option<&str>,
        on_waking: F,
    ) -> Result<(), String>
    where
        F: FnOnce(),
    {
        if !def.is_managed() {
            return Ok(());
        }
        if self.shutdown_ct.is_cancelled() {
            return Err("网关正在停机，无法启动托管服务".into());
        }
        let fp_root = if scope == "global" {
            None
        } else {
            project_root
        };
        let runtime_fp = def.runtime_fingerprint(fp_root);
        let key = (scope.to_string(), name.to_string());

        // 快速路径：已运行且配置未变更
        {
            let mut map = self.records.lock();
            if let Some(rec) = map.get_mut(&key)
                && rec.state == LifecycleState::Running
                && rec.runtime_fp == runtime_fp
                && !rec.exited_flag.load(Ordering::Acquire)
            {
                rec.last_active_at = Some(Utc::now().timestamp());
                rec.last_active_instant = Some(Instant::now());
                return Ok(());
            }
        }

        // 单飞锁合并并发唤醒请求
        let lock = self.flight_lock(&key);
        let _guard = lock.lock().await;

        if self.shutdown_ct.is_cancelled() {
            return Err("网关正在停机，无法启动托管服务".into());
        }

        // 持锁二次复检，命中已被并发请求唤醒的实例
        {
            let mut map = self.records.lock();
            if let Some(rec) = map.get_mut(&key)
                && rec.state == LifecycleState::Running
                && rec.runtime_fp == runtime_fp
                && !rec.exited_flag.load(Ordering::Acquire)
            {
                rec.last_active_at = Some(Utc::now().timestamp());
                rec.last_active_instant = Some(Instant::now());
                return Ok(());
            }
        }

        // 若旧实例指纹变化则先优雅停止旧实例
        let prev_handle = {
            let mut map = self.records.lock();
            map.get_mut(&key).and_then(|r| r.stop_handle.take())
        };
        if let Some(handle) = prev_handle {
            execute_stop_handle(handle).await;
        }

        on_waking();
        self.start_locked(scope, name, def, project_id, project_root, 0)
            .await
    }

    /// 在单飞锁保护下启动托管进程或容器并等待探活就绪
    async fn start_locked(
        self: &Arc<Self>,
        scope: &str,
        name: &str,
        def: &UpstreamDef,
        project_id: Option<&str>,
        project_root: Option<&str>,
        restart_count: u32,
    ) -> Result<(), String> {
        if self.shutdown_ct.is_cancelled() {
            return Err("网关正在停机，已取消启动托管服务".into());
        }
        let managed = def
            .managed_config()
            .ok_or_else(|| format!("上游 `{name}` 未启用 managed 托管模式"))?
            .clone();
        let plan =
            assemble_managed_command(&self.paths, scope, name, def, project_id, project_root)?;
        if let Err(err) = fs::create_dir_all(&plan.service_data_dir) {
            let msg = format!(
                "创建服务隔离数据目录失败 `{}`: {err}",
                plan.service_data_dir.display()
            );
            self.mark_failed(scope, name, &msg);
            return Err(msg);
        }

        let key = (scope.to_string(), name.to_string());
        let generation = self.next_gen.fetch_add(1, Ordering::AcqRel) + 1;
        let fp_root = if scope == "global" {
            None
        } else {
            project_root
        };
        let runtime_fp = def.runtime_fingerprint(fp_root);
        let start_cancel = self.shutdown_ct.child_token();

        {
            let mut cancels = self.start_cancels.lock();
            if let Some((_, old_ct)) =
                cancels.insert(key.clone(), (generation, start_cancel.clone()))
            {
                old_ct.cancel();
            }
        }
        let _cancel_guard = StartCancelGuard {
            cancels: &self.start_cancels,
            key: key.clone(),
            generation,
        };

        {
            let mut map = self.records.lock();
            let rec = map.entry(key.clone()).or_default();
            rec.generation = generation;
            rec.state = LifecycleState::Starting;
            rec.runtime_fp = runtime_fp.clone();
            rec.runtime = plan.runtime;
            rec.transport = def.transport;
            rec.share = def.effective_share();
            rec.last_error = None;
            rec.restart_count = restart_count;
            rec.started_instant = None;
            rec.exited_flag = Arc::new(AtomicBool::new(false));
        }
        self.emit_status(scope, name, LifecycleState::Starting);

        let runtime = plan.runtime;
        let launch_ctx = LaunchContext {
            scope,
            name,
            def,
            managed: &managed,
            plan,
            project_id: project_id.map(String::from),
            project_root: project_root.map(String::from),
            generation,
            runtime_fp,
            restart_count,
            start_cancel,
        };
        match runtime {
            ManagedRuntimeKind::Binary | ManagedRuntimeKind::Python | ManagedRuntimeKind::Node => {
                self.start_local_process_locked(launch_ctx).await
            }
            ManagedRuntimeKind::Docker => match launch_ctx.plan.docker_mode {
                Some(DockerManagedMode::Compose) => {
                    self.start_compose_stack_locked(launch_ctx).await
                }
                _ => self.start_docker_container_locked(launch_ctx).await,
            },
        }
    }

    /// 处理托管进程或容器异常退出，按策略执行自动重启或标记失败
    pub(super) fn handle_unexpected_exit(
        self: Arc<Self>,
        ctx: UnexpectedExitContext,
    ) -> Pin<Box<dyn std::future::Future<Output = ()> + Send>> {
        Box::pin(async move {
            let UnexpectedExitContext {
                scope,
                name,
                def,
                managed,
                project_id,
                project_root,
                generation,
                expected_fp,
                detail,
            } = ctx;

            if self.shutdown_ct.is_cancelled() {
                return;
            }
            let key = (scope.clone(), name.clone());
            let reset_window = *self.restart_reset_window.lock();
            let next_attempt = {
                let mut map = self.records.lock();
                let Some(rec) = map.get_mut(&key) else {
                    return;
                };
                if rec.generation != generation
                    || matches!(
                        rec.state,
                        LifecycleState::Starting
                            | LifecycleState::Stopping
                            | LifecycleState::Sleeping
                            | LifecycleState::Stopped
                    )
                {
                    return;
                }
                Self::maybe_reset_restarts(rec, reset_window);
                rec.pid = None;
                rec.process_tree = None;
                rec.compose_container_count = None;
                rec.stop_handle = None;
                rec.started_instant = None;
                let safe_detail = redact_error_text(&detail);
                if managed.auto_restart && rec.restart_count < managed.max_restarts {
                    rec.restart_count += 1;
                    rec.state = LifecycleState::Starting;
                    rec.last_error = Some(safe_detail);
                    Some(rec.restart_count)
                } else {
                    rec.state = LifecycleState::Failed;
                    rec.last_error = Some(safe_detail);
                    None
                }
            };

            let Some(attempt) = next_attempt else {
                self.docker_memory_cache.invalidate(&key);
                self.emit_status(&scope, &name, LifecycleState::Failed);
                return;
            };
            self.docker_memory_cache.invalidate(&key);

            // 退避期立刻置为 Starting 并广播状态变更
            self.emit_status(&scope, &name, LifecycleState::Starting);
            self.logs.push(
                &scope,
                &name,
                LogStreamKind::Stderr,
                &format!(
                    "{detail}，将在退避后执行第 {attempt}/{} 次自动重启",
                    managed.max_restarts
                ),
            );

            let backoff_ct = self.shutdown_ct.child_token();
            {
                let mut cancels = self.start_cancels.lock();
                if let Some((_, old_ct)) =
                    cancels.insert(key.clone(), (generation, backoff_ct.clone()))
                {
                    old_ct.cancel();
                }
            }
            let _backoff_guard = StartCancelGuard {
                cancels: &self.start_cancels,
                key: key.clone(),
                generation,
            };

            let backoff_secs = (1u64 << attempt.saturating_sub(1).min(4)).min(30);
            let backoff = Duration::from_secs(backoff_secs);
            tokio::select! {
                _ = backoff_ct.cancelled() => return,
                _ = tokio::time::sleep(backoff) => {}
            }

            let lock = self.flight_lock(&key);
            let _guard = lock.lock().await;
            if backoff_ct.is_cancelled() || self.shutdown_ct.is_cancelled() {
                return;
            }
            // 复检期间未被人工休眠或更新代数
            let still_same_gen =
                self.records.lock().get(&key).is_some_and(|r| {
                    r.generation == generation && r.state == LifecycleState::Starting
                });
            if !still_same_gen {
                return;
            }

            // 退避结束后从最新配置快照复查存在性、启用态与指纹一致性
            let (restart_def, restart_root) =
                if let Some(provider) = self.snapshot_provider.lock().clone() {
                    let latest = provider();
                    match latest.find_upstream(&scope, &name) {
                        Some((latest_def, latest_root))
                            if latest_def.enabled
                                && latest_def.is_managed()
                                && latest_def.runtime_fingerprint(latest_root) == expected_fp =>
                        {
                            (latest_def.clone(), latest_root.map(String::from))
                        }
                        _ => {
                            {
                                let mut map = self.records.lock();
                                if let Some(rec) = map.get_mut(&key)
                                    && rec.generation == generation
                                {
                                    rec.state = LifecycleState::Stopped;
                                    rec.last_error = None;
                                }
                            }
                            self.emit_status(&scope, &name, LifecycleState::Stopped);
                            return;
                        }
                    }
                } else {
                    (def, project_root)
                };

            let _ = self
                .start_locked(
                    &scope,
                    &name,
                    &restart_def,
                    project_id.as_deref(),
                    restart_root.as_deref(),
                    attempt,
                )
                .await;
        })
    }

    /// 标记指定托管服务为失败状态并广播变更
    pub(super) fn mark_failed(&self, scope: &str, name: &str, error_msg: &str) {
        let safe = redact_error_text(error_msg);
        let key = (scope.to_string(), name.to_string());
        self.docker_memory_cache.invalidate(&key);
        {
            let mut map = self.records.lock();
            let rec = map.entry(key).or_default();
            rec.state = LifecycleState::Failed;
            rec.pid = None;
            rec.process_tree = None;
            rec.compose_container_count = None;
            rec.started_instant = None;
            rec.stop_handle = None;
            rec.last_error = Some(safe);
        }
        self.emit_status(scope, name, LifecycleState::Failed);
    }

    /// 优雅休眠或停用单个托管服务，启动期优先取消探活立即打断单飞阻塞
    pub async fn sleep_service(&self, scope: &str, name: &str, mark_stopped: bool) -> bool {
        let key = (scope.to_string(), name.to_string());
        self.cancel_in_flight_start(&key);
        let lock = self.flight_lock(&key);
        let _guard = lock.lock().await;

        let target_state = if mark_stopped {
            LifecycleState::Stopped
        } else {
            LifecycleState::Sleeping
        };

        let (handle_opt, was_active) = {
            let mut map = self.records.lock();
            let rec = map.entry(key.clone()).or_default();
            let was_active = matches!(
                rec.state,
                LifecycleState::Running | LifecycleState::Starting
            );
            let handle = rec.stop_handle.take();
            if was_active || handle.is_some() {
                rec.state = LifecycleState::Stopping;
            }
            (handle, was_active)
        };

        if was_active || handle_opt.is_some() {
            self.emit_status(scope, name, LifecycleState::Stopping);
        }
        if let Some(handle) = handle_opt {
            execute_stop_handle(handle).await;
        }

        let next_gen = self.next_gen.fetch_add(1, Ordering::AcqRel) + 1;
        self.docker_memory_cache.invalidate(&key);
        {
            let mut map = self.records.lock();
            let rec = map.entry(key).or_default();
            rec.generation = next_gen;
            rec.state = target_state;
            rec.pid = None;
            rec.process_tree = None;
            rec.compose_container_count = None;
            rec.started_instant = None;
            rec.stop_handle = None;
            rec.last_error = None;
            rec.restart_count = 0;
        }
        self.emit_status(scope, name, target_state);
        was_active
    }

    /// 休眠当前所有运行中的托管服务
    pub async fn sleep_all_running(&self, snap: &ConfigSnapshot, include_always_on: bool) -> usize {
        let candidates: Vec<(String, String)> = {
            let map = self.records.lock();
            map.iter()
                .filter(|(_, r)| {
                    matches!(r.state, LifecycleState::Running | LifecycleState::Starting)
                })
                .filter(|((scope, name), _)| {
                    if include_always_on {
                        return true;
                    }
                    snap.find_upstream(scope, name)
                        .is_none_or(|(def, _)| def.sleep_policy != SleepPolicy::AlwaysOn)
                })
                .map(|(k, _)| k.clone())
                .collect()
        };
        let mut count = 0usize;
        for (scope, name) in candidates {
            if self.sleep_service(&scope, &name, false).await {
                count += 1;
            }
        }
        count
    }

    /// 回收达到空闲休眠阈值的托管服务，未显式覆写时长时联动全局 `idleStopMinutes`
    pub async fn reap_idle_services(
        &self,
        snap: &ConfigSnapshot,
        default_idle_duration: Duration,
    ) -> usize {
        let reset_window = *self.restart_reset_window.lock();
        let due: Vec<(String, String)> = {
            let mut map = self.records.lock();
            let mut out = Vec::new();
            for ((scope, name), rec) in map.iter_mut() {
                if rec.state != LifecycleState::Running {
                    continue;
                }
                Self::maybe_reset_restarts(rec, reset_window);
                let Some((def, _)) = snap.find_upstream(scope, name) else {
                    continue;
                };
                if def.sleep_policy != SleepPolicy::OnDemand || def.idle_sleep_sec == 0 {
                    continue;
                }
                let idle_limit = if def.idle_sleep_sec == DEFAULT_IDLE_SLEEP_SEC {
                    default_idle_duration
                } else {
                    Duration::from_secs(def.idle_sleep_sec)
                };
                if rec
                    .last_active_instant
                    .is_some_and(|inst| inst.elapsed() >= idle_limit)
                {
                    out.push((scope.clone(), name.clone()));
                }
            }
            out
        };
        let mut slept = 0usize;
        for (scope, name) in due {
            if self.sleep_service(&scope, &name, false).await {
                slept += 1;
            }
        }
        slept
    }

    /// 同步配置快照：停止已删除、已停用或指纹变化的托管服务
    pub async fn reconcile_with_config(&self, snap: &ConfigSnapshot) {
        let to_stop: Vec<(String, String)> = {
            let map = self.records.lock();
            let mut out = Vec::new();
            for ((scope, name), rec) in map.iter() {
                if !matches!(
                    rec.state,
                    LifecycleState::Running | LifecycleState::Starting
                ) {
                    continue;
                }
                match snap.find_upstream(scope, name) {
                    Some((def, project_root)) if def.is_managed() => {
                        let keep =
                            def.enabled && def.runtime_fingerprint(project_root) == rec.runtime_fp;
                        if !keep {
                            out.push((scope.clone(), name.clone()));
                        }
                    }
                    _ => out.push((scope.clone(), name.clone())),
                }
            }
            out
        };
        for (scope, name) in to_stop {
            self.sleep_service(&scope, &name, true).await;
        }
        if !self.shutdown_ct.is_cancelled() {
            self.records.lock().retain(|(scope, name), rec| {
                matches!(
                    rec.state,
                    LifecycleState::Running | LifecycleState::Starting
                ) || snap.find_upstream(scope, name).is_some()
            });
            self.flight_locks.lock().retain(|(scope, name), lock| {
                Arc::strong_count(lock) > 1 || snap.find_upstream(scope, name).is_some()
            });
            self.logs
                .retain_keys(|scope, name| snap.find_upstream(scope, name).is_some());
            self.docker_memory_cache
                .retain_keys(|scope, name| snap.find_upstream(scope, name).is_some());
        }
    }

    /// 网关退出时取消全局令牌、带上限排空单飞锁并停止全部运行中的托管进程与容器
    pub async fn stop_all_async(&self) {
        self.shutdown_ct.cancel();
        {
            let cancels = self.start_cancels.lock();
            for (_, ct) in cancels.values() {
                ct.cancel();
            }
        }

        // 并发排空所有在途单飞锁，防止 spawn 与写入 records 竞态遗留孤儿进程
        let locks: Vec<Arc<AsyncMutex<()>>> = self.flight_locks.lock().values().cloned().collect();
        if !locks.is_empty() {
            let mut drain_set = tokio::task::JoinSet::new();
            for lock in locks {
                drain_set.spawn(async move {
                    let _ = tokio::time::timeout(Duration::from_secs(5), lock.lock()).await;
                });
            }
            while drain_set.join_next().await.is_some() {}
        }

        let handles: Vec<ManagedStopHandle> = {
            let mut map = self.records.lock();
            let mut out = Vec::new();
            for rec in map.values_mut() {
                if let Some(h) = rec.stop_handle.take() {
                    out.push(h);
                }
                rec.state = LifecycleState::Stopped;
                rec.pid = None;
                rec.process_tree = None;
                rec.compose_container_count = None;
                rec.started_instant = None;
            }
            out
        };
        self.docker_memory_cache.clear();
        let mut join_set = tokio::task::JoinSet::new();
        for handle in handles {
            join_set.spawn(execute_stop_handle(handle));
        }
        while join_set.join_next().await.is_some() {}
    }

    /// 异步启动所有已启用且策略为 `always_on` 的托管服务
    pub fn spawn_always_on_services(self: &Arc<Self>, snap: &ConfigSnapshot) {
        let mut targets = Vec::new();
        for (name, def) in &snap.global.data.upstreams {
            if def.enabled && def.is_managed() && def.sleep_policy == SleepPolicy::AlwaysOn {
                targets.push(("global".to_string(), name.clone(), def.clone(), None, None));
            }
        }
        for (pid, pdoc) in &snap.projects {
            for (name, def) in &pdoc.data.upstreams {
                if def.enabled && def.is_managed() && def.sleep_policy == SleepPolicy::AlwaysOn {
                    targets.push((
                        pid.clone(),
                        name.clone(),
                        def.clone(),
                        Some(pid.clone()),
                        Some(pdoc.data.root.clone()),
                    ));
                }
            }
        }
        for (scope, name, def, project_id, project_root) in targets {
            let mgr = Arc::clone(self);
            tokio::spawn(async move {
                let _ = mgr
                    .ensure_running(
                        &scope,
                        &name,
                        &def,
                        project_id.as_deref(),
                        project_root.as_deref(),
                        || {},
                    )
                    .await;
            });
        }
    }
}
