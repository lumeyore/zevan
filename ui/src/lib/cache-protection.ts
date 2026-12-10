import { useSyncExternalStore } from 'react';
import type { ResolvedLanguage } from '@/lib/locale-core';
import { translateForLocale } from '@/lib/locale-store';

export const CACHE_PROTECTION_TOAST_HINT_KEY = 'cacheProtection.toastHint' as const;
export const CACHE_PROTECTION_FOOTER_HINT_KEY = 'cacheProtection.footerHint' as const;

/** Returns the localized toast suffix shown when Prefix Cache Protection is enabled. */
export function getCacheProtectionToastHint(locale?: ResolvedLanguage): string {
  return translateForLocale(CACHE_PROTECTION_TOAST_HINT_KEY, undefined, locale);
}

/** Returns the localized editor footer hint shown when Prefix Cache Protection is enabled. */
export function getCacheProtectionFooterHint(locale?: ResolvedLanguage): string {
  return translateForLocale(CACHE_PROTECTION_FOOTER_HINT_KEY, undefined, locale);
}

export const DEFAULT_ON_DEMAND_TOOL_THRESHOLD = 8;

export interface CacheProtectionState {
  // Whether prefix cache protection is saved as enabled
  freezeSessionTools: boolean;
  // Number of online sessions with pending tool sync changes
  frozenPendingSessions: number;
  // Whether on-demand tool discovery is saved as enabled
  onDemandToolDiscovery: boolean;
  // Per-service native tool limit above which tools fold into a service proxy tool
  onDemandToolThreshold: number;
}

const DEFAULT_STATE: CacheProtectionState = {
  freezeSessionTools: false,
  frozenPendingSessions: 0,
  onDemandToolDiscovery: false,
  onDemandToolThreshold: DEFAULT_ON_DEMAND_TOOL_THRESHOLD,
};

let currentState: CacheProtectionState = { ...DEFAULT_STATE };
const listeners = new Set<() => void>();

/** Read current prefix cache protection and pending session count snapshot */
export function getCacheProtectionState(): CacheProtectionState {
  return currentState;
}

/** Check whether prefix cache protection is currently enabled */
export function isFreezeSessionToolsEnabled(): boolean {
  return currentState.freezeSessionTools;
}

/** Partially update shared runtime flag state and notify subscribers */
export function updateCacheProtectionState(
  patch: Partial<CacheProtectionState> & {
    config?: { onDemandToolDiscovery?: boolean; onDemandToolThreshold?: number };
  },
): void {
  const nextFreeze = patch.freezeSessionTools ?? currentState.freezeSessionTools;
  const nextPending = patch.frozenPendingSessions ?? currentState.frozenPendingSessions;
  const nextOnDemand =
    patch.onDemandToolDiscovery ??
    patch.config?.onDemandToolDiscovery ??
    currentState.onDemandToolDiscovery;
  const rawThreshold = patch.onDemandToolThreshold ?? patch.config?.onDemandToolThreshold;
  const nextThreshold =
    typeof rawThreshold === 'number' && Number.isFinite(rawThreshold) && rawThreshold >= 0
      ? Math.floor(rawThreshold)
      : currentState.onDemandToolThreshold;
  if (
    nextFreeze === currentState.freezeSessionTools &&
    nextPending === currentState.frozenPendingSessions &&
    nextOnDemand === currentState.onDemandToolDiscovery &&
    nextThreshold === currentState.onDemandToolThreshold
  ) {
    return;
  }
  currentState = {
    freezeSessionTools: nextFreeze,
    frozenPendingSessions: Math.max(0, nextPending),
    onDemandToolDiscovery: nextOnDemand,
    onDemandToolThreshold: nextThreshold,
  };
  for (const listener of listeners) {
    listener();
  }
}

/** Reset shared state for test isolation and token sign-out cleanup */
export function resetCacheProtectionState(): void {
  updateCacheProtectionState(DEFAULT_STATE);
}

/** Subscribe to prefix cache protection state changes */
export function subscribeCacheProtection(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** React hook for prefix cache protection toggle and pending session count */
export function useCacheProtectionState(): CacheProtectionState {
  return useSyncExternalStore(
    subscribeCacheProtection,
    getCacheProtectionState,
    getCacheProtectionState,
  );
}
