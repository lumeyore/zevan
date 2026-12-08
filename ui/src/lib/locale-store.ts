import { useSyncExternalStore } from 'react';
import {
  interpolateTemplate,
  type PluralForms,
  type ResolvedLanguage,
  resolveBootLocale,
  selectPluralTemplate,
  type UiLanguage,
} from '@/lib/locale-core';
import { getCachedLocaleBundle, loadLocaleBundle } from '@/locales/loader';
import type { AppMessages, LocaleBundle, MessageKey, MotionLocaleMessages } from '@/locales/types';

export const EMPTY_LOCALE_BUNDLE: LocaleBundle = {
  messages: {} as AppMessages,
  motion: {} as MotionLocaleMessages,
};

/** Returns the cached English fallback bundle if loaded, else the empty fallback bundle. */
export function getFallbackLocaleBundle(): LocaleBundle {
  return getCachedLocaleBundle('en') ?? EMPTY_LOCALE_BUNDLE;
}

export interface ActiveLocaleSnapshot {
  preference: UiLanguage;
  resolved: ResolvedLanguage;
  bundle: LocaleBundle;
  hydrated: boolean;
}

let defaultLocale: ResolvedLanguage = 'en';
let localIntentEpoch = 0;
let pendingLocalLanguageWrites = 0;
let snapshot: ActiveLocaleSnapshot = {
  preference: 'system',
  resolved: 'en',
  bundle: EMPTY_LOCALE_BUNDLE,
  hydrated: false,
};

const listeners = new Set<() => void>();

function notifyListeners(): void {
  for (const listener of listeners) {
    listener();
  }
}

/** Returns the current active locale snapshot. */
export function getActiveLocaleSnapshot(): ActiveLocaleSnapshot {
  return snapshot;
}

/** Returns the currently active resolved BCP-47 locale tag. */
export function getActiveLocale(): ResolvedLanguage {
  return snapshot.resolved;
}

/** Returns the default fallback locale configured for the current environment. */
export function getDefaultLocale(): ResolvedLanguage {
  return defaultLocale;
}

/** Returns the active dictionary bundle. */
export function getActiveLocaleBundle(): LocaleBundle {
  return snapshot.bundle;
}

/** Returns the monotonic epoch incremented on every user-initiated local language switch. */
export function getLocalIntentEpoch(): number {
  return localIntentEpoch;
}

/** Increments and returns the local language intent epoch. */
export function bumpLocalIntentEpoch(): number {
  localIntentEpoch += 1;
  return localIntentEpoch;
}

/** Returns true while a local language switch or persistence request is still in flight. */
export function hasPendingLocalLanguageWrite(): boolean {
  return pendingLocalLanguageWrites > 0;
}

/** Marks an in-flight local language operation and returns an idempotent release callback. */
export function beginLocalLanguageWrite(): () => void {
  pendingLocalLanguageWrites += 1;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    pendingLocalLanguageWrites = Math.max(0, pendingLocalLanguageWrites - 1);
  };
}

/** Resolves a translated string from a specific locale bundle with English fallback. */
export function translateForLocale(
  key: MessageKey,
  params?: Record<string, string | number>,
  locale?: ResolvedLanguage,
): string {
  const effectiveLocale = locale ?? snapshot.resolved;
  const fallbackBundle = getFallbackLocaleBundle();
  const bundle =
    locale && locale !== snapshot.resolved
      ? (getCachedLocaleBundle(locale) ?? fallbackBundle)
      : snapshot.bundle;
  const template = bundle.messages[key] ?? fallbackBundle.messages[key] ?? String(key);
  return interpolateTemplate(template, params, effectiveLocale);
}

/** Resolves a translated string using the currently active UI locale. */
export function translate(key: MessageKey, params?: Record<string, string | number>): string {
  return translateForLocale(key, params, snapshot.resolved);
}

/** Formats a pluralized string using native Intl.PluralRules for the given or active locale. */
export function formatPlural(
  count: number,
  forms: PluralForms,
  params?: Record<string, string | number>,
  locale?: ResolvedLanguage,
): string {
  const effectiveLocale = locale ?? snapshot.resolved;
  const template = selectPluralTemplate(count, forms, effectiveLocale);
  return interpolateTemplate(template, { count, ...params }, effectiveLocale);
}

/** Synchronizes document lang and window title attributes with the active locale. */
export function applyLocaleDocumentAttrs(resolved: ResolvedLanguage, bundle: LocaleBundle): void {
  if (typeof document === 'undefined') return;
  const root = document.documentElement;
  if (root) {
    if (typeof root.setAttribute === 'function') {
      root.setAttribute('lang', resolved);
    }
    try {
      (root as { lang?: string }).lang = resolved;
    } catch {
      // Ignore read-only lang property in lightweight test DOM stubs.
    }
  }
  const nextTitle =
    bundle.messages['app.windowTitle'] ?? getFallbackLocaleBundle().messages['app.windowTitle'];
  if (nextTitle) {
    try {
      document.title = nextTitle;
    } catch {
      // Ignore read-only title property in lightweight test DOM stubs.
    }
  }
}

/** Atomically commits a loaded locale state and notifies all subscribers. */
export function setActiveLocaleState(
  preference: UiLanguage,
  resolved: ResolvedLanguage,
  bundle: LocaleBundle,
  options?: { hydrated?: boolean },
): void {
  const hydrated = options?.hydrated ?? true;
  if (
    snapshot.preference === preference &&
    snapshot.resolved === resolved &&
    snapshot.bundle === bundle &&
    snapshot.hydrated === hydrated
  ) {
    return;
  }
  snapshot = { preference, resolved, bundle, hydrated };
  notifyListeners();
}

/** Preloads the resolved boot locale chunk and hydrates the shared store before initial render. */
export async function hydrateBootLocale(
  storage?: Pick<Storage, 'getItem'> | null,
  nav?: { languages?: readonly string[]; language?: string } | null,
): Promise<ActiveLocaleSnapshot> {
  const boot = resolveBootLocale(storage, nav);
  let resolved: ResolvedLanguage = boot.resolved;
  let loaded: LocaleBundle | undefined;
  try {
    loaded = await loadLocaleBundle(boot.resolved);
  } catch {
    if (boot.resolved !== 'en') {
      try {
        loaded = await loadLocaleBundle('en');
        resolved = 'en';
      } catch {
        loaded = undefined;
      }
    }
  }
  if (loaded) {
    setActiveLocaleState(boot.preference, resolved, loaded, { hydrated: true });
    applyLocaleDocumentAttrs(resolved, loaded);
  }
  return snapshot;
}

/** Subscribes to active locale store changes. */
export function subscribeLocaleStore(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** React hook that subscribes to active locale snapshot updates. */
export function useActiveLocaleSnapshot(): ActiveLocaleSnapshot {
  return useSyncExternalStore(
    subscribeLocaleStore,
    getActiveLocaleSnapshot,
    getActiveLocaleSnapshot,
  );
}

/** Sets the baseline default locale used by Vitest setups and resets store state. */
export function setDefaultLocaleForTests(locale: ResolvedLanguage, bundle?: LocaleBundle): void {
  defaultLocale = locale;
  const resolvedBundle = bundle ?? getCachedLocaleBundle(locale) ?? getFallbackLocaleBundle();
  snapshot = {
    preference: locale,
    resolved: locale,
    bundle: resolvedBundle,
    hydrated: false,
  };
  notifyListeners();
}

/** Resets active locale state back to the configured default locale for test isolation. */
export function resetLocaleStoreForTests(locale: ResolvedLanguage = defaultLocale): void {
  localIntentEpoch = 0;
  pendingLocalLanguageWrites = 0;
  const resolvedBundle = getCachedLocaleBundle(locale) ?? getFallbackLocaleBundle();
  snapshot = {
    preference: locale,
    resolved: locale,
    bundle: resolvedBundle,
    hydrated: false,
  };
  notifyListeners();
}
