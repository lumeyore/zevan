import { clearFlightSlotText, hasFlightSlot, setFlightSlotText } from '@/lib/flight-slot';
import { formatDuration, formatDurationExactMs } from '@/lib/format';
import { translate } from '@/lib/locale-store';
import { hexToRgb, isHexColor, rgbToHex, withHexAlpha } from '@/lib/palette';
export interface Point {
  x: number;
  y: number;
}
export interface HubGeometry {
  cx: number;
  cy: number;
  r: number;
}

export interface HubWaveSpec {
  // Current ripple radius
  radius: number;
  // Current stroke width
  lineWidth: number;
  // Current opacity
  alpha: number;
}

export interface HubRippleSnapshot {
  // Whether within the active ripple window
  active: boolean;
  // Single-ring ripple parameters
  wave: HubWaveSpec | null;
  // Center hub scale factor
  hubScale: number;
  // Whether to render subtle center hub rim feedback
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
  // Whether dark theme is active
  isDark: boolean;
  // Default resting solid light-gray edge color
  neutral: string;
  // Dashed light-gray color for empty or unbound edges
  idle: string;
  // Muted light-gray color for unrelated or disabled edges
  dim: string;
}

export interface TopologyWireStyle {
  // Edge stroke color
  color: string;
  // Edge opacity
  alpha: number;
  // Edge stroke width
  width: number;
  // Whether edge is dashed
  dashed: boolean;
}

/**
 * Blend a node accent color into the canvas background as an opaque muted color
 * @param colorHex 6-digit hex accent color
 * @param isDark Whether dark theme is active
 * @returns Opaque muted hex color string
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
 * Return the neutral light-gray edge palette for the active theme
 * @param isDark Whether dark theme is active
 * @returns Neutral edge color set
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
 * Resolve topology edge stroke parameters for resting and hover-focus states
 * @param params Hover state, reachability, and palette options
 * @returns Unified edge stroke style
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
 * Clamp a numeric value within a closed interval
 * @param value Input value
 * @param min Lower bound
 * @param max Upper bound
 * @returns Clamped value
 */
export function clampNum(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max);
}

/**
 * Compute normalized progress within an interval
 * @param t Current time
 * @param t0 Start time
 * @param t1 End time
 * @returns Progress in [0, 1]
 */
export function rangeProgress(t: number, t0: number, t1: number): number {
  if (t1 <= t0) return t >= t1 ? 1 : 0;
  return clampNum((t - t0) / (t1 - t0), 0, 1);
}

/**
 * Linearly interpolate between two numbers
 * @param a Start value
 * @param b End value
 * @param p Interpolation factor
 * @returns Interpolated value
 */
export function lerpNum(a: number, b: number, p: number): number {
  return a + (b - a) * p;
}

/**
 * Create a cubic Bezier easing evaluator
 * @param x1 Control point 1 X coordinate
 * @param y1 Control point 1 Y coordinate
 * @param x2 Control point 2 X coordinate
 * @param y2 Control point 2 Y coordinate
 * @returns Easing mapping function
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
 * Strong ease-out curve evaluator
 */
export const easeOutStrong = createCubicBezier(0.23, 1, 0.32, 1);

/**
 * Compute symmetric smoothstep easing progress
 * @param t Raw progress
 * @returns Smoothed progress
 */
export function smoothEase(t: number): number {
  const c = clampNum(t, 0, 1);
  return c < 0.5 ? 2 * c * c : 1 - (-2 * c + 2) ** 2 / 2;
}

/**
 * Compute single-ring ripple snapshot parameters for the center hub at elapsed seconds
 * @param hub Center hub geometry
 * @param localSec Seconds elapsed since ripple start
 * @returns Single-ring ripple and pulse snapshot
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
 * Draw a subtle expanding single-ring ripple around the center hub
 * @param ctx 2D canvas rendering context
 * @param hub Center hub coordinates and radius
 * @param localSec Seconds elapsed since ripple start
 * @param color Hex accent color
 * @param hubEl Center hub DOM element
 * @param reducedMotion Whether reduced-motion fallback is enabled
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
    // Draw a single static hairline ring in reduced-motion mode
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
 * Compute the geometric vertical midpoint of visible right ports clamped inside canvas margins
 * @param portYs Visible right-port Y coordinates
 * @param canvasHeight Total canvas height
 * @param verticalMargin Minimum top/bottom safe margin
 * @returns Target center hub Y coordinate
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
 * Compute dynamic vertical gap for a topology node column
 * @param itemCount Visible card count in the column
 * @returns Clamped vertical gap in pixels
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
 * Compute background concentric ring radii that fit within canvas bounds without clipping
 * @param hubRadius Center hub radius
 * @param halfHeight Half of canvas height
 * @param halfWidth Half of canvas width
 * @param margin Minimum clearance to canvas border in pixels
 * @returns In-bounds concentric ring radii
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
 * Draw background concentric scale rings on the canvas
 * @param ctx 2D canvas rendering context
 * @param cx Center X coordinate
 * @param cy Center Y coordinate
 * @param strokeStyle Ring stroke color
 * @param radii Concentric ring radii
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
 * Sample a cubic Bezier curve into discrete points
 * @param p0 Start point
 * @param p1 Control point 1
 * @param p2 Control point 2
 * @param p3 End point
 * @param steps Sampling segment count
 * @returns Discrete point array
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
 * Build discrete points for a symmetric horizontal-tangent S-curve
 * @param x0 Start X coordinate
 * @param y0 Start Y coordinate
 * @param x1 End X coordinate
 * @param y1 End Y coordinate
 * @param curvature Horizontal handle ratio, defaulting to 0.5 for symmetry
 * @returns Sampled curve points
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
 * Compute total arc length of a polyline
 * @param pts Polyline points
 * @returns Total length in pixels
 */
export function polyLen(pts: Point[]): number {
  let total = 0;
  for (let i = 1; i < pts.length; i += 1) {
    total += Math.hypot(pts[i].x - pts[i - 1].x, pts[i].y - pts[i - 1].y);
  }
  return total;
}

/**
 * Sample coordinates on a polyline at a target arc-length distance
 * @param pts Polyline points
 * @param dist Target arc-length distance
 * @returns Interpolated point coordinates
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
 * Stroke a resting or highlighted topology edge in a single uniform pass
 * @param ctx 2D canvas rendering context
 * @param pts Curve points
 * @param options Line style and opacity options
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
  // Comet head arc-length position
  headDist: number;
  // Comet tail start arc-length position
  startDist: number;
  // Effective trail length
  tailLen: number;
}

/**
 * Compute head and tail arc-length interval for a curve comet
 * @param total Total curve arc length
 * @param progress Travel progress in [0, 1]
 * @param slim Whether to use a compact trail
 * @returns Head and tail arc-length parameters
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
 * Draw a gradient-tailed comet with a bright core head along a curve
 * @param ctx 2D canvas rendering context
 * @param pts Curve points
 * @param progress Travel progress in [0, 1]
 * @param color Comet hex accent color
 * @param reverse Whether to travel in reverse along the curve
 * @param slim Whether to use a compact trail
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

/** Build the unique canvas scope key for an upstream service */
export function getServerKey(srv: {
  scopedId?: string | null;
  scope: string;
  rawName?: string | null;
  id: string;
}): string {
  return srv.scopedId || `${srv.scope}/${srv.rawName || srv.id}`;
}

/** Strip the `@<project>` suffix from an event ID to match aggregated client nodes */
export function stripClientScope(clientId: string): string {
  const idx = clientId.indexOf('@');
  return idx >= 0 ? clientId.slice(0, idx) : clientId;
}

/** Extract the project scope identifier from a `<client>@<project>` event ID */
export function extractClientScopeProject(clientId?: string | null): string | null {
  if (!clientId) return null;
  const idx = clientId.indexOf('@');
  if (idx < 0) return null;
  const pid = clientId.slice(idx + 1).trim();
  return pid.length > 0 ? pid : null;
}

export interface FlightJobBase {
  // Unique task identifier
  id: string;
  // Client node identifier
  clientId: string;
  // Client display name
  clientName: string;
  // Client hex accent color
  clientColorHex: string;
  // Raw upstream service name
  serverLabel: string | null;
  // Target tool name
  toolName: string;
  // Animation start timestamp
  start: number;
  // Inbound leg duration in ms
  tIn: number;
  // Center hub dwell duration in ms
  tHub: number;
  // Outbound leg duration in ms
  tOut: number;
  // Minimum execution pulse duration in ms
  minExec: number;
  // Return leg first-half duration in ms
  tBack1: number;
  // Center hub return dwell duration in ms
  tBackHub: number;
  // Return leg final-half duration in ms
  tBack2: number;
  // Whether blocked by policy
  blocked: boolean;
  // Whether this is a preview replay
  preview: boolean;
  // Whether the call has completed
  finished: boolean;
  // Whether the call succeeded
  ok: boolean;
  // Total call duration in ms
  durationMs: number;
  // Completion offset from start in ms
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

/** Advance timed-out pending tasks and compute the current 7-beat phase for this frame */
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
  // Inbound curve points
  inPts: Point[] | null;
  // Outbound curve points
  outPts: Point[] | null;
  // Disconnected node link flag
  disconnected?: boolean;
  // Client card DOM element
  clientCard?: HTMLElement;
  // Client port dot DOM element
  clientPort?: HTMLElement;
  // Client duration text DOM element
  clientStat?: HTMLElement;
  // Client default duration text
  baseClientStatText?: string;
  // Client default duration tooltip
  baseClientStatTitle?: string;
  // Service card DOM element
  serverCard?: HTMLElement;
  // Service port dot DOM element
  serverPort?: HTMLElement;
  // Service tool label DOM element
  serverChip?: HTMLElement;
  // Service duration text DOM element
  serverStat?: HTMLElement;
  // Service default tool label text
  baseChipText: string;
  // Service active-execution tool label text
  activeChipLabel: string;
  // Service default duration text
  baseStatText?: string;
  // Service default duration tooltip
  baseStatTitle?: string;
  // Service highlight hex color
  serverColorHex: string;
  // Expanded project group container highlight callback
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
  // Default footer log text to restore
  baseFootText?: string;
  // Default footer log tooltip to restore
  baseFootTitle?: string;
  isDark: boolean;
  errColor: string;
  reducedMotion: boolean;
  defaultTagColor?: string;
  resolveBinding: (job: T) => FlightNodeBinding;
}

/** Render the shared 7-beat beam state machine, node feedback, and hub badge across both canvases */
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

  // Clean up finished or disconnected tasks in reverse order and restore node text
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

  // Draw end-to-end highlighted edges and port feedback for all active calls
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

  const setClientStat = (binding: FlightNodeBinding, text: string, title = '') => {
    if (!binding.clientStat) return;
    setFlightSlotText(binding.clientStat, text);
    binding.clientStat.title = title;
  };
  const setFoot = (text: string, exactMs?: string) => {
    if (!footLog) return;
    setFlightSlotText(footLog, text);
    footLog.title = exactMs
      ? translate('overview.topology.exactDuration', { summary: text, ms: exactMs })
      : text;
  };
  const requestingLabel = translate('overview.ripple.requestingStat');
  const blockedStatLabel = translate('overview.ripple.blockedStat');

  for (const entry of preparedEntries) {
    const { job, beat, binding, cCol, sCol } = entry;
    const prefix = job.preview ? translate('overview.ripple.previewPrefix') : '';
    const srvPrefix = job.serverLabel ? `${job.serverLabel}__` : '';
    const fullTool = `${srvPrefix}${job.toolName}`;

    if (beat.kind === 'reduced') {
      drawHubRipples(ctx, hub, 0.12, job.blocked ? errColor : sCol, hubCircle, true);
      showTag = true;
      tagText = job.blocked
        ? translate('overview.ripple.blockedTag', { tool: job.toolName })
        : job.finished
          ? `${job.ok ? '✓' : '✕'} ${formatDuration(job.durationMs)}`
          : `${job.serverLabel || 'gateway'} · ${job.toolName}`;
      tagColor = job.blocked ? errColor : sCol;
      if (job.blocked) {
        setClientStat(binding, blockedStatLabel);
      } else if (job.finished) {
        setClientStat(
          binding,
          formatDuration(job.durationMs),
          formatDurationExactMs(job.durationMs) ?? '',
        );
      } else {
        setClientStat(binding, requestingLabel);
      }
      const logText = job.blocked
        ? translate('overview.ripple.blockedLog', { prefix, tool: job.toolName })
        : job.finished
          ? translate('overview.ripple.receivedLog', {
              prefix,
              mark: job.ok ? '✓' : '✕',
              client: job.clientName,
              tool: fullTool,
              duration: formatDuration(job.durationMs),
            })
          : `${prefix}${job.clientName} → ${fullTool}`;
      setFoot(
        logText,
        !job.blocked && job.finished ? formatDurationExactMs(job.durationMs) : undefined,
      );
      continue;
    }

    if (beat.hubInSec !== null) {
      drawHubRipples(ctx, hub, beat.hubInSec, job.blocked ? errColor : cCol, hubCircle, false);
    }
    if (beat.hubBackSec !== null) {
      drawHubRipples(ctx, hub, beat.hubBackSec, sCol, hubCircle, false);
    }

    if (beat.kind === 'in') {
      if (binding.inPts) drawTopologyComet(ctx, binding.inPts, beat.progress, cCol, false);
      setClientStat(binding, requestingLabel);
      setFoot(`${prefix}${job.clientName} → /gateway`);
    } else if (beat.kind === 'hub') {
      setClientStat(binding, requestingLabel);
      showTag = true;
      tagText = job.blocked
        ? translate('overview.ripple.hubBlockedTag', { tool: job.toolName })
        : job.serverLabel
          ? `${job.serverLabel} · ${job.toolName}`
          : job.toolName;
      tagColor = cCol;
      setFoot(
        job.blocked
          ? translate('overview.ripple.blockedLog', { prefix, tool: fullTool })
          : translate('overview.ripple.routingLog', { prefix, tool: fullTool }),
      );
    } else if (beat.kind === 'blocked') {
      showTag = true;
      tagText = translate('overview.ripple.blockedTag', { tool: job.toolName });
      tagColor = errColor;
      setClientStat(binding, blockedStatLabel);
    } else if (beat.kind === 'out') {
      if (binding.outPts) drawTopologyComet(ctx, binding.outPts, beat.progress, sCol, false);
      setClientStat(binding, requestingLabel);
      showTag = true;
      tagText = job.serverLabel ? `${job.serverLabel} · ${job.toolName}` : job.toolName;
      tagColor = sCol;
      setFoot(translate('overview.ripple.routingLog', { prefix, tool: fullTool }));
    } else if (beat.kind === 'exec') {
      const formattedLive = formatDuration(beat.liveMs);
      setClientStat(binding, requestingLabel);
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
      setFoot(
        translate('overview.ripple.executingLog', {
          prefix,
          server: job.serverLabel || 'gateway',
          tool: job.toolName,
          duration: formattedLive,
        }),
      );
    } else if (beat.kind === 'back1') {
      if (binding.outPts) drawTopologyComet(ctx, binding.outPts, beat.progress, sCol, true);
      setClientStat(binding, requestingLabel);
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
      setClientStat(binding, requestingLabel);
      showTag = true;
      tagText = `${job.ok ? '✓' : '✕'} ${formatDuration(job.durationMs)}`;
      tagColor = sCol;
    } else if (beat.kind === 'back2') {
      const formattedDuration = formatDuration(job.durationMs);
      const exactDuration = formatDurationExactMs(job.durationMs);
      if (binding.inPts) drawTopologyComet(ctx, binding.inPts, beat.progress, cCol, true);
      setClientStat(binding, formattedDuration, exactDuration ?? '');
      setFoot(
        translate('overview.ripple.receivedLog', {
          prefix,
          mark: job.ok ? '✓' : '✕',
          client: job.clientName,
          tool: fullTool,
          duration: formattedDuration,
        }),
        exactDuration,
      );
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
