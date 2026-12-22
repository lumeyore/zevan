import { act, type ComponentType, createElement, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TooltipProvider } from '@/components/motion/tooltip';
import { OverviewContextUsagePopover } from '@/components/overview-context-popover';
import { LocaleProvider } from '@/lib/i18n';
import { openLayer } from '@/lib/layers';
import { ThemeProvider } from '@/lib/theme';
import { OverviewPage } from '@/pages/overview-page';
import { makeEmptyOverview, makeProjectSummary, makeUpstreamSummary } from '@/test-utils/fixtures';
import { installMiniDom, type MiniElement } from '@/test-utils/mini-dom';

vi.mock('@/components/route-topology', () => ({
  RouteTopology: () => createElement('div', { 'data-testid': 'mock-route-topology' }),
}));

vi.mock('@/components/ui/overlays', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/ui/overlays')>();
  return {
    ...actual,
    Dialog: ({ open, children }: { open: boolean; children?: ReactNode }) =>
      open ? createElement('div', { 'data-testid': 'mock-overview-dialog' }, children) : null,
    DialogContent: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
    DialogHeader: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
    DialogTitle: ({ children }: { children?: ReactNode }) => createElement('h2', null, children),
    DialogDescription: ({ children }: { children?: ReactNode }) =>
      createElement('p', null, children),
    DialogFooter: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
  };
});

function setReactInputValue(el: MiniElement | null, value: string) {
  expect(el).not.toBeNull();
  const propsKey = Object.keys(el ?? {}).find((k) => k.startsWith('__reactProps$'));
  const props = (
    el as unknown as Record<string, { onChange?: (ev: { target: { value: string } }) => void }>
  )[propsKey as string];
  props.onChange?.({ target: { value } });
}

const Provider = TooltipProvider as ComponentType<{ delay?: number; children?: ReactNode }>;

describe('OverviewPage project tag chips in Managed Services and Context Usage popover', () => {
  let teardown: (() => void) | null = null;

  afterEach(() => {
    vi.restoreAllMocks();
    teardown?.();
    teardown = null;
  });

  it('renders Line-2 bordered project chips with +N overflow instead of inline double dots', async () => {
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

    const projects = [
      {
        ...makeProjectSummary({ id: 'alpha', name: 'Alpha', color: '#2CAF42' }),
        toolCount: 0,
        toolsByAgent: {},
      },
      {
        ...makeProjectSummary({ id: 'beta', name: 'demo-workspace', color: '#3226B5' }),
        toolCount: 0,
        toolsByAgent: {},
      },
      {
        ...makeProjectSummary({ id: 'gamma', name: 'Gamma', color: '#16A8C5' }),
        toolCount: 0,
        toolsByAgent: {},
      },
      {
        ...makeProjectSummary({ id: 'delta', name: 'Delta', color: '#D36E09' }),
        toolCount: 0,
        toolsByAgent: {},
      },
    ];
    const upstreams = [
      makeUpstreamSummary({
        name: 'svc-search',
        title: 'Search Service',
        enabled: true,
        status: 'running',
        health: 'running',
        exposedTools: 10,
        estimatedTokens: 3200,
        projectScope: { mode: 'all', projects: [] },
      }),
      makeUpstreamSummary({
        name: 'svc-query',
        title: 'Query Service',
        enabled: true,
        status: 'standby',
        health: 'ready',
        exposedTools: 6,
        estimatedTokens: 1800,
        projectScope: { mode: 'selected', projects: ['alpha', 'beta', 'gamma', 'delta'] },
      }),
      makeUpstreamSummary({
        name: 'svc-unbound',
        title: 'Unbound Service',
        enabled: true,
        status: 'standby',
        health: 'unprobed',
        exposedTools: 0,
        estimatedTokens: 0,
        projectScope: { mode: 'unassigned', projects: [] },
      }),
    ];
    const overview = makeEmptyOverview({
      projects,
      onlineSessions: 3,
      activeClients: [
        {
          id: 'client-1',
          name: 'Claude Code',
          color: '#3226B5',
          scopes: [],
          status: 'online',
          online: true,
          accessibleServerKeys: [],
        },
      ],
      tokenSummary: {
        globalEnabledTokens: 3200,
        projectEnabledTokens: 1800,
        totalEnabledTokens: 5000,
      },
    });

    await act(async () => {
      root.render(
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
      await Promise.resolve();
    });

    // Full-bleed frosted-porcelain canvas shell, frameless 36px underline tab bar, and equal-height hairline 2-col cards
    const layoutRoot = host.findFirst(
      (el) => el.getAttribute('data-overview-layout') === 'top-tabs',
    );
    expect(layoutRoot?.className).toContain('flex');
    expect(layoutRoot?.className).toContain('h-full');
    expect(layoutRoot?.className).toContain('min-h-0');
    expect(layoutRoot?.className).toContain('flex-col');
    expect(layoutRoot?.className).toContain('bg-[var(--zv-canvas)]');
    const tabBar = host.findFirst((el) => el.getAttribute('data-overview-tab-bar') === 'true');
    expect(tabBar?.className).toContain('h-[44px]');
    expect(tabBar?.className).toContain('border-b');
    expect(tabBar?.className).toContain('border-[var(--zv-header-border)]');
    expect(tabBar?.className).toContain('bg-[var(--zv-header-bg)]');
    const tabList = tabBar?.findFirst((el) => el.getAttribute('role') === 'tablist');
    expect(tabList?.className).not.toContain('bg-secondary');
    expect(tabList?.className).not.toContain('bg-card-subtle');
    expect(tabList?.className).not.toContain('rounded-');
    const tabButtons = tabBar?.findAll((el) => el.getAttribute('role') === 'tab') ?? [];
    expect(tabButtons.map((el) => el.getAttribute('data-overview-tab'))).toEqual([
      'route',
      'stats',
    ]);
    expect(tabButtons[0]?.getAttribute('aria-selected')).toBe('true');
    expect(tabButtons[1]?.getAttribute('aria-selected')).toBe('false');
    const gatewayCopies = host.findAll((el) => el.hasAttribute('data-overview-gateway-copy'));
    expect(gatewayCopies).toHaveLength(1);
    expect(gatewayCopies[0]?.textContent).toContain(overview.mcpBaseUrl);
    expect(tabBar?.findAll((el) => el.hasAttribute('data-overview-gateway-copy'))).toHaveLength(1);
    const gatewayActions = gatewayCopies[0]?.parentNode?.childNodes ?? [];
    expect(gatewayActions[gatewayActions.length - 1]).toBe(gatewayCopies[0]);
    const scrollport = host.findFirst(
      (el) => el.getAttribute('data-overview-scrollport') === 'true',
    );
    expect(scrollport?.className).toContain('zv-canvas-surface');
    expect(scrollport?.className).toContain('bg-[var(--zv-canvas)]');
    expect(scrollport?.className).not.toContain('bg-[#fafafa]');
    const leaderboardRow = host.findFirst(
      (el) => el.getAttribute('data-overview-row') === 'leaderboard-capacity',
    );
    expect(leaderboardRow?.className).toContain('lg:grid-cols-2');
    expect(leaderboardRow?.className).toContain('items-stretch');
    const leaderboardCard = host.findFirst((el) => el.hasAttribute('data-overview-leaderboard'));
    const capacityCard = host.findFirst((el) => el.hasAttribute('data-overview-capacity-card'));
    const telemetryStrip = host.findFirst((el) => el.hasAttribute('data-overview-telemetry-strip'));
    const callsPanel = host.findFirst((el) => el.hasAttribute('data-overview-calls-panel'));
    expect(leaderboardCard?.className).toContain('h-full');
    expect(leaderboardCard?.className).toContain('min-w-0');
    expect(leaderboardCard?.className).toContain('flex-col');
    expect(leaderboardCard?.className).toContain('zv-surface-card');
    expect(leaderboardCard?.className).not.toContain('dark:shadow-none');
    expect(capacityCard?.className).toContain('h-full');
    expect(capacityCard?.className).toContain('flex-col');
    expect(capacityCard?.className).toContain('zv-surface-card');
    expect(telemetryStrip?.className).toContain('zv-surface-card');
    expect(callsPanel?.className).toContain('zv-surface-card');
    expect(
      host.findFirst((el) => el.getAttribute('data-overview-row') === 'routing-cards')?.className,
    ).toContain('items-stretch');

    // Top summary bar omits redundant unbound pill and clients/sessions summary
    const topBar = host.findFirst((el) => el.tagName === 'SECTION');
    expect(topBar?.textContent).not.toContain('1 unbound');
    expect(topBar?.textContent).not.toContain('1 clients');
    expect(topBar?.textContent).not.toContain('3 sessions');

    // Unbound service row shows Unbound badge next to name and omits redundant right-side Standby text
    const unboundRow = host.findFirst(
      (el) => el.getAttribute('data-overview-service-row') === 'svc-unbound',
    );
    expect(unboundRow?.textContent).toContain('Unbound');
    expect(unboundRow?.textContent).not.toContain('Standby');

    // Managed Services card aligns scope headings with MCP Services (Global / Selected projects)
    const selectedGroup = host.findFirst(
      (el) => el.getAttribute('data-scope-group') === 'selected',
    );
    expect(selectedGroup?.textContent).toContain('Selected projects');
    expect(selectedGroup?.textContent).not.toContain('On-Demand');

    // Managed Services card renders flush-left Line-2 project chips (max 3 + +1 overflow) on project-bound rows only
    const managedChipsRows = host.findAll((el) => el.hasAttribute('data-project-tag-chips'));
    expect(managedChipsRows).toHaveLength(1);
    const serviceRow = host.findFirst(
      (el) => el.getAttribute('data-overview-service-row') === 'svc-query',
    );
    expect(serviceRow).not.toBeNull();
    // Chips row must be a direct sibling of the top icon+title row with no left-indent offset
    expect(managedChipsRows[0]?.parentNode).toBe(serviceRow);
    expect(managedChipsRows[0]?.getAttribute('class') ?? '').not.toContain('pl-');
    const chipEls = managedChipsRows[0]?.findAll((el) => el.hasAttribute('data-project-tag-chip'));
    expect(chipEls?.map((el) => el.getAttribute('data-project-tag-chip'))).toEqual([
      'alpha',
      'beta',
      'gamma',
    ]);
    expect(managedChipsRows[0]?.textContent).toContain('Alpha');
    expect(managedChipsRows[0]?.textContent).toContain('demo-workspace');
    expect(managedChipsRows[0]?.textContent).toContain('+1');

    // Opening Context Usage popover renders the same flush-left Line-2 project chips for project-bound rows
    const popoverTrigger = host.findFirst((el) => el.getAttribute('aria-haspopup') === 'dialog');
    await act(async () => {
      popoverTrigger?.click();
      await Promise.resolve();
    });
    const popover = host.findFirst((el) => el.getAttribute('role') === 'dialog');
    expect(popover).not.toBeNull();
    expect(popover?.textContent).toContain('Selected projects (1)');
    expect(popover?.textContent).not.toContain('On-Demand');
    const popoverChipsRows =
      popover?.findAll((el) => el.hasAttribute('data-project-tag-chips')) ?? [];
    expect(popoverChipsRows).toHaveLength(1);
    expect(popoverChipsRows[0]?.getAttribute('class') ?? '').not.toContain('pl-');
    expect(popoverChipsRows[0]?.textContent).toContain('Alpha');
    expect(popoverChipsRows[0]?.textContent).toContain('+1');
  });

  it('mounts lazy OverviewRegisterProjectDialog on quick-add click and resets state on close', async () => {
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
      pending: {
        unprobedUpstreams: [],
        failedInstances: [],
        unregisteredProjects: [
          {
            kind: 'unregistered_project',
            detail: 'demo-unreg',
            count: 1,
            lastTs: 1_700_000_000,
          },
        ],
        unmappedClientInfos: [],
        reloadErrors: [],
        compatibilityNotices: [],
      },
    });
    const upstreams = [
      makeUpstreamSummary({
        name: 'svc-search',
        enabled: true,
        projectScope: { mode: 'all', projects: [] },
      }),
    ];

    await act(async () => {
      root.render(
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
      await Promise.resolve();
    });

    const findQuickAdd = () =>
      host.findFirst(
        (el) => el.tagName === 'BUTTON' && el.textContent.trim().includes('Quick Add'),
      );
    const waitForDialog = async () => {
      for (let i = 0; i < 30; i += 1) {
        const found = host.findFirst(
          (el) => el.getAttribute('data-testid') === 'mock-overview-dialog',
        );
        if (found) return found;
        await act(async () => {
          await Promise.resolve();
        });
      }
      return host.findFirst((el) => el.getAttribute('data-testid') === 'mock-overview-dialog');
    };
    expect(findQuickAdd()).not.toBeNull();

    // Open lazy dialog and wait deterministically for Suspense dynamic import inside act
    await import('@/components/overview-register-project-dialog');
    await act(async () => {
      findQuickAdd()?.click();
      await Promise.resolve();
    });
    const dialog = await waitForDialog();
    expect(dialog).not.toBeNull();
    expect(dialog?.textContent).toContain('demo-unreg');

    const firstInput = dialog?.findFirst((el) => el.tagName === 'INPUT') ?? null;
    await act(async () => {
      setReactInputValue(firstInput, 'Draft Project Name');
      await Promise.resolve();
    });
    expect((firstInput as unknown as { value?: string })?.value).toBe('Draft Project Name');

    // Close dialog via Cancel, then reopen -> draft input must reset cleanly
    const cancelBtn = dialog?.findFirst(
      (el) => el.tagName === 'BUTTON' && el.textContent.trim() === 'Cancel',
    );
    await act(async () => {
      cancelBtn?.click();
      await Promise.resolve();
    });
    expect(
      host.findFirst((el) => el.getAttribute('data-testid') === 'mock-overview-dialog'),
    ).toBeNull();

    await act(async () => {
      findQuickAdd()?.click();
      await Promise.resolve();
    });
    const reopened = await waitForDialog();
    expect(reopened).not.toBeNull();
    const reopenedInput = reopened?.findFirst((el) => el.tagName === 'INPUT') ?? null;
    expect((reopenedInput as unknown as { value?: string })?.value ?? '').toBe('');
  });

  it('respects shared overlay layer stack on Escape in OverviewContextUsagePopover', async () => {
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

    const winHandlers = new Map<string, Set<EventListener>>();
    const origAdd = dom.win.addEventListener as (type: string, fn: EventListener) => void;
    const origRemove = dom.win.removeEventListener as (type: string, fn: EventListener) => void;
    dom.win.addEventListener = (type: string, fn: EventListener) => {
      origAdd(type, fn);
      const set = winHandlers.get(type) ?? new Set();
      set.add(fn);
      winHandlers.set(type, set);
    };
    dom.win.removeEventListener = (type: string, fn: EventListener) => {
      origRemove(type, fn);
      winHandlers.get(type)?.delete(fn);
    };
    const dispatchEscape = () => {
      const eventObj = {
        key: 'Escape',
        defaultPrevented: false,
        preventDefault() {
          eventObj.defaultPrevented = true;
        },
        stopPropagation: () => {},
      };
      const payload = eventObj as unknown as Event;
      for (const fn of Array.from(dom.doc.listeners.get('keydown') ?? [])) fn(payload);
      for (const fn of Array.from(winHandlers.get('keydown') ?? [])) fn(payload);
    };

    const globalSvc = makeUpstreamSummary({
      name: 'svc-global',
      enabled: true,
      estimatedTokens: 1200,
      projectScope: { mode: 'all', projects: [] },
    });

    await act(async () => {
      root.render(
        <LocaleProvider initialLocale="en" initialPreference="en" persist={false}>
          <OverviewContextUsagePopover
            globalEnabledTokens={1200}
            projectEnabledTokens={0}
            enabledGlobalCount={1}
            enabledProjectCount={0}
            enabledGlobalRanked={[globalSvc]}
            enabledProjectRanked={[]}
            unboundCount={0}
            zeroTokenUpstreams={[]}
            maxGlobalTokens={1200}
            maxProjectTokens={1}
            projectMetaMap={new Map()}
            formatUnboundCount={(n) => `${n}`}
            onOpenUpstream={() => {}}
          />
        </LocaleProvider>,
      );
      await Promise.resolve();
    });

    const trigger = host.findFirst((el) => el.getAttribute('aria-haspopup') === 'dialog');
    await act(async () => {
      trigger?.click();
      await Promise.resolve();
    });
    expect(trigger?.getAttribute('aria-expanded')).toBe('true');

    // A higher layer (e.g. command palette) owns Escape, so the popover stays open
    const closeHigherLayer = openLayer({ contains: () => false, escape: true });
    try {
      await act(async () => {
        dispatchEscape();
        await Promise.resolve();
      });
      expect(trigger?.getAttribute('aria-expanded')).toBe('true');
    } finally {
      closeHigherLayer();
    }

    // Once the popover is back on top of the layer stack, Escape dismisses it
    await act(async () => {
      dispatchEscape();
      await Promise.resolve();
    });
    expect(trigger?.getAttribute('aria-expanded')).toBe('false');
  });
});
