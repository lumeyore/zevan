import { type ComponentType, createElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it } from 'vitest';
import { TooltipProvider } from '@/components/motion/tooltip';
import { UpstreamEndpointRuntimeBar } from '@/components/upstream-runtime-panel';
import { UpstreamToolsPanel } from '@/components/upstream-tools-panel';
import type { UpstreamDetail, UpstreamToolItem } from '@/lib/api';
import { resetCacheProtectionState, updateCacheProtectionState } from '@/lib/cache-protection';

const Provider = TooltipProvider as ComponentType<{ delay?: number; children?: ReactNode }>;

const SAMPLE_TOOLS: UpstreamToolItem[] = [
  {
    originalName: 'search_docs',
    exposedName: 'docs__search_docs',
    effectiveName: 'docs__find_docs',
    aliasSuffix: 'find_docs',
    description: 'Original long upstream description that should only appear when expanded.',
    effectiveDescription:
      'Custom full description for searching workspace docs across all indexes without truncation.',
    overrideSource: 'default',
    aliasSource: 'default',
    descriptionSource: 'default',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Search keyword' },
      },
      required: ['query'],
    },
    allowed: true,
    estimatedTokens: 3600,
    originalEstimatedTokens: 4200,
    calls7d: 111,
    failed7d: 4,
    projectDisabled: false,
  },
  {
    originalName: 'list_tags',
    exposedName: 'docs__list_tags',
    effectiveName: 'docs__list_tags',
    aliasSuffix: null,
    description: 'List all available tags in the workspace.',
    effectiveDescription: 'List all available tags in the workspace.',
    overrideSource: 'upstream',
    aliasSource: 'upstream',
    descriptionSource: 'upstream',
    inputSchema: { type: 'object', properties: {} },
    allowed: true,
    estimatedTokens: 240,
    originalEstimatedTokens: 240,
    calls7d: 0,
    failed7d: 0,
    projectDisabled: false,
  },
];

function renderToolsPanel(
  overrides: Partial<Parameters<typeof UpstreamToolsPanel>[0]> = {},
): string {
  return renderToStaticMarkup(
    createElement(
      Provider,
      { delay: 0 },
      createElement(UpstreamToolsPanel, {
        tools: SAMPLE_TOOLS,
        catalogFetchedAt: 1700000000,
        checkedTools: { search_docs: true, list_tags: true },
        expandedTools: {},
        toolSearch: '',
        toolSyncState: 'idle',
        hasPendingToolSave: false,
        serviceOverrides: null,
        testingToolName: null,
        serviceDisabled: false,
        onToolSearchChange: () => {},
        onToggleExpand: () => {},
        onOpenOverride: () => {},
        onOpenPlayground: () => {},
        onToggleTool: () => {},
        onBulkToggleTools: () => {},
        onDisableTools: () => {},
        onRequestCleanOrphaned: () => {},
        onTestConnection: () => {},
        ...overrides,
      }),
    ),
  );
}

describe('UpstreamToolsPanel breathing layout and custom terminology', () => {
  it('renders L2 44px white strips, Option A hug-width name, and 1-line truncated description in collapsed rows without failure clutter', () => {
    const html = renderToolsPanel();

    // L2 white strip layout with Option A hug-width name and 1-line truncated description
    expect(html).toContain('data-l2-strip-list="true"');
    expect(html).toContain('data-tool-strip="search_docs"');
    expect(html).toContain('min-h-[44px]');
    expect(html).toContain('data-tool-name-wrap="search_docs"');
    expect(html).toContain('max-w-[200px] shrink-0');
    expect(html).toContain('data-tool-row-description="search_docs"');
    expect(html).toContain('Custom full description for searching workspace docs');
    expect(html).toContain('List all available tags in the workspace.');
    expect(html).toContain('search_docs');
    expect(html).toContain('~3.6k');
    expect(html).toContain('7天 111 次');
    expect(html).not.toContain('7天 0 次');

    // Remove failure count and "has failures" filter, keeping only flat rounded-lg all / high-cost / zero-calls chips
    expect(html).not.toContain('4 失败');
    expect(html).not.toContain('有失败');
    expect(html).toContain('data-tools-filter-chips="true"');
    expect(html).toContain('rounded-lg');
    expect(html).toContain('全部');
    expect(html).toContain('高开销');
    expect(html).toContain('零调用');

    // Buttons and badges use "Customize" wording instead of "Override"
    expect(html).toContain('自定义');
    expect(html).toContain('已自定义');
    expect(html).not.toContain('覆写');

    // Ensure nested max-h-[480px] double-scroll container is removed
    expect(html).not.toContain('max-h-[480px]');
  });

  it('shows full un-truncated description at top of expanded panel above schema', () => {
    const html = renderToolsPanel({ expandedTools: { search_docs: true } });

    const expandedStart = html.indexOf('data-tool-expanded="search_docs"');
    const descText =
      'Custom full description for searching workspace docs across all indexes without truncation.';
    const descPos = html.indexOf(descText, expandedStart);
    const schemaPos = html.indexOf('入参 Schema', expandedStart);

    expect(expandedStart).toBeGreaterThan(-1);
    expect(descPos).toBeGreaterThan(expandedStart);
    expect(schemaPos).toBeGreaterThan(-1);
    expect(descPos).toBeLessThan(schemaPos);
    expect(html).not.toContain('展开完整描述');
  });

  it('uses natural connect guidance in empty tools state and hides test button when disabled', () => {
    const legacyUnprobedLabel = `${'未'}${'探测'}`;
    const unprobedHtml = renderToolsPanel({ tools: [], checkedTools: {} });
    expect(unprobedHtml).toContain('尚未连接此服务，点击「测试连接」获取工具列表');
    expect(unprobedHtml).toContain('测试连接');
    expect(unprobedHtml).not.toContain(legacyUnprobedLabel);

    const disabledHtml = renderToolsPanel({
      tools: [],
      checkedTools: {},
      serviceDisabled: true,
    });
    expect(disabledHtml).toContain('当前服务已停用');
    expect(disabledHtml).not.toContain('>测试连接<');
  });
});

describe('UpstreamToolsPanel alwaysLoad exclusion from folding threshold and row pins', () => {
  afterEach(() => {
    resetCacheProtectionState();
  });

  function makeTool(idx: number, extra: Partial<UpstreamToolItem> = {}): UpstreamToolItem {
    return {
      ...SAMPLE_TOOLS[1],
      originalName: `tool_${idx}`,
      exposedName: `docs__tool_${idx}`,
      effectiveName: `docs__tool_${idx}`,
      ...extra,
    };
  }

  it('does not fold 8 regular + 1 alwaysLoad tool, and skips PinToolRowButton on alwaysLoad tools when folded', () => {
    updateCacheProtectionState({ onDemandToolDiscovery: true, onDemandToolThreshold: 8 });

    const boundaryTools = [
      ...Array.from({ length: 8 }, (_, i) => makeTool(i, { pinned: i === 0 })),
      makeTool(8, { alwaysLoad: true, pinned: true }),
    ];
    const boundaryChecked = Object.fromEntries(boundaryTools.map((t) => [t.originalName, true]));
    const boundaryHtml = renderToolsPanel({
      upstreamName: 'docs',
      projectScope: { mode: 'all', projects: [] },
      tools: boundaryTools,
      checkedTools: boundaryChecked,
    });
    expect(boundaryHtml).not.toContain('data-pin-state=');
    expect(boundaryHtml).not.toContain('已置顶');

    const foldedTools = [
      ...Array.from({ length: 9 }, (_, i) => makeTool(i, { pinned: i === 0 })),
      makeTool(9, { alwaysLoad: true, pinned: true }),
    ];
    const foldedChecked = Object.fromEntries(foldedTools.map((t) => [t.originalName, true]));
    const foldedHtml = renderToolsPanel({
      upstreamName: 'docs',
      projectScope: { mode: 'all', projects: [] },
      tools: foldedTools,
      checkedTools: foldedChecked,
    });
    expect((foldedHtml.match(/data-pin-state="/g) ?? []).length).toBe(9);
  });
});

describe('UpstreamEndpointRuntimeBar compact single-row strip', () => {
  it('renders only endpoint and copy controls for unmanaged remote HTTP services', () => {
    const detail: UpstreamDetail = {
      serviceId: 'global/demo-http',
      scope: 'global',
      name: 'demo-http',
      icon: null,
      revision: 'rev-1',
      status: 'standby',
      health: 'ready',
      projectScope: { mode: 'all', projects: [] },
      definition: {
        transport: 'http',
        url: 'http://127.0.0.1:8080/mcp',
        startupTimeoutSec: 30,
        enabled: true,
      },
      redactedDefinition: {
        transport: 'http',
        url: 'http://127.0.0.1:8080/mcp',
        startupTimeoutSec: 30,
        enabled: true,
      },
      tools: [],
      instances: [],
      failure: null,
      catalogFetchedAt: null,
      instructions: null,
      whereUsed: {
        scope: 'global',
        configuredProjects: [],
        visibleAgents: [],
        actualCalls7d: [],
      },
      recentErrors: [],
      estimatedTokens: 0,
      originalEstimatedTokens: 0,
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
    };

    const html = renderToStaticMarkup(
      createElement(
        Provider,
        { delay: 0 },
        createElement(UpstreamEndpointRuntimeBar, {
          detail,
          maskedEndpoint: 'http://127.0.0.1:8080/mcp',
          plainEndpoint: 'http://127.0.0.1:8080/mcp',
          endpointRevealed: false,
          endpointCopied: false,
          currentLifecycleBusy: null,
          onToggleReveal: () => {},
          onCopyEndpoint: () => {},
          onLifecycleAction: () => {},
        }),
      ),
    );

    expect(html).toContain('http://127.0.0.1:8080/mcp');
    expect(html).toContain('复制');
    expect(html).not.toContain('连接端点');
    expect(html).not.toContain('实例策略');
    expect(html).not.toContain('HTTP 直连');
    expect(html).not.toContain('超时时间');
    expect(html).not.toContain('30s');
    expect(html).not.toContain('启动');
    expect(html).not.toContain('rounded-[9px] border border-border bg-card');
  });
});
