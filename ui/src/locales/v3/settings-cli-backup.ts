import { useCallback } from 'react';
import { useI18n } from '@/lib/i18n';
import { interpolateTemplate, normalizeLocale, type ResolvedLanguage } from '@/lib/locale-core';
import { enSettingsV3 } from '@/locales/en/settings-v3';
import { getCachedLocaleBundle } from '@/locales/loader';

export type SettingsV3Key = keyof typeof enSettingsV3;

function resolveV3Dict(locale?: string): {
  dict: Record<SettingsV3Key, string>;
  resolved: ResolvedLanguage;
} {
  const resolved = normalizeLocale(locale ?? 'en');
  return {
    dict: getCachedLocaleBundle(resolved)?.settingsV3 ?? enSettingsV3,
    resolved,
  };
}

/** Resolve a localized Settings v0.3.0 string outside React components */
export function translateSettingsV3(
  locale: string | undefined,
  key: SettingsV3Key,
  params?: Record<string, string | number>,
): string {
  const { dict, resolved } = resolveV3Dict(locale);
  const template = dict[key] ?? enSettingsV3[key];
  return interpolateTemplate(template, params, resolved);
}

/** React hook returning a translator for Settings v0.3.0 CLI & Remote Backup copy */
export function useSettingsV3Text(overrideLocale?: string) {
  const { locale } = useI18n();
  const activeLocale = overrideLocale ?? locale;
  return useCallback(
    (key: SettingsV3Key, params?: Record<string, string | number>) =>
      translateSettingsV3(activeLocale, key, params),
    [activeLocale],
  );
}
