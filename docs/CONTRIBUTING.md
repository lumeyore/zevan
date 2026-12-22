# Contributing to Zevan

English | [简体中文](./CONTRIBUTING.zh-CN.md)

Thank you for your interest in Zevan.

## Scope of Contributions

| Type | Workflow |
| --- | --- |
| Bug fixes, documentation improvements, additional tests | Open a PR directly |
| New features, behavior adjustments | Open a PR directly; for larger changes, open an issue first to align on design |
| Large-scale refactoring, cross-module structural changes | Open an issue to discuss first; direct PRs are not accepted without prior alignment |

Zevan is a local MCP gateway designed for a single user on a local machine. The following directions are out of scope:

- LAN or public internet exposure, or remote deployment
- Multi-user, multi-tenant, or account systems
- Non-MCP protocol translation or generic API proxying

## Questions and Feedback

Submit reports and suggestions through the repository's issue templates. Search existing issues before opening a new one, and upvote existing requests with 👍 instead of filing duplicates.

- Bug reports: fill in the template with version, OS, run mode, AI client and endpoint mode, minimal reproduction steps, and relevant logs. Logs default to `~/.zevan/logs/`.
- Feature requests: focus on the underlying problem and concrete use case.

> [!CAUTION]
> Before pasting configs or logs, remove tokens, `Authorization` headers, secrets, and personal information from local file paths.

## Reporting Security Vulnerabilities

Do not disclose security vulnerabilities through public issues or pull requests. Follow the private reporting process in [`SECURITY.md`](../SECURITY.md).

## Development Environment

| Tool | Version | Notes |
| --- | --- | --- |
| Rust | `1.98.1` | Rust Edition 2024, pinned by [`rust-toolchain.toml`](../rust-toolchain.toml) with `rustfmt` and `clippy` included |
| Node.js | 22+ | Required for frontend builds, `stdio` end-to-end tests in `cargo test`, and scripts under `scripts/` |
| pnpm | 12 | Matches CI |
| cargo-deny | Optional | Used to run `cargo deny check` when adding or upgrading Rust dependencies; policy is in [`deny.toml`](../deny.toml) |

Building the desktop shell requires platform system dependencies. Windows requires the WebView2 Runtime and Visual Studio C++ build tools. macOS requires Xcode Command Line Tools. Ubuntu and Debian require `build-essential`, `pkg-config`, `libssl-dev`, `libgtk-3-dev`, `libwebkit2gtk-4.1-dev`, `libayatana-appindicator3-dev`, `librsvg2-dev`, and `libxdo-dev`. Windows, macOS, and Linux are all verified in [CI](../.github/workflows/ci.yml).

Initial setup:

```bash
pnpm --dir ui install
pnpm --dir ui run hooks:install
```

The second command installs the Git hooks configured in [`lefthook.yml`](../lefthook.yml):

- `pre-commit`: runs frontend Biome checks, Rust formatting checks, Git whitespace checks, staged preflight scanning, and reminds you to refresh TypeScript bindings when Rust API models change.
- `commit-msg`: runs `scripts/check-commit-msg.mjs` to validate commit message formatting.
- `pre-push`: runs Clippy, frontend typechecking, entropy baseline checks, and blocks uncommitted frontend TypeScript binding drift.

Common commands:

| Task | Command |
| --- | --- |
| Run CLI gateway | `cargo run -p zevan-core --bin zevan-gateway` |
| Run `zevan` CLI client | `cargo run -p zevan-cli -- --help` |
| Run desktop app | `cargo run -p zevan-desktop` |
| Start frontend dev server | `pnpm --dir ui run dev` |
| Build frontend assets | `pnpm --dir ui run build` |
| Refresh frontend TypeScript bindings | `cargo test -p zevan-core --lib export_ts_bindings` |

- The frontend dev server listens on port `5173`, proxies `/api`, `/health`, and `/gateway` to `127.0.0.1:18765`, and serves the UI under `/ui/`.
- Backend-only changes do not require rebuilding the frontend; the tracked `ui/dist/.gitkeep` placeholder keeps Rust compilation working. Before starting the embedded admin UI or desktop app, you must run `pnpm --dir ui run build`, otherwise `/ui/` returns 404.
- When debugging, point the data directory to an isolated temporary path outside the repository so you never touch `~/.zevan`. Set `ZEVAN_HOME` or pass `-- --data-dir <dir>` to the CLI gateway. On Windows, if a running desktop instance locks `target/`, pass `--target-dir <temp-dir>` for builds and tests.

## Repository Structure

| Path | Responsibility |
| --- | --- |
| `crates/zevan-core/src/` | Core gateway: `mcp_server.rs`, `mcp_routing/`, and `mcp_proxy/` handle MCP entrypoints and routing; `api/` handles admin endpoints, marketplace reads (`api/market.rs`), and DTO exports; `skills/` manages the central skill library, local scan, symlink adoption, and version history; `remote_backup/` handles encrypted WebDAV, S3, and GitHub private-repo backups with auto/scheduled sync; `config/` and `config_io.rs` handle configs and schema migrations; `upstream.rs`, `upstream_transport.rs`, and `sse_client.rs` manage upstream connections and transports; `managed/` and `docker/` handle managed local processes and containers; `state/` owns shared state and probe scheduling; `store.rs` and `store/` handle SQLite persistence; `i18n.rs` defines UI language contracts and OS locale detection; `client_setup.rs`, `backup.rs`, `redact.rs`, `tool_overrides.rs`, and `naming.rs` handle client onboarding, redacted backups, and tool naming; `bin/zevan.rs` builds the `zevan-gateway` binary |
| `crates/zevan-core/tests/` | Single-binary integration test suite under `integration/`, split by domain including routing, auth, managed lifecycle, storage, and prefix cache protection, reusing fixtures in `harness/` |
| `crates/zevan-cli/` | Thin HTTP CLI client (`zevan` binary) managing the local gateway without depending on `zevan-core`, `zevan-import`, `rmcp`, `rusqlite`, or `tauri` |
| `crates/zevan-import/src/` | Read-only scanner and normalizer for external AI client MCP configs, covering TOML/JSON parsing and display redaction, with an optional `ts-export` feature for frontend bindings |
| `apps/zevan-desktop/` | Tauri 2 desktop shell handling window lifecycle, system tray, single-instance wake, autostart, port conflict diagnostics, system fonts, native directory/file pickers, CLI PATH integration (`src/cli_path.rs`), in-app updates, and static 8-language shell strings in `src/locale.rs`; includes `tauri.conf.json`, platform bundle configs `tauri.*.conf.json`, `nsis/hooks.nsh` (Windows PATH registration and shell icon cache refresh hooks), `capabilities/`, and `icons/` |
| `ui/` | Management console built with React 19, TypeScript, Tailwind CSS 4, Vite 6, and Biome 2, containing pages in `src/pages/`, components in `src/components/`, API client and shared helpers in `src/lib/`, auto-generated bindings in `src/lib/generated/`, 8-language dictionaries in `src/locales/`, test utilities in `src/test-utils/`, and icon generation in `scripts/gen-icons.mjs` |
| `scripts/` | Zero-dependency Node.js gate and release scripts: `preflight-scan.mjs`, `entropy-check.mjs` with `entropy-baseline.json`, `check-commit-msg.mjs`, `assemble-release.mjs`, `perf-smoke.mjs`, and their `*.test.mjs` unit tests |
| `.github/` | CI and release workflows in `workflows/`, issue templates, and PR template |
| `docs/` | Contributing guides (`CONTRIBUTING.md`, `CONTRIBUTING.zh-CN.md`), 7 localized READMEs (`README.<lang>.md`), and documentation assets in `docs/images/` |

### Generated Files and Commit Boundaries

- `ui/src/lib/generated/`: exported by `ts-rs` via `export_ts_bindings` during `cargo test` and committed to the repository; never edit by hand. After changing Rust API DTOs, run `cargo test -p zevan-core --lib export_ts_bindings` or `cargo test --workspace --locked` and commit the updated files. CI checks for binding drift.
- `ui/dist/`, `apps/zevan-desktop/gen/schemas/`, and `apps/zevan-desktop/permissions/autogenerated/`: build-time outputs ignored via `.gitignore`; do not force-commit them. Keep `ui/dist/.gitkeep`, otherwise backend-only compilation fails and `preflight-scan.mjs` blocks the change.
- Brand icon assets: 9 files under `apps/zevan-desktop/icons/` (`32x32.png`, `128x128.png`, `128x128@2x.png`, `icon.icns`, `icon.png`, `icon.ico`, `tray.png`, `tray-win-light.png`, `tray-win-dark.png`) plus `ui/public/favicon.svg` (10 total) are regenerated by `ui/scripts/gen-icons.mjs` on every `pnpm --dir ui run build`. Do not commit unrelated icon diffs unless you intentionally changed brand icons.

### Internationalization Conventions

- Zevan supports 8 concrete UI locales (`en`, `zh-CN`, `zh-TW`, `ja`, `ko`, `de`, `fr`, `es`) plus the `system` follow-OS preference. The canonical enums `UiLanguage` and `ResolvedLanguage` live in `crates/zevan-core/src/i18n.rs` and are exported to `ui/src/lib/generated/`.
- Frontend dictionaries live under `ui/src/locales/<locale>/` and are split by domain (`common.ts`, `overview.ts`, `upstreams.ts`, `upstreams-form.ts`, `projects.ts`, `tokens.ts`, `import.ts`, `calls.ts`, `settings.ts`, `icons.ts`, `skills.ts`, and `skills-workspace.ts`, combined in `index.ts`), alongside supplemental `ui/src/locales/v3/` modules (`market-categories.ts`, `mcp-redesign.ts`, `overview-stats.ts`, `settings-backup-sync.ts`, `settings-cli-backup.ts`) and Chinese `mcp-v3.ts` / `settings-v3.ts` bundles under `zh-CN/` and `zh-TW/`. Each locale bundle is loaded lazily on demand via `ui/src/locales/loader.ts`.
- `ui/src/locales/en/` defines the authoritative key schema in `ui/src/locales/types.ts`. When adding or editing UI copy, update `en` and all 7 sibling locales together, keep `{name}` interpolation placeholders identical across all 8 locales, and follow the core domain glossary.
- Never hardcode user-facing CJK copy or fixed `zh-CN` / `en-US` locale tags in `ui/src/` production files outside `ui/src/locales/` and explicit allowlisted infrastructure modules. Native desktop shell strings (tray menus, window titles, and file pickers) live in `apps/zevan-desktop/src/locale.rs` across all 8 locales.
- Vitest gates in `ui/src/locales/locales.test.ts` and `ui/src/locales/no-hardcoded-cjk.test.ts` verify 100% key parity, placeholder parity, core glossary consistency, zero empty entries, and zero hardcoded CJK UI strings.

## Testing and Checks

Before opening a PR, run the checks matching your change scope locally and ensure zero warnings and zero failures. CI runs the same commands in [`.github/workflows/ci.yml`](../.github/workflows/ci.yml).

```bash
# When ui/ changes
pnpm --dir ui run lint
pnpm --dir ui run typecheck
pnpm --dir ui run test
pnpm --dir ui run build

# When crates/, apps/, or Cargo.toml change
cargo fmt --all -- --check
cargo clippy --workspace --all-targets --locked -- -D warnings
cargo test --workspace --locked
git diff --exit-code ui/src/lib/generated/

# When adding or upgrading Rust dependencies
cargo deny check

# Repository scripts and workspace gates
node --test scripts/*.test.mjs
node scripts/preflight-scan.mjs --all
node scripts/entropy-check.mjs --require-dist
```

- For day-to-day local checks, `node scripts/preflight-scan.mjs` scans only changes relative to `master`, and `node scripts/entropy-check.mjs` skips the `ui/dist` bundle size check when the frontend has not been built.
- After changing backend DTOs, check `git status --porcelain ui/src/lib/generated/` in addition to `git diff --exit-code ui/src/lib/generated/` so newly generated files are not left untracked.
- Features and bug fixes must include tests; never delete, skip, or relax existing business or security assertions to pass tests. Place module-level logic tests in unit tests and cross-layer gateway, upstream, and storage flows in `crates/zevan-core/tests/integration/`, reusing `harness/` fixtures and table-driven cases. Frontend tests use Vitest with `ui/src/test-utils/`, and Rust snapshots live under `crates/zevan-core/src/snapshots/` via `insta`. Use temporary directories for paths and clearly synthetic tokens such as `demo`, `test-secret-*`, or `zv_*_test`.

## Architecture and Security Boundaries

### Module Responsibilities and Dependency Direction

Crate dependencies strictly flow one way: `zevan-desktop → zevan-core → zevan-import`. Reverse dependencies are prohibited. Beyond crate boundaries, `scripts/entropy-check.mjs`, `scripts/preflight-scan.mjs`, `clippy`, and Biome enforce the following module boundaries:

- `crates/zevan-cli`: stays a thin HTTP client; forbids dependencies on `zevan-core`, `zevan-import`, `rmcp`, `rusqlite`, and `tauri`.
- `crates/zevan-import`: stays strictly read-only, forbids `tokio` and `reqwest`, and blocks disk writes, subprocesses, and network calls via `crates/zevan-import/clippy.toml`.
- `crates/zevan-core/src/store.rs` and `src/store/`: may only reference `crate::error` and `crate::store`, never higher-level business modules.
- `crates/zevan-core/src/state/`: sibling subsystems stay isolated from one another and are coordinated through `state/mod.rs`.
- `apps/zevan-desktop`: handles only desktop shell and OS integration, without gateway protocol logic.
- `ui/src/`: accesses the gateway exclusively through HTTP and SSE helpers in `ui/src/lib/api.ts`. Biome forbids calling global `fetch` or `EventSource` directly, and pages or child components must not import `@/App`.

### Protected Contracts

Open an issue to discuss any change to the semantics below, and document the impact and compatibility plan in the PR description.

- `/gateway` defaults to automatic project routing, `/gateway?project=<id>` explicitly isolates a single project, and the built-in meta-tools `zevan__use_project` and `zevan__call_tool` remain compatible.
- The gateway listens exclusively on `127.0.0.1` and preserves `Host` and `Origin` validation in `host_and_origin_guard`. Entry tokens only access `/gateway`; admin tokens only access `/api/v1/*` via request headers and must never appear in URL query parameters, logs, or error responses.
- Call payloads and default backup exports must be redacted. Display-only fields such as `note` and `color` must never enter any MCP protocol response.
- Changes to `~/.zevan` configuration files and `zevan.db` tables must append a migration and increment the version; never modify released `MIGRATION_V*` statements or existing migration functions in place. Do not add downgrade branches; older binaries must open newer data read-only and refuse writes. Keep genuinely optional fields defaulted. External peer compatibility remains preserved, including multiple MCP protocol versions, legacy HTTP+SSE upstreams, client config parsers, and Windows `.cmd` launching.
- Source code, tests, and documentation must never contain personal usernames, local absolute user paths, private IP addresses, internal domains, or real credentials. Use temporary directories and synthetic placeholders such as `demo` and `test-secret-*`.

## Coding Standards

- Format Rust code according to [`rustfmt.toml`](../rustfmt.toml) and comply with workspace lints: `unsafe` code is forbidden, and `unwrap_used`, `expect_used`, `panic`, `dbg_macro`, `todo`, and `unimplemented` are denied as warnings.
- Lint and format frontend code with Biome; do not introduce ESLint or Prettier. All text files use LF line endings as enforced by `.gitattributes`.
- Write concise, accurate English comments across source code, tests, scripts, and project configuration files. Do not keep commented-out code.
- File size and technical-debt ratchets are enforced by `scripts/entropy-check.mjs` and [`scripts/entropy-baseline.json`](../scripts/entropy-baseline.json): new production files must stay within 800 lines, and new test files within 600 lines. When large changes touch existing oversized files, split along cohesive sub-responsibilities rather than adding shallow pass-through wrappers. If a change lowers a tracked metric, tighten the baseline in the same change as suggested by the script.
- Never commit scratch drafts, temporary scripts, debug screenshots, logs, or build outputs.

## Commit Message Convention

Commit messages follow [Conventional Commits](https://www.conventionalcommits.org/), enforced by the `commit-msg` hook via `scripts/check-commit-msg.mjs`. Pull request titles follow the same rule:

```text
<type>: <subject>
```

- `type` must be lowercase and one of `feat`, `fix`, `refactor`, `docs`, `test`, `chore`, `perf`, `build`, or `ci`.
- Omit scope by default, and keep a single space after the colon.
- `subject` briefly describes the change in any language, may contain code identifiers, must be 4 to 100 characters long, and must not end with a period or exclamation mark.
- Mark breaking changes with `!` before the colon and add `BREAKING CHANGE: <impact and migration or rebuild instructions>` in the body.
- Git-generated `Merge`, `Revert`, `fixup!`, `squash!`, and `amend!` commits are automatically allowed.

```text
feat: support combined project and status pagination for call logs
fix: restore ui/dist/.gitkeep after frontend build to keep worktree clean
```

## Pull Request Process

1. Fork the repository and create a branch from `master`. Keep each PR focused on a single concern.
2. Run the relevant checks listed under "Testing and Checks", including preflight and entropy checks. If you changed Rust API DTOs, ensure `ui/src/lib/generated/` is up to date.
3. Verify no unrelated brand icon diffs, temporary files, or build artifacts are included.
4. Format the PR title according to "Commit Message Convention"; CI validates it automatically.
5. Complete the [PR template](../.github/pull_request_template.md). Reference related issues with `Closes #<number>`, and document impact and migration or rebuild steps for any protected contract or persistence format change.
6. Fix any CI failures and push review revisions to the same branch.

## Using AI Assistance

- AI tools are welcome, provided you read, understand, and locally verify every change before submitting. Never submit code you cannot explain.
- Review responses should reflect your own understanding.
- When an AI coding agent operates autonomously in this repository, it must follow [`AGENTS.md`](../AGENTS.md).

## License

Zevan is licensed under the [MIT License](../LICENSE). By submitting a contribution, you agree to license it under the same terms. Any new dependency must have an MIT-compatible license that passes `cargo deny check` per [`deny.toml`](../deny.toml), and must be listed with its license in the PR description.
