//! MCP Streamable HTTP gateway entrypoint, authentication, and tool routing.

use std::{
    pin::Pin,
    sync::Arc,
    task::{Context, Poll},
    time::Instant,
};

use axum::{
    body::Body,
    extract::State,
    http::{HeaderMap, Request, StatusCode, Uri},
    middleware::Next,
    response::{IntoResponse, Response},
};
use chrono::Utc;
use futures::Stream;
use rmcp::{
    ErrorData as McpError, RoleServer, ServerHandler,
    model::{
        CallToolRequestParams, CallToolResponse, CallToolResult, ClientJsonRpcMessage,
        ContentBlock, DiscoverResult, GetExtensions, GetPromptRequestParams, GetPromptResponse,
        Implementation, InitializeRequestParams, InitializeResult, ListToolsResult,
        PaginatedRequestParams, ProtocolVersion, ReadResourceRequestParams, ReadResourceResponse,
        ResultType, ServerCapabilities, ServerConfig, ServerJsonRpcMessage, SubscriptionFilter,
    },
    service::{NotificationContext, RequestContext, SubscriptionContext},
    transport::streamable_http_server::{
        StreamableHttpServerConfig, StreamableHttpService,
        session::{
            EventStore, RestoreOutcome, ServerSseMessage, SessionId, SessionManager,
            local::{LocalSessionManager, LocalSessionManagerError, LocalSessionWorker},
        },
    },
};
use tokio_util::sync::CancellationToken;

use crate::{
    config::ConfigSnapshot,
    error::ZevanError,
    mcp_routing::{
        parse_scoped_prompt_name, parse_scoped_resource_uri, resolve_auto_call_target,
        resolve_visible_upstream_for_session, validate_tool_target_in_snapshot,
    },
    naming::{
        AUTO_CALL_TOOL, AUTO_USE_PROJECT_TOOL, SessionView, ToolTarget, build_auto_session_view,
        build_session_view_for_context, diagnose_blocked_tool, format_auto_project_tools_summary,
    },
    redact::{prepare_payload_for_storage, redact_error_text},
    state::{
        AutoProjectSwitchParams, GatewayEvent, GatewayState, SessionContext, SessionRegistration,
        build_client_id, canonical_client_identity, notify_tool_list_changed,
    },
    store::{CallStatus, OwnedCallRecord, PreparedPayload},
    upstream::{CallUpstreamParams, PeerForwardTarget, UpstreamCallOutcome, build_instance_key},
};

/// Built-in upstream name attributed to gateway meta-tools.
pub(crate) const BUILTIN_GATEWAY_UPSTREAM: &str = "zevan";

/// Active session ID injected into `initialize` request extensions.
#[derive(Debug, Clone)]
pub(crate) struct CurrentSessionId(pub String);

/// Matched entry token name recorded after authentication.
#[derive(Debug, Clone)]
pub(crate) struct MatchedTokenName(pub String);

/// Explicit bound agent name configured on the matched entry token.
#[derive(Debug, Clone)]
pub(crate) struct BoundTokenAgent(pub String);

/// Explicit preset client kind configured on the matched entry token.
#[derive(Debug, Clone)]
pub(crate) struct BoundTokenClientKind(pub String);

/// Wraps `LocalSessionManager` to track session creation, activity, SSE disconnects, and DELETE closes.
pub(crate) struct TrackingSessionManager {
    inner: Arc<LocalSessionManager>,
    state: Arc<GatewayState>,
}

impl TrackingSessionManager {
    pub(crate) fn new(inner: Arc<LocalSessionManager>, state: Arc<GatewayState>) -> Self {
        Self { inner, state }
    }
}

struct StreamActivityGuard<S> {
    inner: S,
    state: Arc<GatewayState>,
    session_id: String,
}

impl<S: Stream + Unpin> Stream for StreamActivityGuard<S> {
    type Item = S::Item;

    fn poll_next(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Option<Self::Item>> {
        Pin::new(&mut self.inner).poll_next(cx)
    }
}

impl<S> Drop for StreamActivityGuard<S> {
    fn drop(&mut self) {
        self.state.on_stream_closed(&self.session_id);
    }
}

impl SessionManager for TrackingSessionManager {
    type Error = LocalSessionManagerError;
    type Transport = rmcp::transport::WorkerTransport<LocalSessionWorker>;

    async fn create_session(&self) -> Result<(SessionId, Self::Transport), Self::Error> {
        self.inner.create_session().await
    }

    async fn initialize_session(
        &self,
        id: &SessionId,
        mut message: ClientJsonRpcMessage,
    ) -> Result<ServerJsonRpcMessage, Self::Error> {
        if let ClientJsonRpcMessage::Request(ref mut req) = message {
            req.request
                .extensions_mut()
                .insert(CurrentSessionId(id.to_string()));
        }
        self.inner.initialize_session(id, message).await
    }

    async fn has_session(&self, id: &SessionId) -> Result<bool, Self::Error> {
        self.inner.has_session(id).await
    }

    async fn close_session(&self, id: &SessionId) -> Result<(), Self::Error> {
        self.state.finalize_session(id.as_ref(), "closed");
        self.inner.close_session(id).await
    }

    async fn create_stream(
        &self,
        id: &SessionId,
        message: ClientJsonRpcMessage,
    ) -> Result<impl Stream<Item = ServerSseMessage> + Send + Sync + 'static, Self::Error> {
        self.state.touch_session(id.as_ref());
        self.inner.create_stream(id, message).await
    }

    async fn accept_message(
        &self,
        id: &SessionId,
        message: ClientJsonRpcMessage,
    ) -> Result<(), Self::Error> {
        self.state.touch_session(id.as_ref());
        self.inner.accept_message(id, message).await
    }

    async fn create_standalone_stream(
        &self,
        id: &SessionId,
    ) -> Result<impl Stream<Item = ServerSseMessage> + Send + Sync + 'static, Self::Error> {
        let stream = self.inner.create_standalone_stream(id).await?;
        let sid = id.to_string();
        self.state.on_stream_opened(&sid);
        Ok(StreamActivityGuard {
            inner: stream,
            state: self.state.clone(),
            session_id: sid,
        })
    }

    async fn resume(
        &self,
        id: &SessionId,
        last_event_id: String,
    ) -> Result<impl Stream<Item = ServerSseMessage> + Send + Sync + 'static, Self::Error> {
        let stream = self.inner.resume(id, last_event_id).await?;
        let sid = id.to_string();
        self.state.on_stream_opened(&sid);
        Ok(StreamActivityGuard {
            inner: stream,
            state: self.state.clone(),
            session_id: sid,
        })
    }

    async fn restore_session(
        &self,
        id: SessionId,
    ) -> Result<RestoreOutcome<Self::Transport>, Self::Error> {
        self.inner.restore_session(id).await
    }

    fn event_store(&self) -> Option<Arc<dyn EventStore>> {
        self.inner.event_store()
    }
}

/// Converges session offline state when `subscriptions/listen` exits or drops.
struct SubscriptionSessionGuard {
    state: Arc<GatewayState>,
    session_id: String,
}

impl Drop for SubscriptionSessionGuard {
    fn drop(&mut self) {
        self.state
            .finalize_session(&self.session_id, "subscription_closed");
    }
}

/// MCP server handler serving connected clients.
#[derive(Clone)]
pub(crate) struct ZevanMcpHandler {
    state: Arc<GatewayState>,
}

impl ZevanMcpHandler {
    pub(crate) fn new(state: Arc<GatewayState>) -> Self {
        Self { state }
    }

    /// Ensures the requested project ID is registered.
    fn ensure_registered_project(
        &self,
        snap: &ConfigSnapshot,
        project: Option<&str>,
        blocked_ctx: Option<(&str, Option<&str>)>,
    ) -> Result<(), McpError> {
        let Some(pid) = project else {
            return Ok(());
        };
        if snap.projects.contains_key(pid) {
            return Ok(());
        }
        // Record rejection audit entry
        let _ = self
            .state
            .store
            .record_rejected("unregistered_project", pid);
        if let Some((identity, token_name)) = blocked_ctx {
            let canonical_name = canonical_client_identity(token_name, identity);
            self.state.emit_event(GatewayEvent::CallBlocked {
                client_id: build_client_id(canonical_name, Some(pid)),
                client_name: canonical_name.to_string(),
                token_id: token_name.map(String::from),
                server_id: None,
                tool_name: format!("project:{pid}"),
                reason: format!("unregistered project: {pid}"),
                ts: Utc::now().timestamp_millis(),
            });
        }
        Err(McpError::invalid_params(
            format!("unregistered project: {pid}"),
            None,
        ))
    }

    /// Builds and activates a stateless inline tool view.
    /// In `auto_mode`, prefers reusing an active session or inheriting the stream project.
    fn activate_inline_view(
        &self,
        snap: &ConfigSnapshot,
        scope: &StatelessScope,
    ) -> (String, Option<String>, Arc<SessionView>) {
        let canonical_name =
            canonical_client_identity(scope.token_name.as_deref(), &scope.client_identity);

        if scope.auto_mode
            && let Some((existing_sid, active_project, existing_view)) =
                self.state.find_active_auto_session(canonical_name)
        {
            return (existing_sid, active_project, existing_view);
        }

        let effective_project = if scope.auto_mode {
            scope
                .project
                .clone()
                .or_else(|| self.state.find_auto_stream_project(canonical_name))
        } else {
            scope.project.clone()
        };

        let inline_id = format!(
            "inline:{}",
            build_client_id(
                canonical_name,
                if scope.auto_mode {
                    None
                } else {
                    effective_project.as_deref()
                },
            )
        );

        let build_lazy_view = || {
            let visibility_agent = snap.config.data.resolve_client_visibility_id(
                scope.client_kind.as_deref(),
                scope.bound_agent.as_deref(),
                scope.token_name.as_deref(),
                (!scope.raw_client_name.trim().is_empty())
                    .then_some(scope.raw_client_name.as_str()),
            );
            Arc::new(build_session_view_for_context(
                snap,
                &self.state.store,
                effective_project.as_deref(),
                &visibility_agent,
                scope.auto_mode,
            ))
        };
        let reg = scope.to_registration(String::new(), effective_project.clone());
        let (created_new, cached_view) = self
            .state
            .touch_or_register_inline_session(reg, build_lazy_view);
        if created_new && let Some(ref pid) = effective_project {
            self.state.spawn_project_http_probes_if_needed(pid);
        }
        let view = cached_view.unwrap_or_else(build_lazy_view);
        (inline_id, effective_project, view)
    }

    /// Prepares a redacted request payload for audit storage.
    fn prepare_request_payload(
        record_payloads: bool,
        arguments: Option<&rmcp::model::JsonObject>,
    ) -> Option<PreparedPayload> {
        if !record_payloads {
            return None;
        }
        let req_val = match arguments {
            Some(map) => serde_json::Value::Object(map.clone()),
            None => serde_json::Value::Object(serde_json::Map::new()),
        };
        prepare_payload_for_storage(req_val)
    }

    /// Prepares a redacted response payload for audit storage.
    fn prepare_result_payload(
        record_payloads: bool,
        res: &CallToolResult,
    ) -> Option<PreparedPayload> {
        if !record_payloads {
            return None;
        }
        serde_json::to_value(res)
            .ok()
            .and_then(prepare_payload_for_storage)
    }

    /// Persists a policy-blocked call record and broadcasts the event.
    #[allow(clippy::too_many_arguments)]
    fn record_blocked_call(
        &self,
        snap: &ConfigSnapshot,
        started: Instant,
        session_id: &str,
        project: Option<&str>,
        agent: &str,
        token_id: Option<String>,
        upstream: &str,
        tool: &str,
        reason: &str,
        arguments: Option<&rmcp::model::JsonObject>,
    ) {
        let prepared_req =
            Self::prepare_request_payload(snap.config.data.record_call_payloads, arguments);
        let (request_json, request_bytes, request_truncated) = match prepared_req {
            Some(p) => (Some(p.json), Some(p.original_bytes), p.truncated),
            None => (None, None, false),
        };
        let _ = self.state.store.enqueue_call(OwnedCallRecord {
            ts: 0,
            session_id: session_id.to_string(),
            project: project.unwrap_or("").to_string(),
            agent: agent.to_string(),
            upstream: upstream.to_string(),
            tool: tool.to_string(),
            duration_ms: started.elapsed().as_millis() as i64,
            status: CallStatus::Blocked,
            error: Some(redact_error_text(reason)),
            request_json,
            response_json: None,
            request_bytes,
            response_bytes: None,
            request_truncated,
            response_truncated: false,
        });

        let canonical_name = canonical_client_identity(token_id.as_deref(), agent).to_string();
        let client_id = build_client_id(&canonical_name, project);
        self.state.emit_event(GatewayEvent::CallBlocked {
            client_id,
            client_name: canonical_name,
            token_id,
            server_id: (!upstream.is_empty()).then(|| upstream.to_string()),
            tool_name: tool.to_string(),
            reason: reason.to_string(),
            ts: Utc::now().timestamp_millis(),
        });
    }

    /// Persists a call record for a built-in gateway meta-tool.
    #[allow(clippy::too_many_arguments)]
    fn record_builtin_call(
        &self,
        snap: &ConfigSnapshot,
        started: Instant,
        session_id: &str,
        project: Option<&str>,
        agent: &str,
        tool: &str,
        status: CallStatus,
        error: Option<&str>,
        arguments: Option<&rmcp::model::JsonObject>,
        result: Option<&CallToolResult>,
    ) {
        let record_payloads = snap.config.data.record_call_payloads;
        let prepared_req = Self::prepare_request_payload(record_payloads, arguments);
        let prepared_resp =
            result.and_then(|res| Self::prepare_result_payload(record_payloads, res));
        let (request_json, request_bytes, request_truncated) = match prepared_req {
            Some(p) => (Some(p.json), Some(p.original_bytes), p.truncated),
            None => (None, None, false),
        };
        let (response_json, response_bytes, response_truncated) = match prepared_resp {
            Some(p) => (Some(p.json), Some(p.original_bytes), p.truncated),
            None => (None, None, false),
        };
        let _ = self.state.store.enqueue_call(OwnedCallRecord {
            ts: 0,
            session_id: session_id.to_string(),
            project: project.unwrap_or("").to_string(),
            agent: agent.to_string(),
            upstream: BUILTIN_GATEWAY_UPSTREAM.to_string(),
            tool: tool.to_string(),
            duration_ms: started.elapsed().as_millis() as i64,
            status,
            error: error.map(redact_error_text),
            request_json,
            response_json,
            request_bytes,
            response_bytes,
            request_truncated,
            response_truncated,
        });
    }

    /// Normalizes a built-in meta-tool response and fills `ResultType::COMPLETE`.
    fn complete_tool_result(mut res: CallToolResult) -> CallToolResponse {
        res.result_type.get_or_insert(ResultType::COMPLETE);
        CallToolResponse::Complete(res)
    }

    /// Formats a hint listing currently available registered projects.
    fn available_projects_hint(snap: &ConfigSnapshot) -> String {
        if snap.projects.is_empty() {
            "No registered projects.".to_string()
        } else {
            let ids: Vec<&str> = snap.projects.keys().map(String::as_str).collect();
            format!("Available projects: {}", ids.join(", "))
        }
    }

    /// Updates the active project binding for an auto-routing session and its streams.
    /// Asynchronously emits `notifications/tools/list_changed` when supported by the connection.
    #[allow(clippy::too_many_arguments)]
    fn switch_auto_session_project(
        &self,
        snap: &ConfigSnapshot,
        session_id: &str,
        agent: &str,
        token_name: Option<&str>,
        client_kind: Option<&str>,
        target_project: Option<String>,
        fallback_peer: &rmcp::Peer<RoleServer>,
    ) -> Arc<SessionView> {
        let visibility_agent = snap.config.data.resolve_client_visibility_id(
            client_kind,
            None,
            token_name,
            Some(agent),
        );
        let new_view = Arc::new(build_auto_session_view(
            snap,
            &self.state.store,
            target_project.as_deref(),
            &visibility_agent,
        ));
        let probe_project = target_project.clone();
        let handles = self
            .state
            .set_auto_session_project(AutoProjectSwitchParams {
                session_id,
                agent,
                token_name,
                client_kind,
                target_project,
                new_view: new_view.clone(),
            });

        if let Some(ref pid) = probe_project {
            self.state.spawn_project_http_probes_if_needed(pid);
        } else {
            self.state.notify_offline_recheck();
        }

        let peers = if handles.peers.is_empty() {
            vec![fallback_peer.clone()]
        } else {
            handles.peers
        };
        notify_tool_list_changed(peers, handles.subscription_sinks);

        new_view
    }

    /// Handles the auto-routing built-in meta-tool `zevan__use_project`.
    #[allow(clippy::too_many_arguments)]
    fn handle_auto_use_project(
        &self,
        snap: &ConfigSnapshot,
        started: Instant,
        session_id: &str,
        current_project: Option<&str>,
        agent: &str,
        token_name: Option<&str>,
        client_kind: Option<&str>,
        arguments: Option<&rmcp::model::JsonObject>,
        peer: &rmcp::Peer<RoleServer>,
    ) -> Result<CallToolResponse, McpError> {
        let raw_project_val = arguments.and_then(|m| m.get("project"));
        let target_project = match raw_project_val {
            None | Some(serde_json::Value::Null) => None,
            Some(serde_json::Value::String(raw)) => {
                let trimmed = raw.trim();
                if trimmed.is_empty() {
                    None
                } else {
                    let Some((canonical, _)) = snap.find_project_case_insensitive(trimmed) else {
                        let hint = Self::available_projects_hint(snap);
                        let err_msg = format!("Project `{trimmed}` not found. {hint}");
                        let res = CallToolResult::error(vec![ContentBlock::text(err_msg.clone())]);
                        self.record_builtin_call(
                            snap,
                            started,
                            session_id,
                            current_project,
                            agent,
                            AUTO_USE_PROJECT_TOOL,
                            CallStatus::ToolError,
                            Some(&err_msg),
                            arguments,
                            Some(&res),
                        );
                        return Ok(Self::complete_tool_result(res));
                    };
                    Some(canonical.to_string())
                }
            }
            Some(_) => {
                let err_msg =
                    "Parameter `project` must be a project ID string, null, or empty string.";
                let res = CallToolResult::error(vec![ContentBlock::text(err_msg)]);
                self.record_builtin_call(
                    snap,
                    started,
                    session_id,
                    current_project,
                    agent,
                    AUTO_USE_PROJECT_TOOL,
                    CallStatus::ToolError,
                    Some(err_msg),
                    arguments,
                    Some(&res),
                );
                return Ok(Self::complete_tool_result(res));
            }
        };

        let new_view = self.switch_auto_session_project(
            snap,
            session_id,
            agent,
            token_name,
            client_kind,
            target_project.clone(),
            peer,
        );
        let summary = format_auto_project_tools_summary(snap, &new_view, target_project.as_deref());
        let res = CallToolResult::success(vec![ContentBlock::text(summary)]);
        self.record_builtin_call(
            snap,
            started,
            session_id,
            target_project.as_deref(),
            agent,
            AUTO_USE_PROJECT_TOOL,
            CallStatus::Ok,
            None,
            arguments,
            Some(&res),
        );
        Ok(Self::complete_tool_result(res))
    }

    /// Handles the built-in meta-tool `zevan__call_tool`, reusing filtering and forwarding paths.
    #[allow(clippy::too_many_arguments)]
    async fn handle_auto_call_tool(
        &self,
        snap: &ConfigSnapshot,
        started: Instant,
        session_id: String,
        mut project_opt: Option<String>,
        agent: String,
        token_id: Option<String>,
        client_kind: Option<String>,
        raw_client_name: String,
        mut view: Arc<SessionView>,
        arguments: Option<rmcp::model::JsonObject>,
        context: RequestContext<RoleServer>,
    ) -> Result<CallToolResponse, McpError> {
        let args_map = arguments.unwrap_or_default();

        let Some(raw_tool) = args_map
            .get("tool")
            .and_then(serde_json::Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        else {
            let err_msg = "Missing required parameter `tool` (target tool name).";
            let res = CallToolResult::error(vec![ContentBlock::text(err_msg)]);
            self.record_builtin_call(
                snap,
                started,
                &session_id,
                project_opt.as_deref(),
                &agent,
                AUTO_CALL_TOOL,
                CallStatus::ToolError,
                Some(err_msg),
                Some(&args_map),
                Some(&res),
            );
            return Ok(Self::complete_tool_result(res));
        };

        if raw_tool == AUTO_USE_PROJECT_TOOL || raw_tool == AUTO_CALL_TOOL {
            let err_msg = format!(
                "Recursive call to built-in meta-tool `{raw_tool}` via `{AUTO_CALL_TOOL}` is not supported."
            );
            self.record_blocked_call(
                snap,
                started,
                &session_id,
                project_opt.as_deref(),
                &agent,
                token_id,
                BUILTIN_GATEWAY_UPSTREAM,
                AUTO_CALL_TOOL,
                &err_msg,
                Some(&args_map),
            );
            return Ok(Self::complete_tool_result(CallToolResult::error(vec![
                ContentBlock::text(err_msg),
            ])));
        }

        let target_arguments: Option<rmcp::model::JsonObject> = match args_map.get("arguments") {
            None | Some(serde_json::Value::Null) => Some(serde_json::Map::new()),
            Some(serde_json::Value::Object(obj)) => Some(obj.clone()),
            Some(_) => {
                let err_msg = "Parameter `arguments` must be a JSON object.";
                let res = CallToolResult::error(vec![ContentBlock::text(err_msg)]);
                self.record_builtin_call(
                    snap,
                    started,
                    &session_id,
                    project_opt.as_deref(),
                    &agent,
                    AUTO_CALL_TOOL,
                    CallStatus::ToolError,
                    Some(err_msg),
                    Some(&args_map),
                    Some(&res),
                );
                return Ok(Self::complete_tool_result(res));
            }
        };

        // Synchronize project binding before CallStarted when project arg is provided
        // Non-empty switches to target, empty resets to global, omitted or null leaves unchanged
        if let Some(proj_val) = args_map.get("project")
            && !proj_val.is_null()
        {
            let Some(raw_proj) = proj_val.as_str() else {
                let err_msg = "Parameter `project` must be a project ID string or null.";
                let res = CallToolResult::error(vec![ContentBlock::text(err_msg)]);
                self.record_builtin_call(
                    snap,
                    started,
                    &session_id,
                    project_opt.as_deref(),
                    &agent,
                    AUTO_CALL_TOOL,
                    CallStatus::ToolError,
                    Some(err_msg),
                    Some(&args_map),
                    Some(&res),
                );
                return Ok(Self::complete_tool_result(res));
            };
            let trimmed_proj = raw_proj.trim();
            if trimmed_proj.is_empty() {
                if project_opt.is_some() {
                    view = self.switch_auto_session_project(
                        snap,
                        &session_id,
                        &agent,
                        token_id.as_deref(),
                        client_kind.as_deref(),
                        None,
                        &context.peer,
                    );
                    project_opt = None;
                }
            } else {
                let Some((canonical, _)) = snap.find_project_case_insensitive(trimmed_proj) else {
                    let hint = Self::available_projects_hint(snap);
                    let err_msg = format!("Project `{trimmed_proj}` not found. {hint}");
                    self.record_blocked_call(
                        snap,
                        started,
                        &session_id,
                        Some(trimmed_proj),
                        &agent,
                        token_id,
                        BUILTIN_GATEWAY_UPSTREAM,
                        AUTO_CALL_TOOL,
                        &err_msg,
                        Some(&args_map),
                    );
                    return Ok(Self::complete_tool_result(CallToolResult::error(vec![
                        ContentBlock::text(err_msg),
                    ])));
                };
                if project_opt.as_deref() != Some(canonical) {
                    view = self.switch_auto_session_project(
                        snap,
                        &session_id,
                        &agent,
                        token_id.as_deref(),
                        client_kind.as_deref(),
                        Some(canonical.to_string()),
                        &context.peer,
                    );
                    project_opt = Some(canonical.to_string());
                }
            }
        }

        let client_hint = if raw_client_name.trim().is_empty() {
            agent.as_str()
        } else {
            raw_client_name.as_str()
        };
        let visibility_agent = snap.config.data.resolve_client_visibility_id(
            client_kind.as_deref(),
            None,
            token_id.as_deref(),
            Some(client_hint),
        );

        let target_opt = match resolve_auto_call_target(
            snap,
            &self.state.store,
            &view,
            project_opt.as_deref(),
            &visibility_agent,
            raw_tool,
        ) {
            Ok(target) => target,
            Err(err_msg) => {
                let res = CallToolResult::error(vec![ContentBlock::text(err_msg.clone())]);
                self.record_builtin_call(
                    snap,
                    started,
                    &session_id,
                    project_opt.as_deref(),
                    &agent,
                    AUTO_CALL_TOOL,
                    CallStatus::ToolError,
                    Some(&err_msg),
                    Some(&args_map),
                    Some(&res),
                );
                return Ok(Self::complete_tool_result(res));
            }
        };

        let Some(target) = target_opt else {
            let diag = diagnose_blocked_tool(
                snap,
                &self.state.store,
                project_opt.as_deref(),
                true,
                &visibility_agent,
                raw_tool,
                true,
            );
            self.record_blocked_call(
                snap,
                started,
                &session_id,
                diag.project.as_deref(),
                &agent,
                token_id,
                &diag.upstream,
                &diag.tool,
                &diag.reason,
                Some(&args_map),
            );
            let user_msg = if diag.reason.contains("was renamed to") {
                diag.reason
            } else {
                format!(
                    "Tool `{raw_tool}` not found or not permitted (verify project activation and service/tool status)."
                )
            };
            return Ok(Self::complete_tool_result(CallToolResult::error(vec![
                ContentBlock::text(user_msg),
            ])));
        };

        // Synchronize active project before CallStarted when invoking an enabled project-scoped upstream
        let t_proj = Some(target.defined_in.as_str());
        if target.defined_in != "global"
            && project_opt.as_deref() != t_proj
            && validate_tool_target_in_snapshot(snap, &target, &visibility_agent).is_ok()
        {
            self.switch_auto_session_project(
                snap,
                &session_id,
                &agent,
                token_id.as_deref(),
                client_kind.as_deref(),
                Some(target.defined_in.clone()),
                &context.peer,
            );
            project_opt = Some(target.defined_in.clone());
        }

        self.execute_upstream_tool_call(
            snap,
            started,
            session_id,
            project_opt,
            agent,
            &visibility_agent,
            token_id,
            &target,
            target_arguments,
            context,
        )
        .await
    }

    /// Executes an upstream tool call with live safety checks, timeout, result normalization, and audit logging.
    #[allow(clippy::too_many_arguments)]
    async fn execute_upstream_tool_call(
        &self,
        snap: &ConfigSnapshot,
        started: Instant,
        session_id: String,
        session_project: Option<String>,
        agent: String,
        visibility_agent: &str,
        token_id: Option<String>,
        target: &ToolTarget,
        arguments: Option<rmcp::model::JsonObject>,
        context: RequestContext<RoleServer>,
    ) -> Result<CallToolResponse, McpError> {
        // Project upstreams belong to that project; global upstreams belong to global
        let target_project = if target.defined_in == "global" {
            None
        } else {
            Some(target.defined_in.as_str())
        };
        let canonical_name = canonical_client_identity(token_id.as_deref(), &agent).to_string();
        let client_id = build_client_id(&canonical_name, target_project);

        let def = match validate_tool_target_in_snapshot(snap, target, visibility_agent) {
            Ok(def) => def,
            Err(reason) => {
                self.record_blocked_call(
                    snap,
                    started,
                    &session_id,
                    target_project,
                    &agent,
                    token_id,
                    &target.upstream,
                    &target.original_name,
                    &reason,
                    arguments.as_ref(),
                );
                return Ok(Self::complete_tool_result(CallToolResult::error(vec![
                    ContentBlock::text(reason),
                ])));
            }
        };

        // Prefer the upstream's owning project for template expansion
        // Fall back to the active session project when a global upstream references project template variables
        let runtime_project = target_project.or(session_project.as_deref());
        let project_root = runtime_project
            .and_then(|pid| snap.projects.get(pid))
            .map(|p| p.data.root.as_str());

        let inst_key = build_instance_key(
            def.effective_share(),
            &target.upstream,
            runtime_project,
            &session_id,
        );

        let call_id = uuid::Uuid::new_v4().to_string();
        self.state.emit_event(GatewayEvent::CallStarted {
            call_id: call_id.clone(),
            client_id: client_id.clone(),
            client_name: canonical_name.clone(),
            token_id,
            server_id: target.upstream.clone(),
            tool_name: target.original_name.clone(),
            project_id: target_project.map(String::from),
            ts: Utc::now().timestamp_millis(),
        });

        let record_payloads = snap.config.data.record_call_payloads;
        let prepared_request = Self::prepare_request_payload(record_payloads, arguments.as_ref());

        let progress_token = context.meta.get_progress_token();
        let idle_timeout = self.state.effective_call_idle_timeout(snap);
        let outcome = self
            .state
            .upstream_pool
            .call_tool(CallUpstreamParams {
                key: inst_key,
                defined_in: &target.defined_in,
                def,
                project: runtime_project,
                project_root,
                agent: &agent,
                tool_name: &target.original_name,
                arguments,
                progress_token,
                downstream_peer: Some(context.peer.clone()),
                cancel_token: context.ct.clone(),
                idle_timeout,
            })
            .await;

        let duration_ms = started.elapsed().as_millis() as i64;
        let project_for_log = target_project.unwrap_or("");
        let finish_meta = ToolCallFinish {
            session_id: &session_id,
            project: project_for_log,
            agent: &agent,
            client_id: &client_id,
            canonical_name: &canonical_name,
            upstream: &target.upstream,
            tool: &target.original_name,
            call_id: &call_id,
            duration_ms,
            prepared_request: prepared_request.as_ref(),
        };

        match outcome {
            UpstreamCallOutcome::Result(mut res) => {
                // Legacy MCP upstreams omit result_type; default to ResultType::COMPLETE
                // Newer clients receive `"resultType": "complete"`; rmcp strips it automatically for older clients
                res.result_type.get_or_insert(ResultType::COMPLETE);

                let is_err = res.is_error == Some(true);
                let err_preview = is_err.then(|| redact_error_text(&extract_tool_error_text(&res)));
                let prepared_response = if record_payloads {
                    serde_json::to_value(&res)
                        .ok()
                        .and_then(prepare_payload_for_storage)
                } else {
                    None
                };
                let status = if is_err {
                    CallStatus::ToolError
                } else {
                    CallStatus::Ok
                };
                self.finish_tool_call(
                    &finish_meta,
                    status,
                    !is_err,
                    err_preview.as_deref(),
                    prepared_response.as_ref(),
                );
                Ok(CallToolResponse::Complete(res))
            }
            UpstreamCallOutcome::Failed(err_msg) => {
                let safe_err = redact_error_text(&err_msg);
                self.finish_tool_call(
                    &finish_meta,
                    CallStatus::Failed,
                    false,
                    Some(&safe_err),
                    None,
                );
                Ok(Self::complete_tool_result(CallToolResult::error(vec![
                    ContentBlock::text(safe_err),
                ])))
            }
            UpstreamCallOutcome::Cancelled => {
                self.finish_tool_call(
                    &finish_meta,
                    CallStatus::Cancelled,
                    false,
                    Some("request cancelled by client"),
                    None,
                );
                Err(McpError::internal_error("request cancelled", None))
            }
            UpstreamCallOutcome::TimedOut(timeout) => {
                let err_msg = format!(
                    "UPSTREAM_TIMEOUT: upstream returned no result or progress within {}ms",
                    timeout.as_millis()
                );
                self.finish_tool_call(
                    &finish_meta,
                    CallStatus::Failed,
                    false,
                    Some(&err_msg),
                    None,
                );
                Err(McpError::internal_error(err_msg, None))
            }
        }
    }
}

/// Parameters for finalizing a tool call audit record and completion event.
struct ToolCallFinish<'a> {
    // Session ID
    session_id: &'a str,
    // Project identifier
    project: &'a str,
    // Client identifier
    agent: &'a str,
    // Stable client ID
    client_id: &'a str,
    // Canonical client name
    canonical_name: &'a str,
    // Upstream name
    upstream: &'a str,
    // Original tool name
    tool: &'a str,
    // Call ID
    call_id: &'a str,
    // Elapsed duration in milliseconds
    duration_ms: i64,
    // Prepared request payload
    prepared_request: Option<&'a PreparedPayload>,
}

impl ZevanMcpHandler {
    /// Enqueues a call audit record and broadcasts the call-finished event.
    fn finish_tool_call(
        &self,
        meta: &ToolCallFinish<'_>,
        status: CallStatus,
        ok: bool,
        error: Option<&str>,
        prepared_response: Option<&PreparedPayload>,
    ) {
        // Enqueue call audit record asynchronously to avoid blocking worker threads on the hot path
        let _ = self.state.store.enqueue_call(OwnedCallRecord {
            ts: 0,
            session_id: meta.session_id.to_string(),
            project: meta.project.to_string(),
            agent: meta.agent.to_string(),
            upstream: meta.upstream.to_string(),
            tool: meta.tool.to_string(),
            duration_ms: meta.duration_ms,
            status,
            error: error.map(redact_error_text),
            request_json: meta.prepared_request.map(|p| p.json.clone()),
            response_json: prepared_response.map(|p| p.json.clone()),
            request_bytes: meta.prepared_request.map(|p| p.original_bytes),
            response_bytes: prepared_response.map(|p| p.original_bytes),
            request_truncated: meta.prepared_request.is_some_and(|p| p.truncated),
            response_truncated: prepared_response.is_some_and(|p| p.truncated),
        });
        // Broadcast call-finished event
        self.state.emit_event(GatewayEvent::CallFinished {
            call_id: meta.call_id.to_string(),
            client_id: meta.client_id.to_string(),
            client_name: meta.canonical_name.to_string(),
            server_id: meta.upstream.to_string(),
            tool_name: meta.tool.to_string(),
            ok,
            duration_ms: meta.duration_ms,
            ts: Utc::now().timestamp_millis(),
        });
    }
}

impl ServerHandler for ZevanMcpHandler {
    fn get_info(&self) -> ServerConfig {
        let caps = ServerCapabilities::builder()
            .enable_tools()
            .enable_tool_list_changed()
            .build();
        ServerConfig::new(caps)
            .with_server_info(Implementation::new("zevan", env!("CARGO_PKG_VERSION")))
            .with_protocol_version(ProtocolVersion::V_2025_03_26)
    }

    fn accepted_subscription_filter(
        &self,
        requested: &SubscriptionFilter,
    ) -> Option<SubscriptionFilter> {
        let mut accepted = SubscriptionFilter::default();
        accepted.tools_list_changed = requested.tools_list_changed;
        Some(accepted)
    }

    async fn discover(
        &self,
        context: RequestContext<RoleServer>,
    ) -> Result<DiscoverResult, McpError> {
        let snap = self.state.current_snapshot();
        let scope = extract_stateless_scope(&context);
        self.ensure_registered_project(
            &snap,
            scope.project.as_deref(),
            Some((&scope.client_identity, scope.token_name.as_deref())),
        )?;

        let (_, _, view) = self.activate_inline_view(&snap, &scope);
        let mut info = self.get_info();
        info.instructions = view.instructions.clone();

        Ok(DiscoverResult::from_server_info(
            self.supported_protocol_versions().into_owned(),
            info,
        ))
    }

    async fn listen(&self, context: SubscriptionContext) -> Result<(), McpError> {
        let snap = self.state.current_snapshot();
        let scope = extract_stateless_scope(context.request_context());
        self.ensure_registered_project(&snap, scope.project.as_deref(), None)?;

        let visibility_agent = snap.config.data.resolve_client_visibility_id(
            scope.client_kind.as_deref(),
            scope.bound_agent.as_deref(),
            scope.token_name.as_deref(),
            (!scope.raw_client_name.trim().is_empty()).then_some(scope.raw_client_name.as_str()),
        );
        let view = build_session_view_for_context(
            &snap,
            &self.state.store,
            scope.project.as_deref(),
            &visibility_agent,
            scope.auto_mode,
        );
        let session_id = format!("sub-{}", uuid::Uuid::new_v4());
        let probe_project = scope.project.clone();
        let sub_reg = scope.to_registration(session_id.clone(), probe_project.clone());
        self.state
            .register_persistent(sub_reg, Some(context.sink().clone()), view);
        if let Some(ref pid) = probe_project {
            self.state.spawn_project_http_probes_if_needed(pid);
        }

        let _guard = SubscriptionSessionGuard {
            state: self.state.clone(),
            session_id,
        };
        context.cancelled().await;
        Ok(())
    }

    async fn initialize(
        &self,
        request: InitializeRequestParams,
        context: RequestContext<RoleServer>,
    ) -> Result<InitializeResult, McpError> {
        let snap = self.state.current_snapshot();
        let req_scope = extract_request_token_scope(&context);
        let client_name = request.client_info.name.clone();
        let client_version = request.client_info.version.clone();
        let client_identity = resolve_client_identity(
            req_scope.token_name.as_deref(),
            req_scope.bound_agent.as_deref(),
            Some(client_name.as_str()),
        );

        // Verify project registration
        self.ensure_registered_project(
            &snap,
            req_scope.project.as_deref(),
            Some((&client_identity, req_scope.token_name.as_deref())),
        )?;

        let mut init_res = self.negotiate_initialize(&request)?;
        let visibility_agent = snap.config.data.resolve_client_visibility_id(
            req_scope.client_kind.as_deref(),
            req_scope.bound_agent.as_deref(),
            req_scope.token_name.as_deref(),
            Some(client_name.as_str()),
        );

        let session_id = context
            .extensions
            .get::<CurrentSessionId>()
            .map(|s| s.0.clone())
            .or_else(|| extract_session_id_from_context(&context))
            .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());

        let view = build_session_view_for_context(
            &snap,
            &self.state.store,
            req_scope.project.as_deref(),
            &visibility_agent,
            req_scope.auto_mode,
        );
        let instructions = view.instructions.clone();

        let probe_project = req_scope.project.clone();
        let sess_ctx = SessionContext::new(
            req_scope.project,
            req_scope.auto_mode,
            client_identity,
            req_scope.token_name,
            req_scope.client_kind,
        );
        self.state.register_persistent(
            SessionRegistration::new(session_id, sess_ctx, client_name, client_version),
            None,
            view,
        );
        if let Some(ref pid) = probe_project {
            self.state.spawn_project_http_probes_if_needed(pid);
        }

        context.peer.set_peer_info(request.clone());
        init_res.instructions = instructions;
        Ok(init_res)
    }

    async fn on_initialized(&self, context: NotificationContext<RoleServer>) {
        if let Some(sid) = context
            .extensions
            .get::<http::request::Parts>()
            .and_then(|p| p.headers.get("mcp-session-id"))
            .and_then(|v| v.to_str().ok())
        {
            self.state.attach_session_peer(sid, context.peer);
        }
    }

    async fn list_tools(
        &self,
        _request: Option<PaginatedRequestParams>,
        context: RequestContext<RoleServer>,
    ) -> Result<ListToolsResult, McpError> {
        let snap = self.state.current_snapshot();
        if let Some(sid) = extract_session_id_from_context(&context)
            && let Some(view) = self.state.with_session_touched(&sid, |s| s.view.clone())
        {
            return Ok(ListToolsResult::with_all_items(view.tools.clone()));
        }

        // Handle stateless request without an active session
        let scope = extract_stateless_scope(&context);
        self.ensure_registered_project(&snap, scope.project.as_deref(), None)?;
        let (_, _, view) = self.activate_inline_view(&snap, &scope);
        Ok(ListToolsResult::with_all_items(view.tools.clone()))
    }

    async fn read_resource(
        &self,
        mut request: ReadResourceRequestParams,
        context: RequestContext<RoleServer>,
    ) -> Result<ReadResourceResponse, McpError> {
        let (upstream_name, forwarded_uri) = parse_scoped_resource_uri(&request.uri)?;
        request.uri = forwarded_uri;
        let res = self
            .forward_upstream_rpc(
                &context,
                &upstream_name,
                "resource",
                ForwardRpcOp::ReadResource(request),
            )
            .await?;
        let ForwardRpcResult::ReadResource(inner) = res else {
            return Err(McpError::internal_error(
                "unexpected resource response type",
                None,
            ));
        };
        Ok(ReadResourceResponse::Complete(inner))
    }

    async fn get_prompt(
        &self,
        mut request: GetPromptRequestParams,
        context: RequestContext<RoleServer>,
    ) -> Result<GetPromptResponse, McpError> {
        let (upstream_name, forwarded_name) = parse_scoped_prompt_name(&request.name)?;
        request.name = forwarded_name;
        let res = self
            .forward_upstream_rpc(
                &context,
                &upstream_name,
                "prompt",
                ForwardRpcOp::GetPrompt(request),
            )
            .await?;
        let ForwardRpcResult::GetPrompt(inner) = res else {
            return Err(McpError::internal_error(
                "unexpected prompt response type",
                None,
            ));
        };
        Ok(GetPromptResponse::Complete(inner))
    }

    async fn call_tool(
        &self,
        request: CallToolRequestParams,
        context: RequestContext<RoleServer>,
    ) -> Result<CallToolResponse, McpError> {
        let started = Instant::now();
        let snap = self.state.current_snapshot();

        // Resolve active session and tool view
        let req_sid = extract_session_id_from_context(&context);
        let found_session = req_sid.as_deref().and_then(|sid| {
            self.state.with_session_touched(sid, |s| {
                (
                    sid.to_string(),
                    s.project.clone(),
                    s.auto_mode,
                    s.agent.clone(),
                    s.token_name.clone(),
                    s.client_kind.clone(),
                    s.client_name.clone(),
                    s.view.clone(),
                )
            })
        });
        let (
            session_id,
            mut project_opt,
            auto_mode,
            agent,
            token_id,
            client_kind,
            raw_client_name,
            view,
        ) = match found_session {
            Some(existing) => existing,
            None => {
                let scope = extract_stateless_scope(&context);
                if let Some(ref pid) = scope.project
                    && !snap.projects.contains_key(pid)
                {
                    let _ = self
                        .state
                        .store
                        .record_rejected("unregistered_project", pid);
                    let canonical = canonical_client_identity(
                        scope.token_name.as_deref(),
                        &scope.client_identity,
                    );
                    let inline_sid = format!("inline:{}", build_client_id(canonical, Some(pid)));
                    let reason = format!("unregistered project: {pid}");
                    self.record_blocked_call(
                        &snap,
                        started,
                        &inline_sid,
                        Some(pid),
                        &scope.client_identity,
                        scope.token_name,
                        "",
                        request.name.as_ref(),
                        &reason,
                        request.arguments.as_ref(),
                    );
                    return Err(McpError::invalid_params(reason, None));
                }
                let (active_sid, active_proj, vw) = self.activate_inline_view(&snap, &scope);
                (
                    active_sid,
                    active_proj,
                    scope.auto_mode,
                    scope.client_identity,
                    scope.token_name,
                    scope.client_kind,
                    scope.raw_client_name,
                    vw,
                )
            }
        };

        let exposed_name = request.name.as_ref();
        if auto_mode {
            if exposed_name == AUTO_USE_PROJECT_TOOL {
                return self.handle_auto_use_project(
                    &snap,
                    started,
                    &session_id,
                    project_opt.as_deref(),
                    &agent,
                    token_id.as_deref(),
                    client_kind.as_deref(),
                    request.arguments.as_ref(),
                    &context.peer,
                );
            }
            if exposed_name == AUTO_CALL_TOOL {
                return self
                    .handle_auto_call_tool(
                        &snap,
                        started,
                        session_id,
                        project_opt,
                        agent,
                        token_id,
                        client_kind,
                        raw_client_name,
                        view,
                        request.arguments,
                        context,
                    )
                    .await;
            }
        }

        let client_hint = if raw_client_name.trim().is_empty() {
            agent.as_str()
        } else {
            raw_client_name.as_str()
        };
        let visibility_agent = snap.config.data.resolve_client_visibility_id(
            client_kind.as_deref(),
            None,
            token_id.as_deref(),
            Some(client_hint),
        );

        let Some(target) = view.mapping.get(exposed_name).cloned() else {
            let diag = diagnose_blocked_tool(
                &snap,
                &self.state.store,
                project_opt.as_deref(),
                auto_mode,
                &visibility_agent,
                exposed_name,
                false,
            );
            self.record_blocked_call(
                &snap,
                started,
                &session_id,
                diag.project.as_deref(),
                &agent,
                token_id,
                &diag.upstream,
                &diag.tool,
                &diag.reason,
                request.arguments.as_ref(),
            );
            let err_msg = if diag.reason.contains("was renamed to") {
                diag.reason
            } else {
                format!("Tool `{exposed_name}` not found")
            };
            return Err(McpError::invalid_params(err_msg, None));
        };

        // In auto mode, synchronize project binding before CallStarted when directly calling an enabled project tool
        let t_proj = Some(target.defined_in.as_str());
        if auto_mode
            && target.defined_in != "global"
            && project_opt.as_deref() != t_proj
            && validate_tool_target_in_snapshot(&snap, &target, &visibility_agent).is_ok()
        {
            self.switch_auto_session_project(
                &snap,
                &session_id,
                &agent,
                token_id.as_deref(),
                client_kind.as_deref(),
                Some(target.defined_in.clone()),
                &context.peer,
            );
            project_opt = Some(target.defined_in.clone());
        }

        self.execute_upstream_tool_call(
            &snap,
            started,
            session_id,
            project_opt,
            agent,
            &visibility_agent,
            token_id,
            &target,
            request.arguments,
            context,
        )
        .await
    }
}

impl ZevanMcpHandler {
    /// Resolves session context for forwarded resource or prompt requests.
    fn resolve_request_session_context(
        &self,
        snap: &ConfigSnapshot,
        context: &RequestContext<RoleServer>,
    ) -> Result<(String, Option<String>, bool, String, String), McpError> {
        if let Some(sid) = extract_session_id_from_context(context)
            && let Some(resolved) = self.state.with_session_touched(&sid, |sess| {
                let client_hint = if sess.client_name.trim().is_empty() {
                    sess.agent.as_str()
                } else {
                    sess.client_name.as_str()
                };
                let visibility_agent = snap.config.data.resolve_client_visibility_id(
                    sess.client_kind.as_deref(),
                    None,
                    sess.token_name.as_deref(),
                    Some(client_hint),
                );
                (
                    sid.clone(),
                    sess.project.clone(),
                    sess.auto_mode,
                    sess.agent.clone(),
                    visibility_agent,
                )
            })
        {
            return Ok(resolved);
        }
        let scope = extract_stateless_scope(context);
        self.ensure_registered_project(snap, scope.project.as_deref(), None)?;
        let visibility_agent = snap.config.data.resolve_client_visibility_id(
            scope.client_kind.as_deref(),
            scope.bound_agent.as_deref(),
            scope.token_name.as_deref(),
            (!scope.raw_client_name.trim().is_empty()).then_some(scope.raw_client_name.as_str()),
        );
        let (sid, active_proj, _) = self.activate_inline_view(snap, &scope);
        Ok((
            sid,
            active_proj,
            scope.auto_mode,
            scope.client_identity,
            visibility_agent,
        ))
    }

    /// Validates session permissions, locates the visible upstream, and forwards RPC with shared progress/timeout handling.
    async fn forward_upstream_rpc(
        &self,
        context: &RequestContext<RoleServer>,
        upstream_name: &str,
        resource_label: &str,
        op: ForwardRpcOp,
    ) -> Result<ForwardRpcResult, McpError> {
        let snap = self.state.current_snapshot();
        let (session_id, project_opt, auto_mode, agent, visibility_agent) =
            self.resolve_request_session_context(&snap, context)?;

        let (defined_in, def) = resolve_visible_upstream_for_session(
            &snap,
            project_opt.as_deref(),
            auto_mode,
            &visibility_agent,
            upstream_name,
        )
        .ok_or_else(|| {
            McpError::invalid_params(
                format!(
                    "upstream `{upstream_name}` for {resource_label} not found or not permitted"
                ),
                None,
            )
        })?;

        let runtime_project = if defined_in == "global" {
            project_opt.as_deref()
        } else {
            Some(defined_in.as_str())
        };
        let project_root = runtime_project
            .and_then(|pid| snap.projects.get(pid))
            .map(|p| p.data.root.as_str());
        let target = PeerForwardTarget {
            key: build_instance_key(
                def.effective_share(),
                upstream_name,
                runtime_project,
                &session_id,
            ),
            defined_in: &defined_in,
            def,
            project: runtime_project,
            project_root,
            agent: &agent,
            progress_token: context.meta.get_progress_token(),
            downstream_peer: Some(context.peer.clone()),
            cancel_token: context.ct.clone(),
            idle_timeout: self.state.effective_call_idle_timeout(&snap),
        };
        let res = match op {
            ForwardRpcOp::ReadResource(req) => self
                .state
                .upstream_pool
                .read_resource(target, req)
                .await
                .map(ForwardRpcResult::ReadResource),
            ForwardRpcOp::GetPrompt(req) => self
                .state
                .upstream_pool
                .get_prompt(target, req)
                .await
                .map(ForwardRpcResult::GetPrompt),
        };
        res.map_err(|e| McpError::internal_error(e, None))
    }
}

enum ForwardRpcOp {
    ReadResource(ReadResourceRequestParams),
    GetPrompt(GetPromptRequestParams),
}

enum ForwardRpcResult {
    ReadResource(rmcp::model::ReadResourceResult),
    GetPrompt(rmcp::model::GetPromptResult),
}

pub(crate) fn build_mcp_service(
    state: Arc<GatewayState>,
    shutdown_ct: CancellationToken,
) -> StreamableHttpService<ZevanMcpHandler, TrackingSessionManager> {
    let snap = state.current_snapshot();
    let port = state.effective_listen_port(&snap);
    let session_mgr = Arc::new(TrackingSessionManager::new(
        state.local_session_mgr.clone(),
        state.clone(),
    ));

    let server_cfg = StreamableHttpServerConfig::default()
        .with_cancellation_token(shutdown_ct)
        .with_allowed_hosts([
            "127.0.0.1".to_string(),
            "localhost".to_string(),
            format!("127.0.0.1:{port}"),
            format!("localhost:{port}"),
        ])
        .with_allowed_origins([
            format!("http://127.0.0.1:{port}"),
            format!("http://localhost:{port}"),
        ]);

    let handler_state = state;
    StreamableHttpService::new(
        move || Ok(ZevanMcpHandler::new(handler_state.clone())),
        session_mgr,
        server_cfg,
    )
}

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
/// Converges offline state immediately on drop when the stream or client TCP connection closes.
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
    let req_session_id = req
        .headers()
        .get("mcp-session-id")
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from);
    // Enable automatic project routing when no explicit project query param is given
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

    // Log only a redacted connection summary; never log plaintext tokens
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

    // Return JSON-RPC error for unregistered projects without recording an online session or activity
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
    );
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

fn extract_session_id_from_context(context: &RequestContext<RoleServer>) -> Option<String> {
    context
        .extensions
        .get::<http::request::Parts>()
        .and_then(|parts| parts.headers.get("mcp-session-id"))
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from)
}

/// Resolves client identity by priority.
/// Prefers bound agent or named token, then `clientInfo.name`,
/// falling back to `"default"` when none are set.
fn resolve_client_identity(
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

/// Token and routing scope extracted from an incoming request.
struct RequestTokenScope {
    // Explicit project ID; enables strict single-project isolation when present
    project: Option<String>,
    // Auto-routing flag: true when project is omitted, always false when specified
    auto_mode: bool,
    // Matched token name
    token_name: Option<String>,
    // Bound agent name
    bound_agent: Option<String>,
    // Preset client kind
    client_kind: Option<String>,
}

impl Default for RequestTokenScope {
    fn default() -> Self {
        Self {
            project: None,
            auto_mode: true,
            token_name: None,
            bound_agent: None,
            client_kind: None,
        }
    }
}

/// Extracts request token extensions and project query parameters.
fn extract_request_token_scope(context: &RequestContext<RoleServer>) -> RequestTokenScope {
    context
        .extensions
        .get::<http::request::Parts>()
        .map(|parts| {
            let project = extract_query_param(&parts.uri, "project");
            let auto_mode = project.is_none();
            RequestTokenScope {
                project,
                auto_mode,
                token_name: parts
                    .extensions
                    .get::<MatchedTokenName>()
                    .map(|t| t.0.clone()),
                bound_agent: parts
                    .extensions
                    .get::<BoundTokenAgent>()
                    .map(|b| b.0.clone()),
                client_kind: parts
                    .extensions
                    .get::<BoundTokenClientKind>()
                    .map(|k| k.0.clone()),
            }
        })
        .unwrap_or_default()
}

struct StatelessScope {
    project: Option<String>,
    auto_mode: bool,
    client_identity: String,
    token_name: Option<String>,
    bound_agent: Option<String>,
    client_kind: Option<String>,
    raw_client_name: String,
    raw_client_version: String,
}

impl StatelessScope {
    /// Converts stateless scope metadata into a session registration payload.
    fn to_registration(&self, id: String, project: Option<String>) -> SessionRegistration {
        let ctx = SessionContext::new(
            project,
            self.auto_mode,
            self.client_identity.clone(),
            self.token_name.clone(),
            self.client_kind.clone(),
        );
        SessionRegistration::new(
            id,
            ctx,
            self.raw_client_name.clone(),
            self.raw_client_version.clone(),
        )
    }
}

/// Extracts stateless scope parameters from a request context.
fn extract_stateless_scope(context: &RequestContext<RoleServer>) -> StatelessScope {
    let req_scope = extract_request_token_scope(context);
    let client_info = context.client_info();
    let raw_client_name = client_info
        .as_ref()
        .map(|info| info.name.clone())
        .unwrap_or_default();
    let raw_client_version = client_info
        .as_ref()
        .map(|info| info.version.clone())
        .unwrap_or_default();
    let client_identity = resolve_client_identity(
        req_scope.token_name.as_deref(),
        req_scope.bound_agent.as_deref(),
        (!raw_client_name.trim().is_empty()).then_some(raw_client_name.as_str()),
    );
    StatelessScope {
        project: req_scope.project,
        auto_mode: req_scope.auto_mode,
        client_identity,
        token_name: req_scope.token_name,
        bound_agent: req_scope.bound_agent,
        client_kind: req_scope.client_kind,
        raw_client_name,
        raw_client_version,
    }
}

pub(crate) fn extract_query_param(uri: &Uri, key: &str) -> Option<String> {
    let query = uri.query()?;
    url::form_urlencoded::parse(query.as_bytes())
        .find(|(k, _)| k == key)
        .map(|(_, v)| v.trim().to_string())
        .filter(|v| !v.is_empty())
}

fn extract_tool_error_text(res: &CallToolResult) -> String {
    let mut parts = Vec::new();
    for item in &res.content {
        if let Some(txt) = item.as_text() {
            parts.push(txt.text.as_str());
        }
    }
    if parts.is_empty() {
        "tool returned isError=true".into()
    } else {
        parts.join("\n")
    }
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
