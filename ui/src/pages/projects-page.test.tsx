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
import type { ProjectDetail, ProjectSummary, ViewPreview } from '@/lib/api';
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
    expect(unprobedMix.unprobedNames).toEqual(['db', 'docs', 'cache']);
    expect(unprobedMix.disabledCount).toBe(1);
    expect(unprobedMix.enabledCount).toBe(3);

    const readyMix = summarizeProjectExclusiveServices([
      { name: 'db', enabled: true, health: 'ready', toolCount: 12, estimatedTokens: 6400 },
      { name: 'docs', enabled: true, health: 'running', toolCount: 30, estimatedTokens: 12000 },
    ]);
    expect(readyMix.totalTools).toBe(42);
    expect(readyMix.totalTokens).toBe(18400);
  });

  it.each([
    [{ totalTools: 0, enabledTools: 0, unprobedCount: 2 }, '可用工具 · 待连接'],
    [{ totalTools: 0, enabledTools: 0, unprobedCount: 0 }, '可用工具 (0)'],
    [{ totalTools: 18, enabledTools: 18, unprobedCount: 0 }, '可用工具 (18)'],
    [{ totalTools: 18, enabledTools: 12, unprobedCount: 0 }, '可用工具 (12/18)'],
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
      if (expectWarn) expect(html).toContain('暂无已启用的项目服务');
      else expect(html).not.toContain('暂无已启用的项目服务');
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
        makeUpstreamSummary({
          scope: 'global',
          name: 'docs',
          title: 'Docs',
          projectScope: { mode: 'selected', projects: ['alpha'] },
        }),
        makeUpstreamSummary({
          scope: 'global',
          name: 'legacy',
          title: 'Legacy',
          transport: 'http',
          enabled: false,
          status: 'disabled',
          health: 'disabled',
          projectScope: { mode: 'selected', projects: ['alpha'] },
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
      '未配置服务 · 点击进入关联或新建服务',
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

  it('supports unified Project Services tab, shared indicator, picker association, remove, delete impact, and tab switching', async () => {
    const docsDef = {
      transport: 'stdio' as const,
      command: 'npx',
      args: ['-y', 'demo-docs'],
      enabled: true,
      projectScope: { mode: 'selected' as const, projects: ['alpha', 'beta'] },
    };
    const legacyDef = {
      transport: 'http' as const,
      url: 'http://127.0.0.1:9000/mcp',
      enabled: false,
      projectScope: { mode: 'selected' as const, projects: ['alpha'] },
    };
    const allUpstreams = [
      makeUpstreamSummary({ name: 'global-only', title: 'Global Only' }),
      makeUpstreamSummary({
        name: 'docs',
        title: 'Docs',
        projectScope: { mode: 'selected', projects: ['alpha', 'beta'] },
      }),
      makeUpstreamSummary({
        name: 'legacy',
        title: 'Legacy',
        transport: 'http',
        enabled: false,
        status: 'disabled',
        health: 'disabled',
        projectScope: { mode: 'selected', projects: ['alpha'] },
      }),
      makeUpstreamSummary({
        name: 'spare-mcp',
        title: 'Spare MCP',
        projectScope: { mode: 'unassigned', projects: [] },
      }),
    ];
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
        upstreams: { docs: docsDef, legacy: legacyDef },
        disabledTools: [],
      },
      services: allUpstreams.filter((u) => u.projectScope.projects.includes('alpha')),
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

    const calls: Array<{ endpoint: string; method?: string; body?: string }> = [];
    vi.spyOn(api, 'fetchProjectDetail').mockResolvedValue(projectDetail);
    vi.spyOn(api, 'previewProjectTools').mockResolvedValue(preview);
    vi.spyOn(api, 'listUpstreams').mockResolvedValue({
      globalRevision: 'rev-g1',
      items: allUpstreams,
    });
    vi.spyOn(api, 'listProjects').mockResolvedValue({
      items: [
        makeProjectSummary({ id: 'alpha', name: 'Alpha Studio', color: '#2CAF42' }),
        makeProjectSummary({ id: 'beta', name: 'Beta App', color: '#3B82F6' }),
      ],
    });
    vi.spyOn(api, 'fetchTokens').mockResolvedValue({
      revision: 'rev-t1',
      listen: '127.0.0.1:18765',
      mcpBaseUrl: 'http://127.0.0.1:18765/gateway',
      adminToken: 'zv_adm_test',
      entryTokens: [],
    });
    vi.spyOn(api, 'fetchOverview').mockResolvedValue(makeEmptyOverview());
    vi.spyOn(api, 'updateProjectServices').mockImplementation(async (pid, payload) => {
      calls.push({
        endpoint: `/projects/${pid}/services`,
        method: 'PUT',
        body: JSON.stringify(payload),
      });
      return {
        ok: true,
        projectId: pid,
        globalRevision: 'rev-g2',
        serviceNames: payload.serviceNames,
        added: [],
        removed: ['docs'],
        transitionedToUnassigned: [],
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

    for (const s of ['Alpha Studio', 'D:/Workspaces/alpha', '项目服务 (2)', '共用 2 项目']) {
      expect(host.textContent).toContain(s);
    }
    for (const s of ['关联已有服务', '新建服务', '实时路由', '可用工具 · 待连接']) {
      expect(host.textContent).toContain(s);
    }
    for (const s of ['~0k', '1 项待连接', '1 项已停用']) {
      expect(host.textContent).toContain(s);
    }
    expect(host.textContent).not.toMatch(/专属服务 \(2\)|共 2 个项目服务/);

    const clickAct = (label: string, includes = false) =>
      act(async () => {
        host
          .findFirst(
            (el) =>
              el.tagName === 'BUTTON' &&
              (includes ? el.textContent.includes(label) : el.textContent.trim() === label),
          )
          ?.click();
        await Promise.resolve();
        await Promise.resolve();
      });
    await clickAct('管理');
    expect(onOpenUpstream).toHaveBeenCalledWith('global', 'docs');
    await clickAct('移出项目');
    await clickAct('确认移出');
    const putSvc = calls.find(
      (c) => c.endpoint === '/projects/alpha/services' && c.method === 'PUT',
    );
    expect(JSON.parse(putSvc?.body || '{}').serviceNames).toEqual(['legacy']);
    await clickAct('关联已有服务', true);
    const pickerDialog = host.findFirst((el) => el.getAttribute('data-testid') === 'mock-dialog');
    expect(pickerDialog?.textContent).toContain('Spare MCP');
    expect(pickerDialog?.textContent).toContain('未关联');
    expect(pickerDialog?.textContent).not.toContain('Global Only');
    await clickAct('删除');
    expect(host.textContent).toContain('关联的 2 个 MCP 服务本体均会保留');
    expect(host.textContent).toContain('仅关联本项目的 1 个服务将自动转入「未关联」备用');

    for (const [tabLabel, expectedText] of [
      ['实时路由', '等待会话命中此项目'],
      ['可用工具', '项服务待连接，连接后可查看可用工具'],
    ] as const) {
      await act(async () => {
        host
          .findFirst((el) => el.getAttribute('role') === 'tab' && el.textContent.includes(tabLabel))
          ?.click();
        await Promise.resolve();
      });
      expect(host.textContent).toContain(expectedText);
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
