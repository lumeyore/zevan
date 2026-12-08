import type { ResolvedLanguage } from '@/lib/locale-core';

const LATIN_SANS_STACK =
  '"Segoe UI", -apple-system, BlinkMacSystemFont, "Helvetica Neue", sans-serif';

export const LOCALE_DEFAULT_FONT_STACKS: Record<ResolvedLanguage, string> = {
  en: LATIN_SANS_STACK,
  de: LATIN_SANS_STACK,
  fr: LATIN_SANS_STACK,
  es: LATIN_SANS_STACK,
  'zh-CN': '"Microsoft YaHei UI", "PingFang SC", "Noto Sans CJK SC", sans-serif',
  'zh-TW': '"Microsoft JhengHei UI", "PingFang TC", "Noto Sans CJK TC", sans-serif',
  ja: '"Yu Gothic UI", "Hiragino Sans", "Noto Sans CJK JP", sans-serif',
  ko: '"Malgun Gothic", "Apple SD Gothic Neo", "Noto Sans CJK KR", sans-serif',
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
