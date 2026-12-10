# Backend Performance & Metric Accuracy Checklist

Unpooled `reqwest::Client` creation in `zevan-core` production code is blocked by `scripts/preflight-scan.mjs`. Audit the remaining runtime and metric invariants manually:

## 1. Hot Paths & Async I/O (`mcp_server.rs`, `tool_search/`, `naming.rs`, `redact.rs`, `state/`)

- **Zero redundant clones/re-parsing**: avoid unnecessary `.clone()`, repeated JSON serialization/parsing, or per-token `String` allocations on `call_tool`, `tools/list`, service proxy, and redaction paths.
- **No blocking I/O on Tokio workers**: route SQLite I/O, log flushes, and filesystem work through `run_store_read` (`spawn_blocking`) or bounded async batch queues (`CallAuditQueue`).
- **Cache & precompute discipline**: preserve `SessionView` / `SessionViewBuilderCache` reuse (no eager rebuild on stateless/inline paths); precompute `catalog_fp` and digests on reload rather than per request; on-demand `schema` reads from the SQLite `catalog` cache without re-querying upstreams, preserves deterministic key ordering, bounds local `$ref` expansion, and caches compiled validators without redundant hot-path clones or serialization.

## 2. Memory Bounds, SQLite & Background Polling

- **Bounded containers with explicit eviction**: per-upstream/per-session maps (catalog caches, `auto_probe_locks`, `AutoProbeTokenTable`, on-demand probe trackers, session tables, `ServiceLogStore`) must evict removed/disconnected entries and enforce line/byte caps (`DEFAULT_SERVICE_LOG_CAPACITY`, `MAX_LOG_LINE_BYTES`).
- **SQLite query efficiency**: verify `WHERE`/`ORDER BY` hit existing indexes on `calls` (no full scans or temp sorts), avoid duplicate `COUNT(*)` in one handler, and avoid N+1 per-upstream/project loops.
- **Off-lock syscalls & throttled polling**: never run process sampling, `fs` calls, or external probes while holding write or hot read locks; keep short TTL caches with dead-PID pruning; throttle tray/live-push refreshes and filter irrelevant events.

## 3. Metric Accuracy & Benchmarks

- **Task-Manager-aligned memory (`process_memory.rs`)**: Windows must prefer `PrivateWorkingSetSize` (`PROCESS_MEMORY_COUNTERS_EX2`), Linux `RssAnon` -> `VmRSS`. Aggregate full child process trees via `JobObject`/`ProcessGroup`, and **never pass Docker container Linux PIDs (`docker.rs`) to host `OpenProcess`** (`P0`).
- **End-to-end latency**: `duration_ms` must span the full real request path, never stopping before DB/redaction/deserialization work.
- **Benchmark evidence**: compare matching `release` builds and production `ui/dist` bundles separating cold vs. warm windows; reject `debug` readings or transient post-`EmptyWorkingSet` dips as memory savings.
