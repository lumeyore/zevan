import {
  buildLinkCurve,
  computeConcentricRingRadii,
  computeSymmetricHubCenterY,
  evaluateFlightBeat,
  type FlightJobBase,
  type HubGeometry,
  type Point,
  strokeTopologyWire,
  type TopologyWireStyle,
  wireEdgeKey,
} from '@/lib/route-ripples';

/** Prune expired flight tasks and return the remaining count */
export function pruneExpiredFlightJobs<T extends FlightJobBase>(
  jobs: T[],
  now: number,
  reducedMotion: boolean,
): number {
  for (let i = jobs.length - 1; i >= 0; i -= 1) {
    if (evaluateFlightBeat(jobs[i], now, reducedMotion).kind === 'expired') {
      jobs.splice(i, 1);
    }
  }
  return jobs.length;
}

export interface StyledDomTracker {
  cards: Set<HTMLElement>;
  ports: Set<HTMLElement>;
  groups: Set<HTMLElement>;
  groupWraps: Set<HTMLElement>;
  hub: boolean;
}

/** Apply hover highlight color to a topology port dot and register it for next-frame reset */
export function highlightTopologyPort(
  tracker: StyledDomTracker,
  port: HTMLSpanElement | undefined,
  col: string,
): void {
  if (!port) return;
  port.style.borderColor = col;
  port.style.background = col;
  tracker.ports.add(port);
}

/** Draw resting topology wires immediately and defer highlighted wires until top-layer flush */
export function createLayeredWireDrawer(
  ctx: CanvasRenderingContext2D,
  activeEdgeKeys: { has(key: string): boolean },
) {
  const deferred: Array<{ pts: Point[]; style: TopologyWireStyle }> = [];
  return {
    draw(pts: Point[] | null, style: TopologyWireStyle, isHighlight: boolean) {
      if (!pts || pts.length < 2) return;
      const edgeKey = wireEdgeKey(pts);
      if (edgeKey && activeEdgeKeys.has(edgeKey)) return;
      if (isHighlight) deferred.push({ pts, style });
      else strokeTopologyWire(ctx, pts, style);
    },
    flush() {
      for (const item of deferred) strokeTopologyWire(ctx, item.pts, item.style);
    },
  };
}

/** Create a tracking set for DOM elements modified with inline styles during a frame */
export function createStyledDomTracker(): StyledDomTracker {
  return {
    cards: new Set(),
    ports: new Set(),
    groups: new Set(),
    groupWraps: new Set(),
    hub: false,
  };
}

/** Reset only the DOM elements that received highlight styles in the previous frame */
export function resetStyledDomNodes(
  tracker: StyledDomTracker,
  hubCircle: HTMLElement | null,
): void {
  tracker.cards.forEach((el) => {
    el.style.borderColor = '';
    el.style.boxShadow = '';
  });
  tracker.ports.forEach((el) => {
    el.style.borderColor = '';
    el.style.background = '';
  });
  tracker.groups.forEach((el) => {
    el.style.borderColor = el.dataset.hoverBorder || '';
    el.style.boxShadow = '';
  });
  tracker.groupWraps.forEach((el) => {
    el.style.borderColor = el.dataset.hoverBorder || '';
  });
  if (tracker.hub && hubCircle) {
    hubCircle.style.transform = '';
    hubCircle.style.boxShadow = '';
  }
  tracker.cards.clear();
  tracker.ports.clear();
  tracker.groups.clear();
  tracker.groupWraps.clear();
  tracker.hub = false;
}

export interface CanvasDevicePixelSize {
  width: number;
  height: number;
  cssWidth?: number;
  cssHeight?: number;
}

/** Resolve exact physical backing-store dimensions and canvas-to-CSS scale factors */
export function resolveCanvasBackingStore(
  canvasRect: DOMRect,
  devicePixelSize?: CanvasDevicePixelSize | null,
): { pixelW: number; pixelH: number; dpr: number; scaleX: number; scaleY: number } {
  const dpr =
    typeof window !== 'undefined' && window.devicePixelRatio > 0 ? window.devicePixelRatio : 1;
  const dp = devicePixelSize;
  const validDp =
    dp != null &&
    dp.width > 0 &&
    dp.height > 0 &&
    (dp.cssWidth === undefined || Math.abs(dp.cssWidth - canvasRect.width) <= 1.5) &&
    (dp.cssHeight === undefined || Math.abs(dp.cssHeight - canvasRect.height) <= 1.5);
  const pixelW = Math.max(1, Math.round(validDp ? dp.width : canvasRect.width * dpr));
  const pixelH = Math.max(1, Math.round(validDp ? dp.height : canvasRect.height * dpr));
  return {
    pixelW,
    pixelH,
    dpr,
    scaleX: pixelW / canvasRect.width,
    scaleY: pixelH / canvasRect.height,
  };
}

/** Observe canvas device-pixel box, DPR changes, and tab visibility with rAF coalescing */
export function observeTopologyCanvasViewport(params: {
  canvas: HTMLCanvasElement | null;
  onDevicePixelSize: (size: CanvasDevicePixelSize | null) => void;
  onRedraw: () => void;
  onHidden: () => void;
  onCleanup: () => void;
}): () => void {
  const { canvas, onDevicePixelSize, onRedraw, onHidden, onCleanup } = params;
  let resizeRaf: number | null = null;
  let ro: ResizeObserver | null = null;
  let dprCleanup: (() => void) | null = null;
  let usesDevicePixelBox = false;

  const scheduleRedraw = () => {
    if (resizeRaf !== null) return;
    resizeRaf = window.requestAnimationFrame(() => {
      resizeRaf = null;
      onRedraw();
    });
  };

  const attachDprListener = () => {
    dprCleanup?.();
    dprCleanup = null;
    if (
      usesDevicePixelBox ||
      typeof window === 'undefined' ||
      typeof window.matchMedia !== 'function'
    ) {
      return;
    }
    const currentDpr = window.devicePixelRatio || 1;
    const mq = window.matchMedia(`(resolution: ${currentDpr}dppx)`);
    const onDprChange = () => {
      onDevicePixelSize(null);
      attachDprListener();
      scheduleRedraw();
    };
    mq.addEventListener('change', onDprChange);
    dprCleanup = () => mq.removeEventListener('change', onDprChange);
  };

  if (canvas && typeof ResizeObserver !== 'undefined') {
    ro = new ResizeObserver((entries) => {
      const entry = entries[entries.length - 1];
      const dpBox = entry?.devicePixelContentBoxSize?.[0];
      if (dpBox && dpBox.inlineSize > 0 && dpBox.blockSize > 0) {
        const contentBox = entry.contentBoxSize?.[0];
        onDevicePixelSize({
          width: dpBox.inlineSize,
          height: dpBox.blockSize,
          cssWidth: contentBox?.inlineSize,
          cssHeight: contentBox?.blockSize,
        });
      } else {
        onDevicePixelSize(null);
        if (usesDevicePixelBox) {
          usesDevicePixelBox = false;
          attachDprListener();
        }
      }
      scheduleRedraw();
    });
    try {
      ro.observe(canvas, { box: 'device-pixel-content-box' });
      usesDevicePixelBox = true;
    } catch {
      usesDevicePixelBox = false;
      ro.observe(canvas);
    }
  }
  attachDprListener();

  const handleVisibility = () => {
    if (document.hidden) {
      onHidden();
      return;
    }
    onRedraw();
  };
  document.addEventListener('visibilitychange', handleVisibility);

  return () => {
    document.removeEventListener('visibilitychange', handleVisibility);
    dprCleanup?.();
    dprCleanup = null;
    ro?.disconnect();
    if (resizeRaf !== null) {
      window.cancelAnimationFrame(resizeRaf);
      resizeRaf = null;
    }
    onCleanup();
  };
}

export interface RouteTopologyRightNodeDescriptor {
  kind: 'single' | 'project-group';
  serverKey?: string;
  projectId?: string;
  expanded?: boolean;
  childKeys?: string[];
}

export interface RouteTopologyLayoutCache {
  width: number;
  height: number;
  dpr: number;
  scaleX: number;
  scaleY: number;
  hub: HubGeometry;
  ringRadii: number[];
  emptyInCurve: Point[] | null;
  emptyOutCurve: Point[] | null;
  clientInCurves: Map<string, Point[]>;
  serverOutCurves: Map<string, Point[]>;
  groupOutCurves: Map<string, Point[]>;
  appliedLeftShift: number;
}

/** Measure global topology geometry strictly read-then-write using the canvas box as origin */
export function measureRouteTopologyLayout(params: {
  vp?: HTMLElement | null;
  canvas: HTMLCanvasElement | null;
  hubAnchor: HTMLElement | null;
  hubCircle: HTMLElement | null;
  leftStack: HTMLElement | null;
  leftEmpty: HTMLElement | null;
  rightEmpty: HTMLElement | null;
  prevLeftShift: number;
  rightNodes: readonly RouteTopologyRightNodeDescriptor[];
  clientCards: ReadonlyMap<string, HTMLElement>;
  serverCards: ReadonlyMap<string, HTMLElement>;
  serverPorts: ReadonlyMap<string, HTMLElement>;
  groupCards: ReadonlyMap<string, HTMLElement>;
  groupWraps: ReadonlyMap<string, HTMLElement>;
  groupPorts: ReadonlyMap<string, HTMLElement>;
  devicePixelSize?: CanvasDevicePixelSize | null;
}): RouteTopologyLayoutCache | null {
  const {
    canvas,
    hubAnchor,
    hubCircle,
    leftStack,
    leftEmpty,
    rightEmpty,
    prevLeftShift,
    rightNodes,
    clientCards,
    serverCards,
    serverPorts,
    groupCards,
    groupWraps,
    groupPorts,
    devicePixelSize,
  } = params;
  if ((typeof document !== 'undefined' && document.hidden) || !canvas || !hubCircle) {
    return null;
  }

  // Batch read phase: finish all geometric reads before writes to avoid layout thrashing
  const rect = canvas.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) {
    return null;
  }
  const rH = hubCircle.getBoundingClientRect();
  const leftStackH = leftStack ? leftStack.offsetHeight : 0;
  const leftEmptyRect = leftEmpty ? leftEmpty.getBoundingClientRect() : null;
  const rightEmptyRect = rightEmpty ? rightEmpty.getBoundingClientRect() : null;

  const clientRects = new Map<string, DOMRect>();
  clientCards.forEach((el, id) => {
    const r = el.getBoundingClientRect();
    if (r.width > 0 && r.height > 0) clientRects.set(id, r);
  });

  const rightPortYs: number[] = [];
  const portTopWrites: Array<{ el: HTMLElement; topPx: string }> = [];
  const serverTargets = new Map<string, Point>();
  const groupTargets = new Map<string, Point>();

  const readAnchorPoint = (
    portEl: HTMLElement | undefined,
    cardRect: DOMRect,
    overrideCenterY?: number,
  ): Point => {
    if (portEl) {
      const rP = portEl.getBoundingClientRect();
      if (rP.width > 0 && rP.height > 0) {
        return {
          x: rP.left + rP.width / 2 - rect.left,
          y: overrideCenterY ?? rP.top + rP.height / 2 - rect.top,
        };
      }
    }
    return {
      x: cardRect.left - rect.left,
      y: overrideCenterY ?? cardRect.top + cardRect.height / 2 - rect.top,
    };
  };

  for (const node of rightNodes) {
    if (node.kind === 'single' && node.serverKey) {
      const cardEl = serverCards.get(node.serverKey);
      if (!cardEl) continue;
      const rS = cardEl.getBoundingClientRect();
      if (rS.height <= 0) continue;
      rightPortYs.push(rS.top + rS.height / 2 - rect.top);
      serverTargets.set(node.serverKey, readAnchorPoint(serverPorts.get(node.serverKey), rS));
    } else if (node.kind === 'project-group' && node.projectId) {
      if (!node.expanded) {
        const grpEl = groupCards.get(node.projectId);
        if (!grpEl) continue;
        const rG = grpEl.getBoundingClientRect();
        if (rG.height <= 0) continue;
        rightPortYs.push(rG.top + rG.height / 2 - rect.top);
        groupTargets.set(node.projectId, readAnchorPoint(groupPorts.get(node.projectId), rG));
      } else {
        const wrapEl = groupWraps.get(node.projectId);
        const wrapRect = wrapEl?.getBoundingClientRect();
        const wrapClientTop = wrapEl?.clientTop ?? 0;
        for (const sKey of node.childKeys ?? []) {
          const cardEl = serverCards.get(sKey);
          if (!cardEl) continue;
          const rS = cardEl.getBoundingClientRect();
          if (rS.height <= 0) continue;
          const centerY = rS.top + rS.height / 2;
          const relY = centerY - rect.top;
          rightPortYs.push(relY);
          const portEl = serverPorts.get(sKey);
          if (portEl && wrapRect) {
            portTopWrites.push({
              el: portEl,
              topPx: `${(centerY - wrapRect.top - wrapClientTop).toFixed(2)}px`,
            });
          }
          serverTargets.set(sKey, readAnchorPoint(portEl, rS, relY));
        }
      }
    }
  }

  // Compute center anchor and left column offset
  const targetHubY =
    rightPortYs.length > 0
      ? computeSymmetricHubCenterY(rightPortYs, rect.height, 52)
      : rect.height / 2;
  const maxShift = Math.max(0, (rect.height - 40 - leftStackH) / 2);
  const rawShift = targetHubY - rect.height / 2;
  const clampedShift = Math.max(-maxShift, Math.min(maxShift, rawShift));
  const appliedLeftShift = Math.abs(clampedShift) > 0.25 ? clampedShift : 0;
  const shiftDelta = appliedLeftShift - prevLeftShift;

  const hub: HubGeometry = {
    cx: rH.left + rH.width / 2 - rect.left,
    cy: hubAnchor ? targetHubY : rH.top + rH.height / 2 - rect.top,
    r: rH.width / 2,
  };
  const hL: Point = { x: hub.cx - hub.r, y: hub.cy };
  const hR: Point = { x: hub.cx + hub.r, y: hub.cy };

  const clientInCurves = new Map<string, Point[]>();
  clientRects.forEach((rC, id) => {
    clientInCurves.set(
      id,
      buildLinkCurve(
        rC.right - rect.left,
        rC.top + rC.height / 2 - rect.top + shiftDelta,
        hL.x,
        hL.y,
      ),
    );
  });

  const emptyInCurve =
    leftEmptyRect && leftEmptyRect.width > 0 && leftEmptyRect.height > 0
      ? buildLinkCurve(
          leftEmptyRect.right - rect.left,
          leftEmptyRect.top + leftEmptyRect.height / 2 - rect.top + shiftDelta,
          hL.x,
          hL.y,
        )
      : null;

  const emptyOutCurve =
    rightEmptyRect && rightEmptyRect.width > 0 && rightEmptyRect.height > 0
      ? buildLinkCurve(
          hR.x,
          hR.y,
          rightEmptyRect.left - rect.left,
          rightEmptyRect.top + rightEmptyRect.height / 2 - rect.top,
        )
      : null;

  const serverOutCurves = new Map<string, Point[]>();
  serverTargets.forEach((pt, sKey) => {
    serverOutCurves.set(sKey, buildLinkCurve(hR.x, hR.y, pt.x, pt.y));
  });

  const groupOutCurves = new Map<string, Point[]>();
  groupTargets.forEach((pt, pid) => {
    groupOutCurves.set(pid, buildLinkCurve(hR.x, hR.y, pt.x, pt.y));
  });

  // Batch write phase: update DOM styles and canvas backing dimensions only when values change
  for (const write of portTopWrites) {
    if (write.el.style.top !== write.topPx) {
      write.el.style.top = write.topPx;
    }
  }
  if (hubAnchor) {
    const nextHubTop = `${targetHubY.toFixed(2)}px`;
    if (hubAnchor.style.top !== nextHubTop) {
      hubAnchor.style.top = nextHubTop;
    }
  }
  if (leftStack) {
    const nextTransform =
      appliedLeftShift !== 0 ? `translateY(${appliedLeftShift.toFixed(2)}px)` : '';
    if (leftStack.style.transform !== nextTransform) {
      leftStack.style.transform = nextTransform;
    }
  }

  const { pixelW, pixelH, dpr, scaleX, scaleY } = resolveCanvasBackingStore(rect, devicePixelSize);
  if (canvas.width !== pixelW || canvas.height !== pixelH) {
    canvas.width = pixelW;
    canvas.height = pixelH;
  }

  return {
    width: rect.width,
    height: rect.height,
    dpr,
    scaleX,
    scaleY,
    hub,
    ringRadii: computeConcentricRingRadii(
      hub.r,
      Math.min(hub.cy, rect.height - hub.cy),
      Math.min(hub.cx, rect.width - hub.cx),
      16,
    ),
    emptyInCurve,
    emptyOutCurve,
    clientInCurves,
    serverOutCurves,
    groupOutCurves,
    appliedLeftShift,
  };
}
