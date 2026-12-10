import { act, type ComponentType, createElement, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TooltipProvider } from '@/components/motion/tooltip';
import { OverviewContextUsagePopover } from '@/components/overview-context-popover';
import { ProjectToolsTab } from '@/components/project-tools-tab';
import { UpstreamDetailHeader } from '@/components/upstream-detail-header';
import type { PreviewToolItem, UpstreamDetail } from '@/lib/api';
import { resetCacheProtectionState, updateCacheProtectionState } from '@/lib/cache-protection';
import { translateForLocale } from '@/lib/locale-store';
import { makeLifecycle } from '@/test-utils/fixtures';
import { installMiniDom, type MiniElement } from '@/test-utils/mini-dom';

const Provider = TooltipProvider as ComponentType<{ delay?: number; children?: ReactNode }>;

vi.mock('@/components/info-tooltip', () => ({
  InfoTooltip: ({ ariaLabel, content }: { ariaLabel: string; content: ReactNode }) =>
    createElement('span', { 'data-tooltip-aria': ariaLabel }, content),
}));

function invokeReactClick(el: MiniElement | null) {
  const propsKey = Object.keys(el ?? {}).find((k) => k.startsWith('__reactProps$'));
  expect(propsKey).toBeDefined();
  const props = (el as unknown as Record<string, { onClick?: () => void }>)[propsKey as string];
  props.onClick?.();
}

describe('on-demand context token calculation hint', () => {
  let cleanupDom: (() => void) | null = null;

  afterEach(() => {
    resetCacheProtectionState();
    cleanupDom?.();
    cleanupDom = null;
  });

  it('shows the on-demand calculation note in Overview popover only when enabled', async () => {
    const dom = installMiniDom({ rafMode: 'noop', matchMediaDefault: true, canvasContext: false });
    cleanupDom = dom.cleanup;
    const host = dom.doc.createElement('div');
    dom.doc.body.appendChild(host);
    const root = createRoot(host as unknown as Element);
    const hint = translateForLocale('contextTokens.onDemandHint');
    const props = {
      globalEnabledTokens: 2400,
      projectEnabledTokens: 0,
      enabledGlobalCount: 1,
      enabledProjectCount: 0,
      enabledGlobalRanked: [],
      enabledProjectRanked: [],
      unboundCount: 0,
      zeroTokenUpstreams: [],
      maxGlobalTokens: 2400,
      maxProjectTokens: 1,
      projectMetaMap: new Map(),
      formatUnboundCount: (n: number) => `${n}`,
      onOpenUpstream: () => {},
    };

    try {
      await act(async () => {
        root.render(
          createElement(OverviewContextUsagePopover, { ...props, onDemandToolDiscovery: false }),
        );
      });
      const trigger = host.findFirst((el) => el.tagName === 'BUTTON');
      await act(async () => {
        invokeReactClick(trigger);
      });
      expect(host.textContent).not.toContain(hint);

      await act(async () => {
        root.render(
          createElement(OverviewContextUsagePopover, { ...props, onDemandToolDiscovery: true }),
        );
      });
      expect(host.textContent).toContain(hint);
    } finally {
      await act(async () => {
        root.unmount();
      });
    }
  });

  it('shows the on-demand calculation note in UpstreamDetailHeader and ProjectToolsTab only when enabled', () => {
    const hint = translateForLocale('contextTokens.onDemandHint');
    const detail: UpstreamDetail = {
      serviceId: 'global/docs',
      scope: 'global',
      name: 'docs',
      icon: null,
      revision: 'rev-1',
      status: 'running',
      health: 'ready',
      lifecycle: makeLifecycle(),
      estimatedTokens: 1200,
      originalEstimatedTokens: 1200,
      failure: null,
      projectScope: { mode: 'all', projects: [] },
      definition: { transport: 'http', enabled: true, url: 'http://127.0.0.1:19999/mcp' },
      redactedDefinition: { transport: 'http', enabled: true, url: 'http://127.0.0.1:19999/mcp' },
      catalogFetchedAt: null,
      instructions: null,
      instances: [],
      tools: [],
      whereUsed: { scope: 'global', configuredProjects: [], visibleAgents: [], actualCalls7d: [] },
      recentErrors: [],
    };
    const headerProps = {
      detail,
      projectItems: [],
      isDark: false,
      liveServiceTokens: 1200,
      savingIcon: false,
      testBtnState: 'idle' as const,
      togglingEnabled: false,
      onOpenIconPicker: () => {},
      onSaveProjectScope: async () => true,
      onSaveVisibility: async () => {},
      onTest: () => {},
      onEdit: () => {},
      onToggleEnabled: () => {},
    };
    const projectTabProps = {
      projectId: 'alpha',
      preview: {
        project: 'alpha',
        agent: 'all',
        totalTools: 1,
        estimatedTokens: 1200,
        instructions: null,
        tools: [
          {
            exposedName: 'docs__find',
            effectiveName: 'docs__find',
            toolKey: 'docs::find',
            upstream: 'docs',
            originalName: 'find',
            definedIn: 'alpha',
            description: 'Find docs',
            effectiveDescription: 'Find docs',
            overrideSource: 'upstream' as const,
            estimatedTokens: 1200,
            originalEstimatedTokens: 1200,
            enabled: true,
            annotations: null,
          },
        ],
      },
      previewAgent: 'all',
      previewAgentOptions: [],
      previewSearch: '',
      groupedPreviewTools: [],
      collapsedGroups: {},
      expandedPreviewTools: {},
      togglingToolKeys: {},
      totalEnabledTools: 1,
      totalEnabledPreviewTokens: 1200,
      knownProjectUpstreams: new Set(['docs']),
      exclusiveSummary: {
        unprobedNames: [],
        enabledCount: 1,
        disabledCount: 0,
        readyCount: 1,
        offlineCount: 0,
        totalTools: 1,
        totalTokens: 1200,
      },
      projectUpstreamCount: 1,
      hasEnabledUpstreams: true,
      batchTestingUnprobed: false,
      reduceMotion: true,
      onPreviewAgentChange: () => {},
      onPreviewSearchChange: () => {},
      onToggleGroup: () => {},
      onToggleExpandTool: () => {},
      onToggleProjectTool: () => {},
      onBatchTestUnprobed: () => {},
      onOpenAddUpstream: () => {},
    };

    expect(renderToStaticMarkup(createElement(UpstreamDetailHeader, headerProps))).not.toContain(
      hint,
    );
    expect(renderToStaticMarkup(createElement(ProjectToolsTab, projectTabProps))).not.toContain(
      hint,
    );

    updateCacheProtectionState({ onDemandToolDiscovery: true });

    expect(renderToStaticMarkup(createElement(UpstreamDetailHeader, headerProps))).toContain(hint);
    expect(renderToStaticMarkup(createElement(ProjectToolsTab, projectTabProps))).toContain(hint);
    expect(translateForLocale('contextTokens.onDemandHint', undefined, 'zh-CN')).toContain(
      '已置顶工具',
    );
    expect(translateForLocale('contextTokens.onDemandHint', undefined, 'zh-CN')).toContain(
      '自带工具搜索的客户端始终按全部原生工具估算',
    );
    expect(translateForLocale('contextTokens.onDemandHint', undefined, 'en')).toContain(
      'pinned tools',
    );
    expect(translateForLocale('contextTokens.onDemandHint', undefined, 'en')).toContain(
      'clients with built-in tool search are always estimated in full',
    );
  });

  it('controls ProjectToolsTab pin visibility by onDemand mode, service foldability, and global-locked state', () => {
    const makePreviewTool = (
      upstream: string,
      idx: number,
      extra: Partial<PreviewToolItem> = {},
    ): PreviewToolItem => ({
      exposedName: `${upstream}__tool_${idx}`,
      effectiveName: `${upstream}__tool_${idx}`,
      toolKey: `${upstream}::tool_${idx}`,
      upstream,
      originalName: `tool_${idx}`,
      definedIn: 'alpha',
      description: `Tool ${idx}`,
      effectiveDescription: `Tool ${idx}`,
      overrideSource: 'upstream',
      estimatedTokens: 200,
      originalEstimatedTokens: 200,
      enabled: true,
      annotations: null,
      ...extra,
    });

    const smallTools = Array.from({ length: 3 }, (_, i) => makePreviewTool('small-svc', i));
    const largeTools = Array.from({ length: 9 }, (_, i) =>
      makePreviewTool('big-svc', i, {
        globalPinned: i === 0,
        pinned: i === 0 || i === 1,
      }),
    );

    const baseProps = {
      projectId: 'alpha',
      projectPinnedTools: ['big-svc__tool_1'],
      preview: {
        project: 'alpha',
        agent: 'all',
        totalTools: 12,
        estimatedTokens: 2400,
        instructions: null,
        tools: [...smallTools, ...largeTools],
      },
      previewAgent: 'all',
      previewAgentOptions: [],
      previewSearch: '',
      groupedPreviewTools: [
        {
          upstream: 'small-svc',
          definedIn: 'alpha',
          icon: null,
          tools: smallTools,
          enabledCount: 3,
          foldableToolCount: 3,
          totalCount: 3,
          enabledTokens: 600,
        },
        {
          upstream: 'big-svc',
          definedIn: 'global',
          icon: null,
          tools: largeTools,
          enabledCount: 9,
          foldableToolCount: 9,
          totalCount: 9,
          enabledTokens: 1800,
        },
      ],
      collapsedGroups: {},
      expandedPreviewTools: {},
      togglingToolKeys: {},
      totalEnabledTools: 12,
      totalEnabledPreviewTokens: 2400,
      knownProjectUpstreams: new Set(['small-svc', 'big-svc']),
      exclusiveSummary: {
        unprobedNames: [],
        enabledCount: 2,
        disabledCount: 0,
        readyCount: 2,
        offlineCount: 0,
        totalTools: 12,
        totalTokens: 2400,
      },
      projectUpstreamCount: 2,
      hasEnabledUpstreams: true,
      batchTestingUnprobed: false,
      reduceMotion: true,
      onPreviewAgentChange: () => {},
      onPreviewSearchChange: () => {},
      onToggleGroup: () => {},
      onToggleExpandTool: () => {},
      onToggleProjectTool: () => {},
      onTogglePinTool: () => {},
      onBatchTestUnprobed: () => {},
      onOpenAddUpstream: () => {},
    };

    // onDemandToolDiscovery OFF: hide toolbar pin trigger and all row pin buttons/badges
    const offHtml = renderToStaticMarkup(
      createElement(Provider, { delay: 0 }, createElement(ProjectToolsTab, baseProps)),
    );
    expect(offHtml).not.toContain('已置顶');
    expect(offHtml).not.toContain('置顶常用');
    expect(offHtml).not.toContain('data-pin-state=');

    // onDemandToolDiscovery ON: show toolbar trigger and row pins ONLY for >8 foldable group
    updateCacheProtectionState({ onDemandToolDiscovery: true, onDemandToolThreshold: 8 });
    const onHtml = renderToStaticMarkup(
      createElement(Provider, { delay: 0 }, createElement(ProjectToolsTab, baseProps)),
    );
    expect(onHtml).toContain('已置顶 1');
    expect((onHtml.match(/data-pin-state="/g) ?? []).length).toBe(9);
    // Global-only pinned tool renders muted locked indicator instead of bright-emerald toggle
    expect(onHtml).toContain('data-pin-state="global-locked"');
    expect(onHtml).toContain('data-pin-state="pinned"');
    expect(onHtml).toContain('已在全局置顶，可在设置或 MCP 服务中管理');

    // foldingActive: false (native-search client preview) keeps header PinToolsTrigger but hides row pins and onDemandHint
    const hint = translateForLocale('contextTokens.onDemandHint');
    const nativeClientHtml = renderToStaticMarkup(
      createElement(
        Provider,
        { delay: 0 },
        createElement(ProjectToolsTab, {
          ...baseProps,
          preview: { ...baseProps.preview, agent: 'claude-code', foldingActive: false },
        }),
      ),
    );
    expect(nativeClientHtml).toContain('已置顶 1');
    expect(nativeClientHtml).not.toContain('data-pin-state=');
    expect(nativeClientHtml).not.toContain(hint);

    // foldingActive: true excludes alwaysLoad tools from folding count and skips row pin buttons on alwaysLoad rows
    const alwaysLoadTool = makePreviewTool('big-svc', 99, { alwaysLoad: true, pinned: true });
    const foldedWithAlwaysLoad = [...largeTools, alwaysLoadTool];
    const foldingActiveHtml = renderToStaticMarkup(
      createElement(
        Provider,
        { delay: 0 },
        createElement(ProjectToolsTab, {
          ...baseProps,
          preview: {
            ...baseProps.preview,
            foldingActive: true,
            tools: [...smallTools, ...foldedWithAlwaysLoad],
          },
          groupedPreviewTools: [
            baseProps.groupedPreviewTools[0],
            {
              ...baseProps.groupedPreviewTools[1],
              tools: foldedWithAlwaysLoad,
              enabledCount: 10,
              foldableToolCount: 9,
              totalCount: 10,
            },
          ],
        }),
      ),
    );
    expect(foldingActiveHtml).toContain(hint);
    expect((foldingActiveHtml.match(/data-pin-state="/g) ?? []).length).toBe(9);

    // Boundary: 8 regular + 1 alwaysLoad (enabledCount=9, foldableToolCount=8 <= 8) stays unfolded
    const boundaryTools = [...largeTools.slice(0, 8), alwaysLoadTool];
    const boundaryHtml = renderToStaticMarkup(
      createElement(
        Provider,
        { delay: 0 },
        createElement(ProjectToolsTab, {
          ...baseProps,
          preview: { ...baseProps.preview, foldingActive: true, tools: boundaryTools },
          groupedPreviewTools: [
            {
              ...baseProps.groupedPreviewTools[1],
              tools: boundaryTools,
              enabledCount: 9,
              foldableToolCount: 8,
              totalCount: 9,
            },
          ],
        }),
      ),
    );
    expect(boundaryHtml).not.toContain('data-pin-state=');
  });
});
