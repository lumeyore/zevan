import { act, type ComponentType, createElement, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TooltipProvider } from '@/components/motion/tooltip';
import * as api from '@/lib/api';
import { LocaleProvider } from '@/lib/i18n';
import type { OverviewStatsResponse } from '@/lib/overview-stats-api';
import { clearPageCache } from '@/lib/page-cache';
import { ThemeProvider } from '@/lib/theme';
import { OverviewPage } from '@/pages/overview-page';
import { makeEmptyOverview, makeUpstreamSummary } from '@/test-utils/fixtures';
import { installMiniDom } from '@/test-utils/mini-dom';

vi.mock('@/components/route-topology', () => ({
  RouteTopology: () => createElement('div', { 'data-testid': 'mock-route-topology' }),
}));

const Provider = TooltipProvider as ComponentType<{ delay?: number; children?: ReactNode }>;

function makeStatsFixture(range: '24h' | '7d' | '30d'): OverviewStatsResponse {
  if (range === '7d') {
    return {
      range: '7d',
      buckets: [
        { key: '2026-12-08', label: '12-08', ok: 40, error: 1 },
        { key: '2026-12-09', label: '12-09', ok: 55, error: 0 },
        { key: '2026-12-10', label: '12-10', ok: 62, error: 2 },
        { key: '2026-12-11', label: '12-11', ok: 48, error: 0 },
        { key: '2026-12-12', label: '12-12', ok: 78, error: 1 },
        { key: '2026-12-13', label: '12-13', ok: 51, error: 0 },
        { key: '2026-12-14', label: '12-14', ok: 66, error: 0 },
      ],
      totals: { calls: 404, ok: 400, error: 4, successRate: 99.0, todayCalls: 66 },
      topServers: [
        { id: 'openviking', calls: 210, error: 1, sharePct: 52.0, estimatedTokens: 4800 },
        { id: 'github', calls: 194, error: 3, sharePct: 48.0, estimatedTokens: 3200 },
      ],
      topTools: [
        { serverId: 'openviking', toolName: 'search', calls: 130, error: 0, sharePct: 32.2 },
        { serverId: 'github', toolName: 'list_prs', calls: 98, error: 2, sharePct: 24.3 },
      ],
      topClients: [
        { clientId: 'Claude Code', calls: 260, error: 2, sharePct: 64.4 },
        { clientId: 'Cursor', calls: 144, error: 2, sharePct: 35.6 },
      ],
      contextBreakdown: {
        totalTokens: 8000,
        servers: [
          { id: 'openviking', toolsCount: 22, tokens: 4800, sharePct: 60.0 },
          { id: 'github', toolsCount: 16, tokens: 3200, sharePct: 40.0 },
        ],
      },
      idleServers: [{ id: 'idle-docs', estimatedTokens: 1800 }],
    };
  }
  if (range === '30d') {
    return {
      range: '30d',
      buckets: Array.from({ length: 30 }, (_, i) => ({
        key: `2026-11-${String(i + 1).padStart(2, '0')}`,
        label: `11-${String(i + 1).padStart(2, '0')}`,
        ok: 20 + i,
        error: i % 10 === 0 ? 1 : 0,
      })),
      totals: { calls: 1038, ok: 1035, error: 3, successRate: 99.7, todayCalls: 49 },
      topServers: [
        { id: 'openviking', calls: 600, error: 1, sharePct: 57.8, estimatedTokens: 4800 },
      ],
      topTools: [
        { serverId: 'openviking', toolName: 'read', calls: 320, error: 0, sharePct: 30.8 },
      ],
      topClients: [{ clientId: 'Antigravity', calls: 520, error: 1, sharePct: 50.1 }],
      contextBreakdown: {
        totalTokens: 4800,
        servers: [{ id: 'openviking', toolsCount: 22, tokens: 4800, sharePct: 100.0 }],
      },
      idleServers: [],
    };
  }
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

describe('Overview v0.3.0 telemetry redesign', () => {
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

  it('switches dual tabs, fetches 24h/7d/30d stats, switches leaderboard dims, and preserves item:307 clients', async () => {
    const requestedPaths: string[] = [];
    vi.spyOn(api, 'apiRequest').mockImplementation(async (path: string) => {
      requestedPaths.push(path);
      if (path.startsWith('/stats/overview?range=7d')) return makeStatsFixture('7d');
      if (path.startsWith('/stats/overview?range=30d')) return makeStatsFixture('30d');
      if (path.startsWith('/stats/overview')) return makeStatsFixture('24h');
      if (path === '/skills') {
        return {
          storeDir: '/store',
          defaultInstallMode: 'symlink',
          gitExclude: true,
          sharedDir: '/shared',
          skills: [
            {
              id: 's1',
              dirName: 'alpha',
              displayName: 'Alpha',
              description: 'Demo skill',
              sourceType: 'git',
              hasUpstreamUpdate: true,
              contentHash: 'abc',
              libraryDir: '/store/alpha',
              createdAt: 1,
              updatedAt: 1,
              tags: [],
              installs: [{ id: 'i1', targetKind: 'shared', targetId: 'shared' }],
              indirectClients: [],
              hasStaleCopy: false,
              hasBrokenLink: false,
            },
          ],
          tags: [],
          targets: [],
        };
      }
      if (path === '/skills/installed') {
        return {
          clients: [
            {
              targetId: 'cursor',
              targetKind: 'client',
              displayName: 'Cursor',
              iconId: 'cursor',
              rootDir: '/mock/.cursor/skills',
              entries: [
                {
                  dirName: 'local-only-skill',
                  displayName: 'Local Only',
                  description: 'Local',
                  targetKind: 'client',
                  targetId: 'cursor',
                  targetClientId: '',
                  targetName: 'Cursor',
                  iconId: 'cursor',
                  path: '/mock/.cursor/skills/local-only-skill',
                  canonicalPath: '/mock/.cursor/skills/local-only-skill',
                  isLink: false,
                  linkTarget: null,
                  isDanglingLink: false,
                  contentHash: 'hash-local-only',
                  fileCount: 2,
                  totalBytes: 256,
                  mtimeSecs: 1700000000,
                  isManaged: false,
                  installId: null,
                  installMode: null,
                  librarySkillId: null,
                  librarySkillNote: null,
                  libraryMatchesContent: false,
                  status: 'unmanaged',
                  hasLibraryConflict: false,
                  gitExcluded: false,
                  warnings: [],
                },
              ],
            },
          ],
        };
      }
      if (path === '/client-activity') {
        return {
          clients: [],
          live: [
            {
              entry: 'claude-entry',
              source: 'claude-live-client',
              stateful: true,
              stream: false,
              subscription: false,
              lastActiveTs: 1_700_000_600,
            },
          ],
          history: [
            {
              entry: 'claude-entry',
              agent: 'claude-code',
              lastCallAt: 1_700_000_500,
              result: 'ok',
              source: 'claude-hook',
            },
          ],
        };
      }
      return {};
    });

    const onOpenUpstream = vi.fn();
    const onNavigateTab = vi.fn();

    const overview = makeEmptyOverview({
      mcpBaseUrl: 'http://127.0.0.1:24680/gateway',
      entryTokens: [
        {
          id: 'claude-entry',
          name: 'Claude Code',
          suffix: '···1111',
          color: '#3226b5',
          agent: 'claude-code',
          clientKind: 'claude-code',
          isDefault: false,
          online: true,
        },
      ],
      tokenSummary: {
        globalEnabledTokens: 11000,
        projectEnabledTokens: 0,
        totalEnabledTokens: 11000,
      },
    });
    const upstreams = [
      makeUpstreamSummary({
        name: 'openviking',
        title: 'OpenViking',
        enabled: true,
        status: 'running',
        health: 'running',
        exposedTools: 22,
        estimatedTokens: 4800,
        projectScope: { mode: 'all', projects: [] },
      }),
      makeUpstreamSummary({
        name: 'cua-driver',
        title: 'CUA Driver',
        enabled: true,
        status: 'failed',
        health: 'offline',
        exposedTools: 30,
        estimatedTokens: 6200,
        projectScope: { mode: 'all', projects: [] },
      }),
    ];

    const { host, render } = mountWithDom(
      <LocaleProvider initialLocale="zh-CN" initialPreference="zh-CN" persist={false}>
        <ThemeProvider>
          <Provider delay={0}>
            <OverviewPage
              data={overview}
              upstreams={upstreams}
              onRefresh={() => {}}
              onNavigateTab={onNavigateTab}
              onOpenUpstream={onOpenUpstream}
            />
          </Provider>
        </ThemeProvider>
      </LocaleProvider>,
    );

    await render();

    // Default tab is Live Routing (left) before Call Stats (right) on a frameless 36px underline bar
    const byAttr = (attr: string, val: string) =>
      host.findFirst((el) => el.getAttribute(attr) === val);
    const tabBar = byAttr('data-overview-tab-bar', 'true');
    const tabList = tabBar?.findFirst((el) => el.getAttribute('role') === 'tablist');
    const [routeTab, statsTab] = tabBar?.findAll((el) => el.getAttribute('role') === 'tab') ?? [];
    expect(tabBar?.className).toContain('h-[44px]');
    expect(tabList?.className).not.toContain('bg-secondary');
    expect(tabList?.className).not.toContain('rounded-');
    expect([
      routeTab?.getAttribute('data-overview-tab'),
      statsTab?.getAttribute('data-overview-tab'),
    ]).toEqual(['route', 'stats']);
    expect([routeTab?.textContent.trim(), statsTab?.textContent.trim()]).toEqual([
      '实时路由',
      '调用统计',
    ]);
    expect(routeTab?.getAttribute('aria-selected')).toBe('true');
    expect(
      routeTab?.findFirst((el) => el.getAttribute('data-tab-indicator') === 'active'),
    ).not.toBeNull();
    expect(statsTab?.getAttribute('aria-selected')).toBe('false');
    await act(async () => {
      await import('@/components/route-topology');
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(byAttr('data-testid', 'mock-route-topology')).not.toBeNull();
    expect(byAttr('data-overview-row', 'routing-cards')?.className).toContain('items-stretch');

    // Switch to Call Stats tab and verify symmetric 50/50 seam alignment & telemetry
    await act(async () => {
      statsTab?.click();
      await Promise.resolve();
    });
    expect(statsTab?.getAttribute('aria-selected')).toBe('true');
    expect(
      statsTab?.findFirst((el) => el.getAttribute('data-tab-indicator') === 'active'),
    ).not.toBeNull();
    expect(byAttr('data-overview-scrollport', 'true')?.className).toContain('zv-canvas-surface');
    expect(byAttr('data-overview-scrollport', 'true')?.className).not.toContain('bg-[#fafafa]');
    for (const rowKey of ['leaderboard-capacity', 'clients-prompts'] as const) {
      const cls = byAttr('data-overview-row', rowKey)?.className ?? '';
      expect(cls).toContain('lg:grid-cols-2');
      expect(cls).toContain('items-stretch');
    }
    expect(
      host
        .findFirst((el) => el.hasAttribute('data-overview-leaderboard'))
        ?.findFirst((el) => el.tagName === 'TABLE')?.className,
    ).toContain('table-fixed');
    expect(
      host.findFirst((el) => el.hasAttribute('data-overview-gateway-copy'))?.textContent,
    ).toContain('http://127.0.0.1:24680/gateway');
    expect(
      host.findFirst((el) => el.hasAttribute('data-overview-offline-alert'))?.textContent,
    ).toContain('CUA Driver');

    // 4-cell strip shows 24h calls, skills counts, and MCP context (~11.0k)
    const callsCell = host.findFirst((el) => el.getAttribute('data-telemetry-cell') === 'calls');
    expect(callsCell?.textContent).toContain('84');
    expect(callsCell?.textContent).toContain('成功 82 · 失败 2');
    const skillsCell = host.findFirst((el) => el.getAttribute('data-telemetry-cell') === 'skills');
    expect(skillsCell?.textContent).toContain('1');
    expect(skillsCell?.textContent).toContain('1 可更新');

    // Actionable prompts surface unimported skills, updatable Git skills, and 30d idle server
    const prompts = host.findFirst((el) => el.hasAttribute('data-overview-actionable-prompts'));
    expect(prompts?.textContent).toContain('idle-docs');
    expect(prompts?.textContent).toContain('~1.8k');

    // Preserved item:307 client live-session dot & recent call display in stats tab
    const statsPanel = host.findFirst((el) => el.getAttribute('data-overview-panel') === 'stats');
    expect(statsPanel?.textContent).toContain('Claude Code');
    const liveDot = statsPanel?.findFirst((el) =>
      (el.getAttribute('class') ?? '').includes('bg-[#19c5b1]'),
    );
    expect(liveDot).not.toBeNull();

    // Switch range to 7d and 30d
    const btn7d = host.findFirst((el) => el.getAttribute('data-stats-range') === '7d');
    await act(async () => {
      btn7d?.click();
      await Promise.resolve();
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(requestedPaths).toContain('/stats/overview?range=7d');
    expect(callsCell?.textContent).toContain('404');
    expect(callsCell?.textContent).toContain('成功 400 · 失败 4');

    const btn30d = host.findFirst((el) => el.getAttribute('data-stats-range') === '30d');
    await act(async () => {
      btn30d?.click();
      await Promise.resolve();
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(requestedPaths).toContain('/stats/overview?range=30d');
    expect(callsCell?.textContent).toContain('1038');

    // Switch chart style to sharp line
    const lineBtn = host.findFirst((el) => el.getAttribute('data-chart-style') === 'line');
    await act(async () => {
      lineBtn?.click();
      await Promise.resolve();
    });
    expect(lineBtn?.getAttribute('aria-pressed')).toBe('true');

    // Switch leaderboard dimensions: server -> tool -> client, and click server row
    const serverRow = host.findFirst(
      (el) => el.getAttribute('data-leaderboard-row') === 'openviking',
    );
    expect(serverRow).not.toBeNull();
    await act(async () => {
      serverRow?.click();
      await Promise.resolve();
    });
    expect(onOpenUpstream).toHaveBeenCalledWith('global', 'openviking');

    const toolDimBtn = host.findFirst((el) => el.getAttribute('data-leaderboard-dim') === 'tool');
    await act(async () => {
      toolDimBtn?.click();
      await Promise.resolve();
    });
    expect(
      host.findFirst((el) => el.getAttribute('data-leaderboard-row') === 'openviking.read'),
    ).not.toBeNull();

    const clientDimBtn = host.findFirst(
      (el) => el.getAttribute('data-leaderboard-dim') === 'client',
    );
    await act(async () => {
      clientDimBtn?.click();
      await Promise.resolve();
    });
    expect(
      host.findFirst((el) => el.getAttribute('data-leaderboard-row') === 'Antigravity'),
    ).not.toBeNull();

    // Switch back to Live Routing tab cleanly
    await act(async () => {
      routeTab?.click();
      await Promise.resolve();
    });
    expect(routeTab?.getAttribute('aria-selected')).toBe('true');
    expect(
      host.findFirst((el) => el.getAttribute('data-testid') === 'mock-route-topology'),
    ).not.toBeNull();
  });

  it('renders clean empty states when calls and MCP tokens are zero and hides empty prompts', async () => {
    vi.spyOn(api, 'apiRequest').mockImplementation(async (path: string) => {
      if (path.startsWith('/stats/overview')) {
        return {
          range: '24h',
          buckets: Array.from({ length: 24 }, (_, i) => ({
            key: `2026-12-14T${String(i).padStart(2, '0')}`,
            label: `${String(i).padStart(2, '0')}:00`,
            ok: 0,
            error: 0,
          })),
          totals: { calls: 0, ok: 0, error: 0, successRate: 100, todayCalls: 0 },
          topServers: [],
          topTools: [],
          topClients: [],
          contextBreakdown: { totalTokens: 0, servers: [] },
          idleServers: [],
        } satisfies OverviewStatsResponse;
      }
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
      if (path === '/skills/installed') {
        return { clients: [] };
      }
      return { clients: [], live: [], history: [] };
    });

    const overview = makeEmptyOverview({
      tokenSummary: { globalEnabledTokens: 0, projectEnabledTokens: 0, totalEnabledTokens: 0 },
    });
    const upstreams = [
      makeUpstreamSummary({
        name: 'empty-svc',
        enabled: true,
        exposedTools: 0,
        estimatedTokens: 0,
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
              onRefresh={() => {}}
              onNavigateTab={() => {}}
              onOpenUpstream={() => {}}
            />
          </Provider>
        </ThemeProvider>
      </LocaleProvider>,
    );

    await render();

    expect(host.findFirst((el) => el.hasAttribute('data-overview-chart-empty'))).not.toBeNull();
    expect(
      host.findFirst((el) => el.hasAttribute('data-overview-leaderboard-empty')),
    ).not.toBeNull();
    expect(host.findFirst((el) => el.hasAttribute('data-overview-capacity-empty'))).not.toBeNull();
    expect(host.findFirst((el) => el.hasAttribute('data-overview-actionable-prompts'))).toBeNull();
  });
});
