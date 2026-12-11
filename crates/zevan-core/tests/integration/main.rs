#![allow(clippy::unwrap_used)]

//! Single-binary integration test entrypoint organized by domain.

mod auto_routing;
mod cache_protection;
mod harness;
mod managed_docker;
mod managed_lifecycle;
mod managed_stdio;
mod mcp_protocol;
mod mock_docker;
mod offline_recheck;
mod overrides_tokens;
mod pinned_tools;
mod req044_regressions;
mod req044_unified_scope;
mod req045_auto_probe;
mod req045_output_budget;
mod req045_regressions;
mod req045_tool_discovery;
mod req049_agent_ux;
mod req049_per_server_folding;
mod req049_regressions;
mod routing_core;
mod save_auto_probe;
mod security_auth;
mod session_isolation;
mod startup_probe;
mod storage;
mod topology_state;
