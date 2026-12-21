import { act, type ComponentType, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TooltipProvider } from '@/components/motion/tooltip';
import type { ProjectScope, UpstreamDetail, UpstreamSummary } from '@/lib/api';
import * as api from '@/lib/api';
import { resetCacheProtectionState, updateCacheProtectionState } from '@/lib/cache-protection';
import { LocaleProvider } from '@/lib/i18n';
import { clearPageCache, readPageCache } from '@/lib/page-cache';
import { ThemeProvider } from '@/lib/theme';
import { resolveLiveServiceTokens, UpstreamsPage } from '@/pages/upstreams-page';
import { makeLifecycle, makeProjectSummary, makeUpstreamSummary } from '@/test-utils/fixtures';
import { installMiniDom, type MiniElement } from '@/test-utils/mini-dom';

const Provider = TooltipProvider as ComponentType<{ delay?: number; children?: ReactNode }>;

function makeDetail(name: string, projectScope: ProjectScope, managed = false): UpstreamDetail {
  return {
    serviceId: `global/${name}`,
    scope: 'global',
    name,
    icon: null,
    revision: 'rev-1',
    status: 'running',
    health: 'ready',
    lifecycle: makeLifecycle({ managed }),
    estimatedTokens: 0,
    originalEstimatedTokens: 0,
    failure: null,
    projectScope,
    definition: {
      transport: 'stdio',
      enabled: true,
      command: 'npx',
      args: ['-y', `@example/${name}`],
      projectScope,
      ...(managed ? { managed: { enabled: true, runtime: 'node' as const } } : {}),
    },
    redactedDefinition: {
      transport: 'stdio',
      enabled: true,
      command: 'npx',
      args: ['-y', `@example/${name}`],
      projectScope,
    },
    catalogFetchedAt: null,
    instructions: null,
    instances: [],
    tools: [],
    whereUsed: {
      scope: 'global',
      configuredProjects: projectScope.projects,
      visibleAgents: [],
      actualCalls7d: [],
    },
    recentErrors: [],
  };
}

function setReactInputValue(el: MiniElement | null, value: string) {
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

describe('UpstreamsPage full-width detail focus, scope save, folded tokens, and pin controls', () => {
  let teardown: (() => void) | null = null;

  afterEach(() => {
    clearPageCache();
    resetCacheProtectionState();
    vi.restoreAllMocks();
    teardown?.();
    teardown = null;
  });

  function mountPage() {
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
    return { dom, host, root };
  }

  it('keeps edited service open in detail after inline ProjectScopePopover moves it to Unbound', async () => {
    const { dom, host, root } = mountPage();
    let alphaScope: ProjectScope = { mode: 'all', projects: [] };
    const makeItems = (): UpstreamSummary[] => [
      makeUpstreamSummary({ name: 'svc-alpha', projectScope: alphaScope }),
      makeUpstreamSummary({ name: 'svc-beta', projectScope: { mode: 'all', projects: [] } }),
    ];

    vi.spyOn(api, 'listUpstreams').mockImplementation(async () => ({
      globalRevision: 'rev-1',
      items: makeItems(),
    }));
    vi.spyOn(api, 'listProjects').mockResolvedValue({
      items: [makeProjectSummary({ id: 'proj-1', name: 'Project One' })],
    });
    vi.spyOn(api, 'listServiceOverrides').mockResolvedValue({
      revision: 'rev-1',
      serviceId: 'global/svc-alpha',
      orphanedCount: 0,
      items: [],
    });
    vi.spyOn(api, 'scanLocalConfigs').mockResolvedValue({
      files: [],
      candidates: [],
      conflicts: [],
    });
    vi.spyOn(api, 'fetchUpstreamDetail').mockImplementation(async (_scope, name) =>
      makeDetail(name, name === 'svc-alpha' ? alphaScope : { mode: 'all', projects: [] }),
    );
    vi.spyOn(api, 'updateUpstream').mockImplementation(async (_scope, _name, body) => {
      alphaScope = body.definition.projectScope ?? { mode: 'all', projects: [] };
      return { ok: true, revision: 'rev-2', autoProbing: false };
    });

    await act(async () => {
      root.render(
        <LocaleProvider initialLocale="en" initialPreference="en" persist={false}>
          <ThemeProvider>
            <Provider delay={0}>
              <UpstreamsPage refreshTrigger={0} />
            </Provider>
          </ThemeProvider>
        </LocaleProvider>,
      );
      await flushMicrotasks();
    });

    // Click svc-alpha card to enter full-width Detail
    await act(async () => {
      host.findFirst((el) => el.getAttribute('data-mcp-card') === 'svc-alpha')?.click();
      await flushMicrotasks();
    });

    const row = host.findFirst(
      (el) => el.getAttribute('data-testid') === 'upstream-detail-header-row2',
    );
    expect(row?.findAll((el) => el.getAttribute('role') === 'radiogroup')).toHaveLength(0);
    const scopeTrigger = row?.findFirst(
      (el) => el.getAttribute('data-mcp-detail-scope-trigger') === 'true',
    );
    expect(scopeTrigger?.getAttribute('data-scope-mode')).toBe('all');
    expect(
      row?.findFirst((el) => el.getAttribute('data-mcp-detail-visibility-trigger') === 'true'),
    ).not.toBeNull();
    await act(async () => {
      scopeTrigger?.click();
      await flushMicrotasks();
    });
    const scopeDialog = dom.doc.body.findFirst(
      (el) => el.getAttribute('data-mcp-compact-popover') === 'scope',
    );
    const unbound = scopeDialog?.findFirst(
      (el) => el.getAttribute('data-mcp-scope-option') === 'unassigned',
    );
    await act(async () => {
      unbound?.click();
      await flushMicrotasks();
    });

    const header = host.findFirst(
      (el) => el.getAttribute('data-testid') === 'upstream-detail-header',
    );
    expect(header?.textContent).toContain('svc-alpha');
    expect(
      host
        .findFirst((el) => el.getAttribute('data-mcp-detail-scope-trigger') === 'true')
        ?.getAttribute('data-scope-mode'),
    ).toBe('unassigned');
  });

  it('opens targeted service directly when focusUpstream is passed even with active search query', async () => {
    const { host, root } = mountPage();
    const items: UpstreamSummary[] = [
      makeUpstreamSummary({
        name: 'svc-managed',
        managed: true,
        projectScope: { mode: 'all', projects: [] },
      }),
      makeUpstreamSummary({
        name: 'svc-target',
        managed: false,
        projectScope: { mode: 'all', projects: [] },
      }),
    ];

    vi.spyOn(api, 'listUpstreams').mockResolvedValue({ globalRevision: 'rev-1', items });
    vi.spyOn(api, 'listProjects').mockResolvedValue({ items: [] });
    vi.spyOn(api, 'listServiceOverrides').mockResolvedValue({
      revision: 'rev-1',
      serviceId: 'global/svc-target',
      orphanedCount: 0,
      items: [],
    });
    vi.spyOn(api, 'scanLocalConfigs').mockResolvedValue({
      files: [],
      candidates: [],
      conflicts: [],
    });
    vi.spyOn(api, 'fetchUpstreamDetail').mockImplementation(async (_scope, name) =>
      makeDetail(name, { mode: 'all', projects: [] }, name === 'svc-managed'),
    );

    const onClearFocus = vi.fn();
    const renderWithFocus = (focusUpstream: { scope: string; name: string } | null) =>
      act(async () => {
        root.render(
          <LocaleProvider initialLocale="en" initialPreference="en" persist={false}>
            <ThemeProvider>
              <Provider delay={0}>
                <UpstreamsPage
                  refreshTrigger={0}
                  focusUpstream={focusUpstream}
                  onClearFocus={onClearFocus}
                />
              </Provider>
            </ThemeProvider>
          </LocaleProvider>,
        );
        await flushMicrotasks();
      });

    await renderWithFocus(null);

    const searchInput = host.findFirst((el) => el.getAttribute('data-mcp-search') === 'true');
    await act(async () => {
      setReactInputValue(searchInput, 'svc-managed');
      await flushMicrotasks();
    });
    expect(host.findFirst((el) => el.getAttribute('data-mcp-card') === 'svc-target')).toBeNull();

    // Focusing svc-target opens full-width Detail directly
    await renderWithFocus({ scope: 'global', name: 'svc-target' });
    expect(onClearFocus).toHaveBeenCalledTimes(1);
    expect(
      host.findFirst((el) => el.getAttribute('data-testid') === 'upstream-detail-header')
        ?.textContent,
    ).toContain('svc-target');
  });

  it('shows folded backend estimatedTokens in detail sub-bar and syncs authoritative tokens after tool toggle save', async () => {
    vi.useFakeTimers();
    try {
      const { host, root } = mountPage();
      let disabledToolName: string | null = null;

      const buildTools = () =>
        Array.from({ length: 10 }, (_, idx) => {
          const name = `tool_${idx}`;
          const exposedName = `svc-folded__${name}`;
          return {
            originalName: name,
            exposedName,
            effectiveName: exposedName,
            aliasSuffix: null,
            description: `Tool ${idx}`,
            effectiveDescription: `Tool ${idx}`,
            overrideSource: 'upstream' as const,
            aliasSource: 'upstream' as const,
            descriptionSource: 'upstream' as const,
            inputSchema: {},
            estimatedTokens: 1500,
            originalEstimatedTokens: 1500,
            allowed: name !== disabledToolName,
            projectDisabled: false,
            calls7d: 0,
            failed7d: 0,
          };
        });

      const buildFoldedDetail = (revision: string, estimatedTokens: number): UpstreamDetail => ({
        ...makeDetail('svc-folded', { mode: 'all', projects: [] }),
        revision,
        estimatedTokens,
        originalEstimatedTokens: 15000,
        tools: buildTools(),
      });

      const detailSnapshots = [buildFoldedDetail('rev-1', 600), buildFoldedDetail('rev-2', 550)];
      let detailFetchCount = 0;

      vi.spyOn(api, 'listUpstreams').mockResolvedValue({
        globalRevision: 'rev-1',
        items: [
          makeUpstreamSummary({
            name: 'svc-folded',
            status: 'running',
            health: 'ready',
            exposedTools: 10,
            totalTools: 10,
            estimatedTokens: 600,
            originalEstimatedTokens: 15000,
            projectScope: { mode: 'all', projects: [] },
          }),
        ],
      });
      vi.spyOn(api, 'listProjects').mockResolvedValue({ items: [] });
      vi.spyOn(api, 'listServiceOverrides').mockResolvedValue({
        revision: 'rev-1',
        serviceId: 'global/svc-folded',
        orphanedCount: 0,
        items: [],
      });
      vi.spyOn(api, 'scanLocalConfigs').mockResolvedValue({
        files: [],
        candidates: [],
        conflicts: [],
      });
      vi.spyOn(api, 'fetchUpstreamDetail').mockImplementation(async () => {
        const idx = Math.min(detailFetchCount, detailSnapshots.length - 1);
        detailFetchCount += 1;
        return detailSnapshots[idx];
      });
      const updateSpy = vi.spyOn(api, 'updateUpstream').mockImplementation(async () => {
        disabledToolName = 'tool_0';
        detailSnapshots[1] = buildFoldedDetail('rev-2', 550);
        return { ok: true, revision: 'rev-2', autoProbing: false };
      });

      expect(
        resolveLiveServiceTokens(
          detailSnapshots[0],
          Object.fromEntries(detailSnapshots[0].tools.map((t) => [t.originalName, t.allowed])),
        ),
      ).toBe(600);

      await act(async () => {
        root.render(
          <LocaleProvider initialLocale="en" initialPreference="en" persist={false}>
            <ThemeProvider>
              <Provider delay={0}>
                <UpstreamsPage
                  refreshTrigger={0}
                  focusUpstream={{ scope: 'global', name: 'svc-folded' }}
                />
              </Provider>
            </ThemeProvider>
          </LocaleProvider>,
        );
        await flushMicrotasks();
      });

      const row2 = host.findFirst(
        (el) => el.getAttribute('data-testid') === 'upstream-detail-header-row2',
      );
      expect(row2?.textContent).toContain('~0.60k');
      expect(row2?.textContent).not.toContain('~15k');

      const toolSwitch = host.findFirst(
        (el) =>
          el.getAttribute('role') === 'switch' &&
          (el.getAttribute('aria-label') ?? '').includes('tool_0'),
      );
      expect(toolSwitch).not.toBeNull();
      await act(async () => {
        toolSwitch?.click();
        await flushMicrotasks();
      });
      await act(async () => {
        vi.advanceTimersByTime(350);
        await flushMicrotasks();
      });

      expect(updateSpy).toHaveBeenCalledTimes(1);
      expect(detailFetchCount).toBeGreaterThanOrEqual(2);
      expect(row2?.textContent).toContain('~0.55k');

      const cachedDetail = readPageCache<{ detail: UpstreamDetail }>(
        'upstreams:detail:global/svc-folded',
      );
      expect(cachedDetail?.detail.estimatedTokens).toBe(550);
    } finally {
      vi.useRealTimers();
    }
  });

  it('shows MCP Services row pin buttons only when on-demand is ON, service is global, and enabled tools exceed threshold', async () => {
    const buildToolList = (upstream: string, count: number) =>
      Array.from({ length: count }, (_, idx) => ({
        originalName: `tool_${idx}`,
        exposedName: `${upstream}__tool_${idx}`,
        effectiveName: `${upstream}__tool_${idx}`,
        aliasSuffix: null,
        description: `Tool ${idx}`,
        effectiveDescription: `Tool ${idx}`,
        overrideSource: 'upstream' as const,
        aliasSource: 'upstream' as const,
        descriptionSource: 'upstream' as const,
        inputSchema: {},
        estimatedTokens: 150,
        originalEstimatedTokens: 150,
        allowed: true,
        projectDisabled: false,
        calls7d: 0,
        failed7d: 0,
        pinned: idx === 0,
      }));

    const cases: Array<{
      name: string;
      scope: ProjectScope;
      toolCount: number;
      onDemand: boolean;
      expectPins: boolean;
    }> = [
      {
        name: 'svc-off',
        scope: { mode: 'all', projects: [] },
        toolCount: 10,
        onDemand: false,
        expectPins: false,
      },
      {
        name: 'svc-proj',
        scope: { mode: 'selected', projects: ['proj-1'] },
        toolCount: 10,
        onDemand: true,
        expectPins: false,
      },
      {
        name: 'svc-unbound',
        scope: { mode: 'unassigned', projects: [] },
        toolCount: 10,
        onDemand: true,
        expectPins: false,
      },
      {
        name: 'svc-small',
        scope: { mode: 'all', projects: [] },
        toolCount: 8,
        onDemand: true,
        expectPins: false,
      },
      {
        name: 'svc-global-foldable',
        scope: { mode: 'all', projects: [] },
        toolCount: 9,
        onDemand: true,
        expectPins: true,
      },
    ];

    for (const tc of cases) {
      clearPageCache();
      resetCacheProtectionState();
      updateCacheProtectionState({
        onDemandToolDiscovery: tc.onDemand,
        onDemandToolThreshold: 8,
      });

      const { host, root } = mountPage();
      vi.spyOn(api, 'listUpstreams').mockResolvedValue({
        globalRevision: 'rev-1',
        items: [
          makeUpstreamSummary({
            name: tc.name,
            exposedTools: tc.toolCount,
            totalTools: tc.toolCount,
            projectScope: tc.scope,
          }),
        ],
      });
      vi.spyOn(api, 'listProjects').mockResolvedValue({
        items: [makeProjectSummary({ id: 'proj-1', name: 'Project One' })],
      });
      vi.spyOn(api, 'listServiceOverrides').mockResolvedValue({
        revision: 'rev-1',
        serviceId: `global/${tc.name}`,
        orphanedCount: 0,
        items: [],
      });
      vi.spyOn(api, 'scanLocalConfigs').mockResolvedValue({
        files: [],
        candidates: [],
        conflicts: [],
      });
      vi.spyOn(api, 'fetchUpstreamDetail').mockResolvedValue({
        ...makeDetail(tc.name, tc.scope),
        tools: buildToolList(tc.name, tc.toolCount),
      });

      await act(async () => {
        root.render(
          <LocaleProvider initialLocale="en" initialPreference="en" persist={false}>
            <ThemeProvider>
              <Provider delay={0}>
                <UpstreamsPage
                  refreshTrigger={0}
                  focusUpstream={{ scope: 'global', name: tc.name }}
                />
              </Provider>
            </ThemeProvider>
          </LocaleProvider>,
        );
        await flushMicrotasks();
      });

      const pinControl = host.findFirst((el) => el.getAttribute('data-pin-state') !== null);
      if (tc.expectPins) {
        expect(pinControl, tc.name).not.toBeNull();
      } else {
        expect(pinControl, tc.name).toBeNull();
      }

      teardown?.();
      teardown = null;
      vi.restoreAllMocks();
    }
  });

  it('does not re-run scanLocalConfigs when SSE/probe updates change only status, tokens, or notes', async () => {
    const { root } = mountPage();
    const scanSpy = vi.spyOn(api, 'scanLocalConfigs').mockResolvedValue({
      files: [],
      candidates: [],
      conflicts: [],
    });
    const projects = [makeProjectSummary({ id: 'proj-1', name: 'Project One' })];
    let currentItems: UpstreamSummary[] = [
      makeUpstreamSummary({
        name: 'svc-a',
        status: 'standby',
        estimatedTokens: 100,
        note: null,
      }),
    ];
    vi.spyOn(api, 'listUpstreams').mockImplementation(async () => ({
      globalRevision: 'rev-1',
      items: currentItems,
    }));
    vi.spyOn(api, 'listProjects').mockResolvedValue({ items: projects });

    const renderWith = (refreshTrigger: number, items: UpstreamSummary[]) => {
      currentItems = items;
      return act(async () => {
        root.render(
          <LocaleProvider initialLocale="en" initialPreference="en" persist={false}>
            <ThemeProvider>
              <Provider delay={0}>
                <UpstreamsPage
                  refreshTrigger={refreshTrigger}
                  sharedUpstreams={items}
                  sharedProjects={projects}
                />
              </Provider>
            </ThemeProvider>
          </LocaleProvider>,
        );
        await flushMicrotasks();
      });
    };

    await renderWith(0, currentItems);
    expect(scanSpy).toHaveBeenCalledTimes(1);

    // Health probe / wake / note edit creates new array & object references with same scope/name signature
    await renderWith(1, [
      makeUpstreamSummary({
        name: 'svc-a',
        status: 'running',
        estimatedTokens: 500,
        note: 'updated note',
      }),
    ]);
    expect(scanSpy).toHaveBeenCalledTimes(1);

    // Adding a new upstream changes the signature and triggers a fresh badge scan
    await renderWith(2, [
      makeUpstreamSummary({ name: 'svc-a', status: 'running' }),
      makeUpstreamSummary({ name: 'svc-b', status: 'standby' }),
    ]);
    expect(scanSpy).toHaveBeenCalledTimes(2);
  });
});
