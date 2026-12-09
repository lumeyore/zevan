//! Target selection and eligibility filtering for automated remote upstream probes.

use std::collections::HashSet;

use crate::{
    api::dto::UpstreamStatus,
    config::{ConfigSnapshot, UpstreamDef},
    error::{ZevanError, ZevanResult},
};

use super::runner::{ProbeHost, RemoteProbeTarget};

/// Returns whether an upstream definition is eligible for external automated probing.
pub(super) fn is_externally_probable_upstream(def: &UpstreamDef) -> bool {
    def.enabled
        && !def.project_scope.is_unassigned()
        && def.transport.is_remote()
        && !def.is_managed()
}

/// Constructs a single remote probe target snapshot.
pub(crate) fn build_remote_probe_target(
    scope: &str,
    name: &str,
    def: &UpstreamDef,
    project_root: Option<&str>,
    prev_status: Option<UpstreamStatus>,
) -> RemoteProbeTarget {
    RemoteProbeTarget {
        scope: scope.to_string(),
        name: name.to_string(),
        def: def.clone(),
        project_id: (scope != "global").then(|| scope.to_string()),
        project_root: project_root.map(String::from),
        catalog_fp: def.catalog_fingerprint(project_root),
        prev_status,
    }
}

/// Collects enabled unmanaged remote upstreams with `projectScope.mode == All` for startup probing.
pub(super) fn collect_startup_targets(snap: &ConfigSnapshot) -> Vec<RemoteProbeTarget> {
    snap.global
        .data
        .upstreams
        .iter()
        .filter(|(_, def)| def.project_scope.is_all() && is_externally_probable_upstream(def))
        .map(|(name, def)| build_remote_probe_target("global", name, def, None, None))
        .collect()
}

/// Resolves whether a single upstream is an eligible unmanaged remote offline target.
pub(crate) fn resolve_eligible_offline_target<H: ProbeHost>(
    host: &H,
    scope: &str,
    name: &str,
    def: &UpstreamDef,
    project_root: Option<&str>,
) -> Option<RemoteProbeTarget> {
    if !is_externally_probable_upstream(def) {
        return None;
    }
    let catalog_fp = def.catalog_fingerprint(project_root);
    let status = host.probe_compute_status(scope, name, def.enabled, &catalog_fp);
    use UpstreamStatus as S;
    matches!(status, S::Failed | S::Exited | S::Standby | S::Unprobed)
        .then(|| build_remote_probe_target(scope, name, def, project_root, Some(status)))
}

/// Collects eligible offline remote probe targets filtered by scope and active projects.
pub(super) fn collect_eligible_offline_targets<H: ProbeHost>(
    host: &H,
    snap: &ConfigSnapshot,
    scope_filter: Option<&str>,
    active_projects: Option<&HashSet<String>>,
) -> ZevanResult<Vec<RemoteProbeTarget>> {
    let mut out = Vec::new();
    let mut push_one = |scope: &str, root: Option<&str>, name: &str, def: &UpstreamDef| {
        if let Some(t) = resolve_eligible_offline_target(host, scope, name, def, root) {
            out.push(t);
        }
    };
    match scope_filter {
        None => {
            for (name, def) in &snap.global.data.upstreams {
                if def.project_scope.is_all() {
                    push_one("global", None, name, def);
                } else if def.project_scope.is_selected() {
                    let matched: Vec<(&str, &str)> = def
                        .project_scope
                        .projects
                        .iter()
                        .filter_map(|pid| {
                            if let Some(active) = active_projects
                                && !active.iter().any(|ap| ap.eq_ignore_ascii_case(pid))
                            {
                                return None;
                            }
                            snap.projects
                                .get(pid)
                                .map(|pdoc| (pid.as_str(), pdoc.data.root.as_str()))
                        })
                        .collect();
                    if def.is_project_expanded() {
                        for (pid, root) in matched {
                            push_one(pid, Some(root), name, def);
                        }
                    } else if !matched.is_empty() {
                        push_one("global", None, name, def);
                    }
                }
            }
        }
        Some(raw_scope) if raw_scope.eq_ignore_ascii_case("global") => {
            for (name, def) in &snap.global.data.upstreams {
                if def.project_scope.is_all() {
                    push_one("global", None, name, def);
                }
            }
        }
        Some(raw_scope) => {
            let (canonical_pid, pdoc) = snap
                .find_project_case_insensitive(raw_scope)
                .ok_or_else(|| ZevanError::NotFound(format!("project `{raw_scope}` not found")))?;
            for (name, def) in &snap.global.data.upstreams {
                if def.project_scope.contains_project(canonical_pid) {
                    let (scope, root) =
                        def.effective_runtime_scope(Some((canonical_pid, &pdoc.data.root)));
                    push_one(scope, root, name, def);
                }
            }
        }
    }
    Ok(out)
}

/// Resets offline recheck backoff and on-demand cooldown for a single upstream via its host.
pub(crate) fn reset_offline_recheck_backoff<H: ProbeHost>(host: &H, scope: &str, name: &str) {
    let snap = host.probe_current_snapshot();
    let fp = snap
        .find_upstream(scope, name)
        .and_then(|(d, r)| resolve_eligible_offline_target(host, scope, name, d, r))
        .map(|t| t.catalog_fp);
    let scheduler = host.probe_env().scheduler;
    scheduler.reset_key(scope, name, fp);
    scheduler.notify_offline_recheck();
}

impl super::ProbeScheduler {
    /// Resets backoff entries for a batch of targets and returns the active probe timeout cap.
    pub(crate) fn reset_targets_and_timeout(
        &self,
        targets: &[RemoteProbeTarget],
    ) -> std::time::Duration {
        let (to_cancel, timeout_cap) = {
            let mut tracker = self.offline_recheck_tracker.lock();
            let now = std::time::Instant::now();
            let cancelled: Vec<tokio_util::sync::CancellationToken> = targets
                .iter()
                .filter_map(|t| {
                    tracker.reset_key(&t.scope, &t.name, Some(t.catalog_fp.clone()), now)
                })
                .collect();
            let cap = tracker
                .backoff()
                .probe_timeout_cap
                .max(std::time::Duration::from_millis(200));
            (cancelled, cap)
        };
        super::cancel_tokens(to_cancel);
        timeout_cap
    }
}
