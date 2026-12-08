import {
  buildLinkCurve,
  computeConcentricRingRadii,
  computeSymmetricHubCenterY,
  evaluateFlightBeat,
  type FlightJobBase,
  type HubGeometry,
  type Point,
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

export interface ProjectLayoutCache {
  width: number;
  height: number;
  dpr: number;
  hub: HubGeometry;
  ringRadii: number[];
  emptyInCurve: Point[] | null;
  clientInCurves: Map<string, Point[]>;
  serverOutCurves: Map<string, Point[]>;
}

/** Batch-read project canvas geometry and pre-sample edge curves */
export function measureProjectCanvasLayout(params: {
  vp: HTMLElement | null;
  canvas: HTMLCanvasElement | null;
  hubCircle: HTMLElement | null;
  leftEmpty: HTMLElement | null;
  clientCards: ReadonlyMap<string, HTMLElement>;
  serverCards: ReadonlyMap<string, HTMLElement>;
}): ProjectLayoutCache | null {
  const { vp, canvas, hubCircle, leftEmpty, clientCards, serverCards } = params;
  if ((typeof document !== 'undefined' && document.hidden) || !vp || !canvas || !hubCircle) {
    return null;
  }
  const rect = vp.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) {
    return null;
  }

  const rH = hubCircle.getBoundingClientRect();
  const hub: HubGeometry = {
    cx: rH.left + rH.width / 2 - rect.left,
    cy: rH.top + rH.height / 2 - rect.top,
    r: rH.width / 2,
  };
  const hL: Point = { x: hub.cx - hub.r, y: hub.cy };
  const hR: Point = { x: hub.cx + hub.r, y: hub.cy };

  const emptyRect = leftEmpty ? leftEmpty.getBoundingClientRect() : null;
  const emptyInCurve =
    emptyRect && emptyRect.width > 0 && emptyRect.height > 0
      ? buildLinkCurve(
          emptyRect.right - rect.left,
          emptyRect.top + emptyRect.height / 2 - rect.top,
          hL.x,
          hL.y,
        )
      : null;

  const clientInCurves = new Map<string, Point[]>();
  clientCards.forEach((el, id) => {
    const r = el.getBoundingClientRect();
    if (r.width > 0 && r.height > 0) {
      clientInCurves.set(
        id,
        buildLinkCurve(r.right - rect.left, r.top + r.height / 2 - rect.top, hL.x, hL.y),
      );
    }
  });

  const serverOutCurves = new Map<string, Point[]>();
  serverCards.forEach((el, rawName) => {
    const r = el.getBoundingClientRect();
    if (r.width > 0 && r.height > 0) {
      serverOutCurves.set(
        rawName,
        buildLinkCurve(hR.x, hR.y, r.left - rect.left, r.top + r.height / 2 - rect.top),
      );
    }
  });

  const dpr = window.devicePixelRatio || 1;
  const targetW = Math.round(rect.width * dpr);
  const targetH = Math.round(rect.height * dpr);
  if (canvas.width !== targetW || canvas.height !== targetH) {
    canvas.width = targetW;
    canvas.height = targetH;
  }

  return {
    width: rect.width,
    height: rect.height,
    dpr,
    hub,
    ringRadii: computeConcentricRingRadii(
      hub.r,
      Math.min(hub.cy, rect.height - hub.cy),
      Math.min(hub.cx, rect.width - hub.cx),
      16,
    ),
    emptyInCurve,
    clientInCurves,
    serverOutCurves,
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
  hub: HubGeometry;
  ringRadii: number[];
  emptyInCurve: Point[] | null;
  emptyOutCurve: Point[] | null;
  clientInCurves: Map<string, Point[]>;
  serverOutCurves: Map<string, Point[]>;
  groupOutCurves: Map<string, Point[]>;
  appliedLeftShift: number;
}

/** Measure global topology geometry strictly read-then-write, sync anchor styles, and cache curves */
export function measureRouteTopologyLayout(params: {
  vp: HTMLElement | null;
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
}): RouteTopologyLayoutCache | null {
  const {
    vp,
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
  } = params;
  if ((typeof document !== 'undefined' && document.hidden) || !vp || !canvas || !hubCircle) {
    return null;
  }

  // Batch read phase: finish all geometric reads before writes to avoid layout thrashing
  const rect = vp.getBoundingClientRect();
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
            portTopWrites.push({ el: portEl, topPx: `${(centerY - wrapRect.top).toFixed(2)}px` });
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

  const dpr = window.devicePixelRatio || 1;
  const targetW = Math.round(rect.width * dpr);
  const targetH = Math.round(rect.height * dpr);
  if (canvas.width !== targetW || canvas.height !== targetH) {
    canvas.width = targetW;
    canvas.height = targetH;
  }

  return {
    width: rect.width,
    height: rect.height,
    dpr,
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
