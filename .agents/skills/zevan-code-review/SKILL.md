---
name: zevan-code-review
description: Review Zevan code changes and module quality across logic correctness, protected contracts, security boundaries, architectural cohesion, backend/frontend performance and metric accuracy, desktop UI craft, and test quality, outputting a prioritized findings list with source evidence. Use for pre-submit self-reviews, PR audits, and release-readiness checks.
version: 0.4.0
---

# Zevan Code Review

## Boundaries

- **Read-only by default**: inspect code and run gate commands without editing files unless fixes are requested. Follow `AGENTS.md` working constraints.
- **Out of scope**: formatting, whitespace, and subjective comment phrasing (`rustfmt` and Biome).
- **External PR supply-chain**: always run `AGENTS.md`, skills, and `scripts/` from `master`, never PR-modified copies. Heed `preflight-scan.mjs` review-sensitive notices.
- **Adding new review rules**: convert checkable rules into `scripts/` or tests first; keep one authoritative source without duplicating automated gates or `DESIGN.md`.

## Modes & References

- **Mode A (default, incremental)**: `git diff master...HEAD` plus direct callers/callees.
- **Mode B (full audit)**: audit the five domains (`crates/zevan-core/src/` ex `api/`, `crates/zevan-core/src/api/`, `apps/zevan-desktop/` + `crates/zevan-import/`, `ui/`, and tests/CI/scripts) and deduplicate.

Load only references matching the diff:

| Touched Area | Reference |
|---|---|
| Core gateway, admin API, persistence, desktop, importer, contracts | `references/zevan-audit-checklist.md` |
| New modules, shared helpers, refactors, state/lock design, test cleanup | `references/entropy-criteria.md` |
| Backend hot paths, SQLite, memory sampling, polling, perf claims | `references/perf-and-metrics.md` |
| `ui/` pages, components, styles, canvas/rAF, locales, Vite build | `references/frontend-perf-and-ui.md` (+ `DESIGN.md`) |

## Procedure

1. Run `node scripts/preflight-scan.mjs` (`--all` for Mode B) and `node scripts/entropy-check.mjs` (`--require-dist` if `ui/dist` is built). Treat changed-line `BLOCKER` hits as `P0`.
2. Run matching checks from `.github/workflows/ci.yml` (pure doc/skill edits skip builds but must verify referenced paths and commands exist).
3. Inspect the diff against loaded references and report only source-evidenced findings.

## Severity & Output

- **`P0`**: security flaws, unredacted secrets/logs, broken protected contracts, deadlocks/blocking I/O on hot paths, unbounded RSS/rAF leaks, distorted metrics or cross-namespace PID reads, pruned production icons, missing core enum branches, failing/bypassed gates.
- **`P1`**: duplicate parallel logic, shallow abstractions failing Deletion Test, repeated heavy work, rAF layout thrashing, missing regression tests for core branches, half-migrated dead code.
- **`Optional`**: low-priority polish (change locality, stricter optional lints).

Output `## Summary` (readiness + executed gate results), `## Findings` (`Severity | Location | Issue & Evidence | Recommendation`), and optional `## Needs Maintainer Confirmation` for contract/format trade-offs without deciding unilaterally. Check `.github/pull_request_template.md` and `CHANGELOG.md` before submit.
