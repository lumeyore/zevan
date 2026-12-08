# Backend Performance and Metric Accuracy Checklist

This document covers Zevan backend hot-path overhead, resident memory and connection pool reuse, SQLite query efficiency, background polling, and verification of performance metrics and optimization claims. Load it when changes touch MCP forwarding hot paths, caches, storage, process or memory monitoring, background polling, or performance optimizations.

---

## 1. Backend Hot Paths and Async I/O

Focus on request forwarding paths in `crates/zevan-core/src/mcp_server.rs`, `crates/zevan-core/src/naming.rs`, `crates/zevan-core/src/redact.rs`, and `crates/zevan-core/src/state/`:

- **No redundant large-payload cloning on hot paths**: inspect high-frequency entrypoints such as `call_tool` and `tools/list`; avoid gratuitous `.clone()`, repeated serialization, or repeated parsing of large JSON bodies, tool schema collections, or response payloads.
- **No per-token heap allocation during redaction**: redact via targeted traversal or in-place trimming; do not split entire request arguments and results into per-character or per-token temporary `String` allocations on every forwarded call.
- **No blocking disk I/O on Tokio async workers**: never run blocking SQLite writes, synchronous log flushes, or synchronous filesystem calls directly inside async handlers; route costly persistence through a bounded blocking pool or bounded async batch channel.
- **Do not bypass lazy view caches**: verify reuse of `SessionView` and `SessionViewBuilderCache`; stateless requests, inline routing, and resource passthrough paths must not bypass caching and eagerly rebuild full tool maps.
- **Precompute hot read-only values and use static lookups**: precompute values like `catalog_fp` and config digests on config reload instead of hashing on every request or poll; prefer O(1) static lookup tables or `match` over repeated regex construction or linear scans on hot paths.

---

## 2. Resident Memory, Connection Pooling, and SQLite

Focus on `crates/zevan-core/src/state/`, `crates/zevan-core/src/managed/`, `crates/zevan-core/src/upstream.rs`, `crates/zevan-core/src/store.rs`, and `crates/zevan-core/src/store/calls.rs`:

- **Explicit eviction and hard bounds on dynamic containers**:
  - In-memory maps keyed by upstream or session—catalog caches, single-flight locks `auto_probe_locks`, probe token table `AutoProbeTokenTable`, `state/session_registry/` session tables, and `ServiceLogStore`—must explicitly evict orphaned entries on config reload, upstream deletion, and session disconnect.
  - In-memory logs and caches must enforce per-service line or byte limits such as `DEFAULT_SERVICE_LOG_CAPACITY` and `MAX_LOG_LINE_BYTES` so resident RSS cannot grow linearly over long uptime.
- **Reuse shared `reqwest::Client` pools**:
  - HTTP and legacy HTTP+SSE forwarding, startup probes, and offline backoff rechecks must reuse a process-wide shared `reqwest::Client`.
  - Never call `Client::builder().build()` inside hot paths, single probes, or polling callbacks, which defeats TCP connection pooling and TLS session reuse while leaking handles and memory.
- **SQLite index coverage and query consolidation**:
  - Audit call-history pagination, time-range filters, project and status filters, and summary queries to confirm `WHERE` and `ORDER BY` clauses hit existing indexes rather than triggering full table scans or temp sorts on large tables.
  - Never execute duplicate equivalent `COUNT(*)` queries within one paginated or overview call, and avoid N+1 per-upstream or per-project query loops.

---

## 3. Background Polling and Off-Lock System Calls

Focus on `apps/zevan-desktop/src/main.rs`, `crates/zevan-core/src/process_memory.rs`, and `crates/zevan-core/src/state/probe_scheduler/`:

- **Throttled background refreshes and event filtering**:
  - Desktop tray status listeners, offline recheck loops, and admin live pushes must filter irrelevant events and enforce minimum refresh intervals.
  - Low-frequency config edits or single tool calls must not trigger high-frequency full overview aggregations or unthrottled broadcast storms.
- **Keep syscalls and external probes outside lock scopes**:
  - Process memory sampling, directory existence checks, file reads, and external command probes must never run while holding a write lock or hot shared read lock.
  - Clone only the needed PIDs, paths, or config snapshots in a brief lock scope, release the lock, perform the syscall, and briefly re-acquire if write-back is needed.
- **Short TTL caches with stale eviction for high-frequency sampling**:
  - External state sampling such as process memory must retain a short TTL cache and prune dead PID entries on write to prevent concurrent fetches from amplifying syscall load.

---

## 4. Metric Accuracy and Optimization Evidence

When changes touch monitoring metrics, resource displays, or claim improvements in speed, memory, or size, verify accuracy against these standards:

- **Task-Manager-aligned memory accounting**:
  - In `crates/zevan-core/src/process_memory.rs`, Windows sampling must prefer `PrivateWorkingSetSize` from `PROCESS_MEMORY_COUNTERS_EX2` to match Task Manager; Linux must prefer `RssAnon` with fallback to `VmRSS`. Never conflate shared working set with private usage.
  - When using `K32EmptyWorkingSet` or `trim_current_process_working_set`, never cite the transient post-trim working set alone as real memory savings; verify Commit size and steady-state physical rebound after normal interaction.
- **Process-tree aggregation and namespace boundaries**:
  - Managed local and `stdio` child memory tracking must aggregate all descendant processes and concurrent instances via Windows `JobObject` or Unix `ProcessGroup`, never sampling only the direct child PID and missing `npx`, `uvx`, or `node` descendants.
  - On Windows or WSL2, never pass container-internal Linux PIDs managed by `crates/zevan-core/src/docker.rs` into host `OpenProcess`, which misreads unrelated host processes across PID namespaces.
- **End-to-end latency spans**:
  - Timing metrics such as `duration_ms` must span the full real request and blocking path; never stop the timer before synchronous DB writes, payload redaction, or deserialization to fabricate lower latency.
- **Reproducible before/after benchmarks**:
  - Claims of lower memory, faster responses, or smaller binaries must compare matching `release` builds and production `ui/dist` bundles, clearly separating cold-start vs. warm readings and sampling windows.
  - Reject `debug` build numbers, single anecdotal samples, or comparisons made after changing metric definitions.

---

## 5. Quick Reference for Common Performance and Metric Defects

Flag these patterns with source evidence and concrete fix suggestions at the default severity below:

| Pattern | Primary Files to Inspect | Default Severity |
|---|---|---|
| Synchronous SQLite writes or log file I/O directly on Tokio async workers | `mcp_server.rs`, `store.rs`, `managed/` | `P0` |
| Per-upstream or per-session in-memory containers lacking eviction or size bounds causing linear RSS growth | `state/`, `managed/`, `upstream.rs` | `P0` |
| Docker container Linux PIDs passed to host `OpenProcess`, or severely distorted memory/latency definitions | `process_memory.rs`, `docker.rs`, `mcp_server.rs` | `P0` |
| Multi-cloning large payloads on hot paths, bypassing `SessionView` cache, or rehashing config fingerprints per call | `mcp_server.rs`, `naming.rs`, `state/session_registry/` | `P1` |
| Rebuilding `reqwest::Client` per probe or request, losing connection pooling and TLS reuse | `upstream.rs`, `sse_client.rs`, `probe_scheduler/` | `P1` |
| Missing covering SQLite indexes on hot queries, duplicate `COUNT(*)`, or syscalls executed under write locks | `store.rs`, `store/calls.rs`, `process_memory.rs` | `P1` |
| Claiming memory or performance gains solely from post-`EmptyWorkingSet` dips or `debug` builds | Performance notes and metric sampling code | `P1` |
