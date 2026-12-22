import { act, type ComponentType, createElement, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TooltipProvider } from '@/components/motion/tooltip';
import * as api from '@/lib/api';
import { LocaleProvider } from '@/lib/i18n';
import {
  computeOverviewUnimportedLocalCount,
  OVERVIEW_SKILL_SUMMARY_CACHE_KEY,
  type OverviewStatsResponse,
} from '@/lib/overview-stats-api';
import { clearPageCache, readPageCache } from '@/lib/page-cache';
import type { ClientInstalledViewDto, ScannedInstalledEntryDto } from '@/lib/skills-api';
import { ThemeProvider } from '@/lib/theme';
import { OverviewPage } from '@/pages/overview-page';
import { makeEmptyOverview, makeUpstreamSummary } from '@/test-utils/fixtures';
import { installMiniDom } from '@/test-utils/mini-dom';

vi.mock('@/components/route-topology', () => ({
  RouteTopology: () => createElement('div', { 'data-testid': 'mock-route-topology' }),
}));

const Provider = TooltipProvider as ComponentType<{ delay?: number; children?: ReactNode }>;

function makeEntry(overrides: Partial<ScannedInstalledEntryDto> = {}): ScannedInstalledEntryDto {
  const dirName = overrides.dirName ?? 'demo-skill';
  const targetId = overrides.targetId ?? 'cursor';
  return {
    dirName,
    displayName: overrides.displayName ?? dirName,
    description: 'desc',
    targetKind: targetId === 'shared' ? 'shared' : 'client',
    targetId,
    targetClientId: '',
    targetName: targetId,
    iconId: targetId,
    path: `/mock/${targetId}/${dirName}`,
    canonicalPath: `/mock/real/${dirName}`,
    isLink: false,
    linkTarget: null,
    isDanglingLink: false,
    contentHash: overrides.contentHash ?? `hash-${dirName}`,
    fileCount: 2,
    totalBytes: 256,
    mtimeSecs: 1700000000,
    isManaged: overrides.isManaged ?? false,
    installId: null,
    installMode: null,
    librarySkillId: overrides.librarySkillId ?? null,
    librarySkillNote: null,
    libraryMatchesContent: overrides.libraryMatchesContent ?? null,
    status: overrides.status ?? (overrides.isManaged ? 'ok' : 'unmanaged'),
    hasLibraryConflict: false,
    gitExcluded: false,
    warnings: [],
    ...overrides,
  };
}

function makeClientView(
  targetId: string,
  entries: ScannedInstalledEntryDto[],
): ClientInstalledViewDto {
  return {
    targetId,
    targetKind: targetId === 'shared' ? 'shared' : 'client',
    displayName: targetId,
    iconId: targetId,
    rootDir: `/mock/${targetId}`,
    entries,
  };
}

describe('Overview skills cache, deduplicated unimported count, and header polish', () => {
  let teardown: (() => void) | null = null;

  afterEach(() => {
    clearPageCache();
    vi.restoreAllMocks();
    teardown?.();
    teardown = null;
  });

  it('deduplicates multi-client copies and matches LocalSkillsView when 0 unimported', () => {
    const clients: ClientInstalledViewDto[] = [
      makeClientView('shared', [
        makeEntry({
          dirName: 'alpha',
          targetId: 'shared',
          isManaged: true,
          librarySkillId: 'lib-alpha',
          libraryMatchesContent: true,
          status: 'ok',
          contentHash: 'h-alpha',
        }),
      ]),
      makeClientView('cursor', [
        makeEntry({
          dirName: 'alpha',
          targetId: 'cursor',
          isManaged: false,
          libraryMatchesContent: true,
          status: 'unmanaged',
          contentHash: 'h-alpha',
        }),
        makeEntry({
          dirName: 'broken-dangling',
          targetId: 'cursor',
          isManaged: false,
          isDanglingLink: true,
          status: 'broken',
        }),
      ]),
    ];

    expect(computeOverviewUnimportedLocalCount(clients)).toBe(0);

    // One genuine unimported skill duplicated across two clients counts as 1
    clients.push(
      makeClientView('codex', [
        makeEntry({ dirName: 'fresh-skill', targetId: 'codex', contentHash: 'h-fresh' }),
      ]),
      makeClientView('opencode', [
        makeEntry({ dirName: 'fresh-skill', targetId: 'opencode', contentHash: 'h-fresh' }),
      ]),
    );
    expect(computeOverviewUnimportedLocalCount(clients)).toBe(1);
  });

  it('renders cached skillSummary on remount without flashing dash, removes + Add Service, and applies soft active tab & min-w-0 cells', async () => {
    let holdSkillFetch = false;
    const emptyStats: OverviewStatsResponse = {
      range: '24h',
      buckets: [],
      totals: { calls: 12, ok: 12, error: 0, successRate: 100, todayCalls: 12 },
      topServers: [],
      topTools: [],
      topClients: [],
      contextBreakdown: { totalTokens: 147000, servers: [] },
      idleServers: [],
    };

    vi.spyOn(api, 'apiRequest').mockImplementation(async (path: string) => {
      if (path.startsWith('/stats/overview')) return emptyStats;
      if (path === '/skills' || path === '/skills/installed') {
        if (holdSkillFetch) {
          return new Promise(() => {});
        }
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
                description: 'Demo',
                sourceType: 'git',
                hasUpstreamUpdate: false,
                contentHash: 'h-alpha',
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
        return {
          clients: [
            makeClientView('shared', [
              makeEntry({
                dirName: 'alpha',
                targetId: 'shared',
                isManaged: true,
                librarySkillId: 's1',
                libraryMatchesContent: true,
                status: 'ok',
              }),
            ]),
          ],
        };
      }
      return { clients: [], live: [], history: [] };
    });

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

    const overview = makeEmptyOverview({
      tokenSummary: {
        globalEnabledTokens: 60500,
        projectEnabledTokens: 86500,
        totalEnabledTokens: 147000,
      },
    });
    const upstreams = [
      makeUpstreamSummary({
        name: 'openviking',
        enabled: true,
        status: 'running',
        health: 'running',
        exposedTools: 20,
        estimatedTokens: 60500,
        projectScope: { mode: 'all', projects: [] },
      }),
    ];

    const renderPage = () => (
      <LocaleProvider initialLocale="zh-CN" initialPreference="zh-CN" persist={false}>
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
      </LocaleProvider>
    );

    await act(async () => {
      root.render(renderPage());
      await Promise.resolve();
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });

    expect(readPageCache(OVERVIEW_SKILL_SUMMARY_CACHE_KEY)).toEqual({
      libraryCount: 1,
      updatableCount: 0,
      unimportedCount: 0,
      sharedCount: 1,
    });
    expect(host.findFirst((el) => el.hasAttribute('data-overview-actionable-prompts'))).toBeNull();
    expect(host.textContent).not.toContain('添加服务');

    const routeTab = host.findFirst((el) => el.getAttribute('data-overview-tab') === 'route');
    expect(routeTab?.className).toContain('bg-transparent');
    expect(routeTab?.className).toContain('font-semibold');
    expect(
      routeTab?.findFirst((el) => el.getAttribute('data-tab-indicator') === 'active'),
    ).not.toBeNull();

    const statsTab = host.findFirst((el) => el.getAttribute('data-overview-tab') === 'stats');
    await act(async () => {
      statsTab?.click();
      await Promise.resolve();
    });
    expect(statsTab?.getAttribute('aria-selected')).toBe('true');
    expect(
      statsTab?.findFirst((el) => el.getAttribute('data-tab-indicator') === 'active'),
    ).not.toBeNull();

    const cells = host.findAll((el) => el.hasAttribute('data-telemetry-cell'));
    expect(cells).toHaveLength(4);
    for (const cell of cells) {
      expect(cell.className).toContain('min-w-0');
    }

    // Unmount and remount while background skill fetches stay pending: frame 1 shows cached count, never '—'
    holdSkillFetch = true;
    await act(async () => {
      root.render(null);
      await Promise.resolve();
    });
    await act(async () => {
      root.render(renderPage());
      await Promise.resolve();
    });

    const skillsCell = host.findFirst((el) => el.getAttribute('data-telemetry-cell') === 'skills');
    expect(skillsCell?.textContent).toContain('1');
    expect(skillsCell?.textContent).not.toContain('—');
  });

  it('decouples call_finished stats reloads from skills_changed skill scans', async () => {
    vi.useFakeTimers();
    const listeners = new Set<(ev: api.GatewayEvent) => void>();
    const onSubscribeGatewayEvent = (listener: (ev: api.GatewayEvent) => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    };

    const statsPayload: OverviewStatsResponse = {
      range: '24h',
      buckets: [],
      totals: { calls: 1, ok: 1, error: 0, successRate: 100, todayCalls: 1 },
      topServers: [],
      topTools: [],
      topClients: [],
      contextBreakdown: { totalTokens: 0, servers: [] },
      idleServers: [],
    };
    let statsFetches = 0;
    let skillFetches = 0;

    vi.spyOn(api, 'apiRequest').mockImplementation(async (path) => {
      if (path.startsWith('/stats/overview')) {
        statsFetches += 1;
        return statsPayload;
      }
      if (path === '/skills') {
        skillFetches += 1;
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

    const dom = installMiniDom({ rafMode: 'noop', matchMediaDefault: true, canvasContext: false });
    const host = dom.doc.createElement('div');
    dom.doc.body.appendChild(host);
    const root = createRoot(host as unknown as Element);
    let mounted = true;
    teardown = () => {
      vi.useRealTimers();
      if (mounted) {
        mounted = false;
        act(() => root.unmount());
      }
      dom.cleanup();
    };

    await act(async () => {
      root.render(
        <LocaleProvider initialLocale="zh-CN" initialPreference="zh-CN" persist={false}>
          <ThemeProvider>
            <Provider delay={0}>
              <OverviewPage
                data={makeEmptyOverview()}
                upstreams={[makeUpstreamSummary({ name: 'demo' })]}
                onRefresh={() => {}}
                onNavigateTab={() => {}}
                onOpenUpstream={() => {}}
                onSubscribeGatewayEvent={onSubscribeGatewayEvent}
              />
            </Provider>
          </ThemeProvider>
        </LocaleProvider>,
      );
      await vi.advanceTimersByTimeAsync(50);
    });

    expect(statsFetches).toBe(1);
    expect(skillFetches).toBe(1);

    // call_finished refreshes telemetry stats only, without re-scanning skills on disk
    await act(async () => {
      for (const fn of listeners) fn({ type: 'call_finished' } as api.GatewayEvent);
      await vi.advanceTimersByTimeAsync(650);
    });
    expect(statsFetches).toBe(2);
    expect(skillFetches).toBe(1);

    // skills_changed refreshes skill summary only, without re-querying overview stats
    await act(async () => {
      for (const fn of listeners) fn({ type: 'skills_changed' } as api.GatewayEvent);
      await vi.advanceTimersByTimeAsync(650);
    });
    expect(statsFetches).toBe(2);
    expect(skillFetches).toBe(2);
  });
});
