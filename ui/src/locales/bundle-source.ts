import type { ResolvedLanguage } from '@/lib/locale-core';
import type { LocaleBundle } from '@/locales/types';

export async function loadBundledLocale(locale: ResolvedLanguage): Promise<LocaleBundle> {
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
}
