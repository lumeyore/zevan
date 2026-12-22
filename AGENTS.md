# AGENTS.md

`docs/CONTRIBUTING.md` is the contributor reference and takes precedence on conflict. Before building or modifying any UI, layout, styles, motion, or user-facing copy under `ui/`, read `DESIGN.md`. Before finishing, run the relevant checks in `.github/workflows/ci.yml`, `node scripts/preflight-scan.mjs`, and `node scripts/entropy-check.mjs` (pass `--require-dist` after building `ui/`), keeping zero warnings and zero failures. Use `.agents/skills/zevan-code-review/` for pre-submit self-review or PR audits.

## Protected Contracts (Require Confirmation)

Never change these semantics or relax existing tests to pass without explaining impact and getting user confirmation (and opening an issue before a PR):

- **MCP routing & meta-tools**: `/gateway` auto-routes with `zevan__use_project`, `zevan__call_tool`, and per-server proxy tools (for services exceeding the on-demand threshold); `/gateway?project=<id>` hard-isolates one project without meta-tools. Preserve deterministic proxy descriptions, lossless schema output, and pre-call argument validation.
- **Network & auth**: bind only `127.0.0.1`, preserve `host_and_origin_guard`, and isolate entry tokens (`/gateway`) from header-only admin tokens (`/api/v1/*`).
- **Redaction & display isolation**: redact call payloads and default backups; keep display-only fields (`note`, `color`, UI labels) out of all MCP responses.
- **Persistence & external compat**: keep single-track `global.json` + `projectScope` service persistence, append-only schema migrations, no downgrades (read-only on newer versions), default genuinely optional fields, and preserve multi-version MCP, legacy HTTP+SSE, client config parsers, and Windows `.cmd` launching.

## Judgment & Working Constraints

- **No gaming gates**: split oversized files along cohesive responsibilities rather than creating shallow pass-through wrappers or stuffing unrelated helpers into existing files; never delete, skip, or weaken assertions, and never inflate `scripts/entropy-baseline.json` except bounded `jsChunkKB` growth up to the larger of `JS_CHUNK_EVOLUTION_MIN_KB` or 5% matching measured output.
- **Git belongs to the user**: never run `git commit`, `merge`, `push`, tagging, or PR creation unless explicitly instructed; leave edits in the working tree and report changed files and actual command outputs.
- **Isolate local state**: point debugging and tests to an external temp dir via `--data-dir` or `ZEVAN_HOME`—never touch `~/.zevan` or stop/kill/restart a running `zevan-desktop`. On Windows, if `target/` is locked, use `--target-dir <temp-dir>` and remove it afterward.
- **Embedded UI build**: backend-only changes skip UI rebuilds, but run `pnpm --dir ui run build` before launching the embedded UI, desktop app, or packaging (otherwise `/ui/` returns 404).
- **Stay focused**: edit only task-relevant files; avoid drive-by refactors and leave no scratch files or incidental brand-icon diffs in the repo.
