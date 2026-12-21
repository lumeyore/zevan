//! Sensitive credential detection and unified redaction across display, backup, and storage.

use std::collections::BTreeMap;

use crate::{
    config::{ManagedDockerConfig, ManagedUpstreamConfig, UpstreamDef},
    store::{MAX_CALL_PAYLOAD_BYTES, PreparedPayload, truncate_utf8_bytes},
};

pub(crate) use zevan_import::redact::{
    REDACTED_PLACEHOLDER, redact_args_with, redact_error_text, redact_url_with,
};
pub(crate) use zevan_import::redact::{is_sensitive_payload_key, redact_secret_map};

/// Mask string used for admin UI display redaction.
pub(crate) const DISPLAY_REDACTED_MASK: &str = "••••••••";
/// Placeholder string used for persisted payload redaction.
pub(crate) const PAYLOAD_REDACTED_VALUE: &str = "[REDACTED]";
/// Pre-truncation scan window for single strings (2x storage limit to cover boundary secrets).
const MAX_STRING_REDACT_WINDOW_BYTES: usize = MAX_CALL_PAYLOAD_BYTES * 2;

/// Redaction target mode for upstream definitions.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum UpstreamRedactMode {
    /// Redaction for admin UI list and detail views.
    Display,
    /// Redaction for configuration backup exports.
    Backup,
}

impl UpstreamRedactMode {
    fn mask(self) -> &'static str {
        match self {
            Self::Display => DISPLAY_REDACTED_MASK,
            Self::Backup => REDACTED_PLACEHOLDER,
        }
    }

    fn redact_map(self, map: &BTreeMap<String, String>) -> BTreeMap<String, String> {
        match self {
            Self::Display => redact_secret_map(map, DISPLAY_REDACTED_MASK, true),
            Self::Backup => map
                .iter()
                .map(|(k, v)| {
                    if v.is_empty() {
                        (k.clone(), String::new())
                    } else {
                        (k.clone(), REDACTED_PLACEHOLDER.to_string())
                    }
                })
                .collect(),
        }
    }
}

/// Redacts sensitive fields in a managed Docker sub-configuration.
pub(crate) fn redact_managed_docker_config(
    docker: &ManagedDockerConfig,
    mode: UpstreamRedactMode,
) -> ManagedDockerConfig {
    let ManagedDockerConfig {
        mode: docker_mode,
        container_name,
        image,
        ports,
        volumes,
        network_mode,
        extra_args,
        compose_files,
        compose_project,
        compose_env_file,
        compose_services,
    } = docker;
    ManagedDockerConfig {
        mode: *docker_mode,
        container_name: container_name.clone(),
        image: image.clone(),
        ports: ports.clone(),
        volumes: volumes.clone(),
        network_mode: network_mode.clone(),
        extra_args: redact_args_with(extra_args, mode.mask(), true),
        compose_files: compose_files.clone(),
        compose_project: compose_project.clone(),
        compose_env_file: compose_env_file.clone(),
        compose_services: compose_services.clone(),
    }
}

/// Redacts sensitive fields in a managed runtime configuration.
pub(crate) fn redact_managed_config(
    managed: &ManagedUpstreamConfig,
    mode: UpstreamRedactMode,
) -> ManagedUpstreamConfig {
    let ManagedUpstreamConfig {
        enabled,
        runtime,
        command,
        args,
        cwd,
        env,
        docker,
        ready_url,
        start_timeout_sec,
        stop_grace_sec,
        auto_restart,
        max_restarts,
    } = managed;
    ManagedUpstreamConfig {
        enabled: *enabled,
        runtime: *runtime,
        command: command.clone(),
        args: redact_args_with(args, mode.mask(), true),
        cwd: cwd.clone(),
        env: mode.redact_map(env),
        docker: docker
            .as_ref()
            .map(|d| redact_managed_docker_config(d, mode)),
        ready_url: ready_url
            .as_deref()
            .map(|u| redact_url_with(u, mode.mask(), false, true)),
        start_timeout_sec: *start_timeout_sec,
        stop_grace_sec: *stop_grace_sec,
        auto_restart: *auto_restart,
        max_restarts: *max_restarts,
    }
}

/// Redacts an upstream definition with exhaustive destructuring so new fields require explicit handling.
pub(crate) fn redact_upstream_def(def: &UpstreamDef, mode: UpstreamRedactMode) -> UpstreamDef {
    let UpstreamDef {
        title,
        description,
        icon,
        note,
        transport,
        command,
        args,
        env,
        cwd,
        url,
        headers,
        share,
        tools,
        agents,
        startup_timeout_sec,
        enabled,
        sleep_policy,
        idle_sleep_sec,
        managed,
        project_scope,
    } = def;
    UpstreamDef {
        title: title.clone(),
        description: description.clone(),
        icon: icon.clone(),
        note: note.clone(),
        transport: *transport,
        command: command.clone(),
        args: redact_args_with(args, mode.mask(), true),
        env: mode.redact_map(env),
        cwd: cwd.clone(),
        url: url
            .as_deref()
            .map(|u| redact_url_with(u, mode.mask(), false, true)),
        headers: mode.redact_map(headers),
        share: *share,
        tools: tools.clone(),
        agents: agents.clone(),
        startup_timeout_sec: *startup_timeout_sec,
        enabled: *enabled,
        sleep_policy: *sleep_policy,
        idle_sleep_sec: *idle_sleep_sec,
        managed: managed.as_ref().map(|m| redact_managed_config(m, mode)),
        project_scope: project_scope.clone(),
    }
}

/// Recursively redacts JSON payloads while bounding scan windows for oversized strings.
fn redact_and_bound_json_value(
    value: &mut serde_json::Value,
    extra_trimmed_bytes: &mut usize,
    any_pre_trimmed: &mut bool,
) {
    match value {
        serde_json::Value::Object(map) => {
            for (k, v) in map.iter_mut() {
                if is_sensitive_payload_key(k) {
                    *v = serde_json::Value::String(PAYLOAD_REDACTED_VALUE.to_string());
                } else {
                    redact_and_bound_json_value(v, extra_trimmed_bytes, any_pre_trimmed);
                }
            }
        }
        serde_json::Value::Array(items) => {
            for item in items.iter_mut() {
                redact_and_bound_json_value(item, extra_trimmed_bytes, any_pre_trimmed);
            }
        }
        serde_json::Value::String(s) => {
            if s.len() > MAX_STRING_REDACT_WINDOW_BYTES {
                let mut end = MAX_STRING_REDACT_WINDOW_BYTES;
                while end > 0 && !s.is_char_boundary(end) {
                    end -= 1;
                }
                *extra_trimmed_bytes = extra_trimmed_bytes.saturating_add(s.len() - end);
                *any_pre_trimmed = true;
                *s = redact_error_text(&s[..end]);
            } else {
                *s = redact_error_text(s);
            }
        }
        _ => {}
    }
}

/// Redacts a call payload in place and truncates it to the 32 KiB UTF-8 storage budget.
pub(crate) fn prepare_payload_for_storage(mut value: serde_json::Value) -> Option<PreparedPayload> {
    let mut extra_trimmed_bytes = 0usize;
    let mut any_pre_trimmed = false;
    redact_and_bound_json_value(&mut value, &mut extra_trimmed_bytes, &mut any_pre_trimmed);
    let serialized = serde_json::to_string(&value).ok()?;
    let original_bytes = serialized.len().saturating_add(extra_trimmed_bytes) as i64;
    let (json, cut_truncated) = truncate_utf8_bytes(&serialized, MAX_CALL_PAYLOAD_BYTES);
    Some(PreparedPayload {
        json,
        original_bytes,
        truncated: cut_truncated || any_pre_trimmed,
    })
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;
    use crate::store::{CallFilter, CallStatus, NewCallRecord, ZevanStore};

    #[test]
    fn redact_and_truncate_utf8_payload_safely() {
        let raw = json!({
            "query": "你好世界",
            "apiKey": "test-secret-123",
            "nested": {
                "Authorization": "Bearer abc",
                "x-api-key": "k-999",
                "password": "p1",
                "passwd": "p2",
                "clientSecret": "sec",
                "Cookie": "sid=1",
                "credentials": { "private_key": "pem" },
                "access_token": "tok-1",
                "max_tokens": 2048,
                "progress_token": "prog-42",
                "pwd": "p3",
                "pat": "ghp_pat_val",
                "jwt": "eyJ.jwt.val",
                "auth.jwt": "eyJ.dot.jwt",
                "db.pwd": "dot-pwd"
            },
            "items": [{ "token": "t-in-arr", "label": "keep" }]
        });
        let prepared = prepare_payload_for_storage(raw).unwrap();
        assert!(!prepared.truncated);
        let parsed: serde_json::Value = serde_json::from_str(&prepared.json).unwrap();
        assert_eq!(parsed["query"], "你好世界");
        assert_eq!(parsed["apiKey"], PAYLOAD_REDACTED_VALUE);
        assert_eq!(parsed["nested"]["Authorization"], PAYLOAD_REDACTED_VALUE);
        assert_eq!(parsed["nested"]["x-api-key"], PAYLOAD_REDACTED_VALUE);
        assert_eq!(parsed["nested"]["password"], PAYLOAD_REDACTED_VALUE);
        assert_eq!(parsed["nested"]["passwd"], PAYLOAD_REDACTED_VALUE);
        assert_eq!(parsed["nested"]["clientSecret"], PAYLOAD_REDACTED_VALUE);
        assert_eq!(parsed["nested"]["Cookie"], PAYLOAD_REDACTED_VALUE);
        assert_eq!(parsed["nested"]["credentials"], PAYLOAD_REDACTED_VALUE);
        assert_eq!(parsed["nested"]["access_token"], PAYLOAD_REDACTED_VALUE);
        assert_eq!(parsed["nested"]["max_tokens"], 2048);
        assert_eq!(parsed["nested"]["progress_token"], "prog-42");
        assert_eq!(parsed["nested"]["pwd"], PAYLOAD_REDACTED_VALUE);
        assert_eq!(parsed["nested"]["pat"], PAYLOAD_REDACTED_VALUE);
        assert_eq!(parsed["nested"]["jwt"], PAYLOAD_REDACTED_VALUE);
        assert_eq!(parsed["nested"]["auth.jwt"], PAYLOAD_REDACTED_VALUE);
        assert_eq!(parsed["nested"]["db.pwd"], PAYLOAD_REDACTED_VALUE);
        assert_eq!(parsed["items"][0]["token"], PAYLOAD_REDACTED_VALUE);
        assert_eq!(parsed["items"][0]["label"], "keep");

        let embedded = json!({
            "url": "https://user:raw_url_pw@api.example.com/v1?api_key=raw_q_key",
            "dsn": "jdbc:sqlserver://host:1433;databaseName=db;password=raw_dsn_pw",
            "content": [
                {
                    "type": "text",
                    "text": "Upstream failed: Authorization: Bearer raw_bearer_tok, sk-proj-rawkey123456, Cookie: theme=dark; JSESSIONID=raw_sid_88"
                }
            ]
        });
        let prep_embedded = prepare_payload_for_storage(embedded).unwrap();
        for secret in [
            "raw_url_pw",
            "raw_q_key",
            "raw_dsn_pw",
            "raw_bearer_tok",
            "sk-proj-rawkey123456",
            "raw_sid_88",
        ] {
            assert!(
                !prep_embedded.json.contains(secret),
                "payload leaked `{secret}`: {}",
                prep_embedded.json
            );
        }
        let parsed_embedded: serde_json::Value = serde_json::from_str(&prep_embedded.json).unwrap();
        assert_eq!(
            parsed_embedded["url"],
            "https://<REDACTED>@api.example.com/v1?api_key=<REDACTED>"
        );
        assert_eq!(
            parsed_embedded["dsn"],
            "jdbc:sqlserver://host:1433;databaseName=db;password=<REDACTED>"
        );

        let big_text = "中文测试🚀".repeat(4000);
        let big_payload = json!({ "content": big_text });
        let trunc = prepare_payload_for_storage(big_payload).unwrap();
        assert!(trunc.truncated);
        assert!(trunc.original_bytes as usize > MAX_CALL_PAYLOAD_BYTES);
        assert!(trunc.json.len() <= MAX_CALL_PAYLOAD_BYTES);
        assert!(std::str::from_utf8(trunc.json.as_bytes()).is_ok());

        // Pre-truncation still redacts secrets inside the boundary window and preserves original byte length
        let boundary_secret = format!(
            "{} Authorization: Bearer sk-boundary-secret-99999999 {}",
            "a".repeat(MAX_CALL_PAYLOAD_BYTES - 48),
            "b".repeat(MAX_CALL_PAYLOAD_BYTES * 3)
        );
        let huge = prepare_payload_for_storage(json!({ "text": boundary_secret })).unwrap();
        assert!(huge.truncated);
        assert!(huge.original_bytes as usize >= MAX_CALL_PAYLOAD_BYTES * 4 - 64);
        assert!(!huge.json.contains("sk-boundary-secret-99999999"));
        assert!(huge.json.contains("<REDACTED>"));
    }

    #[test]
    fn caller_redacts_url_credentials_before_record_call() {
        let dir = tempfile::tempdir().unwrap();
        let store = ZevanStore::open(&dir.path().join("zevan.db")).unwrap();

        let raw_err = "error sending request for url (https://usr:test-secret-pwd@mcp.example.com/mcp?key=test-secret-key&x=demo_x)";
        let redacted = redact_error_text(raw_err);
        store
            .record_call(&NewCallRecord {
                session_id: "s-red",
                project: "",
                agent: "claude-code",
                upstream: "remote",
                tool: "ping",
                duration_ms: 5,
                error: Some(&redacted),
                ..NewCallRecord::for_test(CallStatus::Failed)
            })
            .unwrap();

        let rows = store.query_calls(&CallFilter::default()).unwrap();
        let saved = rows[0].error.as_deref().unwrap_or("");
        assert!(saved.contains("<REDACTED>"));
        for secret in ["test-secret-pwd", "test-secret-key", "demo_x"] {
            assert!(
                !saved.contains(secret),
                "db error leaked `{secret}`: {saved}"
            );
        }
    }
}
