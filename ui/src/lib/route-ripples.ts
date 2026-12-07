import { clearFlightSlotText, hasFlightSlot, setFlightSlotText } from '@/lib/flight-slot';
import { formatDuration, formatDurationExactMs } from '@/lib/format';
import { hexToRgb, isHexColor, rgbToHex, withHexAlpha } from '@/lib/palette';

export interface Point {
  // 横坐标像素值
  x: number;
  // 纵坐标像素值
  y: number;
}

export interface HubGeometry {
  // 圆心横坐标
  cx: number;
  // 圆心纵坐标
  cy: number;
  // 中心圆半径
  r: number;
}

export interface HubWaveSpec {
  // 当前波纹半径
  radius: number;
  // 当前描边线宽
  lineWidth: number;
  // 当前不透明度
  alpha: number;
}

export interface HubRippleSnapshot {
  // 是否处于波纹有效期内
  active: boolean;
  // 单圈波纹参数
  wave: HubWaveSpec | null;
  // 中心圆缩放倍率
  hubScale: number;
  // 是否附加中心圆轻描边反馈
  hubShadowActive: boolean;
}

export const HUB_RIPPLE_WINDOW_SEC = 0.32;
export const HUB_RIPPLE_MAX_EXPAND = 22;
export const SILENT_DASH_PATTERN: readonly [number, number] = [4, 5];
export const TOPOLOGY_CANVAS_BG_LIGHT = '#F8F9FA';
export const TOPOLOGY_CANVAS_BG_DARK = '#171920';
export const HIGHLIGHT_WIRE_BLEND_LIGHT = 0.8;
export const HIGHLIGHT_WIRE_BLEND_DARK = 0.85;
export const HIGHLIGHT_WIRE_WIDTH = 1.5;
export const MUTED_HIGHLIGHT_WIRE_WIDTH = 1.25;
export const IDLE_WIRE_WIDTH = 1.05;
export const IDLE_DASHED_WIRE_WIDTH = 1;
export const TOPOLOGY_NODE_GAP_MAX_PX = 12;
export const TOPOLOGY_NODE_GAP_MIN_PX = 6;

export interface TopologyWirePalette {
  // 是否深色主题
  isDark: boolean;
  // 默认静止浅灰实线色
  neutral: string;
  // 空态或未绑定浅灰虚线色
  idle: string;
  // 非关联或禁用淡化浅灰色
  dim: string;
}

export interface TopologyWireStyle {
  // 连线描边色
  color: string;
  // 连线不透明度
  alpha: number;
  // 连线宽度
  width: number;
  // 是否虚线
  dashed: boolean;
}

/**
 * 将节点原色与画布底色混合为不透明柔化实色
 * @param colorHex 节点六位十六进制原色
 * @param isDark 是否深色主题
 * @returns 不透明柔化十六进制色值
 */
export function resolveSoftHighlightColor(colorHex: string, isDark: boolean): string {
  if (!isHexColor(colorHex)) {
    return colorHex;
  }
  const weight = isDark ? HIGHLIGHT_WIRE_BLEND_DARK : HIGHLIGHT_WIRE_BLEND_LIGHT;
  const bgHex = isDark ? TOPOLOGY_CANVAS_BG_DARK : TOPOLOGY_CANVAS_BG_LIGHT;
  const fg = hexToRgb(colorHex);
  const bg = hexToRgb(bgHex);
  return rgbToHex(
    fg.r * weight + bg.r * (1 - weight),
    fg.g * weight + bg.g * (1 - weight),
    fg.b * weight + bg.b * (1 - weight),
  );
}

/**
 * 获取当前主题下的中性浅灰连线调色板
 * @param isDark 是否深色主题
 * @returns 中性连线色值集合
 */
export function getTopologyWirePalette(isDark: boolean): TopologyWirePalette {
  return {
    isDark,
    neutral: isDark ? 'rgba(255, 255, 255, 0.13)' : 'rgba(17, 18, 20, 0.12)',
    idle: isDark ? 'rgba(255, 255, 255, 0.14)' : 'rgba(17, 18, 20, 0.14)',
    dim: isDark ? 'rgba(255, 255, 255, 0.045)' : 'rgba(17, 18, 20, 0.045)',
  };
}

/**
 * 解析拓扑连线在静止态与悬停透视态下的样式参数
 * @param params 悬停状态、可达性与调色板参数
 * @returns 统一的连线绘制样式
 */
export function resolveTopologyWireStyle(params: {
  hasHover: boolean;
  highlighted: boolean;
  available: boolean;
  dashed?: boolean;
  useIdleColor?: boolean;
  allowMutedHighlight?: boolean;
  accentColor: string;
  palette: TopologyWirePalette;
}): TopologyWireStyle {
  const dashed = params.dashed ?? !params.available;
  if (params.hasHover) {
    if (params.highlighted && params.available) {
      return {
        color: resolveSoftHighlightColor(params.accentColor, params.palette.isDark),
        alpha: 1,
        width: HIGHLIGHT_WIRE_WIDTH,
        dashed,
      };
    }
    if (params.highlighted && params.allowMutedHighlight) {
      return {
        color: resolveSoftHighlightColor(params.accentColor, params.palette.isDark),
        alpha: 1,
        width: MUTED_HIGHLIGHT_WIRE_WIDTH,
        dashed: true,
      };
    }
    return {
      color: params.palette.dim,
      alpha: 1,
      width: IDLE_DASHED_WIRE_WIDTH,
      dashed,
    };
  }
  return {
    color: params.available
      ? params.palette.neutral
      : params.useIdleColor
        ? params.palette.idle
        : params.palette.dim,
    alpha: 1,
    width: dashed ? IDLE_DASHED_WIRE_WIDTH : IDLE_WIRE_WIDTH,
    dashed,
  };
}

/**
 * 钳制数值在闭区间内
 * @param value 输入数值
 * @param min 下界
 * @param max 上界
 * @returns 钳制结果
 */
export function clampNum(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max);
}

/**
 * 计算区间归一化进度
 * @param t 当前时刻
 * @param t0 起始时刻
 * @param t1 结束时刻
 * @returns 零到一之间的进度值
 */
export function rangeProgress(t: number, t0: number, t1: number): number {
  if (t1 <= t0) return t >= t1 ? 1 : 0;
  return clampNum((t - t0) / (t1 - t0), 0, 1);
}

/**
 * 执行线性插值
 * @param a 起始值
 * @param b 结束值
 * @param p 插值比例
 * @returns 插值结果
 */
export function lerpNum(a: number, b: number, p: number): number {
  return a + (b - a) * p;
}

/**
 * 生成三次贝塞尔缓动求值函数
 * @param x1 控制点一横坐标
 * @param y1 控制点一纵坐标
 * @param x2 控制点二横坐标
 * @param y2 控制点二纵坐标
 * @returns 缓动映射函数
 */
function createCubicBezier(x1: number, y1: number, x2: number, y2: number): (x: number) => number {
  return (x: number): number => {
    if (x <= 0) return 0;
    if (x >= 1) return 1;
    let u = x;
    for (let i = 0; i < 6; i += 1) {
      const mt = 1 - u;
      const cx = 3 * x1 * u * mt * mt + 3 * x2 * u * u * mt + u * u * u - x;
      const dx = 3 * x1 * mt * (1 - 3 * u) + 3 * x2 * u * (2 - 3 * u) + 3 * u * u;
      if (Math.abs(dx) < 1e-5) break;
      u = clampNum(u - cx / dx, 0, 1);
    }
    const mt = 1 - u;
    return 3 * y1 * u * mt * mt + 3 * y2 * u * u * mt + u * u * u;
  };
}

/**
 * 计算强缓出曲线进度
 */
export const easeOutStrong = createCubicBezier(0.23, 1, 0.32, 1);

/**
 * 计算对称平滑缓动进度
 * @param t 原始进度
 * @returns 平滑后的进度
 */
export function smoothEase(t: number): number {
  const c = clampNum(t, 0, 1);
  return c < 0.5 ? 2 * c * c : 1 - (-2 * c + 2) ** 2 / 2;
}

/**
 * 计算中心路由节点在指定秒数下的单圈小幅度波纹快照参数
 * @param hub 中心圆几何信息
 * @param localSec 相对波纹起点的秒数
 * @returns 单圈波纹与轻脉冲参数快照
 */
export function computeHubRippleSnapshot(hub: HubGeometry, localSec: number): HubRippleSnapshot {
  if (localSec < 0 || localSec > HUB_RIPPLE_WINDOW_SEC) {
    return {
      active: false,
      wave: null,
      hubScale: 1,
      hubShadowActive: false,
    };
  }

  const p = rangeProgress(localSec, 0, HUB_RIPPLE_WINDOW_SEC);
  const wave: HubWaveSpec | null =
    p > 0 && p < 1
      ? {
          radius: lerpNum(hub.r, hub.r + HUB_RIPPLE_MAX_EXPAND, easeOutStrong(p)),
          lineWidth: lerpNum(1.75, 0.85, p),
          alpha: (1 - p) * 0.66,
        }
      : null;

  const hubScale = localSec < 0.18 ? lerpNum(1.045, 1.0, easeOutStrong(localSec / 0.18)) : 1;

  return {
    active: true,
    wave,
    hubScale,
    hubShadowActive: localSec < 0.24,
  };
}

/**
 * 绘制中心路由单圈小幅度扩散波纹
 * @param ctx 画布二维绘图上下文
 * @param hub 中心圆几何坐标与半径
 * @param localSec 相对波纹起点的秒数
 * @param color 十六进制主题色值
 * @param hubEl 中心圆 DOM 节点
 * @param reducedMotion 是否开启减弱动画降级
 */
export function drawHubRipples(
  ctx: CanvasRenderingContext2D,
  hub: HubGeometry,
  localSec: number,
  color: string,
  hubEl?: HTMLElement | null,
  reducedMotion = false,
): void {
  if (localSec < 0 || localSec > HUB_RIPPLE_WINDOW_SEC) return;

  if (reducedMotion) {
    // 减弱动画模式绘制单圈静态细环
    ctx.save();
    ctx.beginPath();
    ctx.arc(hub.cx, hub.cy, hub.r + 8, 0, Math.PI * 2);
    ctx.strokeStyle = color;
    ctx.lineWidth = 1.4;
    ctx.globalAlpha = 0.32;
    ctx.stroke();
    ctx.restore();
    if (hubEl) {
      hubEl.style.boxShadow = `0 0 0 1.5px ${withHexAlpha(color, '4d')}`;
    }
    return;
  }

  const snap = computeHubRippleSnapshot(hub, localSec);
  if (!snap.active) return;

  if (snap.wave) {
    ctx.save();
    ctx.beginPath();
    ctx.arc(hub.cx, hub.cy, snap.wave.radius, 0, Math.PI * 2);
    ctx.strokeStyle = color;
    ctx.lineWidth = snap.wave.lineWidth;
    ctx.globalAlpha = snap.wave.alpha;
    ctx.stroke();
    ctx.restore();
  }

  if (hubEl) {
    hubEl.style.transform = `scale(${snap.hubScale.toFixed(4)})`;
    if (snap.hubShadowActive) {
      hubEl.style.boxShadow = `0 0 0 1.5px ${withHexAlpha(color, '55')}`;
    }
  }
}

/**
 * 计算右侧可见连接端口几何中点并钳制在画布安全垂直区间内
 * @param portYs 右侧可见端口纵坐标数组
 * @param canvasHeight 画布总高度
 * @param verticalMargin 上下最小安全边距
 * @returns 中心圆目标纵坐标
 */
export function computeSymmetricHubCenterY(
  portYs: readonly number[],
  canvasHeight: number,
  verticalMargin = 52,
): number {
  const fallback = canvasHeight / 2;
  if (portYs.length === 0 || canvasHeight <= 0) {
    return fallback;
  }
  let minY = Number.POSITIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  for (const y of portYs) {
    if (!Number.isFinite(y)) continue;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
  }
  if (!Number.isFinite(minY) || !Number.isFinite(maxY)) {
    return fallback;
  }
  const midY = (minY + maxY) / 2;
  const maxAllowed = Math.max(verticalMargin, canvasHeight - verticalMargin);
  return clampNum(midY, Math.min(verticalMargin, fallback), maxAllowed);
}

/**
 * 计算拓扑节点列动态垂直间隔
 * @param itemCount 当前列可见卡片数量
 * @returns 钳位后的间隔像素值
 */
export function computeTopologyNodeGap(itemCount: number): number {
  if (!Number.isFinite(itemCount) || itemCount <= 0) {
    return TOPOLOGY_NODE_GAP_MAX_PX;
  }
  const count = Math.ceil(itemCount);
  if (count <= 2) return TOPOLOGY_NODE_GAP_MAX_PX;
  if (count === 3) return 10;
  if (count === 4) return 8;
  if (count === 5) return 7;
  return TOPOLOGY_NODE_GAP_MIN_PX;
}

/**
 * 按画布实际尺寸计算不被边缘裁切的背景同心圆半径列表
 * @param hubRadius 中心圆半径
 * @param halfHeight 画布半高
 * @param halfWidth 画布半宽
 * @param margin 距画布边界最小留白像素
 * @returns 不越界的同心圆半径数组
 */
export function computeConcentricRingRadii(
  hubRadius: number,
  halfHeight: number,
  halfWidth?: number,
  margin = 16,
): number[] {
  const bound = halfWidth != null ? Math.min(halfHeight, halfWidth) : halfHeight;
  const maxRadius = Math.floor(bound - margin);
  const minInner = Math.max(46, Math.round(hubRadius + 20));
  if (maxRadius < minInner) return [];

  if (maxRadius >= 136) {
    return [48, 92, 136];
  }
  if (maxRadius >= 88) {
    return [46, Math.min(92, maxRadius)];
  }
  return [minInner];
}

/**
 * 绘制画布背景同心刻度圆环
 * @param ctx 画布二维绘图上下文
 * @param cx 圆心横坐标
 * @param cy 圆心纵坐标
 * @param strokeStyle 圆环颜色字符串
 * @param radii 同心环半径列表
 */
export function drawConcentricRings(
  ctx: CanvasRenderingContext2D,
  cx: number,
  cy: number,
  strokeStyle: string,
  radii: readonly number[] = [46, 92],
): void {
  ctx.save();
  ctx.strokeStyle = strokeStyle;
  ctx.lineWidth = 1;
  for (const radius of radii) {
    ctx.beginPath();
    ctx.arc(cx, cy, radius, 0, Math.PI * 2);
    ctx.stroke();
  }
  ctx.restore();
}

/**
 * 采样三次贝塞尔曲线为离散点列
 * @param p0 起点
 * @param p1 控制点一
 * @param p2 控制点二
 * @param p3 终点
 * @param steps 采样分段数
 * @returns 离散坐标点数组
 */
export function sampleCubic(p0: Point, p1: Point, p2: Point, p3: Point, steps = 44): Point[] {
  const pts: Point[] = [];
  for (let i = 0; i <= steps; i += 1) {
    const t = i / steps;
    const mt = 1 - t;
    pts.push({
      x: mt * mt * mt * p0.x + 3 * mt * mt * t * p1.x + 3 * mt * t * t * p2.x + t * t * t * p3.x,
      y: mt * mt * mt * p0.y + 3 * mt * mt * t * p1.y + 3 * mt * t * t * p2.y + t * t * t * p3.y,
    });
  }
  return pts;
}

/**
 * 构建左右严格对称水平切线 S 曲线点列
 * @param x0 起点横坐标
 * @param y0 起点纵坐标
 * @param x1 终点横坐标
 * @param y1 终点纵坐标
 * @param curvature 水平控制臂比例，默认 0.5 严格对称
 * @returns 采样后的曲线点列
 */
export function buildLinkCurve(
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  curvature = 0.5,
): Point[] {
  const dx = (x1 - x0) * curvature;
  return sampleCubic(
    { x: x0, y: y0 },
    { x: x0 + dx, y: y0 },
    { x: x1 - dx, y: y1 },
    { x: x1, y: y1 },
  );
}

/**
 * 计算折线总弧长
 * @param pts 折线点列
 * @returns 像素总长度
 */
export function polyLen(pts: Point[]): number {
  let total = 0;
  for (let i = 1; i < pts.length; i += 1) {
    total += Math.hypot(pts[i].x - pts[i - 1].x, pts[i].y - pts[i - 1].y);
  }
  return total;
}

/**
 * 按指定弧长距离采样折线上的坐标点
 * @param pts 折线点列
 * @param dist 目标弧长距离
 * @returns 对应位置的坐标点
 */
export function polyAt(pts: Point[], dist: number): Point {
  let acc = 0;
  for (let i = 1; i < pts.length; i += 1) {
    const seg = Math.hypot(pts[i].x - pts[i - 1].x, pts[i].y - pts[i - 1].y);
    if (acc + seg >= dist || i === pts.length - 1) {
      const t = seg === 0 ? 0 : clampNum((dist - acc) / seg, 0, 1);
      return {
        x: pts[i - 1].x + (pts[i].x - pts[i - 1].x) * t,
        y: pts[i - 1].y + (pts[i].y - pts[i - 1].y) * t,
      };
    }
    acc += seg;
  }
  return pts[pts.length - 1];
}

/**
 * 按单次均匀描边绘制静默连线或高亮实色连线
 * @param ctx 画布二维绘图上下文
 * @param pts 曲线点列
 * @param options 线型与透明度参数
 */
export function strokeTopologyWire(
  ctx: CanvasRenderingContext2D,
  pts: Point[] | null,
  options: {
    color: string;
    width?: number;
    dashed?: boolean;
    alpha?: number;
  },
): void {
  if (!pts || pts.length < 2) return;
  const width = options.width ?? IDLE_WIRE_WIDTH;
  const alpha = options.alpha ?? 1;

  ctx.save();
  ctx.beginPath();
  if (options.dashed) {
    ctx.setLineDash([...SILENT_DASH_PATTERN]);
  }
  pts.forEach((p, idx) => {
    if (idx === 0) ctx.moveTo(p.x, p.y);
    else ctx.lineTo(p.x, p.y);
  });
  ctx.strokeStyle = options.color;
  ctx.lineWidth = width;
  ctx.globalAlpha = alpha;
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  ctx.stroke();
  ctx.restore();
}

export interface CometTailGeometry {
  // 彗星头部弧长位置
  headDist: number;
  // 彗星尾部起点弧长位置
  startDist: number;
  // 有效尾迹长度
  tailLen: number;
}

/**
 * 计算曲线流光彗星的头尾弧长区间
 * @param total 曲线总弧长
 * @param progress 零到一的行进进度
 * @param slim 是否使用紧凑尾迹
 * @returns 头尾弧长参数
 */
export function computeCometTailGeometry(
  total: number,
  progress: number,
  slim = false,
): CometTailGeometry {
  if (total <= 0) {
    return { headDist: 0, startDist: 0, tailLen: 0 };
  }
  const headDist = total * clampNum(progress, 0, 1);
  const maxTail = Math.min(slim ? 54 : 62, total * (slim ? 0.34 : 0.36));
  const startDist = Math.max(0, headDist - maxTail);
  return {
    headDist,
    startDist,
    tailLen: headDist - startDist,
  };
}

/**
 * 在曲线上绘制原版渐变拖尾彗星与高亮核心头点
 * @param ctx 画布二维绘图上下文
 * @param pts 曲线点列
 * @param progress 零到一的行进进度
 * @param color 彗星主色十六进制值
 * @param reverse 是否沿曲线反向行进
 * @param slim 是否使用紧凑尾迹
 */
export function drawTopologyComet(
  ctx: CanvasRenderingContext2D,
  pts: Point[] | null,
  progress: number,
  color: string,
  reverse = false,
  slim = false,
): void {
  if (!pts || pts.length < 2) return;
  const path = reverse ? [...pts].reverse() : pts;
  const total = polyLen(path);
  if (total <= 0) return;

  const { headDist: headD, startDist: startD } = computeCometTailGeometry(total, progress, slim);
  const segs = 18;

  ctx.save();
  ctx.lineCap = 'round';
  for (let i = 0; i < segs; i += 1) {
    const d0 = startD + ((headD - startD) * i) / segs;
    const d1 = startD + ((headD - startD) * (i + 1)) / segs;
    const a = polyAt(path, d0);
    const b = polyAt(path, d1);
    const k = (i + 1) / segs;

    ctx.beginPath();
    ctx.moveTo(a.x, a.y);
    ctx.lineTo(b.x, b.y);
    ctx.strokeStyle = color;
    ctx.globalAlpha = k * k * 0.9;
    ctx.lineWidth = (slim ? 1.2 : 1.35) + k * (slim ? 1.9 : 2.25);
    ctx.stroke();
  }

  const head = polyAt(path, headD);
  ctx.beginPath();
  ctx.arc(head.x, head.y, slim ? 4.0 : 4.5, 0, Math.PI * 2);
  ctx.fillStyle = color;
  ctx.globalAlpha = 0.28;
  ctx.fill();

  ctx.beginPath();
  ctx.arc(head.x, head.y, slim ? 2.0 : 2.2, 0, Math.PI * 2);
  ctx.fillStyle = '#ffffff';
  ctx.globalAlpha = 0.96;
  ctx.fill();
  ctx.restore();
}

export const FLIGHT_TIMEOUT_MS = 60000;

export const DEFAULT_FLIGHT_TIMING = {
  tIn: 560,
  tHub: 280,
  tOut: 560,
  minExec: 360,
  tBack1: 480,
  tBackHub: 120,
  tBack2: 480,
} as const;

/** 生成上游服务在画布中的唯一作用域键 */
export function getServerKey(srv: {
  scopedId?: string | null;
  scope: string;
  rawName?: string | null;
  id: string;
}): string {
  return srv.scopedId || `${srv.scope}/${srv.rawName || srv.id}`;
}

/** 剥离事件 ID 中的 `@<project>` 后缀以匹配聚合节点 */
export function stripClientScope(clientId: string): string {
  const idx = clientId.indexOf('@');
  return idx >= 0 ? clientId.slice(0, idx) : clientId;
}

/** 从 `<client>@<project>` 事件 ID 中提取项目作用域标识 */
export function extractClientScopeProject(clientId?: string | null): string | null {
  if (!clientId) return null;
  const idx = clientId.indexOf('@');
  if (idx < 0) return null;
  const pid = clientId.slice(idx + 1).trim();
  return pid.length > 0 ? pid : null;
}

export interface FlightJobBase {
  // 任务唯一标识
  id: string;
  // 客户端节点标识
  clientId: string;
  // 客户端展示名称
  clientName: string;
  // 客户端主题十六进制色值
  clientColorHex: string;
  // 上游服务原始名称
  serverLabel: string | null;
  // 目标工具名称
  toolName: string;
  // 动画起点时间戳
  start: number;
  // 进站耗时毫秒
  tIn: number;
  // 中心微顿耗时毫秒
  tHub: number;
  // 出站耗时毫秒
  tOut: number;
  // 最短执行脉冲毫秒
  minExec: number;
  // 回程首段耗时毫秒
  tBack1: number;
  // 中心回执微顿毫秒
  tBackHub: number;
  // 回程末段耗时毫秒
  tBack2: number;
  // 是否被策略拦截
  blocked: boolean;
  // 是否预览回放
  preview: boolean;
  // 调用是否已完成
  finished: boolean;
  // 调用是否成功
  ok: boolean;
  // 调用总耗时毫秒
  durationMs: number;
  // 完成时刻相对起点偏移毫秒
  finishedElapsed: number | null;
}

export type FlightBeatEvaluation =
  | { kind: 'expired' }
  | { kind: 'reduced'; elapsed: number }
  | { kind: 'in'; elapsed: number; progress: number; hubInSec: null; hubBackSec: null }
  | { kind: 'hub'; elapsed: number; hubInSec: number | null; hubBackSec: null }
  | { kind: 'blocked'; elapsed: number; hubInSec: number | null; hubBackSec: null }
  | { kind: 'out'; elapsed: number; progress: number; hubInSec: number | null; hubBackSec: null }
  | { kind: 'exec'; elapsed: number; liveMs: number; hubInSec: number | null; hubBackSec: null }
  | { kind: 'back1'; elapsed: number; progress: number; hubInSec: number | null; hubBackSec: null }
  | { kind: 'back-hub'; elapsed: number; hubInSec: number | null; hubBackSec: number | null }
  | {
      kind: 'back2';
      elapsed: number;
      progress: number;
      hubInSec: number | null;
      hubBackSec: number | null;
    }
  | { kind: 'ripple-tail'; elapsed: number; hubInSec: number | null; hubBackSec: number | null };

/** 推进超时未回执任务并计算当前帧所处 7 拍阶段 */
export function evaluateFlightBeat(
  job: FlightJobBase,
  now: number,
  reducedMotion: boolean,
): FlightBeatEvaluation {
  const e = now - job.start;

  if (reducedMotion) {
    const doneAt = job.finished
      ? Math.max(900, (job.finishedElapsed ?? 0) + 450)
      : FLIGHT_TIMEOUT_MS;
    if (e >= doneAt) {
      return { kind: 'expired' };
    }
    return { kind: 'reduced', elapsed: e };
  }

  const p1 = job.tIn;
  const p2 = p1 + job.tHub;
  const p3 = p2 + job.tOut;

  if (!job.finished && e > FLIGHT_TIMEOUT_MS) {
    job.finished = true;
    job.ok = false;
    job.durationMs = Math.round(e);
    job.finishedElapsed = e;
  }

  const execEnd = job.finished
    ? Math.max(p3 + job.minExec, job.finishedElapsed ?? p3 + job.minExec)
    : Math.max(p3 + job.minExec, e + 16);

  const p4 = execEnd;
  const p5 = p4 + job.tBack1;
  const p6 = p5 + job.tBackHub;
  const p7 = p6 + job.tBack2;

  const rippleWindowMs = HUB_RIPPLE_WINDOW_SEC * 1000;
  const maxT = job.blocked
    ? Math.max(p2 + 380, p1 + rippleWindowMs)
    : Math.max(p7, p5 + rippleWindowMs);
  if (e >= maxT) {
    return { kind: 'expired' };
  }

  const hubInSec = e >= p1 && (e - p1) / 1000 <= HUB_RIPPLE_WINDOW_SEC ? (e - p1) / 1000 : null;
  const hubBackSec =
    !job.blocked && e >= p5 && (e - p5) / 1000 <= HUB_RIPPLE_WINDOW_SEC ? (e - p5) / 1000 : null;

  if (e < p1) {
    return {
      kind: 'in',
      elapsed: e,
      progress: smoothEase(e / p1),
      hubInSec: null,
      hubBackSec: null,
    };
  }
  if (e < p2) {
    return { kind: 'hub', elapsed: e, hubInSec, hubBackSec: null };
  }
  if (job.blocked) {
    return { kind: 'blocked', elapsed: e, hubInSec, hubBackSec: null };
  }
  if (e < p3) {
    return {
      kind: 'out',
      elapsed: e,
      progress: smoothEase((e - p2) / job.tOut),
      hubInSec,
      hubBackSec: null,
    };
  }
  if (e < p4) {
    const execSpan = Math.max(1, p4 - p3);
    const k = Math.min(1, (e - p3) / execSpan);
    const liveMs = job.finished ? Math.round(k * job.durationMs) : Math.max(1, Math.round(e));
    return { kind: 'exec', elapsed: e, liveMs, hubInSec, hubBackSec: null };
  }
  if (e < p5) {
    return {
      kind: 'back1',
      elapsed: e,
      progress: smoothEase((e - p4) / job.tBack1),
      hubInSec,
      hubBackSec: null,
    };
  }
  if (e < p6) {
    return { kind: 'back-hub', elapsed: e, hubInSec, hubBackSec };
  }
  if (e < p7) {
    return {
      kind: 'back2',
      elapsed: e,
      progress: smoothEase((e - p6) / job.tBack2),
      hubInSec,
      hubBackSec,
    };
  }
  return { kind: 'ripple-tail', elapsed: e, hubInSec, hubBackSec };
}

export interface FlightNodeBinding {
  // 进站曲线点列
  inPts: Point[] | null;
  // 出站曲线点列
  outPts: Point[] | null;
  // 关联节点连接断开标记
  disconnected?: boolean;
  // 客户端卡片节点
  clientCard?: HTMLElement;
  // 客户端接线点节点
  clientPort?: HTMLElement;
  // 客户端耗时文本节点
  clientStat?: HTMLElement;
  // 客户端耗时默认原值
  baseClientStatText?: string;
  // 客户端耗时默认悬浮提示
  baseClientStatTitle?: string;
  // 服务端卡片节点
  serverCard?: HTMLElement;
  // 服务端接线点节点
  serverPort?: HTMLElement;
  // 服务端工具标签节点
  serverChip?: HTMLElement;
  // 服务端耗时文本节点
  serverStat?: HTMLElement;
  // 服务端工具标签默认原值
  baseChipText: string;
  // 服务端执行态工具标签文本
  activeChipLabel: string;
  // 服务端耗时默认原值
  baseStatText?: string;
  // 服务端耗时默认悬浮提示
  baseStatTitle?: string;
  // 服务端高亮十六进制色值
  serverColorHex: string;
  // 展开分组外框高亮回调
  highlightGroupWrap?: (color: string) => void;
}

export interface RenderTopologyFlightsParams<T extends FlightJobBase> {
  ctx: CanvasRenderingContext2D;
  now: number;
  jobs: T[];
  hub: HubGeometry;
  hubCircle?: HTMLElement | null;
  hubTag?: HTMLElement | null;
  footLog?: HTMLElement | null;
  // 底栏日志默认还原文本
  baseFootText?: string;
  // 底栏日志默认悬浮提示
  baseFootTitle?: string;
  isDark: boolean;
  errColor: string;
  reducedMotion: boolean;
  defaultTagColor?: string;
  resolveBinding: (job: T) => FlightNodeBinding;
}

/** 渲染双画布共享的 7 拍光束状态机、节点反馈与中心浮标 */
export function renderTopologyFlights<T extends FlightJobBase>(
  params: RenderTopologyFlightsParams<T>,
): { showTag: boolean; tagText: string; tagColor: string } {
  const {
    ctx,
    now,
    jobs,
    hub,
    hubCircle,
    hubTag,
    footLog,
    baseFootText,
    baseFootTitle,
    isDark,
    errColor,
    reducedMotion,
    defaultTagColor = '',
    resolveBinding,
  } = params;

  const glowClientNode = (
    card: HTMLElement | undefined,
    port: HTMLElement | undefined,
    col: string,
  ) => {
    if (card) {
      card.style.boxShadow = isDark
        ? '0 6px 16px -10px rgba(0,0,0,0.65)'
        : '0 6px 16px -10px rgba(15,23,42,0.16)';
    }
    if (port) {
      port.style.borderColor = col;
      port.style.background = col;
    }
  };

  const glowServerNode = (
    card: HTMLElement | undefined,
    port: HTMLElement | undefined,
    col: string,
    portCol = col,
  ) => {
    if (card) {
      card.style.borderColor = withHexAlpha(col, isDark ? '59' : '4d');
      card.style.boxShadow = `0 6px 16px -12px ${withHexAlpha(col, '2e')}`;
    }
    if (port) {
      port.style.borderColor = portCol;
      port.style.background = portCol;
    }
  };

  // 倒序清理已结束或断开任务并还原节点文本
  const activeEntries: Array<{
    job: T;
    beat: Exclude<FlightBeatEvaluation, { kind: 'expired' }>;
    binding: FlightNodeBinding;
  }> = [];
  let removedPreviewOrDisconnected = false;
  let removedAny = false;

  for (let i = jobs.length - 1; i >= 0; i -= 1) {
    const job = jobs[i];
    const binding = resolveBinding(job);
    const beat = evaluateFlightBeat(job, now, reducedMotion);
    if (binding.disconnected || beat.kind === 'expired') {
      removedAny = true;
      if (binding.serverChip) {
        binding.serverChip.style.backgroundColor = '';
        binding.serverChip.style.borderColor = '';
        binding.serverChip.style.color = '';
        clearFlightSlotText(binding.serverChip, binding.baseChipText);
      }
      if (job.preview || binding.disconnected || hasFlightSlot(binding.serverStat)) {
        if (binding.serverStat && binding.baseStatText !== undefined) {
          clearFlightSlotText(binding.serverStat, binding.baseStatText);
          binding.serverStat.title = binding.baseStatTitle ?? '';
        }
      }
      if (job.preview || binding.disconnected || hasFlightSlot(binding.clientStat)) {
        if (binding.clientStat && binding.baseClientStatText !== undefined) {
          clearFlightSlotText(binding.clientStat, binding.baseClientStatText);
          binding.clientStat.title = binding.baseClientStatTitle ?? '';
        }
      }
      if (job.preview || binding.disconnected) removedPreviewOrDisconnected = true;
      jobs.splice(i, 1);
      continue;
    }
    activeEntries.push({ job, beat, binding });
  }

  if (
    activeEntries.length === 0 &&
    (removedPreviewOrDisconnected || (removedAny && hasFlightSlot(footLog))) &&
    footLog &&
    baseFootText !== undefined
  ) {
    clearFlightSlotText(footLog, baseFootText);
    footLog.title = baseFootTitle ?? '';
  }

  activeEntries.reverse();

  const preparedEntries = activeEntries.map(({ job, beat, binding }) => {
    const cCol = job.blocked ? errColor : job.clientColorHex;
    const sCol = job.blocked || (job.finished && !job.ok) ? errColor : binding.serverColorHex;
    const cWireCol = resolveSoftHighlightColor(cCol, isDark);
    const sWireCol = resolveSoftHighlightColor(sCol, isDark);
    const hasActivePath = beat.kind !== 'ripple-tail';
    return { job, beat, binding, cCol, sCol, cWireCol, sWireCol, hasActivePath };
  });

  // 绘制全部活跃调用的端到端高亮连线与端口反馈
  for (const entry of preparedEntries) {
    if (!entry.hasActivePath) continue;
    const { job, binding, sCol, cWireCol, sWireCol } = entry;
    if (binding.inPts) {
      strokeTopologyWire(ctx, binding.inPts, {
        color: cWireCol,
        alpha: 1,
        width: HIGHLIGHT_WIRE_WIDTH,
      });
      glowClientNode(binding.clientCard, binding.clientPort, cWireCol);
    }
    if (!job.blocked && binding.outPts) {
      strokeTopologyWire(ctx, binding.outPts, {
        color: sWireCol,
        alpha: 1,
        width: HIGHLIGHT_WIRE_WIDTH,
      });
      glowServerNode(binding.serverCard, binding.serverPort, sCol, sWireCol);
      binding.highlightGroupWrap?.(sCol);
    }
  }

  let showTag = false;
  let tagText = '';
  let tagColor = defaultTagColor;

  // 在完整高亮连线上叠加彗星粒子、中心波纹与状态文本
  for (const entry of preparedEntries) {
    const { job, beat, binding, cCol, sCol } = entry;
    const prefix = job.preview ? '[路由预览] ' : '';

    if (beat.kind === 'reduced') {
      drawHubRipples(ctx, hub, 0.12, job.blocked ? errColor : sCol, hubCircle, true);
      showTag = true;
      tagText = job.blocked
        ? `✕ 已拦截 ${job.toolName}`
        : job.finished
          ? `${job.ok ? '✓' : '✕'} ${formatDuration(job.durationMs)}`
          : `${job.serverLabel || 'gateway'} · ${job.toolName}`;
      tagColor = job.blocked ? errColor : sCol;
      if (binding.clientStat) {
        if (job.blocked) {
          setFlightSlotText(binding.clientStat, '已拦截');
          binding.clientStat.title = '';
        } else if (job.finished) {
          setFlightSlotText(binding.clientStat, formatDuration(job.durationMs));
          binding.clientStat.title = formatDurationExactMs(job.durationMs) ?? '';
        } else {
          setFlightSlotText(binding.clientStat, '请求中…');
          binding.clientStat.title = '';
        }
      }
      if (footLog) {
        const srvPrefix = job.serverLabel ? `${job.serverLabel}__` : '';
        const logText = job.blocked
          ? `${prefix}✕ 网关拦截 ${job.toolName}`
          : job.finished
            ? `${prefix}${job.ok ? '✓' : '✕'} ${job.clientName} 收到 ${srvPrefix}${job.toolName} (${formatDuration(job.durationMs)})`
            : `${prefix}${job.clientName} → ${srvPrefix}${job.toolName}`;
        const exactMs =
          !job.blocked && job.finished ? formatDurationExactMs(job.durationMs) : undefined;
        setFlightSlotText(footLog, logText);
        footLog.title = exactMs ? `${logText} · 精确耗时 ${exactMs}` : logText;
      }
      continue;
    }

    if (beat.hubInSec !== null) {
      drawHubRipples(ctx, hub, beat.hubInSec, job.blocked ? errColor : cCol, hubCircle, false);
    }
    if (beat.hubBackSec !== null) {
      drawHubRipples(ctx, hub, beat.hubBackSec, sCol, hubCircle, false);
    }

    const srvPrefix = job.serverLabel ? `${job.serverLabel}__` : '';

    if (beat.kind === 'in') {
      if (binding.inPts) drawTopologyComet(ctx, binding.inPts, beat.progress, cCol, false);
      if (binding.clientStat) {
        setFlightSlotText(binding.clientStat, '请求中…');
        binding.clientStat.title = '';
      }
      if (footLog) {
        const text = `${prefix}${job.clientName} → /gateway`;
        setFlightSlotText(footLog, text);
        footLog.title = text;
      }
    } else if (beat.kind === 'hub') {
      if (binding.clientStat) {
        setFlightSlotText(binding.clientStat, '请求中…');
        binding.clientStat.title = '';
      }
      showTag = true;
      tagText = job.blocked
        ? `拦截 · ${job.toolName}`
        : job.serverLabel
          ? `${job.serverLabel} · ${job.toolName}`
          : job.toolName;
      tagColor = cCol;
      if (footLog) {
        const text = job.blocked
          ? `${prefix}✕ 网关拦截 ${srvPrefix}${job.toolName}`
          : `${prefix}Zevan 路由 → ${srvPrefix}${job.toolName}`;
        setFlightSlotText(footLog, text);
        footLog.title = text;
      }
    } else if (beat.kind === 'blocked') {
      showTag = true;
      tagText = `✕ 已拦截 ${job.toolName}`;
      tagColor = errColor;
      if (binding.clientStat) {
        setFlightSlotText(binding.clientStat, '已拦截');
        binding.clientStat.title = '';
      }
    } else if (beat.kind === 'out') {
      if (binding.outPts) drawTopologyComet(ctx, binding.outPts, beat.progress, sCol, false);
      if (binding.clientStat) {
        setFlightSlotText(binding.clientStat, '请求中…');
        binding.clientStat.title = '';
      }
      showTag = true;
      tagText = job.serverLabel ? `${job.serverLabel} · ${job.toolName}` : job.toolName;
      tagColor = sCol;
      if (footLog) {
        const text = `${prefix}Zevan 路由 → ${srvPrefix}${job.toolName}`;
        setFlightSlotText(footLog, text);
        footLog.title = text;
      }
    } else if (beat.kind === 'exec') {
      const formattedLive = formatDuration(beat.liveMs);
      if (binding.clientStat) {
        setFlightSlotText(binding.clientStat, '请求中…');
        binding.clientStat.title = '';
      }
      if (binding.serverChip) {
        setFlightSlotText(binding.serverChip, `▶ ${binding.activeChipLabel}`);
        binding.serverChip.style.backgroundColor = withHexAlpha(sCol, isDark ? '38' : '22');
        binding.serverChip.style.borderColor = withHexAlpha(sCol, isDark ? '7a' : '5c');
        binding.serverChip.style.color = sCol;
      }
      if (binding.serverStat) {
        setFlightSlotText(binding.serverStat, formattedLive);
        binding.serverStat.title = formatDurationExactMs(beat.liveMs) ?? '';
      }
      if (footLog) {
        const text = `${prefix}${job.serverLabel || 'gateway'} 执行 ${job.toolName} · ${formattedLive}`;
        setFlightSlotText(footLog, text);
        footLog.title = text;
      }
    } else if (beat.kind === 'back1') {
      if (binding.outPts) drawTopologyComet(ctx, binding.outPts, beat.progress, sCol, true);
      if (binding.clientStat) {
        setFlightSlotText(binding.clientStat, '请求中…');
        binding.clientStat.title = '';
      }
      if (binding.serverChip) {
        setFlightSlotText(
          binding.serverChip,
          job.preview ? binding.baseChipText : binding.activeChipLabel,
        );
        binding.serverChip.style.backgroundColor = '';
        binding.serverChip.style.borderColor = '';
        binding.serverChip.style.color = '';
      }
      if (binding.serverStat) {
        setFlightSlotText(binding.serverStat, formatDuration(job.durationMs));
        binding.serverStat.title = formatDurationExactMs(job.durationMs) ?? '';
      }
    } else if (beat.kind === 'back-hub') {
      if (binding.clientStat) {
        setFlightSlotText(binding.clientStat, '请求中…');
        binding.clientStat.title = '';
      }
      showTag = true;
      tagText = `${job.ok ? '✓' : '✕'} ${formatDuration(job.durationMs)}`;
      tagColor = sCol;
    } else if (beat.kind === 'back2') {
      const formattedDuration = formatDuration(job.durationMs);
      const exactDuration = formatDurationExactMs(job.durationMs);
      if (binding.inPts) drawTopologyComet(ctx, binding.inPts, beat.progress, cCol, true);
      if (binding.clientStat) {
        setFlightSlotText(binding.clientStat, formattedDuration);
        binding.clientStat.title = exactDuration ?? '';
      }
      if (footLog) {
        const text = `${prefix}${job.ok ? '✓' : '✕'} ${job.clientName} 收到 ${srvPrefix}${job.toolName} (${formattedDuration})`;
        setFlightSlotText(footLog, text);
        footLog.title = exactDuration ? `${text} · 精确耗时 ${exactDuration}` : text;
      }
    }
  }

  if (hubTag) {
    hubTag.style.opacity = showTag ? '1' : '0';
    hubTag.style.transform = showTag
      ? 'translate(-50%, 0) scale(1)'
      : 'translate(-50%, 4px) scale(0.96)';
    if (showTag) {
      hubTag.textContent = tagText;
      hubTag.style.borderColor = withHexAlpha(tagColor, '66');
      hubTag.style.color = tagColor;
    }
  }

  return { showTag, tagText, tagColor };
}
