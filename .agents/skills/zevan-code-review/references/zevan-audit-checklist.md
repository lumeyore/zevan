# Zevan Architecture Contracts and Audit Checklist

This document summarizes Zevan's protected contract checkpoints, dynamic and implicit call hazards, module-specific defect patterns, and engineering guardrails against gate drift. Load the relevant sections when reviewing gateway core, admin APIs, persistence, desktop shell, repository gates, or frontend API contracts.

---

## 1. Protected Contracts Checklist

The authoritative contract definitions live in `AGENTS.md` ("Security and Protected Contracts") and `docs/CONTRIBUTING.md` ("Architecture and Security Boundaries"). Verify each checkpoint below whenever a change touches these areas to ensure no undiscussed semantic shift or security regression occurs:

### 1.1 `/gateway` Routing and Protocol Isolation
- **Default auto-routing `/gateway`**: exposes global servers, the project capability index, and the two built-in meta-tools `zevan__use_project` and `zevan__call_tool`.
- **Explicit project hard isolation `/gateway?project=<id>`**: exposes only the target project's dedicated servers, loads no global servers, and exposes no built-in meta-tools.
- **Display-only metadata isolation**: UI-only fields such as project `note` and `color` must never enter any MCP protocol response, including `initialize` `instructions`, auto-routing project index text, tool list descriptions, and outputs of both built-in meta-tools.

### 1.2 Network Boundary and Dual-Token Auth
- **Loopback-only binding**: `AppConfig::validate` and socket binding must remain locked to `127.0.0.1` and never widen to `0.0.0.0` or LAN addresses.
- **`Host` and `Origin` guard**: `host_and_origin_guard` must reject non-local `Host` headers and cross-site `Origin` headers; port checks must prefer the gateway's actual bound `effective_listen_port` so saving a new port at runtime does not lock out the admin UI with `403` before restart.
- **Strict dual-token isolation**:
  - `entryTokens` grant access only to `/gateway` and never to any admin endpoint.
  - `adminToken` grants access only to `/api/v1/*` and is passed strictly via the `Authorization: Bearer` header, never in URL query parameters, server log files, error responses, or call records.

### 1.3 End-to-End Credential Redaction
When reviewing new config fields, logging, or export paths, verify all four redaction lines stay closed:
1. **Admin config reads via `UpstreamDef::redacted_clone`**: mask `env`, `headers`, `args`, and URL query credentials while preserving `${...}` template references.
2. **Call payload persistence in `store.rs`**: redact sensitive keys and truncate oversized `request_json` and `response_json` payloads before writing to SQLite.
3. **Default backup export in `backup.rs`**: when `redact=true`, export no gateway tokens and replace upstream `env`, `headers`, `args`, and embedded or query URL credentials with `<REDACTED>`, covering both `--api-key=xxx` and `--token xxx` forms in `args`.
4. **Runtime and startup logs under `~/.zevan/logs/`**: write only `token_suffix` tails and base URLs without `#token=`, since the bug report template guides users to attach logs from this directory.

### 1.4 Local Persistence Format Changes
- Schema changes to `~/.zevan/config.json`, `global.json`, and `zevan.db` must append a new migration and increment the version; never edit released migrations in place.
- Do not add downgrade logic; older binaries must open newer data or config read-only and refuse writes, returning `CONFIG_NEWER_VERSION` on config save.
- Keep genuinely optional fields annotated with `#[serde(default)]`, including hand-editable `AppConfig` fields such as `listen` and `entry_tokens`.
- Preserve external peer compatibility: multiple MCP protocol versions, legacy HTTP+SSE upstreams, external client config parsers, and Windows `.cmd` launching.

---

## 2. Implicit and Dynamic Call Hazards

The symbols below cross serialization boundaries, macro registries, generated bindings, or direct DOM writes. **Never delete or rename them based solely on sparse static references**:

1. **Rust `serde` wire and disk fields**: `#[serde(rename_all = ...)]`, `#[serde(rename = ...)]`, `#[serde(default)]`, and `#[serde(skip_serializing_if = ...)]` map directly to on-disk JSON or HTTP and SSE payload keys.
2. **`ts-rs` exported TypeScript contracts**: after modifying any `#[derive(TS)]` DTO, sync `ui/src/lib/generated/` via `export_ts_bindings`. Verify non-`Option` fields are not misannotated with `#[ts(optional = nullable)]`, which would misalign generated types with actual serialization.
3. **Tauri desktop bridge commands**: verify `#[tauri::command]` registration in `apps/zevan-desktop/src/main.rs`, command invocation names in `ui/src/lib/tauri.ts`, and permission declarations in `apps/zevan-desktop/capabilities/default.json` match across all three locations; check `apps/zevan-desktop/capabilities/port-conflict.json` for port conflict diagnostics.
4. **Embedded frontend and rebuild chain**: `rust-embed` loads `ui/dist`, `crates/zevan-core/build.rs` recursively watches `ui/dist` to trigger rebuilds, and the `preserveDistGitkeep` plugin in `ui/vite.config.ts` restores `ui/dist/.gitkeep` after `emptyOutDir`.
5. **Admin SSE event contract**: event names emitted by `GatewayEvent::event_name()` (`session_connected`, `session_disconnected`, `call_started`, `call_finished`, `call_blocked`, `upstream_status_changed`, `upstream_waking`, `tool_overrides_changed`, `sessions_sync_changed`, `locale_changed`, `resync_required`) must align strictly with parsers in `ui/src/lib/api.ts`.
6. **Browser storage keys, anti-flicker boot script, and CSS variables**: `sessionStorage` and `localStorage` keys (`zevan_admin_token`, `zevan_theme_mode`, `zevan_font_size`, `zevan_custom_font`, `zevan_sidebar_collapsed`, `zevan:language`) and CSS variables (`--zv-root-size`, `--zv-font-sans`, `--zv-sidebar-width`) are read by both `ui/public/theme-boot.js` and runtime modules (`ui/src/lib/theme.tsx`, `ui/src/lib/locale-core.ts`, `ui/src/lib/locale-fonts.ts`); keep all copies synchronized.
7. **Direct-write route canvas slot `FlightTextSlot`**: `ui/src/components/flight-text-slot.tsx` isolates React reconciliation from frame-driven DOM updates via `data-flight-base` and `data-flight-live`; never merge them into one node or overwrite `data-flight-live` text from React render paths.

---

## 3. Module-Specific Defect Checklist

### 3.1 Admin API Layer `crates/zevan-core/src/api/`
- **Path parameter validation**: any handler taking `Path(id)` or `Path((scope, name))` to construct local paths, such as `paths.project_file(&id)` or `read_upstream_log_tail`, must first validate with `validate_project_id` or `load_scoped_upstream` to block `%2F` and `..` path traversal.
- **Revision concurrency and atomicity**: multi-file writes such as config import and project rename must validate everything in memory before touching disk to prevent half-written state; routine config updates must use `save_versioned_json`.
- **Post-write side-effect consistency**: after modifying upstream or project manifests, verify `reload_from_disk`, backoff reset, async re-probe, and `unregistered_project` block cleanup stay consistent with peer handlers.

### 3.2 Gateway Core `crates/zevan-core/src/`
Covers `state/`, `managed/`, `mcp_server.rs`, `upstream.rs`, `naming.rs`, and `i18n.rs`:
- **Cross-platform child process tree cleanup**: `stdio` and managed local child processes must attach a Windows `JobObject` with `CREATE_NO_WINDOW` or a Unix `ProcessGroup::leader()`, paired with `KillOnDrop` so grandchild processes spawned by `npx` or `uvx` never become orphans.
- **Causal probe sequence guard**: before writing async remote probe results back to the catalog cache or liveness state, verify the probe token sequence issued by `AutoProbeTokenTable` and the config catalog fingerprint `catalog_fp` so stale probes cannot overwrite newly saved config state.
- **Built-in meta-tools and visibility filters**: `is_visible_to_agent` must keep `only` denying `unknown` and `exclude` allowing `unknown`; `is_tool_allowed` must keep `allow`-before-`deny` semantics intact.

### 3.3 Desktop Shell and Importer `apps/zevan-desktop/` and `crates/zevan-import/`
- **Tight desktop shell scope**: `apps/zevan-desktop/` owns only window wake, tray, clipboard copy, directory and file pickers, updater, autostart IPC, and static 8-language shell strings in `apps/zevan-desktop/src/locale.rs`, with no gateway routing or storage logic. `capabilities/default.json` must not contain wildcard port `remote` entries; runtime `Manager::add_capability` grants only the exact bound port, reinforced by main-window `on_navigation` guards and caller origin checks.
- **Read-only importer boundary**: `crates/zevan-import/` is enforced by `disallowed-methods` in `crates/zevan-import/clippy.toml` and forbids disk writes, network requests, and subprocess execution.

### 3.4 Frontend Management Console `ui/`
- **Protected motion directory**: `ui/src/components/motion/` holds third-party motion primitives; do not modify files there without a confirmed functional bug.
- **Centralized requests and race prevention**: all gateway HTTP and SSE requests go through `ui/src/lib/api.ts`, enforced by Biome's `noRestrictedGlobals` and `noJsRestrictedProperties`; use monotonically increasing request sequence numbers to discard stale responses during rapid filter switches or concurrent refreshes.
- **i18n dictionary integrity**: all UI copy belongs in `ui/src/locales/<locale>/` with 100% key and `{name}` placeholder parity across all 8 locales (`ui/src/locales/locales.test.ts`) and zero hardcoded CJK strings or fixed locale tags in production components (`ui/src/locales/no-hardcoded-cjk.test.ts`).

### 3.5 Testing and Open-Source Hygiene
- **Neutral names, isolated temp dirs, and English comments**: all unit tests and integration tests under `crates/zevan-core/tests/integration/` must use per-process temporary directories cleaned up on exit, bind port `0` dynamically, use neutral placeholders (`demo`, `alpha`, `nova`, `filesystem`, `memory-mcp`, `test-secret-*`, `zv_adm_test_*`) without real company or personal identifiers or live-looking secret prefixes, and write comments in concise English per `AGENTS.md`.

---

## 4. Engineering Guardrails and Gate Drift Prevention

Items in this section directly count as review findings. High-risk constraints that currently rely on human memory should be pushed into compile-time types or static gates whenever feasible:

1. **Unrepresentable invalid states and exhaustive enums**
   - Core backend and frontend states (`UpstreamStatus`, `UpstreamHealth`, `LifecycleState`) must flow as strongly typed enums from their source; never pass raw strings internally and silently swallow mismatches with `_ => Fallback`.
   - Never duplicate status checks or label branches across pages; centralize them in single exhaustive mappings such as `ui/src/lib/upstream-health.ts` so TypeScript exhaustiveness checking catches new enum variants.
   - Route frontend API requests and responses through `ts-rs` contracts and wrappers in `ui/src/lib/api.ts`; never scatter raw `apiRequest` calls or hand-assembled URLs in pages or components.

2. **Compile-time exhaustive redaction**
   - Sensitive structs such as `UpstreamDef` in `redacted_clone` and peer redaction helpers must destructure and construct every field explicitly without `..`, forcing the Rust compiler to prompt a redaction review whenever a field is added.
   - Wrap new token or secret holders in dedicated newtypes with masked `Debug` implementations so logging a parent struct cannot leak plaintext secrets.

3. **Persistence version gates and immutable migrations**
   - Every local persistence file (`config.json`, `global.json`, and project manifests) must carry a schema version and enforce a read-only gate when opening a version newer than the binary supports.
   - Never edit released `zevan.db` migrations in place; append a new migration and keep the migration slice length strictly equal to the schema version constant.

4. **Static gate anti-drift**
   - When splitting directories, deleting files, or renaming modules, audit hardcoded paths, filters, and allowlists across all gate configs:
     - `HOTSPOTS` and `LINE_RULES` file filters in `scripts/preflight-scan.mjs`;
     - dependency-direction paths in `scripts/entropy-check.mjs`;
     - `rsProdLines`, `tsProdLines`, and `testFileLines` keys in `scripts/entropy-baseline.json`;
     - `files.includes` and `overrides` paths in `ui/biome.json`;
     - `glob` and `exclude` rules in `lefthook.yml`.
   - Treat any stale gate path pointing to a deleted or moved file that silently skips checks as `P0`.

5. **Preventing recurring sync bugs**
   - When review uncovers recurring cross-file sync hazards—such as default font size, locale font stacks, and storage keys shared between `ui/public/theme-boot.js` and `ui/src/lib/theme.tsx`—upgrade them to a single source of truth, type constraint, static gate, or regression unit test.
