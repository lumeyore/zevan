//! Config snapshot management, admin static aggregation cache, and config file watcher without sibling state dependencies.

use std::{
    collections::HashMap,
    path::PathBuf,
    sync::{
        Arc,
        atomic::{AtomicU16, AtomicU64, Ordering},
    },
    time::Duration,
};

use indexmap::IndexMap;
use notify::{Event, RecommendedWatcher, RecursiveMode, Watcher};
use parking_lot::RwLock;
use tokio::sync::{Mutex, mpsc};
use tokio_util::sync::CancellationToken;

use crate::{
    api::dto::UpstreamStatus,
    config::{
        AppConfig, ConfigSnapshot, DataPaths, GlobalManifest, UpstreamDef, VersionedDoc,
        catalog_scope_key,
    },
    error::ZevanResult,
    naming::{count_visible_tools, resolve_effective_upstreams},
    store::ZevanStore,
    tool_overrides::{ServiceTokenTotals, compute_service_token_totals},
    upstream::{SharedUpstreamPool, resolve_upstream_status},
};

/// Cache key for admin static aggregations.
#[derive(Debug, Clone, PartialEq, Eq)]
struct AdminAggCacheKey {
    /// Main config revision hash.
    config_rev: String,
    /// Global manifest revision hash.
    global_rev: String,
    /// Project manifest revision hashes.
    projects_rev: Vec<(String, String)>,
    /// Monotonic tool catalog revision counter.
    catalog_rev: u64,
}

impl AdminAggCacheKey {
    /// Builds an aggregation cache key from a config snapshot and catalog revision.
    fn from_snapshot(snap: &ConfigSnapshot, catalog_rev: u64) -> Self {
        let projects_rev = snap
            .projects
            .iter()
            .map(|(pid, pdoc)| (pid.clone(), pdoc.revision.clone()))
            .collect();
        Self {
            config_rev: snap.config.revision.clone(),
            global_rev: snap.global.revision.clone(),
            projects_rev,
            catalog_rev,
        }
    }
}

/// Precomputed static tool counts for a single project.
#[derive(Debug, Clone)]
pub(crate) struct ProjectStaticAgg {
    /// Count of effective upstream services.
    pub upstream_count: usize,
    /// Count of default visible tools in the project.
    pub tool_count: usize,
    /// Visible tool counts per client ID.
    pub tools_by_agent: IndexMap<String, usize>,
}

/// Precomputed default-context catalog and token counts for a single service.
#[derive(Debug, Clone, Copy, Default)]
pub(crate) struct ServiceStaticAgg {
    /// Whether a cached tool catalog exists.
    pub has_catalog: bool,
    /// Total number of tools in the catalog.
    pub total_tools: usize,
    /// Aggregated effective and original token estimates.
    pub token_totals: ServiceTokenTotals,
}

/// Admin static aggregation cache indexed by config and catalog revisions.
#[derive(Debug, Clone)]
pub(crate) struct AdminStaticAgg {
    /// Count of default visible global tools.
    pub global_default_tool_count: usize,
    /// Visible global tool counts per client ID.
    pub global_tools_by_agent: IndexMap<String, usize>,
    /// Static tool aggregations per project.
    pub projects: IndexMap<String, ProjectStaticAgg>,
    /// Static catalog and token aggregations per service.
    pub services: HashMap<(String, String), ServiceStaticAgg>,
}

type AdminAggCacheSlot = RwLock<Option<(AdminAggCacheKey, Arc<AdminStaticAgg>)>>;

/// Coordinator for config snapshots and static aggregations, holding at most one sync lock per method.
pub(crate) struct ConfigCoord {
    /// Active configuration snapshot.
    snapshot: RwLock<Arc<ConfigSnapshot>>,
    /// Cached admin static aggregation slot.
    admin_agg_cache: AdminAggCacheSlot,
    pub(crate) reload_lock: Mutex<()>,
    /// Actual bound listener port.
    bound_port: AtomicU16,
    /// Optional call idle timeout override in milliseconds.
    call_idle_timeout_override_ms: AtomicU64,
    #[cfg(test)]
    admin_agg_compute_count: AtomicU64,
}

impl ConfigCoord {
    /// Creates a config coordinator initialized with the given snapshot.
    pub(crate) fn new(initial_snapshot: ConfigSnapshot) -> Self {
        Self {
            snapshot: RwLock::new(Arc::new(initial_snapshot)),
            admin_agg_cache: RwLock::new(None),
            reload_lock: Mutex::new(()),
            bound_port: AtomicU16::new(0),
            call_idle_timeout_override_ms: AtomicU64::new(0),
            #[cfg(test)]
            admin_agg_compute_count: AtomicU64::new(0),
        }
    }

    /// Records the actual bound listening port.
    pub(crate) fn set_bound_port(&self, port: u16) {
        self.bound_port.store(port, Ordering::Relaxed);
    }

    /// Sets or clears the per-call idle timeout override.
    pub(crate) fn set_call_idle_timeout_override(&self, timeout: Option<Duration>) {
        let ms = timeout.map(|d| d.as_millis().clamp(1, u128::from(u64::MAX)) as u64);
        self.call_idle_timeout_override_ms
            .store(ms.unwrap_or(0), Ordering::Relaxed);
    }

    /// Returns the active per-call idle timeout duration.
    pub(crate) fn effective_call_idle_timeout(&self, snap: &ConfigSnapshot) -> Duration {
        let override_ms = self.call_idle_timeout_override_ms.load(Ordering::Relaxed);
        if override_ms != 0 {
            Duration::from_millis(override_ms)
        } else {
            Duration::from_secs(snap.config.data.call_idle_timeout_sec)
        }
    }

    /// Returns the actual bound listening port, falling back to the configured port.
    pub(crate) fn effective_listen_port(&self, snap: &ConfigSnapshot) -> u16 {
        let bound = self.bound_port.load(Ordering::Relaxed);
        if bound != 0 {
            bound
        } else {
            crate::mcp_server::parse_listen_port(&snap.config.data.listen)
        }
    }

    /// Builds the active base MCP gateway entry URL.
    pub(crate) fn effective_mcp_base_url(&self, snap: &ConfigSnapshot) -> String {
        let port = self.effective_listen_port(snap);
        if port != 0 {
            format!("http://127.0.0.1:{port}/gateway")
        } else {
            format!("http://{}/gateway", snap.config.data.listen.trim())
        }
    }

    /// Returns a cloned handle to the current configuration snapshot.
    pub(crate) fn current_snapshot(&self) -> Arc<ConfigSnapshot> {
        self.snapshot.read().clone()
    }

    /// Loads configuration strictly from disk, recording reload errors while preserving the previous snapshot on failure.
    pub(crate) fn load_strict_or_record(&self, paths: &DataPaths) -> ZevanResult<ConfigSnapshot> {
        match ConfigSnapshot::load_strict(paths) {
            Ok(fresh) => Ok(fresh),
            Err(err) => {
                self.record_reload_error(err.to_string());
                Err(err)
            }
        }
    }

    /// Returns whether a freshly loaded snapshot has identical revisions to the current snapshot.
    pub(crate) fn is_unchanged(&self, fresh: &ConfigSnapshot) -> bool {
        let current = self.snapshot.read();
        current.reload_errors.is_empty()
            && current.config.revision == fresh.config.revision
            && current.global.revision == fresh.global.revision
            && current.projects.len() == fresh.projects.len()
            && current.projects.iter().all(|(pid, pdoc)| {
                fresh
                    .projects
                    .get(pid)
                    .is_some_and(|fp| fp.revision == pdoc.revision)
            })
    }

    /// Atomically replaces the active snapshot, invalidates the aggregation cache, and returns the previous snapshot.
    pub(crate) fn replace_snapshot(&self, fresh: Arc<ConfigSnapshot>) -> Arc<ConfigSnapshot> {
        let prev = std::mem::replace(&mut *self.snapshot.write(), fresh);
        self.admin_agg_cache.write().take();
        prev
    }

    /// Records a config reload error message while keeping the last valid in-memory snapshot.
    pub(crate) fn record_reload_error(&self, err_msg: String) {
        let mut guard = self.snapshot.write();
        let mut cloned = (**guard).clone();
        cloned.reload_errors = vec![err_msg];
        *guard = Arc::new(cloned);
    }

    /// Returns or rebuilds the admin static aggregation cache for the current revision key.
    pub(crate) fn admin_static_agg(
        &self,
        snap: &ConfigSnapshot,
        store: &ZevanStore,
    ) -> ZevanResult<Arc<AdminStaticAgg>> {
        let catalog_rev = store.catalog_rev();
        let key = AdminAggCacheKey::from_snapshot(snap, catalog_rev);
        if let Some((cached_key, cached_val)) = self.admin_agg_cache.read().as_ref()
            && *cached_key == key
        {
            return Ok(cached_val.clone());
        }

        let known_agents = snap.config.data.all_known_agent_ids();
        let global_default_tool_count =
            count_visible_tools(snap, store, None, Some("unknown"), false);
        let mut global_tools_by_agent = IndexMap::with_capacity(known_agents.len());
        for agent_name in &known_agents {
            let cnt = count_visible_tools(snap, store, None, Some(agent_name), false);
            global_tools_by_agent.insert(agent_name.clone(), cnt);
        }

        let mut projects = IndexMap::with_capacity(snap.projects.len());
        for pid in snap.projects.keys() {
            let upstream_count = resolve_effective_upstreams(snap, Some(pid)).len();
            let tool_count = count_visible_tools(snap, store, Some(pid), None, true);
            let mut tools_by_agent = IndexMap::with_capacity(known_agents.len());
            for agent_name in &known_agents {
                let cnt = count_visible_tools(snap, store, Some(pid), Some(agent_name), false);
                tools_by_agent.insert(agent_name.clone(), cnt);
            }
            projects.insert(
                pid.clone(),
                ProjectStaticAgg {
                    upstream_count,
                    tool_count,
                    tools_by_agent,
                },
            );
        }

        let mut services = HashMap::new();
        let mut record_service =
            |scope: &str, name: &str, def: &UpstreamDef, root: Option<&str>| -> ZevanResult<()> {
                let fp = snap.catalog_fingerprint_for(scope, name, def, root);
                let cached = store.get_catalog_cached(name, catalog_scope_key(scope), &fp)?;
                let token_totals =
                    compute_service_token_totals(snap, scope, name, def, cached.as_deref(), None);
                services.insert(
                    (scope.to_string(), name.to_string()),
                    ServiceStaticAgg {
                        has_catalog: cached.is_some(),
                        total_tools: cached.as_ref().map_or(0, |c| c.entry.tools.len()),
                        token_totals,
                    },
                );
                Ok(())
            };
        for (name, def) in &snap.global.data.upstreams {
            record_service("global", name, def, None)?;
        }
        for (pid, pdoc) in &snap.projects {
            for (name, def) in &pdoc.data.upstreams {
                record_service(pid, name, def, Some(&pdoc.data.root))?;
            }
        }

        let built = Arc::new(AdminStaticAgg {
            global_default_tool_count,
            global_tools_by_agent,
            projects,
            services,
        });
        #[cfg(test)]
        self.admin_agg_compute_count.fetch_add(1, Ordering::Relaxed);

        if store.catalog_rev() == catalog_rev {
            *self.admin_agg_cache.write() = Some((key, built.clone()));
        }
        Ok(built)
    }

    #[cfg(test)]
    pub(crate) fn admin_agg_compute_count(&self) -> u64 {
        self.admin_agg_compute_count.load(Ordering::Relaxed)
    }

    /// Builds an empty fallback config snapshot used after gateway teardown.
    pub(crate) fn empty_fallback_snapshot() -> Arc<ConfigSnapshot> {
        Arc::new(ConfigSnapshot {
            config: VersionedDoc {
                data: AppConfig::generate_default(),
                revision: String::new(),
            },
            global: VersionedDoc {
                data: GlobalManifest::default(),
                revision: String::new(),
            },
            projects: IndexMap::new(),
            reload_errors: Vec::new(),
            derived_cache: Default::default(),
        })
    }

    /// Computes the current display status for a single upstream service.
    pub(crate) fn compute_upstream_status(
        &self,
        store: &ZevanStore,
        upstream_pool: &SharedUpstreamPool,
        scope: &str,
        name: &str,
        enabled: bool,
        catalog_fp: &str,
    ) -> UpstreamStatus {
        let has_catalog = store
            .get_catalog_cached(name, catalog_scope_key(scope), catalog_fp)
            .ok()
            .flatten()
            .is_some();
        let snap = self.current_snapshot();
        if let Some((def, _)) = snap.find_upstream(scope, name) {
            if !enabled {
                return UpstreamStatus::Disabled;
            }
            return upstream_pool.resolve_display_status(scope, name, def, has_catalog);
        }
        let running_count = usize::from(upstream_pool.has_running_instance(scope, name));
        let liveness = upstream_pool.get_liveness(scope, name);
        resolve_upstream_status(enabled, running_count, liveness.as_ref(), has_catalog)
    }

    /// Summarizes readiness counts across enabled global and project upstreams.
    pub(crate) fn upstream_readiness_summary(
        &self,
        store: &ZevanStore,
        upstream_pool: &SharedUpstreamPool,
    ) -> crate::desktop::UpstreamReadinessSummary {
        let snap = self.current_snapshot();
        let mut ready = 0usize;
        let mut total = 0usize;
        let mut tally = |scope: &str, project_root: Option<&str>, name: &str, def: &UpstreamDef| {
            if !def.enabled {
                return;
            }
            total += 1;
            let fp = snap.catalog_fingerprint_for(scope, name, def, project_root);
            let status =
                self.compute_upstream_status(store, upstream_pool, scope, name, def.enabled, &fp);
            if crate::desktop::is_upstream_ready_for_tray(def.transport, status) {
                ready += 1;
            }
        };
        for (name, def) in &snap.global.data.upstreams {
            tally("global", None, name, def);
        }
        for (pid, pdoc) in &snap.projects {
            for (name, def) in &pdoc.data.upstreams {
                tally(pid, Some(&pdoc.data.root), name, def);
            }
        }
        crate::desktop::UpstreamReadinessSummary { ready, total }
    }
}

/// Builds the valid runtime and catalog fingerprint table from a fresh config snapshot.
pub(crate) fn build_valid_fingerprints(
    fresh: &ConfigSnapshot,
) -> HashMap<(String, String), (String, String)> {
    let mut valid_fps = HashMap::new();
    for (name, def) in &fresh.global.data.upstreams {
        if def.enabled {
            valid_fps.insert(
                ("global".to_string(), name.clone()),
                (
                    fresh
                        .runtime_fingerprint_for("global", name, def, None)
                        .into_owned(),
                    fresh
                        .catalog_fingerprint_for("global", name, def, None)
                        .into_owned(),
                ),
            );
        }
    }
    for (pid, pdoc) in &fresh.projects {
        for (name, def) in &pdoc.data.upstreams {
            if def.enabled {
                let root = Some(pdoc.data.root.as_str());
                valid_fps.insert(
                    (pid.clone(), name.clone()),
                    (
                        fresh
                            .runtime_fingerprint_for(pid, name, def, root)
                            .into_owned(),
                        fresh
                            .catalog_fingerprint_for(pid, name, def, root)
                            .into_owned(),
                    ),
                );
            }
        }
    }
    valid_fps
}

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

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::{AppConfig, GlobalManifest, VersionedDoc};

    fn dummy_snapshot(cfg_rev: &str, global_rev: &str) -> ConfigSnapshot {
        ConfigSnapshot {
            config: VersionedDoc {
                data: AppConfig::generate_default(),
                revision: cfg_rev.into(),
            },
            global: VersionedDoc {
                data: GlobalManifest::default(),
                revision: global_rev.into(),
            },
            projects: IndexMap::new(),
            reload_errors: Vec::new(),
            derived_cache: Default::default(),
        }
    }

    #[test]
    fn config_coord_detects_revision_changes_and_records_reload_error() {
        let coord = ConfigCoord::new(dummy_snapshot("c1", "g1"));
        assert!(coord.is_unchanged(&dummy_snapshot("c1", "g1")));
        assert!(!coord.is_unchanged(&dummy_snapshot("c2", "g1")));

        coord.record_reload_error("broken json".into());
        assert_eq!(coord.current_snapshot().reload_errors, vec!["broken json"]);
        assert!(!coord.is_unchanged(&dummy_snapshot("c1", "g1")));

        let prev = coord.replace_snapshot(Arc::new(dummy_snapshot("c2", "g2")));
        assert_eq!(prev.config.revision, "c1");
        assert!(coord.current_snapshot().reload_errors.is_empty());
        assert_eq!(coord.current_snapshot().config.revision, "c2");
    }
}
