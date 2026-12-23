//! Local managed subprocess spawning, safe command construction, log piping, and readiness probing.

#[cfg(windows)]
use std::path::PathBuf;
use std::{
    path::Path,
    pin::Pin,
    process::Stdio,
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    time::{Duration, Instant},
};

use chrono::Utc;
#[cfg(windows)]
use process_wrap::tokio::JobObject;
use process_wrap::tokio::{ChildWrapper, CommandWrap, KillOnDrop};
use tokio::{
    io::{AsyncRead, BufReader},
    net::TcpStream,
    sync::oneshot,
};
use tokio_util::sync::CancellationToken;
use url::Url;

use super::{
    LOG_TRUNCATED_SUFFIX, LaunchContext, LifecycleState, LogStreamKind, MAX_LOG_LINE_BYTES,
    ManagedRuntimeManager, ManagedStopHandle, ServiceLogStore, StopBudget, UnexpectedExitContext,
    check_local_port_available, compose_runtime::stop_compose_stack_with_timeout,
    read_bounded_line,
};
#[cfg(windows)]
use crate::process_memory::JobMemoryObserver;
#[cfg(not(windows))]
use crate::process_memory::ProcessTreeHandle;
use crate::redact::redact_error_text;

impl ManagedRuntimeManager {
    /// Spawns a local managed subprocess (Windows JobObject / Unix process group) and waits for readiness.
    pub(super) async fn start_local_process_locked(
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

        // Precheck local loopback port availability before spawning; never kill external processes
        if let Some(port) = plan.target_port
            && !check_local_port_available(port).await
        {
            let msg = format!(
                "port {port} is occupied by an external process; cannot start managed service `{name}` (external processes are never killed)"
            );
            self.mark_failed(scope, name, &msg);
            return Err(msg);
        }

        let resolved_bin = plan.resolved_executable.clone().ok_or_else(|| {
            let msg = format!(
                "managed executable `{}` not found",
                plan.executable.as_deref().unwrap_or("")
            );
            self.mark_failed(scope, name, &msg);
            msg
        })?;

        let mut cmd =
            build_platform_tokio_command(&resolved_bin, &plan.args).inspect_err(|msg| {
                self.mark_failed(scope, name, msg);
            })?;
        if plan.cwd.is_dir() {
            cmd.current_dir(&plan.cwd);
        }
        for (k, v) in &plan.env {
            cmd.env(k, v);
        }
        cmd.stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());

        let mut wrap = CommandWrap::from(cmd);
        #[cfg(windows)]
        let job_slot = {
            use process_wrap::tokio::CreationFlags;
            use windows::Win32::System::Threading::CREATE_NO_WINDOW;
            wrap.wrap(CreationFlags(CREATE_NO_WINDOW));
            let (observer, slot) = JobMemoryObserver::new_pair();
            wrap.wrap(observer);
            wrap.wrap(JobObject);
            slot
        };
        #[cfg(unix)]
        {
            use process_wrap::tokio::ProcessGroup;
            wrap.wrap(ProcessGroup::leader());
        }
        wrap.wrap(KillOnDrop);

        let mut child: Box<dyn ChildWrapper> = wrap.spawn().map_err(|e| {
            let msg = redact_error_text(&format!("failed to start managed process `{name}`: {e}"));
            self.mark_failed(scope, name, &msg);
            msg
        })?;

        let pid = child.id();
        #[cfg(windows)]
        let process_tree = job_slot.lock().clone();
        #[cfg(not(windows))]
        let process_tree: Option<Arc<ProcessTreeHandle>> = None;
        if let Some(stdout) = child.stdout().take() {
            spawn_ring_log_reader(
                stdout,
                self.logs.clone(),
                scope.to_string(),
                name.to_string(),
                LogStreamKind::Stdout,
            );
        }
        if let Some(stderr) = child.stderr().take() {
            spawn_ring_log_reader(
                stderr,
                self.logs.clone(),
                scope.to_string(),
                name.to_string(),
                LogStreamKind::Stderr,
            );
        }

        let exited_flag = Arc::new(AtomicBool::new(false));
        let (stop_tx, stop_rx) = oneshot::channel::<(u64, oneshot::Sender<()>)>();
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
            rec.pid = pid;
            rec.process_tree = process_tree;
            rec.container_name = None;
            rec.docker_mode = None;
            rec.compose_project = None;
            rec.compose_services.clear();
            rec.compose_container_count = None;
            rec.started_at = Some(now_ts);
            rec.started_instant = None;
            rec.last_active_at = Some(now_ts);
            rec.last_active_instant = Some(Instant::now());
            rec.restart_count = restart_count;
            rec.exited_flag = exited_flag.clone();
            rec.stop_handle = Some(ManagedStopHandle::LocalProcess {
                stop_tx,
                stop_grace_sec: managed.stop_grace_sec,
            });
        }

        // Spawn exit watcher and auto-restart task
        let mgr = Arc::clone(self);
        let watch_scope = scope.to_string();
        let watch_name = name.to_string();
        let watch_def = def.clone();
        let watch_managed = managed.clone();
        let watch_fp = runtime_fp;
        let watch_exited = exited_flag.clone();
        tokio::spawn(async move {
            let manual_stopped = run_local_process_watcher(child, stop_rx).await;
            watch_exited.store(true, Ordering::Release);
            if !manual_stopped {
                mgr.handle_unexpected_exit(UnexpectedExitContext {
                    scope: watch_scope,
                    name: watch_name,
                    def: watch_def,
                    managed: watch_managed,
                    project_id,
                    project_root,
                    generation,
                    expected_fp: watch_fp,
                    detail: "managed child process exited unexpectedly".to_string(),
                })
                .await;
            }
        });

        // Wait for readiness probe, interruptible by per-service start_cancel or global shutdown_ct
        let start_timeout = Duration::from_secs(managed.start_timeout_sec.clamp(1, 600));
        if let Err(err_msg) = wait_for_service_ready(
            &plan.upstream_url,
            plan.ready_url.as_deref(),
            start_timeout,
            &exited_flag,
            &start_cancel,
        )
        .await
        {
            if let Some(handle) = self.take_generation_stop_handle(&key, generation) {
                let budget = if self.shutdown_ct.is_cancelled() {
                    StopBudget::AppExit
                } else {
                    StopBudget::Normal
                };
                execute_stop_handle_with_budget(handle, budget).await;
            }
            if !start_cancel.is_cancelled() {
                self.mark_failed(scope, name, &err_msg);
            }
            return Err(err_msg);
        }

        if start_cancel.is_cancelled() {
            if let Some(handle) = self.take_generation_stop_handle(&key, generation) {
                let budget = if self.shutdown_ct.is_cancelled() {
                    StopBudget::AppExit
                } else {
                    StopBudget::Normal
                };
                execute_stop_handle_with_budget(handle, budget).await;
            }
            return Err("cancelled while waiting for managed service readiness".into());
        }

        self.mark_running_if_current(&key, generation);
        self.emit_status(scope, name, LifecycleState::Running);
        Ok(())
    }
}

/// Resolves Windows `npx.cmd`/`npm.cmd` shims to direct `node.exe <cli.js>` invocation when possible.
#[cfg(windows)]
fn resolve_node_cmd_shim(resolved_bin: &Path) -> Option<(PathBuf, PathBuf)> {
    let stem = resolved_bin
        .file_stem()
        .and_then(|s| s.to_str())
        .map(str::to_ascii_lowercase)?;
    let cli_rel = match stem.as_str() {
        "npx" => Path::new("node_modules/npm/bin/npx-cli.js"),
        "npm" => Path::new("node_modules/npm/bin/npm-cli.js"),
        _ => return None,
    };
    let parent = resolved_bin.parent()?;
    let cli_js = parent.join(cli_rel);
    if !cli_js.is_file() {
        return None;
    }
    let sibling_node = parent.join("node.exe");
    let node_exe = if sibling_node.is_file() {
        sibling_node
    } else {
        which::which("node").ok()?
    };
    Some((node_exe, cli_js))
}

/// Validates that Windows batch command tokens contain no shell injection metacharacters.
#[cfg(any(windows, test))]
pub(crate) fn validate_windows_batch_token(token: &str, label: &str) -> Result<(), String> {
    const FORBIDDEN: &[char] = &['\r', '\n', '\0', '&', '|', '<', '>', '^', '%', '!'];
    if let Some(bad) = token.chars().find(|ch| FORBIDDEN.contains(ch)) {
        return Err(format!(
            "security policy: Windows batch {label} contains illegal metacharacter `{bad}`; execution rejected"
        ));
    }
    Ok(())
}

/// Builds a cross-platform command avoiding `cmd.exe /c` quote stripping and metacharacter injection on Windows `.cmd`/`.bat`.
pub(crate) fn build_platform_tokio_command(
    resolved_bin: &Path,
    args: &[String],
) -> Result<tokio::process::Command, String> {
    let ext_lower = resolved_bin
        .extension()
        .and_then(|s| s.to_str())
        .map(str::to_ascii_lowercase)
        .unwrap_or_default();

    #[cfg(windows)]
    if ext_lower == "cmd" || ext_lower == "bat" {
        if let Some((node_exe, cli_js)) = resolve_node_cmd_shim(resolved_bin) {
            let mut c = tokio::process::Command::new(node_exe);
            c.arg(cli_js);
            c.args(args);
            return Ok(c);
        }
        validate_windows_batch_token(&resolved_bin.to_string_lossy(), "command path")?;
        for arg in args {
            validate_windows_batch_token(arg, "argument")?;
        }
        let mut c = tokio::process::Command::new(resolved_bin);
        c.args(args);
        return Ok(c);
    }

    #[cfg(not(windows))]
    let _ = ext_lower;

    let mut c = tokio::process::Command::new(resolved_bin);
    c.args(args);
    Ok(c)
}

/// Spawns an async bounded reader that pipes subprocess output into the redacted ring log buffer.
fn spawn_ring_log_reader<R>(
    reader_src: R,
    logs: Arc<ServiceLogStore>,
    scope: String,
    name: String,
    stream: LogStreamKind,
) where
    R: AsyncRead + Unpin + Send + 'static,
{
    tokio::spawn(async move {
        let mut reader = BufReader::new(reader_src);
        let mut raw_line = Vec::new();
        loop {
            match read_bounded_line(&mut reader, &mut raw_line, MAX_LOG_LINE_BYTES).await {
                Ok(None) | Err(_) => break,
                Ok(Some(truncated)) => {
                    let mut line = String::from_utf8_lossy(&raw_line).into_owned();
                    if truncated {
                        line.push_str(LOG_TRUNCATED_SUFFIX);
                    }
                    logs.push(&scope, &name, stream, &line);
                }
            }
        }
    });
}

/// Watches a local managed subprocess for exit and handles graceful stop or tree kill.
async fn run_local_process_watcher(
    mut child: Box<dyn ChildWrapper>,
    mut stop_rx: oneshot::Receiver<(u64, oneshot::Sender<()>)>,
) -> bool {
    tokio::select! {
        stop_cmd = &mut stop_rx => {
            let (grace_sec, reply_tx) = match stop_cmd {
                Ok(pair) => pair,
                Err(_) => (1, oneshot::channel().0),
            };
            graceful_stop_child_tree(&mut child, Duration::from_secs(grace_sec.clamp(1, 120))).await;
            let _ = reply_tx.send(());
            true
        }
        _ = child.wait() => {
            false
        }
    }
}

/// Gracefully stops a subprocess and kills its entire process tree after the grace timeout.
async fn graceful_stop_child_tree(child: &mut Box<dyn ChildWrapper>, grace: Duration) {
    if child.try_wait().ok().flatten().is_some() {
        return;
    }
    // Close stdin to signal graceful shutdown
    let _ = child.stdin().take();
    #[cfg(unix)]
    {
        const SIGTERM: i32 = 15;
        let _ = child.signal(SIGTERM);
        if tokio::time::timeout(grace, child.wait()).await.is_ok() {
            return;
        }
    }
    #[cfg(windows)]
    {
        // Wait briefly for EOF exit on Windows, then terminate the process tree via JobObject
        let brief_wait = grace.min(Duration::from_millis(300));
        if tokio::time::timeout(brief_wait, child.wait()).await.is_ok() {
            return;
        }
    }
    let _ = Pin::from(child.kill()).await;
}

/// Executes the stop action for a managed stop handle using normal grace budgets.
pub(super) async fn execute_stop_handle(handle: ManagedStopHandle) {
    execute_stop_handle_with_budget(handle, StopBudget::Normal).await;
}

/// Executes the stop action for a managed stop handle under the specified timeout budget.
pub(super) async fn execute_stop_handle_with_budget(handle: ManagedStopHandle, budget: StopBudget) {
    match handle {
        ManagedStopHandle::LocalProcess {
            stop_tx,
            stop_grace_sec,
        } => {
            let grace_sec = budget.effective_grace_sec(stop_grace_sec);
            let (done_tx, done_rx) = oneshot::channel();
            if stop_tx.send((grace_sec, done_tx)).is_ok() {
                let wait_limit = budget.local_wait_timeout(grace_sec);
                let _ = tokio::time::timeout(wait_limit, done_rx).await;
            }
        }
        ManagedStopHandle::DockerContainer {
            client,
            container_name,
            stop_grace_sec,
            monitor_ct,
        } => {
            monitor_ct.cancel();
            let grace_sec = budget.effective_grace_sec(stop_grace_sec);
            let stop_res = match budget {
                StopBudget::Normal => client.stop_container(&container_name, grace_sec).await,
                StopBudget::AppExit => {
                    let wait_limit = budget.container_stop_timeout(grace_sec);
                    match tokio::time::timeout(
                        wait_limit,
                        client.stop_container(&container_name, grace_sec),
                    )
                    .await
                    {
                        Ok(res) => res,
                        Err(_) => Err(format!(
                            "app-exit stop timeout exceeded (>{}s)",
                            wait_limit.as_secs().max(1)
                        )),
                    }
                }
            };
            if let Err(err) = stop_res {
                tracing::warn!(
                    "failed or timed out stopping Docker container `{container_name}`: {err}"
                );
            }
        }
        ManagedStopHandle::DockerCompose {
            spec,
            stop_grace_sec,
            monitor_ct,
            logs,
            scope,
            name,
        } => {
            monitor_ct.cancel();
            let grace_sec = budget.effective_grace_sec(stop_grace_sec);
            let wait_limit = budget.compose_stop_timeout(grace_sec);
            stop_compose_stack_with_timeout(&spec, grace_sec, wait_limit, &logs, &scope, &name)
                .await;
        }
    }
}

/// Polls the target endpoint until the managed service becomes ready.
pub(super) async fn wait_for_service_ready(
    upstream_url: &str,
    ready_url: Option<&str>,
    timeout: Duration,
    exited_flag: &AtomicBool,
    shutdown_ct: &CancellationToken,
) -> Result<(), String> {
    let deadline = Instant::now() + timeout;
    let http_client = crate::sse_client::shared_http_client()?;

    let probe_target = ready_url
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from);
    let tcp_target = Url::parse(upstream_url).ok().and_then(|u| {
        let host = u.host_str()?.to_string();
        let port = u.port_or_known_default()?;
        Some((host, port))
    });

    while Instant::now() < deadline {
        if shutdown_ct.is_cancelled() {
            return Err(
                "gateway is shutting down; cancelled waiting for managed service readiness".into(),
            );
        }
        if exited_flag.load(Ordering::Acquire) {
            return Err("managed service exited before becoming ready; check service logs".into());
        }

        if let Some(ref health_url) = probe_target {
            if let Ok(resp) = http_client
                .get(health_url)
                .timeout(Duration::from_secs(2))
                .send()
                .await
                && resp.status().is_success()
            {
                return Ok(());
            }
        } else if let Some((ref host, port)) = tcp_target {
            if tokio::time::timeout(
                Duration::from_millis(300),
                TcpStream::connect((host.as_str(), port)),
            )
            .await
            .is_ok_and(|r| r.is_ok())
            {
                return Ok(());
            }
        } else {
            return Ok(());
        }

        tokio::select! {
            _ = shutdown_ct.cancelled() => return Err("gateway is shutting down; cancelled waiting for managed service readiness".into()),
            _ = tokio::time::sleep(Duration::from_millis(120)) => {}
        }
    }

    Err(format!(
        "managed service readiness probe timed out (>{}s)",
        timeout.as_secs().max(1)
    ))
}

#[cfg(test)]
mod tests {
    use tokio::net::TcpListener;

    use super::*;
    use crate::config::{
        DataPaths, ManagedRuntimeKind, ManagedUpstreamConfig, TransportKind, UpstreamDef,
    };

    #[tokio::test]
    async fn port_conflict_precheck_fails_without_killing_external_listener() {
        let dir = tempfile::tempdir().unwrap();
        let paths = DataPaths::from_root(dir.path().to_path_buf());
        paths.ensure_dirs().unwrap();
        let logs = Arc::new(ServiceLogStore::new(100));
        let ct = CancellationToken::new();
        let mgr = Arc::new(ManagedRuntimeManager::new(paths, logs, ct));

        let occupied = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = occupied.local_addr().unwrap().port();
        assert!(!check_local_port_available(port).await);

        let def = UpstreamDef {
            transport: TransportKind::Http,
            url: Some(format!("http://127.0.0.1:{port}/mcp")),
            managed: Some(ManagedUpstreamConfig {
                enabled: true,
                runtime: ManagedRuntimeKind::Binary,
                command: Some("node".into()),
                args: vec!["-e".into(), "setInterval(()=>{}, 1000)".into()],
                ..Default::default()
            }),
            ..Default::default()
        };

        let err = mgr
            .ensure_running("global", "busy-svc", &def, None, None, || {})
            .await
            .unwrap_err();
        assert!(err.contains(&port.to_string()));
        assert_eq!(
            mgr.current_state("global", "busy-svc"),
            Some(LifecycleState::Failed)
        );
        // External listening socket remains alive
        assert!(TcpStream::connect(("127.0.0.1", port)).await.is_ok());
        drop(occupied);
    }

    #[tokio::test]
    async fn windows_batch_token_guard_and_cmd_space_path_execution() {
        assert!(
            validate_windows_batch_token(r"C:\Program Files\Demo\run.cmd", "command path").is_ok()
        );
        for bad in [
            "a&echo pwn",
            "a|whoami",
            "a>out.txt",
            "a<in.txt",
            "a^b",
            "%COMSPEC%",
            "!PATH!",
            "line1\nline2",
            "line1\rline2",
        ] {
            assert!(
                validate_windows_batch_token(bad, "argument").is_err(),
                "expected rejection for token: {bad}"
            );
        }

        #[cfg(windows)]
        {
            let dir = tempfile::tempdir().unwrap();
            let spaced_dir = dir.path().join("space dir with path");
            let data_dir = dir.path().join("service data dir");
            std::fs::create_dir_all(&spaced_dir).unwrap();
            std::fs::create_dir_all(&data_dir).unwrap();
            let marker = data_dir.join("out.txt");
            let cmd_path = spaced_dir.join("echo args.cmd");
            std::fs::write(&cmd_path, "@echo off\r\necho %~1>\"%~2\"\r\n").unwrap();

            // Executable paths and data directory arguments containing spaces execute cleanly
            let args = vec![
                data_dir.to_string_lossy().into_owned(),
                marker.to_string_lossy().into_owned(),
            ];
            let mut cmd = build_platform_tokio_command(&cmd_path, &args).unwrap();
            let status = cmd.status().await.unwrap();
            assert!(status.success());
            let written = std::fs::read_to_string(&marker).unwrap();
            assert_eq!(written.trim(), data_dir.to_string_lossy().as_ref());

            // Arguments containing shell metacharacters are rejected prior to spawn
            let injected = vec!["ok & echo pwned".to_string()];
            assert!(build_platform_tokio_command(&cmd_path, &injected).is_err());
            let env_expand = vec!["%COMSPEC%".to_string()];
            assert!(build_platform_tokio_command(&cmd_path, &env_expand).is_err());

            // Verify npx.cmd unpacks to direct node.exe + npx-cli.js invocation
            let shim_root = dir.path().join("node shim dir");
            let cli_dir = shim_root.join("node_modules/npm/bin");
            std::fs::create_dir_all(&cli_dir).unwrap();
            let fake_npx = shim_root.join("npx.cmd");
            let fake_node = shim_root.join("node.exe");
            let fake_cli = cli_dir.join("npx-cli.js");
            std::fs::write(&fake_npx, "@echo off\r\n").unwrap();
            std::fs::write(&fake_node, "").unwrap();
            std::fs::write(&fake_cli, "").unwrap();
            let resolved = resolve_node_cmd_shim(&fake_npx).unwrap();
            assert_eq!(resolved.0, fake_node);
            assert_eq!(resolved.1, fake_cli);
        }
    }

    mod proptest_windows_cmd {
        #[cfg(windows)]
        use std::path::Path;

        use proptest::prelude::*;

        #[cfg(windows)]
        use super::build_platform_tokio_command;
        use super::validate_windows_batch_token;

        const FORBIDDEN_METACHARS: &[char] = &['\r', '\n', '\0', '&', '|', '<', '>', '^', '%', '!'];
        const MIXED_ALPHABET: &[char] = &[
            'a', 'Z', '0', '9', ' ', '-', '_', '.', '/', '\\', ':', '=', '"', '\'', '&', '|', '<',
            '>', '^', '%', '!', '\r', '\n', '\0',
        ];
        const SAFE_ALPHABET: &[char] = &[
            'a', 'z', 'A', 'Z', '0', '9', ' ', '-', '_', '.', '/', '\\', ':', '=', '\'', '"', '@',
        ];

        fn mixed_token_strategy() -> impl Strategy<Value = String> {
            prop::collection::vec(prop::sample::select(MIXED_ALPHABET), 0..=48)
                .prop_map(|chars| chars.into_iter().collect())
        }

        fn safe_token_strategy() -> impl Strategy<Value = String> {
            prop::collection::vec(prop::sample::select(SAFE_ALPHABET), 0..=48)
                .prop_map(|chars| chars.into_iter().collect())
        }

        fn injected_token_strategy() -> impl Strategy<Value = String> {
            (
                safe_token_strategy(),
                prop::sample::select(FORBIDDEN_METACHARS),
                safe_token_strategy(),
                any::<bool>(),
            )
                .prop_map(|(prefix, bad, suffix, wrap_quotes)| {
                    if wrap_quotes {
                        format!("\"{prefix}{bad}{suffix}\"")
                    } else {
                        format!("{prefix}{bad}{suffix}")
                    }
                })
        }

        proptest! {
            #![proptest_config(ProptestConfig {
                cases: 128,
                failure_persistence: None,
                ..ProptestConfig::default()
            })]

            #[test]
            fn windows_batch_token_blocks_all_metachars_and_newlines(
                token in mixed_token_strategy(),
            ) {
                let has_forbidden = token.chars().any(|ch| FORBIDDEN_METACHARS.contains(&ch));
                let res = validate_windows_batch_token(&token, "argument");
                if has_forbidden {
                    prop_assert!(res.is_err(), "must reject forbidden token: {:?}", token);
                    #[cfg(windows)]
                    {
                        prop_assert!(
                            build_platform_tokio_command(
                                Path::new(r"C:\tools\demo.cmd"),
                                std::slice::from_ref(&token),
                            )
                            .is_err()
                        );
                        prop_assert!(
                            build_platform_tokio_command(
                                Path::new(r"C:\tools\demo.bat"),
                                std::slice::from_ref(&token),
                            )
                            .is_err()
                        );
                    }
                } else {
                    prop_assert!(res.is_ok(), "unexpected rejection for safe token: {:?}", token);
                }
            }

            #[test]
            fn windows_cmd_injection_payloads_including_quoted_are_rejected(
                bad_arg in injected_token_strategy(),
                safe_args in prop::collection::vec(safe_token_strategy(), 1..=5),
            ) {
                prop_assert!(validate_windows_batch_token(&bad_arg, "argument").is_err());

                #[cfg(windows)]
                {
                    let mut mixed = safe_args.clone();
                    mixed.push(bad_arg);
                    prop_assert!(
                        build_platform_tokio_command(Path::new(r"C:\tools\run.cmd"), &mixed).is_err()
                    );

                    let cmd = build_platform_tokio_command(
                        Path::new(r"C:\tools\run.cmd"),
                        &safe_args,
                    )
                    .expect("safe args must be accepted");
                    let std_cmd = cmd.as_std();
                    let passed: Vec<String> = std_cmd
                        .get_args()
                        .map(|a| a.to_string_lossy().into_owned())
                        .collect();
                    prop_assert_eq!(passed, safe_args);
                    prop_assert!(
                        std_cmd
                            .get_args()
                            .all(|a| !a.to_string_lossy().chars().any(|c| FORBIDDEN_METACHARS.contains(&c)))
                    );
                }
                #[cfg(not(windows))]
                {
                    let _ = safe_args;
                }
            }
        }
    }
}
