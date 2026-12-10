# Zevan Audit Checklist (Non-Automated Judgment Checks)

Automated gates already cover repo hygiene, English comments, pooled `reqwest::Client`, crate/frontend layering, `store/` `ts_rs` isolation, `zevan-import` read-only APIs, Biome `fetch`/`EventSource`, `api.ts` verb declarations, `MIGRATION_V*` immutability, `ts(optional = nullable)`, `GatewayEvent` SSE parity, Tauri capabilities, `theme-boot.js`, `FlightTextSlot`, 8-locale i18n, and baseline/shallow-module checks. Focus manual review on:

## 1. Implicit & Cross-Boundary Hazards

- **`serde` wire/disk keys**: never delete or rename fields with `#[serde(rename* / default / skip_serializing_if)]` from static search alone; they define on-disk JSON and HTTP/SSE payloads.
- **Exhaustive core state enums**: keep `UpstreamStatus`, `UpstreamHealth`, and `LifecycleState` strongly typed end-to-end; flag raw-string passing or `_ => Fallback` arms hiding new variants.
- **All four redaction lines**: when adding config/export/log fields, verify `UpstreamDef::redacted_clone` (display), `store.rs` payload redaction + 32 KiB truncation, `backup.rs` `redact=true` (`--api-key=x`, `--token x`), and `~/.zevan/logs/` (suffixes and base URLs without `#token=`).

## 2. Module-Specific Defect Checks

- **Admin API (`crates/zevan-core/src/api/`)**:
  - Any `Path(id)` or `Path((scope, name))` building filesystem paths must validate first via `validate_project_id` or `load_scoped_upstream` to block `%2F` and `..` traversal.
  - Multi-file writes (backup import, project rename) must validate all inputs in memory before touching disk and keep single-track `global.json` + `projectScope` references consistent; routine config saves use `save_versioned_json`.
  - After upstream/project mutations, check side-effect parity with peer handlers (`reload_from_disk`, backoff reset, async re-probe, `unregistered_project` cleanup).
- **Gateway Core (`crates/zevan-core/src/`)**:
  - `host_and_origin_guard` (`crates/zevan-core/src/mcp_auth.rs`) port checks must prefer `effective_listen_port` so runtime port edits do not cause `403` lockout before restart.
  - Service proxy tools (`crates/zevan-core/src/mcp_proxy/`, `crates/zevan-core/src/tool_search/`) and `zevan__use_project` must produce deterministic directories, re-verify live visibility before exposing schemas, and never leak display-only fields.
  - `stdio` and managed child processes must attach Windows `JobObject` + `CREATE_NO_WINDOW` or Unix `ProcessGroup::leader()`, paired with `KillOnDrop` to reap `npx`/`uvx` grandchildren.
  - Async remote and first-request on-demand probe write-backs (`crates/zevan-core/src/state/probe_scheduler/on_demand.rs`) must verify `AutoProbeTokenTable` sequence and `catalog_fp` so stale probes never overwrite newer config.
  - Preserve `is_visible_to_agent` (`only` denies `unknown`, `exclude` allows `unknown`) and `is_tool_allowed` (`allow` before `deny`).
- **Frontend (`ui/src/`)**:
  - Do not modify third-party motion primitives under `ui/src/components/motion/` without a confirmed functional defect.
  - Guard concurrent async refreshes and filter switches with monotonically increasing request sequence numbers to discard stale responses.
