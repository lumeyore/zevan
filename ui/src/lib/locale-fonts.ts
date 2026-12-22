import type { ResolvedLanguage } from '@/lib/locale-core';

const LATIN_SANS_STACK =
  '"Segoe UI Variable Text", "Segoe UI", -apple-system, BlinkMacSystemFont, "Helvetica Neue", sans-serif';

export const LOCALE_DEFAULT_FONT_STACKS: Record<ResolvedLanguage, string> = {
  en: LATIN_SANS_STACK,
  de: LATIN_SANS_STACK,
  fr: LATIN_SANS_STACK,
  es: LATIN_SANS_STACK,
  'zh-CN':
    '"Segoe UI Variable Text", "Segoe UI", "Microsoft YaHei UI", "PingFang SC", "Noto Sans CJK SC", sans-serif',
  'zh-TW':
    '"Segoe UI Variable Text", "Segoe UI", "Microsoft JhengHei UI", "PingFang TC", "Noto Sans CJK TC", sans-serif',
  ja: '"Segoe UI Variable Text", "Segoe UI", "Yu Gothic UI", "Hiragino Sans", "Noto Sans CJK JP", sans-serif',
  ko: '"Segoe UI Variable Text", "Segoe UI", "Malgun Gothic", "Apple SD Gothic Neo", "Noto Sans CJK KR", sans-serif',
};

/** Returns the default system sans-serif CSS font stack for a resolved locale. */
export function getDefaultFontStackForLocale(locale: ResolvedLanguage = 'en'): string {
  return LOCALE_DEFAULT_FONT_STACKS[locale] ?? LATIN_SANS_STACK;
}

/** Builds the effective CSS font stack, prepending a sanitized custom font when set. */
export function buildLocaleFontStack(
  customFont: string,
  locale: ResolvedLanguage,
  sanitize: (raw: string) => string,
): string {
  const baseStack = getDefaultFontStackForLocale(locale);
  const clean = sanitize(customFont);
  if (!clean) return baseStack;
  return `"${clean}", ${baseStack}`;
}
