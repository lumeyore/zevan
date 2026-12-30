# Changelog / 变更日志

All notable changes to Zevan are documented in this file. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and versioning follows [Semantic Versioning](https://semver.org/).

本文件记录 Zevan 的所有重要变更。格式遵循 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，版本号遵循 [语义化版本](https://semver.org/lang/zh-CN/)。

## [0.3.0] - 2026-12-30

### Added

- Added unified Skills management with a central library, local client scanning, duplicate grouping, symlink adoption into the shared directory, batch installation across clients and projects, local notes and tags, and per-skill version history with diffing and rollback.
- Added MCP and Skill marketplaces with 9 built-in sources, category icon strips for filterable catalogs, popularity counts, read-only skill file previews without writing to disk, and custom catalog source management.
- Added the Call Statistics tab on Overview with 24h, 7d, and 30d call volume charts, Top 5 rankings across services, tools, and clients, and an MCP context distribution donut chart.
- Added the bundled `zevan` CLI tool with optional PATH registration from Settings and the Windows installer, plus built-in `zevan-cli` skill installation and syncing.
- Added encrypted remote snapshot backup for WebDAV, S3-compatible storage, and GitHub private repositories with optional client-side encryption, debounced auto-backup on change, scheduled sync, and configurable upload and per-skill size limits.
- Added four orthogonal UI color styles—Minimal Mono as the default alongside Teal, Ocean Blue, and Indigo—with independent chart palettes and live memory threshold indicators.

### Improved

- Refreshed the desktop and embedded web console onto a flat opaque shell with borderless surfaces, flat single-layer MCP cards, palette-aware horizontal mist gradients on Skill and Project cards, synchronized single-frame theme switching, and the H1 refracted-lightning icon with adaptive Windows light and dark tray icons.
- Upgraded skill history storage while keeping existing snapshots readable, noting that older Zevan releases open upgraded data read-only and original bytes already lost from earlier snapshots cannot be reconstructed.

### Fixed

- Preserved the original bytes of large text files in skill history, distinguishing LF and CRLF variants so restoring a snapshot writes back the selected version's exact bytes.
- Detected concurrent edits and file deletions when saving a skill draft, kept the draft in the editor, and required renewed confirmation if the file changed again while the overwrite dialog was open.
- Protected Git-tracked skill copies during project installation and removal on Windows, including directory names differing only in letter case.
- Restored skill files, installation records, and Git exclude entries when installation, uninstallation, project relocation, or project deletion failed so operations can be retried cleanly.
- Rebuilt managed skill links after backup overwrite renamed a skill directory, rejected duplicate skill IDs differing only in letter case, and preserved recovery files when an import rollback could not finish.
- Fixed slow reopening after exiting from the tray or hiding the window, prevented relaunch requests sent during exit from being dropped, and avoided initial-load stalls with large history data.
- Fixed an issue where the UI could still report sessions pending sync after a manual sync had completed.

### 新增

- 新增统一技能管理能力，支持中央技能库、本机客户端扫描与同名去重、共享目录软链接纳管、跨客户端与项目批量安装、本地备注与标签，以及带差异对比和回退的版本历史。
- 新增 MCP 与技能市场，内置 9 个数据源，支持分类图标筛选、热度统计、免落盘技能文件预览以及自定义数据源管理。
- 总览页新增调用统计视图，提供 24 小时、7 天与 30 天调用趋势图、按服务/工具/客户端维度的 Top 5 排行，以及 MCP 上下文分布环形图。
- 新增随安装包分发的 `zevan` 命令行工具，支持在设置页或 Windows 安装过程中加入 PATH，并提供内置 `zevan-cli` 技能的多目标安装与同步。
- 新增支持可选端到端加密的远程快照备份，覆盖 WebDAV、S3 兼容存储与 GitHub 私有仓库，提供变更后自动备份、定时备份以及上传体积上限和超大技能跳过控制。
- 新增四套独立于亮暗模式的配色风格（默认极简黑白，可选青绿、海蓝与靛紫），图表配色与侧栏内存阈值颜色保持独立解耦。

### 改进

- 界面更新为纯平不透明外框与无阴影卡片层级，MCP 卡片收拢为单层平铺样式，技能与项目卡片支持柔和横向渐变，主题切换改为同帧同步，并更新 H1 折光闪电品牌图标及适配深浅任务栏的 Windows 托盘图标。
- 升级技能历史存储并兼容读取已有记录；旧版本 Zevan 访问升级后的数据时采用只读模式，旧快照中已经丢失的原始字节无法重建。

### 错误修复

- 修复技能历史中大文本文件的原始字节保存问题，区分归一化内容相同的 LF 与 CRLF 文件，恢复版本时写回所选快照的字节。
- 修复保存技能草稿时的跨窗口覆盖问题，检测其他窗口的修改和文件删除并保留草稿，覆盖确认框打开后文件再次变化时要求重新确认。
- 修复 Windows 项目技能安装与移除对 Git 已跟踪副本的保护，覆盖目录名仅字母大小写不同的情况。
- 修复技能安装、卸载、项目目录迁移或项目删除失败后的状态恢复，还原技能文件、安装记录和 Git 忽略条目，使操作可以一致地重试。
- 修复备份覆盖改变技能目录名后受管理链接失效的问题，拒绝仅字母大小写不同的重复技能 ID，并在导入回滚未能完成时保留恢复文件。
- 修复从托盘退出或隐藏窗口后再次打开响应慢、退出期间重开请求可能丢失的问题，并避免大量历史数据下的首屏加载卡顿。
- 修复手动同步完成后，界面仍可能提示有会话待同步的问题。

## [0.2.4] - 2026-12-11

### Changed

- Updated automatic project routing instructions and the client global rule snippet so clients mount registered project tools automatically on the first turn when entering a registered workspace.

### Fixed

- Fixed an issue under prefix cache protection where new sessions could inherit a previous session's frozen tool snapshot and expose disabled services or miss newly added ones, and tightened multi-session isolation.

### 改进

- 优化自动项目路由提示与客户端全局规则片段，进入已登记项目目录时默认在首轮自动挂载项目工具。

### 错误修复

- 修复开启前缀缓存保护时，新会话可能继承旧会话冻结工具快照导致显示已禁用服务或遗漏新增服务的问题，并收紧多会话隔离。

## [0.2.3] - 2026-12-10

### Added

- **One-click pinning for frequently used tools**: Pin frequently called tools from folded services—globally in Settings or per project under Available Tools—so they stay unfolded and immediately callable without drifting mid-session. The pinning dialog recommends up to 15 frequent tools based on 30-day usage with a live preview of call coverage, exposed tool count, and estimated initial context tokens, alongside row-level pin buttons on individual tools.
- **Pre-call argument validation**: Validate tool arguments against the upstream JSON Schema before forwarding a folded call, returning the failing field paths together with the full parameter schema so agents can fix bad parameters in a single retry.
- **Per-client on-demand override and usage reset**: Append `?tools=on-demand` to any gateway URL to turn on on-demand tool loading for that client alone. Call frequency statistics are stored separately from call log details, so clearing logs keeps your 30-day tool recommendations intact unless you opt in to reset usage stats in the clear dialog.

### Changed

- **Per-server on-demand tool loading**: Renamed "On-demand tool discovery" to **On-demand tool loading** and changed the default to off for new installs while keeping existing enabled setups on. When enabled, services with up to 8 tools stay directly available, and larger services fold into a single proxy tool named after the service—listing all tool short names, compact parameter signatures, short descriptions, and read/write hints—while removing `zevan__find_tools` and keeping `zevan__call_tool` as a fallback.
- **Automatic full tool lists for built-in tool-search clients**: The 10 clients with built-in MCP tool search—Claude Code, Codex, Antigravity, Cursor, Qoder, pi, OpenCode, Kiro CLI, Kimi, and ZCode—always receive all native tools automatically regardless of the global switch unless `?tools=on-demand` is explicitly appended to the URL.
- **Accurate context token estimates**: Token estimates across Overview, MCP Services, and Projects now match the tools actually exposed—accounting for folded service entries, pinned tools, and full exposure when previewing built-in tool-search clients—with hover notes explaining the calculation.
- **Streamlined desktop interface and clearer copy**: Removed redundant status banners, duplicate counts, and decorative headers across Client Access, Overview, MCP Services, Projects, Settings, Call Logs, and Config Import; simplified Client Access color identifiers to compact color dots, compacted the service runtime bar into a single row, rebalanced Call Log columns, and replaced stiff developer jargon with plain terminology across all 8 languages.

### Fixed

- **CJK text clipping on Windows**: Fixed vertical text clipping on compact segmented controls, filter chips, badges, font previews, and sidebar resource rows where tight line-heights cut off the bottom of Chinese, Japanese, and Korean glyphs.
- **Pinning and settings consistency**: Fixed stale settings cache revisions after saving global pinned tools, prevented the pinning dialog from dropping saved pins belonging to disabled or unprobed services, excluded `alwaysLoad` tools from folding thresholds and row pin buttons, and filtered unbound services out of project-level pinned lists.
- **Gateway error clarity and client identity parity**: Prefixed gateway-side validation, routing, permission, and upstream-connection errors clearly while passing real upstream tool errors through unchanged, preserved client handshake identity when switching projects via `zevan__use_project`, and normalized `?clientId=` lookups consistently across service list, detail, and preview views.

### 新增

- **常用工具一键置顶**：支持在设置页全局配置或项目「可用工具」中置顶折叠服务里的常用工具，置顶后不会被折叠，也不会在对话中途变动。置顶弹窗按近 30 天使用频率自动推荐最多 15 个工具，实时预览调用覆盖率、初始暴露工具数和预计初始上下文占用，也支持在工具列表里逐条微调。
- **调用前参数校验**：调用折叠服务中的工具前，网关先按上游参数定义做本地校验，传错时直接返回出错字段路径和完整参数定义，方便客户端一次修正重调。
- **单客户端强制按需与频次统计解耦**：网关地址新增 `?tools=on-demand` 参数，可单独为某个客户端开启按需加载；近 30 天工具使用频次与调用日志明细分开保存，清空日志默认不会丢失推荐依据，需要时可在清空弹窗里勾选一并重置。

### 改进

- **按服务折叠的工具按需加载**：功能名称统一为「工具按需加载」，新安装默认关闭，存量已开启配置升级后保持不变。开启后，8 个工具以内的服务保持直接可用，超过 8 个工具的服务折叠为与服务同名的单个代理工具，目录列出全部工具名、紧凑参数签名、用途短句与读写标记，需要时再批量拉取完整参数定义；同时移除 `zevan__find_tools`，保留 `zevan__call_tool` 作为兜底入口。
- **自带工具搜索的客户端始终返回全部工具**：Claude Code、Codex、Antigravity、Cursor、Qoder、pi、OpenCode、Kiro CLI、Kimi 和 ZCode 这 10 款默认支持按需搜索 MCP 工具的客户端，无论开关是否开启都会自动收到全部原生工具；如需刻意强制折叠，可在接入地址后加上 `?tools=on-demand`。
- **上下文 Token 估算对齐实际下发**：总览、MCP 服务和项目管理页的 Token 估算改为按当前实际暴露的工具统计，区分折叠代理目录、已置顶工具以及自带工具搜索客户端的全量视角，并在悬停提示中说明口径。
- **全站界面减法与 8 语种文案精简**：去掉客户端接入、总览、MCP 服务、项目管理、设置、调用日志和配置导入页的多余提示条、重复计数与装饰标题；客户端接入色标收拢为纯色小圆点，服务详情运行栏压缩为单行，调整调用日志列宽比例，并统一替换 8 语种界面中的生硬开发术语。

### 错误修复

- **修复 Windows 下中文文字裁切**：修复生效范围分段控件、筛选标签、状态徽章、字体预览和侧栏资源行在紧凑行高下截断中日韩字符底部的问题。
- **修复置顶与设置同步边界问题**：修复全局置顶后立刻修改设置触发版本冲突的问题，避免置顶弹窗保存时误删已停用或尚未探测服务的旧置顶，修正含 `alwaysLoad` 工具的服务在临界数量下的折叠判断，并自动过滤已解绑项目服务的残留置顶项。
- **修复网关错误标识与客户端身份解析一致性**：网关侧校验、路由、权限和上游连接错误统一带明确分类前缀，上游工具自身报错原样透传；修复通过 `zevan__use_project` 切换项目时丢失客户端握手名称的问题，以及服务列表、详情与预览接口解析 `?clientId=` 口径不一致的问题。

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
