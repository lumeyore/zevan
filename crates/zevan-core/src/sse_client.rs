//! 旧版 MCP HTTP+SSE 客户端传输层实现
//!
//! 先 `GET` 订阅 SSE 读取 `event: endpoint` 地址
//! 后续 JSON-RPC 消息 `POST` 至该地址并经事件流收包

use std::{
    collections::BTreeMap,
    future::Future,
    sync::{Arc, OnceLock},
    time::Duration,
};

use futures::StreamExt;
use reqwest::header::{ACCEPT, CONTENT_TYPE, HeaderMap, HeaderName, HeaderValue};
use rmcp::{
    RoleClient,
    model::ServerJsonRpcMessage,
    service::{RxJsonRpcMessage, TxJsonRpcMessage},
    transport::Transport,
};
use sse_stream::SseStream;
use thiserror::Error;
use tokio::sync::{mpsc, watch};
use tokio_util::sync::CancellationToken;
use url::Url;

use crate::redact::redact_error_text;

/// 返回进程内共享 HTTP 客户端，复用连接池与 TLS 根证书
pub(crate) fn shared_http_client() -> Result<&'static reqwest::Client, String> {
    static CLIENT: OnceLock<Result<reqwest::Client, String>> = OnceLock::new();
    CLIENT
        .get_or_init(|| {
            reqwest::Client::builder()
                .pool_idle_timeout(Duration::from_secs(60))
                .pool_max_idle_per_host(4)
                .connect_timeout(Duration::from_secs(15))
                .build()
                .map_err(|e| redact_error_text(&e.to_string()))
        })
        .as_ref()
        .map_err(Clone::clone)
}

#[derive(Debug, Error)]
pub(crate) enum LegacySseError {
    #[error("SSE URL 非法: {0}")]
    InvalidUrl(String),
    #[error("SSE 请求头非法: {0}")]
    InvalidHeader(String),
    #[error("SSE 连接失败: {0}")]
    Connect(String),
    #[error("SSE 端点握手超时或提前断开")]
    EndpointClosed,
    #[error("SSE POST 发送失败: {0}")]
    PostFailed(String),
}

#[derive(Clone)]
enum EndpointState {
    Pending,
    Ready(Url),
    Failed(String),
}

pub(crate) struct LegacySseClientTransport {
    client: reqwest::Client,
    headers: Arc<HeaderMap>,
    endpoint_rx: watch::Receiver<EndpointState>,
    inbound_rx: mpsc::Receiver<RxJsonRpcMessage<RoleClient>>,
    inbound_tx: mpsc::Sender<RxJsonRpcMessage<RoleClient>>,
    ct: CancellationToken,
}

impl LegacySseClientTransport {
    /// 建立旧版 HTTP+SSE 连接并限制底层连接超时
    pub(crate) fn connect_with_timeout(
        raw_url: &str,
        custom_headers: &BTreeMap<String, String>,
        connect_timeout: Duration,
    ) -> Result<Self, LegacySseError> {
        let sse_url = Url::parse(raw_url)
            .map_err(|e| LegacySseError::InvalidUrl(redact_error_text(&e.to_string())))?;
        let mut header_map = HeaderMap::new();
        for (k, v) in custom_headers {
            let key = k.trim();
            if key.is_empty() {
                continue;
            }
            let val_str = v.trim();
            let name = HeaderName::from_bytes(key.as_bytes())
                .map_err(|e| LegacySseError::InvalidHeader(format!("{key}: {e}")))?;
            let val = HeaderValue::from_str(val_str)
                .map_err(|e| LegacySseError::InvalidHeader(format!("{key}: {e}")))?;
            header_map.insert(name, val);
        }
        let headers = Arc::new(header_map);
        let client = shared_http_client()
            .map_err(LegacySseError::Connect)?
            .clone();

        let (endpoint_tx, endpoint_rx) = watch::channel(EndpointState::Pending);
        let (inbound_tx, inbound_rx) = mpsc::channel::<RxJsonRpcMessage<RoleClient>>(64);
        let ct = CancellationToken::new();

        let task_client = client.clone();
        let task_headers = headers.clone();
        let task_inbound_tx = inbound_tx.clone();
        let task_ct = ct.clone();

        tokio::spawn(async move {
            let mut req = task_client
                .get(sse_url.clone())
                .header(ACCEPT, "text/event-stream");
            for (k, v) in task_headers.iter() {
                req = req.header(k, v);
            }

            let resp = tokio::select! {
                _ = task_ct.cancelled() => return,
                r = tokio::time::timeout(connect_timeout, req.send()) => match r {
                    Ok(Ok(resp)) => resp,
                    Ok(Err(e)) => {
                        let _ = endpoint_tx
                            .send(EndpointState::Failed(redact_error_text(&e.to_string())));
                        return;
                    }
                    Err(_) => {
                        let _ = endpoint_tx.send(EndpointState::Failed(format!(
                            "SSE 连接超时（>{}s）",
                            connect_timeout.as_secs().max(1)
                        )));
                        return;
                    }
                }
            };

            if !resp.status().is_success() {
                let status = resp.status();
                let body = resp.text().await.unwrap_or_default();
                let preview: String = redact_error_text(&body).chars().take(200).collect();
                let _ =
                    endpoint_tx.send(EndpointState::Failed(format!("HTTP {status}: {preview}")));
                return;
            }

            let mut sse_stream = SseStream::from_bytes_stream(resp.bytes_stream());
            loop {
                let next_ev = tokio::select! {
                    _ = task_ct.cancelled() => break,
                    ev = sse_stream.next() => ev,
                };
                let Some(ev_res) = next_ev else {
                    if matches!(&*endpoint_tx.borrow(), EndpointState::Pending) {
                        let _ = endpoint_tx.send(EndpointState::Failed(
                            "SSE 流在收到 endpoint 事件前关闭".into(),
                        ));
                    }
                    break;
                };
                let ev = match ev_res {
                    Ok(ev) => ev,
                    Err(e) => {
                        let err_text = redact_error_text(&e.to_string());
                        if matches!(&*endpoint_tx.borrow(), EndpointState::Pending) {
                            let _ = endpoint_tx.send(EndpointState::Failed(err_text.clone()));
                        }
                        tracing::debug!("SSE 读取结束: {err_text}");
                        break;
                    }
                };

                let event_type = ev.event.as_deref().unwrap_or("message");
                let Some(data) = ev.data else {
                    continue;
                };
                let trimmed = data.trim();
                if trimmed.is_empty() {
                    continue;
                }

                if event_type == "endpoint" {
                    match resolve_same_origin_endpoint(&sse_url, trimmed) {
                        Ok(resolved) => {
                            let _ = endpoint_tx.send(EndpointState::Ready(resolved));
                        }
                        Err(err_msg) => {
                            let _ = endpoint_tx.send(EndpointState::Failed(err_msg));
                            break;
                        }
                    }
                } else if event_type == "message"
                    && let Ok(msg) = serde_json::from_str::<ServerJsonRpcMessage>(trimmed)
                    && task_inbound_tx.send(msg).await.is_err()
                {
                    break;
                }
            }
        });

        Ok(Self {
            client,
            headers,
            endpoint_rx,
            inbound_rx,
            inbound_tx,
            ct,
        })
    }
}

impl Transport<RoleClient> for LegacySseClientTransport {
    type Error = LegacySseError;

    fn send(
        &mut self,
        item: TxJsonRpcMessage<RoleClient>,
    ) -> impl Future<Output = Result<(), Self::Error>> + Send + 'static {
        let client = self.client.clone();
        let headers = self.headers.clone();
        let mut endpoint_rx = self.endpoint_rx.clone();
        let inbound_tx = self.inbound_tx.clone();
        let ct = self.ct.clone();

        async move {
            let post_url = loop {
                let state = endpoint_rx.borrow_and_update().clone();
                match state {
                    EndpointState::Ready(url) => break url,
                    EndpointState::Failed(err) => return Err(LegacySseError::Connect(err)),
                    EndpointState::Pending => {
                        tokio::select! {
                            _ = ct.cancelled() => return Err(LegacySseError::EndpointClosed),
                            changed = endpoint_rx.changed() => {
                                if changed.is_err() {
                                    return Err(LegacySseError::EndpointClosed);
                                }
                            }
                        }
                    }
                }
            };

            let body =
                serde_json::to_vec(&item).map_err(|e| LegacySseError::PostFailed(e.to_string()))?;

            let mut req = client
                .post(post_url)
                .header(CONTENT_TYPE, "application/json")
                .body(body);
            for (k, v) in headers.iter() {
                req = req.header(k, v);
            }

            let resp = req
                .send()
                .await
                .map_err(|e| LegacySseError::PostFailed(redact_error_text(&e.to_string())))?;

            if !resp.status().is_success() {
                let status = resp.status();
                let text = resp.text().await.unwrap_or_default();
                let preview: String = redact_error_text(&text).chars().take(200).collect();
                return Err(LegacySseError::PostFailed(format!(
                    "HTTP {status}: {preview}"
                )));
            }

            // 兼容少量实现直接在 POST 响应体返回 JSON-RPC 消息
            if let Ok(bytes) = resp.bytes().await
                && !bytes.is_empty()
                && let Ok(msg) = serde_json::from_slice::<ServerJsonRpcMessage>(&bytes)
            {
                let _ = inbound_tx.send(msg).await;
            }

            Ok(())
        }
    }

    async fn receive(&mut self) -> Option<RxJsonRpcMessage<RoleClient>> {
        tokio::select! {
            _ = self.ct.cancelled() => None,
            msg = self.inbound_rx.recv() => msg,
        }
    }

    async fn close(&mut self) -> Result<(), Self::Error> {
        self.ct.cancel();
        Ok(())
    }
}

impl Drop for LegacySseClientTransport {
    fn drop(&mut self) {
        self.ct.cancel();
    }
}

/// 解析并校验 SSE 回调端点与订阅地址同源
fn resolve_same_origin_endpoint(sse_url: &Url, raw_endpoint: &str) -> Result<Url, String> {
    let resolved = sse_url.join(raw_endpoint).map_err(|e| {
        let safe_ep = redact_error_text(raw_endpoint);
        let safe_err = redact_error_text(&e.to_string());
        format!("解析 endpoint 地址失败 `{safe_ep}`: {safe_err}")
    })?;
    if !matches!(resolved.scheme(), "http" | "https") {
        return Err(format!(
            "安全限制：拒绝非 HTTP(S) 协议的 SSE endpoint `{}`",
            resolved.scheme()
        ));
    }
    if resolved.origin() != sse_url.origin() {
        return Err("安全限制：拒绝跨源 SSE endpoint 地址".into());
    }
    Ok(resolved)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 校验同源相对与绝对端点放行且跨源与非法协议拒绝
    #[test]
    fn resolve_same_origin_endpoint_enforces_scheme_and_origin() {
        let base = Url::parse("https://mcp.example.com:8443/v1/sse").unwrap();

        let rel = resolve_same_origin_endpoint(&base, "/messages?session=abc").unwrap();
        assert_eq!(
            rel.as_str(),
            "https://mcp.example.com:8443/messages?session=abc"
        );

        let rel_no_slash = resolve_same_origin_endpoint(&base, "messages").unwrap();
        assert_eq!(
            rel_no_slash.as_str(),
            "https://mcp.example.com:8443/v1/messages"
        );

        let abs =
            resolve_same_origin_endpoint(&base, "https://mcp.example.com:8443/api/messages?id=1")
                .unwrap();
        assert_eq!(
            abs.as_str(),
            "https://mcp.example.com:8443/api/messages?id=1"
        );

        // 跨主机拒绝
        assert!(resolve_same_origin_endpoint(&base, "https://evil.example.com:8443/msg").is_err());
        // 跨端口拒绝
        assert!(resolve_same_origin_endpoint(&base, "https://mcp.example.com:9443/msg").is_err());
        // 跨协议拒绝
        assert!(resolve_same_origin_endpoint(&base, "http://mcp.example.com:8443/msg").is_err());
        // 非 http(s) 协议拒绝
        assert!(resolve_same_origin_endpoint(&base, "file:///etc/passwd").is_err());
        assert!(resolve_same_origin_endpoint(&base, "ws://mcp.example.com:8443/msg").is_err());
        assert!(resolve_same_origin_endpoint(&base, "javascript:alert(1)").is_err());
    }
}
