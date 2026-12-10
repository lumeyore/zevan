//! Fallback `zevan__call_tool` meta-tool handler with optional project switching and schema loading.

use std::{sync::Arc, time::Instant};

use rmcp::{
    ErrorData as McpError, RoleServer,
    model::{CallToolResponse, JsonObject},
    service::RequestContext,
};
use serde_json::Value;

use crate::{
    config::ConfigSnapshot,
    mcp_routing::{
        ToolResolveOutcome, extract_upstream_hint, resolve_auto_call_target,
        validate_tool_target_in_snapshot,
    },
    mcp_server::{CallSessionMeta, ZevanMcpHandler},
    naming::{AUTO_CALL_TOOL, AUTO_FIND_TOOLS, AUTO_USE_PROJECT_TOOL},
    tool_search::{format_schema_batch_response, parse_tolerant_call_arguments},
};

use super::{
    BuiltinCallCtx, GatewayErrorCategory, ProxyAction, ResolvedProxyExecution, parse_proxy_action,
};

impl ZevanMcpHandler {
    /// Applies optional `project` switching for `zevan__call_tool` before tool lookup, returning an error response if rejected.
    fn apply_auto_call_project_switch(
        &self,
        snap: &Arc<ConfigSnapshot>,
        started: Instant,
        sess: &mut CallSessionMeta,
        args_map: &JsonObject,
        peer: &rmcp::Peer<RoleServer>,
    ) -> Option<CallToolResponse> {
        let proj_val = args_map.get("project").filter(|v| !v.is_null())?;
        let err_ctx = BuiltinCallCtx {
            snap,
            started,
            sess,
            tool_label: AUTO_CALL_TOOL,
            args_map,
        };
        if !sess.auto_mode {
            return Some(self.builtin_error_response(
                &err_ctx,
                GatewayErrorCategory::Permission,
                "Project switching is not permitted on an isolated /gateway?project=<id> endpoint."
                    .into(),
            ));
        }
        let Some(raw_proj) = proj_val.as_str() else {
            return Some(self.builtin_error_response(
                &err_ctx,
                GatewayErrorCategory::Validation,
                "Parameter `project` must be a project ID string or null.".into(),
            ));
        };
        let trimmed_proj = raw_proj.trim();
        let target_project = if trimmed_proj.is_empty() {
            None
        } else {
            let Some((canonical, _)) = snap.find_project_case_insensitive(trimmed_proj) else {
                let err_msg = format!(
                    "Project `{trimmed_proj}` not found. {}",
                    Self::available_projects_hint(snap)
                );
                return Some(self.blocked_builtin_response(
                    &err_ctx,
                    Some(trimmed_proj),
                    GatewayErrorCategory::Routing,
                    err_msg,
                ));
            };
            Some(canonical.to_string())
        };
        if sess.project != target_project {
            sess.view = self.switch_auto_session_project(
                snap,
                &sess.session_id,
                &sess.agent,
                &sess.raw_client_name,
                sess.token_id.as_deref(),
                sess.client_kind.as_deref(),
                target_project.clone(),
                sess.tools_override,
                sess.view.auto_project_index.as_ref(),
                peer,
            );
            sess.project = target_project;
        }
        None
    }

    /// Handles the built-in meta-tool `zevan__call_tool` (supports `action: "call"` default and `"schema"`).
    pub(crate) async fn handle_auto_call_tool(
        &self,
        snap: &Arc<ConfigSnapshot>,
        started: Instant,
        mut sess: CallSessionMeta,
        arguments: Option<JsonObject>,
        context: RequestContext<RoleServer>,
    ) -> Result<CallToolResponse, McpError> {
        let args_map = arguments.unwrap_or_default();
        let err_resp = |s: &Arc<ConfigSnapshot>,
                        se: &CallSessionMeta,
                        category: GatewayErrorCategory,
                        msg: String| {
            let ctx = BuiltinCallCtx {
                snap: s,
                started,
                sess: se,
                tool_label: AUTO_CALL_TOOL,
                args_map: &args_map,
            };
            self.builtin_error_response(&ctx, category, msg)
        };
        let action = match parse_proxy_action(args_map.get("action"), true) {
            Ok(act) => act,
            Err(err_msg) => {
                return Ok(err_resp(
                    snap,
                    &sess,
                    GatewayErrorCategory::Validation,
                    err_msg,
                ));
            }
        };

        let Some(raw_tool) = args_map
            .get("tool")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        else {
            return Ok(err_resp(
                snap,
                &sess,
                GatewayErrorCategory::Validation,
                "Missing required parameter `tool` (target tool name).".into(),
            ));
        };

        if matches!(
            raw_tool,
            AUTO_USE_PROJECT_TOOL | AUTO_FIND_TOOLS | AUTO_CALL_TOOL
        ) {
            let err_msg = format!(
                "Recursive call to built-in meta-tool `{raw_tool}` via `{AUTO_CALL_TOOL}` is not supported."
            );
            let ctx = BuiltinCallCtx {
                snap,
                started,
                sess: &sess,
                tool_label: AUTO_CALL_TOOL,
                args_map: &args_map,
            };
            return Ok(self.blocked_builtin_response(
                &ctx,
                sess.project.as_deref(),
                GatewayErrorCategory::Permission,
                err_msg,
            ));
        }

        let target_arguments = if action == ProxyAction::Call {
            match parse_tolerant_call_arguments(args_map.get("arguments")) {
                Ok(obj) => obj,
                Err(err_msg) => {
                    return Ok(err_resp(
                        snap,
                        &sess,
                        GatewayErrorCategory::Validation,
                        err_msg,
                    ));
                }
            }
        } else {
            JsonObject::new()
        };

        if let Some(resp) =
            self.apply_auto_call_project_switch(snap, started, &mut sess, &args_map, &context.peer)
        {
            return Ok(resp);
        }

        let visibility_agent = Self::resolve_session_visibility_agent(snap, &sess);
        let mut outcome = resolve_auto_call_target(
            snap,
            &self.state.store,
            &sess.view,
            sess.project.as_deref(),
            sess.auto_mode,
            &visibility_agent,
            raw_tool,
        )
        .await;

        let mut refreshed_snap: Option<Arc<ConfigSnapshot>> = None;
        if matches!(outcome, ToolResolveOutcome::NotFound) {
            let hint = extract_upstream_hint(raw_tool);
            if let Some(fresh_snap) = self
                .probe_and_refresh_session_view(&mut sess, &visibility_agent, hint.as_deref())
                .await
            {
                outcome = resolve_auto_call_target(
                    &fresh_snap,
                    &self.state.store,
                    &sess.view,
                    sess.project.as_deref(),
                    sess.auto_mode,
                    &visibility_agent,
                    raw_tool,
                )
                .await;
                refreshed_snap = Some(fresh_snap);
            }
        }
        let snap = refreshed_snap.as_ref().unwrap_or(snap);

        let (exposed_name, target) = match outcome {
            ToolResolveOutcome::Found(exposed, target) => (exposed, target),
            ToolResolveOutcome::Ambiguous(err_msg) => {
                return Ok(err_resp(
                    snap,
                    &sess,
                    GatewayErrorCategory::Routing,
                    err_msg,
                ));
            }
            ToolResolveOutcome::Blocked {
                target,
                category,
                reason,
            } => {
                let audit_args = if action == ProxyAction::Schema {
                    &args_map
                } else {
                    &target_arguments
                };
                return Ok(self.blocked_target_response(
                    snap,
                    started,
                    &sess,
                    &target,
                    (category, reason),
                    audit_args,
                ));
            }
            ToolResolveOutcome::NotFound => {
                let ctx = BuiltinCallCtx {
                    snap,
                    started,
                    sess: &sess,
                    tool_label: AUTO_CALL_TOOL,
                    args_map: &args_map,
                };
                return Ok(self
                    .blocked_unresolved_response(&ctx, &visibility_agent, None, raw_tool)
                    .await);
            }
        };

        if action == ProxyAction::Schema {
            if let Err(rejection) =
                validate_tool_target_in_snapshot(snap, &target, &visibility_agent)
            {
                return Ok(self
                    .blocked_target_response(snap, started, &sess, &target, rejection, &args_map));
            }
            let ctx = BuiltinCallCtx {
                snap,
                started,
                sess: &sess,
                tool_label: AUTO_CALL_TOOL,
                args_map: &args_map,
            };
            let Some(tool_def) = self
                .find_cached_tool_def(snap, &sess, &target, &visibility_agent, &exposed_name)
                .await
            else {
                return Ok(self.builtin_error_response(
                    &ctx,
                    GatewayErrorCategory::Upstream,
                    format!("Schema cache missing for `{exposed_name}`."),
                ));
            };
            return Ok(self.builtin_ok_response(
                &ctx,
                format_schema_batch_response(None, &[(tool_def.as_ref(), &target)], &[]),
            ));
        }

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
                validation_error_label: Some(AUTO_CALL_TOOL),
            },
            context,
        )
        .await
    }
}
