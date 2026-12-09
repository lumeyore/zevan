import { act, type ComponentType, createElement, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TooltipProvider } from '@/components/motion/tooltip';
import { resolveTokenActivitySummary } from '@/components/token-page-sections';
import type {
  CallListResponse,
  ClientSetupStatus,
  ClientSnapshotsListResponse,
  ClientsStatusResponse,
  SettingsResponse,
  TokensResponse,
} from '@/lib/api';
import * as api from '@/lib/api';
import { clearPageCache } from '@/lib/page-cache';
import { CallsPage } from '@/pages/calls-page';
import { ProjectsPage } from '@/pages/projects-page';
import { SettingsPage } from '@/pages/settings-page';
import { TokensPage } from '@/pages/tokens-page';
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
      open ? createElement('div', null, children) : null,
    Dialog: ({ open, children }: { open: boolean; children?: ReactNode }) =>
      open ? createElement('div', null, children) : null,
    DialogContent: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
    DialogHeader: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
    DialogTitle: ({ children }: { children?: ReactNode }) => createElement('h2', null, children),
    DialogDescription: ({ children }: { children?: ReactNode }) =>
      createElement('p', null, children),
    DialogFooter: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
  };
});

const Provider = TooltipProvider as ComponentType<{ delay?: number; children?: ReactNode }>;

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeTokensResponse(name = 'Claude Code', revision = 'rev-1'): TokensResponse {
  return {
    revision,
    listen: '127.0.0.1:18765',
    mcpBaseUrl: 'http://127.0.0.1:18765/gateway',
    adminToken: 'zv_adm_test_1',
    entryTokens: [
      {
        id: 'tok-claude',
        name,
        token: 'zv_ent_test_1234567890abcd',
        suffix: 'abcd',
        agent: 'claude-code',
        clientKind: 'claude-code',
        color: '#10b981',
      },
    ],
  };
}

function makeClientStatus(configured = true): ClientSetupStatus {
  return {
    client: 'claude-code',
    supported: true,
    defaultPath: '/mock/.claude.json',
    candidatePaths: ['/mock/.claude.json'],
    fileExists: true,
    zevanConfigured: configured,
    reusableOldMcps: [],
    pathStates: [
      {
        path: '/mock/.claude.json',
        fileExists: true,
        zevanConfigured: configured,
        reusableOldMcps: [],
      },
    ],
  };
}

function makeSettingsResponse(idleStopMinutes = 15, revision = 's-1'): SettingsResponse {
  return {
    revision,
    dataDir: 'D:/Workspaces/zevan-test',
    version: '0.2.0-rc0',
    repositoryUrl: 'https://github.com/lumeyore/zevan',
    freezeSessionTools: false,
    frozenPendingSessions: 0,
    resolvedLanguage: 'en',
    seenClientNames: [],
    autostart: { supported: false, enabled: false },
    config: {
      schemaVersion: 1,
      listen: '127.0.0.1:18765',
      adminToken: 'zv_adm_test_1',
      entryTokens: [],
      agents: {},
      idleStopMinutes,
      sessionIdleMinutes: 30,
      toolNameBudget: 48,
      callLogRetentionDays: 30,
      callIdleTimeoutSec: 300,
      recordCallPayloads: true,
      freezeSessionTools: false,
      onDemandToolDiscovery: false,
      onDemandToolThreshold: 30,
      language: 'system',
      closeToTray: true,
      autoCheckUpdates: true,
    },
  };
}

describe('page SWR caching and TokensPage request decoupling', () => {
  let cleanupDom: (() => void) | null = null;

  afterEach(() => {
    clearPageCache();
    vi.restoreAllMocks();
    cleanupDom?.();
    cleanupDom = null;
  });

  function mountNode(node: ReactNode) {
    const dom = installMiniDom({ rafMode: 'noop', matchMediaDefault: true, canvasContext: false });
    cleanupDom = dom.cleanup;
    const host = dom.doc.createElement('div');
    dom.doc.body.appendChild(host);
    const root = createRoot(host as unknown as Element);
    const render = async (next: ReactNode = node) => {
      await act(async () => {
        root.render(createElement(Provider, { delay: 0 }, next));
        await Promise.resolve();
        await Promise.resolve();
      });
    };
    const unmount = async () => {
      await act(async () => {
        root.unmount();
      });
    };
    return { host, render, unmount };
  }

  it('decouples fetchTokens from slow clients/status and renders cached tokens immediately on remount', async () => {
    const clientsDef = createDeferred<ClientsStatusResponse>();
    const snapsDef = createDeferred<ClientSnapshotsListResponse>();
    vi.spyOn(api, 'fetchTokens').mockResolvedValueOnce(makeTokensResponse('Claude Code', 'rev-1'));
    vi.spyOn(api, 'fetchClientsStatus').mockReturnValueOnce(clientsDef.promise);
    vi.spyOn(api, 'fetchClientSnapshots').mockReturnValueOnce(snapsDef.promise);

    const first = mountNode(createElement(TokensPage, { refreshTrigger: 0, onSaved: () => {} }));
    await first.render();

    // Renders core token list as soon as fetchTokens resolves without blocking on clients/status or snapshots
    expect(first.host.textContent).toContain('Claude Code');
    expect(first.host.textContent).not.toContain('已接入');

    await act(async () => {
      clientsDef.resolve({
        mcpBaseUrl: 'http://127.0.0.1:18765/gateway',
        items: [makeClientStatus(true)],
      });
      snapsDef.resolve({
        items: [
          {
            id: 'snap-1',
            client: 'claude-code',
            targetPath: '/mock/.claude.json',
            backupFile: null,
            createdAt: 1700000000000,
            sha256Before: null,
            existedBefore: true,
            matchesCurrent: true,
            archivedUpstreams: [],
            serverKey: 'zevan',
            kind: 'apply',
          },
        ],
      });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(first.host.textContent).toContain('已接入');
    expect(first.host.textContent).toContain('配置快照1');
    await first.unmount();

    // On remount with all fetches in flight, renders in-memory cache on frame 1 then refreshes silently
    const remountTokens = createDeferred<TokensResponse>();
    const remountClients = createDeferred<ClientsStatusResponse>();
    const remountSnaps = createDeferred<ClientSnapshotsListResponse>();
    vi.spyOn(api, 'fetchTokens').mockReturnValueOnce(remountTokens.promise);
    vi.spyOn(api, 'fetchClientsStatus').mockReturnValueOnce(remountClients.promise);
    vi.spyOn(api, 'fetchClientSnapshots').mockReturnValueOnce(remountSnaps.promise);

    const second = mountNode(createElement(TokensPage, { refreshTrigger: 1, onSaved: () => {} }));
    await second.render();
    expect(second.host.textContent).toContain('Claude Code');
    expect(second.host.textContent).toContain('已接入');

    await act(async () => {
      remountTokens.resolve(makeTokensResponse('Cursor IDE', 'rev-2'));
      remountClients.resolve({ mcpBaseUrl: 'http://127.0.0.1:18765/gateway', items: [] });
      remountSnaps.resolve({ items: [] });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(second.host.textContent).toContain('Cursor IDE');
    await second.unmount();
  });

  it('preserves explicit cold error and retry flow on TokensPage when cache is empty', async () => {
    vi.spyOn(api, 'fetchTokens')
      .mockRejectedValueOnce(new Error('gateway offline'))
      .mockResolvedValueOnce(makeTokensResponse('Codex', 'rev-retry'));
    vi.spyOn(api, 'fetchClientsStatus').mockResolvedValue({
      mcpBaseUrl: 'http://127.0.0.1:18765/gateway',
      items: [],
    });
    vi.spyOn(api, 'fetchClientSnapshots').mockResolvedValue({ items: [] });

    const page = mountNode(createElement(TokensPage, { refreshTrigger: 0, onSaved: () => {} }));
    await page.render();
    expect(page.host.textContent).toContain('加载接入凭据失败');
    expect(page.host.textContent).toContain('gateway offline');

    const retryBtn = page.host.findFirst(
      (el) => el.tagName === 'BUTTON' && el.textContent.trim() === '重试',
    );
    await act(async () => {
      retryBtn?.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(page.host.textContent).toContain('Codex');
    await page.unmount();
  });

  it('renders cached ProjectsPage and CallsPage immediately on remount and revalidates in background', async () => {
    vi.spyOn(api, 'listProjects').mockResolvedValueOnce({
      items: [makeProjectSummary({ id: 'nova', name: 'Nova Workspace' })],
    });
    vi.spyOn(api, 'listUpstreams').mockResolvedValueOnce({ globalRevision: 'g1', items: [] });

    const p1 = mountNode(
      createElement(ProjectsPage, {
        selectedProjectId: null,
        onSelectProject: () => {},
        refreshTrigger: 0,
      }),
    );
    await p1.render();
    expect(p1.host.textContent).toContain('Nova Workspace');
    await p1.unmount();

    const pendingProj = createDeferred<{ items: ReturnType<typeof makeProjectSummary>[] }>();
    vi.spyOn(api, 'listProjects').mockReturnValueOnce(pendingProj.promise);
    vi.spyOn(api, 'listUpstreams').mockReturnValueOnce(new Promise(() => {}));

    const p2 = mountNode(
      createElement(ProjectsPage, {
        selectedProjectId: null,
        onSelectProject: () => {},
        refreshTrigger: 1,
      }),
    );
    await p2.render();
    expect(p2.host.textContent).toContain('Nova Workspace');
    expect(
      p2.host.findAll((el) => el.getAttribute('data-testid') === 'projects-list-skeleton'),
    ).toHaveLength(0);
    await p2.unmount();

    // CallsPage renders cached results immediately when returning with identical filters
    const callSample: CallListResponse = {
      items: [
        {
          id: 7,
          ts: 1700000000,
          sessionId: 'sess-1',
          project: 'nova',
          agent: 'Claude Code',
          clientKind: 'claude-code',
          upstream: 'docs',
          tool: 'search_docs',
          durationMs: 12,
          status: 'ok',
          error: null,
        },
      ],
      total: 1,
      page: 1,
      pageSize: 20,
      totalPages: 1,
      statusCounts: { all: 1, ok: 1, toolError: 0, failed: 0, blocked: 0, cancelled: 0 },
    };
    vi.spyOn(api, 'listCalls').mockResolvedValueOnce(callSample);
    vi.spyOn(api, 'fetchTokens').mockResolvedValue(makeTokensResponse());

    const c1 = mountNode(createElement(CallsPage, { refreshTrigger: 0, sharedUpstreams: [] }));
    await c1.render();
    expect(c1.host.textContent).toContain('search_docs');
    await c1.unmount();

    vi.spyOn(api, 'listCalls').mockReturnValueOnce(new Promise(() => {}));
    const c2 = mountNode(createElement(CallsPage, { refreshTrigger: 1, sharedUpstreams: [] }));
    await c2.render();
    expect(c2.host.textContent).toContain('search_docs');
    expect(c2.host.textContent).not.toContain('加载调用记录中…');
    await c2.unmount();
  });

  it('hydrates SettingsPage from cache on remount without overwriting unsaved user edits', async () => {
    vi.spyOn(api, 'getSettings').mockResolvedValueOnce(makeSettingsResponse(15, 's-1'));
    const s1 = mountNode(createElement(SettingsPage, { refreshTrigger: 0, onSaved: () => {} }));
    await s1.render();
    await s1.unmount();

    // On remount, if user edits listen address before background refresh resolves, refresh must not overwrite draft
    const pendingRefresh = createDeferred<SettingsResponse>();
    vi.spyOn(api, 'getSettings').mockReturnValueOnce(pendingRefresh.promise);

    const s2 = mountNode(createElement(SettingsPage, { refreshTrigger: 1, onSaved: () => {} }));
    await s2.render();
    const listenInput = s2.host.findFirst(
      (el) => el.tagName === 'INPUT' && el.getAttribute('placeholder') === '127.0.0.1:18765',
    );
    expect(listenInput?.value).toBe('127.0.0.1:18765');

    // Dirty the form draft via React DOM input event
    const reactPropsKey = Object.keys(listenInput ?? {}).find((k) => k.startsWith('__reactProps$'));
    expect(reactPropsKey).toBeDefined();
    await act(async () => {
      const props = (listenInput as unknown as Record<string, { onChange?: (e: unknown) => void }>)[
        reactPropsKey as string
      ];
      props.onChange?.({ target: { value: '127.0.0.1:19999' } });
    });
    expect(listenInput?.value).toBe('127.0.0.1:19999');

    await act(async () => {
      pendingRefresh.resolve(makeSettingsResponse(45, 's-2'));
      await Promise.resolve();
      await Promise.resolve();
    });

    // Unsaved user draft must remain intact and not be overwritten by silent background refresh
    expect(listenInput?.value).toBe('127.0.0.1:19999');
    await s2.unmount();
  });

  it('resolves token activity summary for unified projectScope services online and offline', () => {
    const upstreams = [
      makeUpstreamSummary({ name: 'ov', projectScope: { mode: 'all', projects: [] } }),
      makeUpstreamSummary({ name: 'gh', projectScope: { mode: 'selected', projects: ['alpha'] } }),
      makeUpstreamSummary({ name: 'draft', projectScope: { mode: 'unassigned', projects: [] } }),
    ];
    const entry = makeTokensResponse().entryTokens[0];
    const ov = makeEmptyOverview({
      activeClients: [
        makeOverviewClient({
          tokenId: entry.id,
          accessibleServerKeys: ['global/ov', 'alpha/gh'],
        }),
      ],
    });
    expect(resolveTokenActivitySummary(entry, 'claude-code', ov, upstreams)).toContain('2');
    expect(resolveTokenActivitySummary(entry, 'claude-code', null, upstreams)).toContain('1');
  });
});
