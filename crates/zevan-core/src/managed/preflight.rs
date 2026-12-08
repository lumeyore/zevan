//! Managed runtime command assembly, local port availability checks, and read-only preflight diagnostics.

use std::{
    collections::BTreeMap,
    net::{Ipv4Addr, SocketAddrV4},
    path::{Path, PathBuf},
    time::Duration,
};

use serde::Serialize;
use tokio::net::{TcpListener, TcpStream};
use url::Url;

use super::compose_runtime::{
    ComposeCommandSpec, build_compose_stop_args, build_compose_up_args,
    check_docker_compose_available, filter_compose_containers, resolve_compose_project_name,
    validate_compose_spec,
};
use crate::{
    config::{
        DataPaths, DockerManagedMode, ExpandContext, ManagedRuntimeKind, UpstreamDef,
        expand_template, expand_template_for_preview,
    },
    docker::{DockerClient, parse_docker_port_spec},
    redact::{redact_args_with, redact_secret_map},
};

/// Command assembly preview and environment preflight result.
#[derive(Debug, Clone, Default, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub(crate) struct ManagedPreflightResult {
    pub available: bool,
    pub runtime: ManagedRuntimeKind,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub executable: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub resolved_executable: Option<String>,
    pub resolved_args: Vec<String>,
    pub command_preview: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional = nullable))]
    pub stop_command_preview: Option<String>,
    pub service_data_dir: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub target_port: Option<u16>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub port_available: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub docker_connected: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub container_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub container_exists: Option<bool>,
    pub warnings: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

/// Assembled execution plan for a managed process or container.
#[derive(Debug, Clone)]
pub(crate) struct AssembledManagedPlan {
    pub runtime: ManagedRuntimeKind,
    pub executable: Option<String>,
    pub resolved_executable: Option<PathBuf>,
    pub args: Vec<String>,
    pub cwd: PathBuf,
    pub env: BTreeMap<String, String>,
    pub service_data_dir: PathBuf,
    pub command_preview: String,
    pub stop_command_preview: Option<String>,
    pub target_port: Option<u16>,
    pub ready_url: Option<String>,
    pub upstream_url: String,
    pub docker_mode: Option<DockerManagedMode>,
    pub container_name: Option<String>,
    pub docker_image: Option<String>,
    pub docker_ports: Vec<String>,
    pub docker_volumes: Vec<String>,
    pub docker_network_mode: Option<String>,
    pub docker_cmd: Vec<String>,
    pub compose_files: Vec<String>,
    pub compose_project: Option<String>,
    pub compose_explicit_project: Option<String>,
    pub compose_env_file: Option<String>,
    pub compose_services: Vec<String>,
    pub warnings: Vec<String>,
}

/// Prepends fixed prefix arguments ahead of an existing argument vector.
fn prepend_args<const N: usize>(prefix: [String; N], rest: Vec<String>) -> Vec<String> {
    let mut out = Vec::with_capacity(N + rest.len());
    out.extend(prefix);
    out.extend(rest);
    out
}

/// Generates the default deterministic Docker container name for a service.
pub(crate) fn default_docker_container_name(scope: &str, name: &str) -> String {
    let sanitize = |s: &str| -> String {
        s.chars()
            .map(|c| {
                if c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.') {
                    c.to_ascii_lowercase()
                } else {
                    '-'
                }
            })
            .collect()
    };
    format!("zevan-{}-{}", sanitize(scope), sanitize(name))
}

/// Formats a shell-safe command line preview string.
fn format_shell_preview(program: &str, args: &[String]) -> String {
    let quote = |token: &str| -> String {
        if token.is_empty()
            || token
                .chars()
                .any(|c| c.is_whitespace() || matches!(c, '"' | '\''))
        {
            format!("\"{}\"", token.replace('"', "\\\""))
        } else {
            token.to_string()
        }
    };
    let mut parts = Vec::with_capacity(args.len() + 1);
    parts.push(quote(program));
    for arg in args {
        parts.push(quote(arg));
    }
    parts.join(" ")
}

/// Returns whether the command invokes an explicit Python runner.
fn is_explicit_python_runner(cmd: &str) -> bool {
    let lower = Path::new(cmd)
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or(cmd)
        .to_ascii_lowercase();
    matches!(
        lower.as_str(),
        "uv" | "uvx" | "python" | "python3" | "py" | "pipx" | "poetry"
    )
}

/// Returns whether the command invokes an explicit Node.js runner.
fn is_explicit_node_runner(cmd: &str) -> bool {
    let lower = Path::new(cmd)
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or(cmd)
        .to_ascii_lowercase();
    matches!(
        lower.as_str(),
        "node" | "npx" | "npm" | "pnpm" | "pnpx" | "bun" | "bunx" | "tsx" | "yarn"
    )
}

/// Returns whether the command points to a Python script path.
fn is_python_script_path(cmd: &str) -> bool {
    Path::new(cmd)
        .extension()
        .and_then(|s| s.to_str())
        .is_some_and(|ext| ext.eq_ignore_ascii_case("py"))
}

/// Returns whether the command points to a Node.js script path.
fn is_node_script_path(cmd: &str) -> bool {
    Path::new(cmd)
        .extension()
        .and_then(|s| s.to_str())
        .is_some_and(|ext| {
            ext.eq_ignore_ascii_case("js")
                || ext.eq_ignore_ascii_case("mjs")
                || ext.eq_ignore_ascii_case("cjs")
        })
}

/// Resolves an executable's absolute path via PATH or direct lookup.
fn resolve_executable_path(cmd: &str) -> Option<PathBuf> {
    let trimmed = cmd.trim();
    if trimmed.is_empty() {
        return None;
    }
    let direct = Path::new(trimmed);
    if direct.is_file() {
        return Some(direct.to_path_buf());
    }
    which::which(trimmed).ok()
}

/// Extracts the target loopback port from a readiness or upstream URL.
pub(crate) fn extract_local_target_port(url_str: &str, ready_url: Option<&str>) -> Option<u16> {
    for raw in [ready_url, Some(url_str)].into_iter().flatten() {
        if let Ok(parsed) = Url::parse(raw.trim())
            && let Some(host) = parsed.host_str()
            && matches!(
                host.to_ascii_lowercase().as_str(),
                "127.0.0.1" | "localhost" | "::1"
            )
            && let Some(port) = parsed.port_or_known_default()
        {
            return Some(port);
        }
    }
    None
}

/// Checks whether a local loopback port is free without disturbing external processes.
pub(crate) async fn check_local_port_available(port: u16) -> bool {
    let addr = SocketAddrV4::new(Ipv4Addr::LOCALHOST, port);
    if tokio::time::timeout(Duration::from_millis(120), TcpStream::connect(addr))
        .await
        .is_ok_and(|res| res.is_ok())
    {
        return false;
    }
    TcpListener::bind(addr).await.is_ok()
}

/// Assembles command, environment, and preview metadata for a managed runtime.
pub(crate) fn assemble_managed_command(
    paths: &DataPaths,
    scope: &str,
    name: &str,
    def: &UpstreamDef,
    project_id: Option<&str>,
    project_root: Option<&str>,
) -> Result<AssembledManagedPlan, String> {
    assemble_managed_command_with_mode(paths, scope, name, def, project_id, project_root, false)
}

/// Assembles command and environment in either execution or read-only preview mode.
pub(crate) fn assemble_managed_command_with_mode(
    paths: &DataPaths,
    scope: &str,
    name: &str,
    def: &UpstreamDef,
    project_id: Option<&str>,
    project_root: Option<&str>,
    preview_mode: bool,
) -> Result<AssembledManagedPlan, String> {
    let managed = def
        .managed
        .as_ref()
        .ok_or_else(|| format!("upstream `{name}` has no `managed` configuration"))?;
    let service_data_dir = paths.service_data_dir(scope, name);
    let service_data_dir_str = service_data_dir.to_string_lossy().replace('\\', "/");

    let ctx = ExpandContext {
        project: project_id,
        project_root,
        agent: None,
        service_data_dir: Some(&service_data_dir_str),
    };
    let expand = |raw: &str| -> String {
        if preview_mode {
            expand_template_for_preview(raw, &ctx)
        } else {
            expand_template(raw, &ctx)
        }
    };

    let upstream_url = expand(def.url.as_deref().unwrap_or(""));
    let ready_url = managed
        .ready_url
        .as_deref()
        .map(expand)
        .map(|u| u.trim().to_string())
        .filter(|u| !u.is_empty());

    let env: BTreeMap<String, String> = managed
        .env
        .iter()
        .map(|(k, v)| (k.clone(), expand(v)))
        .collect();

    let cwd = if let Some(ref raw_cwd) = managed.cwd
        && !raw_cwd.trim().is_empty()
    {
        PathBuf::from(expand(raw_cwd))
    } else if let Some(root) = project_root
        && !root.trim().is_empty()
    {
        PathBuf::from(root)
    } else {
        service_data_dir.clone()
    };

    let expanded_args: Vec<String> = managed.args.iter().map(|a| expand(a)).collect();
    let expanded_cmd = managed
        .command
        .as_deref()
        .map(expand)
        .map(|c| c.trim().to_string())
        .unwrap_or_default();

    let mut warnings = Vec::new();
    let mut target_port = extract_local_target_port(&upstream_url, ready_url.as_deref());

    if managed.runtime != ManagedRuntimeKind::Docker {
        let (exec, final_args) = match managed.runtime {
            ManagedRuntimeKind::Binary => {
                if expanded_cmd.is_empty() {
                    return Err("binary runtime requires `command`".into());
                }
                (expanded_cmd, expanded_args)
            }
            ManagedRuntimeKind::Python => {
                if expanded_cmd.is_empty() {
                    return Err("python runtime requires `command`".into());
                }
                if is_python_script_path(&expanded_cmd) {
                    if resolve_executable_path("python").is_some() {
                        ("python".into(), prepend_args([expanded_cmd], expanded_args))
                    } else if resolve_executable_path("python3").is_some() {
                        (
                            "python3".into(),
                            prepend_args([expanded_cmd], expanded_args),
                        )
                    } else if resolve_executable_path("uv").is_some() {
                        (
                            "uv".into(),
                            prepend_args(["run".into(), expanded_cmd], expanded_args),
                        )
                    } else {
                        ("python".into(), prepend_args([expanded_cmd], expanded_args))
                    }
                } else if is_explicit_python_runner(&expanded_cmd)
                    || expanded_cmd.contains('/')
                    || expanded_cmd.contains('\\')
                    || resolve_executable_path(&expanded_cmd).is_some()
                {
                    (expanded_cmd, expanded_args)
                } else if resolve_executable_path("uvx").is_some() {
                    ("uvx".into(), prepend_args([expanded_cmd], expanded_args))
                } else {
                    let py_bin = if resolve_executable_path("python").is_some() {
                        "python"
                    } else {
                        "python3"
                    };
                    (
                        py_bin.into(),
                        prepend_args(["-m".into(), expanded_cmd], expanded_args),
                    )
                }
            }
            ManagedRuntimeKind::Node => {
                if expanded_cmd.is_empty() {
                    return Err("node runtime requires `command`".into());
                }
                if is_node_script_path(&expanded_cmd) {
                    ("node".into(), prepend_args([expanded_cmd], expanded_args))
                } else if is_explicit_node_runner(&expanded_cmd)
                    || (!expanded_cmd.starts_with('@')
                        && (expanded_cmd.contains('/') || expanded_cmd.contains('\\')))
                    || resolve_executable_path(&expanded_cmd).is_some()
                {
                    (expanded_cmd, expanded_args)
                } else {
                    (
                        "npx".into(),
                        prepend_args(["-y".into(), expanded_cmd], expanded_args),
                    )
                }
            }
            ManagedRuntimeKind::Docker => unreachable!(),
        };
        let resolved_executable = resolve_executable_path(&exec);
        let safe_args = redact_args_with(&final_args, "<REDACTED>", true);
        let command_preview = format_shell_preview(&exec, &safe_args);
        return Ok(AssembledManagedPlan {
            runtime: managed.runtime,
            executable: Some(exec),
            resolved_executable,
            args: final_args,
            cwd,
            env,
            service_data_dir,
            command_preview,
            stop_command_preview: None,
            target_port,
            ready_url,
            upstream_url,
            docker_mode: None,
            container_name: None,
            docker_image: None,
            docker_ports: Vec::new(),
            docker_volumes: Vec::new(),
            docker_network_mode: None,
            docker_cmd: Vec::new(),
            compose_files: Vec::new(),
            compose_project: None,
            compose_explicit_project: None,
            compose_env_file: None,
            compose_services: Vec::new(),
            warnings,
        });
    }

    let docker = managed
        .docker
        .as_ref()
        .ok_or_else(|| "docker runtime requires `docker` configuration".to_string())?;

    if docker.mode == DockerManagedMode::Compose {
        let compose_files: Vec<String> = docker
            .compose_files
            .iter()
            .map(|f| expand(f))
            .map(|f| f.trim().to_string())
            .filter(|f| !f.is_empty())
            .collect();
        let expanded_project = docker
            .compose_project
            .as_deref()
            .map(expand)
            .map(|p| p.trim().to_string())
            .filter(|p| !p.is_empty());
        let compose_env_file = docker
            .compose_env_file
            .as_deref()
            .map(expand)
            .map(|p| p.trim().to_string())
            .filter(|p| !p.is_empty());
        let compose_services: Vec<String> = docker
            .compose_services
            .iter()
            .map(|s| expand(s))
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .collect();
        let (resolved_project, explicit_project) =
            resolve_compose_project_name(expanded_project.as_deref(), &compose_files, scope, name);
        let spec = ComposeCommandSpec {
            files: compose_files.clone(),
            project: resolved_project.clone(),
            explicit_project: explicit_project.clone(),
            env_file: compose_env_file.clone(),
            services: compose_services.clone(),
            env: env.clone(),
        };
        validate_compose_spec(&spec, false)?;
        let up_args = build_compose_up_args(&spec);
        let stop_args = build_compose_stop_args(&spec, managed.stop_grace_sec);
        let command_preview = format_shell_preview("docker", &up_args);
        let stop_command_preview = Some(format_shell_preview("docker", &stop_args));
        return Ok(AssembledManagedPlan {
            runtime: ManagedRuntimeKind::Docker,
            executable: Some("docker".to_string()),
            resolved_executable: resolve_executable_path("docker"),
            args: up_args,
            cwd,
            env,
            service_data_dir,
            command_preview,
            stop_command_preview,
            target_port,
            ready_url,
            upstream_url,
            docker_mode: Some(DockerManagedMode::Compose),
            container_name: Some(resolved_project.clone()),
            docker_image: None,
            docker_ports: Vec::new(),
            docker_volumes: Vec::new(),
            docker_network_mode: None,
            docker_cmd: Vec::new(),
            compose_files,
            compose_project: Some(resolved_project),
            compose_explicit_project: explicit_project,
            compose_env_file,
            compose_services,
            warnings,
        });
    }
    let container_name = docker
        .container_name
        .as_deref()
        .map(expand)
        .map(|c| c.trim().to_string())
        .filter(|c| !c.is_empty())
        .unwrap_or_else(|| default_docker_container_name(scope, name));

    let docker_ports: Vec<String> = docker
        .ports
        .iter()
        .map(|p| expand(p))
        .filter(|p| !p.trim().is_empty())
        .collect();
    let docker_volumes: Vec<String> = docker
        .volumes
        .iter()
        .map(|v| expand(v))
        .filter(|v| !v.trim().is_empty())
        .collect();
    let docker_network_mode = docker
        .network_mode
        .as_deref()
        .map(expand)
        .map(|m| m.trim().to_string())
        .filter(|m| !m.is_empty());
    let extra_args: Vec<String> = docker
        .extra_args
        .iter()
        .map(|a| expand(a))
        .filter(|a| !a.trim().is_empty())
        .collect();

    if target_port.is_none()
        && let Some(first_port) = docker_ports.first()
        && let Ok(parsed) = parse_docker_port_spec(first_port)
    {
        target_port = parsed.host_port.parse::<u16>().ok();
    }

    let mut docker_cmd = Vec::new();
    if !expanded_cmd.is_empty() {
        docker_cmd.push(expanded_cmd);
    }
    docker_cmd.extend(expanded_args);
    docker_cmd.extend(extra_args);

    let docker_image = docker
        .image
        .as_deref()
        .map(expand)
        .map(|i| i.trim().to_string())
        .filter(|i| !i.is_empty());

    let preview = match docker.mode {
        DockerManagedMode::Compose => String::new(),
        DockerManagedMode::Attach => {
            format_shell_preview("docker", &["start".into(), container_name.clone()])
        }
        DockerManagedMode::Managed => {
            let mut preview_args = vec![
                "run".to_string(),
                "--name".to_string(),
                container_name.clone(),
            ];
            if let Some(ref net_mode) = docker_network_mode {
                preview_args.push("--network".to_string());
                preview_args.push(net_mode.clone());
            }
            for p in &docker_ports {
                preview_args.push("-p".to_string());
                preview_args.push(p.clone());
            }
            for v in &docker_volumes {
                preview_args.push("-v".to_string());
                preview_args.push(v.clone());
            }
            let safe_env = redact_secret_map(&env, "<REDACTED>", true);
            for (k, v) in safe_env {
                preview_args.push("-e".to_string());
                preview_args.push(format!("{k}={v}"));
            }
            if let Some(ref image) = docker_image {
                preview_args.push(image.clone());
            }
            let safe_cmd = redact_args_with(&docker_cmd, "<REDACTED>", true);
            preview_args.extend(safe_cmd);
            format_shell_preview("docker", &preview_args)
        }
    };

    if docker.mode == DockerManagedMode::Managed && docker_volumes.is_empty() {
        warnings.push("no container volume mounts configured; consider mounting ${serviceDataDir} for persistence".into());
    }

    Ok(AssembledManagedPlan {
        runtime: ManagedRuntimeKind::Docker,
        executable: Some("docker-engine-api".to_string()),
        resolved_executable: None,
        args: docker_cmd.clone(),
        cwd,
        env,
        service_data_dir,
        command_preview: preview,
        stop_command_preview: None,
        target_port,
        ready_url,
        upstream_url,
        docker_mode: Some(docker.mode),
        container_name: Some(container_name),
        docker_image,
        docker_ports,
        docker_volumes,
        docker_network_mode,
        docker_cmd,
        compose_files: Vec::new(),
        compose_project: None,
        compose_explicit_project: None,
        compose_env_file: None,
        compose_services: Vec::new(),
        warnings,
    })
}

/// Runs read-only environment preflight diagnostics and command preview for a managed upstream.
pub(crate) async fn preflight_managed_upstream(
    paths: &DataPaths,
    scope: &str,
    name: &str,
    def: &UpstreamDef,
    project_id: Option<&str>,
    project_root: Option<&str>,
) -> ManagedPreflightResult {
    let runtime = def.managed.as_ref().map(|m| m.runtime).unwrap_or_default();
    let plan = match assemble_managed_command_with_mode(
        paths,
        scope,
        name,
        def,
        project_id,
        project_root,
        true,
    ) {
        Ok(plan) => plan,
        Err(err) => {
            return ManagedPreflightResult {
                runtime,
                service_data_dir: paths
                    .service_data_dir(scope, name)
                    .to_string_lossy()
                    .replace('\\', "/"),
                error: Some(err),
                ..Default::default()
            };
        }
    };

    let service_data_dir = plan.service_data_dir.to_string_lossy().replace('\\', "/");
    let mut warnings = plan.warnings.clone();
    let port_available = match plan.target_port {
        Some(port) => Some(check_local_port_available(port).await),
        None => None,
    };
    if let (Some(port), Some(false)) = (plan.target_port, port_available) {
        warnings.push(format!("target port {port} is currently in use"));
    }

    let mut res = ManagedPreflightResult {
        runtime: plan.runtime,
        command_preview: plan.command_preview,
        stop_command_preview: plan.stop_command_preview,
        service_data_dir,
        target_port: plan.target_port,
        port_available,
        warnings,
        ..Default::default()
    };

    match plan.runtime {
        ManagedRuntimeKind::Binary | ManagedRuntimeKind::Python | ManagedRuntimeKind::Node => {
            res.available = plan.resolved_executable.is_some();
            if !res.available {
                res.error = Some(format!(
                    "runner or executable `{}` not found in system PATH",
                    plan.executable.as_deref().unwrap_or("")
                ));
            }
            res.executable = plan.executable;
            res.resolved_executable = plan
                .resolved_executable
                .map(|p| p.to_string_lossy().replace('\\', "/"));
            res.resolved_args = redact_args_with(&plan.args, "<REDACTED>", true);
        }
        ManagedRuntimeKind::Docker if plan.docker_mode == Some(DockerManagedMode::Compose) => {
            let client = DockerClient::default_local();
            let endpoint = Some(client.endpoint().to_string());
            res.executable = Some("docker".to_string());
            res.resolved_executable = plan
                .resolved_executable
                .map(|p| p.to_string_lossy().replace('\\', "/"))
                .or(endpoint);
            res.resolved_args = redact_args_with(&plan.args, "<REDACTED>", true);
            res.container_name = plan.compose_project.clone();

            let spec = ComposeCommandSpec {
                files: plan.compose_files,
                project: plan.compose_project.unwrap_or_default(),
                explicit_project: plan.compose_explicit_project,
                env_file: plan.compose_env_file,
                services: plan.compose_services,
                env: plan.env,
            };
            let files_err = validate_compose_spec(&spec, true).err();
            let compose_cli_err = check_docker_compose_available().await.err();
            match client.ping().await {
                Ok(_) => {
                    res.docker_connected = Some(true);
                    let existing = client
                        .list_compose_containers(&spec.project)
                        .await
                        .map(|list| filter_compose_containers(list, &spec.services))
                        .unwrap_or_default();
                    let any_running = existing.iter().any(|c| c.running);
                    res.container_exists = Some(!existing.is_empty());
                    if any_running && port_available == Some(false) {
                        res.warnings.retain(|w| !w.contains("is currently in use"));
                        res.warnings.push(format!(
                            "Compose project `{}` already has running containers and will be adopted idempotently on wake",
                            spec.project
                        ));
                    }
                    res.error = files_err.or(compose_cli_err);
                    res.available = res.error.is_none();
                }
                Err(err) => {
                    res.docker_connected = Some(false);
                    res.error = files_err.or(compose_cli_err).or(Some(err));
                }
            }
        }
        ManagedRuntimeKind::Docker => {
            let client = DockerClient::default_local();
            let endpoint = Some(client.endpoint().to_string());
            res.executable = endpoint.clone();
            res.resolved_args = redact_args_with(&plan.docker_cmd, "<REDACTED>", true);
            res.container_name = plan.container_name;
            match client.ping().await {
                Ok(_) => {
                    let inspect = if let Some(ref cname) = res.container_name {
                        client.inspect_container(cname).await.ok().flatten()
                    } else {
                        None
                    };
                    res.resolved_executable = endpoint;
                    res.docker_connected = Some(true);
                    res.container_exists = Some(inspect.is_some());
                    match plan.docker_mode {
                        Some(DockerManagedMode::Attach) if inspect.is_none() => {
                            res.error = Some(format!(
                                "Docker attach target container `{}` not found",
                                res.container_name.as_deref().unwrap_or("")
                            ));
                        }
                        Some(DockerManagedMode::Managed) if plan.docker_image.is_none() => {
                            res.error = Some("Docker managed mode requires `image`".into());
                        }
                        _ => res.available = true,
                    }
                }
                Err(err) => {
                    res.docker_connected = Some(false);
                    res.error = Some(err);
                }
            }
        }
    }
    res
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::{ManagedDockerConfig, ManagedUpstreamConfig, TransportKind};

    #[test]
    fn four_runtime_command_assembly_expands_service_data_dir_and_redacts_preview() {
        let dir = tempfile::tempdir().unwrap();
        let paths = DataPaths::from_root(dir.path().to_path_buf());
        let expected_data_dir = paths
            .service_data_dir("global", "svc")
            .to_string_lossy()
            .replace('\\', "/");

        // 1. Binary
        let mut bin_env = BTreeMap::new();
        bin_env.insert("API_KEY".into(), "test-secret-xyz".into());
        bin_env.insert("DATA_DIR".into(), "${serviceDataDir}".into());
        let bin_def = UpstreamDef {
            transport: TransportKind::Http,
            url: Some("http://127.0.0.1:19850/mcp".into()),
            managed: Some(ManagedUpstreamConfig {
                enabled: true,
                runtime: ManagedRuntimeKind::Binary,
                command: Some("node".into()),
                args: vec![
                    "--data".into(),
                    "${serviceDataDir}".into(),
                    "--token=secret-inline-val".into(),
                ],
                env: bin_env,
                ..Default::default()
            }),
            ..Default::default()
        };
        let bin_plan =
            assemble_managed_command(&paths, "global", "svc", &bin_def, None, None).unwrap();
        assert_eq!(bin_plan.executable.as_deref(), Some("node"));
        assert_eq!(bin_plan.args[1], expected_data_dir);
        assert_eq!(
            bin_plan.env.get("DATA_DIR").map(String::as_str),
            Some(expected_data_dir.as_str())
        );
        assert!(!bin_plan.command_preview.contains("secret-inline-val"));
        assert_eq!(bin_plan.target_port, Some(19850));

        // 2. Python bare package
        let py_def = UpstreamDef {
            transport: TransportKind::Http,
            url: Some("http://127.0.0.1:19851/mcp".into()),
            managed: Some(ManagedUpstreamConfig {
                enabled: true,
                runtime: ManagedRuntimeKind::Python,
                command: Some("mcp_demo_pkg".into()),
                args: vec!["--port".into(), "19851".into()],
                ..Default::default()
            }),
            ..Default::default()
        };
        let py_plan =
            assemble_managed_command(&paths, "global", "svc", &py_def, None, None).unwrap();
        assert!(matches!(
            py_plan.executable.as_deref(),
            Some("uvx" | "python" | "python3")
        ));
        assert!(py_plan.args.contains(&"mcp_demo_pkg".to_string()));

        // 3. Node bare package
        let node_def = UpstreamDef {
            transport: TransportKind::Http,
            url: Some("http://127.0.0.1:19852/mcp".into()),
            managed: Some(ManagedUpstreamConfig {
                enabled: true,
                runtime: ManagedRuntimeKind::Node,
                command: Some("@demo/mcp-server".into()),
                args: vec!["--port".into(), "19852".into()],
                ..Default::default()
            }),
            ..Default::default()
        };
        let node_plan =
            assemble_managed_command(&paths, "global", "svc", &node_def, None, None).unwrap();
        assert_eq!(node_plan.executable.as_deref(), Some("npx"));
        assert_eq!(node_plan.args[0], "-y");
        assert_eq!(node_plan.args[1], "@demo/mcp-server");

        // 4. Docker managed & attach
        let docker_def = UpstreamDef {
            transport: TransportKind::Http,
            url: Some("http://127.0.0.1:19853/mcp".into()),
            managed: Some(ManagedUpstreamConfig {
                enabled: true,
                runtime: ManagedRuntimeKind::Docker,
                env: BTreeMap::from([("OPENAI_API_KEY".into(), "test-secret-docker".into())]),
                docker: Some(ManagedDockerConfig {
                    mode: DockerManagedMode::Managed,
                    container_name: None,
                    image: Some("ghcr.io/demo/mcp:latest".into()),
                    ports: vec!["19853:8080".into()],
                    volumes: vec!["${serviceDataDir}:/data".into()],
                    network_mode: None,
                    extra_args: vec!["--port".into(), "8080".into()],
                    ..Default::default()
                }),
                ..Default::default()
            }),
            ..Default::default()
        };
        let docker_plan =
            assemble_managed_command(&paths, "global", "svc", &docker_def, None, None).unwrap();
        assert_eq!(
            docker_plan.container_name.as_deref(),
            Some("zevan-global-svc")
        );
        assert_eq!(
            docker_plan.docker_volumes,
            vec![format!("{expected_data_dir}:/data")]
        );
        assert!(docker_plan.command_preview.contains("docker run"));
        assert!(!docker_plan.command_preview.contains("test-secret-docker"));
    }

    #[test]
    fn script_path_resolution_and_docker_preview_cmd_after_image() {
        let dir = tempfile::tempdir().unwrap();
        let paths = DataPaths::from_root(dir.path().to_path_buf());

        // Python script paths launch through the Python interpreter rather than directly
        let py_script = UpstreamDef {
            transport: TransportKind::Http,
            url: Some("http://127.0.0.1:19861/mcp".into()),
            managed: Some(ManagedUpstreamConfig {
                enabled: true,
                runtime: ManagedRuntimeKind::Python,
                command: Some("./scripts/server.py".into()),
                args: vec!["--port".into(), "19861".into()],
                ..Default::default()
            }),
            ..Default::default()
        };
        let py_plan =
            assemble_managed_command(&paths, "global", "py-svc", &py_script, None, None).unwrap();
        assert_ne!(py_plan.executable.as_deref(), Some("./scripts/server.py"));
        assert!(py_plan.args.contains(&"./scripts/server.py".to_string()));

        // Node script paths launch through node
        let js_script = UpstreamDef {
            transport: TransportKind::Http,
            url: Some("http://127.0.0.1:19862/mcp".into()),
            managed: Some(ManagedUpstreamConfig {
                enabled: true,
                runtime: ManagedRuntimeKind::Node,
                command: Some("./dist/index.mjs".into()),
                args: vec!["--port".into(), "19862".into()],
                ..Default::default()
            }),
            ..Default::default()
        };
        let js_plan =
            assemble_managed_command(&paths, "global", "js-svc", &js_script, None, None).unwrap();
        assert_eq!(js_plan.executable.as_deref(), Some("node"));
        assert_eq!(
            js_plan.args.first().map(String::as_str),
            Some("./dist/index.mjs")
        );

        // Docker preview places --network before the image and extraArgs after it
        let docker_def = UpstreamDef {
            transport: TransportKind::Http,
            url: Some("http://127.0.0.1:19863/mcp".into()),
            managed: Some(ManagedUpstreamConfig {
                enabled: true,
                runtime: ManagedRuntimeKind::Docker,
                docker: Some(ManagedDockerConfig {
                    mode: DockerManagedMode::Managed,
                    container_name: Some("zevan-preview-order".into()),
                    image: Some("ghcr.io/demo/mcp:v2".into()),
                    ports: vec!["19863:8080".into()],
                    volumes: vec![],
                    network_mode: Some("bridge".into()),
                    extra_args: vec!["--host".into(), "0.0.0.0".into()],
                    ..Default::default()
                }),
                ..Default::default()
            }),
            ..Default::default()
        };
        let docker_plan =
            assemble_managed_command(&paths, "global", "dk-svc", &docker_def, None, None).unwrap();
        let net_pos = docker_plan
            .command_preview
            .find("--network bridge")
            .unwrap();
        let img_pos = docker_plan
            .command_preview
            .find("ghcr.io/demo/mcp:v2")
            .unwrap();
        let cmd_pos = docker_plan.command_preview.find("--host 0.0.0.0").unwrap();
        assert!(
            net_pos < img_pos,
            "network flag must precede image: {}",
            docker_plan.command_preview
        );
        assert!(
            img_pos < cmd_pos,
            "extraArgs Cmd must follow image: {}",
            docker_plan.command_preview
        );
    }

    #[test]
    fn compose_config_backward_compat_validation_and_plan_assembly() {
        // Legacy managed/attach configs without compose fields deserialize with full backward compatibility
        let legacy_json = r#"{
            "transport": "http",
            "url": "http://127.0.0.1:18080/mcp",
            "managed": {
                "enabled": true,
                "runtime": "docker",
                "docker": { "mode": "attach", "containerName": "demo-box" }
            }
        }"#;
        let legacy_def: UpstreamDef = serde_json::from_str(legacy_json).unwrap();
        let legacy_dk = legacy_def
            .managed
            .as_ref()
            .unwrap()
            .docker
            .as_ref()
            .unwrap();
        assert_eq!(legacy_dk.mode, DockerManagedMode::Attach);
        assert!(legacy_dk.compose_files.is_empty());
        assert_eq!(legacy_dk.compose_project, None);
        assert_eq!(legacy_dk.compose_env_file, None);
        assert!(legacy_dk.compose_services.is_empty());
        assert!(legacy_def.validate("legacy-dk", true).is_ok());

        // Verify Compose serialization, validation, template expansion, and up/stop previews
        let dir = tempfile::tempdir().unwrap();
        let proj_dir = dir.path().join("alpha-stack");
        std::fs::create_dir_all(&proj_dir).unwrap();
        let compose_file = proj_dir.join("compose.yml");
        std::fs::write(&compose_file, "name: alpha-demo\nservices:\n  mcp: {}\n").unwrap();
        let paths = DataPaths::from_root(dir.path().join("data"));

        let compose_def = UpstreamDef {
            transport: TransportKind::Http,
            url: Some("http://127.0.0.1:19870/mcp".into()),
            share: Some(crate::config::ShareScope::Project),
            managed: Some(ManagedUpstreamConfig {
                enabled: true,
                runtime: ManagedRuntimeKind::Docker,
                stop_grace_sec: 12,
                docker: Some(ManagedDockerConfig {
                    mode: DockerManagedMode::Compose,
                    compose_files: vec!["${projectRoot}/compose.yml".into()],
                    compose_env_file: Some("${serviceDataDir}/.env".into()),
                    compose_services: vec!["mcp".into()],
                    ..Default::default()
                }),
                ..Default::default()
            }),
            ..Default::default()
        };
        assert!(compose_def.validate("compose-svc", true).is_ok());
        assert!(compose_def.uses_service_data_dir());

        let roundtrip: UpstreamDef =
            serde_json::from_str(&serde_json::to_string(&compose_def).unwrap()).unwrap();
        assert_eq!(
            roundtrip
                .managed
                .as_ref()
                .unwrap()
                .docker
                .as_ref()
                .unwrap()
                .mode,
            DockerManagedMode::Compose
        );

        let proj_root_str = proj_dir.to_string_lossy().replace('\\', "/");
        let plan = assemble_managed_command(
            &paths,
            "alpha",
            "compose-svc",
            &compose_def,
            Some("alpha"),
            Some(&proj_root_str),
        )
        .unwrap();
        assert_eq!(plan.docker_mode, Some(DockerManagedMode::Compose));
        assert_eq!(plan.compose_project.as_deref(), Some("alpha-demo"));
        assert!(plan.command_preview.contains("docker compose"));
        assert!(plan.command_preview.contains("up -d mcp"));
        let stop_preview = plan.stop_command_preview.as_deref().unwrap();
        assert!(stop_preview.contains("stop -t 12 mcp"));
        assert!(!stop_preview.contains("down"));

        // Missing composeFiles or leading-hyphen identifiers are rejected by validation
        let mut empty_files = compose_def.clone();
        empty_files
            .managed
            .as_mut()
            .unwrap()
            .docker
            .as_mut()
            .unwrap()
            .compose_files
            .clear();
        assert!(empty_files.validate("compose-svc", true).is_err());

        let mut bad_proj = compose_def.clone();
        bad_proj
            .managed
            .as_mut()
            .unwrap()
            .docker
            .as_mut()
            .unwrap()
            .compose_project = Some("-injected".into());
        assert!(bad_proj.validate("compose-svc", true).is_err());
    }
}
