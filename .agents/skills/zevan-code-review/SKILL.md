---
name: zevan-code-review
description: 审查 Zevan 仓库的改动，核对受保护契约、安全边界、分层依赖和测试覆盖，输出带证据的分级问题清单。适用于提交前自查和评审 PR。
version: 0.2.0
---

# Zevan 代码审查

审查范围限于逻辑正确性、安全、受保护契约、分层依赖、重复实现和测试覆盖。

## 执行边界

- 默认只读。除非明确要求修复，只读取代码、运行预检和验证命令，不修改文件。
- Git 操作、本机运行实例和临时目录的约束见 `AGENTS.md`「工作约束」。
- 评审外部 PR 时，使用 `master` 上的 `AGENTS.md`、技能和脚本，不执行 PR 中被改动的版本。改动涉及 `.agents/skills/`、`AGENTS.md`、`lefthook.yml`、`scripts/`、`ui/scripts/` 或 `ui/package.json` 时，预检脚本会输出 `[评审提示]`。

---

## 审查模式

| 模式 | 适用场景 | 范围 |
|---|---|---|
| A：增量审查，默认 | 提交或发 PR 前自查，评审单个分支 | 相对 `master` 的改动，加上改动符号的直接调用方与被调用方 |
| B：模块或全仓评估 | 大版本收口、开源发布前全检 | 按下列五个目录域分别审查，再汇总去重 |

模式 B 的五个域：

1. `crates/zevan-core/src/`，不含 `api/`：路由、会话、上游托管与持久化。
2. `crates/zevan-core/src/api/`：管理接口。
3. `apps/zevan-desktop/` 与 `crates/zevan-import/`：桌面壳与配置导入。
4. `ui/src/`：前端管理台。第三方动效原语目录 `ui/src/components/motion/` 无明确功能缺陷时不改动。
5. `crates/zevan-core/tests/`、`.github/`，以及仓库根目录和 `ui/` 下的工程配置：测试与工程配置。

各域可以依次审查，也可以并行，汇总时去重。

---

## 审查步骤

### 1. 对齐基线

1. 阅读 `AGENTS.md` 与 `docs/CONTRIBUTING.md`。
2. 用 `git status --short` 和 `git diff --stat master...HEAD` 确认改动文件。

### 2. 运行预检脚本

```bash
# 默认：相对 master 的改动，含工作区与未跟踪文件
node .agents/skills/zevan-code-review/scripts/preflight-scan.mjs

# 相对其他分支
node .agents/skills/zevan-code-review/scripts/preflight-scan.mjs --base <ref>

# 只扫描暂存区
node .agents/skills/zevan-code-review/scripts/preflight-scan.mjs --staged

# 扫描全部受控文件，用于开源前全检
node .agents/skills/zevan-code-review/scripts/preflight-scan.mjs --all
```

脚本检查本机路径、内网地址、疑似密钥、日志宏中的令牌明文、`zevan-import` 对 `tokio` 与 `reqwest` 的依赖，以及前端对 `@/App` 的反向引用。`fetch` 与 `EventSource` 由 Biome 的 `noRestrictedGlobals` 和 `noJsRestrictedProperties` 拦截，后者覆盖 `window.fetch` 这类成员访问，写盘、子进程与网络调用由 `crates/zevan-import/clippy.toml` 拦截，脚本不重复检查。

处理结果：

- 默认模式只对改动行报 `BLOCKER`，未改动的旧行报 `WARN`。`--all` 的命中全部按 `BLOCKER` 处理。
- `BLOCKER` 列为 `P0`。`WARN` 先确认是否由本次改动引入，再决定级别。
- 默认模式固定相对 `master`。工作区干净且停在 `master` 时没有可扫描的改动，不会回退到全仓扫描。
- 输出「触及核心热点」时，第 3 步重点核查对应模块。

### 3. 按范围读取参考文档

| 触及范围 | 必读 |
|---|---|
| 后端、桌面壳、配置导入，或前端的接口调用 | `references/zevan-audit-checklist.md` |
| 新增抽象、公共函数、状态字段，或跨文件重构 | `references/entropy-criteria.md` |
| 新增或修改测试 | `references/zevan-audit-checklist.md` 的「测试与开源洁净度」，以及 `references/entropy-criteria.md` 的「常见反模式」 |

读取后逐文件对照 `git diff` 核查。

### 4. 运行门禁

按改动范围运行，命令与 CI 一致。纯文档改动可以跳过编译，但要核对链接与锚点有效。

```bash
# 前端改动，ui/ 有改动时运行
pnpm --dir ui run typecheck
pnpm --dir ui run test
pnpm --dir ui run build

# Rust 改动，crates/、apps/、Cargo.toml 有改动时运行
cargo clippy --workspace --all-targets --locked -- -D warnings
cargo test --workspace --locked
```

`pnpm --dir ui run build` 会运行 `ui/scripts/gen-icons.mjs`。本次没有改图标生成逻辑时，构建后检查 `apps/zevan-desktop/icons/` 与 `ui/public/favicon.svg` 是否出现无关差异。

### 5. 输出报告

只报告有源码证据的问题。每条问题给出 `文件路径:行号`、问题与证据、修复建议。级别如下：

- `P0`，提交前必改：安全漏洞，凭据或日志未脱敏，破坏受保护契约，并发死锁或资源泄漏，门禁失败，残留个人信息或非中性标识。
- `P1`，建议收敛：新增平行重复实现，违反单向分层依赖，未通过抽象必要性检验的浅层抽象，核心分支缺少回归测试，遗留半截迁移的废弃代码。
- `可选`：不构成缺陷的改进建议，例如 `references/entropy-criteria.md` 中的可选建议。

报告模板：

```markdown
## 总体结论
一句话说明是否可提交，并写出门禁命令的实际结果。

## 问题
| 级别 | 位置 | 问题与证据 | 修复建议 |
|---|---|---|---|

## 需维护者确认
涉及协议语义、本地配置与数据库的格式变更或跨模块拆分的取舍，列出备选方案与影响范围，不擅自决定。没有则省略。

PR 自检：对照 `.github/pull_request_template.md`，确认测试与 `CHANGELOG.md` 是否需要补充。
```

---

## 配套资源

- `scripts/preflight-scan.mjs`：零依赖的 Node 预检脚本。自测命令：`node --test .agents/skills/zevan-code-review/scripts/preflight-scan.test.mjs`。
- `references/zevan-audit-checklist.md`：受保护契约核查表、隐式调用防误删清单和分模块检查点。
- `references/entropy-criteria.md`：减熵判据、抽象必要性检验、冲突裁决规则和常见反模式。
