#![allow(clippy::unwrap_used)]

//! Single-binary integration test entrypoint organized by domain.

mod auto_routing;
mod cache_protection;
mod client_activity;
mod harness;
mod managed_docker;
mod managed_lifecycle;
mod managed_stdio;
mod mcp_protocol;
mod mock_docker;
mod notes_isolation;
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
mod req053_hardening;
mod req053_project_installs;
mod req053_regressions;
mod req053_round2_installs;
mod req053_round2_sources;
mod req053_skills;
mod routing_core;
mod save_auto_probe;
mod security_auth;
mod session_isolation;
mod skills_review_catalog;
mod skills_review_security;
mod skills_review_stream;
mod skills_v030_core;
mod skills_v030_http;
mod startup_probe;
mod storage;
mod topology_state;
