# 参与贡献 Zevan

感谢关注 Zevan！

## 贡献范围


| 类型               | 方式                             |
| ---------------- | ------------------------------ |
| Bug 修复、文档改进、测试补充 | 直接提交 PR                        |
| 新功能、行为调整         | 可以直接提交 PR，改动较大时建议先开 Issue 对齐思路 |
| 大范围重构、跨模块结构调整    | 先开 Issue 讨论，暂不接受直接提交的 PR       |


Zevan 是运行在本机、供单个用户使用的 MCP 网关。以下方向现阶段不考虑：

- 局域网或公网访问、远程部署
- 多用户、多租户和账号体系
- MCP 以外的协议转换或通用 API 代理
- MCP 服务市场

## 提问与反馈

通过仓库的 Issue 模板提交。提交前先搜索有没有相同的 Issue，已有的需求在原 Issue 下点赞即可。

- Bug 报告：按模板填写版本、操作系统、AI 客户端和接入方式、最小复现步骤与相关日志。日志默认在 `~/.zevan/logs/`。
- 功能建议：重点写遇到的问题和使用场景。

> [!CAUTION]
> 粘贴配置或日志前，删除其中的令牌、`Authorization` 请求头、密钥，以及本机路径里的个人信息。

## 报告安全漏洞

安全问题不要通过公开的 Issue 或 PR 披露，报告方式见 [`SECURITY.md`](../SECURITY.md)。

## 开发环境


| 工具      | 版本        | 说明                                  |
| ------- | --------- | ----------------------------------- |
| Rust    | 最新 stable | 需要 `rustfmt` 和 `clippy` 组件          |
| Node.js | 22 及以上    | 前端构建和 `cargo test` 的端到端测试都依赖 `node` |
| pnpm    | 12        | 与 CI 一致                             |


构建桌面端还需要平台依赖。Windows 需要 WebView2 和 Visual Studio C++ 构建工具。Ubuntu 和 Debian 需要 `libwebkit2gtk-4.1-dev`、`libayatana-appindicator3-dev` 等 Tauri 2 依赖，完整列表见 [CI 配置](../.github/workflows/ci.yml)。macOS 暂未纳入 CI 验证。

首次准备：

```bash
pnpm --dir ui install
pnpm --dir ui run hooks:install   # 注册 Lefthook Git 钩子
```

钩子会在提交时检查代码格式和提交信息，在推送前运行 Clippy 和前端类型检查。

常用命令：


| 场景      | 命令                                    |
| ------- | ------------------------------------- |
| 启动网关    | `cargo run -p zevan-core --bin zevan` |
| 启动桌面端   | `cargo run -p zevan-desktop`          |
| 前端开发服务器 | `pnpm --dir ui run dev`               |
| 构建前端    | `pnpm --dir ui run build`             |


- 前端开发服务器把请求代理到 `127.0.0.1:18765`，通过 `/ui/` 访问。
- 只改后端时不用先构建前端，仓库里的 `ui/dist/.gitkeep` 能保证编译通过。运行内嵌管理台或桌面端前要先构建前端。
- 调试时把数据目录指到仓库外的独立位置，避免影响自己的 `~/.zevan`。可以设置 `ZEVAN_HOME` 环境变量，启动网关时也可以加参数 `-- --data-dir <目录>`。

## 测试与检查

提交 PR 前，按改动范围在本地跑完下面的检查，要求 0 警告、0 失败。CI 运行的是同一组命令。

```bash
# ui/ 有改动时
pnpm --dir ui run lint
pnpm --dir ui run typecheck
pnpm --dir ui run test
pnpm --dir ui run build

# crates/、apps/ 或 Cargo.toml 有改动时
cargo fmt --all -- --check
cargo clippy --workspace --all-targets --locked -- -D warnings
cargo test --workspace --locked
```

新功能和 Bug 修复需要附带测试。模块内的逻辑写单元测试，跨网关、上游和存储的链路测试放在 `crates/zevan-core/tests/`。测试里的路径用临时目录，令牌用明显虚构的占位值。

## 架构与安全边界

### 模块职责

依赖方向固定为 `zevan-desktop → zevan-core → zevan-import`，禁止反向引用。

- `crates/zevan-core`：网关路由、鉴权、上游托管、SQLite 存储、管理接口和内嵌管理台。
- `crates/zevan-import`：只读扫描并归一化各客户端的 MCP 配置，不引入异步运行时、网络和子进程。
- `apps/zevan-desktop`：只负责窗口、托盘、单实例和开机自启。
- `ui/`：只通过管理面的 HTTP 和 SSE 接口访问网关。

### 受保护契约

要改动下列语义时，先开 Issue 讨论，并在 PR 里写明影响范围和兼容方案。

- 网关只监听 `127.0.0.1`，保留 `host_and_origin_guard` 对 `Host` 和 `Origin` 的校验。
- 入口令牌只用于 `/gateway`。管理令牌只用于 `/api/v1/*`，只通过请求头传递，不出现在 URL、日志和错误信息里。
- 调用载荷和默认的备份导出必须脱敏。`note`、`color` 等纯展示字段不进入任何 MCP 协议响应。
- `/gateway` 默认按项目自动路由，`/gateway?project=<id>` 显式指定项目，内置元工具 `zevan__use_project` 和 `zevan__call_tool` 保持兼容。
- `~/.zevan` 配置和 `zevan.db` 表结构变更时不编写旧格式迁移，在 PR 里说明升级后是否需要重建本地数据。真正可选的字段仍然带缺省值。

另外，源码、测试和文档里一律不能出现个人用户名、本机绝对路径、内网地址或真实凭据。

## 编码规范

- Rust 按 `rustfmt.toml` 格式化。前端使用 Biome，不引入 ESLint 或 Prettier。文本文件统一用 LF，由 `.gitattributes` 约束。
- 注释保持简短准确，不保留注释掉的代码。

- 不提交过程草稿、临时脚本、调试截图、日志和构建产物。

`pnpm --dir ui run build` 会重新生成桌面图标和 `favicon.svg`。如果它们出现了与本次改动无关的差异，不要提交。

## 提交信息规范

提交信息采用 [Conventional Commits](https://www.conventionalcommits.org/zh-hans/) 格式，由 `commit-msg` 钩子校验：

```text
<type>(<scope>): <subject>
```

- `type` 可选 `feat`、`fix`、`refactor`、`docs`、`test`、`chore`、`perf`、`build`、`ci`。
- `scope` 可以省略。需要时推荐 `core`、`import`、`desktop`、`ui`、`docs`、`ci`，跨模块的改动不写。
- `subject` 简要说明改动，语言不限，可以包含代码标识符，长度 4 到 100 个字符，末尾不加标点。
- 破坏性变更在冒号前加 `!`，并在正文写明 `BREAKING CHANGE: <影响以及迁移或重建方式>`。

```text
feat: 支持调用日志按项目与状态组合分页查询
fix(ui): restore dist/.gitkeep after build to keep the worktree clean
```

## Pull Request 流程

1. Fork 仓库，基于 `master` 创建分支。一个 PR 只解决一个问题。
2. 按「测试与检查」跑通改动范围对应的命令。
3. 可以运行 `node .agents/skills/zevan-code-review/scripts/preflight-scan.mjs`，自检敏感信息和分层边界。
4. PR 标题使用提交信息的格式，CI 会校验。
5. 按 [PR 模板](../.github/pull_request_template.md) 填写描述。有关联 Issue 时写上 `Closes #<编号>`。
6. CI 失败时先修复。评审提出的修改在同一分支上继续提交。

## 使用 AI 辅助

- 可以用 AI 工具辅助开发，但提交前要自己读懂并在本地验证全部改动，不提交自己解释不了的代码。
- 评审中的回复基于你自己的理解。
- 让 AI Coding Agent 在本仓库自主工作时，它需要遵守根目录 [`AGENTS.md`](../AGENTS.md) 的约束。

## 许可协议

Zevan 以 [MIT License](../LICENSE) 开源，提交贡献即表示同意以相同协议授权。新增依赖的许可证必须与 MIT 兼容，并在 PR 描述里注明依赖名称和许可证。