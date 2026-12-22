<div align="center">

# <img src="../apps/zevan-desktop/icons/128x128.png" alt="Zevan" width="32" height="32" align="absmiddle" />&nbsp; Zevan

**面向 AI 客户端的本地能力中枢**

<p>
  <a href="https://github.com/lumeyore/zevan/releases"><img src="https://img.shields.io/badge/version-v0.3.0-4d6bfe" alt="version"></a>
  <a href="../LICENSE"><img src="https://img.shields.io/badge/License-MIT-yellow.svg" alt="license"></a>
  <a href="#客户端与平台"><img src="https://img.shields.io/badge/Platform-Windows%20%7C%20macOS%20%7C%20Linux-4d6bfe" alt="platform"></a>
  <a href="#工作原理"><img src="https://img.shields.io/badge/MCP-2025--03--26%20%7C%202026--07--28-339933" alt="MCP"></a>
  <a href="https://linux.do/"><img src="https://img.shields.io/badge/LINUX-DO-FFB003.svg" alt="LINUX DO"></a>
</p>

[English](../README.md) · **简体中文** · [繁體中文](./README.zh-TW.md) · [日本語](./README.ja.md) · [한국어](./README.ko.md) · [Deutsch](./README.de.md) · [Français](./README.fr.md) · [Español](./README.es.md)

Zevan 是一个桌面应用，统一管理 Claude Code、Cursor、Codex 等客户端使用的 MCP 服务和技能。服务只配置一次，技能只保存一份，都可以按项目分配。本地进程和 Docker 容器用到时启动，空闲后回收。

<p><img src="./images/overview-light.png" alt="Zevan 总览页，显示客户端、网关与 MCP 服务之间的实时路由" width="880" /></p>

</div>

## 为什么需要它

| 现在 | 用 Zevan |
| --- | --- |
| 每个客户端各有一份 MCP 配置，路径和格式都不同，改一个服务要改好几处 | 配置只写一份，客户端都连同一个入口 |
| 同一个技能复制在几个目录里，改了一份，其余还是旧版 | 技能库里维护一份，用软链接装到各客户端，改一处即同步 |
| 项目 A 的数据库工具，也会出现在项目 B 的会话里 | 服务关联到项目，由 AI 挂载当前项目的工具 |
| 本地服务和容器没人调用也占着内存 | 交给 Zevan 启停，用到时启动，空闲后回收 |

## 快速开始

1. 从 [GitHub Releases](https://github.com/lumeyore/zevan/releases) 下载安装包并启动。网关默认监听 `http://127.0.0.1:18765/gateway`。
2. 扫描本机已有的 MCP 配置和技能，选择要导入的条目。
3. 打开「客户端接入」，为客户端生成入口令牌，点击「一键接入」。写入前可以预览 Diff，原配置会备份到 `~/.zevan/backups/client-configs/`。

> [!NOTE]
> 单个导入本机技能时，原目录会换成指向技能库的软链接。批量导入时，这一项默认不勾选。

也可以手动配置。多数客户端使用下面这种格式，各客户端的准确片段在「客户端接入 → 查看配置片段」里复制：

```json
{
  "mcpServers": {
    "zevan": {
      "type": "http",
      "url": "http://127.0.0.1:18765/gateway",
      "headers": { "Authorization": "Bearer <你的入口令牌>" }
    }
  }
}
```

### 命令行

安装包自带 `zevan` 命令，可在「设置 → 命令行与 AI」中加入 `PATH`。它连接正在运行的 Zevan，加上 `--json` 可输出 JSON，方便脚本和 AI 调用。

```bash
# 登记项目，再添加一个只给该项目用的服务；--test 会先测试连接，失败则不添加
zevan project add my-app --root /path/to/my-app
zevan mcp add context7 --url https://mcp.context7.com/mcp --scope project:my-app --test

# 改为所有项目可用，然后查看服务列表
zevan mcp scope context7 global
zevan mcp list
```

完整命令见 `zevan guide`。想让 AI 直接管理服务和技能，可以给客户端安装内置的 `zevan-cli` 技能。

## 工作原理

客户端只连接 Zevan，由 Zevan 把调用转发给对应的 MCP 服务。服务可以设为全局，也可以关联到一个或多个项目；两种都没选的归为「未关联」，不会暴露给任何客户端。

**项目路由**。AI 能看到哪些工具，取决于客户端连接的入口：

| 入口 | 可用的工具 | 适用场景 |
| --- | --- | --- |
| `/gateway` | 起初只有全局服务。AI 根据工作目录调用 `zevan__use_project` 后，加上该项目的服务 | 日常使用，一份配置覆盖所有项目 |
| `/gateway?project=<id>` | 只有该项目的服务，不含全局服务 | 需要严格隔离的项目 |

默认入口能减少无关工具，但不是访问控制：AI 可以挂载任何已登记的项目。

**进程启停**。`stdio` 服务在用到时启动，空闲后回收整个进程树。本地 HTTP/SSE 服务可以交给 Zevan 托管，支持本机程序、Python、Node.js、Docker 镜像、已有容器和 Docker Compose，同样按需唤醒、空闲休眠。空闲时长默认 10 分钟。

**按需加载**。服务的工具太多时，可以打开这个选项：超过 8 个工具的服务会折叠成一个代理工具，AI 需要时再展开查询，常用工具可以置顶。此选项默认关闭。

## 主要功能

### MCP 服务管理

单个工具可以独立启停、改名、改描述，也可以限定哪些客户端能看到某个服务。工具支持在界面里试运行，出错时查看该服务的 `stderr`。

<p align="center"><img src="./images/services-tools.png" alt="MCP 服务列表，按全局、项目与未关联分组，显示工具数、上下文估算与内存占用" width="860" /></p>

### 技能库

扫描各客户端的技能目录，找出同名技能，并区分是同一个目录、内容相同，还是内容不同。内容不同的可以对比后选择版本导入。

技能可以装到通用目录 `~/.agents/skills`、指定客户端或指定项目。装到项目时会自动维护 `.git/info/exclude`，不影响仓库里已由 Git 跟踪的技能。在 Zevan 里编辑或更新技能会保留历史版本，可以对比和回退。

<p align="center"><img src="./images/skills-library.png" alt="技能库卡片视图，显示分组、标签与各客户端的安装状态" width="860" /></p>

### 在线市场

内置 9 个数据源，也可以自行添加：

- **技能**：ModelScope、SkillHub、ClawHub、CocoLoop、Skill0、Vercel、Cloudflare
- **MCP 服务**：MCP Registry、ModelScope

导入前可以预览技能文件。MCP 服务会自动填好传输方式和启动参数，并提示缺少的必填项。

### 统计、日志与备份

总览页按 24 小时、7 天和 30 天统计调用量，列出最常用的服务、工具和客户端，并估算各服务占用的上下文。每次调用都有日志，可以筛选、查看脱敏后的参数和结果，或原地重放。

配置和技能可以备份到 WebDAV、S3 兼容存储或 GitHub 私有仓库，支持本地加密和自动同步。

<p align="center"><img src="./images/overview-stats.png" alt="调用统计页，显示调用量、Top 5 排行与 MCP 上下文分布" width="860" /></p>

## 客户端与平台

以下 16 款客户端支持一键接入，并能扫描导入用户级和项目级配置：

Claude Code · Codex · Cursor · Antigravity · VS Code · Windsurf · Trae / Trae CN · Gemini CLI · OpenCode · ZCode · Qoder · WorkBuddy · CodeBuddy · Kiro CLI · Kimi Code · Pi

DeepSeek Harness、Cline 和 Zed 提供配置片段，需要手动粘贴；其中 DeepSeek Harness 可以扫描导入项目级配置。

| 平台 | 架构 | 安装包 | 依赖 |
| --- | --- | --- | --- |
| Windows | x64 / ARM64 | `-setup.exe`、`-portable.exe` | WebView2 运行时 |
| macOS | Apple Silicon / Intel | `.dmg` | 无 |
| Linux | x64 / ARM64 | `.deb`、`.rpm`、`.AppImage` | WebKitGTK 与托盘运行库 |

<details>
<summary><b>网关参数与兼容性</b></summary>

- **协议**：网关兼容 MCP `2025-03-26` 与 `2026-07-28`，可接入 `stdio`、Streamable HTTP 和旧版 HTTP+SSE 服务。
- **按需加载**：在入口后加 `?tools=on-demand` 强制折叠，加 `?tools=all` 强制全部展开。Claude Code、Codex、Antigravity、Cursor、Qoder、Pi、OpenCode、Kiro CLI、Kimi Code 和 ZCode 自带工具搜索，除非显式加上 `?tools=on-demand`，否则始终收到全部工具。
- **会话中的改动**：开启「前缀缓存保护」后，工具列表的改动会等到新会话或手动点击「同步」时生效。
- **数据目录**：默认 `~/.zevan/`，可用 `ZEVAN_HOME` 修改。升级时自动迁移数据；旧版本打开新版数据时只读。
- **稳定接口**：`/gateway` 参数、元工具、`config.json` 与 `global.json` 字段、`zevan` 命令参数。`/api/v1/*` 只供内置界面使用，可能变动。

</details>

<details>
<summary><b>安全与隐私</b></summary>

- **网络**：网关只监听 `127.0.0.1`，并校验每个请求的 `Host` 和 `Origin`。浏览市场、远程备份和调用远程 MCP 服务时会访问对应的外部地址。
- **令牌**：入口令牌只能访问 `/gateway`。管理接口使用另一个令牌，只通过请求头传递，不会出现在 URL 或日志里。
- **项目隔离**：`/gateway?project=<id>` 会拒绝未登记的项目 ID。每个服务还可以设置允许访问的客户端。
- **脱敏**：调用记录、运行日志和默认导出的配置包会自动隐去凭据。
- **备份加密**：可选 `Argon2id + AES-256-GCM`，在本机加密后再上传。
- **卸载**：先在「配置快照」中恢复客户端配置，检查指向技能库的软链接和需要保留的文件，再删除 `~/.zevan/`。

</details>

## 开发

Zevan 使用 Rust 和 Tauri 2 开发。从源码构建需要 Rust `1.98.1`、Node.js 22+ 和 pnpm 12：

```bash
pnpm --dir ui install
pnpm --dir ui run build
cargo run -p zevan-desktop

# 只运行网关，不启动桌面界面
cargo run -p zevan-core --bin zevan-gateway -- --data-dir <目录>
```

提交代码前请阅读 [CONTRIBUTING.zh-CN.md](./CONTRIBUTING.zh-CN.md)。问题和建议提交到 [GitHub Issues](https://github.com/lumeyore/zevan/issues)，附上日志或配置前请移除令牌与本机路径。安全漏洞请按 [SECURITY.md](../SECURITY.md) 私密披露。版本变更见 [CHANGELOG.md](../CHANGELOG.md)。

## 许可证

[MIT](../LICENSE)。第三方组件许可见 [THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md)。
