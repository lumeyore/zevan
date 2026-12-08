# Changelog / 变更日志

All notable changes to Zevan are documented in this file. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and versioning follows [Semantic Versioning](https://semver.org/).

本文件记录 Zevan 的所有重要变更。格式遵循 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，版本号遵循 [语义化版本](https://semver.org/lang/zh-CN/)。

## [0.2.1] - 2026-12-08

### Added

- Full 8-language support for English, Simplified Chinese, Traditional Chinese, Japanese, Korean, German, French, and Spanish across the management UI, system tray menus, native dialogs, and port conflict diagnostics.
- Follow-system language detection on startup with instant switching in Settings and the command palette without reloading.
- Multilingual README documentation alongside English collaborator guides and bilingual English and Chinese contributing, security, and changelog documents.

### Changed

- Unified built-in MCP instructions, client prompt guidance, CLI help, runtime logs, and repository-wide code comments on concise English.

### Fixed

- Fixed a race under prefix cache protection where concurrent config reloads and upstream probes could leave pending tool update state out of sync.
- Fixed concurrent configuration saves overwriting each other, and added safe fallback to the system language when local config contains an unrecognized language value.

### 新增

- 管理台与桌面壳新增 8 种语言支持，覆盖英语、简体中文、繁体中文、日语、韩语、德语、法语和西班牙语，同步涵盖系统托盘菜单、原生对话框和端口冲突诊断页。
- 支持启动时跟随系统语言，并在设置页与命令面板中即时切换界面语言，无需刷新重载。
- 新增多语言 README 文档，提供英文协作规范以及中英双语贡献指南、安全策略与变更日志。

### 改进

- 统一内置 MCP 指引、客户端提示规则、命令行帮助、运行日志及全仓代码注释为简洁英文。

### 错误修复

- 修复开启前缀缓存保护时，配置重载与上游探活并发执行可能导致待同步工具状态错乱的问题。
- 修复多处同时保存配置可能互相覆盖的问题，并在本地配置出现未知语言值时自动回退为跟随系统。

## [0.2.0] - 2026-12-07

### Added

- Managed local HTTP/SSE services for native binaries, Node.js, Python, Docker images, existing containers, and Compose stacks, with on-demand wake, automatic idle sleep, and runtime logs.
- Sidebar resource usage panel summarizing memory consumption across the gateway and active services, with single-service and sleep-all controls.
- Prefix cache protection toggle that defers mid-conversation tool list updates and supports manual syncing for active sessions when needed.
- Per-tool token estimation and customization, allowing global or per-client tool aliases and descriptions without modifying upstream configs.
- Inline tool customization and single-tool test runs directly from the Projects page.
- Collapsible left navigation sidebar with keyboard shortcuts, plus a top bar showing gateway status and one-click gateway URL copy.
- Dual-architecture release packages for Windows, macOS, and Linux, including standalone Windows portable executables and Linux AppImages.

### Changed

- Automatic startup schema migration for local configuration files and SQLite databases without rebuilding existing data.
- Unified tool counts, token estimates, and unconnected states across Overview, Services, and Projects for consistent status reporting.
- Improved managed service preflight checks and configuration change detection without echoing sensitive host environment variables.
- Narrowed offline service recheck scope and throttled background polling while the window is hidden to reduce resource overhead.

### Fixed

- Fixed Windows batch command launch failures on paths containing spaces and hardened special-character escaping.
- Fixed managed service startup cancellation before sleep and prevented lingering child processes or containers on stop.
- Fixed abnormal memory usage from oversized single log lines, out-of-order concurrent log fetches, and clearing active runtime logs on Windows.
- Fixed stale drafts when switching tool customization dialogs and visibility popovers closing unexpectedly during background refreshes.
- Upgraded `serde_json` to address an upstream security advisory.

### 新增

- 支持全托管本地 HTTP/SSE 服务，覆盖本地程序、Node.js、Python 以及 Docker 镜像、已有容器和 Compose 编排，按需唤醒、空闲自动休眠，并可查看运行日志。
- 侧栏新增资源占用面板，汇总网关与各运行服务的内存开销，支持单个或一键全部休眠。
- 新增前缀缓存保护开关，开启后对话中途暂不推送工具列表变动，需要时可手动同步在线会话。
- 新增工具 Token 估算与自定义，可按全部默认或指定客户端调整工具别名和描述，不改动上游配置。
- 项目管理页的暴露工具支持就地自定义与单工具试运行。
- 升级左侧可折叠导航栏与快捷键跳转，顶栏可直接查看状态并一键复制网关地址。
- 提供 Windows、macOS、Linux 三平台双架构安装包，以及 Windows 单文件便携版和 Linux AppImage。

### 改进

- 本地配置文件与数据库支持启动时自动迁移升级，现有配置和历史数据无需重建。
- 统一总览、服务列表与项目管理的工具计数、Token 估算和待连接状态口径，服务状态展示更一致。
- 优化托管服务环境预检与配置变更检测，预检时不再回显宿主机敏感环境变量。
- 优化离线服务重检范围与窗口隐藏时的后台轮询调度，减少不必要的资源占用。

### 错误修复

- 修复 Windows 下批处理命令路径含空格时启动失败及特殊字符转义风险。
- 修复托管服务启动过程中无法立即取消休眠，以及停止时可能残留子进程或容器的问题。
- 修复服务运行日志超长单行占用异常、并发拉取乱序以及 Windows 下运行态清空日志不生效的问题。
- 修复切换自定义工具弹窗残留旧草稿、编辑可见性浮层被后台刷新意外关闭等问题。
- 升级 `serde_json` 依赖以修复上游安全公告。

## [0.1.0] - 2026-12-04

### Added

- Local unified MCP gateway desktop app listening strictly on `127.0.0.1`, centrally managing `stdio`, Streamable HTTP, and legacy HTTP+SSE upstream servers.
- Default `/gateway` endpoint with automatic workspace-based project tool routing, plus explicit single-project isolation via `/gateway?project=<id>`.
- Built-in config scanning and import for 19 popular AI clients, one-click merged onboarding, and diffable rollback snapshots.
- Per-client entry tokens, per-service client visibility allowlists, and automatic credential redaction.
- Live tool routing canvas on the Overview and Project detail pages visualizing client connections, server states, and call flows.
- Two-way form and single-server JSON editing in server details, connection tests, single-tool test runs, read-only and mutating annotations, and custom category icons.
- Multi-dimensional call log filtering, wide-screen split detail inspector, redacted payload viewing, in-place replay, and arrow-key navigation.
- Desktop shell with system tray residency, startup port conflict diagnostics, system font and light/dark theme switching, config bundle import/export, and signed in-app updates.

### 新增

- 本机统一 MCP 网关桌面端，仅监听 `127.0.0.1`，集中托管 `stdio`、Streamable HTTP 与旧版 HTTP+SSE 上游服务。
- 默认 `/gateway` 入口支持按工作区目录自动按需路由项目专属工具，并支持 `/gateway?project=<id>` 显式单项目入口。
- 内置 19 款主流 AI 客户端配置扫描导入、一键合并接入及可对比回退的配置快照。
- 支持为不同客户端分配独立入口令牌，并按服务配置客户端可见白名单与凭据自动脱敏。
- 总览与项目详情页提供实时工具路由画布，直观展示客户端连线、服务状态与调用流向。
- 服务详情支持表单与单服务 JSON 双向编辑、连接测试、单工具试运行、只读/修改标注及自定义分类图标。
- 调用日志支持多维组合筛选、宽屏详情分栏、脱敏载荷查看、原地重放与方向键连续切换。
- 桌面端支持系统托盘常驻、启动端口冲突诊断、系统字体与亮暗主题切换、配置包导入导出及应用内签名更新。
