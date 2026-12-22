//! Legacy MCP HTTP+SSE client transport implementation.
//!
//! Subscribes via `GET` to receive `event: endpoint` from the SSE stream,
//! then `POST`s JSON-RPC messages to that endpoint and reads responses from the stream.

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

/// The market uses a separate pool: catalog URLs and redirects are untrusted.
/// Only the validated DNS answers reach the connector; never inherit system proxies.
pub(crate) fn market_http_client() -> Result<&'static reqwest::Client, String> {
    struct PublicResolver;
    impl reqwest::dns::Resolve for PublicResolver {
        fn resolve(&self, name: reqwest::dns::Name) -> reqwest::dns::Resolving {
            Box::pin(async move {
                let answers: Vec<_> = tokio::net::lookup_host((name.as_str(), 443))
                    .await?
                    .collect();
                if answers.is_empty() || answers.iter().any(|a| !crate::api::market::public(a.ip()))
                {
                    return Err(std::io::Error::from(std::io::ErrorKind::PermissionDenied).into());
                }
                Ok(Box::new(answers.into_iter()) as reqwest::dns::Addrs)
            })
        }
    }
    static CLIENT: OnceLock<Result<reqwest::Client, String>> = OnceLock::new();
    CLIENT
        .get_or_init(|| {
            reqwest::Client::builder()
                .https_only(true)
                .no_proxy()
                .redirect(reqwest::redirect::Policy::none())
                .dns_resolver(Arc::new(PublicResolver))
                .user_agent("Zevan/0.3")
                .pool_idle_timeout(Duration::from_secs(30))
                .pool_max_idle_per_host(4)
                .connect_timeout(Duration::from_secs(10))
                .build()
                .map_err(|e| redact_error_text(&e.to_string()))
        })
        .as_ref()
        .map_err(Clone::clone)
}

/// Returns the process-wide shared HTTP client reusing connection pools and TLS roots.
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
    #[error("invalid SSE URL: {0}")]
    InvalidUrl(String),
    #[error("invalid SSE header: {0}")]
    InvalidHeader(String),
    #[error("SSE connection failed: {0}")]
    Connect(String),
    #[error("SSE endpoint handshake timed out or disconnected early")]
    EndpointClosed,
    #[error("SSE POST request failed: {0}")]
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
    /// Connects a legacy HTTP+SSE transport with an explicit connection timeout.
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
                            "SSE connection timed out (>{}s)",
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
                            "SSE stream closed before receiving endpoint event".into(),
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
                        tracing::debug!("SSE read ended: {err_text}");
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

            // Support servers that return a JSON-RPC message directly in the POST response body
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

/// Resolves the SSE callback endpoint and enforces same-origin matching with the subscription URL.
fn resolve_same_origin_endpoint(sse_url: &Url, raw_endpoint: &str) -> Result<Url, String> {
    let resolved = sse_url.join(raw_endpoint).map_err(|e| {
        let safe_ep = redact_error_text(raw_endpoint);
        let safe_err = redact_error_text(&e.to_string());
        format!("failed to parse endpoint URL `{safe_ep}`: {safe_err}")
    })?;
    if !matches!(resolved.scheme(), "http" | "https") {
        return Err(format!(
            "security policy: rejected non-HTTP(S) SSE endpoint scheme `{}`",
            resolved.scheme()
        ));
    }
    if resolved.origin() != sse_url.origin() {
        return Err("security policy: rejected cross-origin SSE endpoint".into());
    }
    Ok(resolved)
}

pub(crate) async fn read_response_bytes_bounded(
    resp: reqwest::Response,
    max_bytes: usize,
    label: &str,
) -> crate::error::ZevanResult<Vec<u8>> {
    let content_len = resp.content_length();
    if let Some(declared) = content_len
        && declared > max_bytes as u64
    {
        return Err(crate::error::ZevanError::Validation(format!(
            "{label} exceeds {max_bytes} byte limit"
        )));
    }
    let mut stream = resp.bytes_stream();
    let initial_cap = content_len
        .and_then(|n| usize::try_from(n).ok())
        .map_or(0, |n| n.min(max_bytes).min(256 * 1024));
    let mut out = Vec::with_capacity(initial_cap);
    while let Some(chunk_res) = stream.next().await {
        let chunk = chunk_res.map_err(|e| {
            crate::error::ZevanError::Internal(format!("{label} stream read failed: {e}"))
        })?;
        if out.len().saturating_add(chunk.len()) > max_bytes {
            return Err(crate::error::ZevanError::Validation(format!(
                "{label} exceeds {max_bytes} byte limit"
            )));
        }
        out.extend_from_slice(&chunk);
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    #[tokio::test]
    async fn bounded_body_rejects_stream_overflow() {
        for size in [4, 5] {
            let body = axum::body::Body::from_stream(futures::stream::iter([
                Ok::<_, std::io::Error>(vec![0; 2]),
                Ok(vec![1; size - 2]),
            ]));
            let response = reqwest::Response::from(axum::http::Response::new(
                reqwest::Body::wrap_stream(body.into_data_stream()),
            ));
            let result = super::read_response_bytes_bounded(response, 4, "snapshot").await;
            assert_eq!(result.is_ok(), size == 4);
        }
    }

    use super::*;

    /// Verifies same-origin relative/absolute endpoints are accepted while cross-origin and non-HTTP schemes are rejected.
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

        // Reject cross-host endpoints
        assert!(resolve_same_origin_endpoint(&base, "https://evil.example.com:8443/msg").is_err());
        // Reject cross-port endpoints
        assert!(resolve_same_origin_endpoint(&base, "https://mcp.example.com:9443/msg").is_err());
        // Reject cross-scheme endpoints
        assert!(resolve_same_origin_endpoint(&base, "http://mcp.example.com:8443/msg").is_err());
        // Reject non-http(s) schemes
        assert!(resolve_same_origin_endpoint(&base, "file:///etc/passwd").is_err());
        assert!(resolve_same_origin_endpoint(&base, "ws://mcp.example.com:8443/msg").is_err());
        assert!(resolve_same_origin_endpoint(&base, "javascript:alert(1)").is_err());
    }
}
