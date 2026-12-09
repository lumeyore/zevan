# Changelog / 变更日志

All notable changes to Zevan are documented in this file. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and versioning follows [Semantic Versioning](https://semver.org/).

本文件记录 Zevan 的所有重要变更。格式遵循 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，版本号遵循 [语义化版本](https://semver.org/lang/zh-CN/)。

## [0.2.2] - 2026-12-09

### Added

- Consolidated upstream services into `global.json` instead of duplicating configs per project. Each service uses one scope—Global, Selected projects, or Unbound—and can share a single config and runtime instance across multiple projects, with automatic startup migration from earlier configs.
- Enabled **On-demand tool discovery** for all clients by default: when visible tools in a session exceed `10`, the gateway folds them into `zevan__use_project`, `zevan__find_tools`, and `zevan__call_tool` to avoid injecting oversized tool schemas up front. Append `?tools=all` to a gateway URL to expose full tool lists, or toggle the option under Settings → Core Runtime.
- Added automatic upstream probing on the first client request for newly added or imported services, caching tool catalogs locally without requiring manual test runs first.

### Changed

- Streamlined Services, Projects, and Overview workflows: assign multiple projects to a service, link existing services directly within a project, and view routing topology grouped by scope. Removing a service from its last project—or deleting a project—moves it cleanly to Unbound rather than exposing it globally.
- Simplified the Import Config filter bar by grouping clients with no external MCP config or only connected to Zevan under `N other clients with nothing to import`, with the client list shown on hover.
- Hardened paginated `tools/list` fetching so stalled cursor loops or partial pagination errors stop safely while preserving tools collected from earlier pages.

### Fixed

- Fixed tool override conflict checks and catalog lookups for services shared across projects, prevented project route updates from overwriting existing service scopes, and ensured managed services stop cleanly and clear Overview error counts when moved to Unbound.
- Fixed race conditions in automatic upstream probing so slower responses cannot overwrite newer catalogs, hung upstreams time out cleanly, and saved config updates re-enable probing right away; skipped probing unmounted project services and manually stopped managed services.
- Fixed confirmation dialog behavior, popover overlap, and keyboard focus handling across the Services, Projects, Overview, and Import pages.

### 新增

- 所有上游服务统一收拢到 `global.json` 集中管理，不再按项目重复配置。服务可在「全局」「指定项目」「未关联」之间切换，并支持多项目共用同一套配置与运行实例；旧版配置会在启动时自动迁移，无需手动重建。
- 面向所有客户端默认开启「工具按需发现」：当会话可见工具超过 `10` 个时，网关会自动折叠为 `zevan__use_project`、`zevan__find_tools` 和 `zevan__call_tool` 三个入口按需查找调用，避免一上来把大量工具定义全塞进上下文；需要完整列表时可在网关地址后加 `?tools=all`，或在设置页「基础运行」中关闭。
- 新添加或导入的服务在首次收到客户端请求时会自动探测连接并缓存工具目录，不用提前逐个手动测试即可直接使用。

### 改进

- 优化服务管理、项目管理与总览页的关联交互：可直接为服务多选关联项目或在项目详情中批量勾选已有服务，总览拓扑按归属范围分组展示；将服务移出最后一个关联项目或删除项目时，服务本体会自动转入「未关联」备用，不会误暴露到全局。
- 简化配置导入页筛选栏，将未配置外部 MCP 或仅接入 Zevan 的客户端收拢为「另有 N 端无可导入项」，悬停即可查看具体客户端名单。
- 优化工具列表的分页拉取容错：遇到异常游标或后续分页失败时会自动停止并保留前面已获取的工具，避免整份工具目录丢失。

### 错误修复

- 修复多项目共用服务时工具自定义重名校验和目录查找异常，以及编辑项目关联时服务归属范围被意外改变的问题；服务转为「未关联」时会自动停止托管进程并移出总览异常统计。
- 修复首次自动探测中的并发竞态问题：避免慢请求覆盖较新结果、上游无响应时按时超时退出，保存配置后也能立即重新探测；同时不再误探测未关联当前项目的服务和已手动停止的托管服务。
- 修复服务、项目、总览与导入页面中的确认弹窗交互、浮层遮挡与焦点切换问题。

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
