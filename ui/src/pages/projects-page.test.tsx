import fs from 'node:fs';
import path from 'node:path';
import { act, type ComponentType, createElement, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TooltipProvider } from '@/components/motion/tooltip';
import { AddProjectDialog, resolveProjectAutoFillOnPick } from '@/components/project-form-dialogs';
import { ProjectIsolatedAccessDialog } from '@/components/project-isolated-access-dialog';
import {
  formatProjectCanvasServerStatus,
  type ProjectCanvasServerItem,
  ProjectRouteCanvas,
} from '@/components/project-route-canvas';
import type { ProjectDetail, ProjectSummary, UpstreamDetail, ViewPreview } from '@/lib/api';
import * as api from '@/lib/api';
import { clearPageCache } from '@/lib/page-cache';
import {
  formatProjectServiceChipStatus,
  formatProjectToolsTabLabel,
  ProjectsPage,
  summarizeProjectExclusiveServices,
} from '@/pages/projects-page';
import {
  makeEmptyOverview,
  makeLifecycle,
  makeOverviewClient,
  makeProjectSummary,
  makeUpstreamSummary,
} from '@/test-utils/fixtures';
import { installMiniDom } from '@/test-utils/mini-dom';

vi.mock('@/components/ui/overlays', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/ui/overlays')>();
  return {
    ...actual,
    AppDrawer: ({ open, children }: { open: boolean; children?: ReactNode }) =>
      open ? createElement('div', { 'data-testid': 'mock-app-drawer' }, children) : null,
    Dialog: ({ open, children }: { open: boolean; children?: ReactNode }) =>
      open ? createElement('div', { 'data-testid': 'mock-dialog' }, children) : null,
    DialogContent: ({ children }: { children?: ReactNode }) =>
      createElement('div', { 'data-testid': 'mock-dialog-content' }, children),
    DialogHeader: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
    DialogTitle: ({ children }: { children?: ReactNode }) => createElement('h2', null, children),
    DialogDescription: ({ children }: { children?: ReactNode }) =>
      createElement('p', null, children),
    DialogFooter: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
  };
});

vi.mock('@/components/desktop-switch', () => ({
  DesktopSwitch: ({
    checked,
    disabled,
    onCheckedChange,
    ariaLabel,
  }: {
    checked: boolean;
    disabled?: boolean;
    onCheckedChange: (next: boolean) => void;
    ariaLabel: string;
  }) =>
    createElement('button', {
      type: 'button',
      role: 'switch',
      'aria-checked': checked ? 'true' : 'false',
      'aria-label': ariaLabel,
      disabled,
      onClick: () => onCheckedChange(!checked),
    }),
}));

const Provider = TooltipProvider as ComponentType<{ delay?: number; children?: ReactNode }>;

function renderWithProviders(node: ReactNode): string {
  return renderToStaticMarkup(createElement(Provider, { delay: 0 }, node));
}

describe('projects-page v3 pure helpers', () => {
  it.each([
    [{ enabled: false, status: 'disabled', health: 'disabled', exposedTools: 0 }, '已停用'],
    [{ enabled: true, status: 'unprobed', health: 'unprobed', exposedTools: 0 }, '待连接'],
    [{ enabled: true, status: 'failed', health: 'offline', exposedTools: 0 }, '离线'],
    [{ enabled: true, status: 'standby', health: 'ready', exposedTools: 14 }, '14 工具'],
  ] as const)('formats project service chip label %o -> %s', (input, expected) => {
    expect(formatProjectServiceChipStatus(input)).toBe(expected);
  });

  it('summarizes exclusive services accurately for mixed unprobed, disabled and ready states', () => {
    const unprobedMix = summarizeProjectExclusiveServices([
      { name: 'db', enabled: true, health: 'unprobed', toolCount: 0, estimatedTokens: 0 },
      { name: 'docs', enabled: true, health: 'unprobed', toolCount: 0, estimatedTokens: 0 },
      { name: 'cache', enabled: true, health: 'unprobed', toolCount: 0, estimatedTokens: 0 },
      { name: 'legacy', enabled: false, health: 'disabled', toolCount: 0, estimatedTokens: 0 },
    ]);
    expect(unprobedMix.text).toBe('3 项待连接 · 1 项已停用');
    expect(unprobedMix.unprobedNames).toEqual(['db', 'docs', 'cache']);
    expect(unprobedMix.disabledCount).toBe(1);

    const readyMix = summarizeProjectExclusiveServices([
      { name: 'db', enabled: true, health: 'ready', toolCount: 12, estimatedTokens: 6400 },
      { name: 'docs', enabled: true, health: 'ready', toolCount: 30, estimatedTokens: 12000 },
    ]);
    expect(readyMix.text).toBe('2 项已就绪 · 42 工具 · ~18.4k');
    expect(readyMix.unprobedNames).toEqual([]);
  });

  it.each([
    [{ totalTools: 0, enabledTools: 0, unprobedCount: 2 }, '暴露工具 · 待连接'],
    [{ totalTools: 0, enabledTools: 0, unprobedCount: 0 }, '暴露工具 (0)'],
    [{ totalTools: 18, enabledTools: 18, unprobedCount: 0 }, '暴露工具 (18)'],
    [{ totalTools: 18, enabledTools: 12, unprobedCount: 0 }, '暴露工具 (12/18)'],
  ])('formats tools tab label %o -> %s', (input, expected) => {
    expect(formatProjectToolsTabLabel(input)).toBe(expected);
  });

  it.each([
    [
      {
        pickedRoot: 'D:/Workspaces/demo-studio',
        currentId: '',
        currentName: '',
        idDirty: false,
        nameDirty: false,
      },
      { nextId: 'demo-studio', nextName: '' },
    ],
    [
      {
        pickedRoot: 'D:/Workspaces/Alpha App',
        currentId: 'demo-studio',
        currentName: '',
        idDirty: false,
        nameDirty: false,
      },
      { nextId: 'Alpha-App', nextName: 'Alpha App' },
    ],
    [
      {
        pickedRoot: 'D:/Workspaces/nova-api',
        currentId: 'Alpha-App',
        currentName: 'Alpha App',
        idDirty: false,
        nameDirty: false,
      },
      { nextId: 'nova-api', nextName: '' },
    ],
    [
      {
        pickedRoot: 'D:/Workspaces/nova-api',
        currentId: 'custom-id',
        currentName: 'Custom Name',
        idDirty: true,
        nameDirty: true,
      },
      { nextId: 'custom-id', nextName: 'Custom Name' },
    ],
  ])('resolves auto-fill on root pick %o', (input, expected) => {
    expect(resolveProjectAutoFillOnPick(input)).toEqual(expected);
  });
});

describe('AddProjectDialog & ProjectIsolatedAccessDialog', () => {
  it('places project root input before project id and display name with single concise hint', () => {
    const html = renderWithProviders(
      createElement(AddProjectDialog, {
        open: true,
        onOpenChange: () => {},
        existingColors: [],
        onCreated: () => {},
      }),
    );
    const rootPos = html.indexOf('项目根目录');
    const idPos = html.indexOf('项目 ID');
    const namePos = html.indexOf('显示名称');
    expect(rootPos).toBeGreaterThan(-1);
    expect(idPos).toBeGreaterThan(rootPos);
    expect(namePos).toBeGreaterThan(idPos);
    expect(html).toContain('项目 ID 支持英文字母、数字、- 和 _');
    expect(html).not.toContain('英文字母（不限大小写）');
  });

  it.each([
    [false, true],
    [true, false],
  ])(
    'isolated access dialog warning visibility for hasEnabledUpstreams=%s',
    (hasEnabled, expectWarn) => {
      const html = renderWithProviders(
        createElement(ProjectIsolatedAccessDialog, {
          open: true,
          onOpenChange: () => {},
          projectId: 'demo',
          projectName: 'Demo',
          entryUrl: 'http://127.0.0.1:18765/gateway?project=demo',
          entryTokens: [],
          hasEnabledUpstreams: hasEnabled,
        }),
      );
      if (expectWarn) expect(html).toContain('暂无已启用的专属服务');
      else expect(html).not.toContain('暂无已启用的专属服务');
    },
  );
});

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
    expect(html).toContain('添加专属服务');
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

  it('disables simulate route button when all exclusive services are disabled and formats bound nodes', () => {
    const html = renderCanvas({
      onlineClients: [globalClient, boundClient],
      boundClientIds: new Set(['proj-cli']),
      projectServers: [sampleServers[1]],
      otherProjectsCount: 0,
      otherUpstreamsCount: 0,
    });
    expect(html).toContain('Claude Code');
    expect(html).not.toContain('Global IDE');
    expect(html).toMatch(/disabled=""[^>]*>.*模拟路由/);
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

describe('site-wide terminology unification guard', () => {
  it('ensures zero stale occurrences of legacy unprobed and project-view terms across ui/src', () => {
    const legacyTerms = [`${'未'}${'探测'}`, `${'项目'}${'视图'}`, `${'待'}${'机'}`];
    const uiSrcDir = path.resolve(process.cwd(), 'src');
    const staleHits: string[] = [];

    const walk = (dir: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const abs = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(abs);
        else if (/\.(ts|tsx)$/.test(entry.name)) {
          const text = fs.readFileSync(abs, 'utf8');
          if (legacyTerms.some((term) => text.includes(term))) {
            staleHits.push(path.relative(uiSrcDir, abs));
          }
        }
      }
    };
    walk(uiSrcDir);
    expect(staleHits).toEqual([]);
  });
});

describe('ProjectsPage interactive v3 flows', () => {
  let cleanupDom: (() => void) | null = null;

  afterEach(() => {
    clearPageCache();
    vi.restoreAllMocks();
    cleanupDom?.();
    cleanupDom = null;
  });

  function mountPage(props: Parameters<typeof ProjectsPage>[0]) {
    const dom = installMiniDom({ rafMode: 'noop', matchMediaDefault: true, canvasContext: false });
    cleanupDom = dom.cleanup;
    const host = dom.doc.createElement('div');
    dom.doc.body.appendChild(host);
    const root = createRoot(host as unknown as Element);
    const render = () =>
      act(async () => {
        root.render(createElement(Provider, { delay: 0 }, createElement(ProjectsPage, props)));
        await Promise.resolve();
        await Promise.resolve();
      });
    const unmount = () => act(async () => root.unmount());
    return { host, render, unmount };
  }

  it('renders 2-column project list without redundant headers, missing-dir badges or card isolated-access buttons', async () => {
    vi.spyOn(api, 'listProjects').mockResolvedValue({
      items: [
        makeProjectSummary({
          id: 'alpha',
          name: 'Alpha Studio',
          rootExists: false,
          note: 'Web studio',
          upstreamCount: 2,
          projectUpstreamCount: 2,
          onlineSessions: 1,
        }),
        makeProjectSummary({ id: 'empty-proj', name: 'Empty Project', color: '#3B82F6' }),
      ],
    });
    vi.spyOn(api, 'listUpstreams').mockResolvedValue({
      globalRevision: 'rev-g1',
      items: [
        makeUpstreamSummary({ scope: 'alpha', name: 'docs', title: 'Docs' }),
        makeUpstreamSummary({
          scope: 'alpha',
          name: 'legacy',
          title: 'Legacy',
          transport: 'http',
          enabled: false,
          status: 'disabled',
          health: 'disabled',
        }),
      ],
    });

    const { host, render, unmount } = mountPage({
      selectedProjectId: null,
      onSelectProject: () => {},
      refreshTrigger: 0,
    });
    await render();

    const text = host.textContent;
    expect(host.findAll((el) => el.className.includes('lg:grid-cols-2')).length).toBeGreaterThan(0);
    for (const expected of [
      '共 2 个项目',
      'Alpha Studio',
      '1 活跃会话',
      '待连接',
      '已停用',
      '未配置服务 · 点击进入添加项目专属 MCP',
    ]) {
      expect(text).toContain(expected);
    }
    for (const absent of ['已添加项目', '目录不存在', '自动路由就绪', '独立接入']) {
      expect(text).not.toContain(absent);
    }
    const addBtn = host.findFirst(
      (el) => el.tagName === 'BUTTON' && el.textContent.includes('添加项目'),
    );
    expect(addBtn).not.toBeNull();
    await act(async () => {
      addBtn?.click();
    });
    expect(
      host.findFirst((el) => el.getAttribute('data-testid') === 'mock-dialog')?.textContent,
    ).toContain('项目根目录');
    await unmount();
  });

  it('supports 3-tab detail switching, inline upstream switch, batch test and openUpstream navigation', async () => {
    const docsDef = {
      transport: 'stdio' as const,
      command: 'npx',
      args: ['-y', 'demo-docs'],
      enabled: true,
    };
    const projectDetail: ProjectDetail = {
      id: 'alpha',
      revision: 'rev-p1',
      entryUrl: 'http://127.0.0.1:18765/gateway?project=alpha',
      rootExists: false,
      manifest: {
        name: 'Alpha Studio',
        root: 'D:/Workspaces/alpha',
        description: null,
        note: 'Core workspace',
        color: '#2CAF42',
        upstreams: {
          docs: docsDef,
          legacy: { transport: 'http', url: 'http://127.0.0.1:9000/mcp', enabled: false },
        },
        disabledTools: [],
      },
      onlineSessions: [],
      recentCall: null,
      callStats7d: [],
      knownAgents: [],
    };
    const preview: ViewPreview = {
      project: 'alpha',
      agent: 'all',
      totalTools: 0,
      estimatedTokens: 0,
      instructions: null,
      tools: [],
    };
    const docsSummary = makeUpstreamSummary({ scope: 'alpha', name: 'docs', title: 'Docs' });
    const docsDetail: UpstreamDetail = {
      serviceId: 'alpha/docs',
      scope: 'alpha',
      name: 'docs',
      icon: null,
      revision: 'rev-u1',
      status: 'unprobed',
      health: 'unprobed',
      lifecycle: makeLifecycle(),
      estimatedTokens: 0,
      originalEstimatedTokens: 0,
      failure: null,
      definition: docsDef,
      redactedDefinition: docsDef,
      catalogFetchedAt: null,
      instructions: null,
      instances: [],
      tools: [],
      whereUsed: {
        scope: 'alpha',
        configuredProjects: ['alpha'],
        visibleAgents: [],
        actualCalls7d: [],
      },
      recentErrors: [],
    };

    const calls: Array<{ endpoint: string; method?: string; body?: string }> = [];
    vi.spyOn(api, 'fetchProjectDetail').mockImplementation(async (id) => {
      calls.push({ endpoint: `/projects/${id}` });
      return projectDetail;
    });
    vi.spyOn(api, 'previewProjectTools').mockImplementation(async (id, agent) => {
      calls.push({ endpoint: `/projects/${id}/preview?agent=${agent ?? ''}` });
      return preview;
    });
    vi.spyOn(api, 'listUpstreams').mockImplementation(async () => {
      calls.push({ endpoint: '/upstreams' });
      return { globalRevision: 'rev-g1', items: [docsSummary] };
    });
    vi.spyOn(api, 'fetchTokens').mockImplementation(async () => {
      calls.push({ endpoint: '/tokens' });
      return {
        revision: 'rev-t1',
        listen: '127.0.0.1:18765',
        mcpBaseUrl: 'http://127.0.0.1:18765/gateway',
        adminToken: 'zv_adm_test',
        entryTokens: [],
      };
    });
    vi.spyOn(api, 'fetchOverview').mockImplementation(async () => {
      calls.push({ endpoint: '/overview' });
      return makeEmptyOverview();
    });
    vi.spyOn(api, 'fetchUpstreamDetail').mockImplementation(async (scope, name) => {
      calls.push({ endpoint: `/upstreams/${scope}/${name}` });
      return docsDetail;
    });
    vi.spyOn(api, 'updateUpstream').mockImplementation(async (scope, name, payload) => {
      calls.push({
        endpoint: `/upstreams/${scope}/${name}`,
        method: 'PUT',
        body: JSON.stringify(payload),
      });
      return { ok: true, revision: 'rev-u2', autoProbing: false };
    });
    vi.spyOn(api, 'testUpstreamConnection').mockImplementation(async (payload) => {
      calls.push({ endpoint: '/upstreams/test', method: 'POST', body: JSON.stringify(payload) });
      return {
        ok: true,
        durationMs: 42,
        tools: [],
        serverInfo: null,
        instructions: null,
        error: null,
        stderrTail: [],
      };
    });

    const onOpenUpstream = vi.fn();
    const { host, render, unmount } = mountPage({
      selectedProjectId: 'alpha',
      onSelectProject: () => {},
      refreshTrigger: 0,
      onSubscribeGatewayEvent: () => () => {},
      onOpenUpstream,
    });
    await render();

    for (const expected of [
      'Alpha Studio',
      'D:/Workspaces/alpha',
      '专属服务 (2)',
      '实时路由',
      '暴露工具 · 待连接',
      '1 项待连接 · 1 项已停用',
    ]) {
      expect(host.textContent).toContain(expected);
    }
    expect(host.textContent).not.toContain('#2CAF42');
    expect(host.textContent).not.toContain('目录不存在');

    const manageBtn = host.findFirst(
      (el) => el.tagName === 'BUTTON' && el.textContent.trim() === '管理',
    );
    expect(manageBtn).not.toBeNull();
    await act(async () => {
      manageBtn?.click();
    });
    expect(onOpenUpstream).toHaveBeenCalledWith('alpha', 'docs');

    const batchBtn = host.findFirst(
      (el) => el.tagName === 'BUTTON' && el.textContent.includes('测试待连接 (1)'),
    );
    expect(batchBtn).not.toBeNull();
    await act(async () => {
      batchBtn?.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(calls.some((c) => c.endpoint === '/upstreams/test' && c.method === 'POST')).toBe(true);

    const switchBtn = host.findFirst(
      (el) =>
        el.tagName === 'BUTTON' &&
        el.getAttribute('role') === 'switch' &&
        el.getAttribute('aria-label')?.includes('docs') === true,
    );
    expect(switchBtn).not.toBeNull();
    await act(async () => {
      switchBtn?.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    const putCall = calls.find((c) => c.endpoint === '/upstreams/alpha/docs' && c.method === 'PUT');
    expect(JSON.parse(putCall?.body || '{}').definition.enabled).toBe(false);

    // Switch tabs to verify Live Route and Exposed Tools and confirm no duplicate mt-4 spacing in content area
    expect(host.findFirst((el) => el.getAttribute('role') === 'tabpanel')?.className).toContain(
      'mt-0',
    );
    for (const [tabLabel, expectedText] of [
      ['实时路由', '等待会话命中此项目'],
      ['暴露工具', '项服务待连接，连接后可查看暴露工具'],
    ] as const) {
      const tabBtn = host.findFirst(
        (el) => el.getAttribute('role') === 'tab' && el.textContent.includes(tabLabel),
      );
      await act(async () => {
        tabBtn?.click();
        await Promise.resolve();
      });
      expect(host.textContent).toContain(expectedText);
      expect(host.findFirst((el) => el.getAttribute('role') === 'tabpanel')?.className).toContain(
        'mt-0',
      );
    }

    await unmount();
  });

  it('renders loading skeleton before listProjects resolves without flashing empty state', async () => {
    let resolveList!: (value: { items: ProjectSummary[] }) => void;
    const pendingList = new Promise<{ items: ProjectSummary[] }>((resolve) => {
      resolveList = resolve;
    });
    vi.spyOn(api, 'listProjects').mockReturnValueOnce(pendingList);
    vi.spyOn(api, 'listUpstreams').mockResolvedValueOnce({ globalRevision: 'rev-1', items: [] });

    const { host, render, unmount } = mountPage({
      selectedProjectId: null,
      onSelectProject: () => {},
      refreshTrigger: 0,
    });
    await render();

    expect(
      host.findAll((el) => el.getAttribute('data-testid') === 'projects-list-skeleton'),
    ).toHaveLength(1);
    expect(host.textContent).not.toContain('暂无项目');

    await act(async () => {
      resolveList({ items: [] });
      await pendingList;
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(
      host.findAll((el) => el.getAttribute('data-testid') === 'projects-list-skeleton'),
    ).toHaveLength(0);
    expect(host.textContent).toContain('暂无项目');
    expect(host.textContent).not.toContain('共 0 个项目');
    expect(
      host.findAll((el) => el.tagName === 'BUTTON' && el.textContent.includes('添加项目')),
    ).toHaveLength(1);
    await unmount();
  });
});
