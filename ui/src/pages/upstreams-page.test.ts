import { act, type ComponentType, createElement, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TooltipProvider } from '@/components/motion/tooltip';
import {
  areProjectScopesEqual,
  ProjectScopePopover,
  validateProjectScope,
} from '@/components/project-scope-popover';
import {
  resolveInstanceDisplay,
  UpstreamEndpointRuntimeBar,
  UpstreamInstancesList,
} from '@/components/upstream-runtime-panel';
import { UpstreamSidebarList } from '@/components/upstream-sidebar-list';
import type { InstanceInfo, ProjectScope, UpstreamDetail, UpstreamSummary } from '@/lib/api';
import {
  groupUpstreamsByScope as sharedGroupUpstreamsByScope,
  UNBOUND_FILTER_CHIP,
} from '@/lib/upstream-groups';
import {
  groupUpstreamsByScope,
  resolveRuntimeStatusLabel,
  resolveToolAnnotationBadges,
  type UpstreamScopeGroupMeta,
} from '@/pages/upstreams-page';
import { makeLifecycle } from '@/test-utils/fixtures';
import { installMiniDom } from '@/test-utils/mini-dom';

function mkUpstream(name: string, projectScope: ProjectScope): UpstreamSummary {
  return {
    serviceId: `global/${name}`,
    scope: 'global',
    name,
    title: null,
    description: null,
    icon: null,
    transport: 'stdio',
    share: 'global',
    enabled: true,
    managed: false,
    sleepPolicy: 'on_demand',
    idleSleepSec: 600,
    status: 'standby',
    health: 'ready',
    lifecycle: {
      state: 'stopped',
      managed: false,
      sleepPolicy: 'on_demand',
      idleSleepSec: 600,
      pid: null,
      containerName: null,
      memoryBytes: null,
      lastActiveAt: null,
      startedAt: null,
      restartCount: 0,
      lastError: null,
    },
    exposedTools: 3,
    totalTools: 3,
    estimatedTokens: 0,
    originalEstimatedTokens: 0,
    runningInstances: 0,
    calls7d: 0,
    failed7d: 0,
    agents: {},
    projectScope,
    definition: { transport: 'stdio', command: 'npx', projectScope },
  };
}

describe('upstreams-page tool annotation badges', () => {
  it('renders soft amber modify badge with calm tooltip for destructiveHint', () => {
    const badges = resolveToolAnnotationBadges({ destructiveHint: true });
    expect(badges).toHaveLength(1);
    expect(badges[0]).toMatchObject({
      key: 'modify',
      label: '修改',
      title: '可能修改外部数据或状态',
    });
    expect(badges[0].className).toContain('amber');
    expect(badges[0].className).not.toMatch(/red-|destructive|danger/);
  });

  it('omits readonly badge under exception-only annotation discipline', () => {
    expect(resolveToolAnnotationBadges({ readOnlyHint: true })).toEqual([]);
  });

  it('ignores non-display hints and empty annotations without extra badge noise', () => {
    expect(resolveToolAnnotationBadges(null)).toEqual([]);
    expect(resolveToolAnnotationBadges(undefined)).toEqual([]);
    expect(
      resolveToolAnnotationBadges({
        destructiveHint: false,
        readOnlyHint: false,
        idempotentHint: true,
        openWorldHint: true,
      }),
    ).toEqual([]);
  });

  it('shows only modify badge when both destructiveHint and readOnlyHint are present', () => {
    const badges = resolveToolAnnotationBadges({
      destructiveHint: true,
      readOnlyHint: true,
      idempotentHint: true,
      openWorldHint: true,
    });
    expect(badges.map((item) => item.label)).toEqual(['修改']);
  });
});

describe('upstreams-page single-track grouping, Scheme B sidebar, and ProjectScopePopover', () => {
  const sampleItems: UpstreamSummary[] = [
    mkUpstream('svc-query', { mode: 'selected', projects: ['beta'] }),
    mkUpstream('svc-search', { mode: 'all', projects: [] }),
    mkUpstream('figma', { mode: 'selected', projects: ['alpha', 'beta'] }),
    mkUpstream('cua-driver', { mode: 'all', projects: [] }),
    mkUpstream('scratch', { mode: 'unassigned', projects: [] }),
  ];

  const projectMeta = new Map<string, UpstreamScopeGroupMeta>([
    ['beta', { name: 'Beta', color: '#2CAF42' }],
    ['alpha', { name: 'Alpha Studio', color: '#3226B5' }],
  ]);

  it('groups All tab into Global, Selected projects, and Unbound and matches shared export', () => {
    const groups = groupUpstreamsByScope(sampleItems, 'all', projectMeta, ['alpha', 'beta']);
    expect(groups).toEqual(
      sharedGroupUpstreamsByScope(sampleItems, 'all', projectMeta, ['alpha', 'beta']),
    );
    expect(
      groups.map((g) => ({
        key: g.key,
        label: g.label,
        showHeader: g.showHeader,
        count: g.items.length,
      })),
    ).toEqual([
      { key: 'global', label: '全局', showHeader: true, count: 2 },
      { key: 'selected', label: '指定项目', showHeader: true, count: 2 },
      { key: 'unassigned', label: '未关联', showHeader: true, count: 1 },
    ]);
  });

  it('groups Project tab by project order plus Unbound and omits header in Global tab', () => {
    const groups = groupUpstreamsByScope(sampleItems, 'project', projectMeta, ['beta', 'alpha']);
    expect(groups.map((g) => ({ key: g.key, label: g.label, count: g.items.length }))).toEqual([
      { key: 'beta', label: 'Beta', count: 2 },
      { key: 'alpha', label: 'Alpha Studio', count: 1 },
      { key: UNBOUND_FILTER_CHIP, label: '未关联', count: 1 },
    ]);

    const globalGroups = groupUpstreamsByScope(sampleItems, 'global', projectMeta, ['beta']);
    expect(globalGroups).toHaveLength(1);
    expect(globalGroups[0]).toMatchObject({ key: 'global', showHeader: false, isProject: false });
    expect(globalGroups[0]?.items).toHaveLength(2);
    expect(groupUpstreamsByScope([], 'all', projectMeta, ['beta'])).toEqual([]);
  });

  it('renders Scheme B chips without dots or rounded-full and collapsible group headers without route dots', () => {
    const groups = groupUpstreamsByScope(sampleItems, 'project', projectMeta, ['alpha', 'beta']);
    const html = renderToStaticMarkup(
      createElement(UpstreamSidebarList, {
        items: sampleItems,
        filtered: sampleItems.filter((i) => i.projectScope.mode !== 'all'),
        groupedFiltered: groups,
        activeSummary: sampleItems[2],
        selectedRowKey: 'beta/figma',
        projects: [
          { id: 'alpha', name: 'Alpha Studio', color: '#3226B5' },
          { id: 'beta', name: 'Beta', color: '#2CAF42' },
        ],
        scopeTab: 'project',
        selectedProjectChips: ['beta'],
        managedFilter: 'all',
        managedUpstreamCount: 0,
        globalUpstreamCount: 2,
        projectUpstreamCount: 3,
        unboundUpstreamCount: 1,
        query: '',
        offlineScopeSummary: { offlineCount: 0, recheckableRemoteCount: 0, recheckScopes: [] },
        recheckingOffline: false,
        onScopeTabChange: () => {},
        onToggleProjectChip: () => {},
        onClearProjectChips: () => {},
        onManagedFilterChange: () => {},
        onQueryChange: () => {},
        onResetFilters: () => {},
        onAddService: () => {},
        onRecheckOffline: () => {},
        onSelectItem: () => {},
        onEditItem: () => {},
        onTestItem: () => {},
      }),
    );
    expect(html).toContain('data-testid="project-filter-chip-bar"');
    expect(html).toContain('data-project-chip="all"');
    expect(html).toContain('data-project-chip="beta"');
    expect(html).toContain(`data-project-chip="${UNBOUND_FILTER_CHIP}"`);
    expect(html).toContain('未关联 (1)');
    expect(html).not.toContain('未关联 1');
    expect(html).not.toContain('就绪 5');
    expect(html).toContain('border-[#27272A]');
    expect(html).toContain('aria-expanded="true"');
    expect(html).toContain('data-row-key="beta/figma"');
    expect(html).toContain('data-row-key="alpha/figma"');
  });

  it('validates ProjectScopePopover state and renders trigger variants cleanly', () => {
    const Provider = TooltipProvider as ComponentType<{ delay?: number; children?: ReactNode }>;
    expect(validateProjectScope({ mode: 'selected', projects: [] })).toContain('至少');
    expect(validateProjectScope({ mode: 'selected', projects: ['beta'] })).toBeNull();
    expect(
      areProjectScopesEqual(
        { mode: 'selected', projects: ['beta', 'alpha'] },
        { mode: 'selected', projects: ['alpha', 'beta'] },
      ),
    ).toBe(true);

    const html = renderToStaticMarkup(
      createElement(
        Provider,
        { delay: 0 },
        createElement(ProjectScopePopover, {
          upstreamKey: 'global/figma',
          projectScope: { mode: 'selected', projects: ['alpha', 'beta', 'gamma'] },
          projects: [
            { id: 'alpha', name: 'Alpha Studio', color: '#3226B5' },
            { id: 'beta', name: 'Beta', color: '#2CAF42' },
            { id: 'gamma', name: 'Gamma', color: '#16A8C5' },
          ],
          onSave: async () => true,
        }),
      ),
    );
    expect(html).toContain('data-project-scope-trigger="selected"');
    expect(html).toContain('Alpha Studio');
    expect(html).toContain('Beta');
    expect(html).toContain('+1');

    const unboundHtml = renderToStaticMarkup(
      createElement(
        Provider,
        { delay: 0 },
        createElement(ProjectScopePopover, {
          upstreamKey: 'global/scratch',
          projectScope: { mode: 'unassigned', projects: [] },
          projects: [],
          onSave: async () => true,
        }),
      ),
    );
    expect(unboundHtml).toContain('data-project-scope-trigger="unassigned"');
    expect(unboundHtml).toContain('border-dashed');
    expect(unboundHtml).toContain('未关联');
  });

  it('keeps ProjectScopePopover footer symmetric with UpstreamVisibilityPopover without repeating selectedCount', async () => {
    const Provider = TooltipProvider as ComponentType<{ delay?: number; children?: ReactNode }>;
    const env = installMiniDom({ rafMode: 'noop', matchMediaDefault: true, canvasContext: false });
    try {
      const container = env.doc.createElement('div');
      env.doc.body.appendChild(container);
      const root = createRoot(container as unknown as HTMLElement);
      await act(async () => {
        root.render(
          createElement(
            Provider,
            { delay: 0 },
            createElement(ProjectScopePopover, {
              upstreamKey: 'global/figma',
              projectScope: { mode: 'selected', projects: ['alpha'] },
              projects: [
                { id: 'alpha', name: 'Alpha Studio', color: '#3226B5' },
                { id: 'beta', name: 'Beta', color: '#2CAF42' },
              ],
              onSave: async () => true,
            }),
          ),
        );
        await Promise.resolve();
      });

      const trigger = container.findFirst(
        (el) => el.getAttribute('data-project-scope-trigger') === 'selected',
      );
      await act(async () => {
        trigger?.click();
        await Promise.resolve();
      });

      const dialog = env.doc.body.findFirst((el) => el.getAttribute('role') === 'dialog');
      expect(dialog).not.toBeNull();
      const unchangedText = dialog?.textContent ?? '';
      expect(unchangedText).toContain('未修改规则');
      expect(unchangedText.match(/已选 1 项目/g)).toHaveLength(1);

      const betaChip = dialog?.findFirst(
        (el) => el.getAttribute('data-project-scope-id') === 'beta',
      );
      await act(async () => {
        betaChip?.click();
        await Promise.resolve();
      });
      const dirtyText = dialog?.textContent ?? '';
      expect(dirtyText).toContain('保存后立即对新请求生效');
      expect(dirtyText.match(/已选 2 项目/g)).toHaveLength(1);

      await act(async () => {
        root.unmount();
      });
    } finally {
      env.cleanup();
    }
  });

  it('renders compact lifecycle controls for managed/stdio services and keeps subtle unbound hint', () => {
    const Provider = TooltipProvider as ComponentType<{ delay?: number; children?: ReactNode }>;
    const makeDetail = (
      projectScope: ProjectScope,
      opts: { compose?: boolean; status?: UpstreamDetail['status'] } = {},
    ): UpstreamDetail => ({
      serviceId: 'global/demo-svc',
      scope: 'global',
      name: 'demo-svc',
      icon: null,
      revision: 'rev-1',
      status: opts.status ?? 'running',
      health: 'ready',
      lifecycle: makeLifecycle(
        opts.compose
          ? {
              managed: true,
              composeProject: 'demo-stack',
              composeContainerCount: 3,
              memoryBytes: 128 * 1024 * 1024,
            }
          : { managed: false },
      ),
      estimatedTokens: 0,
      originalEstimatedTokens: 0,
      failure: null,
      projectScope,
      definition: opts.compose
        ? {
            transport: 'http',
            enabled: true,
            url: 'http://127.0.0.1:18080/mcp',
            projectScope,
            managed: {
              enabled: true,
              runtime: 'docker',
              docker: {
                mode: 'compose',
                composeFiles: ['D:/Services/demo/compose.yml'],
                composeProject: 'demo-stack',
              },
            },
          }
        : { transport: 'stdio', enabled: true, command: 'npx', projectScope },
      redactedDefinition: { transport: 'stdio', enabled: true, command: 'npx', projectScope },
      catalogFetchedAt: null,
      instructions: null,
      instances: [],
      tools: [],
      whereUsed: {
        scope: 'global',
        configuredProjects: projectScope.projects,
        visibleAgents: [],
        actualCalls7d: [],
      },
      recentErrors: [],
    });

    const managedRunningHtml = renderToStaticMarkup(
      createElement(
        Provider,
        { delay: 0 },
        createElement(UpstreamEndpointRuntimeBar, {
          detail: makeDetail({ mode: 'selected', projects: ['alpha', 'beta'] }, { compose: true }),
          maskedEndpoint: 'http://127.0.0.1:18080/mcp',
          plainEndpoint: 'http://127.0.0.1:18080/mcp',
          endpointRevealed: false,
          endpointCopied: false,
          currentLifecycleBusy: null,
          onToggleReveal: () => {},
          onCopyEndpoint: () => {},
          onLifecycleAction: () => {},
        }),
      ),
    );
    expect(managedRunningHtml).toContain('http://127.0.0.1:18080/mcp');
    expect(managedRunningHtml).toContain('按需 · 10m');
    expect(managedRunningHtml).toContain('休眠');
    expect(managedRunningHtml).toContain('重启');
    expect(managedRunningHtml).not.toContain('实例策略');
    expect(managedRunningHtml).not.toContain('超时时间');
    expect(managedRunningHtml).not.toContain('复用策略');
    expect(managedRunningHtml).not.toContain('data-testid="runtime-scope-hint"');

    const unboundSleepingHtml = renderToStaticMarkup(
      createElement(
        Provider,
        { delay: 0 },
        createElement(UpstreamEndpointRuntimeBar, {
          detail: makeDetail({ mode: 'unassigned', projects: [] }, { status: 'standby' }),
          maskedEndpoint: 'npx -y @example/mcp-demo',
          plainEndpoint: 'npx -y @example/mcp-demo',
          endpointRevealed: false,
          endpointCopied: false,
          currentLifecycleBusy: null,
          onToggleReveal: () => {},
          onCopyEndpoint: () => {},
          onLifecycleAction: () => {},
        }),
      ),
    );
    expect(unboundSleepingHtml).toContain('启动');
    expect(unboundSleepingHtml).toContain('按需 · 10m');
    expect(unboundSleepingHtml).not.toContain('已休眠');
    expect(unboundSleepingHtml).toContain('data-testid="runtime-scope-hint"');
    expect(unboundSleepingHtml).toContain('未关联');
  });
});

describe('upstreams-page runtime status labels', () => {
  it('maps runtime lifecycle states cleanly without typo', () => {
    expect(resolveRuntimeStatusLabel('running', false)).toBe('运行中');
    expect(resolveRuntimeStatusLabel('ready', false)).toBe('已休眠');
    expect(resolveRuntimeStatusLabel('sleeping', false)).toBe('已休眠');
    expect(resolveRuntimeStatusLabel('starting', false)).toBe('启动中…');
    expect(resolveRuntimeStatusLabel('stopping', false)).toBe('停止中…');
    expect(resolveRuntimeStatusLabel('stopped', false)).toBe('已休眠');
    expect(resolveRuntimeStatusLabel('unprobed', false)).toBe('待连接');
    expect(resolveRuntimeStatusLabel('failed', false)).toBe('离线');
    expect(resolveRuntimeStatusLabel('exited', false)).toBe('离线');
    expect(resolveRuntimeStatusLabel('disabled', false)).toBe('已停用');
    expect(resolveRuntimeStatusLabel('running', true)).toBe('已停用');
    expect(resolveRuntimeStatusLabel('standby', false)).toBe('已休眠');
  });

  it('formats instance display without truncating client-name pool keys', () => {
    const base: InstanceInfo = {
      key: 'session:antigravity:cua-driver',
      upstream: 'cua-driver',
      definedIn: 'global',
      share: 'session',
      transport: 'stdio',
      pid: 1234,
      containerName: null,
      runtime: null,
      managed: false,
      startedAt: 1700000000,
      lastUsedAt: 1700000010,
      ownerSession: 'antigravity',
      clientName: 'Antigravity',
      running: true,
    };
    expect(resolveInstanceDisplay(base)).toEqual({
      headline: 'Antigravity',
      sessionTail: '共享实例',
    });
    expect(
      resolveInstanceDisplay({
        ...base,
        ownerSession: '550e8400-e29b-41d4-a716-446655449a3f',
      }),
    ).toEqual({
      headline: 'Antigravity',
      sessionTail: '会话 ···9a3f',
    });
    expect(
      resolveInstanceDisplay({
        ...base,
        share: 'global',
        ownerSession: null,
        clientName: null,
      }),
    ).toEqual({
      headline: '全局共享实例',
      sessionTail: null,
    });
  });
});

describe('UpstreamInstancesList countdown timer lifecycle', () => {
  let teardownDom: (() => void) | null = null;

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    teardownDom?.();
    teardownDom = null;
  });

  it('skips 1s interval for always_on/manual policies and pauses countdown when document hides', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(1700000100 * 1000));
    const setIntervalSpy = vi.spyOn(globalThis, 'setInterval');
    const env = installMiniDom({
      rafMode: 'manual',
      matchMediaDefault: true,
      canvasContext: false,
    });
    teardownDom = env.cleanup;
    const container = env.doc.createElement('div');
    env.doc.body.appendChild(container);
    const root = createRoot(container as unknown as HTMLElement);

    const inst: InstanceInfo = {
      key: 'global:demo',
      upstream: 'demo',
      definedIn: 'global',
      share: 'global',
      transport: 'stdio',
      pid: 42,
      containerName: null,
      runtime: null,
      managed: false,
      startedAt: 1700000000,
      lastUsedAt: 1700000100,
      ownerSession: null,
      clientName: null,
      running: true,
    };

    const renderList = (sleepPolicy: string) =>
      act(async () => {
        root.render(
          createElement(UpstreamInstancesList, {
            instances: [inst],
            sleepPolicy,
            idleSleepSec: 120,
            active: true,
            stoppingInstanceKeys: {},
            onStopInstance: () => {},
          }),
        );
        await Promise.resolve();
      });

    // always_on and manual policies do not start a 1s countdown timer
    await renderList('always_on');
    await renderList('manual');
    expect(setIntervalSpy).not.toHaveBeenCalled();

    // on_demand starts 1s timer, pauses when hidden, and syncs live countdown immediately when visible
    await renderList('on_demand');
    expect(setIntervalSpy).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain('约 2m 0s 后休眠');

    act(() => {
      vi.advanceTimersByTime(5000);
    });
    expect(container.textContent).toContain('约 1m 55s 后休眠');

    env.doc.dispatchVisibility(true);
    act(() => {
      vi.advanceTimersByTime(10000);
    });
    // Timer stays paused while hidden without extra UI updates
    expect(container.textContent).toContain('约 1m 55s 后休眠');

    // Returning to foreground syncs the real 10s elapsed immediately
    act(() => {
      env.doc.dispatchVisibility(false);
    });
    expect(container.textContent).toContain('约 1m 45s 后休眠');

    await act(async () => {
      root.unmount();
      await Promise.resolve();
    });
  });
});
