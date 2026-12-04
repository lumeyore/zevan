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

describe('route-ripples math contract', () => {
  const hub = { cx: 360, cy: 170, r: 26 };

  it('keeps silent dash pattern aligned to [4, 5]', () => {
    expect(SILENT_DASH_PATTERN).toEqual([4, 5]);
  });

  it('marks outside [0, 0.32s] as inactive', () => {
    expect(computeHubRippleSnapshot(hub, -0.01).active).toBe(false);
    expect(computeHubRippleSnapshot(hub, HUB_RIPPLE_WINDOW_SEC + 0.01).active).toBe(false);
  });

  it('produces compact single-ring wave without secondary ring overflow', () => {
    const early = computeHubRippleSnapshot(hub, 0.04);
    expect(early.active).toBe(true);
    expect(early.wave).not.toBeNull();
    expect(early.wave?.radius).toBeGreaterThan(hub.r);
    expect(early.wave?.radius).toBeLessThan(hub.r + HUB_RIPPLE_MAX_EXPAND);
    expect(early.hubScale).toBeGreaterThan(1.0);
    expect(early.hubScale).toBeLessThanOrEqual(1.045);
    expect(early.hubShadowActive).toBe(true);

    const mid = computeHubRippleSnapshot(hub, 0.16);
    expect(mid.wave).not.toBeNull();
    expect(mid.wave?.radius).toBeGreaterThan(early.wave?.radius ?? 0);
    expect(mid.wave?.radius).toBeLessThan(hub.r + HUB_RIPPLE_MAX_EXPAND);
    expect(mid.wave?.alpha).toBeLessThan(early.wave?.alpha ?? 1);

    const late = computeHubRippleSnapshot(hub, 0.28);
    expect(late.wave).not.toBeNull();
    expect(late.wave?.radius).toBeLessThanOrEqual(hub.r + HUB_RIPPLE_MAX_EXPAND);
    expect(late.hubScale).toBe(1);
    expect(late.hubShadowActive).toBe(false);
  });

  it('keeps background concentric rings safely inside canvas vertical margin', () => {
    // 224px 空态高度（半高 112px）应仅绘制不越界的两圈，距上下边界至少留 16px
    const compactRadii = computeConcentricRingRadii(26, 112, 420, 16);
    expect(compactRadii).toEqual([46, 92]);
    expect(Math.max(...compactRadii)).toBeLessThanOrEqual(112 - 16);

    // 316px 常规高度（半高 158px）可完整容纳三圈且不被裁切
    const regularRadii = computeConcentricRingRadii(26, 158, 460, 16);
    expect(regularRadii).toEqual([48, 92, 136]);
    expect(Math.max(...regularRadii)).toBeLessThanOrEqual(158 - 16);
  });

  it('produces monotonic strong ease-out progression', () => {
    expect(easeOutStrong(0)).toBe(0);
    expect(easeOutStrong(1)).toBe(1);
    expect(easeOutStrong(0.3)).toBeGreaterThan(0.55);
    expect(easeOutStrong(0.6)).toBeGreaterThan(easeOutStrong(0.3));
  });

  it('samples strictly symmetric S-curves and horizontal lines with exact endpoints', () => {
    // 居中单节点呈水平直线
    const flat = buildLinkCurve(40, 160, 260, 160);
    expect(flat[0]).toEqual({ x: 40, y: 160 });
    expect(flat[flat.length - 1]).toEqual({ x: 260, y: 160 });
    expect(flat.every((p) => Math.abs(p.y - 160) < 1e-6)).toBe(true);

    // 上下对称节点拉出严格镜像对称弧线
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
  });

  it('computes comet tail arc bounds across flight progress', () => {
    const start = computeCometTailGeometry(240, 0);
    expect(start.headDist).toBe(0);
    expect(start.tailLen).toBe(0);

    const mid = computeCometTailGeometry(240, 0.5);
    expect(mid.headDist).toBeCloseTo(120, 3);
    expect(mid.tailLen).toBeCloseTo(62, 3);
    expect(mid.startDist).toBeCloseTo(58, 3);

    const end = computeCometTailGeometry(240, 1);
    expect(end.headDist).toBeCloseTo(240, 3);
    expect(end.tailLen).toBeCloseTo(62, 3);
  });

  it('centers hub to midpoint of top and bottom visible right ports and keeps rings unclipped', () => {
    // 1 个全局卡 + 展开分组 3 个子卡的典型端口分布
    const hubCy = computeSymmetricHubCenterY([61, 192, 270, 348], 398, 52);
    expect(hubCy).toBeCloseTo(204.5, 3);
    // 最外两根连线上下严格等距对称
    expect(hubCy - 61).toBeCloseTo(348 - hubCy, 3);

    const clearanceY = Math.min(hubCy, 398 - hubCy);
    const radii = computeConcentricRingRadii(26, clearanceY, 460, 16);
    expect(Math.max(...radii)).toBeLessThanOrEqual(clearanceY - 16);

    // 无端口时回退画布垂直中线
    expect(computeSymmetricHubCenterY([], 316)).toBe(158);
  });

  it('computes monotonically non-increasing topology node gaps clamped within [6, 12]', () => {
    expect(TOPOLOGY_NODE_GAP_MAX_PX).toBe(12);
    expect(TOPOLOGY_NODE_GAP_MIN_PX).toBe(6);

    // 非法、非有限与非正输入返回上限间隔
    for (const invalid of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -1, 0]) {
      expect(computeTopologyNodeGap(invalid)).toBe(TOPOLOGY_NODE_GAP_MAX_PX);
    }

    // 校验各档位精确像素值与小数向上取整行为
    expect(computeTopologyNodeGap(1)).toBe(12);
    expect(computeTopologyNodeGap(2)).toBe(12);
    expect(computeTopologyNodeGap(2.1)).toBe(10);
    expect(computeTopologyNodeGap(3)).toBe(10);
    expect(computeTopologyNodeGap(3.5)).toBe(8);
    expect(computeTopologyNodeGap(4)).toBe(8);
    expect(computeTopologyNodeGap(4.2)).toBe(7);
    expect(computeTopologyNodeGap(5)).toBe(7);
    expect(computeTopologyNodeGap(5.1)).toBe(6);
    expect(computeTopologyNodeGap(6)).toBe(6);
    expect(computeTopologyNodeGap(10)).toBe(6);
    expect(computeTopologyNodeGap(20)).toBe(6);

    // 验证递增数量序列的单调非增性与区间钳位
    const samples = [-1, 0, 1, 2, 3, 4, 5, 6, 10, 20];
    let prev = TOPOLOGY_NODE_GAP_MAX_PX;
    for (const count of samples) {
      const gap = computeTopologyNodeGap(count);
      expect(gap).toBeGreaterThanOrEqual(TOPOLOGY_NODE_GAP_MIN_PX);
      expect(gap).toBeLessThanOrEqual(TOPOLOGY_NODE_GAP_MAX_PX);
      expect(gap).toBeLessThanOrEqual(prev);
      prev = gap;
    }
  });

  it('blends highlight colors opaquely against light and dark canvas backgrounds', () => {
    expect(TOPOLOGY_CANVAS_BG_LIGHT).toBe('#F8F9FA');
    expect(TOPOLOGY_CANVAS_BG_DARK).toBe('#171920');
    expect(HIGHLIGHT_WIRE_BLEND_LIGHT).toBe(0.8);
    expect(HIGHLIGHT_WIRE_BLEND_DARK).toBe(0.85);
    expect(HIGHLIGHT_WIRE_WIDTH).toBe(1.5);
    expect(IDLE_WIRE_WIDTH).toBe(1.05);

    // 亮色按 80% 原色 + 20% #F8F9FA 混合为 100% 不透明 6 位实色
    expect(resolveSoftHighlightColor('#2CAF42', false)).toBe('#55BE67');
    expect(resolveSoftHighlightColor('#2caf42', false)).toBe('#55BE67');
    expect(resolveSoftHighlightColor('#105ECB', false)).toBe('#3E7DD4');

    // 暗色按 85% 原色 + 15% #171920 混合为 100% 不透明 6 位实色
    expect(resolveSoftHighlightColor('#2CAF42', true)).toBe('#29993D');

    // 非六位十六进制输入原样返回
    expect(resolveSoftHighlightColor('rgba(17, 18, 20, 0.5)', false)).toBe('rgba(17, 18, 20, 0.5)');
  });

  it('keeps idle topology wires neutral gray and highlights only matching hovered paths', () => {
    const light = getTopologyWirePalette(false);
    const dark = getTopologyWirePalette(true);
    const accent = '#2caf42';
    const expectedLightSoft = resolveSoftHighlightColor(accent, false);
    const expectedDarkSoft = resolveSoftHighlightColor(accent, true);

    // 默认静止态无论是否传 accentColor 均必须保持 1.05px 浅灰中性色
    const idleReachable = resolveTopologyWireStyle({
      hasHover: false,
      highlighted: true,
      available: true,
      accentColor: accent,
      palette: light,
    });
    expect(idleReachable).toEqual({
      color: light.neutral,
      alpha: 1,
      width: IDLE_WIRE_WIDTH,
      dashed: false,
    });

    // 静止态未绑定客户端保持浅灰虚线
    const idleUnbound = resolveTopologyWireStyle({
      hasHover: false,
      highlighted: false,
      available: false,
      dashed: true,
      useIdleColor: true,
      accentColor: accent,
      palette: dark,
    });
    expect(idleUnbound).toEqual({
      color: dark.idle,
      alpha: 1,
      width: IDLE_DASHED_WIRE_WIDTH,
      dashed: true,
    });

    // 亮色悬停命中且可达时亮起 80% 柔化不透明实色与 1.5px 线宽
    const hoveredHitLight = resolveTopologyWireStyle({
      hasHover: true,
      highlighted: true,
      available: true,
      accentColor: accent,
      palette: light,
    });
    expect(hoveredHitLight).toEqual({
      color: expectedLightSoft,
      alpha: 1,
      width: 1.5,
      dashed: false,
    });

    // 暗色悬停命中且可达时亮起 85% 柔化不透明实色与 1.5px 线宽
    const hoveredHitDark = resolveTopologyWireStyle({
      hasHover: true,
      highlighted: true,
      available: true,
      accentColor: accent,
      palette: dark,
    });
    expect(hoveredHitDark).toEqual({
      color: expectedDarkSoft,
      alpha: 1,
      width: 1.5,
      dashed: false,
    });

    // 悬停未命中时退为极淡浅灰
    const hoveredMiss = resolveTopologyWireStyle({
      hasHover: true,
      highlighted: false,
      available: true,
      accentColor: accent,
      palette: light,
    });
    expect(hoveredMiss).toEqual({
      color: light.dim,
      alpha: 1,
      width: IDLE_DASHED_WIRE_WIDTH,
      dashed: false,
    });

    // 悬停未绑定客户端使用克制线宽的柔化不透明虚线提示
    const hoveredUnbound = resolveTopologyWireStyle({
      hasHover: true,
      highlighted: true,
      available: false,
      dashed: true,
      allowMutedHighlight: true,
      accentColor: accent,
      palette: dark,
    });
    expect(hoveredUnbound).toEqual({
      color: expectedDarkSoft,
      alpha: 1,
      width: MUTED_HIGHLIGHT_WIRE_WIDTH,
      dashed: true,
    });
  });

  it('strokes highlighted wires in a single uniform solid pass without gradients or glow stacking', () => {
    const strokes: Array<{
      strokeStyle: string;
      lineWidth: number;
      globalAlpha: number;
      lineCap: string;
      lineJoin: string;
      dash: number[];
    }> = [];
    let currentDash: number[] = [];
    const mockCtx = {
      strokeStyle: '',
      lineWidth: 1,
      globalAlpha: 1,
      lineCap: 'butt',
      lineJoin: 'miter',
      save: () => {},
      restore: () => {
        currentDash = [];
      },
      beginPath: () => {},
      moveTo: () => {},
      lineTo: () => {},
      setLineDash: (pattern: number[]) => {
        currentDash = [...pattern];
      },
      stroke: () => {
        strokes.push({
          strokeStyle: mockCtx.strokeStyle,
          lineWidth: mockCtx.lineWidth,
          globalAlpha: mockCtx.globalAlpha,
          lineCap: mockCtx.lineCap,
          lineJoin: mockCtx.lineJoin,
          dash: [...currentDash],
        });
      },
    };

    const softColor = resolveSoftHighlightColor('#2caf42', false);
    const pts = buildLinkCurve(40, 80, 260, 160);
    strokeTopologyWire(mockCtx as unknown as CanvasRenderingContext2D, pts, {
      color: softColor,
      alpha: 1,
      width: HIGHLIGHT_WIRE_WIDTH,
    });

    expect(strokes).toHaveLength(1);
    expect(strokes[0]).toEqual({
      strokeStyle: softColor,
      lineWidth: 1.5,
      globalAlpha: 1,
      lineCap: 'round',
      lineJoin: 'round',
      dash: [],
    });
  });

  it('applies opaque softened color and 1.5px width to active flight wires and lit ports', () => {
    const wireStrokes: Array<{ strokeStyle: string; lineWidth: number; globalAlpha: number }> = [];
    const mockCtx = {
      strokeStyle: '',
      fillStyle: '',
      lineWidth: 1,
      globalAlpha: 1,
      lineCap: 'butt',
      lineJoin: 'miter',
      save: () => {},
      restore: () => {},
      beginPath: () => {},
      moveTo: () => {},
      lineTo: () => {},
      arc: () => {},
      setLineDash: () => {},
      fill: () => {},
      stroke: () => {
        wireStrokes.push({
          strokeStyle: mockCtx.strokeStyle,
          lineWidth: mockCtx.lineWidth,
          globalAlpha: mockCtx.globalAlpha,
        });
      },
    };

    const makePort = () =>
      ({
        style: { borderColor: '', background: '' },
      }) as unknown as HTMLElement;
    const cPort = makePort();
    const sPort = makePort();
    const inPts = buildLinkCurve(40, 120, 334, 170);
    const outPts = buildLinkCurve(386, 170, 620, 120);

    const job: FlightJobBase = {
      id: 'flight-soft-color',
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
    };

    // 亮色 hub 拍校验进站连线与客户端端口圆点使用同一 80% 不透明柔化色与 1.5px 线宽
    renderTopologyFlights({
      ctx: mockCtx as unknown as CanvasRenderingContext2D,
      now: 620,
      jobs: [job],
      hub,
      isDark: false,
      errColor: '#e11d48',
      reducedMotion: false,
      resolveBinding: () => ({
        inPts,
        outPts,
        clientPort: cPort,
        serverPort: sPort,
        baseChipText: '—',
        activeChipLabel: 'read_file',
        serverColorHex: '#2CAF42',
      }),
    });

    const expectedClientSoft = resolveSoftHighlightColor('#105ECB', false);
    expect(wireStrokes).toContainEqual({
      strokeStyle: expectedClientSoft,
      lineWidth: 1.5,
      globalAlpha: 1,
    });
    expect(cPort.style.borderColor).toBe(expectedClientSoft);
    expect(cPort.style.background).toBe(expectedClientSoft);

    // 暗色 exec 拍校验出站连线与服务端端口圆点使用同一 85% 不透明柔化色与 1.5px 线宽
    wireStrokes.length = 0;
    renderTopologyFlights({
      ctx: mockCtx as unknown as CanvasRenderingContext2D,
      now: 1500,
      jobs: [job],
      hub,
      isDark: true,
      errColor: '#fb7185',
      reducedMotion: false,
      resolveBinding: () => ({
        inPts,
        outPts,
        clientPort: cPort,
        serverPort: sPort,
        baseChipText: '—',
        activeChipLabel: 'read_file',
        serverColorHex: '#2CAF42',
      }),
    });

    const expectedServerSoft = resolveSoftHighlightColor('#2CAF42', true);
    expect(wireStrokes).toContainEqual({
      strokeStyle: expectedServerSoft,
      lineWidth: 1.5,
      globalAlpha: 1,
    });
    expect(sPort.style.borderColor).toBe(expectedServerSoft);
    expect(sPort.style.background).toBe(expectedServerSoft);
  });

  it('normalizes server keys and client scopes consistently', () => {
    expect(getServerKey({ scope: 'global', rawName: 'fs', id: 'fs' })).toBe('global/fs');
    expect(getServerKey({ scopedId: 'acme/db', scope: 'acme', rawName: 'db', id: 'db' })).toBe(
      'acme/db',
    );
    expect(stripClientScope('claude-code@acme')).toBe('claude-code');
    expect(stripClientScope('codex')).toBe('codex');
    expect(extractClientScopeProject('claude-code@acme')).toBe('acme');
    expect(extractClientScopeProject('codex')).toBeNull();
  });

  it('evaluates all 7 flight beats and auto-settles timed-out calls', () => {
    const baseJob: FlightJobBase = {
      id: 'call-1',
      clientId: 'claude',
      clientName: 'Claude',
      clientColorHex: '#2563eb',
      serverLabel: 'fs',
      toolName: 'read_file',
      start: 1000,
      ...DEFAULT_FLIGHT_TIMING,
      blocked: false,
      preview: false,
      finished: true,
      ok: true,
      durationMs: 120,
      finishedElapsed: 0,
    };

    expect(evaluateFlightBeat(baseJob, 1200, false).kind).toBe('in');
    expect(evaluateFlightBeat(baseJob, 1650, false).kind).toBe('hub');
    expect(evaluateFlightBeat(baseJob, 2000, false).kind).toBe('out');
    expect(evaluateFlightBeat(baseJob, 2500, false).kind).toBe('exec');
    expect(evaluateFlightBeat(baseJob, 2900, false).kind).toBe('back1');
    expect(evaluateFlightBeat(baseJob, 3300, false).kind).toBe('back-hub');
    expect(evaluateFlightBeat(baseJob, 3500, false).kind).toBe('back2');
    expect(evaluateFlightBeat(baseJob, 5000, false).kind).toBe('expired');

    const hangingJob: FlightJobBase = {
      ...baseJob,
      id: 'call-timeout',
      finished: false,
      ok: true,
      durationMs: 0,
      finishedElapsed: null,
    };
    const beat = evaluateFlightBeat(hangingJob, 1000 + FLIGHT_TIMEOUT_MS + 50, false);
    expect(hangingJob.finished).toBe(true);
    expect(hangingJob.ok).toBe(false);
    expect(beat.kind).toBe('back1');
  });

  it('restores original server chip and latency labels on preview expiry and prioritizes newest concurrent job', () => {
    const noop = () => {};
    const mockCtx = {
      save: noop,
      restore: noop,
      beginPath: noop,
      moveTo: noop,
      lineTo: noop,
      arc: noop,
      setLineDash: noop,
      stroke: noop,
      fill: noop,
      strokeStyle: '',
      fillStyle: '',
      lineWidth: 1,
      globalAlpha: 1,
      lineCap: 'butt',
      lineJoin: 'miter',
    } as unknown as CanvasRenderingContext2D;

    const makeEl = (text = '') =>
      ({
        textContent: text,
        title: '',
        style: {
          backgroundColor: '',
          borderColor: '',
          color: '',
          boxShadow: '',
          background: '',
          opacity: '',
          transform: '',
        },
      }) as unknown as HTMLElement;

    const sChip = makeEl('—');
    const sStat = makeEl('就绪');
    const cStat = makeEl('待命');
    const hubTag = makeEl('');
    const footLog = makeEl('');

    const previewJob: FlightJobBase = {
      id: 'preview-1',
      clientId: 'cli-1',
      clientName: 'Codex',
      clientColorHex: '#2563eb',
      serverLabel: 'fs',
      toolName: 'list_tools',
      start: 0,
      ...DEFAULT_FLIGHT_TIMING,
      blocked: false,
      preview: true,
      finished: true,
      ok: true,
      durationMs: 148,
      finishedElapsed: 0,
    };
    const jobs = [previewJob];

    // 拍 4 执行时写入临时工具名与读秒
    renderTopologyFlights({
      ctx: mockCtx,
      now: 1500,
      jobs,
      hub,
      hubTag,
      footLog,
      isDark: false,
      errColor: '#e11d48',
      reducedMotion: false,
      resolveBinding: () => ({
        inPts: null,
        outPts: null,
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
      }),
    });
    expect(sChip.textContent).toBe('▶ list_tools');

    // 预览结束后还原原始标签，不残留 list_tools 或 148ms
    renderTopologyFlights({
      ctx: mockCtx,
      now: 4000,
      jobs,
      hub,
      hubTag,
      footLog,
      isDark: false,
      errColor: '#e11d48',
      reducedMotion: false,
      resolveBinding: () => ({
        inPts: null,
        outPts: null,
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
      }),
    });
    expect(jobs).toHaveLength(0);
    expect(sChip.textContent).toBe('—');
    expect(sStat.textContent).toBe('就绪');
    expect(cStat.textContent).toBe('待命');

    // 并发两任务时由最新任务覆盖 hubTag 与 footLog
    const olderJob: FlightJobBase = {
      ...previewJob,
      id: 'older',
      preview: false,
      toolName: 'old_tool',
      start: 0,
    };
    const newerJob: FlightJobBase = {
      ...previewJob,
      id: 'newer',
      preview: false,
      toolName: 'new_tool',
      start: 100,
    };
    const concurrent = [olderJob, newerJob];
    renderTopologyFlights({
      ctx: mockCtx,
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
  });

  it('highlights full end-to-end wires and both ports across all active beats until completion or disconnect', () => {
    const strokes: Array<{
      strokeStyle: string;
      lineWidth: number;
      globalAlpha: number;
      startX: number;
      kind: 'wire' | 'comet-or-ripple';
    }> = [];
    let currentStartX = Number.NaN;
    let isArcPath = false;
    const mockCtx = {
      strokeStyle: '',
      fillStyle: '',
      lineWidth: 1,
      globalAlpha: 1,
      lineCap: 'butt',
      lineJoin: 'miter',
      save: () => {},
      restore: () => {},
      beginPath: () => {
        currentStartX = Number.NaN;
        isArcPath = false;
      },
      moveTo: (x: number) => {
        if (Number.isNaN(currentStartX)) {
          currentStartX = x;
        }
      },
      lineTo: () => {},
      arc: () => {
        isArcPath = true;
      },
      setLineDash: () => {},
      fill: () => {},
      stroke: () => {
        const isWire = !isArcPath && mockCtx.globalAlpha === 1 && mockCtx.lineWidth === 1.5;
        strokes.push({
          strokeStyle: mockCtx.strokeStyle,
          lineWidth: mockCtx.lineWidth,
          globalAlpha: mockCtx.globalAlpha,
          startX: currentStartX,
          kind: isWire ? 'wire' : 'comet-or-ripple',
        });
      },
    };

    const makeEl = (text = '') =>
      ({
        textContent: text,
        title: '',
        style: {
          backgroundColor: '',
          borderColor: '',
          color: '',
          boxShadow: '',
          background: '',
          opacity: '',
          transform: '',
        },
      }) as unknown as HTMLElement;

    const cPort = makeEl();
    const sPort = makeEl();
    const cStat = makeEl('待命');
    const sChip = makeEl('—');
    const sStat = makeEl('就绪');
    const inPts = buildLinkCurve(40, 120, 334, 170);
    const outPts = buildLinkCurve(386, 170, 620, 120);

    const clientSoft = resolveSoftHighlightColor('#105ECB', false);
    const serverSoft = resolveSoftHighlightColor('#2CAF42', false);

    const job: FlightJobBase = {
      id: 'call-e2e',
      clientId: 'cli-1',
      clientName: 'Codex',
      clientColorHex: '#105ECB',
      serverLabel: 'fs',
      toolName: 'read_file',
      start: 0,
      ...DEFAULT_FLIGHT_TIMING,
      blocked: false,
      preview: false,
      finished: false,
      ok: true,
      durationMs: 0,
      finishedElapsed: null,
    };
    const jobs = [job];

    const runFrame = (now: number, disconnected = false) => {
      strokes.length = 0;
      cPort.style.borderColor = '';
      cPort.style.background = '';
      sPort.style.borderColor = '';
      sPort.style.background = '';
      renderTopologyFlights({
        ctx: mockCtx as unknown as CanvasRenderingContext2D,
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
      const wireStrokes = strokes.filter((s) => s.kind === 'wire');
      expect(wireStrokes).toContainEqual({
        strokeStyle: clientSoft,
        lineWidth: 1.5,
        globalAlpha: 1,
        startX: 40,
        kind: 'wire',
      });
      expect(wireStrokes).toContainEqual({
        strokeStyle: serverSoft,
        lineWidth: 1.5,
        globalAlpha: 1,
        startX: 386,
        kind: 'wire',
      });
      expect(cPort.style.borderColor).toBe(clientSoft);
      expect(cPort.style.background).toBe(clientSoft);
      expect(sPort.style.borderColor).toBe(serverSoft);
      expect(sPort.style.background).toBe(serverSoft);
    };

    // 去程左段、中心微顿、去程右段、长耗时等待态均同时点亮左右完整路径
    for (const ts of [200, 650, 1100, 3000]) {
      runFrame(ts);
      expectBothSidesLit();
      expect(cStat.textContent).toBe('请求中…');
    }
    expect(sChip.textContent).toBe('▶ read_file');

    // 上游返回后进入回程三拍，整条通路继续保持完整点亮
    job.finished = true;
    job.ok = true;
    job.durationMs = 3500;
    job.finishedElapsed = 3500;

    for (const ts of [3700, 4040, 4300]) {
      runFrame(ts);
      expectBothSidesLit();
    }

    // 回程粒子抵达客户端后，左右连线与两侧端口同时恢复静止态
    runFrame(4600);
    expect(jobs).toHaveLength(0);
    expect(strokes).toHaveLength(0);
    expect(cPort.style.borderColor).toBe('');
    expect(sPort.style.borderColor).toBe('');

    // 客户端或服务在等待态中途断开时，立即清理任务并还原状态文案与浅灰静止态
    const disconnectJob: FlightJobBase = {
      ...job,
      id: 'call-disconnect',
      start: 0,
      finished: false,
      ok: true,
      durationMs: 0,
      finishedElapsed: null,
    };
    jobs.push(disconnectJob);
    runFrame(1500, false);
    expectBothSidesLit();
    expect(cStat.textContent).toBe('请求中…');
    expect(sChip.textContent).toBe('▶ read_file');

    runFrame(1600, true);
    expect(jobs).toHaveLength(0);
    expect(strokes).toHaveLength(0);
    expect(cPort.style.borderColor).toBe('');
    expect(sPort.style.borderColor).toBe('');
    expect(cStat.textContent).toBe('待命');
    expect(sChip.textContent).toBe('—');
    expect(sStat.textContent).toBe('就绪');
  });

  it('keeps shared segments lit across concurrent calls and layers all wires beneath comets', () => {
    const drawOps: Array<{
      kind: 'wire' | 'comet';
      strokeStyle: string;
      startX: number;
    }> = [];
    let currentStartX = Number.NaN;
    let isArcPath = false;
    const mockCtx = {
      strokeStyle: '',
      fillStyle: '',
      lineWidth: 1,
      globalAlpha: 1,
      lineCap: 'butt',
      lineJoin: 'miter',
      save: () => {},
      restore: () => {},
      beginPath: () => {
        currentStartX = Number.NaN;
        isArcPath = false;
      },
      moveTo: (x: number) => {
        if (Number.isNaN(currentStartX)) {
          currentStartX = x;
        }
      },
      lineTo: () => {},
      arc: () => {
        isArcPath = true;
      },
      setLineDash: () => {},
      fill: () => {},
      stroke: () => {
        if (isArcPath) return;
        const isWire = mockCtx.globalAlpha === 1 && mockCtx.lineWidth === 1.5;
        drawOps.push({
          kind: isWire ? 'wire' : 'comet',
          strokeStyle: mockCtx.strokeStyle,
          startX: currentStartX,
        });
      },
    };

    const makePort = () =>
      ({
        style: { borderColor: '', background: '' },
      }) as unknown as HTMLElement;

    const cPortA = makePort();
    const cPortB = makePort();
    const sPortX = makePort();
    const sPortY = makePort();

    const inPtsA = buildLinkCurve(40, 100, 334, 170);
    const inPtsB = buildLinkCurve(42, 220, 334, 170);
    const outPtsX = buildLinkCurve(386, 170, 620, 100);
    const outPtsY = buildLinkCurve(388, 170, 620, 220);

    const softClientA = resolveSoftHighlightColor('#105ECB', true);
    const softClientB = resolveSoftHighlightColor('#7C3AED', true);
    const softServerX = resolveSoftHighlightColor('#2CAF42', true);
    const softServerY = resolveSoftHighlightColor('#D97706', true);

    // 场景一：同一客户端并发调用两个不同服务，先结束的调用不提前熄灭共用左线
    const job1: FlightJobBase = {
      id: 'shared-left-1',
      clientId: 'cli-a',
      clientName: 'Codex',
      clientColorHex: '#105ECB',
      serverLabel: 'srv-x',
      toolName: 'tool_x',
      start: 0,
      ...DEFAULT_FLIGHT_TIMING,
      blocked: false,
      preview: false,
      finished: true,
      ok: true,
      durationMs: 120,
      finishedElapsed: 0,
    };
    const job2: FlightJobBase = {
      id: 'shared-left-2',
      clientId: 'cli-a',
      clientName: 'Codex',
      clientColorHex: '#105ECB',
      serverLabel: 'srv-y',
      toolName: 'tool_y',
      start: 600,
      ...DEFAULT_FLIGHT_TIMING,
      blocked: false,
      preview: false,
      finished: false,
      ok: true,
      durationMs: 0,
      finishedElapsed: null,
    };

    const sharedLeftJobs = [job1, job2];
    const renderSharedLeft = (now: number) => {
      drawOps.length = 0;
      for (const p of [cPortA, sPortX, sPortY]) {
        p.style.borderColor = '';
        p.style.background = '';
      }
      renderTopologyFlights({
        ctx: mockCtx as unknown as CanvasRenderingContext2D,
        now,
        jobs: sharedLeftJobs,
        hub,
        isDark: true,
        errColor: '#fb7185',
        reducedMotion: false,
        resolveBinding: (j) => ({
          inPts: inPtsA,
          outPts: j.serverLabel === 'srv-x' ? outPtsX : outPtsY,
          clientPort: cPortA,
          serverPort: j.serverLabel === 'srv-x' ? sPortX : sPortY,
          baseChipText: '—',
          activeChipLabel: j.toolName,
          serverColorHex: j.serverLabel === 'srv-x' ? '#2CAF42' : '#D97706',
        }),
      });
    };

    // 双调用均活跃时全部实线均先于彗星绘制
    renderSharedLeft(1000);
    const firstCometIdx = drawOps.findIndex((op) => op.kind === 'comet');
    const lastWireIdx = drawOps.map((op) => op.kind).lastIndexOf('wire');
    expect(firstCometIdx).toBeGreaterThan(-1);
    expect(lastWireIdx).toBeLessThan(firstCometIdx);
    expect(cPortA.style.borderColor).toBe(softClientA);
    expect(sPortX.style.borderColor).toBe(softServerX);
    expect(sPortY.style.borderColor).toBe(softServerY);

    // job1 结束收尾后，srv-x 恢复静止，共用左线与 srv-y 保持点亮
    renderSharedLeft(3000);
    expect(sharedLeftJobs).toHaveLength(1);
    const activeWiresAt3000 = drawOps.filter((op) => op.kind === 'wire');
    expect(activeWiresAt3000.some((w) => w.strokeStyle === softClientA)).toBe(true);
    expect(activeWiresAt3000.some((w) => w.strokeStyle === softServerY)).toBe(true);
    expect(activeWiresAt3000.some((w) => w.strokeStyle === softServerX)).toBe(false);
    expect(cPortA.style.borderColor).toBe(softClientA);
    expect(sPortY.style.borderColor).toBe(softServerY);
    expect(sPortX.style.borderColor).toBe('');

    // job2 完成后，全部线段一起恢复静止
    job2.finished = true;
    job2.durationMs = 2600;
    job2.finishedElapsed = 2600;
    renderSharedLeft(5000);
    expect(sharedLeftJobs).toHaveLength(0);
    expect(drawOps).toHaveLength(0);
    expect(cPortA.style.borderColor).toBe('');
    expect(sPortY.style.borderColor).toBe('');

    // 场景二：不同客户端并发调用同一服务，先结束的调用不提前熄灭共用右线
    const jobA: FlightJobBase = {
      ...job1,
      id: 'shared-right-a',
      clientId: 'cli-a',
      clientColorHex: '#105ECB',
      serverLabel: 'srv-x',
      start: 0,
    };
    const jobB: FlightJobBase = {
      ...job2,
      id: 'shared-right-b',
      clientId: 'cli-b',
      clientName: 'Claude',
      clientColorHex: '#7C3AED',
      serverLabel: 'srv-x',
      start: 500,
    };

    const sharedRightJobs = [jobA, jobB];
    const renderSharedRight = (now: number) => {
      drawOps.length = 0;
      for (const p of [cPortA, cPortB, sPortX]) {
        p.style.borderColor = '';
        p.style.background = '';
      }
      renderTopologyFlights({
        ctx: mockCtx as unknown as CanvasRenderingContext2D,
        now,
        jobs: sharedRightJobs,
        hub,
        isDark: true,
        errColor: '#fb7185',
        reducedMotion: false,
        resolveBinding: (j) => ({
          inPts: j.clientId === 'cli-a' ? inPtsA : inPtsB,
          outPts: outPtsX,
          clientPort: j.clientId === 'cli-a' ? cPortA : cPortB,
          serverPort: sPortX,
          baseChipText: '—',
          activeChipLabel: j.toolName,
          serverColorHex: '#2CAF42',
        }),
      });
    };

    renderSharedRight(3000);
    expect(sharedRightJobs).toHaveLength(1);
    const sharedRightWires = drawOps.filter((op) => op.kind === 'wire');
    expect(sharedRightWires.some((w) => w.strokeStyle === softClientA)).toBe(false);
    expect(sharedRightWires.some((w) => w.strokeStyle === softClientB)).toBe(true);
    expect(sharedRightWires.some((w) => w.strokeStyle === softServerX)).toBe(true);
    expect(cPortA.style.borderColor).toBe('');
    expect(cPortB.style.borderColor).toBe(softClientB);
    expect(sPortX.style.borderColor).toBe(softServerX);

    jobB.finished = true;
    jobB.durationMs = 2700;
    jobB.finishedElapsed = 2700;
    renderSharedRight(5000);
    expect(sharedRightJobs).toHaveLength(0);
    expect(drawOps).toHaveLength(0);
    expect(cPortB.style.borderColor).toBe('');
    expect(sPortX.style.borderColor).toBe('');

    // 场景三：策略拦截调用仅点亮左侧入站路径，不误点亮右侧上游路径
    const blockedJob: FlightJobBase = {
      ...job1,
      id: 'blocked-call',
      clientId: 'cli-a',
      clientColorHex: '#105ECB',
      serverLabel: 'srv-x',
      blocked: true,
      finished: true,
      ok: false,
      durationMs: 0,
      finishedElapsed: 0,
      start: 0,
    };
    const blockedJobs = [blockedJob];
    const softErr = resolveSoftHighlightColor('#fb7185', true);
    const renderBlocked = (now: number) => {
      drawOps.length = 0;
      cPortA.style.borderColor = '';
      cPortA.style.background = '';
      sPortX.style.borderColor = '';
      sPortX.style.background = '';
      renderTopologyFlights({
        ctx: mockCtx as unknown as CanvasRenderingContext2D,
        now,
        jobs: blockedJobs,
        hub,
        isDark: true,
        errColor: '#fb7185',
        reducedMotion: false,
        resolveBinding: () => ({
          inPts: inPtsA,
          outPts: outPtsX,
          clientPort: cPortA,
          serverPort: sPortX,
          baseChipText: '—',
          activeChipLabel: 'tool_x',
          serverColorHex: '#2CAF42',
        }),
      });
    };

    for (const ts of [200, 650, 950]) {
      renderBlocked(ts);
      const wires = drawOps.filter((op) => op.kind === 'wire');
      expect(wires).toHaveLength(1);
      expect(wires[0].strokeStyle).toBe(softErr);
      expect(cPortA.style.borderColor).toBe(softErr);
      expect(sPortX.style.borderColor).toBe('');
    }
    renderBlocked(1500);
    expect(blockedJobs).toHaveLength(0);
    expect(drawOps).toHaveLength(0);
    expect(cPortA.style.borderColor).toBe('');
    expect(sPortX.style.borderColor).toBe('');
  });

  it('restores baseFootText and baseFootTitle on preview or disconnected flight completion', () => {
    const noop = () => {};
    const mockCtx = {
      save: noop,
      restore: noop,
      beginPath: noop,
      moveTo: noop,
      lineTo: noop,
      arc: noop,
      setLineDash: noop,
      stroke: noop,
      fill: noop,
      strokeStyle: '',
      fillStyle: '',
      lineWidth: 1,
      globalAlpha: 1,
      lineCap: 'butt',
      lineJoin: 'miter',
    } as unknown as CanvasRenderingContext2D;

    const footLog = {
      textContent: '暂无最近调用',
      title: '',
    } as unknown as HTMLElement;

    const baseFootText = '✓ Codex → fs__read_file (42 ms)';
    const baseFootTitle = '✓ Codex → fs__read_file (42 ms) · 精确耗时 42 ms';

    const previewJobs: FlightJobBase[] = [
      {
        id: 'preview-foot-1',
        clientId: 'cli-1',
        clientName: 'Codex',
        clientColorHex: '#2563eb',
        serverLabel: 'fs',
        toolName: 'list_tools',
        start: 0,
        ...DEFAULT_FLIGHT_TIMING,
        blocked: false,
        preview: true,
        finished: true,
        ok: true,
        durationMs: 148,
        finishedElapsed: 0,
      },
    ];

    renderTopologyFlights({
      ctx: mockCtx,
      now: 120,
      jobs: previewJobs,
      hub,
      footLog,
      baseFootText,
      baseFootTitle,
      isDark: false,
      errColor: '#e11d48',
      reducedMotion: false,
      resolveBinding: () => ({
        inPts: null,
        outPts: null,
        baseChipText: '—',
        activeChipLabel: 'list_tools',
        serverColorHex: '#10b981',
      }),
    });
    expect(footLog.textContent).toContain('[路由预览]');

    renderTopologyFlights({
      ctx: mockCtx,
      now: 5000,
      jobs: previewJobs,
      hub,
      footLog,
      baseFootText,
      baseFootTitle,
      isDark: false,
      errColor: '#e11d48',
      reducedMotion: false,
      resolveBinding: () => ({
        inPts: null,
        outPts: null,
        baseChipText: '—',
        activeChipLabel: 'list_tools',
        serverColorHex: '#10b981',
      }),
    });
    expect(previewJobs).toHaveLength(0);
    expect(footLog.textContent).toBe(baseFootText);
    expect(footLog.title).toBe(baseFootTitle);

    // 实时任务中途断开清空队列时同样还原底栏文本
    const liveJobs: FlightJobBase[] = [
      {
        id: 'live-drop-1',
        clientId: 'cli-1',
        clientName: 'Codex',
        clientColorHex: '#2563eb',
        serverLabel: 'fs',
        toolName: 'read_file',
        start: 0,
        ...DEFAULT_FLIGHT_TIMING,
        blocked: false,
        preview: false,
        finished: false,
        ok: true,
        durationMs: 0,
        finishedElapsed: null,
      },
    ];
    footLog.textContent = 'Codex → /gateway';
    footLog.title = 'Codex → /gateway';

    renderTopologyFlights({
      ctx: mockCtx,
      now: 200,
      jobs: liveJobs,
      hub,
      footLog,
      baseFootText: '暂无最近调用',
      baseFootTitle: '',
      isDark: false,
      errColor: '#e11d48',
      reducedMotion: false,
      resolveBinding: () => ({
        inPts: null,
        outPts: null,
        disconnected: true,
        baseChipText: '—',
        activeChipLabel: 'read_file',
        serverColorHex: '#10b981',
      }),
    });
    expect(liveJobs).toHaveLength(0);
    expect(footLog.textContent).toBe('暂无最近调用');
    expect(footLog.title).toBe('');
  });
});
