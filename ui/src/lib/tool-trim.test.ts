import { describe, expect, it } from 'vitest';
import {
  COLD_START_MIN_AGE_SEC,
  countToolFilterBuckets,
  evaluateZeroCallTrimEligibility,
  extractFirstSentence,
  filterAndSortUpstreamTools,
  type GovernableToolLike,
} from '@/lib/tool-trim';

const SAMPLE_TOOLS: GovernableToolLike[] = [
  {
    originalName: 'search_docs',
    description: 'Search documentation.',
    estimatedTokens: 1600,
    allowed: true,
    calls7d: 12,
    failed7d: 0,
  },
  {
    originalName: 'heavy_unused',
    description: 'Unused heavy tool.',
    estimatedTokens: 2400,
    allowed: true,
    calls7d: 0,
    failed7d: 0,
  },
  {
    originalName: 'flaky_tool',
    description: 'Tool with errors.',
    estimatedTokens: 400,
    allowed: true,
    calls7d: 5,
    failed7d: 2,
  },
];

describe('tool-trim pure helpers', () => {
  it('extracts first sentence cleanly for Chinese and English text', () => {
    expect(extractFirstSentence('查询项目文档。支持全文检索和过滤。')).toBe('查询项目文档。');
    expect(extractFirstSentence('List open pull requests. Supports pagination.')).toBe(
      'List open pull requests.',
    );
    expect(extractFirstSentence('First paragraph\n\nSecond paragraph')).toBe('First paragraph');
    expect(extractFirstSentence('')).toBe('');
  });

  it('enforces cold-start protection with 24h age or 10+ 7d calls gate', () => {
    const nowSec = 1_700_100_000;
    // Trigger cold-start protection under 24h with fewer than 10 calls in 7 days
    const lowTrafficYoung = evaluateZeroCallTrimEligibility({
      tools: SAMPLE_TOOLS.map((t) => (t.calls7d > 0 ? { ...t, calls7d: 2 } : t)),
      catalogFetchedAt: nowSec - 3600,
      nowSec,
    });
    expect(lowTrafficYoung.eligible).toBe(false);
    expect(lowTrafficYoung.hasUnusedPendingGate).toBe(true);

    // Allow under 24h when heavy first-day usage reaches >= 10 calls in 7 days
    const heavyTrafficYoung = evaluateZeroCallTrimEligibility({
      tools: SAMPLE_TOOLS,
      catalogFetchedAt: nowSec - 3600,
      nowSec,
    });
    expect(heavyTrafficYoung.eligible).toBe(true);
    expect(heavyTrafficYoung.hasUnusedPendingGate).toBe(false);
    expect(heavyTrafficYoung.keptCount).toBe(2);
    expect(heavyTrafficYoung.zeroCallTools).toEqual(['heavy_unused']);
    expect(heavyTrafficYoung.savedTokens).toBe(2400);

    // Keep bulk disable blocked after 24h if there are zero recorded calls
    const zeroHistory = evaluateZeroCallTrimEligibility({
      tools: SAMPLE_TOOLS.map((t) => ({ ...t, calls7d: 0 })),
      catalogFetchedAt: nowSec - COLD_START_MIN_AGE_SEC - 10,
      nowSec,
    });
    expect(zeroHistory.eligible).toBe(false);
    expect(zeroHistory.hasUnusedPendingGate).toBe(true);

    // Allow after 24h once at least 1 call is recorded
    const matureLowTraffic = evaluateZeroCallTrimEligibility({
      tools: SAMPLE_TOOLS.map((t) =>
        t.originalName === 'search_docs' ? { ...t, calls7d: 1 } : { ...t, calls7d: 0 },
      ),
      catalogFetchedAt: nowSec - COLD_START_MIN_AGE_SEC - 10,
      nowSec,
    });
    expect(matureLowTraffic.eligible).toBe(true);
    expect(matureLowTraffic.zeroCallTools).toEqual(['heavy_unused', 'flaky_tool']);
  });

  it('counts filter buckets and filters/sorts accurately', () => {
    expect(countToolFilterBuckets(SAMPLE_TOOLS)).toEqual({
      all: 3,
      heavy: 2,
      unused: 1,
    });
    expect(
      filterAndSortUpstreamTools(SAMPLE_TOOLS, {
        query: '',
        filter: 'all',
        sort: 'tokens_desc',
      }).map((t) => t.originalName),
    ).toEqual(['heavy_unused', 'search_docs', 'flaky_tool']);
    expect(
      filterAndSortUpstreamTools(SAMPLE_TOOLS, {
        query: '',
        filter: 'unused',
        sort: 'default',
      }).map((t) => t.originalName),
    ).toEqual(['heavy_unused']);
    expect(
      filterAndSortUpstreamTools(SAMPLE_TOOLS, {
        query: '',
        filter: 'heavy',
        sort: 'calls_desc',
      }).map((t) => t.originalName),
    ).toEqual(['search_docs', 'heavy_unused']);
  });

  it('respects external enabledMap overrides without mutating or cloning tool items', () => {
    const enabledMap = {
      search_docs: true,
      heavy_unused: false,
      flaky_tool: true,
    };
    const filtered = filterAndSortUpstreamTools(SAMPLE_TOOLS, {
      query: '',
      filter: 'unused',
      sort: 'default',
      enabledMap,
    });
    expect(filtered).toEqual([]);
    const counts = countToolFilterBuckets(SAMPLE_TOOLS, enabledMap);
    expect(counts).toEqual({ all: 3, heavy: 2, unused: 0 });
    const allItems = filterAndSortUpstreamTools(SAMPLE_TOOLS, {
      query: '',
      filter: 'all',
      sort: 'default',
      enabledMap,
    });
    // Reuse original object references to preserve row-level React.memo
    expect(allItems[0]).toBe(SAMPLE_TOOLS[0]);
    expect(allItems[1]).toBe(SAMPLE_TOOLS[1]);
  });
});
