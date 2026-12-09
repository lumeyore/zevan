import { type ComponentType, createElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { TooltipProvider } from '@/components/motion/tooltip';
import { UpstreamEndpointRuntimeBar } from '@/components/upstream-runtime-panel';
import { UpstreamToolsPanel } from '@/components/upstream-tools-panel';
import type { UpstreamDetail, UpstreamToolItem } from '@/lib/api';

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
  it('omits truncated description, failure badges, and failed filter in collapsed rows', () => {
    const html = renderToolsPanel();

    // Collapsed second row displays token count and 7-day call count without truncated description
    expect(html).toContain('search_docs');
    expect(html).toContain('~3.6k');
    expect(html).toContain('7天 111 次');
    expect(html).toContain('7天 0 次');
    expect(html).not.toContain('Custom full description for searching workspace docs');
    expect(html).not.toContain('List all available tags in the workspace.');

    // Remove failure count and "has failures" filter, keeping only all / high-cost / zero-calls
    expect(html).not.toContain('4 失败');
    expect(html).not.toContain('有失败');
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

    const descText =
      'Custom full description for searching workspace docs across all indexes without truncation.';
    const descPos = html.indexOf(descText);
    const schemaPos = html.indexOf('入参 Schema');

    expect(descPos).toBeGreaterThan(-1);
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

describe('UpstreamEndpointRuntimeBar flat layout', () => {
  it('renders endpoint and policy info without nested bordered cards or orphan pipe dividers', () => {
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

    expect(html).toContain('连接端点');
    expect(html).toContain('实例策略');
    expect(html).toContain('HTTP 直连');
    expect(html).toContain('30s');
    expect(html).toContain('复制');
    // Ensure wrapped orphan vertical dividers and double-framed boxes are removed
    expect(html).not.toContain('h-3.5 w-px');
    expect(html).not.toContain('rounded-[9px] border border-border bg-card');
  });
});
