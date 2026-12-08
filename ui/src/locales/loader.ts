import type { ResolvedLanguage } from '@/lib/locale-core';
import type { LocaleBundle } from '@/locales/types';

export type LocaleChunkLoader = (locale: ResolvedLanguage) => Promise<LocaleBundle>;

const defaultChunkLoader: LocaleChunkLoader = async (locale) => {
  switch (locale) {
    case 'en':
      return (await import('@/locales/en')).default;
    case 'zh-CN':
      return (await import('@/locales/zh-CN')).default;
    case 'zh-TW':
      return (await import('@/locales/zh-TW')).default;
    case 'ja':
      return (await import('@/locales/ja')).default;
    case 'ko':
      return (await import('@/locales/ko')).default;
    case 'de':
      return (await import('@/locales/de')).default;
    case 'fr':
      return (await import('@/locales/fr')).default;
    case 'es':
      return (await import('@/locales/es')).default;
  }
};

const bundleCache = new Map<ResolvedLanguage, LocaleBundle>();
const inFlightLoads = new Map<ResolvedLanguage, Promise<LocaleBundle>>();
let activeChunkLoader: LocaleChunkLoader = defaultChunkLoader;

/** Registers a locale bundle synchronously in the in-memory cache. */
export function registerLocaleBundle(locale: ResolvedLanguage, bundle: LocaleBundle): void {
  bundleCache.set(locale, bundle);
}

/** Returns a cached locale bundle if already loaded. */
export function getCachedLocaleBundle(locale: ResolvedLanguage): LocaleBundle | undefined {
  return bundleCache.get(locale);
}

/** Lazily loads and caches the dictionary chunk for a resolved locale. */
export function loadLocaleBundle(locale: ResolvedLanguage): Promise<LocaleBundle> {
  const cached = bundleCache.get(locale);
  if (cached) {
    return Promise.resolve(cached);
  }
  const existing = inFlightLoads.get(locale);
  if (existing) {
    return existing;
  }

  const task = activeChunkLoader(locale)
    .then((bundle) => {
      bundleCache.set(locale, bundle);
      return bundle;
    })
    .finally(() => {
      if (inFlightLoads.get(locale) === task) {
        inFlightLoads.delete(locale);
      }
    });

  inFlightLoads.set(locale, task);
  return task;
}

/** Overrides the async locale loader in unit tests to simulate slow or out-of-order chunks. */
export function setLocaleLoaderForTests(loader: LocaleChunkLoader | null): void {
  activeChunkLoader = loader ?? defaultChunkLoader;
}

/** Clears cached bundles and restores the default loader for test isolation. */
export function resetLocaleLoaderForTests(preserveLocales: readonly ResolvedLanguage[] = []): void {
  const preserved = new Map<ResolvedLanguage, LocaleBundle>();
  for (const loc of preserveLocales) {
    const existing = bundleCache.get(loc);
    if (existing) preserved.set(loc, existing);
  }
  bundleCache.clear();
  for (const [loc, bundle] of preserved) {
    bundleCache.set(loc, bundle);
  }
  inFlightLoads.clear();
  activeChunkLoader = defaultChunkLoader;
}
