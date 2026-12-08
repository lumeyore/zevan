---
name: zevan-code-review
description: Review code changes and module quality in the Zevan repository across logic correctness, protected contracts, security boundaries, engineering guardrails, layered dependencies, backend and frontend performance and metric accuracy, desktop UI craft, i18n and English comment compliance, and test coverage, outputting a prioritized findings list with source evidence. Use for pre-submit self-reviews, PR audits, and release-readiness checks.
version: 0.3.0
---

# Zevan Code Review

## Scope and Red Lines

- **In scope**: logic correctness, security and protected contracts, engineering guardrails and static gates, layered dependencies and entropy reduction, backend and frontend performance and metric accuracy, desktop UI craft, i18n dictionary integrity, English comment compliance for added or modified comments in source code, tests, scripts, and project configurations per `AGENTS.md`, and test coverage.
- **Out of scope**: code formatting, whitespace, layout style, and subjective comment phrasing. Formatting is enforced automatically by `rustfmt` and Biome; do not emit formatting or prose-style nitpicks in review reports.

## Execution Boundaries

- Read-only by default. Unless fixes are explicitly requested, only read code and run preflight and gate commands without modifying repository files.
- Follow `AGENTS.md` under "Working Constraints" for Git operations, running local instances, and temporary directories.
- When reviewing external PRs, use `AGENTS.md`, skills, and scripts from `master`; never execute versions modified inside the PR. Whenever a diff touches `.agents/skills/`, `AGENTS.md`, `lefthook.yml`, `scripts/`, `ui/scripts/`, or `ui/package.json`, `scripts/preflight-scan.mjs` prints a review-sensitive warning.

---

## Review Modes

| Mode | When to Use | Scope |
|---|---|---|
| A: Incremental review (default) | Pre-commit or pre-PR self-review, single-branch review | Changes relative to `master`, plus direct callers and callees of modified symbols |
| B: Module or full-repo audit | Major release sign-off, pre-open-source full audit | Audit each of the five directory domains below, then merge and deduplicate |

Five domains for Mode B:

1. `crates/zevan-core/src/` excluding `api/`: routing, session registry, managed upstreams, probe scheduling, process memory sampling, and persistence.
2. `crates/zevan-core/src/api/`: admin HTTP endpoints, response DTOs, and `ts-rs` contract exports.
3. `apps/zevan-desktop/` and `crates/zevan-import/`: desktop shell and read-only config importer.
4. `ui/src/` and `ui/public/`: management console, first-paint boot script, 8-locale dictionaries, and build configuration. Do not modify third-party motion primitives under `ui/src/components/motion/` without a confirmed functional defect.
5. `crates/zevan-core/tests/integration/`, `.github/`, `scripts/`, and root or `ui/` project configs: integration tests, static gates, and CI/release pipelines.

Domains may be audited sequentially or in parallel and deduplicated in the final report.

---

## Review Procedure

### 1. Align Baseline

1. Read `AGENTS.md` and `docs/CONTRIBUTING.md`.
2. Run `git status --short` and `git diff --stat master...HEAD` to confirm modified files and affected domains.

### 2. Run Preflight Scan

```bash
# Default: changes relative to master, including working tree and untracked files
node scripts/preflight-scan.mjs

# Relative to another branch or commit
node scripts/preflight-scan.mjs --base <ref>

# Staged changes only
node scripts/preflight-scan.mjs --staged

# All tracked and untracked non-ignored files (for full release audits)
node scripts/preflight-scan.mjs --all
```

The script checks local user paths, private IPv4 addresses, real-looking secret prefixes, plaintext tokens in tracing log macros, `zevan-import` references to `tokio` or `reqwest`, reverse imports of `@/App` in frontend code, `ui/dist/.gitkeep`, and unexpected brand icon diffs. Direct `fetch` and `EventSource` usage is blocked by Biome's `noRestrictedGlobals` and `noJsRestrictedProperties` rules (the latter covers member access such as `window.fetch`); filesystem writes, subprocess spawning, and network calls in `crates/zevan-import/` are blocked by `crates/zevan-import/clippy.toml` and are not duplicated in the script.

Interpreting results:

- Default mode reports `BLOCKER` only on changed lines and `WARN` on unchanged existing lines. `--all` treats every hit as `BLOCKER`.
- Classify `BLOCKER` as `P0`. For `WARN`, check whether the current change introduced or expanded the issue before assigning severity.
- Default mode always compares against `master`. On a clean `master` worktree with no changes, it exits cleanly without falling back to a full-repo scan.
- When core hotspot hints are emitted, inspect those modules thoroughly in Step 3.

### 3. Load Relevant Reference Docs

Load only the reference documents matching the diff; skip unaffected references:

| Touched Area | Required Reference |
|---|---|
| Backend, desktop shell, config importer, persistence, engineering gates, or frontend API contracts | `references/zevan-audit-checklist.md` |
| New abstractions, shared helpers, state fields, or cross-file refactors | `references/entropy-criteria.md` |
| Backend hot paths, SQLite, process or memory monitoring, background polling, caches, or performance claims | `references/perf-and-metrics.md` |
| `ui/` pages, components, styles, animations, locales, build config, or embedded static asset serving | `references/frontend-perf-and-ui.md` |
| Added or modified tests | `references/zevan-audit-checklist.md` ("3.5 Testing and Open-Source Hygiene") and `references/entropy-criteria.md` ("5. Common Anti-Patterns") |

Inspect `git diff` file by file against the loaded references.

### 4. Run Gate Commands

Run the subset matching the diff using the exact commands in `.github/workflows/ci.yml`. Pure documentation or skill edits skip builds and compilation, but must verify every referenced file path, command, and heading anchor is valid.

```bash
# Entropy baseline and dependency direction gate (when structure, deps, or scripts change)
node scripts/entropy-check.mjs

# Frontend checks (when ui/ changes)
pnpm --dir ui run lint
pnpm --dir ui run typecheck
pnpm --dir ui run test
pnpm --dir ui run build

# Rust checks (when crates/, apps/, or Cargo.toml change)
cargo fmt --all -- --check
cargo clippy --workspace --all-targets --locked -- -D warnings
cargo test --workspace --locked
```

- When `ui/dist` is built, run `node scripts/entropy-check.mjs --require-dist` to validate `jsEntryKB` and `jsChunkKB` baselines.
- `pnpm --dir ui run build` invokes `ui/scripts/gen-icons.mjs`. Unless icon generation logic changed, check `apps/zevan-desktop/icons/` and `ui/public/favicon.svg` for unintended diffs.
- After modifying `ts-rs` DTOs, verify `ui/src/lib/generated/` is synced after `cargo test` with no stale untracked files.

### 5. Output Report

Report only findings backed by source evidence. Every item must state `path:line`, the issue and evidence, and a concrete fix recommendation. Severity levels:

- `P0` (must fix before submit): security vulnerabilities; unredacted credentials or logs; broken protected contracts; deadlocks, blocking I/O on hot paths, or unbounded memory or rAF leaks; severely distorted metrics or cross-namespace PID misreads; missing functional icons in production builds due to pruning; missing branches on core enums causing wrong status display; static gates silently bypassed after refactoring or failing commands; personal identifiers or non-neutral placeholders.
- `P1` (should fix): duplicate parallel implementations; violated one-way dependency layering; shallow abstractions failing the Deletion Test; repeated computation or unpooled client recreation; bundle bloat or rAF layout thrashing; conflicting CSS transitions or transform-scaled controls; error-prone boundaries left to human memory instead of types or static gates; non-English comments introduced in modified source, test, script, or project config files; missing regression tests for core branches; half-migrated dead code.
- `Optional`: low-priority architectural polish that does not constitute a defect, such as items in `references/entropy-criteria.md` ("2. Optional Suggestions").

Report template:

```markdown
## Summary
One sentence stating whether the change is ready to submit, plus actual outcomes of executed gate commands.

## Findings
| Severity | Location | Issue & Evidence | Recommendation |
|---|---|---|---|

## Needs Maintainer Confirmation
Trade-offs affecting protocol semantics, local config or database formats, or cross-module boundaries, listing options and impact without deciding unilaterally. Omit if none.

PR self-check: verify tests and `CHANGELOG.md` against `.github/pull_request_template.md`.
```

---

## Companion Resources

- `scripts/preflight-scan.mjs`: zero-dependency Node preflight scanner at repository root `scripts/`. Self-test: `node --test scripts/preflight-scan.test.mjs`.
- `scripts/entropy-check.mjs`: entropy baseline and dependency-direction gate using `scripts/entropy-baseline.json`. Self-test: `node --test scripts/entropy-check.test.mjs`.
- `references/zevan-audit-checklist.md`: protected contracts checklist, dynamic/implicit call hazards, per-module audit points, and engineering guardrails.
- `references/entropy-criteria.md`: entropy reduction criteria, Deletion Test, principle conflict resolution, and common anti-patterns.
- `references/perf-and-metrics.md`: backend hot paths, resident memory, connection pooling, SQLite queries, background polling, and metric accuracy checklist.
- `references/frontend-perf-and-ui.md`: frontend bundle size, icon pruning, WebView2 lifecycle, animation frames, i18n copy hygiene, and desktop UI craft checklist.
