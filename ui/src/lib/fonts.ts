import type { ResolvedLanguage } from '@/lib/locale-core';
import { getActiveLocale, translateForLocale } from '@/lib/locale-store';
import {
  isTauriDesktop,
  listDesktopSystemFonts,
  resetDesktopSystemFontsCacheForTests,
  type SystemFontOption,
} from '@/lib/tauri';
import { buildFontStack, sanitizeCustomFontName } from '@/lib/theme';

/** Returns the localized label for the system-default font option. */
export function getDefaultFontLabel(locale: ResolvedLanguage = getActiveLocale()): string {
  return translateForLocale('settings.font.systemDefault', undefined, locale);
}

export type FontListSource = 'desktop' | 'browser-local' | 'browser-fallback';

export interface LoadedSystemFonts {
  // Deduplicated and sorted system font list
  fonts: SystemFontOption[];
  // Source of font list discovery
  source: FontListSource;
}

interface LocalFontData {
  // Browser local font family name
  family: string;
}

declare global {
  interface Window {
    // Chromium Local Font Access API
    queryLocalFonts?: () => Promise<LocalFontData[]>;
  }
}

// Common font candidates for browser fallback mode
const BROWSER_FALLBACK_CANDIDATES: SystemFontOption[] = [
  { family: 'Microsoft YaHei UI', label: '微软雅黑 UI', isCjk: true },
  { family: 'Microsoft YaHei', label: '微软雅黑', isCjk: true },
  { family: 'PingFang SC', label: '苹方-简', isCjk: true },
  { family: 'DengXian', label: '等线', isCjk: true },
  { family: 'SimHei', label: '黑体', isCjk: true },
  { family: 'SimSun', label: '宋体', isCjk: true },
  { family: 'NSimSun', label: '新宋体', isCjk: true },
  { family: 'KaiTi', label: '楷体', isCjk: true },
  { family: 'FangSong', label: '仿宋', isCjk: true },
  { family: 'STSong', label: '华文宋体', isCjk: true },
  { family: 'STKaiti', label: '华文楷体', isCjk: true },
  { family: 'STHeiti', label: '华文黑体', isCjk: true },
  { family: 'STFangsong', label: '华文仿宋', isCjk: true },
  { family: 'Hiragino Sans GB', label: '冬青黑体简体中文', isCjk: true },
  { family: 'HarmonyOS Sans SC', label: '鸿蒙黑体', isCjk: true },
  { family: 'MiSans', label: 'MiSans', isCjk: true },
  { family: 'Noto Sans CJK SC', label: '思源黑体', isCjk: true },
  { family: 'Source Han Sans SC', label: '思源黑体 SC', isCjk: true },
  { family: 'Source Han Sans CN', label: '思源黑体 CN', isCjk: true },
  { family: 'LXGW WenKai', label: '霞鹜文楷', isCjk: true },
  { family: 'WenQuanYi Micro Hei', label: '文泉驿微米黑', isCjk: true },
  { family: 'Segoe UI', label: 'Segoe UI', isCjk: false },
  { family: 'Arial', label: 'Arial', isCjk: false },
  { family: 'Calibri', label: 'Calibri', isCjk: false },
  { family: 'Cambria', label: 'Cambria', isCjk: false },
  { family: 'Cascadia Code', label: 'Cascadia Code', isCjk: false },
  { family: 'Cascadia Mono', label: 'Cascadia Mono', isCjk: false },
  { family: 'Consolas', label: 'Consolas', isCjk: false },
  { family: 'Courier New', label: 'Courier New', isCjk: false },
  { family: 'DejaVu Sans', label: 'DejaVu Sans', isCjk: false },
  { family: 'Fira Code', label: 'Fira Code', isCjk: false },
  { family: 'Georgia', label: 'Georgia', isCjk: false },
  { family: 'Helvetica Neue', label: 'Helvetica Neue', isCjk: false },
  { family: 'Inter', label: 'Inter', isCjk: false },
  { family: 'JetBrains Mono', label: 'JetBrains Mono', isCjk: false },
  { family: 'JetBrainsMono NF', label: 'JetBrainsMono NF', isCjk: false },
  { family: 'Roboto', label: 'Roboto', isCjk: false },
  { family: 'SF Pro Text', label: 'SF Pro Text', isCjk: false },
  { family: 'Tahoma', label: 'Tahoma', isCjk: false },
  { family: 'Times New Roman', label: 'Times New Roman', isCjk: false },
  { family: 'Trebuchet MS', label: 'Trebuchet MS', isCjk: false },
  { family: 'Ubuntu', label: 'Ubuntu', isCjk: false },
  { family: 'Verdana', label: 'Verdana', isCjk: false },
];

// Display name map for common Chinese fonts
const KNOWN_FONT_META: Record<string, { label: string; isCjk: boolean }> = Object.fromEntries(
  BROWSER_FALLBACK_CANDIDATES.map((item) => [
    item.family.toLowerCase(),
    { label: item.label, isCjk: item.isCjk },
  ]),
);

// Symbol font blocklist for browser mode
const EXCLUDED_BROWSER_FAMILIES = new Set([
  'bookshelf symbol 7',
  'dingbats',
  'hololens mdl2 assets',
  'marlett',
  'ms outlook',
  'ms reference specialty',
  'mt extra',
  'opensymbol',
  'segoe fluent icons',
  'segoe mdl2 assets',
  'standard symbols ps',
  'symbol',
  'webdings',
  'wingdings',
  'wingdings 2',
  'wingdings 3',
  'zapf dingbats',
]);

// Priority order for pinned Chinese fonts
const PREFERRED_CJK_ORDER = [
  'microsoft yahei ui',
  'microsoft yahei',
  'pingfang sc',
  'dengxian',
  'simhei',
  'simsun',
  'nsimsun',
  'kaiti',
  'fangsong',
  'stsong',
  'stkaiti',
  'stheiti',
  'stfangsong',
  'harmonyos sans sc',
  'misans',
  'noto sans cjk sc',
  'source han sans sc',
  'source han sans cn',
  'lxgw wenkai',
];

const CJK_CHAR_RE = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af\uf900-\ufaff]/;

let cachedLoadedFonts: LoadedSystemFonts | null = null;
let inFlightLoadedFonts: Promise<LoadedSystemFonts> | null = null;

export interface VirtualWindowParams {
  // Total item count
  totalCount: number;
  // Fixed row height in pixels
  itemHeight: number;
  // Current vertical scroll offset of container
  scrollTop: number;
  // Viewport height in pixels
  viewportHeight: number;
  // Overscan item count above and below viewport
  overscan: number;
  // List top padding in pixels
  paddingTop?: number;
}

export interface VirtualWindowResult {
  // First rendered item index
  startIndex: number;
  // Last rendered item index (-1 when list is empty)
  endIndex: number;
  // Total list content height in pixels
  totalHeight: number;
  // Vertical offset in pixels of first rendered item
  offsetY: number;
}

export interface ScrollToIndexParams {
  // Target item index
  index: number;
  // Total item count
  totalCount: number;
  // Fixed row height in pixels
  itemHeight: number;
  // Current vertical scroll offset
  currentScrollTop: number;
  // Viewport height in pixels
  viewportHeight: number;
  // Scroll alignment strategy
  align: 'nearest' | 'center';
  // List top padding in pixels
  paddingTop?: number;
  // List bottom padding in pixels
  paddingBottom?: number;
}

/** Compute visible render range for a fixed-row-height virtual list */
export function computeVirtualWindow({
  totalCount,
  itemHeight,
  scrollTop,
  viewportHeight,
  overscan,
  paddingTop = 0,
}: VirtualWindowParams): VirtualWindowResult {
  if (totalCount <= 0 || itemHeight <= 0) {
    return {
      startIndex: 0,
      endIndex: -1,
      totalHeight: 0,
      offsetY: 0,
    };
  }

  const totalHeight = totalCount * itemHeight;
  const effectiveScrollTop = Math.max(0, scrollTop - paddingTop);
  const safeViewport = Math.max(itemHeight, viewportHeight);
  const visibleStart = Math.floor(effectiveScrollTop / itemHeight);
  const visibleEnd = Math.ceil((effectiveScrollTop + safeViewport) / itemHeight) - 1;
  const startIndex = Math.max(0, visibleStart - overscan);
  const endIndex = Math.min(totalCount - 1, visibleEnd + overscan);

  return {
    startIndex,
    endIndex,
    totalHeight,
    offsetY: startIndex * itemHeight,
  };
}

/** Compute vertical scroll offset needed to bring target index into view */
export function computeScrollTopForIndex({
  index,
  totalCount,
  itemHeight,
  currentScrollTop,
  viewportHeight,
  align,
  paddingTop = 0,
  paddingBottom = 0,
}: ScrollToIndexParams): number {
  if (totalCount <= 0 || itemHeight <= 0) {
    return 0;
  }

  const clampedIndex = Math.max(0, Math.min(totalCount - 1, index));
  const safeViewport = Math.max(itemHeight, viewportHeight);
  const contentHeight = paddingTop + totalCount * itemHeight + paddingBottom;
  const maxScrollTop = Math.max(0, contentHeight - safeViewport);
  const itemTop = paddingTop + clampedIndex * itemHeight;
  const itemBottom = itemTop + itemHeight;

  if (align === 'center') {
    if (itemBottom <= safeViewport - paddingBottom) {
      return 0;
    }
    const centered = itemTop - (safeViewport - itemHeight) / 2;
    return Math.max(0, Math.min(maxScrollTop, Math.round(centered)));
  }

  const visibleTop = currentScrollTop + paddingTop;
  const visibleBottom = currentScrollTop + safeViewport - paddingBottom;
  if (itemTop < visibleTop) {
    return Math.max(0, itemTop - paddingTop);
  }
  if (itemBottom > visibleBottom) {
    return Math.min(maxScrollTop, itemBottom - safeViewport + paddingBottom);
  }
  return Math.max(0, Math.min(maxScrollTop, currentScrollTop));
}

/** Returns whether a locale should display localized Chinese labels for fallback CJK fonts. */
function usesChineseFontLabels(locale: ResolvedLanguage): boolean {
  return locale === 'zh-CN' || locale === 'zh-TW';
}

/** Resolves the browser-mode display label for a font family according to the active locale. */
function resolveBrowserFontLabel(
  family: string,
  metaLabel: string | undefined,
  locale: ResolvedLanguage,
): string {
  if (metaLabel && usesChineseFontLabels(locale)) {
    return metaLabel;
  }
  return family;
}

/** Localizes browser-discovered font labels for the active UI locale while keeping desktop names intact. */
export function localizeBrowserFontOptions(
  fonts: ReadonlyArray<SystemFontOption>,
  source: FontListSource,
  locale: ResolvedLanguage = getActiveLocale(),
): SystemFontOption[] {
  if (source === 'desktop') {
    return fonts as SystemFontOption[];
  }
  return fonts.map((opt) => {
    const meta = KNOWN_FONT_META[opt.family.toLowerCase()];
    const label = resolveBrowserFontLabel(opt.family, meta?.label, locale);
    return label === opt.label ? opt : { ...opt, label };
  });
}

/** Normalize, deduplicate, and sort browser-collected font entries */
export function normalizeBrowserFontData(
  entries: ReadonlyArray<{ family: string }>,
  locale: ResolvedLanguage = getActiveLocale(),
): SystemFontOption[] {
  const seen = new Map<string, SystemFontOption>();

  for (const item of entries) {
    const family = sanitizeCustomFontName(item.family || '');
    if (!family || family.startsWith('@') || family.startsWith('.')) {
      continue;
    }
    const key = family.toLowerCase();
    if (EXCLUDED_BROWSER_FAMILIES.has(key) || seen.has(key)) {
      continue;
    }
    const meta = KNOWN_FONT_META[key];
    seen.set(key, {
      family,
      label: resolveBrowserFontLabel(family, meta?.label, locale),
      isCjk: meta?.isCjk ?? CJK_CHAR_RE.test(family),
    });
  }

  return sortSystemFonts(Array.from(seen.values()), locale);
}

/** Sorts fonts by preferred CJK order, CJK grouping, and active-locale alphabetical order. */
export function sortSystemFonts(
  fonts: ReadonlyArray<SystemFontOption>,
  locale: ResolvedLanguage = getActiveLocale(),
): SystemFontOption[] {
  return [...fonts].sort((a, b) => {
    const aLower = a.family.toLowerCase();
    const bLower = b.family.toLowerCase();
    const aPref = PREFERRED_CJK_ORDER.indexOf(aLower);
    const bPref = PREFERRED_CJK_ORDER.indexOf(bLower);
    const aHasPref = aPref !== -1;
    const bHasPref = bPref !== -1;

    if (aHasPref !== bHasPref) return aHasPref ? -1 : 1;
    if (aHasPref && bHasPref && aPref !== bPref) return aPref - bPref;
    if (a.isCjk !== b.isCjk) return a.isCjk ? -1 : 1;

    const labelCmp = a.label.toLowerCase().localeCompare(b.label.toLowerCase(), locale);
    if (labelCmp !== 0) return labelCmp;
    return aLower.localeCompare(bLower, locale);
  });
}

/** Filter system font list by localized display name and family name */
export function filterSystemFonts(
  fonts: ReadonlyArray<SystemFontOption>,
  query: string,
): SystemFontOption[] {
  const keyword = query.trim().toLowerCase();
  if (!keyword) return [...fonts];
  return fonts.filter(
    (opt) =>
      opt.label.toLowerCase().includes(keyword) || opt.family.toLowerCase().includes(keyword),
  );
}

/** Returns whether a search query matches the system-default font entry. */
export function matchesDefaultFontQuery(
  query: string,
  locale: ResolvedLanguage = getActiveLocale(),
): boolean {
  const keyword = query.trim().toLowerCase();
  if (!keyword) return true;
  const label = getDefaultFontLabel(locale).toLowerCase();
  const extra = translateForLocale(
    'settings.font.defaultKeywords',
    undefined,
    locale,
  ).toLowerCase();
  return (
    label.includes(keyword) ||
    extra.includes(keyword) ||
    'system default'.includes(keyword) ||
    'default'.includes(keyword)
  );
}

/** Selectable row union rendered by the searchable font picker. */
export type SelectableFontItem =
  | { kind: 'default' }
  | { kind: 'font'; option: SystemFontOption }
  | { kind: 'custom'; family: string };

/** Find the index of the currently selected font in the candidate list. */
export function findSelectedFontItemIndex(
  items: ReadonlyArray<SelectableFontItem>,
  cleanValue: string,
): number {
  if (!cleanValue) {
    return items.findIndex((item) => item.kind === 'default');
  }
  const targetLower = cleanValue.toLowerCase();
  const byFamily = items.findIndex(
    (item) => item.kind === 'font' && item.option.family.toLowerCase() === targetLower,
  );
  if (byFamily !== -1) return byFamily;
  return items.findIndex(
    (item) => item.kind === 'font' && item.option.label.toLowerCase() === targetLower,
  );
}

/** Find an exact font entry in the system font list */
export function findMatchingSystemFont(
  fonts: ReadonlyArray<SystemFontOption>,
  target: string,
): SystemFontOption | null {
  const clean = sanitizeCustomFontName(target).toLowerCase();
  if (!clean) return null;
  return (
    fonts.find((opt) => opt.family.toLowerCase() === clean) ??
    fonts.find((opt) => opt.label.toLowerCase() === clean) ??
    null
  );
}

/** Builds a CSS font stack for previewing a single font entry. */
export function resolveFontPreviewStack(
  family: string,
  locale: ResolvedLanguage = getActiveLocale(),
): string {
  return buildFontStack(family, locale);
}

/** Probe whether a single candidate font renders distinctly in the current browser */
function isBrowserFontRenderable(
  candidate: SystemFontOption,
  ctx: CanvasRenderingContext2D | null,
  baselineWidths: {
    latin: Record<string, number>;
    cjk: Record<string, number>;
  } | null,
): boolean {
  const clean = sanitizeCustomFontName(candidate.family);
  if (!clean) return false;

  const fontSet = typeof document !== 'undefined' ? document.fonts : undefined;
  if (fontSet && typeof fontSet.check === 'function') {
    try {
      const probeText = candidate.isCjk ? '微软雅黑Aa' : 'BESbswy';
      if (!fontSet.check(`16px "${clean}"`, probeText)) {
        return false;
      }
    } catch {
      return false;
    }
  }

  if (!ctx || !baselineWidths) {
    return true;
  }

  const probe = candidate.isCjk ? '微软雅黑永和宋体测试Aa123' : 'mmmmmmmmmmlliWWWM0123';
  const baselines = candidate.isCjk ? baselineWidths.cjk : baselineWidths.latin;
  const generics = ['monospace', 'sans-serif', 'serif'] as const;

  for (const generic of generics) {
    ctx.font = `36px "${clean}", ${generic}`;
    const width = ctx.measureText(probe).width;
    if (Math.abs(width - baselines[generic]) > 0.1) {
      return true;
    }
  }
  return false;
}

/** Build canvas baseline widths for browser local font probing */
function createCanvasProbeContext(): {
  ctx: CanvasRenderingContext2D;
  baselineWidths: { latin: Record<string, number>; cjk: Record<string, number> };
} | null {
  if (typeof document === 'undefined') return null;
  try {
    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;
    const latinProbe = 'mmmmmmmmmmlliWWWM0123';
    const cjkProbe = '微软雅黑永和宋体测试Aa123';
    const latin: Record<string, number> = {};
    const cjk: Record<string, number> = {};
    for (const generic of ['monospace', 'sans-serif', 'serif'] as const) {
      ctx.font = `36px ${generic}`;
      latin[generic] = ctx.measureText(latinProbe).width;
      cjk[generic] = ctx.measureText(cjkProbe).width;
    }
    return { ctx, baselineWidths: { latin, cjk } };
  } catch {
    return null;
  }
}

/** Query already-granted browser local fonts without triggering a permission prompt */
async function tryQueryGrantedLocalFonts(): Promise<SystemFontOption[] | null> {
  if (typeof window === 'undefined' || typeof window.queryLocalFonts !== 'function') {
    return null;
  }
  try {
    const permissions = navigator.permissions;
    if (!permissions || typeof permissions.query !== 'function') {
      return null;
    }
    const status = await permissions.query({ name: 'local-fonts' as PermissionName });
    if (status.state !== 'granted') {
      return null;
    }
    const list = await window.queryLocalFonts();
    const normalized = normalizeBrowserFontData(list);
    return normalized.length > 0 ? normalized : null;
  } catch {
    return null;
  }
}

/** Synchronously read the cached system font list */
export function getCachedSystemFonts(): LoadedSystemFonts | null {
  return cachedLoadedFonts;
}

/** Clear cached system fonts for unit tests */
export function resetSystemFontsCacheForTests(): void {
  cachedLoadedFonts = null;
  inFlightLoadedFonts = null;
  resetDesktopSystemFontsCacheForTests();
}

/** Collect available system fonts for the current runtime environment */
export async function loadAvailableSystemFonts(): Promise<LoadedSystemFonts> {
  if (cachedLoadedFonts) {
    return cachedLoadedFonts;
  }
  if (inFlightLoadedFonts) {
    return inFlightLoadedFonts;
  }

  const task = (async (): Promise<LoadedSystemFonts> => {
    const desktopEnv = isTauriDesktop();
    if (desktopEnv) {
      const desktopFonts = await listDesktopSystemFonts();
      if (desktopFonts) {
        const result: LoadedSystemFonts = { fonts: desktopFonts, source: 'desktop' };
        cachedLoadedFonts = result;
        return result;
      }
    }

    const localFonts = await tryQueryGrantedLocalFonts();
    if (localFonts) {
      const result: LoadedSystemFonts = { fonts: localFonts, source: 'browser-local' };
      if (!desktopEnv) {
        cachedLoadedFonts = result;
      }
      return result;
    }

    const activeLocale = getActiveLocale();
    const probe = createCanvasProbeContext();
    const detected = BROWSER_FALLBACK_CANDIDATES.filter((candidate) =>
      isBrowserFontRenderable(candidate, probe?.ctx ?? null, probe?.baselineWidths ?? null),
    ).map((candidate) => ({
      ...candidate,
      label: resolveBrowserFontLabel(candidate.family, candidate.label, activeLocale),
    }));
    const result: LoadedSystemFonts = {
      fonts: sortSystemFonts(detected, activeLocale),
      source: 'browser-fallback',
    };
    if (!desktopEnv) {
      cachedLoadedFonts = result;
    }
    return result;
  })().finally(() => {
    inFlightLoadedFonts = null;
  });

  inFlightLoadedFonts = task;
  return task;
}
