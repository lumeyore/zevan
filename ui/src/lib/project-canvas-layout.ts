import {
  buildLinkCurve,
  computeConcentricRingRadii,
  type HubGeometry,
  type Point,
} from '@/lib/route-ripples';
import { type CanvasDevicePixelSize, resolveCanvasBackingStore } from '@/lib/topology-layout';

export interface ProjectLayoutCache {
  width: number;
  height: number;
  dpr: number;
  scaleX: number;
  scaleY: number;
  hub: HubGeometry;
  ringRadii: number[];
  emptyInCurve: Point[] | null;
  clientInCurves: Map<string, Point[]>;
  serverOutCurves: Map<string, Point[]>;
}

/** Batch-read project canvas geometry using the canvas box as origin and pre-sample edge curves */
export function measureProjectCanvasLayout(params: {
  vp?: HTMLElement | null;
  canvas: HTMLCanvasElement | null;
  hubCircle: HTMLElement | null;
  leftEmpty: HTMLElement | null;
  clientCards: ReadonlyMap<string, HTMLElement>;
  serverCards: ReadonlyMap<string, HTMLElement>;
  devicePixelSize?: CanvasDevicePixelSize | null;
}): ProjectLayoutCache | null {
  const { canvas, hubCircle, leftEmpty, clientCards, serverCards, devicePixelSize } = params;
  if ((typeof document !== 'undefined' && document.hidden) || !canvas || !hubCircle) {
    return null;
  }
  const rect = canvas.getBoundingClientRect();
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
    clientInCurves,
    serverOutCurves,
  };
}
