import { act, type ComponentType, createElement, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TooltipProvider } from '@/components/motion/tooltip';
import { ProjectDetailSection } from '@/components/project-detail-section';
import { ProjectServicesTab } from '@/components/project-services-tab';
import type { ResolvedLanguage } from '@/lib/api';
import * as api from '@/lib/api';
import { LocaleProvider } from '@/lib/i18n';
import { setActiveLocaleState } from '@/lib/locale-store';
import { clearPageCache } from '@/lib/page-cache';
import { ThemeProvider } from '@/lib/theme';
import { loadLocaleBundle } from '@/locales/loader';
import { makeEmptyOverview, makeProjectSummary, makeUpstreamSummary } from '@/test-utils/fixtures';
import { installMiniDom } from '@/test-utils/mini-dom';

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

describe('ProjectServicesTab summary tooltip, action spacing, and remove ConfirmDialog', () => {
  let teardown: (() => void) | null = null;

  afterEach(() => {
    vi.restoreAllMocks();
    teardown?.();
    teardown = null;
  });

  it('tucks explanation into InfoTooltip, widens action gap, and confirms shared vs last-project removals', async () => {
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

    const sharedSvc = makeUpstreamSummary({
      name: 'docs',
      title: 'Docs',
      projectScope: { mode: 'selected', projects: ['alpha', 'beta'] },
    });
    const soleSvc = makeUpstreamSummary({
      name: 'svc-query',
      title: 'Query Service',
      projectScope: { mode: 'selected', projects: ['alpha'] },
    });
    const onRemove = vi.fn(async () => {});

    await act(async () => {
      root.render(
        createElement(
          Provider,
          { delay: 0 },
          createElement(ProjectServicesTab, {
            projectId: 'alpha',
            projectName: 'Alpha Studio',
            services: [sharedSvc, soleSvc],
            manifestUpstreams: { docs: sharedSvc.definition, 'svc-query': soleSvc.definition },
            allProjects: [
              { id: 'alpha', name: 'Alpha Studio', color: '#2CAF42' },
              { id: 'beta', name: 'Beta', color: '#3B82F6' },
            ],
            exclusiveSummary: {
              enabledCount: 2,
              disabledCount: 0,
              readyCount: 2,
              offlineCount: 0,
              totalTools: 12,
              totalTokens: 5100,
              unprobedNames: [],
            },
            upstreamStatusMap: { docs: sharedSvc, 'svc-query': soleSvc },
            overviewSnapshot: null,
            upstreamFailures: {},
            removingServices: {},
            batchTestingUnprobed: false,
            offlineProjectRemoteCount: 0,
            recheckingOffline: false,
            onOpenAssociateExisting: () => {},
            onOpenAddUpstream: () => {},
            onBatchTestUnprobed: () => {},
            onRecheckOffline: () => {},
            onRemoveFromProject: onRemove,
            onOpenUpstream: () => {},
          }),
        ),
      );
      await Promise.resolve();
    });

    // Summary bar shows only token estimate + InfoTooltip when all services are healthy
    expect(host.textContent).toContain('~5.1k');
    expect(host.textContent).not.toContain('共 2 个项目服务');
    expect(host.textContent).not.toContain('2 项已就绪');
    expect(host.findFirst((el) => el.getAttribute('aria-label') === '项目服务说明')).not.toBeNull();

    // Row actions use gap-2.5 spacing
    const removeBtns = host.findAll(
      (el) => el.tagName === 'BUTTON' && el.textContent.trim() === '移出项目',
    );
    expect(removeBtns).toHaveLength(2);
    expect(removeBtns[0]?.parentNode && 'className' in removeBtns[0].parentNode).toBe(true);
    expect((removeBtns[0]?.parentNode as { className?: string })?.className).toContain('gap-2.5');

    // Removing shared service opens ConfirmDialog with standard desc and waits for confirmation
    await act(async () => {
      removeBtns[0]?.click();
      await Promise.resolve();
    });
    expect(onRemove).not.toHaveBeenCalled();
    const sharedDialog = host.findFirst((el) => el.getAttribute('data-testid') === 'mock-dialog');
    expect(sharedDialog?.textContent).toContain('将 Docs 移出 Alpha Studio？');
    expect(sharedDialog?.textContent).toContain('仅解除与本项目的关联，不会删除服务本身。');
    expect(sharedDialog?.textContent).not.toContain('转为「未关联」');

    await act(async () => {
      sharedDialog
        ?.findFirst((el) => el.tagName === 'BUTTON' && el.textContent.trim() === '移出项目')
        ?.click();
      await Promise.resolve();
    });
    expect(onRemove).toHaveBeenCalledWith('docs', 'Docs');

    // Removing last-project service displays the Unbound transition warning
    await act(async () => {
      removeBtns[1]?.click();
      await Promise.resolve();
    });
    const soleDialog = host.findFirst((el) => el.getAttribute('data-testid') === 'mock-dialog');
    expect(soleDialog?.textContent).toContain('将 Query Service 移出 Alpha Studio？');
    expect(soleDialog?.textContent).toContain('移出后将转为「未关联」');

    // Close single confirm dialog and verify Card/List view toggle & Scheme B bulk disassociate
    await act(async () => {
      soleDialog
        ?.findFirst((el) => el.tagName === 'BUTTON' && el.textContent.trim() === '取消')
        ?.click();
      await Promise.resolve();
    });

    const mcpGrid = host.findFirst((el) => el.getAttribute('data-project-mcp-grid') === 'true');
    expect(mcpGrid).not.toBeNull();
    expect(mcpGrid?.className).toContain('gap-4');
    const docsCard = host.findFirst((el) => el.getAttribute('data-project-mcp-card') === 'docs');
    expect(docsCard?.className).toContain('zv-mcp-card');
    expect(docsCard?.className).toContain('shadow-none');
    expect(docsCard?.getAttribute('data-card-tone')).toBeNull();
    expect(docsCard?.findFirst((el) => el.hasAttribute('data-ms-card-inner'))).toBeNull();
    expect(
      docsCard?.findFirst((el) => el.hasAttribute('data-mcp-semantic-icon'))?.className,
    ).toContain('size-[34px]');
    await act(async () => {
      host.findFirst((el) => el.getAttribute('data-project-mcp-view-mode') === 'list')?.click();
      await Promise.resolve();
    });
    const mcpList = host.findFirst((el) => el.getAttribute('data-project-mcp-list') === 'true');
    expect(mcpList).not.toBeNull();
    expect(mcpList?.getAttribute('data-l2-strip-list')).toBe('true');
    const docsRow = host.findFirst((el) => el.getAttribute('data-project-mcp-row') === 'docs');
    expect(docsRow?.className).toContain('zv-ms-list-row');
    expect(docsRow?.className).not.toContain('transition-colors');
    const nameWrap = docsRow?.findFirst(
      (el) => el.getAttribute('data-project-mcp-row-name-wrap') === 'docs',
    );
    expect(nameWrap).not.toBeNull();

    await act(async () => {
      host.findFirst((el) => el.getAttribute('data-project-mcp-bulk-toggle') === 'true')?.click();
      await Promise.resolve();
    });
    expect(
      host.findFirst((el) => el.getAttribute('data-project-mcp-bulk-bar') === 'true'),
    ).not.toBeNull();
    await act(async () => {
      host.findFirst((el) => el.getAttribute('data-project-mcp-row') === 'docs')?.click();
      await Promise.resolve();
    });
    expect(
      host
        .findFirst((el) => el.getAttribute('data-project-mcp-bulk-count') !== null)
        ?.getAttribute('data-project-mcp-bulk-count'),
    ).toBe('1');
    const bulkRemoveBtn = host.findFirst(
      (el) => el.getAttribute('data-project-mcp-bulk-remove') === 'true',
    );
    expect(bulkRemoveBtn?.className).not.toContain('text-destructive');
    await act(async () => {
      bulkRemoveBtn?.click();
      await Promise.resolve();
    });
    const bulkDialog = host.findFirst((el) => el.getAttribute('data-testid') === 'mock-dialog');
    expect(bulkDialog?.textContent).toContain('1');
    await act(async () => {
      bulkDialog
        ?.findFirst((el) => el.tagName === 'BUTTON' && el.textContent.trim() === '移出项目')
        ?.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(onRemove).toHaveBeenCalledTimes(2);
  });

  it('uses singular preserveServicesOne wording for bound === 1 across ja, ko, zh-CN, and en in project delete confirmation', async () => {
    const cases: ReadonlyArray<{
      locale: ResolvedLanguage;
      expected: string;
      forbidden: string;
    }> = [
      {
        locale: 'ja',
        expected: '関連する 1 件の MCP サービス本体は保持されます',
        forbidden: 'すべて',
      },
      {
        locale: 'ko',
        expected: '연결된 1개의 MCP 서비스는 유지됩니다',
        forbidden: '모두',
      },
      {
        locale: 'zh-CN',
        expected: '关联的 1 个 MCP 服务本体仍会保留',
        forbidden: '均',
      },
      {
        locale: 'en',
        expected: '1 bound MCP service is preserved.',
        forbidden: 'services',
      },
    ];

    for (const { locale, expected, forbidden } of cases) {
      clearPageCache();
      const bundle = await loadLocaleBundle(locale);
      setActiveLocaleState(locale, locale, bundle);
      const summary = makeProjectSummary({ id: 'alpha', name: 'Alpha Studio', upstreamCount: 1 });
      const svc = makeUpstreamSummary({
        name: 'svc-query',
        projectScope: { mode: 'selected', projects: ['alpha'] },
      });
      vi.spyOn(api, 'listProjects').mockResolvedValue({ items: [summary] });
      vi.spyOn(api, 'listUpstreams').mockResolvedValue({ globalRevision: 'rev-1', items: [svc] });
      vi.spyOn(api, 'fetchProjectDetail').mockResolvedValue({
        id: 'alpha',
        revision: 'rev-1',
        entryUrl: 'http://127.0.0.1:18765/gateway?project=alpha',
        rootExists: true,
        manifest: {
          name: 'Alpha Studio',
          root: '/workspace/alpha',
          description: null,
          note: null,
          color: '#2CAF42',
          disabledTools: [],
          upstreams: {},
        },
        services: [svc],
        onlineSessions: [],
        recentCall: null,
        callStats7d: [],
        knownAgents: [],
      });
      vi.spyOn(api, 'fetchTokens').mockResolvedValue({
        revision: '',
        listen: '127.0.0.1:18765',
        mcpBaseUrl: 'http://127.0.0.1:18765/gateway',
        adminToken: 'zv_adm_test',
        entryTokens: [],
      });
      vi.spyOn(api, 'fetchOverview').mockResolvedValue(makeEmptyOverview());
      vi.spyOn(api, 'previewProjectTools').mockResolvedValue({
        project: 'alpha',
        agent: 'all',
        totalTools: 0,
        estimatedTokens: 0,
        instructions: null,
        tools: [],
      });
      vi.spyOn(api, 'subscribeGatewayEvents').mockReturnValue(() => {});

      const dom = installMiniDom({
        rafMode: 'noop',
        matchMediaDefault: true,
        canvasContext: false,
      });
      const host = dom.doc.createElement('div');
      dom.doc.body.appendChild(host);
      const root = createRoot(host as unknown as Element);

      try {
        await act(async () => {
          root.render(
            <LocaleProvider initialLocale={locale} initialPreference={locale} persist={false}>
              <ThemeProvider>
                <Provider delay={0}>
                  <ProjectDetailSection
                    projectId="alpha"
                    onBack={() => {}}
                    onRenamed={() => {}}
                    refreshTrigger={0}
                  />
                </Provider>
              </ThemeProvider>
            </LocaleProvider>,
          );
          await Promise.resolve();
          await Promise.resolve();
          await new Promise((r) => setTimeout(r, 0));
        });

        const deleteBtn = host.findFirst(
          (el) => el.tagName === 'BUTTON' && el.className.includes('hover:border-destructive/40'),
        );
        expect(deleteBtn).not.toBeNull();
        await act(async () => {
          deleteBtn?.click();
          await Promise.resolve();
        });

        const dialog = host.findFirst((el) => el.getAttribute('data-testid') === 'mock-dialog');
        expect(dialog?.textContent).toContain(expected);
        expect(dialog?.textContent).not.toContain(forbidden);
      } finally {
        await act(async () => {
          root.unmount();
        });
        vi.restoreAllMocks();
        dom.cleanup();
      }
    }
  });
});
