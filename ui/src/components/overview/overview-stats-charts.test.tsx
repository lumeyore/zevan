import { act, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { getMintEmeraldPalette } from '@/components/overview/mint-emerald-palette';
import { OverviewCallsPanel } from '@/components/overview/overview-calls-panel';
import { OverviewContextCapacityCard } from '@/components/overview/overview-context-capacity-card';
import { OverviewLeaderboardCard } from '@/components/overview/overview-leaderboard-card';
import { LocaleProvider } from '@/lib/i18n';
import type { OverviewStatsResponse } from '@/lib/overview-stats-api';
import { STORAGE_PALETTE_KEY, ThemeProvider } from '@/lib/theme';
import { installMiniDom, type MiniElement } from '@/test-utils/mini-dom';

function fireHoverEnter(el: MiniElement | null) {
  el?.dispatchEvent({ type: 'mouseover', bubbles: true });
}

function fireHoverLeave(el: MiniElement | null) {
  el?.dispatchEvent({ type: 'mouseout', bubbles: true });
}

function makeMinimalStats(): OverviewStatsResponse {
  return {
    range: '24h',
    buckets: [
      { key: '2026-12-18T10', label: '10:00', ok: 10, error: 1 },
      { key: '2026-12-18T11', label: '11:00', ok: 30, error: 0 },
    ],
    totals: { calls: 41, ok: 40, error: 1, successRate: 97.6, todayCalls: 41 },
    topServers: [
      { id: 'alpha', calls: 25, error: 0, sharePct: 61.0, estimatedTokens: 6000 },
      { id: 'beta', calls: 10, error: 1, sharePct: 24.4, estimatedTokens: 4000 },
      { id: 'gamma', calls: 6, error: 0, sharePct: 14.6, estimatedTokens: 2000 },
    ],
    topTools: [],
    topClients: [],
    contextBreakdown: {
      totalTokens: 12000,
      servers: [
        { id: 'alpha', toolsCount: 20, tokens: 6000, sharePct: 50.0 },
        { id: 'beta', toolsCount: 12, tokens: 4000, sharePct: 33.3 },
        { id: 'gamma', toolsCount: 8, tokens: 2000, sharePct: 16.7 },
      ],
    },
    idleServers: [],
  };
}

describe('Overview Call Stats independent mint-emerald & Scheme A donut charts', () => {
  let teardown: (() => void) | null = null;

  afterEach(() => {
    vi.restoreAllMocks();
    teardown?.();
    teardown = null;
  });

  function mount(element: ReactNode, storageInit: Record<string, string> = {}) {
    const dom = installMiniDom({
      rafMode: 'noop',
      matchMediaDefault: false,
      canvasContext: false,
      storageInit,
    });
    const host = dom.doc.createElement('div');
    dom.doc.body.appendChild(host);
    const root = createRoot(host as unknown as Element);
    let mounted = true;
    teardown = () => {
      if (mounted) {
        mounted = false;
        act(() => root.unmount());
      }
      dom.cleanup();
    };
    return {
      host,
      render: async (next: ReactNode = element) => {
        await act(async () => {
          root.render(next);
          await Promise.resolve();
        });
      },
    };
  }

  it('keeps calls legend and leaderboard bars locked to independent mint-emerald colors regardless of UI palette', async () => {
    const stats = makeMinimalStats();

    const renderView = (isDark: boolean) => (
      <LocaleProvider initialLocale="zh-CN" initialPreference="zh-CN" persist={false}>
        <ThemeProvider>
          <OverviewCallsPanel
            stats={stats}
            range="24h"
            loading={false}
            error={null}
            isDark={isDark}
            onRangeChange={() => {}}
            onRetry={() => {}}
          />
          <OverviewLeaderboardCard
            topServers={stats.topServers}
            topTools={[]}
            topClients={[]}
            isDark={isDark}
            onOpenUpstream={() => {}}
            onNavigateTab={() => {}}
          />
        </ThemeProvider>
      </LocaleProvider>
    );

    const { host, render } = mount(renderView(false), { [STORAGE_PALETTE_KEY]: 'mono' });
    await render();

    const light = getMintEmeraldPalette(false);
    expect(
      host.findFirst((el) => el.getAttribute('data-legend-swatch') === 'normal')?.style
        .backgroundColor,
    ).toBe(light.barOk);
    expect(
      host.findFirst((el) => el.getAttribute('data-legend-swatch') === 'peak')?.style
        .backgroundColor,
    ).toBe(light.barPeak);
    expect(
      host.findFirst((el) => el.getAttribute('data-legend-swatch') === 'error')?.style
        .backgroundColor,
    ).toBe(light.barError);

    expect(
      host.findFirst((el) => el.getAttribute('data-leaderboard-bar') === '0')?.style
        .backgroundColor,
    ).toBe('#10b981');
    expect(
      host.findFirst((el) => el.getAttribute('data-leaderboard-bar') === '1')?.style
        .backgroundColor,
    ).toBe('#34d399');
    expect(
      host.findFirst((el) => el.getAttribute('data-leaderboard-bar') === '2')?.style
        .backgroundColor,
    ).toBe('#34d399');

    // Switch to line chart and verify independent line legend swatch
    const lineBtn = host.findFirst((el) => el.getAttribute('data-chart-style') === 'line');
    await act(async () => {
      lineBtn?.click();
      await Promise.resolve();
    });
    expect(
      host.findFirst((el) => el.getAttribute('data-legend-swatch') === 'line')?.style
        .backgroundColor,
    ).toBe('#10b981');
    expect(
      host.findFirst((el) => el.getAttribute('data-legend-swatch') === 'error')?.style
        .backgroundColor,
    ).toBe('#fb923c');

    // Switch to dark mode and verify immediate palette refresh
    await render(renderView(true));
    const dark = getMintEmeraldPalette(true);
    expect(
      host.findFirst((el) => el.getAttribute('data-legend-swatch') === 'line')?.style
        .backgroundColor,
    ).toBe(dark.lineStroke);
    expect(
      host.findFirst((el) => el.getAttribute('data-leaderboard-bar') === '0')?.style
        .backgroundColor,
    ).toBe('#34d399');
    expect(
      host.findFirst((el) => el.getAttribute('data-leaderboard-bar') === '1')?.style
        .backgroundColor,
    ).toBe('#1e9e76');
  });

  it('renders a seamless full circle for a single 100% service and supports hover switching', async () => {
    const onOpenUpstream = vi.fn();
    const { host, render } = mount(
      <LocaleProvider initialLocale="en" initialPreference="en" persist={false}>
        <OverviewContextCapacityCard
          contextBreakdown={{
            totalTokens: 133000,
            servers: [{ id: 'solo-mcp', toolsCount: 42, tokens: 133000, sharePct: 100 }],
          }}
          upstreams={[]}
          isDark={false}
          onOpenUpstream={onOpenUpstream}
        />
      </LocaleProvider>,
    );
    await render();

    const seg = host.findFirst((el) => el.getAttribute('data-capacity-segment') === 'solo-mcp');
    expect(seg?.tagName.toLowerCase()).toBe('circle');
    expect(seg?.getAttribute('stroke')).toBe('#10b981');

    const center = host.findFirst((el) => el.hasAttribute('data-capacity-center'));
    expect(center?.getAttribute('data-capacity-center-mode')).toBe('total');
    expect(center?.textContent).toContain('~133k');
    expect(center?.textContent).toContain('42 tools');

    await act(async () => {
      fireHoverEnter(seg);
    });
    expect(center?.getAttribute('data-capacity-center-mode')).toBe('slice');
    expect(center?.textContent).toContain('solo-mcp');
    expect(center?.textContent).toContain('100.0%');
    expect(seg?.getAttribute('stroke-width')).toBe('22');

    await act(async () => {
      fireHoverLeave(seg);
    });
    expect(center?.getAttribute('data-capacity-center-mode')).toBe('total');
    expect(seg?.getAttribute('stroke-width')).toBe('18');
  });

  it('renders Scheme A colors for multi-service donut, folds >5 into neutral gray, and links hover both ways', async () => {
    const onOpenUpstream = vi.fn();
    const breakdown = {
      totalTokens: 20000,
      servers: [
        { id: 's1', toolsCount: 15, tokens: 8000, sharePct: 40.0 },
        { id: 's2', toolsCount: 12, tokens: 5000, sharePct: 25.0 },
        { id: 's3', toolsCount: 8, tokens: 3500, sharePct: 17.5 },
        { id: 's4', toolsCount: 6, tokens: 2000, sharePct: 10.0 },
        { id: 's5', toolsCount: 4, tokens: 1000, sharePct: 5.0 },
        { id: 's6', toolsCount: 2, tokens: 500, sharePct: 2.5 },
      ],
    };

    const renderCard = (isDark: boolean) => (
      <LocaleProvider initialLocale="zh-CN" initialPreference="zh-CN" persist={false}>
        <OverviewContextCapacityCard
          contextBreakdown={breakdown}
          upstreams={[]}
          isDark={isDark}
          onOpenUpstream={onOpenUpstream}
        />
      </LocaleProvider>
    );

    const { host, render } = mount(renderCard(false));
    await render();

    const segments = host.findAll((el) => el.hasAttribute('data-capacity-segment'));
    expect(segments).toHaveLength(5);
    expect(segments.map((el) => el.getAttribute('stroke'))).toEqual([
      '#10b981',
      '#38bdf8',
      '#818cf8',
      '#fbbf24',
      '#cbd5e1',
    ]);
    for (const seg of segments) {
      expect(seg.tagName.toLowerCase()).toBe('path');
      const d = seg.getAttribute('d') ?? '';
      expect(d).toMatch(/^M /);
      expect(d).not.toContain('NaN');
    }

    const center = host.findFirst((el) => el.hasAttribute('data-capacity-center'));
    expect(center?.textContent).toContain('~20.0k');
    expect(center?.textContent).toContain('47 工具');

    // Hover legend row -> highlights donut segment and updates center readout
    const s2Row = host.findFirst((el) => el.getAttribute('data-capacity-row') === 's2');
    await act(async () => {
      fireHoverEnter(s2Row);
    });
    expect(s2Row?.getAttribute('data-capacity-active')).toBe('true');
    expect(segments[1]?.getAttribute('data-capacity-active')).toBe('true');
    expect(segments[1]?.getAttribute('stroke-width')).toBe('22');
    expect(segments[0]?.style.opacity).toBe('0.28');
    expect(center?.getAttribute('data-capacity-center-mode')).toBe('slice');
    expect(center?.textContent).toContain('s2');
    expect(center?.textContent).toContain('~5.0k');
    expect(center?.textContent).toContain('25.0%');

    // Leave row -> restores total summary
    await act(async () => {
      fireHoverLeave(s2Row);
    });
    expect(center?.getAttribute('data-capacity-center-mode')).toBe('total');
    expect(segments[0]?.style.opacity).toBe('1');

    // Hover donut segment -> highlights legend row
    await act(async () => {
      fireHoverEnter(segments[4]);
    });
    const othersRow = host.findFirst((el) => el.getAttribute('data-capacity-row') === 'others');
    expect(othersRow?.getAttribute('data-capacity-active')).toBe('true');
    expect(center?.textContent).toContain('其余 2 个服务');
    expect(center?.textContent).toContain('7.5%');

    // Click others does not open upstream; click s1 opens upstream
    await act(async () => {
      segments[4]?.click();
      segments[0]?.click();
    });
    expect(onOpenUpstream).toHaveBeenCalledTimes(1);
    expect(onOpenUpstream).toHaveBeenCalledWith('global', 's1');

    // Dark mode updates Scheme A colors cleanly
    await render(renderCard(true));
    const darkSegments = host.findAll((el) => el.hasAttribute('data-capacity-segment'));
    expect(darkSegments.map((el) => el.getAttribute('stroke'))).toEqual([
      '#34d399',
      '#38bdf8',
      '#818cf8',
      '#fbbf24',
      '#4b5563',
    ]);
  });

  it('renders 3-service donut cleanly without an others fold or NaN coordinates', async () => {
    const { host, render } = mount(
      <LocaleProvider initialLocale="en" initialPreference="en" persist={false}>
        <OverviewContextCapacityCard
          contextBreakdown={{
            totalTokens: 10000,
            servers: [
              { id: 'svc-a', toolsCount: 10, tokens: 6000, sharePct: 60.0 },
              { id: 'svc-b', toolsCount: 6, tokens: 3900, sharePct: 39.0 },
              { id: 'svc-c', toolsCount: 1, tokens: 100, sharePct: 1.0 },
            ],
          }}
          upstreams={[]}
          isDark={false}
          onOpenUpstream={() => {}}
        />
      </LocaleProvider>,
    );
    await render();

    const segments = host.findAll((el) => el.hasAttribute('data-capacity-segment'));
    expect(segments.map((el) => el.getAttribute('data-capacity-segment'))).toEqual([
      'svc-a',
      'svc-b',
      'svc-c',
    ]);
    expect(segments.map((el) => el.getAttribute('stroke'))).toEqual([
      '#10b981',
      '#38bdf8',
      '#818cf8',
    ]);
    for (const seg of segments) {
      expect(seg.getAttribute('d')).not.toContain('NaN');
    }
    expect(host.findFirst((el) => el.getAttribute('data-capacity-row') === 'others')).toBeNull();
  });

  it('renders empty state cleanly when totalTokens is zero', async () => {
    const { host, render } = mount(
      <LocaleProvider initialLocale="zh-CN" initialPreference="zh-CN" persist={false}>
        <OverviewContextCapacityCard
          contextBreakdown={{ totalTokens: 0, servers: [] }}
          upstreams={[]}
          isDark={false}
          onOpenUpstream={() => {}}
        />
      </LocaleProvider>,
    );
    await render();

    expect(host.findFirst((el) => el.hasAttribute('data-overview-capacity-empty'))).not.toBeNull();
    expect(host.findFirst((el) => el.hasAttribute('data-capacity-donut'))).toBeNull();
  });
});
