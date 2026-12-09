//! MCP Streamable HTTP gateway entrypoint, authentication, and tool routing.

use std::{sync::Arc, time::Instant};

use chrono::Utc;
use rmcp::{
    ErrorData as McpError, RoleServer, ServerHandler,
    model::{
        CallToolRequestParams, CallToolResponse, CallToolResult, ContentBlock, DiscoverResult,
        GetPromptRequestParams, GetPromptResponse, Implementation, InitializeRequestParams,
        InitializeResult, ListToolsResult, PaginatedRequestParams, ProtocolVersion,
        ReadResourceRequestParams, ReadResourceResponse, ResultType, ServerCapabilities,
        ServerConfig, SubscriptionFilter,
    },
    service::{NotificationContext, RequestContext, SubscriptionContext},
    transport::streamable_http_server::{StreamableHttpServerConfig, StreamableHttpService},
};
use tokio_util::sync::CancellationToken;

use crate::{
    config::{ConfigSnapshot, ToolsModeOverride},
    mcp_auth::{BoundTokenAgent, BoundTokenClientKind, MatchedTokenName, resolve_client_identity},
    mcp_routing::{
        diagnose_blocked_tool, extract_tool_error_text, extract_upstream_hint,
        parse_scoped_prompt_name, parse_scoped_resource_uri, resolve_auto_call_target,
        resolve_upstream_runtime_target, resolve_visible_upstream_for_session,
        validate_tool_target_in_snapshot,
    },
    mcp_session::{CurrentSessionId, SubscriptionSessionGuard, TrackingSessionManager},
    naming::{
        AUTO_CALL_TOOL, AUTO_FIND_TOOLS, AUTO_USE_PROJECT_TOOL, FrozenProjectIndex, SessionView,
        ToolTarget, build_session_view_with_options, format_auto_project_tools_summary,
    },
    redact::{prepare_payload_for_storage, redact_error_text},
    state::{
        AutoProjectSwitchParams, GatewayEvent, GatewayState, OnDemandProbeRequest, SessionContext,
        SessionRegistration, build_client_id, canonical_client_identity, notify_tool_list_changed,
    },
    store::{CallStatus, OwnedCallRecord, PreparedPayload},
    tool_search::{
        CALL_TOOL_SUGGESTION_LIMIT, execute_find_tools, format_tool_suggestions_hint,
        parse_tolerant_call_arguments, suggest_closest_tools,
    },
    upstream::{CallUpstreamParams, PeerForwardTarget, UpstreamCallOutcome, build_instance_key},
};

pub(crate) use crate::mcp_auth::{
    admin_auth_guard, extract_query_param, host_and_origin_guard, mcp_auth_guard, parse_listen_port,
};

/// Built-in upstream name attributed to gateway meta-tools.
pub(crate) const BUILTIN_GATEWAY_UPSTREAM: &str = "zevan";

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
    /// In `auto_mode`, prefers reusing an active session or inheriting the active project.
    fn activate_inline_view(
        &self,
        snap: &ConfigSnapshot,
        scope: &StatelessScope,
    ) -> (String, Option<String>, Arc<SessionView>) {
        let canonical_name =
            canonical_client_identity(scope.token_name.as_deref(), &scope.client_identity);

        let mut inherited_project: Option<String> = None;
        let mut inherited_frozen: Option<FrozenProjectIndex> = None;
        if scope.auto_mode
            && let Some((existing_sid, active_project, existing_override, existing_view)) =
                self.state.find_active_auto_session(canonical_name)
        {
            if existing_override == scope.tools_override {
                return (existing_sid, active_project, existing_view);
            }
            inherited_project = active_project;
            inherited_frozen = existing_view.auto_project_index.clone();
        }

        let effective_project = if scope.auto_mode {
            scope
                .project
                .clone()
                .or(inherited_project)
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
            Arc::new(build_session_view_with_options(
                snap,
                &self.state.store,
                effective_project.as_deref(),
                &visibility_agent,
                scope.auto_mode,
                scope.tools_override,
                inherited_frozen.as_ref(),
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
    /// Preserves the session's frozen project index while structure is unchanged and emits `list_changed`.
    #[allow(clippy::too_many_arguments)]
    fn switch_auto_session_project(
        &self,
        snap: &ConfigSnapshot,
        session_id: &str,
        agent: &str,
        token_name: Option<&str>,
        client_kind: Option<&str>,
        target_project: Option<String>,
        tools_override: ToolsModeOverride,
        prev_frozen: Option<&FrozenProjectIndex>,
        fallback_peer: &rmcp::Peer<RoleServer>,
    ) -> Arc<SessionView> {
        let visibility_agent = snap.config.data.resolve_client_visibility_id(
            client_kind,
            None,
            token_name,
            Some(agent),
        );
        let new_view = Arc::new(build_session_view_with_options(
            snap,
            &self.state.store,
            target_project.as_deref(),
            &visibility_agent,
            true,
            tools_override,
            prev_frozen,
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
                tools_override,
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

    fn resolve_session_visibility_agent(snap: &ConfigSnapshot, sess: &CallSessionMeta) -> String {
        let client_hint = if sess.raw_client_name.trim().is_empty() {
            sess.agent.as_str()
        } else {
            sess.raw_client_name.as_str()
        };
        snap.config.data.resolve_client_visibility_id(
            sess.client_kind.as_deref(),
            None,
            sess.token_id.as_deref(),
            Some(client_hint),
        )
    }

    async fn probe_and_refresh_session_view(
        &self,
        sess: &mut CallSessionMeta,
        visibility_agent: &str,
        upstream_filter: Option<&str>,
    ) -> Option<Arc<ConfigSnapshot>> {
        let probed = self
            .state
            .ensure_scope_upstreams_probed(OnDemandProbeRequest {
                project_id: sess.project.as_deref(),
                auto_mode: sess.auto_mode,
                visibility_agent: Some(visibility_agent),
                upstream_filter,
            })
            .await;
        if !probed {
            return None;
        }
        let fresh_snap = self.state.current_snapshot();
        let new_view = Arc::new(build_session_view_with_options(
            &fresh_snap,
            &self.state.store,
            sess.project.as_deref(),
            visibility_agent,
            sess.auto_mode,
            sess.tools_override,
            sess.view.auto_project_index.as_ref(),
        ));
        if !(fresh_snap.config.data.freeze_session_tools && sess.has_pending_tool_update) {
            self.state
                .replace_session_view(&sess.session_id, new_view.clone());
        }
        sess.view = new_view;
        Some(fresh_snap)
    }

    /// Handles the auto-routing built-in meta-tool `zevan__use_project`.
    async fn handle_auto_use_project(
        &self,
        snap: &ConfigSnapshot,
        started: Instant,
        sess: &CallSessionMeta,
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
                            &sess.session_id,
                            sess.project.as_deref(),
                            &sess.agent,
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
                    &sess.session_id,
                    sess.project.as_deref(),
                    &sess.agent,
                    AUTO_USE_PROJECT_TOOL,
                    CallStatus::ToolError,
                    Some(err_msg),
                    arguments,
                    Some(&res),
                );
                return Ok(Self::complete_tool_result(res));
            }
        };

        let visibility_agent = Self::resolve_session_visibility_agent(snap, sess);
        let _ = self
            .state
            .ensure_scope_upstreams_probed(OnDemandProbeRequest {
                project_id: target_project.as_deref(),
                auto_mode: true,
                visibility_agent: Some(&visibility_agent),
                upstream_filter: None,
            })
            .await;
        let fresh_snap = self.state.current_snapshot();
        let new_view = self.switch_auto_session_project(
            &fresh_snap,
            &sess.session_id,
            &sess.agent,
            sess.token_id.as_deref(),
            sess.client_kind.as_deref(),
            target_project.clone(),
            sess.tools_override,
            sess.view.auto_project_index.as_ref(),
            peer,
        );
        let summary =
            format_auto_project_tools_summary(&fresh_snap, &new_view, target_project.as_deref());
        let res = CallToolResult::success(vec![ContentBlock::text(summary)]);
        self.record_builtin_call(
            &fresh_snap,
            started,
            &sess.session_id,
            target_project.as_deref(),
            &sess.agent,
            AUTO_USE_PROJECT_TOOL,
            CallStatus::Ok,
            None,
            arguments,
            Some(&res),
        );
        Ok(Self::complete_tool_result(res))
    }

    /// Handles `zevan__find_tools` on-demand tool discovery for auto and isolated sessions.
    async fn handle_find_tools(
        &self,
        snap: &ConfigSnapshot,
        started: Instant,
        mut sess: CallSessionMeta,
        arguments: Option<&rmcp::model::JsonObject>,
    ) -> Result<CallToolResponse, McpError> {
        let query = arguments
            .and_then(|m| m.get("query"))
            .and_then(serde_json::Value::as_str);
        let server = arguments
            .and_then(|m| m.get("server"))
            .and_then(serde_json::Value::as_str);
        let visibility_agent = Self::resolve_session_visibility_agent(snap, &sess);
        let refreshed = self
            .probe_and_refresh_session_view(&mut sess, &visibility_agent, server)
            .await;
        let active_snap = refreshed.as_deref().unwrap_or(snap);
        let text = execute_find_tools(active_snap, &sess.view, query, server);
        let res = CallToolResult::success(vec![ContentBlock::text(text)]);
        self.record_builtin_call(
            active_snap,
            started,
            &sess.session_id,
            sess.project.as_deref(),
            &sess.agent,
            AUTO_FIND_TOOLS,
            CallStatus::Ok,
            None,
            arguments,
            Some(&res),
        );
        Ok(Self::complete_tool_result(res))
    }

    /// Handles the built-in meta-tool `zevan__call_tool`, reusing filtering and forwarding paths.
    async fn handle_auto_call_tool(
        &self,
        snap: &ConfigSnapshot,
        started: Instant,
        mut sess: CallSessionMeta,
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
                &sess.session_id,
                sess.project.as_deref(),
                &sess.agent,
                AUTO_CALL_TOOL,
                CallStatus::ToolError,
                Some(err_msg),
                Some(&args_map),
                Some(&res),
            );
            return Ok(Self::complete_tool_result(res));
        };

        if matches!(
            raw_tool,
            AUTO_USE_PROJECT_TOOL | AUTO_FIND_TOOLS | AUTO_CALL_TOOL
        ) {
            let err_msg = format!(
                "Recursive call to built-in meta-tool `{raw_tool}` via `{AUTO_CALL_TOOL}` is not supported."
            );
            self.record_blocked_call(
                snap,
                started,
                &sess.session_id,
                sess.project.as_deref(),
                &sess.agent,
                sess.token_id,
                BUILTIN_GATEWAY_UPSTREAM,
                AUTO_CALL_TOOL,
                &err_msg,
                Some(&args_map),
            );
            return Ok(Self::complete_tool_result(CallToolResult::error(vec![
                ContentBlock::text(err_msg),
            ])));
        }

        let target_arguments = match parse_tolerant_call_arguments(args_map.get("arguments")) {
            Ok(obj) => Some(obj),
            Err(err_msg) => {
                let res = CallToolResult::error(vec![ContentBlock::text(err_msg.clone())]);
                self.record_builtin_call(
                    snap,
                    started,
                    &sess.session_id,
                    sess.project.as_deref(),
                    &sess.agent,
                    AUTO_CALL_TOOL,
                    CallStatus::ToolError,
                    Some(&err_msg),
                    Some(&args_map),
                    Some(&res),
                );
                return Ok(Self::complete_tool_result(res));
            }
        };

        // Handle optional `project` binding parameter (strictly rejected on isolated `/gateway?project=<id>`).
        if let Some(proj_val) = args_map.get("project")
            && !proj_val.is_null()
        {
            if !sess.auto_mode {
                let err_msg = "Project switching is not permitted on an isolated /gateway?project=<id> endpoint.";
                let res = CallToolResult::error(vec![ContentBlock::text(err_msg)]);
                self.record_builtin_call(
                    snap,
                    started,
                    &sess.session_id,
                    sess.project.as_deref(),
                    &sess.agent,
                    AUTO_CALL_TOOL,
                    CallStatus::ToolError,
                    Some(err_msg),
                    Some(&args_map),
                    Some(&res),
                );
                return Ok(Self::complete_tool_result(res));
            }
            let Some(raw_proj) = proj_val.as_str() else {
                let err_msg = "Parameter `project` must be a project ID string or null.";
                let res = CallToolResult::error(vec![ContentBlock::text(err_msg)]);
                self.record_builtin_call(
                    snap,
                    started,
                    &sess.session_id,
                    sess.project.as_deref(),
                    &sess.agent,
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
                if sess.project.is_some() {
                    sess.view = self.switch_auto_session_project(
                        snap,
                        &sess.session_id,
                        &sess.agent,
                        sess.token_id.as_deref(),
                        sess.client_kind.as_deref(),
                        None,
                        sess.tools_override,
                        sess.view.auto_project_index.as_ref(),
                        &context.peer,
                    );
                    sess.project = None;
                }
            } else {
                let Some((canonical, _)) = snap.find_project_case_insensitive(trimmed_proj) else {
                    let hint = Self::available_projects_hint(snap);
                    let err_msg = format!("Project `{trimmed_proj}` not found. {hint}");
                    self.record_blocked_call(
                        snap,
                        started,
                        &sess.session_id,
                        Some(trimmed_proj),
                        &sess.agent,
                        sess.token_id,
                        BUILTIN_GATEWAY_UPSTREAM,
                        AUTO_CALL_TOOL,
                        &err_msg,
                        Some(&args_map),
                    );
                    return Ok(Self::complete_tool_result(CallToolResult::error(vec![
                        ContentBlock::text(err_msg),
                    ])));
                };
                if sess.project.as_deref() != Some(canonical) {
                    sess.view = self.switch_auto_session_project(
                        snap,
                        &sess.session_id,
                        &sess.agent,
                        sess.token_id.as_deref(),
                        sess.client_kind.as_deref(),
                        Some(canonical.to_string()),
                        sess.tools_override,
                        sess.view.auto_project_index.as_ref(),
                        &context.peer,
                    );
                    sess.project = Some(canonical.to_string());
                }
            }
        }

        let visibility_agent = Self::resolve_session_visibility_agent(snap, &sess);
        let mut target_opt = match resolve_auto_call_target(
            snap,
            &self.state.store,
            &sess.view,
            sess.project.as_deref(),
            sess.auto_mode,
            &visibility_agent,
            raw_tool,
        ) {
            Ok(target) => target,
            Err(err_msg) => {
                let res = CallToolResult::error(vec![ContentBlock::text(err_msg.clone())]);
                self.record_builtin_call(
                    snap,
                    started,
                    &sess.session_id,
                    sess.project.as_deref(),
                    &sess.agent,
                    AUTO_CALL_TOOL,
                    CallStatus::ToolError,
                    Some(&err_msg),
                    Some(&args_map),
                    Some(&res),
                );
                return Ok(Self::complete_tool_result(res));
            }
        };
        let mut refreshed_snap: Option<Arc<ConfigSnapshot>> = None;
        if target_opt.is_none() {
            let hint = extract_upstream_hint(raw_tool);
            if let Some(fresh_snap) = self
                .probe_and_refresh_session_view(&mut sess, &visibility_agent, hint.as_deref())
                .await
            {
                target_opt = match resolve_auto_call_target(
                    &fresh_snap,
                    &self.state.store,
                    &sess.view,
                    sess.project.as_deref(),
                    sess.auto_mode,
                    &visibility_agent,
                    raw_tool,
                ) {
                    Ok(target) => target,
                    Err(err_msg) => {
                        let res = CallToolResult::error(vec![ContentBlock::text(err_msg.clone())]);
                        self.record_builtin_call(
                            &fresh_snap,
                            started,
                            &sess.session_id,
                            sess.project.as_deref(),
                            &sess.agent,
                            AUTO_CALL_TOOL,
                            CallStatus::ToolError,
                            Some(&err_msg),
                            Some(&args_map),
                            Some(&res),
                        );
                        return Ok(Self::complete_tool_result(res));
                    }
                };
                refreshed_snap = Some(fresh_snap);
            }
        }
        let snap = refreshed_snap.as_deref().unwrap_or(snap);

        let Some(target) = target_opt else {
            let diag = diagnose_blocked_tool(
                snap,
                &self.state.store,
                sess.project.as_deref(),
                sess.auto_mode,
                &visibility_agent,
                raw_tool,
                true,
            );
            self.record_blocked_call(
                snap,
                started,
                &sess.session_id,
                diag.project.as_deref(),
                &sess.agent,
                sess.token_id,
                &diag.upstream,
                &diag.tool,
                &diag.reason,
                Some(&args_map),
            );
            let suggestions =
                suggest_closest_tools(snap, &sess.view, raw_tool, CALL_TOOL_SUGGESTION_LIMIT);
            let hint = format_tool_suggestions_hint(&suggestions);
            let user_msg = if diag.reason.contains("was renamed to") {
                diag.reason
            } else {
                format!(
                    "Tool `{raw_tool}` not found or not permitted (verify project activation and service/tool status).{hint}"
                )
            };
            return Ok(Self::complete_tool_result(CallToolResult::error(vec![
                ContentBlock::text(user_msg),
            ])));
        };

        // Synchronize active project before CallStarted when invoking an enabled project-scoped upstream in auto mode.
        let t_proj = Some(target.defined_in.as_str());
        if sess.auto_mode
            && target.defined_in != "global"
            && sess.project.as_deref() != t_proj
            && validate_tool_target_in_snapshot(snap, &target, &visibility_agent).is_ok()
        {
            self.switch_auto_session_project(
                snap,
                &sess.session_id,
                &sess.agent,
                sess.token_id.as_deref(),
                sess.client_kind.as_deref(),
                Some(target.defined_in.clone()),
                sess.tools_override,
                sess.view.auto_project_index.as_ref(),
                &context.peer,
            );
            sess.project = Some(target.defined_in.clone());
        }

        self.execute_upstream_tool_call(
            snap,
            started,
            sess.session_id,
            sess.project,
            sess.agent,
            &visibility_agent,
            sess.token_id,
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

        // Resolve single-instance global runtime vs project-expanded STDIO/HTTP runtime.
        let (runtime_scope, effective_share, runtime_project, project_root) =
            resolve_upstream_runtime_target(
                snap,
                def,
                target_project.or(session_project.as_deref()),
            );

        let inst_key = build_instance_key(
            effective_share,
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
                defined_in: runtime_scope,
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
        let view = build_session_view_with_options(
            &snap,
            &self.state.store,
            scope.project.as_deref(),
            &visibility_agent,
            scope.auto_mode,
            scope.tools_override,
            None,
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

        let view = build_session_view_with_options(
            &snap,
            &self.state.store,
            req_scope.project.as_deref(),
            &visibility_agent,
            req_scope.auto_mode,
            req_scope.tools_override,
            None,
        );
        let instructions = view.instructions.clone();

        let probe_project = req_scope.project.clone();
        let sess_ctx = SessionContext::new(
            req_scope.project,
            req_scope.auto_mode,
            client_identity,
            req_scope.token_name,
            req_scope.client_kind,
        )
        .with_tools_override(req_scope.tools_override);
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
            && let Some(mut sess) = self.state.with_session_touched(&sid, |s| CallSessionMeta {
                session_id: sid.clone(),
                project: s.project.clone(),
                auto_mode: s.auto_mode,
                tools_override: s.tools_override,
                agent: s.agent.clone(),
                token_id: s.token_name.clone(),
                client_kind: s.client_kind.clone(),
                raw_client_name: s.client_name.clone(),
                has_pending_tool_update: s.has_pending_tool_update,
                view: s.view.clone(),
            })
        {
            if !(snap.config.data.freeze_session_tools && sess.has_pending_tool_update) {
                let vis_agent = Self::resolve_session_visibility_agent(&snap, &sess);
                let _ = self
                    .probe_and_refresh_session_view(&mut sess, &vis_agent, None)
                    .await;
            }
            return Ok(ListToolsResult::with_all_items(sess.view.tools.clone()));
        }

        // Handle stateless request without an active session
        let scope = extract_stateless_scope(&context);
        self.ensure_registered_project(&snap, scope.project.as_deref(), None)?;
        let (sid, active_proj, view) = self.activate_inline_view(&snap, &scope);
        let mut sess = CallSessionMeta {
            session_id: sid,
            project: active_proj,
            auto_mode: scope.auto_mode,
            tools_override: scope.tools_override,
            agent: scope.client_identity,
            token_id: scope.token_name,
            client_kind: scope.client_kind,
            raw_client_name: scope.raw_client_name,
            has_pending_tool_update: false,
            view,
        };
        let vis_agent = Self::resolve_session_visibility_agent(&snap, &sess);
        let _ = self
            .probe_and_refresh_session_view(&mut sess, &vis_agent, None)
            .await;
        Ok(ListToolsResult::with_all_items(sess.view.tools.clone()))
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
        let mut snap = self.state.current_snapshot();

        // Resolve active session and tool view
        let req_sid = extract_session_id_from_context(&context);
        let found_session = req_sid.as_deref().and_then(|sid| {
            self.state.with_session_touched(sid, |s| CallSessionMeta {
                session_id: sid.to_string(),
                project: s.project.clone(),
                auto_mode: s.auto_mode,
                tools_override: s.tools_override,
                agent: s.agent.clone(),
                token_id: s.token_name.clone(),
                client_kind: s.client_kind.clone(),
                raw_client_name: s.client_name.clone(),
                has_pending_tool_update: s.has_pending_tool_update,
                view: s.view.clone(),
            })
        });
        let mut sess = match found_session {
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
                CallSessionMeta {
                    session_id: active_sid,
                    project: active_proj,
                    auto_mode: scope.auto_mode,
                    tools_override: scope.tools_override,
                    agent: scope.client_identity,
                    token_id: scope.token_name,
                    client_kind: scope.client_kind,
                    raw_client_name: scope.raw_client_name,
                    has_pending_tool_update: false,
                    view: vw,
                }
            }
        };

        let exposed_name = request.name.as_ref();
        if exposed_name == AUTO_FIND_TOOLS && sess.view.on_demand {
            return self
                .handle_find_tools(&snap, started, sess, request.arguments.as_ref())
                .await;
        }
        if sess.auto_mode && exposed_name == AUTO_USE_PROJECT_TOOL {
            return self
                .handle_auto_use_project(
                    &snap,
                    started,
                    &sess,
                    request.arguments.as_ref(),
                    &context.peer,
                )
                .await;
        }
        if exposed_name == AUTO_CALL_TOOL && (sess.auto_mode || sess.view.on_demand) {
            return self
                .handle_auto_call_tool(&snap, started, sess, request.arguments, context)
                .await;
        }

        let visibility_agent = Self::resolve_session_visibility_agent(&snap, &sess);
        let mut target_opt = sess.view.mapping.get(exposed_name).cloned();
        if target_opt.is_none() {
            let hint = extract_upstream_hint(exposed_name);
            if let Some(fresh_snap) = self
                .probe_and_refresh_session_view(&mut sess, &visibility_agent, hint.as_deref())
                .await
            {
                snap = fresh_snap;
                target_opt = sess.view.mapping.get(exposed_name).cloned();
            }
        }
        let Some(target) = target_opt else {
            let diag = diagnose_blocked_tool(
                &snap,
                &self.state.store,
                sess.project.as_deref(),
                sess.auto_mode,
                &visibility_agent,
                exposed_name,
                false,
            );
            self.record_blocked_call(
                &snap,
                started,
                &sess.session_id,
                diag.project.as_deref(),
                &sess.agent,
                sess.token_id,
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
        if sess.auto_mode
            && target.defined_in != "global"
            && sess.project.as_deref() != t_proj
            && validate_tool_target_in_snapshot(&snap, &target, &visibility_agent).is_ok()
        {
            self.switch_auto_session_project(
                &snap,
                &sess.session_id,
                &sess.agent,
                sess.token_id.as_deref(),
                sess.client_kind.as_deref(),
                Some(target.defined_in.clone()),
                sess.tools_override,
                sess.view.auto_project_index.as_ref(),
                &context.peer,
            );
            sess.project = Some(target.defined_in.clone());
        }

        self.execute_upstream_tool_call(
            &snap,
            started,
            sess.session_id,
            sess.project,
            sess.agent,
            &visibility_agent,
            sess.token_id,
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

        let candidate_project = if defined_in == "global" {
            project_opt.as_deref()
        } else {
            Some(defined_in.as_str())
        };
        let (runtime_scope, effective_share, runtime_project, project_root) =
            resolve_upstream_runtime_target(&snap, def, candidate_project);
        let target = PeerForwardTarget {
            key: build_instance_key(effective_share, upstream_name, runtime_project, &session_id),
            defined_in: runtime_scope,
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

/// Session metadata captured for handling a tool invocation.
struct CallSessionMeta {
    session_id: String,
    project: Option<String>,
    auto_mode: bool,
    tools_override: ToolsModeOverride,
    agent: String,
    token_id: Option<String>,
    client_kind: Option<String>,
    raw_client_name: String,
    has_pending_tool_update: bool,
    view: Arc<SessionView>,
}

/// Token and routing scope extracted from an incoming request.
struct RequestTokenScope {
    project: Option<String>,
    auto_mode: bool,
    tools_override: ToolsModeOverride,
    token_name: Option<String>,
    bound_agent: Option<String>,
    client_kind: Option<String>,
}

impl Default for RequestTokenScope {
    fn default() -> Self {
        Self {
            project: None,
            auto_mode: true,
            tools_override: ToolsModeOverride::Auto,
            token_name: None,
            bound_agent: None,
            client_kind: None,
        }
    }
}

/// Extracts request token extensions and project/tools query parameters.
fn extract_request_token_scope(context: &RequestContext<RoleServer>) -> RequestTokenScope {
    context
        .extensions
        .get::<http::request::Parts>()
        .map(|parts| {
            let project = extract_query_param(&parts.uri, "project");
            let auto_mode = project.is_none();
            let tools_override =
                ToolsModeOverride::from_query(extract_query_param(&parts.uri, "tools").as_deref());
            RequestTokenScope {
                project,
                auto_mode,
                tools_override,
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
    tools_override: ToolsModeOverride,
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
        )
        .with_tools_override(self.tools_override);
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
        tools_override: req_scope.tools_override,
        client_identity,
        token_name: req_scope.token_name,
        bound_agent: req_scope.bound_agent,
        client_kind: req_scope.client_kind,
        raw_client_name,
        raw_client_version,
    }
}
