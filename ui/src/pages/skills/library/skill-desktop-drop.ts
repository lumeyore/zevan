import { isTauriDesktop } from '@/lib/skills-api';
import type { DroppedLocalClassification } from './skill-add-helpers';

const ARCHIVE_EXT_RE = /\.(zip|skill)$/i;

const TAURI_DRAG_ENTER_EVENT = 'tauri://drag-enter';
const TAURI_DRAG_OVER_EVENT = 'tauri://drag-over';
const TAURI_DRAG_DROP_EVENT = 'tauri://drag-drop';
const TAURI_DRAG_LEAVE_EVENT = 'tauri://drag-leave';

export type DesktopDragDropEvent =
  | { type: 'enter'; paths: string[] }
  | { type: 'over' }
  | { type: 'drop'; paths: string[] }
  | { type: 'leave' };

interface TauriDragDropPayload {
  type?: string;
  paths?: unknown;
}

interface TauriDragEventBridge {
  onDragDropEvent?: (
    handler: (event: { payload?: TauriDragDropPayload }) => void,
  ) => Promise<() => void | Promise<void>>;
}

interface TauriGlobalDragApi {
  webview?: {
    getCurrentWebview?: () => TauriDragEventBridge;
  };
  webviewWindow?: {
    getCurrentWebviewWindow?: () => TauriDragEventBridge;
  };
  event?: {
    listen?: <T = unknown>(
      event: string,
      handler: (event: { payload?: T }) => void,
    ) => Promise<() => void | Promise<void>>;
  };
}

function getGlobalTauriDragApi(): TauriGlobalDragApi | null {
  if (typeof window === 'undefined' || !isTauriDesktop()) return null;
  const raw = (window as Window & { __TAURI__?: TauriGlobalDragApi }).__TAURI__;
  return raw ?? null;
}

function normalizeDroppedPaths(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item === 'string') {
      const trimmed = item.trim();
      if (trimmed) out.push(trimmed);
    }
  }
  return out;
}

function invokeUnlistenSafely(unlisten: (() => void | Promise<void>) | null | undefined): void {
  if (!unlisten) return;
  try {
    void Promise.resolve(unlisten()).catch(() => {});
  } catch {
    // Ignore cleanup errors during webview teardown
  }
}

/** Classify native OS paths from Tauri drag-drop into archive or local directory inspection */
export function classifyDroppedDesktopPaths(paths: readonly string[]): DroppedLocalClassification {
  const firstPath = paths.find((item) => item.trim().length > 0)?.trim() ?? '';
  if (!firstPath) {
    return { kind: 'unsupported' };
  }
  if (ARCHIVE_EXT_RE.test(firstPath)) {
    return { kind: 'archive-path', path: firstPath };
  }
  return { kind: 'directory-path', path: firstPath };
}

/** Subscribe to Tauri 2 webview drag-drop events with race-safe unmount cleanup */
export function subscribeDesktopSkillDrop(onEvent: (event: DesktopDragDropEvent) => void): {
  active: boolean;
  unsubscribe: () => void;
} {
  const tauriApi = getGlobalTauriDragApi();
  if (!tauriApi) {
    return { active: false, unsubscribe: () => {} };
  }

  let disposed = false;
  const unlisteners: Array<() => void | Promise<void>> = [];

  const registerPromise = (promise: Promise<() => void | Promise<void>>) => {
    void promise
      .then((unlisten) => {
        if (disposed) {
          invokeUnlistenSafely(unlisten);
        } else {
          unlisteners.push(unlisten);
        }
      })
      .catch(() => {});
  };

  const cleanup = () => {
    if (disposed) return;
    disposed = true;
    while (unlisteners.length > 0) {
      invokeUnlistenSafely(unlisteners.pop());
    }
  };

  let bridge: TauriDragEventBridge | null = null;
  try {
    bridge =
      tauriApi.webview?.getCurrentWebview?.() ??
      tauriApi.webviewWindow?.getCurrentWebviewWindow?.() ??
      null;
  } catch {
    bridge = null;
  }

  if (bridge?.onDragDropEvent) {
    registerPromise(
      bridge.onDragDropEvent((ev) => {
        if (disposed) return;
        const payload = ev?.payload;
        if (!payload?.type) return;
        if (payload.type === 'enter') {
          onEvent({ type: 'enter', paths: normalizeDroppedPaths(payload.paths) });
        } else if (payload.type === 'over') {
          onEvent({ type: 'over' });
        } else if (payload.type === 'drop') {
          onEvent({ type: 'drop', paths: normalizeDroppedPaths(payload.paths) });
        } else if (payload.type === 'leave') {
          onEvent({ type: 'leave' });
        }
      }),
    );
    return { active: true, unsubscribe: cleanup };
  }

  const listen = tauriApi.event?.listen;
  if (listen) {
    registerPromise(
      listen<{ paths?: unknown }>(TAURI_DRAG_ENTER_EVENT, (ev) => {
        if (!disposed) {
          onEvent({ type: 'enter', paths: normalizeDroppedPaths(ev?.payload?.paths) });
        }
      }),
    );
    registerPromise(
      listen(TAURI_DRAG_OVER_EVENT, () => {
        if (!disposed) {
          onEvent({ type: 'over' });
        }
      }),
    );
    registerPromise(
      listen<{ paths?: unknown }>(TAURI_DRAG_DROP_EVENT, (ev) => {
        if (!disposed) {
          onEvent({ type: 'drop', paths: normalizeDroppedPaths(ev?.payload?.paths) });
        }
      }),
    );
    registerPromise(
      listen(TAURI_DRAG_LEAVE_EVENT, () => {
        if (!disposed) {
          onEvent({ type: 'leave' });
        }
      }),
    );
    return { active: true, unsubscribe: cleanup };
  }

  return { active: false, unsubscribe: () => {} };
}
