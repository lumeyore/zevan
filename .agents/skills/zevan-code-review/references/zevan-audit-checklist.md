# Zevan 架构契约与专项审查核对表

本文档汇总 Zevan 仓库的受保护契约核查点、隐式调用高危区以及各模块的高频缺陷检查项。审查触及网关核心、管理接口、持久化、桌面壳或前端页面时按需查阅对应章节。

---

## 1. 受保护契约逐项核查表

受保护契约的原文见 `AGENTS.md`「安全与受保护契约」与 `docs/CONTRIBUTING.md`「架构与安全边界」。下表只列出审查时需要逐条核对的检查点。

触及以下任一区域时，必须逐条确认未发生未经讨论的语义改变或安全退化：

### 1.1 `/gateway` 路由与协议隔离
- **默认自动路由 `/gateway`**：默认暴露全局服务、项目能力索引以及 `zevan__use_project`、`zevan__call_tool` 两个内置元工具。
- **显式项目硬隔离 `/gateway?project=<id>`**：仅暴露目标项目的专属服务，不加载全局服务，也不暴露内置元工具。
- **纯展示元数据隔离**：项目备注 `note`、色标 `color` 等界面展示字段不得进入任何 MCP 协议响应，包括 `initialize` 的 `instructions`、自动路由项目索引文本、工具列表描述及两个内置元工具的返回内容。

### 1.2 网络边界与双令牌鉴权
- **仅限回环监听**：`AppConfig::validate` 与监听绑定强制限定为本机回环地址 `127.0.0.1`，不得放宽至 `0.0.0.0` 或局域网地址。
- **`Host` 与 `Origin` 守卫**：`host_and_origin_guard` 必须拦截非本机 `Host` 与跨站 `Origin`；校验端口应优先取网关实际绑定的监听端口 `effective_listen_port`，防止运行期保存新端口配置后在重启前将管理台自身拦截为 `403`。
- **双令牌严格隔离**：
  - `entryTokens` 仅可访问 `/gateway`，无权访问任何管理接口；
  - `adminToken` 仅可访问 `/api/v1/*`，且只通过 `Authorization: Bearer` 请求头传递，不得出现在 URL query、服务端日志文件、错误响应或调用记录中。

### 1.3 全链路凭据脱敏
审查新增配置项、日志或导出逻辑时，核查四道脱敏防线是否全部闭合：
1. **管理面配置读取 `UpstreamDef::redacted_clone`**：`env`、`headers`、`args`、URL 查询凭据均须打码，保留 `${...}` 模板引用。
2. **调用载荷落库 `store.rs`**：`request_json` / `response_json` 落库前脱敏敏感键名并按上限截断。
3. **默认配置包导出 `backup.rs`**：`redact=true` 时不得导出任何网关令牌，且上游的 `env`、`headers`、`args` 及 URL 内嵌或查询凭据均须替换为 `<REDACTED>`，其中 `args` 包括 `--api-key=xxx` 与 `--token xxx`。
4. **运行与启动日志 `~/.zevan/logs/`**：落盘日志只允许输出 `token_suffix` 尾号与不含 `#token=` 的基础地址，因为 Issue 模板会引导用户上传该目录下的日志文件。

### 1.4 本地持久化格式变更
- `~/.zevan` 下的 `config.json`、`global.json`、`projects/<id>.json` 的字段变更直接改成新格式，不提供旧格式迁移，也不新增只为读取旧文件存在的 `#[serde(default)]`。
- `zevan.db` 表结构变更直接改建表语句，不在启动期用 `PRAGMA table_info` 与 `ALTER TABLE` 补列。
- 格式变更须在 `CHANGELOG.md` 的 `[Unreleased]` 说明升级是否需要重建。
- 真正可选的字段仍带 `#[serde(default)]`，包括 `AppConfig` 里允许手写精简配置的 `listen`、`entry_tokens` 等字段。

---

## 2. 隐式与动态调用高危区（防误判死代码）

以下符号存在跨边界序列化、宏注册或运行期字符串分发。**不要仅因静态搜索到的引用少，就直接删除或改名**：

1. **Rust `serde` 协议与落盘字段**：结构体与枚举上的 `#[serde(rename_all = ...)]`、`#[serde(rename = ...)]`、`#[serde(default)]`、`#[serde(skip_serializing_if = ...)]`，直接对应磁盘 JSON 或前后端 HTTP/SSE 载荷字段名。
2. **Tauri 桌面桥接命令**：`apps/zevan-desktop/src/main.rs` 中的 `#[tauri::command]` 函数名（`get_desktop_admin_token`、`check_app_update`、`download_app_update`、`install_downloaded_update`、`open_external_url`、`list_system_fonts`）与 `ui/src/lib/tauri.ts` 中的字符串调用及 `apps/zevan-desktop/capabilities/default.json` 权限名一一对应。
3. **前端静态嵌入与构建重编链**：`rust-embed` 读取 `ui/dist`，`crates/zevan-core/build.rs` 递归监听 `ui/dist` 触发重编；`ui/vite.config.ts` 的 `preserveDistGitkeep` 插件保证 `emptyOutDir` 后自动补回 `ui/dist/.gitkeep`。
4. **管理面 SSE 事件契约**：`GatewayEvent::event_name()` 输出的事件名字符串（如 `session_connected`、`session_disconnected`、`call_started`、`call_finished`、`call_blocked`、`upstream_status_changed`）与 `ui/src/lib/api.ts` 解析分支严格对应。
5. **浏览器存储键与主题 CSS 变量**：`sessionStorage` / `localStorage` 键名（如管理令牌键、`zevan_theme_mode`、`zevan_font_size`、`zevan_custom_font` — 注意 `ui/index.html` 防闪烁内联脚本与 `ui/src/lib/theme.tsx` 双处读取）以及 `--zv-root-size`、`--zv-font-sans` 等 CSS 变量。

---

## 3. 分模块高频缺陷检查清单

### 3.1 `crates/zevan-core/src/api/*`（管理接口层）
- **路径参数合法性校验**：所有接收 `Path(id)` 或 `Path((scope, name))` 并拼接本地文件路径（如 `paths.project_file(&id)`、`read_upstream_log_tail`）的接口，必须先调用 `validate_project_id` 或 `load_scoped_upstream`，防范 `%2F` / `..` 路径穿越读写或删除任意文件。
- **修订号并发保护与原子性**：多文件写入（如配置导入、项目重命名）须先完成全量内存合法性校验再落盘，避免校验中途失败留下半写入状态；常规配置修改统一走 `save_versioned_json`。
- **写后副作用一致性**：修改上游或项目清单后，核查 `reload_from_disk`、退避状态重置、异步重探测与 `unregistered_project` 拦截清理是否与同类接口保持一致。

### 3.2 `crates/zevan-core/src/{state,mcp_server,upstream,naming}.rs`（网关核心层）
- **双平台子进程树回收**：`stdio` 子进程在 Windows 下须挂载 `JobObject` + `CREATE_NO_WINDOW`，在 Unix 下须挂载 `ProcessGroup::leader()`，配合 `KillOnDrop` 确保 `npx`/`uvx` 拉起的子孙进程不残留孤儿进程。
- **探测因果序号保护**：异步远程探测写回目录缓存与验活状态前，须校验 `auto_probe_seq` 或目录指纹，防止慢速旧探测结果覆盖用户刚保存的新配置状态。
- **内置元工具与可见性过滤**：`is_visible_to_agent`（`only` 不放行 `unknown`、`exclude` 不拦 `unknown`）与 `is_tool_allowed`（先 `allow` 后 `deny`）语义保持稳定。

### 3.3 `apps/zevan-desktop` 与 `crates/zevan-import`
- **桌面壳职责收敛**：`apps/zevan-desktop` 只处理窗口唤醒、托盘、剪贴板快捷复制与自启 IPC，不混入网关路由或存储逻辑；`capabilities/default.json` 仅放行 `http://127.0.0.1:*/*`。
- **导入器纯只读约束**：`crates/zevan-import` 受 `crates/zevan-import/clippy.toml` 的 `disallowed-methods` 约束，禁止任何写盘、网络请求与子进程调用。

### 3.4 `ui/`（React 19 管理台）
- **免动区保护**：`ui/src/components/motion/`（及配套 `@beui` 底层辅助）属于第三方动效原语免动区，无明确功能缺陷时不改动。
- **请求收敛与并发防乱序**：所有网关 HTTP/SSE 访问统一经由 `ui/src/lib/api.ts`（已由 Biome 的 `noRestrictedGlobals` 与 `noJsRestrictedProperties` 强制约束）；高频切换筛选或并发刷新列表时，使用自增请求序号丢弃晚到的过期响应。

### 3.5 测试与开源洁净度
- **中性命名与隔离目录**：所有单测与 `e2e_core_chain.rs` 必须使用进程唯一临时目录（测试结束清理）、端口 `0` 动态分配，以及中性示例名称（如 `demo`、`alpha`、`nova`、`filesystem`、`memory-mcp`、`test-secret-*`、`zv_adm_test_*`），不出现真实公司/个人项目代号或形似真实线上密钥的字符串。
