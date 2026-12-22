import { act, type ComponentType, createElement, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TooltipProvider } from '@/components/motion/tooltip';
import {
  buildResourceUsageSummary,
  COLLAPSED_POPOVER_WIDTH_PX,
  COLLAPSED_REFRESH_INTERVAL_MS,
  computeResourcePopoverLayout,
  getMemoryUsageToneClasses,
  POPOVER_REFRESH_INTERVAL_MS,
  SidebarResourceUsage,
} from '@/components/sidebar-resource-usage';
import type { OverviewResponse, UpstreamSummary } from '@/lib/api';
import * as api from '@/lib/api';
import { ThemeProvider } from '@/lib/theme';
import { installMiniDom } from '@/test-utils/mini-dom';

const Provider = TooltipProvider as ComponentType<{ delay?: number; children?: ReactNode }>;

function makeUpstream(overrides: Partial<UpstreamSummary> = {}): UpstreamSummary {
  const scope = overrides.scope ?? 'global';
  const projectScope =
    overrides.projectScope ??
    (scope !== 'global'
      ? { mode: 'selected' as const, projects: [scope] }
      : { mode: 'all' as const, projects: [] });
  return {
    serviceId: `${scope}/${overrides.name ?? 'svc'}`,
    scope,
    name: 'svc',
    title: null,
    description: null,
    icon: null,
    transport: 'stdio',
    share: 'global',
    enabled: true,
    managed: false,
    sleepPolicy: 'on_demand',
    idleSleepSec: 300,
    status: 'running',
    health: 'running',
    lifecycle: {
      state: 'running',
      managed: false,
      sleepPolicy: 'on_demand',
      idleSleepSec: 300,
      pid: 1234,
      containerName: null,
      memoryBytes: 64 * 1024 * 1024,
      lastActiveAt: null,
      startedAt: null,
      restartCount: 0,
      lastError: null,
    },
    exposedTools: 4,
    totalTools: 4,
    estimatedTokens: 1200,
    originalEstimatedTokens: 1200,
    runningInstances: 1,
    calls7d: 0,
    failed7d: 0,
    agents: {},
    projectScope,
    definition: {
      transport: 'stdio',
      enabled: true,
      command: 'node',
      args: ['server.js'],
    },
    ...overrides,
  };
}

function makeOverview(overrides: Partial<OverviewResponse> = {}): OverviewResponse {
  return {
    listen: '127.0.0.1:18765',
    mcpBaseUrl: 'http://127.0.0.1:18765/gateway',
    closeToTray: true,
    freezeSessionTools: false,
    frozenPendingSessions: 0,
    onDemandToolDiscovery: false,
    selfMemoryBytes: 80 * 1024 * 1024,
    entryTokenCount: 0,
    entryTokens: [],
    activeClients: [],
    activeProjectIds: [],
    servers: [],
    tokenSummary: {
      globalEnabledTokens: 0,
      projectEnabledTokens: 0,
      totalEnabledTokens: 0,
    },
    recentCall: null,
    global: { upstreamCount: 0, defaultToolCount: 0, toolsByAgent: {} },
    projects: [
      {
        id: 'proj-alpha',
        name: 'Alpha 工程',
        root: 'D:/Projects/alpha',
        rootExists: true,
        color: '#2ead94',
        note: null,
        upstreamCount: 1,
        toolCount: 2,
        onlineSessions: 0,
        toolsByAgent: {},
      },
    ],
    onlineSessions: 0,
    runningInstances: 0,
    callsToday: { total: 0, failed: 0 },
    callsLast7Days: { total: 0, failed: 0 },
    pending: {
      compatibilityNotices: [],
      reloadErrors: [],
      unregisteredProjects: [],
      unmappedClientInfos: [],
      failedInstances: [],
      unprobedUpstreams: [],
    },
    ...overrides,
  };
}

describe('buildResourceUsageSummary', () => {
  it('sums self memory and running managed/stdio children sorted by memory desc', () => {
    const overview = makeOverview({ selfMemoryBytes: 90 * 1024 * 1024 });
    const upstreams: UpstreamSummary[] = [
      makeUpstream({
        name: 'small-stdio',
        title: 'Small STDIO',
        lifecycle: {
          state: 'running',
          managed: false,
          sleepPolicy: 'on_demand',
          idleSleepSec: 300,
          pid: 101,
          containerName: null,
          memoryBytes: 40 * 1024 * 1024,
          lastActiveAt: null,
          startedAt: null,
          restartCount: 0,
          lastError: null,
        },
      }),
      makeUpstream({
        scope: 'proj-alpha',
        name: 'big-managed',
        title: 'Big Managed',
        transport: 'http',
        managed: true,
        status: 'starting',
        lifecycle: {
          state: 'starting',
          managed: true,
          sleepPolicy: 'on_demand',
          idleSleepSec: 300,
          pid: null,
          containerName: 'zevan-alpha-mcp',
          memoryBytes: 120 * 1024 * 1024,
          lastActiveAt: null,
          startedAt: null,
          restartCount: 0,
          lastError: null,
        },
        definition: {
          transport: 'http',
          enabled: true,
          url: 'http://127.0.0.1:9100/mcp',
          managed: { enabled: true, runtime: 'docker' },
        },
      }),
      makeUpstream({
        name: 'no-mem-stdio',
        lifecycle: {
          state: 'running',
          managed: false,
          sleepPolicy: 'on_demand',
          idleSleepSec: 300,
          pid: 202,
          containerName: null,
          memoryBytes: null,
          lastActiveAt: null,
          startedAt: null,
          restartCount: 0,
          lastError: null,
        },
      }),
      // Ignore sleeping, disabled, and unmanaged remote HTTP services
      makeUpstream({
        name: 'sleeping-stdio',
        status: 'sleeping',
        lifecycle: {
          state: 'sleeping',
          managed: false,
          sleepPolicy: 'on_demand',
          idleSleepSec: 300,
          pid: null,
          containerName: null,
          memoryBytes: 50 * 1024 * 1024,
          lastActiveAt: null,
          startedAt: null,
          restartCount: 0,
          lastError: null,
        },
      }),
      makeUpstream({
        name: 'remote-http',
        transport: 'http',
        managed: false,
        status: 'running',
        definition: { transport: 'http', enabled: true, url: 'https://example.com/mcp' },
      }),
      makeUpstream({
        name: 'disabled-stdio',
        enabled: false,
      }),
    ];

    const res = buildResourceUsageSummary(overview, upstreams);
    expect(res.selfMemoryBytes).toBe(90 * 1024 * 1024);
    expect(res.children.map((c) => c.name)).toEqual(['big-managed', 'small-stdio', 'no-mem-stdio']);
    expect(res.children[0].projectName).toBe('Alpha 工程');
    expect(res.children[0].containerName).toBe('zevan-alpha-mcp');
    expect(res.children[0].starting).toBe(true);
    expect(res.totalMemoryBytes).toBe((90 + 120 + 40) * 1024 * 1024);
  });

  it('returns null totalMemoryBytes only when neither self nor any child has memory sampled', () => {
    const emptyOverview = makeOverview({ selfMemoryBytes: null });
    expect(buildResourceUsageSummary(emptyOverview, []).totalMemoryBytes).toBeNull();

    const selfOnly = makeOverview({ selfMemoryBytes: 64 * 1024 * 1024 });
    const res = buildResourceUsageSummary(selfOnly, []);
    expect(res.children).toHaveLength(0);
    expect(res.totalMemoryBytes).toBe(64 * 1024 * 1024);
  });

  it('matches live runtime memory snapshots strictly by scope/name without cross-scope summing', () => {
    const overview = makeOverview({ selfMemoryBytes: 60 * 1024 * 1024 });
    const upstreams = [
      makeUpstream({ name: 'svc-a' }),
      makeUpstream({
        scope: 'proj-alpha',
        name: 'svc-b',
        projectScope: { mode: 'selected', projects: ['proj-alpha'] },
      }),
      makeUpstream({
        scope: 'global',
        name: 'shared-name',
        lifecycle: {
          state: 'running',
          managed: false,
          sleepPolicy: 'on_demand',
          idleSleepSec: 300,
          pid: 303,
          containerName: null,
          memoryBytes: 12 * 1024 * 1024,
          lastActiveAt: null,
          startedAt: null,
          restartCount: 0,
          lastError: null,
        },
      }),
    ];
    const res = buildResourceUsageSummary(overview, upstreams, {
      selfMemoryBytes: 95 * 1024 * 1024,
      services: [
        { scope: 'global', name: 'svc-a', memoryBytes: 30 * 1024 * 1024 },
        { scope: 'proj-alpha', name: 'svc-b', memoryBytes: 150 * 1024 * 1024 },
        { scope: 'other-proj', name: 'shared-name', memoryBytes: 200 * 1024 * 1024 },
      ],
    });
    expect(res.selfMemoryBytes).toBe(95 * 1024 * 1024);
    expect(res.children.map((c) => c.name)).toEqual(['svc-b', 'svc-a', 'shared-name']);
    expect(res.children[0].projectName).toBe('Alpha 工程');
    // Unmatched scope must NOT leak into global/shared-name; falls back to upstream lifecycle memory
    expect(res.children[2].memoryBytes).toBe(12 * 1024 * 1024);
    expect(res.totalMemoryBytes).toBe((95 + 150 + 30 + 12) * 1024 * 1024);
  });

  it('maps memory usage levels to palette-independent brand teal, amber, rose and neutral tone classes', () => {
    expect(getMemoryUsageToneClasses('normal')).toEqual({
      textClass: 'text-[#0e8a7c] dark:text-[#2de0ca]',
      dotClass: 'bg-[#19c5b1]',
    });
    expect(getMemoryUsageToneClasses('warn')).toEqual({
      textClass: 'text-amber-600 dark:text-amber-400',
      dotClass: 'bg-amber-500',
    });
    expect(getMemoryUsageToneClasses('high')).toEqual({
      textClass: 'text-rose-600 dark:text-rose-400',
      dotClass: 'bg-rose-500',
    });
    expect(getMemoryUsageToneClasses('unknown')).toEqual({
      textClass: 'text-ink-3',
      dotClass: 'bg-ink-3/55',
    });
  });

  it('locks expanded resource popover inside sidebar bounds and pops right when collapsed', () => {
    const viewport = { width: 1280, height: 800 };
    const expandedRect = { left: 8, top: 690, right: 208, bottom: 720, width: 200, height: 30 };
    const expanded = computeResourcePopoverLayout(expandedRect, viewport, false);
    expect(expanded.left).toBe(8);
    expect(expanded.width).toBe(200);
    expect(expanded.left + expanded.width).toBe(expandedRect.right);
    expect(expanded.bottom).toBe(800 - 690 + 8);
    expect(expanded.transformOrigin).toBe('bottom left');

    const oversizedRect = { left: 8, top: 690, right: 268, bottom: 720, width: 260, height: 30 };
    const clampedExpanded = computeResourcePopoverLayout(oversizedRect, viewport, false);
    expect(clampedExpanded.width).toBe(216);

    const collapsedRect = { left: 10, top: 690, right: 46, bottom: 722, width: 36, height: 32 };
    const collapsed = computeResourcePopoverLayout(collapsedRect, viewport, true);
    expect(collapsed.left).toBe(collapsedRect.right + 8);
    expect(collapsed.width).toBe(COLLAPSED_POPOVER_WIDTH_PX);
    expect(collapsed.bottom).toBe(800 - 722);
    expect(collapsed.transformOrigin).toBe('bottom left');
  });

  it('tracks Compose project metadata in resource usage children', () => {
    const composeSvc = makeUpstream({
      name: 'demo-compose',
      transport: 'http',
      managed: true,
      lifecycle: {
        state: 'running',
        managed: true,
        sleepPolicy: 'on_demand',
        idleSleepSec: 600,
        pid: null,
        containerName: null,
        composeProject: 'demo-stack',
        composeContainerCount: 2,
        memoryBytes: 210 * 1024 * 1024,
        lastActiveAt: null,
        startedAt: null,
        restartCount: 0,
        lastError: null,
      },
      definition: {
        transport: 'http',
        enabled: true,
        url: 'http://127.0.0.1:18080/mcp',
        managed: {
          enabled: true,
          runtime: 'docker',
          docker: { mode: 'compose', composeFiles: ['D:/Services/demo/compose.yml'] },
        },
      },
    });
    const res = buildResourceUsageSummary(makeOverview({ selfMemoryBytes: 50 * 1024 * 1024 }), [
      composeSvc,
    ]);
    expect(res.children[0].isCompose).toBe(true);
    expect(res.children[0].composeProject).toBe('demo-stack');
    expect(res.totalMemoryBytes).toBe(260 * 1024 * 1024);
  });

  it('uses explicit locale argument for tie-breaking child display name collation', () => {
    const upstreams = [
      makeUpstream({ name: 'z-svc', title: 'z-service' }),
      makeUpstream({ name: 'a-svc', title: 'ä-service' }),
    ];
    const res = buildResourceUsageSummary(makeOverview(), upstreams, null, 'de');
    const expected = ['z-service', 'ä-service'].sort((a, b) => a.localeCompare(b, 'de'));
    expect(res.children.map((c) => c.displayName)).toEqual(expected);
  });
});

describe('SidebarResourceUsage polling cadence and visibility lifecycle', () => {
  let teardownDom: (() => void) | null = null;

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    teardownDom?.();
    teardownDom = null;
  });

  it('polls every 15s collapsed, 5s expanded, pauses on hidden, and resumes immediately on visible', async () => {
    vi.useFakeTimers();
    const env = installMiniDom({ rafMode: 'manual', canvasContext: false });
    teardownDom = env.cleanup;

    let callSeq = 0;
    const fetchSpy = vi.spyOn(api, 'fetchRuntimeMemory').mockImplementation(async () => {
      callSeq += 1;
      return {
        selfMemoryBytes: (100 + callSeq * 10) * 1024 * 1024,
        services: [{ scope: 'global', name: 'svc', memoryBytes: 50 * 1024 * 1024 }],
      };
    });

    const container = env.doc.createElement('div');
    env.doc.body.appendChild(container);
    const root = createRoot(container as unknown as HTMLElement);
    const overview = makeOverview({ selfMemoryBytes: 80 * 1024 * 1024 });
    const upstreams = [makeUpstream()];

    await act(async () => {
      root.render(
        createElement(
          ThemeProvider,
          null,
          createElement(
            Provider,
            { delay: 0 },
            createElement(SidebarResourceUsage, {
              overview,
              upstreams,
              collapsed: false,
              onOpenUpstream: () => {},
              onRefresh: () => {},
            }),
          ),
        ),
      );
      await Promise.resolve();
    });

    // Collapsed mount skips redundant immediate fetch; refreshes after 15s and updates collapsed reading
    expect(fetchSpy).toHaveBeenCalledTimes(0);
    expect(container.textContent).toContain('144 MB');

    await act(async () => {
      await vi.advanceTimersByTimeAsync(COLLAPSED_REFRESH_INTERVAL_MS - 1);
    });
    expect(fetchSpy).toHaveBeenCalledTimes(0);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain('160 MB');

    // Opening popover fetches immediately and switches to 5s polling
    const triggerBtn = container.findFirst((el) => el.tagName === 'BUTTON');
    await act(async () => {
      triggerBtn?.click();
      await Promise.resolve();
    });
    expect(fetchSpy).toHaveBeenCalledTimes(2);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(POPOVER_REFRESH_INTERVAL_MS);
    });
    expect(fetchSpy).toHaveBeenCalledTimes(3);

    // Closing popover keeps latest liveMemory (180 MB) and reverts to 15s interval
    await act(async () => {
      triggerBtn?.click();
      await Promise.resolve();
    });
    expect(container.textContent).toContain('180 MB');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(POPOVER_REFRESH_INTERVAL_MS * 2);
    });
    expect(fetchSpy).toHaveBeenCalledTimes(3);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(POPOVER_REFRESH_INTERVAL_MS);
    });
    expect(fetchSpy).toHaveBeenCalledTimes(4);

    // Hiding window pauses polling immediately (0 calls over 60s); returning fetches once and resumes 15s polling
    await act(async () => {
      env.doc.dispatchVisibility(true);
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(fetchSpy).toHaveBeenCalledTimes(4);

    await act(async () => {
      env.doc.dispatchVisibility(false);
      await Promise.resolve();
    });
    expect(fetchSpy).toHaveBeenCalledTimes(5);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(COLLAPSED_REFRESH_INTERVAL_MS);
    });
    expect(fetchSpy).toHaveBeenCalledTimes(6);

    // Stop background polling and clear liveMemory when signed out or overview is empty
    await act(async () => {
      root.render(
        createElement(
          ThemeProvider,
          null,
          createElement(
            Provider,
            { delay: 0 },
            createElement(SidebarResourceUsage, {
              overview: null,
              upstreams: [],
              collapsed: false,
              onOpenUpstream: () => {},
              onRefresh: () => {},
            }),
          ),
        ),
      );
      await Promise.resolve();
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(COLLAPSED_REFRESH_INTERVAL_MS * 2);
    });
    expect(fetchSpy).toHaveBeenCalledTimes(6);

    // Unmounting thoroughly cleans up timers and listeners
    await act(async () => {
      root.unmount();
      await Promise.resolve();
    });
    expect(env.visibilityListenerCount()).toBe(0);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(fetchSpy).toHaveBeenCalledTimes(6);
  });

  it('switches total (<256/256/512 MB) and per-process (<128/128/256 MB) colors independently of UI palette', async () => {
    const env = installMiniDom({ rafMode: 'manual', canvasContext: false });
    teardownDom = env.cleanup;
    const container = env.doc.createElement('div');
    env.doc.body.appendChild(container);
    const root = createRoot(container as unknown as HTMLElement);
    const base = makeUpstream().lifecycle;
    const renderUsage = async (selfMb: number, childMb: number, collapsed = false) => {
      await act(async () => {
        const up = base
          ? makeUpstream({ lifecycle: { ...base, memoryBytes: childMb * 1024 * 1024 } })
          : makeUpstream();
        const node = createElement(SidebarResourceUsage, {
          overview: makeOverview({ selfMemoryBytes: selfMb * 1024 * 1024 }),
          upstreams: [up],
          collapsed,
          onOpenUpstream: () => {},
          onRefresh: () => {},
          onRefreshUsage: () => {},
        });
        root.render(
          createElement(ThemeProvider, null, createElement(Provider, { delay: 0 }, node)),
        );
        await Promise.resolve();
      });
    };
    const findMem = (scope: typeof container | null, text: string, excludeBold = false) =>
      scope?.findFirst(
        (el) =>
          el.className.includes('font-mono') &&
          (!excludeBold || !el.className.includes('font-semibold')) &&
          el.textContent === text,
      )?.className;
    try {
      const cases: Array<[number, number, string, string]> = [
        [127, 128, 'bg-[#19c5b1]', 'text-[#0e8a7c] dark:text-[#2de0ca]'],
        [128, 128, 'bg-amber-500', 'text-amber-600 dark:text-amber-400'],
        [256, 256, 'bg-rose-500', 'text-rose-600 dark:text-rose-400'],
      ];
      for (const [selfMb, childMb, dotCls, textCls] of cases) {
        await renderUsage(selfMb, childMb, false);
        const cls = findMem(container, `${selfMb + childMb} MB`);
        expect(cls).toContain(textCls);
        expect(cls).not.toContain('--zv-accent-text');
        expect(container.findFirst((el) => el.className.includes(dotCls))).not.toBeNull();
        await renderUsage(selfMb, childMb, true);
        expect(container.findFirst((el) => el.className.includes(dotCls))).not.toBeNull();
      }
      await renderUsage(127, 128, false);
      await act(async () => {
        container.findFirst((el) => el.tagName === 'BUTTON')?.click();
        await Promise.resolve();
      });
      const dlg = () => env.doc.body.findFirst((el) => el.getAttribute('role') === 'dialog');
      expect(findMem(dlg(), '127 MB')).toContain('text-[#0e8a7c] dark:text-[#2de0ca]');
      expect(findMem(dlg(), '128 MB')).toContain('text-amber-600 dark:text-amber-400');
      await renderUsage(256, 0, false);
      expect(findMem(container, '256 MB')).toContain('text-amber-600 dark:text-amber-400');
      expect(findMem(dlg(), '256 MB', true)).toContain('text-rose-600 dark:text-rose-400');
    } finally {
      await act(async () => {
        root.unmount();
        await Promise.resolve();
      });
    }
  });
});
