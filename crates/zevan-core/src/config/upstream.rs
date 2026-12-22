//! Upstream service definitions, validation, fingerprinting, and template expansion.

use std::{collections::BTreeMap, path::PathBuf};

use serde::{Deserialize, Serialize};

use super::{
    AppConfig,
    manifest::{
        AgentVisibilityRules, DockerManagedMode, ManagedRuntimeKind, ManagedUpstreamConfig,
        ProjectScope, ShareScope, SleepPolicy, ToolFilterRules, TransportKind,
        default_idle_sleep_sec, deserialize_optional_trimmed,
    },
    snapshot::validate_slug,
};
use crate::{
    error::{ZevanError, ZevanResult},
    redact::{UpstreamRedactMode, redact_upstream_def},
    secret::sha256_hex,
};

/// Single upstream service definition.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct UpstreamDef {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    /// Service purpose description that overrides catalog summary in the index.
    #[serde(
        default,
        deserialize_with = "deserialize_optional_trimmed",
        skip_serializing_if = "Option::is_none"
    )]
    pub description: Option<String>,
    /// UI-only display icon identifier; excluded from catalog and runtime fingerprints.
    #[serde(
        default,
        deserialize_with = "deserialize_optional_trimmed",
        skip_serializing_if = "Option::is_none"
    )]
    pub icon: Option<String>,
    /// UI-only display note; must never enter any MCP protocol response.
    #[serde(
        default,
        deserialize_with = "deserialize_optional_trimmed",
        skip_serializing_if = "Option::is_none"
    )]
    pub note: Option<String>,
    pub transport: TransportKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub command: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub args: Vec<String>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub env: BTreeMap<String, String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cwd: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub headers: BTreeMap<String, String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub share: Option<ShareScope>,
    #[serde(default, skip_serializing_if = "is_empty_tool_rules")]
    pub tools: ToolFilterRules,
    #[serde(default, skip_serializing_if = "is_empty_agent_rules")]
    pub agents: AgentVisibilityRules,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub startup_timeout_sec: Option<u64>,
    #[serde(default = "default_enabled")]
    #[cfg_attr(test, ts(as = "Option<bool>", optional))]
    pub enabled: bool,
    /// Unified sleep policy.
    #[serde(default)]
    #[cfg_attr(test, ts(as = "Option<SleepPolicy>", optional))]
    pub sleep_policy: SleepPolicy,
    /// Idle auto-sleep timeout in seconds (`0` disables auto-sleep).
    #[serde(default = "default_idle_sleep_sec")]
    #[cfg_attr(test, ts(as = "Option<u64>", optional))]
    pub idle_sleep_sec: u64,
    /// Lifecycle management config for HTTP/SSE upstreams.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub managed: Option<ManagedUpstreamConfig>,
    /// Project exposure scope (`all`, `selected`, or `unassigned`).
    #[serde(default)]
    #[cfg_attr(test, ts(as = "Option<ProjectScope>", optional))]
    pub project_scope: ProjectScope,
}

fn default_enabled() -> bool {
    true
}

impl Default for UpstreamDef {
    fn default() -> Self {
        Self {
            title: None,
            description: None,
            icon: None,
            note: None,
            transport: TransportKind::default(),
            command: None,
            args: Vec::new(),
            env: BTreeMap::new(),
            cwd: None,
            url: None,
            headers: BTreeMap::new(),
            share: None,
            tools: ToolFilterRules::default(),
            agents: AgentVisibilityRules::default(),
            startup_timeout_sec: None,
            enabled: default_enabled(),
            sleep_policy: SleepPolicy::default(),
            idle_sleep_sec: default_idle_sleep_sec(),
            managed: None,
            project_scope: ProjectScope::default(),
        }
    }
}

fn is_empty_tool_rules(r: &ToolFilterRules) -> bool {
    r.allow.is_empty() && r.deny.is_empty()
}

fn is_empty_agent_rules(r: &AgentVisibilityRules) -> bool {
    r.only.is_empty()
}

fn is_http_or_template_url(raw: &str) -> bool {
    raw.starts_with("http://") || raw.starts_with("https://") || raw.starts_with("${")
}

/// Validates Compose project or service identifier characters.
pub(crate) fn validate_compose_identifier(raw: &str, label: &str) -> Result<(), String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(format!("{label} cannot be empty"));
    }
    if trimmed.starts_with('-') {
        return Err(format!("{label} `{trimmed}` cannot start with `-`"));
    }
    if !trimmed
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
    {
        return Err(format!(
            "{label} `{trimmed}` only allows ASCII letters, digits, `-`, `_`, and `.`"
        ));
    }
    Ok(())
}

/// Validates a Compose file or env file path token against control chars and leading dashes.
pub(crate) fn validate_compose_path_token(raw: &str, label: &str) -> Result<(), String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(format!("{label} cannot be empty"));
    }
    if trimmed.starts_with('-') || trimmed.chars().any(|c| matches!(c, '\0' | '\r' | '\n')) {
        return Err(format!("{label} `{trimmed}` is invalid"));
    }
    Ok(())
}

const DEFAULT_STARTUP_TIMEOUT_SEC: u64 = 3000;
const MAX_STARTUP_TIMEOUT_SEC: u64 = 86_400;
pub(crate) const MAX_UPSTREAM_NOTE_CHARS: usize = 200;

impl UpstreamDef {
    /// Resolves the effective share scope (`session` for STDIO, `global` for HTTP/SSE by default).
    pub fn effective_share(&self) -> ShareScope {
        self.share.unwrap_or(match self.transport {
            TransportKind::Stdio => ShareScope::Session,
            TransportKind::Http | TransportKind::Sse => ShareScope::Global,
        })
    }

    pub fn effective_startup_timeout_sec(&self) -> u64 {
        self.startup_timeout_sec
            .unwrap_or(DEFAULT_STARTUP_TIMEOUT_SEC)
            .clamp(1, MAX_STARTUP_TIMEOUT_SEC)
    }

    /// Returns whether HTTP/SSE lifecycle management is enabled.
    pub fn is_managed(&self) -> bool {
        self.transport.is_remote() && self.managed.as_ref().is_some_and(|m| m.enabled)
    }

    /// Returns the managed runtime config reference if transport is remote.
    pub fn managed_config(&self) -> Option<&ManagedUpstreamConfig> {
        if self.transport.is_remote() {
            self.managed.as_ref().filter(|m| m.enabled)
        } else {
            None
        }
    }

    /// Computes the catalog fingerprint from upstream connection characteristics.
    /// Filter and visibility changes alone do not invalidate cached tool catalogs.
    pub fn catalog_fingerprint(&self, project_root: Option<&str>) -> String {
        let managed_core = self.managed_config().map(|m| {
            serde_json::json!({
                "runtime": m.runtime,
                "command": m.command,
                "args": m.args,
                "env": m.env,
                "cwd": m.cwd,
                "docker": m.docker,
            })
        });
        let payload = serde_json::json!({
            "transport": self.transport,
            "command": self.command,
            "args": self.args,
            "env": self.env,
            "cwd": self.cwd,
            "url": self.url,
            "headers": self.headers,
            "managed": managed_core,
            "projectRoot": project_root.unwrap_or(""),
        });
        let bytes = serde_json::to_vec(&payload).unwrap_or_default();
        sha256_hex(&bytes)[..16].to_string()
    }

    /// Computes the runtime spec fingerprint excluding enabled flag and sleep timers.
    pub fn runtime_fingerprint(&self, project_root: Option<&str>) -> String {
        let payload = serde_json::json!({
            "transport": self.transport,
            "command": self.command,
            "args": self.args,
            "env": self.env,
            "cwd": self.cwd,
            "url": self.url,
            "headers": self.headers,
            "share": self.effective_share(),
            "startupTimeoutSec": self.effective_startup_timeout_sec(),
            "managed": self.managed,
            "projectRoot": project_root.unwrap_or(""),
        });
        let bytes = serde_json::to_vec(&payload).unwrap_or_default();
        sha256_hex(&bytes)[..16].to_string()
    }

    /// Returns a redacted copy suitable for admin UI display.
    pub fn redacted_clone(&self) -> Self {
        redact_upstream_def(self, UpstreamRedactMode::Display)
    }

    /// Normalizes client visibility rules using the application configuration.
    pub fn normalize_visibility_rules(&mut self, cfg: &AppConfig) {
        self.agents.normalize(Some(cfg));
    }

    /// Returns whether any template field references `${project}` or `${projectRoot}`.
    pub(crate) fn uses_project_vars(&self) -> bool {
        self.collect_template_strings()
            .iter()
            .any(|s| s.contains("${project}") || s.contains("${projectRoot}"))
    }

    /// Returns whether this service expands per active project root rather than sharing a single global runtime.
    pub(crate) fn is_project_expanded(&self) -> bool {
        !self.is_managed() && self.uses_project_vars()
    }

    /// Resolves the canonical storage/runtime scope and project root for this unified service.
    pub(crate) fn effective_runtime_scope<'a>(
        &self,
        project_ctx: Option<(&'a str, &'a str)>,
    ) -> (&'a str, Option<&'a str>) {
        if self.is_project_expanded()
            && let Some((pid, root)) = project_ctx
        {
            (pid, Some(root))
        } else {
            ("global", None)
        }
    }

    pub fn validate(&self, name: &str) -> ZevanResult<()> {
        validate_slug(name, 16, "upstream name")?;
        if name.eq_ignore_ascii_case("zevan") {
            return Err(ZevanError::Validation(
                "upstream name cannot use reserved name `zevan`".into(),
            ));
        }
        self.project_scope.validate_structure(name)?;
        if let Some(ref raw_icon) = self.icon {
            let trimmed = raw_icon.trim();
            if !trimmed.is_empty() {
                validate_slug(trimmed, 32, &format!("upstream `{name}` icon"))?;
            }
        }
        if let Some(ref raw_note) = self.note {
            let trimmed = raw_note.trim();
            if trimmed.chars().count() > MAX_UPSTREAM_NOTE_CHARS {
                return Err(ZevanError::Validation(format!(
                    "upstream `{name}` note cannot exceed {MAX_UPSTREAM_NOTE_CHARS} characters"
                )));
            }
        }

        match self.transport {
            TransportKind::Stdio => {
                let cmd = self.command.as_deref().unwrap_or("").trim();
                if cmd.is_empty() {
                    return Err(ZevanError::Validation(format!(
                        "stdio upstream `{name}` requires `command`"
                    )));
                }
            }
            TransportKind::Http | TransportKind::Sse => {
                let raw_url = self.url.as_deref().unwrap_or("").trim();
                if raw_url.is_empty() {
                    return Err(ZevanError::Validation(format!(
                        "upstream `{name}` requires `url`"
                    )));
                }
                if !is_http_or_template_url(raw_url) {
                    return Err(ZevanError::Validation(format!(
                        "upstream `{name}` url must start with http:// or https://"
                    )));
                }
            }
        }

        // Validate template variables against share scope constraints.
        let share = self.effective_share();
        let all_texts = self.collect_template_strings();
        let uses_project_var = all_texts
            .iter()
            .any(|s| s.contains("${project}") || s.contains("${projectRoot}"));
        let uses_agent_var = all_texts.iter().any(|s| s.contains("${agent}"));

        if uses_project_var && share == ShareScope::Global {
            return Err(ZevanError::Validation(format!(
                "upstream `{name}` uses ${{project}} or ${{projectRoot}}; share cannot be global"
            )));
        }
        if uses_agent_var && share != ShareScope::Session {
            return Err(ZevanError::Validation(format!(
                "upstream `{name}` uses ${{agent}}; share must be session"
            )));
        }

        if let Some(ref managed) = self.managed
            && managed.enabled
        {
            self.validate_managed(name, managed)?;
        }

        Ok(())
    }

    fn validate_managed(&self, name: &str, managed: &ManagedUpstreamConfig) -> ZevanResult<()> {
        if !self.transport.is_remote() {
            return Err(ZevanError::Validation(format!(
                "stdio upstream `{name}` does not support managed mode"
            )));
        }
        if !(1..=600).contains(&managed.start_timeout_sec) {
            return Err(ZevanError::Validation(format!(
                "upstream `{name}` startTimeoutSec must be between 1 and 600"
            )));
        }
        if !(1..=120).contains(&managed.stop_grace_sec) {
            return Err(ZevanError::Validation(format!(
                "upstream `{name}` stopGraceSec must be between 1 and 120"
            )));
        }
        if managed.max_restarts > 20 {
            return Err(ZevanError::Validation(format!(
                "upstream `{name}` maxRestarts cannot exceed 20"
            )));
        }
        if let Some(ref ready_url) = managed.ready_url {
            let u = ready_url.trim();
            if !u.is_empty() && !is_http_or_template_url(u) {
                return Err(ZevanError::Validation(format!(
                    "upstream `{name}` readyUrl must start with http:// or https://"
                )));
            }
        }
        match managed.runtime {
            ManagedRuntimeKind::Binary | ManagedRuntimeKind::Python | ManagedRuntimeKind::Node => {
                if managed
                    .command
                    .as_deref()
                    .map(str::trim)
                    .is_none_or(str::is_empty)
                {
                    return Err(ZevanError::Validation(format!(
                        "managed upstream `{name}` requires managed.command"
                    )));
                }
            }
            ManagedRuntimeKind::Docker => {
                let Some(ref docker) = managed.docker else {
                    return Err(ZevanError::Validation(format!(
                        "Docker managed upstream `{name}` requires managed.docker config"
                    )));
                };
                match docker.mode {
                    DockerManagedMode::Attach => {
                        if docker
                            .container_name
                            .as_deref()
                            .map(str::trim)
                            .is_none_or(str::is_empty)
                        {
                            return Err(ZevanError::Validation(format!(
                                "Docker attach upstream `{name}` requires containerName"
                            )));
                        }
                    }
                    DockerManagedMode::Managed => {
                        if docker
                            .image
                            .as_deref()
                            .map(str::trim)
                            .is_none_or(str::is_empty)
                        {
                            return Err(ZevanError::Validation(format!(
                                "Docker managed upstream `{name}` requires image"
                            )));
                        }
                    }
                    DockerManagedMode::Compose => {
                        let non_empty_files: Vec<&str> = docker
                            .compose_files
                            .iter()
                            .map(|f| f.trim())
                            .filter(|f| !f.is_empty())
                            .collect();
                        if non_empty_files.is_empty() {
                            return Err(ZevanError::Validation(format!(
                                "Docker compose upstream `{name}` requires composeFiles"
                            )));
                        }
                        for file in non_empty_files {
                            validate_compose_path_token(file, "Compose file path")
                                .map_err(ZevanError::Validation)?;
                        }
                        if let Some(ref env_file) = docker.compose_env_file {
                            let trimmed = env_file.trim();
                            if !trimmed.is_empty() {
                                validate_compose_path_token(trimmed, "Compose env file path")
                                    .map_err(ZevanError::Validation)?;
                            }
                        }
                        if let Some(ref project) = docker.compose_project {
                            let trimmed = project.trim();
                            if !trimmed.is_empty() && !trimmed.contains("${") {
                                validate_compose_identifier(trimmed, "Compose project name")
                                    .map_err(ZevanError::Validation)?;
                            }
                        }
                        for svc in &docker.compose_services {
                            let trimmed = svc.trim();
                            if !trimmed.is_empty() && !trimmed.contains("${") {
                                validate_compose_identifier(trimmed, "Compose service name")
                                    .map_err(ZevanError::Validation)?;
                            }
                        }
                    }
                }
            }
        }
        Ok(())
    }

    fn collect_template_strings(&self) -> Vec<&str> {
        let mut out = Vec::new();
        if let Some(ref c) = self.command {
            out.push(c.as_str());
        }
        for a in &self.args {
            out.push(a.as_str());
        }
        for v in self.env.values() {
            out.push(v.as_str());
        }
        if let Some(ref cwd) = self.cwd {
            out.push(cwd.as_str());
        }
        if let Some(ref u) = self.url {
            out.push(u.as_str());
        }
        for v in self.headers.values() {
            out.push(v.as_str());
        }
        if let Some(ref managed) = self.managed {
            if let Some(ref c) = managed.command {
                out.push(c.as_str());
            }
            for a in &managed.args {
                out.push(a.as_str());
            }
            if let Some(ref cwd) = managed.cwd {
                out.push(cwd.as_str());
            }
            for v in managed.env.values() {
                out.push(v.as_str());
            }
            if let Some(ref ready_url) = managed.ready_url {
                out.push(ready_url.as_str());
            }
            if let Some(ref docker) = managed.docker {
                if let Some(ref cn) = docker.container_name {
                    out.push(cn.as_str());
                }
                if let Some(ref img) = docker.image {
                    out.push(img.as_str());
                }
                for p in &docker.ports {
                    out.push(p.as_str());
                }
                for v in &docker.volumes {
                    out.push(v.as_str());
                }
                if let Some(ref nm) = docker.network_mode {
                    out.push(nm.as_str());
                }
                for a in &docker.extra_args {
                    out.push(a.as_str());
                }
                for f in &docker.compose_files {
                    out.push(f.as_str());
                }
                if let Some(ref proj) = docker.compose_project {
                    out.push(proj.as_str());
                }
                if let Some(ref ef) = docker.compose_env_file {
                    out.push(ef.as_str());
                }
                for s in &docker.compose_services {
                    out.push(s.as_str());
                }
            }
        }
        out
    }

    /// Returns whether the upstream config references the `${serviceDataDir}` template variable.
    pub fn uses_service_data_dir(&self) -> bool {
        self.collect_template_strings()
            .iter()
            .any(|s| s.contains("${serviceDataDir}"))
    }

    pub fn expand(&self, ctx: &ExpandContext<'_>) -> ZevanResult<ExpandedUpstream> {
        let command = expand_template(self.command.as_deref().unwrap_or(""), ctx);
        let args = self
            .args
            .iter()
            .map(|a| expand_template(a, ctx))
            .collect::<Vec<_>>();
        let env = self
            .env
            .iter()
            .map(|(k, v)| (k.clone(), expand_template(v, ctx)))
            .collect::<BTreeMap<_, _>>();
        let url = expand_template(self.url.as_deref().unwrap_or(""), ctx);
        let headers = self
            .headers
            .iter()
            .map(|(k, v)| (k.clone(), expand_template(v, ctx)))
            .collect::<BTreeMap<_, _>>();

        let cwd = if let Some(ref raw_cwd) = self.cwd
            && !raw_cwd.trim().is_empty()
        {
            PathBuf::from(expand_template(raw_cwd, ctx))
        } else if let Some(proj_root) = ctx.project_root
            && !proj_root.trim().is_empty()
        {
            PathBuf::from(proj_root)
        } else {
            dirs::home_dir().unwrap_or_else(|| PathBuf::from("."))
        };

        Ok(ExpandedUpstream {
            transport: self.transport,
            command,
            args,
            env,
            cwd,
            url,
            headers,
            startup_timeout_sec: self.effective_startup_timeout_sec(),
        })
    }
}

/// Runtime context used for template variable expansion.
#[derive(Debug, Clone, Default)]
pub struct ExpandContext<'a> {
    pub project: Option<&'a str>,
    pub project_root: Option<&'a str>,
    pub agent: Option<&'a str>,
    pub service_data_dir: Option<&'a str>,
}

#[derive(Debug, Clone)]
pub struct ExpandedUpstream {
    pub transport: TransportKind,
    pub command: String,
    pub args: Vec<String>,
    pub env: BTreeMap<String, String>,
    pub cwd: PathBuf,
    pub url: String,
    pub headers: BTreeMap<String, String>,
    pub startup_timeout_sec: u64,
}

pub(crate) fn expand_template(input: &str, ctx: &ExpandContext<'_>) -> String {
    expand_template_inner(input, ctx, true)
}

/// Expands context path variables for preview while keeping env placeholders unresolved.
pub(crate) fn expand_template_for_preview(input: &str, ctx: &ExpandContext<'_>) -> String {
    expand_template_inner(input, ctx, false)
}

fn expand_template_inner(input: &str, ctx: &ExpandContext<'_>, expand_env: bool) -> String {
    let mut out = String::with_capacity(input.len());
    let mut rest = input;
    while let Some(start) = rest.find("${") {
        out.push_str(&rest[..start]);
        let after_open = &rest[start + 2..];
        let Some(end) = after_open.find('}') else {
            out.push_str(&rest[start..]);
            return out;
        };
        let token = &after_open[..end];
        let replacement = match token {
            "project" => ctx.project.unwrap_or("").to_string(),
            "projectRoot" => ctx.project_root.unwrap_or("").to_string(),
            "agent" => ctx.agent.unwrap_or("unknown").to_string(),
            "serviceDataDir" => ctx.service_data_dir.unwrap_or("").to_string(),
            _ if !expand_env => format!("${{{token}}}"),
            _ if token.starts_with("env:") => {
                let env_key = &token[4..];
                std::env::var(env_key).unwrap_or_default()
            }
            _ => {
                if let Some((var_name, default_val)) = token.split_once(":-") {
                    match std::env::var(var_name) {
                        Ok(val) if !val.is_empty() => val,
                        _ => default_val.to_string(),
                    }
                } else if let Ok(val) = std::env::var(token) {
                    val
                } else {
                    format!("${{{token}}}")
                }
            }
        };
        out.push_str(&replacement);
        rest = &after_open[end + 1..];
    }
    out.push_str(rest);
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::redact::DISPLAY_REDACTED_MASK as REDACTED_MASK;

    impl UpstreamDef {
        /// Builds a minimal remote HTTP upstream for tests.
        pub(crate) fn test_http(url: &str) -> Self {
            Self {
                transport: TransportKind::Http,
                url: Some(url.into()),
                share: Some(ShareScope::Global),
                ..Self::default()
            }
        }
    }

    /// Verifies upstream template variable and share-scope constraints.
    #[test]
    fn upstream_validate_enforces_share_scope_rules() {
        let mut def = UpstreamDef {
            command: Some("npx".into()),
            args: vec!["--root".into(), "${projectRoot}".into()],
            share: Some(ShareScope::Global),
            ..Default::default()
        };
        assert!(def.validate("fs").is_err());

        def.share = Some(ShareScope::Project);
        assert!(def.validate("fs").is_ok());

        def.args.push("${agent}".into());
        assert!(def.validate("fs").is_err());

        def.share = Some(ShareScope::Session);
        assert!(def.validate("fs").is_ok());
    }

    /// Verifies display redaction covers CLI flags, URL credentials, and template exemptions.
    #[test]
    fn redacted_clone_masks_args_userinfo_query_and_fragment() {
        let def = UpstreamDef {
            transport: TransportKind::Http,
            args: vec![
                "--pat".into(),
                "pat_secret_1".into(),
                "--pat=pat_secret_2".into(),
                "-p".into(),
                "pw_secret_1".into(),
                "-p=pw_secret_2".into(),
                "--jwt".into(),
                "jwt_secret_1".into(),
                "--sig=sig_secret_1".into(),
                "--signature".into(),
                "signature_secret_1".into(),
                "--pwd".into(),
                "pwd_secret_1".into(),
                "--pat=${env:KEEP_PAT}".into(),
                "--port".into(),
                "8080".into(),
                "--path".into(),
                "/tmp/work".into(),
            ],
            url: Some(
                "https://alice:pass_secret@mcp.example.com/sse?token=q_secret&api_key=${env:KEEP_KEY}&mode=fast#token=frag_secret&sig=frag_sig&tab=1"
                    .into(),
            ),
            ..Default::default()
        };

        let redacted = def.redacted_clone();
        assert_eq!(
            redacted.args,
            vec![
                "--pat",
                REDACTED_MASK,
                &format!("--pat={REDACTED_MASK}"),
                "-p",
                REDACTED_MASK,
                &format!("-p={REDACTED_MASK}"),
                "--jwt",
                REDACTED_MASK,
                &format!("--sig={REDACTED_MASK}"),
                "--signature",
                REDACTED_MASK,
                "--pwd",
                REDACTED_MASK,
                "--pat=${env:KEEP_PAT}",
                "--port",
                "8080",
                "--path",
                "/tmp/work",
            ]
        );
        assert_eq!(
            redacted.url.as_deref(),
            Some(
                format!(
                    "https://alice:{REDACTED_MASK}@mcp.example.com/sse?token={REDACTED_MASK}&api_key=${{env:KEEP_KEY}}&mode=fast#token={REDACTED_MASK}&sig={REDACTED_MASK}&tab=1"
                )
                .as_str()
            )
        );

        // Verify colon-less single-token userinfo masking and template exemption
        let single_token = UpstreamDef {
            transport: TransportKind::Http,
            url: Some("https://raw_tok_secret@mcp.example.com/mcp".into()),
            ..Default::default()
        };
        assert_eq!(
            single_token.redacted_clone().url.as_deref(),
            Some(format!("https://{REDACTED_MASK}@mcp.example.com/mcp").as_str())
        );

        let template_userinfo = UpstreamDef {
            transport: TransportKind::Http,
            url: Some("https://${env:RAW_TOK}@mcp.example.com/mcp#token=${env:FRAG_TOK}".into()),
            ..Default::default()
        };
        assert_eq!(
            template_userinfo.redacted_clone().url.as_deref(),
            Some("https://${env:RAW_TOK}@mcp.example.com/mcp#token=${env:FRAG_TOK}")
        );
    }

    /// Verifies positional connection strings and URLs with userinfo are redacted.
    #[test]
    fn redacted_clone_masks_positional_connection_strings() {
        let def = UpstreamDef {
            transport: TransportKind::Stdio,
            command: Some("npx".into()),
            args: vec![
                "-y".into(),
                "@modelcontextprotocol/server-postgres".into(),
                "postgres://db_user:test-pg-pass@127.0.0.1:5432/app".into(),
                "postgresql://db_user:${env:PG_PASS}@127.0.0.1:5432/app".into(),
                "mysql://root:test-mysql-pass@127.0.0.1:3306/shop".into(),
                "redis://:test-redis-pass@127.0.0.1:6379/0".into(),
                "mongodb+srv://mongo_user:test-mongo-pass@cluster.example.com/admin?authSource=admin"
                    .into(),
                "https://api_user:test-http-pass@api.example.com/v1?api_key=test-query-key&mode=ro"
                    .into(),
                "--dsn=postgres://app:test-dsn-pass@127.0.0.1:5432/core".into(),
            ],
            ..Default::default()
        };

        let redacted = def.redacted_clone();
        assert_eq!(
            redacted.args,
            vec![
                "-y",
                "@modelcontextprotocol/server-postgres",
                &format!("postgres://db_user:{REDACTED_MASK}@127.0.0.1:5432/app"),
                "postgresql://db_user:${env:PG_PASS}@127.0.0.1:5432/app",
                &format!("mysql://root:{REDACTED_MASK}@127.0.0.1:3306/shop"),
                &format!("redis://:{REDACTED_MASK}@127.0.0.1:6379/0"),
                &format!(
                    "mongodb+srv://mongo_user:{REDACTED_MASK}@cluster.example.com/admin?authSource={REDACTED_MASK}"
                ),
                &format!(
                    "https://api_user:{REDACTED_MASK}@api.example.com/v1?api_key={REDACTED_MASK}&mode=ro"
                ),
                &format!("--dsn=postgres://app:{REDACTED_MASK}@127.0.0.1:5432/core"),
            ]
        );
    }

    /// Verifies upstream icon validation, normalization, and fingerprint invariance.
    #[test]
    fn upstream_icon_validation_normalization_and_fingerprint_invariance() {
        let base = UpstreamDef {
            title: Some("Database".into()),
            description: Some("业务库查询服务".into()),
            icon: None,
            transport: TransportKind::Stdio,
            command: Some("npx".into()),
            args: vec!["-y".into(), "demo-db-mcp".into()],
            ..Default::default()
        };
        assert!(base.validate("db-mcp").is_ok());

        let base_cat_fp = base.catalog_fingerprint(Some("/repo/demo"));
        let base_run_fp = base.runtime_fingerprint(Some("/repo/demo"));

        let mut with_icon = base.clone();
        with_icon.icon = Some("database".into());
        assert!(with_icon.validate("db-mcp").is_ok());
        assert_eq!(
            with_icon.catalog_fingerprint(Some("/repo/demo")),
            base_cat_fp
        );
        assert_eq!(
            with_icon.runtime_fingerprint(Some("/repo/demo")),
            base_run_fp
        );

        let mut switched_icon = base.clone();
        switched_icon.icon = Some("git-branch-2".into());
        assert!(switched_icon.validate("db-mcp").is_ok());
        assert_eq!(
            switched_icon.catalog_fingerprint(Some("/repo/demo")),
            base_cat_fp
        );
        assert_eq!(
            switched_icon.runtime_fingerprint(Some("/repo/demo")),
            base_run_fp
        );

        // Blank strings deserialize to None and omit the field on serialization
        let blank_deser: UpstreamDef =
            serde_json::from_str(r#"{"transport":"stdio","command":"npx","icon":"   "}"#).unwrap();
        assert_eq!(blank_deser.icon, None);
        let serialized_none = serde_json::to_value(&blank_deser).unwrap();
        assert!(serialized_none.get("icon").is_none());

        // Reject invalid characters and oversized icon slugs
        for bad_icon in [
            "Database",
            "../evil",
            "<svg>",
            "icon_underscore",
            "-leading",
            "trailing-",
            "a12345678901234567890123456789012",
        ] {
            let mut bad = base.clone();
            bad.icon = Some(bad_icon.into());
            assert!(
                bad.validate("db-mcp").is_err(),
                "expected icon `{bad_icon}` to fail validation"
            );
        }
    }

    /// Verifies upstream UI-only note trimming, length bounds, and fingerprint invariance.
    #[test]
    fn upstream_note_validation_normalization_and_fingerprint_invariance() {
        let base = UpstreamDef {
            title: Some("Database".into()),
            description: Some("Service summary for MCP".into()),
            transport: TransportKind::Stdio,
            command: Some("npx".into()),
            args: vec!["-y".into(), "demo-db-mcp".into()],
            ..Default::default()
        };
        let base_cat_fp = base.catalog_fingerprint(Some("/repo/demo"));
        let base_run_fp = base.runtime_fingerprint(Some("/repo/demo"));

        // Note changes must never alter catalog or runtime fingerprints
        let mut with_note = base.clone();
        with_note.note = Some("内部测试环境备注".into());
        assert!(with_note.validate("db-mcp").is_ok());
        assert_eq!(
            with_note.catalog_fingerprint(Some("/repo/demo")),
            base_cat_fp
        );
        assert_eq!(
            with_note.runtime_fingerprint(Some("/repo/demo")),
            base_run_fp
        );

        // Blank note deserializes to None and omits field on serialization
        let blank_deser: UpstreamDef =
            serde_json::from_str(r#"{"transport":"stdio","command":"npx","note":"  \n\t "}"#)
                .unwrap();
        assert_eq!(blank_deser.note, None);
        let serialized_none = serde_json::to_value(&blank_deser).unwrap();
        assert!(serialized_none.get("note").is_none());

        // Trimmed note roundtrips and preserves exact 200-char Unicode boundary
        let exact_200 = "备".repeat(MAX_UPSTREAM_NOTE_CHARS);
        let padded_raw = serde_json::json!({
            "transport": "stdio",
            "command": "npx",
            "note": format!("  {exact_200}  "),
        });
        let parsed: UpstreamDef = serde_json::from_value(padded_raw).unwrap();
        assert_eq!(parsed.note.as_deref(), Some(exact_200.as_str()));
        assert!(parsed.validate("db-mcp").is_ok());

        // Over-limit note (> 200 Unicode scalar chars) fails validation
        let mut too_long = base;
        too_long.note = Some("备".repeat(MAX_UPSTREAM_NOTE_CHARS + 1));
        assert!(too_long.validate("db-mcp").is_err());
    }
}
