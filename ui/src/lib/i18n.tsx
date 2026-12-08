'use client';

import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  formatLocalizedNumber,
  interpolateTemplate,
  isResolvedLanguage,
  isUiLanguage,
  normalizeLocale,
  type PluralForms,
  type ResolvedLanguage,
  readStoredLanguage,
  resolveBootLocale,
  resolveUiLanguage,
  selectPluralTemplate,
  type UiLanguage,
  writeStoredLanguage,
} from '@/lib/locale-core';
import {
  applyLocaleDocumentAttrs,
  beginLocalLanguageWrite,
  bumpLocalIntentEpoch,
  getActiveLocaleSnapshot,
  getDefaultLocale,
  getFallbackLocaleBundle,
  hasPendingLocalLanguageWrite,
  setActiveLocaleState,
  useActiveLocaleSnapshot,
} from '@/lib/locale-store';
import { getCachedLocaleBundle, loadLocaleBundle } from '@/locales/loader';
import type { LocaleBundle, MessageKey } from '@/locales/types';

export type Messages = Record<string, string>;
export type LocaleMessages = Record<string, Partial<Messages>>;

export type TranslateFn = (key: MessageKey, params?: Record<string, string | number>) => string;
export type PluralFn = (
  count: number,
  forms: PluralForms,
  params?: Record<string, string | number>,
) => string;

export interface LocaleContextValue {
  /** Active BCP-47 locale tag (compatible with motion primitives). */
  locale: ResolvedLanguage;
  /** User-configured preference (`system` or one of 8 concrete locales). */
  preference: UiLanguage;
  /** Alias for active concrete locale. */
  resolvedLanguage: ResolvedLanguage;
  /** Target locale currently loading its async chunk, or null when idle. */
  loadingLocale: ResolvedLanguage | null;
  /** Motion primitive namespace dictionaries. */
  messages: LocaleMessages;
  /** Full active locale bundle. */
  bundle: LocaleBundle;
  /** Type-safe dictionary lookup with `{name}` interpolation. */
  t: TranslateFn;
  /** Native Intl.PluralRules plural selector with `{count}` and named interpolation. */
  plural: PluralFn;
  /** Atomically switches interface language and optionally persists to backend. */
  setLanguage: (
    next: UiLanguage,
    options?: { persist?: boolean; resolvedOverride?: ResolvedLanguage },
  ) => Promise<ResolvedLanguage>;
  /** Synchronizes authoritative server preference and resolved locale without re-persisting. */
  syncFromServer: (preference: UiLanguage, resolvedLanguage: ResolvedLanguage) => Promise<void>;
}

const LocaleContext = createContext<LocaleContextValue | null>(null);

/** Formats numbers using Intl.NumberFormat when a locale is provided. */
export function formatNumber(value: number, locale?: string): string {
  return formatLocalizedNumber(value, locale);
}

export interface LocaleProviderProps {
  /** Optional explicit BCP-47 tag (legacy motion provider prop or test override). */
  locale?: string;
  /** Optional legacy namespace messages override. */
  messages?: LocaleMessages;
  /** Initial language preference override (useful for unit tests). */
  initialPreference?: UiLanguage;
  /** Initial resolved locale override (useful for unit tests). */
  initialLocale?: ResolvedLanguage;
  /** Whether user-initiated switches persist via PUT /api/v1/settings (default true). */
  persist?: boolean;
  /** Custom persistence handler override for tests. */
  onPersistLanguage?: (next: UiLanguage) => Promise<ResolvedLanguage | null>;
  /** Optional callback fired when persistence fails. */
  onPersistError?: (err: unknown) => void;
  children: ReactNode;
}

function mergeMotionMessages(bundle: LocaleBundle, override?: LocaleMessages): LocaleMessages {
  if (!override) {
    return bundle.motion as unknown as LocaleMessages;
  }
  const merged: LocaleMessages = { ...(bundle.motion as unknown as LocaleMessages) };
  for (const [ns, dict] of Object.entries(override)) {
    merged[ns] = { ...merged[ns], ...dict };
  }
  return merged;
}

function resolveInitialProviderState(props: {
  locale?: string;
  initialPreference?: UiLanguage;
  initialLocale?: ResolvedLanguage;
}): { preference: UiLanguage; resolved: ResolvedLanguage; bundle: LocaleBundle } {
  const fallbackBundle = getFallbackLocaleBundle();
  if (props.initialLocale) {
    const pref = props.initialPreference ?? props.initialLocale;
    return {
      preference: pref,
      resolved: props.initialLocale,
      bundle: getCachedLocaleBundle(props.initialLocale) ?? fallbackBundle,
    };
  }
  if (props.locale) {
    const resolved = normalizeLocale(props.locale);
    return {
      preference: props.initialPreference ?? resolved,
      resolved,
      bundle: getCachedLocaleBundle(resolved) ?? fallbackBundle,
    };
  }

  const stored = readStoredLanguage();
  if (stored) {
    const resolved = stored.preference === 'system' ? stored.resolved : stored.preference;
    return {
      preference: stored.preference,
      resolved,
      bundle: getCachedLocaleBundle(resolved) ?? fallbackBundle,
    };
  }

  // Respect deterministic test default when localStorage has no explicit choice.
  const storeSnap = getActiveLocaleSnapshot();
  const defaultLoc = getDefaultLocale();
  if (defaultLoc !== 'en') {
    const resolved = storeSnap.resolved;
    return {
      preference: storeSnap.preference,
      resolved,
      bundle: getCachedLocaleBundle(resolved) ?? storeSnap.bundle,
    };
  }

  const boot = resolveBootLocale();
  return {
    preference: boot.preference,
    resolved: boot.resolved,
    bundle: getCachedLocaleBundle(boot.resolved) ?? fallbackBundle,
  };
}

type AtomicSwitchResult =
  | { status: 'committed'; resolved: ResolvedLanguage; seq: number }
  | { status: 'stale'; resolved: ResolvedLanguage; seq: number }
  | { status: 'failed'; resolved: ResolvedLanguage; seq: number; error: unknown };

export function LocaleProvider({
  locale: localeProp,
  messages: messagesOverride,
  initialPreference,
  initialLocale,
  persist = true,
  onPersistLanguage,
  onPersistError,
  children,
}: LocaleProviderProps) {
  const [initial] = useState(() =>
    resolveInitialProviderState({ locale: localeProp, initialPreference, initialLocale }),
  );

  const [preference, setPreference] = useState<UiLanguage>(initial.preference);
  const [resolvedLanguage, setResolvedLanguage] = useState<ResolvedLanguage>(initial.resolved);
  const [bundle, setBundle] = useState<LocaleBundle>(initial.bundle);
  const [loadingLocale, setLoadingLocale] = useState<ResolvedLanguage | null>(null);

  const reqSeqRef = useRef(0);
  const mountedRef = useRef(true);
  const resolvedRef = useRef(resolvedLanguage);
  resolvedRef.current = resolvedLanguage;
  const preferenceRef = useRef(preference);
  preferenceRef.current = preference;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // Commit state to shared store and sync document attributes whenever active locale settles.
  useEffect(() => {
    setActiveLocaleState(preference, resolvedLanguage, bundle, { hydrated: true });
    applyLocaleDocumentAttrs(resolvedLanguage, bundle);
  }, [preference, resolvedLanguage, bundle]);

  // If the initial resolved locale chunk was not preloaded yet, fetch it atomically.
  useEffect(() => {
    if (getCachedLocaleBundle(initial.resolved)) return;
    const seq = ++reqSeqRef.current;
    setLoadingLocale(initial.resolved);
    void loadLocaleBundle(initial.resolved)
      .then((loaded) => {
        if (!mountedRef.current || seq !== reqSeqRef.current) return;
        setBundle(loaded);
        setLoadingLocale(null);
      })
      .catch(() => {
        if (!mountedRef.current || seq !== reqSeqRef.current) return;
        setLoadingLocale(null);
      });
  }, [initial.resolved]);

  const commitAtomicSwitch = useCallback(
    async (
      nextPreference: UiLanguage,
      targetResolved: ResolvedLanguage,
      options?: { writeStorage?: boolean },
    ): Promise<AtomicSwitchResult> => {
      const seq = ++reqSeqRef.current;
      const cached = getCachedLocaleBundle(targetResolved);
      if (cached) {
        if (!mountedRef.current || seq !== reqSeqRef.current) {
          return { status: 'stale', resolved: resolvedRef.current, seq };
        }
        preferenceRef.current = nextPreference;
        resolvedRef.current = targetResolved;
        setPreference(nextPreference);
        setResolvedLanguage(targetResolved);
        setBundle(cached);
        setLoadingLocale(null);
        setActiveLocaleState(nextPreference, targetResolved, cached, { hydrated: true });
        applyLocaleDocumentAttrs(targetResolved, cached);
        if (options?.writeStorage !== false) {
          writeStoredLanguage(nextPreference, targetResolved);
        }
        return { status: 'committed', resolved: targetResolved, seq };
      }

      setLoadingLocale(targetResolved);
      try {
        const loaded = await loadLocaleBundle(targetResolved);
        if (!mountedRef.current || seq !== reqSeqRef.current) {
          return { status: 'stale', resolved: resolvedRef.current, seq };
        }
        preferenceRef.current = nextPreference;
        resolvedRef.current = targetResolved;
        setPreference(nextPreference);
        setResolvedLanguage(targetResolved);
        setBundle(loaded);
        setLoadingLocale(null);
        setActiveLocaleState(nextPreference, targetResolved, loaded, { hydrated: true });
        applyLocaleDocumentAttrs(targetResolved, loaded);
        if (options?.writeStorage !== false) {
          writeStoredLanguage(nextPreference, targetResolved);
        }
        return { status: 'committed', resolved: targetResolved, seq };
      } catch (error) {
        if (mountedRef.current && seq === reqSeqRef.current) {
          setLoadingLocale(null);
          return { status: 'failed', resolved: resolvedRef.current, seq, error };
        }
        return { status: 'stale', resolved: resolvedRef.current, seq };
      }
    },
    [],
  );

  // Sync controlled `locale` prop changes when used in standalone tests or wrappers.
  useEffect(() => {
    if (!localeProp) return;
    const target = normalizeLocale(localeProp);
    if (target === resolvedRef.current) return;
    void commitAtomicSwitch(target, target, { writeStorage: false });
  }, [localeProp, commitAtomicSwitch]);

  const setLanguage = useCallback(
    async (
      next: UiLanguage,
      options?: { persist?: boolean; resolvedOverride?: ResolvedLanguage },
    ): Promise<ResolvedLanguage> => {
      bumpLocalIntentEpoch();
      const releasePending = beginLocalLanguageWrite();
      try {
        const nextPref: UiLanguage = isUiLanguage(next) ? next : 'system';
        const targetResolved = options?.resolvedOverride ?? resolveUiLanguage(nextPref);
        const switchResult = await commitAtomicSwitch(nextPref, targetResolved, {
          writeStorage: true,
        });

        if (switchResult.status === 'stale') {
          return switchResult.resolved;
        }
        if (switchResult.status === 'failed') {
          onPersistError?.(switchResult.error);
          return switchResult.resolved;
        }

        const applied = switchResult.resolved;
        const activeSeq = switchResult.seq;
        const shouldPersist = options?.persist ?? persist;
        if (!shouldPersist || !mountedRef.current || reqSeqRef.current !== activeSeq) {
          return applied;
        }

        const persister =
          onPersistLanguage ??
          (async (lang: UiLanguage) => {
            const { persistLanguagePreference } = await import('@/lib/locale-sync');
            return persistLanguagePreference(lang);
          });
        try {
          const serverResolved = await persister(nextPref);
          if (
            mountedRef.current &&
            serverResolved &&
            isResolvedLanguage(serverResolved) &&
            reqSeqRef.current === activeSeq
          ) {
            if (serverResolved !== applied) {
              const synced = await commitAtomicSwitch(nextPref, serverResolved, {
                writeStorage: true,
              });
              return synced.resolved;
            }
            writeStoredLanguage(nextPref, serverResolved);
            return serverResolved;
          }
        } catch (err) {
          if (mountedRef.current && reqSeqRef.current === activeSeq) {
            onPersistError?.(err);
          }
        }
        return applied;
      } finally {
        releasePending();
      }
    },
    [commitAtomicSwitch, persist, onPersistLanguage, onPersistError],
  );

  const syncFromServer = useCallback(
    async (serverPref: UiLanguage, serverResolved: ResolvedLanguage): Promise<void> => {
      if (!isUiLanguage(serverPref) || !isResolvedLanguage(serverResolved)) return;
      if (hasPendingLocalLanguageWrite()) return;
      if (
        preferenceRef.current === serverPref &&
        resolvedRef.current === serverResolved &&
        getCachedLocaleBundle(serverResolved)
      ) {
        writeStoredLanguage(serverPref, serverResolved);
        return;
      }
      await commitAtomicSwitch(serverPref, serverResolved, { writeStorage: true });
    },
    [commitAtomicSwitch],
  );

  const t = useCallback<TranslateFn>(
    (key, params) => {
      const template =
        bundle.messages[key] ?? getFallbackLocaleBundle().messages[key] ?? String(key);
      return interpolateTemplate(template, params, resolvedLanguage);
    },
    [bundle, resolvedLanguage],
  );

  const plural = useCallback<PluralFn>(
    (count, forms, params) => {
      const template = selectPluralTemplate(count, forms, resolvedLanguage);
      return interpolateTemplate(template, { count, ...params }, resolvedLanguage);
    },
    [resolvedLanguage],
  );

  const mergedMotion = useMemo(
    () => mergeMotionMessages(bundle, messagesOverride),
    [bundle, messagesOverride],
  );

  const value = useMemo<LocaleContextValue>(
    () => ({
      locale: resolvedLanguage,
      preference,
      resolvedLanguage,
      loadingLocale,
      messages: mergedMotion,
      bundle,
      t,
      plural,
      setLanguage,
      syncFromServer,
    }),
    [
      resolvedLanguage,
      preference,
      loadingLocale,
      mergedMotion,
      bundle,
      t,
      plural,
      setLanguage,
      syncFromServer,
    ],
  );

  return <LocaleContext.Provider value={value}>{children}</LocaleContext.Provider>;
}

/** Fallback context hook for components rendered outside LocaleProvider (e.g., isolated tests). */
function useFallbackLocaleContext(): LocaleContextValue {
  const snap = useActiveLocaleSnapshot();

  const t = useCallback<TranslateFn>(
    (key, params) => {
      const template =
        snap.bundle.messages[key] ?? getFallbackLocaleBundle().messages[key] ?? String(key);
      return interpolateTemplate(template, params, snap.resolved);
    },
    [snap.bundle, snap.resolved],
  );

  const plural = useCallback<PluralFn>(
    (count, forms, params) => {
      const template = selectPluralTemplate(count, forms, snap.resolved);
      return interpolateTemplate(template, { count, ...params }, snap.resolved);
    },
    [snap.resolved],
  );

  const setLanguage = useCallback<LocaleContextValue['setLanguage']>(async (next, options) => {
    bumpLocalIntentEpoch();
    const releasePending = beginLocalLanguageWrite();
    try {
      const nextPref = isUiLanguage(next) ? next : 'system';
      const target = options?.resolvedOverride ?? resolveUiLanguage(nextPref);
      const loaded = await loadLocaleBundle(target);
      setActiveLocaleState(nextPref, target, loaded, { hydrated: true });
      applyLocaleDocumentAttrs(target, loaded);
      writeStoredLanguage(nextPref, target);
      if (options?.persist !== false) {
        try {
          const { persistLanguagePreference } = await import('@/lib/locale-sync');
          const serverResolved = await persistLanguagePreference(nextPref);
          if (serverResolved && serverResolved !== target) {
            const serverLoaded = await loadLocaleBundle(serverResolved);
            setActiveLocaleState(nextPref, serverResolved, serverLoaded, { hydrated: true });
            applyLocaleDocumentAttrs(serverResolved, serverLoaded);
            writeStoredLanguage(nextPref, serverResolved);
            return serverResolved;
          }
        } catch {
          // Ignore backend errors when invoked outside a full app shell.
        }
      }
      return target;
    } finally {
      releasePending();
    }
  }, []);

  const syncFromServer = useCallback<LocaleContextValue['syncFromServer']>(
    async (serverPref, serverResolved) => {
      if (!isUiLanguage(serverPref) || !isResolvedLanguage(serverResolved)) return;
      if (hasPendingLocalLanguageWrite()) return;
      const loaded = await loadLocaleBundle(serverResolved);
      setActiveLocaleState(serverPref, serverResolved, loaded, { hydrated: true });
      applyLocaleDocumentAttrs(serverResolved, loaded);
      writeStoredLanguage(serverPref, serverResolved);
    },
    [],
  );

  return useMemo(
    () => ({
      locale: snap.resolved,
      preference: snap.preference,
      resolvedLanguage: snap.resolved,
      loadingLocale: null,
      messages: snap.bundle.motion as unknown as LocaleMessages,
      bundle: snap.bundle,
      t,
      plural,
      setLanguage,
      syncFromServer,
    }),
    [snap, t, plural, setLanguage, syncFromServer],
  );
}

/** Returns full i18n state and helpers (`locale`, `preference`, `t`, `plural`, `setLanguage`). */
export function useI18n(): LocaleContextValue {
  const ctx = useContext(LocaleContext);
  const fallback = useFallbackLocaleContext();
  return ctx ?? fallback;
}

/** Backward-compatible locale hook exposing active BCP-47 locale and i18n controls. */
export function useLocale(): LocaleContextValue {
  return useI18n();
}

/**
 * Resolves a motion primitive's strings: explicit `labels` prop, then active
 * LocaleProvider messages for `namespace`, then the component's English `defaults`.
 */
export function useMessages<T extends Messages>(
  namespace: string,
  defaults: T,
  labels?: Partial<T>,
) {
  const { locale, messages } = useI18n();
  const provided = messages[namespace];
  const labelsKey = labels ? JSON.stringify(labels) : '';
  const stableLabels = useMemo(
    () => (labelsKey ? (JSON.parse(labelsKey) as Partial<T>) : undefined),
    [labelsKey],
  );

  return useCallback(
    (key: keyof T & string, values?: Record<string, string | number>) => {
      const template = stableLabels?.[key] ?? provided?.[key] ?? defaults[key];
      if (!values) return template;
      return interpolateTemplate(template, values, locale);
    },
    [defaults, stableLabels, locale, provided],
  );
}
