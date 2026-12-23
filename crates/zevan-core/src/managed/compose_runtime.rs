//! Docker Compose multi-container stack startup, safe stopping, monitoring, and log collection.

use std::{
    collections::{BTreeMap, HashMap},
    fs::File,
    io::{BufReader, Read},
    path::{Path, PathBuf},
    process::Stdio,
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    time::{Duration, Instant},
};

use chrono::Utc;
use tokio::net::TcpStream;
use url::Url;

use super::{
    LaunchContext, LifecycleState, LogStreamKind, ManagedRuntimeManager, ManagedStopHandle,
    ServiceLogStore, StopBudget, UnexpectedExitContext, check_local_port_available,
    default_docker_container_name, docker_runtime::DockerLogCursor,
    local_process::wait_for_service_ready,
};
use crate::{
    config::{DockerManagedMode, validate_compose_identifier, validate_compose_path_token},
    docker::DockerContainerSummary,
    redact::redact_error_text,
};

const COMPOSE_FILE_READ_LIMIT: u64 = 64 * 1024;
const COMPOSE_VERSION_TIMEOUT: Duration = Duration::from_secs(5);
const MAX_LOG_CONTAINERS_PER_TICK: usize = 4;

/// Expanded and validated Docker Compose execution specification.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub(crate) struct ComposeCommandSpec {
    pub files: Vec<String>,
    /// Normalized project name used for Docker Engine label queries and status display.
    pub project: String,
    /// Explicit `-p` override; omitted from CLI arguments when `None`.
    pub explicit_project: Option<String>,
    pub env_file: Option<String>,
    pub services: Vec<String>,
    pub env: BTreeMap<String, String>,
}

/// Normalizes a Compose project name to lowercase ASCII alphanumerics, `-`, and `_`.
pub(crate) fn normalize_compose_project_name(raw: &str) -> String {
    let filtered: String = raw
        .trim()
        .chars()
        .filter_map(|c| {
            let lc = c.to_ascii_lowercase();
            (lc.is_ascii_lowercase() || lc.is_ascii_digit() || matches!(lc, '-' | '_'))
                .then_some(lc)
        })
        .collect();
    filtered
        .trim_start_matches(|c: char| !c.is_ascii_alphanumeric())
        .to_string()
}

/// Extracts and normalizes the top-level `name:` field from Compose YAML text.
pub(crate) fn extract_compose_top_level_name(content: &str) -> Option<String> {
    for (idx, raw_line) in content.lines().enumerate() {
        let line = if idx == 0 {
            raw_line.trim_start_matches('\u{feff}')
        } else {
            raw_line
        };
        if line.is_empty()
            || line.starts_with(' ')
            || line.starts_with('\t')
            || line.starts_with('#')
        {
            continue;
        }
        let Some(rest) = line.strip_prefix("name:") else {
            continue;
        };
        let trimmed = rest.trim();
        if trimmed.is_empty() {
            continue;
        }
        let value = if let Some(after_dq) = trimmed.strip_prefix('"') {
            after_dq.split('"').next().unwrap_or("")
        } else if let Some(after_sq) = trimmed.strip_prefix('\'') {
            after_sq.split('\'').next().unwrap_or("")
        } else {
            trimmed
                .split(" #")
                .next()
                .and_then(|s| s.split("\t#").next())
                .unwrap_or(trimmed)
                .trim()
        };
        let normalized = normalize_compose_project_name(value);
        if !normalized.is_empty() {
            return Some(normalized);
        }
    }
    None
}

/// Reads the first 64 KiB of the primary Compose file to extract a top-level `name:`.
fn read_compose_file_top_level_name(path: &Path) -> Option<String> {
    let file = File::open(path).ok()?;
    let mut reader = BufReader::new(file.take(COMPOSE_FILE_READ_LIMIT));
    let mut buf = String::new();
    let _ = reader.read_to_string(&mut buf);
    extract_compose_top_level_name(&buf)
}

/// Resolves Compose project name: explicit `-p` > top-level `name:` > parent directory > service default.
pub(crate) fn resolve_compose_project_name(
    explicit_project: Option<&str>,
    compose_files: &[String],
    scope: &str,
    name: &str,
) -> (String, Option<String>) {
    if let Some(raw) = explicit_project.map(str::trim).filter(|s| !s.is_empty()) {
        let norm = normalize_compose_project_name(raw);
        let label = if norm.is_empty() {
            raw.to_ascii_lowercase()
        } else {
            norm
        };
        return (label, Some(raw.to_string()));
    }
    if let Some(first_file) = compose_files.first() {
        let raw_path = Path::new(first_file);
        if let Some(from_yaml) = read_compose_file_top_level_name(raw_path) {
            return (from_yaml, None);
        }
        let resolved_path =
            std::fs::canonicalize(raw_path).unwrap_or_else(|_| raw_path.to_path_buf());
        if let Some(dir_name) = resolved_path
            .parent()
            .and_then(|p| p.file_name())
            .and_then(|s| s.to_str())
        {
            let norm = normalize_compose_project_name(dir_name);
            if !norm.is_empty() {
                return (norm, None);
            }
        }
    }
    let fallback = normalize_compose_project_name(&default_docker_container_name(scope, name));
    (fallback, None)
}

/// Validates Compose specification parameters and optionally checks file existence on disk.
pub(crate) fn validate_compose_spec(
    spec: &ComposeCommandSpec,
    check_files_exist: bool,
) -> Result<(), String> {
    if spec.files.is_empty() {
        return Err("Docker compose mode requires at least one compose file path".into());
    }
    for file in &spec.files {
        validate_compose_path_token(file, "Compose file path")?;
        if check_files_exist && !Path::new(file).is_file() {
            return Err(format!("Compose file not found: {file}"));
        }
    }
    if let Some(ref env_file) = spec.env_file {
        validate_compose_path_token(env_file, "Compose env file path")?;
        if check_files_exist && !Path::new(env_file).is_file() {
            return Err(format!("Compose env file not found: {env_file}"));
        }
    }
    if let Some(ref project) = spec.explicit_project {
        validate_compose_identifier(project, "Compose project name")?;
    }
    for svc in &spec.services {
        validate_compose_identifier(svc, "Compose service name")?;
    }
    Ok(())
}

/// Builds common `docker compose` prefix arguments.
fn build_compose_common_args(spec: &ComposeCommandSpec) -> Vec<String> {
    let mut args = vec!["compose".to_string()];
    if let Some(ref project) = spec.explicit_project {
        args.push("-p".to_string());
        args.push(project.clone());
    }
    if let Some(ref env_file) = spec.env_file {
        args.push("--env-file".to_string());
        args.push(env_file.clone());
    }
    for file in &spec.files {
        args.push("-f".to_string());
        args.push(file.clone());
    }
    args
}

/// Builds `docker compose ... up -d [services...]` arguments.
pub(crate) fn build_compose_up_args(spec: &ComposeCommandSpec) -> Vec<String> {
    let mut args = build_compose_common_args(spec);
    args.push("up".to_string());
    args.push("-d".to_string());
    args.extend(spec.services.iter().cloned());
    args
}

/// Builds `docker compose ... stop -t <grace> [services...]` arguments; never emits `down` or `-v`.
pub(crate) fn build_compose_stop_args(
    spec: &ComposeCommandSpec,
    stop_grace_sec: u64,
) -> Vec<String> {
    let mut args = build_compose_common_args(spec);
    args.push("stop".to_string());
    args.push("-t".to_string());
    args.push(stop_grace_sec.clamp(1, 120).to_string());
    args.extend(spec.services.iter().cloned());
    args
}

/// Resolves the directory of the first Compose file as working directory.
fn resolve_compose_work_dir(spec: &ComposeCommandSpec) -> Option<PathBuf> {
    let first = spec.files.first()?;
    let raw = Path::new(first);
    let resolved = std::fs::canonicalize(raw).unwrap_or_else(|_| raw.to_path_buf());
    resolved
        .parent()
        .filter(|p| !p.as_os_str().is_empty() && p.is_dir())
        .map(Path::to_path_buf)
}

/// Builds a windowless `docker` subprocess command using direct argument vectors without a shell.
fn build_docker_cli_command(
    args: &[String],
    work_dir: Option<&Path>,
    env: &BTreeMap<String, String>,
) -> tokio::process::Command {
    let mut cmd = tokio::process::Command::new("docker");
    cmd.args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    if !env.is_empty() {
        cmd.envs(env);
    }
    if let Some(dir) = work_dir
        && dir.is_dir()
    {
        cmd.current_dir(dir);
    }
    #[cfg(windows)]
    {
        use windows::Win32::System::Threading::CREATE_NO_WINDOW;
        cmd.creation_flags(CREATE_NO_WINDOW.0);
    }
    cmd
}

/// Checks whether local `docker compose version` is available.
pub(crate) async fn check_docker_compose_available() -> Result<String, String> {
    let args = vec!["compose".to_string(), "version".to_string()];
    let empty_env = BTreeMap::new();
    let mut cmd = build_docker_cli_command(&args, None, &empty_env);
    let output = tokio::time::timeout(COMPOSE_VERSION_TIMEOUT, cmd.output())
        .await
        .map_err(|_| "checking docker compose version timed out (>5s)".to_string())?
        .map_err(|e| format!("failed to run docker compose (verify Docker CLI is in PATH): {e}"))?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        let detail = redact_error_text(stderr.trim());
        return Err(format!("docker compose is unavailable: {detail}"));
    }
    let stdout = String::from_utf8_lossy(&output.stdout);
    Ok(stdout.lines().next().unwrap_or("").trim().to_string())
}

/// Filters Compose containers by an optional service allowlist.
pub(crate) fn filter_compose_containers(
    containers: Vec<DockerContainerSummary>,
    services: &[String],
) -> Vec<DockerContainerSummary> {
    if services.is_empty() {
        return containers;
    }
    containers
        .into_iter()
        .filter(|c| {
            c.service
                .as_deref()
                .is_some_and(|svc| services.iter().any(|wanted| wanted == svc))
        })
        .collect()
}

/// Selects priority containers for log tailing (published target port > non-running > first running).
fn select_log_containers(
    containers: &[DockerContainerSummary],
    target_port: Option<u16>,
) -> Vec<&DockerContainerSummary> {
    let mut selected: Vec<&DockerContainerSummary> = Vec::new();
    if let Some(port) = target_port {
        for c in containers {
            if c.published_ports.contains(&port)
                && !selected.iter().any(|s| s.id == c.id)
                && selected.len() < MAX_LOG_CONTAINERS_PER_TICK
            {
                selected.push(c);
            }
        }
    }
    for c in containers {
        if !c.running
            && !selected.iter().any(|s| s.id == c.id)
            && selected.len() < MAX_LOG_CONTAINERS_PER_TICK
        {
            selected.push(c);
        }
    }
    if selected.is_empty()
        && let Some(first_running) = containers.iter().find(|c| c.running)
    {
        selected.push(first_running);
    }
    selected
}

/// Writes CLI stdout and stderr lines into the redacted ring log buffer.
fn record_cli_output_to_logs(
    logs: &ServiceLogStore,
    scope: &str,
    name: &str,
    stdout: &[u8],
    stderr: &[u8],
) {
    for line in String::from_utf8_lossy(stdout).lines() {
        let trimmed = line.trim_end_matches('\r');
        if !trimmed.is_empty() {
            logs.push(scope, name, LogStreamKind::Stdout, trimmed);
        }
    }
    for line in String::from_utf8_lossy(stderr).lines() {
        let trimmed = line.trim_end_matches('\r');
        if !trimmed.is_empty() {
            logs.push(scope, name, LogStreamKind::Stderr, trimmed);
        }
    }
}

/// Performs a single non-destructive readiness probe against the target endpoint.
async fn probe_endpoint_once(upstream_url: &str, ready_url: Option<&str>) -> bool {
    if let Some(health_url) = ready_url.map(str::trim).filter(|s| !s.is_empty()) {
        if let Ok(http_client) = crate::sse_client::shared_http_client()
            && let Ok(resp) = http_client
                .get(health_url)
                .timeout(Duration::from_millis(1500))
                .send()
                .await
        {
            return resp.status().is_success();
        }
        return false;
    }
    if let Ok(parsed) = Url::parse(upstream_url)
        && let Some(host) = parsed.host_str()
        && let Some(port) = parsed.port_or_known_default()
    {
        return tokio::time::timeout(Duration::from_millis(500), TcpStream::connect((host, port)))
            .await
            .is_ok_and(|res| res.is_ok());
    }
    false
}

/// Gracefully stops a Compose stack via `docker compose stop` using an explicit command timeout.
pub(super) async fn stop_compose_stack_with_timeout(
    spec: &ComposeCommandSpec,
    stop_grace_sec: u64,
    timeout: Duration,
    logs: &ServiceLogStore,
    scope: &str,
    name: &str,
) {
    if let Err(err) = validate_compose_spec(spec, false) {
        tracing::warn!(
            "skipping invalid Compose stop spec `{}`: {err}",
            spec.project
        );
        return;
    }
    let args = build_compose_stop_args(spec, stop_grace_sec);
    let work_dir = resolve_compose_work_dir(spec);
    let mut cmd = build_docker_cli_command(&args, work_dir.as_deref(), &spec.env);
    match tokio::time::timeout(timeout, cmd.output()).await {
        Ok(Ok(output)) => {
            record_cli_output_to_logs(logs, scope, name, &output.stdout, &output.stderr);
            if !output.status.success() {
                let stderr = String::from_utf8_lossy(&output.stderr);
                tracing::warn!(
                    "stopping Compose stack `{}` returned non-zero exit code: {}",
                    spec.project,
                    redact_error_text(stderr.trim())
                );
            }
        }
        Ok(Err(err)) => {
            tracing::warn!(
                "failed to run docker compose stop `{}`: {err}",
                spec.project
            );
        }
        Err(_) => {
            tracing::warn!("stopping Compose stack `{}` timed out", spec.project);
        }
    }
}

impl ManagedRuntimeManager {
    /// Stops a Compose stack during startup rollback using app-exit budget when shutting down.
    async fn stop_compose_rollback(
        &self,
        spec: &ComposeCommandSpec,
        grace_sec: u64,
        scope: &str,
        name: &str,
    ) {
        let budget = if self.shutdown_ct.is_cancelled() {
            StopBudget::AppExit
        } else {
            StopBudget::Normal
        };
        let eff = budget.effective_grace_sec(grace_sec);
        let timeout = budget.compose_stop_timeout(eff);
        stop_compose_stack_with_timeout(spec, eff, timeout, &self.logs, scope, name).await;
    }

    /// Starts or idempotently adopts a Docker Compose stack and attaches Engine API monitoring and log collection.
    pub(super) async fn start_compose_stack_locked(
        self: &Arc<Self>,
        ctx: LaunchContext<'_>,
    ) -> Result<(), String> {
        let LaunchContext {
            scope,
            name,
            def,
            managed,
            plan,
            project_id,
            project_root,
            generation,
            runtime_fp,
            restart_count,
            start_cancel,
        } = ctx;

        if start_cancel.is_cancelled() {
            return Err("cancelled while waiting for managed service readiness".into());
        }

        let spec = ComposeCommandSpec {
            files: plan.compose_files.clone(),
            project: plan.compose_project.clone().unwrap_or_else(|| {
                normalize_compose_project_name(&default_docker_container_name(scope, name))
            }),
            explicit_project: plan.compose_explicit_project.clone(),
            env_file: plan.compose_env_file.clone(),
            services: plan.compose_services.clone(),
            env: plan.env.clone(),
        };
        if let Err(err) = validate_compose_spec(&spec, true) {
            self.mark_failed(scope, name, &err);
            return Err(err);
        }

        let client = self.docker_client.clone();
        if let Err(err) = client.ping().await {
            self.mark_failed(scope, name, &err);
            return Err(err);
        }

        let existing = client
            .list_compose_containers(&spec.project)
            .await
            .map(|list| filter_compose_containers(list, &spec.services))
            .unwrap_or_default();
        let existing_running_count = existing.iter().filter(|c| c.running).count();

        let log_start_ts = Utc::now().timestamp();
        let start_timeout = Duration::from_secs(managed.start_timeout_sec.clamp(1, 600));
        let start_deadline = Instant::now() + start_timeout;
        let mut started_by_zevan = false;

        // Idempotently adopt the stack when containers are already running and the endpoint responds
        let already_ready = existing_running_count > 0
            && probe_endpoint_once(&plan.upstream_url, plan.ready_url.as_deref()).await;

        if !already_ready {
            if existing_running_count == 0
                && let Some(port) = plan.target_port
                && !check_local_port_available(port).await
            {
                let msg = format!(
                    "port {port} is occupied by an external process; cannot start Compose service `{name}`"
                );
                self.mark_failed(scope, name, &msg);
                return Err(msg);
            }
            let up_args = build_compose_up_args(&spec);
            let work_dir = resolve_compose_work_dir(&spec);
            let mut cmd = build_docker_cli_command(&up_args, work_dir.as_deref(), &spec.env);
            let child = cmd.spawn().map_err(|e| {
                let msg = redact_error_text(&format!(
                    "failed to execute docker compose up -d (verify Docker Compose is installed): {e}"
                ));
                self.mark_failed(scope, name, &msg);
                msg
            })?;
            let cancelled_or_output = tokio::select! {
                _ = start_cancel.cancelled() => None,
                res = tokio::time::timeout(start_timeout, child.wait_with_output()) => Some(res),
            };
            let Some(output_res) = cancelled_or_output else {
                if existing_running_count == 0 {
                    self.stop_compose_rollback(&spec, managed.stop_grace_sec, scope, name)
                        .await;
                }
                return Err("cancelled while waiting for managed service readiness".into());
            };
            match output_res {
                Ok(Ok(output)) => {
                    record_cli_output_to_logs(
                        &self.logs,
                        scope,
                        name,
                        &output.stdout,
                        &output.stderr,
                    );
                    if !output.status.success() {
                        let stderr = String::from_utf8_lossy(&output.stderr);
                        let detail = redact_error_text(stderr.trim());
                        let msg = if detail.is_empty() {
                            format!(
                                "docker compose up -d exited with error (status {:?})",
                                output.status.code()
                            )
                        } else {
                            format!("docker compose up -d failed: {detail}")
                        };
                        self.mark_failed(scope, name, &msg);
                        return Err(msg);
                    }
                }
                Ok(Err(err)) => {
                    let msg = redact_error_text(&format!(
                        "failed waiting for docker compose up -d: {err}"
                    ));
                    self.mark_failed(scope, name, &msg);
                    return Err(msg);
                }
                Err(_) => {
                    if existing_running_count == 0 {
                        self.stop_compose_rollback(&spec, managed.stop_grace_sec, scope, name)
                            .await;
                    }
                    let msg = format!(
                        "docker compose up -d timed out (>{}s)",
                        start_timeout.as_secs().max(1)
                    );
                    self.mark_failed(scope, name, &msg);
                    return Err(msg);
                }
            }
            started_by_zevan = true;
        }

        let current_containers = client
            .list_compose_containers(&spec.project)
            .await
            .map(|list| filter_compose_containers(list, &spec.services))
            .unwrap_or(existing);
        let initial_running_count = current_containers.iter().filter(|c| c.running).count();

        let exited_flag = Arc::new(AtomicBool::new(false));
        let ready_reached = Arc::new(AtomicBool::new(false));
        let monitor_ct = self.shutdown_ct.child_token();
        let key = (scope.to_string(), name.to_string());
        let now_ts = Utc::now().timestamp();

        {
            let mut map = self.records.lock();
            let rec = map.entry(key.clone()).or_default();
            rec.generation = generation;
            rec.runtime_fp = runtime_fp.clone();
            rec.runtime = plan.runtime;
            rec.transport = def.transport;
            rec.share = def.effective_share();
            rec.pid = None;
            rec.process_tree = None;
            rec.container_name = None;
            rec.docker_mode = Some(DockerManagedMode::Compose);
            rec.compose_project = Some(spec.project.clone());
            rec.compose_services = spec.services.clone();
            rec.compose_container_count = Some(initial_running_count);
            rec.started_at = Some(now_ts);
            rec.started_instant = None;
            rec.last_active_at = Some(now_ts);
            rec.last_active_instant = Some(Instant::now());
            rec.restart_count = restart_count;
            rec.exited_flag = exited_flag.clone();
            rec.stop_handle = Some(ManagedStopHandle::DockerCompose {
                spec: spec.clone(),
                stop_grace_sec: managed.stop_grace_sec,
                monitor_ct: monitor_ct.clone(),
                logs: self.logs.clone(),
                scope: scope.to_string(),
                name: name.to_string(),
            });
        }

        // Monitor stack containers and logs via Docker Engine API without spawning periodic CLI subprocesses
        let mgr = Arc::clone(self);
        let logs = self.logs.clone();
        let watch_client = client.clone();
        let watch_spec = spec.clone();
        let watch_monitor_ct = monitor_ct.clone();
        let watch_scope = scope.to_string();
        let watch_name = name.to_string();
        let watch_def = def.clone();
        let watch_managed = managed.clone();
        let watch_fp = runtime_fp;
        let watch_exited = exited_flag.clone();
        let watch_ready = ready_reached.clone();
        let target_port = plan.target_port;
        tokio::spawn(async move {
            let mut cursors: HashMap<String, DockerLogCursor> = HashMap::new();
            let watch_key = (watch_scope.clone(), watch_name.clone());
            loop {
                let poll_interval = if watch_ready.load(Ordering::Acquire) {
                    Duration::from_secs(2)
                } else {
                    Duration::from_millis(250)
                };
                tokio::select! {
                    _ = watch_monitor_ct.cancelled() => break,
                    _ = tokio::time::sleep(poll_interval) => {
                        let Ok(all_list) = watch_client.list_compose_containers(&watch_spec.project).await else {
                            continue;
                        };
                        if watch_monitor_ct.is_cancelled() {
                            break;
                        }
                        let filtered = filter_compose_containers(all_list, &watch_spec.services);
                        let running_count = filtered.iter().filter(|c| c.running).count();
                        {
                            let mut map = mgr.records.lock();
                            if let Some(rec) = map.get_mut(&watch_key)
                                && rec.generation == generation
                                && rec.state != LifecycleState::Sleeping
                            {
                                rec.compose_container_count = Some(running_count);
                            }
                        }

                        // Prune log cursors for removed containers to bound memory usage
                        cursors.retain(|cid, _| filtered.iter().any(|c| &c.id == cid));
                        let multi_container = filtered.len() > 1;
                        let log_targets = select_log_containers(&filtered, target_port);
                        for container in log_targets {
                            let cursor = cursors
                                .entry(container.id.clone())
                                .or_insert_with(|| DockerLogCursor::new(log_start_ts));
                            if let Ok(lines) = watch_client
                                .fetch_logs_since(&container.id, cursor.since_sec, 100)
                                .await
                            {
                                let prefix = multi_container.then(|| {
                                    container
                                        .service
                                        .as_deref()
                                        .unwrap_or(container.name.as_str())
                                        .to_string()
                                });
                                cursor.ingest_with_prefix(
                                    lines,
                                    &logs,
                                    &watch_scope,
                                    &watch_name,
                                    prefix.as_deref(),
                                );
                            }
                        }

                        if running_count == 0 {
                            watch_exited.store(true, Ordering::Release);
                            if watch_ready.load(Ordering::Acquire) {
                                let detail = if filtered.is_empty() {
                                    format!("all target containers under Compose project `{}` were removed", watch_spec.project)
                                } else {
                                    let summary: Vec<String> = filtered
                                        .iter()
                                        .take(3)
                                        .map(|c| {
                                            let label = c.service.as_deref().unwrap_or(&c.name);
                                            format!("{label}({})", c.state)
                                        })
                                        .collect();
                                    format!(
                                        "all containers in Compose project `{}` exited ({})",
                                        watch_spec.project,
                                        summary.join(", ")
                                    )
                                };
                                mgr.handle_unexpected_exit(UnexpectedExitContext {
                                    scope: watch_scope,
                                    name: watch_name,
                                    def: watch_def,
                                    managed: watch_managed,
                                    project_id,
                                    project_root,
                                    generation,
                                    expected_fp: watch_fp,
                                    detail,
                                })
                                .await;
                            }
                            break;
                        }
                    }
                }
            }
        });

        let ready_timeout = start_deadline
            .saturating_duration_since(Instant::now())
            .max(Duration::from_secs(1));
        if !already_ready
            && let Err(err_msg) = wait_for_service_ready(
                &plan.upstream_url,
                plan.ready_url.as_deref(),
                ready_timeout,
                &exited_flag,
                &start_cancel,
            )
            .await
        {
            if let Ok(all_list) = client.list_compose_containers(&spec.project).await {
                let filtered = filter_compose_containers(all_list, &spec.services);
                let multi = filtered.len() > 1;
                for c in select_log_containers(&filtered, plan.target_port) {
                    if let Ok(lines) = client
                        .fetch_logs_since(&c.id, log_start_ts.saturating_sub(1), 100)
                        .await
                    {
                        let mut tmp = DockerLogCursor::new(log_start_ts);
                        let prefix = multi.then(|| c.service.as_deref().unwrap_or(&c.name));
                        tmp.ingest_with_prefix(lines, &self.logs, scope, name, prefix);
                    }
                }
            }
            monitor_ct.cancel();
            let _ = self.take_generation_stop_handle(&key, generation);
            if started_by_zevan {
                self.stop_compose_rollback(&spec, managed.stop_grace_sec, scope, name)
                    .await;
            }
            if !start_cancel.is_cancelled() {
                self.mark_failed(scope, name, &err_msg);
            }
            return Err(err_msg);
        }

        if start_cancel.is_cancelled() {
            monitor_ct.cancel();
            let _ = self.take_generation_stop_handle(&key, generation);
            if started_by_zevan {
                self.stop_compose_rollback(&spec, managed.stop_grace_sec, scope, name)
                    .await;
            }
            return Err("cancelled while waiting for managed service readiness".into());
        }

        ready_reached.store(true, Ordering::Release);
        self.mark_running_if_current(&key, generation);
        self.emit_status(scope, name, LifecycleState::Running);
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn compose_args_builder_handles_multi_file_flags_and_never_emits_down_or_volumes() {
        let single = ComposeCommandSpec {
            files: vec!["D:/Services/demo/compose.yml".into()],
            project: "demo".into(),
            explicit_project: None,
            env_file: None,
            services: vec![],
            ..Default::default()
        };
        assert_eq!(
            build_compose_up_args(&single),
            vec!["compose", "-f", "D:/Services/demo/compose.yml", "up", "-d"]
        );
        let single_stop = build_compose_stop_args(&single, 15);
        assert_eq!(
            single_stop,
            vec![
                "compose",
                "-f",
                "D:/Services/demo/compose.yml",
                "stop",
                "-t",
                "15"
            ]
        );
        assert!(!single_stop.iter().any(|a| a == "down" || a == "-v"));

        let multi = ComposeCommandSpec {
            files: vec![
                "D:/Services/demo/compose.yml".into(),
                "D:/Services/demo/compose.override.yml".into(),
            ],
            project: "alpha-stack".into(),
            explicit_project: Some("alpha-stack".into()),
            env_file: Some("D:/Services/demo/.env.local".into()),
            services: vec!["api".into(), "worker".into()],
            ..Default::default()
        };
        assert_eq!(
            build_compose_up_args(&multi),
            vec![
                "compose",
                "-p",
                "alpha-stack",
                "--env-file",
                "D:/Services/demo/.env.local",
                "-f",
                "D:/Services/demo/compose.yml",
                "-f",
                "D:/Services/demo/compose.override.yml",
                "up",
                "-d",
                "api",
                "worker",
            ]
        );
        let multi_stop = build_compose_stop_args(&multi, 999);
        assert_eq!(
            multi_stop,
            vec![
                "compose",
                "-p",
                "alpha-stack",
                "--env-file",
                "D:/Services/demo/.env.local",
                "-f",
                "D:/Services/demo/compose.yml",
                "-f",
                "D:/Services/demo/compose.override.yml",
                "stop",
                "-t",
                "120",
                "api",
                "worker",
            ]
        );
        assert!(!multi_stop.iter().any(|a| a == "down" || a == "-v"));
    }

    #[test]
    fn compose_project_auto_resolution_and_injection_guards() {
        assert_eq!(
            extract_compose_top_level_name(
                "services:\n  api:\n    name: inner\nname: \"My_Demo-Stack\" # comment\n"
            ),
            Some("my_demo-stack".into())
        );
        assert_eq!(
            extract_compose_top_level_name("\u{feff}name: 'Alpha App 01'\nservices: {}\n"),
            Some("alphaapp01".into())
        );
        assert_eq!(
            extract_compose_top_level_name("services:\n  web:\n    name: nested-only\n"),
            None
        );

        let dir = tempfile::tempdir().unwrap();
        let stack_dir = dir.path().join("My Demo_Stack");
        std::fs::create_dir_all(&stack_dir).unwrap();
        let file_with_name = stack_dir.join("compose.yml");
        std::fs::write(
            &file_with_name,
            "name: Custom-Stack\nservices:\n  app: {}\n",
        )
        .unwrap();
        let file_without_name = stack_dir.join("bare.yml");
        std::fs::write(&file_without_name, "services:\n  app: {}\n").unwrap();

        let (proj_yaml, cli_yaml) = resolve_compose_project_name(
            None,
            &[file_with_name.to_string_lossy().into_owned()],
            "global",
            "svc",
        );
        assert_eq!((proj_yaml.as_str(), cli_yaml), ("custom-stack", None));

        let (proj_dir, cli_dir) = resolve_compose_project_name(
            None,
            &[file_without_name.to_string_lossy().into_owned()],
            "global",
            "svc",
        );
        assert_eq!((proj_dir.as_str(), cli_dir), ("mydemo_stack", None));

        let (proj_explicit, cli_explicit) = resolve_compose_project_name(
            Some("Alpha.Prod"),
            &[file_with_name.to_string_lossy().into_owned()],
            "global",
            "svc",
        );
        assert_eq!(proj_explicit, "alphaprod");
        assert_eq!(cli_explicit.as_deref(), Some("Alpha.Prod"));

        for bad_ident in ["-evil", "--all", "a b", "api;rm", "svc\nline"] {
            let bad_proj = ComposeCommandSpec {
                files: vec![file_with_name.to_string_lossy().into_owned()],
                project: "x".into(),
                explicit_project: Some(bad_ident.into()),
                env_file: None,
                services: vec![],
                ..Default::default()
            };
            assert!(
                validate_compose_spec(&bad_proj, true).is_err(),
                "must reject invalid project `{bad_ident}`"
            );
            let bad_svc = ComposeCommandSpec {
                files: vec![file_with_name.to_string_lossy().into_owned()],
                project: "x".into(),
                explicit_project: None,
                env_file: None,
                services: vec![bad_ident.into()],
                ..Default::default()
            };
            assert!(
                validate_compose_spec(&bad_svc, true).is_err(),
                "must reject invalid service `{bad_ident}`"
            );
        }

        let bad_file_flag = ComposeCommandSpec {
            files: vec!["--privileged".into()],
            project: "x".into(),
            explicit_project: None,
            env_file: None,
            services: vec![],
            ..Default::default()
        };
        assert!(validate_compose_spec(&bad_file_flag, false).is_err());

        let missing_file = ComposeCommandSpec {
            files: vec![stack_dir.join("missing.yml").to_string_lossy().into_owned()],
            project: "x".into(),
            explicit_project: None,
            env_file: None,
            services: vec![],
            ..Default::default()
        };
        assert!(validate_compose_spec(&missing_file, true).is_err());
    }

    #[test]
    fn compose_container_filtering_and_log_target_priority() {
        let items = vec![
            DockerContainerSummary {
                id: "c-db".into(),
                name: "demo-db-1".into(),
                running: true,
                state: "running".into(),
                status: "Up".into(),
                published_ports: vec![5432],
                service: Some("db".into()),
            },
            DockerContainerSummary {
                id: "c-api".into(),
                name: "demo-api-1".into(),
                running: true,
                state: "running".into(),
                status: "Up".into(),
                published_ports: vec![18080],
                service: Some("api".into()),
            },
            DockerContainerSummary {
                id: "c-worker".into(),
                name: "demo-worker-1".into(),
                running: false,
                state: "exited".into(),
                status: "Exited (1)".into(),
                published_ports: vec![],
                service: Some("worker".into()),
            },
        ];
        let picked = select_log_containers(&items, Some(18080));
        let picked_ids: Vec<&str> = picked.iter().map(|c| c.id.as_str()).collect();
        assert_eq!(picked_ids, vec!["c-api", "c-worker"]);

        let filtered = filter_compose_containers(items, &["api".into(), "db".into()]);
        assert_eq!(filtered.len(), 2);
        assert!(
            filtered
                .iter()
                .all(|c| c.service.as_deref() != Some("worker"))
        );
    }

    #[test]
    fn compose_cli_command_propagates_managed_env_vars() {
        let mut env = BTreeMap::new();
        env.insert("DEMO_PORT".into(), "18090".into());
        env.insert("DEMO_MODE".into(), "local".into());
        let spec = ComposeCommandSpec {
            files: vec!["D:/Services/demo/compose.yml".into()],
            project: "demo".into(),
            env,
            ..Default::default()
        };
        let args = build_compose_up_args(&spec);
        let cmd = build_docker_cli_command(&args, None, &spec.env);
        let propagated: BTreeMap<String, String> = cmd
            .as_std()
            .get_envs()
            .filter_map(|(k, v)| Some((k.to_str()?.to_string(), v?.to_str()?.to_string())))
            .collect();
        assert_eq!(
            propagated.get("DEMO_PORT").map(String::as_str),
            Some("18090")
        );
        assert_eq!(
            propagated.get("DEMO_MODE").map(String::as_str),
            Some("local")
        );
    }
}
