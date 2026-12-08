# Entropy Reduction Criteria and Design Trade-Off Rules

This document defines architectural quality criteria, the abstraction necessity test, and principle conflict resolution rules for Zevan code reviews. Load it when a change extracts new modules, introduces shared helpers, alters state management, or refactors across files.

---

## 1. Quality Criteria

Evaluate whether a change raises system cohesion or introduces hidden complexity. All seven criteria below serve as defect standards:

1. **Single Source of Truth**
   - Every config default, palette key, preset client identifier, route URL builder, and permission predicate should have one authoritative definition.
   - Watch for backend and frontend hardcoding identical defaults separately, or the same server list being duplicated and manually synchronized across multiple state containers.

2. **Single Standard Implementation**
   - Maintain one canonical implementation per business semantic. Sensitive field redaction, upstream endpoint formatting, confirmation dialogs, and 401 admin token refresh retries should never be re-implemented in parallel across pages or handlers.
   - Compatibility entrypoints kept for external peers must delegate directly to the canonical implementation instead of duplicating business logic.

3. **Deep Modules**
   - Good modules conceal complex state machines or concurrency control behind small, stable public interfaces, such as `OfflineRecheckTracker` or atomic config persistence in `save_versioned_json`.
   - Watch for shallow modules whose interface is noisier than their implementation: wrappers forwarding 7–10 positional arguments, helper structs that only rename fields, or single-line React hooks extracted into standalone files for a single call site.

4. **High Cohesion, Low Coupling**
   - Keep dependencies strictly one-way: `apps/zevan-desktop → crates/zevan-core → crates/zevan-import`, and `App → pages → components → lib` on the frontend.
   - Forbid reverse references, such as low-level `store` depending on upper session ID formatting, or a child component importing `App.tsx`.
   - Give every piece of shared mutable state a clear single writer. Avoid scattering tightly coupled invariants across multiple public locks that external callers must coordinate manually.

5. **Delete Over Accumulate**
   - When introducing a replacement for legacy logic, migrate all call sites and delete the old implementation in the same change; leave no dual tracks or unused dead exports.
   - Never retain disabled legacy code or unreachable branches meant to stay compatible with an older frontend or backend; the embedded admin UI ships lockstep with the backend via `rust-embed`.
   - Local configs and SQLite evolve through append-only version migrations and read-only newer-version gates without downgrade code; external peer compatibility remains preserved.

6. **Lean Tests and Fixture Reuse**
   - Consolidate similar test cases through shared data factories, fixtures, and table-driven or parameterized tests instead of copying identical gateway startup, config setup, and rendering boilerplate.
   - Keep new test files within `newTestFileMax` in `scripts/entropy-baseline.json`, and keep existing oversized test files strictly non-growing under the ratchet.
   - Reduce test size only by extracting shared helpers and consolidating table-driven cases; never delete, skip, or relax business, security, or protected-contract assertions to save lines.

7. **Preventing Oversized File Bloat**
   - Keep individual functions and files bounded, and keep new production files within `newFileMax`.
   - When major changes touch an existing oversized hotspot file, split along clear cohesive sub-responsibilities into submodules or directory modules while preserving public exports, and ratchet down `scripts/entropy-baseline.json` in the same change.
   - Every split must pass the Deletion Test and remove genuine duplication or local complexity; never create pass-through wrappers solely to slip under line caps.

---

## 2. Optional Suggestions

The two items below are not regular defect criteria and belong under the `Optional` tier in review reports:

- **Change locality**: adding a config field or filter should stay localized to its model, storage, and form code. If adding a struct field forces mechanical edits across dozens of full-struct literals, suggest a semantic constructor or test builder.
- **Executable architecture rules**: baseline guardrails—exhaustive core status enums, compile-time exhaustive redaction, and syncing gate paths during refactors—are graded directly as defects per Section 4 of `references/zevan-audit-checklist.md`. Broader hardening ideas—such as narrowing Rust visibility to private or `pub(crate)`, or adding new `Cargo.toml` lints, `clippy.toml`, or `ui/biome.json` rules—belong in the `Optional` tier.

---

## 3. Deletion Test

Run this test on every new struct, trait, helper function, custom hook, or wrapper component introduced in a diff:

> **If this abstraction layer were deleted outright, would the underlying complexity vanish completely, or would it spill across all callers?**

- **Keep**: removing it forces callers to duplicate lock ordering, revision validation, timeout cancellation, error translation, or non-trivial state synchronization.
- **Remove**: removing it lets callers invoke existing underlying primitives directly with less code and fewer indirections.

---

## 4. Principle Conflict Resolution Rules

Resolve tensions between principles using this priority order:

### 4.1 Boundary Independence Over Mechanical Deduplication

When removing similar-looking code conflicts with preserving distinct protocol or domain boundaries, protect boundary independence.

- **Good**: keeping handshake branches separate for `stdio`, Streamable HTTP, and legacy HTTP+SSE transports is clearer than forcing them into one boolean-heavy universal connector.
- **Bad**: sharing one request payload struct with mismatched optional fields between two unrelated endpoints merely to save a few lines of field assignment.

### 4.2 Contracts and Runtime Safety Over Structural Purism

Before recommending deletion of seemingly redundant or counterintuitive code, check its historical cause and call chain:

- MCP protocol compatibility details, such as supplying `ResultType::COMPLETE` or handling MCP `2025-03-26` `roots` capabilities.
- Windows background window foreground restoration, and child process cleanup via Windows `JobObject` and Unix `ProcessGroup`.

Never remove such compatibility or safety logic in the name of code simplification.

---

## 5. Common Anti-Patterns

Flag the following patterns as defects unless explicitly justified under Section 4:

| Category | Anti-Pattern | Expected Practice |
|---|---|---|
| **Over-defensiveness** | Re-checking already validated internal parameters at every layer; swallowing genuine disk or DB write failures via nested `try-catch` or `let _ = ...` and returning fake success | Validate strictly once at system boundaries into strong types; trust internal type invariants; log `tracing::warn!` at minimum or propagate clear errors on critical failures |
| **Concurrency & locks** | Holding `std::sync::RwLock` or `Mutex` guards across `.await`; running multi-table SQLite I/O inside a hot session write lock | Clone the needed snapshot or key set in a short block and release the lock immediately, do I/O or async work outside the lock, then re-acquire briefly to commit |
| **Resource leaks** | Long-lived `tokio::spawn` loops ignoring `CancellationToken` while holding `Arc<GatewayState>`, preventing state release after `shutdown` | Listen for shutdown via `tokio::select!` in all background loops; use RAII drop guards for streaming responses and probe tasks |
| **Weakened tests** | Deleting, skipping, or loosening existing business assertions to make tests pass; relying on arbitrary fixed `sleep` durations without synchronization | Keep existing assertions intact; add behavioral tests covering public inputs, outputs, and persisted side effects; poll deterministic state or events instead of blind sleeps |
