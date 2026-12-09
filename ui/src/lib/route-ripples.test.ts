import { describe, expect, it } from 'vitest';
import {
  buildLinkCurve,
  computeCometTailGeometry,
  computeConcentricRingRadii,
  computeHubRippleSnapshot,
  computeSymmetricHubCenterY,
  computeTopologyNodeGap,
  DEFAULT_FLIGHT_TIMING,
  easeOutStrong,
  evaluateFlightBeat,
  extractClientScopeProject,
  FLIGHT_TIMEOUT_MS,
  type FlightJobBase,
  getServerKey,
  getTopologyWirePalette,
  HIGHLIGHT_WIRE_BLEND_DARK,
  HIGHLIGHT_WIRE_BLEND_LIGHT,
  HIGHLIGHT_WIRE_WIDTH,
  HUB_RIPPLE_MAX_EXPAND,
  HUB_RIPPLE_WINDOW_SEC,
  IDLE_DASHED_WIRE_WIDTH,
  IDLE_WIRE_WIDTH,
  MUTED_HIGHLIGHT_WIRE_WIDTH,
  polyAt,
  polyLen,
  renderTopologyFlights,
  resolveSoftHighlightColor,
  resolveTopologyWireStyle,
  SILENT_DASH_PATTERN,
  stripClientScope,
  strokeTopologyWire,
  TOPOLOGY_CANVAS_BG_DARK,
  TOPOLOGY_CANVAS_BG_LIGHT,
  TOPOLOGY_NODE_GAP_MAX_PX,
  TOPOLOGY_NODE_GAP_MIN_PX,
} from '@/lib/route-ripples';

interface RecordedStroke {
  strokeStyle: string;
  lineWidth: number;
  globalAlpha: number;
  lineCap: string;
  lineJoin: string;
  dash: number[];
  startX: number;
  isArc: boolean;
  kind: 'wire' | 'comet-or-ripple';
}

function createRecordingCanvas2d() {
  const strokes: RecordedStroke[] = [];
  let currentDash: number[] = [];
  let currentStartX = Number.NaN;
  let isArcPath = false;
  const noop = () => {};
  const record = (strokeStyle: string, kind: 'wire' | 'comet-or-ripple') =>
    strokes.push({
      strokeStyle,
      lineWidth: ctx.lineWidth,
      globalAlpha: ctx.globalAlpha,
      lineCap: ctx.lineCap,
      lineJoin: ctx.lineJoin,
      dash: [...currentDash],
      startX: currentStartX,
      isArc: isArcPath && Number.isNaN(currentStartX),
      kind,
    });
  const ctx = {
    strokeStyle: '',
    fillStyle: '',
    lineWidth: 1,
    globalAlpha: 1,
    lineCap: 'butt',
    lineJoin: 'miter',
    save: noop,
    restore: () => {
      currentDash = [];
    },
    beginPath: () => {
      currentStartX = Number.NaN;
      isArcPath = false;
    },
    moveTo: (x: number) => {
      if (Number.isNaN(currentStartX)) currentStartX = x;
    },
    lineTo: noop,
    bezierCurveTo: noop,
    closePath: noop,
    createLinearGradient: () => ({ addColorStop: noop }),
    arc: () => {
      isArcPath = true;
    },
    setLineDash: (pattern: number[]) => {
      currentDash = [...pattern];
    },
    fill: () => record(String(ctx.fillStyle), 'comet-or-ripple'),
    stroke: () =>
      record(
        ctx.strokeStyle,
        !isArcPath && ctx.globalAlpha === 1 && ctx.lineWidth === 1.5 ? 'wire' : 'comet-or-ripple',
      ),
  };
  return { ctx: ctx as unknown as CanvasRenderingContext2D, strokes };
}

function makeFakeEl(text = '') {
  const style: Record<string, string> = {};
  return { textContent: text, title: '', style } as unknown as HTMLElement;
}

function resetPorts(...ports: HTMLElement[]) {
  for (const p of ports) Object.assign(p.style, { borderColor: '', background: '' });
}

function makeFlightJob(overrides: Partial<FlightJobBase> = {}): FlightJobBase {
  return {
    id: 'flight-1',
    clientId: 'cli-1',
    clientName: 'Codex',
    clientColorHex: '#105ECB',
    serverLabel: 'fs',
    toolName: 'read_file',
    start: 0,
    ...DEFAULT_FLIGHT_TIMING,
    blocked: false,
    preview: false,
    finished: true,
    ok: true,
    durationMs: 120,
    finishedElapsed: 0,
    ...overrides,
  };
}

describe('route-ripples math contract', () => {
  const hub = { cx: 360, cy: 170, r: 26 };

  it('keeps silent dash pattern aligned to [4, 5]', () => {
    expect(SILENT_DASH_PATTERN).toEqual([4, 5]);
  });

  it('marks outside [0, 0.32s] as inactive and produces compact single-ring wave', () => {
    expect(computeHubRippleSnapshot(hub, -0.01).active).toBe(false);
    expect(computeHubRippleSnapshot(hub, HUB_RIPPLE_WINDOW_SEC + 0.01).active).toBe(false);

    const early = computeHubRippleSnapshot(hub, 0.04);
    expect(early.active).toBe(true);
    expect(early.wave?.radius).toBeGreaterThan(hub.r);
    expect(early.wave?.radius).toBeLessThan(hub.r + HUB_RIPPLE_MAX_EXPAND);
    expect(early.hubScale).toBeGreaterThan(1.0);
    expect(early.hubScale).toBeLessThanOrEqual(1.045);
    expect(early.hubShadowActive).toBe(true);

    const mid = computeHubRippleSnapshot(hub, 0.16);
    expect(mid.wave?.radius).toBeGreaterThan(early.wave?.radius ?? 0);
    expect(mid.wave?.radius).toBeLessThan(hub.r + HUB_RIPPLE_MAX_EXPAND);
    expect(mid.wave?.alpha).toBeLessThan(early.wave?.alpha ?? 1);

    const late = computeHubRippleSnapshot(hub, 0.28);
    expect(late.wave?.radius).toBeLessThanOrEqual(hub.r + HUB_RIPPLE_MAX_EXPAND);
    expect(late.hubScale).toBe(1);
    expect(late.hubShadowActive).toBe(false);
  });

  it.each([
    [112, 420, [46, 92]],
    [158, 460, [48, 92, 136]],
  ])('keeps concentric rings inside canvas margin for halfH=%i', (halfH, halfW, expected) => {
    const radii = computeConcentricRingRadii(26, halfH, halfW, 16);
    expect(radii).toEqual(expected);
    expect(Math.max(...radii)).toBeLessThanOrEqual(halfH - 16);
  });

  it('produces monotonic strong ease-out, symmetric S-curves and comet tail bounds', () => {
    expect(easeOutStrong(0)).toBe(0);
    expect(easeOutStrong(1)).toBe(1);
    expect(easeOutStrong(0.3)).toBeGreaterThan(0.55);
    expect(easeOutStrong(0.6)).toBeGreaterThan(easeOutStrong(0.3));

    const flat = buildLinkCurve(40, 160, 260, 160);
    expect(flat[0]).toEqual({ x: 40, y: 160 });
    expect(flat[flat.length - 1]).toEqual({ x: 260, y: 160 });
    expect(flat.every((p) => Math.abs(p.y - 160) < 1e-6)).toBe(true);

    const upper = buildLinkCurve(40, 80, 260, 160);
    const lower = buildLinkCurve(40, 240, 260, 160);
    expect(upper[0]).toEqual({ x: 40, y: 80 });
    expect(upper[upper.length - 1]).toEqual({ x: 260, y: 160 });
    for (let i = 0; i < upper.length; i += 1) {
      expect(upper[i].x).toBeCloseTo(lower[i].x, 5);
      expect((upper[i].y + lower[i].y) / 2).toBeCloseTo(160, 5);
    }
    const total = polyLen(upper);
    expect(total).toBeGreaterThan(220);
    const end = polyAt(upper, total);
    expect(end.x).toBeCloseTo(260, 3);
    expect(end.y).toBeCloseTo(160, 3);

    expect(computeCometTailGeometry(240, 0)).toMatchObject({ headDist: 0, tailLen: 0 });
    const mid = computeCometTailGeometry(240, 0.5);
    expect(mid.headDist).toBeCloseTo(120, 3);
    expect(mid.tailLen).toBeCloseTo(62, 3);
    expect(mid.startDist).toBeCloseTo(58, 3);
    const tailEnd = computeCometTailGeometry(240, 1);
    expect(tailEnd.headDist).toBeCloseTo(240, 3);
    expect(tailEnd.tailLen).toBeCloseTo(62, 3);
  });

  it('centers hub to midpoint of visible right ports and keeps rings unclipped', () => {
    const hubCy = computeSymmetricHubCenterY([61, 192, 270, 348], 398, 52);
    expect(hubCy).toBeCloseTo(204.5, 3);
    expect(hubCy - 61).toBeCloseTo(348 - hubCy, 3);
    const clearanceY = Math.min(hubCy, 398 - hubCy);
    expect(Math.max(...computeConcentricRingRadii(26, clearanceY, 460, 16))).toBeLessThanOrEqual(
      clearanceY - 16,
    );
    expect(computeSymmetricHubCenterY([], 316)).toBe(158);
  });

  it('computes monotonically non-increasing topology node gaps clamped within [6, 12]', () => {
    expect(TOPOLOGY_NODE_GAP_MAX_PX).toBe(12);
    expect(TOPOLOGY_NODE_GAP_MIN_PX).toBe(6);

    const cases: Array<[number, number]> = [
      [Number.NaN, 12],
      [Number.POSITIVE_INFINITY, 12],
      [Number.NEGATIVE_INFINITY, 12],
      [-1, 12],
      [0, 12],
      [1, 12],
      [2, 12],
      [2.1, 10],
      [3, 10],
      [3.5, 8],
      [4, 8],
      [4.2, 7],
      [5, 7],
      [5.1, 6],
      [6, 6],
      [10, 6],
      [20, 6],
    ];
    for (const [count, expected] of cases) {
      expect(computeTopologyNodeGap(count)).toBe(expected);
    }

    let prev = TOPOLOGY_NODE_GAP_MAX_PX;
    for (const count of [-1, 0, 1, 2, 3, 4, 5, 6, 10, 20]) {
      const gap = computeTopologyNodeGap(count);
      expect(gap).toBeGreaterThanOrEqual(TOPOLOGY_NODE_GAP_MIN_PX);
      expect(gap).toBeLessThanOrEqual(prev);
      prev = gap;
    }
  });

  it('blends highlight colors opaquely and resolves wire styles across idle and hover states', () => {
    expect(TOPOLOGY_CANVAS_BG_LIGHT).toBe('#F8F9FA');
    expect(TOPOLOGY_CANVAS_BG_DARK).toBe('#171920');
    expect(HIGHLIGHT_WIRE_BLEND_LIGHT).toBe(0.8);
    expect(HIGHLIGHT_WIRE_BLEND_DARK).toBe(0.85);
    expect(HIGHLIGHT_WIRE_WIDTH).toBe(1.5);
    expect(IDLE_WIRE_WIDTH).toBe(1.05);

    const colorCases: Array<[string, boolean, string]> = [
      ['#2CAF42', false, '#55BE67'],
      ['#2caf42', false, '#55BE67'],
      ['#105ECB', false, '#3E7DD4'],
      ['#2CAF42', true, '#29993D'],
      ['rgba(17, 18, 20, 0.5)', false, 'rgba(17, 18, 20, 0.5)'],
    ];
    for (const [raw, dark, expected] of colorCases) {
      expect(resolveSoftHighlightColor(raw, dark)).toBe(expected);
    }

    const light = getTopologyWirePalette(false);
    const dark = getTopologyWirePalette(true);
    const accent = '#2caf42';
    const softLight = resolveSoftHighlightColor(accent, false);
    const softDark = resolveSoftHighlightColor(accent, true);

    const wireCases = [
      [
        {
          hasHover: false,
          highlighted: true,
          available: true,
          accentColor: accent,
          palette: light,
        },
        { color: light.neutral, alpha: 1, width: IDLE_WIRE_WIDTH, dashed: false },
      ],
      [
        {
          hasHover: false,
          highlighted: false,
          available: false,
          dashed: true,
          useIdleColor: true,
          accentColor: accent,
          palette: dark,
        },
        { color: dark.idle, alpha: 1, width: IDLE_DASHED_WIRE_WIDTH, dashed: true },
      ],
      [
        { hasHover: true, highlighted: true, available: true, accentColor: accent, palette: light },
        { color: softLight, alpha: 1, width: 1.5, dashed: false },
      ],
      [
        { hasHover: true, highlighted: true, available: true, accentColor: accent, palette: dark },
        { color: softDark, alpha: 1, width: 1.5, dashed: false },
      ],
      [
        {
          hasHover: true,
          highlighted: false,
          available: true,
          accentColor: accent,
          palette: light,
        },
        { color: light.dim, alpha: 1, width: IDLE_DASHED_WIRE_WIDTH, dashed: false },
      ],
      [
        {
          hasHover: true,
          highlighted: true,
          available: false,
          dashed: true,
          allowMutedHighlight: true,
          accentColor: accent,
          palette: dark,
        },
        { color: softDark, alpha: 1, width: MUTED_HIGHLIGHT_WIRE_WIDTH, dashed: true },
      ],
    ] as const;

    for (const [input, expected] of wireCases) {
      expect(resolveTopologyWireStyle(input)).toEqual(expected);
    }
  });

  it('strokes highlighted wires in a single uniform solid pass and applies softened colors to flights', () => {
    const { ctx, strokes } = createRecordingCanvas2d();
    const softColor = resolveSoftHighlightColor('#2caf42', false);
    strokeTopologyWire(ctx, buildLinkCurve(40, 80, 260, 160), {
      color: softColor,
      alpha: 1,
      width: HIGHLIGHT_WIRE_WIDTH,
    });
    expect(strokes).toHaveLength(1);
    expect(strokes[0]).toMatchObject({
      strokeStyle: softColor,
      lineWidth: 1.5,
      globalAlpha: 1,
      lineCap: 'round',
      lineJoin: 'round',
      dash: [],
    });

    const cPort = makeFakeEl();
    const sPort = makeFakeEl();
    const inPts = buildLinkCurve(40, 120, 334, 170);
    const outPts = buildLinkCurve(386, 170, 620, 120);
    const job = makeFlightJob({ id: 'flight-soft-color' });

    const binding = () => ({
      inPts,
      outPts,
      clientPort: cPort,
      serverPort: sPort,
      baseChipText: '—',
      activeChipLabel: 'read_file',
      serverColorHex: '#2CAF42',
    });

    strokes.length = 0;
    renderTopologyFlights({
      ctx,
      now: 620,
      jobs: [job],
      hub,
      isDark: false,
      errColor: '#e11d48',
      reducedMotion: false,
      resolveBinding: binding,
    });
    const expectedClientSoft = resolveSoftHighlightColor('#105ECB', false);
    expect(
      strokes.some(
        (s) => s.strokeStyle === expectedClientSoft && s.lineWidth === 1.5 && s.globalAlpha === 1,
      ),
    ).toBe(true);
    expect(cPort.style.borderColor).toBe(expectedClientSoft);
    expect(cPort.style.background).toBe(expectedClientSoft);

    strokes.length = 0;
    renderTopologyFlights({
      ctx,
      now: 1500,
      jobs: [job],
      hub,
      isDark: true,
      errColor: '#fb7185',
      reducedMotion: false,
      resolveBinding: binding,
    });
    const expectedServerSoft = resolveSoftHighlightColor('#2CAF42', true);
    expect(
      strokes.some(
        (s) => s.strokeStyle === expectedServerSoft && s.lineWidth === 1.5 && s.globalAlpha === 1,
      ),
    ).toBe(true);
    expect(sPort.style.borderColor).toBe(expectedServerSoft);
    expect(sPort.style.background).toBe(expectedServerSoft);
  });

  it('normalizes server keys/scopes and evaluates all 7 flight beats plus timeout settlement', () => {
    expect(getServerKey({ scope: 'global', rawName: 'fs', id: 'fs' })).toBe('global/fs');
    expect(getServerKey({ scopedId: 'acme/db', scope: 'acme', rawName: 'db', id: 'db' })).toBe(
      'acme/db',
    );
    expect(stripClientScope('claude-code@acme')).toBe('claude-code');
    expect(stripClientScope('codex')).toBe('codex');
    expect(extractClientScopeProject('claude-code@acme')).toBe('acme');
    expect(extractClientScopeProject('codex')).toBeNull();

    const baseJob = makeFlightJob({ id: 'call-1', start: 1000 });
    const beatCases: Array<[number, string]> = [
      [1200, 'in'],
      [1650, 'hub'],
      [2000, 'out'],
      [2500, 'exec'],
      [2900, 'back1'],
      [3300, 'back-hub'],
      [3500, 'back2'],
      [5000, 'expired'],
    ];
    for (const [ts, kind] of beatCases) {
      expect(evaluateFlightBeat(baseJob, ts, false).kind).toBe(kind);
    }

    const hangingJob = makeFlightJob({
      id: 'call-timeout',
      start: 1000,
      finished: false,
      durationMs: 0,
      finishedElapsed: null,
    });
    const beat = evaluateFlightBeat(hangingJob, 1000 + FLIGHT_TIMEOUT_MS + 50, false);
    expect(hangingJob.finished).toBe(true);
    expect(hangingJob.ok).toBe(false);
    expect(beat.kind).toBe('back1');
  });

  it('restores labels on preview/disconnected expiry and prioritizes newest concurrent job', () => {
    const { ctx } = createRecordingCanvas2d();
    const sChip = makeFakeEl('—');
    const sStat = makeFakeEl('就绪');
    const cStat = makeFakeEl('待命');
    const hubTag = makeFakeEl('');
    const footLog = makeFakeEl('暂无最近调用');
    const baseFootText = '✓ Codex → fs__read_file (42 ms)';
    const baseFootTitle = '✓ Codex → fs__read_file (42 ms) · 精确耗时 42 ms';

    const previewJob = makeFlightJob({
      id: 'preview-1',
      toolName: 'list_tools',
      preview: true,
      durationMs: 148,
    });
    const jobs = [previewJob];
    const binding = (disconnected = false) => ({
      inPts: null,
      outPts: null,
      disconnected,
      clientStat: cStat,
      baseClientStatText: '待命',
      baseClientStatTitle: '',
      serverChip: sChip,
      serverStat: sStat,
      baseChipText: '—',
      activeChipLabel: 'list_tools',
      baseStatText: '就绪',
      baseStatTitle: '',
      serverColorHex: '#10b981',
    });

    renderTopologyFlights({
      ctx,
      now: 1500,
      jobs,
      hub,
      hubTag,
      footLog,
      baseFootText,
      baseFootTitle,
      isDark: false,
      errColor: '#e11d48',
      reducedMotion: false,
      resolveBinding: () => binding(),
    });
    expect(sChip.textContent).toBe('▶ list_tools');
    expect(footLog.textContent).toContain('[路由预览]');

    renderTopologyFlights({
      ctx,
      now: 5000,
      jobs,
      hub,
      hubTag,
      footLog,
      baseFootText,
      baseFootTitle,
      isDark: false,
      errColor: '#e11d48',
      reducedMotion: false,
      resolveBinding: () => binding(),
    });
    expect(jobs).toHaveLength(0);
    expect(sChip.textContent).toBe('—');
    expect(sStat.textContent).toBe('就绪');
    expect(cStat.textContent).toBe('待命');
    expect(footLog.textContent).toBe(baseFootText);
    expect(footLog.title).toBe(baseFootTitle);

    const concurrent = [
      makeFlightJob({ id: 'older', toolName: 'old_tool', start: 0 }),
      makeFlightJob({ id: 'newer', toolName: 'new_tool', start: 100 }),
    ];
    renderTopologyFlights({
      ctx,
      now: 700,
      jobs: concurrent,
      hub,
      hubTag,
      footLog,
      isDark: false,
      errColor: '#e11d48',
      reducedMotion: false,
      resolveBinding: () => ({
        inPts: null,
        outPts: null,
        baseChipText: '—',
        activeChipLabel: 'tool',
        serverColorHex: '#10b981',
      }),
    });
    expect(hubTag.textContent).toBe('fs · new_tool');
    expect(footLog.textContent).toContain('new_tool');

    // Restore default footer text when a live task disconnects mid-flight
    const liveJobs = [
      makeFlightJob({ id: 'live-drop-1', finished: false, durationMs: 0, finishedElapsed: null }),
    ];
    footLog.textContent = 'Codex → /gateway';
    footLog.title = 'Codex → /gateway';
    renderTopologyFlights({
      ctx,
      now: 200,
      jobs: liveJobs,
      hub,
      footLog,
      baseFootText: '暂无最近调用',
      baseFootTitle: '',
      isDark: false,
      errColor: '#e11d48',
      reducedMotion: false,
      resolveBinding: () => binding(true),
    });
    expect(liveJobs).toHaveLength(0);
    expect(footLog.textContent).toBe('暂无最近调用');
    expect(footLog.title).toBe('');
  });

  it('highlights full end-to-end wires across all active beats and clears cleanly on finish or disconnect', () => {
    const { ctx, strokes } = createRecordingCanvas2d();
    const [cPort, sPort, cStat, sChip, sStat] = [
      makeFakeEl(),
      makeFakeEl(),
      makeFakeEl('待命'),
      makeFakeEl('—'),
      makeFakeEl('就绪'),
    ];
    const inPts = buildLinkCurve(40, 120, 334, 170);
    const outPts = buildLinkCurve(386, 170, 620, 120);
    const clientSoft = resolveSoftHighlightColor('#105ECB', false);
    const serverSoft = resolveSoftHighlightColor('#2CAF42', false);

    const job = makeFlightJob({
      id: 'call-e2e',
      finished: false,
      durationMs: 0,
      finishedElapsed: null,
    });
    const jobs = [job];
    const runFrame = (now: number, disconnected = false) => {
      strokes.length = 0;
      resetPorts(cPort, sPort);
      renderTopologyFlights({
        ctx,
        now,
        jobs,
        hub,
        isDark: false,
        errColor: '#e11d48',
        reducedMotion: false,
        resolveBinding: () => ({
          inPts,
          outPts,
          disconnected,
          clientPort: cPort,
          clientStat: cStat,
          baseClientStatText: '待命',
          baseClientStatTitle: '',
          serverPort: sPort,
          serverChip: sChip,
          serverStat: sStat,
          baseChipText: '—',
          activeChipLabel: 'read_file',
          baseStatText: '就绪',
          baseStatTitle: '',
          serverColorHex: '#2CAF42',
        }),
      });
    };

    const expectBothSidesLit = () => {
      const wires = strokes.filter((s) => s.kind === 'wire');
      expect(wires.some((w) => w.strokeStyle === clientSoft && w.startX === 40)).toBe(true);
      expect(wires.some((w) => w.strokeStyle === serverSoft && w.startX === 386)).toBe(true);
      expect(cPort.style.borderColor).toBe(clientSoft);
      expect(cPort.style.background).toBe(clientSoft);
      expect(sPort.style.borderColor).toBe(serverSoft);
      expect(sPort.style.background).toBe(serverSoft);
    };

    for (const ts of [200, 650, 1100, 3000]) {
      runFrame(ts);
      expectBothSidesLit();
      expect(cStat.textContent).toBe('请求中…');
    }
    expect(sChip.textContent).toBe('▶ read_file');

    Object.assign(job, { finished: true, ok: true, durationMs: 3500, finishedElapsed: 3500 });
    for (const ts of [3700, 4040, 4300]) {
      runFrame(ts);
      expectBothSidesLit();
    }

    runFrame(4600);
    expect(jobs).toHaveLength(0);
    expect(strokes).toHaveLength(0);
    expect(cPort.style.borderColor).toBe('');
    expect(sPort.style.borderColor).toBe('');

    // Clean up immediately and restore status label when disconnected while waiting
    jobs.push(
      makeFlightJob({
        id: 'call-disconnect',
        finished: false,
        durationMs: 0,
        finishedElapsed: null,
      }),
    );
    runFrame(1500, false);
    expectBothSidesLit();
    runFrame(1600, true);
    expect(jobs).toHaveLength(0);
    expect(strokes).toHaveLength(0);
    expect(cStat.textContent).toBe('待命');
    expect(sChip.textContent).toBe('—');
    expect(sStat.textContent).toBe('就绪');
  });

  it('keeps shared segments lit across concurrent calls, layers wires beneath comets, and restricts blocked wires', () => {
    const { ctx, strokes } = createRecordingCanvas2d();
    const [cPortA, cPortB, sPortX, sPortY] = [
      makeFakeEl(),
      makeFakeEl(),
      makeFakeEl(),
      makeFakeEl(),
    ];
    const inPtsA = buildLinkCurve(40, 100, 334, 170);
    const inPtsB = buildLinkCurve(42, 220, 334, 170);
    const outPtsX = buildLinkCurve(386, 170, 620, 100);
    const outPtsY = buildLinkCurve(388, 170, 620, 220);
    const softClientA = resolveSoftHighlightColor('#105ECB', true);
    const softClientB = resolveSoftHighlightColor('#7C3AED', true);
    const softServerX = resolveSoftHighlightColor('#2CAF42', true);
    const softServerY = resolveSoftHighlightColor('#D97706', true);
    const softErr = resolveSoftHighlightColor('#fb7185', true);

    const renderGroup = (jobs: FlightJobBase[], now: number) => {
      strokes.length = 0;
      resetPorts(cPortA, cPortB, sPortX, sPortY);
      renderTopologyFlights({
        ctx,
        now,
        jobs,
        hub,
        isDark: true,
        errColor: '#fb7185',
        reducedMotion: false,
        resolveBinding: (j) => ({
          inPts: j.clientId === 'cli-a' ? inPtsA : inPtsB,
          outPts: j.serverLabel === 'srv-x' ? outPtsX : outPtsY,
          clientPort: j.clientId === 'cli-a' ? cPortA : cPortB,
          serverPort: j.serverLabel === 'srv-x' ? sPortX : sPortY,
          baseChipText: '—',
          activeChipLabel: j.toolName,
          serverColorHex: j.serverLabel === 'srv-x' ? '#2CAF42' : '#D97706',
        }),
      });
    };

    // Scenario 1: single client concurrently calls two distinct services
    const job1 = makeFlightJob({
      id: 'shared-left-1',
      clientId: 'cli-a',
      serverLabel: 'srv-x',
      toolName: 'tool_x',
    });
    const job2 = makeFlightJob({
      id: 'shared-left-2',
      clientId: 'cli-a',
      serverLabel: 'srv-y',
      toolName: 'tool_y',
      start: 600,
      finished: false,
      durationMs: 0,
      finishedElapsed: null,
    });
    const sharedLeft = [job1, job2];
    renderGroup(sharedLeft, 1000);
    const nonArc = strokes.filter((s) => !s.isArc);
    const firstCometIdx = nonArc.findIndex((op) => op.kind !== 'wire');
    const lastWireIdx = nonArc.map((op) => op.kind).lastIndexOf('wire');
    expect(firstCometIdx).toBeGreaterThan(-1);
    expect(lastWireIdx).toBeLessThan(firstCometIdx);
    expect([cPortA.style.borderColor, sPortX.style.borderColor, sPortY.style.borderColor]).toEqual([
      softClientA,
      softServerX,
      softServerY,
    ]);

    renderGroup(sharedLeft, 3000);
    expect(sharedLeft).toHaveLength(1);
    const wires3000 = strokes.filter((op) => op.kind === 'wire');
    expect(wires3000.some((w) => w.strokeStyle === softClientA)).toBe(true);
    expect(wires3000.some((w) => w.strokeStyle === softServerY)).toBe(true);
    expect(wires3000.some((w) => w.strokeStyle === softServerX)).toBe(false);
    expect([cPortA.style.borderColor, sPortY.style.borderColor, sPortX.style.borderColor]).toEqual([
      softClientA,
      softServerY,
      '',
    ]);

    Object.assign(job2, { finished: true, durationMs: 2600, finishedElapsed: 2600 });
    renderGroup(sharedLeft, 5000);
    expect(sharedLeft).toHaveLength(0);
    expect(strokes).toHaveLength(0);

    // Scenario 2: distinct clients concurrently call the same service
    const jobA = makeFlightJob({ id: 'shared-right-a', clientId: 'cli-a', serverLabel: 'srv-x' });
    const jobB = makeFlightJob({
      id: 'shared-right-b',
      clientId: 'cli-b',
      clientName: 'Claude',
      clientColorHex: '#7C3AED',
      serverLabel: 'srv-x',
      start: 500,
      finished: false,
      durationMs: 0,
      finishedElapsed: null,
    });
    const sharedRight = [jobA, jobB];
    renderGroup(sharedRight, 3000);
    expect(sharedRight).toHaveLength(1);
    const wiresRight = strokes.filter((op) => op.kind === 'wire');
    expect(wiresRight.some((w) => w.strokeStyle === softClientA)).toBe(false);
    expect(wiresRight.some((w) => w.strokeStyle === softClientB)).toBe(true);
    expect(wiresRight.some((w) => w.strokeStyle === softServerX)).toBe(true);
    expect([cPortA.style.borderColor, cPortB.style.borderColor, sPortX.style.borderColor]).toEqual([
      '',
      softClientB,
      softServerX,
    ]);

    Object.assign(jobB, { finished: true, durationMs: 2700, finishedElapsed: 2700 });
    renderGroup(sharedRight, 5000);
    expect(sharedRight).toHaveLength(0);
    expect(strokes).toHaveLength(0);

    // Scenario 3: policy-blocked call lights up only the inbound left path
    const blockedJobs = [
      makeFlightJob({
        id: 'blocked-call',
        clientId: 'cli-a',
        serverLabel: 'srv-x',
        blocked: true,
        ok: false,
        durationMs: 0,
      }),
    ];
    for (const ts of [200, 650, 950]) {
      renderGroup(blockedJobs, ts);
      const wires = strokes.filter((op) => op.kind === 'wire');
      expect(wires).toHaveLength(1);
      expect(wires[0].strokeStyle).toBe(softErr);
      expect(cPortA.style.borderColor).toBe(softErr);
      expect(sPortX.style.borderColor).toBe('');
    }
    renderGroup(blockedJobs, 1500);
    expect(blockedJobs).toHaveLength(0);
    expect(strokes).toHaveLength(0);
  });
});
