<div align="center">

# <img src="./apps/zevan-desktop/icons/128x128.png" alt="Zevan" width="32" height="32" align="absmiddle" />&nbsp; Zevan

**The local capability hub for AI clients**

<p>
  <a href="https://github.com/lumeyore/zevan/releases"><img src="https://img.shields.io/badge/version-v0.3.0-4d6bfe" alt="version"></a>
  <a href="./LICENSE"><img src="https://img.shields.io/badge/License-MIT-yellow.svg" alt="license"></a>
  <a href="#clients-and-platforms"><img src="https://img.shields.io/badge/Platform-Windows%20%7C%20macOS%20%7C%20Linux-4d6bfe" alt="platform"></a>
  <a href="#how-it-works"><img src="https://img.shields.io/badge/MCP-2025--03--26%20%7C%202026--07--28-339933" alt="MCP"></a>
  <a href="https://linux.do/"><img src="https://img.shields.io/badge/LINUX-DO-FFB003.svg" alt="LINUX DO"></a>
</p>

**English** · [简体中文](./docs/README.zh-CN.md) · [繁體中文](./docs/README.zh-TW.md) · [日本語](./docs/README.ja.md) · [한국어](./docs/README.ko.md) · [Deutsch](./docs/README.de.md) · [Français](./docs/README.fr.md) · [Español](./docs/README.es.md)

Zevan is a desktop app that manages the MCP servers and skills used by Claude Code, Cursor, Codex, and other clients in one place. Configure each server once, keep a single copy of each skill, and assign either one to specific projects. Local processes and Docker containers start when needed and are reclaimed when idle.

<p><img src="./docs/images/en/overview-light.png" alt="Zevan Overview showing live routing across AI clients, the local gateway, and MCP services" width="880" /></p>

</div>

## Why Zevan

| Without Zevan | With Zevan |
| --- | --- |
| Every client keeps its own MCP config in a different path and format; changing one server means editing multiple files | Maintain one config and point every client to the same gateway |
| The same skill is copied into several directories; editing one leaves the rest out of date | Maintain one copy in the skill library and install it via symlinks so edits stay in sync |
| Project A's database tools still show up in Project B's session | Link services to projects so the AI mounts only the active project's tools |
| Local servers and containers stay resident and use memory even when idle | Let Zevan start them on demand and reclaim them when idle |

## Quick Start

1. Download and launch the installer from [GitHub Releases](https://github.com/lumeyore/zevan/releases). The gateway listens on `http://127.0.0.1:18765/gateway` by default.
2. Scan existing local MCP configs and skills, then choose what to import.
3. Open **Client Access**, generate an entry token for your client, and click **One-Click Connect**. You can preview the diff before writing, and the original config is backed up to `~/.zevan/backups/client-configs/`.

> [!NOTE]
> When importing a single local skill, the original directory is replaced with a symlink to the skill library. During batch import, this option is unchecked by default.

Manual setup is also supported. Most clients use the format below; copy the exact snippet for each client from **Client Access → View config snippet**:

```json
{
  "mcpServers": {
    "zevan": {
      "type": "http",
      "url": "http://127.0.0.1:18765/gateway",
      "headers": { "Authorization": "Bearer <your-entry-token>" }
    }
  }
}
```

### CLI

The installer bundles the `zevan` CLI, which can be added to `PATH` from **Settings → CLI & AI**. It talks to the running Zevan instance and supports `--json` for scripts and AI workflows.

```bash
# Register a project and add a service scoped only to it; --test verifies the connection first and aborts on failure
zevan project add my-app --root /path/to/my-app
zevan mcp add context7 --url https://mcp.context7.com/mcp --scope project:my-app --test

# Switch it to global scope and list all services
zevan mcp scope context7 global
zevan mcp list
```

Run `zevan guide` for the full command reference. To let an AI client manage servers and skills directly, install the built-in `zevan-cli` skill.

## How It Works

Clients connect only to Zevan, which forwards tool calls to the corresponding MCP servers. Each service can be set to Global or linked to one or more projects; services with neither selected stay **Unbound** and are not exposed to any client.

**Project routing.** Which tools the AI sees depends on the endpoint the client connects to:

| Endpoint | Available Tools | Best For |
| --- | --- | --- |
| `/gateway` | Starts with Global services only. Once the AI calls `zevan__use_project` based on the working directory, that project's services are added | Everyday use with one config across all projects |
| `/gateway?project=<id>` | Only that project's services, excluding Global services | Projects requiring strict isolation |

The default endpoint reduces tool noise, but it is not an access-control boundary: the AI can mount any registered project.

**Process lifecycle.** `stdio` servers start when needed, and their entire process tree is reclaimed when idle. Local HTTP/SSE services can be managed by Zevan—supporting native binaries, Python, Node.js, Docker images, existing containers, and Docker Compose—waking on demand and sleeping when idle. The default idle timeout is 10 minutes.

**On-demand loading.** When services expose too many tools, you can enable this option: any service with more than 8 tools folds into a single proxy tool that the AI expands on demand, while frequently used tools can be pinned. This option is off by default.

## Key Features

### MCP Service Management

Toggle, rename, or edit descriptions for individual tools, and restrict which clients can see a given service. Test tools directly in the UI and inspect the server's `stderr` output when something fails.

<p align="center"><img src="./docs/images/en/services-tools.png" alt="MCP services list grouped by Global, Projects, and Unbound, showing tool counts, context estimates, and memory usage" width="860" /></p>

### Skill Library

Scan skill directories across your clients to detect same-name skills and tell whether they point to the same directory, share identical content, or differ. For differing copies, compare diffs side by side and pick which version to import.

Install skills to the universal directory `~/.agents/skills`, specific clients, or individual projects. Project installs automatically maintain `.git/info/exclude` without affecting skills already tracked by Git. Editing or updating a skill in Zevan keeps version snapshots you can diff and roll back.

<p align="center"><img src="./docs/images/en/skills-library.png" alt="Skill library card view showing groups, tags, and install status across clients" width="860" /></p>

### Marketplaces

Includes 9 built-in catalog sources, plus support for adding your own:

- **Skills**: ModelScope, SkillHub, ClawHub, CocoLoop, Skill0, Vercel, Cloudflare
- **MCP Servers**: MCP Registry, ModelScope

Preview skill files before importing. MCP servers auto-fill transport settings and launch arguments, prompting only for missing required fields.

### Statistics, Logs, and Backup

The Overview page tracks call volume over 24 hours, 7 days, and 30 days, ranks top services, tools, and clients, and estimates each service's context footprint. Every call is logged so you can filter, inspect redacted arguments and results, or replay it in place.

Back up configs and skills to WebDAV, S3-compatible storage, or a private GitHub repository, with optional local encryption and automatic sync.

<p align="center"><img src="./docs/images/en/overview-stats.png" alt="Call statistics page showing call volume, Top 5 rankings, and MCP context distribution" width="860" /></p>

## Clients and Platforms

The following 16 clients support One-Click Connect as well as scanning and importing both user-level and project-level configs:

Claude Code · Codex · Cursor · Antigravity · VS Code · Windsurf · Trae / Trae CN · Gemini CLI · OpenCode · ZCode · Qoder · WorkBuddy · CodeBuddy · Kiro CLI · Kimi Code · Pi

DeepSeek Harness, Cline, and Zed provide config snippets for manual pasting; DeepSeek Harness also supports scanning and importing project-level configs.

| Platform | Architectures | Packages | Dependencies |
| --- | --- | --- | --- |
| Windows | x64 / ARM64 | `-setup.exe`, `-portable.exe` | WebView2 Runtime |
| macOS | Apple Silicon / Intel | `.dmg` | None |
| Linux | x64 / ARM64 | `.deb`, `.rpm`, `.AppImage` | WebKitGTK and system tray runtime libraries |

<details>
<summary><b>Gateway Parameters & Compatibility</b></summary>

- **Protocol**: Compatible with MCP `2025-03-26` and `2026-07-28`, supporting `stdio`, Streamable HTTP, and legacy HTTP+SSE upstreams.
- **On-demand loading**: Append `?tools=on-demand` to force folding or `?tools=all` to expose all tools. Claude Code, Codex, Antigravity, Cursor, Qoder, Pi, OpenCode, Kiro CLI, Kimi Code, and ZCode have built-in tool search and always receive all tools unless `?tools=on-demand` is set explicitly.
- **Mid-session changes**: With **Prefix Cache Protection** enabled, tool list updates take effect in a new session or when you click **Sync**.
- **Data directory**: Defaults to `~/.zevan/` and can be changed via `ZEVAN_HOME`. Upgrades migrate data automatically; older versions open newer data in read-only mode.
- **Stable interfaces**: `/gateway` query parameters, meta-tools, `config.json` and `global.json` fields, and `zevan` CLI flags. `/api/v1/*` is internal to the embedded UI and may change.

</details>

<details>
<summary><b>Security & Privacy</b></summary>

- **Network**: The gateway listens only on `127.0.0.1` and validates `Host` and `Origin` on every request. Browsing marketplaces, remote backups, and calling remote MCP servers connect to their respective external endpoints.
- **Tokens**: Entry tokens can access `/gateway` only. Admin endpoints use a separate token sent strictly via request headers, never in URLs or logs.
- **Project isolation**: `/gateway?project=<id>` rejects unregistered project IDs. Each service can also restrict which clients are allowed to see it.
- **Redaction**: Call logs, runtime logs, and default exported config bundles automatically redact credentials.
- **Backup encryption**: Optional `Argon2id + AES-256-GCM`, encrypted locally before upload.
- **Uninstall**: Restore client configs in **Config Snapshots**, check any symlinks pointing to the skill library and files you want to keep, then remove `~/.zevan/`.

</details>

## Development

Zevan is built with Rust and Tauri 2. Building from source requires Rust `1.98.1`, Node.js 22+, and pnpm 12:

```bash
pnpm --dir ui install
pnpm --dir ui run build
cargo run -p zevan-desktop

# Run the gateway only, without the desktop UI
cargo run -p zevan-core --bin zevan-gateway -- --data-dir <dir>
```

Please read [CONTRIBUTING.md](./docs/CONTRIBUTING.md) before submitting changes. Report bugs and feature requests via [GitHub Issues](https://github.com/lumeyore/zevan/issues), removing tokens and local paths before attaching logs or configs. Report security vulnerabilities privately per [SECURITY.md](./SECURITY.md). See [CHANGELOG.md](./CHANGELOG.md) for release notes.

## License

[MIT](./LICENSE). Third-party notices are listed in [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md).
