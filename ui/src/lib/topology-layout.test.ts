import { afterEach, describe, expect, it, vi } from 'vitest';
import { measureProjectCanvasLayout } from '@/lib/project-canvas-layout';
import { DEFAULT_FLIGHT_TIMING, type FlightJobBase } from '@/lib/route-ripples';
import {
  type CanvasDevicePixelSize,
  createStyledDomTracker,
  measureRouteTopologyLayout,
  observeTopologyCanvasViewport,
  pruneExpiredFlightJobs,
  resetStyledDomNodes,
} from '@/lib/topology-layout';
import { installMiniDom } from '@/test-utils/mini-dom';

function makeRect(left: number, top: number, width: number, height: number): DOMRect {
  return {
    x: left,
    y: top,
    left,
    top,
    right: left + width,
    bottom: top + height,
    width,
    height,
    toJSON: () => ({}),
  } as DOMRect;
}

function makeMockEl(
  rect: DOMRect,
  extra: Partial<{ clientTop: number; offsetHeight: number }> = {},
) {
  return {
    getBoundingClientRect: () => rect,
    clientTop: extra.clientTop ?? 0,
    offsetHeight: extra.offsetHeight ?? rect.height,
    style: { top: '', transform: '' },
    width: 0,
    height: 0,
  } as unknown as HTMLElement & HTMLCanvasElement;
}

function makeFlightJob(start: number): FlightJobBase {
  return {
    id: `job-${start}`,
    clientId: 'codex',
    clientName: 'Codex',
    clientColorHex: '#2563eb',
    serverLabel: 'demo',
    toolName: 'ping',
    start,
    ...DEFAULT_FLIGHT_TIMING,
    blocked: false,
    preview: false,
    finished: true,
    ok: true,
    durationMs: 120,
    finishedElapsed: 200,
  };
}

describe('topology-layout helpers', () => {
  it('prunes expired flight jobs and preserves active ones in both motion modes', () => {
    const now = 20_000;
    const jobs = [makeFlightJob(1_000), makeFlightJob(19_800), makeFlightJob(2_000)];
    expect(pruneExpiredFlightJobs(jobs, now, false)).toBe(1);
    expect(jobs.map((j) => j.start)).toEqual([19_800]);

    const reducedJobs = [makeFlightJob(18_000), makeFlightJob(19_900)];
    expect(pruneExpiredFlightJobs(reducedJobs, now, true)).toBe(1);
    expect(reducedJobs.map((j) => j.start)).toEqual([19_900]);
  });

  it('resets only tracked DOM nodes and restores group hover border dataset', () => {
    const tracker = createStyledDomTracker();
    const card = {
      style: { borderColor: '#ff0000', boxShadow: '0 0 8px red' },
    } as unknown as HTMLElement;
    const group = {
      dataset: { hoverBorder: 'rgba(1,2,3,0.4)' },
      style: { borderColor: '#00ff00', boxShadow: '0 0 4px green' },
    } as unknown as HTMLElement;
    const hub = {
      style: { transform: 'scale(1.1)', boxShadow: '0 0 12px blue' },
    } as unknown as HTMLElement;

    tracker.cards.add(card);
    tracker.groups.add(group);
    tracker.hub = true;

    resetStyledDomNodes(tracker, hub);

    expect(card.style.borderColor).toBe('');
    expect(card.style.boxShadow).toBe('');
    expect(group.style.borderColor).toBe('rgba(1,2,3,0.4)');
    expect(group.style.boxShadow).toBe('');
    expect(hub.style.transform).toBe('');
    expect(hub.style.boxShadow).toBe('');
    expect(tracker.cards.size).toBe(0);
    expect(tracker.groups.size).toBe(0);
    expect(tracker.hub).toBe(false);
  });

  describe('1:1 physical canvas sizing, canvas-box origin, and DPI observation', () => {
    let teardownDom: (() => void) | null = null;

    afterEach(() => {
      vi.restoreAllMocks();
      teardownDom?.();
      teardownDom = null;
    });

    it('uses canvas.getBoundingClientRect() inside a 1px-bordered viewport, computes exact scaleX/scaleY, and subtracts wrapEl.clientTop', () => {
      const env = installMiniDom();
      teardownDom = env.cleanup;
      env.win.devicePixelRatio = 1.25;

      // 1px-bordered outer viewport vs inner padding-box canvas (925x400 border -> 923x398 canvas)
      const vp = makeMockEl(makeRect(100, 50, 925, 400));
      const canvas = makeMockEl(makeRect(101, 51, 923, 398));
      const hubAnchor = makeMockEl(makeRect(536, 224, 52, 52));
      const hubCircle = makeMockEl(makeRect(536, 224, 52, 52));
      const clientCard = makeMockEl(makeRect(121, 141, 200, 60));
      const groupWrap = makeMockEl(makeRect(741, 101, 220, 180), { clientTop: 1 });
      const childCard = makeMockEl(makeRect(748, 131, 206, 56));
      const childPort = makeMockEl(makeRect(738, 156, 6, 6));

      const projectLayout = measureProjectCanvasLayout({
        vp,
        canvas,
        hubCircle,
        leftEmpty: null,
        clientCards: new Map([['alpha-client', clientCard]]),
        serverCards: new Map([['svc-query', childCard]]),
        devicePixelSize: { width: 1154, height: 498, cssWidth: 923, cssHeight: 398 },
      });

      expect(projectLayout).not.toBeNull();
      expect(projectLayout?.width).toBe(923);
      expect(projectLayout?.height).toBe(398);
      expect(canvas.width).toBe(1154);
      expect(canvas.height).toBe(498);
      expect(projectLayout?.scaleX).toBeCloseTo(1154 / 923, 6);
      expect(projectLayout?.scaleY).toBeCloseTo(498 / 398, 6);
      // Client curve starts relative to canvas.left (101) / canvas.top (51), not vp.left (100) / vp.top (50)
      const projIn = projectLayout?.clientInCurves.get('alpha-client');
      expect(projIn?.[0]).toEqual({ x: 321 - 101, y: 171 - 51 });

      const topoLayout = measureRouteTopologyLayout({
        vp,
        canvas,
        hubAnchor,
        hubCircle,
        leftStack: null,
        leftEmpty: null,
        rightEmpty: null,
        prevLeftShift: 0,
        rightNodes: [
          {
            kind: 'project-group',
            projectId: 'alpha',
            expanded: true,
            childKeys: ['alpha/svc-query'],
          },
        ],
        clientCards: new Map([['alpha-client', clientCard]]),
        serverCards: new Map([['alpha/svc-query', childCard]]),
        serverPorts: new Map([['alpha/svc-query', childPort]]),
        groupCards: new Map(),
        groupWraps: new Map([['alpha', groupWrap]]),
        groupPorts: new Map(),
        devicePixelSize: { width: 1154, height: 498, cssWidth: 923, cssHeight: 398 },
      });

      expect(topoLayout).not.toBeNull();
      expect(topoLayout?.width).toBe(923);
      expect(topoLayout?.height).toBe(398);
      expect(topoLayout?.scaleX).toBeCloseTo(1154 / 923, 6);
      expect(topoLayout?.scaleY).toBeCloseTo(498 / 398, 6);
      // Expanded group port topPx = (131 + 28) - wrapRect.top(101) - wrapEl.clientTop(1) = 57.00px
      expect(childPort.style.top).toBe('57.00px');
      // Curve endpoint Y matches centerY - canvasRect.top = 159 - 51 = 108
      const outCurve = topoLayout?.serverOutCurves.get('alpha/svc-query');
      expect(outCurve?.[outCurve.length - 1].y).toBe(108);

      // Fractional DPR fallback when devicePixelSize is omitted or stale after synchronous resize
      const fallbackLayout = measureProjectCanvasLayout({
        vp,
        canvas,
        hubCircle,
        leftEmpty: null,
        clientCards: new Map([['alpha-client', clientCard]]),
        serverCards: new Map([['svc-query', childCard]]),
        devicePixelSize: { width: 1154, height: 200, cssWidth: 923, cssHeight: 160 },
      });
      expect(canvas.width).toBe(Math.round(923 * 1.25));
      expect(canvas.height).toBe(Math.round(398 * 1.25));
      expect(fallbackLayout?.scaleX).toBeCloseTo(Math.round(923 * 1.25) / 923, 6);
      expect(fallbackLayout?.scaleY).toBeCloseTo(Math.round(398 * 1.25) / 398, 6);
    });

    it('observes device-pixel-content-box and falls back to matchMedia dppx listener when unsupported', () => {
      const env = installMiniDom({ rafMode: 'manual' });
      teardownDom = env.cleanup;
      const canvas = env.doc.createElement('canvas') as unknown as HTMLCanvasElement;

      // Case 1: browser supports device-pixel-content-box
      const roState: { cb: ((entries: unknown[]) => void) | null } = { cb: null };
      const observeCalls: Array<{ target: unknown; options: unknown }> = [];
      (globalThis as Record<string, unknown>).ResizeObserver = class {
        constructor(cb: (entries: unknown[]) => void) {
          roState.cb = cb;
        }
        observe(target: unknown, options?: unknown) {
          observeCalls.push({ target, options });
        }
        disconnect() {}
      };

      const receivedSizes: Array<CanvasDevicePixelSize | null> = [];
      let redraws = 0;
      const cleanup1 = observeTopologyCanvasViewport({
        canvas,
        onDevicePixelSize: (size) => receivedSizes.push(size),
        onRedraw: () => {
          redraws += 1;
        },
        onHidden: () => {},
        onCleanup: () => {},
      });

      expect(observeCalls).toEqual([
        { target: canvas, options: { box: 'device-pixel-content-box' } },
      ]);
      roState.cb?.([
        {
          devicePixelContentBoxSize: [{ inlineSize: 1385, blockSize: 597 }],
          contentBoxSize: [{ inlineSize: 923.33, blockSize: 398 }],
        },
      ]);
      env.flushRaf(16);
      expect(receivedSizes).toEqual([
        { width: 1385, height: 597, cssWidth: 923.33, cssHeight: 398 },
      ]);
      expect(redraws).toBe(1);
      cleanup1();

      // Case 2: device-pixel-content-box throws -> fallback to default observe + matchMedia dppx
      const fallbackObserveCalls: Array<{ target: unknown; options: unknown }> = [];
      (globalThis as Record<string, unknown>).ResizeObserver = class {
        observe(target: unknown, options?: unknown) {
          if (options) throw new TypeError('unsupported box');
          fallbackObserveCalls.push({ target, options });
        }
        disconnect() {}
      };

      const dppxListeners = new Map<string, Set<() => void>>();
      env.win.devicePixelRatio = 1.25;
      env.win.matchMedia = (query: string) => ({
        matches: true,
        media: query,
        addEventListener: (_type: string, fn: () => void) => {
          const set = dppxListeners.get(query) ?? new Set<() => void>();
          set.add(fn);
          dppxListeners.set(query, set);
        },
        removeEventListener: (_type: string, fn: () => void) => {
          dppxListeners.get(query)?.delete(fn);
        },
      });

      let fallbackRedraws = 0;
      const cleanup2 = observeTopologyCanvasViewport({
        canvas,
        onDevicePixelSize: () => {},
        onRedraw: () => {
          fallbackRedraws += 1;
        },
        onHidden: () => {},
        onCleanup: () => {},
      });

      expect(fallbackObserveCalls).toEqual([{ target: canvas, options: undefined }]);
      expect(dppxListeners.get('(resolution: 1.25dppx)')?.size).toBe(1);

      env.win.devicePixelRatio = 1.5;
      for (const fn of Array.from(dppxListeners.get('(resolution: 1.25dppx)') ?? [])) fn();
      env.flushRaf(32);
      expect(fallbackRedraws).toBe(1);
      expect(dppxListeners.get('(resolution: 1.25dppx)')?.size).toBe(0);
      expect(dppxListeners.get('(resolution: 1.5dppx)')?.size).toBe(1);

      cleanup2();
      expect(dppxListeners.get('(resolution: 1.5dppx)')?.size).toBe(0);
    });
  });
});
