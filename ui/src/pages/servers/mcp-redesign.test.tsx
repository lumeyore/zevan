import { act, type ComponentType, createElement, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TooltipProvider } from '@/components/motion/tooltip';
import type { ProjectScope, UpstreamDetail } from '@/lib/api';
import * as api from '@/lib/api';
import { LocaleProvider } from '@/lib/i18n';
import { clearPageCache } from '@/lib/page-cache';
import { ThemeProvider } from '@/lib/theme';
import { UpstreamsPage } from '@/pages/upstreams-page';
import { makeLifecycle, makeProjectSummary, makeUpstreamSummary } from '@/test-utils/fixtures';
import { installMiniDom, type MiniElement } from '@/test-utils/mini-dom';
import * as mcpApi from './mcp-v3-api';
import { parseSmartPasteMcpConfig } from './mcp-v3-helpers';

vi.mock('@/components/ui/overlays', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/ui/overlays')>();
  return {
    ...actual,
    Dialog: ({ open, children }: { open: boolean; children?: ReactNode }) =>
      open ? createElement('div', { 'data-testid': 'mock-dialog' }, children) : null,
    DialogContent: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
    DialogHeader: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
    DialogTitle: ({ children }: { children?: ReactNode }) => createElement('h2', null, children),
    DialogDescription: ({ children }: { children?: ReactNode }) =>
      createElement('p', null, children),
    DialogFooter: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
  };
});

const Provider = TooltipProvider as ComponentType<{ delay?: number; children?: ReactNode }>;

function makeDetail(
  name: string,
  projectScope: ProjectScope,
  overrides: Partial<UpstreamDetail> = {},
): mcpApi.UpstreamDetailV3 {
  return {
    serviceId: `global/${name}`,
    scope: 'global',
    name,
    icon: null,
    revision: 'rev-1',
    status: 'running',
    health: 'running',
    lifecycle: makeLifecycle({ managed: true, memoryBytes: 48 * 1024 * 1024 }),
    estimatedTokens: 1200,
    originalEstimatedTokens: 1200,
    failure: null,
    projectScope,
    definition: {
      transport: 'stdio',
      enabled: true,
      command: 'npx',
      args: ['-y', `@example/${name}`],
      env: { API_TOKEN: 'secret-token-123' },
      projectScope,
    },
    redactedDefinition: {
      transport: 'stdio',
      enabled: true,
      command: 'npx',
      args: ['-y', `@example/${name}`],
      env: { API_TOKEN: '***' },
      projectScope,
    },
    catalogFetchedAt: 1700000000,
    instructions: null,
    instances: [],
    tools: [
      {
        originalName: 'search',
        exposedName: `${name}__search`,
        effectiveName: `${name}__search`,
        aliasSuffix: null,
        description: 'Search records',
        effectiveDescription: 'Search records',
        overrideSource: 'upstream',
        aliasSource: 'upstream',
        descriptionSource: 'upstream',
        inputSchema: {},
        estimatedTokens: 200,
        originalEstimatedTokens: 200,
        allowed: true,
        projectDisabled: false,
        calls7d: 5,
        failed7d: 0,
      },
    ],
    whereUsed: {
      scope: 'global',
      configuredProjects: projectScope.projects,
      visibleAgents: [],
      actualCalls7d: [],
    },
    recentErrors: [],
    ...overrides,
  };
}

function setReactControlValue(el: MiniElement | null, value: string) {
  expect(el).not.toBeNull();
  const propsKey = Object.keys(el ?? {}).find((k) => k.startsWith('__reactProps$'));
  const props = (
    el as unknown as Record<string, { onChange?: (ev: { target: { value: string } }) => void }>
  )[propsKey as string];
  props.onChange?.({ target: { value } });
}

async function flushMicrotasks() {
  for (let i = 0; i < 6; i += 1) {
    await Promise.resolve();
  }
}

async function click(target?: MiniElement | null) {
  expect(target).toBeTruthy();
  await act(async () => {
    target?.click();
    await flushMicrotasks();
  });
}

describe('parseSmartPasteMcpConfig smart-paste parser', () => {
  it('parses mcpServers JSON, npx/uvx commands, and remote HTTP/SSE URLs', () => {
    const jsonRes = parseSmartPasteMcpConfig(
      JSON.stringify({
        mcpServers: {
          playwright: { command: 'npx', args: ['-y', '@playwright/mcp'], env: { HEADLESS: '1' } },
        },
      }),
    );
    expect(jsonRes).toMatchObject({
      name: 'playwright',
      transport: 'stdio',
      command: 'npx',
      args: ['-y', '@playwright/mcp'],
      env: { HEADLESS: '1' },
    });

    const npxRes = parseSmartPasteMcpConfig(
      'npx -y @modelcontextprotocol/server-filesystem D:/MySpace',
    );
    expect(npxRes).toMatchObject({
      name: 'filesystem',
      transport: 'stdio',
      command: 'npx',
      args: ['-y', '@modelcontextprotocol/server-filesystem', 'D:/MySpace'],
    });

    const uvxRes = parseSmartPasteMcpConfig('uvx mcp-server-sqlite --db-path data.db');
    expect(uvxRes).toMatchObject({
      name: 'sqlite',
      transport: 'stdio',
      command: 'uvx',
    });

    const urlRes = parseSmartPasteMcpConfig('http://127.0.0.1:18731/mcp');
    expect(urlRes).toMatchObject({
      transport: 'http',
      url: 'http://127.0.0.1:18731/mcp',
    });
  });
});

describe('Zevan v0.3.0 MCP Management Redesign (Wave 2A)', () => {
  let teardown: (() => void) | null = null;

  afterEach(() => {
    clearPageCache();
    vi.restoreAllMocks();
    teardown?.();
    teardown = null;
  });

  function mountUpstreamsPage(items: mcpApi.UpstreamSummaryV3[]) {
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

    vi.spyOn(api, 'listUpstreams').mockResolvedValue({ globalRevision: 'rev-1', items });
    vi.spyOn(api, 'listProjects').mockResolvedValue({
      items: [makeProjectSummary({ id: 'zevan', name: 'zevan', color: '#10b981' })],
    });
    vi.spyOn(api, 'listServiceOverrides').mockResolvedValue({
      revision: 'rev-1',
      serviceId: 'global/demo',
      orphanedCount: 0,
      items: [],
    });
    vi.spyOn(api, 'scanLocalConfigs').mockResolvedValue({
      files: [],
      conflicts: [],
      candidates: [
        {
          rawName: 'context7',
          suggestedName: 'context7',
          suggestedScope: 'global',
          sourceLabel: 'Claude Code',
          clientName: 'Claude Code',
          scopeKind: 'user',
          sourcePath: '/mock/claude/.claude.json',
          transport: 'stdio',
          command: 'npx',
          args: ['-y', '@upstash/context7-mcp'],
          env: {},
          headers: {},
          suggestedShare: 'global',
          enabled: true,
          fingerprint: 'fp-context7',
          warnings: [],
          redacted: {
            command: 'npx',
            args: ['-y', '@upstash/context7-mcp'],
            env: {},
            headers: {},
            endpointSummary: 'npx -y @upstash/context7-mcp',
          },
        },
      ],
    });

    const renderPage = async () => {
      await act(async () => {
        root.render(
          <LocaleProvider initialLocale="zh-CN" initialPreference="zh-CN" persist={false}>
            <ThemeProvider>
              <Provider delay={0}>
                <UpstreamsPage refreshTrigger={0} />
              </Provider>
            </ThemeProvider>
          </LocaleProvider>,
        );
        await flushMicrotasks();
      });
    };

    return { dom, host, renderPage };
  }

  it('loads the online market from the MCP tab', async () => {
    const { host, renderPage } = mountUpstreamsPage([]);
    vi.spyOn(api, 'apiRequest').mockResolvedValue({
      servers: [{ server: { name: 'org.example/market-fixture' } }],
    });
    await renderPage();
    await act(async () => {
      host.findFirst((el) => el.getAttribute('data-mcp-tab') === 'market')?.click();
      await import('../market/Market');
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 25));
    });
    expect(host.textContent).toContain('market-fixture');
  });

  it('renders dual tabs, white-bordered scope groups, offline lastError strip, and deep-links to Runtime stderr', async () => {
    const items: mcpApi.UpstreamSummaryV3[] = [
      {
        ...makeUpstreamSummary({
          name: 'cua-driver',
          status: 'running',
          health: 'running',
          managed: true,
          exposedTools: 14,
          totalTools: 18,
          estimatedTokens: 2700,
          projectScope: { mode: 'all', projects: [] },
        }),
        lifecycle: makeLifecycle({ managed: true, memoryBytes: 48 * 1024 * 1024 }),
      },
      {
        ...makeUpstreamSummary({
          name: 'postgres-local',
          status: 'failed',
          health: 'offline',
          managed: true,
          projectScope: { mode: 'all', projects: [] },
        }),
        lastError: 'Missing required env DATABASE_URL',
      },
      makeUpstreamSummary({
        name: 'feishu-lark',
        status: 'running',
        health: 'running',
        projectScope: { mode: 'selected', projects: ['zevan'] },
      }),
      makeUpstreamSummary({
        name: 'figma-dev',
        status: 'disabled',
        health: 'disabled',
        enabled: false,
        projectScope: { mode: 'unassigned', projects: [] },
      }),
    ];

    const stderrSpy = vi.spyOn(mcpApi, 'fetchServerStderr').mockResolvedValue({
      serverId: 'postgres-local',
      lines: ['Error: Missing required environment variable DATABASE_URL', 'Process exited 1'],
      lastError: 'Missing required env DATABASE_URL',
      updatedAt: 1797236400,
    });
    const callsSpy = vi.spyOn(api, 'listCalls').mockResolvedValue({
      total: 1,
      page: 1,
      pageSize: 15,
      totalPages: 1,
      statusCounts: { all: 1, ok: 0, toolError: 0, failed: 1, blocked: 0, cancelled: 0 },
      items: [
        {
          id: 99,
          ts: 1797236400,
          sessionId: 'sess-1',
          project: 'global',
          agent: 'Claude Code',
          clientKind: 'claude',
          upstream: 'postgres-local',
          tool: 'query',
          durationMs: 45,
          status: 'error',
          error: 'DATABASE_URL missing',
        },
      ],
    });
    vi.spyOn(api, 'fetchUpstreamDetail').mockImplementation(async (_scope, name) =>
      makeDetail(
        name,
        { mode: 'all', projects: [] },
        name === 'postgres-local' ? { status: 'failed', health: 'offline' } : {},
      ),
    );

    const { host, renderPage } = mountUpstreamsPage(items);
    await renderPage();

    // Top 36px frameless underline tabs present with muted discovery count (no gray pill trough)
    const topTabsHeader = host.findFirst((el) => el.getAttribute('data-mcp-top-tabs') === 'true');
    const servicesTab = host.findFirst((el) => el.getAttribute('data-mcp-tab') === 'services');
    const discoveredTab = host.findFirst((el) => el.getAttribute('data-mcp-tab') === 'discovered');
    const topTabList = host.findFirst((el) => el.getAttribute('role') === 'tablist');
    expect(topTabsHeader?.className).toContain('h-[44px]');
    expect(topTabList?.className).not.toContain('bg-card-subtle');
    expect(
      servicesTab?.findFirst((el) => el.getAttribute('data-tab-indicator') === 'active')?.className,
    ).toContain('h-[2px]');
    expect(discoveredTab).not.toBeNull();
    expect(
      host.findFirst((el) => el.getAttribute('data-mcp-discovery-badge') === 'true')?.textContent,
    ).toBe('1');
    // Scheme C canvas-blended toolbar (no second full-bleed border-b) over p-0 scrollport
    const toolbarWrap = host.findFirst((el) => el.getAttribute('data-mcp-toolbar-wrap') === 'true');
    expect(toolbarWrap?.className).not.toContain('border-b');
    expect(toolbarWrap?.className).toContain('bg-[var(--zv-canvas)]');
    expect(
      host.findFirst((el) => el.getAttribute('data-mcp-scroll') === 'true')?.className,
    ).toContain('p-0');

    // Frameless scope group headers in Global -> Project -> Unassigned order
    const headers = host.findAll((el) => el.getAttribute('data-mcp-group-header') !== null);
    expect(headers.map((h) => h.getAttribute('data-mcp-group-header'))).toEqual([
      'global',
      'proj:zevan',
      'unassigned',
    ]);
    expect(headers[0]?.className).toContain('border-0');
    expect(headers[0]?.className).toContain('bg-[var(--row-surface)]');
    expect(headers[0]?.className).not.toContain('bg-transparent');
    expect(headers[0]?.className).toContain('rounded-[7px]');

    // Offline card displays inline lastError and View Error deep-link
    const errStrip = host.findFirst(
      (el) => el.getAttribute('data-mcp-offline-strip') === 'postgres-local',
    );
    expect(errStrip?.textContent).toContain('Missing required env DATABASE_URL');

    const viewErrBtn = host.findFirst(
      (el) => el.getAttribute('data-mcp-view-error') === 'postgres-local',
    );
    await click(viewErrBtn);

    // Opens 3-tab Detail directly on Runtime & Debug tab and loads /api/v1/servers/{id}/stderr + calls
    expect(
      host.findFirst((el) => el.getAttribute('data-mcp-detail-runtime') === 'true'),
    ).not.toBeNull();
    expect(stderrSpy).toHaveBeenCalledWith('postgres-local');
    expect(callsSpy).toHaveBeenCalledWith({ upstream: 'postgres-local', page: 1, pageSize: 15 });
    expect(
      host.findFirst((el) => el.getAttribute('data-mcp-stderr-console') === 'true')?.textContent,
    ).toContain('Missing required environment variable DATABASE_URL');

    // Switch to Connection Config tab and verify 36px frameless underline detail tabs
    const detailTabsBar = host.findFirst(
      (el) => el.getAttribute('data-mcp-detail-tabs') === 'true',
    );
    expect(detailTabsBar?.className).toContain('h-[44px]');
    const configTab = host.findFirst((el) => el.getAttribute('data-mcp-detail-tab') === 'config');
    await click(configTab);
    expect(
      configTab?.findFirst((el) => el.getAttribute('data-tab-indicator') === 'active')?.className,
    ).toContain('h-[2px]');
    const configPanel = host.findFirst(
      (el) => el.getAttribute('data-mcp-detail-config') === 'true',
    );
    expect(configPanel?.textContent).toContain('API_TOKEN=***');
    await click(
      host.findFirst((el) => el.getAttribute('data-mcp-config-toggle-secrets') === 'true'),
    );
    expect(configPanel?.textContent).toContain('API_TOKEN=secret-token-123');

    // Back button returns to browse view
    await click(host.findFirst((el) => el.getAttribute('data-mcp-detail-back') === 'true'));
    expect(host.findFirst((el) => el.getAttribute('data-mcp-toolbar') === 'true')).not.toBeNull();
  });

  it('supports hover quick action strip, Scheme B bulk bar calling /upstreams/batch, and Local Discovery adoption', async () => {
    const items: mcpApi.UpstreamSummaryV3[] = [
      makeUpstreamSummary({
        name: 'cua-driver',
        status: 'running',
        health: 'running',
        managed: true,
        projectScope: { mode: 'selected', projects: ['zevan'] },
      }),
      makeUpstreamSummary({
        name: 'openviking',
        transport: 'http',
        status: 'ready',
        health: 'ready',
        managed: false,
        projectScope: { mode: 'all', projects: [] },
      }),
    ];

    const sleepSpy = vi.spyOn(api, 'sleepUpstream').mockResolvedValue({
      ok: true,
      scope: 'global',
      name: 'cua-driver',
      status: 'sleeping',
      health: 'ready',
      lifecycle: makeLifecycle({ managed: true }),
    });
    const batchSpy = vi.spyOn(mcpApi, 'batchUpstreams').mockResolvedValue({
      ok: true,
      updated: ['cua-driver', 'openviking'],
      skipped: [],
      revision: 'rev-2',
    });
    const adoptSpy = vi.spyOn(api, 'applyImportCandidates').mockResolvedValue({
      ok: true,
      imported: 1,
      created: 1,
      updated: 0,
    });

    const { host, renderPage } = mountUpstreamsPage(items);
    await renderPage();

    // Open hover/click quick action strip on cua-driver and click Sleep
    const stripTrigger = host.findFirst(
      (el) => el.getAttribute('data-mcp-strip-trigger') === 'cua-driver',
    );
    await click(stripTrigger);
    const sleepBtn = host.findFirst((el) => el.getAttribute('data-mcp-action') === 'sleep-wake');
    expect(sleepBtn).not.toBeNull();
    await click(sleepBtn);
    expect(sleepSpy).toHaveBeenCalledWith('global', 'cua-driver');

    // Enter Scheme B Bulk Manage mode: clicking a card selects it instead of navigating to Detail
    await click(host.findFirst((el) => el.getAttribute('data-mcp-bulk-toggle') === 'true'));
    expect(host.findFirst((el) => el.getAttribute('data-mcp-bulk-bar') === 'true')).not.toBeNull();

    await click(host.findFirst((el) => el.getAttribute('data-mcp-card') === 'cua-driver'));
    expect(host.findFirst((el) => el.getAttribute('data-mcp-detail-view') !== null)).toBeNull();
    expect(
      host
        .findFirst((el) => el.getAttribute('data-mcp-bulk-count') !== null)
        ?.getAttribute('data-mcp-bulk-count'),
    ).toBe('1');

    // Select all and invoke Set Global batch action
    await click(host.findFirst((el) => el.getAttribute('data-mcp-bulk-select-all') === 'true'));
    await click(host.findFirst((el) => el.getAttribute('data-mcp-bulk-global') === 'true'));
    expect(batchSpy).toHaveBeenCalledWith({
      ids: ['cua-driver', 'openviking'],
      action: 'setScope',
      projectScope: { mode: 'all', projects: [] },
    });

    // Switch to Local Discovery tab and adopt discovered candidate
    await click(host.findFirst((el) => el.getAttribute('data-mcp-tab') === 'discovered'));
    const adoptBtn = host.findFirst((el) => el.getAttribute('data-mcp-adopt-btn') === 'context7');
    expect(adoptBtn).not.toBeNull();
    await click(adoptBtn);
    expect(adoptSpy).toHaveBeenCalledTimes(1);
    expect(adoptSpy.mock.calls[0]?.[0]?.items[0]?.name).toBe('context7');
  });

  it('supports Smart-Paste-First + Add MCP modal with live parse, connection test, and save', async () => {
    const testSpy = vi.spyOn(api, 'testUpstreamConnection').mockResolvedValue({
      ok: true,
      durationMs: 120,
      serverInfo: { name: 'playwright', version: '1.0.0' },
      instructions: null,
      tools: [
        { name: 'browser_navigate', description: 'Navigate to URL' },
        { name: 'browser_click', description: 'Click element' },
      ],
      stderrTail: [],
      error: null,
    });
    const createSpy = vi.spyOn(api, 'createUpstream').mockResolvedValue({
      ok: true,
      revision: 'rev-2',
      autoProbing: false,
    });

    const { host, renderPage } = mountUpstreamsPage([
      makeUpstreamSummary({ name: 'existing-mcp', projectScope: { mode: 'all', projects: [] } }),
    ]);
    await renderPage();

    // Open Add MCP modal
    await click(host.findFirst((el) => el.getAttribute('data-mcp-add-btn') === 'true'));

    const modal = host.findFirst((el) => el.getAttribute('data-testid') === 'mock-dialog');
    expect(modal).not.toBeNull();

    const trigger = modal?.findFirst((el) => el.getAttribute('data-upstream-icon') === 'bridge');
    expect(trigger).toBeTruthy();
    await import('@/components/upstream-icon-picker');
    await act(async () => {
      trigger?.click();
      await vi.dynamicImportSettled();
    });
    const spark = host.findFirst(
      (el) => el.tagName === 'BUTTON' && el.getAttribute('title') === '智能火花',
    );
    expect(spark).toBeTruthy();
    await act(async () => spark?.click());
    await act(async () =>
      host.findFirst((el) => el.tagName === 'BUTTON' && el.textContent === '保存')?.click(),
    );
    expect(trigger?.getAttribute('data-upstream-icon')).toBe('spark');

    // Paste npx command into smart-paste textarea
    const pasteArea = modal?.findFirst((el) => el.getAttribute('data-mcp-smart-paste') === 'true');
    await act(async () => {
      setReactControlValue(pasteArea ?? null, 'npx -y @playwright/mcp');
      await flushMicrotasks();
    });
    expect(
      modal?.findFirst((el) => el.getAttribute('data-mcp-parsed-banner') === 'true'),
    ).not.toBeNull();

    // Test connection displays tool count + token estimate
    await click(modal?.findFirst((el) => el.getAttribute('data-mcp-add-test') === 'true'));
    expect(testSpy).toHaveBeenCalledTimes(1);
    const testBanner = modal?.findFirst((el) => el.getAttribute('data-mcp-test-result') === 'ok');
    expect(testBanner?.textContent).toContain('2');
    expect(testBanner?.textContent).toContain('k');

    // Save & enable creates upstream
    await click(modal?.findFirst((el) => el.getAttribute('data-mcp-add-submit') === 'true'));
    expect(createSpy).toHaveBeenCalledTimes(1);
    expect(createSpy.mock.calls[0]?.[0]?.name).toBe('playwright');
    expect(createSpy.mock.calls[0]?.[0]?.definition).toMatchObject({
      icon: 'spark',
      command: 'npx',
      enabled: true,
    });
  });
});
