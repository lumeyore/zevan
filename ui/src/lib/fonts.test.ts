import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  computeScrollTopForIndex,
  computeVirtualWindow,
  filterSystemFonts,
  findMatchingSystemFont,
  getCachedSystemFonts,
  loadAvailableSystemFonts,
  localizeBrowserFontOptions,
  matchesDefaultFontQuery,
  normalizeBrowserFontData,
  resetSystemFontsCacheForTests,
} from './fonts';
import type { SystemFontOption } from './tauri';
import {
  buildFontStack,
  DEFAULT_FONT_STACK,
  getDefaultFontStack,
  sanitizeCustomFontName,
} from './theme';

const SAMPLE_FONTS: SystemFontOption[] = [
  { family: 'Microsoft YaHei', label: '微软雅黑', isCjk: true },
  { family: 'SimSun', label: '宋体', isCjk: true },
  { family: 'KaiTi', label: '楷体', isCjk: true },
  { family: 'JetBrainsMono NF', label: 'JetBrainsMono NF', isCjk: false },
  { family: 'Segoe UI', label: 'Segoe UI', isCjk: false },
];

describe('fonts and font stack', () => {
  it('uses locale-aware default stacks and prepends sanitized custom font', () => {
    expect(DEFAULT_FONT_STACK).toBe(getDefaultFontStack('en'));
    expect(
      getDefaultFontStack('en').startsWith('"Segoe UI Variable Text", "Segoe UI", -apple-system'),
    ).toBe(true);
    expect(
      getDefaultFontStack('zh-CN').startsWith(
        '"Segoe UI Variable Text", "Segoe UI", "Microsoft YaHei UI", "PingFang SC"',
      ),
    ).toBe(true);
    expect(
      getDefaultFontStack('zh-TW').startsWith(
        '"Segoe UI Variable Text", "Segoe UI", "Microsoft JhengHei UI", "PingFang TC"',
      ),
    ).toBe(true);
    expect(
      getDefaultFontStack('ja').startsWith(
        '"Segoe UI Variable Text", "Segoe UI", "Yu Gothic UI", "Hiragino Sans"',
      ),
    ).toBe(true);
    expect(
      getDefaultFontStack('ko').startsWith(
        '"Segoe UI Variable Text", "Segoe UI", "Malgun Gothic", "Apple SD Gothic Neo"',
      ),
    ).toBe(true);
    expect(buildFontStack('')).toBe(DEFAULT_FONT_STACK);
    expect(buildFontStack('   ')).toBe(DEFAULT_FONT_STACK);
    expect(sanitizeCustomFontName(' "KaiTi"; ')).toBe('KaiTi');
    expect(buildFontStack('JetBrainsMono NF', 'en')).toBe(
      `"JetBrainsMono NF", ${getDefaultFontStack('en')}`,
    );
    expect(buildFontStack('JetBrainsMono NF', 'zh-CN')).toBe(
      `"JetBrainsMono NF", ${getDefaultFontStack('zh-CN')}`,
    );
  });

  it('strips backslashes, CSS delimiters, line breaks, and control chars from custom font names', () => {
    expect(sanitizeCustomFontName('Foo\\"; body{color:red}')).toBe('Foo bodycolor:red');
    expect(sanitizeCustomFontName('Inter\\, url(https://evil.test)')).toBe(
      'Inter urlhttps://evil.test',
    );
    expect(sanitizeCustomFontName('  "KaiTi"\r\n\t\u0000\u001f\u007f;{}()\\  ')).toBe('KaiTi');
    expect(sanitizeCustomFontName('  "\\{}(),;\r\n\u0000\u007f"  ')).toBe('');
    expect(buildFontStack('Foo\\"; }')).toBe(`"Foo", ${DEFAULT_FONT_STACK}`);
    expect(buildFontStack('Foo\\"; }', 'zh-CN')).toBe(`"Foo", ${getDefaultFontStack('zh-CN')}`);
    expect(buildFontStack('\\";{}()\r\n')).toBe(DEFAULT_FONT_STACK);
  });

  it('filters system fonts by both Chinese label and English family name', () => {
    expect(filterSystemFonts(SAMPLE_FONTS, '楷')).toEqual([
      { family: 'KaiTi', label: '楷体', isCjk: true },
    ]);
    expect(filterSystemFonts(SAMPLE_FONTS, 'kaiti')).toEqual([
      { family: 'KaiTi', label: '楷体', isCjk: true },
    ]);
    expect(filterSystemFonts(SAMPLE_FONTS, 'jetbrains')).toEqual([
      { family: 'JetBrainsMono NF', label: 'JetBrainsMono NF', isCjk: false },
    ]);
    expect(filterSystemFonts(SAMPLE_FONTS, '')).toHaveLength(SAMPLE_FONTS.length);
  });

  it('matches installed fonts by family or localized label and flags missing fonts', () => {
    expect(findMatchingSystemFont(SAMPLE_FONTS, 'simsun')?.label).toBe('宋体');
    expect(findMatchingSystemFont(SAMPLE_FONTS, '宋体')?.family).toBe('SimSun');
    expect(findMatchingSystemFont(SAMPLE_FONTS, 'HarmonyOS Sans SC')).toBeNull();
    expect(matchesDefaultFontQuery('')).toBe(true);
    expect(matchesDefaultFontQuery('系统', 'zh-CN')).toBe(true);
    expect(matchesDefaultFontQuery('默认', 'zh-CN')).toBe(true);
    expect(matchesDefaultFontQuery('default', 'en')).toBe(true);
    expect(matchesDefaultFontQuery('system', 'en')).toBe(true);
    expect(matchesDefaultFontQuery('Roboto')).toBe(false);
  });

  it('normalizes browser font entries by deduplicating, filtering symbols, and sorting', () => {
    const normalized = normalizeBrowserFontData([
      { family: 'Roboto' },
      { family: 'Arial' },
      { family: '@Microsoft YaHei' },
      { family: '.SF NS' },
      { family: 'Wingdings' },
      { family: 'Webdings' },
      { family: 'Symbol' },
      { family: 'Marlett' },
      { family: 'SimSun' },
      { family: 'simsun' },
      { family: 'Microsoft YaHei' },
      { family: '   ' },
    ]);

    expect(normalized.map((item) => item.family)).toEqual([
      'Microsoft YaHei',
      'SimSun',
      'Arial',
      'Roboto',
    ]);
    expect(normalized[0]).toEqual({
      family: 'Microsoft YaHei',
      label: '微软雅黑',
      isCjk: true,
    });
    expect(normalized[1]).toEqual({
      family: 'SimSun',
      label: '宋体',
      isCjk: true,
    });
    expect(normalized[2].isCjk).toBe(false);

    // Non-Chinese locales display native English family names instead of Simplified Chinese labels.
    const enNormalized = normalizeBrowserFontData(
      [{ family: 'Microsoft YaHei UI' }, { family: 'Noto Sans CJK SC' }, { family: 'Inter' }],
      'en',
    );
    expect(enNormalized.map((item) => item.label)).toEqual([
      'Microsoft YaHei UI',
      'Noto Sans CJK SC',
      'Inter',
    ]);
    expect(localizeBrowserFontOptions(normalized, 'browser-fallback', 'de')[0]?.label).toBe(
      'Microsoft YaHei',
    );
  });
});

describe('font virtual list helpers and cache', () => {
  afterEach(() => {
    resetSystemFontsCacheForTests();
    vi.unstubAllGlobals();
  });

  it('computes bounded virtual windows for empty, small, and large lists', () => {
    expect(
      computeVirtualWindow({
        totalCount: 0,
        itemHeight: 40,
        scrollTop: 0,
        viewportHeight: 312,
        overscan: 4,
      }),
    ).toEqual({
      startIndex: 0,
      endIndex: -1,
      totalHeight: 0,
      offsetY: 0,
    });

    // Initial frame mounts only 8 visible items + 4 overscan items below = 12 out of 400 fonts
    const firstFrame = computeVirtualWindow({
      totalCount: 400,
      itemHeight: 40,
      scrollTop: 0,
      viewportHeight: 312,
      overscan: 4,
      paddingTop: 6,
    });
    expect(firstFrame).toEqual({
      startIndex: 0,
      endIndex: 11,
      totalHeight: 16000,
      offsetY: 0,
    });

    // Mid-list scroll keeps 4 overscan items above and below
    const middle = computeVirtualWindow({
      totalCount: 400,
      itemHeight: 40,
      scrollTop: 4006,
      viewportHeight: 312,
      overscan: 4,
      paddingTop: 6,
    });
    expect(middle.startIndex).toBe(96);
    expect(middle.endIndex).toBe(111);
    expect(middle.offsetY).toBe(96 * 40);

    // Scrolling to the bottom stays within bounds
    const bottom = computeVirtualWindow({
      totalCount: 400,
      itemHeight: 40,
      scrollTop: 15800,
      viewportHeight: 312,
      overscan: 4,
      paddingTop: 6,
    });
    expect(bottom.endIndex).toBe(399);
    expect(bottom.startIndex).toBeLessThan(399);
  });

  it('computes scroll offsets for center initial focus and nearest keyboard navigation', () => {
    // Do not force-scroll when selected item is already in initial viewport
    expect(
      computeScrollTopForIndex({
        index: 2,
        totalCount: 200,
        itemHeight: 40,
        currentScrollTop: 0,
        viewportHeight: 312,
        align: 'center',
        paddingTop: 6,
        paddingBottom: 6,
      }),
    ).toBe(0);

    // Center selected item when it lies in the middle of the list
    expect(
      computeScrollTopForIndex({
        index: 100,
        totalCount: 200,
        itemHeight: 40,
        currentScrollTop: 0,
        viewportHeight: 312,
        align: 'center',
        paddingTop: 6,
        paddingBottom: 6,
      }),
    ).toBe(3870);

    // Align to bottom when moving down past the visible bottom edge via keyboard
    expect(
      computeScrollTopForIndex({
        index: 10,
        totalCount: 200,
        itemHeight: 40,
        currentScrollTop: 0,
        viewportHeight: 312,
        align: 'nearest',
        paddingTop: 6,
        paddingBottom: 6,
      }),
    ).toBe(140);

    // Align to top when moving up past the visible top edge via keyboard
    expect(
      computeScrollTopForIndex({
        index: 2,
        totalCount: 200,
        itemHeight: 40,
        currentScrollTop: 200,
        viewportHeight: 312,
        align: 'nearest',
        paddingTop: 6,
        paddingBottom: 6,
      }),
    ).toBe(80);

    // Preserve current scroll position when item is already visible
    expect(
      computeScrollTopForIndex({
        index: 4,
        totalCount: 200,
        itemHeight: 40,
        currentScrollTop: 80,
        viewportHeight: 312,
        align: 'nearest',
        paddingTop: 6,
        paddingBottom: 6,
      }),
    ).toBe(80);
  });

  it('caches loaded desktop fonts synchronously and deduplicates concurrent requests', async () => {
    const invoke = vi.fn(
      () =>
        new Promise<SystemFontOption[]>((resolve) => {
          setTimeout(() => resolve(SAMPLE_FONTS), 10);
        }),
    );
    vi.stubGlobal('window', {
      __TAURI_INTERNALS__: { invoke },
    });

    expect(getCachedSystemFonts()).toBeNull();
    const [first, second] = await Promise.all([
      loadAvailableSystemFonts(),
      loadAvailableSystemFonts(),
    ]);

    expect(invoke).toHaveBeenCalledTimes(1);
    expect(first).toEqual({ fonts: SAMPLE_FONTS, source: 'desktop' });
    expect(second).toBe(first);
    expect(getCachedSystemFonts()).toBe(first);
  });

  it('skips permanent cache when desktop IPC fails transiently so later calls can retry', async () => {
    const invoke = vi
      .fn()
      .mockRejectedValueOnce(new Error('ipc transient timeout'))
      .mockResolvedValueOnce(SAMPLE_FONTS);
    vi.stubGlobal('window', {
      __TAURI_INTERNALS__: { invoke },
    });

    const fallback = await loadAvailableSystemFonts();
    expect(fallback.source).toBe('browser-fallback');
    expect(getCachedSystemFonts()).toBeNull();

    const recovered = await loadAvailableSystemFonts();
    expect(invoke).toHaveBeenCalledTimes(2);
    expect(recovered).toEqual({ fonts: SAMPLE_FONTS, source: 'desktop' });
    expect(getCachedSystemFonts()).toBe(recovered);
  });
});
