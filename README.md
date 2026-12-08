<div align="center">

# <img src="./apps/zevan-desktop/icons/128x128.png" alt="Zevan" width="32" height="32" align="absmiddle" />&nbsp; Zevan

**A desktop MCP gateway for multiple AI agents.**

Centralize MCP servers across Claude Code, Cursor, Codex, and other clients. Configure once and share everywhere.

<p>
  <img src="https://img.shields.io/badge/version-v0.2.1-4d6bfe" alt="version">
  <a href="./LICENSE"><img src="https://img.shields.io/badge/License-MIT-yellow.svg" alt="license"></a>
  <a href="#compatibility"><img src="https://img.shields.io/badge/Platform-Windows%20%7C%20macOS%20%7C%20Linux-4d6bfe" alt="platform"></a>
  <a href="#compatibility"><img src="https://img.shields.io/badge/MCP-2025--03--26%20%7C%202026--07--28-339933" alt="MCP"></a>
  <a href="https://linux.do/"><img src="https://img.shields.io/badge/LINUX-DO-FFB003.svg" alt="LINUX DO"></a>
</p>

**English** · [简体中文](./docs/README.zh-CN.md) · [繁體中文](./docs/README.zh-TW.md) · [日本語](./docs/README.ja.md) · [한국어](./docs/README.ko.md) · [Deutsch](./docs/README.de.md) · [Français](./docs/README.fr.md) · [Español](./docs/README.es.md)

<a href="#screenshots">Screenshots</a> · <a href="#installation">Installation</a> · <a href="#supported-clients">Supported Clients</a> · <a href="#security">Security</a> · <a href="#compatibility">Compatibility</a>

<img src="./docs/images/en/overview-light.png" alt="Overview · Live routing and managed status" />

</div>

---

## What Zevan Solves

Each AI agent stores its own MCP configuration, so adding or updating a server means editing the same entry across every client. Most agents also load the same MCP config in every session, exposing project-specific servers to unrelated workspaces and bloating the context window.

Zevan provides a single local MCP gateway endpoint. Connect each agent once, maintain upstream servers in one console, and share them across every client. The gateway isolates upstreams by project, detects the active workspace automatically, and routes only the tools that project needs.

![Zevan Architecture](./docs/images/en/architecture.png)

## Why Zevan

- **Maintain a single upstream configuration.** Add, edit, enable, or disable upstream servers from the desktop console while each client keeps one entry pointing to the local gateway. Changes take effect immediately on save.
- **Load project tools on demand.** The default endpoint exposes only **Global** tools and the registered project index at startup, then mounts project-specific tools when entering a workspace so unrelated tools stay out of model context.
- **Spawn processes on demand and reclaim them automatically.** Local `stdio` upstreams start child processes on first call, reuse them by Global, per-project, or per-session scope, and clean up the process tree when idle or after a session ends.
- **Run Managed local services that wake on use and sleep when idle.** Local binaries, Python, Node.js, and Docker (managed images, existing containers, or Compose stacks) serving HTTP/SSE endpoints can be run as **Managed** services. Zevan starts them on first call and puts them into **Sleeping** state when idle; the sidebar **Memory** panel aggregates memory usage across Zevan and active services with single-service and sleep-all controls.
- **One-click onboarding for popular agents with rollback snapshots.** Zevan merges a `zevan` entry using each client's native schema and backs up the original config first, so you can diff and roll back anytime in **Config Snapshots**. → [Supported Clients](#supported-clients)
- **Per-client tokens and visibility controls.** Issue separate entry tokens for each client to distinguish traffic in live topology and logs, and restrict upstreams to **All Clients** or **Selected Clients**. → [Security](#security)
- **Live tool routing topology.** The Overview and Projects pages use animated links to show which clients connect to which Global or project upstreams and which tool is currently running, surfacing **Running**, **Sleeping**, **Ready**, **Unconnected**, **Offline**, and **Disabled** states at a glance.
- **Native Rust core with low resident overhead.** The gateway core is written in Rust and packaged with a Tauri 2 desktop shell, keeping background memory usage minimal.
- **Keep prompt prefix caches intact.** Putting services to sleep or waking them does not change the tool list seen by clients. With **Prefix Cache Protection** enabled, mid-conversation configuration changes wait for a new session before taking effect, reducing unnecessary cache invalidation.

## Screenshots

<table>
  <tr>
    <td width="50%" align="center">
      <img src="./docs/images/en/overview-light.png" alt="Overview · Live routing and managed status" /><br />
      <sub>Overview · Live routing and managed status</sub>
    </td>
    <td width="50%" align="center">
      <img src="./docs/images/en/overview-dark.png" alt="Overview · Dark theme" /><br />
      <sub>Overview · Dark theme</sub>
    </td>
  </tr>
</table>

<details>
<summary>Show more screenshots</summary>

#### Overview Popovers

<table>
  <tr>
    <td width="50%" align="center">
      <img src="./docs/images/en/overview-context.png" alt="Context token breakdown: Global resident vs. on-demand project tools" /><br />
      <sub>Context token breakdown: Global resident vs. on-demand project tools</sub>
    </td>
    <td width="50%" align="center">
      <img src="./docs/images/en/overview-resource.png" alt="Sidebar Memory breakdown and one-click sleep" /><br />
      <sub>Sidebar Memory breakdown and one-click sleep</sub>
    </td>
  </tr>
</table>

#### MCP Services

<table>
  <tr>
    <td width="50%" align="center">
      <img src="./docs/images/en/services-tools.png" alt="Per-tool token estimates, 7-day call counts, and disabling unused tools" /><br />
      <sub>Per-tool token estimates, 7-day call counts, and disabling unused tools</sub>
    </td>
    <td width="50%" align="center">
      <img src="./docs/images/en/services-managed.png" alt="Docker Compose Managed runtime and on-demand sleep policy" /><br />
      <sub>Docker Compose Managed runtime and on-demand sleep policy</sub>
    </td>
  </tr>
  <tr>
    <td colspan="2" align="center">
      <img src="./docs/images/en/services-add-managed.png" alt="Add service with local process or container Managed configuration" width="50%" /><br />
      <sub>Add service with local process or container Managed configuration</sub>
    </td>
  </tr>
</table>

#### Projects

<table>
  <tr>
    <td width="50%" align="center">
      <img src="./docs/images/en/projects-list.png" alt="Project cards and active session states" /><br />
      <sub>Project cards and active session states</sub>
    </td>
    <td width="50%" align="center">
      <img src="./docs/images/en/projects-detail.png" alt="Project-specific services and isolated endpoint setup" /><br />
      <sub>Project-specific services and isolated endpoint setup</sub>
    </td>
  </tr>
  <tr>
    <td colspan="2" align="center">
      <img src="./docs/images/en/projects-routing.png" alt="Live project routing and cross-project isolation" width="50%" /><br />
      <sub>Live project routing and cross-project isolation</sub>
    </td>
  </tr>
</table>

#### Client Access & Config Snapshots

<table>
  <tr>
    <td width="50%" align="center">
      <img src="./docs/images/en/clients-access.png" alt="Per-client tokens, route colors, and visibility scope" /><br />
      <sub>Per-client tokens, route colors, and visibility scope</sub>
    </td>
    <td width="50%" align="center">
      <img src="./docs/images/en/clients-setup-diff.png" alt="One-Click Connect preflight check and full diff" /><br />
      <sub>One-Click Connect preflight check and full diff</sub>
    </td>
  </tr>
  <tr>
    <td colspan="2" align="center">
      <img src="./docs/images/en/clients-snapshots.png" alt="Historical config snapshot diff and one-click rollback" width="50%" /><br />
      <sub>Historical config snapshot diff and one-click rollback</sub>
    </td>
  </tr>
</table>

#### Import Config

<table>
  <tr>
    <td width="50%" align="center">
      <img src="./docs/images/en/import-supported.png" alt="Automatic detection across 19 AI clients" /><br />
      <sub>Automatic detection across 19 AI clients</sub>
    </td>
    <td width="50%" align="center">
      <img src="./docs/images/en/import-scan-diff.png" alt="Read-only scan, deduplication, and cross-client diff" /><br />
      <sub>Read-only scan, deduplication, and cross-client diff</sub>
    </td>
  </tr>
</table>

#### Call Logs

<table>
  <tr>
    <td width="50%" align="center">
      <img src="./docs/images/en/logs-list.png" alt="Multi-dimensional filters and live call stream" /><br />
      <sub>Multi-dimensional filters and live call stream</sub>
    </td>
    <td width="50%" align="center">
      <img src="./docs/images/en/logs-inspector.png" alt="Redacted payload inspector and in-place replay" /><br />
      <sub>Redacted payload inspector and in-place replay</sub>
    </td>
  </tr>
</table>

#### Settings & Quick Jump

<table>
  <tr>
    <td width="50%" align="center">
      <img src="./docs/images/en/settings-runtime.png" alt="Core runtime, auto-redaction, and Prefix Cache Protection" /><br />
      <sub>Core runtime, auto-redaction, and Prefix Cache Protection</sub>
    </td>
    <td width="50%" align="center">
      <img src="./docs/images/en/command-palette-dark.png" alt="Ctrl+K global quick jump palette" /><br />
      <sub>Ctrl+K global quick jump palette</sub>
    </td>
  </tr>
</table>

</details>

## Supported Clients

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

Schema differences are generated automatically per client; Antigravity and Windsurf use `serverUrl`.

## Other Capabilities

| Capability | Description |
| --- | --- |
| **Connection testing & tool test runs** | Verify connectivity and fetch the tool catalog before saving; run any tool directly with JSON arguments from the list without writing to call logs or metrics. |
| **Call logs & audit inspection** | Filter historical calls by client, service, or status, inspect latency, errors, and redacted request/response payloads, and replay calls in place. |
| **Remote probing & Offline recheck** | Monitor Global and active project remote services automatically; retry **Offline** services in the background or trigger a manual recheck in one click. |
| **On-demand routing rules** | **Client Access** provides ready-to-copy client rule snippets for `AGENTS.md` or `CLAUDE.md` to reliably trigger `zevan__use_project` and `zevan__call_tool`. |
| **Config migration & in-app updates** | Export redacted config bundles and preview diffs before importing; the desktop app checks for updates, verifies package signatures, and upgrades in place. |
| **Tool token estimates & Customize** | Estimate context tokens per service and tool; **Customize** tool aliases and descriptions globally or per client without editing upstream definitions. |
| **Prefix Cache Protection** | Defers mid-conversation tool list updates to reduce prompt prefix cache misses, with manual sync available whenever needed. |
| **Multilingual interface** | Supports 8 languages (English, Simplified Chinese, Traditional Chinese, Japanese, Korean, German, French, and Spanish) plus follow-system detection across the console, system tray, and native dialogs, with instant switching in Settings or `Ctrl+K`. |

## Installation

Download the release package for your platform from [GitHub Releases](https://github.com/lumeyore/zevan/releases): Windows provides x64 / ARM64 NSIS installers and single-file portable executables, macOS provides Apple Silicon / Intel `.dmg` images, and Linux provides x64 / ARM64 `.deb`, `.rpm`, and single-file `.AppImage` packages. The gateway listens on `http://127.0.0.1:18765/gateway` by default. On first launch, scan existing configs in **Import Config** or add servers in **MCP Services**, then generate a token in **Client Access** and click **One-Click Connect**.

For manual setup, copy a client-specific snippet from **Client Access → View config snippet**. Below is the standard JSON format; replace `url` with `serverUrl` for Antigravity and Windsurf:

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

### Build from Source

```bash
pnpm --dir ui install
pnpm --dir ui run build
cargo run -p zevan-desktop
```

See [docs/CONTRIBUTING.md](./docs/CONTRIBUTING.md) for prerequisites, CLI mode, verification gates, and contribution guidelines.

## Security

| Risk | How Zevan Handles It |
| --- | --- |
| **Token privilege escalation** | Entry tokens can access `/gateway` only. Admin endpoints under `/api/v1/*` require a separate admin token sent strictly via request headers. |
| **Non-local and cross-origin requests** | The gateway binds strictly to loopback `127.0.0.1`, and every request passes `Host` and `Origin` validation. |
| **Cross-project tool leakage** | Default `/gateway` loads project tools on demand by workspace; `/gateway?project=<id>` exposes only that project's services and rejects unregistered project IDs. |
| **Credential leaks in logs and exports** | Call payloads, runtime logs, and default exported config bundles redact credentials automatically. Display-only fields such as notes and route colors never enter MCP protocol responses. |

Local configuration, the `zevan.db` database, snapshots, and logs live in `~/.zevan/` by default and can be relocated with the `ZEVAN_HOME` environment variable. Before uninstalling, roll back client configs in **Config Snapshots**, then remove that directory for a clean uninstall.

## Compatibility

| Platform | Architectures | Release Formats | Notes |
| --- | --- | --- | --- |
| Windows | x64 / ARM64 | NSIS installer (`-setup.exe`), portable executable (`-portable.exe`) | Desktop app requires the system WebView2 Runtime |
| macOS | Apple Silicon / Intel | `.dmg` | Native WebKit with signed in-app updates |
| Linux | x64 / ARM64 | `.deb`, `.rpm`, single-file `.AppImage` | Desktop app requires system WebKitGTK and tray runtime libraries |

- Exposes a pure HTTP MCP entrypoint externally supporting MCP `2025-03-26` and `2026-07-28`; upstreams support `stdio`, Streamable HTTP, and legacy HTTP+SSE.
- **API stability tiers**: The `/gateway` endpoint and query parameters, built-in meta-tool names and semantics (`zevan__use_project` and `zevan__call_tool`), `config.json` and `global.json` config fields, and `zevan` CLI arguments are stable interfaces with versioned migrations documented in `CHANGELOG.md`. Admin endpoints under `/api/v1` are internal to the embedded management console and may change across versions.

## License

Report bugs or request features via [GitHub Issues](https://github.com/lumeyore/zevan/issues). Report security vulnerabilities privately following [SECURITY.md](./SECURITY.md).

Licensed under [MIT](./LICENSE). Third-party license notices are listed in [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md).
