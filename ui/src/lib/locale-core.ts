import type { ResolvedLanguage, UiLanguage } from '@/lib/generated';

export type { ResolvedLanguage, UiLanguage };

export const SUPPORTED_LANGUAGES = [
  'en',
  'zh-CN',
  'zh-TW',
  'ja',
  'ko',
  'de',
  'fr',
  'es',
] as const satisfies readonly ResolvedLanguage[];

export const LANGUAGE_STORAGE_KEY = 'zevan:language';

const SUPPORTED_LANGUAGE_SET: ReadonlySet<string> = new Set(SUPPORTED_LANGUAGES);
const SUPPORTED_PRIMARY_SUBTAGS: ReadonlySet<string> = new Set([
  'en',
  'zh',
  'ja',
  'ko',
  'de',
  'fr',
  'es',
]);
const TRADITIONAL_CHINESE_SUBTAGS: ReadonlySet<string> = new Set(['hant', 'tw', 'hk', 'mo']);

export interface StoredLanguageSnapshot {
  preference: UiLanguage;
  resolved: ResolvedLanguage;
}

export interface LanguageOptionMeta {
  value: UiLanguage;
  nativeLabel?: string;
  englishName: string;
}

export const LANGUAGE_NATIVE_NAMES: Record<ResolvedLanguage, string> = {
  en: 'English',
  'zh-CN': '简体中文',
  'zh-TW': '繁體中文',
  ja: '日本語',
  ko: '한국어',
  de: 'Deutsch',
  fr: 'Français',
  es: 'Español',
};

export const SYSTEM_LANGUAGE_LABELS: Record<ResolvedLanguage, string> = {
  en: 'Follow System',
  'zh-CN': '跟随系统',
  'zh-TW': '跟隨系統',
  ja: 'システムに従う',
  ko: '시스템 설정 따름',
  de: 'Systemstandard',
  fr: 'Suivre le système',
  es: 'Seguir al sistema',
};

export const LANGUAGE_META_SEARCH_ALIASES: readonly string[] = [
  'language',
  'locale',
  'lang',
  '语言',
  '語言',
  '言語',
  '언어',
  'sprache',
  'langue',
  'idioma',
];

export const LANGUAGE_NATIVE_SEARCH_ALIASES: Record<UiLanguage, readonly string[]> = {
  system: ['跟随系统', '跟隨系統', '系统', '系統', 'システム', '시스템'],
  en: ['英文', '英语', '英語', '영어'],
  'zh-CN': ['中文', '简体', '汉语', '中国語', '중국어'],
  'zh-TW': ['中文', '繁體', '繁体', '正體', '中国語', '중국어'],
  ja: ['日本語', '日语', '日語', 'にほんご', '일본어'],
  ko: ['한국어', '韩语', '韓語', '韓国語'],
  de: ['德语', '德語', 'ドイツ語', '독일어'],
  fr: ['法语', '法語', 'フランス語', '프랑스어'],
  es: ['西班牙语', '西班牙語', 'スペイン語', '스페인어'],
};

export const LANGUAGE_OPTIONS: readonly LanguageOptionMeta[] = [
  { value: 'system', englishName: 'Follow System' },
  { value: 'en', nativeLabel: LANGUAGE_NATIVE_NAMES.en, englishName: 'English' },
  {
    value: 'zh-CN',
    nativeLabel: LANGUAGE_NATIVE_NAMES['zh-CN'],
    englishName: 'Simplified Chinese',
  },
  {
    value: 'zh-TW',
    nativeLabel: LANGUAGE_NATIVE_NAMES['zh-TW'],
    englishName: 'Traditional Chinese',
  },
  { value: 'ja', nativeLabel: LANGUAGE_NATIVE_NAMES.ja, englishName: 'Japanese' },
  { value: 'ko', nativeLabel: LANGUAGE_NATIVE_NAMES.ko, englishName: 'Korean' },
  { value: 'de', nativeLabel: LANGUAGE_NATIVE_NAMES.de, englishName: 'German' },
  { value: 'fr', nativeLabel: LANGUAGE_NATIVE_NAMES.fr, englishName: 'French' },
  { value: 'es', nativeLabel: LANGUAGE_NATIVE_NAMES.es, englishName: 'Spanish' },
];

export function isResolvedLanguage(value: unknown): value is ResolvedLanguage {
  return typeof value === 'string' && SUPPORTED_LANGUAGE_SET.has(value);
}

export function isUiLanguage(value: unknown): value is UiLanguage {
  return value === 'system' || isResolvedLanguage(value);
}

function parseLocaleSubtags(raw?: string | null): string[] {
  const trimmed = (raw ?? '').trim();
  if (!trimmed) return [];
  const base = (trimmed.split(/[.@]/)[0] ?? '').trim();
  if (!base) return [];
  const normalized = base.replace(/_/g, '-').toLowerCase();
  if (normalized === 'c' || normalized === 'posix') return [];
  return normalized.split('-').filter(Boolean);
}

/**
 * Normalizes an arbitrary POSIX or BCP-47 locale tag into a supported ResolvedLanguage.
 * Mirrors `crates/zevan-core/src/i18n.rs::normalize_locale`.
 */
export function normalizeLocale(raw?: string | null): ResolvedLanguage {
  const subtags = parseLocaleSubtags(raw);
  const primary = subtags[0];
  if (!primary) return 'en';

  switch (primary) {
    case 'zh':
      return subtags.slice(1).some((tag) => TRADITIONAL_CHINESE_SUBTAGS.has(tag))
        ? 'zh-TW'
        : 'zh-CN';
    case 'ja':
      return 'ja';
    case 'ko':
      return 'ko';
    case 'de':
      return 'de';
    case 'fr':
      return 'fr';
    case 'es':
      return 'es';
    case 'en':
      return 'en';
    default:
      return 'en';
  }
}

/** Detects the preferred supported locale from browser navigator languages. */
export function detectBrowserLocale(
  nav?: { languages?: readonly string[]; language?: string } | null,
): ResolvedLanguage {
  const source = nav === undefined ? (typeof navigator !== 'undefined' ? navigator : null) : nav;
  if (!source) return 'en';

  const candidates: string[] = [];
  if (Array.isArray(source.languages)) {
    for (const item of source.languages) {
      if (typeof item === 'string' && item.trim()) {
        candidates.push(item);
      }
    }
  }
  if (typeof source.language === 'string' && source.language.trim()) {
    candidates.push(source.language);
  }

  for (const raw of candidates) {
    const subtags = parseLocaleSubtags(raw);
    const primary = subtags[0];
    if (primary && SUPPORTED_PRIMARY_SUBTAGS.has(primary)) {
      return normalizeLocale(raw);
    }
  }
  return 'en';
}

/** Resolves a UiLanguage preference into a concrete ResolvedLanguage. */
export function resolveUiLanguage(
  preference: UiLanguage,
  detect: () => ResolvedLanguage = detectBrowserLocale,
): ResolvedLanguage {
  return preference === 'system' ? detect() : preference;
}

/** Returns the display label for a language option given the active UI locale. */
export function getLanguageOptionLabel(value: UiLanguage, activeLocale: ResolvedLanguage): string {
  return value === 'system' ? SYSTEM_LANGUAGE_LABELS[activeLocale] : LANGUAGE_NATIVE_NAMES[value];
}

/** Reads the cached language preference and resolved locale from localStorage. */
export function readStoredLanguage(
  storage?: Pick<Storage, 'getItem'> | null,
  nav?: { languages?: readonly string[]; language?: string } | null,
): StoredLanguageSnapshot | null {
  try {
    const store =
      storage === undefined ? (typeof localStorage !== 'undefined' ? localStorage : null) : storage;
    if (!store) return null;
    const raw = store.getItem(LANGUAGE_STORAGE_KEY);
    if (!raw) return null;
    const trimmed = raw.trim();
    if (!trimmed) return null;
    if (trimmed === 'system') {
      return { preference: 'system', resolved: detectBrowserLocale(nav) };
    }
    if (isResolvedLanguage(trimmed)) {
      return { preference: trimmed, resolved: trimmed };
    }
    const parsed: unknown = JSON.parse(trimmed);
    if (!parsed || typeof parsed !== 'object') return null;
    const rec = parsed as Record<string, unknown>;
    if (rec.preference === 'system') {
      const resolved = isResolvedLanguage(rec.resolved) ? rec.resolved : detectBrowserLocale(nav);
      return { preference: 'system', resolved };
    }
    if (isResolvedLanguage(rec.preference)) {
      return { preference: rec.preference, resolved: rec.preference };
    }
    return null;
  } catch {
    return null;
  }
}

/** Mirrors the language preference and resolved locale into localStorage for first-paint sync. */
export function writeStoredLanguage(
  preference: UiLanguage,
  resolved: ResolvedLanguage,
  storage?: Pick<Storage, 'setItem'> | null,
): void {
  try {
    const store =
      storage === undefined ? (typeof localStorage !== 'undefined' ? localStorage : null) : storage;
    if (!store) return;
    store.setItem(LANGUAGE_STORAGE_KEY, JSON.stringify({ preference, resolved }));
  } catch {
    // Ignore storage quota or private-mode access errors.
  }
}

/** Resolves the initial pre-hydration language preference and effective locale. */
export function resolveBootLocale(
  storage?: Pick<Storage, 'getItem'> | null,
  nav?: { languages?: readonly string[]; language?: string } | null,
): StoredLanguageSnapshot {
  const stored = readStoredLanguage(storage, nav);
  if (stored) {
    return stored.preference === 'system'
      ? stored
      : { preference: stored.preference, resolved: stored.preference };
  }
  return { preference: 'system', resolved: detectBrowserLocale(nav) };
}

const pluralRulesCache = new Map<string, Intl.PluralRules>();

function getPluralRules(locale: string): Intl.PluralRules {
  let cached = pluralRulesCache.get(locale);
  if (!cached) {
    cached = new Intl.PluralRules(locale);
    pluralRulesCache.set(locale, cached);
  }
  return cached;
}

export type PluralForms = Partial<Record<Intl.LDMLPluralRule, string>> & {
  other: string;
};

/** Selects a localized plural template using native Intl.PluralRules. */
export function selectPluralTemplate(
  count: number,
  forms: PluralForms,
  locale: string = 'en',
): string {
  const safeCount = Number.isFinite(count) ? count : 0;
  try {
    const category = getPluralRules(locale).select(safeCount);
    // Guard against French-like locales where 0 maps to "one" when a template hardcodes literal "1".
    if (
      safeCount === 0 &&
      forms.zero === undefined &&
      category === 'one' &&
      forms.one !== undefined &&
      !forms.one.includes('{count}') &&
      /(?:^|\D)1(?:\D|$)/.test(forms.one)
    ) {
      return forms.other;
    }
    return forms[category] ?? forms.other;
  } catch {
    return safeCount === 1 && forms.one !== undefined ? forms.one : forms.other;
  }
}

/** Formats a numeric value using Intl.NumberFormat when a BCP-47 locale is provided. */
export function formatLocalizedNumber(value: number, locale?: string): string {
  return locale ? new Intl.NumberFormat(locale).format(value) : String(value);
}

/** Replaces `{name}` placeholders in a translation template with localized values. */
export function interpolateTemplate(
  template: string,
  params?: Record<string, string | number>,
  locale?: string,
): string {
  if (!params) return template;
  return template.replace(/\{(\w+)\}/g, (match, name: string) => {
    const value = params[name];
    if (value === undefined) return match;
    return typeof value === 'number' ? formatLocalizedNumber(value, locale) : value;
  });
}
