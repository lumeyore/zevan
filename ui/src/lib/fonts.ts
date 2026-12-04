import {
  isTauriDesktop,
  listDesktopSystemFonts,
  resetDesktopSystemFontsCacheForTests,
  type SystemFontOption,
} from '@/lib/tauri';
import { buildFontStack, sanitizeCustomFontName } from '@/lib/theme';

export const DEFAULT_FONT_LABEL = '微软雅黑';

export type FontListSource = 'desktop' | 'browser-local' | 'browser-fallback';

export interface LoadedSystemFonts {
  // 已去重排序的系统字体列表
  fonts: SystemFontOption[];
  // 字体列表采集来源
  source: FontListSource;
}

interface LocalFontData {
  // 浏览器本地字体族名
  family: string;
}

declare global {
  interface Window {
    // Chromium 本地字体访问接口
    queryLocalFonts?: () => Promise<LocalFontData[]>;
  }
}

// 浏览器模式常见字体候选清单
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

// 常见中文字体展示名映射
const KNOWN_FONT_META: Record<string, { label: string; isCjk: boolean }> = Object.fromEntries(
  BROWSER_FALLBACK_CANDIDATES.map((item) => [
    item.family.toLowerCase(),
    { label: item.label, isCjk: item.isCjk },
  ]),
);

// 浏览器模式符号字体黑名单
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

// 常用中文字体置顶顺序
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
  // 列表总条目数
  totalCount: number;
  // 固定单行高度像素值
  itemHeight: number;
  // 容器当前滚动纵坐标
  scrollTop: number;
  // 可视区域高度像素值
  viewportHeight: number;
  // 上下缓冲条目数
  overscan: number;
  // 列表顶部内边距像素值
  paddingTop?: number;
}

export interface VirtualWindowResult {
  // 渲染起始索引
  startIndex: number;
  // 渲染结束索引，空列表为 -1
  endIndex: number;
  // 列表内容总高度像素值
  totalHeight: number;
  // 首渲染项纵向偏移像素值
  offsetY: number;
}

export interface ScrollToIndexParams {
  // 目标条目索引
  index: number;
  // 列表总条目数
  totalCount: number;
  // 固定单行高度像素值
  itemHeight: number;
  // 当前滚动纵坐标
  currentScrollTop: number;
  // 可视区域高度像素值
  viewportHeight: number;
  // 定位对齐策略
  align: 'nearest' | 'center';
  // 列表顶部内边距像素值
  paddingTop?: number;
  // 列表底部内边距像素值
  paddingBottom?: number;
}

/** 计算固定行高虚拟列表的可见渲染区间 */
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

/** 计算将目标索引滚入可视区所需的纵坐标 */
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

/** 归一化、去重并排序浏览器采集的字体条目 */
export function normalizeBrowserFontData(
  entries: ReadonlyArray<{ family: string }>,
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
      label: meta?.label ?? family,
      isCjk: meta?.isCjk ?? CJK_CHAR_RE.test(family),
    });
  }

  return sortSystemFonts(Array.from(seen.values()));
}

/** 按常用中文字体、其他东亚字体与字母序排序 */
export function sortSystemFonts(fonts: ReadonlyArray<SystemFontOption>): SystemFontOption[] {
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

    const labelCmp = a.label.toLowerCase().localeCompare(b.label.toLowerCase(), 'zh-CN');
    if (labelCmp !== 0) return labelCmp;
    return aLower.localeCompare(bLower);
  });
}

/** 按中文展示名与英文族名过滤系统字体列表 */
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

/** 判断搜索词是否匹配固定默认微软雅黑条目 */
export function matchesDefaultFontQuery(query: string): boolean {
  const keyword = query.trim().toLowerCase();
  if (!keyword) return true;
  return (
    DEFAULT_FONT_LABEL.includes(keyword) ||
    '默认'.includes(keyword) ||
    'microsoft yahei ui'.includes(keyword) ||
    'microsoft yahei'.includes(keyword)
  );
}

/** 在系统字体列表中精确查找对应项 */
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

/** 生成用于预览单条字体的 CSS 字体栈 */
export function resolveFontPreviewStack(family: string): string {
  return buildFontStack(family);
}

/** 检测单个候选字体在当前浏览器中是否真实可渲染 */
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

/** 构造用于浏览器本地字体检测的画布基线宽度 */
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

/** 在不主动弹窗的前提下查询已授权的浏览器本地字体 */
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

/** 同步读取已缓存的系统字体列表 */
export function getCachedSystemFonts(): LoadedSystemFonts | null {
  return cachedLoadedFonts;
}

/** 清空系统字体模块缓存供单元测试使用 */
export function resetSystemFontsCacheForTests(): void {
  cachedLoadedFonts = null;
  inFlightLoadedFonts = null;
  resetDesktopSystemFontsCacheForTests();
}

/** 在后台静默预热系统字体列表缓存 */
export function preloadAvailableSystemFonts(): void {
  if (cachedLoadedFonts || inFlightLoadedFonts) return;
  void loadAvailableSystemFonts().catch(() => {});
}

/** 采集当前运行环境可用的系统字体列表 */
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

    const probe = createCanvasProbeContext();
    const detected = BROWSER_FALLBACK_CANDIDATES.filter((candidate) =>
      isBrowserFontRenderable(candidate, probe?.ctx ?? null, probe?.baselineWidths ?? null),
    );
    const result: LoadedSystemFonts = {
      fonts: sortSystemFonts(detected),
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
