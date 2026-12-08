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
mod routing_core;
mod save_auto_probe;
mod security_auth;
mod startup_probe;
mod storage;
mod topology_state;
