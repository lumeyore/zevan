<div align="center">

# <img src="./apps/zevan-desktop/icons/128x128.png" alt="Zevan" width="32" height="32" align="absmiddle" />&nbsp; Zevan

**A local MCP gateway for multiple AI clients.**

Centralize MCP services for Claude Code, Cursor, Codex, and other clients with project-level isolation, on-demand tool loading, and idle process sleep.

<p>
  <img src="https://img.shields.io/badge/version-v0.2.3-4d6bfe" alt="version">
  <a href="./LICENSE"><img src="https://img.shields.io/badge/License-MIT-yellow.svg" alt="license"></a>
  <a href="#security-and-compatibility"><img src="https://img.shields.io/badge/Platform-Windows%20%7C%20macOS%20%7C%20Linux-4d6bfe" alt="platform"></a>
  <a href="#security-and-compatibility"><img src="https://img.shields.io/badge/MCP-2025--03--26%20%7C%202026--07--28-339933" alt="MCP"></a>
  <a href="https://linux.do/"><img src="https://img.shields.io/badge/LINUX-DO-FFB003.svg" alt="LINUX DO"></a>
</p>

**English** · [简体中文](./docs/README.zh-CN.md) · [繁體中文](./docs/README.zh-TW.md) · [日本語](./docs/README.ja.md) · [한국어](./docs/README.ko.md) · [Deutsch](./docs/README.de.md) · [Français](./docs/README.fr.md) · [Español](./docs/README.es.md)

<a href="#quick-start">Quick Start</a> · <a href="#core-capabilities">Core Capabilities</a> · <a href="#screenshots">Screenshots</a> · <a href="#supported-clients">Supported Clients</a> · <a href="#security-and-compatibility">Security and Compatibility</a>

<img src="./docs/images/en/overview-light.png" alt="Overview · Live routing and managed status" width="880" />

</div>

---

## What Zevan Solves

Running Claude Code, Cursor, Codex, and other AI clients side by side typically introduces three MCP management problems:

- **Fragmented configuration**: Each client uses its own config path, file format, and schema. Adding or updating an upstream server requires manually syncing changes across multiple files.
- **Cross-project service noise**: Most clients load a single user-level MCP list across every session, exposing project-specific databases, documentation, or internal tools to unrelated workspaces.
- **Tool bloat and idle processes**: As upstreams grow, full parameter schemas for dozens of tools are injected into context on every turn, while local `stdio` subprocesses and Docker containers stay resident and consume memory even when unused.

Zevan places a local MCP gateway between AI clients and upstream services, separating client onboarding, service configuration, and process lifecycles.

## Architecture

The Zevan core is written in Rust with a Tauri 2 desktop shell, serving a unified HTTP MCP endpoint on loopback `http://127.0.0.1:18765/gateway` by default. Each AI client keeps a single entry pointing to Zevan, while all upstream MCP services are maintained centrally in the desktop gateway and take effect immediately on save.

![Zevan Architecture](./docs/images/en/architecture.png)

## Quick Start

### 1. Install and Launch

Download the release package for your platform from [GitHub Releases](https://github.com/lumeyore/zevan/releases): Windows provides x64 / ARM64 NSIS installers and single-file portable executables, macOS provides Apple Silicon / Intel `.dmg` images, and Linux provides x64 / ARM64 `.deb`, `.rpm`, and single-file `.AppImage` packages. After launch, the gateway listens on `http://127.0.0.1:18765/gateway` by default.

### 2. Scan and Import Existing Configs

Open **Import Config** and click **Start Scan**. Zevan reads user-level and project-level configs across supported local clients in read-only mode without modifying any source files. Duplicate service definitions across clients are merged automatically with field-level diffs highlighted so you can review and select what to import. Clients with no external MCP configured or connected only to Zevan are grouped in the filter bar under **N other clients with nothing to import**, with a hover list showing the exact clients scanned.

### 3. Generate a Token and Connect Clients

Open **Client Access**, generate a dedicated entry token for the target client, and click **One-Click Connect**. Before writing, Zevan previews the full diff, merges the `zevan` entry in the client's native format, and backs up the original config to `~/.zevan/backups/client-configs/`. You can inspect diffs and roll back anytime in **Config Snapshots**.

For manual setup, copy a client-specific snippet from **Client Access → View config snippet**. Zevan adapts schema differences automatically per client; below is a standard JSON example:

```json
{
  "mcpServers": {
    "zevan": {
      "type": "http",
      "url": "http://127.0.0.1:18765/gateway",
      "headers": {
        "Authorization": "Bearer <your-entry-token>"
      }
    }
  }
}
```

### Build from Source and CLI Mode

Building from source requires Rust `1.98.1`, Node.js 22+, and pnpm 12. Build the frontend static assets before launching the desktop app or embedded `/ui/` web console:

```bash
pnpm --dir ui install
pnpm --dir ui run build
cargo run -p zevan-desktop
```

To run the gateway in headless CLI mode, execute `cargo run -p zevan-core --bin zevan`, and optionally set a custom data directory with `--data-dir <dir>` or the `ZEVAN_HOME` environment variable. See [CONTRIBUTING.md](./docs/CONTRIBUTING.md) for the full development environment setup and contributor guidelines.

## Core Capabilities

### Centralized Management and Project Isolation

All upstream services are maintained in `~/.zevan/global.json` instead of duplicating configs per project. Each service takes one scope: **Global**, **Selected projects**, or **Unbound**, and can be linked to multiple projects sharing a single configuration and runtime instance. Removing a service from a project or deleting a project always preserves the service itself; when its last linked project is removed, the service transitions automatically to **Unbound** standby rather than leaking into Global.

The gateway provides two entrypoints: default `/gateway` mounts services associated with the active workspace automatically, while `/gateway?project=<id>` enforces strict isolation by exposing only that project's linked services, excluding Global services, and rejecting unregistered project IDs.

### On-Demand Tool Loading

With multiple upstreams connected, a single session often carries dozens of tool definitions, and injecting them all consumes substantial context on every turn. **On-demand tool loading** is disabled by default on new installs so all native tools are exposed out of the box; you can turn it on under **Settings → Core Runtime** to fold tools per MCP service: services with `8` or fewer tools stay exposed as native tools directly, while services with more than `8` tools fold into a single same-name proxy tool whose description lists all visible tool names and brief purposes, loading a target tool's full parameter schema only when needed.

Clients with built-in tool search—Claude Code, Codex, Antigravity, Cursor, Qoder, pi, OpenCode, Kiro CLI, Kimi, and ZCode—always receive all native tools regardless of this toggle. Other clients (such as Windsurf, Trae, Gemini CLI, VS Code, CodeBuddy, WorkBuddy, Cline, Zed, or custom clients) follow the global switch; to override a single client or debugging session, append `?tools=on-demand` to force per-service folding or `?tools=all` to force full native exposure. For folded services, you can also pin frequently used tools so they stay directly visible to AI—either one-click from 30-day usage recommendations with a live context preview, or per tool row globally and per project.

### Local Process and Docker Hosting

For local `stdio` upstreams, Zevan spawns child processes on first call, supports Global, per-project, or per-session reuse policies, and reclaims the entire process tree when idle or after a session ends.

For local HTTP/SSE services, Zevan provides a **Managed** runtime covering local binaries, Python, Node.js, Docker images, existing containers, and Docker Compose stacks. Managed services wake automatically on first call and sleep when idle, releasing memory down to `0 MB`. The sidebar **Memory** panel reports live memory usage in `MB` for Zevan itself alongside active processes and containers, with per-service sleep and **Sleep All** controls.

### Day-to-Day Controls and Observability

- **Auto-probe on first call**: Newly added or imported services do not require manual connection tests up front. When a client request hits an unprobed upstream for the first time, Zevan probes it automatically and caches its tool catalog locally.
- **Prefix Cache Protection**: Putting services to sleep or waking them does not alter the tool list exposed to clients. With **Prefix Cache Protection** enabled, mid-conversation configuration changes wait until a new session, or can be pushed immediately with **Sync**.
- **Per-tool customization and playground**: On the **MCP Services** and **Projects** pages, toggle individual tools, disable unused tools in one click, and override tool aliases or descriptions globally or per client without editing upstream definitions. An inline tool playground lets you run JSON arguments against any tool and inspect responses without writing to call logs.
- **Live routing, redacted logs, and multilingual UI**: **Overview** and project detail pages render live routing topology showing client traffic paths and service states. **Call Logs** supports filtering by project, client, service, and status, inspecting automatically redacted request/response payloads, and replaying calls in place. The desktop app, system tray, and native dialogs support 8 languages plus **Follow System**, switchable instantly in **Settings** or the `Ctrl+K` / `⌘K` command palette.

## Screenshots

### MCP Services

<p align="center">
  <img src="./docs/images/en/services-tools.png" alt="Single-track grouping (Global / Selected projects / Unbound), multi-project tags, per-tool token estimates, and 7-day call counts" width="860" /><br />
  <sub>Single-track grouping (Global / Selected projects / Unbound), multi-project tags, per-tool token estimates, and 7-day call counts</sub>
</p>

### Projects

<p align="center">
  <img src="./docs/images/en/projects-detail.png" alt="Workspace-scoped service isolation, cross-project shared services, and isolated access" width="860" /><br />
  <sub>Workspace-scoped service isolation, cross-project shared services, and isolated access</sub>
</p>

### Client Access

<p align="center">
  <img src="./docs/images/en/clients-access.png" alt="Per-client entry tokens, route colors, live online status, and One-Click Connect" width="860" /><br />
  <sub>Per-client entry tokens, route colors, live online status, and One-Click Connect</sub>
</p>

### Call Logs

<p align="center">
  <img src="./docs/images/en/logs-list.png" alt="Multi-filter call log tracking built-in on-demand loading calls and upstream latency" width="860" /><br />
  <sub>Multi-filter call log tracking built-in on-demand loading calls and upstream latency</sub>
</p>

### Core Settings

<p align="center">
  <img src="./docs/images/en/settings-runtime.png" alt="On-demand tool loading toggle, Prefix Cache Protection, and automatic payload redaction" width="860" /><br />
  <sub>On-demand tool loading toggle, Prefix Cache Protection, and automatic payload redaction</sub>
</p>

## Supported Clients

Zevan includes built-in configuration adapters for 19 AI clients, with 16 supporting both one-click merge writes and read-only user-level and project-level config scan and import:

| Client | One-Click Connect | Config Scan & Import |
| --- | --- | --- |
| Claude Code | ✓ | ✓ |
| Codex | ✓ | ✓ |
| Cursor | ✓ | ✓ |
| Antigravity | ✓ | ✓ |
| VS Code | ✓ | ✓ |
| Windsurf | ✓ | ✓ |
| Trae / Trae CN | ✓ | ✓ |
| Gemini CLI | ✓ | ✓ |
| OpenCode | ✓ | ✓ |
| ZCode | ✓ | ✓ |
| Qoder | ✓ | ✓ |
| WorkBuddy | ✓ | ✓ |
| CodeBuddy | ✓ | ✓ |
| Kiro CLI | ✓ | ✓ |
| Kimi Code | ✓ | ✓ |
| Pi | ✓ | ✓ |
| DeepSeek Harness | Snippet only | Project only |
| Cline | Snippet only | — |
| Zed | Snippet only | — |

Config file paths, formats, and schema conventions are handled automatically per client. The **Client Access** page also provides a ready-to-copy global rule snippet for `AGENTS.md` or `CLAUDE.md` to reliably guide directory-aware clients into calling `zevan__use_project` and `zevan__call_tool`.

## Security and Compatibility

### Security Boundaries

| Risk | Mitigation |
| --- | --- |
| **Token privilege escalation** | Entry tokens can access `/gateway` only. Admin endpoints under `/api/v1/*` require a separate admin token sent strictly via request headers, never in URL parameters or logs. |
| **Non-local and cross-origin requests** | The gateway binds strictly to loopback `127.0.0.1`, and every request undergoes `Host` and `Origin` validation. |
| **Cross-project and cross-client access** | `/gateway` mounts project tools by workspace directory, while `/gateway?project=<id>` hard-isolates a single project and rejects unregistered IDs. Each upstream supports **All Clients** or **Selected Clients** visibility allowlists. |
| **Credential leaks and display leakage** | Call payloads, runtime logs, and default exported config bundles redact credentials automatically. Display-only fields such as notes and route colors never enter MCP protocol responses. |

Local configuration, the SQLite database `zevan.db`, config snapshots, and logs are stored in `~/.zevan/` by default and can be relocated with the `ZEVAN_HOME` environment variable. Before uninstalling, roll back client configs in **Config Snapshots**, then remove the data directory for a clean cleanup.

### Platforms and Protocol

| Platform | Architectures | Release Formats | Notes |
| --- | --- | --- | --- |
| Windows | x64 / ARM64 | NSIS installer (`-setup.exe`), single-file portable (`-portable.exe`) | Desktop app requires the system WebView2 Runtime |
| macOS | Apple Silicon / Intel | `.dmg` | Native WebKit with signature-verified in-app updates |
| Linux | x64 / ARM64 | `.deb`, `.rpm`, single-file `.AppImage` | Desktop app requires system WebKitGTK and tray runtime libraries |

The gateway exposes a pure HTTP MCP entrypoint compatible with MCP `2025-03-26` and `2026-07-28`; upstreams support `stdio`, Streamable HTTP, and legacy HTTP+SSE. The `/gateway` query parameters, built-in meta-tool semantics, `config.json` / `global.json` fields, and `zevan` CLI flags are stable interfaces whose schema changes are handled via automatic migrations and documented in [CHANGELOG.md](./CHANGELOG.md). Endpoints under `/api/v1/*` are internal to the embedded web console and may change across versions.

Zevan is designed as a single-user local MCP gateway. It does not currently support LAN or public remote deployment, multi-tenant user accounts, non-MCP protocol proxying, or an MCP server marketplace.

## Contributing

Submit bug reports and feature requests via [GitHub Issues](https://github.com/lumeyore/zevan/issues), removing tokens and local paths before attaching logs or configs. Report security vulnerabilities privately following [SECURITY.md](./SECURITY.md). See [CONTRIBUTING.md](./docs/CONTRIBUTING.md) to contribute code or documentation, and [CHANGELOG.md](./CHANGELOG.md) for release history.

Released under the [MIT License](./LICENSE). Third-party license notices are listed in [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md).
