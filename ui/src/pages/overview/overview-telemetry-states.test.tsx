import { act, type ComponentType, createElement, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TooltipProvider } from '@/components/motion/tooltip';
import { OverviewContextCapacityCard } from '@/components/overview/overview-context-capacity-card';
import * as api from '@/lib/api';
import { LocaleProvider } from '@/lib/i18n';
import type { OverviewStatsResponse } from '@/lib/overview-stats-api';
import { clearPageCache } from '@/lib/page-cache';
import { ThemeProvider } from '@/lib/theme';
import { loadLocaleBundle, resetLocaleLoaderForTests } from '@/locales/loader';
import { getOverviewV3Text } from '@/locales/v3/overview-stats';
import { OverviewPage } from '@/pages/overview-page';
import { makeEmptyOverview, makeUpstreamSummary } from '@/test-utils/fixtures';
import { installMiniDom } from '@/test-utils/mini-dom';

vi.mock('@/components/route-topology', () => ({
  RouteTopology: () => createElement('div', { 'data-testid': 'mock-route-topology' }),
}));

const Provider = TooltipProvider as ComponentType<{ delay?: number; children?: ReactNode }>;

function make24hStatsFixture(): OverviewStatsResponse {
  return {
    range: '24h',
    buckets: Array.from({ length: 24 }, (_, i) => ({
      key: `2026-12-14T${String(i).padStart(2, '0')}`,
      label: `${String(i).padStart(2, '0')}:00`,
      ok: i === 15 ? 28 : i >= 9 && i <= 18 ? 6 : 0,
      error: i === 10 ? 2 : 0,
    })),
    totals: { calls: 84, ok: 82, error: 2, successRate: 97.6, todayCalls: 84 },
    topServers: [
      { id: 'openviking', calls: 50, error: 0, sharePct: 59.5, estimatedTokens: 4800 },
      { id: 'cua-driver', calls: 34, error: 2, sharePct: 40.5, estimatedTokens: 6200 },
    ],
    topTools: [
      { serverId: 'openviking', toolName: 'search', calls: 32, error: 0, sharePct: 38.1 },
      { serverId: 'cua-driver', toolName: 'click', calls: 21, error: 2, sharePct: 25.0 },
    ],
    topClients: [
      { clientId: 'Claude Code', calls: 56, error: 1, sharePct: 66.7 },
      { clientId: 'Cursor', calls: 28, error: 1, sharePct: 33.3 },
    ],
    contextBreakdown: {
      totalTokens: 11000,
      servers: [
        { id: 'cua-driver', toolsCount: 30, tokens: 6200, sharePct: 56.4 },
        { id: 'openviking', toolsCount: 22, tokens: 4800, sharePct: 43.6 },
      ],
    },
    idleServers: [{ id: 'idle-docs', estimatedTokens: 1800 }],
  };
}

describe('Overview v0.3.0 capacity, locales, error states, and keyboard access', () => {
  let teardown: (() => void) | null = null;

  afterEach(() => {
    clearPageCache();
    vi.restoreAllMocks();
    teardown?.();
    teardown = null;
  });

  function mountWithDom(element: ReactNode) {
    const dom = installMiniDom({ rafMode: 'noop', matchMediaDefault: true, canvasContext: false });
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
      render: async () => {
        await act(async () => {
          root.render(element);
          await Promise.resolve();
        });
        await act(async () => {
          await new Promise((r) => setTimeout(r, 20));
        });
      },
    };
  }

  it('renders MCP context capacity bar segments, folds >5 servers, and links clicks to upstream detail', async () => {
    const onOpenUpstream = vi.fn();
    const { host, render } = mountWithDom(
      <LocaleProvider initialLocale="en" initialPreference="en" persist={false}>
        <OverviewContextCapacityCard
          contextBreakdown={{
            totalTokens: 15000,
            servers: [
              { id: 's1', toolsCount: 20, tokens: 5000, sharePct: 33.3 },
              { id: 's2', toolsCount: 15, tokens: 4000, sharePct: 26.7 },
              { id: 's3', toolsCount: 10, tokens: 2500, sharePct: 16.7 },
              { id: 's4', toolsCount: 8, tokens: 2000, sharePct: 13.3 },
              { id: 's5', toolsCount: 4, tokens: 1000, sharePct: 6.7 },
              { id: 's6', toolsCount: 2, tokens: 500, sharePct: 3.3 },
            ],
          }}
          upstreams={[]}
          isDark={false}
          onOpenUpstream={onOpenUpstream}
        />
      </LocaleProvider>,
    );

    await render();

    const segments = host.findAll((el) => el.hasAttribute('data-capacity-segment'));
    expect(segments).toHaveLength(5);
    expect(segments.map((el) => el.getAttribute('data-capacity-segment'))).toEqual([
      's1',
      's2',
      's3',
      's4',
      'others',
    ]);
    expect(host.textContent).toContain('2 other services');
    expect(host.textContent).toContain('~15.0k');

    const firstRow = host.findFirst((el) => el.getAttribute('data-capacity-row') === 's1');
    await act(async () => {
      firstRow?.click();
      await Promise.resolve();
    });
    expect(onOpenUpstream).toHaveBeenCalledWith('global', 's1');
  });

  it('resolves zh-CN, zh-TW, en, loaded fr, and falls back unknown locales to en', async () => {
    try {
      expect(getOverviewV3Text('zh-CN').t3('tabStats')).toBe('调用统计');
      expect(getOverviewV3Text('zh-TW').t3('tabStats')).toBe('呼叫統計');
      expect(getOverviewV3Text('en').t3('tabStats')).toBe('Call Stats');
      expect(getOverviewV3Text('xx').t3('tabStats')).toBe('Call Stats');
      expect(getOverviewV3Text('fr').t3('tabStats')).toBe('Call Stats');
      await loadLocaleBundle('fr');
      expect(getOverviewV3Text('fr').t3('tabStats')).toBe('Stats d’appel');
    } finally {
      resetLocaleLoaderForTests();
    }
  });

  it('clears stale stats on uncached range switch and shows error/retry UI on failure', async () => {
    let reject7d!: (err: Error) => void;
    vi.spyOn(api, 'apiRequest').mockImplementation((path: string) => {
      if (path.startsWith('/stats/overview?range=7d')) {
        return new Promise<OverviewStatsResponse>((_resolve, reject) => {
          reject7d = reject;
        });
      }
      if (path.startsWith('/stats/overview')) return Promise.resolve(make24hStatsFixture());
      if (path === '/skills') {
        return Promise.resolve({
          storeDir: '/store',
          defaultInstallMode: 'symlink',
          gitExclude: true,
          sharedDir: '/shared',
          skills: [],
          tags: [],
          targets: [],
        });
      }
      if (path === '/skills/installed') return Promise.resolve({ clients: [] });
      return Promise.resolve({ clients: [], live: [], history: [] });
    });

    const overview = makeEmptyOverview({
      tokenSummary: {
        globalEnabledTokens: 11000,
        projectEnabledTokens: 0,
        totalEnabledTokens: 11000,
      },
    });
    const upstreams = [
      makeUpstreamSummary({
        name: 'openviking',
        enabled: true,
        estimatedTokens: 4800,
        projectScope: { mode: 'all', projects: [] },
      }),
    ];

    const { host, render } = mountWithDom(
      <LocaleProvider initialLocale="en" initialPreference="en" persist={false}>
        <ThemeProvider>
          <Provider delay={0}>
            <OverviewPage
              data={overview}
              upstreams={upstreams}
              initialTab="stats"
              onRefresh={() => {}}
              onNavigateTab={() => {}}
              onOpenUpstream={() => {}}
            />
          </Provider>
        </ThemeProvider>
      </LocaleProvider>,
    );
    await render();

    const callsCell = host.findFirst((el) => el.getAttribute('data-telemetry-cell') === 'calls');
    expect(callsCell?.textContent).toContain('84');

    const btn7d = host.findFirst((el) => el.getAttribute('data-stats-range') === '7d');
    await act(async () => {
      btn7d?.click();
      await Promise.resolve();
    });

    // Must NOT keep displaying stale 24h totals while 7d is loading
    expect(host.findFirst((el) => el.hasAttribute('data-overview-chart-loading'))).not.toBeNull();
    expect(callsCell?.textContent).not.toContain('84');

    // Reject 7d request -> error/retry state renders cleanly instead of stale 24h data
    await act(async () => {
      reject7d(new Error('7d query failed'));
      await Promise.resolve();
      await Promise.resolve();
    });
    const errPanel = host.findFirst((el) => el.hasAttribute('data-overview-chart-error'));
    expect(errPanel).not.toBeNull();
    expect(errPanel?.textContent).toContain('7d query failed');
    expect(callsCell?.textContent).not.toContain('84');
  });

  it('supports keyboard Enter/Space activation and preserves non-global upstream scope', async () => {
    vi.spyOn(api, 'apiRequest').mockImplementation(async (path: string) => {
      if (path.startsWith('/stats/overview')) return make24hStatsFixture();
      if (path === '/skills') {
        return {
          storeDir: '/store',
          defaultInstallMode: 'symlink',
          gitExclude: true,
          sharedDir: '/shared',
          skills: [],
          tags: [],
          targets: [],
        };
      }
      if (path === '/skills/installed') return { clients: [] };
      return { clients: [], live: [], history: [] };
    });

    const onOpenUpstream = vi.fn();
    const onNavigateTab = vi.fn();
    const overview = makeEmptyOverview({
      projects: [
        {
          id: 'proj-alpha',
          name: 'Alpha',
          root: 'D:/Alpha',
          rootExists: true,
          color: '#2CAF42',
          note: null,
          upstreamCount: 1,
          toolCount: 2,
          onlineSessions: 0,
          toolsByAgent: {},
        },
      ],
      tokenSummary: {
        globalEnabledTokens: 0,
        projectEnabledTokens: 4800,
        totalEnabledTokens: 4800,
      },
    });
    const upstreams = [
      makeUpstreamSummary({
        scope: 'proj-alpha',
        name: 'openviking',
        enabled: true,
        status: 'failed',
        health: 'offline',
        estimatedTokens: 4800,
        projectScope: { mode: 'selected', projects: ['proj-alpha'] },
      }),
    ];

    const { host, render } = mountWithDom(
      <LocaleProvider initialLocale="en" initialPreference="en" persist={false}>
        <ThemeProvider>
          <Provider delay={0}>
            <OverviewPage
              data={overview}
              upstreams={upstreams}
              initialTab="route"
              onRefresh={() => {}}
              onNavigateTab={onNavigateTab}
              onOpenUpstream={onOpenUpstream}
            />
          </Provider>
        </ThemeProvider>
      </LocaleProvider>,
    );
    await render();

    // Offline header alert forwards real scope
    await act(async () => {
      host.findFirst((el) => el.hasAttribute('data-overview-offline-alert'))?.click();
      await Promise.resolve();
    });
    expect(onOpenUpstream).toHaveBeenLastCalledWith('proj-alpha', 'openviking');

    const pressKey = (el: { [key: string]: unknown } | null, key: string) => {
      const propsKey = Object.keys(el ?? {}).find((k) => k.startsWith('__reactProps$'));
      expect(propsKey).toBeDefined();
      const props = (el as Record<string, { onKeyDown?: (e: unknown) => void }>)[
        propsKey as string
      ];
      props.onKeyDown?.({
        key,
        target: el,
        currentTarget: el,
        preventDefault: vi.fn(),
      });
    };

    // Service row supports Enter key and forwards real scope
    const svcRow = host.findFirst(
      (el) => el.getAttribute('data-overview-service-row') === 'openviking',
    );
    expect(svcRow?.getAttribute('role')).toBe('button');
    expect(svcRow?.getAttribute('tabindex')).toBe('0');
    await act(async () => {
      pressKey(svcRow as unknown as Record<string, unknown>, 'Enter');
      await Promise.resolve();
    });
    expect(onOpenUpstream).toHaveBeenLastCalledWith('proj-alpha', 'openviking');

    // Project row supports Space key
    const projRow = host.findFirst(
      (el) => el.getAttribute('data-overview-project-row') === 'proj-alpha',
    );
    expect(projRow?.getAttribute('role')).toBe('button');
    await act(async () => {
      pressKey(projRow as unknown as Record<string, unknown>, ' ');
      await Promise.resolve();
    });
    expect(onNavigateTab).toHaveBeenCalledWith('projects', 'proj-alpha');

    // Leaderboard row supports Enter key and forwards real scope from upstreams
    const statsTab = host.findFirst((el) => el.getAttribute('data-overview-tab') === 'stats');
    await act(async () => {
      statsTab?.click();
      await Promise.resolve();
    });
    const leaderRow = host.findFirst(
      (el) => el.getAttribute('data-leaderboard-row') === 'openviking',
    );
    expect(leaderRow?.getAttribute('role')).toBe('button');
    await act(async () => {
      pressKey(leaderRow as unknown as Record<string, unknown>, 'Enter');
      await Promise.resolve();
    });
    expect(onOpenUpstream).toHaveBeenLastCalledWith('proj-alpha', 'openviking');
  });
});
