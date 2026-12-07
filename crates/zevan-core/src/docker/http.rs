//! Docker Engine API HTTP/1.1 原始流报文编解码与路径转义

use serde_json::Value;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};

use crate::redact::redact_error_text;

const DOCKER_MAX_RESPONSE_BYTES: usize = 8 * 1024 * 1024;

/// 在异步双工流上发送并解析单个 HTTP/1.1 请求
pub(super) async fn send_http11_over_stream<S>(
    mut stream: S,
    method: &str,
    path: &str,
    body: Option<&[u8]>,
) -> Result<(u16, Vec<u8>), String>
where
    S: AsyncRead + AsyncWrite + Unpin,
{
    let payload = body.unwrap_or(&[]);
    let mut req = format!(
        "{method} {path} HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\nAccept: application/json\r\n"
    );
    if body.is_some() {
        req.push_str("Content-Type: application/json\r\n");
        req.push_str(&format!("Content-Length: {}\r\n", payload.len()));
    }
    req.push_str("\r\n");

    stream
        .write_all(req.as_bytes())
        .await
        .map_err(|e| format!("写入 Docker HTTP 请求头失败: {e}"))?;
    if !payload.is_empty() {
        stream
            .write_all(payload)
            .await
            .map_err(|e| format!("写入 Docker HTTP 请求体失败: {e}"))?;
    }
    stream
        .flush()
        .await
        .map_err(|e| format!("刷新 Docker HTTP 请求流失败: {e}"))?;

    let mut raw = Vec::new();
    let mut buf = [0u8; 4096];
    loop {
        let n = stream
            .read(&mut buf)
            .await
            .map_err(|e| format!("读取 Docker HTTP 响应失败: {e}"))?;
        if n == 0 {
            break;
        }
        if raw.len() + n > DOCKER_MAX_RESPONSE_BYTES {
            return Err("Docker API 响应体超出大小上限".into());
        }
        raw.extend_from_slice(&buf[..n]);
    }

    parse_http11_response(&raw)
}

/// 解析原始 HTTP/1.1 响应报文与 Chunked 编码
pub(crate) fn parse_http11_response(raw: &[u8]) -> Result<(u16, Vec<u8>), String> {
    let header_end = raw
        .windows(4)
        .position(|w| w == b"\r\n\r\n")
        .ok_or_else(|| "Docker HTTP 响应缺少响应头结束边界".to_string())?;
    let head = std::str::from_utf8(&raw[..header_end])
        .map_err(|e| format!("Docker HTTP 响应头编码非法: {e}"))?;
    let mut lines = head.split("\r\n");
    let status_line = lines
        .next()
        .ok_or_else(|| "Docker HTTP 响应缺少状态行".to_string())?;
    let status = status_line
        .split_whitespace()
        .nth(1)
        .and_then(|s| s.parse::<u16>().ok())
        .ok_or_else(|| format!("无法解析 Docker HTTP 状态码: {status_line}"))?;

    let mut is_chunked = false;
    let mut content_length: Option<usize> = None;
    for line in lines {
        if let Some((k, v)) = line.split_once(':') {
            if k.trim().eq_ignore_ascii_case("transfer-encoding")
                && v.to_ascii_lowercase().contains("chunked")
            {
                is_chunked = true;
            } else if k.trim().eq_ignore_ascii_case("content-length") {
                content_length = v.trim().parse::<usize>().ok();
            }
        }
    }

    let body_slice = &raw[header_end + 4..];
    let body = if is_chunked {
        decode_chunked_body(body_slice)?
    } else if let Some(len) = content_length {
        body_slice[..len.min(body_slice.len())].to_vec()
    } else {
        body_slice.to_vec()
    };
    Ok((status, body))
}

/// 解码 HTTP/1.1 Chunked 响应体
fn decode_chunked_body(raw: &[u8]) -> Result<Vec<u8>, String> {
    let mut out = Vec::new();
    let mut cursor = 0usize;
    while cursor < raw.len() {
        let Some(rel_end) = raw[cursor..].windows(2).position(|w| w == b"\r\n") else {
            break;
        };
        let size_line = std::str::from_utf8(&raw[cursor..cursor + rel_end])
            .map_err(|e| format!("Chunked 长度行非法: {e}"))?
            .split(';')
            .next()
            .unwrap_or("")
            .trim();
        let chunk_len = usize::from_str_radix(size_line, 16)
            .map_err(|e| format!("解析 Chunked 十六进制长度失败 `{size_line}`: {e}"))?;
        cursor += rel_end + 2;
        if chunk_len == 0 {
            break;
        }
        let end = cursor.saturating_add(chunk_len);
        if end > raw.len() {
            return Err("Docker Chunked 响应体提前截断".into());
        }
        out.extend_from_slice(&raw[cursor..end]);
        cursor = end;
        if raw.get(cursor..cursor + 2) == Some(b"\r\n") {
            cursor += 2;
        }
    }
    Ok(out)
}

/// 格式化 Docker Engine 错误响应
pub(super) fn format_docker_api_error(status: u16, body: &[u8], prefix: &str) -> String {
    let msg = serde_json::from_slice::<Value>(body)
        .ok()
        .and_then(|v| v.get("message").and_then(Value::as_str).map(String::from))
        .unwrap_or_else(|| String::from_utf8_lossy(body).trim().to_string());
    if msg.is_empty() {
        format!("{prefix}（HTTP {status}）")
    } else {
        format!("{prefix}（HTTP {status}）: {}", redact_error_text(&msg))
    }
}

/// 按 RFC 3986 编码路径段保留字符，空格编码为 `%20`
pub(super) fn encode_path_segment(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    for byte in raw.bytes() {
        let unreserved = byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'.' | b'_' | b'~');
        if unreserved {
            out.push(byte as char);
        } else {
            use std::fmt::Write;
            let _ = write!(&mut out, "%{byte:02X}");
        }
    }
    out
}

/// 编码查询参数值
pub(super) fn encode_query_value(raw: &str) -> String {
    url::form_urlencoded::byte_serialize(raw.as_bytes()).collect()
}
