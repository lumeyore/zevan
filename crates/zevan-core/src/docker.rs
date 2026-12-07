//! 本机 Docker Engine API 直连客户端（Windows 命名管道 / Unix Socket）

mod http;

use std::{collections::BTreeMap, net::SocketAddrV4, time::Duration};

use chrono::DateTime;
use serde::Serialize;
use serde_json::{Value, json};

#[cfg(test)]
use self::http::parse_http11_response;
use self::http::{
    encode_path_segment, encode_query_value, format_docker_api_error, send_http11_over_stream,
};
use crate::{config::sha256_hex, redact::redact_error_text};

#[cfg(windows)]
pub(crate) const DEFAULT_DOCKER_ENDPOINT: &str = r"\\.\pipe\docker_engine";

#[cfg(not(windows))]
pub(crate) const DEFAULT_DOCKER_ENDPOINT: &str = "/var/run/docker.sock";

const DOCKER_HTTP_TIMEOUT: Duration = Duration::from_secs(12);
const DOCKER_STATS_TIMEOUT: Duration = Duration::from_secs(3);

/// Docker Engine 连通探活信息
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DockerEngineInfo {
    pub endpoint: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub api_version: Option<String>,
}

/// Docker 容器运行状态摘要
#[derive(Debug, Clone)]
pub struct DockerContainerState {
    pub id: String,
    pub name: String,
    pub running: bool,
    pub status: String,
    /// 容器主进程在 Docker 守护进程命名空间内的 PID（非 Linux 宿主位于 VM 内，不可喂给宿主 OpenProcess）
    pub pid: Option<u32>,
    pub labels: BTreeMap<String, String>,
}

/// Docker 容器列表条目摘要
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DockerContainerSummary {
    pub id: String,
    pub name: String,
    pub running: bool,
    pub state: String,
    pub status: String,
    pub published_ports: Vec<u16>,
    pub service: Option<String>,
}

/// 创建托管容器所需规格
#[derive(Debug, Clone)]
pub struct DockerCreateSpec {
    pub container_name: String,
    pub image: String,
    pub env: BTreeMap<String, String>,
    pub ports: Vec<String>,
    pub volumes: Vec<String>,
    pub network_mode: Option<String>,
    pub cmd: Vec<String>,
    pub service_label: String,
    pub spec_hash: String,
}

impl DockerCreateSpec {
    /// 按容器核心配置计算确定性规格哈希
    pub fn compute_spec_hash(
        image: &str,
        env: &BTreeMap<String, String>,
        ports: &[String],
        volumes: &[String],
        network_mode: Option<&str>,
        cmd: &[String],
    ) -> String {
        let payload = json!({
            "image": image,
            "env": env,
            "ports": ports,
            "volumes": volumes,
            "networkMode": network_mode.unwrap_or(""),
            "cmd": cmd,
        });
        let bytes = serde_json::to_vec(&payload).unwrap_or_default();
        sha256_hex(&bytes)
    }
}

/// 带可选纳秒级时间戳的 Docker 日志条目
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DockerTimestampedLogLine {
    pub stream: DockerLogStream,
    pub timestamp: Option<(i64, u32)>,
    pub line: String,
}

/// Docker 日志流通道类型
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DockerLogStream {
    Stdout,
    Stderr,
}

/// 本机 Docker Engine 直连客户端
#[derive(Debug, Clone)]
pub struct DockerClient {
    endpoint: String,
}

impl DockerClient {
    /// 构造默认本机 Docker Engine 客户端
    pub fn default_local() -> Self {
        #[cfg(not(windows))]
        if let Ok(raw) = std::env::var("DOCKER_HOST")
            && let Some(path) = raw.trim().strip_prefix("unix://")
            && !path.is_empty()
        {
            return Self {
                endpoint: path.to_string(),
            };
        }
        Self {
            endpoint: DEFAULT_DOCKER_ENDPOINT.to_string(),
        }
    }

    /// 构造指向指定本地端点的 Docker Engine 客户端
    pub fn with_endpoint(endpoint: impl Into<String>) -> Self {
        Self {
            endpoint: endpoint.into(),
        }
    }

    /// 返回当前连接的底层端点描述
    pub fn endpoint(&self) -> &str {
        &self.endpoint
    }

    /// 探活本机 Docker Engine 并读取版本信息
    pub async fn ping(&self) -> Result<DockerEngineInfo, String> {
        let (status, body) = self.request("GET", "/_ping", None).await?;
        if status != 200 {
            let detail = String::from_utf8_lossy(&body);
            return Err(format!(
                "Docker Engine 探活失败（HTTP {status}）: {}",
                redact_error_text(detail.trim())
            ));
        }
        let mut version = None;
        let mut api_version = None;
        if let Ok((200, ver_body)) = self.request("GET", "/version", None).await
            && let Ok(val) = serde_json::from_slice::<Value>(&ver_body)
        {
            version = val.get("Version").and_then(Value::as_str).map(String::from);
            api_version = val
                .get("ApiVersion")
                .and_then(Value::as_str)
                .map(String::from);
        }
        Ok(DockerEngineInfo {
            endpoint: self.endpoint.clone(),
            version,
            api_version,
        })
    }

    /// 查询指定容器状态，容器不存在时返回 `Ok(None)`
    pub async fn inspect_container(
        &self,
        container_name: &str,
    ) -> Result<Option<DockerContainerState>, String> {
        let encoded = encode_path_segment(container_name);
        let path = format!("/containers/{encoded}/json");
        let (status, body) = self.request("GET", &path, None).await?;
        if status == 404 {
            return Ok(None);
        }
        if status != 200 {
            return Err(format_docker_api_error(status, &body, "查询容器状态失败"));
        }
        let val: Value = serde_json::from_slice(&body)
            .map_err(|e| format!("解析 Docker 容器状态 JSON 失败: {e}"))?;
        let id = val
            .get("Id")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        let name = val
            .get("Name")
            .and_then(Value::as_str)
            .unwrap_or(container_name)
            .trim_start_matches('/')
            .to_string();
        let running = val
            .pointer("/State/Running")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let status_text = val
            .pointer("/State/Status")
            .and_then(Value::as_str)
            .unwrap_or("unknown")
            .to_string();
        let pid = val
            .pointer("/State/Pid")
            .and_then(Value::as_u64)
            .filter(|&p| p > 0)
            .and_then(|p| u32::try_from(p).ok());
        let labels = val
            .pointer("/Config/Labels")
            .and_then(Value::as_object)
            .map(|obj| {
                obj.iter()
                    .filter_map(|(k, v)| v.as_str().map(|s| (k.clone(), s.to_string())))
                    .collect::<BTreeMap<_, _>>()
            })
            .unwrap_or_default();
        Ok(Some(DockerContainerState {
            id,
            name,
            running,
            status: status_text,
            pid,
            labels,
        }))
    }

    /// 创建托管容器并挂载数据卷与端口映射
    pub async fn create_container(&self, spec: &DockerCreateSpec) -> Result<String, String> {
        let encoded = encode_query_value(&spec.container_name);
        let path = format!("/containers/create?name={encoded}");
        let payload = build_create_container_payload(spec)?;
        let body =
            serde_json::to_vec(&payload).map_err(|e| format!("序列化容器创建请求失败: {e}"))?;
        let (status, resp_body) = self.request("POST", &path, Some(&body)).await?;
        if status != 201 && status != 200 {
            return Err(format_docker_api_error(status, &resp_body, "创建容器失败"));
        }
        let id = serde_json::from_slice::<Value>(&resp_body)
            .ok()
            .and_then(|v| v.get("Id").and_then(Value::as_str).map(String::from))
            .unwrap_or_else(|| spec.container_name.clone());
        Ok(id)
    }

    /// 启动已有容器，已运行时幂等成功
    pub async fn start_container(&self, container_name: &str) -> Result<(), String> {
        let encoded = encode_path_segment(container_name);
        let path = format!("/containers/{encoded}/start");
        let (status, body) = self.request("POST", &path, None).await?;
        if status == 204 || status == 304 || status == 200 {
            return Ok(());
        }
        Err(format_docker_api_error(status, &body, "启动容器失败"))
    }

    /// 优雅停止容器，保留容器实例与挂载数据卷
    pub async fn stop_container(&self, container_name: &str, grace_sec: u64) -> Result<(), String> {
        let encoded = encode_path_segment(container_name);
        let t = grace_sec.clamp(1, 120);
        let path = format!("/containers/{encoded}/stop?t={t}");
        let timeout = Duration::from_secs(t.saturating_add(10));
        let (status, body) = self
            .request_with_timeout("POST", &path, None, timeout)
            .await?;
        if status == 204 || status == 304 || status == 404 || status == 200 {
            return Ok(());
        }
        Err(format_docker_api_error(status, &body, "停止容器失败"))
    }

    /// 移除托管模式容器，严禁在 `attach` 模式路径调用
    pub async fn remove_container(&self, container_name: &str, force: bool) -> Result<(), String> {
        let encoded = encode_path_segment(container_name);
        let force_flag = usize::from(force);
        let path = format!("/containers/{encoded}?force={force_flag}");
        let (status, body) = self.request("DELETE", &path, None).await?;
        if status == 204 || status == 200 || status == 404 {
            return Ok(());
        }
        Err(format_docker_api_error(status, &body, "移除容器失败"))
    }

    /// 拉取指定起始时间戳后的容器标准输出与错误日志并解析纳秒时间戳
    pub async fn fetch_logs_since(
        &self,
        container_name: &str,
        since_unix_sec: i64,
        tail: usize,
    ) -> Result<Vec<DockerTimestampedLogLine>, String> {
        let encoded = encode_path_segment(container_name);
        let path = format!(
            "/containers/{encoded}/logs?stdout=1&stderr=1&timestamps=1&since={}&tail={}",
            since_unix_sec.max(0),
            tail.clamp(1, 500)
        );
        let (status, body) = self.request("GET", &path, None).await?;
        if status != 200 {
            return Err(format_docker_api_error(status, &body, "读取容器日志失败"));
        }
        Ok(decode_docker_log_stream(&body)
            .into_iter()
            .map(|(stream, raw_line)| parse_docker_timestamped_line(stream, &raw_line))
            .collect())
    }

    /// 按 Compose 项目标签列出容器列表摘要
    pub async fn list_compose_containers(
        &self,
        project: &str,
    ) -> Result<Vec<DockerContainerSummary>, String> {
        let filter_json = serde_json::to_string(&json!({
            "label": [format!("com.docker.compose.project={project}")]
        }))
        .map_err(|e| format!("序列化 Compose 容器过滤条件失败: {e}"))?;
        let encoded_filters = encode_query_value(&filter_json);
        let path = format!("/containers/json?all=1&filters={encoded_filters}");
        let (status, body) = self.request("GET", &path, None).await?;
        if status != 200 {
            return Err(format_docker_api_error(
                status,
                &body,
                "查询 Compose 容器列表失败",
            ));
        }
        parse_compose_containers_json(&body)
    }

    /// 读取容器实时工作集内存字节数（cgroup v2 减 `inactive_file`，cgroup v1 减 `cache`）
    pub async fn container_memory_bytes(
        &self,
        container_id_or_name: &str,
    ) -> Result<Option<u64>, String> {
        let encoded = encode_path_segment(container_id_or_name);
        let one_shot_path = format!("/containers/{encoded}/stats?stream=false&one-shot=true");
        let (status, body) = {
            let (st, b) = self
                .request_with_timeout("GET", &one_shot_path, None, DOCKER_STATS_TIMEOUT)
                .await?;
            if st == 404 {
                return Ok(None);
            }
            if (200..300).contains(&st) {
                (st, b)
            } else {
                let fallback_path = format!("/containers/{encoded}/stats?stream=false");
                self.request_with_timeout("GET", &fallback_path, None, DOCKER_STATS_TIMEOUT)
                    .await?
            }
        };
        if status == 404 {
            return Ok(None);
        }
        if !(200..300).contains(&status) {
            return Err(format_docker_api_error(
                status,
                &body,
                "读取 Docker 容器内存统计失败",
            ));
        }
        let val: Value = serde_json::from_slice(&body)
            .map_err(|e| format!("解析 Docker 容器内存统计 JSON 失败: {e}"))?;
        Ok(extract_container_memory_bytes(&val))
    }

    /// 通过平台原生通道发送单次 HTTP/1.1 请求
    async fn request(
        &self,
        method: &str,
        path: &str,
        body: Option<&[u8]>,
    ) -> Result<(u16, Vec<u8>), String> {
        self.request_with_timeout(method, path, body, DOCKER_HTTP_TIMEOUT)
            .await
    }

    /// 通过指定超时时长发送单次 HTTP/1.1 请求
    async fn request_with_timeout(
        &self,
        method: &str,
        path: &str,
        body: Option<&[u8]>,
        timeout: Duration,
    ) -> Result<(u16, Vec<u8>), String> {
        tokio::time::timeout(timeout, self.request_inner(method, path, body))
            .await
            .map_err(|_| {
                format!(
                    "连接本机 Docker Engine 超时（>{}s，端点 {}）",
                    timeout.as_secs().max(1),
                    self.endpoint
                )
            })?
    }

    async fn request_inner(
        &self,
        method: &str,
        path: &str,
        body: Option<&[u8]>,
    ) -> Result<(u16, Vec<u8>), String> {
        if let Some(addr_str) = self.endpoint.strip_prefix("http://") {
            let addr: SocketAddrV4 = addr_str
                .trim_end_matches('/')
                .parse()
                .map_err(|e| format!("非法本机回环 Docker HTTP 端点 `{}`: {e}", self.endpoint))?;
            if !addr.ip().is_loopback() {
                return Err(format!(
                    "安全限制：Docker HTTP 端点仅允许本机 127.0.0.1 回环地址（{}）",
                    self.endpoint
                ));
            }
            let stream = tokio::net::TcpStream::connect(addr).await.map_err(|err| {
                format!("无法连接本机 Docker HTTP 端点 `{}`: {err}", self.endpoint)
            })?;
            return send_http11_over_stream(stream, method, path, body).await;
        }
        self.request_native_socket(method, path, body).await
    }

    #[cfg(windows)]
    async fn request_native_socket(
        &self,
        method: &str,
        path: &str,
        body: Option<&[u8]>,
    ) -> Result<(u16, Vec<u8>), String> {
        use tokio::net::windows::named_pipe::ClientOptions;

        const ERROR_PIPE_BUSY: i32 = 231;
        let mut retries = 0u8;
        let stream = loop {
            match ClientOptions::new().open(&self.endpoint) {
                Ok(client) => break client,
                Err(err) if err.raw_os_error() == Some(ERROR_PIPE_BUSY) && retries < 20 => {
                    retries += 1;
                    tokio::time::sleep(Duration::from_millis(50)).await;
                }
                Err(err) => {
                    return Err(format!(
                        "无法连接本机 Docker Engine（请确认 Docker Desktop 已启动，管道 {}）: {err}",
                        self.endpoint
                    ));
                }
            }
        };
        send_http11_over_stream(stream, method, path, body).await
    }

    #[cfg(not(windows))]
    async fn request_native_socket(
        &self,
        method: &str,
        path: &str,
        body: Option<&[u8]>,
    ) -> Result<(u16, Vec<u8>), String> {
        let stream = tokio::net::UnixStream::connect(&self.endpoint)
            .await
            .map_err(|err| {
                format!(
                    "无法连接本机 Docker Engine（请确认 dockerd 已启动，套接字 {}）: {err}",
                    self.endpoint
                )
            })?;
        send_http11_over_stream(stream, method, path, body).await
    }
}

/// 组装 Docker 容器创建 JSON 载荷
pub(crate) fn build_create_container_payload(spec: &DockerCreateSpec) -> Result<Value, String> {
    let mut env_list: Vec<String> = spec.env.iter().map(|(k, v)| format!("{k}={v}")).collect();
    env_list.sort();

    let mut exposed_ports = serde_json::Map::new();
    let mut port_bindings = serde_json::Map::new();
    for raw_port in &spec.ports {
        let trimmed = raw_port.trim();
        if trimmed.is_empty() {
            continue;
        }
        let parsed = parse_docker_port_spec(trimmed)?;
        exposed_ports.insert(parsed.container_port.clone(), json!({}));
        let entry = port_bindings
            .entry(parsed.container_port)
            .or_insert_with(|| Value::Array(Vec::new()));
        if let Some(arr) = entry.as_array_mut() {
            arr.push(json!({
                "HostIp": parsed.host_ip,
                "HostPort": parsed.host_port,
            }));
        }
    }

    let binds: Vec<String> = spec
        .volumes
        .iter()
        .map(|v| v.trim())
        .filter(|v| !v.is_empty())
        .map(String::from)
        .collect();

    let mut host_config = serde_json::Map::new();
    if !binds.is_empty() {
        host_config.insert("Binds".into(), json!(binds));
    }
    if !port_bindings.is_empty() {
        host_config.insert("PortBindings".into(), Value::Object(port_bindings));
    }
    if let Some(ref net_mode) = spec.network_mode
        && !net_mode.trim().is_empty()
    {
        host_config.insert("NetworkMode".into(), json!(net_mode.trim()));
    }

    let mut labels = serde_json::Map::new();
    labels.insert("zevan.managed".into(), json!("true"));
    labels.insert("zevan.service".into(), json!(spec.service_label));
    if !spec.spec_hash.is_empty() {
        labels.insert("zevan.spec_hash".into(), json!(spec.spec_hash));
    }

    let mut root = serde_json::Map::new();
    root.insert("Image".into(), json!(spec.image));
    if !env_list.is_empty() {
        root.insert("Env".into(), json!(env_list));
    }
    if !spec.cmd.is_empty() {
        root.insert("Cmd".into(), json!(spec.cmd));
    }
    if !exposed_ports.is_empty() {
        root.insert("ExposedPorts".into(), Value::Object(exposed_ports));
    }
    root.insert("Labels".into(), Value::Object(labels));
    root.insert("HostConfig".into(), Value::Object(host_config));
    Ok(Value::Object(root))
}

/// 解析后的单条 Docker 端口映射
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct ParsedDockerPort {
    pub host_ip: String,
    pub host_port: String,
    pub container_port: String,
}

/// 解析 `[hostIp:]hostPort:containerPort[/proto]` 端口映射文本
pub(crate) fn parse_docker_port_spec(raw: &str) -> Result<ParsedDockerPort, String> {
    let trimmed = raw.trim();
    let parts: Vec<&str> = trimmed.split(':').collect();
    let (host_ip, host_port, container_raw) = match parts.as_slice() {
        [hp, cp] => ("127.0.0.1".to_string(), hp.trim().to_string(), cp.trim()),
        [ip, hp, cp] => {
            let ip_val = ip.trim();
            let resolved_ip = if ip_val.is_empty() {
                "127.0.0.1"
            } else {
                ip_val
            };
            (resolved_ip.to_string(), hp.trim().to_string(), cp.trim())
        }
        _ => {
            return Err(format!(
                "Docker 端口映射格式非法 `{raw}`，请使用 hostPort:containerPort 或 127.0.0.1:hostPort:containerPort"
            ));
        }
    };

    let parsed_host_port = host_port
        .parse::<u16>()
        .ok()
        .filter(|&p| p >= 1)
        .ok_or_else(|| format!("Docker 宿主机端口非法 `{host_port}`，必须在 1..=65535 之间"))?;
    let (container_port_str, proto_str) = if let Some((p, proto)) = container_raw.split_once('/') {
        if proto.contains('/') {
            return Err(format!("Docker 容器端口协议格式非法 `{container_raw}`"));
        }
        (p.trim(), proto.trim())
    } else {
        (container_raw, "tcp")
    };
    let parsed_container_port = container_port_str
        .parse::<u16>()
        .ok()
        .filter(|&p| p >= 1)
        .ok_or_else(|| {
            format!("Docker 容器端口非法 `{container_port_str}`，必须在 1..=65535 之间")
        })?;
    let proto_lower = proto_str.to_ascii_lowercase();
    if !matches!(proto_lower.as_str(), "tcp" | "udp" | "sctp") {
        return Err(format!(
            "Docker 容器端口协议非法 `{proto_str}`，仅支持 tcp、udp 或 sctp"
        ));
    }
    let container_port = format!("{parsed_container_port}/{proto_lower}");
    Ok(ParsedDockerPort {
        host_ip,
        host_port: parsed_host_port.to_string(),
        container_port,
    })
}

/// 解码 Docker 多路复用日志字节流
pub(crate) fn decode_docker_log_stream(bytes: &[u8]) -> Vec<(DockerLogStream, String)> {
    let mut out = Vec::new();
    let mut cursor = 0usize;
    let mut parsed_multiplex = false;

    while cursor + 8 <= bytes.len() {
        let stream_type = bytes[cursor];
        let reserved_zero =
            bytes[cursor + 1] == 0 && bytes[cursor + 2] == 0 && bytes[cursor + 3] == 0;
        if !matches!(stream_type, 1 | 2) || !reserved_zero {
            break;
        }
        let frame_len = u32::from_be_bytes([
            bytes[cursor + 4],
            bytes[cursor + 5],
            bytes[cursor + 6],
            bytes[cursor + 7],
        ]) as usize;
        let payload_start = cursor + 8;
        let payload_end = payload_start.saturating_add(frame_len);
        if payload_end > bytes.len() {
            break;
        }
        parsed_multiplex = true;
        let stream = if stream_type == 2 {
            DockerLogStream::Stderr
        } else {
            DockerLogStream::Stdout
        };
        let chunk = String::from_utf8_lossy(&bytes[payload_start..payload_end]);
        for line in chunk.lines() {
            let trimmed = line.trim_end_matches('\r');
            if !trimmed.is_empty() {
                out.push((stream, trimmed.to_string()));
            }
        }
        cursor = payload_end;
    }

    if !parsed_multiplex && !bytes.is_empty() {
        let fallback = String::from_utf8_lossy(bytes);
        for line in fallback.lines() {
            let trimmed = line.trim_end_matches('\r');
            if !trimmed.is_empty() {
                out.push((DockerLogStream::Stdout, trimmed.to_string()));
            }
        }
    }

    out
}

/// 解析 Docker `/containers/json` 列表响应
pub(crate) fn parse_compose_containers_json(
    body: &[u8],
) -> Result<Vec<DockerContainerSummary>, String> {
    let items: Vec<Value> =
        serde_json::from_slice(body).map_err(|e| format!("解析 Docker 容器列表 JSON 失败: {e}"))?;
    let mut out = Vec::with_capacity(items.len());
    for item in items {
        let id = item
            .get("Id")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        if id.is_empty() {
            continue;
        }
        let name = item
            .get("Names")
            .and_then(Value::as_array)
            .and_then(|arr| arr.first())
            .and_then(Value::as_str)
            .unwrap_or(&id)
            .trim_start_matches('/')
            .to_string();
        let state = item
            .get("State")
            .and_then(Value::as_str)
            .unwrap_or("unknown")
            .to_string();
        let running = state.eq_ignore_ascii_case("running");
        let status = item
            .get("Status")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        let mut published_ports = Vec::new();
        if let Some(ports) = item.get("Ports").and_then(Value::as_array) {
            for p in ports {
                if let Some(pub_port) = p
                    .get("PublicPort")
                    .and_then(Value::as_u64)
                    .and_then(|v| u16::try_from(v).ok())
                    .filter(|&port| port > 0)
                    && !published_ports.contains(&pub_port)
                {
                    published_ports.push(pub_port);
                }
            }
        }
        let service = item
            .pointer("/Labels/com.docker.compose.service")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(String::from);
        out.push(DockerContainerSummary {
            id,
            name,
            running,
            state,
            status,
            published_ports,
            service,
        });
    }
    Ok(out)
}

/// 按 Docker CLI 口径从 stats JSON 提取容器工作集内存字节数
pub(crate) fn extract_container_memory_bytes(stats: &Value) -> Option<u64> {
    let mem_stats = stats.get("memory_stats")?.as_object()?;
    let usage = mem_stats.get("usage").and_then(Value::as_u64)?;
    let limit = mem_stats.get("limit").and_then(Value::as_u64).unwrap_or(0);
    if usage == 0 && limit == 0 {
        return None;
    }
    let inner_stats = mem_stats.get("stats").and_then(Value::as_object);
    let reclaimable = inner_stats
        .and_then(|s| s.get("inactive_file").and_then(Value::as_u64))
        .or_else(|| inner_stats.and_then(|s| s.get("cache").and_then(Value::as_u64)))
        .unwrap_or(0);
    Some(usage.saturating_sub(reclaimable))
}

/// 解析 Docker `timestamps=1` 返回行首的 RFC 3339 纳秒时间戳
pub(crate) fn parse_docker_timestamped_line(
    stream: DockerLogStream,
    raw_line: &str,
) -> DockerTimestampedLogLine {
    if let Some((ts_part, rest)) = raw_line.split_once(' ')
        && let Ok(dt) = DateTime::parse_from_rfc3339(ts_part)
    {
        return DockerTimestampedLogLine {
            stream,
            timestamp: Some((dt.timestamp(), dt.timestamp_subsec_nanos())),
            line: rest.to_string(),
        };
    }
    DockerTimestampedLogLine {
        stream,
        timestamp: None,
        line: raw_line.to_string(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_docker_ports_chunked_http_and_multiplexed_logs() {
        let p1 = parse_docker_port_spec("8080:3000").unwrap();
        assert_eq!(p1.host_ip, "127.0.0.1");
        assert_eq!(p1.host_port, "8080");
        assert_eq!(p1.container_port, "3000/tcp");

        let p2 = parse_docker_port_spec("127.0.0.1:9001:9001/udp").unwrap();
        assert_eq!(p2.container_port, "9001/udp");
        assert!(parse_docker_port_spec("invalid").is_err());

        let chunked_raw = b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n5\r\nhello\r\n6\r\n world\r\n0\r\n\r\n";
        let (st, body) = parse_http11_response(chunked_raw).unwrap();
        assert_eq!(st, 200);
        assert_eq!(body, b"hello world");

        let mut frame = Vec::new();
        frame.extend_from_slice(&[1, 0, 0, 0, 0, 0, 0, 6]);
        frame.extend_from_slice(b"out-1\n");
        frame.extend_from_slice(&[2, 0, 0, 0, 0, 0, 0, 6]);
        frame.extend_from_slice(b"err-1\n");
        let decoded = decode_docker_log_stream(&frame);
        assert_eq!(
            decoded,
            vec![
                (DockerLogStream::Stdout, "out-1".to_string()),
                (DockerLogStream::Stderr, "err-1".to_string()),
            ]
        );
    }

    #[test]
    fn rejects_invalid_docker_ports_encodes_path_rfc3986_and_builds_spec_hash_payload() {
        // P1-03 严格校验容器端口与协议枚举
        assert!(parse_docker_port_spec("8080:abc/xyz").is_err());
        assert!(parse_docker_port_spec("8080:0/tcp").is_err());
        assert!(parse_docker_port_spec("0:3000/tcp").is_err());
        assert!(parse_docker_port_spec("8080:65536/tcp").is_err());
        assert!(parse_docker_port_spec("8080:3000/icmp").is_err());
        let p_sctp = parse_docker_port_spec("8080:3000/SCTP").unwrap();
        assert_eq!(p_sctp.container_port, "3000/sctp");

        // P1-03 路径段按 RFC 3986 编码空格为 %20
        assert_eq!(
            encode_path_segment("my container/a b"),
            "my%20container%2Fa%20b"
        );

        // P0-03 / P0-04 验证容器创建载荷包含 managed 标签、spec_hash、NetworkMode 与 Cmd
        let env = BTreeMap::from([("DEMO_FLAG".into(), "1".into())]);
        let ports = vec!["18080:8080/tcp".into()];
        let volumes = vec!["/tmp/data:/data".into()];
        let cmd = vec!["--port".into(), "8080".into()];
        let hash = DockerCreateSpec::compute_spec_hash(
            "ghcr.io/demo/mcp:v1",
            &env,
            &ports,
            &volumes,
            Some("bridge"),
            &cmd,
        );
        let spec = DockerCreateSpec {
            container_name: "zevan-global-demo".into(),
            image: "ghcr.io/demo/mcp:v1".into(),
            env,
            ports,
            volumes,
            network_mode: Some("bridge".into()),
            cmd,
            service_label: "global:demo".into(),
            spec_hash: hash.clone(),
        };
        let payload = build_create_container_payload(&spec).unwrap();
        assert_eq!(payload["Labels"]["zevan.managed"], "true");
        assert_eq!(payload["Labels"]["zevan.spec_hash"], hash);
        assert_eq!(payload["HostConfig"]["NetworkMode"], "bridge");
        assert_eq!(payload["Cmd"], json!(["--port", "8080"]));

        // P1-02 纳秒时间戳日志解析
        let parsed = parse_docker_timestamped_line(
            DockerLogStream::Stdout,
            "2026-12-04T12:00:01.123456789Z hello world",
        );
        assert_eq!(parsed.timestamp, Some((1796385601, 123_456_789)));
        assert_eq!(parsed.line, "hello world");
    }

    #[test]
    fn extracts_docker_stats_memory_cgroup_v2_v1_underflow_and_compose_list() {
        // cgroup v2 优先扣减 inactive_file
        assert_eq!(
            extract_container_memory_bytes(&json!({
                "memory_stats": {
                    "usage": 200_000_000u64,
                    "limit": 1_000_000_000u64,
                    "stats": { "inactive_file": 40_000_000u64, "cache": 90_000_000u64 }
                }
            })),
            Some(160_000_000)
        );
        // cgroup v1 回退扣减 cache
        assert_eq!(
            extract_container_memory_bytes(&json!({
                "memory_stats": {
                    "usage": 150_000_000u64,
                    "limit": 1_000_000_000u64,
                    "stats": { "cache": 30_000_000u64 }
                }
            })),
            Some(120_000_000)
        );
        // 缺失 stats 回退 usage，下溢使用 saturating_sub 保护归零
        assert_eq!(
            extract_container_memory_bytes(&json!({
                "memory_stats": { "usage": 64_000_000u64, "limit": 512_000_000u64 }
            })),
            Some(64_000_000)
        );
        assert_eq!(
            extract_container_memory_bytes(&json!({
                "memory_stats": {
                    "usage": 100u64,
                    "limit": 1024u64,
                    "stats": { "inactive_file": 250u64 }
                }
            })),
            Some(0)
        );
        // 停止容器或空统计对象返回 None
        assert_eq!(extract_container_memory_bytes(&json!({})), None);
        assert_eq!(
            extract_container_memory_bytes(&json!({ "memory_stats": {} })),
            None
        );
        assert_eq!(
            extract_container_memory_bytes(&json!({ "memory_stats": { "usage": 0, "limit": 0 } })),
            None
        );

        let list_body = serde_json::to_vec(&json!([
            {
                "Id": "cid-api",
                "Names": ["/demo-api-1"],
                "State": "running",
                "Status": "Up 2 minutes",
                "Ports": [
                    { "IP": "127.0.0.1", "PrivatePort": 8080, "PublicPort": 18080, "Type": "tcp" },
                    { "IP": "::1", "PrivatePort": 8080, "PublicPort": 18080, "Type": "tcp" }
                ],
                "Labels": { "com.docker.compose.service": "api" }
            }
        ]))
        .unwrap();
        let parsed = parse_compose_containers_json(&list_body).unwrap();
        assert_eq!(parsed.len(), 1);
        assert_eq!(parsed[0].name, "demo-api-1");
        assert!(parsed[0].running);
        assert_eq!(parsed[0].published_ports, vec![18080]);
        assert_eq!(parsed[0].service.as_deref(), Some("api"));
    }

    #[tokio::test]
    async fn container_memory_bytes_falls_back_when_one_shot_returns_non_2xx() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            for _ in 0..2 {
                let (mut sock, _) = listener.accept().await.unwrap();
                let mut buf = [0u8; 2048];
                let n = sock.read(&mut buf).await.unwrap();
                let req = String::from_utf8_lossy(&buf[..n]);
                let resp = if req.contains("one-shot=true") {
                    "HTTP/1.1 400 Bad Request\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}"
                        .to_string()
                } else {
                    let body = r#"{"memory_stats":{"usage":104857600,"limit":536870912,"stats":{"inactive_file":4194304}}}"#;
                    format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                        body.len(),
                        body
                    )
                };
                sock.write_all(resp.as_bytes()).await.unwrap();
            }
        });

        let client = DockerClient::with_endpoint(format!("http://{addr}"));
        let mem = client.container_memory_bytes("demo-box").await.unwrap();
        assert_eq!(mem, Some(104_857_600 - 4_194_304));
        server.await.unwrap();
    }
}
