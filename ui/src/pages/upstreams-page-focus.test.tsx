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

describe('UpstreamsPage scope reconciliation and focusUpstream filter clearing', () => {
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

  it('resets scope filter and keeps edited service selected after inline ProjectScopePopover save moves it outside active tab', async () => {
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
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    // Switch sidebar to the Global tab while svc-alpha is selected
    const globalTab = host.findFirst(
      (el) => el.tagName === 'BUTTON' && el.textContent.trim().startsWith('Global'),
    );
    await act(async () => {
      globalTab?.click();
      await Promise.resolve();
    });

    // Open inline ProjectScopePopover, switch svc-alpha to Unbound, and save
    const scopeTrigger = host.findFirst(
      (el) => el.getAttribute('data-project-scope-trigger') === 'all',
    );
    await act(async () => {
      scopeTrigger?.click();
      await Promise.resolve();
    });
    const dialog = dom.doc.body.findFirst((el) => el.getAttribute('role') === 'dialog');
    await act(async () => {
      dialog
        ?.findFirst((el) => el.getAttribute('data-project-scope-mode') === 'unassigned')
        ?.click();
      await Promise.resolve();
    });
    const saveBtn = dialog?.findFirst(
      (el) => el.tagName === 'BUTTON' && el.textContent.trim() === 'Save',
    );
    await act(async () => {
      saveBtn?.click();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    // Scope tab must reset to All so svc-alpha remains visible and selected instead of jumping to svc-beta
    const header = host.findFirst(
      (el) => el.getAttribute('data-testid') === 'upstream-detail-header',
    );
    expect(header?.textContent).toContain('svc-alpha');
    expect(
      host.findFirst((el) => el.getAttribute('data-project-scope-trigger') === 'unassigned'),
    ).not.toBeNull();
  });

  it('clears blocking search query and managed filter when focusUpstream targets a hidden service', async () => {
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
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });

    await renderWithFocus(null);

    // Apply both a search query and managed filter that hide svc-target
    const searchInput = host.findFirst((el) => el.tagName === 'INPUT');
    await act(async () => {
      setReactInputValue(searchInput, 'svc-managed');
      await Promise.resolve();
    });
    const managedFilterBtn = host.findFirst(
      (el) => el.tagName === 'BUTTON' && el.textContent.trim().startsWith('Managed'),
    );
    await act(async () => {
      managedFilterBtn?.click();
      await Promise.resolve();
    });
    expect(
      host.findFirst((el) => el.getAttribute('data-row-key') === 'global/svc-target'),
    ).toBeNull();

    // Focusing svc-target clears blocking filters and selects svc-target cleanly
    await renderWithFocus({ scope: 'global', name: 'svc-target' });
    expect(onClearFocus).toHaveBeenCalledTimes(1);
    expect(
      host.findFirst((el) => el.getAttribute('data-row-key') === 'global/svc-target'),
    ).not.toBeNull();
    expect(
      host.findFirst((el) => el.getAttribute('data-testid') === 'upstream-detail-header')
        ?.textContent,
    ).toContain('svc-target');
    expect(
      (host.findFirst((el) => el.tagName === 'INPUT') as unknown as { value?: string })?.value ??
        '',
    ).toBe('');
  });

  it('shows folded backend estimatedTokens in header without false warn and syncs authoritative tokens after tool toggle save', async () => {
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

      // Pure helper returns backend folded value when unchanged and local sum only during unsaved toggle
      expect(
        resolveLiveServiceTokens(
          detailSnapshots[0],
          Object.fromEntries(detailSnapshots[0].tools.map((t) => [t.originalName, t.allowed])),
        ),
      ).toBe(600);
      expect(
        resolveLiveServiceTokens(detailSnapshots[0], {
          ...Object.fromEntries(detailSnapshots[0].tools.map((t) => [t.originalName, t.allowed])),
          tool_0: false,
        }),
      ).toBe(13500);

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
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });

      // Header displays folded ~0.60k instead of raw ~15k and must not trigger amber warning
      const row2 = host.findFirst(
        (el) => el.getAttribute('data-testid') === 'upstream-detail-header-row2',
      );
      expect(row2?.textContent).toContain('~0.60k');
      expect(row2?.textContent).not.toContain('~15k');
      expect(
        row2?.findFirst((el) => (el.getAttribute('class') ?? '').includes('text-amber-700')),
      ).toBeNull();

      // Toggle tool_0 off and flush the 300ms debounced save
      const toolSwitch = host.findFirst(
        (el) =>
          el.getAttribute('role') === 'switch' &&
          (el.getAttribute('aria-label') ?? '').includes('tool_0'),
      );
      expect(toolSwitch).not.toBeNull();
      await act(async () => {
        toolSwitch?.click();
        await Promise.resolve();
      });
      await act(async () => {
        vi.advanceTimersByTime(350);
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(updateSpy).toHaveBeenCalledTimes(1);
      expect(detailFetchCount).toBeGreaterThanOrEqual(2);

      // Detail header, sidebar row, and detail cache all reflect backend folded 550 (~0.55k), never raw 13500
      expect(row2?.textContent).toContain('~0.55k');
      expect(row2?.textContent).not.toContain('~13.5k');
      const sidebarRow = host.findFirst(
        (el) => el.getAttribute('data-row-key') === 'global/svc-folded',
      );
      expect(sidebarRow?.textContent).toContain('~0.55k');
      expect(sidebarRow?.textContent).not.toContain('~13.5k');
      const cachedDetail = readPageCache<{ detail: UpstreamDetail }>(
        'upstreams:detail:global/svc-folded',
      );
      expect(cachedDetail?.detail.estimatedTokens).toBe(550);
      const cachedList = readPageCache<{ items: UpstreamSummary[] }>('upstreams:list');
      expect(cachedList?.items[0]?.estimatedTokens).toBe(550);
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
      vi.spyOn(api, 'fetchUpstreamDetail').mockResolvedValue({
        ...makeDetail(tc.name, tc.scope),
        tools: buildToolList(tc.name, tc.toolCount),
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
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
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
});
