import { act, type ComponentType, createElement, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { TooltipProvider } from '@/components/motion/tooltip';
import { UpstreamDetailHeader } from '@/components/upstream-detail-header';
import { UpstreamSidebarList } from '@/components/upstream-sidebar-list';
import type { UpstreamDetail } from '@/lib/api';
import { groupUpstreamsByScope, type UpstreamScopeGroupMeta } from '@/lib/upstream-groups';
import { makeLifecycle, makeUpstreamSummary } from '@/test-utils/fixtures';
import { installMiniDom } from '@/test-utils/mini-dom';

const Provider = TooltipProvider as ComponentType<{ delay?: number; children?: ReactNode }>;

describe('UpstreamDetailHeader 2-tier layout and UpstreamSidebarList auto-scroll', () => {
  it('renders a fixed 2-tier detail header where row 1 actions never wrap and row 2 holds badges', () => {
    const detail: UpstreamDetail = {
      serviceId: 'global/svc-ide-alt',
      scope: 'global',
      name: 'svc-ide-alt',
      icon: null,
      revision: 'rev-1',
      status: 'running',
      health: 'running',
      lifecycle: makeLifecycle({ managed: false }),
      estimatedTokens: 3200,
      originalEstimatedTokens: 3200,
      failure: null,
      projectScope: { mode: 'selected', projects: ['demo-workspace'] },
      definition: {
        transport: 'http',
        enabled: true,
        url: 'http://127.0.0.1:64342/mcp',
        projectScope: { mode: 'selected', projects: ['demo-workspace'] },
      },
      redactedDefinition: {
        transport: 'http',
        enabled: true,
        url: 'http://127.0.0.1:64342/mcp',
        projectScope: { mode: 'selected', projects: ['demo-workspace'] },
      },
      catalogFetchedAt: null,
      instructions: null,
      instances: [],
      tools: [],
      whereUsed: {
        scope: 'global',
        configuredProjects: ['demo-workspace'],
        visibleAgents: [],
        actualCalls7d: [],
      },
      recentErrors: [],
    };

    const html = renderToStaticMarkup(
      createElement(
        Provider,
        { delay: 0 },
        createElement(UpstreamDetailHeader, {
          detail,
          projectItems: [{ id: 'demo-workspace', name: 'demo-workspace', color: '#2CAF42' }],
          isDark: false,
          liveServiceTokens: 3200,
          savingIcon: false,
          testBtnState: 'idle',
          togglingEnabled: false,
          onOpenIconPicker: () => {},
          onSaveProjectScope: async () => true,
          onSaveVisibility: async () => {},
          onTest: () => {},
          onEdit: () => {},
          onToggleEnabled: () => {},
        }),
      ),
    );

    expect(html).toContain('data-testid="upstream-detail-header-row1"');
    expect(html).toContain('class="flex items-center justify-between gap-3"');
    expect(html).toContain('class="flex shrink-0 items-center gap-2"');
    expect(html).toContain('data-testid="upstream-detail-header-row2"');
    expect(html).toContain('demo-workspace');
  });

  it('auto-scrolls the selected upstream row into view when selection changes', async () => {
    const sampleItems = [
      makeUpstreamSummary({ name: 'svc-search', projectScope: { mode: 'all', projects: [] } }),
      makeUpstreamSummary({ name: 'scratch', projectScope: { mode: 'unassigned', projects: [] } }),
    ];
    const projectMeta = new Map<string, UpstreamScopeGroupMeta>();
    const groups = groupUpstreamsByScope(sampleItems, 'all', projectMeta, []);

    const env = installMiniDom({ rafMode: 'noop', matchMediaDefault: true, canvasContext: false });
    const container = env.doc.createElement('div');
    env.doc.body.appendChild(container);
    const root = createRoot(container as unknown as HTMLElement);

    const renderSidebar = (selectedRowKey: string) =>
      act(async () => {
        root.render(
          createElement(UpstreamSidebarList, {
            items: sampleItems,
            filtered: sampleItems,
            groupedFiltered: groups,
            activeSummary: sampleItems[0],
            selectedRowKey,
            projects: [],
            scopeTab: 'all',
            selectedProjectChips: [],
            managedFilter: 'all',
            managedUpstreamCount: 0,
            globalUpstreamCount: 1,
            projectUpstreamCount: 1,
            unboundUpstreamCount: 1,
            query: '',
            offlineScopeSummary: { offlineCount: 0, recheckableRemoteCount: 0, recheckScopes: [] },
            recheckingOffline: false,
            healthSummary: { running: 0, ready: 2, unprobed: 0, offline: 0, disabled: 0 },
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
        await Promise.resolve();
      });

    try {
      await renderSidebar('global/svc-search');
      const scratchBtn = container.findFirst(
        (el) => el.getAttribute('data-row-key') === 'unassigned/scratch',
      );
      expect(scratchBtn).not.toBeNull();
      const scrollSpy = vi.fn();
      if (scratchBtn) {
        (scratchBtn as unknown as { scrollIntoView: typeof scrollSpy }).scrollIntoView = scrollSpy;
      }

      await renderSidebar('unassigned/scratch');
      expect(scratchBtn?.getAttribute('data-upstream-selected')).toBe('true');
      expect(scrollSpy).toHaveBeenCalledWith({ block: 'nearest' });

      await act(async () => {
        root.unmount();
      });
    } finally {
      env.cleanup();
    }
  });
});
