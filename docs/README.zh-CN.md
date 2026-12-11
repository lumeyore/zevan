<div align="center">

# <img src="../apps/zevan-desktop/icons/128x128.png" alt="Zevan" width="32" height="32" align="absmiddle" />&nbsp; Zevan

**面向多 AI 客户端的本机 MCP 网关。**

集中管理 Claude Code、Cursor、Codex 等客户端的 MCP 服务，提供项目级隔离、工具按需加载以及进程按需休眠。

<p>
  <img src="https://img.shields.io/badge/version-v0.2.4-4d6bfe" alt="version">
  <a href="../LICENSE"><img src="https://img.shields.io/badge/License-MIT-yellow.svg" alt="license"></a>
  <a href="#安全与兼容"><img src="https://img.shields.io/badge/Platform-Windows%20%7C%20macOS%20%7C%20Linux-4d6bfe" alt="platform"></a>
  <a href="#安全与兼容"><img src="https://img.shields.io/badge/MCP-2025--03--26%20%7C%202026--07--28-339933" alt="MCP"></a>
  <a href="https://linux.do/"><img src="https://img.shields.io/badge/LINUX-DO-FFB003.svg" alt="LINUX DO"></a>
</p>

[English](../README.md) · **简体中文** · [繁體中文](./README.zh-TW.md) · [日本語](./README.ja.md) · [한국어](./README.ko.md) · [Deutsch](./README.de.md) · [Français](./README.fr.md) · [Español](./README.es.md)

<a href="#快速上手">快速上手</a> · <a href="#核心能力">核心能力</a> · <a href="#界面预览">界面预览</a> · <a href="#支持的客户端">支持的客户端</a> · <a href="#安全与兼容">安全与兼容</a>

<img src="./images/overview-light.png" alt="总览 · 实时路由与托管状态" width="880" />

</div>

---

## Zevan 解决什么问题

同时使用 Claude Code、Cursor、Codex 等多个 AI 客户端时，MCP 配置通常会面临三个问题：

- **配置分散**：各客户端的配置文件路径、格式与字段结构各不相同，每增改一项上游服务，都需要在多个文件中逐一同步。
- **无关项目服务干扰**：多数客户端默认在所有会话中加载同一份用户级 MCP 清单，导致仅适用于单个项目的数据库、文档或内部工具被带入无关工作区的对话中。
- **工具膨胀与进程常驻**：接入的上游增多后，大量工具的完整参数定义会在每轮对话中直接载入上下文；本地 `stdio` 子进程与 Docker 容器也会在无调用时持续驻留并占用内存。

Zevan 在客户端与上游服务之间引入一层本机 MCP 网关，将客户端接入、服务配置与进程生命周期分开管理。

## 架构概览

Zevan 核心使用 Rust 编写，桌面端基于 Tauri 2，默认在本机回环地址 `http://127.0.0.1:18765/gateway` 提供统一的 HTTP MCP 入口。各 AI 客户端只需保留一条指向 Zevan 的配置，所有上游 MCP 服务均在桌面网关集中维护，保存后即时生效。

![Zevan 架构图](./images/architecture.png)

## 快速上手

### 1. 安装并启动

前往 [GitHub Releases](https://github.com/lumeyore/zevan/releases) 下载对应平台的发行包运行即可：Windows 提供 x64 / ARM64 的 NSIS 安装包与单文件便携版，macOS 提供 Apple Silicon / Intel `.dmg`，Linux 提供 x64 / ARM64 的 `.deb`、`.rpm` 与单文件 `.AppImage`。启动后，网关默认监听 `http://127.0.0.1:18765/gateway`。

### 2. 扫描并导入现有配置

进入「配置导入」点击「开始扫描」，Zevan 会以只读方式识别本机受支持客户端的用户级与项目级配置，不修改任何源文件。跨客户端重复定义的服务会自动合并并标出字段差异，确认后勾选导入即可。未配置外部 MCP 或仅接入了 Zevan 的客户端会归入筛选栏的「另有 N 端无可导入项」，悬停可查看具体客户端名单以核对扫描范围。

### 3. 生成令牌并接入客户端

进入「客户端接入」为目标客户端生成独立入口令牌，点击「一键接入」。写入前 Zevan 会先展示完整 Diff，按目标客户端原生格式合并写入 `zevan` 条目，并将原配置文件备份至 `~/.zevan/backups/client-configs/`；需要恢复时可在「配置快照」中对比差异并一键回退。

如需手动配置，可在「客户端接入 → 查看配置片段」按客户端复制；不同客户端的字段差异由 Zevan 自动适配，以下为标准 JSON 示例：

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

### 从源码构建与命令行模式

从源码构建需要 Rust `1.98.1`、Node.js 22+ 与 pnpm 12。启动桌面端或内嵌 `/ui/` 管理界面前，须先构建前端静态产物：

```bash
pnpm --dir ui install
pnpm --dir ui run build
cargo run -p zevan-desktop
```

如需以无界面命令行模式运行网关，可执行 `cargo run -p zevan-core --bin zevan`，并可通过 `--data-dir <目录>` 或 `ZEVAN_HOME` 环境变量指定独立数据目录。完整开发环境与贡献约定见 [CONTRIBUTING.zh-CN.md](./CONTRIBUTING.zh-CN.md)。

## 核心能力

### 集中管理与项目隔离

所有上游服务统一维护在 `~/.zevan/global.json` 中，不再按项目复制配置副本。每个服务仅设置一种归属范围：**全局**、**指定项目**或**待关联**，并支持同时关联多个项目共用同一份配置与运行实例。移出服务或删除项目时，服务本体均会保留；若最后一个关联项目被移除，服务会自动转为「待关联」备用，不会暴露到全局。

接入层提供两种入口：默认 `/gateway` 按当前工作目录自动挂载对应项目的关联服务；`/gateway?project=<id>` 为强隔离入口，仅暴露目标项目关联的服务并排除全局服务，同时拦截未登记的项目 ID。

### 工具按需加载

接入多个上游后，单个会话常有数十个工具定义，全部注入会在每轮对话中占去大量上下文。新安装默认关闭「工具按需加载」，开箱直接暴露全部原生工具；需要压缩上下文时，可在「设置 → 基础运行」中开启，并按单个 MCP 服务分别处理：工具数不超过 `8` 个的服务仍直接暴露原生工具，超过 `8` 个的服务折叠为一个同名代理工具，在描述中列出该服务全部可见工具的名称与用途，模型使用时再按需加载目标工具的完整参数 Schema。

Claude Code、Codex、Antigravity、Cursor、Qoder、pi、OpenCode、Kiro CLI、Kimi 和 ZCode 已自带工具搜索，无论该开关是否开启，都会始终收到全部原生工具；其余客户端（如 Windsurf、Trae、Gemini CLI、VS Code、CodeBuddy、WorkBuddy、Cline、Zed 等）跟随全局开关。如需针对单个客户端或调试会话覆盖全局行为，可在网关地址后附加 `?tools=on-demand` 强制按服务折叠，或附加 `?tools=all` 强制暴露全部原生工具。对于被折叠的服务，还可基于近 30 天使用频率一键推荐并置顶常用工具，使其直接对 AI 可见并实时预览上下文开销，或在服务与项目工具列表中手动置顶。

### 本地进程与 Docker 托管

对于本地 `stdio` 上游，Zevan 在首次调用时按需拉起子进程，支持按全局、项目或会话策略复用，在空闲或会话结束后自动回收整个进程树。

对于监听本地端口的 HTTP/SSE 服务，Zevan 同样提供托管运行模式，覆盖本地可执行程序、Python、Node.js，以及 Docker 镜像、已有容器与 Docker Compose 编排。托管服务支持首次调用自动唤醒与空闲自动休眠，休眠后释放至 `0 MB`；侧栏「资源占用」按 `MB` 实时汇总 Zevan 本体与各活跃进程、容器的内存开销，支持单个或一键全部休眠。

### 常用控制与观测

- **首次调用自动探测**：新添加或导入的服务无需逐一手动测试连接，客户端首次请求命中未探测上游时会自动探测并将工具目录写入本地缓存。
- **前缀缓存保护**：服务休眠与唤醒不改变客户端看到的工具列表；开启「前缀缓存保护」后，对话中途的配置调整会延后至新会话生效，需要立即推送时可手动点击「同步」。
- **工具级自定义与试运行**：在「MCP 服务」与「项目管理」页可逐项启停工具、一键停用长期零调用的工具，并按全局或指定客户端覆盖工具别名与描述而不改动上游定义；列表内置单工具试运行，传入 JSON 参数即可原地验证返回且不计入调用日志。
- **实时路由、脱敏日志与多语言界面**：「总览」与项目详情页提供实时路由拓扑，呈现客户端调用流向与服务状态；「调用日志」支持按项目、客户端、服务与状态筛选，查看自动脱敏后的入参与出参并支持原地重新请求。桌面端、系统托盘与原生对话框内置 8 种语言及跟随系统模式，可在设置页或 `Ctrl+K` / `⌘K` 面板中即时切换。

## 界面预览

### MCP 服务

<p align="center">
  <img src="./images/services-tools.png" alt="单轨分组（全局 / 指定项目 / 待关联）、多项目标签、单工具上下文开销与 7 天调用统计" width="860" /><br />
  <sub>单轨分组（全局 / 指定项目 / 待关联）、多项目标签、单工具上下文开销与 7 天调用统计</sub>
</p>

### 项目管理

<p align="center">
  <img src="./images/projects-detail.png" alt="按工作区隔离项目服务、支持跨项目共用与独立接入" width="860" /><br />
  <sub>按工作区隔离项目服务、支持跨项目共用与独立接入</sub>
</p>

### 客户端接入

<p align="center">
  <img src="./images/clients-access.png" alt="按客户端签发独立令牌、路由色标、在线状态与一键接入" width="860" /><br />
  <sub>按客户端签发独立令牌、路由色标、在线状态与一键接入</sub>
</p>

### 调用日志

<p align="center">
  <img src="./images/logs-list.png" alt="多维筛选调用流水，集中记录网关内置按需加载与上游调用耗时" width="860" /><br />
  <sub>多维筛选调用流水，集中记录网关内置按需加载与上游调用耗时</sub>
</p>

### 基础设置

<p align="center">
  <img src="./images/settings-runtime.png" alt="工具按需加载开关、前缀缓存保护与调用载荷自动脱敏" width="860" /><br />
  <sub>工具按需加载开关、前缀缓存保护与调用载荷自动脱敏</sub>
</p>

## 支持的客户端

Zevan 内置 19 款主流 AI 客户端的配置适配，其中 16 款支持一键合并写入以及用户级、项目级只读扫描导入：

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

各客户端的配置文件路径、格式与字段约定均由 Zevan 自动适配，无需手动处理。「客户端接入」页同时提供可直接复制的全局规则片段，添加到 `AGENTS.md` 或 `CLAUDE.md` 后可稳定引导客户端按目录调用 `zevan__use_project` 与 `zevan__call_tool`。

## 安全与兼容

### 安全边界

| 风险点 | 处理方式 |
| --- | --- |
| **令牌越权** | 入口令牌仅能访问 `/gateway`；管理接口 `/api/v1/*` 要求独立的管理令牌，且仅通过请求头传递，不出现在 URL 参数或日志中。 |
| **非本机与跨站请求** | 网关仅绑定本机回环地址 `127.0.0.1`，所有请求均经过 `Host` 与 `Origin` 校验。 |
| **跨项目与跨客户端越权** | `/gateway` 按目录挂载项目工具，`/gateway?project=<id>` 强隔离单项目并拦截未登记 ID；每个上游均可按「全部可见」或「指定可见」配置客户端白名单。 |
| **凭据泄露与展示污染** | 调用载荷、运行日志与默认导出的配置包自动脱敏凭据；备注、路由色标等纯展示字段不进入 MCP 协议响应。 |

本地配置、SQLite 数据库 `zevan.db`、配置快照与日志默认存放在 `~/.zevan/`，可通过 `ZEVAN_HOME` 环境变量更改存储路径。卸载前可先在「配置快照」中一键回退客户端配置，随后删除数据目录即可完成清理。

### 平台与协议

| 平台 | 支持架构 | 发行格式 | 说明 |
| --- | --- | --- | --- |
| Windows | x64 / ARM64 | NSIS 安装包（`-setup.exe`）、单文件便携版（`-portable.exe`） | 桌面端依赖系统 WebView2 运行时 |
| macOS | Apple Silicon / Intel | `.dmg` | 原生 WebKit，支持签名校验的应用内更新 |
| Linux | x64 / ARM64 | `.deb`、`.rpm`、单文件 `.AppImage` | 桌面端依赖系统 WebKitGTK 与托盘运行库 |

网关对外提供纯 HTTP MCP 入口，兼容 MCP `2025-03-26` 与 `2026-07-28`；上游支持 `stdio`、Streamable HTTP 与旧版 HTTP+SSE。`/gateway` 入口参数、内置元工具语义、`config.json` / `global.json` 字段及 `zevan` 命令行参数属于稳定接口，结构演进通过自动迁移处理并在 [CHANGELOG.md](../CHANGELOG.md) 中说明；`/api/v1/*` 仅供内置管理界面使用，可能随版本调整。

Zevan 定位为单用户本机 MCP 网关，现阶段不支持局域网或公网远程部署、多租户账号体系、非 MCP 协议代理及 MCP 服务市场。

## 参与贡献

Bug 报告与功能建议请通过 [GitHub Issues](https://github.com/lumeyore/zevan/issues) 提交，附带日志或配置前请移除令牌与本机路径信息；安全漏洞请遵循 [SECURITY.md](../SECURITY.md) 私密披露。参与代码或文档贡献请阅读 [CONTRIBUTING.zh-CN.md](./CONTRIBUTING.zh-CN.md)，版本变更记录见 [CHANGELOG.md](../CHANGELOG.md)。

本项目基于 [MIT License](../LICENSE) 开源，第三方组件许可声明见 [THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md)。
