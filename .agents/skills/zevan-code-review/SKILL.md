---
name: zevan-code-review
description: 本技能用于审查 Zevan 仓库的代码改动与模块质量，核对逻辑正确性、受保护契约、安全边界、工程防呆、分层依赖、前后端性能与度量真实性、桌面端 UI 工程质感及测试覆盖，输出带源码证据的分级问题清单。适用于提交前自查、PR 评审与版本收口全检。
version: 0.3.0
---

# Zevan 代码审查

## 审查范围与红线

- **审查范围**：限于逻辑正确性、安全与受保护契约、工程防呆与静态门禁、分层依赖与减熵、前后端性能与度量真实性、桌面端 UI 工程质感，以及测试覆盖。
- **不审范围**：严禁审查代码注释写法、注释语言、代码排版与格式化风格。格式统一交由 `rustfmt` 与 Biome 门禁自动校验，评审报告不输出此类意见。

## 执行边界

- 默认只读。除非明确要求修复，只读取代码、运行预检和门禁命令，不修改仓库文件。
- Git 操作、本机运行实例和临时目录的约束遵循 `AGENTS.md`「工作约束」。
- 评审外部 PR 时，使用 `master` 上的 `AGENTS.md`、技能和脚本，不执行 PR 中被改动的版本。改动涉及 `.agents/skills/`、`AGENTS.md`、`lefthook.yml`、`scripts/`、`ui/scripts/` 或 `ui/package.json` 时，预检脚本会输出 `[评审提示]`。

---

## 审查模式

| 模式 | 适用场景 | 范围 |
|---|---|---|
| A：增量审查，默认 | 提交或发 PR 前自查，评审单个分支 | 相对 `master` 的改动，加上改动符号的直接调用方与被调用方 |
| B：模块或全仓评估 | 大版本收口、开源发布前全检 | 按下列五个目录域分别审查，再汇总去重 |

模式 B 的五个域：

1. `crates/zevan-core/src/`，不含 `api/`：路由、会话注册、上游托管、探活调度、进程内存采样与持久化。
2. `crates/zevan-core/src/api/`：管理接口、响应 DTO 与 `ts-rs` 契约导出。
3. `apps/zevan-desktop/` 与 `crates/zevan-import/`：桌面壳与只读配置导入。
4. `ui/src/` 与 `ui/public/`：前端管理台、首屏引导脚本与构建配置。第三方动效原语目录 `ui/src/components/motion/` 无明确功能缺陷时不改动。
5. `crates/zevan-core/tests/integration/`、`.github/`、`scripts/` 及仓库根目录与 `ui/` 工程配置：集成测试、静态门禁与构建流水线。

各域可以依次审查，也可以并行，汇总时去重。

---

## 审查步骤

### 1. 对齐基线

1. 阅读 `AGENTS.md` 与 `docs/CONTRIBUTING.md`。
2. 运行 `git status --short` 和 `git diff --stat master...HEAD`，确认改动文件与受影响域。

### 2. 运行预检脚本

```bash
# 默认：相对 master 的改动，含工作区与未跟踪文件
node scripts/preflight-scan.mjs

# 相对其他分支
node scripts/preflight-scan.mjs --base <ref>

# 只扫描暂存区
node scripts/preflight-scan.mjs --staged

# 扫描全部受控文件，用于开源前全检
node scripts/preflight-scan.mjs --all
```

脚本检查本机路径、内网地址、疑似密钥、日志宏中的令牌明文、`zevan-import` 对 `tokio` 与 `reqwest` 的依赖、前端对 `@/App` 的反向引用，以及 `ui/dist/.gitkeep` 与图标产物异常。`fetch` 与 `EventSource` 由 Biome 的 `noRestrictedGlobals` 和 `noJsRestrictedProperties` 拦截，后者覆盖 `window.fetch` 这类成员访问；写盘、子进程与网络调用由 `crates/zevan-import/clippy.toml` 拦截，脚本不重复检查。

处理结果：

- 默认模式只对改动行报 `BLOCKER`，未改动的旧行报 `WARN`。`--all` 的命中全部按 `BLOCKER` 处理。
- `BLOCKER` 列为 `P0`。`WARN` 先确认是否由本次改动引入，再决定级别。
- 默认模式固定相对 `master`。工作区干净且停在 `master` 时没有可扫描的改动，不会回退到全仓扫描。
- 输出 `[触及核心热点提示]` 时，第 3 步重点核查对应模块。

### 3. 按范围读取参考文档

按改动触及范围按需加载对应参考文档，未触及的文档不读取：

| 触及范围 | 必读 |
|---|---|
| 后端、桌面壳、配置导入、持久层、工程门禁或前端接口契约 | `references/zevan-audit-checklist.md` |
| 新增抽象、公共函数、状态字段或跨文件重构 | `references/entropy-criteria.md` |
| 后端热路径、SQLite、进程或内存监控、后台轮询、缓存或性能优化改动 | `references/perf-and-metrics.md` |
| `ui/` 页面、组件、样式、动效、构建配置或静态资源托管 | `references/frontend-perf-and-ui.md` |
| 新增或修改测试 | `references/zevan-audit-checklist.md`「3.5 测试与开源洁净度」及 `references/entropy-criteria.md`「5. 常见反模式」 |

读取后逐文件对照 `git diff` 核查。

### 4. 运行门禁

按改动范围运行，命令与 `.github/workflows/ci.yml` 保持一致。纯文档或技能改动跳过编译构建，但须核对文内文件路径、命令与章节锚点全部有效。

```bash
# 熵基线与依赖方向门禁，结构、依赖或脚本有改动时运行
node scripts/entropy-check.mjs

# 前端改动，ui/ 有改动时运行
pnpm --dir ui run lint
pnpm --dir ui run typecheck
pnpm --dir ui run test
pnpm --dir ui run build

# Rust 改动，crates/、apps/ 或 Cargo.toml 有改动时运行
cargo fmt --all -- --check
cargo clippy --workspace --all-targets --locked -- -D warnings
cargo test --workspace --locked
```

- 已构建 `ui/dist` 时可追加 `node scripts/entropy-check.mjs --require-dist` 校验 `jsChunkKB` 基线。
- `pnpm --dir ui run build` 会运行 `ui/scripts/gen-icons.mjs`。未修改图标生成逻辑时，构建后检查 `apps/zevan-desktop/icons/` 与 `ui/public/favicon.svg` 是否出现无关差异。
- 改动 `ts-rs` 导出 DTO 时，运行 `cargo test` 后核查 `ui/src/lib/generated/` 是否同步且无残留脏文件。

### 5. 输出报告

只报告有源码证据的问题。每条问题给出 `文件路径:行号`、问题与证据、修复建议。分级标准如下：

- `P0`，提交前必改：安全漏洞；凭据或日志未脱敏；破坏受保护契约；并发死锁、热路径同步阻塞或显著内存与 rAF 永久泄漏；度量口径严重失真或跨命名空间误采；生产构建资源裁剪导致功能图标缺失；核心枚举漏分支导致状态错显；工程门禁因重构静默失效或命令失败；残留个人信息或非中性标识。
- `P1`，建议收敛：新增平行重复实现；违反单向分层依赖；未通过抽象必要性检验的浅层抽象；重复计算与可复用连接未复用；首屏体积膨胀与 rAF 布局抖动；CSS 过渡冲突或伪缩放盒模型；可由类型或静态门禁收口却仅靠人工记忆维护的易错边界；核心分支缺少回归测试；遗留半截迁移的废弃代码。
- `可选`：不构成缺陷的低优先级架构整理与细节打磨建议，例如 `references/entropy-criteria.md`「2. 可选建议」所列事项。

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

- `scripts/preflight-scan.mjs`：位于仓库根目录 `scripts/`，零依赖 Node 预检脚本。自测命令：`node --test scripts/preflight-scan.test.mjs`。
- `scripts/entropy-check.mjs`：位于仓库根目录 `scripts/`，熵基线与依赖方向门禁脚本，基线位于 `scripts/entropy-baseline.json`。自测命令：`node --test scripts/entropy-check.test.mjs`。
- `references/zevan-audit-checklist.md`：受保护契约核查表、隐式调用高危区、分模块检查点与工程防呆及门禁防漂移细则。
- `references/entropy-criteria.md`：减熵判据、抽象必要性检验、原则冲突裁决规则与常见反模式。
- `references/perf-and-metrics.md`：后端热路径、常驻内存、连接池、SQLite 查询、后台轮询与度量真实性检查清单。
- `references/frontend-perf-and-ui.md`：前端打包体积、资源裁剪、WebView2 生命周期、动画帧与桌面端 UI 工程质感检查清单。
