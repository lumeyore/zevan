//! Service proxy tool (`<server>`) execution, shared validation, and fallback `zevan__call_tool`.

mod auto_call;

use std::{borrow::Cow, collections::HashSet, sync::Arc, time::Instant};

use rmcp::{
    ErrorData as McpError, RoleServer,
    model::{CallToolResponse, CallToolResult, ContentBlock, JsonObject, Tool},
    service::RequestContext,
};
use serde_json::Value;

use crate::{
    config::ConfigSnapshot,
    mcp_routing::{
        ToolResolveOutcome, diagnose_blocked_tool_async, load_single_cached_tool_def,
        resolve_exposed_tool_in_server_mapping, validate_tool_target_in_snapshot,
    },
    mcp_server::{BUILTIN_GATEWAY_UPSTREAM, CallSessionMeta, ZevanMcpHandler},
    naming::ToolTarget,
    store::CallStatus,
    tool_search::{
        CALL_TOOL_SUGGESTION_LIMIT, ProxyCatalogEntry, format_schema_batch_response,
        format_service_directory, format_tool_suggestions_hint, parse_tolerant_call_arguments,
        suggest_closest_tools, validate_tool_arguments,
    },
};

/// Standardized category prefix for gateway-originated `isError: true` tool results.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum GatewayErrorCategory {
    Validation,
    Routing,
    Permission,
    Upstream,
}

impl GatewayErrorCategory {
    /// Returns the canonical wire prefix tag for this category.
    pub(crate) const fn prefix(self) -> &'static str {
        match self {
            Self::Validation => "[zevan:validation]",
            Self::Routing => "[zevan:routing]",
            Self::Permission => "[zevan:permission]",
            Self::Upstream => "[zevan:upstream]",
        }
    }

    /// Formats a gateway-originated tool-call error message with its category prefix.
    pub(crate) fn format(self, msg: &str) -> String {
        format!("{} {msg}", self.prefix())
    }
}

/// Parsed action parameter for proxy tools and `zevan__call_tool`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum ProxyAction {
    Schema,
    Call,
}

/// Shared call metadata for built-in proxy/meta-tool audit recording.
pub(super) struct BuiltinCallCtx<'a> {
    pub snap: &'a Arc<ConfigSnapshot>,
    pub started: Instant,
    pub sess: &'a CallSessionMeta,
    pub tool_label: &'a str,
    pub args_map: &'a JsonObject,
}

/// Shared execution inputs after resolving a target tool through a proxy or `zevan__call_tool`.
pub(super) struct ResolvedProxyExecution<'a> {
    pub snap: &'a Arc<ConfigSnapshot>,
    pub started: Instant,
    pub sess: CallSessionMeta,
    pub visibility_agent: String,
    pub exposed_name: String,
    pub target: ToolTarget,
    pub target_arguments: JsonObject,
    pub raw_args_map: &'a JsonObject,
    /// Optional audit label override on validation failure; defaults to `exposed_name`.
    pub validation_error_label: Option<&'a str>,
}

pub(super) fn parse_proxy_action(
    val: Option<&Value>,
    default_call: bool,
) -> Result<ProxyAction, String> {
    match val {
        None | Some(Value::Null) if default_call => Ok(ProxyAction::Call),
        None | Some(Value::Null) => {
            Err("Missing required parameter `action`; expected \"schema\" or \"call\".".into())
        }
        Some(Value::String(raw)) => match raw.trim() {
            "schema" => Ok(ProxyAction::Schema),
            "call" => Ok(ProxyAction::Call),
            other => Err(format!(
                "Invalid parameter `action` (`{other}`); expected \"schema\" or \"call\"."
            )),
        },
        Some(_) => Err("Parameter `action` must be \"schema\" or \"call\".".into()),
    }
}

/// Extracts requested tool names from `tools` (array of strings) or optional single `tool` fallback.
fn extract_schema_tool_names(args_map: &JsonObject) -> Result<Vec<String>, String> {
    if let Some(tools_val) = args_map.get("tools")
        && !tools_val.is_null()
    {
        let Some(arr) = tools_val.as_array() else {
            return Err("Parameter `tools` must be an array of tool name strings.".into());
        };
        let mut names = Vec::with_capacity(arr.len());
        for item in arr {
            let Some(s) = item.as_str() else {
                return Err("Every entry in `tools` must be a non-empty string.".into());
            };
            let trimmed = s.trim();
            if !trimmed.is_empty() {
                names.push(trimmed.to_string());
            }
        }
        return Ok(names);
    }
    if let Some(tool_val) = args_map.get("tool")
        && !tool_val.is_null()
    {
        let Some(s) = tool_val.as_str() else {
            return Err("Parameter `tool` must be a string.".into());
        };
        let trimmed = s.trim();
        if !trimmed.is_empty() {
            return Ok(vec![trimmed.to_string()]);
        }
    }
    Ok(Vec::new())
}

impl ZevanMcpHandler {
    /// Looks up a cached tool definition in O(1) from the active session view, falling back to a single-upstream catalog read.
    pub(super) async fn find_cached_tool_def<'a>(
        &self,
        snap: &Arc<ConfigSnapshot>,
        sess: &'a CallSessionMeta,
        target: &ToolTarget,
        visibility_agent: &str,
        exposed_name: &str,
    ) -> Option<Cow<'a, Tool>> {
        if let Some(tool) = sess.view.find_full_tool(exposed_name) {
            return Some(Cow::Borrowed(tool));
        }
        load_single_cached_tool_def(
            snap,
            &self.state.store,
            target,
            exposed_name,
            visibility_agent,
        )
        .await
        .map(Cow::Owned)
    }

    pub(super) fn builtin_ok_response(
        &self,
        ctx: &BuiltinCallCtx<'_>,
        text: String,
    ) -> CallToolResponse {
        let res = CallToolResult::success(vec![ContentBlock::text(text)]);
        self.record_builtin_call(
            ctx.snap,
            ctx.started,
            &ctx.sess.session_id,
            ctx.sess.project.as_deref(),
            &ctx.sess.agent,
            ctx.tool_label,
            CallStatus::Ok,
            None,
            Some(ctx.args_map),
            Some(&res),
        );
        Self::complete_tool_result(res)
    }

    pub(super) fn builtin_error_response(
        &self,
        ctx: &BuiltinCallCtx<'_>,
        category: GatewayErrorCategory,
        err_msg: String,
    ) -> CallToolResponse {
        let formatted = category.format(&err_msg);
        let res = CallToolResult::error(vec![ContentBlock::text(formatted)]);
        self.record_builtin_call(
            ctx.snap,
            ctx.started,
            &ctx.sess.session_id,
            ctx.sess.project.as_deref(),
            &ctx.sess.agent,
            ctx.tool_label,
            CallStatus::ToolError,
            Some(&err_msg),
            Some(ctx.args_map),
            Some(&res),
        );
        Self::complete_tool_result(res)
    }

    pub(super) fn blocked_builtin_response(
        &self,
        ctx: &BuiltinCallCtx<'_>,
        project: Option<&str>,
        category: GatewayErrorCategory,
        err_msg: String,
    ) -> CallToolResponse {
        self.record_blocked_call(
            ctx.snap,
            ctx.started,
            &ctx.sess.session_id,
            project,
            &ctx.sess.agent,
            ctx.sess.token_id.clone(),
            BUILTIN_GATEWAY_UPSTREAM,
            ctx.tool_label,
            &err_msg,
            Some(ctx.args_map),
        );
        Self::complete_tool_result(CallToolResult::error(vec![ContentBlock::text(
            category.format(&err_msg),
        )]))
    }

    pub(super) fn blocked_target_response(
        &self,
        snap: &ConfigSnapshot,
        started: Instant,
        sess: &CallSessionMeta,
        target: &ToolTarget,
        rejection: (GatewayErrorCategory, String),
        args_map: &JsonObject,
    ) -> CallToolResponse {
        let (category, reason) = rejection;
        let target_project = (target.defined_in != "global").then_some(target.defined_in.as_str());
        self.record_blocked_call(
            snap,
            started,
            &sess.session_id,
            target_project,
            &sess.agent,
            sess.token_id.clone(),
            &target.upstream,
            &target.original_name,
            &reason,
            Some(args_map),
        );
        Self::complete_tool_result(CallToolResult::error(vec![ContentBlock::text(
            category.format(&reason),
        )]))
    }

    pub(super) async fn blocked_unresolved_response(
        &self,
        ctx: &BuiltinCallCtx<'_>,
        visibility_agent: &str,
        server_filter: Option<&str>,
        raw_tool: &str,
    ) -> CallToolResponse {
        let diag_input = match server_filter {
            Some(srv) if !raw_tool.contains("__") => format!("{srv}__{raw_tool}"),
            _ => raw_tool.to_string(),
        };
        let diag = diagnose_blocked_tool_async(
            ctx.snap,
            &self.state.store,
            ctx.sess.project.as_deref(),
            ctx.sess.auto_mode,
            visibility_agent,
            &diag_input,
            true,
        )
        .await;
        self.record_blocked_call(
            ctx.snap,
            ctx.started,
            &ctx.sess.session_id,
            diag.project.as_deref(),
            &ctx.sess.agent,
            ctx.sess.token_id.clone(),
            &diag.upstream,
            &diag.tool,
            &diag.reason,
            Some(ctx.args_map),
        );
        let suggestions = suggest_closest_tools(
            ctx.snap,
            visibility_agent,
            &ctx.sess.view,
            server_filter,
            raw_tool,
            CALL_TOOL_SUGGESTION_LIMIT,
        );
        let hint = format_tool_suggestions_hint(&suggestions);
        let user_msg = if diag.category == GatewayErrorCategory::Upstream
            || diag.reason.contains("was renamed to")
        {
            diag.category.format(&diag.reason)
        } else if let Some(srv) = server_filter {
            diag.category.format(&format!(
                "Tool `{raw_tool}` not found or not permitted in server `{srv}`.{hint}"
            ))
        } else {
            diag.category.format(&format!(
                "Tool `{raw_tool}` not found or not permitted (verify project activation and service/tool status).{hint}"
            ))
        };
        Self::complete_tool_result(CallToolResult::error(vec![ContentBlock::text(user_msg)]))
    }

    /// Re-verifies live visibility, validates arguments against raw `inputSchema`, syncs auto project, and executes.
    pub(super) async fn validate_and_execute_resolved_tool(
        &self,
        exec: ResolvedProxyExecution<'_>,
        context: RequestContext<RoleServer>,
    ) -> Result<CallToolResponse, McpError> {
        let ResolvedProxyExecution {
            snap,
            started,
            mut sess,
            visibility_agent,
            exposed_name,
            target,
            target_arguments,
            raw_args_map,
            validation_error_label,
        } = exec;

        // Re-verify live visibility before validating arguments so disabled tools never leak schemas
        if let Err(rejection) = validate_tool_target_in_snapshot(snap, &target, &visibility_agent) {
            return Ok(self.blocked_target_response(
                snap,
                started,
                &sess,
                &target,
                rejection,
                &target_arguments,
            ));
        }

        let target_instance = Value::Object(target_arguments);
        if let Some(tool_def) = self
            .find_cached_tool_def(snap, &sess, &target, &visibility_agent, &exposed_name)
            .await
            && let Err(validation_err) =
                validate_tool_arguments(&exposed_name, &tool_def.input_schema, &target_instance)
        {
            let ctx = BuiltinCallCtx {
                snap,
                started,
                sess: &sess,
                tool_label: validation_error_label.unwrap_or(&exposed_name),
                args_map: raw_args_map,
            };
            return Ok(self.builtin_error_response(
                &ctx,
                GatewayErrorCategory::Validation,
                validation_err,
            ));
        }
        let Value::Object(target_arguments) = target_instance else {
            unreachable!("target_instance was constructed as Value::Object");
        };

        let t_proj = Some(target.defined_in.as_str());
        if sess.auto_mode && target.defined_in != "global" && sess.project.as_deref() != t_proj {
            self.switch_auto_session_project(
                snap,
                &sess.session_id,
                &sess.agent,
                &sess.raw_client_name,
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
            Some(target_arguments),
            context,
        )
        .await
    }

    /// Handles a per-server proxy tool call (`<server>`) supporting `action: "schema"` and `action: "call"`.
    pub(crate) async fn handle_service_proxy_tool(
        &self,
        snap: &Arc<ConfigSnapshot>,
        started: Instant,
        sess: CallSessionMeta,
        server_name: &str,
        arguments: Option<JsonObject>,
        context: RequestContext<RoleServer>,
    ) -> Result<CallToolResponse, McpError> {
        let args_map = arguments.unwrap_or_default();
        let ctx = BuiltinCallCtx {
            snap,
            started,
            sess: &sess,
            tool_label: server_name,
            args_map: &args_map,
        };
        let action = match parse_proxy_action(args_map.get("action"), false) {
            Ok(act) => act,
            Err(err_msg) => {
                return Ok(self.builtin_error_response(
                    &ctx,
                    GatewayErrorCategory::Validation,
                    err_msg,
                ));
            }
        };

        let visibility_agent = Self::resolve_session_visibility_agent(snap, &sess);
        if action == ProxyAction::Schema {
            return Ok(self
                .handle_service_proxy_schema(&ctx, server_name, &visibility_agent)
                .await);
        }

        let Some(raw_tool) = args_map
            .get("tool")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        else {
            return Ok(self.builtin_error_response(
                &ctx,
                GatewayErrorCategory::Validation,
                "Missing required parameter `tool` for action \"call\".".into(),
            ));
        };

        let target_arguments = match parse_tolerant_call_arguments(args_map.get("arguments")) {
            Ok(obj) => obj,
            Err(err_msg) => {
                return Ok(self.builtin_error_response(
                    &ctx,
                    GatewayErrorCategory::Validation,
                    err_msg,
                ));
            }
        };

        let (exposed_name, target) = match resolve_exposed_tool_in_server_mapping(
            snap,
            &visibility_agent,
            &sess.view.mapping,
            server_name,
            raw_tool,
        ) {
            ToolResolveOutcome::Found(exposed, target) => (exposed, target),
            ToolResolveOutcome::Ambiguous(err_msg) => {
                return Ok(self.builtin_error_response(
                    &ctx,
                    GatewayErrorCategory::Routing,
                    err_msg,
                ));
            }
            ToolResolveOutcome::Blocked {
                target,
                category,
                reason,
            } => {
                return Ok(self.blocked_target_response(
                    snap,
                    started,
                    &sess,
                    &target,
                    (category, reason),
                    &target_arguments,
                ));
            }
            ToolResolveOutcome::NotFound => {
                return Ok(self
                    .blocked_unresolved_response(
                        &ctx,
                        &visibility_agent,
                        Some(server_name),
                        raw_tool,
                    )
                    .await);
            }
        };

        self.validate_and_execute_resolved_tool(
            ResolvedProxyExecution {
                snap,
                started,
                sess,
                visibility_agent,
                exposed_name,
                target,
                target_arguments,
                raw_args_map: &args_map,
                validation_error_label: None,
            },
            context,
        )
        .await
    }

    async fn handle_service_proxy_schema(
        &self,
        ctx: &BuiltinCallCtx<'_>,
        server_name: &str,
        visibility_agent: &str,
    ) -> CallToolResponse {
        let requested = match extract_schema_tool_names(ctx.args_map) {
            Ok(list) => list,
            Err(err_msg) => {
                return self.builtin_error_response(ctx, GatewayErrorCategory::Validation, err_msg);
            }
        };

        // Empty `tools`: return all live-visible tool names and concise purposes for this server
        if requested.is_empty() {
            let mut entries: Vec<ProxyCatalogEntry<'_>> = Vec::new();
            let mut first_denied: Option<(&ToolTarget, GatewayErrorCategory, String)> = None;
            for tool in ctx.sess.view.full_tools() {
                let Some(target) = ctx.sess.view.mapping.get(tool.name.as_ref()) else {
                    continue;
                };
                if target.upstream != server_name {
                    continue;
                }
                match validate_tool_target_in_snapshot(ctx.snap, target, visibility_agent) {
                    Ok(_) => entries.push(ProxyCatalogEntry::from_tool(tool, target)),
                    Err((category, reason)) => {
                        if first_denied.is_none() {
                            first_denied = Some((target, category, reason));
                        }
                    }
                }
            }
            if entries.is_empty()
                && let Some((denied_target, category, reason)) = first_denied
            {
                let target_project = (denied_target.defined_in != "global")
                    .then_some(denied_target.defined_in.as_str());
                self.record_blocked_call(
                    ctx.snap,
                    ctx.started,
                    &ctx.sess.session_id,
                    target_project,
                    &ctx.sess.agent,
                    ctx.sess.token_id.clone(),
                    server_name,
                    server_name,
                    &reason,
                    Some(ctx.args_map),
                );
                return Self::complete_tool_result(CallToolResult::error(vec![
                    ContentBlock::text(category.format(&reason)),
                ]));
            }
            return self.builtin_ok_response(ctx, format_service_directory("", &entries, false));
        }

        let mut seen_exposed: HashSet<String> = HashSet::new();
        let mut found: Vec<(Cow<'_, Tool>, ToolTarget)> = Vec::new();
        let mut errors: Vec<(String, String)> = Vec::new();
        let mut blocked_targets: Vec<(ToolTarget, GatewayErrorCategory)> = Vec::new();
        let mut first_non_blocked_category: Option<GatewayErrorCategory> = None;

        for raw_name in requested {
            match resolve_exposed_tool_in_server_mapping(
                ctx.snap,
                visibility_agent,
                &ctx.sess.view.mapping,
                server_name,
                &raw_name,
            ) {
                ToolResolveOutcome::Ambiguous(ambiguous_msg) => {
                    first_non_blocked_category.get_or_insert(GatewayErrorCategory::Routing);
                    errors.push((raw_name, ambiguous_msg));
                }
                ToolResolveOutcome::Blocked {
                    target,
                    category,
                    reason,
                } => {
                    blocked_targets.push((target, category));
                    errors.push((raw_name, reason));
                }
                ToolResolveOutcome::NotFound => {
                    first_non_blocked_category.get_or_insert(GatewayErrorCategory::Routing);
                    let suggestions = suggest_closest_tools(
                        ctx.snap,
                        visibility_agent,
                        &ctx.sess.view,
                        Some(server_name),
                        &raw_name,
                        CALL_TOOL_SUGGESTION_LIMIT,
                    );
                    let hint = format_tool_suggestions_hint(&suggestions);
                    errors.push((
                        raw_name.clone(),
                        format!("Tool `{raw_name}` not found in server `{server_name}`.{hint}"),
                    ));
                }
                ToolResolveOutcome::Found(exposed_name, target) => {
                    if !seen_exposed.insert(exposed_name.clone()) {
                        continue;
                    }
                    if let Some(tool_def) = self
                        .find_cached_tool_def(
                            ctx.snap,
                            ctx.sess,
                            &target,
                            visibility_agent,
                            &exposed_name,
                        )
                        .await
                    {
                        found.push((tool_def, target));
                    } else {
                        first_non_blocked_category.get_or_insert(GatewayErrorCategory::Upstream);
                        errors.push((
                            raw_name,
                            format!("Schema cache missing for `{exposed_name}`."),
                        ));
                    }
                }
            }
        }

        if found.is_empty() {
            let combined = errors
                .iter()
                .map(|(_, msg)| msg.as_str())
                .collect::<Vec<_>>()
                .join("\n");
            if first_non_blocked_category.is_none() && !blocked_targets.is_empty() {
                if blocked_targets.len() == 1 {
                    return self.blocked_target_response(
                        ctx.snap,
                        ctx.started,
                        ctx.sess,
                        &blocked_targets[0].0,
                        (blocked_targets[0].1, combined),
                        ctx.args_map,
                    );
                }
                let (ref first_target, first_cat) = blocked_targets[0];
                let target_project = (first_target.defined_in != "global")
                    .then_some(first_target.defined_in.as_str());
                self.record_blocked_call(
                    ctx.snap,
                    ctx.started,
                    &ctx.sess.session_id,
                    target_project,
                    &ctx.sess.agent,
                    ctx.sess.token_id.clone(),
                    server_name,
                    server_name,
                    &combined,
                    Some(ctx.args_map),
                );
                return Self::complete_tool_result(CallToolResult::error(vec![
                    ContentBlock::text(first_cat.format(&combined)),
                ]));
            }
            return self.builtin_error_response(
                ctx,
                first_non_blocked_category.unwrap_or(GatewayErrorCategory::Routing),
                combined,
            );
        }

        let refs: Vec<(&Tool, &ToolTarget)> =
            found.iter().map(|(t, tg)| (t.as_ref(), tg)).collect();
        self.builtin_ok_response(
            ctx,
            format_schema_batch_response(Some(server_name), &refs, &errors),
        )
    }
}
