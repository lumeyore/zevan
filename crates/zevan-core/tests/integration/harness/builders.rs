//! Config and upstream definition builder helpers for integration tests.

use std::{collections::BTreeMap, path::Path};

use serde_json::Value;
use zevan_core::{
    CallStatus, EntryToken, ManagedRuntimeKind, ManagedUpstreamConfig, NewCallRecord,
    ProjectManifest, ShareScope, SleepPolicy, TransportKind, UpstreamDef,
};

/// Formats a path with forward slashes.
pub(crate) fn path_posix(path: &Path) -> String {
    path.to_string_lossy().replace('\\', "/")
}

/// Builds a baseline call audit record fixture.
pub(crate) fn test_call_record_base(status: CallStatus) -> NewCallRecord<'static> {
    NewCallRecord {
        session_id: "",
        project: "",
        agent: "",
        upstream: "",
        tool: "",
        duration_ms: 0,
        status,
        error: None,
        request_json: None,
        response_json: None,
        request_bytes: None,
        response_bytes: None,
        request_truncated: false,
        response_truncated: false,
    }
}

/// Builds a test entry token definition.
pub(crate) fn make_entry_token(
    name: &str,
    token: &str,
    agent: Option<&str>,
    client_kind: Option<&str>,
    color: Option<&str>,
) -> EntryToken {
    EntryToken {
        name: name.into(),
        token: token.into(),
        agent: agent.map(Into::into),
        client_kind: client_kind.map(Into::into),
        color: color.map(Into::into),
    }
}

/// Builds a basic remote HTTP upstream definition.
pub(crate) fn http_upstream(url: impl Into<String>, share: ShareScope) -> UpstreamDef {
    UpstreamDef {
        transport: TransportKind::Http,
        url: Some(url.into()),
        share: Some(share),
        startup_timeout_sec: Some(15),
        ..Default::default()
    }
}

/// Builds a basic legacy SSE upstream definition.
pub(crate) fn sse_upstream(url: impl Into<String>, share: ShareScope) -> UpstreamDef {
    UpstreamDef {
        transport: TransportKind::Sse,
        url: Some(url.into()),
        share: Some(share),
        startup_timeout_sec: Some(15),
        ..Default::default()
    }
}

/// Builds a basic Node STDIO upstream definition.
pub(crate) fn stdio_upstream(script: &Path, share: ShareScope) -> UpstreamDef {
    UpstreamDef {
        transport: TransportKind::Stdio,
        command: Some("node".into()),
        args: vec![path_posix(script)],
        share: Some(share),
        startup_timeout_sec: Some(15),
        ..Default::default()
    }
}

/// Builds a basic managed Node HTTP upstream definition.
pub(crate) fn managed_node_http_upstream(
    port: u16,
    script: &Path,
    sleep_policy: SleepPolicy,
    command_is_script: bool,
) -> UpstreamDef {
    let script_str = path_posix(script);
    let (command, args) = if command_is_script {
        (Some(script_str), Vec::new())
    } else {
        (Some("node".into()), vec![script_str])
    };
    UpstreamDef {
        transport: TransportKind::Http,
        url: Some(format!("http://127.0.0.1:{port}/mcp")),
        sleep_policy,
        idle_sleep_sec: 600,
        managed: Some(ManagedUpstreamConfig {
            enabled: true,
            runtime: ManagedRuntimeKind::Node,
            command,
            args,
            env: BTreeMap::from([
                ("TEST_PORT".into(), port.to_string()),
                ("SERVICE_DATA_DIR".into(), "${serviceDataDir}".into()),
            ]),
            ready_url: Some(format!("http://127.0.0.1:{port}/health")),
            start_timeout_sec: 15,
            stop_grace_sec: 2,
            ..Default::default()
        }),
        ..Default::default()
    }
}

/// Attaches a `selected` project scope binding to an upstream fixture.
pub(crate) fn with_selected(mut def: UpstreamDef, projects: &[&str]) -> UpstreamDef {
    def.project_scope = zevan_core::ProjectScope::selected(projects.iter().copied());
    def
}

/// Builds a project manifest fixture.
pub(crate) fn project_manifest(name: &str, root: &Path) -> ProjectManifest {
    ProjectManifest {
        name: name.into(),
        root: path_posix(root),
        ..Default::default()
    }
}

/// Looks up an upstream's status string by scope and name from a list response.
pub(crate) fn find_upstream_status(list: &Value, scope: &str, name: &str) -> String {
    list["items"]
        .as_array()
        .unwrap()
        .iter()
        .find(|it| it["scope"] == scope && it["name"] == name)
        .and_then(|it| it["status"].as_str())
        .unwrap_or("")
        .to_string()
}
