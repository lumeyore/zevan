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

export interface CacheProtectionState {
  // Whether prefix cache protection is saved as enabled
  freezeSessionTools: boolean;
  // Number of online sessions with pending tool sync changes
  frozenPendingSessions: number;
}

const DEFAULT_STATE: CacheProtectionState = {
  freezeSessionTools: false,
  frozenPendingSessions: 0,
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

/** Partially update shared prefix cache protection state and notify subscribers */
export function updateCacheProtectionState(patch: Partial<CacheProtectionState>): void {
  const nextFreeze = patch.freezeSessionTools ?? currentState.freezeSessionTools;
  const nextPending = patch.frozenPendingSessions ?? currentState.frozenPendingSessions;
  if (
    nextFreeze === currentState.freezeSessionTools &&
    nextPending === currentState.frozenPendingSessions
  ) {
    return;
  }
  currentState = {
    freezeSessionTools: nextFreeze,
    frozenPendingSessions: Math.max(0, nextPending),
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
