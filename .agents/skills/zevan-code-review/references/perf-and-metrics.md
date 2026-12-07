# 后端性能与度量真实性审查清单

本文档覆盖 Zevan 后端热路径开销、常驻内存与连接池复用、SQLite 查询、后台轮询以及性能度量与优化证据的真实性核查。改动触及 MCP 转发热路径、缓存、存储层、进程或内存监控、后台轮询或性能优化时加载。

---

## 1. 后端热路径与异步 I/O

重点核查 `crates/zevan-core/src/mcp_server.rs`、`crates/zevan-core/src/naming.rs`、`crates/zevan-core/src/redact.rs` 与 `crates/zevan-core/src/state/` 中的请求转发链路：

- **禁止热路径大载荷多重克隆**：核查 `call_tool`、`tools/list` 等高频入口，禁止对大 JSON 请求体、工具 schema 集合或响应载荷做无谓 `.clone()`、重复序列化或反复解析。
- **禁止热路径逐词堆分配脱敏**：脱敏处理须按需遍历或原地裁剪，禁止在每次调用转发时对整段参数和结果按字符或词元拆出大量临时 `String`。
- **禁止在 Tokio 异步 worker 上直接同步写盘**：严禁在异步处理函数中直接调用阻塞的 SQLite 写入、同步日志落盘或同步文件操作阻塞执行器线程；耗时持久化须经受控阻塞池或有界后台通道异步批量刷盘。
- **不得绕过惰性视图缓存**：核查 `SessionView` 与 `SessionViewBuilderCache` 的复用路径，禁止无会话请求、内联路由或资源透传分支绕过缓存急切重建全套工具映射。
- **预计算高频只读值与静态查找**：目录指纹 `catalog_fp`、配置摘要等高频只读值须在配置变更时预计算缓存，禁止在每次请求或轮询中重复计算哈希；固定键名或状态匹配优先采用 O(1) 静态查找表或 `match`，避免热路径反复构造正则或线性扫描。

---

## 2. 常驻内存、连接池与 SQLite

重点核查 `crates/zevan-core/src/state/`、`crates/zevan-core/src/managed/`、`crates/zevan-core/src/upstream.rs`、`crates/zevan-core/src/store.rs` 与 `crates/zevan-core/src/store/calls.rs`：

- **动态容器显式驱逐与容量封顶**：
  - 按上游或会话维度增长的内存容器，包括目录缓存、单飞锁 `auto_probe_locks`、探活令牌表 `AutoProbeTokenTable`、`state/session_registry/` 会话表与 `ServiceLogStore`，必须在配置重载、删除上游或会话断开时显式驱逐无主条目。
  - 内存日志与缓存必须设置单服务条数或字节上限，例如 `DEFAULT_SERVICE_LOG_CAPACITY` 与 `MAX_LOG_LINE_BYTES`，防止网关常驻运行后 RSS 线性增长。
- **共享 `reqwest::Client` 连接复用**：
  - HTTP 与旧版 HTTP+SSE 上游转发、启动探活及离线退避复检必须复用进程级共享 `reqwest::Client`。
  - 禁止在热路径、单次探测或轮询回调里重复 `Client::builder().build()`，避免丢失 TCP 连接池与 TLS 会话复用并持续累积句柄与内存。
- **SQLite 索引覆盖与查询收敛**：
  - 核查调用历史分页、时间范围筛选、项目与状态过滤及统计汇总 SQL，确认 `WHERE` 与 `ORDER BY` 命中已有索引，避免在大表上触发全表扫描或临时排序。
  - 同一次分页或概览查询禁止重复执行等价 `COUNT(*)`，禁止在循环中按上游或项目逐条查库制造 N+1 查询。

---

## 3. 后台轮询与锁外系统调用

重点核查 `apps/zevan-desktop/src/main.rs`、`crates/zevan-core/src/process_memory.rs` 与 `crates/zevan-core/src/state/probe_scheduler/`：

- **后台刷新节流与事件过滤**：
  - 桌面端托盘状态监听、离线复检循环与管理面实时推送须过滤无关事件并设置最小刷新间隔。
  - 禁止低频配置变更或单次工具调用触发高频全量概览聚合查询，或向广播通道制造无节流事件风暴。
- **系统调用与探测移出锁作用域**：
  - 进程内存采样、目录存在性探测、文件读取与外部命令探测严禁放在写锁或高频共享读锁内部执行。
  - 先在短作用域内克隆所需 PID、路径或配置快照并立即释锁，在锁外完成系统调用后再按需写回。
- **高频采样带 TTL 与过期驱逐**：
  - 进程内存等外部状态采样须保留短 TTL 缓存并在写入时清理失效 PID 条目，防范短时并发拉取放大系统调用开销。

---

## 4. 度量真实性与优化证据校验

涉及监控指标、资源占用展示或宣称提速、降内存、减体积的改动，按以下口径核查真实性：

- **内存口径对齐任务管理器**：
  - Windows 进程内存采样须在 `crates/zevan-core/src/process_memory.rs` 优先读取 `PROCESS_MEMORY_COUNTERS_EX2` 的 `PrivateWorkingSetSize` 对齐任务管理器口径，Linux 优先取 `RssAnon` 并在缺失时回退 `VmRSS`，不得将共享工作集混作独占占用。
  - 涉及 `K32EmptyWorkingSet` 或 `trim_current_process_working_set` 等工作集修剪时，禁止仅拿修剪后的瞬间工作集读数宣称真实降内存，须同步核对 Commit 占用及正常交互后的物理驻留回弹。
- **进程树聚合与跨命名空间边界**：
  - 本地托管与 `stdio` 子进程内存监控须按 Windows `JobObject` 或 Unix `ProcessGroup` 聚合全部子孙进程及并发多实例，不得只采直接子进程单 PID 而漏计 `npx`、`uvx`、`node` 派生进程。
  - Windows 或 WSL2 环境下严禁把 `crates/zevan-core/src/docker.rs` 管理的 Docker 容器内部 Linux PID 传入宿主机 `OpenProcess`，避免跨命名空间误采宿主机同名进程导致数据失真。
- **计时区间完整覆盖阻塞链路**：
  - 调用耗时 `duration_ms` 等延迟指标须完整覆盖真实请求与阻塞链路，禁止在同步写库、结果脱敏或反序列化之前提前截断计时制造虚假低延迟。
- **性能宣称可复现对照**：
  - 宣称降低内存、缩短响应耗时或减小包体的改动，核查验证证据是否基于同配置 `release` 二进制与 `ui/dist` 生产构建，是否明确区分冷启动与热态读数及采样窗口。
  - 禁止用 `debug` 构建读数、单次偶然采样或修改度量口径后的不可比数字作为优化结论。

---

## 5. 常见性能与度量缺陷速查

审查中检出下表模式时，按对应级别给出源码证据与修复建议：

| 典型模式 | 重点核查位置 | 默认级别 |
|---|---|---|
| Tokio 异步 worker 直接执行同步 SQLite 写盘或同步日志文件写入 | `mcp_server.rs`、`store.rs`、`managed/` | `P0` |
| 按上游或会话增长的内存容器缺少驱逐与容量上限导致 RSS 线性泄漏 | `state/`、`managed/`、`upstream.rs` | `P0` |
| Docker 容器 Linux PID 传入宿主机 `OpenProcess` 或内存/耗时口径严重失真 | `process_memory.rs`、`docker.rs`、`mcp_server.rs` | `P0` |
| 热路径大载荷多重克隆、绕过 `SessionView` 缓存或重复计算配置指纹 | `mcp_server.rs`、`naming.rs`、`state/session_registry/` | `P1` |
| 探活或请求热路径反复新建 `reqwest::Client` 丢失连接池与 TLS 复用 | `upstream.rs`、`sse_client.rs`、`probe_scheduler/` | `P1` |
| SQLite 高频查询缺少覆盖索引、重复 `COUNT(*)` 或写锁内发起系统调用 | `store.rs`、`store/calls.rs`、`process_memory.rs` | `P1` |
| 仅凭 `EmptyWorkingSet` 瞬间读数或 `debug` 构建数据宣称内存与性能收益 | 性能优化说明与度量采样实现 | `P1` |
