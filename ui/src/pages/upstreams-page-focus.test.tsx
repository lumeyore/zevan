import { act, type ComponentType, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TooltipProvider } from '@/components/motion/tooltip';
import type { ProjectScope, UpstreamDetail, UpstreamSummary } from '@/lib/api';
import * as api from '@/lib/api';
import { LocaleProvider } from '@/lib/i18n';
import { clearPageCache } from '@/lib/page-cache';
import { ThemeProvider } from '@/lib/theme';
import { UpstreamsPage } from '@/pages/upstreams-page';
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
});
