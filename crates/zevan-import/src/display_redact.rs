//! 管理面展示用导入候选脱敏副本与配置文本脱敏

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

use crate::{
    ImportCandidate, ImportedTransport,
    redact::{
        REDACTED_PLACEHOLDER, redact_args_with, redact_bearer_and_token_prefixes_with,
        redact_embedded_urls_with, redact_inline_key_values_with, redact_positional_value,
        redact_secret_map, redact_url_with,
    },
};

/// 脱敏无法按标准 URL 解析的远程地址摘要
fn redact_unparsed_url_summary(raw_url: &str) -> String {
    let without_frag = raw_url.split('#').next().unwrap_or(raw_url);
    let without_query = without_frag.split('?').next().unwrap_or(without_frag);
    redact_url_with(without_query, REDACTED_PLACEHOLDER, true, false)
}

/// 生成冲突组来源摘要用的脱敏端点文本
pub(crate) fn summarize_endpoint(c: &ImportCandidate) -> String {
    match c.transport {
        ImportedTransport::Stdio => {
            let cmd = c.command.as_deref().unwrap_or("");
            if c.args.is_empty() {
                cmd.to_string()
            } else {
                let safe_args = redact_args_with(&c.args, REDACTED_PLACEHOLDER, true);
                format!("{cmd} {}", safe_args.join(" "))
            }
        }
        ImportedTransport::Http | ImportedTransport::Sse => {
            let raw_url = c.url.as_deref().unwrap_or("");
            if let Ok(parsed) = url::Url::parse(raw_url) {
                format!(
                    "{}://{}{}",
                    parsed.scheme(),
                    parsed.host_str().unwrap_or(""),
                    match parsed.port() {
                        Some(p) => format!(":{p}{}", parsed.path()),
                        None => parsed.path().to_string(),
                    }
                )
            } else {
                redact_unparsed_url_summary(raw_url)
            }
        }
    }
}

/// 界面展示用凭据遮蔽占位符
pub const REDACTED_DISPLAY_MASK: &str = "••••••••";

/// 供管理面展示的导入候选脱敏副本
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct RedactedImportDisplay {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub command: Option<String>,
    #[serde(default)]
    pub args: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cwd: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    #[serde(default)]
    pub env: BTreeMap<String, String>,
    #[serde(default)]
    pub headers: BTreeMap<String, String>,
    pub endpoint_summary: String,
}

/// 脱敏单值配置展示文本并保留模板变量
fn redact_display_scalar(raw: &str) -> String {
    let step1 = redact_positional_value(raw, REDACTED_DISPLAY_MASK, true);
    redact_config_text(&step1)
}

/// 脱敏客户端配置文件文本中的连接凭据、令牌与敏感键值
pub fn redact_config_text(raw: &str) -> String {
    if raw.is_empty() {
        return String::new();
    }
    let after_urls = redact_embedded_urls_with(raw, REDACTED_DISPLAY_MASK, false, true);
    let after_tokens =
        redact_bearer_and_token_prefixes_with(&after_urls, REDACTED_DISPLAY_MASK, true);
    redact_inline_key_values_with(&after_tokens, REDACTED_DISPLAY_MASK, true)
}

/// 构建导入候选的脱敏展示副本与端点摘要
pub fn build_redacted_import_display(
    transport: ImportedTransport,
    command: Option<&str>,
    args: &[String],
    cwd: Option<&str>,
    url: Option<&str>,
    env: &BTreeMap<String, String>,
    headers: &BTreeMap<String, String>,
) -> RedactedImportDisplay {
    let safe_command = command.map(redact_display_scalar);
    let safe_args = redact_args_with(args, REDACTED_DISPLAY_MASK, true);
    let safe_cwd = cwd.map(redact_display_scalar);
    let safe_url = url.map(|u| redact_url_with(u, REDACTED_DISPLAY_MASK, false, true));
    let safe_env = redact_secret_map(env, REDACTED_DISPLAY_MASK, true);
    let safe_headers = redact_secret_map(headers, REDACTED_DISPLAY_MASK, true);

    let endpoint_summary = match transport {
        ImportedTransport::Stdio => {
            let cmd = safe_command.as_deref().unwrap_or("");
            if safe_args.is_empty() {
                cmd.trim().to_string()
            } else {
                format!("{cmd} {}", safe_args.join(" ")).trim().to_string()
            }
        }
        ImportedTransport::Http | ImportedTransport::Sse => safe_url.clone().unwrap_or_default(),
    };

    RedactedImportDisplay {
        command: safe_command,
        args: safe_args,
        cwd: safe_cwd,
        url: safe_url,
        env: safe_env,
        headers: safe_headers,
        endpoint_summary,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 校验客户端配置文本脱敏保留模板占位与非敏感地址
    #[test]
    fn redact_config_text_masks_json_toml_and_urls_while_preserving_placeholders() {
        let input = [
            "{",
            r#"  "Authorization": "Bearer zv_ent_test_12345678","#,
            r#"  "api_key": "test-secret-abcdef9876","#,
            r#"  "api_key_placeholder": "<REDACTED>","#,
            r#"  "token": "${ZEVAN_TOKEN}","#,
            r#"  "Authorization_env": "Bearer ${ZEVAN_TOKEN}","#,
            r#"  "Authorization_redacted": "Bearer <REDACTED>","#,
            r#"  "Authorization_basic": "Basic dXNlcjpwYXNz","#,
            r#"  "token_url": "http://127.0.0.1:18765/gateway","#,
            r#"  "url": "https://alice:test-secret-pw123@mcp.example.com/sse?api_key=test-secret-abcdef9876#token=zv_ent_test_12345678""#,
            "}",
            r#"token = "test-secret-abcdef9876""#,
            "password = 'short'",
        ]
        .join("\n");

        let out = redact_config_text(&input);
        let lines: Vec<&str> = out.lines().collect();
        assert_eq!(lines[1], r#"  "Authorization": "Bearer ••••••••","#);
        assert_eq!(lines[2], r#"  "api_key": "••••••••","#);
        assert_eq!(lines[3], r#"  "api_key_placeholder": "<REDACTED>","#);
        assert_eq!(lines[4], r#"  "token": "${ZEVAN_TOKEN}","#);
        assert_eq!(
            lines[5],
            r#"  "Authorization_env": "Bearer ${ZEVAN_TOKEN}","#
        );
        assert_eq!(
            lines[6],
            r#"  "Authorization_redacted": "Bearer <REDACTED>","#
        );
        assert_eq!(
            lines[8],
            r#"  "token_url": "http://127.0.0.1:18765/gateway","#
        );
        assert_eq!(
            lines[9],
            r#"  "url": "https://alice:••••••••@mcp.example.com/sse?api_key=••••••••#token=••••••••""#
        );
        assert_eq!(lines[11], r#"token = "••••••••""#);
        assert_eq!(lines[12], "password = '••••••••'");

        assert_eq!(
            redact_config_text(r#"  "Authorization": "Basic dXNlcjpwYXNz""#),
            r#"  "Authorization": "Basic ••••••••""#
        );
        assert_eq!(
            redact_config_text(r#"  "Authorization": "Bearer ${ZEVAN_TOKEN}""#),
            r#"  "Authorization": "Bearer ${ZEVAN_TOKEN}""#
        );
        assert_eq!(
            redact_config_text(r#"  "Authorization": "Bearer <REDACTED>""#),
            r#"  "Authorization": "Bearer <REDACTED>""#
        );
        assert_eq!(
            redact_config_text(
                r#"http_headers = { "Authorization" = "Bearer zv_ent_codex_998877", "X-API-Key" = "codex_key_123" }"#
            ),
            r#"http_headers = { "Authorization" = "Bearer ••••••••", "X-API-Key" = "••••••••" }"#
        );

        for secret in [
            "zv_ent_test_12345678",
            "test-secret-abcdef9876",
            "test-secret-pw123",
            "dXNlcjpwYXNz",
            "short",
        ] {
            assert!(!out.contains(secret), "leaked `{secret}` in:\n{out}");
        }
    }

    /// 校验导入候选脱敏副本覆盖命令行标志、请求头、环境连接串并保留模板
    #[test]
    fn build_redacted_import_display_masks_cli_env_headers_and_endpoint() {
        let mut env = BTreeMap::new();
        env.insert(
            "DATABASE_URL".into(),
            "postgres://app:test_env_pw@127.0.0.1:5432/core".into(),
        );
        env.insert("API_KEY".into(), "test_env_key".into());
        env.insert("KEEP_KEY".into(), "${env:KEEP_VAR}".into());

        let mut headers = BTreeMap::new();
        headers.insert("Authorization".into(), "Bearer test_live_tok".into());
        headers.insert("Cookie".into(), "sid=test_cookie_val".into());
        headers.insert("X-Profile".into(), "staging".into());

        let args = vec![
            "-y".into(),
            "mcp-remote".into(),
            "https://mcp.example.com/sse?token=test_q_tok".into(),
            "--token".into(),
            "test_space_tok".into(),
            "-p".into(),
            "test_short_pw".into(),
            "-H".into(),
            "Authorization: Bearer test_hdr_bearer".into(),
            "--token".into(),
            "${env:KEEP_TOK}".into(),
            "-H".into(),
            "Authorization: Bearer ${env:KEEP_AUTH}".into(),
        ];

        let display = build_redacted_import_display(
            ImportedTransport::Stdio,
            Some("npx"),
            &args,
            Some("/workspace/demo"),
            None,
            &env,
            &headers,
        );

        assert_eq!(
            display.endpoint_summary,
            "npx -y mcp-remote https://mcp.example.com/sse?token=•••••••• --token •••••••• -p •••••••• -H Authorization: Bearer •••••••• --token ${env:KEEP_TOK} -H Authorization: Bearer ${env:KEEP_AUTH}"
        );
        assert_eq!(
            display.env["DATABASE_URL"],
            "postgres://app:••••••••@127.0.0.1:5432/core"
        );
        assert_eq!(display.env["API_KEY"], "••••••••");
        assert_eq!(display.env["KEEP_KEY"], "${env:KEEP_VAR}");
        assert_eq!(display.headers["Authorization"], "••••••••");
        assert_eq!(display.headers["Cookie"], "••••••••");
        assert_eq!(display.headers["X-Profile"], "staging");

        let serialized = serde_json::to_string(&display).unwrap();
        for secret in [
            "test_env_pw",
            "test_env_key",
            "test_live_tok",
            "test_cookie_val",
            "test_q_tok",
            "test_space_tok",
            "test_short_pw",
            "test_hdr_bearer",
        ] {
            assert!(!serialized.contains(secret), "leaked `{secret}`");
        }

        // Windows 盘符命令路径不被误判为请求头且保留原样
        let win_display = build_redacted_import_display(
            ImportedTransport::Stdio,
            Some(r"C:\tools\mcp.exe"),
            &["--token".into(), "raw_win_tok".into()],
            Some(r"D:\workspace\demo"),
            None,
            &BTreeMap::new(),
            &BTreeMap::new(),
        );
        assert_eq!(win_display.command.as_deref(), Some(r"C:\tools\mcp.exe"));
        assert_eq!(win_display.cwd.as_deref(), Some(r"D:\workspace\demo"));
        assert_eq!(
            win_display.endpoint_summary,
            r"C:\tools\mcp.exe --token ••••••••"
        );
    }
}
