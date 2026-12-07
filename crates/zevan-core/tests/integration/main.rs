#![allow(clippy::unwrap_used)]

//! Zevan 集成测试单二进制入口，按业务领域组织端到端验证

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
