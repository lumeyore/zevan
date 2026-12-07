# 前端性能与桌面端 UI 工程质感审查清单

本文档覆盖 Zevan 前端管理台的打包体积、资源裁剪、WebView2 生命周期、动画帧与高频渲染，以及桌面端交互质感与文案规范。改动触及 `ui/` 页面、组件、样式、动效、构建配置或前端静态资源托管时加载。

---

## 1. 打包体积、资源裁剪与 WebView2 生命周期

重点核查 `ui/vite.config.ts`、`ui/public/theme-boot.js`、`ui/src/App.tsx` 与 `crates/zevan-core/src/api/mod.rs`：

- **非首屏按需懒加载与分包收敛**：
  - 非首屏页面、重型表单抽屉与工具调试弹窗应优先按需动态导入，合理拆分 vendor chunk，避免单入口 JS 随新增页面或重依赖持续膨胀。
  - 对照 `scripts/entropy-baseline.json` 的 `jsChunkKB` 上限核查增量体积；禁止重新引入 `lucide-react` 造成双图标库并存。
- **构建期图标裁剪白名单一致**：
  - 核查 `ui/vite.config.ts` 的 `CROSS_FILE_ICON_WEIGHTS`、`scanUsedPhosphorWeights` 与 `pruneUnusedPhosphorWeights` 插件逻辑，确保源码中所有 `@phosphor-icons/react` 图标引用的 `weight` 属性（含跨组件传递图标引用）均被完整保留。
  - 凡开发态正常显示但生产构建后因字重被裁导致功能图标缺失的，直接判 `P0`。
- **内嵌静态资源缓存与 WebView2 V8 Code Cache**：
  - 核查 `crates/zevan-core/src/api/mod.rs` 中 `serve_embedded_file` 托管的 `ui/dist` 资源响应头。
  - 带内容哈希的 JS 与 CSS 产物应核查强缓存头如 `Cache-Control: public, max-age=31536000, immutable`，入口 `index.html` 保持不强缓存，以命中 WebView2 V8 Code Cache 并加速托盘销毁重建开窗。
- **首屏防闪烁引导与首帧一致**：
  - 核查 `ui/public/theme-boot.js` 写入的暗色类、根字号 `--zv-root-size`、字体栈 `--zv-font-sans` 与侧栏宽度 `--zv-sidebar-width`，必须与 `ui/src/lib/theme.tsx`、`ui/src/index.css` 及 React 首帧渲染结果完全一致，避免窗口冷启或重建时首帧闪烁与布局跳动。

---

## 2. 动画帧、高频事件与列表渲染

重点核查 `ui/src/components/route-topology.tsx`、`ui/src/components/project-route-canvas.tsx`、`ui/src/lib/route-ripples.ts`、`ui/src/components/sidebar-resource-usage.tsx` 与各列表页：

- **rAF 循环后台停机与防队列泄漏**：
  - 所有 `requestAnimationFrame` 循环必须处理 `document.hidden` 与容器宽高为 `0` 的场景，及时清理过期动画粒子并主动中止循环，严禁后台永久空转或队列持续堆积。
  - 窗口隐藏或切换至非活跃 Tab 时默认卸载或挂起画布渲染，禁止不可见画布持续消耗 CPU 与 GPU。
- **禁止帧循环内读写交错引发布局抖动**：
  - Canvas 与 rAF 回调内严禁交错执行 DOM 布局读取如 `getBoundingClientRect`、`offsetWidth` 与样式写入。
  - 节点几何坐标与容器尺寸须在 `ResizeObserver` 或布局变更阶段缓存，帧循环内仅做纯绘制与合成层更新。
- **高频 SSE 就近订阅与轻重轮询分离**：
  - 高频 SSE 事件须在最小消费组件就近订阅，禁止在 `ui/src/App.tsx` 或顶层页面将单次调用事件扩散为整树重渲染，或重复触发全量接口拉取。
  - 侧栏资源占用、状态浮层等高频轻量轮询须调用轻量专用接口，不得复用全量总览聚合端点。
- **长列表引用稳定与虚拟滚动**：
  - 工具列表、调用历史等可能超过 50 项的长列表，核查传给子项与 `React.memo` 组件的回调和对象引用是否稳定，避免父层状态微变导致整表重渲染。
  - 数据规模可能持续增长的列表，核查是否采用 `@tanstack/react-virtual` 虚拟滚动。
- **画布直写插槽隔离**：
  - 使用 `ui/src/components/flight-text-slot.tsx` 的路由节点标签，核查帧动画仅更新 `data-flight-live` 子节点，React 渲染路径不直接覆盖其文本内容。

---

## 3. 桌面端 UI 交互质感、热区与克制文案

本节仅检查可凭源码直接判定的交互、盒模型、可访问性与文案缺陷，不涉及主观审美争论或代码格式：

- **禁止 CSS 过渡冲突与性能滥用**：
  - 禁止在同一元素叠加会互相覆盖 `transition-property` 的类名，例如 `ui/src/index.css` 定义的 `@utility press` 与 Tailwind `transition-colors` 共用导致按压或换色过渡失效。
  - 禁止使用无差别 `transition-all`，不得在大量静态元素上滥用 `will-change`。
- **禁止伪缩放交互控件**：
  - 严禁使用 `transform: scale()` 缩小 `Switch`、复选框或按钮等交互控件，防止视觉盒与占位盒脱节、低 DPI 焦点环发虚或点击热区错位；需要紧凑尺寸时直接调整 `ui/src/components/desktop-switch.tsx` 或对应组件的真实宽高类名。
- **异步首屏防空态闪烁与弹层连续性**：
  - 异步页面首屏数据尚未返回前禁止直接渲染空态文案，防止先闪空态再跳出内容。
  - Dialog、Popover、Drawer 与菜单须复用统一克制的进出场微过渡，避免生硬 0ms 跳变或浮夸动画；主题换色继续沿用 `theme-switching` 冻结机制。
- **圆角、相对字号、焦点态与高危确认**：
  - 遵循桌面端中小圆角与嵌套同心圆角，横向按钮、状态徽章与标签禁用 `rounded-full` 大胶囊。
  - 字号优先使用 `rem` 相对单位跟随 `--zv-root-size` 缩放，避免写死大批 `px` 导致用户调节字号失效。
  - 图标按钮须保证有效点击热区与清晰 `focus-visible` 键盘焦点态；高危删除、清空与重置操作一律走 `ui/src/components/confirm-dialog.tsx` 弹窗二次确认，禁用长按确认。
- **界面文案极简与术语一致**：
  - 不在页面堆砌大段解释性说明、冗余提示横幅或重复元数据，确需解释的内容统一收进 `ui/src/components/info-tooltip.tsx` 的 `ⓘ` Tooltip。
  - 逐项排查新增或修改文案是否混入已废弃旧术语，例如「场景预设」「未探测」「覆写」「访问令牌」，确保全站状态词与核心概念口径一致。

---

## 4. 常见前端性能与 UI 工程缺陷速查

审查中检出下表模式时，按对应级别给出源码证据与修复建议：

| 典型模式 | 重点核查位置 | 默认级别 |
|---|---|---|
| Phosphor 图标 `weight` 未入白名单导致生产构建图标缺失 | `ui/vite.config.ts`、`ui/src/` | `P0` |
| rAF 循环未处理 `document.hidden` 或 0 尺寸导致后台空转与队列泄漏 | `route-topology.tsx`、`project-route-canvas.tsx`、`route-ripples.ts` | `P0` |
| React 渲染路径覆盖 `FlightTextSlot` 的 `data-flight-live` 直写节点 | `flight-text-slot.tsx` 及画布调用方 | `P0` |
| 首屏体积突破基线、高频 SSE 触发顶层整树重绘或 rAF 交错读写布局 | `ui/vite.config.ts`、`App.tsx`、画布与列表页 | `P1` |
| 哈希静态资源缺少强缓存头，或 `theme-boot.js` 与 React 首帧主题/侧栏宽度不同步 | `crates/zevan-core/src/api/mod.rs`、`theme-boot.js`、`theme.tsx` | `P1` |
| 同一元素叠加冲突 `transition`、无差别 `transition-all` 或伪缩放控件 | `ui/src/index.css`、组件类名与 `desktop-switch.tsx` | `P1` |
| 首屏加载前闪现空态、横向按钮用 `rounded-full` 或混入已废弃旧术语 | `ui/src/pages/`、`ui/src/components/` | `P1` |
