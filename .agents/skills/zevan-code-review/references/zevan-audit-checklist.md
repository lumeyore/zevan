# Zevan 架构契约与专项审查核对表

本文档汇总 Zevan 仓库的受保护契约核查点、隐式调用高危区、各模块高频缺陷检查项以及工程防呆与门禁防漂移细则。审查触及网关核心、管理接口、持久化、桌面壳、工程门禁或前端接口契约时按需查阅对应章节。

---

## 1. 受保护契约逐项核查表

受保护契约的原文见 `AGENTS.md`「安全与受保护契约」与 `docs/CONTRIBUTING.md`「架构与安全边界」。下表列出审查时须逐条核对的检查点，触及以下任一区域时必须确认未发生未经讨论的语义改变或安全退化：

### 1.1 `/gateway` 路由与协议隔离
- **默认自动路由 `/gateway`**：默认暴露全局服务、项目能力索引以及 `zevan__use_project`、`zevan__call_tool` 两个内置元工具。
- **显式项目硬隔离 `/gateway?project=<id>`**：仅暴露目标项目的专属服务，不加载全局服务，也不暴露内置元工具。
- **纯展示元数据隔离**：项目备注 `note`、色标 `color` 等界面展示字段不得进入任何 MCP 协议响应，包括 `initialize` 的 `instructions`、自动路由项目索引文本、工具列表描述及两个内置元工具的返回内容。

### 1.2 网络边界与双令牌鉴权
- **仅限回环监听**：`AppConfig::validate` 与监听绑定强制限定为本机回环地址 `127.0.0.1`，不得放宽至 `0.0.0.0` 或局域网地址。
- **`Host` 与 `Origin` 守卫**：`host_and_origin_guard` 必须拦截非本机 `Host` 与跨站 `Origin`；校验端口应优先取网关实际绑定的监听端口 `effective_listen_port`，防止运行期保存新端口配置后在重启前将管理台自身拦截为 `403`。
- **双令牌严格隔离**：
  - `entryTokens` 仅可访问 `/gateway`，无权访问任何管理接口。
  - `adminToken` 仅可访问 `/api/v1/*`，且只通过 `Authorization: Bearer` 请求头传递，不得出现在 URL query、服务端日志文件、错误响应或调用记录中。

### 1.3 全链路凭据脱敏
审查新增配置项、日志或导出逻辑时，核查四道脱敏防线是否全部闭合：
1. **管理面配置读取 `UpstreamDef::redacted_clone`**：`env`、`headers`、`args`、URL 查询凭据均须打码，保留 `${...}` 模板引用。
2. **调用载荷落库 `store.rs`**：`request_json` 与 `response_json` 落库前脱敏敏感键名并按上限截断。
3. **默认配置包导出 `backup.rs`**：`redact=true` 时不得导出任何网关令牌，且上游的 `env`、`headers`、`args` 及 URL 内嵌或查询凭据均须替换为 `<REDACTED>`，其中 `args` 覆盖 `--api-key=xxx` 与 `--token xxx` 两种写法。
4. **运行与启动日志 `~/.zevan/logs/`**：落盘日志只允许输出 `token_suffix` 尾号与不含 `#token=` 的基础地址，Issue 模板会引导用户上传该目录下的日志文件。

### 1.4 本地持久化格式变更
- `~/.zevan` 下的 `config.json`、`global.json` 与 `zevan.db` 表结构变更必须追加一条迁移并递增版本号，已发布的迁移不得修改。
- 不写降级逻辑；旧版本程序遇到更高版本的数据或配置时只读打开并拒绝写回，配置保存返回 `CONFIG_NEWER_VERSION`。
- 真正可选的字段仍带 `#[serde(default)]`，包括 `AppConfig` 里允许手写精简配置的 `listen`、`entry_tokens` 等字段。
- 对外部对端的兼容保持不变，包括 MCP 多版本协议、旧版 HTTP+SSE 上游、各客户端配置解析和 Windows `.cmd` 启动。

---

## 2. 隐式与动态调用高危区

以下符号存在跨边界序列化、宏注册、自动生成绑定或运行期 DOM 直写，**不要仅因静态搜索引用少就直接删除或改名**：

1. **Rust `serde` 协议与落盘字段**：结构体与枚举上的 `#[serde(rename_all = ...)]`、`#[serde(rename = ...)]`、`#[serde(default)]`、`#[serde(skip_serializing_if = ...)]` 直接对应磁盘 JSON 或前后端 HTTP、SSE 载荷字段名。
2. **`ts-rs` 导出类型契约**：修改带 `#[derive(TS)]` 的 DTO 后必须通过 `export_ts_bindings` 同步更新 `ui/src/lib/generated/`；逐项核查非 `Option` 字段不得误标 `#[ts(optional = nullable)]`，避免生成的 TypeScript 定义与后端实际序列化结构错位。
3. **Tauri 桌面桥接命令**：核查 `apps/zevan-desktop/src/main.rs` 中的 `#[tauri::command]` 注册表、`ui/src/lib/tauri.ts` 中的命令调用名与 `apps/zevan-desktop/capabilities/default.json` 中的权限声明三处完全一致；端口冲突页同步核查 `apps/zevan-desktop/capabilities/port-conflict.json`。
4. **前端静态嵌入与构建重编链**：`rust-embed` 读取 `ui/dist`，`crates/zevan-core/build.rs` 递归监听 `ui/dist` 触发重编；`ui/vite.config.ts` 的 `preserveDistGitkeep` 插件保证 `emptyOutDir` 后自动补回 `ui/dist/.gitkeep`。
5. **管理面 SSE 事件契约**：`GatewayEvent::event_name()` 输出的事件名字符串，包括 `session_connected`、`session_disconnected`、`call_started`、`call_finished`、`call_blocked`、`upstream_status_changed`、`upstream_waking`、`tool_overrides_changed`、`resync_required`，须与 `ui/src/lib/api.ts` 解析分支严格对应。
6. **浏览器存储键、防闪烁引导与主题 CSS 变量**：`sessionStorage` 与 `localStorage` 键名包括 `zevan_admin_token`、`zevan_theme_mode`、`zevan_font_size`、`zevan_custom_font`、`zevan_sidebar_collapsed`，CSS 变量包括 `--zv-root-size`、`--zv-font-sans`、`--zv-sidebar-width`；其中 `ui/public/theme-boot.js` 与 `ui/src/lib/theme.tsx` 双处读取，改动须同步。
7. **路由画布直写插槽 `FlightTextSlot`**：`ui/src/components/flight-text-slot.tsx` 以 `data-flight-base` 与 `data-flight-live` 隔离 React 协调与帧动画直写 DOM；严禁合并为单节点或在 React 渲染路径中直接覆盖 `data-flight-live` 子文本节点。

---

## 3. 分模块高频缺陷检查清单

### 3.1 管理接口层 `crates/zevan-core/src/api/`
- **路径参数合法性校验**：所有接收 `Path(id)` 或 `Path((scope, name))` 并拼接本地文件路径的接口，例如 `paths.project_file(&id)` 与 `read_upstream_log_tail`，必须先调用 `validate_project_id` 或 `load_scoped_upstream`，防范 `%2F` 与 `..` 路径穿越读写或删除任意文件。
- **修订号并发保护与原子性**：多文件写入操作如配置导入、项目重命名，须先完成全量内存合法性校验再落盘，避免校验中途失败留下半写入状态；常规配置修改统一走 `save_versioned_json`。
- **写后副作用一致性**：修改上游或项目清单后，核查 `reload_from_disk`、退避状态重置、异步重探测与 `unregistered_project` 拦截清理是否与同类接口保持一致。

### 3.2 网关核心层 `crates/zevan-core/src/`
覆盖 `state/`、`managed/`、`mcp_server.rs`、`upstream.rs`、`naming.rs` 等核心模块：
- **双平台子进程树回收**：`stdio` 与本地托管子进程在 Windows 下须挂载 `JobObject` 与 `CREATE_NO_WINDOW`，在 Unix 下须挂载 `ProcessGroup::leader()`，配合 `KillOnDrop` 确保 `npx`、`uvx` 拉起的子孙进程不残留孤儿进程。
- **探测因果序号保护**：异步远程探测写回目录缓存与验活状态前，须校验 `AutoProbeTokenTable` 签发的探测令牌序号与配置目录指纹 `catalog_fp`，防止慢速旧探测结果覆盖用户刚保存的新配置状态。
- **内置元工具与可见性过滤**：`is_visible_to_agent` 保持 `only` 不放行 `unknown`、`exclude` 不拦 `unknown`，`is_tool_allowed` 保持先 `allow` 后 `deny` 语义稳定。

### 3.3 桌面壳与导入器 `apps/zevan-desktop/` 与 `crates/zevan-import/`
- **桌面壳职责收敛**：`apps/zevan-desktop/` 只处理窗口唤醒、托盘、剪贴板快捷复制、目录选择、更新与自启 IPC，不混入网关路由或存储逻辑；`capabilities/default.json` 不含通配端口 `remote`，由运行时 `Manager::add_capability` 按实际绑定端口精确授权，并配合主窗口 `on_navigation` 守卫与调用来源校验。
- **导入器纯只读约束**：`crates/zevan-import/` 受 `crates/zevan-import/clippy.toml` 的 `disallowed-methods` 约束，禁止任何写盘、网络请求与子进程调用。

### 3.4 前端管理台 `ui/`
- **免动区保护**：`ui/src/components/motion/` 属于第三方动效原语免动区，无明确功能缺陷时不改动。
- **请求收敛与并发防乱序**：所有网关 HTTP 与 SSE 访问统一经由 `ui/src/lib/api.ts`，由 Biome 的 `noRestrictedGlobals` 与 `noJsRestrictedProperties` 强制拦截；高频切换筛选或并发刷新列表时，使用自增请求序号丢弃晚到的过期响应。

### 3.5 测试与开源洁净度
- **中性命名与隔离目录**：所有单元测试与 `crates/zevan-core/tests/integration/` 集成测试必须使用进程唯一临时目录并在结束时清理，监听端口使用 `0` 动态分配，示例标识使用中性占位值如 `demo`、`alpha`、`nova`、`filesystem`、`memory-mcp`、`test-secret-*`、`zv_adm_test_*`，不出现真实公司、个人项目代号或形似真实线上密钥的字符串。

---

## 4. 工程防呆与门禁防漂移

本节检查项直接对应缺陷判定。仅靠人工记忆才能维持正确性的高危约束，应尽量前移到编译期类型或静态门禁：

1. **错误状态不可表示与穷尽枚举**
   - 前后端核心状态，例如 `UpstreamStatus`、`UpstreamHealth`、`LifecycleState`，须在产生源头以强类型枚举流转，禁止内部传裸字符串后在下游用 `_ => Fallback` 静默吞错。
   - 禁止在多个前端页面平行手写状态判断或文案分支，须统一收敛到 `ui/src/lib/upstream-health.ts` 这类单一穷尽映射表，借助 TypeScript 穷尽检查防范新增枚举值漏分支。
   - 前端接口请求与响应 DTO 须走 `ts-rs` 导出契约与 `ui/src/lib/api.ts` 封装函数，禁止在页面或组件中新增散落的裸 `apiRequest` 调用和手工拼接 URL。

2. **脱敏编译期穷尽**
   - 敏感结构如 `UpstreamDef` 的 `redacted_clone` 及相关脱敏复制实现，禁止使用 `..` 省略剩余字段，必须显式逐字段解构并构造返回值，确保新增字段时由 Rust 编译器强制触发脱敏评估。
   - 新增令牌或密钥持有类型优先使用新类型封装并遮罩 `Debug` 输出，避免整结构体打日志时意外泄露明文。

3. **持久化版本闸与迁移不可变**
   - 所有本地持久化文件，包括 `config.json`、`global.json` 与项目清单，均须携带版本号并执行高版本只读闸，遇到高于当前程序支持的版本时拒绝写回。
   - 已发布的 `zevan.db` 迁移语句严禁原地改写，必须追加新版本迁移；核查迁移列表条目数量与 schema 版本号常量保持严格一致。

4. **静态门禁自身防漂移**
   - 重构拆分目录、删除文件或改名时，必须同步核查以下门禁配置中的硬编码路径、规则过滤与白名单：
     - `scripts/preflight-scan.mjs` 的 `HOTSPOTS` 与 `LINE_RULES` 文件过滤路径；
     - `scripts/entropy-check.mjs` 的依赖方向检查路径；
     - `scripts/entropy-baseline.json` 的 `rsProdLines`、`tsProdLines` 与 `testFileLines` 键名；
     - `ui/biome.json` 的 `files.includes` 与 `overrides` 路径；
     - `lefthook.yml` 的 `glob` 与 `exclude` 规则。
   - 门禁路径指向已删除或已拆分的旧文件导致检查静默跳过时，按 `P0` 处理。

5. **同类防复发升级**
   - 审查发现靠人工记忆反复踩坑的跨文件同步约束，例如 `ui/public/theme-boot.js` 与 `ui/src/lib/theme.tsx` 的默认字号、字体栈与存储键同步，优先要求升级为单一来源、类型约束、静态门禁规则或回归单测，避免问题在后续迭代中复发。
