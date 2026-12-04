# AGENTS.md

本文件面向在本仓库工作的 AI Coding Agent，格式参考 [agents.md](https://agents.md)。完整的贡献规范见 [`docs/CONTRIBUTING.md`](./docs/CONTRIBUTING.md)，两者不一致时以它为准。

## 项目概览

Zevan 是本机单实例 MCP 网关，统一托管 `stdio`、Streamable HTTP 和旧版 HTTP+SSE 上游，通过 `/gateway` 向各 AI 客户端提供按项目隔离的工具集。技术栈是 Rust 2024 Edition 的 Cargo Workspace，配合 Tauri 2 桌面壳和 React 19 + Vite 管理台。

依赖方向固定为 `zevan-desktop → zevan-core → zevan-import`，禁止反向引用。各模块的职责见 CONTRIBUTING「架构与安全边界」。

除代码目录外，还要知道这两处：

| 路径 | 用途 |
|---|---|
| `crates/zevan-core/tests/` | 跨网关、上游和存储的端到端测试 |
| `.agents/skills/zevan-code-review/` | 提交前审查技能，预检脚本是 `scripts/preflight-scan.mjs` |

## 开发环境

- 工具链版本见 CONTRIBUTING「开发环境」。首次准备运行 `pnpm --dir ui install`。
- 只改后端时不用构建前端，`ui/dist/.gitkeep` 能保证 `rust-embed` 编译通过。启动内嵌管理台、桌面端或做 release 构建前，先运行 `pnpm --dir ui run build`。
- 调试时用 `--data-dir` 参数或 `ZEVAN_HOME` 环境变量指向仓库外的临时目录，不读写用户的 `~/.zevan`。

## 构建与测试

按改动范围执行，结果必须是 0 警告、0 失败。CI 运行同一组命令，配置在 `.github/workflows/ci.yml`。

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

- 迭代时可以先用 `cargo test -p <crate>` 只测单个 crate，交付前再跑完整命令。
- 端到端测试会拉起 Node 的 `stdio` MCP 子进程，`node` 必须在 `PATH` 里。
- 修改逻辑时同步补充或更新测试。涉及路径和令牌的测试使用临时目录和明显虚构的占位值。

## 代码风格

- 格式交给工具。Rust 用 `cargo fmt --all`，前端用 `pnpm --dir ui run lint:fix`。前端使用 Biome，不引入 ESLint 或 Prettier。
- 文本文件统一用 LF，由 `.gitattributes` 约束，新建文件也用 LF。
- `ui/dist/` 和 `apps/zevan-desktop/gen/schemas/` 是生成产物，不手改也不提交。
- 桌面图标 `apps/zevan-desktop/icons/{icon.png,icon.ico,tray.png}` 和 `ui/public/favicon.svg` 由 `ui/scripts/gen-icons.mjs` 生成，`pnpm --dir ui run build` 会重写它们。与任务无关的差异不要一并交付。

### 推荐的注释写法

以下写法只作推荐，不强制。注释语言与所在文件现有的注释保持一致。只调整本次改动涉及的注释，不重写未改动代码的旧注释。

- 每行建议不超过 20 字。中文按单字计数，英文单词、数字串、标识符和反引号代码片段各计 1，标点与空格不计。
- 结构体和接口字段：用名词短语说明是什么。枚举或编码字段可以列出取值，不写必填、默认值和生效条件。
- 函数和方法，包括私有函数：首行用动词短语说明做什么。函数体首行的注释不要重复这一句。
- 函数内的关键步骤：按需用动词短语说明。局部变量不必逐个注释。
- 不用步骤编号分段，例如 `// 1.`。
- 末尾不加标点。
- 不用括号补充说明，把信息直接写进句子。
- 不写用途和原因。
- 避免口语和空泛的措辞，例如“兜底”“防御性”“协议要求”这类不说明具体行为的词。

## 安全与受保护契约

修改下列契约的语义前，先向用户说明影响范围和兼容方案，确认后再改。要向仓库提交 PR 时，还需要按 CONTRIBUTING 先开 Issue 讨论。完整说明见 CONTRIBUTING「架构与安全边界」。

- 路由：`/gateway` 默认自动路由，`/gateway?project=<id>` 显式指定项目，内置元工具为 `zevan__use_project` 和 `zevan__call_tool`。
- 网络与令牌：只监听 `127.0.0.1`，保留 `host_and_origin_guard` 校验。入口令牌与管理令牌隔离，管理令牌只走请求头。
- 脱敏：调用载荷和默认导出必须脱敏。`note`、`color` 等纯展示字段不进入 MCP 协议响应。
- 本地格式：`~/.zevan` 配置和 `zevan.db` 表结构变更时直接改成新格式，不写迁移、回退和兼容旧格式的分支，并在交付说明里写明升级后是否需要重建。真正可选的字段仍带缺省值。对外部对端的兼容不受这条限制，例如 MCP 多版本协议、旧版 HTTP+SSE 上游和各客户端配置的解析。
- 信息洁净：源码、测试和文档里不出现个人用户名、本机绝对路径、内网地址或真实凭据。

## 工作约束

1. Git 操作由用户决定。没有明确指示时，不执行 `git commit`、`git merge`、`git push`，不打标签，也不创建 PR。完成后把改动留在工作区，汇报改动清单和命令的实际输出。
2. 不干扰本机正在运行的实例。不停止、强杀或重启 `zevan-desktop` 进程。Windows 下运行中的程序会占用 `target/` 里的构建产物，遇到占用时改用 `--target-dir <临时目录>` 编译和测试，结束后删除这个目录。
3. 改动范围收敛。只改和任务相关的文件，不顺手重构、批量格式化或重写无关注释。不在仓库里留下草稿、分析笔记或临时脚本。

## 提交与 PR

用户要求提交时：

- 提交信息格式为 `<type>: <subject>`，`<scope>` 可选，由 `scripts/check-commit-msg.mjs` 校验，细则见 CONTRIBUTING「提交信息规范」。
- PR 标题使用同样的格式，CI 会校验。
- PR 描述按 [`.github/pull_request_template.md`](./.github/pull_request_template.md) 填写。
- 新增依赖的许可证必须与 MIT 兼容，并在 PR 描述里注明依赖名称和许可证。
