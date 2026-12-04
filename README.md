<div align="center">

# Zevan

### **一款自托管 MCP 网关工具 Zevan，把你的 MCP 通通关起来！**

<a href="#安装">安装</a> · <a href="#支持的客户端">支持的客户端</a> · <a href="#安全">安全</a> · <a href="#兼容性">兼容性</a>

<p>

  <img src="https://img.shields.io/badge/version-v0.1.0-4d6bfe" alt="version">

  <a href="./LICENSE"><img src="https://img.shields.io/badge/License-MIT-yellow.svg" alt="license"></a>
  <a href="#兼容性"><img src="https://img.shields.io/badge/Platform-Windows%20x64%20%7C%20ARM64-4d6bfe" alt="platform"></a>
  <a href="#兼容性"><img src="https://img.shields.io/badge/MCP-2025--03--26%20%7C%202026--07--28-339933" alt="MCP"></a>

</p>

</div>

---

## Zevan 解决什么问题？

多个 AI 客户端的 MCP 配置文件分散在各处且格式不一，全部写入全局配置又会持续占用模型上下文。为此，Zevan 在本机提供一个统一的 MCP 网关入口：各客户端只需接入一次，所有服务在一处集中维护，并按当前项目按需路由工具，不再把无关工具塞进每次对话。

![Zevan 架构图](./docs/images/architecture.png)

## 为什么用 Zevan

- **只维护一份上游配置。** 各类上游服务统一在桌面管理台增删改与启停，客户端只需保留一条指向本机网关的配置，保存后立即生效。
- **按项目按需加载工具。** 默认入口初始仅暴露全局工具和已登记项目索引，进入对应工作区后再按需挂载项目专属工具，无关工具不进入模型上下文。
- **按需拉起并自动回收进程。** 本地 `stdio` 上游在首次调用时才启动子进程，支持按全局、项目或会话策略复用，空闲或会话结束后回收进程树。
- **支持一键接入主流 Agent 且保留 MCP 配置历史快照。** 按客户端方言合并写入 `zevan` 条目，写入前自动备份原配置文件，可随时在「配置快照」对比并一键回退。→ [支持的客户端](#支持的客户端)
- **按客户端区分令牌与可见范围。** 为不同客户端分别生成入口令牌，既能在拓扑和日志中区分来源，也可按白名单限定上游仅对指定客户端可见。→ [安全](#安全)
- **实时可视化工具路由链路。** 总览与项目页通过动态连线直观呈现各客户端连向哪些全局或项目上游、正在调用哪项工具，路由去向与在线状态一目了然。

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

| 能力             | 说明                                                                                                        |
| -------------- | --------------------------------------------------------------------------------------------------------- |
| **连接测试与工具试运行** | 保存配置前可先测试连通并拉取工具列表；在工具列表中可直接传入 JSON 参数试运行，结果不计入日志与统计。                                                     |
| **调用日志与审计排查**  | 支持按客户端、服务、状态等条件筛选历史调用，查看耗时、报错以及脱敏后的入参与返回结果，并可原地重放。                                                        |
| **远程探活与离线复检**  | 自动检测全局和活跃项目的远程服务状态；服务离线后在后台定时重试，也可手动一键复检。                                                                 |
| **按需加载路由规则**   | 访问令牌页提供现成的客户端 Prompt 规则，复制到 `AGENTS.md` 或 `CLAUDE.md` 后，即可稳定触发 `zevan__use_project` 与 `zevan__call_tool`。 |
| **配置迁移与应用内更新** | 支持导出已脱敏的配置包，导入前可先预览差异；桌面端可自动检测新版本，校验签名后直接下载升级。                                                            |

## 安装

前往 [GitHub Releases](https://github.com/lumeyore/zevan/releases) 下载 Windows x64 或 ARM64 安装包运行即可，不提供便携版，网关默认监听 `http://127.0.0.1:18765/gateway`。首次启动后在「配置导入」扫描本机配置或在「MCP 服务」手动添加，再到「访问令牌」生成令牌并点击「一键接入」。

如需手动写入，可在「访问令牌 → 查看配置片段」按客户端直接复制；以下为通用 JSON 示例，Antigravity 与 Windsurf 需将 `url` 改为 `serverUrl`：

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

- 发行版支持 Windows x64 与 ARM64，桌面端依赖 WebView2 运行时；
- 网关对外仅提供纯 HTTP MCP 入口，兼容 MCP `2025-03-26` 与 `2026-07-28`；上游支持 `stdio`、Streamable HTTP 与旧版 HTTP+SSE；



## 许可

Bug 报告与功能建议请提交 [GitHub Issues](https://github.com/lumeyore/zevan/issues)，安全漏洞请按 [SECURITY.md](./SECURITY.md) 私密报告。

[MIT](./LICENSE)，第三方开源组件许可声明见 [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md)。