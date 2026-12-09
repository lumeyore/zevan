//! HTTP Host/Origin security guards, dual-token authentication middleware, and query/identity helpers.

use std::{
    pin::Pin,
    sync::Arc,
    task::{Context, Poll},
};

use axum::{
    body::Body,
    extract::State,
    http::{HeaderMap, Request, StatusCode, Uri},
    middleware::Next,
    response::{IntoResponse, Response},
};
use futures::Stream;

use crate::{
    config::ToolsModeOverride,
    error::ZevanError,
    state::{GatewayState, SessionContext, build_client_id, canonical_client_identity},
};

/// Matched entry token name recorded after authentication.
#[derive(Debug, Clone)]
pub(crate) struct MatchedTokenName(pub String);

/// Explicit bound agent name configured on the matched entry token.
#[derive(Debug, Clone)]
pub(crate) struct BoundTokenAgent(pub String);

/// Explicit preset client kind configured on the matched entry token.
#[derive(Debug, Clone)]
pub(crate) struct BoundTokenClientKind(pub String);

/// Global Host and Origin security validation middleware.
pub(crate) async fn host_and_origin_guard(
    State(state): State<Arc<GatewayState>>,
    req: Request<Body>,
    next: Next,
) -> Response {
    let snap = state.current_snapshot();
    let expected_port = state.effective_listen_port(&snap);

    if let Err(detail) = verify_host_and_origin(req.headers(), req.uri(), expected_port) {
        let _ = state.store.record_rejected("origin_or_host", &detail);
        return ZevanError::Forbidden(detail).into_response();
    }

    next.run(req).await
}

/// Keeps `/gateway` streaming responses marked online while alive.
struct GatewayStreamDropGuard<S> {
    inner: S,
    state: Arc<GatewayState>,
    stream_id: String,
    token_name: String,
}

impl<S: Stream + Unpin> Stream for GatewayStreamDropGuard<S> {
    type Item = S::Item;

    fn poll_next(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Option<Self::Item>> {
        Pin::new(&mut self.inner).poll_next(cx)
    }
}

impl<S> Drop for GatewayStreamDropGuard<S> {
    fn drop(&mut self) {
        tracing::info!(
            target: "zevan::gateway",
            token = %self.token_name,
            stream_id = %self.stream_id,
            "gateway stream disconnected"
        );
        self.state
            .unregister_gateway_stream(&self.stream_id, "stream_closed");
    }
}

/// Entry-token authentication, redacted logging, and connection tracking middleware for `/gateway`.
pub(crate) async fn mcp_auth_guard(
    State(state): State<Arc<GatewayState>>,
    mut req: Request<Body>,
    next: Next,
) -> Response {
    let snap = state.current_snapshot();
    let Some(token) = extract_bearer_token(req.headers()) else {
        let _ = state
            .store
            .record_rejected("entry_token", "missing Authorization Bearer entry token");
        return (
            StatusCode::UNAUTHORIZED,
            "Unauthorized: missing entry token",
        )
            .into_response();
    };

    let matched = find_matching_entry_token(&snap.config.data.entry_tokens, token);
    let Some(entry) = matched else {
        let _ = state
            .store
            .record_rejected("entry_token", "entry token mismatch");
        return (
            StatusCode::UNAUTHORIZED,
            "Unauthorized: invalid entry token",
        )
            .into_response();
    };

    let token_name = entry.name.trim().to_string();
    let bound_agent = entry
        .agent
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from);
    let bound_client_kind = entry
        .client_kind
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from);

    req.extensions_mut()
        .insert(MatchedTokenName(token_name.clone()));
    if let Some(ref agent) = bound_agent {
        req.extensions_mut().insert(BoundTokenAgent(agent.clone()));
    }
    if let Some(ref client_kind) = bound_client_kind {
        req.extensions_mut()
            .insert(BoundTokenClientKind(client_kind.clone()));
    }

    let method = req.method().clone();
    let project = extract_query_param(req.uri(), "project");
    let tools_override =
        ToolsModeOverride::from_query(extract_query_param(req.uri(), "tools").as_deref());
    let req_session_id = req
        .headers()
        .get("mcp-session-id")
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from);
    let auto_mode = project.is_none();
    let req_mcp_method = req
        .headers()
        .get("mcp-method")
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from);

    let client_identity = resolve_client_identity(Some(&token_name), bound_agent.as_deref(), None);

    let resp = next.run(req).await;
    let status = resp.status();
    let resp_session_id = resp
        .headers()
        .get("mcp-session-id")
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from);
    let effective_session_id = resp_session_id.or(req_session_id);
    let is_sse = resp
        .headers()
        .get(http::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|ct| ct.to_ascii_lowercase().contains("text/event-stream"));
    let is_long_stream = status.is_success()
        && is_sse
        && (method == http::Method::GET
            || req_mcp_method
                .as_deref()
                .is_some_and(|m| m.eq_ignore_ascii_case("subscriptions/listen")));

    tracing::info!(
        target: "zevan::gateway",
        token = %token_name,
        project = project.as_deref().unwrap_or("global"),
        method = %method,
        mcp_method = req_mcp_method.as_deref().unwrap_or("-"),
        streaming = is_long_stream,
        status = status.as_u16(),
        "gateway request completed"
    );

    if !status.is_success() {
        return resp;
    }

    if method == http::Method::DELETE {
        let canonical = canonical_client_identity(Some(&token_name), &client_identity);
        let cid = build_client_id(canonical, project.as_deref());
        state.clear_recent_activity(&cid);
        return resp;
    }

    if let Some(ref pid) = project
        && !state.current_snapshot().projects.contains_key(pid)
    {
        return resp;
    }

    if is_long_stream {
        let stream_id = format!("gw-stream-{}", uuid::Uuid::new_v4());
        let probe_project = project.clone();
        state.register_gateway_stream(
            stream_id.clone(),
            project,
            auto_mode,
            effective_session_id,
            client_identity,
            Some(token_name.clone()),
            bound_client_kind,
        );
        if let Some(ref pid) = probe_project {
            state.spawn_project_http_probes_if_needed(pid);
        }
        let state_for_guard = state.clone();
        return resp.map(move |body| {
            let guarded = GatewayStreamDropGuard {
                inner: body.into_data_stream(),
                state: state_for_guard,
                stream_id,
                token_name,
            };
            Body::from_stream(guarded)
        });
    }

    let http_ctx = SessionContext::new(
        project,
        auto_mode,
        client_identity,
        Some(token_name),
        bound_client_kind,
    )
    .with_tools_override(tools_override);
    state.record_gateway_http_request(http_ctx, effective_session_id.as_deref());

    resp
}

/// Admin-token authentication middleware for `/api/v1`, rejecting entry tokens.
pub(crate) async fn admin_auth_guard(
    State(state): State<Arc<GatewayState>>,
    req: Request<Body>,
    next: Next,
) -> Response {
    let snap = state.current_snapshot();
    let Some(token) = extract_bearer_token(req.headers()) else {
        let _ = state
            .store
            .record_rejected("admin_token", "missing admin token");
        return ZevanError::Unauthorized("missing admin token".into()).into_response();
    };

    if !constant_time_token_eq(token, &snap.config.data.admin_token) {
        let _ = state
            .store
            .record_rejected("admin_token", "admin token mismatch");
        return ZevanError::Unauthorized("invalid admin token".into()).into_response();
    }

    next.run(req).await
}

pub(crate) fn parse_listen_port(listen: &str) -> u16 {
    listen
        .parse::<std::net::SocketAddr>()
        .map(|a| a.port())
        .unwrap_or(18765)
}

fn verify_host_and_origin(
    headers: &HeaderMap,
    uri: &Uri,
    expected_port: u16,
) -> Result<(), String> {
    if let Some(host_val) = headers.get(http::header::HOST) {
        let host_str = host_val
            .to_str()
            .map_err(|_| "invalid Host header encoding".to_string())?
            .trim();
        let allowed = host_str.eq_ignore_ascii_case(&format!("127.0.0.1:{expected_port}"))
            || host_str.eq_ignore_ascii_case(&format!("localhost:{expected_port}"))
            || host_str.eq_ignore_ascii_case("127.0.0.1")
            || host_str.eq_ignore_ascii_case("localhost");
        if !allowed {
            return Err(format!("Rejected non-loopback Host header: {host_str}"));
        }
    } else if let Some(auth) = uri.authority() {
        let h = auth.host();
        if !h.eq_ignore_ascii_case("127.0.0.1") && !h.eq_ignore_ascii_case("localhost") {
            return Err(format!("Rejected non-loopback Authority: {auth}"));
        }
    } else {
        return Err("missing Host header".into());
    }

    if let Some(origin_val) = headers.get(http::header::ORIGIN) {
        let origin_str = origin_val
            .to_str()
            .map_err(|_| "invalid Origin header encoding".to_string())?
            .trim();
        let expect_ip = format!("http://127.0.0.1:{expected_port}");
        let expect_local = format!("http://localhost:{expected_port}");
        // Allow Tauri WebView2 desktop shell origins.
        let is_self = origin_str.eq_ignore_ascii_case(&expect_ip)
            || origin_str.eq_ignore_ascii_case(&expect_local)
            || origin_str.eq_ignore_ascii_case("http://tauri.localhost")
            || origin_str.eq_ignore_ascii_case("https://tauri.localhost");
        if !is_self {
            return Err(format!(
                "Rejected cross-origin Origin request: {origin_str}"
            ));
        }
    }

    Ok(())
}

fn extract_bearer_token(headers: &HeaderMap) -> Option<&str> {
    let raw = headers.get(http::header::AUTHORIZATION)?.to_str().ok()?;
    let trimmed = raw.trim();
    if trimmed.len() > 7 && trimmed[..7].eq_ignore_ascii_case("bearer ") {
        Some(trimmed[7..].trim())
    } else {
        None
    }
}

/// Resolves client identity by priority (bound agent -> named token -> clientInfo.name -> "default").
pub(crate) fn resolve_client_identity(
    token_name: Option<&str>,
    bound_agent: Option<&str>,
    raw_client_name: Option<&str>,
) -> String {
    if let Some(bound) = bound_agent.map(str::trim).filter(|s| !s.is_empty()) {
        return bound.to_string();
    }
    if let Some(name) = token_name
        .map(str::trim)
        .filter(|s| !s.is_empty() && !s.eq_ignore_ascii_case("default"))
    {
        return name.to_string();
    }
    if let Some(client) = raw_client_name.map(str::trim).filter(|s| !s.is_empty()) {
        return client.to_string();
    }
    "default".to_string()
}

pub(crate) fn extract_query_param(uri: &Uri, key: &str) -> Option<String> {
    let query = uri.query()?;
    url::form_urlencoded::parse(query.as_bytes())
        .find(|(k, _)| k == key)
        .map(|(_, v)| v.trim().to_string())
        .filter(|v| !v.is_empty())
}

/// Compares two token strings in constant time.
fn constant_time_token_eq(provided: &str, expected: &str) -> bool {
    use subtle::ConstantTimeEq;
    bool::from(provided.as_bytes().ct_eq(expected.as_bytes()))
}

/// Scans all configured entry tokens in constant time without early exit.
fn find_matching_entry_token<'a>(
    tokens: &'a [crate::config::EntryToken],
    provided: &str,
) -> Option<&'a crate::config::EntryToken> {
    let mut matched = None;
    for entry in tokens {
        if constant_time_token_eq(provided, &entry.token) {
            matched = Some(entry);
        }
    }
    matched
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::EntryToken;

    #[test]
    fn constant_time_token_comparison_matches_valid_and_rejects_invalid() {
        assert!(constant_time_token_eq(
            "zv_adm_demo_1234",
            "zv_adm_demo_1234"
        ));
        assert!(!constant_time_token_eq(
            "zv_adm_demo_1235",
            "zv_adm_demo_1234"
        ));
        assert!(!constant_time_token_eq("zv_adm_demo", "zv_adm_demo_1234"));
        assert!(!constant_time_token_eq("", "zv_adm_demo_1234"));

        let tokens = vec![
            EntryToken {
                name: "first".into(),
                token: "zv_ent_first_1111".into(),
                agent: None,
                client_kind: None,
                color: None,
            },
            EntryToken {
                name: "second".into(),
                token: "zv_ent_second_2222".into(),
                agent: None,
                client_kind: None,
                color: None,
            },
        ];
        assert_eq!(
            find_matching_entry_token(&tokens, "zv_ent_first_1111").map(|t| t.name.as_str()),
            Some("first")
        );
        assert_eq!(
            find_matching_entry_token(&tokens, "zv_ent_second_2222").map(|t| t.name.as_str()),
            Some("second")
        );
        assert!(find_matching_entry_token(&tokens, "zv_ent_wrong_3333").is_none());
    }
}
