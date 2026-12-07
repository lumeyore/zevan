//! 集成测试配置与上游构造辅助函数

use std::{collections::BTreeMap, path::Path};

use indexmap::IndexMap;
use serde_json::Value;
use zevan_core::{
    CallStatus, EntryToken, ManagedRuntimeKind, ManagedUpstreamConfig, NewCallRecord,
    ProjectManifest, ShareScope, SleepPolicy, TransportKind, UpstreamDef,
};

/// 将路径统一转换为正斜杠字符串
pub(crate) fn path_posix(path: &Path) -> String {
    path.to_string_lossy().replace('\\', "/")
}

/// 构造测试用调用记录基线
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

/// 构造测试入口令牌定义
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

/// 构造基础 HTTP 上游定义
pub(crate) fn http_upstream(url: impl Into<String>, share: ShareScope) -> UpstreamDef {
    UpstreamDef {
        transport: TransportKind::Http,
        url: Some(url.into()),
        share: Some(share),
        startup_timeout_sec: Some(15),
        ..Default::default()
    }
}

/// 构造基础旧版 SSE 上游定义
pub(crate) fn sse_upstream(url: impl Into<String>, share: ShareScope) -> UpstreamDef {
    UpstreamDef {
        transport: TransportKind::Sse,
        url: Some(url.into()),
        share: Some(share),
        startup_timeout_sec: Some(15),
        ..Default::default()
    }
}

/// 构造基础 Node STDIO 上游定义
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

/// 构造基础托管 Node HTTP 上游定义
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

/// 构造项目清单
pub(crate) fn project_manifest(
    name: &str,
    root: &Path,
    upstreams: IndexMap<String, UpstreamDef>,
) -> ProjectManifest {
    ProjectManifest {
        name: name.into(),
        root: path_posix(root),
        upstreams,
        ..Default::default()
    }
}

/// 从上游列表响应中按 scope 与 name 读取状态字符串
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
