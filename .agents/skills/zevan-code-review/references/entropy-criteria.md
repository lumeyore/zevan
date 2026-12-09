# Entropy Reduction Criteria & Design Trade-Offs

Automated gates enforce layering, `store/` `ts_rs` isolation, file-line baselines, shallow new-module warnings, and `clippy::await_holding_lock`. Focus manual review on:

## 1. Cohesion, Deduplication & Deletion Test

- **Single source of truth & standard implementation**: keep one authoritative source for config defaults, single-track `global.json` + `projectScope` service ownership, palette keys, preset client IDs, route URL builders, and permission predicates, and one canonical implementation for redaction, endpoint formatting, confirmation dialogs, and 401 refresh retries; compat entrypoints must delegate rather than copy logic.
- **Deep modules & single writer**: hide complex state machines and concurrency behind small stable interfaces (`OfflineRecheckTracker`, `save_versioned_json`, `tool_search`) with a clear single writer per shared mutable invariant.
- **Deletion Test**: for every new abstraction, ask *if deleted outright, would complexity vanish or spill across callers?* Keep only when removal duplicates lock ordering, revision checks, timeout cancellation, error translation, or non-trivial state sync.
- **Delete over accumulate**: migrate callers and delete replaced code in one change (no dual tracks or dead exports); embedded UI ships lockstep via `rust-embed`, so leave no cross-version dead branches or downgrade code.
- **`Optional` tier noise control**: route struct-literal change-locality hints (constructors/builders) and optional hardening (narrower visibility, extra lints) to `Optional`.

## 2. Conflict Priority & Runtime Anti-Patterns

- **Boundary independence > deduplication**: keep distinct transports (`stdio`, Streamable HTTP, legacy HTTP+SSE) separate; never fuse unrelated endpoint payloads with mismatched optional fields.
- **Contracts & safety > purism**: never strip MCP compat (`ResultType::COMPLETE`, `2025-03-26` `roots`), Windows foreground restoration, or `JobObject`/`ProcessGroup` cleanup.
- **Runtime & test anti-patterns**: validate once at boundaries and never swallow disk/DB write errors via `let _ = ...` or empty `catch`; long-lived `tokio::spawn` tasks holding `Arc<GatewayState>` must watch `CancellationToken` via `tokio::select!` with RAII drop guards; share test fixtures and poll deterministic state instead of fixed `sleep`.
