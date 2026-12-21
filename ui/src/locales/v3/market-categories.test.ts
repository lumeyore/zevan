import { describe, expect, it } from 'vitest';
import { formatCompactCount } from './market-categories';

describe('formatCompactCount', () => {
  it('promotes rounded carry boundaries cleanly for Latin and Chinese locales', () => {
    expect(formatCompactCount(999_950, 'en')).toBe('1M');
    expect(formatCompactCount(999_949, 'en')).toBe('999.9k');
    expect(formatCompactCount(1_000_000, 'en')).toBe('1M');
    expect(formatCompactCount(4_600, 'en')).toBe('4.6k');

    expect(formatCompactCount(9_950, 'zh-CN')).toBe('1 万');
    expect(formatCompactCount(9_949, 'zh-CN')).toBe('9.9 千');
    expect(formatCompactCount(9_950, 'zh-TW')).toBe('1 萬');
    expect(formatCompactCount(196_500, 'zh-CN')).toBe('19.7 万');
  });

  it('omits zero, negative, non-finite, and sub-integer counts', () => {
    expect(formatCompactCount(0, 'en')).toBe('');
    expect(formatCompactCount(-5, 'zh-CN')).toBe('');
    expect(formatCompactCount(0.9, 'en')).toBe('');
    expect(formatCompactCount(Number.NaN, 'en')).toBe('');
    expect(formatCompactCount(1, 'en')).toBe('1');
  });
});
