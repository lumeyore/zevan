//! Local Zevan gateway discovery, HTTP transport, exit codes, and strict secret masking.

use std::{
    fs,
    path::{Path, PathBuf},
    time::Duration,
};

use reqwest::Method;
use serde::Deserialize;
use serde_json::{Map, Value, json};

pub(crate) const EXIT_OK: i32 = 0;
pub(crate) const EXIT_USAGE: i32 = 2;
pub(crate) const EXIT_CONFLICT: i32 = 3;
pub(crate) const EXIT_UNREACHABLE: i32 = 4;

/// Structured CLI error carrying a stable process exit code and optional JSON payload.
#[derive(Debug, Clone)]
pub(crate) struct CliError {
    pub code: i32,
    pub message: String,
    pub detail: Option<Value>,
}

impl CliError {
    pub(crate) fn usage(msg: impl Into<String>) -> Self {
        Self {
            code: EXIT_USAGE,
            message: msg.into(),
            detail: None,
        }
    }

    pub(crate) fn conflict(msg: impl Into<String>, detail: Option<Value>) -> Self {
        Self {
            code: EXIT_CONFLICT,
            message: msg.into(),
            detail,
        }
    }

    pub(crate) fn unreachable(msg: impl Into<String>) -> Self {
        Self {
            code: EXIT_UNREACHABLE,
            message: msg.into(),
            detail: None,
        }
    }
}

pub(crate) type CliResult<T> = Result<T, CliError>;

/// Global CLI options parsed before command dispatch.
#[derive(Debug, Clone, Default)]
pub(crate) struct GlobalOpts {
    pub json: bool,
    pub data_dir: Option<PathBuf>,
    pub host_override: Option<String>,
    pub token_override: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct LocalConfigHint {
    #[serde(default = "default_listen")]
    listen: String,
    #[serde(default)]
    admin_token: String,
}

fn default_listen() -> String {
    "127.0.0.1:18765".to_string()
}

/// Thin HTTP client communicating with the running local Zevan gateway (never opens `zevan.db`).
#[derive(Clone)]
pub(crate) struct GatewayClient {
    base_url: String,
    admin_token: String,
    http: reqwest::Client,
}

impl GatewayClient {
    /// Discovers the local gateway endpoint and admin token from CLI flags, env vars, or `config.json`.
    pub(crate) fn discover(opts: &GlobalOpts) -> CliResult<Self> {
        let env_url = std::env::var("ZEVAN_URL")
            .ok()
            .filter(|s| !s.trim().is_empty());
        let env_token = std::env::var("ZEVAN_ADMIN_TOKEN")
            .ok()
            .filter(|s| !s.trim().is_empty());

        let config_hint = resolve_data_dir(opts.data_dir.as_deref())
            .and_then(|dir| load_config_hint(&dir.join("config.json")));

        let raw_base = opts
            .host_override
            .clone()
            .or(env_url)
            .or_else(|| config_hint.as_ref().map(|c| format!("http://{}", c.listen)))
            .unwrap_or_else(|| "http://127.0.0.1:18765".to_string());

        let base_url = if raw_base.starts_with("http://") || raw_base.starts_with("https://") {
            raw_base.trim_end_matches('/').to_string()
        } else {
            format!("http://{}", raw_base.trim_end_matches('/'))
        };

        let admin_token = opts
            .token_override
            .clone()
            .or(env_token)
            .or_else(|| config_hint.map(|c| c.admin_token))
            .unwrap_or_default();

        let http = reqwest::Client::builder()
            .connect_timeout(Duration::from_secs(3))
            .timeout(Duration::from_secs(30))
            .build()
            .map_err(|e| CliError::unreachable(format!("failed to initialize HTTP client: {e}")))?;

        Ok(Self {
            base_url,
            admin_token,
            http,
        })
    }

    pub(crate) fn base_url(&self) -> &str {
        &self.base_url
    }

    /// Sends a public `GET` request (such as `/health`).
    pub(crate) async fn get_public(&self, path: &str) -> CliResult<Value> {
        self.request(Method::GET, path, None, false).await
    }

    /// Sends an authenticated `GET` request under `/api/v1`.
    pub(crate) async fn get(&self, api_path: &str) -> CliResult<Value> {
        self.request(Method::GET, &format!("/api/v1{api_path}"), None, true)
            .await
    }

    /// Sends an authenticated `POST` request under `/api/v1`.
    pub(crate) async fn post(&self, api_path: &str, body: Option<Value>) -> CliResult<Value> {
        self.request(Method::POST, &format!("/api/v1{api_path}"), body, true)
            .await
    }

    /// Sends an authenticated `PUT` request under `/api/v1`.
    pub(crate) async fn put(&self, api_path: &str, body: Value) -> CliResult<Value> {
        self.request(Method::PUT, &format!("/api/v1{api_path}"), Some(body), true)
            .await
    }

    /// Sends an authenticated `DELETE` request under `/api/v1`.
    pub(crate) async fn delete(&self, api_path: &str) -> CliResult<Value> {
        self.request(Method::DELETE, &format!("/api/v1{api_path}"), None, true)
            .await
    }

    async fn request(
        &self,
        method: Method,
        path: &str,
        body: Option<Value>,
        with_auth: bool,
    ) -> CliResult<Value> {
        let url = format!("{}{}", self.base_url, path);
        let mut req = self.http.request(method, &url);
        if with_auth && !self.admin_token.is_empty() {
            req = req.header("Authorization", format!("Bearer {}", self.admin_token));
        }
        if let Some(payload) = body {
            req = req.json(&payload);
        }

        let resp = req.send().await.map_err(|err| {
            if err.is_connect() || err.is_timeout() {
                CliError::unreachable(format!(
                    "Zevan gateway is not reachable at {} (start Zevan first)",
                    self.base_url
                ))
            } else {
                CliError::unreachable(format!("request to {} failed: {err}", self.base_url))
            }
        })?;

        let status = resp.status();
        let text = resp.text().await.unwrap_or_default();
        let parsed: Value = serde_json::from_str(&text).unwrap_or_else(|_| json!({ "raw": text }));

        if status.is_success() {
            return Ok(parsed);
        }

        let err_msg = parsed
            .get("message")
            .or_else(|| parsed.get("error"))
            .and_then(Value::as_str)
            .map(String::from)
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| format!("gateway returned HTTP {}", status.as_u16()));

        match status.as_u16() {
            409 => Err(CliError::conflict(err_msg, Some(parsed))),
            401 | 403 => Err(CliError::unreachable(format!(
                "gateway authentication rejected ({}): {err_msg}",
                status.as_u16()
            ))),
            _ => Err(CliError::usage(err_msg)),
        }
    }
}

fn resolve_data_dir(override_dir: Option<&Path>) -> Option<PathBuf> {
    if let Some(dir) = override_dir {
        return Some(dir.to_path_buf());
    }
    if let Ok(env_dir) = std::env::var("ZEVAN_HOME")
        && !env_dir.trim().is_empty()
    {
        return Some(PathBuf::from(env_dir));
    }
    dirs::home_dir().map(|h| h.join(".zevan"))
}

fn load_config_hint(path: &Path) -> Option<LocalConfigHint> {
    let raw = fs::read_to_string(path).ok()?;
    serde_json::from_str(&raw).ok()
}

/// Masks URL password and sensitive query or fragment parameter values.
fn mask_url_secrets(url_val: &str) -> Option<String> {
    let mut parsed = url::Url::parse(url_val).ok()?;
    let mut changed = false;
    if parsed.password().is_some() {
        let _ = parsed.set_password(Some("***"));
        changed = true;
    }
    if parsed.query().is_some() {
        let mut query_changed = false;
        let pairs: Vec<(String, String)> = parsed
            .query_pairs()
            .map(|(k, v)| {
                if is_sensitive_key(&k) {
                    query_changed = true;
                    (k.into_owned(), "***".to_string())
                } else {
                    (k.into_owned(), v.into_owned())
                }
            })
            .collect();
        if query_changed {
            let mut qp = parsed.query_pairs_mut();
            qp.clear();
            for (k, v) in pairs {
                qp.append_pair(&k, &v);
            }
            changed = true;
        }
    }
    if let Some(fragment) = parsed.fragment()
        && let Some(masked_fragment) = mask_fragment_secrets(fragment)
    {
        parsed.set_fragment(Some(&masked_fragment));
        changed = true;
    }
    changed.then(|| parsed.to_string())
}

/// Masks sensitive `key=value` pairs inside a URL fragment without altering plain anchors.
fn mask_fragment_secrets(fragment: &str) -> Option<String> {
    let mut fragment_changed = false;
    let masked = fragment
        .split('&')
        .map(|part| {
            if let Some((key, _val)) = part.split_once('=')
                && is_sensitive_key(key)
            {
                fragment_changed = true;
                format!("{key}=***")
            } else {
                part.to_string()
            }
        })
        .collect::<Vec<_>>()
        .join("&");
    fragment_changed.then_some(masked)
}

/// Masks sensitive flag values inside a command argument list.
fn mask_args_secrets(args: &mut [Value]) {
    let mut mask_next = false;
    for arg in args.iter_mut() {
        let Some(s) = arg.as_str() else {
            mask_next = false;
            continue;
        };
        if mask_next {
            *arg = Value::String("***".to_string());
            mask_next = false;
            continue;
        }
        if let Some((flag, _)) = s.split_once('=')
            && is_sensitive_key(flag)
        {
            *arg = Value::String(format!("{flag}=***"));
        } else if is_sensitive_key(s) {
            mask_next = true;
        }
    }
}

/// Masks sensitive env vars, headers, URL credentials, and secret flags inside an upstream definition.
pub(crate) fn mask_definition_secrets(def: &mut Value) {
    let Some(obj) = def.as_object_mut() else {
        return;
    };
    if let Some(env_map) = obj.get_mut("env").and_then(Value::as_object_mut) {
        for val in env_map.values_mut() {
            *val = Value::String("***".to_string());
        }
    }
    if let Some(headers_map) = obj.get_mut("headers").and_then(Value::as_object_mut) {
        for val in headers_map.values_mut() {
            *val = Value::String("***".to_string());
        }
    }
    if let Some(url_val) = obj.get("url").and_then(Value::as_str)
        && let Some(masked) = mask_url_secrets(url_val)
    {
        obj.insert("url".to_string(), Value::String(masked));
    }
    if let Some(args) = obj.get_mut("args").and_then(Value::as_array_mut) {
        mask_args_secrets(args);
    }
    if let Some(managed) = obj.get_mut("managed").and_then(Value::as_object_mut) {
        if let Some(env_map) = managed.get_mut("env").and_then(Value::as_object_mut) {
            for val in env_map.values_mut() {
                *val = Value::String("***".to_string());
            }
        }
        if let Some(args) = managed.get_mut("args").and_then(Value::as_array_mut) {
            mask_args_secrets(args);
        }
        if let Some(ready_url) = managed.get("readyUrl").and_then(Value::as_str)
            && let Some(masked) = mask_url_secrets(ready_url)
        {
            managed.insert("readyUrl".to_string(), Value::String(masked));
        }
        if let Some(docker) = managed.get_mut("docker").and_then(Value::as_object_mut)
            && let Some(extra_args) = docker.get_mut("extraArgs").and_then(Value::as_array_mut)
        {
            mask_args_secrets(extra_args);
        }
    }
}

fn is_sensitive_key(key: &str) -> bool {
    let lower = key.to_ascii_lowercase();
    [
        "token",
        "secret",
        "password",
        "passwd",
        "apikey",
        "api_key",
        "api-key",
        "auth",
        "bearer",
        "key",
        "credential",
        "cookie",
    ]
    .iter()
    .any(|kw| lower.contains(kw))
}

/// Sanitizes an upstream detail response so CLI output NEVER echoes plaintext secrets.
pub(crate) fn sanitize_mcp_detail(raw: &Value) -> Value {
    let mut out = raw.clone();
    if let Some(obj) = out.as_object_mut() {
        // Prefer redactedDefinition and overwrite `definition` with masked copy
        let mut masked_def = obj
            .get("redactedDefinition")
            .or_else(|| obj.get("definition"))
            .cloned()
            .unwrap_or(Value::Object(Map::new()));
        mask_definition_secrets(&mut masked_def);
        obj.insert("definition".to_string(), masked_def.clone());
        obj.insert("redactedDefinition".to_string(), masked_def);
    }
    out
}

/// Sanitizes an upstreams list response so every item's `definition` has masked secrets.
pub(crate) fn sanitize_mcp_list(raw: &Value) -> Value {
    let mut out = raw.clone();
    if let Some(items) = out.get_mut("items").and_then(Value::as_array_mut) {
        for item in items {
            if let Some(def) = item.get_mut("definition") {
                mask_definition_secrets(def);
            }
        }
    }
    out
}

/// Sanitizes an import scan response so discovered MCP candidates never echo plaintext secrets.
pub(crate) fn sanitize_mcp_discover(raw: &Value) -> Value {
    let mut out = raw.clone();
    if let Some(candidates) = out.get_mut("candidates").and_then(Value::as_array_mut) {
        for candidate in candidates {
            mask_definition_secrets(candidate);
            if let Some(redacted) = candidate.get_mut("redacted") {
                mask_definition_secrets(redacted);
            }
        }
    }
    out
}

/// Percent-encodes a single URL path segment using RFC 3986 unreserved bytes.
pub(crate) fn encode_path_segment(raw: &str) -> String {
    const HEX: &[u8; 16] = b"0123456789ABCDEF";
    let mut out = String::with_capacity(raw.len());
    for &b in raw.as_bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'.' | b'_' | b'~') {
            out.push(b as char);
        } else {
            out.push('%');
            out.push(HEX[(b >> 4) as usize] as char);
            out.push(HEX[(b & 0x0f) as usize] as char);
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn encode_path_segment_uses_rfc3986_percent_encoding() {
        assert_eq!(encode_path_segment("my skill+v1"), "my%20skill%2Bv1");
        assert_eq!(encode_path_segment("a#b?c&d/e"), "a%23b%3Fc%26d%2Fe");
        assert_eq!(encode_path_segment("az-09._~"), "az-09._~");
    }

    #[test]
    fn mask_url_secrets_redacts_password_query_and_fragment() {
        assert_eq!(
            mask_url_secrets(
                "https://user:pw@example.com/cb?token=abc&v=1#access_token=xyz&state=ok"
            )
            .as_deref(),
            Some("https://user:***@example.com/cb?token=***&v=1#access_token=***&state=ok")
        );
        assert_eq!(
            mask_url_secrets("https://example.com/page?v=1#section-2"),
            None
        );
    }
}
