import { describe, expect, it } from 'vitest';
import {
  buildLinkControlPoints,
  buildLinkCurve,
  drawTopologyComet,
  getLinkControlPoints,
  type Point,
  strokeTopologyWire,
  wireEdgeKey,
} from '@/lib/route-geometry';
import {
  DEFAULT_FLIGHT_TIMING,
  type FlightJobBase,
  paintTopologyFlights,
  prepareTopologyFlights,
  renderTopologyFlights,
  resolveSoftHighlightColor,
} from '@/lib/route-ripples';

interface GradientRecord {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
  stops: Array<{ offset: number; color: string }>;
}

function createGeometryCanvasSpy() {
  const bezierCalls: Array<{
    from: Point;
    cp1: Point;
    cp2: Point;
    to: Point;
    color: string;
    width: number;
  }> = [];
  const lineToCoords: Point[] = [];
  const arcCoords: Array<{ x: number; y: number; r: number }> = [];
  const gradients: GradientRecord[] = [];
  const strokeOps: Array<{ color: string; isBezier: boolean; start: Point | null }> = [];
  const fillOps: Array<{ style: unknown; closed: boolean; hasMove: boolean; alpha: number }> = [];

  let moveStart: Point | null = null;
  let hasBezier = false;
  let closed = false;
  let lastBezierArgs: [number, number, number, number, number, number] | null = null;

  const ctx = {
    strokeStyle: '',
    fillStyle: '' as unknown,
    lineWidth: 1,
    globalAlpha: 1,
    lineCap: 'butt',
    lineJoin: 'miter',
    save: () => {},
    restore: () => {},
    setLineDash: () => {},
    beginPath: () => {
      moveStart = null;
      hasBezier = false;
      closed = false;
      lastBezierArgs = null;
    },
    moveTo: (x: number, y: number) => {
      if (!moveStart) moveStart = { x, y };
      lineToCoords.push({ x, y });
    },
    lineTo: (x: number, y: number) => {
      lineToCoords.push({ x, y });
    },
    bezierCurveTo: (
      cp1x: number,
      cp1y: number,
      cp2x: number,
      cp2y: number,
      x: number,
      y: number,
    ) => {
      hasBezier = true;
      lastBezierArgs = [cp1x, cp1y, cp2x, cp2y, x, y];
    },
    arc: (x: number, y: number, r: number) => {
      arcCoords.push({ x, y, r });
    },
    closePath: () => {
      closed = true;
    },
    createLinearGradient: (x0: number, y0: number, x1: number, y1: number) => {
      const rec: GradientRecord = { x0, y0, x1, y1, stops: [] };
      gradients.push(rec);
      return {
        addColorStop: (offset: number, color: string) => {
          rec.stops.push({ offset, color });
        },
      };
    },
    stroke: () => {
      strokeOps.push({ color: ctx.strokeStyle, isBezier: hasBezier, start: moveStart });
      if (hasBezier && moveStart && lastBezierArgs) {
        const [cp1x, cp1y, cp2x, cp2y, x, y] = lastBezierArgs;
        bezierCalls.push({
          from: moveStart,
          cp1: { x: cp1x, y: cp1y },
          cp2: { x: cp2x, y: cp2y },
          to: { x, y },
          color: ctx.strokeStyle,
          width: ctx.lineWidth,
        });
      }
    },
    fill: () => {
      fillOps.push({
        style: ctx.fillStyle,
        closed,
        hasMove: moveStart !== null,
        alpha: ctx.globalAlpha,
      });
    },
  };

  return {
    ctx: ctx as unknown as CanvasRenderingContext2D,
    bezierCalls,
    lineToCoords,
    arcCoords,
    gradients,
    strokeOps,
    fillOps,
  };
}

function makeJob(overrides: Partial<FlightJobBase> = {}): FlightJobBase {
  return {
    id: 'job-alpha-1',
    clientId: 'alpha-client',
    clientName: 'Alpha Client',
    clientColorHex: '#2563eb',
    serverLabel: 'svc-query',
    toolName: 'search',
    start: 0,
    ...DEFAULT_FLIGHT_TIMING,
    blocked: false,
    preview: false,
    finished: false,
    ok: true,
    durationMs: 0,
    finishedElapsed: null,
    ...overrides,
  };
}

describe('route-geometry native Bezier wires, tapered comet ribbon, and flight deduplication', () => {
  it('strokes buildLinkCurve wires via native ctx.bezierCurveTo matching canonical control points', () => {
    const spy = createGeometryCanvasSpy();
    const curve = buildLinkCurve(40, 80, 260, 160);
    const expected = buildLinkControlPoints(40, 80, 260, 160);

    expect(getLinkControlPoints(curve)).toEqual(expected);

    strokeTopologyWire(spy.ctx, curve, { color: '#2563eb', width: 1.5 });

    expect(spy.strokeOps).toHaveLength(1);
    expect(spy.bezierCalls).toHaveLength(1);
    expect(spy.bezierCalls[0]).toMatchObject({
      from: expected.p0,
      cp1: expected.p1,
      cp2: expected.p2,
      to: expected.p3,
      color: '#2563eb',
      width: 1.5,
    });
    // Only the initial moveTo is recorded, not 44 polyline lineTo chords
    expect(spy.lineToCoords).toHaveLength(1);
  });

  it('renders drawTopologyComet as a single closed gradient ribbon fill with zero strokes and no NaNs', () => {
    const spy = createGeometryCanvasSpy();
    const curve = buildLinkCurve(40, 120, 334, 170);

    drawTopologyComet(spy.ctx, curve, 0.55, '#2563eb', false, false);

    // Zero multi-segment stroke() calls; 1 closed ribbon fill + 2 head circle fills
    expect(spy.strokeOps).toHaveLength(0);
    expect(spy.fillOps).toHaveLength(3);
    expect(spy.fillOps[0]).toMatchObject({ closed: true, hasMove: true, alpha: 1 });
    expect(spy.gradients).toHaveLength(1);
    expect(spy.gradients[0].stops[0]).toEqual({ offset: 0, color: 'rgba(37,99,235,0)' });
    expect(spy.gradients[0].stops[spy.gradients[0].stops.length - 1]?.offset).toBe(1);
    expect(spy.lineToCoords.every((pt) => Number.isFinite(pt.x) && Number.isFinite(pt.y))).toBe(
      true,
    );
    expect(
      spy.arcCoords.every(
        (a) => Number.isFinite(a.x) && Number.isFinite(a.y) && Number.isFinite(a.r),
      ),
    ).toBe(true);
  });

  it('guards zero-length, ultra-short, and collapsed comet tails cleanly without NaNs', () => {
    const curve = buildLinkCurve(40, 120, 334, 170);

    for (const progress of [0, 0.00001, 1]) {
      const spy = createGeometryCanvasSpy();
      drawTopologyComet(spy.ctx, curve, progress, '#10b981');
      expect(spy.strokeOps).toHaveLength(0);
      expect(spy.lineToCoords.every((pt) => Number.isFinite(pt.x) && Number.isFinite(pt.y))).toBe(
        true,
      );
      expect(
        spy.arcCoords.every(
          (a) => Number.isFinite(a.x) && Number.isFinite(a.y) && Number.isFinite(a.r),
        ),
      ).toBe(true);
    }

    const collapsed = createGeometryCanvasSpy();
    drawTopologyComet(
      collapsed.ctx,
      [
        { x: 100, y: 100 },
        { x: 100, y: 100 },
      ],
      0.5,
      '#10b981',
    );
    expect(collapsed.strokeOps).toHaveLength(0);
    expect(collapsed.fillOps).toHaveLength(0);
  });

  it('deduplicates concurrent flight wire strokes (last-writer-wins) and exposes activeEdgeKeys for base-pass skipping', () => {
    const spy = createGeometryCanvasSpy();
    const hub = { cx: 360, cy: 170, r: 26 };
    const inPts = buildLinkCurve(40, 120, 334, 170);
    const outPts = buildLinkCurve(386, 170, 620, 120);
    const inKey = wireEdgeKey(inPts);
    const outKey = wireEdgeKey(outPts);
    expect(inKey).not.toBeNull();
    expect(outKey).not.toBeNull();

    const older = makeJob({
      id: 'alpha-1',
      clientColorHex: '#2563eb',
      start: 0,
    });
    const newer = makeJob({
      id: 'alpha-2',
      clientColorHex: '#7c3aed',
      start: 100,
    });

    const prepared = prepareTopologyFlights({
      ctx: spy.ctx,
      now: 900,
      jobs: [older, newer],
      hub,
      isDark: false,
      errColor: '#e11d48',
      reducedMotion: false,
      resolveBinding: (job) => ({
        inPts,
        outPts,
        baseChipText: '',
        activeChipLabel: job.toolName,
        serverColorHex: job.id === 'alpha-2' ? '#059669' : '#d97706',
      }),
    });

    // Base pass can skip both edges via activeEdgeKeys
    expect(prepared.activeEdgeKeys.has(inKey as string)).toBe(true);
    expect(prepared.activeEdgeKeys.has(outKey as string)).toBe(true);

    paintTopologyFlights(prepared);

    // Exactly 2 wire strokes total (1 inbound + 1 outbound) even with 2 overlapping jobs;
    // any remaining stroke is strictly the center hub ripple arc (start === null, isBezier === false)
    const wireStrokes = spy.strokeOps.filter((op) => op.start !== null);
    expect(wireStrokes).toHaveLength(2);
    expect(wireStrokes.every((op) => op.isBezier)).toBe(true);
    expect(wireStrokes.map((op) => op.color)).toEqual([
      resolveSoftHighlightColor('#7c3aed', false),
      resolveSoftHighlightColor('#059669', false),
    ]);

    // Direct renderTopologyFlights also deduplicates identical edges
    const directSpy = createGeometryCanvasSpy();
    renderTopologyFlights({
      ctx: directSpy.ctx,
      now: 900,
      jobs: [older, newer],
      hub,
      isDark: false,
      errColor: '#e11d48',
      reducedMotion: false,
      resolveBinding: (job) => ({
        inPts,
        outPts,
        baseChipText: '',
        activeChipLabel: job.toolName,
        serverColorHex: job.id === 'alpha-2' ? '#059669' : '#d97706',
      }),
    });
    expect(directSpy.strokeOps.filter((op) => op.start !== null)).toHaveLength(2);
  });
});
