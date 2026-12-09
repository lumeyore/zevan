import { hexToRgb, isHexColor } from '@/lib/palette';

export interface Point {
  x: number;
  y: number;
}

export interface HubGeometry {
  cx: number;
  cy: number;
  r: number;
}

export interface CubicBezierCurve {
  p0: Point;
  p1: Point;
  p2: Point;
  p3: Point;
}

export interface CometTailGeometry {
  // Comet head arc-length position
  headDist: number;
  // Comet tail start arc-length position
  startDist: number;
  // Effective trail length
  tailLen: number;
}

export const SILENT_DASH_PATTERN: readonly [number, number] = [4, 5];
export const IDLE_WIRE_WIDTH = 1.05;
export const IDLE_DASHED_WIRE_WIDTH = 1;

const LINK_CUBICS = new WeakMap<readonly Point[], CubicBezierCurve>();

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
 * Build canonical cubic Bezier control points for a horizontal-tangent S-curve
 * @param x0 Start X coordinate
 * @param y0 Start Y coordinate
 * @param x1 End X coordinate
 * @param y1 End Y coordinate
 * @param curvature Horizontal handle ratio, defaulting to 0.5 for symmetry
 * @returns Cubic Bezier control points
 */
export function buildLinkControlPoints(
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  curvature = 0.5,
): CubicBezierCurve {
  const dx = (x1 - x0) * curvature;
  return {
    p0: { x: x0, y: y0 },
    p1: { x: x0 + dx, y: y0 },
    p2: { x: x1 - dx, y: y1 },
    p3: { x: x1, y: y1 },
  };
}

/**
 * Retrieve the canonical cubic Bezier control points associated with a sampled link curve
 * @param pts Sampled curve point array
 * @returns Associated cubic Bezier control points or null
 */
export function getLinkControlPoints(pts: readonly Point[] | null): CubicBezierCurve | null {
  return pts ? (LINK_CUBICS.get(pts) ?? null) : null;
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
 * @returns Sampled curve points linked to their exact cubic Bezier control points
 */
export function buildLinkCurve(
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  curvature = 0.5,
): Point[] {
  const cubic = buildLinkControlPoints(x0, y0, x1, y1, curvature);
  const pts = sampleCubic(cubic.p0, cubic.p1, cubic.p2, cubic.p3);
  LINK_CUBICS.set(pts, cubic);
  return pts;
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
 * Build a stable geometric identity key for a topology wire curve
 * @param pts Curve points
 * @returns Canonical endpoint key or null when invalid
 */
export function wireEdgeKey(pts: readonly Point[] | null): string | null {
  if (!pts || pts.length < 2) return null;
  const first = pts[0];
  const last = pts[pts.length - 1];
  return `${first.x.toFixed(2)},${first.y.toFixed(2)}->${last.x.toFixed(2)},${last.y.toFixed(2)}`;
}

/**
 * Stroke a resting or highlighted topology edge in a single uniform pass using native cubic Bezier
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
  const cubic = getLinkControlPoints(pts);

  ctx.save();
  ctx.beginPath();
  if (options.dashed) {
    ctx.setLineDash([...SILENT_DASH_PATTERN]);
  }
  if (cubic) {
    ctx.moveTo(cubic.p0.x, cubic.p0.y);
    ctx.bezierCurveTo(cubic.p1.x, cubic.p1.y, cubic.p2.x, cubic.p2.y, cubic.p3.x, cubic.p3.y);
  } else {
    pts.forEach((p, idx) => {
      if (idx === 0) ctx.moveTo(p.x, p.y);
      else ctx.lineTo(p.x, p.y);
    });
  }
  ctx.strokeStyle = options.color;
  ctx.lineWidth = width;
  ctx.globalAlpha = alpha;
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  ctx.stroke();
  ctx.restore();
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
 * Draw a single-pass tapered gradient comet ribbon with a bright core head along a curve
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

  const {
    headDist: headD,
    startDist: startD,
    tailLen,
  } = computeCometTailGeometry(total, progress, slim);
  const head = polyAt(path, headD);

  ctx.save();
  if (tailLen > 1e-3) {
    const steps = 20;
    const samples: Point[] = [];
    for (let i = 0; i <= steps; i += 1) {
      const p = polyAt(path, startD + (tailLen * i) / steps);
      const prev = samples[samples.length - 1];
      if (!prev || Math.hypot(p.x - prev.x, p.y - prev.y) > 1e-4) {
        samples.push(p);
      }
    }
    const lastSample = samples[samples.length - 1];
    if (lastSample && Math.hypot(head.x - lastSample.x, head.y - lastSample.y) > 1e-4) {
      samples.push(head);
    }

    const count = samples.length;
    if (count >= 2) {
      const minHalf = slim ? 0.4 : 0.45;
      const maxHalf = slim ? 1.55 : 1.75;
      const left: Point[] = [];
      const right: Point[] = [];
      let prevNx = 0;
      let prevNy = 0;
      let hasNormal = false;

      for (let i = 0; i < count; i += 1) {
        const a = samples[Math.max(0, i - 1)];
        const b = samples[Math.min(count - 1, i + 1)];
        let dx = b.x - a.x;
        let dy = b.y - a.y;
        let segLen = Math.hypot(dx, dy);
        if (segLen < 1e-4 && i > 0) {
          dx = samples[i].x - samples[i - 1].x;
          dy = samples[i].y - samples[i - 1].y;
          segLen = Math.hypot(dx, dy);
        }
        let nx = prevNx;
        let ny = prevNy;
        if (segLen >= 1e-4) {
          nx = -dy / segLen;
          ny = dx / segLen;
          prevNx = nx;
          prevNy = ny;
          hasNormal = true;
        } else if (!hasNormal) {
          break;
        }
        const u = i / (count - 1);
        const half = minHalf + (maxHalf - minHalf) * u;
        left.push({ x: samples[i].x + nx * half, y: samples[i].y + ny * half });
        right.push({ x: samples[i].x - nx * half, y: samples[i].y - ny * half });
      }

      const tailStart = samples[0];
      const tip = samples[count - 1];
      if (
        hasNormal &&
        left.length === count &&
        Math.hypot(tip.x - tailStart.x, tip.y - tailStart.y) > 1e-4
      ) {
        const endAngle = Math.atan2(prevNy, prevNx);
        ctx.beginPath();
        ctx.moveTo(left[0].x, left[0].y);
        for (let i = 1; i < count; i += 1) {
          ctx.lineTo(left[i].x, left[i].y);
        }
        ctx.arc(tip.x, tip.y, maxHalf, endAngle, endAngle - Math.PI, true);
        for (let i = count - 2; i >= 0; i -= 1) {
          ctx.lineTo(right[i].x, right[i].y);
        }
        ctx.closePath();

        const grad = ctx.createLinearGradient(tailStart.x, tailStart.y, tip.x, tip.y);
        const rgb = isHexColor(color) ? hexToRgb(color) : null;
        if (rgb) {
          const rgba = (a: number) => `rgba(${rgb.r},${rgb.g},${rgb.b},${a})`;
          grad.addColorStop(0, rgba(0));
          grad.addColorStop(0.45, rgba(0.22));
          grad.addColorStop(0.8, rgba(0.62));
          grad.addColorStop(1, rgba(0.92));
          ctx.globalAlpha = 1;
        } else {
          grad.addColorStop(0, 'rgba(255,255,255,0)');
          grad.addColorStop(1, color);
          ctx.globalAlpha = 0.88;
        }
        ctx.fillStyle = grad;
        ctx.fill();
      }
    }
  }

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
