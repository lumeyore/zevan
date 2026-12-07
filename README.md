<div align="center">

# <img src="apps/zevan-desktop/icons/128x128.png" alt="Zevan" width="32" height="32" align="absmiddle" />&nbsp; Zevan

**面向多 Agent 的桌面 MCP 网关。**

将分散在 Claude Code、Cursor、Codex 等客户端的 MCP 服务统一管理，一处配置多端共享。

<p>
  <img src="https://img.shields.io/badge/version-v0.2.0--rc0-4d6bfe" alt="version">
  <a href="./LICENSE"><img src="https://img.shields.io/badge/License-MIT-yellow.svg" alt="license"></a>
  <a href="#兼容性"><img src="https://img.shields.io/badge/Platform-Windows%20%7C%20macOS%20%7C%20Linux-4d6bfe" alt="platform"></a>
  <a href="#兼容性"><img src="https://img.shields.io/badge/MCP-2025--03--26%20%7C%202026--07--28-339933" alt="MCP"></a>
  <a href="https://linux.do/"><img src="https://img.shields.io/badge/LINUX-DO-FFB003.svg" alt="LINUX DO"></a>
</p>

<a href="#界面预览">界面预览</a> · <a href="#安装">安装</a> · <a href="#支持的客户端">支持的客户端</a> · <a href="#安全">安全</a> · <a href="#兼容性">兼容性</a>

<img src="docs/images/overview-light.png" alt="总览 · 实时路由与托管状态" />

</div>

---

## Zevan 解决什么问题？

不同 Agent 的 MCP 配置各自独立，每次新增或调整服务都要在各个 Agent 中重复修改；同时，多数 Agent 的 MCP 配置默认在所有会话间共享，某个项目专用的 MCP 也会被其他项目会话加载，占用上下文窗口。

Zevan 在本机提供统一的 MCP 网关入口，各 Agent 只需接入一次，服务在一处维护即可多端共享。网关按当前项目隔离上游服务，自动发现并路由当前项目所需的工具，避免无关工具进入其他会话。

![Zevan 架构图](./docs/images/architecture.png)

## 为什么用 Zevan

- **只维护一份上游配置。** 各类上游服务统一在桌面管理台增删改与启停，客户端只需保留一条指向本机网关的配置，保存后立即生效。
- **按项目按需加载工具。** 默认入口初始仅暴露全局工具和已登记项目索引，进入对应工作区后再按需挂载项目专属工具，无关工具不进入模型上下文。
- **按需拉起并自动回收进程。** 本地 `stdio` 上游在首次调用时才启动子进程，支持按全局、项目或会话策略复用，空闲或会话结束后回收进程树。
- **托管本地服务，用时唤醒、闲时休眠。** 本地程序、Python、Node.js 以及 Docker（镜像托管、已有容器、Compose 编排）提供的 HTTP/SSE 服务也能交给 Zevan 管理，首次调用时自动启动，空闲后休眠释放内存；侧栏「资源占用」汇总 Zevan 与各服务的内存，可单个或全部休眠。
- **支持一键接入主流 Agent 且保留 MCP 配置历史快照。** 按客户端方言合并写入 `zevan` 条目，写入前自动备份原配置文件，可随时在「配置快照」对比并一键回退。→ [支持的客户端](#支持的客户端)
- **按客户端区分令牌与可见范围。** 为不同客户端分别生成入口令牌，既能在拓扑和日志中区分来源，也可按白名单限定上游仅对指定客户端可见。→ [安全](#安全)
- **实时可视化工具路由链路。** 总览与项目页通过动态连线直观呈现各客户端连向哪些全局或项目上游、正在调用哪项工具，路由去向与在线状态一目了然。
- **Rust 原生，常驻也轻。** 网关核心用 Rust 编写，桌面端基于 Tauri 2，占用内存极低。
- **不打乱模型的前缀缓存。** 服务休眠和唤醒不会改变客户端看到的工具列表；开启「前缀缓存保护」后，对话中途的配置改动也会等到新会话再生效，减少缓存失效带来的额外开销。

## 界面预览

<table>
  <tr>
    <td width="50%" align="center">
      <img src="docs/images/overview-light.png" alt="总览 · 实时路由与托管状态" /><br />
      <sub>总览 · 实时路由与托管状态</sub>
    </td>
    <td width="50%" align="center">
      <img src="docs/images/overview-dark.png" alt="总览 · 深色主题" /><br />
      <sub>总览 · 深色主题</sub>
    </td>
  </tr>
</table>

<details>
<summary>展开查看更多功能界面截图</summary>

#### 总览浮层

<table>
  <tr>
    <td width="50%" align="center">
      <img src="docs/images/overview-context.png" alt="当前上下文 Token 拆解：全局常驻与项目按需" /><br />
      <sub>当前上下文 Token 拆解：全局常驻与项目按需</sub>
    </td>
    <td width="50%" align="center">
      <img src="docs/images/overview-resource.png" alt="侧栏资源占用明细与一键休眠" /><br />
      <sub>侧栏资源占用明细与一键休眠</sub>
    </td>
  </tr>
</table>

#### MCP 服务

<table>
  <tr>
    <td width="50%" align="center">
      <img src="docs/images/services-tools.png" alt="工具级 Token 估算、7 天调用与停用零调用" /><br />
      <sub>工具级 Token 估算、7 天调用与停用零调用</sub>
    </td>
    <td width="50%" align="center">
      <img src="docs/images/services-managed.png" alt="Docker Compose 托管与按需休眠策略" /><br />
      <sub>Docker Compose 托管与按需休眠策略</sub>
    </td>
  </tr>
  <tr>
    <td colspan="2" align="center">
      <img src="docs/images/services-add-managed.png" alt="添加服务与本机进程或容器托管配置" width="50%" /><br />
      <sub>添加服务与本机进程或容器托管配置</sub>
    </td>
  </tr>
</table>

#### 项目管理

<table>
  <tr>
    <td width="50%" align="center">
      <img src="docs/images/projects-list.png" alt="多项目卡片与活跃会话状态" /><br />
      <sub>多项目卡片与活跃会话状态</sub>
    </td>
    <td width="50%" align="center">
      <img src="docs/images/projects-detail.png" alt="项目专属服务与独立接入" /><br />
      <sub>项目专属服务与独立接入</sub>
    </td>
  </tr>
  <tr>
    <td colspan="2" align="center">
      <img src="docs/images/projects-routing.png" alt="项目实时路由与跨项目隔离" width="50%" /><br />
      <sub>项目实时路由与跨项目隔离</sub>
    </td>
  </tr>
</table>

#### 客户端接入与历史快照

<table>
  <tr>
    <td width="50%" align="center">
      <img src="docs/images/clients-access.png" alt="多端令牌、路由色标与可见范围" /><br />
      <sub>多端令牌、路由色标与可见范围</sub>
    </td>
    <td width="50%" align="center">
      <img src="docs/images/clients-setup-diff.png" alt="一键接入配置预检与完整 Diff" /><br />
      <sub>一键接入配置预检与完整 Diff</sub>
    </td>
  </tr>
  <tr>
    <td colspan="2" align="center">
      <img src="docs/images/clients-snapshots.png" alt="历史配置快照对比与一键回退" width="50%" /><br />
      <sub>历史配置快照对比与一键回退</sub>
    </td>
  </tr>
</table>

#### 配置导入

<table>
  <tr>
    <td width="50%" align="center">
      <img src="docs/images/import-supported.png" alt="19 款主流 AI 客户端自动识别" /><br />
      <sub>19 款主流 AI 客户端自动识别</sub>
    </td>
    <td width="50%" align="center">
      <img src="docs/images/import-scan-diff.png" alt="只读扫描去重合并与多端差异 Diff" /><br />
      <sub>只读扫描去重合并与多端差异 Diff</sub>
    </td>
  </tr>
</table>

#### 调用日志

<table>
  <tr>
    <td width="50%" align="center">
      <img src="docs/images/logs-list.png" alt="多维筛选与实时调用流水" /><br />
      <sub>多维筛选与实时调用流水</sub>
    </td>
    <td width="50%" align="center">
      <img src="docs/images/logs-inspector.png" alt="脱敏详情检查器与原地重新请求" /><br />
      <sub>脱敏详情检查器与原地重新请求</sub>
    </td>
  </tr>
</table>

#### 设置与快捷导航

<table>
  <tr>
    <td width="50%" align="center">
      <img src="docs/images/settings-runtime.png" alt="基础运行、自动脱敏与前缀缓存保护" /><br />
      <sub>基础运行、自动脱敏与前缀缓存保护</sub>
    </td>
    <td width="50%" align="center">
      <img src="docs/images/command-palette-dark.png" alt="Ctrl+K 全局快速跳转面板" /><br />
      <sub>Ctrl+K 全局快速跳转面板</sub>
    </td>
  </tr>
</table>

</details>

## 支持的客户端


| 客户端              | 一键接入  | 配置扫描导入 |
| ---------------- | ----- | ------ |
| Claude Code      | ✓     | ✓      |
| Codex            | ✓     | ✓      |
| Cursor           | ✓     | ✓      |
| Antigravity      | ✓     | ✓      |
| VS Code          | ✓     | ✓      |
| Windsurf         | ✓     | ✓      |
| Trae / Trae CN   | ✓     | ✓      |
| Gemini CLI       | ✓     | ✓      |
| OpenCode         | ✓     | ✓      |
| ZCode            | ✓     | ✓      |
| Qoder            | ✓     | ✓      |
| WorkBuddy        | ✓     | ✓      |
| CodeBuddy        | ✓     | ✓      |
| Kiro CLI         | ✓     | ✓      |
| Kimi Code        | ✓     | ✓      |
| Pi               | ✓     | ✓      |
| DeepSeek Harness | 仅配置片段 | 仅项目级   |
| Cline            | 仅配置片段 | —      |
| Zed              | 仅配置片段 | —      |


字段格式差异由应用按客户端自动生成，其中 Antigravity、Windsurf 使用 `serverUrl`。

## 其他能力


| 能力                  | 说明                                                                                                           |
| ------------------- | ------------------------------------------------------------------------------------------------------------ |
| **连接测试与工具试运行**      | 保存配置前可先测试连通并拉取工具列表；在工具列表中可直接传入 JSON 参数试运行，结果不计入日志与统计。                                                        |
| **调用日志与审计排查**       | 支持按客户端、服务、状态等条件筛选历史调用，查看耗时、报错以及脱敏后的入参与返回结果，并可原地重放。                                                           |
| **远程探活与离线复检**       | 自动检测全局和活跃项目的远程服务状态；服务离线后在后台定时重试，也可手动一键复检。                                                                    |
| **按需加载路由规则**        | 「客户端接入」页提供现成的客户端 Prompt 规则，复制到 `AGENTS.md` 或 `CLAUDE.md` 后，即可稳定触发 `zevan__use_project` 与 `zevan__call_tool`。 |
| **配置迁移与应用内更新**      | 支持导出已脱敏的配置包，导入前可先预览差异；桌面端可自动检测新版本，校验签名后直接下载升级。                                                               |
| **工具 Token 估算与自定义** | 估算每个服务和工具占用的上下文 Token；可按默认或指定客户端自定义工具别名与描述，不改动上游定义。                                                          |
| **前缀缓存保护**          | 开启后对话中途不再推送工具列表变更，减少模型前缀缓存失效，需要时手动同步。                                                                        |


## 安装

前往 [GitHub Releases](https://github.com/lumeyore/zevan/releases) 下载对应平台的发行包运行即可：Windows 提供 x64 / ARM64 的 NSIS 安装包与单文件便携版，macOS 提供 Apple Silicon / Intel `.dmg`，Linux 提供 x64 / ARM64 的 `.deb`、`.rpm` 与单文件 `.AppImage`。网关默认监听 `http://127.0.0.1:18765/gateway`，首次启动后在「配置导入」扫描本机配置或在「MCP 服务」手动添加，再到「客户端接入」生成令牌并点击「一键接入」。

如需手动写入，可在「客户端接入 → 查看配置片段」按客户端直接复制；以下为通用 JSON 示例，Antigravity 与 Windsurf 需将 `url` 改为 `serverUrl`：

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

### 从源码构建

```powershell
pnpm --dir ui install
pnpm --dir ui run build
cargo run -p zevan-desktop
```

环境要求、命令行模式、测试门禁与贡献流程见 [docs/CONTRIBUTING.md](./docs/CONTRIBUTING.md)。

## 安全


| 风险点           | Zevan 的处理                                                               |
| ------------- | ----------------------------------------------------------------------- |
| **令牌越权**      | 入口令牌仅能访问 `/gateway`，管理接口 `/api/v1/*` 仅接受独立管理令牌且只通过请求头传递。                |
| **非本机与跨站请求**  | 网关仅监听本机回环 `127.0.0.1`，所有请求均经过 `Host` 与 `Origin` 校验。                     |
| **项目工具串扰**    | 默认 `/gateway` 按工作区按需加载项目工具，`/gateway?project=<id>` 仅暴露目标项目专属服务并拦截未登记项目。 |
| **日志与导出泄露凭据** | 调用载荷、运行日志与默认导出的配置包自动脱敏凭据，备注与色标等展示字段不进入 MCP 协议响应。                        |


本地配置、数据库 `zevan.db`、快照与日志默认存放在 `~/.zevan/`，可通过 `ZEVAN_HOME` 环境变量覆盖；卸载前可先在「配置快照」回退客户端配置，彻底清理删除该目录即可。

## 兼容性

| 平台 | 支持架构 | 发行格式 | 说明 |
| --- | --- | --- | --- |
| Windows | x64 / ARM64 | NSIS 安装包（`-setup.exe`）、单文件便携版（`-portable.exe`） | 桌面端依赖系统 WebView2 运行时 |
| macOS | Apple Silicon / Intel | `.dmg` | 原生 WebKit，支持应用内签名更新 |
| Linux | x64 / ARM64 | `.deb`、`.rpm`、单文件 `.AppImage` | 桌面端依赖系统 WebKitGTK 与托盘运行库 |

- 网关对外仅提供纯 HTTP MCP 入口，兼容 MCP `2025-03-26` 与 `2026-07-28`；上游支持 `stdio`、Streamable HTTP 与旧版 HTTP+SSE；
- **接口稳定性分级**：`/gateway` 入口与查询参数、内置元工具（`zevan__use_project` 与 `zevan__call_tool`）名与语义、`config.json` 与 `global.json` 配置字段以及 `zevan` 命令行参数属于稳定接口，结构变更走版本迁移并在 CHANGELOG 中说明；`/api/v1` 管理面接口属于内部接口，仅供内置管理台使用，可随版本调整。



## 许可

Bug 报告与功能建议请提交 [GitHub Issues](https://github.com/lumeyore/zevan/issues)，安全漏洞请按 [SECURITY.md](./SECURITY.md) 私密报告。

[MIT](./LICENSE)，第三方开源组件许可声明见 [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md)。
