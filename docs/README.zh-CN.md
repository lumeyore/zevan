<div align="center">

# <img src="../apps/zevan-desktop/icons/128x128.png" alt="Zevan" width="32" height="32" align="absmiddle" />&nbsp; Zevan

**面向 AI 客户端的本机 MCP 网关与技能库。**

在 Claude Code、Cursor 和 Codex 之间共用一套 MCP 服务与技能，按项目决定每个工作区可用的工具。

<p>
  <img src="https://img.shields.io/badge/version-v0.3.0-4d6bfe" alt="version">
  <a href="../LICENSE"><img src="https://img.shields.io/badge/License-MIT-yellow.svg" alt="license"></a>
  <a href="#安全与兼容"><img src="https://img.shields.io/badge/Platform-Windows%20%7C%20macOS%20%7C%20Linux-4d6bfe" alt="platform"></a>
  <a href="#安全与兼容"><img src="https://img.shields.io/badge/MCP-2025--03--26%20%7C%202026--07--28-339933" alt="MCP"></a>
  <a href="https://linux.do/"><img src="https://img.shields.io/badge/LINUX-DO-FFB003.svg" alt="LINUX DO"></a>
</p>

[English](../README.md) · **简体中文** · [繁體中文](./README.zh-TW.md) · [日本語](./README.ja.md) · [한국어](./README.ko.md) · [Deutsch](./README.de.md) · [Français](./README.fr.md) · [Español](./README.es.md)

<a href="#快速开始">快速开始</a> · <a href="#核心能力">核心能力</a> · <a href="#界面预览">界面预览</a> · <a href="#支持的客户端">支持的客户端</a> · <a href="#安全与兼容">安全与兼容</a>

<img src="./images/overview-light.png" alt="总览 · 实时路由与托管状态" width="880" />

</div>

---

## Zevan 解决什么问题

同时使用 Claude Code、Cursor、Codex 等多个 AI 客户端时，通常会遇到三类问题：

- **配置分散**：各客户端的配置文件路径、格式和字段结构不同，增改一项上游服务需要分别同步多个文件，分散在各目录的技能文件也容易不同步。
- **跨项目服务干扰**：多数客户端默认在所有会话中加载同一份用户级 MCP 列表，容易把某个项目专用的数据库、文档或内部工具带进无关工作区。
- **工具膨胀与进程常驻**：接入的上游增多后，大量工具的完整参数定义会在每轮对话中占去上下文；本机 `stdio` 子进程和 Docker 容器在没有调用时也会持续驻留并占用内存。

Zevan 在 AI 客户端与上游资源之间引入本机 MCP 网关和统一技能库，把客户端接入、服务与技能配置以及进程生命周期分开管理。

## 架构概览

Zevan 核心基于 Rust 实现，桌面端使用 Tauri 2，默认在本机回环地址 `http://127.0.0.1:18765/gateway` 提供统一的 HTTP MCP 入口。每个 AI 客户端只需保留一条指向 Zevan 的配置，上游服务在桌面端集中维护，保存后立即生效。技能统一保存在技能库中，可按软链接或独立副本安装到客户端、通用目录（`~/.agents/skills`）或项目目录。

![Zevan 架构图](./images/architecture.png)

## 快速开始

### 1. 安装并启动

从 [GitHub Releases](https://github.com/lumeyore/zevan/releases) 下载对应平台的安装包：Windows 提供 x64 / ARM64 的 NSIS 安装包和单文件便携版，macOS 提供 Apple Silicon / Intel 的 `.dmg`，Linux 提供 x64 / ARM64 的 `.deb`、`.rpm` 和单文件 `.AppImage`。启动后，网关默认监听 `http://127.0.0.1:18765/gateway`。

### 2. 扫描并导入已有配置

进入「MCP 服务 → 本机发现」，点击「开始扫描」。Zevan 会只读识别受支持客户端的用户级与项目级配置，不改动任何原文件。跨客户端重复定义的服务会自动合并并标出字段差异，确认后按需勾选导入。未配置外部 MCP 或仅接入了 Zevan 的客户端会归入筛选栏的「另有 N 端无可导入项」，悬停即可核对具体名单。

### 3. 生成令牌并接入客户端

进入「客户端接入」，为目标客户端生成独立入口令牌，点击「一键接入」。写入前会先预览完整 Diff，按客户端原生格式合并写入 `zevan` 项，并将原文件备份到 `~/.zevan/backups/client-configs/`；需要撤销时可在「配置快照」中对比回退。

如需手动配置，可在「客户端接入 → 查看配置片段」复制对应片段，以下为标准 JSON 示例：

```json
{
  "mcpServers": {
    "zevan": {
      "type": "http",
      "url": "http://127.0.0.1:18765/gateway",
      "headers": {
        "Authorization": "Bearer <你的入口令牌>"
      }
    }
  }
}
```

### 4. 导入与安装技能

在「技能 → 本机技能」中扫描本机已有技能目录，自动聚合同名副本并导入技能库；也可以在「技能市场」免落盘预览文件内容后按需导入。在「技能 → 技能库」中，可将技能安装到通用目录（`~/.agents/skills`）、指定客户端或项目目录。

### 从源码构建与命令行模式

从源码构建需要 Rust `1.98.1`、Node.js 22+ 与 pnpm 12。启动桌面端或内嵌 `/ui/` 管理界面前，须先构建前端静态产物：

```bash
pnpm --dir ui install
pnpm --dir ui run build
cargo run -p zevan-desktop
```

如需以无界面方式启动网关，可执行 `cargo run -p zevan-core --bin zevan-gateway`（支持 `-- --data-dir <目录>` 或 `ZEVAN_HOME`）。轻量命令行工具 `zevan` 可通过 `cargo run -p zevan-cli -- --help` 运行，或在桌面端「设置 → 命令行与 AI」及 Windows 安装向导中加入 `PATH`。完整开发环境与贡献约定见 [CONTRIBUTING.zh-CN.md](./CONTRIBUTING.zh-CN.md)。

## 核心能力

### 集中管理与项目隔离

所有上游服务统一维护在 `~/.zevan/global.json` 中，不再按项目复制多份配置。每个服务仅设置一种生效范围：**全局**、**指定项目**或**待关联**，并支持多项目共用同一套配置和运行实例。移出服务或删除项目时都会保留服务本体；移除最后一个关联项目后，服务自动转为「待关联」备用，不会泄露到全局。

接入层提供两个入口：默认 `/gateway` 按当前工作目录自动挂载对应项目服务；`/gateway?project=<id>` 为强隔离入口，仅提供目标项目关联的服务，排除全局服务并拒绝未登记的项目 ID。

### 工具按需加载

接入多个上游后，单个会话容易积攒数十个工具定义，每轮对话全量注入会占用大量上下文。全新安装默认关闭「工具按需加载」，开箱直接暴露全部原生工具；可在「设置 → MCP 网关」开启，按服务独立处理：工具数不超过 `8` 个的服务继续直接暴露原生工具，超过 `8` 个的服务折叠为同名代理工具，描述中列出全部可见工具名与用途摘要，调用时再按需加载目标工具的完整参数定义。

Claude Code、Codex、Antigravity、Cursor、Qoder、pi、OpenCode、Kiro CLI、Kimi 和 ZCode 内置了工具搜索，无论该开关是否开启都始终接收全部原生工具；其他客户端（如 Windsurf、Trae、Gemini CLI、VS Code、CodeBuddy、WorkBuddy、Cline、Zed 等）跟随全局设置。如需对单个客户端覆盖，可在网关地址后追加 `?tools=on-demand` 强制折叠，或追加 `?tools=all` 强制全量暴露。折叠服务还支持根据近 30 天频次一键推荐并置顶常用工具，实时预览上下文开销，或在工具列表逐条置顶。

### 技能管理

- **中央技能库与本机扫描**：扫描本机各客户端已有技能目录，自动归组相同或存在差异的同名副本，支持一键导入并移入通用目录（`~/.agents/skills`）。
- **软链接纳管与项目安装**：按软链接共享同一份源文件，或按独立副本安装并检测漂移、手动同步；项目级托管安装会自动维护 `.git/info/exclude`。
- **版本历史与安全编辑**：内置文件工作台支持跨窗口并发修改检测、本地备注、按名称哈希配色的标签、每技能历史快照、差异对比与回退。

### MCP 与技能市场

内置 9 个数据源，其中技能市场 7 个（ModelScope、SkillHub、ClawHub、CocoLoop、Skill0、Vercel、Cloudflare），MCP 市场 2 个（MCP Registry、ModelScope），同时支持添加自定义数据源。可按分类的数据源提供分类图标筛选栏与真实下载量、收藏数或浏览量统计。技能条目支持免落盘只读预览文件内容，MCP 条目会自动归一化启动参数并提示需补齐的必填项。

### 调用统计与实时路由

**总览**包含两个标签页：**实时路由**展示客户端连接、服务状态与调用流向；**调用统计**提供 `24 小时`、`7 天` 和 `30 天` 调用趋势图、按服务/工具/客户端统计的 Top 5 排行，以及 MCP 上下文分布环形图。**调用日志**支持多维度筛选，查看自动脱敏后的请求与响应载荷，并支持原地重放。

### 本机进程与 Docker 托管

对于本机 `stdio` 上游，Zevan 在首次调用时按需拉起子进程，支持全局、项目或会话级复用，并在空闲或会话结束后回收整个进程树。

对于监听本机端口的 HTTP/SSE 服务，提供「托管」运行模式，覆盖本机程序、Python、Node.js、Docker 镜像、已有容器与 Docker Compose 编排。托管服务首次调用自动唤醒，空闲后自动休眠并释放至 `0 MB`。侧栏「内存占用」按 `MB` 实时汇总 Zevan 本体与活跃进程、容器的内存开销，支持单项休眠与一键全部休眠。

### `zevan` 命令行与加密远程备份

- **`zevan` 命令行与 PATH 集成**：通过随安装包分发的 `zevan` CLI 在终端管理网关、MCP 服务和技能，可在「设置 → 命令行与 AI」或 Windows 安装过程中加入用户 `PATH`，并向支持的客户端安装或同步内置 `zevan-cli` 技能。
- **加密远程快照备份**：支持备份服务、项目与技能到 WebDAV、S3 兼容存储和 GitHub 私有仓库，提供可选端到端加密、变更后自动备份、定时备份，以及备份体积上限和超大技能跳过控制。

### 日常控制与界面体验

- **首次调用自动探测**：新增或导入的服务无需逐个手动测连，客户端首次访问未探测上游时自动探测并缓存工具目录。
- **前缀缓存保护**：服务休眠与唤醒不改变客户端可见的工具列表；开启「前缀缓存保护」后，对话中途的配置调整推迟至新会话生效，也可手动点击「同步」立即推送。
- **工具级自定义与试运行**：在「MCP 服务」与「项目管理」页可单独启停工具、一键停用长期零呼叫工具，按全局默认或指定客户端覆写别名与描述，不修改上游配置，并支持不写入日志的单工具试运行。
- **四套配色风格与多语言界面**：提供独立于亮暗模式的四套配色（默认**极简黑白**，可选**青绿**、**海蓝**、**靛紫**）。桌面端、系统托盘与原生对话框支持 8 种语言及「跟随系统」，可在设置页或 `Ctrl+K` / `⌘K` 命令面板即时切换。

## 界面预览

### MCP 服务

<p align="center">
  <img src="./images/services-tools.png" alt="单轨服务分组（全局 / 指定项目 / 待关联）、多项目标签、单工具 Token 估算与近 7 天调用数" width="860" /><br />
  <sub>单轨服务分组（全局 / 指定项目 / 待关联）、多项目标签、单工具 Token 估算与近 7 天调用数</sub>
</p>

### 项目管理

<p align="center">
  <img src="./images/projects-detail.png" alt="按工作区隔离服务、跨项目共享服务与独立入口" width="860" /><br />
  <sub>按工作区隔离服务、跨项目共享服务与独立入口</sub>
</p>

### 客户端接入

<p align="center">
  <img src="./images/clients-access.png" alt="各客户端独立入口令牌、路由色标、实时在线状态与一键接入" width="860" /><br />
  <sub>各客户端独立入口令牌、路由色标、实时在线状态与一键接入</sub>
</p>

### 调用日志

<p align="center">
  <img src="./images/logs-list.png" alt="多维度筛选调用日志，跟踪网关内置按需加载调用与上游耗时" width="860" /><br />
  <sub>多维度筛选调用日志，跟踪网关内置按需加载调用与上游耗时</sub>
</p>

### 运行设置

<p align="center">
  <img src="./images/settings-runtime.png" alt="工具按需加载开关、前缀缓存保护与载荷自动脱敏" width="860" /><br />
  <sub>工具按需加载开关、前缀缓存保护与载荷自动脱敏</sub>
</p>

## 支持的客户端

下表仅列出 MCP 配置支持情况，技能安装目标以技能库中的选项为准。Zevan 内置 19 款主流 AI 客户端的配置适配，其中 16 款支持一键合并写入以及用户级、项目级配置只读扫描导入：

| 客户端 | 一键接入 | 配置扫描导入 |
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
| DeepSeek Harness | 仅配置片段 | 仅项目级 |
| Cline | 仅配置片段 | — |
| Zed | 仅配置片段 | — |

各客户端的配置路径、格式与字段约定均由 Zevan 自动处理。「客户端接入」页同时提供可复制的全局规则片段，放入 `AGENTS.md` 或 `CLAUDE.md` 后可引导目录感知客户端稳定调用 `zevan__use_project` 和 `zevan__call_tool`。

## 安全与兼容

### 安全边界

| 风险点 | 处理方式 |
| --- | --- |
| **令牌越权** | 入口令牌仅能访问 `/gateway`。管理接口 `/api/v1/*` 要求独立的管理令牌，且仅通过请求头传递，不出现在 URL 参数或日志中。 |
| **非本机与跨站请求** | 网关仅监听本机回环地址 `127.0.0.1`，所有请求均经过 `Host` 与 `Origin` 校验。 |
| **跨项目与跨客户端越权** | `/gateway` 按目录挂载项目工具，`/gateway?project=<id>` 强隔离单项目并拦截未登记 ID。每个上游均可按「全部可见」或「指定可见」配置客户端白名单。 |
| **凭据泄露与展示污染** | 调用载荷、运行日志与默认导出的配置包自动脱敏凭据。备注、路由色标等纯展示字段不进入 MCP 协议响应。 |

本地配置、SQLite 数据库 `zevan.db`、配置快照、技能历史与日志默认存放在 `~/.zevan/`，可通过 `ZEVAN_HOME` 环境变量更改存储路径。卸载前建议先在「配置快照」中回退客户端配置，并核对指向技能库的软链接及需要保留的文件，再删除数据目录。

### 平台与协议

| 平台 | 支持架构 | 发行格式 | 说明 |
| --- | --- | --- | --- |
| Windows | x64 / ARM64 | NSIS 安装包（`-setup.exe`）、单文件便携版（`-portable.exe`） | 桌面端依赖系统 WebView2 运行时 |
| macOS | Apple Silicon / Intel | `.dmg` | 原生 WebKit，支持签名校验的应用内更新 |
| Linux | x64 / ARM64 | `.deb`、`.rpm`、单文件 `.AppImage` | 桌面端依赖系统 WebKitGTK 与托盘运行库 |

网关对外提供纯 HTTP MCP 入口，兼容 MCP `2025-03-26` 与 `2026-07-28`；上游支持 `stdio`、Streamable HTTP 与旧版 HTTP+SSE。`/gateway` 入口参数、内置元工具语义、`config.json` / `global.json` 字段及 `zevan` 命令行参数属于稳定接口，结构演进通过自动迁移处理并在 [CHANGELOG.md](../CHANGELOG.md) 中说明。`/api/v1/*` 仅供内置管理界面使用，可能随版本调整。

Zevan 供单人在本机使用。浏览在线市场会访问所选数据源，远程备份会将快照上传到你配置的存储位置，调用远程服务时请求会发往该服务。网关不对局域网或公网开放。

## 参与贡献

Bug 报告与功能建议请通过 [GitHub Issues](https://github.com/lumeyore/zevan/issues) 提交，附带日志或配置前请移除令牌与本机路径信息。安全漏洞请遵循 [SECURITY.md](../SECURITY.md) 私密披露。参与代码或文档贡献请阅读 [CONTRIBUTING.zh-CN.md](./CONTRIBUTING.zh-CN.md)，版本变更记录见 [CHANGELOG.md](../CHANGELOG.md)。

本项目基于 [MIT License](../LICENSE) 开源，第三方组件许可声明见 [THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md)。
