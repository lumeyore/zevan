import { type ComponentType, createElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { TooltipProvider } from '@/components/motion/tooltip';
import {
  formatProjectCanvasServerStatus,
  type ProjectCanvasServerItem,
  ProjectRouteCanvas,
} from '@/components/project-route-canvas';
import { makeOverviewClient } from '@/test-utils/fixtures';

const Provider = TooltipProvider as ComponentType<{ delay?: number; children?: ReactNode }>;

function renderWithProviders(node: ReactNode): string {
  return renderToStaticMarkup(createElement(Provider, { delay: 0 }, node));
}

describe('ProjectRouteCanvas v3 stage behaviors', () => {
  const globalClient = makeOverviewClient({
    id: 'global-cli',
    name: 'Global IDE',
    clientKind: 'cursor',
    color: '#3b82f6',
    lastLatencyMs: 29400,
  });
  const boundClient = makeOverviewClient({
    id: 'proj-cli',
    tokenId: 'claude',
    scopes: [{ scope: 'demo', label: 'Demo', projectId: 'demo' }],
    lastLatencyMs: 120,
  });
  const sampleServers: ProjectCanvasServerItem[] = [
    {
      rawName: 'docs',
      name: 'Docs MCP',
      transport: 'stdio',
      enabled: true,
      toolCount: 0,
      sampleTool: null,
      lastLatencyMs: null,
      status: 'unprobed',
    },
    {
      rawName: 'legacy',
      name: 'Legacy MCP',
      transport: 'http',
      enabled: false,
      toolCount: 0,
      sampleTool: null,
      lastLatencyMs: null,
      status: 'disabled',
    },
  ];

  const renderCanvas = (overrides: Partial<Parameters<typeof ProjectRouteCanvas>[0]>) =>
    renderWithProviders(
      createElement(ProjectRouteCanvas, {
        projectId: 'demo',
        projectColor: '#10b981',
        onlineClients: [globalClient],
        boundClientIds: new Set<string>(),
        projectServers: sampleServers,
        otherProjectsCount: 1,
        otherUpstreamsCount: 2,
        latestProjectCall: null,
        ...overrides,
      }),
    );

  it('renders clean empty state when project has no exclusive services', () => {
    const html = renderCanvas({ projectServers: [], onAddUpstream: () => {} });
    expect(html).toContain('data-testid="project-route-empty"');
    expect(html).toContain('添加项目服务');
    expect(html).not.toContain('<canvas');
    expect(html).not.toContain('路由预览');
    expect(html).not.toContain('模拟路由');
  });

  it('hides unrelated global clients and shows dashed guide node when no client is bound', () => {
    const html = renderCanvas({});
    expect(html).toContain('data-testid="project-route-unbound-guide"');
    expect(html).toContain('等待会话命中此项目');
    expect(html).toContain('AI 客户端在项目目录内工作时自动绑定');
    expect(html).not.toContain('Global IDE');
    expect(html).not.toContain('29.40');
    expect(html).toContain('待连接');
    expect(html).toContain('已停用');
    expect(html).not.toContain('>—<');
  });

  it('disables replay without a call when all exclusive services are disabled and formats bound nodes', () => {
    const html = renderCanvas({
      onlineClients: [globalClient, boundClient],
      boundClientIds: new Set(['proj-cli']),
      projectServers: [sampleServers[1]],
      otherProjectsCount: 0,
      otherUpstreamsCount: 0,
    });
    expect(html).toContain('Claude Code');
    expect(html).not.toContain('Global IDE');
    expect(html).toMatch(/disabled=""[^>]*>.*暂无最近调用/);
    expect(
      formatProjectCanvasServerStatus({
        rawName: 'api',
        name: 'API',
        transport: 'http',
        enabled: true,
        toolCount: 8,
        sampleTool: 'query',
        lastLatencyMs: 85,
        status: 'standby',
      }),
    ).toBe('8 工具 · 85 ms');
  });
});
